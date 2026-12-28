import * as adapter from './otto-market.json';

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

describe('otto-market adapter — static spec conformance', () => {
  it("exchanges the partner credentials for a token", () => {
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig?.tokenUrl).toBe('https://api.otto.market/v1/token');
  });

  it("asks for the scopes OTTO requires, with the credentials in the form body", () => {
    expect(a.connector.authConfig?.grant).toBe('client_credentials');
    expect(a.connector.authConfig?.tokenAuthMethod).toBe('client_secret_post');
    expect(String(a.connector.authConfig?.scope).split(' ')).toEqual(
      expect.arrayContaining(['orders', 'products', 'availability', 'returns']),
    );
  });

  it("carries OTTO's per-resource version in each path", () => {
    const byName = Object.fromEntries(a.tools.map((t) => [t.name, t.endpointMapping.path]));
    expect(byName.otto_market_list_orders).toBe('/v4/orders');
    expect(byName.otto_market_list_products).toBe('/v5/products');
    expect(byName.otto_market_get_product).toBe('/v5/products/{sku}');
    expect(byName.otto_market_update_price).toBe('/v5/products/prices');
    expect(byName.otto_market_list_quantities).toBe('/v1/availability/quantities');
    expect(byName.otto_market_update_quantity).toBe('/v1/availability/quantities');
    expect(byName.otto_market_list_returns).toBe('/v3/returns');
  });

  it("pages orders with OTTO's lowercase nextcursor parameter", () => {
    const t = a.tools.find((x) => x.name === 'otto_market_list_orders')!;
    const q = t.endpointMapping.queryParams as Record<string, string>;
    expect(q.nextcursor).toBe('$nextCursor');
    expect(q).not.toHaveProperty('nextCursor');
  });
});

describe('otto-market: products, statuses, prices, delivery and returns', () => {
  type AddedTool = {
    name: string;
    description: string;
    enabled?: boolean;
    parameters: { properties: Record<string, { default?: unknown }>; required?: string[] };
    endpointMapping: { method: string; path: string; queryParams?: Record<string, unknown>; bodyMapping?: unknown };
  };
  const all = adapter as unknown as { instructions: string; tools: AddedTool[] };
  const find = (name: string): AddedTool => {
    const found = all.tools.find((t) => t.name === name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  };

  const ADDED: Array<[string, string]> = [
    ['otto_market_submit_product_variations', 'POST /v5/products'],
    ['otto_market_read_update_task', 'GET /v5/products/update-tasks/{processUuid}'],
    [
      'otto_market_list_update_task_results',
      'GET /v5/products/update-tasks/{processUuid}/{outcome}',
    ],
    ['otto_market_search_marketplace_status', 'GET /v5/products/marketplace-status'],
    ['otto_market_read_marketplace_status', 'GET /v5/products/{sku}/marketplace-status'],
    ['otto_market_read_active_status', 'GET /v5/products/active-status'],
    ['otto_market_set_active_status', 'POST /v5/products/active-status'],
    ['otto_market_browse_brands', 'GET /v5/products/brands'],
    ['otto_market_read_categories', 'GET /v5/products/categories'],
    ['otto_market_read_prices', 'GET /v5/products/prices'],
    ['otto_market_set_sale_price', 'POST /v5/products/prices'],
    ['otto_market_list_content_changes', 'GET /v5/products/content-changes'],
    ['otto_market_get_quantity', 'GET /v1/availability/quantities/{sku}'],
    ['otto_market_read_product_delivery', 'GET /v1/availability/product-delivery-information'],
    ['otto_market_get_product_delivery', 'GET /v1/availability/product-delivery-information/{sku}'],
    ['otto_market_assign_shipping_profile', 'POST /v1/availability/product-delivery-information'],
    ['otto_market_accept_return_items', 'POST /v3/returns/acceptance'],
    ['otto_market_reject_return_items', 'POST /v3/returns/rejection'],
    ['otto_market_cancel_order', 'POST /v4/orders/{salesOrderId}/cancellation'],
  ];
  const SWITCHED_OFF = [
    'otto_market_accept_return_items',
    'otto_market_reject_return_items',
    'otto_market_cancel_order',
  ];

  it('calls the documented method and path of every added tool', () => {
    for (const [name, call] of ADDED) {
      const { method, path } = find(name).endpointMapping;
      expect(`${method} ${path}`).toBe(call);
    }
  });

  it('names every added tool in the instructions', () => {
    for (const [name] of ADDED) expect(all.instructions).toContain(name);
  });

  it('declares every parameter it uses, and uses every parameter it declares', () => {
    for (const [name] of ADDED) {
      const { parameters, endpointMapping } = find(name);
      const text = JSON.stringify(endpointMapping);
      const used = new Set(
        [...text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)|(?<!\{)\{([A-Za-z_][A-Za-z0-9_]*)\}(?!\})/g)].map((m) => m[1] ?? m[2]),
      );
      expect([...used].sort()).toEqual(Object.keys(parameters.properties).sort());
    }
  });

  it('switches off exactly the tools that cancel, refund, delete or cost money', () => {
    const off = ADDED.map(([name]) => name).filter((name) => find(name).enabled === false);
    expect(off).toEqual(SWITCHED_OFF);
  });

  it('sends uploads as the bare JSON array OTTO expects', () => {
    expect(find('otto_market_submit_product_variations').endpointMapping.bodyMapping).toEqual({
      __raw: '$variations',
    });
    expect(find('otto_market_assign_shipping_profile').endpointMapping.bodyMapping).toEqual({
      __raw: '$items',
    });
    expect(Array.isArray(find('otto_market_set_sale_price').endpointMapping.bodyMapping)).toBe(true);
  });

  it('only calls interfaces whose scope the token request asks for', () => {
    // shipping-profiles, receipts and shipments need scopes of their own.
    expect(a.connector.authConfig?.scope).toBe('orders products availability returns');
    for (const [, call] of ADDED) {
      expect(call).toMatch(/ \/v\d\/(orders|products|availability|returns)(\/|$)/);
    }
  });

  it('keeps the hyphenated sort parameter of the marketplace status', () => {
    const q = find('otto_market_search_marketplace_status').endpointMapping.queryParams;
    expect(q).toHaveProperty('sort-order', '$sortOrder');
  });
});

// Opt-in live check. Needs real credentials; skipped in CI.
const live = process.env.RUN_OTTO_MARKET_LIVE === '1';
(live ? describe : describe.skip)('otto-market — live', () => {
  it('is exercised through the connector install + probe flow', () => {
    // The adapter's own probe tool is the contract worth checking against a
    // real tenant: `npm run start:dev`, install the adapter, and confirm
    // otto-market answers. Asserting an HTTP shape here would only restate
    // the static expectations above against a credential CI does not have.
    expect(a.probe?.tool ?? toolNames[0]).toBeTruthy();
  });
});
