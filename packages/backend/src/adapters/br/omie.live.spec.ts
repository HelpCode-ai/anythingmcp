import * as adapter from './omie.json';
/**
 * Omie adapter.
 *
 * Static checks always run: every tool is one Omie method posted to its service
 * path under https://app.omie.com.br/api/v1 with call, app_key, app_secret and a
 * one-item param list (https://developer.omie.com.br/service-list/), the keys
 * come only from the connector variables, the faultstring error rules, and that
 * no tool settles a title, issues a boleto or moves money.
 *
 * Live checks run only with RUN_OMIE_LIVE=1 and OMIE_APP_KEY plus
 * OMIE_APP_SECRET: they list the companies of the account. Reads only.
 *
 *   RUN_OMIE_LIVE=1 OMIE_APP_KEY=... OMIE_APP_SECRET=... npx jest src/adapters/br/omie.live.spec.ts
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
  "omie_list_companies": [
    "POST",
    "/geral/empresas/ ListarEmpresas"
  ],
  "omie_list_clients": [
    "POST",
    "/geral/clientes/ ListarClientes"
  ],
  "omie_get_client": [
    "POST",
    "/geral/clientes/ ConsultarCliente"
  ],
  "omie_create_client": [
    "POST",
    "/geral/clientes/ IncluirCliente"
  ],
  "omie_update_client": [
    "POST",
    "/geral/clientes/ AlterarCliente"
  ],
  "omie_list_categories": [
    "POST",
    "/geral/categorias/ ListarCategorias"
  ],
  "omie_list_bank_accounts": [
    "POST",
    "/geral/contacorrente/ ListarContasCorrentes"
  ],
  "omie_list_departments": [
    "POST",
    "/geral/departamentos/ ListarDepartamentos"
  ],
  "omie_list_sellers": [
    "POST",
    "/geral/vendedores/ ListarVendedores"
  ],
  "omie_list_products": [
    "POST",
    "/geral/produtos/ ListarProdutos"
  ],
  "omie_get_product": [
    "POST",
    "/geral/produtos/ ConsultarProduto"
  ],
  "omie_list_stock_positions": [
    "POST",
    "/estoque/consulta/ ListarPosEstoque"
  ],
  "omie_get_product_stock": [
    "POST",
    "/estoque/resumo/ ObterEstoqueProduto"
  ],
  "omie_list_receivables": [
    "POST",
    "/financas/contareceber/ ListarContasReceber"
  ],
  "omie_get_receivable": [
    "POST",
    "/financas/contareceber/ ConsultarContaReceber"
  ],
  "omie_create_receivable": [
    "POST",
    "/financas/contareceber/ IncluirContaReceber"
  ],
  "omie_list_payables": [
    "POST",
    "/financas/contapagar/ ListarContasPagar"
  ],
  "omie_get_payable": [
    "POST",
    "/financas/contapagar/ ConsultarContaPagar"
  ],
  "omie_create_payable": [
    "POST",
    "/financas/contapagar/ IncluirContaPagar"
  ],
  "omie_search_titles": [
    "POST",
    "/financas/pesquisartitulos/ PesquisarLancamentos"
  ],
  "omie_get_bank_statement": [
    "POST",
    "/financas/extrato/ ListarExtrato"
  ],
  "omie_get_finance_summary": [
    "POST",
    "/financas/resumo/ ObterResumoFinancas"
  ],
  "omie_list_sales_orders": [
    "POST",
    "/produtos/pedido/ ListarPedidos"
  ],
  "omie_get_sales_order": [
    "POST",
    "/produtos/pedido/ ConsultarPedido"
  ],
  "omie_get_sales_order_status": [
    "POST",
    "/produtos/pedido/ StatusPedido"
  ],
  "omie_get_sales_summary": [
    "POST",
    "/produtos/vendas-resumo/ ObterResumoProdutos"
  ],
  "omie_list_invoices": [
    "POST",
    "/produtos/nfconsultar/ ListarNF"
  ],
  "omie_get_invoice": [
    "POST",
    "/produtos/nfconsultar/ ConsultarNF"
  ],
  "omie_list_service_orders": [
    "POST",
    "/servicos/os/ ListarOS"
  ],
  "omie_get_service_order": [
    "POST",
    "/servicos/os/ ConsultarOS"
  ],
  "omie_list_services": [
    "POST",
    "/servicos/servico/ ListarCadastroServico"
  ],
  "omie_list_opportunities": [
    "POST",
    "/crm/oportunidades/ ListarOportunidades"
  ]
};
const SWITCHED_OFF: string[] = [];
const REQUIRED: Record<string, string[]> = {
  "omie_list_companies": [],
  "omie_list_clients": [],
  "omie_get_client": [],
  "omie_create_client": [
    "codigo_cliente_integracao",
    "razao_social"
  ],
  "omie_update_client": [],
  "omie_list_categories": [],
  "omie_list_bank_accounts": [],
  "omie_list_departments": [],
  "omie_list_sellers": [],
  "omie_list_products": [],
  "omie_get_product": [],
  "omie_list_stock_positions": [
    "dDataPosicao"
  ],
  "omie_get_product_stock": [
    "dDia"
  ],
  "omie_list_receivables": [],
  "omie_get_receivable": [],
  "omie_create_receivable": [
    "codigo_categoria",
    "codigo_cliente_fornecedor",
    "codigo_lancamento_integracao",
    "data_vencimento",
    "id_conta_corrente",
    "valor_documento"
  ],
  "omie_list_payables": [],
  "omie_get_payable": [],
  "omie_create_payable": [
    "codigo_categoria",
    "codigo_cliente_fornecedor",
    "codigo_lancamento_integracao",
    "data_vencimento",
    "id_conta_corrente",
    "valor_documento"
  ],
  "omie_search_titles": [],
  "omie_get_bank_statement": [
    "dPeriodoFinal",
    "dPeriodoInicial",
    "nCodCC"
  ],
  "omie_get_finance_summary": [
    "dDia"
  ],
  "omie_list_sales_orders": [],
  "omie_get_sales_order": [],
  "omie_get_sales_order_status": [
    "codigo_pedido"
  ],
  "omie_get_sales_summary": [
    "dDataFim",
    "dDataInicio"
  ],
  "omie_list_invoices": [],
  "omie_get_invoice": [],
  "omie_list_service_orders": [],
  "omie_get_service_order": [],
  "omie_list_services": [],
  "omie_list_opportunities": []
};
const PROBE = {"tool":"omie_list_companies","params":{"registros_por_pagina":1}};

describe('omie adapter: static contract', () => {
  it('posts every call with the keys from the connector variables', () => {
    expect(a.slug).toBe('omie');
    expect(a.region).toBe('br');
    expect(a.category).toBe('erp');
    expect(a.connector.baseUrl).toBe('https://app.omie.com.br/api/v1');
    expect(a.connector.authType).toBe('NONE');
    expect(a.requiredEnvVars).toEqual(['OMIE_APP_KEY', 'OMIE_APP_SECRET']);
    expect(a.envVarMeta.OMIE_APP_SECRET.secret).toBe(true);
    for (const t of a.tools) {
      const m = t.endpointMapping;
      expect(m.method).toBe('POST');
      expect(m.path).toMatch(/^\/[a-z]+\/[a-z-]+\/$/);
      const body = m.bodyMapping as { call: string; app_key: string; app_secret: string; param: unknown[] };
      expect(body.call).toMatch(/^[A-Z][A-Za-z]+$/);
      expect(body.app_key).toBe('{{OMIE_APP_KEY}}');
      expect(body.app_secret).toBe('{{OMIE_APP_SECRET}}');
      expect(Array.isArray(body.param)).toBe(true);
      expect(body.param).toHaveLength(1);
    }
  });

  it('turns Omie faultstring answers into failed calls, auth first', () => {
    const rules = a.connector.config?.errorWhen as Array<{ path: string; status: number; messageMatches?: string }>;
    expect(rules.map((r) => r.path)).toEqual(['faultstring', 'faultstring', 'faultstring', 'faultstring']);
    expect(rules[0]).toMatchObject({ status: 401 });
    expect(new RegExp(rules[0].messageMatches ?? '', 'i').test('A chave de acesso não está preenchida ou não é válida.')).toBe(true);
    expect(new RegExp(rules[2].messageMatches ?? '', 'i').test('ERROR: Não existem registros para a página [1]!')).toBe(true);
    expect(rules[3]).toEqual({ path: 'faultstring', status: 400 });
  });

  it('maps parameters into Omie field names inside param', () => {
    const param = (name: string): Record<string, unknown> => ((tool(name).endpointMapping.bodyMapping as { param: Record<string, unknown>[] }).param[0]);
    expect(param('omie_list_clients')).toMatchObject({ pagina: '$pagina', registros_por_pagina: '$registros_por_pagina', clientesFiltro: '$filtro' });
    expect(param('omie_get_bank_statement')).toEqual({ nCodCC: '$nCodCC', dPeriodoInicial: '$dPeriodoInicial', dPeriodoFinal: '$dPeriodoFinal', cExibirApenasSaldo: '$cExibirApenasSaldo' });
    expect(param('omie_create_receivable')).toMatchObject({ codigo_lancamento_integracao: '$codigo_lancamento_integracao', valor_documento: '$valor_documento', codigo_categoria: '$codigo_categoria' });
  });

  it('never settles, issues boletos or moves money', () => {
    const calls = a.tools.map((t) => (t.endpointMapping.bodyMapping as { call: string }).call);
    for (const c of calls) expect(c).not.toMatch(/Lancar|Baixa|Pagamento|Recebimento|Boleto|Excluir|Cancelar|Faturar|Transferencia/);
    for (const t of a.tools) {
      const param = (t.endpointMapping.bodyMapping as { param: Record<string, unknown>[] }).param[0];
      expect(Object.keys(param)).not.toEqual(expect.arrayContaining(['baixar_documento']));
      expect(Object.keys(param)).not.toEqual(expect.arrayContaining(['boleto']));
    }
  });

  it('pins the method and path of every tool', () => {
    const actual: Record<string, [string, string]> = {};
    for (const t of a.tools) actual[t.name] = [t.endpointMapping.method, `${t.endpointMapping.path} ${(t.endpointMapping.bodyMapping as { call: string }).call}`];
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

const live = process.env.RUN_OMIE_LIVE === '1' ? describe : describe.skip;
live('omie adapter: live reads', () => {
  it('lists the companies of the account', async () => {
    const res = await fetch('https://app.omie.com.br/api/v1/geral/empresas/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call: 'ListarEmpresas', app_key: process.env.OMIE_APP_KEY, app_secret: process.env.OMIE_APP_SECRET, param: [{ pagina: 1, registros_por_pagina: 1 }] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { empresas_cadastro?: unknown[]; faultstring?: string };
    expect(body.faultstring).toBeUndefined();
    expect(Array.isArray(body.empresas_cadastro)).toBe(true);
  });
});
