import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { buildSchema, getVariableValues, Kind, OperationDefinitionNode, parse, validate } from 'graphql';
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

/**
 * The part of eBay's schema that the three listing tools use, as it was BEFORE
 * Listing API 1.0.3 (schema of 2026-12-18 in eBay/listing-management-java-sdk;
 * the enum of currencies is shortened). eBay publishes a new version in its
 * documentation before the live API knows it: 1.0.3 of 2026-12-23 documents
 * `inventoryTrackingBySku`, and the live API still answered 400 "Cannot query
 * field" on 2026-12-28. One unknown field fails the whole call, so add a field
 * here only after a real call has returned it.
 */
const LISTING_SCHEMA = buildSchema(`
type Query { sellerListings(input: SellerListingsInput!): SellerListingsOutput }
union SellerListingsOutput = ListingIdsMaxLimitError | ListingsSuccess
type ListingsSuccess { listings: [SellerListingOutput!]! }
union SellerListingOutput = ListingPartialSuccess | ListingSuccess
type ListingSuccess { listingId: ID!, listing: ListingV2 }
interface ListingV2 { listingId: ID!, marketplace: ListingMarketplace, listingOnHoldPolicies: ListingOnHoldPolicies, listingTerms: ListingTerms, sellerProduct: SellerProduct, items: [Item!]! }
type ListingPartialSuccess { listingId: ID!, errors: [BusinessError!]!, listing: ListingV2 }
interface BusinessError { errorCode: String!, errorMessage: String! }
type ListingIdsMaxLimitError implements BusinessError { errorCode: String!, errorMessage: String! }
enum ListingMarketplace { EBAY_AT EBAY_AU EBAY_BE EBAY_BEFR EBAY_BENL EBAY_CA EBAY_CAFR EBAY_CH EBAY_DE EBAY_ES EBAY_FR EBAY_GB EBAY_HK EBAY_IE EBAY_IT EBAY_MOTORS_US EBAY_MY EBAY_NL EBAY_PH EBAY_PL EBAY_SG EBAY_US }
type ListingOnHoldPolicies { listingId: ID! }
type ListingTerms { listingFormat: ListingFormatType, lifecycleTerms: ListingLifecycle }
enum ListingFormatType { AUCTION CLASSIFIED_AD FIXED_PRICE }
type ListingLifecycle { listingStatus: ListingStatusEnum, startAt: DateTime, scheduledEndAt: DateTime }
enum ListingStatusEnum { ACTIVE ENDED SCHEDULED }
scalar DateTime
type SellerProduct { title: String, description: String, aspects: [NameValuesPair!], images: [ListingImage!] }
type NameValuesPair { name: String, values: [String!] }
type ListingImage { order: Int, ebayImageUrl: HttpsUrl, externalImageUrl: HttpsUrl }
scalar HttpsUrl
type Item { itemId: ID!, sku: String, itemSellerProduct: ItemSellerProduct, itemTerms: ItemTerms }
type ItemSellerProduct { traits: [NameValuePair!] }
type NameValuePair { name: String!, value: String! }
type ItemTerms { availability: ListingItemAvailability, pricingTerms: ListingItemPricingTerms }
type ListingItemAvailability { quantityAvailable: Int, quantitySold: Int }
type ListingItemPricingTerms { fixedPrice: ConvertedAmount }
type ConvertedAmount { original: Amount }
type Amount { value: Decimal!, currency: CurrencyAlpha3Code }
scalar Decimal
enum CurrencyAlpha3Code { EUR GBP USD }
type VariationListing implements ListingV2 { sku: String, listingVariations: ListingVariations, listingId: ID!, marketplace: ListingMarketplace, listingOnHoldPolicies: ListingOnHoldPolicies, listingTerms: ListingTerms, sellerProduct: SellerProduct, items: [Item!]! }
type ListingVariations { variationTraits: [NameValuesPair!], imagesVaryByTrait: ListingVariationImagesVaryByTrait }
type ListingVariationImagesVaryByTrait { traitName: String, traitValueImages: [ListingVariationTraitImage!] }
type ListingVariationTraitImage { traitValue: String, traitImages: [ListingImage!] }
type Mutation { updateListing(input: UpdateListingInput!): UpdateListingOutput, bulkUpdateInventory(input: BulkUpdateInventoryInput!): BulkUpdateInventoryOutput }
union UpdateListingOutput = UpdateListingSuccess | UpdateListingValidationError | UpdateListingValidationSuccess
type UpdateListingSuccess { listing: SellerListing!, warnings: [ListingWarning!] }
type SellerListing { listingId: ID! }
interface ListingWarning { warningCode: String!, warningMessage: String!, additionalInformation: [NameValuePair!] }
type UpdateListingValidationSuccess { listing: SellerListing!, warnings: [ListingWarning!] }
type UpdateListingValidationError implements BusinessError { errorCode: String!, errorMessage: String!, violations: [ListingValidationRuleViolation!]!, warnings: [ListingWarning!] }
interface ListingValidationRuleViolation { violationCode: String!, violationDescription: String!, inputPath: [String!]!, additionalInformation: [NameValuePair!] }
union BulkUpdateInventoryOutput = BulkUpdateInventoryFailure | BulkUpdateInventoryPartialFailure | BulkUpdateInventorySuccess
type BulkUpdateInventorySuccess { successes: [UpdateInventorySuccess!]! }
type UpdateInventorySuccess { listingItemIdentifier: ListingItemIdentifier!, warnings: [ListingWarning!] }
type ListingItemIdentifier { listingId: ID, sku: ID }
type BulkUpdateInventoryPartialFailure implements BusinessError { errorCode: String!, errorMessage: String!, successes: [UpdateInventorySuccess!]!, failures: [UpdateInventoryFailure!]! }
type UpdateInventoryFailure { listingItemIdentifier: ListingItemIdentifier!, violations: [ListingValidationRuleViolation!]!, warnings: [ListingWarning!] }
type BulkUpdateInventoryFailure implements BusinessError { errorCode: String!, errorMessage: String!, failures: [UpdateInventoryFailure!]! }
input BulkUpdateInventoryInput { inventory: [UpdateInventoryInput!]! }
input UpdateInventoryInput { availableQuantity: Int, fixedPrice: Decimal, listingItemIdentifier: ListingItemIdentifierInput! }
input ListingItemIdentifierInput { listingId: ID, sku: ID }
input SellerListingsInput { listings: [SellerListingInput!]! }
input SellerListingInput { itemsFilter: [SellerListingItemsSelectionInput!], listingId: ID! }
input SellerListingItemsSelectionInput { sku: String }
input UpdateListingInput { listingIdentifier: ListingIdentifierInput!, listingVariations: UpdateListingVariationsInput, marketplace: ListingMarketplace!, options: ListingOptionsInput, product: UpdateListingProductInput }
input UpdateListingProductInput { title: String, description: String, aspects: [NameValuesPairInput], imageUrls: [HttpsUrl!] }
input NameValuesPairInput { name: String!, values: [String!]! }
input ListingOptionsInput { operationMode: OperationMode }
enum OperationMode { EXECUTE VALIDATE }
input UpdateListingVariationsInput { variationTraits: [NameValuesPairInput!], imagesVaryByTrait: UpdateListingVariationImagesVaryByTraitInput }
input UpdateListingVariationImagesVaryByTraitInput { traitName: String!, traitValueImages: [UpdateListingVariationTraitValueImageInput!]! }
input UpdateListingVariationTraitValueImageInput { traitImageUrls: [HttpsUrl!]!, traitValue: String! }
input ListingIdentifierInput { listingId: ID, sku: String }
`);

/** What eBay would refuse in a request before it even looks at the listing. */
const schemaErrors = ({ query, variables }: { query: string; variables: Record<string, unknown> }): string[] => {
  const document = parse(query);
  const operation = document.definitions.find((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION)!;
  const input = getVariableValues(LISTING_SCHEMA, operation.variableDefinitions ?? [], variables);
  return [...validate(LISTING_SCHEMA, document), ...(input.errors ?? [])].map((e) => e.message);
};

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
  // Every Listing API request of every test below has to fit eBay's schema.
  afterEach(() => {
    for (const { url, body } of requests) if (url === '/graphql') expect(schemaErrors(body)).toEqual([]);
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
      const variations = {
        variationTraits: [{ name: 'Color', values: ['Red', 'Blue'] }],
        imagesVaryByTrait: { traitName: 'Color', traitValueImages: [{ traitValue: 'Red', traitImageUrls: ['https://i.ebayimg.com/2.jpg'] }] },
      };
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

    it('asks for no field that only eBay\'s documentation knows', async () => {
      ok(answer({ listingId: '123456789012' }));
      await run('ebay_sell_get_listing', { listing_id: '123456789012', include_description: true });
      const { query, variables } = requests[0].body;
      expect(schemaErrors({ query, variables })).toEqual([]);
      // The request that eBay refused, to show that the check above sees it.
      expect(schemaErrors({ query: query.replace(' marketplace ', ' marketplace inventoryTrackingBySku '), variables })).toEqual([
        'Cannot query field "inventoryTrackingBySku" on type "ListingV2".',
      ]);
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
