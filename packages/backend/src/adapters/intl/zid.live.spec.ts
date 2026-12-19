import * as adapter from './zid.json';

/**
 * Zid Merchant API adapter (Saudi Arabia).
 *
 * Static checks always run: both tokens on every call (Authorization bearer
 * plus the store's manager token as X-Manager-Token and Access-Token) and
 * the Store-Id header, the Role header on product and location calls, every
 * tool's method and path against Zid's published reference
 * (https://docs.zid.sa/), the endpoints known to be in use, and that order
 * status changes and bulk stock updates install switched off.
 *
 * Live checks run only with RUN_ZID_LIVE=1. Without tokens they confirm the
 * API refuses a made-up token; with ZID_AUTHORIZATION_TOKEN,
 * ZID_MANAGER_TOKEN and ZID_STORE_ID they read one order and one product.
 *
 *   RUN_ZID_LIVE=1 ZID_AUTHORIZATION_TOKEN=... ZID_MANAGER_TOKEN=... ZID_STORE_ID=... \
 *     npx jest src/adapters/intl/zid.live.spec.ts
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

const PREFIX = 'zid_';
// Method and path of every tool, as the vendor documents them.
const ROUTES: Record<string, [string, string]> = {
  zid_get_store: ["GET", "/v1/managers/account/store"],
  zid_list_orders: ["GET", "/v1/managers/store/orders"],
  zid_get_order: ["GET", "/v1/managers/store/orders/{order_id}/view"],
  zid_list_order_credit_notes: ["GET", "/v1/managers/store/orders/{order_id}/credit-notes"],
  zid_list_order_statuses: ["GET", "/v1/managers/store/orders/custom-statuses"],
  zid_get_orders_highlights: ["GET", "/v1/managers/store/orders/highlights"],
  zid_change_order_status: ["POST", "/v1/managers/store/orders/{order_id}/change-order-status"],
  zid_add_order_comment: ["POST", "/v1/managers/store/orders/{order_id}/add-order-comment"],
  zid_list_products: ["GET", "/v1/products/"],
  zid_get_product: ["GET", "/v1/products/{product_id}/"],
  zid_update_product: ["PATCH", "/v1/products/{product_id}/"],
  zid_list_product_stocks: ["GET", "/v1/products/{product_id}/stocks/"],
  zid_update_product_stock: ["PATCH", "/v1/products/{product_id}/stocks/{stock_id}/"],
  zid_update_location_stock: ["POST", "/v1/locations/{location_id}/stock-update/"],
  zid_list_locations: ["GET", "/v1/locations/"],
  zid_get_location: ["GET", "/v1/locations/{location_id}/"],
  zid_list_categories: ["GET", "/v1/managers/store/categories"],
  zid_get_category: ["GET", "/v1/managers/store/categories/{category_id}/view"],
  zid_list_customers: ["GET", "/v1/managers/store/customers"],
  zid_get_customer: ["GET", "/v1/managers/store/customers/{customer_id}"],
  zid_list_abandoned_carts: ["GET", "/v1/managers/store/abandoned-carts"],
  zid_get_abandoned_cart: ["GET", "/v1/managers/store/abandoned-carts/{cart_id}"],
  zid_list_coupons: ["GET", "/v1/managers/store/coupons"],
  zid_get_coupon: ["GET", "/v1/managers/store/coupons/{coupon_id}/view"],
  zid_list_shipping_methods: ["GET", "/v1/managers/store/delivery-options"],
  zid_list_product_reviews: ["GET", "/v1/managers/store/reviews/product"],
};
const REQUIRED: Record<string, string[]> = {
  zid_get_order: ["order_id"],
  zid_list_order_credit_notes: ["order_id"],
  zid_change_order_status: ["order_id", "order_status"],
  zid_add_order_comment: ["order_id", "comment"],
  zid_get_product: ["product_id"],
  zid_update_product: ["product_id"],
  zid_list_product_stocks: ["product_id"],
  zid_update_product_stock: ["product_id", "stock_id"],
  zid_update_location_stock: ["location_id", "updates"],
  zid_get_location: ["location_id"],
  zid_get_category: ["category_id"],
  zid_get_customer: ["customer_id"],
  zid_get_abandoned_cart: ["cart_id"],
  zid_get_coupon: ["coupon_id"],
};
// Installed switched off: an administrator turns them on per connector.
const SWITCHED_OFF: string[] = ["zid_change_order_status", "zid_update_location_stock"];
// POST requests that only read.
const READ_POSTS: string[] = [];
// Endpoints known to be in real use, and the tool that covers each.
const KNOWN: Array<[string, string, string]> = [
  ["GET", "/v1/managers/store/orders", "zid_list_orders"],
  ["GET", "/v1/products/", "zid_list_products"],
  ["GET", "/v1/products/{product_id}/", "zid_get_product"],
  ["GET", "/v1/managers/store/orders/{order_id}/view", "zid_get_order"],  // documented path; the same path without /view is not documented
];

describe('zid adapter: static contract', () => {
  it('declares the catalog envelope and the variables', () => {
    expect(a.slug).toBe('zid');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('e-commerce');
    expect(a.icon).toBe('zid');
    expect(a.requiredEnvVars).toEqual(["ZID_AUTHORIZATION_TOKEN", "ZID_MANAGER_TOKEN", "ZID_STORE_ID"]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    for (const name of a.requiredEnvVars) {
      expect(`${name}:${Boolean(a.envVarMeta[name]?.help)}`).toBe(`${name}:true`);
      expect(`${name}:${a.envVarMeta[name]?.secret === true}`).toBe(`${name}:${(["ZID_AUTHORIZATION_TOKEN", "ZID_MANAGER_TOKEN"] as string[]).includes(name)}`);
    }
  });

  it('checks the credentials with a cheap read and explains the usual refusals', () => {
    expect(a.probe).toEqual({"tool": "zid_list_orders", "params": {"page": 1, "per_page": 1, "payload_type": "tiny"}});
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

  it('sends both tokens and the store id on every call', () => {
    expect(a.connector.baseUrl).toBe('https://api.zid.sa');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({
      headerName: 'Authorization',
      apiKey: 'Bearer {{ZID_AUTHORIZATION_TOKEN}}',
      extraHeaders: { 'X-Manager-Token': '{{ZID_MANAGER_TOKEN}}', 'Access-Token': '{{ZID_MANAGER_TOKEN}}', 'Store-Id': '{{ZID_STORE_ID}}' },
    });
    expect(a.connector.headers).toEqual({ Accept: 'application/json', 'Accept-Language': 'en' });
    for (const t of a.tools) expect(t.endpointMapping.path.startsWith('/v1/')).toBe(true);
  });

  it('sends Role: Manager on product and location calls', () => {
    for (const t of a.tools.filter((x) => /^\/v1\/(products|locations)\//.test(x.endpointMapping.path))) {
      expect(`${t.name}:${JSON.stringify(t.endpointMapping.headers)}`).toBe(`${t.name}:${JSON.stringify({ Role: 'Manager' })}`);
    }
  });

  it('sends the location stock lines as the top-level array', () => {
    expect(tool('zid_update_location_stock').endpointMapping.bodyMapping).toEqual({ __raw: '$updates' });
  });
});

const env = process.env;
(env.RUN_ZID_LIVE === '1' ? describe : describe.skip)('zid adapter: live (read-only)', () => {
  const headers = () => ({
    Accept: 'application/json',
    'Accept-Language': 'en',
    Authorization: `Bearer ${env.ZID_AUTHORIZATION_TOKEN}`,
    'X-Manager-Token': env.ZID_MANAGER_TOKEN as string,
    'Access-Token': env.ZID_MANAGER_TOKEN as string,
    'Store-Id': env.ZID_STORE_ID as string,
  });

  it('refuses a made-up token', async () => {
    const res = await fetch('https://api.zid.sa/v1/managers/store/orders?page=1&per_page=1', {
      headers: { Accept: 'application/json', Authorization: 'Bearer not-a-token', 'X-Manager-Token': 'not-a-token' },
    });
    expect([401, 403]).toContain(res.status);
  }, 30_000);

  it('reads one order and one product', async () => {
    if (!env.ZID_AUTHORIZATION_TOKEN || !env.ZID_MANAGER_TOKEN || !env.ZID_STORE_ID) throw new Error('Set ZID_AUTHORIZATION_TOKEN, ZID_MANAGER_TOKEN and ZID_STORE_ID for the live check');
    const orders = await fetch('https://api.zid.sa/v1/managers/store/orders?page=1&per_page=1&payload_type=tiny', { headers: headers() });
    expect(orders.status).toBe(200);
    const products = await fetch('https://api.zid.sa/v1/products/?page=1&page_size=1', { headers: { ...headers(), Role: 'Manager' } });
    expect(products.status).toBe(200);
  }, 30_000);
});
