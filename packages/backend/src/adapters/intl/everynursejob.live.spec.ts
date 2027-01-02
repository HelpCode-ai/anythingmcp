import * as adapter from './everynursejob.json';

/**
 * EveryNurseJob public jobs API (https://everynursejob.com/openapi.json, docs
 * https://everynursejob.com/api-docs/): GET /api/jobs, /api/jobs/summary,
 * /api/places and the job page as Markdown (/job/<id>/index.md, which
 * redirects to the canonical slug). No key, read-only.
 *
 *   1. Static, always runs: envelope, read-only GET tools, every declared
 *      argument mapped, and the search parameters named as the API names them.
 *   2. Live, skipped unless RUN_EVERYNURSEJOB_LIVE=1 (keyless, four calls):
 *      RUN_EVERYNURSEJOB_LIVE=1 npx jest src/adapters/intl/everynursejob
 */

type Prop = { type?: string; enum?: unknown[]; items?: { enum?: unknown[] }; description?: string };
type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters?: { properties?: Record<string, Prop>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, unknown>; headers?: Record<string, unknown>; exposeHeaders?: string[] };
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  icon: string;
  category: string;
  aliases?: string[];
  requiredEnvVars: string[];
  probe?: { tool: string; params?: Record<string, unknown> };
  instructions: string;
  connector: { type: string; baseUrl: string; authType: string; authConfig?: Record<string, unknown>; headers?: Record<string, string> };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};
// Every argument a tool reads: {path} segments and "$arg" values in query and headers.
const used = (t: Tool) => {
  const m = t.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/\{(\w+)\}/g)) out.add(p);
  for (const v of Object.values({ ...(m.queryParams ?? {}), ...(m.headers ?? {}) })) {
    if (typeof v === 'string' && v.startsWith('$')) out.add(v.slice(1));
  }
  return out;
};
const BASE = 'https://everynursejob.com';
const PREFIX = 'everynursejob_';
const HEADERS = { Accept: 'application/json', 'User-Agent': 'AnythingMCP' };

describe('everynursejob adapter: static spec conformance', () => {
  it('is a keyless REST adapter on everynursejob.com', () => {
    expect(a.slug).toBe('everynursejob');
    expect(a.region).toBe('intl');
    expect(a.icon).toBe('everynursejob');
    expect(a.category).toBe('hr');
    expect(a.requiredEnvVars).toEqual([]);
    expect(a.connector.type).toBe('REST');
    expect(a.connector.authType).toBe('NONE');
    expect(a.connector.authConfig).toBeUndefined();
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.headers).toEqual(HEADERS);
    for (const alias of a.aliases ?? []) expect(alias.length).toBeLessThanOrEqual(40);
  });

  it('probes with a search it can answer without arguments of its own', () => {
    expect(a.probe).toEqual({ tool: 'everynursejob_search_jobs', params: { profession: ['RN'], limit: 1 } });
  });

  it('has four read-only GET tools that map every declared argument', () => {
    expect(a.tools.map((t) => t.name).sort()).toEqual([
      'everynursejob_get_job',
      'everynursejob_get_jobs_summary',
      'everynursejob_search_jobs',
      'everynursejob_suggest_places',
    ]);
    for (const t of a.tools) {
      expect(t.name.startsWith(PREFIX)).toBe(true);
      expect(t.enabled).toBeUndefined();
      expect(t.endpointMapping.method).toBe('GET');
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(t.description.length).toBeGreaterThanOrEqual(60);
      const u = used(t);
      const props = Object.entries(t.parameters?.properties ?? {});
      for (const [p, def] of props) {
        expect(`${t.name}:${p}:${u.has(p)}`).toBe(`${t.name}:${p}:true`);
        expect(`${t.name}:${p}:${(def.description ?? '').length >= 20}`).toBe(`${t.name}:${p}:true`);
      }
      for (const p of u) expect(`${t.name}:${p}:${props.some(([k]) => k === p)}`).toBe(`${t.name}:${p}:true`);
      for (const [, p] of t.endpointMapping.path.matchAll(/\{(\w+)\}/g)) expect(t.parameters?.required).toContain(p);
    }
  });

  it('sends the search filters under the names the API documents', () => {
    const search = tool('everynursejob_search_jobs');
    expect(search.endpointMapping.path).toBe('/api/jobs');
    expect(search.endpointMapping.exposeHeaders).toEqual(['x-ratelimit-results-remaining']);
    // Tool argument names equal the API's query parameter names.
    for (const [k, v] of Object.entries(search.endpointMapping.queryParams ?? {})) expect(v).toBe(`$${k}`);
    const props = search.parameters?.properties ?? {};
    expect(props.profession.items?.enum).toEqual(expect.arrayContaining(['RN', 'LPN_LVN', 'CNA', 'NP', 'CRNA']));
    expect(props.radius.enum).toEqual([10, 25, 50, 100]);
    expect(props.limit).toMatchObject({ minimum: 1, maximum: 100 });
    expect(props.posted_within.enum).toEqual(['1', '3', '7', '30']);
    expect(tool('everynursejob_get_job').endpointMapping).toMatchObject({ path: '/job/{job_id}/index.md', headers: { Accept: 'text/markdown' } });
    expect(tool('everynursejob_get_jobs_summary').endpointMapping).toMatchObject({ path: '/api/jobs/summary', queryParams: { profession: '$profession' } });
    expect(tool('everynursejob_suggest_places').endpointMapping).toMatchObject({ path: '/api/places', queryParams: { q: '$q', state: '$state' } });
  });

  it('documents every tool in the instructions and has no em dash', () => {
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(a)).not.toMatch(/\u2014/);
  });
});

const live = process.env.RUN_EVERYNURSEJOB_LIVE === '1' ? describe : describe.skip;
live('everynursejob adapter: live (keyless, read-only)', () => {
  it('searches with repeated array filters and reads every filter as sent', async () => {
    const res = await fetch(`${BASE}/api/jobs?profession=RN&profession=LPN_LVN&state=TX&shift=nights&limit=1`, { headers: HEADERS });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-ratelimit-results-remaining')).not.toBeNull();
    const body = (await res.json()) as { total: number; jobs: { id: number; page: string }[]; applied_filters: Record<string, unknown>; ignored_params: string[] };
    expect(body.applied_filters).toEqual({ profession: ['RN', 'LPN_LVN'], state: ['TX'], shift: ['nights'] });
    expect(body.ignored_params).toEqual([]);
    expect(body.jobs[0].page).toMatch(/^\/job\/\d+-/);

    const md = await fetch(`${BASE}/job/${body.jobs[0].id}/index.md`, { headers: { Accept: 'text/markdown', 'User-Agent': 'AnythingMCP' } });
    expect(md.status).toBe(200);
    expect(md.headers.get('content-type')).toContain('text/markdown');
  }, 60_000);

  it('summarizes one profession and suggests places', async () => {
    const summary = (await (await fetch(`${BASE}/api/jobs/summary?profession=CRNA`, { headers: HEADERS })).json()) as { profession: string; us: { open: number }; states: Record<string, unknown> };
    expect(summary.profession).toBe('CRNA');
    expect(typeof summary.us.open).toBe('number');
    expect(summary.states.TX).toBeDefined();
    const places = (await (await fetch(`${BASE}/api/places?q=hous`, { headers: HEADERS })).json()) as { places: { label: string; value: string }[] };
    expect(places.places.map((p) => p.value)).toContain('Houston, TX');
  }, 60_000);
});
