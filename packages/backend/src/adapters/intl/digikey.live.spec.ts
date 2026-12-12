import * as adapter from './digikey.json';

/**
 * DigiKey Product Information API v4 adapter.
 *
 * Static checks always run: the client-credentials token request at
 * api.digikey.com/v1/oauth2/token, the X-DIGIKEY-Client-Id header on every
 * call, the locale and account headers (sent only when set), every tool's
 * method and path against DigiKey's ProductSearch v4 OpenAPI document
 * (https://developer.digikey.com/products/product-information-v4/productsearch),
 * and that nothing orders, quotes or writes.
 *
 * Live checks run only with RUN_DIGIKEY_LIVE=1. Without credentials they
 * confirm the token endpoint refuses wrong ones; with DIGIKEY_CLIENT_ID and
 * DIGIKEY_CLIENT_SECRET they search one product and read its details.
 *
 *   RUN_DIGIKEY_LIVE=1 DIGIKEY_CLIENT_ID=... DIGIKEY_CLIENT_SECRET=... \
 *     npx jest src/adapters/intl/digikey.live.spec.ts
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

const PREFIX = 'digikey_';
// Method and path of every tool, as the vendor documents them.
const ROUTES: Record<string, [string, string]> = {
  digikey_search_products: ['POST', '/products/v4/search/keyword'],
  digikey_get_product: ['GET', '/products/v4/search/{product_number}/productdetails'],
  digikey_get_product_pricing: ['GET', '/products/v4/search/{product_number}/pricing'],
  digikey_get_price_for_quantity: ['GET', '/products/v4/search/{product_number}/pricingbyquantity/{quantity}'],
  digikey_get_digireel_pricing: ['GET', '/products/v4/search/{product_number}/digireelpricing'],
  digikey_list_substitutions: ['GET', '/products/v4/search/{product_number}/substitutions'],
  digikey_list_recommended_products: ['GET', '/products/v4/search/{product_number}/recommendedproducts'],
  digikey_list_associations: ['GET', '/products/v4/search/{product_number}/associations'],
  digikey_list_alternate_packaging: ['GET', '/products/v4/search/{product_number}/alternatepackaging'],
  digikey_list_product_media: ['GET', '/products/v4/search/{product_number}/media'],
  digikey_list_categories: ['GET', '/products/v4/search/categories'],
  digikey_get_category: ['GET', '/products/v4/search/categories/{category_id}'],
  digikey_list_manufacturers: ['GET', '/products/v4/search/manufacturers'],
};
const REQUIRED: Record<string, string[]> = {
  digikey_get_product: ["product_number"],
  digikey_get_product_pricing: ["product_number"],
  digikey_get_price_for_quantity: ["product_number", "quantity"],
  digikey_get_digireel_pricing: ["product_number", "quantity"],
  digikey_list_substitutions: ["product_number"],
  digikey_list_recommended_products: ["product_number"],
  digikey_list_associations: ["product_number"],
  digikey_list_alternate_packaging: ["product_number"],
  digikey_list_product_media: ["product_number"],
  digikey_get_category: ["category_id"],
};
// Installed switched off: an administrator turns them on per connector.
const SWITCHED_OFF: string[] = [];
// POST requests that only read (quotes, rate requests, validations).
const READ_POSTS: string[] = ["digikey_search_products"];
// Endpoints known to be in real use, and the tool that covers each.
const KNOWN: Array<[string, string, string]> = [
  ['GET', '/products/v4/search/{product_number}/productdetails', 'digikey_get_product'],
];

describe('digikey adapter: static contract', () => {
  it('declares the catalog envelope and the variables', () => {
    expect(a.slug).toBe('digikey');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('e-commerce');
    expect(a.icon).toBe('digikey');
    expect(a.requiredEnvVars).toEqual(["DIGIKEY_CLIENT_ID", "DIGIKEY_CLIENT_SECRET"]);
    expect(a.optionalEnvVars ?? []).toEqual(["DIGIKEY_LOCALE_SITE", "DIGIKEY_LOCALE_CURRENCY", "DIGIKEY_LOCALE_LANGUAGE", "DIGIKEY_ACCOUNT_ID"]);
    expect(a.connector.type).toBe('REST');
    for (const name of [...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]) {
      expect(`${name}:${Boolean(a.envVarMeta[name]?.help)}`).toBe(`${name}:true`);
      expect(`${name}:${a.envVarMeta[name]?.secret === true}`).toBe(`${name}:${(["DIGIKEY_CLIENT_SECRET"] as string[]).includes(name)}`);
    }
    // An optional variable in a connector header would be sent as the literal placeholder.
    for (const name of a.optionalEnvVars ?? []) expect(JSON.stringify(a.connector.headers ?? {})).not.toContain(name);
  });

  it('checks the credentials with a cheap read and explains the usual refusals', () => {
    expect(a.probe).toEqual({'tool': 'digikey_search_products', 'params': {'keywords': 'resistor', 'limit': 1, 'sort_field': 'None', 'sort_order': 'Ascending'}});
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

  it('gets a client-credentials token and sends the client id on every call', () => {
    expect(a.connector.baseUrl).toBe('https://api.digikey.com');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      grant: 'client_credentials',
      clientId: '{{DIGIKEY_CLIENT_ID}}',
      clientSecret: '{{DIGIKEY_CLIENT_SECRET}}',
      tokenUrl: 'https://api.digikey.com/v1/oauth2/token',
      tokenAuthMethod: 'client_secret_post',
    });
    expect(a.connector.headers).toEqual({ Accept: 'application/json', 'X-DIGIKEY-Client-Id': '{{DIGIKEY_CLIENT_ID}}' });
  });

  it('sends locale headers only when they have a value, and the account id on pricing calls', () => {
    for (const t of a.tools) {
      const h = t.endpointMapping.headers ?? {};
      expect(`${t.name}:${typeof h['X-DIGIKEY-Locale-Language']}`).toBe(`${t.name}:string`);
      for (const v of Object.values(h)) expect(String(v)).toMatch(/^\$(\w+|\{\w+\})$/);
      if ('site' in (t.parameters?.properties ?? {})) {
        expect(h['X-DIGIKEY-Locale-Site']).toBe('$site');
        expect(h['X-DIGIKEY-Locale-Currency']).toBe('$currency');
        expect(t.endpointMapping.envDefaults).toEqual({ site: 'DIGIKEY_LOCALE_SITE', currency: 'DIGIKEY_LOCALE_CURRENCY' });
      } else {
        expect(h['X-DIGIKEY-Locale-Site']).toBe('${DIGIKEY_LOCALE_SITE}');
        expect(h['X-DIGIKEY-Locale-Currency']).toBe('${DIGIKEY_LOCALE_CURRENCY}');
      }
    }
    const withAccount = a.tools.filter((t) => t.endpointMapping.headers?.['X-DIGIKEY-Account-Id']).map((t) => t.name).sort();
    expect(withAccount).toEqual(['digikey_get_digireel_pricing', 'digikey_get_price_for_quantity', 'digikey_get_product', 'digikey_get_product_pricing']);
    expect(a.envVarMeta.DIGIKEY_LOCALE_LANGUAGE.options?.length).toBe(16);
  });

  it('percent-encodes product numbers in the path', () => {
    for (const t of a.tools) {
      if (t.endpointMapping.path.includes('{product_number}')) expect(`${t.name}:${t.endpointMapping.encodePathParams}`).toBe(`${t.name}:true`);
    }
  });

  it('builds the keyword search body in the DigiKey model', () => {
    expect(tool('digikey_search_products').endpointMapping.bodyMapping).toEqual({
      Keywords: '$keywords',
      Limit: '$limit',
      Offset: '$offset',
      FilterOptionsRequest: {
        ManufacturerFilter: '$manufacturer_filter',
        CategoryFilter: '$category_filter',
        SearchOptions: '$search_options',
        MarketPlaceFilter: '$marketplace_filter',
        MinimumQuantityAvailable: '$minimum_quantity_available',
        ParameterFilterRequest: '$parameter_filter_request',
      },
      SortOptions: { Field: '$sort_field', SortOrder: '$sort_order' },
    });
    for (const t of a.tools) expect(t.endpointMapping.path.startsWith('/products/v4/search/')).toBe(true);
  });
});

const env = process.env;
(env.RUN_DIGIKEY_LIVE === '1' ? describe : describe.skip)('digikey adapter: live (read-only)', () => {
  const token = (id: string, secret: string) =>
    fetch('https://api.digikey.com/v1/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }).toString(),
    });

  it('refuses wrong credentials at the token endpoint', async () => {
    const res = await token('not-a-client', 'not-a-secret');
    expect([400, 401]).toContain(res.status);
  }, 30_000);

  it('searches one product and reads its details', async () => {
    if (!env.DIGIKEY_CLIENT_ID || !env.DIGIKEY_CLIENT_SECRET) throw new Error('Set DIGIKEY_CLIENT_ID and DIGIKEY_CLIENT_SECRET for the live check');
    const res = await token(env.DIGIKEY_CLIENT_ID, env.DIGIKEY_CLIENT_SECRET);
    expect(res.status).toBe(200);
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-DIGIKEY-Client-Id': env.DIGIKEY_CLIENT_ID,
      Authorization: `Bearer ${((await res.json()) as { access_token: string }).access_token}`,
    };
    const search = await fetch('https://api.digikey.com/products/v4/search/keyword', { method: 'POST', headers, body: JSON.stringify({ Keywords: 'LM358', Limit: 1 }) });
    expect(search.status).toBe(200);
    const body = (await search.json()) as { Products: Array<{ ProductVariations?: Array<{ DigiKeyProductNumber: string }>; ManufacturerProductNumber: string }> };
    expect(Array.isArray(body.Products)).toBe(true);
    if (body.Products.length === 0) return;
    const number = body.Products[0].ProductVariations?.[0]?.DigiKeyProductNumber ?? body.Products[0].ManufacturerProductNumber;
    const details = await fetch(`https://api.digikey.com/products/v4/search/${encodeURIComponent(number)}/productdetails`, { headers });
    expect(details.status).toBe(200);
  }, 60_000);
});
