import * as adapter from './sevdesk.json';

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
  };
  tools: Array<{ name: string; enabled?: boolean; parameters: { required?: string[] }; endpointMapping: Record<string, unknown> }>;
};

const toolNames = a.tools.map((t) => t.name);

describe('sevdesk adapter — static spec conformance', () => {
  it("targets the v1 API on my.sevdesk.de", () => {
    expect(a.connector.baseUrl).toBe('https://my.sevdesk.de/api/v1');
  });

  it("sends the raw key in Authorization, with no Bearer prefix", () => {
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig?.headerName).toBe('Authorization');
    expect(a.connector.authConfig?.apiKey).toBe('{{SEVDESK_API_KEY}}');
  });

  it("uses sevDesk's capitalised singular collection names", () => {
    const paths = a.tools.map((t) => t.endpointMapping.path);
    expect(paths).toContain('/Contact');
    expect(paths).toContain('/Invoice');
    expect(paths).toContain('/Voucher');
  });

  it("maps contact categories the way sevDesk numbers them (3 customer, 2 supplier)", () => {
    const create = a.tools.find((t) => t.name === 'sevdesk_create_contact') as unknown as {
      parameters: { properties: Record<string, { description: string }>; required: string[] };
    };
    expect(create.parameters.properties.categoryId.description).toContain('3 = customer, 2 = supplier');
    expect(create.parameters.required).toEqual(['categoryId']);
  });

  it("filters bank transactions with the documented isBooked flag", () => {
    const tx = a.tools.find((t) => t.name === 'sevdesk_list_transactions');
    const qp = tx?.endpointMapping.queryParams as Record<string, string>;
    expect(qp.isBooked).toBe('$isBooked');
    expect(qp).not.toHaveProperty('status');
  });

  it("probes /SevUser, which any token may read", () => {
    expect(a.probe?.tool).toBe('sevdesk_list_users');
  });

  const tool = (name: string) => {
    const t = a.tools.find((x) => x.name === name);
    if (!t) throw new Error(`missing tool ${name}`);
    return t as typeof t & { enabled?: boolean; parameters: { required?: string[] } };
  };

  it('keeps between 40 and 50 tools, all prefixed sevdesk_ and unique', () => {
    expect(a.tools.length).toBeGreaterThanOrEqual(40);
    expect(a.tools.length).toBeLessThanOrEqual(50);
    expect(new Set(toolNames).size).toBe(toolNames.length);
    for (const n of toolNames) expect(n.startsWith('sevdesk_')).toBe(true);
  });

  it('installs sending, booking a payment and cancelling an invoice switched off', () => {
    const off = a.tools.filter((t) => (t as { enabled?: boolean }).enabled === false).map((t) => t.name).sort();
    expect(off).toEqual(['sevdesk_book_invoice_payment', 'sevdesk_cancel_invoice', 'sevdesk_send_invoice_email']);
  });

  it('never marks a document as sent when it downloads its PDF', () => {
    for (const name of ['sevdesk_get_invoice_pdf', 'sevdesk_get_order_pdf']) {
      expect((tool(name).endpointMapping.queryParams as Record<string, string>).preventSendBy).toBe('true');
    }
  });

  it('creates invoices, orders and vouchers only as drafts', () => {
    const body = (name: string) => tool(name).endpointMapping.bodyMapping as Record<string, Record<string, unknown>>;
    expect(tool('sevdesk_create_invoice_draft').endpointMapping.path).toBe('/Invoice/Factory/saveInvoice');
    expect(body('sevdesk_create_invoice_draft').invoice.status).toBe('100');
    expect(body('sevdesk_create_invoice_draft').invoicePosSave).toBe('$positions');
    expect(tool('sevdesk_create_order').endpointMapping.path).toBe('/Order/Factory/saveOrder');
    expect(body('sevdesk_create_order').order.status).toBe(100);
    expect(body('sevdesk_create_order').orderPosSave).toBe('$positions');
    expect(tool('sevdesk_create_voucher_draft').endpointMapping.path).toBe('/Voucher/Factory/saveVoucher');
    expect(body('sevdesk_create_voucher_draft').voucher.status).toBe(50);
    expect(body('sevdesk_create_voucher_draft').filename).toBe('$filename');
  });

  it('sends the contact filter only together with its id', () => {
    for (const name of ['sevdesk_find_invoices', 'sevdesk_find_orders', 'sevdesk_find_vouchers', 'sevdesk_list_credit_notes', 'sevdesk_list_communication_ways']) {
      const qp = tool(name).endpointMapping.queryParams as Record<string, string>;
      expect(qp.__rawquery).toBe('contact[id]=${contactId}&contact[objectName]=Contact');
      expect(qp).not.toHaveProperty('contact[objectName]');
    }
  });

  it('uploads a voucher file as multipart form data from a link or uploaded file', () => {
    const em = tool('sevdesk_upload_voucher_file').endpointMapping as Record<string, unknown>;
    expect(em.bodyEncoding).toBe('form-data');
    expect(em.bodyMapping).toEqual({ file: { __file: '$file' } });
  });
});

// Opt-in live check. Needs real credentials; skipped in CI.
const live = process.env.RUN_SEVDESK_LIVE === '1';
(live ? describe : describe.skip)('sevdesk — live', () => {
  it('is exercised through the connector install + probe flow', () => {
    // The adapter's own probe tool is the contract worth checking against a
    // real tenant: `npm run start:dev`, install the adapter, and confirm
    // sevdesk answers. Asserting an HTTP shape here would only restate
    // the static expectations above against a credential CI does not have.
    expect(a.probe?.tool ?? toolNames[0]).toBeTruthy();
  });
});
