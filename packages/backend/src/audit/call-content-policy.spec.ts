import { getAdapter, listAdapters } from '../adapters/catalog';
import { isContentFreeAddress } from '../common/content-free-hosts.util';
import { connectorKeepsNoContent, errorWithoutContent, toolKeepsNoContent } from './call-content-policy';

describe('which calls are recorded without content', () => {
  it.each([
    'https://api.ebay.com', 'https://ebay.com', 'https://API.EBAY.COM:443/ws', 'https://api.sandbox.ebay.com/x', 'api.ebay.com/sell',
    '//api.ebay.com', 'https://user:p@api.ebay.com./x', 'https:\\\\api.ebay.com\\x', 'https://{site}.ebay.com/x',
  ])('eBay: %s', (address) => expect(isContentFreeAddress(address)).toBe(true));

  it.each([
    'https://notebay.com', 'https://ebay.com.example.org', 'https://example.org/api.ebay.com', 'https://example.org?u=https://api.ebay.com',
    'https://api.ebay.com@example.org', '{{BASE_URL}}', '', undefined,
  ])('not eBay: %s', (address) => expect(isContentFreeAddress(address)).toBe(false));

  it('covers every catalog connector and tool on ebay.com', () => {
    const onEbay = listAdapters()
      .map((meta) => getAdapter(meta.slug)!)
      .filter((a) =>
        [a.connector.baseUrl, ...a.tools.map((t) => t.endpointMapping.path)].some((address) =>
          /^https?:\/\/([a-z0-9-]+\.)*ebay\.com(\/|$)/i.test(String(address)),
        ),
      );
    expect(onEbay.map((a) => a.slug)).toEqual(expect.arrayContaining(['ebay-sell', 'ebay-browse']));
    for (const a of onEbay) {
      const connector = { baseUrl: a.connector.baseUrl };
      expect(a.tools.every((t) => toolKeepsNoContent({ connectorConfig: connector, endpointMapping: t.endpointMapping }))).toBe(true);
      // Also when somebody points the installed connector at a gateway of their own.
      expect(connectorKeepsNoContent({ baseUrl: 'https://proxy.example.com', config: { adapterSlug: a.slug } })).toBe(true);
    }
  });

  it('no setting of the connector turns it off', () => {
    const config = { adapterSlug: 'ebay-sell', storeContent: true, contentNotStored: false, metadataOnly: false };
    expect(connectorKeepsNoContent({ baseUrl: 'https://api.ebay.com', config })).toBe(true);
  });

  it('uses configured hosts for connectors and absolute tool destinations', () => {
    const saved = process.env.CONTENT_FREE_HOSTS;
    process.env.CONTENT_FREE_HOSTS = 'private.example.org';
    try {
      jest.isolateModules(() => {
        const { connectorKeepsNoContent: connectorPolicy, toolKeepsNoContent: toolPolicy } = require('./call-content-policy');
        expect(connectorPolicy({ baseUrl: 'https://private.example.org/mcp' })).toBe(true);
        expect(connectorPolicy({ baseUrl: 'https://example.org' })).toBe(false);
        expect(toolPolicy({
          connectorConfig: { baseUrl: 'https://example.org' },
          endpointMapping: { path: 'https://{host}/mcp' },
        }, { host: 'private.example.org' })).toBe(true);
        expect(connectorPolicy({ baseUrl: 'https://example.org', config: { adapterSlug: 'ebay-sell' } })).toBe(true);
      });
    } finally {
      if (saved === undefined) delete process.env.CONTENT_FREE_HOSTS;
      else process.env.CONTENT_FREE_HOSTS = saved;
    }
  });

  it('fills a parameter in the host of an absolute address', () => {
    const mapped = { connectorConfig: { baseUrl: 'https://example.org' }, endpointMapping: { path: 'https://{host}/x' } };
    expect(toolKeepsNoContent(mapped, { host: 'api.ebay.com' })).toBe(true);
    expect(toolKeepsNoContent(mapped, { host: 'api.example.org' })).toBe(false);
  });
});

describe('errorWithoutContent', () => {
  const TAIL = '. Details are not stored for this connector.';

  it.each<[string, Record<string, unknown>, string]>([
    ['REST', { status: 404, responseBody: { errors: [{ errorId: 32100, message: 'secret' }] } }, '404 Not Found: eBay error 32100'],
    ['several', { status: 400, responseBody: '{"errors":[{"errorId":1},{"errorId":"2"},{"errorId":1}]}' }, '400 Bad Request: eBay error 1, 2'],
    ['Finding API', { status: 500, responseBody: { errorMessage: [{ error: [{ errorId: ['11002'] }] }] } }, '500 Internal Server Error: eBay error 11002'],
    ['Trading XML', { error: 'secret', responseBody: '<Errors><ErrorCode>21916711</ErrorCode><LongMessage>secret</LongMessage></Errors>' }, 'eBay error 21916711'],
    ['GraphQL refusal', { status: 400, error: 'secret', responseBody: { data: { updateListing: { errorCode: 'LSTNG_A', errorMessage: 'secret', violations: [{ violationCode: 'LSTNG_SKU_IN_USE', inputPath: 'secret' }] } } } }, '400 Bad Request: eBay error LSTNG_A, LSTNG_SKU_IN_USE'],
    ['GraphQL error', { status: 400, responseBody: { errors: [{ message: 'secret', extensions: { code: 1003, domain: 'secret' } }] } }, '400 Bad Request: eBay error 1003'],
    // Only eBay's own identifiers: neither another text nor a code from the listing itself.
    ['GraphQL free text', { status: 400, responseBody: { violationCode: 'LSTNG_secret', errorCode: 'SECRET', code: 12345 } }, '400 Bad Request'],
    // Our own explanation, only when eBay names the API the number belongs to.
    ['explained', { status: 400, responseBody: { errors: [{ errorId: 11501, domain: 'API_BROWSE', category: 'REQUEST', message: 'secret', parameters: [{ name: 'fieldgroups', value: 'secret' }] }] } }, '400 Bad Request: eBay error 11501 (a fieldgroups value this call does not accept): eBay names API_BROWSE, REQUEST'],
    ['known number of another API', { status: 400, responseBody: { errors: [{ errorId: 11501, domain: 'API_INVENTORY', category: 'secret' }] } }, '400 Bad Request: eBay error 11501: eBay names API_INVENTORY'],
    ['one known, one not', { status: 400, responseBody: { errors: [{ errorId: 25710, domain: 'API_INVENTORY' }, { errorId: 99999, domain: 'API_secret' }] } }, '400 Bad Request: eBay error 25710 (the SKU, offer or other resource was not found), 99999: eBay names API_INVENTORY'],
    ['gateway', { status: 400, responseBody: { errors: [{ errorId: 1002, domain: 'OAuth', category: 'REQUEST', longMessage: 'secret' }] } }, '400 Bad Request: eBay error 1002 (the access token is missing): eBay names OAuth, REQUEST'],
    ['GraphQL standard code', { status: 400, responseBody: { errors: [{ message: 'secret', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] } }, '400 Bad Request: GraphQL GRAPHQL_VALIDATION_FAILED'],
    ['GraphQL classification', { status: 400, responseBody: { errors: [{ message: 'secret', extensions: { classification: 'ValidationError' } }] } }, '400 Bad Request: GraphQL ValidationError'],
    ['GraphQL code outside the list', { status: 400, responseBody: { errors: [{ extensions: { code: 'SECRET_CODE', classification: 'Secret' } }] } }, '400 Bad Request'],
    ['OAuth', { status: 400, responseBody: { error: 'invalid_scope', error_description: 'secret' } }, '400 Bad Request: invalid_scope'],
    ['not authorized', { error: 'OAuth2: this connector has not been authorized yet. secret' }, 'The connector has not been authorized yet, no request was sent'],
    ['nothing known', { status: 'secret', code: 'secret', error: 'secret', statusText: 'secret' }, 'The call failed'],
    // An id too long to be an error number is not taken for one.
    ['long id', { status: 400, responseBody: '{"errorId": 123456789012}' }, '400 Bad Request'],
  ])('%s', (_label, detail, expected) => {
    expect(errorWithoutContent(detail)).toBe(expected + TAIL);
  });
});
