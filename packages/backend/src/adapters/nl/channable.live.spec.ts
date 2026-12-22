import * as adapter from './channable.json';
import { applyResponseTransform } from '../../connectors/response-transform.util';

/**
 * Channable order connection API (OpenAPI at https://api.channable.com/v1/openapi,
 * reference https://api.channable.com/v1/docs): base https://api.channable.com, Bearer token,
 * company and project id in the path; orders are read with v2, everything else with v1.
 * Live part (reads only: anonymised orders, returns, stock updates, statistics):
 *   CHANNABLE_COMPANY_ID=... CHANNABLE_PROJECT_ID=... CHANNABLE_API_TOKEN=... RUN_CHANNABLE_LIVE=1 npx jest src/adapters/nl/channable
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters?: { properties?: Record<string, { enum?: unknown[]; default?: unknown }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: unknown;
    headers?: Record<string, unknown>;
    envDefaults?: Record<string, string>;
  };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  responseMapping?: unknown;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string }>;
  probe: { tool: string; params?: Record<string, unknown> };
  instructions: string;
  connector: { baseUrl: string; authType: string; authConfig?: Record<string, unknown>; healthcheckPath?: string };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};
const pathParams = (t: Tool) => [...t.endpointMapping.path.replace(/\{\{\w+\}\}/g, '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
// Every argument a tool reads: {path} segments and "$arg" values.
const used = (t: Tool) => {
  const m = t.endpointMapping;
  const out = new Set<string>(pathParams(t));
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.startsWith('$')) out.add(v.slice(1));
    } else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  walk(m.headers ?? {});
  return out;
};
const route = (name: string) => `${tool(name).endpointMapping.method} ${tool(name).endpointMapping.path}`;

describe('channable adapter: static spec conformance', () => {
  const P = '/companies/{{CHANNABLE_COMPANY_ID}}/projects/{project_id}';
  const V1 = `/v1${P}`;
  const V2 = `/v2${P}`;

  it('authenticates with the API token as bearer token and takes the ids from the setup', () => {
    expect(a.region).toBe('nl');
    expect(a.category).toBe('e-commerce');
    expect(a.requiredEnvVars).toEqual(['CHANNABLE_COMPANY_ID', 'CHANNABLE_PROJECT_ID', 'CHANNABLE_API_TOKEN']);
    expect(a.connector.baseUrl).toBe('https://api.channable.com');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{CHANNABLE_API_TOKEN}}' });
    expect(a.envVarMeta.CHANNABLE_API_TOKEN.secret).toBe(true);
    expect('12345').toMatch(new RegExp(a.envVarMeta.CHANNABLE_PROJECT_ID.pattern as string));
  });

  it('maps the documented endpoints', () => {
    expect(route('channable_list_orders')).toBe(`GET ${V2}/orders`);
    expect(route('channable_list_anonymous_orders')).toBe(`GET ${V1}/anonymous_orders`);
    expect(route('channable_get_order')).toBe(`GET ${V2}/orders/{order_id}`);
    expect(route('channable_confirm_shipment')).toBe(`POST ${V1}/orders/{order_id}/shipment`);
    expect(route('channable_cancel_order')).toBe(`POST ${V1}/orders/{order_id}/cancel`);
    expect(route('channable_mark_order_manual')).toBe(`POST ${V1}/orders/{order_id}/manual`);
    expect(route('channable_create_return')).toBe(`POST ${V1}/orders/{order_id}/return`);
    expect(route('channable_get_order_attachment_url')).toBe(`GET ${V1}/orders/{order_id}/attachments/{order_attachment_id}`);
    expect(route('channable_list_returns')).toBe(`GET ${V1}/returns`);
    expect(route('channable_list_anonymous_returns')).toBe(`GET ${V1}/anonymous_returns`);
    expect(route('channable_get_return')).toBe(`GET ${V1}/returns/{return_id}`);
    expect(route('channable_update_return_status')).toBe(`POST ${V1}/returns/{return_id}/status`);
    expect(route('channable_list_stock_updates')).toBe(`GET ${V1}/offers`);
    expect(route('channable_update_stock')).toBe(`POST ${V1}/stock_updates`);
    expect(route('channable_get_order_statistics')).toBe(`GET ${V1}/statistics/orders`);
    expect(route('channable_get_order_connection_statistics')).toBe(`GET ${V1}/statistics/orders/{order_config_id}`);
    expect(route('channable_list_transporter_codes')).toBe('GET /v1/transporters/all');
    expect(route('channable_list_transporter_channels')).toBe('GET /v1/transporters/transporter/{transporter_code}');
    expect(route('channable_list_channel_transporters')).toBe('GET /v1/transporters/channel/{channel}');
    expect(route('channable_create_test_order')).toBe(`POST ${V1}/orders/test/{order_config_id}`);
    expect(route('channable_create_test_return')).toBe(`POST ${V1}/returns/test`);
  });

  it('fills project_id from the setup on every project tool', () => {
    for (const t of a.tools.filter((x) => x.endpointMapping.path.includes('{project_id}'))) {
      expect(t.endpointMapping.envDefaults).toEqual({ project_id: 'CHANNABLE_PROJECT_ID' });
      expect(t.parameters?.required ?? []).not.toContain('project_id');
    }
  });

  it('sends stock updates as a bare array of at most 50 products and shipments with optional item ids', () => {
    expect(tool('channable_update_stock').endpointMapping.bodyMapping).toEqual({ __raw: '$items' });
    expect(tool('channable_update_stock').parameters?.properties?.items).toMatchObject({ minItems: 1, maxItems: 50 });
    expect(tool('channable_confirm_shipment').parameters?.required).toEqual(['order_id']);
    expect(tool('channable_confirm_shipment').endpointMapping.bodyMapping).toMatchObject({ tracking_code: '$tracking_code', transporter: '$transporter', order_item_ids: '$order_item_ids' });
  });

  it('reduces the carrier list to its codes', () => {
    const out = applyResponseTransform(
      { transporters: [{ transporter_code: 'DHL', transporter_label: 'DHL' }, { transporter_code: 'POSTNL', transporter_label: 'PostNL' }] },
      tool('channable_list_transporter_codes').responseMapping as never,
    ).value;
    expect(out).toEqual({ transporter_codes: ['DHL', 'POSTNL'] });
  });

  it('every tool is prefixed, every declared parameter reaches the request and path parameters are required or have a default', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith('channable_')).toBe(true);
      const u = used(t);
      const props = Object.keys(t.parameters?.properties ?? {});
      for (const p of props) expect(`${t.name}:${p}:${u.has(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of u) expect(`${t.name}:${p}:${props.includes(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of t.parameters?.required ?? []) expect(props).toContain(p);
      for (const p of pathParams(t)) {
        const covered = (t.parameters?.required ?? []).includes(p) || Boolean(t.endpointMapping.envDefaults?.[p]);
        expect(`${t.name}:${p}:${covered}`).toBe(`${t.name}:${p}:true`);
      }
    }
  });

  it('marks writes as writes and installs exactly the risky tools switched off', () => {
    for (const t of a.tools) {
      if (t.endpointMapping.method === 'GET') expect(`${t.name}:${t.annotations?.readOnlyHint === false}`).toBe(`${t.name}:false`);
      else expect(`${t.name}:${t.annotations?.readOnlyHint}`).toBe(`${t.name}:false`);
    }
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([
      'channable_cancel_order',
      'channable_create_return',
      'channable_create_test_order',
      'channable_create_test_return',
      'channable_mark_order_manual',
      'channable_update_return_status',
    ]);
  });

  it('probes with a read tool and documents every tool in the instructions', () => {
    expect(tool(a.probe.tool).endpointMapping.method).toBe('GET');
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(a)).not.toMatch(/\u2014/);
  });
});

const env = process.env;
const live = env.RUN_CHANNABLE_LIVE === '1' && env.CHANNABLE_COMPANY_ID && env.CHANNABLE_PROJECT_ID && env.CHANNABLE_API_TOKEN ? describe : describe.skip;
live('channable adapter: live (read-only)', () => {
  const get = async (path: string) => {
    const url = `${a.connector.baseUrl}/v1/companies/${env.CHANNABLE_COMPANY_ID}/projects/${env.CHANNABLE_PROJECT_ID}${path}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${env.CHANNABLE_API_TOKEN}`, Accept: 'application/json' } });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  it('reads anonymised orders and returns, stock updates and statistics', async () => {
    expect(Array.isArray((await get('/anonymous_orders?limit=1')).orders)).toBe(true);
    expect(Array.isArray((await get('/anonymous_returns?limit=1')).returns)).toBe(true);
    expect(Array.isArray((await get('/offers?limit=1')).offers)).toBe(true);
    expect(await get('/statistics/orders')).toBeDefined();
  }, 60_000);
});
