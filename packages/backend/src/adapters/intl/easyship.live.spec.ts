import * as adapter from './easyship.json';

/**
 * Easyship Public API 2024-09 adapter.
 *
 * Static checks always run: the Production and Sandbox hosts offered as
 * choices, the bearer token, every tool's method and path against the
 * OpenAPI definitions on https://developers.easyship.com/reference, the
 * transaction records endpoint known to be in use, and that creating or
 * updating a shipment never buys a label while label purchase,
 * cancellation and the billed address validation install switched off.
 *
 * Live checks run only with RUN_EASYSHIP_LIVE=1. Without a token they confirm
 * the API refuses a wrong one; with EASYSHIP_API_TOKEN (and EASYSHIP_API_URL
 * for Sandbox) they read the account and one page of transaction records.
 *
 *   RUN_EASYSHIP_LIVE=1 EASYSHIP_API_TOKEN=prod_... \
 *     npx jest src/adapters/intl/easyship.live.spec.ts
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
    encodePathParams?: boolean;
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
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string; help?: string; options?: Array<{ value: string; label: string }> }>;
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

const PREFIX = 'easyship_';
// Method and path of every tool, as the vendor documents them.
const ROUTES: Record<string, [string, string]> = {
  easyship_get_account: ['GET', '/account'],
  easyship_get_credit: ['GET', '/account/credit'],
  easyship_list_shipments: ['GET', '/shipments'],
  easyship_get_shipment: ['GET', '/shipments/{easyship_shipment_id}'],
  easyship_list_shipment_trackings: ['GET', '/shipments/trackings'],
  easyship_list_shipment_documents: ['GET', '/shipments/{easyship_shipment_id}/documents'],
  easyship_list_transaction_records: ['GET', '/transaction_records'],
  easyship_list_shipment_transaction_records: ['GET', '/shipments/{easyship_shipment_id}/transaction_records'],
  easyship_request_rates: ['POST', '/rates'],
  easyship_list_couriers: ['GET', '/couriers'],
  easyship_list_courier_services: ['GET', '/courier_services'],
  easyship_list_pickup_slots: ['GET', '/courier_services/{courier_service_id}/pickup_slots'],
  easyship_list_addresses: ['GET', '/addresses'],
  easyship_create_address: ['POST', '/addresses'],
  easyship_validate_address: ['POST', '/addresses/validations'],
  easyship_list_pickups: ['GET', '/pickups'],
  easyship_get_pickup: ['GET', '/pickups/{easyship_pickup_id}'],
  easyship_list_manifests: ['GET', '/manifests'],
  easyship_list_products: ['GET', '/products'],
  easyship_list_boxes: ['GET', '/boxes'],
  easyship_list_item_categories: ['GET', '/item_categories'],
  easyship_list_trackings: ['GET', '/trackings'],
  easyship_create_shipment: ['POST', '/shipments'],
  easyship_update_shipment: ['PATCH', '/shipments/{easyship_shipment_id}'],
  easyship_create_label: ['POST', '/shipments/{easyship_shipment_id}/label'],
  easyship_cancel_shipment: ['POST', '/shipments/{easyship_shipment_id}/cancel'],
};
const REQUIRED: Record<string, string[]> = {
  easyship_get_shipment: ["easyship_shipment_id"],
  easyship_list_shipment_documents: ["easyship_shipment_id", "document_type"],
  easyship_list_shipment_transaction_records: ["easyship_shipment_id"],
  easyship_request_rates: ["origin_address", "destination_address", "parcels"],
  easyship_list_pickup_slots: ["courier_service_id"],
  easyship_create_address: ["line_1", "city", "country_alpha2", "company_name", "contact_name", "contact_phone", "contact_email"],
  easyship_validate_address: ["line_1", "city", "country_alpha2"],
  easyship_get_pickup: ["easyship_pickup_id"],
  easyship_create_shipment: ["destination_address", "parcels"],
  easyship_update_shipment: ["easyship_shipment_id"],
  easyship_create_label: ["easyship_shipment_id"],
  easyship_cancel_shipment: ["easyship_shipment_id"],
};
// Installed switched off: an administrator turns them on per connector.
const SWITCHED_OFF: string[] = ["easyship_validate_address", "easyship_create_label", "easyship_cancel_shipment"];
// POST requests that only read (quotes, rate requests, validations).
const READ_POSTS: string[] = ["easyship_request_rates", "easyship_validate_address"];
// Endpoints known to be in real use, and the tool that covers each.
const KNOWN: Array<[string, string, string]> = [
  ['GET', '/transaction_records', 'easyship_list_transaction_records'],
];

describe('easyship adapter: static contract', () => {
  it('declares the catalog envelope and the variables', () => {
    expect(a.slug).toBe('easyship');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('logistics');
    expect(a.icon).toBe('easyship');
    expect(a.requiredEnvVars).toEqual(["EASYSHIP_API_URL", "EASYSHIP_API_TOKEN"]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    for (const name of [...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]) {
      expect(`${name}:${Boolean(a.envVarMeta[name]?.help)}`).toBe(`${name}:true`);
      expect(`${name}:${a.envVarMeta[name]?.secret === true}`).toBe(`${name}:${(["EASYSHIP_API_TOKEN"] as string[]).includes(name)}`);
    }
    // An optional variable in a connector header would be sent as the literal placeholder.
    for (const name of a.optionalEnvVars ?? []) expect(JSON.stringify(a.connector.headers ?? {})).not.toContain(name);
  });

  it('checks the credentials with a cheap read and explains the usual refusals', () => {
    expect(a.probe).toEqual({'tool': 'easyship_get_account', 'params': {}});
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
      for (const [p, v] of Object.entries(t.endpointMapping.envDefaults ?? {})) {
        expect(props).toContain(p);
        expect(t.parameters?.required ?? []).not.toContain(p);
        expect(envNames.has(v)).toBe(true);
        expect(a.envVarMeta[v]?.secret).not.toBe(true);
      }
    }
  });

  it('installs risky calls switched off and marks reads read-only', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...SWITCHED_OFF].sort());
    for (const t of a.tools) {
      const method = t.endpointMapping.method;
      if (method === 'DELETE') expect(`${t.name}:${t.enabled}`).toBe(`${t.name}:false`);
      const reads = method === 'GET' || READ_POSTS.includes(t.name);
      expect(`${t.name}:${t.annotations?.readOnlyHint === true}`).toBe(`${t.name}:${reads}`);
      if (SWITCHED_OFF.includes(t.name) && !reads) expect(`${t.name}:${t.annotations?.destructiveHint}`).not.toBe(`${t.name}:undefined`);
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

  it('offers Production and Sandbox and sends the token as a bearer', () => {
    expect(a.connector.baseUrl).toBe('{{EASYSHIP_API_URL}}');
    expect(a.envVarMeta.EASYSHIP_API_URL.options?.map((o) => o.value)).toEqual([
      'https://public-api.easyship.com/2024-09',
      'https://public-api-sandbox.easyship.com/2024-09',
    ]);
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{EASYSHIP_API_TOKEN}}' });
    const token = new RegExp(a.envVarMeta.EASYSHIP_API_TOKEN.pattern ?? '');
    expect(token.test('prod_OWsLoYabcdefghijklmnopRf5bh3GdnU=')).toBe(true);
    expect(token.test('sand_458+7pabcdefghijklmnopCRWSLHfIkBIQ=')).toBe(true);
    expect(token.test('Bearer prod_x')).toBe(false);
  });

  it('never buys a label when creating or updating a shipment', () => {
    for (const name of ['easyship_create_shipment', 'easyship_update_shipment']) {
      const body = tool(name).endpointMapping.bodyMapping as { shipping_settings: Record<string, unknown> };
      expect(body.shipping_settings.buy_label).toBe(false);
      expect(body.shipping_settings.buy_label_synchronous).toBe(false);
      expect(Object.keys(tool(name).parameters?.properties ?? {})).not.toContain('shipping_settings');
      expect(Object.keys(tool(name).parameters?.properties ?? {})).not.toContain('insurance');
    }
    expect(tool('easyship_create_label').annotations?.destructiveHint).toBe(true);
  });
});

const env = process.env;
(env.RUN_EASYSHIP_LIVE === '1' ? describe : describe.skip)('easyship adapter: live (read-only)', () => {
  const base = env.EASYSHIP_API_URL ?? 'https://public-api.easyship.com/2024-09';
  it('refuses a wrong token with 401', async () => {
    const res = await fetch(`${base}/account`, { headers: { Accept: 'application/json', Authorization: 'Bearer prod_not-a-token' } });
    expect(res.status).toBe(401);
  }, 30_000);

  it('reads the account and one page of transaction records', async () => {
    if (!env.EASYSHIP_API_TOKEN) throw new Error('Set EASYSHIP_API_TOKEN for the live check');
    const headers = { Accept: 'application/json', Authorization: `Bearer ${env.EASYSHIP_API_TOKEN}` };
    expect((await fetch(`${base}/account`, { headers })).status).toBe(200);
    expect((await fetch(`${base}/transaction_records?per_page=1&days_from_now=30`, { headers })).status).toBe(200);
  }, 60_000);
});
