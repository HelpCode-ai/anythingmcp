import * as adapter from './odoo-jsonrpc.json';
import * as json2 from './odoo.json';

const a = adapter as unknown as {
  requiredEnvVars: string[];
  connector: { baseUrl: string; authType: string; healthcheckPath?: string };
  tools: Array<{
    name: string;
    annotations?: { readOnlyHint?: boolean };
    endpointMapping: { method: string; path: string; bodyTemplate?: string };
  }>;
};

// Verified against a live Odoo (Oct 2026): every tool through the real engine,
// including a create → write → activity_schedule → unlink cycle.
describe('odoo-jsonrpc adapter: static spec conformance', () => {
  it('talks to /jsonrpc with execute_kw and the four credentials', () => {
    expect(a.requiredEnvVars).toEqual(['ODOO_URL', 'ODOO_DB', 'ODOO_UID', 'ODOO_API_KEY']);
    for (const t of a.tools) {
      expect(t.endpointMapping).toMatchObject({ method: 'POST', path: '/jsonrpc' });
      const body = t.endpointMapping.bodyTemplate ?? '';
      expect(body).toContain('"execute_kw"');
      // uid is a number in Odoo's signature: never quoted.
      expect(body).toContain('"{{ODOO_DB}}",{{ODOO_UID}},"{{ODOO_API_KEY}}"');
    }
  });

  it('keeps the tool names of the JSON-2 adapter, so a connector can move between them', () => {
    const names = (json2 as unknown as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(a.tools.map((t) => t.name).sort()).toEqual([...names].sort());
  });

  it('marks the reads read-only although they are POSTs', () => {
    const reads = a.tools.filter((t) => !/create|write|call_method/.test(t.name));
    expect(reads.length).toBeGreaterThan(0);
    for (const t of reads) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  it('tells the model to send attachment content as raw on Odoo 19.3 and later', () => {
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

  it("tells the model account.account has company_ids, not company_id, since Odoo 18", () => {
    const i = (adapter as unknown as { instructions: string }).instructions;
    expect(i).toContain('account.account has `company_ids`, not `company_id`, since 18');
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

  it('tells the model that record methods need the record ids in args', () => {
    // Odoo answers "tuple index out of range" to action_confirm, unlink, ... called with args: [].
    const call = a.tools.find((t) => t.name === 'odoo_call_method') as unknown as {
      description: string;
      parameters: { properties: { args: { description: string } } };
    };
    expect(call.description).toContain('tuple index out of range');
    expect(call.parameters.properties.args.description).toContain('e.g. [[42]] or [[42, 43]]');
    expect(call.parameters.properties.args.description).toContain('tuple index out of range');
  });

  it('checks the connection on a path every Odoo version serves', () => {
    expect(a.connector.healthcheckPath).toBe('/web/health');
  });

  it('reads partners with fields every Odoo has, since the setup check calls this tool', () => {
    const partners = a.tools.find((t) => t.name === 'odoo_list_partners');
    // customer_rank / supplier_rank come with the Invoicing app only.
    expect(partners?.endpointMapping.bodyTemplate).not.toMatch(/customer_rank|supplier_rank/);
  });
});
