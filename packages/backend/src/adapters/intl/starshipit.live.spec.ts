import * as adapter from './starshipit.json';

/**
 * Starshipit API adapter.
 *
 * Static checks always run: the two keys (StarShipIT-Api-Key and
 * Ocp-Apim-Subscription-Key), every tool's method and path against
 * Starshipit's published API reference (https://api-docs.starshipit.com/),
 * the endpoints known to be in use, the success:false error rule, and that
 * label printing, manifesting, archiving, merging and tracking-only orders
 * install switched off.
 *
 * Live checks run only with RUN_STARSHIPIT_LIVE=1. Without keys they confirm
 * the API refuses a request without valid keys; with STARSHIPIT_API_KEY and
 * STARSHIPIT_SUBSCRIPTION_KEY they read one page of unshipped orders.
 *
 *   RUN_STARSHIPIT_LIVE=1 STARSHIPIT_API_KEY=... STARSHIPIT_SUBSCRIPTION_KEY=... \
 *     npx jest src/adapters/intl/starshipit.live.spec.ts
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

const PREFIX = 'starshipit_';
// Method and path of every tool, as the vendor documents them.
const ROUTES: Record<string, [string, string]> = {
  starshipit_list_orders_unshipped: ['GET', '/api/orders/unshipped'],
  starshipit_list_orders_shipped: ['GET', '/api/orders/shipped'],
  starshipit_list_printed_shipments: ['GET', '/api/orders/shipments'],
  starshipit_list_orders_delivered: ['GET', '/api/orders/delivered'],
  starshipit_get_orders_summary: ['GET', '/api/orders/summary'],
  starshipit_find_orders: ['GET', '/api/orders/search'],
  starshipit_get_orders: ['GET', '/api/orders'],
  starshipit_get_tracking: ['GET', '/api/track'],
  starshipit_list_mergeable_orders: ['GET', '/api/orders/mergeable'],
  starshipit_get_rates: ['POST', '/api/rates'],
  starshipit_list_delivery_services: ['POST', '/api/deliveryservices'],
  starshipit_create_order: ['POST', '/api/orders'],
  starshipit_update_order: ['PUT', '/api/orders'],
  starshipit_restore_order: ['POST', '/api/orders/restore'],
  starshipit_archive_order: ['POST', '/api/orders/archive'],
  starshipit_merge_orders: ['POST', '/api/orders/merge'],
  starshipit_print_label: ['POST', '/api/orders/shipment'],
  starshipit_manifest_orders: ['POST', '/api/orders/manifest'],
  starshipit_create_tracking_only_orders: ['POST', '/api/orders/shipped'],
  starshipit_list_manifests: ['GET', '/api/manifests'],
  starshipit_get_manifest_files: ['GET', '/api/manifests/files/'],
  starshipit_list_addresses: ['GET', '/api/addressbook/filtered'],
  starshipit_add_address: ['POST', '/api/addressbook/'],
  starshipit_update_address: ['POST', '/api/addressbook/update'],
  starshipit_list_products: ['GET', '/api/products'],
  starshipit_add_product: ['POST', '/api/products'],
  starshipit_update_product: ['PUT', '/api/products/update'],
};
const REQUIRED: Record<string, string[]> = {
  starshipit_list_printed_shipments: ["status"],
  starshipit_list_orders_delivered: ["order_ref"],
  starshipit_get_orders_summary: ["order_status"],
  starshipit_find_orders: ["phrase"],
  starshipit_get_rates: ["destination", "packages"],
  starshipit_create_order: ["order"],
  starshipit_update_order: ["order"],
  starshipit_restore_order: ["order_id"],
  starshipit_archive_order: ["order_id"],
  starshipit_merge_orders: ["parent_order_id", "child_order_ids"],
  starshipit_manifest_orders: ["order_ids"],
  starshipit_create_tracking_only_orders: ["orders"],
  starshipit_get_manifest_files: ["manifest_id"],
  starshipit_add_address: ["address"],
  starshipit_update_address: ["id", "address"],
  starshipit_add_product: ["product"],
  starshipit_update_product: ["id", "product"],
};
// Installed switched off: an administrator turns them on per connector.
const SWITCHED_OFF: string[] = ["starshipit_archive_order", "starshipit_merge_orders", "starshipit_print_label", "starshipit_manifest_orders", "starshipit_create_tracking_only_orders"];
// POST requests that only read (quotes, rate requests, validations).
const READ_POSTS: string[] = ["starshipit_get_rates", "starshipit_list_delivery_services"];
// Endpoints known to be in real use, and the tool that covers each.
const KNOWN: Array<[string, string, string]> = [
  ['GET', '/api/orders/shipped', 'starshipit_list_orders_shipped'],
  ['GET', '/api/orders', 'starshipit_get_orders'],
  ['GET', '/api/orders/unshipped', 'starshipit_list_orders_unshipped'],
  ['GET', '/api/orders/search', 'starshipit_find_orders'],
  ['GET', '/api/track', 'starshipit_get_tracking'],
];

describe('starshipit adapter: static contract', () => {
  it('declares the catalog envelope and the variables', () => {
    expect(a.slug).toBe('starshipit');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('logistics');
    expect(a.icon).toBe('starshipit');
    expect(a.requiredEnvVars).toEqual(["STARSHIPIT_API_KEY", "STARSHIPIT_SUBSCRIPTION_KEY"]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    for (const name of [...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]) {
      expect(`${name}:${Boolean(a.envVarMeta[name]?.help)}`).toBe(`${name}:true`);
      expect(`${name}:${a.envVarMeta[name]?.secret === true}`).toBe(`${name}:${(["STARSHIPIT_API_KEY", "STARSHIPIT_SUBSCRIPTION_KEY"] as string[]).includes(name)}`);
    }
    // An optional variable in a connector header would be sent as the literal placeholder.
    for (const name of a.optionalEnvVars ?? []) expect(JSON.stringify(a.connector.headers ?? {})).not.toContain(name);
  });

  it('checks the credentials with a cheap read and explains the usual refusals', () => {
    expect(a.probe).toEqual({'tool': 'starshipit_list_orders_unshipped', 'params': {'limit': 1}});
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

  it('sends both keys on every call', () => {
    expect(a.connector.baseUrl).toBe('https://api.starshipit.com');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({
      headerName: 'StarShipIT-Api-Key',
      apiKey: '{{STARSHIPIT_API_KEY}}',
      extraHeaders: { 'Ocp-Apim-Subscription-Key': '{{STARSHIPIT_SUBSCRIPTION_KEY}}' },
    });
    for (const t of a.tools) expect(t.endpointMapping.path.startsWith('/api/')).toBe(true);
  });

  it('reports success:false answers as failed calls', () => {
    expect(a.connector.config?.errorWhen).toEqual([{ path: 'success', equals: false, messagePath: 'errors[0].message', status: 400 }]);
  });

  it('wraps order, address and product bodies as the API expects', () => {
    expect(tool('starshipit_create_order').endpointMapping.bodyMapping).toEqual({ order: '$order' });
    expect(tool('starshipit_update_order').endpointMapping.bodyMapping).toEqual({ order: '$order' });
    expect(tool('starshipit_update_address').endpointMapping.bodyMapping).toEqual({ id: '$id', address: '$address' });
    expect(tool('starshipit_update_product').endpointMapping.bodyMapping).toEqual({ id: '$id', product: '$product' });
    expect(tool('starshipit_create_tracking_only_orders').endpointMapping.bodyMapping).toEqual({ orders: '$orders' });
  });
});

const env = process.env;
(env.RUN_STARSHIPIT_LIVE === '1' ? describe : describe.skip)('starshipit adapter: live (read-only)', () => {
  it('refuses a request without valid keys', async () => {
    const res = await fetch('https://api.starshipit.com/api/orders/unshipped?limit=1', {
      headers: { Accept: 'application/json', 'StarShipIT-Api-Key': 'not-a-key', 'Ocp-Apim-Subscription-Key': 'not-a-key' },
    });
    expect([401, 403]).toContain(res.status);
  }, 30_000);

  it('reads one page of unshipped orders', async () => {
    if (!env.STARSHIPIT_API_KEY || !env.STARSHIPIT_SUBSCRIPTION_KEY) throw new Error('Set STARSHIPIT_API_KEY and STARSHIPIT_SUBSCRIPTION_KEY for the live check');
    const res = await fetch('https://api.starshipit.com/api/orders/unshipped?limit=1', {
      headers: { Accept: 'application/json', 'StarShipIT-Api-Key': env.STARSHIPIT_API_KEY, 'Ocp-Apim-Subscription-Key': env.STARSHIPIT_SUBSCRIPTION_KEY },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
  }, 30_000);
});
