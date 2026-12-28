import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import ebaySell from '../../adapters/intl/ebay-sell.json';
import { errorWithoutContent } from '../../audit/call-content-policy';
import { interpolateDeep } from '../../common/env-interpolation.util';
import { connectorErrorWhen } from '../error-when.util';
import { RestEngine } from './rest.engine';
import { ResponseBodyError } from './response-error.util';

/**
 * The listing and campaign tools of the eBay Sell connector, sent by the real
 * engine to a local server that answers as eBay documents it. eBay itself is
 * never called.
 */
const LISTING_API = 'https://graphqlapi.ebay.com/graphql';

describe('eBay Sell: editing live listings and campaigns', () => {
  let server: Server;
  let baseUrl: string;
  let reply: { status: number; body?: unknown };
  let requests: Array<{ method?: string; url?: string; headers: Record<string, unknown>; body: any }>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        requests.push({ method: req.method, url: req.url, headers: req.headers, body: text ? JSON.parse(text) : undefined });
        res.statusCode = reply.status;
        if (reply.body === undefined) return res.end();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    requests = [];
  });

  const engine = new RestEngine({} as any, {} as any);
  const run = (name: string, params: Record<string, unknown>) => {
    const tool = ebaySell.tools.find((t) => t.name === name)!;
    // What an installed connector does: its variables are filled in, and the
    // error rules come from the catalog, also for an older install.
    const mapping = interpolateDeep(tool.endpointMapping, { EBAY_MARKETPLACE_ID: 'EBAY_DE' }) as any;
    return engine.execute(
      {
        baseUrl,
        authType: 'BEARER_TOKEN',
        authConfig: { token: 'user-token' },
        headers: { 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_DE' },
        errorWhen: connectorErrorWhen({ adapterSlug: 'ebay-sell' }),
      } as any,
      { ...mapping, path: mapping.path === LISTING_API ? `${baseUrl}/graphql` : mapping.path },
      params,
    );
  };
  const refused = async (name: string, params: Record<string, unknown>): Promise<ResponseBodyError> => {
    const err = await run(name, params).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ResponseBodyError);
    // A refused write is never sent twice.
    expect(requests).toHaveLength(1);
    return err as ResponseBodyError;
  };
  const ok = (body: unknown) => (reply = { status: 200, body });
  const input = () => requests[0].body.variables.input;

  describe('ebay_sell_update_listing', () => {
    const success = { data: { updateListing: { __typename: 'UpdateListingSuccess', listing: { listingId: '123456789012' }, warnings: [] } } };

    it('sends only the fields that were passed', async () => {
      ok(success);
      await expect(run('ebay_sell_update_listing', { listing_id: '123456789012', title: 'New title' })).resolves.toEqual(success);
      expect(requests[0]).toMatchObject({ method: 'POST', url: '/graphql' });
      expect(requests[0].headers).toMatchObject({ authorization: 'Bearer user-token', 'x-ebay-c-marketplace-id': 'EBAY_DE' });
      expect(input()).toEqual({
        listingIdentifier: { listingId: '123456789012' },
        marketplace: 'EBAY_DE',
        product: { title: 'New title' },
        options: {},
      });
    });

    it('sends item specifics, pictures and variations as the lists they are, and the check-only mode', async () => {
      ok(success);
      const aspects = [{ name: 'Brand', values: ['Acme'] }];
      const variations = { variationTraits: [{ name: 'Color', values: ['Red', 'Blue'] }] };
      await run('ebay_sell_update_listing', {
        listing_id: '123456789012',
        aspects,
        image_urls: ['https://i.ebayimg.com/1.jpg'],
        listing_variations: variations,
        operation_mode: 'VALIDATE',
      });
      expect(input()).toEqual({
        listingIdentifier: { listingId: '123456789012' },
        marketplace: 'EBAY_DE',
        product: { aspects, imageUrls: ['https://i.ebayimg.com/1.jpg'] },
        listingVariations: variations,
        options: { operationMode: 'VALIDATE' },
      });
    });

    it('leaves what the seller writes out of the query text', async () => {
      ok(success);
      const title = 'x") { a } } mutation Evil { endListing(input: "';
      await run('ebay_sell_update_listing', { listing_id: '123456789012', title });
      expect(input().product.title).toBe(title);
      expect(requests[0].body.query).not.toContain('Evil');
    });

    it('reports a refusal that eBay answers with HTTP 200 as an error', async () => {
      const body = {
        data: {
          updateListing: {
            __typename: 'UpdateListingValidationError',
            errorCode: 'LSTNG_VALIDATION',
            errorMessage: 'The listing was not updated.',
            violations: [{ violationCode: 'LSTNG_INVENTORY_LISTINGS_NOT_EDITABLE', violationDescription: 'Made with the Inventory API.' }],
            warnings: [],
          },
        },
      };
      ok(body);
      const err = await refused('ebay_sell_update_listing', { listing_id: '123456789012', title: 'New' });
      expect(err.status).toBe(400);
      expect(err.message).toContain('LSTNG_INVENTORY_LISTINGS_NOT_EDITABLE');
      expect(err.message).toContain('Made with the Inventory API.');
      expect(err.responseBody).toEqual(body);
      expect(errorWithoutContent({ status: err.status, error: err.message, responseBody: err.responseBody })).toBe(
        '400 Bad Request: eBay error LSTNG_VALIDATION, LSTNG_INVENTORY_LISTINGS_NOT_EDITABLE. Details are not stored for this connector.',
      );
    });

    it('reports GraphQL errors and an empty answer as errors', async () => {
      ok({ errors: [{ message: 'Insufficient permissions', extensions: { code: 1100 } }], data: { updateListing: null } });
      expect((await refused('ebay_sell_update_listing', { listing_id: '1', title: 'New' })).message).toContain('Insufficient permissions');
      requests = [];
      ok({ data: { updateListing: null } });
      expect((await refused('ebay_sell_update_listing', { listing_id: '1', title: 'New' })).status).toBe(502);
    });
  });

  describe('ebay_sell_update_listing_price_quantity', () => {
    const items = [
      { listingItemIdentifier: { listingId: '123456789012' }, fixedPrice: '24.90' },
      { listingItemIdentifier: { sku: 'SHIRT-RED-L' }, availableQuantity: 0 },
    ];

    it('sends the entries unchanged, a quantity of 0 included', async () => {
      const body = { data: { bulkUpdateInventory: { __typename: 'BulkUpdateInventorySuccess', successes: [] } } };
      ok(body);
      await expect(run('ebay_sell_update_listing_price_quantity', { items })).resolves.toEqual(body);
      expect(input()).toEqual({ inventory: items });
    });

    it.each(['BulkUpdateInventoryFailure', 'BulkUpdateInventoryPartialFailure'])('reports %s as an error with every entry', async (type) => {
      const body = {
        data: {
          bulkUpdateInventory: {
            __typename: type,
            errorCode: 'LSTNG_BULK_UPDATE_INVENTORY_FAILURE_ERROR',
            errorMessage: 'Not every item was updated.',
            successes: type.includes('Partial') ? [{ listingItemIdentifier: { listingId: '123456789012' } }] : undefined,
            failures: [{ listingItemIdentifier: { sku: 'SHIRT-RED-L' }, violations: [{ violationCode: 'LSTNG_X', violationDescription: 'Unknown SKU' }] }],
          },
        },
      };
      ok(body);
      const err = await refused('ebay_sell_update_listing_price_quantity', { items });
      expect(err.message).toContain('Unknown SKU');
      expect(err.responseBody).toEqual(JSON.parse(JSON.stringify(body)));
    });
  });

  describe('ebay_sell_get_listing', () => {
    const answer = (listing: unknown, extra = {}) => ({
      data: { sellerListings: { __typename: 'ListingsSuccess', listings: [{ listingId: '123456789012', listing, ...extra }] } },
    });

    it('reads one listing, without the description unless asked', async () => {
      const body = answer({ listingId: '123456789012', sellerProduct: { title: 'Shirt' } });
      ok(body);
      await expect(run('ebay_sell_get_listing', { listing_id: '123456789012', include_description: false })).resolves.toEqual(body);
      expect(requests[0].body.variables).toEqual({
        input: { listings: [{ listingId: '123456789012' }] },
        includeDescription: false,
      });
    });

    it('keeps a partly readable listing and reports a missing one as an error', async () => {
      const errors = [{ errorCode: 'LSTNG_NOT_FOUND', errorMessage: 'No such listing' }];
      const partial = answer({ listingId: '123456789012' }, { errors });
      ok(partial);
      await expect(run('ebay_sell_get_listing', { listing_id: '123456789012' })).resolves.toEqual(partial);
      requests = [];
      ok(answer(null, { errors }));
      const err = await refused('ebay_sell_get_listing', { listing_id: '123456789012' });
      expect(err.status).toBe(404);
      expect(err.message).toContain('No such listing');
    });
  });

  describe('campaigns and pictures', () => {
    it.each([
      ['ebay_sell_pause_campaign', 'pause'],
      ['ebay_sell_resume_campaign', 'resume'],
    ])('%s posts without a body and accepts the empty 204', async (name, action) => {
      reply = { status: 204 };
      await run(name, { campaign_id: '10001' });
      expect(requests).toEqual([expect.objectContaining({ method: 'POST', url: `/sell/marketing/v1/ad_campaign/10001/${action}` })]);
      expect(requests[0].body ?? {}).toEqual({});
    });

    it('ebay_sell_update_ad_rates hands over the status of every listing of a 207', async () => {
      const changes = [
        { listingId: '1', bidPercentage: '5.5' },
        { listingId: '2', bidPercentage: '4.0' },
      ];
      const body = {
        responses: [
          { listingId: '1', adId: '7', statusCode: 200 },
          { listingId: '2', statusCode: 400, errors: [{ errorId: 35113, message: 'Not for a dynamic ad rate' }] },
        ],
      };
      reply = { status: 207, body };
      await expect(run('ebay_sell_update_ad_rates', { campaign_id: '10001', requests: changes })).resolves.toEqual(body);
      expect(requests[0].url).toBe('/sell/marketing/v1/ad_campaign/10001/bulk_update_ads_bid_by_listing_id');
      expect(requests[0].body).toEqual({ requests: changes });
    });

    it('a campaign that cannot be paused stays an error', async () => {
      reply = { status: 409, body: { errors: [{ errorId: 35056, message: 'secret' }] } };
      await expect(run('ebay_sell_pause_campaign', { campaign_id: '10001' })).rejects.toMatchObject({ response: { status: 409 } });
    });

    it('ebay_sell_upload_image_from_url posts the address', async () => {
      reply = { status: 201, body: { imageUrl: 'https://i.ebayimg.com/new.jpg' } };
      await run('ebay_sell_upload_image_from_url', { image_url: 'https://shop.example.com/a.jpg' });
      expect(requests[0]).toMatchObject({
        url: '/commerce/media/v1_beta/image/create_image_from_url',
        body: { imageUrl: 'https://shop.example.com/a.jpg' },
      });
    });
  });
});
