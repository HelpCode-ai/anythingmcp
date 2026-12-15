import { metrics } from '@opentelemetry/api';
import { MeterProvider, MetricReader, type DataPoint, type Histogram } from '@opentelemetry/sdk-metrics';
import { recordToolCallOtel, resetOtelToolMetricsForTest, TOOL_CALL_DURATION_BUCKETS_SECONDS } from './otel-metrics';

/** A reader the test collects from on demand. */
class TestReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

describe('otel-metrics', () => {
  let reader: TestReader;

  beforeEach(() => {
    reader = new TestReader();
    metrics.disable();
    metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
    resetOtelToolMetricsForTest();
  });

  afterAll(() => {
    metrics.disable();
    resetOtelToolMetricsForTest();
  });

  const collect = async () => {
    const { resourceMetrics } = await reader.collect();
    const all = resourceMetrics.scopeMetrics.flatMap((s) => s.metrics);
    const byName = (name: string) => all.find((m) => m.descriptor.name === name);
    return { byName, names: all.map((m) => m.descriptor.name) };
  };

  const call = {
    connectorType: 'REST',
    status: 'success' as const,
    durationMs: 1500,
    upstreamStatusClass: null,
    connectorId: 'conn-1',
    tool: 'gsc_list_sites',
  };

  it('counts calls and records their duration in seconds, by connector type and outcome', async () => {
    recordToolCallOtel(call, false);
    recordToolCallOtel({ ...call, durationMs: 250 }, false);

    const { byName } = await collect();
    const calls = byName('anythingmcp.tool_calls')!;
    expect(calls.dataPoints).toHaveLength(1);
    expect(calls.dataPoints[0].value).toBe(2);
    expect(calls.dataPoints[0].attributes).toEqual({
      'anythingmcp.connector.type': 'REST',
      'anythingmcp.tool.status': 'success',
    });

    const duration = byName('anythingmcp.tool_call.duration')!;
    expect(duration.descriptor.unit).toBe('s');
    const point = duration.dataPoints[0] as DataPoint<Histogram>;
    expect(point.value.count).toBe(2);
    expect(point.value.sum).toBeCloseTo(1.75);
    expect(point.value.buckets.boundaries).toEqual(TOOL_CALL_DURATION_BUCKETS_SECONDS);
  });

  it('adds the connector id and tool name only when asked (METRICS_TOOL_LABELS, never on Cloud)', async () => {
    recordToolCallOtel(call, true);

    const { byName } = await collect();
    expect(byName('anythingmcp.tool_calls')!.dataPoints[0].attributes).toEqual({
      'anythingmcp.connector.type': 'REST',
      'anythingmcp.tool.status': 'success',
      'anythingmcp.connector.id': 'conn-1',
      'gen_ai.tool.name': 'gsc_list_sites',
    });
  });

  it('counts upstream errors by status class, and never a successful call', async () => {
    recordToolCallOtel(call, false);
    recordToolCallOtel({ ...call, status: 'error', upstreamStatusClass: '4xx' }, false);
    recordToolCallOtel({ ...call, status: 'error', upstreamStatusClass: '5xx' }, false);
    recordToolCallOtel({ ...call, status: 'error', upstreamStatusClass: '5xx' }, false);

    const { byName } = await collect();
    const errors = byName('anythingmcp.tool_call.upstream_errors')!;
    const byClass = Object.fromEntries(
      errors.dataPoints.map((p) => [p.attributes['anythingmcp.upstream.status_class'], p.value]),
    );
    expect(byClass).toEqual({ '4xx': 1, '5xx': 2 });
  });

  it('exports no upstream error series when nothing failed upstream', async () => {
    recordToolCallOtel(call, false);

    const { byName } = await collect();
    expect(byName('anythingmcp.tool_call.upstream_errors')?.dataPoints ?? []).toEqual([]);
  });
});
