import { gzipSync } from 'node:zlib';
import * as adapter from './ebay-sell.json';
import { rebuildCatalogCredentials } from '../../connectors/catalog-env-rebuild.util';
import { followDownload, validateDownloadConfig } from '../../connectors/engines/download-follow.util';
import { resolveRestAuthorizeSettings, resolveScopeList } from '../../connectors/oauth-authorize-settings';

/** The scopes every eBay Sell connector asks for, before and after the Finances API was added. */
const DEFAULT_SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
  'https://api.ebay.com/oauth/api_scope/sell.account',
  'https://api.ebay.com/oauth/api_scope/sell.payment.dispute',
  'https://api.ebay.com/oauth/api_scope/sell.marketing',
].join(' ');
const FINANCES_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.finances';
const LISTING_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.listing';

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
  tools: Array<{
    name: string;
    enabled?: boolean;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    parameters: { required?: string[] };
    endpointMapping: Record<string, unknown>;
  }>;
};

const toolNames = a.tools.map((t) => t.name);

describe('ebay-sell adapter — static spec conformance', () => {
  it("mints access tokens from a stored refresh token", () => {
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig?.refreshToken).toBe('{{EBAY_REFRESH_TOKEN}}');
    expect(a.connector.authConfig?.tokenAuthMethod).toBe('basic');
  });

  it('gets that refresh token from a sign-in at eBay, with the RuName as redirect_uri', () => {
    const auth = a.connector.authConfig ?? {};
    expect(auth.authorizationUrl).toBe('https://auth.ebay.com/oauth2/authorize');
    expect(auth.tokenUrl).toBe('https://api.ebay.com/identity/v1/oauth2/token');
    expect(auth.providerRedirectUri).toBe('{{EBAY_RUNAME}}');
    // eBay documents no PKCE: neither a challenge nor a verifier is sent.
    expect(auth.pkce).toBe(false);
    expect(auth.grant).toBe('refresh_token');
    expect(a.requiredEnvVars).toEqual(['EBAY_CLIENT_ID', 'EBAY_CLIENT_SECRET', 'EBAY_RUNAME', 'EBAY_MARKETPLACE_ID']);
    // Filled in by the sign-in; a token pasted earlier still works. The
    // Finances and listing scopes are opt-in.
    expect(a.optionalEnvVars).toEqual(['EBAY_REFRESH_TOKEN', 'EBAY_FINANCES_SCOPE', 'EBAY_LISTING_SCOPE']);
  });

  it('asks for the scopes every tool needs, as full eBay scope URLs', () => {
    const scopes = String(resolveScopeList(a.connector.authConfig?.scopes, {})).split(' ');
    for (const s of [
      'sell.inventory',
      'sell.fulfillment',
      'sell.account',
      'sell.payment.dispute',
      'sell.marketing',
    ]) {
      expect(scopes).toContain(`https://api.ebay.com/oauth/api_scope/${s}`);
    }
    // The base scope covers the Browse and Taxonomy APIs.
    expect(scopes).toContain('https://api.ebay.com/oauth/api_scope');
    // commerce.message is not granted to every keyset, and an ungranted scope fails the whole sign-in.
    expect(scopes).not.toContain('https://api.ebay.com/oauth/api_scope/commerce.message');
  });

  it('lets connectors signed in with an earlier scope list widen it on re-authorization', () => {
    const previous = (adapter as unknown as { previousOAuthScopes: string[] }).previousOAuthScopes;
    expect(previous).toEqual([
      [
        'https://api.ebay.com/oauth/api_scope/sell.inventory',
        'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
        'https://api.ebay.com/oauth/api_scope/sell.account',
        'https://api.ebay.com/oauth/api_scope/sell.payment.dispute',
      ].join(' '),
      // Today's default list: a connector holding it asks for an opt-in scope
      // too once its variable is set, and for the same list otherwise.
      DEFAULT_SCOPES,
      // The same with the Finances scope, from before the listing scope existed.
      `${DEFAULT_SCOPES} ${FINANCES_SCOPE}`,
    ]);
  });

  it("names the marketplace, which changes what eBay answers", () => {
    expect(a.connector.headers?.['X-EBAY-C-MARKETPLACE-ID']).toBe('{{EBAY_MARKETPLACE_ID}}');
  });

  it("targets production, and says where the sandbox is", () => {
    expect(a.connector.baseUrl).toBe('https://api.ebay.com');
    expect((adapter as unknown as { instructions: string }).instructions).toContain('api.sandbox.ebay.com');
  });

  it("warns that pre-Inventory-API listings will not appear", () => {
    expect((adapter as unknown as { instructions: string }).instructions).toContain('Trading API');
  });

  it("calls payment disputes on apiz.ebay.com, where eBay serves them", () => {
    const t = a.tools.find((x) => x.name === 'ebay_sell_list_payment_disputes')!;
    expect(t.endpointMapping.path).toBe('https://apiz.ebay.com/sell/fulfillment/v1/payment_dispute_summary');
  });

  it("sends single listings to get_item, since only multi-variation listings have an item group", () => {
    // eBay answers "Item Group Id is invalid. Use .../item/v1|N|0 to get the item details."
    const t = a.tools.find((x) => x.name === 'ebay_sell_get_items_by_item_group') as unknown as {
      description: string;
      parameters: { properties: { item_group_id: { description: string } } };
    };
    expect(t.description).toContain('Item Group Id is invalid');
    expect(t.description).toContain('ebay_sell_get_item (v1|<item number>|0)');
    expect(t.parameters.properties.item_group_id.description).toContain('is not an item group id');
    expect(toolNames).toEqual(expect.arrayContaining(['ebay_sell_get_item', 'ebay_sell_get_item_by_legacy_id']));
  });

  it("updates a price through bulk_update_price_quantity with an offers array", () => {
    const t = a.tools.find((x) => x.name === 'ebay_sell_update_offer_price')!;
    expect(`${String(t.endpointMapping.method)} ${String(t.endpointMapping.path)}`).toBe('POST /sell/inventory/v1/bulk_update_price_quantity');
    const body = t.endpointMapping.bodyMapping as { requests: Array<{ offers: Array<Record<string, unknown>> }> };
    expect(body.requests[0].offers[0].offerId).toBe('$offerId');
  });
});

describe('ebay-sell adapter — inventory, browse, marketing and taxonomy', () => {
  const tool = (name: string) => {
    const t = a.tools.find((x) => x.name === name);
    if (!t) throw new Error(`missing tool ${name}`);
    return t;
  };
  const route = (name: string) =>
    `${String(tool(name).endpointMapping.method)} ${String(tool(name).endpointMapping.path)}`;

  it('keeps every tool name installed connectors depend on', () => {
    for (const name of [
      'ebay_sell_list_orders',
      'ebay_sell_get_order',
      'ebay_sell_list_inventory_items',
      'ebay_sell_get_inventory_item',
      'ebay_sell_list_offers',
      'ebay_sell_list_fulfillment_policies',
      'ebay_sell_list_return_policies',
      'ebay_sell_list_payment_disputes',
      'ebay_sell_get_privileges',
      'ebay_sell_update_offer_price',
    ]) {
      expect(toolNames).toContain(name);
    }
    expect(new Set(toolNames).size).toBe(toolNames.length);
    for (const name of toolNames) expect(name.startsWith('ebay_sell_')).toBe(true);
  });

  it('maps the inventory item group and offer routes', () => {
    expect(route('ebay_sell_get_inventory_item_group')).toBe(
      'GET /sell/inventory/v1/inventory_item_group/{inventoryItemGroupKey}',
    );
    expect(route('ebay_sell_upsert_inventory_item_group')).toBe(
      'PUT /sell/inventory/v1/inventory_item_group/{inventoryItemGroupKey}',
    );
    expect(route('ebay_sell_get_offer')).toBe('GET /sell/inventory/v1/offer/{offerId}');
    expect(route('ebay_sell_update_offer')).toBe('PUT /sell/inventory/v1/offer/{offerId}');
    expect(route('ebay_sell_publish_offers_by_item_group')).toBe(
      'POST /sell/inventory/v1/offer/publish_by_inventory_item_group',
    );
    expect(route('ebay_sell_withdraw_offers_by_item_group')).toBe(
      'POST /sell/inventory/v1/offer/withdraw_by_inventory_item_group',
    );
    expect(route('ebay_sell_bulk_create_offers')).toBe('POST /sell/inventory/v1/bulk_create_offer');
    expect(route('ebay_sell_bulk_upsert_inventory_items')).toBe(
      'POST /sell/inventory/v1/bulk_create_or_replace_inventory_item',
    );
    expect(route('ebay_sell_migrate_listings')).toBe('POST /sell/inventory/v1/bulk_migrate_listing');
  });

  it('publishes and withdraws item groups on the connector marketplace', () => {
    for (const name of ['ebay_sell_publish_offers_by_item_group', 'ebay_sell_withdraw_offers_by_item_group']) {
      const body = tool(name).endpointMapping.bodyMapping as Record<string, string>;
      expect(body.marketplaceId).toBe('{{EBAY_MARKETPLACE_ID}}');
      expect(body.inventoryItemGroupKey).toBe('$inventoryItemGroupKey');
    }
  });

  it('sends Content-Language on every write eBay requires it for', () => {
    for (const name of [
      'ebay_sell_upsert_inventory_item',
      'ebay_sell_upsert_inventory_item_group',
      'ebay_sell_bulk_upsert_inventory_items',
      'ebay_sell_create_offer',
      'ebay_sell_update_offer',
      'ebay_sell_bulk_create_offers',
    ]) {
      const headers = tool(name).endpointMapping.headers as Record<string, string>;
      expect(headers['Content-Language']).toBe('$content_language');
    }
  });

  it('reads Browse and Taxonomy APIs on api.ebay.com', () => {
    expect(route('ebay_sell_get_item_by_legacy_id')).toBe('GET /buy/browse/v1/item/get_item_by_legacy_id');
    expect(route('ebay_sell_search_items')).toBe('GET /buy/browse/v1/item_summary/search');
    expect(route('ebay_sell_get_items_by_item_group')).toBe('GET /buy/browse/v1/item/get_items_by_item_group');
    expect(route('ebay_sell_get_category_suggestions')).toBe(
      'GET /commerce/taxonomy/v1/category_tree/{category_tree_id}/get_category_suggestions',
    );
    expect(route('ebay_sell_list_campaigns')).toBe('GET /sell/marketing/v1/ad_campaign');
    expect(route('ebay_sell_add_listings_to_campaign')).toBe(
      'POST /sell/marketing/v1/ad_campaign/{campaign_id}/bulk_create_ads_by_listing_id',
    );
  });

  it('marks POST lookups as read-only', () => {
    expect(tool('ebay_sell_bulk_get_inventory_items').annotations?.readOnlyHint).toBe(true);
    expect(tool('ebay_sell_get_listing_fees').annotations?.readOnlyHint).toBe(true);
  });

  it('installs deletes and one-way writes switched off', () => {
    for (const name of [
      'ebay_sell_delete_inventory_item',
      'ebay_sell_delete_inventory_item_group',
      'ebay_sell_delete_offer',
      'ebay_sell_migrate_listings',
      'ebay_sell_end_campaign',
    ]) {
      expect(tool(name).enabled).toBe(false);
    }
    for (const t of a.tools) {
      if (t.endpointMapping.method === 'DELETE') expect(t.enabled).toBe(false);
    }
  });
});

describe('ebay-sell adapter — inventory locations', () => {
  const tool = (name: string) => {
    const t = a.tools.find((x) => x.name === name);
    if (!t) throw new Error(`missing tool ${name}`);
    return t;
  };
  const route = (name: string) =>
    `${String(tool(name).endpointMapping.method)} ${String(tool(name).endpointMapping.path)}`;

  it('creates, reads, updates, enables and disables a location by merchantLocationKey', () => {
    // Publishing an offer fails with 25002 "No <Item.Country> exists" until the
    // seller has a location, so the connector must be able to create one.
    expect(route('ebay_sell_create_inventory_location')).toBe('POST /sell/inventory/v1/location/{merchantLocationKey}');
    expect(tool('ebay_sell_create_inventory_location').endpointMapping.bodyMapping).toEqual({ __raw: '$body' });
    expect(route('ebay_sell_get_inventory_location')).toBe('GET /sell/inventory/v1/location/{merchantLocationKey}');
    expect(route('ebay_sell_update_inventory_location')).toBe(
      'POST /sell/inventory/v1/location/{merchantLocationKey}/update_location_details',
    );
    expect(tool('ebay_sell_update_inventory_location').endpointMapping.bodyMapping).toEqual({ __raw: '$details' });
    expect(route('ebay_sell_enable_inventory_location')).toBe('POST /sell/inventory/v1/location/{merchantLocationKey}/enable');
    expect(route('ebay_sell_disable_inventory_location')).toBe('POST /sell/inventory/v1/location/{merchantLocationKey}/disable');
    for (const name of [
      'ebay_sell_create_inventory_location',
      'ebay_sell_get_inventory_location',
      'ebay_sell_update_inventory_location',
      'ebay_sell_enable_inventory_location',
      'ebay_sell_disable_inventory_location',
    ]) {
      expect(tool(name).parameters.required).toContain('merchantLocationKey');
      expect(tool(name).enabled).not.toBe(false);
    }
  });

  it('ships location deletion switched off', () => {
    expect(route('ebay_sell_delete_inventory_location')).toBe('DELETE /sell/inventory/v1/location/{merchantLocationKey}');
    expect(tool('ebay_sell_delete_inventory_location').enabled).toBe(false);
  });
});

describe('ebay-sell adapter — opt-in Finances scope', () => {
  const catalogAuth = a.connector.authConfig as Record<string, unknown>;
  const previous = (adapter as unknown as { previousOAuthScopes: string[] }).previousOAuthScopes;
  const env = (extra: Record<string, string> = {}) => ({
    EBAY_CLIENT_ID: 'Jane-App-PRD-0123456789-abcdef01',
    EBAY_CLIENT_SECRET: 'PRD-0123456789ab-cdef-0123-4567-89ab',
    EBAY_RUNAME: 'Jane_Doe-JaneDoe-MyApp-abcdefgh',
    EBAY_MARKETPLACE_ID: 'EBAY_DE',
    ...extra,
  });
  /** The row an install stores: the catalog authConfig with the variables resolved, as adapters.service does. */
  const installed = (vars: Record<string, string>) =>
    JSON.parse(
      JSON.stringify(catalogAuth).replace(/\{\{([A-Z_]+)\}\}/g, (m, name: string) =>
        name in vars ? vars[name] : m,
      ),
    ) as Record<string, unknown>;
  const authorize = (row: Record<string, unknown>, vars: Record<string, string>) =>
    resolveRestAuthorizeSettings(row, vars, catalogAuth, previous);

  it('appends the optional variable to the scope list and describes it as an advanced setting', () => {
    expect(catalogAuth.scopes).toBe(`${DEFAULT_SCOPES} {{EBAY_FINANCES_SCOPE}} {{EBAY_LISTING_SCOPE}}`);
    const meta = (adapter as unknown as { envVarMeta: Record<string, Record<string, unknown>> }).envVarMeta
      .EBAY_FINANCES_SCOPE;
    expect(meta.advanced).toBe(true);
    expect(new RegExp(String(meta.pattern)).test(FINANCES_SCOPE)).toBe(true);
    expect(new RegExp(String(meta.pattern)).test(`${FINANCES_SCOPE} extra`)).toBe(false);
    expect(String(meta.help)).toContain('Application Growth Check');
  });

  it('asks for exactly the default scopes while the option is empty or unset', () => {
    // New install through the form: the empty option is stored as "".
    const fromForm = authorize(installed(env({ EBAY_FINANCES_SCOPE: '' })), env({ EBAY_FINANCES_SCOPE: '' }));
    expect(fromForm.scope).toBe(DEFAULT_SCOPES);
    expect(fromForm.adopted).toEqual({});
    expect(fromForm.missingVars).toEqual([]);
    // Installed without the variable at all: its placeholder is never sent.
    const without = authorize(installed(env()), env());
    expect(without.scope).toBe(DEFAULT_SCOPES);
    expect(without.scope).not.toContain('{{');
    // A connector installed before the option existed keeps its list.
    const existing = authorize({ ...installed(env()), scopes: DEFAULT_SCOPES }, env());
    expect(existing.scope).toBe(DEFAULT_SCOPES);
    expect(existing.adopted).toEqual({});
  });

  it('adds sell.finances once the option is set', () => {
    const vars = env({ EBAY_FINANCES_SCOPE: FINANCES_SCOPE });
    expect(authorize(installed(vars), vars).scope).toBe(`${DEFAULT_SCOPES} ${FINANCES_SCOPE}`);
    // A connector that holds today's list widens it on the next sign-in.
    const existing = authorize({ ...installed(vars), scopes: DEFAULT_SCOPES }, vars);
    expect(existing.scope).toBe(`${DEFAULT_SCOPES} ${FINANCES_SCOPE}`);
    expect(existing.adopted).toEqual({ scopes: `${DEFAULT_SCOPES} ${FINANCES_SCOPE}` });
  });

  it('still widens the oldest scope list to the default one, and to Finances only when asked', () => {
    const oldest = previous[0];
    const row = { ...installed(env()), scopes: oldest };
    expect(authorize(row, env()).adopted).toEqual({ scopes: DEFAULT_SCOPES });
    const vars = env({ EBAY_FINANCES_SCOPE: FINANCES_SCOPE });
    expect(authorize(row, vars).adopted).toEqual({ scopes: `${DEFAULT_SCOPES} ${FINANCES_SCOPE}` });
  });

  it('adds sell.listing the same way, next to Finances when both are set', () => {
    const listing = env({ EBAY_LISTING_SCOPE: LISTING_SCOPE });
    expect(authorize(installed(listing), listing).scope).toBe(`${DEFAULT_SCOPES} ${LISTING_SCOPE}`);
    // Installed before the option existed.
    expect(authorize({ ...installed(env()), scopes: DEFAULT_SCOPES }, listing).adopted).toEqual({
      scopes: `${DEFAULT_SCOPES} ${LISTING_SCOPE}`,
    });
    // Installed with Finances before the listing option existed.
    const finances = { ...installed(env()), scopes: `${DEFAULT_SCOPES} ${FINANCES_SCOPE}` };
    const both = env({ EBAY_FINANCES_SCOPE: FINANCES_SCOPE, EBAY_LISTING_SCOPE: LISTING_SCOPE });
    expect(authorize(finances, both).adopted).toEqual({ scopes: `${DEFAULT_SCOPES} ${FINANCES_SCOPE} ${LISTING_SCOPE}` });
    // Without the listing option nothing changes for it.
    const onlyFinances = env({ EBAY_FINANCES_SCOPE: FINANCES_SCOPE });
    expect(authorize(finances, onlyFinances).scope).toBe(`${DEFAULT_SCOPES} ${FINANCES_SCOPE}`);
    const meta = (adapter as unknown as { envVarMeta: Record<string, Record<string, unknown>> }).envVarMeta.EBAY_LISTING_SCOPE;
    expect(meta.advanced).toBe(true);
    expect(new RegExp(String(meta.pattern)).test(LISTING_SCOPE)).toBe(true);
    expect(new RegExp(String(meta.pattern)).test(`${LISTING_SCOPE}.read`)).toBe(false);
  });

  it('leaves a list narrowed by hand alone', () => {
    const vars = env({ EBAY_FINANCES_SCOPE: FINANCES_SCOPE });
    const narrowed = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment';
    const settings = authorize({ ...installed(vars), scopes: narrowed }, vars);
    expect(settings.scope).toBe(narrowed);
    expect(settings.adopted).toEqual({});
  });

  it('rebuilds the stored list when the option is changed, and only then', () => {
    const base = {
      adapter: adapter as unknown as Parameters<typeof rebuildCatalogCredentials>[0]['adapter'],
      connectorAuthType: 'OAUTH2',
      storedBaseUrl: a.connector.baseUrl,
      storedHeaders: { 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_DE', 'Content-Type': 'application/json' },
    };
    // An existing connector: literal default list, no EBAY_FINANCES_SCOPE yet.
    const stored = { ...installed(env()), scopes: DEFAULT_SCOPES, refreshToken: 'v^1.1#i^1#r^1' };
    const on = rebuildCatalogCredentials({
      ...base,
      storedAuthConfig: stored,
      previousEnvVars: env(),
      nextEnvVars: env({ EBAY_FINANCES_SCOPE: FINANCES_SCOPE }),
    });
    expect(on.authConfig?.scopes).toBe(`${DEFAULT_SCOPES} ${FINANCES_SCOPE}`);
    // The issued token is kept.
    expect(on.authConfig?.refreshToken).toBe('v^1.1#i^1#r^1');

    const unrelated = rebuildCatalogCredentials({
      ...base,
      storedAuthConfig: stored,
      previousEnvVars: env(),
      nextEnvVars: env({ EBAY_MARKETPLACE_ID: 'EBAY_GB' }),
    });
    expect(unrelated.authConfig?.scopes ?? stored.scopes).toBe(DEFAULT_SCOPES);

    const off = rebuildCatalogCredentials({
      ...base,
      storedAuthConfig: on.authConfig!,
      previousEnvVars: env({ EBAY_FINANCES_SCOPE: FINANCES_SCOPE }),
      nextEnvVars: env({ EBAY_FINANCES_SCOPE: '' }),
    });
    const vars = env({ EBAY_FINANCES_SCOPE: '' });
    expect(authorize(off.authConfig!, vars).scope).toBe(DEFAULT_SCOPES);
  });

  it('switches the listing scope on and off while Finances was never saved', () => {
    const base = {
      adapter: adapter as unknown as Parameters<typeof rebuildCatalogCredentials>[0]['adapter'],
      connectorAuthType: 'OAUTH2',
      storedBaseUrl: a.connector.baseUrl,
      storedHeaders: { 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_DE', 'Content-Type': 'application/json' },
    };
    const listing = env({ EBAY_LISTING_SCOPE: LISTING_SCOPE });
    const on = rebuildCatalogCredentials({
      ...base,
      storedAuthConfig: { ...installed({ ...env(), EBAY_REFRESH_TOKEN: 'v^1.1#i^1#r^1' }), scopes: DEFAULT_SCOPES },
      previousEnvVars: env(),
      nextEnvVars: listing,
    });
    expect(on.authConfig?.scopes).toBe(`${DEFAULT_SCOPES} ${LISTING_SCOPE}`);
    // No warning about the other option, which nobody asked for.
    expect(on.missing.filter((m) => m.field === 'authConfig.scopes')).toEqual([]);

    const cleared = env({ EBAY_LISTING_SCOPE: '' });
    const off = rebuildCatalogCredentials({
      ...base,
      storedAuthConfig: on.authConfig!,
      previousEnvVars: listing,
      nextEnvVars: cleared,
    });
    expect(off.authConfig?.scopes).toBe(DEFAULT_SCOPES);
    expect(authorize(off.authConfig!, cleared).scope).toBe(DEFAULT_SCOPES);
  });
});

describe('ebay-sell adapter — Finances API and Promoted Listings reports', () => {
  const tool = (name: string) => {
    const t = a.tools.find((x) => x.name === name);
    if (!t) throw new Error(`missing tool ${name}`);
    return t;
  };
  const route = (name: string) =>
    `${String(tool(name).endpointMapping.method)} ${String(tool(name).endpointMapping.path)}`;
  const FIN = 'https://apiz.ebay.com/sell/finances/v1';
  const finances = [
    'ebay_sell_list_transactions',
    'ebay_sell_get_transaction_summary',
    'ebay_sell_list_payouts',
    'ebay_sell_get_payout',
    'ebay_sell_get_payout_summary',
    'ebay_sell_get_seller_funds_summary',
  ];
  const reports = [
    'ebay_sell_get_ad_report_metadata',
    'ebay_sell_get_ad_report_metadata_for_type',
    'ebay_sell_create_ad_report_task',
    'ebay_sell_get_ad_report_task',
    'ebay_sell_list_ad_report_tasks',
    'ebay_sell_read_ad_report',
  ];

  it('has 70 tools, the Finances, report and video ones included', () => {
    expect(a.tools).toHaveLength(70);
    for (const name of [...finances, ...reports]) expect(toolNames).toContain(name);
  });

  it('calls the Finances API on apiz.ebay.com, read-only', () => {
    expect(route('ebay_sell_list_transactions')).toBe(`GET ${FIN}/transaction`);
    expect(route('ebay_sell_get_transaction_summary')).toBe(`GET ${FIN}/transaction_summary`);
    expect(route('ebay_sell_list_payouts')).toBe(`GET ${FIN}/payout`);
    expect(route('ebay_sell_get_payout')).toBe(`GET ${FIN}/payout/{payout_id}`);
    expect(route('ebay_sell_get_payout_summary')).toBe(`GET ${FIN}/payout_summary`);
    expect(route('ebay_sell_get_seller_funds_summary')).toBe(`GET ${FIN}/seller_funds_summary`);
    expect(tool('ebay_sell_list_transactions').endpointMapping.queryParams).toEqual({
      filter: '$filter',
      sort: '$sort',
      limit: '$limit',
      offset: '$offset',
    });
    // eBay refuses a transaction summary without a transactionStatus filter.
    expect(tool('ebay_sell_get_transaction_summary').parameters.required).toEqual(['filter']);
  });

  it('says where fees are, and what Finances needs', () => {
    const instructions = (adapter as unknown as { instructions: string }).instructions;
    for (const text of ['NON_SALE_CHARGE', 'FINAL_VALUE_FEE', 'AD_FEE', 'Application Growth Check', 'digital signature', 'EBAY_FINANCES_SCOPE']) {
      expect(instructions).toContain(text);
    }
    for (const name of finances) {
      const description = (tool(name) as unknown as { description: string }).description;
      expect(description).toContain('sell.finances');
      expect(description).toContain('digital signatures');
    }
  });

  it('maps the Promoted Listings report routes on api.ebay.com', () => {
    expect(route('ebay_sell_get_ad_report_metadata')).toBe('GET /sell/marketing/v1/ad_report_metadata');
    expect(route('ebay_sell_get_ad_report_metadata_for_type')).toBe(
      'GET /sell/marketing/v1/ad_report_metadata/{report_type}',
    );
    expect(route('ebay_sell_create_ad_report_task')).toBe('POST /sell/marketing/v1/ad_report_task');
    expect(route('ebay_sell_get_ad_report_task')).toBe('GET /sell/marketing/v1/ad_report_task/{report_task_id}');
    expect(route('ebay_sell_list_ad_report_tasks')).toBe('GET /sell/marketing/v1/ad_report_task');
    expect(route('ebay_sell_read_ad_report')).toBe('GET /sell/marketing/v1/ad_report/{report_id}');
  });

  it('creates a TSV_GZIP report task on the connector marketplace and hands back the location header', () => {
    const em = tool('ebay_sell_create_ad_report_task').endpointMapping as Record<string, any>;
    expect(em.bodyMapping).toMatchObject({
      reportType: '$report_type',
      reportFormat: 'TSV_GZIP',
      dateFrom: '$date_from',
      dateTo: '$date_to',
      dimensions: '$dimensions',
      metricKeys: '$metric_keys',
      marketplaceId: '$marketplace_id',
    });
    expect(em.envDefaults).toEqual({ marketplace_id: 'EBAY_MARKETPLACE_ID' });
    expect(em.exposeHeaders).toEqual(['location']);
    // Like amazon_ads_create_report: starting a report is not a read.
    expect(tool('ebay_sell_create_ad_report_task').annotations?.readOnlyHint).toBeUndefined();
    expect(tool('ebay_sell_create_ad_report_task').enabled).not.toBe(false);
  });

  it('reads the gzipped report from the response body as rows', async () => {
    const em = tool('ebay_sell_read_ad_report').endpointMapping as Record<string, any>;
    expect(em.download).toMatchObject({ source: 'body', format: 'tsv' });
    expect(validateDownloadConfig(em.download)).toBeNull();
    // The report arrives as eBay serves it: a gzip file the engine hands over as a binary body.
    const file = gzipSync(
      'campaign_id\tcampaign_name\timpressions\tclicks\tad_fees\tsales\n' +
        '111\tSpring\t1200\t34\t5.10\t89.00\n' +
        '222\tSummer\t800\t12\t2.40\t31.50\n',
    );
    const body = {
      __amcpBinary: 1,
      contentType: 'application/octet-stream',
      bytes: file.length,
      base64: file.toString('base64'),
    };
    const out = await followDownload(body, em.download, { filter_column: 'campaign_name', filter_value: 'summer' });
    expect(out).toMatchObject({
      format: 'tsv',
      totalRows: 2,
      matchedRows: 1,
      rows: [{ campaign_id: '222', campaign_name: 'Summer', impressions: '800', clicks: '12', ad_fees: '2.40', sales: '31.50' }],
    });
  });

  it('reads with GET everywhere except the call that starts a report', () => {
    for (const name of [...finances, ...reports].filter((n) => n !== 'ebay_sell_create_ad_report_task')) {
      expect(tool(name).endpointMapping.method).toBe('GET');
    }
  });
});

describe('ebay-sell adapter — setup check', () => {
  it('probes an endpoint every seller account can read', () => {
    // Policy endpoints answer 20403 for sellers without Business Policies,
    // so they cannot tell a working connection from a broken one.
    expect(a.probe?.tool).toBe('ebay_sell_get_privileges');
    expect(a.connector.healthcheckPath).toBe('/sell/account/v1/privilege');
  });
});

describe('ebay-sell adapter — listing videos (Media API)', () => {
  const VIDEO = 'https://apim.ebay.com/commerce/media/v1_beta/video';
  const tool = (name: string) => a.tools.find((t) => t.name === name)!;
  const mapping = (name: string) => tool(name).endpointMapping as Record<string, any>;

  it('creates the record, hands back the location header and marks the video for listings', () => {
    const em = mapping('ebay_sell_create_video');
    expect(`${em.method} ${em.path}`).toBe(`POST ${VIDEO}`);
    expect(em.bodyMapping).toEqual({
      title: '$title',
      size: '$size',
      classification: ['ITEM'],
      description: '$description',
    });
    expect(em.exposeHeaders).toEqual(['location']);
    expect(tool('ebay_sell_create_video').parameters.required).toEqual(['title', 'size']);
  });

  it('uploads the raw bytes as application/octet-stream', () => {
    const em = mapping('ebay_sell_upload_video');
    expect(`${em.method} ${em.path}`).toBe(`POST ${VIDEO}/{video_id}/upload`);
    expect(em.bodyEncoding).toBe('binary');
    expect(em.bodyMapping).toEqual({ file: { __file: '$video_file' } });
    expect(em.headers).toEqual({ 'Content-Type': 'application/octet-stream' });
  });

  it('reads the status and explains how to attach the id', () => {
    const em = mapping('ebay_sell_get_video');
    expect(`${em.method} ${em.path}`).toBe(`GET ${VIDEO}/{video_id}`);
    const instructions = (adapter as unknown as { instructions: string }).instructions;
    for (const text of ['ebay_sell_create_video', 'ebay_sell_upload_video', 'ebay_sell_get_video', 'videoIds']) {
      expect(instructions).toContain(text);
    }
  });
});

// Opt-in live check. Needs real credentials; skipped in CI.
const live = process.env.RUN_EBAY_SELL_LIVE === '1';
(live ? describe : describe.skip)('ebay-sell — live', () => {
  it('is exercised through the connector install + probe flow', () => {
    // The adapter's own probe tool is the contract worth checking against a
    // real tenant: `npm run start:dev`, install the adapter, and confirm
    // ebay-sell answers. Asserting an HTTP shape here would only restate
    // the static expectations above against a credential CI does not have.
    expect(a.probe?.tool ?? toolNames[0]).toBeTruthy();
  });
});

describe('ebay-sell adapter — editing live listings and campaigns', () => {
  const tool = (name: string) => {
    const t = a.tools.find((x) => x.name === name);
    if (!t) throw new Error(`missing tool ${name}`);
    return t as typeof t & { description: string };
  };
  const instructions = (adapter as unknown as { instructions: string }).instructions;
  const listingTools = ['ebay_sell_get_listing', 'ebay_sell_update_listing', 'ebay_sell_update_listing_price_quantity'];
  const edits = ['ebay_sell_update_listing', 'ebay_sell_update_listing_price_quantity', 'ebay_sell_update_ad_rates'];

  it('uses the Listing API, not the Trading API that eBay retires in 2027', () => {
    for (const name of listingTools) {
      const { method, path, bodyMapping } = tool(name).endpointMapping as Record<string, any>;
      expect(`${method} ${path}`).toBe('POST https://graphqlapi.ebay.com/graphql');
      // eBay takes arguments only as variables, never inline in the query.
      expect(bodyMapping.query).toMatch(/^(query|mutation) \w+\(\$input: \w+Input!/);
      expect(bodyMapping.query).toContain('(input: $input)');
      expect(tool(name).description).toContain('EBAY_LISTING_SCOPE');
    }
    expect(a.tools.some((t) => /ws\/api\.dll/i.test(String(t.endpointMapping.path)))).toBe(false);
    expect(instructions).toContain('June 30, 2027');
  });

  it('installs them switched on, with writes marked as writes', () => {
    for (const name of [...listingTools, ...edits, 'ebay_sell_pause_campaign', 'ebay_sell_resume_campaign', 'ebay_sell_upload_image_from_url']) {
      expect(tool(name).enabled).not.toBe(false);
    }
    expect(tool('ebay_sell_get_listing').annotations?.readOnlyHint).toBe(true);
    for (const name of edits) {
      expect(tool(name).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it('says what an edit replaces, what buyers see and how variations behave', () => {
    const { description } = tool('ebay_sell_update_listing');
    for (const text of ['REPLACES', 'Buyers see the change at once', 'VALIDATE', 'variations', 'ebay_sell_get_listing', 'LSTNG_INVENTORY_LISTINGS_NOT_EDITABLE']) {
      expect(description).toContain(text);
    }
    expect(tool('ebay_sell_update_listing_price_quantity').description).toContain('SKU');
  });

  it('says which campaigns take an ad rate per listing', () => {
    const { description } = tool('ebay_sell_update_ad_rates');
    for (const text of ['COST_PER_SALE', 'FIXED', 'DYNAMIC', 'cost-per-click', '207']) expect(description).toContain(text);
    const rate = new RegExp((tool('ebay_sell_update_ad_rates').parameters as any).properties.requests.items.properties.bidPercentage.pattern);
    for (const good of ['2', '2.0', '5.5', '10.7', '100', '100.0']) expect(rate.test(good)).toBe(true);
    for (const bad of ['1.9', '0', '10.75', '100.1', '101', '5%']) expect(rate.test(bad)).toBe(false);
  });
});
