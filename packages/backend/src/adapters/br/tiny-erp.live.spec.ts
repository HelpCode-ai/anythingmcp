import * as adapter from './tiny-erp.json';
/**
 * Tiny ERP (Olist ERP) adapter, API v3.
 *
 * Static checks always run: the authorization-code sign-in against Tiny's
 * Keycloak realm with the client in the form body, scope openid and no PKCE,
 * every route against the published OpenAPI document
 * (https://erp.tiny.com.br/public-api/v3/swagger/swagger.json), the limit and
 * offset paging, the camelCase query keys, the stock body, and that the stock
 * update and the order writes install switched off. No tool settles, reverses
 * or creates a financial entry, and none issues an NF-e.
 *
 * Live checks run only with RUN_TINY_ERP_LIVE=1 and TINY_ACCESS_TOKEN (a token
 * from a finished sign-in) set: they read the account and one page of
 * products. Reads only.
 *
 *   RUN_TINY_ERP_LIVE=1 TINY_ACCESS_TOKEN=... npx jest src/adapters/br/tiny-erp.live.spec.ts
 */
type Mapping = {
  method: string;
  path: string;
  queryParams?: Record<string, unknown>;
  bodyMapping?: unknown;
  envDefaults?: Record<string, string>;
};
type Param = { description?: string; maximum?: number; enum?: unknown[] };
type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, Param>; required?: string[] };
  endpointMapping: Mapping;
};
const a = adapter as unknown as {
  slug: string;
  name: string;
  aliases: string[];
  region: string;
  category: string;
  instructions: string;
  description: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string; label?: string; help?: string }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers?: Record<string, string> };
  tools: Tool[];
};
const tool = (name: string): Tool => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const pathParams = (path: string): string[] => [...path.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)].map((m) => m[1]);
const refs = (value: unknown, out: Set<string> = new Set<string>()): Set<string> => {
  if (typeof value === 'string') {
    if (/^\$\w+$/.test(value)) out.add(value.slice(1));
  } else if (Array.isArray(value)) {
    value.forEach((item) => refs(item, out));
  } else if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((item) => refs(item, out));
  }
  return out;
};
const outsideBackticks = (text: string): string => text.replace(/`[^`]*`/g, '');

const ROUTES: Record<string, [string, string]> = {
  tiny_erp_get_account_info: ['GET', '/info'],
  tiny_erp_list_products: ['GET', '/produtos'],
  tiny_erp_get_product: ['GET', '/produtos/{id_produto}'],
  tiny_erp_get_product_kit: ['GET', '/produtos/{id_produto}/kit'],
  tiny_erp_list_product_costs: ['GET', '/produtos/{id_produto}/custos'],
  tiny_erp_list_categories: ['GET', '/categorias/todas'],
  tiny_erp_list_stock: ['GET', '/estoque'],
  tiny_erp_get_product_stock: ['GET', '/estoque/{id_produto}'],
  tiny_erp_list_warehouses: ['GET', '/depositos'],
  tiny_erp_list_orders: ['GET', '/pedidos'],
  tiny_erp_get_order: ['GET', '/pedidos/{id_pedido}'],
  tiny_erp_list_quotes: ['GET', '/orcamentos'],
  tiny_erp_list_contacts: ['GET', '/contatos'],
  tiny_erp_get_contact: ['GET', '/contatos/{id_contato}'],
  tiny_erp_create_contact: ['POST', '/contatos'],
  tiny_erp_list_invoices: ['GET', '/notas'],
  tiny_erp_get_invoice: ['GET', '/notas/{id_nota}'],
  tiny_erp_get_invoice_xml: ['GET', '/notas/{id_nota}/xml'],
  tiny_erp_get_invoice_link: ['GET', '/notas/{id_nota}/link'],
  tiny_erp_list_purchase_orders: ['GET', '/ordem-compra'],
  tiny_erp_get_purchase_order: ['GET', '/ordem-compra/{id_ordem_compra}'],
  tiny_erp_list_payables: ['GET', '/contas-pagar'],
  tiny_erp_list_receivables: ['GET', '/contas-receber'],
  tiny_erp_list_price_lists: ['GET', '/listas-precos'],
  tiny_erp_list_sellers: ['GET', '/vendedores'],
  tiny_erp_list_payment_methods: ['GET', '/formas-pagamento'],
  tiny_erp_update_product_stock: ['POST', '/estoque/{id_produto}'],
  tiny_erp_create_order: ['POST', '/pedidos'],
  tiny_erp_update_order_status: ['PUT', '/pedidos/{id_pedido}/situacao'],
};
const SWITCHED_OFF = ['tiny_erp_create_order', 'tiny_erp_update_order_status', 'tiny_erp_update_product_stock'];
const REQUIRED: Record<string, string[]> = {
  tiny_erp_get_account_info: [],
  tiny_erp_list_products: [],
  tiny_erp_get_product: ['id_produto'],
  tiny_erp_get_product_kit: ['id_produto'],
  tiny_erp_list_product_costs: ['id_produto'],
  tiny_erp_list_categories: [],
  tiny_erp_list_stock: [],
  tiny_erp_get_product_stock: ['id_produto'],
  tiny_erp_list_warehouses: [],
  tiny_erp_list_orders: [],
  tiny_erp_get_order: ['id_pedido'],
  tiny_erp_list_quotes: [],
  tiny_erp_list_contacts: [],
  tiny_erp_get_contact: ['id_contato'],
  tiny_erp_create_contact: ['nome'],
  tiny_erp_list_invoices: [],
  tiny_erp_get_invoice: ['id_nota'],
  tiny_erp_get_invoice_xml: ['id_nota'],
  tiny_erp_get_invoice_link: ['id_nota'],
  tiny_erp_list_purchase_orders: [],
  tiny_erp_get_purchase_order: ['id_ordem_compra'],
  tiny_erp_list_payables: [],
  tiny_erp_list_receivables: [],
  tiny_erp_list_price_lists: [],
  tiny_erp_list_sellers: [],
  tiny_erp_list_payment_methods: [],
  tiny_erp_update_product_stock: ['id_deposito', 'id_produto', 'preco_unitario', 'quantidade', 'tipo'],
  tiny_erp_create_order: ['order'],
  tiny_erp_update_order_status: ['id_pedido', 'situacao'],
};
const PROBE = { tool: 'tiny_erp_get_account_info', params: {} };

describe('tiny-erp adapter: static contract', () => {
  it('signs in with the authorization code flow of the seller\'s own Tiny app', () => {
    expect(a.slug).toBe('tiny-erp');
    expect(a.name).toBe('Tiny ERP (Olist)');
    expect(a.aliases).toEqual(expect.arrayContaining(['Olist ERP', 'Olist']));
    expect(a.region).toBe('br');
    expect(a.category).toBe('erp');
    expect(a.connector.baseUrl).toBe('https://api.tiny.com.br/public-api/v3');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      clientId: '{{TINY_CLIENT_ID}}',
      clientSecret: '{{TINY_CLIENT_SECRET}}',
      authorizationUrl: 'https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect/auth',
      tokenUrl: 'https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect/token',
      tokenAuthMethod: 'client_secret_post',
      scopes: 'openid',
      pkce: false,
    });
    expect(a.requiredEnvVars).toEqual(['TINY_CLIENT_ID', 'TINY_CLIENT_SECRET']);
    expect(a.envVarMeta.TINY_CLIENT_SECRET.secret).toBe(true);
  });

  it('pages lists with limit (up to 100) and offset and uses the camelCase query keys', () => {
    for (const t of a.tools) {
      const q = t.endpointMapping.queryParams ?? {};
      if ('limit' in q) {
        expect(`${t.name}:${q.offset}`).toBe(`${t.name}:$offset`);
        expect(t.parameters.properties?.limit?.maximum).toBe(100);
      }
    }
    expect(tool('tiny_erp_list_orders').endpointMapping.queryParams).toMatchObject({
      dataInicial: '$data_inicial', dataFinal: '$data_final', numeroPedidoEcommerce: '$numero_pedido_ecommerce', idVendedor: '$id_vendedor', situacao: '$situacao',
    });
    expect(tool('tiny_erp_list_products').endpointMapping.queryParams).toMatchObject({ codigo: '$codigo', gtin: '$gtin', dataAlteracao: '$data_alteracao' });
    expect(tool('tiny_erp_list_orders').parameters.properties?.situacao?.enum).toEqual([8, 0, 3, 4, 1, 7, 5, 6, 10, 2, 9]);
  });

  it('keeps stock and order writes switched off and has no money actions', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...SWITCHED_OFF].sort());
    for (const t of a.tools) expect(t.endpointMapping.method).not.toBe('DELETE');
    for (const t of a.tools) if (/^\/contas-/.test(t.endpointMapping.path)) expect(t.endpointMapping.method).toBe('GET');
    const paths = a.tools.map((t) => t.endpointMapping.path).join(' ');
    expect(paths).not.toMatch(/baixar|estornar|\/caixa|emitir|cancelar/);
    expect(tool('tiny_erp_update_product_stock').endpointMapping.bodyMapping).toEqual({
      deposito: { id: '$id_deposito' }, tipo: '$tipo', data: '$data', quantidade: '$quantidade', precoUnitario: '$preco_unitario', observacoes: '$observacoes',
    });
    expect(tool('tiny_erp_create_order').endpointMapping.bodyMapping).toEqual({ __raw: '$order' });
  });

  it('pins the method and path of every tool', () => {
    const actual: Record<string, [string, string]> = {};
    for (const t of a.tools) actual[t.name] = [t.endpointMapping.method, t.endpointMapping.path];
    expect(actual).toEqual(ROUTES);
  });

  it('wires every parameter into the request and requires every path parameter', () => {
    for (const t of a.tools) {
      const m = t.endpointMapping;
      const used = refs([m.queryParams ?? {}, m.bodyMapping ?? {}]);
      for (const p of pathParams(m.path)) used.add(p);
      for (const p of Object.keys(m.envDefaults ?? {})) used.add(p);
      for (const p of Object.keys(t.parameters.properties ?? {})) expect(`${t.name}:${p}:${used.has(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of pathParams(m.path)) expect(`${t.name}:${p}:${(t.parameters.required ?? []).includes(p)}`).toBe(`${t.name}:${p}:true`);
      for (const r of t.parameters.required ?? []) expect(`${t.name}:${r}:${r in (t.parameters.properties ?? {})}`).toBe(`${t.name}:${r}:true`);
    }
  });

  it('pins the required parameters of every tool', () => {
    const actual: Record<string, string[]> = {};
    for (const t of a.tools) actual[t.name] = [...(t.parameters.required ?? [])].sort();
    expect(actual).toEqual(REQUIRED);
  });

  it('names every tool in the instructions, prefixes it with the slug and keeps the text MDX-safe', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith('tiny_erp_')).toBe(true);
      expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
      expect(outsideBackticks(t.description)).not.toMatch(/[{}<]/);
      for (const [p, d] of Object.entries(t.parameters.properties ?? {})) {
        expect(`${t.name}.${p}:${Boolean(d.description)}`).toBe(`${t.name}.${p}:true`);
        expect(outsideBackticks(d.description ?? '')).not.toMatch(/[{}<]/);
      }
    }
    expect(outsideBackticks(a.instructions)).not.toMatch(/[{}<]/);
    expect(outsideBackticks(a.description)).not.toMatch(/[{}<]/);
    expect(JSON.stringify(a)).not.toMatch(/—/);
  });

  it('describes every variable and probes with a cheap read', () => {
    for (const v of [...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]) {
      expect(a.envVarMeta[v]).toMatchObject({ label: expect.any(String), kind: expect.any(String), help: expect.any(String) });
    }
    expect(a.probe).toEqual(PROBE);
    expect(tool(a.probe.tool).endpointMapping.method).toBe('GET');
    for (const status of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[status]).toBeDefined();
  });
});

const live = process.env.RUN_TINY_ERP_LIVE === '1' ? describe : describe.skip;
live('tiny-erp adapter: live reads', () => {
  it('reads the account and one page of products', async () => {
    const headers = { Authorization: `Bearer ${process.env.TINY_ACCESS_TOKEN}`, Accept: 'application/json' };
    const info = await fetch('https://api.tiny.com.br/public-api/v3/info', { headers });
    expect(info.status).toBe(200);
    expect(((await info.json()) as { razaoSocial?: unknown }).razaoSocial).toBeDefined();
    const products = await fetch('https://api.tiny.com.br/public-api/v3/produtos?limit=1', { headers });
    expect(products.status).toBe(200);
    expect(((await products.json()) as { paginacao?: unknown }).paginacao).toBeDefined();
  });
});
