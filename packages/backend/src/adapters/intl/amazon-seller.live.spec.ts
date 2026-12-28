import * as adapter from './amazon-seller.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { validateDownloadConfig } from '../../connectors/engines/download-follow.util';
import { applyEnvDefaults, applySchemaDefaults } from '../../common/schema-defaults.util';

/**
 * Two layers of verification for the amazon-seller (SP-API) adapter:
 *
 *   1. Static — always runs. Asserts the LWA OAuth2 wiring (token endpoint,
 *      refresh_token grant, x-amz-access-token header), that every tool
 *      targets a current SP-API version path, that the marketplace is an
 *      optional parameter that falls back to SPAPI_MARKETPLACE_ID, and that
 *      the three-step Reports flow is complete.
 *
 *   2. Live — skipped in CI. With real credentials (a private, self-authorized
 *      Seller Central app) it performs the LWA refresh_token exchange and
 *      calls getMarketplaceParticipations against the STATIC SANDBOX,
 *      proving the whole chain: token exchange → x-amz-access-token header →
 *      SP-API 200.
 *
 *   Run live with:
 *     RUN_SPAPI_LIVE=1 SPAPI_CLIENT_ID=… SPAPI_CLIENT_SECRET=… \
 *     SPAPI_REFRESH_TOKEN=… \
 *     npx jest src/adapters/intl/amazon-seller.live.spec.ts
 */

interface Tool {
  name: string;
  enabled?: boolean;
  parameters: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  endpointMapping: {
    method: string;
    path: string;
    encodePathParams?: boolean;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    bodyTemplate?: string;
    staticResponse?: string;
    envDefaults?: Record<string, string>;
  };
  annotations?: { readOnlyHint?: boolean };
}

const a = adapter as unknown as {
  slug: string;
  requiredEnvVars: string[];
  connector: {
    baseUrl: string;
    authType: string;
    authConfig: Record<string, string>;
  };
  tools: Tool[];
};

const httpTools = () =>
  a.tools.filter((t) => t.endpointMapping.method !== 'static');

const tool = (name: string): Tool => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

const HOME = 'A1PA6795UKMFR9';
const OTHER = 'APJ6JRA9NG5V4';

/** Query and body as the engine builds them, with envDefaults and schema defaults applied first. */
const request = (name: string, params: Record<string, unknown>) => {
  const t = tool(name);
  const filled = applySchemaDefaults(
    t.parameters,
    applyEnvDefaults(t.endpointMapping, params, { SPAPI_MARKETPLACE_ID: HOME }),
  );
  const engine = new RestEngine({} as OAuth2TokenService, {} as LoginTokenService) as unknown as {
    mapParams(mapping: Record<string, unknown>, params: Record<string, unknown>): Record<string, unknown>;
  };
  return {
    query: engine.mapParams(t.endpointMapping.queryParams ?? {}, filled),
    body: engine.mapParams(t.endpointMapping.bodyMapping ?? {}, filled),
  };
};

describe('amazon-seller adapter — static spec conformance', () => {
  it('authenticates via LWA OAuth2 refresh_token into x-amz-access-token', () => {
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig.grant).toBe('refresh_token');
    expect(a.connector.authConfig.tokenUrl).toBe(
      'https://api.amazon.com/auth/o2/token',
    );
    // SP-API does NOT read Authorization: Bearer — the access token must go
    // into the x-amz-access-token header.
    expect(a.connector.authConfig.headerName).toBe('x-amz-access-token');
    expect(a.connector.authConfig.clientId).toBe('{{SPAPI_CLIENT_ID}}');
    expect(a.connector.authConfig.clientSecret).toBe('{{SPAPI_CLIENT_SECRET}}');
    expect(a.connector.authConfig.refreshToken).toBe('{{SPAPI_REFRESH_TOKEN}}');
  });

  it('base URL is the env-selected regional endpoint', () => {
    expect(a.connector.baseUrl).toBe('{{SPAPI_ENDPOINT}}');
    expect(a.requiredEnvVars).toEqual(
      expect.arrayContaining([
        'SPAPI_CLIENT_ID',
        'SPAPI_CLIENT_SECRET',
        'SPAPI_REFRESH_TOKEN',
        'SPAPI_ENDPOINT',
        'SPAPI_MARKETPLACE_ID',
      ]),
    );
  });

  it('every HTTP tool targets a current SP-API versioned path', () => {
    const versioned =
      /^\/(sellers\/v1|orders\/v0|catalog\/2022-04-01|fba\/inventory\/v1|products\/(pricing|fees)\/v0|finances\/(v0|2024-06-19)|listings\/2021-08-01|reports\/2021-06-30|solicitations\/v1|definitions\/2020-09-01|sales\/v1|aplus\/2020-11-01|inbound\/fba\/2024-03-20)\//;
    for (const t of httpTools()) {
      if (!versioned.test(t.endpointMapping.path)) {
        throw new Error(
          `${t.name} targets an unexpected path: ${t.endpointMapping.path}`,
        );
      }
    }
  });

  it('takes the marketplace as an optional parameter that falls back to SPAPI_MARKETPLACE_ID', () => {
    const scoped = a.tools.filter((t) =>
      Object.keys(t.parameters.properties ?? {}).some((p) => /marketplace/i.test(p)),
    );
    expect(scoped.length).toBe(28);
    for (const t of scoped) {
      const param = Object.keys(t.parameters.properties!).filter((p) => /marketplace/i.test(p));
      expect(param).toHaveLength(1);
      expect(['marketplaceId', 'marketplaceIds']).toContain(param[0]);
      expect(t.parameters.required ?? []).not.toContain(param[0]);
      expect(t.endpointMapping.envDefaults).toEqual({ [param[0]]: 'SPAPI_MARKETPLACE_ID' });
      const { description } = t.parameters.properties![param[0]] as { description: string };
      expect(description).toContain('SPAPI_MARKETPLACE_ID');
      expect(description).toContain('same regional endpoint');
    }
    // Nothing is pinned any more: every marketplace key reads the parameter.
    for (const t of a.tools) {
      const mapping = JSON.stringify(t.endpointMapping);
      expect(mapping).not.toContain('{{SPAPI_MARKETPLACE_ID}}');
      if (/[Mm]arketplaceIds?":/.test(mapping)) expect(scoped).toContain(t);
    }
  });

  it('sends the request of the pinned version when no marketplace is given', () => {
    expect(request('amazon_list_orders', { createdAfter: 'T' }).query).toEqual({ MarketplaceIds: HOME, CreatedAfter: 'T' });
    expect(request('amazon_fba_inventory', {}).query).toEqual({
      granularityType: 'Marketplace',
      granularityId: HOME,
      marketplaceIds: HOME,
    });
    expect(request('amazon_get_item_offers', { asin: 'B0' }).query).toEqual({ MarketplaceId: HOME, ItemCondition: 'New' });
    expect(request('amazon_get_fees_estimate', { asin: 'B0', price: 9.9, currencyCode: 'EUR' }).body).toEqual({
      FeesEstimateRequest: {
        MarketplaceId: HOME,
        Identifier: 'anythingmcp-fees-estimate',
        PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'EUR', Amount: 9.9 } },
      },
    });
    expect(request('amazon_create_report', { reportType: 'R' }).body).toEqual({ reportType: 'R', marketplaceIds: [HOME] });
    expect(request('amazon_seller_request_product_review', { amazonOrderId: '1' }).query).toEqual({ marketplaceIds: HOME });
  });

  it('sends the marketplace of the call everywhere the tool names one', () => {
    for (const t of a.tools) {
      const param = Object.keys(t.endpointMapping.envDefaults ?? {})[0];
      if (!param) continue;
      const own = JSON.stringify(request(t.name, { [param]: OTHER }));
      expect(own).toContain(OTHER);
      expect(own).not.toContain(HOME);
      expect(JSON.stringify(request(t.name, { [param]: '' }))).toContain(HOME);
    }
    expect(request('amazon_get_catalog_item', { asin: 'B0', marketplaceIds: `${HOME},${OTHER}` }).query).toEqual({
      marketplaceIds: `${HOME},${OTHER}`,
    });
  });

  it('seller id for listings is env-injected in the path', () => {
    const listings = a.tools.find((t) => t.name === 'amazon_get_listings_item')!;
    expect(listings.endpointMapping.path).toBe(
      '/listings/2021-08-01/items/{{SPAPI_SELLER_ID}}/{sku}',
    );
    expect(Object.keys(listings.parameters.properties ?? {})).not.toContain(
      'sellerId',
    );
  });

  it('keeps the original tool names and prefixes new ones with amazon_seller_', () => {
    const names = a.tools.map((t) => t.name);
    for (const name of [
      'amazon_marketplace_ids',
      'amazon_marketplace_participations',
      'amazon_list_orders',
      'amazon_get_order',
      'amazon_get_order_items',
      'amazon_search_catalog',
      'amazon_get_catalog_item',
      'amazon_fba_inventory',
      'amazon_get_item_offers',
      'amazon_get_fees_estimate',
      'amazon_list_financial_events',
      'amazon_get_listings_item',
      'amazon_create_report',
      'amazon_get_report',
      'amazon_get_report_document',
    ]) {
      expect(names).toContain(name);
    }
    expect(new Set(names).size).toBe(names.length);
    const added = names.slice(15);
    expect(added.length).toBeGreaterThan(0);
    for (const name of added) expect(name.startsWith('amazon_seller_')).toBe(true);
  });

  it('listings writes target the env seller id and encode the SKU', () => {
    for (const [name, method, marketplace] of [
      ['amazon_seller_put_listings_item', 'PUT', 'marketplaceId'],
      ['amazon_seller_patch_listings_item', 'PATCH', 'marketplaceIds'],
      ['amazon_seller_delete_listings_item', 'DELETE', 'marketplaceId'],
    ] as const) {
      const t = a.tools.find((x) => x.name === name)!;
      expect(t.endpointMapping.method).toBe(method);
      expect(t.endpointMapping.path).toBe('/listings/2021-08-01/items/{{SPAPI_SELLER_ID}}/{sku}');
      expect(t.endpointMapping.encodePathParams).toBe(true);
      expect(t.endpointMapping.queryParams?.marketplaceIds).toBe(`$${marketplace}`);
    }
    const patch = a.tools.find((x) => x.name === 'amazon_seller_patch_listings_item')!;
    expect(patch.endpointMapping.bodyMapping).toEqual({ productType: '$productType', patches: '$patches' });
    const search = a.tools.find((x) => x.name === 'amazon_seller_search_listings_items')!;
    expect(search.endpointMapping.path).toBe('/listings/2021-08-01/items/{{SPAPI_SELLER_ID}}');
  });

  it('restrictions and product type definitions carry the env seller id', () => {
    const restrictions = a.tools.find((x) => x.name === 'amazon_seller_get_listing_restrictions')!;
    expect(restrictions.endpointMapping.path).toBe('/listings/2021-08-01/restrictions');
    expect(restrictions.endpointMapping.queryParams?.sellerId).toBe('{{SPAPI_SELLER_ID}}');
    const definition = a.tools.find((x) => x.name === 'amazon_seller_get_product_type_definition')!;
    expect(definition.endpointMapping.path).toBe('/definitions/2020-09-01/productTypes/{productType}');
  });

  it('review requests use the Solicitations API and install switched off', () => {
    const actions = a.tools.find((x) => x.name === 'amazon_seller_get_solicitation_actions')!;
    expect(actions.endpointMapping.path).toBe('/solicitations/v1/orders/{amazonOrderId}');
    const request = a.tools.find((x) => x.name === 'amazon_seller_request_product_review')!;
    expect(request.endpointMapping.method).toBe('POST');
    expect(request.endpointMapping.path).toBe(
      '/solicitations/v1/orders/{amazonOrderId}/solicitations/productReviewAndSellerFeedback',
    );
    // Without a body no Content-Type goes out and Amazon answers 400
    // "Content type must be set to application/json".
    expect(request.endpointMapping.bodyTemplate).toBe('{}');
    expect(request.enabled).toBe(false);
    expect(a.tools.find((x) => x.name === 'amazon_seller_delete_listings_item')!.enabled).toBe(false);
  });

  it('reports flow is complete: create → status → document', () => {
    const names = a.tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'amazon_create_report',
        'amazon_get_report',
        'amazon_get_report_document',
      ]),
    );
    const create = a.tools.find((t) => t.name === 'amazon_create_report')!;
    expect(create.endpointMapping.method).toBe('POST');
    expect(create.endpointMapping.bodyMapping).toEqual({
      reportType: '$reportType',
      marketplaceIds: ['$marketplaceId'],
      dataStartTime: '$dataStartTime',
      dataEndTime: '$dataEndTime',
      reportOptions: '$reportOptions',
    });
    const reportOptions = { dateGranularity: 'DAY', asinGranularity: 'CHILD' };
    expect(
      request('amazon_create_report', { reportType: 'GET_SALES_AND_TRAFFIC_REPORT', reportOptions, marketplaceId: OTHER }).body,
    ).toEqual({ reportType: 'GET_SALES_AND_TRAFFIC_REPORT', marketplaceIds: [OTHER], reportOptions });
  });

  it('maps A+ Content, sales metrics and inbound shipments to their documented operations', () => {
    const aplus = '/aplus/2020-11-01';
    const document = `${aplus}/contentDocuments/{contentReferenceKey}`;
    const plan = '/inbound/fba/2024-03-20/inboundPlans/{inboundPlanId}';
    const shipment = `${plan}/shipments/{shipmentId}`;
    for (const [name, method, path] of [
      ['amazon_seller_search_aplus_documents', 'GET', `${aplus}/contentDocuments`],
      ['amazon_seller_get_aplus_document', 'GET', document],
      ['amazon_seller_list_aplus_asins', 'GET', `${document}/asins`],
      ['amazon_seller_list_aplus_publish_records', 'GET', `${aplus}/contentPublishRecords`],
      ['amazon_seller_validate_aplus_document', 'POST', `${aplus}/contentAsinValidations`],
      ['amazon_seller_create_aplus_document', 'POST', `${aplus}/contentDocuments`],
      ['amazon_seller_update_aplus_document', 'POST', document],
      ['amazon_seller_set_aplus_asins', 'POST', `${document}/asins`],
      ['amazon_seller_submit_aplus_document', 'POST', `${document}/approvalSubmissions`],
      ['amazon_seller_get_sales_metrics', 'GET', '/sales/v1/orderMetrics'],
      ['amazon_seller_list_inbound_plans', 'GET', '/inbound/fba/2024-03-20/inboundPlans'],
      ['amazon_seller_get_inbound_plan', 'GET', plan],
      ['amazon_seller_list_inbound_plan_items', 'GET', `${plan}/items`],
      ['amazon_seller_list_inbound_plan_boxes', 'GET', `${plan}/boxes`],
      ['amazon_seller_get_inbound_shipment', 'GET', shipment],
      ['amazon_seller_list_inbound_shipment_items', 'GET', `${shipment}/items`],
      ['amazon_seller_list_inbound_shipment_boxes', 'GET', `${shipment}/boxes`],
    ]) {
      const em = tool(name).endpointMapping;
      expect([name, em.method, em.path]).toEqual([name, method, path]);
      if (path.includes('{')) expect(em.encodePathParams).toBe(true);
      // The marketplace is required on every A+ call, also on the next page.
      if (path.startsWith(aplus)) expect(request(name, { pageToken: 'p' }).query.marketplaceId).toBe(HOME);
    }
  });

  it('installs what changes live pages or reaches a buyer switched off, and nothing pays or confirms transport', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name)).toEqual([
      'amazon_seller_delete_listings_item',
      'amazon_seller_request_product_review',
      'amazon_seller_set_aplus_asins',
      'amazon_seller_submit_aplus_document',
    ]);
    // Without a body no Content-Type goes out (see the review request).
    expect(tool('amazon_seller_submit_aplus_document').endpointMapping.bodyTemplate).toBe('{}');
    expect(tool('amazon_seller_validate_aplus_document').annotations?.readOnlyHint).toBe(true);
    for (const t of httpTools()) {
      if (t.endpointMapping.path.startsWith('/inbound/')) expect(t.endpointMapping.method).toBe('GET');
    }
  });

  it('builds the A+ bodies and reads both data sets of a document by default', () => {
    const contentDocument = { name: 'n', contentType: 'EBC', locale: 'en-US', contentModuleList: [{ contentModuleType: 'STANDARD_TEXT' }] };
    expect(request('amazon_seller_create_aplus_document', { contentDocument }).body).toEqual({ contentDocument });
    expect(request('amazon_seller_update_aplus_document', { contentReferenceKey: 'k', contentDocument }).body).toEqual({ contentDocument });
    expect(request('amazon_seller_validate_aplus_document', { contentDocument, asinSet: 'B01,B02' })).toEqual({
      query: { marketplaceId: HOME, asinSet: 'B01,B02' },
      body: { contentDocument },
    });
    expect(request('amazon_seller_set_aplus_asins', { contentReferenceKey: 'k', asinSet: ['B01'] }).body).toEqual({ asinSet: ['B01'] });
    expect(request('amazon_seller_get_aplus_document', { contentReferenceKey: 'k' }).query).toEqual({
      marketplaceId: HOME,
      includedDataSet: 'CONTENTS,METADATA',
    });
  });

  it('asks for sales metrics with one marketplace and only the given filters', () => {
    const interval = '2026-09-01T00:00:00-07:00--2026-10-01T00:00:00-07:00';
    expect(
      request('amazon_seller_get_sales_metrics', { interval, granularity: 'Day', granularityTimeZone: 'America/Los_Angeles' }).query,
    ).toEqual({ marketplaceIds: HOME, interval, granularity: 'Day', granularityTimeZone: 'America/Los_Angeles' });
    expect(tool('amazon_seller_get_sales_metrics').parameters.required).toEqual(['interval', 'granularity']);
  });

  it('names every tool in the instructions', () => {
    const { instructions } = adapter as unknown as { instructions: string };
    for (const t of a.tools) expect(instructions).toContain(`\`${t.name}\``);
    // One connector serves one region: the endpoint is part of the connector.
    expect(instructions).toContain('Create one connector per region.');
  });

  it('downloads report documents on the server, only from Amazon hosts', () => {
    const t = a.tools.find((x) => x.name === 'amazon_seller_download_report_document')!;
    const em = t.endpointMapping as Tool['endpointMapping'] & {
      download?: { urlField: string; compressionField?: string; allowedHosts: string[] };
    };
    expect(em.path).toBe('/reports/2021-06-30/documents/{reportDocumentId}');
    expect(validateDownloadConfig(em.download)).toBeNull();
    expect(em.download?.urlField).toBe('url');
    expect(em.download?.compressionField).toBe('compressionAlgorithm');
    expect(em.download?.allowedHosts).toEqual(['amazonaws.com']);
    for (const ref of ['offset', 'limit', 'columns', 'filterColumn', 'filterValue']) {
      expect(Object.keys(t.parameters.properties ?? {})).toContain(ref);
    }
  });

  it('ships a no-parameter smoke-test tool (marketplaceParticipations)', () => {
    const smoke = a.tools.find(
      (t) => t.name === 'amazon_marketplace_participations',
    )!;
    expect(smoke.endpointMapping.method).toBe('GET');
    expect(smoke.endpointMapping.path).toBe('/sellers/v1/marketplaceParticipations');
    expect(Object.keys(smoke.parameters.properties ?? {})).toHaveLength(0);
  });

  it('static marketplace-ids reference covers the three regions', () => {
    const ref = a.tools.find((t) => t.name === 'amazon_marketplace_ids')!;
    expect(ref.endpointMapping.method).toBe('static');
    const text = ref.endpointMapping.staticResponse ?? '';
    expect(text).toContain('sellingpartnerapi-eu.amazon.com');
    expect(text).toContain('sellingpartnerapi-na.amazon.com');
    expect(text).toContain('sellingpartnerapi-fe.amazon.com');
    expect(text).toContain('ATVPDKIKX0DER'); // US
    expect(text).toContain('A1PA6795UKMFR9'); // DE
  });
});

const maybe = process.env.RUN_SPAPI_LIVE ? describe : describe.skip;

maybe('amazon-seller adapter — live sandbox reachability', () => {
  const SANDBOX = 'https://sandbox.sellingpartnerapi-eu.amazon.com';

  async function lwaExchange(): Promise<string> {
    const res = await fetch('https://api.amazon.com/auth/o2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: process.env.SPAPI_REFRESH_TOKEN!,
        client_id: process.env.SPAPI_CLIENT_ID!,
        client_secret: process.env.SPAPI_CLIENT_SECRET!,
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { access_token: string };
    expect(data.access_token).toBeTruthy();
    return data.access_token;
  }

  it('LWA exchange succeeds and the sandbox accepts x-amz-access-token', async () => {
    const accessToken = await lwaExchange();

    // Stub the token service so the engine injects OUR token — this exercises
    // the real header-injection path (headerName: x-amz-access-token).
    const oauth = {
      getAccessToken: async () => accessToken,
      refreshToken: async () => accessToken,
    } as unknown as OAuth2TokenService;
    const login = {} as unknown as LoginTokenService;
    const engine = new RestEngine(oauth, login);

    const smoke = a.tools.find(
      (t) => t.name === 'amazon_marketplace_participations',
    )!;
    const result = (await engine.execute(
      {
        baseUrl: SANDBOX,
        authType: 'OAUTH2',
        authConfig: { ...a.connector.authConfig },
      },
      smoke.endpointMapping,
      {},
    )) as { payload: unknown[] };

    expect(Array.isArray(result.payload)).toBe(true);
    expect(result.payload.length).toBeGreaterThan(0);
  }, 30000);

  it('rejects a bogus token with 403 (endpoint recognised, auth enforced)', async () => {
    const oauth = {
      getAccessToken: async () => 'bogus-token-for-endpoint-validation',
    } as unknown as OAuth2TokenService;
    const login = {} as unknown as LoginTokenService;
    const engine = new RestEngine(oauth, login);

    let err: any;
    try {
      await engine.execute(
        {
          baseUrl: SANDBOX,
          authType: 'OAUTH2',
          // No refreshToken here: a 401/403 must surface, not trigger refresh.
          authConfig: { headerName: 'x-amz-access-token' },
        },
        { method: 'GET', path: '/sellers/v1/marketplaceParticipations' },
        {},
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect([401, 403]).toContain(err.response?.status);
    // Prove the token went into the SP-API header, not Authorization.
    expect(err.config?.headers['x-amz-access-token']).toBe(
      'bogus-token-for-endpoint-validation',
    );
    expect(err.config?.headers.Authorization).toBeUndefined();
  }, 30000);
});

describe('amazon_get_item_offers ItemCondition', () => {
  it('defaults itemCondition to New, since Amazon requires one', () => {
    const tool = (adapter as unknown as {
      tools: { name: string; parameters: { properties: Record<string, { default?: string }> } }[];
    }).tools.find((t) => t.name === 'amazon_get_item_offers')!;
    expect(tool.parameters.properties.itemCondition.default).toBe('New');
  });
});
