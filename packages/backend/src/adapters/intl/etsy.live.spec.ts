import * as adapter from './etsy.json';
import { interpolateString } from '../../common/env-interpolation.util';

const a = adapter as unknown as {
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  instructions: string;
  connector: {
    baseUrl: string;
    authType: string;
    healthcheckPath?: string;
    authConfig: Record<string, unknown>;
  };
  tools: Array<{ name: string; useProxy?: boolean }>;
};

describe('etsy adapter — static spec conformance', () => {
  /**
   * Etsy does not block server-side requests, and routing it through the
   * web-unblocker is what broke it.
   *
   * Measured from the cloud droplet: openapi.etsy.com answers a direct
   * request with `{"error":"Invalid API key: should be in the format
   * 'keystring:shared_secret'."}` — a real API response, so the host is
   * reachable and only wants credentials. The same URL through Zyte returns
   * 520 `/download/temporary-error` on every attempt (12 of 12 in a row).
   *
   * The connector had useProxy on all nine tools and a success rate of 0 out
   * of 69 calls across twelve organisations. It was opted in as part of the
   * batch that added the feature for Deutsche Bahn and Playtomic — both of
   * which answer a direct request with an HTML block page, which Etsy does
   * not. Do not re-add this without a block page to point at.
   */
  it('does not route through the web-unblocker', () => {
    expect(a.tools.filter((t) => t.useProxy)).toEqual([]);
  });

  /**
   * getListingsByShopSectionId is GET /shops/{shop_id}/shop-sections/listings
   * in Etsy's OpenAPI spec. The adapter had `/active` appended and got 404
   * "Resource not found" on all 37 calls (19 workspaces, 8-22 Oct 2026).
   */
  /**
   * getListing accepts only these includes. Models kept asking for
   * includes=Inventory and got 400 on every call (22 in 6 workspaces on
   * 28 Oct 2026); inventory has its own tool.
   */
  it('limits listing includes to the values Etsy accepts', () => {
    for (const name of ['etsy_get_listing', 'etsy_get_listings_by_ids']) {
      const tool = (adapter as any).tools.find((t: any) => t.name === name);
      const includes = new RegExp(tool.parameters.properties.includes.pattern);
      expect(includes.test('Images,Shop')).toBe(true);
      expect(includes.test('Images,Inventory')).toBe(false);
      expect(includes.test('Inventory')).toBe(false);
      expect(tool.parameters.properties.includes.description).toContain('etsy_read_listing_inventory');
    }
  });

  it('asks for buyer_country with BuyerPrice on the batch read (Etsy answers 400 without it)', () => {
    const tool = (adapter as any).tools.find((t: any) => t.name === 'etsy_get_listings_by_ids');
    expect(tool.endpointMapping.queryParams.buyer_country).toBe('$buyer_country');
    expect(tool.parameters.properties.includes.description).toContain('BuyerPrice needs buyer_country');
    expect(tool.parameters.properties.buyer_country.description).toContain('Required when includes contains BuyerPrice');
  });

  it('states the public paging limit and the 31-day ledger window (Etsy answers 400 otherwise)', () => {
    const tool = (name: string) => (adapter as any).tools.find((t: any) => t.name === name);
    for (const name of [
      'etsy_search_active_listings',
      'etsy_get_shop_listings_active',
      'etsy_get_shop_reviews',
      'etsy_get_listings_by_shop_section',
    ]) {
      expect(tool(name).parameters.properties.offset.description).toContain('at or below 100');
    }
    const ledger = tool('etsy_list_ledger_entries').parameters.properties;
    expect(ledger.min_created.description).toContain('at most 31 days');
    expect(ledger.max_created.description).toContain('at most 31 days');
  });

  it('lists a shop section with the path from the Etsy OpenAPI spec', () => {
    const tool = (adapter as any).tools.find((t: any) => t.name === 'etsy_get_listings_by_shop_section');
    expect(tool.endpointMapping.path).toBe('/shops/{shop_id}/shop-sections/listings');
    expect(tool.endpointMapping.queryParams.shop_section_ids).toBe('$shop_section_ids');
  });

  /**
   * getShopReceiptTransactionsByShop and getListingsByListingIds from Etsy's
   * OpenAPI spec (https://developers.etsy.com/documentation/reference):
   * read-only GETs, listing ids as one comma-separated value like the other
   * id lists in this adapter.
   */
  it('lists shop transactions and batches listings with the paths from the Etsy OpenAPI spec', () => {
    const tools = (adapter as any).tools as Array<any>;
    const byName = (n: string) => tools.find((t) => t.name === n);
    const tx = byName('etsy_get_shop_transactions');
    expect(tx.endpointMapping).toEqual({
      method: 'GET',
      path: '/shops/{shop_id}/transactions',
      queryParams: { limit: '$limit', offset: '$offset' },
    });
    expect(tx.parameters.required).toEqual(['shop_id']);
    expect(Object.keys(tx.parameters.properties).sort()).toEqual(['limit', 'offset', 'shop_id']);
    const batch = byName('etsy_get_listings_by_ids');
    expect(batch.endpointMapping).toEqual({
      method: 'GET',
      path: '/listings/batch',
      queryParams: {
        listing_ids: '$listing_ids',
        includes: '$includes',
        currency: '$currency',
        buyer_country: '$buyer_country',
      },
    });
    expect(batch.parameters.required).toEqual(['listing_ids']);
    expect(Object.keys(batch.parameters.properties).sort()).toEqual(['buyer_country', 'currency', 'includes', 'listing_ids']);
    // Same includes as etsy_get_listing: Etsy rejects Inventory and Shipping here too. Only the
    // batch read adds that BuyerPrice needs buyer_country.
    expect(batch.parameters.properties.includes.pattern).toBe(byName('etsy_get_listing').parameters.properties.includes.pattern);
    expect(batch.parameters.properties.includes.description.replace(/ \(BuyerPrice needs buyer_country: [^)]*\)/, '')).toBe(
      byName('etsy_get_listing').parameters.properties.includes.description,
    );
    for (const t of [tx, batch]) {
      expect(t.enabled).toBeUndefined();
      expect(a.instructions).toContain(t.name);
    }
  });

  it('names every tool in the instructions and writes no em dash', () => {
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(adapter)).not.toMatch(/—/);
  });

  it('targets the official Etsy Open API v3 base URL', () => {
    expect(a.connector.baseUrl).toBe('https://openapi.etsy.com/v3/application');
  });

  it('uses OAUTH2 with refresh_token grant so access tokens auto-renew', () => {
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig.grant).toBe('refresh_token');
    expect(a.connector.authConfig.tokenUrl).toBe(
      'https://api.etsy.com/v3/public/oauth/token',
    );
    expect(a.connector.authConfig.clientId).toBe('{{ETSY_CLIENT_ID}}');
    expect(a.connector.authConfig.clientSecret).toBe('{{ETSY_CLIENT_SECRET}}');
    expect(a.connector.authConfig.refreshToken).toBe('{{ETSY_REFRESH_TOKEN}}');
  });

  /**
   * New installs authorize in the browser: Etsy's authorization code flow with
   * PKCE, which the platform always runs. A pasted refresh token still works,
   * so ETSY_REFRESH_TOKEN is optional rather than gone — connectors installed
   * that way are in daily use.
   */
  it('can be authorized in the browser, and still accepts a pasted refresh token', () => {
    const auth = a.connector.authConfig;
    expect(auth.authorizationUrl).toBe('https://www.etsy.com/oauth/connect');
    // Space-separated, as Etsy documents. Write scopes for the shop-settings,
    // listing and tracking tools; listings_d for the delete tool, which
    // installs off.
    expect(auth.scopes).toBe('email_r shops_r shops_w listings_r listings_w listings_d transactions_r transactions_w');
    // Rows holding an earlier list get the current one on re-authorization.
    expect((adapter as unknown as { previousOAuthScopes: string[] }).previousOAuthScopes).toEqual([
      'email_r shops_r listings_r transactions_r',
      'email_r shops_r listings_r listings_w transactions_r transactions_w',
      'email_r shops_r listings_r listings_w listings_d transactions_r transactions_w',
    ]);
    // Etsy takes the client in the body (client_id, and the shared secret it
    // checks). Basic would change the refresh request of every Etsy row.
    expect(auth.tokenAuthMethod).toBeUndefined();
    expect(a.requiredEnvVars).toEqual(['ETSY_CLIENT_ID', 'ETSY_CLIENT_SECRET']);
    expect(a.optionalEnvVars).toEqual(['ETSY_REFRESH_TOKEN']);
  });

  it('tells users the callback URL to register', () => {
    expect(a.instructions).toContain('https://cloud.anythingmcp.com/api/mcp-oauth/callback');
    expect(a.instructions).toContain('/api/mcp-oauth/callback');
    expect(a.instructions).toContain('Authorize with Provider');
  });

  /**
   * The API key must carry the keystring AND the shared secret, colon
   * separated, on every request — OAuth bearer or not.
   *
   * This test used to assert the keystring alone, which is how the bug
   * survived: 54 installed connectors, 70 calls, 70 failures with
   * `403 Invalid API key: should be in the format 'keystring:shared_secret'`.
   * That exact string is quoted in the proxy test above, where it was read as
   * "the host is reachable and only wants credentials" — Etsy was in fact
   * naming the required format, and nobody heard it until a customer did.
   *
   * Verified against Etsy with a real key: keystring alone → 403 "Shared
   * secret is required in x-api-key header", keystring:shared_secret → 200.
   */
  it('carries keystring:shared_secret as x-api-key, not the keystring alone', () => {
    const extra = a.connector.authConfig.extraHeaders as Record<string, string>;
    expect(extra['x-api-key']).toBe('{{ETSY_CLIENT_ID}}:{{ETSY_CLIENT_SECRET}}');
    expect(
      interpolateString(extra['x-api-key'], {
        ETSY_CLIENT_ID: 'aa11bb22cc33dd44ee55ff66',
        ETSY_CLIENT_SECRET: 'zz99yy88',
      }),
    ).toBe('aa11bb22cc33dd44ee55ff66:zz99yy88');
  });

  /**
   * "/" is a 404 on the Etsy API, so Test connection failed on a connector
   * that was otherwise fine and sent people looking in the wrong place.
   * openapi-ping needs only the API key, which makes a green test mean the
   * key is genuinely accepted.
   */
  it('points the healthcheck at an endpoint that exists', () => {
    expect(a.connector.healthcheckPath).toBe('/openapi-ping');
  });

  it('asks for the same 3 env vars (client id/secret required, refresh token optional)', () => {
    expect([...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])].sort()).toEqual([
      'ETSY_CLIENT_ID',
      'ETSY_CLIENT_SECRET',
      'ETSY_REFRESH_TOKEN',
    ]);
  });
});
