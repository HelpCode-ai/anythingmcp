import * as adapter from './bosta.json';

/**
 * Bosta API adapter (Egypt).
 *
 * Static checks always run: the raw API key in the Authorization header,
 * every tool's method and path against Bosta's published API reference
 * (https://docs.bosta.co/api), the endpoints known to be in use, the error
 * rules for refused keys and success:false answers, and that creating
 * deliveries and pickups, terminating deliveries and cancelling pickups
 * install switched off.
 *
 * Live checks run only with RUN_BOSTA_LIVE=1. Without a key they read the
 * public city list and confirm the API refuses a made-up key; with
 * BOSTA_API_KEY they read the pickup locations of the account.
 *
 *   RUN_BOSTA_LIVE=1 BOSTA_API_KEY=... npx jest src/adapters/eg/bosta.live.spec.ts
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters?: { properties?: Record<string, { description?: string; default?: unknown }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: unknown;
    headers?: Record<string, unknown>;
    envDefaults?: Record<string, string>;
  };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  description: string;
  instructions: string;
  prerequisites?: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string; help?: string }>;
  verifyHints: Record<string, string | { hint: string; field?: string }>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers?: Record<string, string>; config?: Record<string, unknown> };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};
// Every argument a tool reads: {path} segments, "$arg" values and "${arg}" inside strings.
const used = (t: Tool) => {
  const m = t.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.replace(/\{\{\w+\}\}/g, '').matchAll(/\{(\w+)\}/g)) out.add(p);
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
const prose = (text: string) => text.replace(/`[^`]*`/g, '');
const hintText = (h: string | { hint: string }) => (typeof h === 'string' ? h : h.hint);

const PREFIX = 'bosta_';
// Method and path of every tool, as the vendor documents them.
const ROUTES: Record<string, [string, string]> = {
  bosta_get_delivery: ["GET", "/deliveries/business/{tracking_number}"],
  bosta_search_deliveries: ["POST", "/deliveries/search"],
  bosta_get_delivery_analytics: ["GET", "/deliveries/analytics/total-deliveries"],
  bosta_print_awb: ["POST", "/deliveries/mass-awb"],
  bosta_create_delivery: ["POST", "/deliveries"],
  bosta_update_delivery: ["PUT", "/deliveries/business/{tracking_number}"],
  bosta_terminate_delivery: ["DELETE", "/deliveries/business/{tracking_number}/terminate"],
  bosta_list_cities: ["GET", "/cities"],
  bosta_get_city: ["GET", "/cities/{city_id}"],
  bosta_list_city_zones: ["GET", "/cities/{city_id}/zones"],
  bosta_list_city_districts: ["GET", "/cities/{city_id}/districts"],
  bosta_list_all_districts: ["GET", "/cities/getAllDistricts"],
  bosta_list_pickup_locations: ["GET", "/pickup-locations"],
  bosta_get_pickup_location: ["GET", "/pickup-locations/{location_id}"],
  bosta_create_pickup_location: ["POST", "/pickup-locations"],
  bosta_list_pickups: ["GET", "/pickups"],
  bosta_search_pickups: ["GET", "/pickups/search"],
  bosta_get_pickup: ["GET", "/pickups/{pickup_id}"],
  bosta_get_pickup_dates: ["GET", "/pickups/available-dates"],
  bosta_create_pickup: ["POST", "/pickups"],
  bosta_update_pickup: ["PUT", "/pickups/{pickup_id}"],
  bosta_cancel_pickup: ["DELETE", "/pickups/{pickup_id}"],
  bosta_estimate_shipping_fees: ["GET", "/pricing/shipment/calculator"],
  bosta_estimate_insurance_fee: ["GET", "/pricing/insuranceFeeEstimate"],
  bosta_list_products: ["POST", "/products/list"],
  bosta_get_international_order: ["GET", "/international-order/{order_id}"],
};
const REQUIRED: Record<string, string[]> = {
  bosta_get_delivery: ["tracking_number"],
  bosta_print_awb: ["tracking_numbers"],
  bosta_create_delivery: ["type", "cod", "receiver"],
  bosta_update_delivery: ["tracking_number"],
  bosta_terminate_delivery: ["tracking_number"],
  bosta_get_city: ["city_id"],
  bosta_list_city_zones: ["city_id"],
  bosta_list_city_districts: ["city_id"],
  bosta_get_pickup_location: ["location_id"],
  bosta_create_pickup_location: ["location_name", "address", "contacts"],
  bosta_get_pickup: ["pickup_id"],
  bosta_create_pickup: ["business_location_id", "scheduled_date"],
  bosta_update_pickup: ["pickup_id"],
  bosta_cancel_pickup: ["pickup_id"],
  bosta_estimate_shipping_fees: ["pickup_city", "drop_off_city"],
  bosta_estimate_insurance_fee: ["goods_value"],
  bosta_get_international_order: ["order_id"],
};
// Installed switched off: an administrator turns them on per connector.
const SWITCHED_OFF: string[] = ["bosta_create_delivery", "bosta_terminate_delivery", "bosta_create_pickup", "bosta_cancel_pickup"];
// POST requests that only read.
const READ_POSTS: string[] = ["bosta_search_deliveries", "bosta_print_awb", "bosta_list_products"];
// Endpoints known to be in real use, and the tool that covers each.
const KNOWN: Array<[string, string, string]> = [
  ["GET", "/deliveries/business/{tracking_number}", "bosta_get_delivery"],  // tracking by tracking number
  ["POST", "/deliveries/search", "bosta_search_deliveries"],
];

describe('bosta adapter: static contract', () => {
  it('declares the catalog envelope and the variables', () => {
    expect(a.slug).toBe('bosta');
    expect(a.region).toBe('eg');
    expect(a.category).toBe('logistics');
    expect(a.icon).toBe('bosta');
    expect(a.requiredEnvVars).toEqual(["BOSTA_API_KEY"]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    for (const name of a.requiredEnvVars) {
      expect(`${name}:${Boolean(a.envVarMeta[name]?.help)}`).toBe(`${name}:true`);
      expect(`${name}:${a.envVarMeta[name]?.secret === true}`).toBe(`${name}:${(["BOSTA_API_KEY"] as string[]).includes(name)}`);
    }
  });

  it('checks the credentials with a cheap read and explains the usual refusals', () => {
    expect(a.probe).toEqual({"tool": "bosta_list_pickup_locations", "params": {}});
    const probe = tool(a.probe.tool);
    expect(probe.enabled).toBeUndefined();
    expect(probe.annotations?.readOnlyHint).toBe(true);
    for (const key of ['401', '403', '404', 'rate_limited']) expect(`${key}:${Boolean(a.verifyHints[key])}`).toBe(`${key}:true`);
  });

  it('maps every tool to its documented method and path', () => {
    expect(a.tools.map((t) => t.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const t of a.tools) {
      expect(`${t.name} ${t.endpointMapping.method} ${t.endpointMapping.path}`).toBe(`${t.name} ${ROUTES[t.name][0]} ${ROUTES[t.name][1]}`);
      expect(`${t.name}:${JSON.stringify(t.parameters?.required ?? [])}`).toBe(`${t.name}:${JSON.stringify(REQUIRED[t.name] ?? [])}`);
    }
  });

  it('covers the endpoints known to be in real use', () => {
    for (const [method, path, name] of KNOWN) expect(`${name} ${tool(name).endpointMapping.method} ${tool(name).endpointMapping.path}`).toBe(`${name} ${method} ${path}`);
  });

  it('prefixes every tool, sends every declared parameter, declares every argument it reads and requires its path parameters', () => {
    const envNames = new Set([...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]);
    expect(new Set(a.tools.map((t) => t.name)).size).toBe(a.tools.length);
    for (const t of a.tools) {
      expect(t.name.startsWith(PREFIX)).toBe(true);
      expect(t.description.length).toBeGreaterThanOrEqual(60);
      const u = used(t);
      const props = Object.keys(t.parameters?.properties ?? {});
      for (const p of props) {
        expect(`${t.name}:${p}:${u.has(p)}`).toBe(`${t.name}:${p}:true`);
        expect(`${t.name}:${p}:${Boolean(t.parameters?.properties?.[p]?.description)}`).toBe(`${t.name}:${p}:true`);
      }
      for (const p of u) expect(`${t.name}:${p}:${props.includes(p) || envNames.has(p)}`).toBe(`${t.name}:${p}:true`);
      for (const [, p] of t.endpointMapping.path.replace(/\{\{\w+\}\}/g, '').matchAll(/\{(\w+)\}/g)) expect(t.parameters?.required ?? []).toContain(p);
    }
  });

  it('installs risky calls switched off and marks reads read-only', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...SWITCHED_OFF].sort());
    for (const t of a.tools) {
      const method = t.endpointMapping.method;
      if (method === 'DELETE') expect(`${t.name}:${t.enabled}`).toBe(`${t.name}:false`);
      const reads = method === 'GET' || READ_POSTS.includes(t.name);
      expect(`${t.name}:${t.annotations?.readOnlyHint === true}`).toBe(`${t.name}:${reads}`);
      if (SWITCHED_OFF.includes(t.name) && !reads) expect(`${t.name}:${t.annotations?.destructiveHint}`).toBe(`${t.name}:true`);
    }
  });

  it('names every tool in the instructions and keeps the texts MDX-safe', () => {
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(a.instructions.length).toBeGreaterThanOrEqual(800);
    const texts = [a.description, a.instructions, a.prerequisites ?? '', ...Object.values(a.verifyHints).map(hintText)];
    for (const t of a.tools) {
      texts.push(t.description);
      for (const p of Object.values(t.parameters?.properties ?? {})) texts.push(p.description ?? '');
    }
    for (const text of texts) expect(prose(text)).not.toMatch(/[{}<]/);
    expect(JSON.stringify(a)).not.toMatch(/\u2014/);
  });

  it('sends the raw API key and reads Bosta error answers', () => {
    expect(a.connector.baseUrl).toBe('https://app.bosta.co/api/v2');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'Authorization', apiKey: '{{BOSTA_API_KEY}}' });
    expect(a.connector.config?.errorWhen).toEqual([
      { path: 'errorCode', in: [1028, 1007], messagePath: 'message', status: 401 },
      { path: 'success', equals: false, messagePath: 'message', status: 400 },
    ]);
  });

  it('builds the delivery search, AWB and create bodies as the API expects', () => {
    expect(tool('bosta_search_deliveries').endpointMapping.bodyMapping).toMatchObject({ trackingNumbers: '$tracking_numbers', pageNumber: '$page_number', pageLimit: '$page_limit' });
    expect(tool('bosta_print_awb').endpointMapping.bodyMapping).toEqual({ trackingNumbers: '$tracking_numbers', requestedAwbType: '$awb_type', lang: '$lang' });
    expect(tool('bosta_create_delivery').endpointMapping.queryParams).toEqual({ apiVersion: '1' });
    expect(tool('bosta_create_delivery').endpointMapping.bodyMapping).toMatchObject({ type: '$type', cod: '$cod', receiver: '$receiver', dropOffAddress: '$drop_off_address' });
  });
});

const env = process.env;
(env.RUN_BOSTA_LIVE === '1' ? describe : describe.skip)('bosta adapter: live (read-only)', () => {
  it('reads the public city list without a key', async () => {
    const res = await fetch('https://app.bosta.co/api/v2/cities?countryId=60e4482c7cb7d4bc4849c4d5', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
  }, 30_000);

  it('refuses a made-up key', async () => {
    const res = await fetch('https://app.bosta.co/api/v2/pickup-locations', { headers: { Accept: 'application/json', Authorization: 'not-a-key' } });
    expect([401, 403]).toContain(res.status);
  }, 30_000);

  it('reads the pickup locations of the account', async () => {
    if (!env.BOSTA_API_KEY) throw new Error('Set BOSTA_API_KEY for the live check');
    const res = await fetch('https://app.bosta.co/api/v2/pickup-locations', { headers: { Accept: 'application/json', Authorization: env.BOSTA_API_KEY } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
  }, 30_000);
});
