import { existsSync } from 'fs';
import { join } from 'path';
import * as adapter from './billbee.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';

/**
 * Two layers of verification for the Billbee adapter:
 *
 *   1. Static — always runs. Asserts the adapter targets the Billbee REST API
 *      (https://api.billbee.io/api/v1), uses BOTH auth layers Billbee requires
 *      (HTTP Basic Auth via login email + API password AND the X-Billbee-Api-Key
 *      header), and exposes the documented order/product/customer/shipment paths.
 *
 *   2. Live — skipped in CI. Billbee enforces a two-stage auth gate, verified
 *      live: a request with NO X-Billbee-Api-Key header is rejected with 403
 *      "X-Billbee-Api-Key Header is missing"; a request WITH a (bogus) key plus
 *      bogus Basic Auth is rejected with 400 — either way not 404, proving the
 *      endpoint exists and both layers are wired. A full data test needs a valid
 *      BILLBEE_API_KEY (requested from Billbee), the account login email, and an
 *      API password.
 *
 *   Run live with:  RUN_BILLBEE_LIVE=1 npx jest src/adapters/de/billbee.live.spec.ts
 */

describe('billbee adapter — static spec conformance', () => {
  const a = adapter as unknown as {
    connector: {
      baseUrl: string;
      authType: string;
      authConfig: Record<string, string>;
      headers?: Record<string, string>;
    };
    tools: Array<{ name: string; endpointMapping: { method: string; path: string } }>;
  };

  it('has its logo in the frontend (the icon was a 404 on every connector list)', () => {
    const icon = (adapter as unknown as { icon: string }).icon;
    expect(icon).toBe('billbee');
    expect(existsSync(join(__dirname, '../../../../frontend/public/logos/connectors', `${icon}.svg`))).toBe(true);
  });

  it('targets the Billbee REST API base URL (api.billbee.io, not app.billbee.io)', () => {
    expect(a.connector.baseUrl).toBe('https://api.billbee.io/api/v1');
  });

  it('uses Basic Auth (login email + API password) for the user credentials', () => {
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig.username).toBe('{{BILLBEE_LOGIN_EMAIL}}');
    expect(a.connector.authConfig.password).toBe('{{BILLBEE_API_PASSWORD}}');
  });

  it('also sends the application X-Billbee-Api-Key header (required alongside Basic Auth)', () => {
    expect(a.connector.headers?.['X-Billbee-Api-Key']).toBe('{{BILLBEE_API_KEY}}');
  });

  it('exposes the documented order, product, customer and shipment paths', () => {
    const paths = a.tools.map((t) => t.endpointMapping.path);
    expect(paths).toContain('/orders');
    expect(paths).toContain('/orders/{id}');
    expect(paths).toContain('/orders/findbyextref/{extRef}');
    expect(paths).toContain('/products');
    expect(paths).toContain('/products/{id}');
    expect(paths).toContain('/customers');
    expect(paths).toContain('/customers/{id}/orders');
    expect(paths).toContain('/shipment/shippingproviders');
  });

  it('writes through the documented order, shipment and stock endpoints', () => {
    const map = Object.fromEntries(a.tools.map((t) => [t.name, t.endpointMapping]));
    expect(map.billbee_set_order_state).toMatchObject({ method: 'PUT', path: '/orders/{id}/orderstate' });
    expect(map.billbee_add_shipment_to_order).toMatchObject({ method: 'POST', path: '/orders/{id}/shipment' });
    expect(map.billbee_ship_order_with_label).toMatchObject({ method: 'POST', path: '/shipment/shipwithlabel' });
    expect(map.billbee_update_stock).toMatchObject({ method: 'POST', path: '/products/updatestock' });
    expect(map.billbee_add_order_tags).toMatchObject({ method: 'POST', path: '/orders/{id}/tags' });
    expect(map.billbee_update_order).toMatchObject({ method: 'PATCH', path: '/orders/{id}' });
    expect(map.billbee_update_product).toMatchObject({ method: 'PATCH', path: '/products/{id}' });
    expect(map.billbee_create_invoice).toMatchObject({ method: 'POST', path: '/orders/CreateInvoice/{id}' });
    expect(map.billbee_list_stocks).toMatchObject({ method: 'GET', path: '/products/stocks' });
  });
});

describe('billbee adapter: shop filter, new orders and new products', () => {
  const t = adapter as unknown as {
    instructions: string;
    tools: Array<{ name: string; parameters: { required?: string[] }; endpointMapping: Record<string, any> }>;
  };
  const get = (name: string) => t.tools.find((x) => x.name === name)!;

  it('filters orders by shopId, orderStateId and tag, as Swagger names them', () => {
    expect(get('billbee_list_orders').endpointMapping.queryParams).toMatchObject({ shopId: '$shopId', orderStateId: '$orderStateId', tag: '$tag' });
    expect(get('billbee_list_shop_accounts').endpointMapping).toMatchObject({ method: 'GET', path: '/shopaccounts' });
  });

  it('creates an order in a shop account with PascalCase fields', () => {
    const add = get('billbee_add_order');
    expect(add.endpointMapping).toMatchObject({
      method: 'POST',
      path: '/orders',
      queryParams: { shopId: '$shopId' },
      bodyMapping: { CreatedAt: '$createdAt', OrderItems: '$orderItems', InvoiceAddress: '$invoiceAddress', TotalCost: '$totalCost' },
    });
    expect(add.parameters.required).toEqual(['createdAt', 'orderItems']);
  });

  it('creates a product with every field Billbee requires', () => {
    const add = get('billbee_add_product');
    expect(add.endpointMapping).toMatchObject({ method: 'POST', path: '/products', bodyMapping: { SKU: '$sku', EAN: '$ean', Title: '$title' } });
    for (const f of ['VatIndex', 'Price', 'Vat1Rate', 'Vat2Rate', 'Type', 'IsDigital', 'IsCustomizable']) {
      const param = String(add.endpointMapping.bodyMapping[f]).slice(1);
      expect(add.parameters.required).toContain(param);
    }
    for (const name of ['billbee_list_shop_accounts', 'billbee_add_order', 'billbee_add_product']) expect(t.instructions).toContain(name);
  });
});

const maybe = process.env.RUN_BILLBEE_LIVE ? describe : describe.skip;

maybe('billbee adapter — live edge reachability', () => {
  const oauth = {} as unknown as OAuth2TokenService;
  const login = {} as unknown as LoginTokenService;
  const engine = new RestEngine(oauth, login);

  const baseUrl = 'https://api.billbee.io/api/v1';

  it('rejects a request missing the X-Billbee-Api-Key header with 403 (gate 1)', async () => {
    let err: any;
    try {
      await engine.execute(
        {
          baseUrl,
          authType: 'BASIC_AUTH',
          authConfig: { username: 'bogus@example.com', password: 'bogus-pass' },
          // deliberately omit connector.headers (no X-Billbee-Api-Key)
        },
        { method: 'GET', path: '/orders', queryParams: { pageSize: '$pageSize' } },
        { pageSize: 1 },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err.response?.status).toBe(403);
    expect(JSON.stringify(err.response?.data || '')).toMatch(/X-Billbee-Api-Key/i);
  }, 30000);

  it('reaches Billbee with both auth layers present (bogus → 4xx, not 404)', async () => {
    let err: any;
    try {
      await engine.execute(
        {
          baseUrl,
          authType: 'BASIC_AUTH',
          authConfig: { username: 'bogus@example.com', password: 'bogus-pass' },
          headers: { 'X-Billbee-Api-Key': 'bogus-invalid-key' },
        },
        { method: 'GET', path: '/orders', queryParams: { pageSize: '$pageSize' } },
        { pageSize: 1 },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    // With the key header present but invalid Billbee returns 400 (not 404),
    // proving the endpoint exists and the API-key gate was passed.
    expect([400, 401, 403]).toContain(err.response?.status);
    expect(err.response?.status).not.toBe(404);
  }, 30000);

  it('RestEngine injects both the Basic Auth and the X-Billbee-Api-Key header', async () => {
    let err: any;
    try {
      await engine.execute(
        {
          baseUrl,
          authType: 'BASIC_AUTH',
          authConfig: { username: 'sentinel@example.com', password: 'sentinel-pass' },
          headers: { 'X-Billbee-Api-Key': 'sentinel-key-12345' },
        },
        { method: 'GET', path: '/orders' },
        {},
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err.config?.auth?.username).toBe('sentinel@example.com');
    expect(err.config?.auth?.password).toBe('sentinel-pass');
    expect((err.config?.headers || {})['X-Billbee-Api-Key']).toBe('sentinel-key-12345');
  }, 30000);
});
