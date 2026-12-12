import * as adapter from './dhl-express.json';

/**
 * DHL Express MyDHL API adapter.
 *
 * Static checks always run: the Production and Test hosts offered as
 * choices, Basic authentication with the API key and secret, the x-version
 * header, the account number filled from DHL_EXPRESS_ACCOUNT_NUMBER, every
 * tool's method and path against DHL's MyDHL API OpenAPI document 3.3.1
 * (https://developer.dhl.com/api-reference/dhl-express-mydhl-api), the
 * endpoints known to be in use, and that shipment creation and every
 * pickup booking install switched off.
 *
 * Live checks run only with RUN_DHL_EXPRESS_LIVE=1, against the Test host
 * unless DHL_EXPRESS_API_URL says otherwise. Without credentials they confirm
 * the API refuses wrong ones; with DHL_EXPRESS_API_KEY and
 * DHL_EXPRESS_API_SECRET they validate a delivery address. Nothing is booked.
 *
 *   RUN_DHL_EXPRESS_LIVE=1 DHL_EXPRESS_API_KEY=... DHL_EXPRESS_API_SECRET=... \
 *     npx jest src/adapters/intl/dhl-express.live.spec.ts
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

const PREFIX = 'dhl_express_';
// Method and path of every tool, as the vendor documents them.
const ROUTES: Record<string, [string, string]> = {
  dhl_express_get_rates: ['GET', '/rates'],
  dhl_express_get_rates_multi_piece: ['POST', '/rates'],
  dhl_express_list_products: ['GET', '/products'],
  dhl_express_get_landed_cost: ['POST', '/landed-cost'],
  dhl_express_validate_address: ['GET', '/address-validate'],
  dhl_express_track_shipment: ['GET', '/shipments/{shipment_tracking_number}/tracking'],
  dhl_express_track_shipments: ['GET', '/tracking'],
  dhl_express_get_proof_of_delivery: ['GET', '/shipments/{shipment_tracking_number}/proof-of-delivery'],
  dhl_express_get_document_image: ['GET', '/shipments/{shipment_tracking_number}/get-image'],
  dhl_express_find_service_points: ['GET', '/servicepoints'],
  dhl_express_get_reference_data: ['GET', '/reference-data'],
  dhl_express_create_shipment: ['POST', '/shipments'],
  dhl_express_create_pickup: ['POST', '/pickups'],
  dhl_express_update_pickup: ['PATCH', '/pickups/{dispatch_confirmation_number}'],
  dhl_express_cancel_pickup: ['DELETE', '/pickups/{dispatch_confirmation_number}'],
};
const REQUIRED: Record<string, string[]> = {
  dhl_express_get_rates: ["origin_country_code", "origin_city_name", "destination_country_code", "destination_city_name", "weight", "length", "width", "height", "planned_shipping_date", "is_customs_declarable"],
  dhl_express_get_rates_multi_piece: ["shipper_details", "receiver_details", "planned_shipping_date_and_time", "is_customs_declarable", "packages"],
  dhl_express_list_products: ["origin_country_code", "origin_city_name", "destination_country_code", "destination_city_name", "weight", "length", "width", "height", "planned_shipping_date", "is_customs_declarable"],
  dhl_express_get_landed_cost: ["shipper_details", "receiver_details", "currency_code", "is_customs_declarable", "packages", "items"],
  dhl_express_validate_address: ["type", "country_code"],
  dhl_express_track_shipment: ["shipment_tracking_number"],
  dhl_express_get_proof_of_delivery: ["shipment_tracking_number"],
  dhl_express_get_document_image: ["shipment_tracking_number", "type_code", "pickup_year_and_month"],
  dhl_express_get_reference_data: ["dataset_name"],
  dhl_express_create_shipment: ["shipment"],
  dhl_express_create_pickup: ["pickup"],
  dhl_express_update_pickup: ["dispatch_confirmation_number", "pickup"],
  dhl_express_cancel_pickup: ["dispatch_confirmation_number", "requestor_name", "reason"],
};
// Installed switched off: an administrator turns them on per connector.
const SWITCHED_OFF: string[] = ["dhl_express_create_shipment", "dhl_express_create_pickup", "dhl_express_update_pickup", "dhl_express_cancel_pickup"];
// POST requests that only read (quotes, rate requests, validations).
const READ_POSTS: string[] = ["dhl_express_get_rates_multi_piece", "dhl_express_get_landed_cost"];
// Endpoints known to be in real use, and the tool that covers each.
const KNOWN: Array<[string, string, string]> = [
  ['GET', '/address-validate', 'dhl_express_validate_address'],
  ['GET', '/rates', 'dhl_express_get_rates'],
  ['POST', '/shipments', 'dhl_express_create_shipment'],
  ['GET', '/shipments/{shipment_tracking_number}/tracking', 'dhl_express_track_shipment'],
];

describe('dhl-express adapter: static contract', () => {
  it('declares the catalog envelope and the variables', () => {
    expect(a.slug).toBe('dhl-express');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('logistics');
    expect(a.icon).toBe('dhl');
    expect(a.requiredEnvVars).toEqual(["DHL_EXPRESS_API_URL", "DHL_EXPRESS_API_KEY", "DHL_EXPRESS_API_SECRET", "DHL_EXPRESS_ACCOUNT_NUMBER"]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    for (const name of [...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]) {
      expect(`${name}:${Boolean(a.envVarMeta[name]?.help)}`).toBe(`${name}:true`);
      expect(`${name}:${a.envVarMeta[name]?.secret === true}`).toBe(`${name}:${(["DHL_EXPRESS_API_SECRET"] as string[]).includes(name)}`);
    }
    // An optional variable in a connector header would be sent as the literal placeholder.
    for (const name of a.optionalEnvVars ?? []) expect(JSON.stringify(a.connector.headers ?? {})).not.toContain(name);
  });

  it('checks the credentials with a cheap read and explains the usual refusals', () => {
    expect(a.probe).toEqual({'tool': 'dhl_express_validate_address', 'params': {'type': 'delivery', 'country_code': 'DE', 'postal_code': '53113', 'city_name': 'Bonn', 'strict_validation': false}});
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

  it('offers Production and Test and authenticates with the key and secret', () => {
    expect(a.connector.baseUrl).toBe('{{DHL_EXPRESS_API_URL}}');
    expect(a.envVarMeta.DHL_EXPRESS_API_URL.options?.map((o) => o.value)).toEqual([
      'https://express.api.dhl.com/mydhlapi',
      'https://express.api.dhl.com/mydhlapi/test',
    ]);
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig).toEqual({ username: '{{DHL_EXPRESS_API_KEY}}', password: '{{DHL_EXPRESS_API_SECRET}}' });
    expect(a.connector.headers).toEqual({ Accept: 'application/json', 'x-version': '3.3.1' });
  });

  it('fills the account number from the connector and lets a call override it', () => {
    for (const name of ['dhl_express_get_rates', 'dhl_express_list_products']) {
      expect(tool(name).endpointMapping.queryParams?.accountNumber).toBe('$account_number');
      expect(tool(name).endpointMapping.envDefaults).toEqual({ account_number: 'DHL_EXPRESS_ACCOUNT_NUMBER' });
    }
    for (const name of ['dhl_express_get_rates_multi_piece', 'dhl_express_get_landed_cost']) {
      expect((tool(name).endpointMapping.bodyMapping as { accounts: unknown }).accounts).toEqual([{ typeCode: 'shipper', number: '$account_number' }]);
      expect(tool(name).endpointMapping.envDefaults).toEqual({ account_number: 'DHL_EXPRESS_ACCOUNT_NUMBER' });
    }
  });

  it('passes shipment and pickup requests through in the DHL model', () => {
    expect(tool('dhl_express_create_shipment').endpointMapping.bodyMapping).toEqual({ __merge: '$shipment' });
    expect(tool('dhl_express_create_pickup').endpointMapping.bodyMapping).toEqual({ __merge: '$pickup' });
    expect(tool('dhl_express_update_pickup').endpointMapping.bodyMapping).toEqual({ __merge: '$pickup' });
    for (const name of ['dhl_express_create_shipment', 'dhl_express_create_pickup', 'dhl_express_update_pickup', 'dhl_express_cancel_pickup']) {
      expect(tool(name).annotations?.destructiveHint).toBe(true);
    }
  });
});

const env = process.env;
(env.RUN_DHL_EXPRESS_LIVE === '1' ? describe : describe.skip)('dhl-express adapter: live (read-only)', () => {
  const base = env.DHL_EXPRESS_API_URL ?? 'https://express.api.dhl.com/mydhlapi/test';
  const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  const path = '/address-validate?type=delivery&countryCode=DE&postalCode=53113&cityName=Bonn&strictValidation=false';

  it('refuses wrong credentials with 401', async () => {
    const res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json', 'x-version': '3.3.1', Authorization: basic('not-a-key', 'not-a-secret') } });
    expect(res.status).toBe(401);
  }, 30_000);

  it('validates a delivery address', async () => {
    if (!env.DHL_EXPRESS_API_KEY || !env.DHL_EXPRESS_API_SECRET) throw new Error('Set DHL_EXPRESS_API_KEY and DHL_EXPRESS_API_SECRET for the live check');
    const res = await fetch(`${base}${path}`, {
      headers: { Accept: 'application/json', 'x-version': '3.3.1', Authorization: basic(env.DHL_EXPRESS_API_KEY, env.DHL_EXPRESS_API_SECRET) },
    });
    expect(res.status).toBe(200);
  }, 30_000);
});
