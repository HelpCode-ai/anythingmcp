import * as adapter from './lightspeed-r-series.json';
/**
 * Lightspeed Retail R-Series (API V3) adapter.
 *
 * Static checks always run: the authorization-code sign-in at Lightspeed's
 * current OAuth server (cloud.lightspeedapp.com/auth/oauth, which replaced
 * /oauth/authorize.php and /oauth/access_token.php in 2024), every route under
 * /Account/<account id>/ against the R-Series reference
 * (https://developers.lightspeedhq.com/retail/), the write bodies, and that
 * archiving an item installs switched off. No tool creates, refunds or voids a
 * sale or takes a payment.
 *
 * Live checks run only with RUN_LIGHTSPEED_R_SERIES_LIVE=1, a token from a
 * finished sign-in in LIGHTSPEED_R_ACCESS_TOKEN and the account number in
 * LIGHTSPEED_R_ACCOUNT_ID: they read the account and one item. Reads only.
 *
 *   RUN_LIGHTSPEED_R_SERIES_LIVE=1 LIGHTSPEED_R_ACCESS_TOKEN=... LIGHTSPEED_R_ACCOUNT_ID=... npx jest src/adapters/intl/lightspeed-r-series.live.spec.ts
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
  "lightspeed_r_series_get_account": [
    "GET",
    "/Account.json"
  ],
  "lightspeed_r_series_list_shops": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Shop.json"
  ],
  "lightspeed_r_series_list_registers": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Register.json"
  ],
  "lightspeed_r_series_list_employees": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Employee.json"
  ],
  "lightspeed_r_series_list_employee_hours": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/EmployeeHours.json"
  ],
  "lightspeed_r_series_list_items": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Item.json"
  ],
  "lightspeed_r_series_get_item": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Item/{item_id}.json"
  ],
  "lightspeed_r_series_create_item": [
    "POST",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Item.json"
  ],
  "lightspeed_r_series_update_item": [
    "PUT",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Item/{item_id}.json"
  ],
  "lightspeed_r_series_archive_item": [
    "DELETE",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Item/{item_id}.json"
  ],
  "lightspeed_r_series_list_categories": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Category.json"
  ],
  "lightspeed_r_series_list_vendors": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Vendor.json"
  ],
  "lightspeed_r_series_list_customers": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Customer.json"
  ],
  "lightspeed_r_series_get_customer": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Customer/{customer_id}.json"
  ],
  "lightspeed_r_series_create_customer": [
    "POST",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Customer.json"
  ],
  "lightspeed_r_series_update_customer": [
    "PUT",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Customer/{customer_id}.json"
  ],
  "lightspeed_r_series_list_sales": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Sale.json"
  ],
  "lightspeed_r_series_get_sale": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Sale/{sale_id}.json"
  ],
  "lightspeed_r_series_list_sale_lines": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/SaleLine.json"
  ],
  "lightspeed_r_series_list_sale_payments": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/SalePayment.json"
  ],
  "lightspeed_r_series_list_payment_types": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/PaymentType.json"
  ],
  "lightspeed_r_series_list_quotes": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Quote.json"
  ],
  "lightspeed_r_series_get_quote": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Quote/{quote_id}.json"
  ],
  "lightspeed_r_series_list_workorders": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Workorder.json"
  ],
  "lightspeed_r_series_get_workorder": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Workorder/{workorder_id}.json"
  ],
  "lightspeed_r_series_update_workorder": [
    "PUT",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Workorder/{workorder_id}.json"
  ],
  "lightspeed_r_series_list_workorder_statuses": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/WorkorderStatus.json"
  ],
  "lightspeed_r_series_list_purchase_orders": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Order.json"
  ],
  "lightspeed_r_series_get_purchase_order": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Order/{order_id}.json"
  ],
  "lightspeed_r_series_get_credit_account": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/CreditAccount/{credit_account_id}.json"
  ],
  "lightspeed_r_series_list_inventory_logs": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/InventoryLog.json"
  ],
  "lightspeed_r_series_report_tax_class_sales_by_day": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Reports/Accounting/TaxClassSalesByDay.json"
  ],
  "lightspeed_r_series_report_payments_by_day": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Reports/Accounting/PaymentsByDay.json"
  ],
  "lightspeed_r_series_report_taxes_by_day": [
    "GET",
    "/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/Reports/Accounting/TaxesByDay.json"
  ]
};
const SWITCHED_OFF = [
  "lightspeed_r_series_archive_item"
];
const REQUIRED: Record<string, string[]> = {
  "lightspeed_r_series_get_account": [],
  "lightspeed_r_series_list_shops": [],
  "lightspeed_r_series_list_registers": [],
  "lightspeed_r_series_list_employees": [],
  "lightspeed_r_series_list_employee_hours": [],
  "lightspeed_r_series_list_items": [],
  "lightspeed_r_series_get_item": [
    "item_id"
  ],
  "lightspeed_r_series_create_item": [
    "description"
  ],
  "lightspeed_r_series_update_item": [
    "item_id"
  ],
  "lightspeed_r_series_archive_item": [
    "item_id"
  ],
  "lightspeed_r_series_list_categories": [],
  "lightspeed_r_series_list_vendors": [],
  "lightspeed_r_series_list_customers": [],
  "lightspeed_r_series_get_customer": [
    "customer_id"
  ],
  "lightspeed_r_series_create_customer": [
    "first_name",
    "last_name"
  ],
  "lightspeed_r_series_update_customer": [
    "customer_id"
  ],
  "lightspeed_r_series_list_sales": [],
  "lightspeed_r_series_get_sale": [
    "sale_id"
  ],
  "lightspeed_r_series_list_sale_lines": [],
  "lightspeed_r_series_list_sale_payments": [],
  "lightspeed_r_series_list_payment_types": [],
  "lightspeed_r_series_list_quotes": [],
  "lightspeed_r_series_get_quote": [
    "quote_id"
  ],
  "lightspeed_r_series_list_workorders": [],
  "lightspeed_r_series_get_workorder": [
    "workorder_id"
  ],
  "lightspeed_r_series_update_workorder": [
    "workorder_id"
  ],
  "lightspeed_r_series_list_workorder_statuses": [],
  "lightspeed_r_series_list_purchase_orders": [],
  "lightspeed_r_series_get_purchase_order": [
    "order_id"
  ],
  "lightspeed_r_series_get_credit_account": [
    "credit_account_id"
  ],
  "lightspeed_r_series_list_inventory_logs": [],
  "lightspeed_r_series_report_tax_class_sales_by_day": [
    "end_date",
    "start_date"
  ],
  "lightspeed_r_series_report_payments_by_day": [
    "end_date",
    "start_date"
  ],
  "lightspeed_r_series_report_taxes_by_day": [
    "end_date",
    "start_date"
  ]
};
const PROBE = {"tool":"lightspeed_r_series_list_shops","params":{"limit":1}};

describe('lightspeed-r-series adapter: static contract', () => {
  it('signs in at the current Lightspeed OAuth server with the merchant\'s own API client', () => {
    expect(a.slug).toBe('lightspeed-r-series');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('e-commerce');
    expect(a.connector.baseUrl).toBe('https://api.lightspeedapp.com/API/V3');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      clientId: '{{LIGHTSPEED_R_CLIENT_ID}}',
      clientSecret: '{{LIGHTSPEED_R_CLIENT_SECRET}}',
      authorizationUrl: 'https://cloud.lightspeedapp.com/auth/oauth/authorize',
      tokenUrl: 'https://cloud.lightspeedapp.com/auth/oauth/token',
      scopes: 'employee:all employee:reports',
    });
    expect(a.requiredEnvVars).toEqual(['LIGHTSPEED_R_CLIENT_ID', 'LIGHTSPEED_R_CLIENT_SECRET', 'LIGHTSPEED_R_ACCOUNT_ID']);
    expect(a.envVarMeta.LIGHTSPEED_R_CLIENT_SECRET.secret).toBe(true);
    expect(a.envVarMeta.LIGHTSPEED_R_ACCOUNT_ID.secret).toBeUndefined();
  });

  it('says it is R-Series so users do not confuse it with X-Series or eCom', () => {
    expect(a.description).toMatch(/R-Series/);
    expect(a.description).toMatch(/Not X-Series/);
    expect(a.instructions).toMatch(/not for Lightspeed Retail X-Series/);
  });

  it('puts every account route under the configured account and asks for JSON', () => {
    for (const t of a.tools) {
      if (t.name === 'lightspeed_r_series_get_account') continue;
      expect(t.endpointMapping.path.startsWith('/Account/{{LIGHTSPEED_R_ACCOUNT_ID}}/')).toBe(true);
      expect(t.endpointMapping.path.endsWith('.json')).toBe(true);
    }
    expect(tool('lightspeed_r_series_list_items').endpointMapping.queryParams).toMatchObject({ itemCode: '$item_code', load_relations: '$load_relations', after: '$after', limit: '$limit' });
    expect(tool('lightspeed_r_series_report_tax_class_sales_by_day').endpointMapping.queryParams).toEqual({ startDate: '$start_date', endDate: '$end_date' });
  });

  it('keeps the write bodies in Lightspeed field names and never moves money', () => {
    expect(tool('lightspeed_r_series_update_workorder').endpointMapping.bodyMapping).toEqual({
      workorderStatusID: '$workorder_status_id', employeeID: '$employee_id', etaOut: '$eta_out', note: '$note', internalNote: '$internal_note', hookIn: '$hook_in', hookOut: '$hook_out',
    });
    expect(tool('lightspeed_r_series_create_customer').endpointMapping.bodyMapping).toMatchObject({ firstName: '$first_name', lastName: '$last_name', Contact: '$contact' });
    expect(tool('lightspeed_r_series_create_item').endpointMapping.bodyMapping).toMatchObject({ description: '$description', Prices: '$prices', itemType: '$item_type' });
    for (const t of a.tools) {
      if (t.endpointMapping.method !== 'GET') expect(t.endpointMapping.path).not.toMatch(/Sale|Payment|Refund|CreditAccount/);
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

const live = process.env.RUN_LIGHTSPEED_R_SERIES_LIVE === '1' ? describe : describe.skip;
live('lightspeed-r-series adapter: live reads', () => {
  it('reads the account and one item', async () => {
    const headers = { Authorization: `Bearer ${process.env.LIGHTSPEED_R_ACCESS_TOKEN}`, Accept: 'application/json' };
    const accountId = process.env.LIGHTSPEED_R_ACCOUNT_ID;
    for (const p of ['/Account.json', `/Account/${accountId}/Item.json?limit=1`]) {
      const res = await fetch(`https://api.lightspeedapp.com/API/V3${p}`, { headers });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { '@attributes'?: unknown })['@attributes']).toBeDefined();
    }
  });
});
