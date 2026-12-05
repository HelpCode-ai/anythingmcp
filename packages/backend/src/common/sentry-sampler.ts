/**
 * Which traces reach Sentry.
 *
 * A flat 5 % rate sent about 700,000 spans a day in September 2026, far past
 * what a Sentry plan includes. Most of them were not requests at all:
 *
 * - root spans with no request behind them: Prisma and pg-pool spans from
 *   the knowledge-graph cron and other background work, each one sampled as
 *   a transaction of its own;
 * - MCP tool calls, the bulk of the traffic, each carrying dozens of database
 *   spans.
 *
 * So: only incoming HTTP requests are traced; MCP calls at a lower rate than
 * the rest (they are many and alike); health probes and cron triggers never.
 * A cron run loops over every organization and turns one sampled request into
 * tens of thousands of database spans (one onboarding-reminders run sent about
 * 68,000 spans, a third of a day's total, on 2026-11-09). Errors inside a cron
 * run still reach Sentry: this only decides tracing. The decision of
 * an incoming trace is not inherited: MCP clients send their own sampled
 * traceparent, and that must not decide our volume.
 */

export interface SamplerRates {
  /** Every HTTP request other than MCP and health probes. */
  base: number;
  /** POST /mcp/:serverId and the other MCP transport routes. */
  mcp: number;
}

interface SamplingInput {
  name: string;
  attributes?: Record<string, unknown>;
  normalizedRequest?: { url?: string; method?: string };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** The request path, from whichever of the places it can be at sampling time. */
function requestPath(ctx: SamplingInput): string | undefined {
  const a = ctx.attributes ?? {};
  const raw =
    str(a['url.path']) ??
    str(a['http.target']) ??
    str(a['http.route']) ??
    str(a['url.full']) ??
    str(a['http.url']) ??
    str(ctx.normalizedRequest?.url);
  if (!raw) {
    // "POST /mcp/abc" — the span name once the route is known.
    const m = /^[A-Z]+ (\/\S*)/.exec(ctx.name);
    return m?.[1];
  }
  try {
    return raw.startsWith('/') ? raw.split('?')[0] : new URL(raw).pathname;
  } catch {
    return raw.split('?')[0];
  }
}

function isHttpRequest(ctx: SamplingInput): boolean {
  const a = ctx.attributes ?? {};
  return Boolean(
    str(a['http.request.method']) ??
      str(a['http.method']) ??
      str(ctx.normalizedRequest?.method) ??
      (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) /.test(ctx.name) ? 'yes' : undefined),
  );
}

export function sampleRateFor(ctx: SamplingInput, rates: SamplerRates): number {
  if (!isHttpRequest(ctx)) return 0;
  const path = requestPath(ctx) ?? '';
  if (/^\/health(\/|$)/.test(path)) return 0;
  if (/^\/api\/cron(\/|$)/.test(path)) return 0;
  if (/^\/mcp(\/|$)/.test(path)) return rates.mcp;
  return rates.base;
}

/**
 * The sampling rates from the environment, or null when nothing is traced.
 *
 * Null matters: Sentry installs its tracing instrumentation (OpenTelemetry for
 * http, express, Prisma, pg...) whenever a `tracesSampler` is passed, even one
 * that always returns 0. That instrumentation runs on every request and every
 * query whether or not the span is kept: on Cloud on 2026-12-05 it was about a
 * fifth of the backend's CPU time while 0.5 % of requests were sampled. With
 * both rates 0 instrument.ts passes no sampler, so only error reporting runs.
 */
export function tracingRatesFromEnv(env: NodeJS.ProcessEnv = process.env): SamplerRates | null {
  const sample = (raw: string | undefined, fallback: number) => {
    const n = raw === undefined || raw === '' ? NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
  };
  const base = sample(env.SENTRY_TRACES_SAMPLE_RATE, 0);
  const mcp = sample(env.SENTRY_MCP_TRACES_SAMPLE_RATE, base / 5);
  return base > 0 || mcp > 0 ? { base, mcp } : null;
}
