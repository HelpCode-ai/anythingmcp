// A fresh process is needed: HTTP instrumentation must load before node:http.
const path = require('node:path');
const Module = require('node:module');
const assert = require('node:assert/strict');
Object.assign(process.env, {
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
  OTEL_EXPORTER_OTLP_HEADERS: '',
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: '',
  OTEL_NODE_RESOURCE_DETECTORS: 'none',
  OTEL_RESOURCE_ATTRIBUTES: '',
  OTEL_TRACES_SAMPLER: 'always_on',
  OTEL_SDK_DISABLED: 'false',
  OTEL_SERVICE_NAME: 'redaction-fixture',
  OTEL_SERVICE_VERSION: 'fixture',
  OTEL_METRICS_EXPORTER: 'none',
  OTEL_LOGS_EXPORTER: 'none',
  OTEL_EXPORTER_OTLP_COMPRESSION: 'none',
  OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'none',
  NODE_ENV: 'test',
  DEPLOYMENT_MODE: 'self-hosted',
  SSRF_GUARD: 'enabled',
  SSRF_ALLOW_LOCALHOST: 'true',
  NO_PROXY: '127.0.0.1,localhost',
});
for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) process.env[name] = '';

const { InMemorySpanExporter } = require('@opentelemetry/sdk-trace');
class Recorder extends InMemorySpanExporter {
  shutdown() { return Promise.resolve(); }
}
const recorder = new Recorder();
// The metric reader registered by tracing.ts: kept in memory too, so the
// fixture sends nothing to a collector that may listen on the default port.
const metricBatches = [];
const metricRecorder = {
  export(metrics, callback) { metricBatches.push(metrics); callback({ code: 0 }); },
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};
const originalLoad = Module._load;
let sdk;
let ActualExporter;
Module._load = function (name, ...args) {
  const loaded = originalLoad.call(this, name, ...args);
  if (name === '@opentelemetry/exporter-trace-otlp-http') {
    ActualExporter = loaded.OTLPTraceExporter;
    return { ...loaded, OTLPTraceExporter: class { constructor() { return recorder; } } };
  }
  if (name === '@opentelemetry/exporter-metrics-otlp-http') {
    return { ...loaded, OTLPMetricExporter: class { constructor() { return metricRecorder; } } };
  }
  if (name === '@opentelemetry/sdk-node') {
    return { ...loaded, NodeSDK: class extends loaded.NodeSDK { constructor(options) { super(options); sdk = this; } } };
  }
  return loaded;
};
const backend = path.resolve(__dirname, '../..');
const compiled = process.argv.includes('--compiled');
const moduleFile = name => path.join(backend, compiled ? 'dist/src' : 'src', `${name}.${compiled ? 'js' : 'ts'}`);
if (!compiled) require('ts-node').register({ project: path.join(backend, 'tsconfig.json'), transpileOnly: true });
require(moduleFile('tracing')).startTracing();
const http = require('node:http');
const { trace, SpanStatusCode } = require('@opentelemetry/api');
const { Logger } = require('@nestjs/common');
Logger.overrideLogger(false);
const { RestEngine } = require(moduleFile('connectors/engines/rest.engine'));

const KEY = 'AMCP_DEMO_KEY_NOT_A_SECRET';
const CODE = 'AMCP_CALLBACK_CODE_NOT_A_SECRET';
const STATE = 'AMCP_CALLBACK_STATE_NOT_A_SECRET';
const TELEGRAM = '123456789:AA_demo-token_1234567890';
const OPAQUE = 'Abcd1234'.repeat(3);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.listening ? server.close(resolve) : resolve());

(async () => {
  let queryCredentialReceived = false;
  let telegramCredentialReceived = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    if (url.pathname === '/query') queryCredentialReceived = url.searchParams.get('arbitrary_key_name') === KEY;
    if (decodeURIComponent(url.pathname) === `/bot${TELEGRAM}/getMe`) telegramCredentialReceived = true;
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":true}');
  });
  let collector;
  let wireExporter;
  try {
    await listen(server);
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const engine = new RestEngine({}, {});
    await engine.execute(
      { baseUrl, authType: 'QUERY_AUTH', authConfig: { arbitrary_key_name: KEY } },
      { method: 'GET', path: '/query', queryParams: { q: 'hello' } }, {},
    );
    await engine.execute(
      { baseUrl, authType: 'NONE', authConfig: {} },
      { method: 'GET', path: '/bot{token}/getMe', encodePathParams: true }, { token: TELEGRAM },
    );
    await new Promise((resolve, reject) => {
      http.get(`${baseUrl}/oauth/callback?code=${CODE}&state=${STATE}`, res => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    });
    const legacy = trace.getTracer('redaction-fixture').startSpan('legacy URL attributes', {
      attributes: {
        'http.url': `${baseUrl}/legacy/${OPAQUE}?token=${KEY}`,
        'http.target': `/bot${TELEGRAM}/run?token=${KEY}`,
        'http.route': `/legacy?code=${CODE}&state=${STATE}`,
        'url.path': `/files/${OPAQUE}`,
        'url.query': `code=${CODE}&state=${STATE}`,
      },
    });
    legacy.end();
    // Node's fetch is traced by another instrumentation (undici) than axios.
    await (await fetch(`${baseUrl}/fetch/bot${TELEGRAM}/getMe?arbitrary_key_name=${KEY}`)).arrayBuffer();
    // An error that quotes the URL it failed on, as upstream errors do.
    const failed = trace.getTracer('redaction-fixture').startSpan(`GET /failed?token=${KEY}`);
    const quoted = `GET ${baseUrl}/failed/${OPAQUE}?token=${KEY} answered 401`;
    failed.recordException(new Error(quoted));
    failed.setStatus({ code: SpanStatusCode.ERROR, message: quoted });
    failed.end();
    await close(server);
    await sdk.shutdown();
    const spans = recorder.getFinishedSpans();
    assert.ok(spans.length, 'No spans recorded');
    assert.equal(queryCredentialReceived, true, 'Redaction changed the upstream QUERY_AUTH request');
    assert.equal(telegramCredentialReceived, true, 'Redaction changed the upstream Telegram-style request');
    const outgoing = spans.find(span => span.kind === 2 && String(span.attributes['url.full']).includes('/query?'));
    assert.ok(outgoing, 'Missing outgoing RestEngine span');
    assert.equal(new URL(outgoing.attributes['url.full']).searchParams.get('arbitrary_key_name'), 'REDACTED');
    const telegram = spans.find(span => span.kind === 2 && String(span.attributes['url.full']).includes('/REDACTED/getMe'));
    assert.ok(telegram, 'Missing redacted Telegram-style span');
    const incoming = spans.find(span => span.kind === 1 && JSON.stringify(span.attributes).includes('/oauth/callback'));
    assert.ok(incoming, 'Missing incoming callback span');
    assert.ok(JSON.stringify(incoming.attributes).includes('code=REDACTED'));
    assert.ok(JSON.stringify(incoming.attributes).includes('state=REDACTED'));
    const old = spans.find(span => span.name === 'legacy URL attributes');
    assert.ok(old, 'Missing legacy span');
    assert.equal(old.attributes['http.target'], '/REDACTED/run?token=REDACTED');
    assert.equal(old.attributes['http.route'], '/legacy?code=REDACTED&state=REDACTED');
    assert.equal(old.attributes['url.path'], '/files/REDACTED');
    const fetched = spans.find(span => span.kind === 2 && String(span.attributes['url.full']).includes('/fetch/REDACTED/getMe?'));
    assert.ok(fetched, 'Missing redacted fetch span');
    const error = spans.find(span => span.name === 'GET /failed?token=REDACTED');
    assert.ok(error, 'Missing the span whose name quoted a request target');
    assert.equal(error.status.message, `GET ${baseUrl}/failed/REDACTED?token=REDACTED answered 401`);
    assert.equal(error.events[0].attributes['exception.message'], error.status.message);
    const serialized = JSON.stringify(spans);
    const secrets = [KEY, CODE, STATE, TELEGRAM, OPAQUE].flatMap(secret => [secret, encodeURIComponent(secret), encodeURIComponent(encodeURIComponent(secret))]);
    for (const secret of secrets) assert.ok(!serialized.includes(secret), 'A synthetic credential remains in recorded spans');
    // The HTTP instrumentation's metrics leave through the same endpoint.
    const metrics = JSON.stringify(metricBatches, (_, value) => typeof value === 'bigint' ? String(value) : value);
    assert.ok(metrics.includes('http.client.request.duration'), 'No HTTP client metrics recorded');
    for (const secret of secrets) assert.ok(!metrics.includes(secret), 'A synthetic credential remains in exported metrics');

    let wire = '';
    collector = http.createServer((req, res) => {
      req.setEncoding('utf8');
      req.on('data', chunk => { wire += chunk; });
      req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end('{}'); });
    });
    await listen(collector);
    wireExporter = new ActualExporter({ url: `http://127.0.0.1:${collector.address().port}/v1/traces` });
    await new Promise((resolve, reject) => wireExporter.export(spans, result => result.code === 0 ? resolve() : reject(result.error)));
    assert.ok(wire.includes('REDACTED'), 'Collector did not receive the redacted spans');
    for (const secret of secrets) assert.ok(!wire.includes(secret), 'A synthetic credential remains in the OTLP payload');
    process.stdout.write(JSON.stringify({ outgoingQueryAuth: true, telegramPath: true, incomingCallback: true, legacyAttributes: true, errorText: true, metricsRedacted: true, wireRedacted: true, compiledModules: compiled, exportedSpans: spans.length }));
  } finally {
    if (wireExporter) await wireExporter.shutdown();
    if (collector) await close(collector);
    await close(server);
    if (sdk) await sdk.shutdown();
    http.globalAgent.destroy();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
