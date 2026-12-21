import type { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { SpanStatusCode } from '@opentelemetry/api';
import { UrlRedactingTraceExporter } from './tracing-redacting-exporter';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

type Span = Parameters<OTLPTraceExporter['export']>[0][number];
const SECRET = 'AMCP_DEMO_KEY_NOT_A_SECRET';
const linkContext = { traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 };

async function finishedSpan(attributes: Span['attributes'], name = 'outgoing HTTP', failure?: string): Promise<Span> {
  const recorder = new InMemorySpanExporter();
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'redaction-fixture' }),
    spanProcessors: [new SimpleSpanProcessor({ exporter: recorder })],
  });
  try {
    const span = provider.getTracer('redaction-fixture').startSpan(name, {
      attributes,
      links: [{ context: linkContext, attributes: { 'url.query': `api_key=${SECRET}`, safe: true } }],
    });
    span.addEvent('request', { 'http.target': `/request?api_key=${SECRET}`, safe: true });
    if (failure) {
      span.recordException(new Error(failure));
      span.setStatus({ code: SpanStatusCode.ERROR, message: failure });
    }
    span.end();
    await provider.forceFlush();
    const recorded = recorder.getFinishedSpans()[0];
    if (!recorded) throw new Error('The real SDK did not record a span');
    return recorded;
  } finally {
    await provider.shutdown();
  }
}

function fixture() {
  const exported: Span[] = [];
  const delegate = {
    export: jest.fn((spans: Span[], callback: Parameters<OTLPTraceExporter['export']>[1]) => {
      exported.push(...spans);
      callback({ code: 0 });
    }),
    forceFlush: jest.fn(() => Promise.resolve()),
    shutdown: jest.fn(() => Promise.resolve()),
  };
  return { exported, exporter: new UrlRedactingTraceExporter(delegate) };
}

describe('URL redaction before OTLP export', () => {
  it('redacts real outgoing, incoming and legacy spans through production tracing and the OTLP serializer', () => {
    const run = spawnSync(process.execPath, [resolve(__dirname, '__fixtures__/tracing-redaction.cjs')], {
      cwd: resolve(__dirname, '../../..'), encoding: 'utf8', timeout: 45_000,
      // The production SDK installs a SIGTERM handler; a hung fixture still
      // needs a hard deadline so it cannot hold the Jest worker indefinitely.
      killSignal: 'SIGKILL',
    });
    if (run.error || run.status !== 0) throw new Error(`Tracing fixture failed: ${run.error?.message ?? run.stderr ?? run.stdout}`);
    expect(JSON.parse(run.stdout)).toMatchObject({
      outgoingQueryAuth: true, telegramPath: true, incomingCallback: true,
      legacyAttributes: true, errorText: true, metricsRedacted: true, wireRedacted: true, compiledModules: false, exportedSpans: expect.any(Number),
    });
  }, 60_000);

  it('removes arbitrary query values, user-info and fragments from current and legacy URL fields', async () => {
    const raw = await finishedSpan({
      'url.full': `https://user:${SECRET}@example.test/path?arbitrary_name=${SECRET}#${SECRET}`,
      'http.url': `https://example.test/legacy?token=${SECRET}`,
      'http.target': `/relative?api_key=${SECRET}#${SECRET}`,
      'http.request.uri': `https://example.test/request?key=${SECRET}`,
      'url.query': `api_key=${SECRET}`,
      'http.request.method': 'GET',
      'http.response.status_code': 200,
    });
    Object.freeze(raw.attributes);
    const { exporter, exported } = fixture();
    exporter.export([raw], jest.fn());
    expect(exported[0].attributes).toEqual({
      'url.full': 'https://example.test/path?arbitrary_name=REDACTED',
      'http.url': 'https://example.test/legacy?token=REDACTED',
      'http.target': '/relative?api_key=REDACTED',
      'http.request.uri': 'https://example.test/request?key=REDACTED',
      'url.query': 'api_key=REDACTED',
      'http.request.method': 'GET',
      'http.response.status_code': 200,
    });
    expect(raw.attributes['url.full']).toContain(SECRET);
    expect(exported[0]).not.toBe(raw);
  });

  it('drops malformed, non-string and opaque URL fields instead of exporting their original values', async () => {
    const raw = await finishedSpan({
      'url.full': `not a URL ${SECRET}`,
      'http.url': `data:text/plain,${SECRET}`,
      'http.target': [`/path?key=${SECRET}`],
      'http.request.uri': `https://[invalid-${SECRET}`,
    });
    const { exporter, exported } = fixture();
    exporter.export([raw], jest.fn());
    expect(exported[0].attributes).toEqual({});
  });

  it('preserves real SDK span metadata and also redacts event and link URL attributes', async () => {
    const raw = await finishedSpan({ 'url.full': 'https://example.test/path' });
    const { exporter, exported } = fixture();
    exporter.export([raw], jest.fn());
    const safe = exported[0];
    expect(safe.spanContext()).toEqual(raw.spanContext());
    expect(safe).toMatchObject({
      name: raw.name,
      kind: raw.kind,
      startTime: raw.startTime,
      endTime: raw.endTime,
      status: raw.status,
      duration: raw.duration,
      ended: true,
      instrumentationScope: raw.instrumentationScope,
      droppedAttributesCount: raw.droppedAttributesCount,
      droppedEventsCount: raw.droppedEventsCount,
      droppedLinksCount: raw.droppedLinksCount,
    });
    expect(safe.resource).toBe(raw.resource);
    expect(safe.links[0]).toEqual({ context: linkContext, attributes: { 'url.query': 'api_key=REDACTED', safe: true }, droppedAttributesCount: 0 });
    expect(safe.events[0].attributes).toEqual({ 'http.target': '/request?api_key=REDACTED', safe: true });
    expect(raw.links[0].attributes?.['url.query']).toContain(SECRET);
    expect(raw.events[0].attributes?.['http.target']).toContain(SECRET);
  });

  it('redacts the span name, the status message and the recorded exception', async () => {
    const failure = `GET https://example.test/v1?api_key=${SECRET} answered 401`;
    const raw = await finishedSpan({}, `GET /callback?code=${SECRET}`, failure);
    const { exporter, exported } = fixture();
    exporter.export([raw], jest.fn());
    const safe = exported[0];
    expect(safe.name).toBe('GET /callback?code=REDACTED');
    expect(safe.status).toEqual({ code: SpanStatusCode.ERROR, message: 'GET https://example.test/v1?api_key=REDACTED answered 401' });
    expect(JSON.stringify([safe.name, safe.status, safe.events, safe.links])).not.toContain(SECRET);
    expect(raw.status.message).toContain(SECRET);
  });

  it('does not export a span it cannot sanitize, and still exports the others', async () => {
    const raw = await finishedSpan({ 'url.full': `https://example.test/path?key=${SECRET}` });
    const broken = Object.create(raw, {
      attributes: { get() { throw new Error(`cannot read ${SECRET}`); } },
    }) as Span;
    const { exporter, exported } = fixture();
    const callback = jest.fn();
    exporter.export([broken, raw], callback);
    expect(exported).toHaveLength(1);
    expect(exported[0].attributes).toEqual({ 'url.full': 'https://example.test/path?key=REDACTED' });
    expect(callback).toHaveBeenCalledWith({ code: 0 });
  });

});
