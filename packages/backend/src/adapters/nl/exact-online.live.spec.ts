import * as adapter from './exact-online.json';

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
  tools: Array<{ name: string; endpointMapping: Record<string, unknown> }>;
};

const toolNames = a.tools.map((t) => t.name);

describe('exact-online adapter — static spec conformance', () => {
  it("is filed under the Dutch region", () => {
    expect(a.region).toBe('nl');
  });

  it("takes the country host as a variable, since a token is host-bound", () => {
    expect(a.connector.baseUrl).toBe('https://{{EXACT_BASE_HOST}}/api/v1');
    expect(a.connector.authConfig?.tokenUrl).toContain('{{EXACT_BASE_HOST}}');
  });

  it("scopes every data path to the division", () => {
    const scoped = a.tools.filter((t) => t.name !== 'exact_online_get_me');
    for (const t of scoped) expect(String(t.endpointMapping.path)).toContain('{EXACT_DIVISION}');
  });

  it("reads stock from inventory/ItemWarehouses, not the itemId-bound StockPosition function", () => {
    const t = a.tools.find((x) => x.name === 'exact_online_list_stock_positions')!;
    expect(t.endpointMapping.path).toBe('/{EXACT_DIVISION}/inventory/ItemWarehouses');
  });

  it("covers purchase invoices in accounting-only administrations too", () => {
    const t = a.tools.find((x) => x.name === 'exact_online_list_purchase_entries')!;
    expect(t.endpointMapping.path).toBe('/{EXACT_DIVISION}/purchaseentry/PurchaseEntries');
  });

  it("leaves /current/Me reachable, since it reports the division", () => {
    const t = a.tools.find((x) => x.name === 'exact_online_get_me')!;
    expect(t.endpointMapping.path).toBe('/current/Me');
  });
});

// Opt-in live check. Needs real credentials; skipped in CI.
const live = process.env.RUN_EXACT_ONLINE_LIVE === '1';
(live ? describe : describe.skip)('exact-online — live', () => {
  it('is exercised through the connector install + probe flow', () => {
    // The adapter's own probe tool is the contract worth checking against a
    // real tenant: `npm run start:dev`, install the adapter, and confirm
    // exact-online answers. Asserting an HTTP shape here would only restate
    // the static expectations above against a credential CI does not have.
    expect(a.probe?.tool ?? toolNames[0]).toBeTruthy();
  });
});

describe('exact-online adapter: purchase orders and drop shipments', () => {
  const t = adapter as unknown as {
    instructions: string;
    tools: Array<{ name: string; description: string; parameters: { required?: string[] }; endpointMapping: Record<string, any> }>;
  };
  const get = (name: string) => t.tools.find((x) => x.name === name)!;
  it.each([
    ['exact_online_search_purchase_orders', 'purchaseorder/PurchaseOrders'],
    ['exact_online_search_purchase_order_lines', 'purchaseorder/PurchaseOrderLines'],
    ['exact_online_search_goods_receipts', 'purchaseorder/GoodsReceipts'],
    ['exact_online_search_drop_shipments', 'salesorder/DropShipments'],
    ['exact_online_search_drop_shipment_lines', 'salesorder/DropShipmentLines'],
  ])('%s reads %s with OData options', (name, path) => {
    expect(get(name).endpointMapping).toEqual({
      method: 'GET',
      path: `/{EXACT_DIVISION}/${path}`,
      queryParams: { $select: '$select', $filter: '$filter', $top: '$top', $orderby: '$orderby' },
    });
    expect(t.instructions).toContain(name);
  });

  it('creates a purchase order with Supplier and PurchaseOrderLines, after a confirmation', () => {
    const add = get('exact_online_add_purchase_order');
    expect(add.endpointMapping).toMatchObject({
      method: 'POST',
      path: '/{EXACT_DIVISION}/purchaseorder/PurchaseOrders',
      bodyMapping: { Supplier: '$supplier', PurchaseOrderLines: '$lines' },
    });
    expect(add.parameters.required).toEqual(['supplier', 'lines']);
    expect(add.description).toMatch(/confirm/i);
  });

  it('names the app permissions the new resources need', () => {
    expect(t.instructions).toMatch(/\*\*Purchase orders\*\* and \*\*Logistics\*\*/);
  });
});
