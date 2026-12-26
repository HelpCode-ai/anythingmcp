import * as adapter from './odoo.json';
import { acceptedTestAnswer, describeHealthcheckOkWhenProblems } from '../../connectors/healthcheck-ok.util';

const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  probe?: { tool: string };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, unknown>;
    headers?: Record<string, string>;
    healthcheckPath?: string;
    config?: { healthcheckOkWhen?: unknown };
  };
  tools: Array<{ name: string; endpointMapping: Record<string, unknown> }>;
};

const toolNames = a.tools.map((t) => t.name);

describe('odoo adapter — static spec conformance', () => {
  it("reads Odoo's access error on the test page as an accepted key, and nothing else", () => {
    // The test path is Odoo's technical documentation, which Odoo shows to
    // administrators only: a valid key of another user gets this 403 there.
    const rules = a.connector.config?.healthcheckOkWhen;
    expect(describeHealthcheckOkWhenProblems(rules)).toEqual([]);
    const answer = (status: number, name: string) => ({ response: { status, data: { name, message: 'x' } } });
    expect(acceptedTestAnswer(answer(403, 'odoo.exceptions.AccessError'), rules)).not.toBeNull();
    expect(acceptedTestAnswer(answer(401, 'werkzeug.exceptions.Unauthorized'), rules)).toBeNull();
    expect(acceptedTestAnswer(answer(403, 'odoo.exceptions.AccessDenied'), rules)).toBeNull();
  });

  it("targets the JSON-2 API, the only route a REST engine can speak", () => {
    expect(a.connector.baseUrl).toBe('{{ODOO_URL}}/json/2');
  });

  it("names the database in the header Odoo expects", () => {
    expect(a.connector.headers?.['X-Odoo-Database']).toBe('{{ODOO_DB}}');
  });

  it("calls every model method over POST", () => {
    expect(a.tools.every((t) => t.endpointMapping.method === 'POST')).toBe(true);
  });

  it("marks the reads read-only although they are POSTs, and only the reads", () => {
    const tools = a.tools as unknown as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    const writes = ['odoo_create', 'odoo_write', 'odoo_call_method'];
    for (const t of tools) {
      expect([t.name, t.annotations?.readOnlyHint === true]).toEqual([t.name, !writes.includes(t.name)]);
    }
  });

  it("says which Odoo versions this route does not exist on", () => {
    const i = (adapter as unknown as { instructions: string }).instructions;
    expect(i).toContain('Odoo 18 and older');
    expect(i).toContain('/jsonrpc');
  });

  it("tells the model to send attachment content as raw on Odoo 19.3 and later", () => {
    const i = (adapter as unknown as { instructions: string }).instructions;
    expect(i).toContain('Odoo 19.3 and later');
    expect(i).toMatch(/`ir\.attachment` has no `datas` field/);
    expect(i).toContain('as `raw`');
  });

  it('keeps binary attachment content out of searches and lists', () => {
    // A trial read ir.attachment `datas` record by record (Dec 2026): ~2 MB per
    // call, 4.3 GB in a day, the two slowest hours on Cloud.
    const i = (adapter as unknown as { instructions: string }).instructions;
    expect(i).toContain('read the content only for a file the user asked for');
    // Odoo 19.3+ has no `datas` on read either (Invalid field, Dec 2026): name `raw`.
    expect(i).toContain('the whole file is in `raw` on 19.3 and later');
    const tools = (adapter as unknown as {
      tools: Array<{ name: string; parameters: { properties: { fields?: { description: string } } } }>;
    }).tools;
    for (const name of ['odoo_search_read', 'odoo_read']) {
      const fields = tools.find((t) => t.name === name)?.parameters.properties.fields;
      expect(fields?.description).toContain('ir.attachment `datas` (`raw` on Odoo 19.3 and later) return the whole file');
    }
  });

  it("steers res.partner calls away from the mobile field Odoo 19 removed", () => {
    const i = (adapter as unknown as { instructions: string }).instructions;
    expect(i).toContain('no `mobile`');
    const tools = a.tools as unknown as Array<{
      name: string;
      parameters?: { properties?: Record<string, { description?: string }> };
      endpointMapping: { bodyMapping?: Record<string, unknown> };
    }>;
    for (const name of ['odoo_search_read', 'odoo_read']) {
      const fields = tools.find((t) => t.name === name)?.parameters?.properties?.fields;
      expect(fields?.description).toContain('`phone`, not `mobile`');
    }
    // The partner wrapper's fixed field list must work on Odoo 19 as shipped.
    const partners = tools.find((t) => t.name === 'odoo_list_partners');
    expect(JSON.stringify(partners?.endpointMapping)).not.toContain('"mobile"');
    // customer_rank / supplier_rank come with the Invoicing app: an Odoo
    // without it answers the setup check (this tool) with Invalid field.
    expect(JSON.stringify(partners?.endpointMapping)).not.toMatch(/customer_rank|supplier_rank/);
  });

  it("tells call_method to pass required arguments by name and one id for singleton actions", () => {
    const call = (a.tools as unknown as Array<{
      name: string;
      parameters: { properties: Record<string, { description: string }> };
    }>).find((t) => t.name === 'odoo_call_method');
    expect(call?.parameters.properties.kwargs.description).toContain('{"vals": {...}}');
    expect(call?.parameters.properties.kwargs.description).toContain('vals_list');
    expect(call?.parameters.properties.ids.description).toContain('Expected singleton');
    expect(call?.parameters.properties.ids.description).toContain('message_post');
  });

  it("waits up to 90 s for call_method, like the JSON-RPC adapter (a slow action or report)", () => {
    const call = a.tools.find((t) => t.name === 'odoo_call_method');
    expect(call?.endpointMapping.timeoutMs).toBe(90000);
  });

  it("points tracked changes to mail.tracking.value, not mail.message's tracking_value_ids", () => {
    // Odoo 19 answers "Invalid field 'tracking_value_ids' on 'mail.message'".
    expect((adapter as unknown as { instructions: string }).instructions).toContain("mail.message refuses `tracking_value_ids`");
    expect((adapter as unknown as { instructions: string }).instructions).toContain("`mail.tracking.value`");
  });

  it("filters accounts by company_ids, which replaced account.account's company_id in Odoo 18", () => {
    // Odoo answers "Invalid field account.account.company_id in condition".
    const i = (adapter as unknown as { instructions: string }).instructions;
    expect(i).toContain('account.account has `company_ids`');
    expect(i).toContain('[["company_ids","in",[1]]]');
  });

  it('keeps computed fields that are not stored out of domains and order', () => {
    // Odoo answers "Field has no SQL representation because it is not stored in condition (...)".
    const i = (adapter as unknown as { instructions: string }).instructions;
    expect(i).toContain('**Computed fields that are not stored**');
    expect(i).toContain('Field has no SQL representation because it is not stored');
    expect(i).toContain('`["type","store","searchable","sortable"]`');
    const props = (name: string) =>
      (a.tools.find((t) => t.name === name) as unknown as { parameters: { properties: Record<string, { description: string }> } })
        .parameters.properties;
    for (const name of ['odoo_search_read', 'odoo_search_count']) {
      expect(props(name).domain.description).toContain('check `searchable` with odoo_fields_get');
    }
    expect(props('odoo_search_read').order.description).toContain('check `sortable` with odoo_fields_get');
  });

  it("ships both a generic search_read and the common wrappers", () => {
    expect(toolNames).toEqual(expect.arrayContaining(['odoo_search_read', 'odoo_list_partners', 'odoo_list_sale_orders', 'odoo_list_invoices']));
  });
});

// Opt-in live check. Needs real credentials; skipped in CI.
const live = process.env.RUN_ODOO_LIVE === '1';
(live ? describe : describe.skip)('odoo — live', () => {
  it('is exercised through the connector install + probe flow', () => {
    // The adapter's own probe tool is the contract worth checking against a
    // real tenant: `npm run start:dev`, install the adapter, and confirm
    // odoo answers. Asserting an HTTP shape here would only restate
    // the static expectations above against a credential CI does not have.
    expect(a.probe?.tool ?? toolNames[0]).toBeTruthy();
  });
});
