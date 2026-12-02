import * as adapter from './usgs-earthquakes.json';

/**
 * USGS Earthquake Hazards Program: FDSN event web service and summary feeds
 * (https://earthquake.usgs.gov/fdsnws/event/1/), no key, read-only, U.S. public domain.
 * Live part (keyless, five calls): RUN_USGS_EARTHQUAKES_LIVE=1 npx jest src/adapters/intl/usgs-earthquakes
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
const SLUG = 'usgs-earthquakes';
const REGION = 'intl';
const BASE = 'https://earthquake.usgs.gov';
const PREFIX = 'usgs_earthquakes_';
const ENV_VARS: string[] = [];
// Tools installed switched off.
const OFF: string[] = [];
// name: [method, path, required arguments]
const TOOLS: Record<string, [string, string, string[]]> = {
  usgs_earthquakes_search_events: ['GET', '/fdsnws/event/1/query', []],
  usgs_earthquakes_count_events: ['GET', '/fdsnws/event/1/count', []],
  usgs_earthquakes_get_event: ['GET', '/fdsnws/event/1/query', ['eventid']],
  usgs_earthquakes_get_feed: ['GET', '/earthquakes/feed/v1.0/summary/{magnitude}_{period}.geojson', ['magnitude', 'period']],
  usgs_earthquakes_get_catalog_info: ['GET', '/fdsnws/event/1/application.json', []],
};

describe('usgs-earthquakes adapter: static spec conformance', () => {
  it('has the expected envelope and authentication', () => {
    expect(a.slug).toBe(SLUG);
    expect(a.region).toBe(REGION);
    expect(a.icon).toBe(SLUG);
    expect(a.category).toBe('data');
    expect(a.requiredEnvVars).toEqual([]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('NONE');
    expect(a.connector.authConfig).toBeUndefined();
    expect(a.connector.headers?.['User-Agent']).toBe('AnythingMCP (support@anythingmcp.com)');
    for (const alias of a.aliases ?? []) expect(alias.length).toBeLessThanOrEqual(40);
  });

  it('probes with a read tool and arguments it declares', () => {
    const p = a.probe!;
    const t = tool(p.tool);
    expect(t.enabled).toBeUndefined();
    const props = Object.keys(t.parameters?.properties ?? {});
    for (const k of Object.keys(p.params ?? {})) expect(props).toContain(k);
    for (const r of t.parameters?.required ?? []) expect(Object.keys(p.params ?? {})).toContain(r);
    expect(a.probe).toEqual({ tool: 'usgs_earthquakes_get_feed', params: { magnitude: 'significant', period: 'month' } });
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

  it('is read-only and stays on earthquake.usgs.gov', () => {
    for (const t of a.tools) {
      expect(`${t.name}:${t.endpointMapping.method}`).toBe(`${t.name}:GET`);
      expect(t.endpointMapping.path.startsWith('/')).toBe(true);
    }
  });

  it('asks the event service for GeoJSON', () => {
    for (const name of ['usgs_earthquakes_search_events', 'usgs_earthquakes_count_events', 'usgs_earthquakes_get_event']) {
      expect(`${name}:${tool(name).endpointMapping.queryParams?.format}`).toBe(`${name}:geojson`);
    }
  });

  it('checks argument formats before calling', () => {
    const feed = tool('usgs_earthquakes_get_feed').parameters!.properties!;
    expect(feed.magnitude.enum).toEqual(['significant', '4.5', '2.5', '1.0', 'all']);
    expect(feed.period.enum).toEqual(['hour', 'day', 'week', 'month']);
    const id = new RegExp(tool('usgs_earthquakes_get_event').parameters!.properties!.eventid.pattern!);
    for (const ok of ['us6000uei4', 'nn00927657', 'ci40123456']) expect(id.test(ok)).toBe(true);
    for (const bad of ['us6000uei4/../x', 'US 6000', 'a?b=c']) expect(id.test(bad)).toBe(false);
    const time = new RegExp(tool('usgs_earthquakes_search_events').parameters!.properties!.starttime.pattern!);
    for (const ok of ['2026-01-01', '2026-01-01T00:00:00', '2026-01-01T12:30:00Z']) expect(time.test(ok)).toBe(true);
    for (const bad of ['yesterday', '01/02/2026', '2026-1-1']) expect(time.test(bad)).toBe(false);
    const search = tool('usgs_earthquakes_search_events').parameters!.properties!;
    expect(search.orderby.enum).toEqual(['time', 'time-asc', 'magnitude', 'magnitude-asc']);
    expect(search.alertlevel.enum).toEqual(['green', 'yellow', 'orange', 'red']);
  });
});

const live = process.env.RUN_USGS_EARTHQUAKES_LIVE === '1' ? describe : describe.skip;
live('usgs-earthquakes adapter: live (keyless, read-only)', () => {
  const get = async (path: string) => (await fetch(`${BASE}${path}`, { headers: { Accept: 'application/json', 'User-Agent': 'AnythingMCP (support@anythingmcp.com)' } })).json();
  it('reads a feed, searches, counts, follows an event and lists catalog values', async () => {
    const feed = (await get('/earthquakes/feed/v1.0/summary/significant_month.geojson')) as { type: string; metadata: { count: number }; features: unknown[] };
    expect(feed.type).toBe('FeatureCollection');
    expect(feed.features).toHaveLength(feed.metadata.count);
    const found = (await get('/fdsnws/event/1/query?format=geojson&minmagnitude=6&starttime=2026-01-01&endtime=2026-06-30&limit=2&orderby=magnitude')) as {
      features: { id: string; properties: { mag: number }; geometry: { coordinates: number[] } }[];
    };
    expect(found.features).toHaveLength(2);
    expect(found.features[0].properties.mag).toBeGreaterThanOrEqual(found.features[1].properties.mag);
    expect(found.features[0].geometry.coordinates).toHaveLength(3);
    const counted = (await get('/fdsnws/event/1/count?format=geojson&minmagnitude=6&starttime=2026-01-01&endtime=2026-06-30')) as { count: number; maxAllowed: number };
    expect(counted.count).toBeGreaterThanOrEqual(2);
    expect(counted.maxAllowed).toBe(20000);
    const ev = (await get(`/fdsnws/event/1/query?format=geojson&eventid=${found.features[0].id}`)) as { type: string; id: string; properties: { products: Record<string, unknown> } };
    expect(ev.type).toBe('Feature');
    expect(ev.id).toBe(found.features[0].id);
    expect(Object.keys(ev.properties.products)).toContain('origin');
    const info = (await get('/fdsnws/event/1/application.json')) as { eventtypes: string[]; catalogs: string[] };
    expect(info.eventtypes).toContain('earthquake');
    expect(info.catalogs.length).toBeGreaterThan(0);
  }, 60_000);
});
