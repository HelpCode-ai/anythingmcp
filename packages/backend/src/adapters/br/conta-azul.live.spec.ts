import * as adapter from './conta-azul.json';
/**
 * Conta Azul (API v2) adapter.
 *
 * Static checks always run: the authorization-code sign-in at
 * api-v2.contaazul.com/oauth (client credentials in a Basic header, no PKCE,
 * the scopes of Conta Azul's own n8n node), every route against the public
 * OpenAPI bundles of developers.contaazul.com, the paging values Conta Azul
 * accepts, and the receivable and payable bodies. No tool settles an
 * installment (baixa), issues a charge or boleto, or deletes anything.
 *
 * Live checks run only with RUN_CONTA_AZUL_LIVE=1 and a token from a finished
 * sign-in in CONTA_AZUL_ACCESS_TOKEN: they read the connected company and one
 * page of people. Reads only.
 *
 *   RUN_CONTA_AZUL_LIVE=1 CONTA_AZUL_ACCESS_TOKEN=... npx jest src/adapters/br/conta-azul.live.spec.ts
 */
type Mapping = {
  method: string;
  path: string;
  queryParams?: Record<string, unknown>;
  bodyMapping?: unknown;
  envDefaults?: Record<string, string>;
};
type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string }>; required?: string[] };
  endpointMapping: Mapping;
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  instructions: string;
  description: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string; label?: string; help?: string }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers?: Record<string, string>; config?: Record<string, unknown> };
  tools: Tool[];
};
const tool = (name: string): Tool => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const pathParams = (p: string): string[] => [...p.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)].map((m) => m[1]);
const refs = (value: unknown, out: Set<string> = new Set<string>()): Set<string> => {
  if (typeof value === 'string') {
    if (/^\$\w+$/.test(value)) out.add(value.slice(1));
    for (const m of value.matchAll(/\$\{(\w+)\}/g)) out.add(m[1]);
  } else if (Array.isArray(value)) {
    value.forEach((item) => refs(item, out));
  } else if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((item) => refs(item, out));
  }
  return out;
};
const outsideBackticks = (text: string): string => text.replace(/`[^`]*`/g, '');

const ROUTES: Record<string, [string, string]> = {
  "conta_azul_get_connected_company": [
    "GET",
    "/v1/pessoas/conta-conectada"
  ],
  "conta_azul_list_people": [
    "GET",
    "/v1/pessoas"
  ],
  "conta_azul_get_person": [
    "GET",
    "/v1/pessoas/{id}"
  ],
  "conta_azul_create_person": [
    "POST",
    "/v1/pessoas"
  ],
  "conta_azul_update_person": [
    "PATCH",
    "/v1/pessoas/{id}"
  ],
  "conta_azul_list_products": [
    "GET",
    "/v1/produtos"
  ],
  "conta_azul_get_product": [
    "GET",
    "/v1/produtos/{id}"
  ],
  "conta_azul_create_product": [
    "POST",
    "/v1/produtos"
  ],
  "conta_azul_update_product": [
    "PATCH",
    "/v1/produtos/{id}"
  ],
  "conta_azul_list_product_categories": [
    "GET",
    "/v1/produtos/categorias"
  ],
  "conta_azul_list_services": [
    "GET",
    "/v1/servicos"
  ],
  "conta_azul_get_service": [
    "GET",
    "/v1/servicos/{id}"
  ],
  "conta_azul_list_sales": [
    "GET",
    "/v1/venda/busca"
  ],
  "conta_azul_get_sale": [
    "GET",
    "/v1/venda/{id}"
  ],
  "conta_azul_list_sale_items": [
    "GET",
    "/v1/venda/{id_venda}/itens"
  ],
  "conta_azul_list_sellers": [
    "GET",
    "/v1/venda/vendedores"
  ],
  "conta_azul_list_contracts": [
    "GET",
    "/v1/contratos"
  ],
  "conta_azul_list_receivables": [
    "GET",
    "/v1/financeiro/eventos-financeiros/contas-a-receber/buscar"
  ],
  "conta_azul_list_payables": [
    "GET",
    "/v1/financeiro/eventos-financeiros/contas-a-pagar/buscar"
  ],
  "conta_azul_get_installment": [
    "GET",
    "/v1/financeiro/eventos-financeiros/parcelas/{id}"
  ],
  "conta_azul_list_event_installments": [
    "GET",
    "/v1/financeiro/eventos-financeiros/{id_evento}/parcelas"
  ],
  "conta_azul_list_changed_financial_events": [
    "GET",
    "/v1/financeiro/eventos-financeiros/alteracoes"
  ],
  "conta_azul_create_receivable": [
    "POST",
    "/v1/financeiro/contas-a-receber"
  ],
  "conta_azul_create_payable": [
    "POST",
    "/v1/financeiro/contas-a-pagar"
  ],
  "conta_azul_list_financial_accounts": [
    "GET",
    "/v1/conta-financeira"
  ],
  "conta_azul_get_account_balance": [
    "GET",
    "/v1/conta-financeira/{id_conta_financeira}/saldo-atual"
  ],
  "conta_azul_list_transfers": [
    "GET",
    "/v1/financeiro/transferencias"
  ],
  "conta_azul_list_categories": [
    "GET",
    "/v1/categorias"
  ],
  "conta_azul_list_dre_categories": [
    "GET",
    "/v1/financeiro/categorias-dre"
  ],
  "conta_azul_list_cost_centers": [
    "GET",
    "/v1/centro-de-custo"
  ],
  "conta_azul_list_product_invoices": [
    "GET",
    "/v1/notas-fiscais"
  ],
  "conta_azul_list_service_invoices": [
    "GET",
    "/v1/notas-fiscais-servico"
  ]
};
const SWITCHED_OFF: string[] = [];
const REQUIRED: Record<string, string[]> = {
  "conta_azul_get_connected_company": [],
  "conta_azul_list_people": [],
  "conta_azul_get_person": [
    "id"
  ],
  "conta_azul_create_person": [
    "nome",
    "tipo_pessoa"
  ],
  "conta_azul_update_person": [
    "id"
  ],
  "conta_azul_list_products": [],
  "conta_azul_get_product": [
    "id"
  ],
  "conta_azul_create_product": [
    "nome"
  ],
  "conta_azul_update_product": [
    "id"
  ],
  "conta_azul_list_product_categories": [],
  "conta_azul_list_services": [],
  "conta_azul_get_service": [
    "id"
  ],
  "conta_azul_list_sales": [],
  "conta_azul_get_sale": [
    "id"
  ],
  "conta_azul_list_sale_items": [
    "id_venda"
  ],
  "conta_azul_list_sellers": [],
  "conta_azul_list_contracts": [
    "data_fim",
    "data_inicio"
  ],
  "conta_azul_list_receivables": [
    "data_vencimento_ate",
    "data_vencimento_de"
  ],
  "conta_azul_list_payables": [
    "data_vencimento_ate",
    "data_vencimento_de"
  ],
  "conta_azul_get_installment": [
    "id"
  ],
  "conta_azul_list_event_installments": [
    "id_evento"
  ],
  "conta_azul_list_changed_financial_events": [
    "data_fim",
    "data_inicio"
  ],
  "conta_azul_create_receivable": [
    "conta_financeira",
    "data_competencia",
    "descricao",
    "id_cliente",
    "parcelas",
    "rateio",
    "valor"
  ],
  "conta_azul_create_payable": [
    "conta_financeira",
    "data_competencia",
    "descricao",
    "id_fornecedor",
    "parcelas",
    "rateio",
    "valor"
  ],
  "conta_azul_list_financial_accounts": [],
  "conta_azul_get_account_balance": [
    "id_conta_financeira"
  ],
  "conta_azul_list_transfers": [],
  "conta_azul_list_categories": [],
  "conta_azul_list_dre_categories": [],
  "conta_azul_list_cost_centers": [],
  "conta_azul_list_product_invoices": [
    "data_final",
    "data_inicial"
  ],
  "conta_azul_list_service_invoices": [
    "data_competencia_ate",
    "data_competencia_de"
  ]
};
const PROBE = {"tool":"conta_azul_get_connected_company","params":{}};

describe('conta-azul adapter: static contract', () => {
  it('signs in at the Conta Azul OAuth server with the client credentials in a Basic header', () => {
    expect(a.slug).toBe('conta-azul');
    expect(a.region).toBe('br');
    expect(a.category).toBe('accounting');
    expect(a.connector.baseUrl).toBe('https://api-v2.contaazul.com');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      clientId: '{{CONTA_AZUL_CLIENT_ID}}',
      clientSecret: '{{CONTA_AZUL_CLIENT_SECRET}}',
      authorizationUrl: 'https://api-v2.contaazul.com/oauth/authorize',
      tokenUrl: 'https://api-v2.contaazul.com/oauth/token',
      scopes: 'openid profile aws.cognito.signin.user.admin',
      tokenAuthMethod: 'client_secret_basic',
      pkce: false,
    });
    expect(a.requiredEnvVars).toEqual(['CONTA_AZUL_CLIENT_ID', 'CONTA_AZUL_CLIENT_SECRET']);
    expect(a.envVarMeta.CONTA_AZUL_CLIENT_SECRET.secret).toBe(true);
  });

  it('only offers page sizes Conta Azul accepts and defaults them', () => {
    const allowed = [10, 20, 50, 100, 200, 500, 1000];
    for (const t of a.tools) {
      const p = (t.parameters.properties ?? {}).tamanho_pagina as unknown as { enum?: number[]; default?: number; maximum?: number } | undefined;
      if (!p) continue;
      expect(p.default).toBeDefined();
      if (p.enum) for (const v of p.enum) expect(allowed).toContain(v);
    }
    expect(tool('conta_azul_list_receivables').parameters.required).toEqual(['data_vencimento_de', 'data_vencimento_ate']);
    expect(tool('conta_azul_list_service_invoices').parameters.required).toEqual(['data_competencia_de', 'data_competencia_ate']);
  });

  it('books receivables and payables with the v2 synchronous body', () => {
    expect(tool('conta_azul_create_receivable').endpointMapping.bodyMapping).toEqual({
      descricao: '$descricao', data_competencia: '$data_competencia', valor: '$valor', conta_financeira: '$conta_financeira', rateio: '$rateio',
      condicao_pagamento: { parcelas: '$parcelas' }, observacao: '$observacao', referencia_externa: '$referencia_externa', id_cliente: '$id_cliente',
    });
    expect(tool('conta_azul_create_payable').endpointMapping.bodyMapping).toMatchObject({ id_fornecedor: '$id_fornecedor', condicao_pagamento: { parcelas: '$parcelas' } });
  });

  it('never settles, charges or deletes', () => {
    for (const t of a.tools) {
      const { method, path } = t.endpointMapping;
      expect(method).not.toBe('DELETE');
      if (method !== 'GET') expect(path).not.toMatch(/baixa|cobranca|exclu|inativar|venda/);
    }
  });

  it('pins the method and path of every tool', () => {
    const actual: Record<string, [string, string]> = {};
    for (const t of a.tools) actual[t.name] = [t.endpointMapping.method, t.endpointMapping.path];
    expect(actual).toEqual(ROUTES);
  });

  it('installs exactly the risky tools switched off', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...SWITCHED_OFF].sort());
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
    const prefix = `${a.slug.replace(/-/g, '_')}_`;
    for (const t of a.tools) {
      expect(t.name.startsWith(prefix)).toBe(true);
      expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
      expect(outsideBackticks(t.description)).not.toMatch(/[{}<]/);
      for (const [p, d] of Object.entries(t.parameters.properties ?? {})) {
        expect(`${t.name}.${p}:${Boolean(d.description)}`).toBe(`${t.name}.${p}:true`);
        expect(outsideBackticks(d.description ?? '')).not.toMatch(/[{}<]/);
      }
    }
    expect(outsideBackticks(a.instructions)).not.toMatch(/[{}<]/);
    expect(outsideBackticks(a.description)).not.toMatch(/[{}<]/);
    expect(JSON.stringify(a)).not.toMatch(/\u2014/);
  });

  it('describes every variable and probes with a cheap read', () => {
    for (const v of [...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]) {
      expect(a.envVarMeta[v]).toMatchObject({ label: expect.any(String), kind: expect.any(String), help: expect.any(String) });
    }
    expect(a.probe).toEqual(PROBE);
    expect(tool(a.probe.tool).annotations?.readOnlyHint).toBe(true);
    for (const status of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[status]).toBeDefined();
  });
});

const live = process.env.RUN_CONTA_AZUL_LIVE === '1' ? describe : describe.skip;
live('conta-azul adapter: live reads', () => {
  it('reads the connected company and one page of people', async () => {
    const headers = { Authorization: `Bearer ${process.env.CONTA_AZUL_ACCESS_TOKEN}`, Accept: 'application/json' };
    for (const p of ['/v1/pessoas/conta-conectada', '/v1/pessoas?pagina=1&tamanho_pagina=10']) {
      const res = await fetch(`https://api-v2.contaazul.com${p}`, { headers });
      expect(res.status).toBe(200);
      expect(await res.json()).toBeDefined();
    }
  });
});
