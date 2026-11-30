import * as adapter from './frankfurter.json';

/**
 * Frankfurter exchange rates (https://frankfurter.dev), API v2, no key, free also for commercial use.
 * Reference mid rates from central banks, blended by default; provider keys select one source.
 * Live part (keyless, four calls): RUN_FRANKFURTER_LIVE=1 npx jest src/adapters/intl/frankfurter
 */

type Prop = { type?: string; default?: unknown; pattern?: string; enum?: unknown[]; items?: { type?: string; enum?: unknown[] } };
type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  annotations?: { readOnlyHint?: boolean };
  parameters?: { properties?: Record<string, Prop>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, unknown>; bodyMapping?: unknown; headers?: Record<string, unknown>; timeoutMs?: number };
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  icon: string;
  category: string;
  aliases?: string[];
  description: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta?: Record<string, { secret?: boolean; kind?: string; pattern?: string }>;
  verifyHints?: Record<string, unknown>;
  probe?: { tool: string; params?: Record<string, unknown> };
  instructions: string;
  connector: { type: string; baseUrl: string; authType: string; authConfig?: Record<string, unknown>; headers?: Record<string, string>; config?: Record<string, unknown> };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};
// Every argument a tool reads: {path} segments and "$arg" values in query, body and headers.
const used = (t: Tool) => {
  const m = t.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/\{(\w+)\}/g)) out.add(p);
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.startsWith('$') && !v.includes('${')) out.add(v.slice(1));
      for (const [, p] of v.matchAll(/\$\{(\w+)\}/g)) out.add(p);
    } else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  walk(m.headers ?? {});
  return out;
};
const SLUG = 'frankfurter';
const REGION = 'intl';
const BASE = 'https://api.frankfurter.dev/v2';
const PREFIX = 'frankfurter_';
const ENV_VARS: string[] = [];
// Tools installed switched off.
const OFF: string[] = [];
// name: [method, path, required arguments]
const TOOLS: Record<string, [string, string, string[]]> = {
  frankfurter_get_rate: ['GET', '/rate/{base}/{quote}', ['base', 'quote']],
  frankfurter_get_rates: ['GET', '/rates', []],
  frankfurter_list_currencies: ['GET', '/currencies', []],
  frankfurter_get_currency: ['GET', '/currency/{code}', ['code']],
  frankfurter_get_coverage: ['GET', '/coverage', []],
  frankfurter_list_providers: ['GET', '/providers', []],
  frankfurter_get_provider: ['GET', '/providers/{provider}', ['provider']],
};

describe('frankfurter adapter: static spec conformance', () => {
  it('has the expected envelope and authentication', () => {
    expect(a.slug).toBe(SLUG);
    expect(a.region).toBe(REGION);
    expect(a.icon).toBe(SLUG);
    expect(a.category).toBe('finance');
    expect(a.requiredEnvVars).toEqual([]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('NONE');
    expect(a.connector.authConfig).toBeUndefined();
    expect(a.connector.headers?.['User-Agent']).toBe('AnythingMCP');
    for (const alias of a.aliases ?? []) expect(alias.length).toBeLessThanOrEqual(40);
  });

  it('probes with a read tool and arguments it declares', () => {
    const p = a.probe!;
    const t = tool(p.tool);
    expect(t.enabled).toBeUndefined();
    const props = Object.keys(t.parameters?.properties ?? {});
    for (const k of Object.keys(p.params ?? {})) expect(props).toContain(k);
    for (const r of t.parameters?.required ?? []) expect(Object.keys(p.params ?? {})).toContain(r);
    expect(a.probe).toEqual({ tool: 'frankfurter_get_rate', params: { base: 'EUR', quote: 'USD' } });
  });

  it('pins the method, path and required arguments of every tool', () => {
    expect(a.tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOLS).sort());
    for (const [name, [method, path, required]] of Object.entries(TOOLS)) {
      const t = tool(name);
      expect(`${name}:${t.endpointMapping.method}`).toBe(`${name}:${method}`);
      expect(`${name}:${t.endpointMapping.path}`).toBe(`${name}:${path}`);
      expect(`${name}:${(t.parameters?.required ?? []).join(',')}`).toBe(`${name}:${required.join(',')}`);
    }
  });

  it('every tool is prefixed, described, maps every declared argument and requires its path parameters', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith(PREFIX)).toBe(true);
      expect(t.description.length).toBeGreaterThanOrEqual(60);
      const u = used(t);
      const props = Object.keys(t.parameters?.properties ?? {});
      for (const p of props) expect(`${t.name}:${p}:${u.has(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of u) expect(`${t.name}:${p}:${props.includes(p) || ENV_VARS.includes(p)}`).toBe(`${t.name}:${p}:true`);
      for (const [, p] of t.endpointMapping.path.matchAll(/\{(\w+)\}/g)) expect(t.parameters?.required).toContain(p);
    }
  });

  it('installs exactly the expected tools switched off', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...OFF].sort());
  });

  it('documents every tool in the instructions and has no em dash', () => {
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(a)).not.toMatch(/—/);
  });

  it('is read-only and stays on the v2 API host', () => {
    for (const t of a.tools) {
      expect(`${t.name}:${t.endpointMapping.method}`).toBe(`${t.name}:GET`);
      expect(t.endpointMapping.path.startsWith('/')).toBe(true);
    }
  });

  it('maps the documented query names', () => {
    expect(tool('frankfurter_get_rates').endpointMapping.queryParams).toEqual({ base: '$base', quotes: '$quotes', date: '$date', from: '$from', to: '$to', group: '$group', providers: '$providers', expand: '$expand' });
    expect(tool('frankfurter_get_rate').endpointMapping.queryParams).toEqual({ date: '$date', providers: '$providers' });
    expect(tool('frankfurter_get_rates').parameters?.properties?.group.enum).toEqual(['week', 'month']);
    expect(tool('frankfurter_list_currencies').parameters?.properties?.scope.enum).toEqual(['all']);
    for (const name of ['frankfurter_get_rate', 'frankfurter_get_rates']) {
      expect(tool(name).parameters?.properties?.date.pattern).toBe('^\\d{4}-\\d{2}-\\d{2}$');
    }
  });
});

const live = process.env.RUN_FRANKFURTER_LIVE === '1' ? describe : describe.skip;
live('frankfurter adapter: live (keyless, read-only)', () => {
  const get = async (path: string) => {
    const res = await fetch(`${BASE}${path}`, { headers: { Accept: 'application/json', 'User-Agent': 'AnythingMCP' } });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  it('reads a pair, a short series, a currency and a provider', async () => {
    const pair = (await get('/rate/EUR/USD')).body as { base: string; quote: string; rate: number; date: string };
    expect(pair.base).toBe('EUR');
    expect(pair.quote).toBe('USD');
    expect(pair.rate).toBeGreaterThan(0);
    const series = (await get('/rates?base=EUR&quotes=USD&from=2024-01-02&to=2024-01-05')).body as { date: string; quote: string }[];
    expect(series.map((r) => r.date)).toEqual(['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05']);
    const inr = (await get('/currency/INR')).body as { iso_code: string; type: string };
    expect(inr.iso_code).toBe('INR');
    expect(inr.type).toBe('currency');
    const ecb = (await get('/providers/ECB')).body as { key: string; currencies: string[] };
    expect(ecb.key).toBe('ECB');
    expect(ecb.currencies).toContain('USD');
  }, 60_000);
});
