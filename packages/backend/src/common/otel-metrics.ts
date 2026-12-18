/**
 * OTLP metrics for tool calls (#990, part 2): the numbers /metrics serves in
 * Prometheus format (metrics.ts), sent to the OpenTelemetry collector that
 * OTEL_EXPORTER_OTLP_ENDPOINT names (tracing.ts registers the reader).
 *
 * - anythingmcp.tool_calls (counter): calls by connector type and outcome.
 * - anythingmcp.tool_call.duration (histogram, seconds): the same buckets as
 *   anythingmcp_tool_call_duration_seconds.
 * - anythingmcp.tool_call.upstream_errors (counter): calls whose upstream
 *   answered 4xx or 5xx, by status class. Never moved by a successful call.
 *
 * Like /metrics, the connector id and tool name are attributes only when
 * METRICS_TOOL_LABELS=true, and never on Cloud, where thousands of
 * workspaces would each add their own series. No other value of a call is
 * ever recorded. Without a registered meter provider (OTLP not configured)
 * the API hands out no-op instruments, and this costs nothing.
 */
import { metrics, type Attributes, type Counter, type Histogram } from '@opentelemetry/api';
import { APP_VERSION } from './app-version';

/** The /metrics histogram buckets (metrics.ts): tool calls can take 20 s or more. */
export const TOOL_CALL_DURATION_BUCKETS_SECONDS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60];

export interface OtelToolCall {
  connectorType: string;
  status: 'success' | 'error';
  durationMs: number;
  /** '4xx' or '5xx' for an upstream error response, null otherwise. */
  upstreamStatusClass: '4xx' | '5xx' | null;
  connectorId?: string;
  tool?: string;
}

interface Instruments {
  calls: Counter;
  duration: Histogram;
  upstreamErrors: Counter;
}

let instruments: Instruments | null = null;

/**
 * Created on the first call, after tracing.ts registered the meter provider
 * at boot: a meter taken before that would stay a no-op for good.
 */
function getInstruments(): Instruments {
  if (instruments) return instruments;
  const meter = metrics.getMeter('anythingmcp', APP_VERSION);
  instruments = {
    calls: meter.createCounter('anythingmcp.tool_calls', {
      description: 'Tool calls, by connector type and outcome.',
      unit: '{call}',
    }),
    duration: meter.createHistogram('anythingmcp.tool_call.duration', {
      description: 'Tool call duration, by connector type and outcome.',
      unit: 's',
      advice: { explicitBucketBoundaries: TOOL_CALL_DURATION_BUCKETS_SECONDS },
    }),
    upstreamErrors: meter.createCounter('anythingmcp.tool_call.upstream_errors', {
      description: 'Tool calls whose upstream response was a 4xx or 5xx, by status class.',
      unit: '{call}',
    }),
  };
  return instruments;
}

/** Forget the instruments, so a test's own meter provider is picked up. */
export function resetOtelToolMetricsForTest(): void {
  instruments = null;
}

/**
 * Records one tool call. `withIdentity` adds the connector id and tool name,
 * as /metrics does with METRICS_TOOL_LABELS=true; the caller never sets it on
 * Cloud.
 */
export function recordToolCallOtel(call: OtelToolCall, withIdentity: boolean): void {
  const { calls, duration, upstreamErrors } = getInstruments();
  const identity: Attributes = withIdentity
    ? {
        ...(call.connectorId ? { 'anythingmcp.connector.id': call.connectorId } : {}),
        ...(call.tool ? { 'gen_ai.tool.name': call.tool } : {}),
      }
    : {};
  const attributes: Attributes = {
    'anythingmcp.connector.type': call.connectorType,
    'anythingmcp.tool.status': call.status,
    ...identity,
  };
  calls.add(1, attributes);
  duration.record(call.durationMs / 1000, attributes);
  if (call.upstreamStatusClass) {
    upstreamErrors.add(1, {
      'anythingmcp.connector.type': call.connectorType,
      'anythingmcp.upstream.status_class': call.upstreamStatusClass,
      ...identity,
    });
  }
}
