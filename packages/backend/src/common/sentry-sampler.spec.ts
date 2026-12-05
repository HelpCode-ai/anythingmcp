import { sampleRateFor, tracingRatesFromEnv } from './sentry-sampler';

const rates = { base: 0.05, mcp: 0.01 };

describe('sampleRateFor', () => {
  it('samples MCP calls at the MCP rate', () => {
    expect(
      sampleRateFor(
        { name: 'POST', attributes: { 'http.method': 'POST', 'http.target': '/mcp/abc123?x=1' } },
        rates,
      ),
    ).toBe(0.01);
    expect(
      sampleRateFor(
        { name: 'POST', normalizedRequest: { method: 'POST', url: 'https://cloud.example.com/mcp/abc' } },
        rates,
      ),
    ).toBe(0.01);
    expect(sampleRateFor({ name: 'POST /mcp/abc' }, rates)).toBe(0.01);
  });

  it('samples other requests at the base rate', () => {
    expect(
      sampleRateFor(
        { name: 'GET', attributes: { 'http.request.method': 'GET', 'url.path': '/api/connectors' } },
        rates,
      ),
    ).toBe(0.05);
    // Not the MCP route, only a lookalike prefix.
    expect(
      sampleRateFor({ name: 'GET', attributes: { 'http.method': 'GET', 'http.target': '/mcpx' } }, rates),
    ).toBe(0.05);
  });

  it('never samples health probes', () => {
    expect(
      sampleRateFor({ name: 'GET', attributes: { 'http.method': 'GET', 'http.target': '/health' } }, rates),
    ).toBe(0);
  });

  it('never samples cron triggers', () => {
    expect(
      sampleRateFor(
        { name: 'POST', attributes: { 'http.request.method': 'POST', 'url.path': '/api/cron/onboarding-reminders' } },
        rates,
      ),
    ).toBe(0);
    expect(sampleRateFor({ name: 'POST /api/cron/kg-discovery' }, rates)).toBe(0);
    // Only the cron prefix, not a lookalike.
    expect(
      sampleRateFor({ name: 'GET', attributes: { 'http.method': 'GET', 'http.target': '/api/cronjobs' } }, rates),
    ).toBe(0.05);
  });

  it('never samples root spans that are not requests', () => {
    expect(sampleRateFor({ name: 'prisma:client:operation' }, rates)).toBe(0);
    expect(sampleRateFor({ name: 'pg-pool.connect', attributes: { 'db.system': 'postgresql' } }, rates)).toBe(0);
    expect(sampleRateFor({ name: 'SELECT "public"."kg_edges"."id" FROM "public"."kg_edges"' }, rates)).toBe(0);
  });
});

describe('tracingRatesFromEnv', () => {
  it('returns null when nothing is traced, so no tracing instrumentation is loaded', () => {
    expect(tracingRatesFromEnv({})).toBeNull();
    expect(tracingRatesFromEnv({ SENTRY_TRACES_SAMPLE_RATE: '0' })).toBeNull();
    expect(tracingRatesFromEnv({ SENTRY_TRACES_SAMPLE_RATE: '' })).toBeNull();
    expect(tracingRatesFromEnv({ SENTRY_TRACES_SAMPLE_RATE: 'abc' })).toBeNull();
    expect(tracingRatesFromEnv({ SENTRY_TRACES_SAMPLE_RATE: '0', SENTRY_MCP_TRACES_SAMPLE_RATE: '0' })).toBeNull();
  });

  it('gives MCP a fifth of the HTTP rate unless set', () => {
    expect(tracingRatesFromEnv({ SENTRY_TRACES_SAMPLE_RATE: '0.005' })).toEqual({ base: 0.005, mcp: 0.001 });
    expect(tracingRatesFromEnv({ SENTRY_TRACES_SAMPLE_RATE: '0.1', SENTRY_MCP_TRACES_SAMPLE_RATE: '0.5' })).toEqual({ base: 0.1, mcp: 0.5 });
  });

  it('traces MCP alone when only its rate is set', () => {
    expect(tracingRatesFromEnv({ SENTRY_MCP_TRACES_SAMPLE_RATE: '0.01' })).toEqual({ base: 0, mcp: 0.01 });
  });

  it('ignores rates outside 0..1', () => {
    expect(tracingRatesFromEnv({ SENTRY_TRACES_SAMPLE_RATE: '2' })).toBeNull();
  });
});
