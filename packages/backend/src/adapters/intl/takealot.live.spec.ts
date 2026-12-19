import * as adapter from './takealot.json';

/**
 * Takealot Marketplace API adapter (Takealot Seller API).
 *
 * Static checks always run: the X-API-Key header, every tool's method and
 * path against Takealot's published reference
 * (https://marketplace-api.takealot.com/v1/docs), the endpoints known to be
 * in use, the offer update bodies, and that batch offer changes install
 * switched off.
 *
 * Live checks run only with RUN_TAKEALOT_LIVE=1. Without a key they read the
 * public status endpoint and confirm the API refuses a made-up key; with
 * TAKEALOT_API_KEY they read the seller account.
 *
 *   RUN_TAKEALOT_LIVE=1 TAKEALOT_API_KEY=... npx jest src/adapters/intl/takealot.live.spec.ts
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

const PREFIX = 'takealot_';
// Method and path of every tool, as the vendor documents them.
const ROUTES: Record<string, [string, string]> = {
  takealot_get_seller: ["GET", "/seller"],
  takealot_list_offers: ["GET", "/offers"],
  takealot_get_offer: ["GET", "/offers/{offer_id}"],
  takealot_get_offer_by_sku: ["GET", "/offers/by_sku/{sku}"],
  takealot_get_offer_by_barcode: ["GET", "/offers/by_barcode/{barcode}"],
  takealot_get_offer_charges: ["GET", "/offers/{offer_id}/charges"],
  takealot_create_offer: ["POST", "/offers"],
  takealot_update_offer: ["PATCH", "/offers/{offer_id}"],
  takealot_update_offer_by_sku: ["PATCH", "/offers/by_sku/{sku}"],
  takealot_update_offer_by_barcode: ["PATCH", "/offers/by_barcode/{barcode}"],
  takealot_create_offer_batch: ["POST", "/offers/batch"],
  takealot_get_offer_batch: ["GET", "/offers/batch/{batch_id}"],
  takealot_list_sales: ["GET", "/sales"],
  takealot_list_transactions: ["GET", "/transactions"],
  takealot_get_balances: ["GET", "/balances"],
  takealot_list_shipments: ["GET", "/shipments"],
  takealot_get_shipment: ["GET", "/shipments/{shipment_id}"],
  takealot_list_returns: ["GET", "/returns"],
  takealot_get_return: ["GET", "/returns/{return_id}"],
  takealot_list_enabled_regions: ["GET", "/facilities/get_enabled_regions"],
};
const REQUIRED: Record<string, string[]> = {
  takealot_get_offer: ["offer_id"],
  takealot_get_offer_by_sku: ["sku"],
  takealot_get_offer_by_barcode: ["barcode"],
  takealot_get_offer_charges: ["offer_id"],
  takealot_create_offer: ["barcode"],
  takealot_update_offer: ["offer_id"],
  takealot_update_offer_by_sku: ["sku"],
  takealot_update_offer_by_barcode: ["barcode"],
  takealot_create_offer_batch: ["offers"],
  takealot_get_offer_batch: ["batch_id"],
  takealot_get_shipment: ["shipment_id"],
  takealot_get_return: ["return_id"],
};
// Installed switched off: an administrator turns them on per connector.
const SWITCHED_OFF: string[] = ["takealot_create_offer_batch"];
// POST requests that only read.
const READ_POSTS: string[] = [];
// Endpoints known to be in real use, and the tool that covers each.
const KNOWN: Array<[string, string, string]> = [
  ["GET", "/sales", "takealot_list_sales"],
  ["GET", "/offers", "takealot_list_offers"],
  ["GET", "/offers/{offer_id}", "takealot_get_offer"],
  ["GET", "/shipments", "takealot_list_shipments"],
  ["GET", "/transactions", "takealot_list_transactions"],
  ["GET", "/balances", "takealot_get_balances"],
  ["GET", "/returns", "takealot_list_returns"],
  ["GET", "/offers/by_sku/{sku}", "takealot_get_offer_by_sku"],
  ["GET", "/seller", "takealot_get_seller"],
  ["GET", "/returns/{return_id}", "takealot_get_return"],
  ["PATCH", "/offers/by_barcode/{barcode}", "takealot_update_offer_by_barcode"],
  ["PATCH", "/offers/by_sku/{sku}", "takealot_update_offer_by_sku"],
  ["GET", "/offers/{offer_id}/charges", "takealot_get_offer_charges"],
  ["POST", "/offers", "takealot_create_offer"],
  ["GET", "/offers/batch/{batch_id}", "takealot_get_offer_batch"],
  ["POST", "/offers/batch", "takealot_create_offer_batch"],
  ["GET", "/facilities/get_enabled_regions", "takealot_list_enabled_regions"],
  ["GET", "/shipments/{shipment_id}", "takealot_get_shipment"],
  ["PATCH", "/offers/{offer_id}", "takealot_update_offer"],
  ["GET", "/offers/by_barcode/{barcode}", "takealot_get_offer_by_barcode"],
];

describe('takealot adapter: static contract', () => {
  it('declares the catalog envelope and the variables', () => {
    expect(a.slug).toBe('takealot');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('e-commerce');
    expect(a.icon).toBe('takealot');
    expect(a.requiredEnvVars).toEqual(["TAKEALOT_API_KEY"]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    for (const name of a.requiredEnvVars) {
      expect(`${name}:${Boolean(a.envVarMeta[name]?.help)}`).toBe(`${name}:true`);
      expect(`${name}:${a.envVarMeta[name]?.secret === true}`).toBe(`${name}:${(["TAKEALOT_API_KEY"] as string[]).includes(name)}`);
    }
  });

  it('checks the credentials with a cheap read and explains the usual refusals', () => {
    expect(a.probe).toEqual({"tool": "takealot_get_seller", "params": {"fields": ["seller_id"]}});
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

  it('sends the key in X-API-Key', () => {
    expect(a.connector.baseUrl).toBe('https://marketplace-api.takealot.com/v1');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'X-API-Key', apiKey: '{{TAKEALOT_API_KEY}}' });
  });

  it('sends the same update body for an offer found by id, SKU or barcode', () => {
    const body = { selling_price: '$selling_price', rrp: '$rrp', minimum_leadtime_days: '$minimum_leadtime_days', seller_warehouse_stock: '$seller_warehouse_stock', sku: '$new_sku' };
    for (const name of ['takealot_update_offer', 'takealot_update_offer_by_sku', 'takealot_update_offer_by_barcode']) {
      expect(tool(name).endpointMapping.bodyMapping).toEqual(body);
      expect(tool(name).enabled).toBeUndefined();
    }
  });
});

const env = process.env;
(env.RUN_TAKEALOT_LIVE === '1' ? describe : describe.skip)('takealot adapter: live (read-only)', () => {
  it('answers the public status check', async () => {
    const res = await fetch('https://marketplace-api.takealot.com/v1/status', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('ok');
  }, 30_000);

  it('refuses a made-up key', async () => {
    const res = await fetch('https://marketplace-api.takealot.com/v1/seller', { headers: { Accept: 'application/json', 'X-API-Key': 'not-a-key' } });
    expect([401, 403]).toContain(res.status);
  }, 30_000);

  it('reads the seller account', async () => {
    if (!env.TAKEALOT_API_KEY) throw new Error('Set TAKEALOT_API_KEY for the live check');
    const res = await fetch('https://marketplace-api.takealot.com/v1/seller?fields=seller_id', { headers: { Accept: 'application/json', 'X-API-Key': env.TAKEALOT_API_KEY } });
    expect(res.status).toBe(200);
  }, 30_000);
});
