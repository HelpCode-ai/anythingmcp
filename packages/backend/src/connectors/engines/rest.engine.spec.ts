import { RestEngine, isExhaustedQuotaBody, parseRetryAfterMs, serializeRepeatedParams } from './rest.engine';
import { OAuth2TokenService } from './oauth2-token.service';
import { LoginTokenService } from './login-token.service';
import axios, { AxiosError } from 'axios';
import FormData from 'form-data';
import { fetchOutbound, OutboundFetchError } from '../../common/outbound-fetch.util';
import { SsrfBlockedError } from '../../common/ssrf.util';

// The file-upload path delegates its download entirely to fetchOutbound
// (SSRF checks, size cap, timeout, non-2xx handling all live there — see
// outbound-fetch.util.spec.ts); these tests only need to control what it
// resolves or rejects with.
jest.mock('../../common/outbound-fetch.util', () => ({
  ...jest.requireActual('../../common/outbound-fetch.util'),
  fetchOutbound: jest.fn(),
}));
const mockedFetchOutbound = fetchOutbound as jest.MockedFunction<
  typeof fetchOutbound
>;

// Mock the callable default export but keep the real AxiosError class so the
// engine's `instanceof AxiosError` checks (used by the retry logic) work.
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return {
    __esModule: true,
    default: jest.fn(),
    AxiosError: actual.AxiosError,
  };
});
const mockedAxios = axios as jest.MockedFunction<typeof axios>;

describe('RestEngine', () => {
  let engine: RestEngine;
  let mockOAuth2TokenService: jest.Mocked<OAuth2TokenService>;
  let mockLoginTokenService: jest.Mocked<LoginTokenService>;

  beforeEach(() => {
    mockOAuth2TokenService = {
      getAccessToken: jest.fn().mockResolvedValue('oauth2-access-token'),
      renewAfterRejection: jest.fn().mockResolvedValue('new-access-token'),
      renewalFailedError: jest.fn().mockReturnValue(undefined),
    } as any;
    mockLoginTokenService = {
      getToken: jest.fn().mockResolvedValue({
        token: 'login-jwt',
        aud: 'test-aud',
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      }),
      forceRelogin: jest.fn().mockResolvedValue({
        token: 'login-jwt-fresh',
        aud: 'test-aud',
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      }),
    } as any;
    engine = new RestEngine(mockOAuth2TokenService, mockLoginTokenService);
    jest.clearAllMocks();
  });

  it('should make a GET request with path interpolation', async () => {
    mockedAxios.mockResolvedValue({ data: { id: '123', name: 'Test' } });

    const result = await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      { method: 'GET', path: '/users/{id}' },
      { id: '123' },
    );

    expect(result).toEqual({ id: '123', name: 'Test' });
    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        url: 'https://api.example.com/users/123',
      }),
    );
  });

  describe('endpoint headers with ${…} templates', () => {
    const send = async (headers: Record<string, string>, params: Record<string, unknown>) => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/x', headers },
        params,
      );
      return (mockedAxios.mock.calls[0][0] as unknown as { headers: Record<string, string> }).headers;
    };

    it('interpolates a value into a longer header', async () => {
      // bluesky sends `Bearer ${access_jwt}`; it used to go out literally.
      const h = await send({ Authorization: 'Bearer ${access_jwt}' }, { access_jwt: 'jwt-1' });
      expect(h.Authorization).toBe('Bearer jwt-1');
    });

    it('interpolates a header that is only a template', async () => {
      // greenhouse sends `${on_behalf_of}`; it used to be dropped.
      const h = await send({ 'On-Behalf-Of': '${on_behalf_of}' }, { on_behalf_of: '42' });
      expect(h['On-Behalf-Of']).toBe('42');
    });

    it('leaves the header out when the optional value is empty or missing', async () => {
      // SkillsMP answers `Authorization: Bearer ` with 401 but serves an
      // anonymous request, so an unset optional key must mean no header.
      expect(await send({ Authorization: 'Bearer ${SKILLSMP_API_KEY}' }, { SKILLSMP_API_KEY: '' }))
        .not.toHaveProperty('Authorization');
      jest.clearAllMocks();
      expect(await send({ Authorization: 'Bearer ${SKILLSMP_API_KEY}' }, {}))
        .not.toHaveProperty('Authorization');
    });

    it('keeps the $param form unchanged', async () => {
      const h = await send({ 'X-Request-ID': '$request_id' }, { request_id: 'r-1' });
      expect(h['X-Request-ID']).toBe('r-1');
    });
  });

  describe('encodePathParams', () => {
    it('leaves path values verbatim by default', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/files/{path}' },
        { path: 'docs/report.pdf' },
      );

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://api.example.com/files/docs/report.pdf' }),
      );
    });

    it('percent-encodes a URL used as a path identifier when the tool opts in', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://searchconsole.googleapis.com', authType: 'NONE' },
        {
          method: 'GET',
          path: '/webmasters/v3/sites/{site_url}/sitemaps/{feedpath}',
          encodePathParams: true,
        },
        {
          site_url: 'https://www.example.com/',
          feedpath: 'https://www.example.com/sitemap.xml',
        },
      );

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({
          url:
            'https://searchconsole.googleapis.com/webmasters/v3/sites/' +
            'https%3A%2F%2Fwww.example.com%2F/sitemaps/' +
            'https%3A%2F%2Fwww.example.com%2Fsitemap.xml',
        }),
      );
    });

    it('encodes the colon of a domain property', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://searchconsole.googleapis.com', authType: 'NONE' },
        { method: 'GET', path: '/webmasters/v3/sites/{site_url}', encodePathParams: true },
        { site_url: 'sc-domain:example.com' },
      );

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com',
        }),
      );
    });

    it('does not read $ in a value as a replacement pattern', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/items/{id}' },
        { id: "a$&b$'c" },
      );

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({ url: "https://api.example.com/items/a$&b$'c" }),
      );
    });
  });

  describe('path parameter values', () => {
    const base = { baseUrl: 'https://api.example.com/v1', authType: 'NONE' };

    it('keeps a relative path on the base URL even when a value is a full URL', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await expect(
        engine.execute(base, { method: 'GET', path: '{next}' }, { next: 'https://other.example.net/x' }),
      ).rejects.toThrow(/path parameter "next".*URL scheme/);
      await expect(
        engine.execute(base, { method: 'GET', path: '/{id}' }, { id: '//other.example.net/x' }),
      ).resolves.toBeDefined();
      expect(mockedAxios).toHaveBeenCalledTimes(1);
      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://api.example.com/v1/other.example.net/x' }),
      );
    });

    it.each([
      ['a ".." segment', '../admin'],
      ['an encoded ".." segment', '%2e%2e/admin'],
      ['"?"', 'x?admin=true'],
      ['"#"', 'x#frag'],
      ['"\\"', 'x\\..\\admin'],
      ['a control character', 'x\r\nHost: other'],
    ])('refuses %s in a value substituted as is, before any request', async (_what, value) => {
      await expect(
        engine.execute(base, { method: 'GET', path: '/items/{id}/details' }, { id: value }),
      ).rejects.toThrow(/path parameter "id"/);
      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('still accepts a sub-path with slashes when the tool does not encode', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(base, { method: 'GET', path: '/repos/{repo_path}/files' }, { repo_path: 'org/team/repo' });
      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://api.example.com/v1/repos/org/team/repo/files' }),
      );
    });

    it('accepts a query string in a placeholder that ends the template', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(base, { method: 'GET', path: '/v2{next_url}' }, { next_url: '/returns?page=2&token=a' });
      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://api.example.com/v1/v2/returns?page=2&token=a' }),
      );
    });

    it('keeps an absolute template as it is, with values substituted', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(
        base,
        { method: 'GET', path: 'https://{index_host}.vendor.example/stats/{id}' },
        { index_host: 'idx-1', id: '42' },
      );
      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://idx-1.vendor.example/stats/42' }),
      );
    });

    it('refuses a value that is a whole ".." segment even when the tool encodes', async () => {
      await expect(
        engine.execute(base, { method: 'GET', path: '/items/{id}', encodePathParams: true }, { id: '..' }),
      ).rejects.toThrow(/path parameter "id"/);
      expect(mockedAxios).not.toHaveBeenCalled();
    });
  });

  it('hands back only the response headers the mapping asked for, lower-cased', async () => {
    mockedAxios.mockResolvedValue({
      data: [{ id: 1 }],
      headers: {
        Link: '<https://api.example.com/items?cursor=n>; rel="next"',
        'X-RateLimit-Remaining': '9',
        'Set-Cookie': 'secret=1',
      },
    });

    const out = await engine.executeWithMeta(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      { method: 'GET', path: '/items', exposeHeaders: ['link', 'x-ratelimit-remaining'] },
      {},
    );

    expect(out.body).toEqual([{ id: 1 }]);
    expect(out.headers).toEqual({
      link: '<https://api.example.com/items?cursor=n>; rel="next"',
      'x-ratelimit-remaining': '9',
    });
  });

  it('returns no headers at all when the mapping did not opt in', async () => {
    mockedAxios.mockResolvedValue({ data: {}, headers: { Link: '<u>; rel="next"' } });
    const out = await engine.executeWithMeta(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      { method: 'GET', path: '/items' },
      {},
    );
    expect(out.headers).toEqual({});
  });

  it('expands __rawquery into flat query params with dynamic keys (weclapp filter)', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'GET',
        path: '/article',
        queryParams: { pageSize: '$pageSize', __rawquery: '$filter' },
      },
      {
        pageSize: 100,
        filter: 'articleNumber-eq=A5101&productionArticle-eq=true',
      },
    );

    const sent = mockedAxios.mock.calls[0][0] as unknown as { params: Record<string, unknown> };
    expect(sent.params).toEqual({
      pageSize: 100,
      'articleNumber-eq': 'A5101',
      'productionArticle-eq': 'true',
    });
    // The marker key itself must never reach the wire.
    expect(sent.params).not.toHaveProperty('__rawquery');
  });

  it('leaves out an OData $skip of 0 (Graph refuses $skip with $search)', async () => {
    mockedAxios.mockResolvedValue({ data: {} });
    const mapping = {
      method: 'GET',
      path: '/me/messages',
      queryParams: { $search: '$search', $top: '$top', $skip: '$skip' },
    };
    const config = { baseUrl: 'https://graph.microsoft.com/v1.0', authType: 'NONE' };

    await engine.execute(config, mapping, { search: '"invoice"', top: 25, skip: 0 });
    await engine.execute(config, mapping, { search: '"invoice"', top: 25, skip: '0' });
    await engine.execute(config, mapping, { top: 25, skip: 50 });

    const params = mockedAxios.mock.calls.map(
      (c) => (c[0] as unknown as { params: Record<string, unknown> }).params,
    );
    expect(params[0]).toEqual({ $search: '"invoice"', $top: 25 });
    expect(params[1]).toEqual({ $search: '"invoice"', $top: 25 });
    expect(params[2]).toEqual({ $top: 25, $skip: 50 });
  });

  it('drops __rawquery keys that would reach the prototype chain', async () => {
    // The fragment comes from a tool argument, so from the model.
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      { method: 'GET', path: '/article', queryParams: { __rawquery: '$filter' } },
      { filter: '__proto__=x&constructor=y&prototype=z&name-eq=ok' },
    );

    const sent = mockedAxios.mock.calls[0][0] as unknown as { params: Record<string, unknown> };
    expect(Object.keys(sent.params)).toEqual(['name-eq']);
    expect(Object.getPrototypeOf(sent.params)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('omits __rawquery entirely when the source param is absent', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'GET',
        path: '/article',
        queryParams: { pageSize: '$pageSize', __rawquery: '$filter' },
      },
      { pageSize: 1 },
    );

    const sent = mockedAxios.mock.calls[0][0] as unknown as { params: Record<string, unknown> };
    expect(sent.params).toEqual({ pageSize: 1 });
    expect(sent.params).not.toHaveProperty('__rawquery');
  });

  it('signs OAUTH1 requests with an Authorization: OAuth header over the query params', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      {
        baseUrl: 'https://rest.immobilienscout24.de/restapi/api',
        authType: 'OAUTH1',
        authConfig: { consumerKey: 'CK', consumerSecret: 'CS' },
      },
      {
        method: 'GET',
        path: '/search/v1.0/search/region',
        queryParams: { geocodes: '$geocode', realestatetype: '$type' },
      },
      { geocode: '1276003001', type: 'apartmentrent' },
    );

    const sent = mockedAxios.mock.calls[0][0] as unknown as {
      headers: Record<string, string>;
      params: Record<string, unknown>;
    };
    const auth = sent.headers.Authorization;
    expect(auth).toMatch(/^OAuth /);
    expect(auth).toContain('oauth_consumer_key="CK"');
    expect(auth).toContain('oauth_signature_method="HMAC-SHA1"');
    expect(auth).toContain('oauth_signature=');
    // Two-legged: no user token in the header.
    expect(auth).not.toContain('oauth_token=');
    // Query params still go on the wire alongside the signature.
    expect(sent.params).toEqual({
      geocodes: '1276003001',
      realestatetype: 'apartmentrent',
    });
  });

  it('should inject API key auth', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      {
        baseUrl: 'https://api.example.com',
        authType: 'API_KEY',
        authConfig: { headerName: 'X-Custom-Key', apiKey: 'sk-test' },
      },
      { method: 'GET', path: '/' },
      {},
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Custom-Key': 'sk-test',
        }),
      }),
    );
  });

  it('refuses a header name with spaces before sending, and says which field is wrong', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await expect(
      engine.execute(
        {
          baseUrl: 'https://api.example.com',
          authType: 'API_KEY',
          authConfig: { headerName: 'Valentino API Key', apiKey: 'sk-test' },
        },
        { method: 'GET', path: '/' },
        {},
      ),
    ).rejects.toThrow(/"Valentino API Key" is not a valid HTTP header name.*X-API-Key/);
    expect(mockedAxios).not.toHaveBeenCalled();
  });

  it('should inject bearer token auth', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      {
        baseUrl: 'https://api.example.com',
        authType: 'BEARER_TOKEN',
        authConfig: { token: 'my-bearer-token' },
      },
      { method: 'GET', path: '/' },
      {},
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer my-bearer-token',
        }),
      }),
    );
  });

  describe('unresolved {{VAR}} placeholders', () => {
    const saved = process.env.SSRF_GUARD;
    // The SSRF guard is off under jest by default; switch it on so the test
    // proves the placeholder check runs first, not merely that nothing ran.
    beforeEach(() => {
      process.env.SSRF_GUARD = 'enabled';
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.SSRF_GUARD;
      else process.env.SSRF_GUARD = saved;
    });

    it('names the missing variable instead of failing in the SSRF guard', async () => {
      const call = engine.execute(
        { baseUrl: '{{SUBSTACK_PUBLICATION_URL}}', authType: 'NONE' },
        { method: 'GET', path: '/api/v1/posts' },
        {},
      );

      await expect(call).rejects.toThrow(
        /missing a value for SUBSTACK_PUBLICATION_URL\. The request was not sent/,
      );
      await expect(call).rejects.not.toThrow(/SSRF guard/);
      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('checks the query mapping as well', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'GET', path: '/items', queryParams: { key: '{{API_KEY}}' } },
          {},
        ),
      ).rejects.toThrow(/missing a value for API_KEY/);
      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('does not mistake braces in a caller argument for a missing variable', async () => {
      process.env.SSRF_GUARD = 'disabled';
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/search/{q}', queryParams: { term: '$term' } },
        { q: '{{literal}}', term: '{{also literal}}' },
      );

      expect(mockedAxios).toHaveBeenCalledTimes(1);
    });
  });

  it('should inject basic auth', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      {
        baseUrl: 'https://api.example.com',
        authType: 'BASIC_AUTH',
        authConfig: { username: 'user', password: 'pass' },
      },
      { method: 'GET', path: '/' },
      {},
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { username: 'user', password: 'pass' },
      }),
    );
  });

  it('should map query params', async () => {
    mockedAxios.mockResolvedValue({ data: [] });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'GET',
        path: '/search',
        queryParams: { q: '$query', limit: '$limit' },
      },
      { query: 'hello', limit: 10 },
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { q: 'hello', limit: 10 },
      }),
    );
  });

  it('should map request body for POST', async () => {
    mockedAxios.mockResolvedValue({ data: { id: '1' } });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'POST',
        path: '/users',
        bodyMapping: { name: '$name', email: '$email' },
      },
      { name: 'John', email: 'john@test.com' },
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { name: 'John', email: 'john@test.com' },
      }),
    );
  });

  it('should recursively resolve $param references in nested bodyMapping', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'POST',
        path: '/api.php',
        bodyMapping: {
          SERVICE: 'customer.get',
          LIMIT: '$LIMIT',
          FILTER: { TERM: '$TERM', COUNTRY: 'DE' },
        },
      },
      { LIMIT: 25, TERM: 'acme' },
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          SERVICE: 'customer.get',
          LIMIT: 25,
          FILTER: { TERM: 'acme', COUNTRY: 'DE' },
        },
      }),
    );
  });

  it('spreads a __merge object into the top level of the body, explicit keys first', async () => {
    mockedAxios.mockResolvedValue({ data: [] });
    const mapping = {
      method: 'POST',
      path: '/json/2/{model}/{method}',
      bodyMapping: { ids: '$ids', __merge: '$kwargs' },
    };

    await engine.execute(
      { baseUrl: 'https://odoo.example.com', authType: 'NONE' },
      mapping,
      { model: 'crm.lead', method: 'activity_schedule', ids: [529], kwargs: { summary: 'Call', ids: [1] } },
    );
    expect(mockedAxios).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { ids: [529], summary: 'Call' } }),
    );

    // Absent: nothing merged, no stray key.
    await engine.execute(
      { baseUrl: 'https://odoo.example.com', authType: 'NONE' },
      mapping,
      { model: 'sale.order', method: 'action_confirm', ids: [4] },
    );
    expect(mockedAxios).toHaveBeenLastCalledWith(expect.objectContaining({ data: { ids: [4] } }));

    await expect(
      engine.execute(
        { baseUrl: 'https://odoo.example.com', authType: 'NONE' },
        mapping,
        { model: 'x', method: 'y', ids: [], kwargs: JSON.parse('{"__proto__": {"polluted": true}}') },
      ),
    ).rejects.toThrow(/prototype pollution/);
  });

  it('should drop missing params from nested bodyMapping instead of sending "$TERM" literals', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'POST',
        path: '/api.php',
        bodyMapping: {
          SERVICE: 'customer.get',
          FILTER: { TERM: '$TERM' },
        },
      },
      {},
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { SERVICE: 'customer.get', FILTER: {} },
      }),
    );
  });

  it('should inject QUERY_AUTH credentials as query parameters and merge with endpoint queryParams', async () => {
    mockedAxios.mockResolvedValue({ data: {} });

    await engine.execute(
      {
        baseUrl: 'https://api.example.com',
        authType: 'QUERY_AUTH',
        authConfig: { username: 'alice', password: 'secret' },
      },
      {
        method: 'GET',
        path: '/find',
        queryParams: { term: '$searchterm' },
      },
      { searchterm: 'hello' },
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { username: 'alice', password: 'secret', term: 'hello' },
      }),
    );
  });

  it('should interpolate embedded ${param} references inside query param strings', async () => {
    mockedAxios.mockResolvedValue({ data: [] });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'GET',
        path: '/ServiceRequests',
        queryParams: { $filter: "ExternalId eq '${externalId}'" },
      },
      { externalId: 'T-5432' },
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { $filter: "ExternalId eq 'T-5432'" },
      }),
    );
  });

  it('should drop query param when an embedded placeholder is missing', async () => {
    mockedAxios.mockResolvedValue({ data: [] });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'GET',
        path: '/ServiceRequests',
        queryParams: { $filter: "ExternalId eq '${externalId}'" },
      },
      {},
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({ params: {} }),
    );
  });

  it('should drop optional query params when the value is undefined', async () => {
    mockedAxios.mockResolvedValue({ data: [] });

    await engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' },
      {
        method: 'GET',
        path: '/search',
        queryParams: { q: '$query', limit: '$limit' },
      },
      { query: 'hello' },
    );

    expect(mockedAxios).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { q: 'hello' },
      }),
    );
  });

  describe('proxy routing', () => {
    it('wires a proxy agent and disables axios native proxy when proxyUrl is set', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        {
          baseUrl: 'https://api.example.com',
          authType: 'NONE',
          proxyUrl: 'http://user:@proxy.example.com:8011',
        },
        { method: 'GET', path: '/' },
        {},
      );

      const call = mockedAxios.mock.calls[0][0] as any;
      expect(call.proxy).toBe(false);
      expect(call.httpsAgent).toBeDefined();
      expect(call.httpAgent).toBeDefined();
    });
  });

  describe('transient-error retry', () => {
    const err = (status?: number, code?: string) =>
      new AxiosError(
        'boom',
        code,
        undefined,
        {},
        status ? ({ status, data: {} } as any) : undefined,
      );

    it('retries on 503 and returns the eventual success', async () => {
      mockedAxios
        .mockRejectedValueOnce(err(503))
        .mockResolvedValueOnce({ data: { ok: true } });

      const result = await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/' },
        {},
      );

      expect(result).toEqual({ ok: true });
      expect(mockedAxios).toHaveBeenCalledTimes(2);
    });

    it('retries on a connection-level error (ECONNRESET)', async () => {
      mockedAxios
        .mockRejectedValueOnce(err(undefined, 'ECONNRESET'))
        .mockResolvedValueOnce({ data: { ok: true } });

      const result = await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/' },
        {},
      );

      expect(result).toEqual({ ok: true });
      expect(mockedAxios).toHaveBeenCalledTimes(2);
    });

    // A web-unblocker proxy answers 421 when its own upstream TLS handshake to
    // the origin fails, so the origin never processed the request.
    it('retries on 421 (misdirected request, e.g. proxy upstream TLS failure)', async () => {
      mockedAxios
        .mockRejectedValueOnce(err(421))
        .mockResolvedValueOnce({ data: { ok: true } });

      const result = await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/' },
        {},
      );

      expect(result).toEqual({ ok: true });
      expect(mockedAxios).toHaveBeenCalledTimes(2);
    });

    // TypeSafe answers 529 when it is overloaded and did not run the request.
    it('retries on 529 (overloaded)', async () => {
      mockedAxios
        .mockRejectedValueOnce(err(529))
        .mockResolvedValueOnce({ data: { ok: true } });

      const result = await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'POST', path: '/' },
        {},
      );

      expect(result).toEqual({ ok: true });
      expect(mockedAxios).toHaveBeenCalledTimes(2);
    });

    // TLS alert while writing — the request never reached the application.
    it('retries on a TLS-level error (EPROTO)', async () => {
      mockedAxios
        .mockRejectedValueOnce(err(undefined, 'EPROTO'))
        .mockResolvedValueOnce({ data: { ok: true } });

      const result = await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/' },
        {},
      );

      expect(result).toEqual({ ok: true });
      expect(mockedAxios).toHaveBeenCalledTimes(2);
    });

    it('does NOT retry on a 400 client error', async () => {
      mockedAxios.mockRejectedValue(err(400));

      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'GET', path: '/' },
          {},
        ),
      ).rejects.toBeInstanceOf(AxiosError);
      expect(mockedAxios).toHaveBeenCalledTimes(1);
    });

    // A rate limit is not an outage: at most one more attempt, and only when
    // the API's Retry-After fits inside a tool call.
    describe('rate limits', () => {
      const limited = (status: number, retryAfter?: string) =>
        new AxiosError('limited', undefined, undefined, {}, {
          status,
          data: {},
          headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
        } as any);
      const call = () =>
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'GET', path: '/' },
          {},
        );

      it('tries a 429 without Retry-After only once more', async () => {
        mockedAxios.mockRejectedValue(limited(429));
        await expect(call()).rejects.toBeInstanceOf(AxiosError);
        expect(mockedAxios).toHaveBeenCalledTimes(2);
      });

      it('honours a short Retry-After and returns the success', async () => {
        mockedAxios
          .mockRejectedValueOnce(limited(429, '0'))
          .mockResolvedValueOnce({ data: { ok: true } });
        await expect(call()).resolves.toEqual({ ok: true });
        expect(mockedAxios).toHaveBeenCalledTimes(2);
      });

      it('does not retry when Retry-After is longer than a tool call can wait', async () => {
        mockedAxios.mockRejectedValue(limited(429, '60'));
        await expect(call()).rejects.toBeInstanceOf(AxiosError);
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });

      it('does not retry a 429 whose body says the daily quota is used up', async () => {
        const daily = (data: unknown) =>
          new AxiosError('limited', undefined, undefined, {}, { status: 429, data, headers: {} } as any);
        mockedAxios.mockRejectedValueOnce(daily({ error: 'Exceeded daily rate limit' }));
        await expect(call()).rejects.toBeInstanceOf(AxiosError);
        expect(mockedAxios).toHaveBeenCalledTimes(1);

        mockedAxios.mockClear();
        mockedAxios.mockRejectedValueOnce(
          daily('{"code":429,"message":"You have run out of API credits for the day.","status":"error"}'),
        );
        await expect(call()).rejects.toBeInstanceOf(AxiosError);
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });

      it('still retries a per-minute limit once', async () => {
        mockedAxios
          .mockRejectedValueOnce(
            new AxiosError('limited', undefined, undefined, {}, {
              status: 429,
              data: { message: 'You have run out of API credits for the current minute.' },
              headers: {},
            } as any),
          )
          .mockResolvedValueOnce({ data: { ok: true } });
        await expect(call()).resolves.toEqual({ ok: true });
        expect(mockedAxios).toHaveBeenCalledTimes(2);
      });

      it('treats a 503 with a long Retry-After the same way', async () => {
        mockedAxios.mockRejectedValue(limited(503, '120'));
        await expect(call()).rejects.toBeInstanceOf(AxiosError);
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });
    });

    it('gives up after exhausting retries on persistent 503', async () => {
      mockedAxios.mockRejectedValue(err(503));

      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'GET', path: '/' },
          {},
        ),
      ).rejects.toBeInstanceOf(AxiosError);
      // 1 initial + 3 retries
      expect(mockedAxios).toHaveBeenCalledTimes(4);
    });

    // Origins that reject a handshake keep rejecting for a few seconds. The
    // old two-delay budget (1.2 s) regularly gave up just short of recovery.
    it('still succeeds when the origin only recovers on the last retry', async () => {
      mockedAxios
        .mockRejectedValueOnce(err(undefined, 'EPROTO'))
        .mockRejectedValueOnce(err(undefined, 'EPROTO'))
        .mockRejectedValueOnce(err(undefined, 'EPROTO'))
        .mockResolvedValueOnce({ data: { ok: true } });

      const result = await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/' },
        {},
      );

      expect(result).toEqual({ ok: true });
      expect(mockedAxios).toHaveBeenCalledTimes(4);
    });

    // endpointMapping.timeoutMs / maxResponseBytes: Gemini 2K/4K pictures
    // took more than 30 s and sent bodies over 10 MB, both after billing.
    describe('per-tool timeout and response size', () => {
      const MB = 1024 * 1024;
      const send = async (mapping: Record<string, unknown>) => {
        mockedAxios.mockResolvedValue({ data: {} });
        await engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'POST', path: '/generate', ...mapping },
          {},
        );
        const cfg = mockedAxios.mock.calls[0][0] as any;
        return { timeout: cfg.timeout, maxContentLength: cfg.maxContentLength };
      };
      const savedLimit = process.env.TOOL_MAX_RESPONSE_BYTES;
      beforeEach(() => delete process.env.TOOL_MAX_RESPONSE_BYTES);
      afterAll(() => {
        if (savedLimit === undefined) delete process.env.TOOL_MAX_RESPONSE_BYTES;
        else process.env.TOOL_MAX_RESPONSE_BYTES = savedLimit;
      });

      it('keeps 30 s and the global cap when the tool sets neither', async () => {
        expect(await send({})).toEqual({ timeout: 30_000, maxContentLength: 10 * MB });
      });

      it('follows TOOL_MAX_RESPONSE_BYTES when the tool sets no size', async () => {
        process.env.TOOL_MAX_RESPONSE_BYTES = String(20 * MB);
        expect((await send({ timeoutMs: 120_000 })).maxContentLength).toBe(20 * MB);
      });

      it('passes the tool\'s own timeout and size to the request', async () => {
        expect(await send({ timeoutMs: 120_000, maxResponseBytes: 40 * MB })).toEqual({
          timeout: 120_000,
          maxContentLength: 40 * MB,
        });
      });

      it('clamps values that would switch the limits off', async () => {
        expect(await send({ timeoutMs: 86_400_000, maxResponseBytes: 10 * 1024 * MB })).toEqual({
          timeout: 180_000,
          maxContentLength: 50 * MB,
        });
        mockedAxios.mockClear();
        expect(await send({ timeoutMs: 0, maxResponseBytes: -1 })).toEqual({
          timeout: 30_000,
          maxContentLength: 10 * MB,
        });
        mockedAxios.mockClear();
        expect((await send({ timeoutMs: 5 })).timeout).toBe(1_000);
      });

      it('does not resend even an idempotent call that ran past a raised timeout', async () => {
        mockedAxios.mockRejectedValue(err(undefined, 'ECONNABORTED'));
        await expect(
          engine.execute(
            { baseUrl: 'https://api.example.com', authType: 'NONE' },
            { method: 'GET', path: '/slow', timeoutMs: 120_000 },
            {},
          ),
        ).rejects.toThrow(/\(ECONNABORTED\)/);
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });

      it('sends a slow POST that timed out exactly once', async () => {
        mockedAxios.mockRejectedValue(err(undefined, 'ECONNABORTED'));
        await expect(
          engine.execute(
            { baseUrl: 'https://api.example.com', authType: 'NONE' },
            { method: 'POST', path: '/generate', timeoutMs: 120_000 },
            {},
          ),
        ).rejects.toThrow(/The API may still have run this POST/);
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });

      it('still retries a raised-timeout call that never left (ECONNREFUSED)', async () => {
        mockedAxios
          .mockRejectedValueOnce(err(undefined, 'ECONNREFUSED'))
          .mockResolvedValueOnce({ data: { ok: true } });
        await expect(
          engine.execute(
            { baseUrl: 'https://api.example.com', authType: 'NONE' },
            { method: 'POST', path: '/generate', timeoutMs: 120_000 },
            {},
          ),
        ).resolves.toEqual({ ok: true });
        expect(mockedAxios).toHaveBeenCalledTimes(2);
      });
    });

    // A POST that timed out may have run: retrying a 30 s timeout used to
    // create (and bill) a Replicate prediction up to four times.
    describe('non-idempotent methods', () => {
      const call = (method: string) =>
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method, path: '/' },
          {},
        );
      const timeout = () => err(undefined, 'ECONNABORTED');

      it('sends a POST that timed out exactly once, and says it may have run', async () => {
        mockedAxios.mockRejectedValue(timeout());
        await expect(call('POST')).rejects.toThrow(
          /^Could not reach the API: .* \(ECONNABORTED\)\. The API may still have run this POST/,
        );
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['PATCH', err(undefined, 'ECONNRESET')],
        ['DELETE', err(undefined, 'ETIMEDOUT')],
        ['POST', err(502)],
        ['POST', err(504)],
        ['POST', err(503)],
      ])('does not resend a %s after a failure it may have survived', async (method, error) => {
        mockedAxios.mockRejectedValue(error);
        await expect(call(method)).rejects.toBeDefined();
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });

      it.each(['GET', 'PUT'])('does not resend a %s that used up its whole deadline', async (method) => {
        mockedAxios.mockRejectedValue(
          new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED', undefined, {}),
        );
        await expect(call(method)).rejects.toThrow(/\(ECONNABORTED\)/);
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });

      it.each(['GET', 'PUT'])('still retries a %s that timed out', async (method) => {
        mockedAxios
          .mockRejectedValueOnce(timeout())
          .mockResolvedValueOnce({ data: { ok: true } });
        await expect(call(method)).resolves.toEqual({ ok: true });
        expect(mockedAxios).toHaveBeenCalledTimes(2);
      });

      it.each(['ECONNREFUSED', 'EAI_AGAIN', 'EPROTO'])(
        'retries a POST that never left (%s)',
        async (code) => {
          mockedAxios
            .mockRejectedValueOnce(err(undefined, code))
            .mockResolvedValueOnce({ data: { ok: true } });
          await expect(call('POST')).resolves.toEqual({ ok: true });
          expect(mockedAxios).toHaveBeenCalledTimes(2);
        },
      );

      it('handles a 429 on a POST as before: one more attempt at most', async () => {
        const limited = (retryAfter?: string) =>
          new AxiosError('limited', undefined, undefined, {}, {
            status: 429,
            data: {},
            headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
          } as any);
        mockedAxios.mockRejectedValue(limited());
        await expect(call('POST')).rejects.toBeInstanceOf(AxiosError);
        expect(mockedAxios).toHaveBeenCalledTimes(2);

        mockedAxios.mockReset();
        mockedAxios.mockRejectedValue(limited('60'));
        await expect(call('POST')).rejects.toBeInstanceOf(AxiosError);
        expect(mockedAxios).toHaveBeenCalledTimes(1);
      });

      it('retries a POST on a 503 that says when to come back', async () => {
        mockedAxios
          .mockRejectedValueOnce(
            new AxiosError('busy', undefined, undefined, {}, {
              status: 503,
              data: {},
              headers: { 'retry-after': '0' },
            } as any),
          )
          .mockResolvedValueOnce({ data: { ok: true } });
        await expect(call('POST')).resolves.toEqual({ ok: true });
        expect(mockedAxios).toHaveBeenCalledTimes(2);
      });
    });
  });

  /**
   * A connection-level failure used to surface to the model as the raw OpenSSL
   * dump, which reads like a credentials problem and tells nobody that trying
   * again is the right move.
   */
  describe('connection-error messages', () => {
    const err = (status?: number, code?: string) =>
      new AxiosError(
        'boom',
        code,
        undefined,
        {},
        status ? ({ status, data: {} } as any) : undefined,
      );

    it('restates a TLS handshake rejection in plain language', async () => {
      mockedAxios.mockRejectedValue(err(undefined, 'EPROTO'));

      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'GET', path: '/' },
          {},
        ),
      ).rejects.toThrow(
        /Could not reach the API after 4 attempts: the TLS handshake was rejected .* \(EPROTO\)/,
      );
    });

    it('keeps the original error as `cause` and carries the code', async () => {
      const original = err(undefined, 'ECONNRESET');
      mockedAxios.mockRejectedValue(original);

      const thrown = (await engine
        .execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'GET', path: '/' },
          {},
        )
        .catch((e: unknown) => e)) as Error & { code?: string };

      expect(thrown.cause).toBe(original);
      expect(thrown.code).toBe('ECONNRESET');
    });

    it('leaves an error that carries an HTTP status untouched', async () => {
      mockedAxios.mockRejectedValue(err(503));

      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'GET', path: '/' },
          {},
        ),
      ).rejects.toBeInstanceOf(AxiosError);
    });

    it.each([
      ['GET', 'aborted', /^The API started its answer \(HTTP 200\) but closed the connection before it was complete\. Try again/],
      ['POST', 'stream has been aborted', /closed the connection before it was complete\. The API may still have run this POST/],
    ])('restates a %s answer cut off mid-body (%s)', async (method, message, expected) => {
      const original = new AxiosError(message, 'ECONNRESET', undefined, {}, {
        status: 200,
        statusText: 'OK',
        data: undefined,
      } as any);
      mockedAxios.mockRejectedValue(original);

      const thrown = (await engine
        .execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method, path: '/' },
          {},
        )
        .catch((e: unknown) => e)) as Error & { code?: string };

      expect(thrown).not.toBeInstanceOf(AxiosError);
      expect(thrown.message).toMatch(expected);
      expect(thrown.cause).toBe(original);
      expect(thrown.code).toBe('ECONNRESET');
      expect(mockedAxios).toHaveBeenCalledTimes(1);
    });

    it('leaves an error status with the message "aborted" untouched', async () => {
      mockedAxios.mockRejectedValue(
        new AxiosError('aborted', 'ECONNRESET', undefined, {}, { status: 502, data: {} } as any),
      );

      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'POST', path: '/' },
          {},
        ),
      ).rejects.toBeInstanceOf(AxiosError);
    });

    it('leaves an unrecognised connection code untouched', async () => {
      mockedAxios.mockRejectedValue(err(undefined, 'ESOMETHINGELSE'));

      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          { method: 'GET', path: '/' },
          {},
        ),
      ).rejects.toBeInstanceOf(AxiosError);
    });
  });

  describe('form body encoding (nested objects / arrays)', () => {
    it('encodes a nested object form-urlencoded param with PHP bracket notation', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://example.bitrix24.com/rest/1/token', authType: 'NONE' },
        {
          method: 'POST',
          path: '/crm.deal.add',
          bodyEncoding: 'form-urlencoded',
          bodyMapping: { fields: '$fields' },
        },
        { fields: { TITLE: 'Budget', STAGE_ID: 'NEW' } },
      );

      const sent = mockedAxios.mock.calls[0][0] as unknown as {
        data: string;
        headers: Record<string, string>;
      };
      const decoded = decodeURIComponent(sent.data);
      expect(decoded).toContain('fields[TITLE]=Budget');
      expect(decoded).toContain('fields[STAGE_ID]=NEW');
      // Regression: a nested object must never collapse to "[object Object]".
      expect(sent.data).not.toContain('object+Object');
      expect(decoded).not.toContain('[object Object]');
      expect(sent.headers['Content-Type']).toBe(
        'application/x-www-form-urlencoded',
      );
    });

    it('keeps a Content-Type the connector configured, charset included', async () => {
      // URLSearchParams percent-encodes UTF-8, but the media type alone does
      // not say so: Destatis GENESIS decodes the body as latin-1 and answers
      // "success" with zero results unless the charset is declared.
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        {
          baseUrl: 'https://genesis.destatis.de/genesisWS/rest/2020',
          authType: 'NONE',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          },
        },
        {
          method: 'POST',
          path: '/find/find',
          bodyEncoding: 'form-urlencoded',
          bodyMapping: { term: '$term' },
        },
        { term: 'Bevölkerung' },
      );

      const sent = mockedAxios.mock.calls[0][0] as unknown as {
        data: string;
        headers: Record<string, string>;
      };
      expect(sent.headers['Content-Type']).toBe(
        'application/x-www-form-urlencoded; charset=UTF-8',
      );
      expect(sent.data).toContain('Bev%C3%B6lkerung');
    });

    it('matches a configured content-type case-insensitively', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        {
          baseUrl: 'https://api.example.com',
          authType: 'NONE',
          headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        },
        {
          method: 'POST',
          path: '/x',
          bodyEncoding: 'form-urlencoded',
          bodyMapping: { a: '$a' },
        },
        { a: '1' },
      );

      const sent = mockedAxios.mock.calls[0][0] as unknown as {
        headers: Record<string, string>;
      };
      // Header names are case-insensitive, so the default must not be added
      // alongside the configured one.
      expect(sent.headers['Content-Type']).toBeUndefined();
      expect(sent.headers['content-type']).toBe(
        'application/x-www-form-urlencoded; charset=UTF-8',
      );
    });

    it('encodes an array form-urlencoded param as indexed brackets', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://example.bitrix24.com/rest/1/token', authType: 'NONE' },
        {
          method: 'POST',
          path: '/crm.deal.list',
          bodyEncoding: 'form-urlencoded',
          bodyMapping: { select: '$select' },
        },
        { select: ['ID', 'TITLE'] },
      );

      const decoded = decodeURIComponent(
        (mockedAxios.mock.calls[0][0] as unknown as { data: string }).data,
      );
      expect(decoded).toContain('select[0]=ID');
      expect(decoded).toContain('select[1]=TITLE');
    });

    it('hoists a __spread object to top-level form params (no params[] wrapper)', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://example.bitrix24.com/rest/1/token', authType: 'NONE' },
        {
          method: 'POST',
          path: '/tasks.task.add',
          bodyEncoding: 'form-urlencoded',
          bodyMapping: { __spread: '$params' },
        },
        { params: { fields: { TITLE: 'Call', RESPONSIBLE_ID: 1 } } },
      );

      const decoded = decodeURIComponent(
        (mockedAxios.mock.calls[0][0] as unknown as { data: string }).data,
      );
      // Native arg names land at the body root, NOT under params[...].
      expect(decoded).toContain('fields[TITLE]=Call');
      expect(decoded).toContain('fields[RESPONSIBLE_ID]=1');
      expect(decoded).not.toContain('params[fields]');
      expect(decoded).not.toContain('__spread');
    });

    it('hoists a scalar __spread arg (e.g. taskId) to the top level', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://example.bitrix24.com/rest/1/token', authType: 'NONE' },
        {
          method: 'POST',
          path: '/tasks.task.get',
          bodyEncoding: 'form-urlencoded',
          bodyMapping: { __spread: '$params' },
        },
        { params: { taskId: 123 } },
      );

      const decoded = decodeURIComponent(
        (mockedAxios.mock.calls[0][0] as unknown as { data: string }).data,
      );
      expect(decoded).toContain('taskId=123');
      expect(decoded).not.toContain('params[taskId]');
    });

    it('omits __spread entirely when no params object is supplied', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://example.bitrix24.com/rest/1/token', authType: 'NONE' },
        {
          method: 'POST',
          path: '/profile',
          bodyEncoding: 'form-urlencoded',
          bodyMapping: { __spread: '$params' },
        },
        {},
      );

      const sent = (mockedAxios.mock.calls[0][0] as unknown as { data: string })
        .data;
      expect(sent).not.toContain('__spread');
    });
  });

  /**
   * Both of these were found by driving shipped adapters through the engine
   * rather than by reading them: each produced a request that axios accepted
   * and the upstream rejected, with an error naming a field the adapter never
   * mentioned. The shipped adapters are used here, not paraphrases of them.
   */
  describe('array-shaped mappings keep their shape', () => {
    it('sends a top-level array bodyMapping as an array', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      const bexio = require('../../adapters/ch/bexio.json') as {
        tools: Array<{ name: string; endpointMapping: Record<string, unknown> }>;
      };
      const tool = bexio.tools.find((t) => t.name === 'bexio_search_contacts')!;

      await engine.execute(
        {
          baseUrl: 'https://api.bexio.com',
          authType: 'BEARER_TOKEN',
          authConfig: { token: 'tok' },
        },
        tool.endpointMapping as never,
        { field: 'name_1', value: 'Muster', criteria: 'like' },
      );

      const body = (mockedAxios.mock.calls[0][0] as unknown as { data: unknown }).data;
      expect(Array.isArray(body)).toBe(true);
      expect(body).toEqual([
        { field: 'name_1', value: 'Muster', criteria: 'like' },
      ]);
    });

    it('sends OTTO price updates as the array the API documents', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      const otto = require('../../adapters/de/otto-market.json') as {
        tools: Array<{ name: string; endpointMapping: Record<string, unknown> }>;
      };
      const tool = otto.tools.find((t) => t.name === 'otto_market_update_price')!;

      await engine.execute(
        { baseUrl: 'https://api.otto.market', authType: 'NONE' },
        tool.endpointMapping as never,
        { sku: 'SKU-1', amount: '29.99', currency: 'EUR' },
      );

      const body = (mockedAxios.mock.calls[0][0] as unknown as { data: unknown }).data;
      expect(Array.isArray(body)).toBe(true);
      expect(body).toEqual([
        { sku: 'SKU-1', standardPrice: { amount: '29.99', currency: 'EUR' } },
      ]);
    });

    it('repeats an array query parameter instead of bracketing it', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      const checkmk = require('../../adapters/de/checkmk.json') as {
        tools: Array<{ name: string; endpointMapping: Record<string, unknown> }>;
      };
      const tool = checkmk.tools.find(
        (t) => t.name === 'checkmk_list_hosts',
      )!;

      await engine.execute(
        {
          baseUrl: 'https://cmk.test/check_mk/api/1.0',
          authType: 'API_KEY',
          authConfig: { headerName: 'Authorization', apiKey: 'Bearer u s' },
        },
        tool.endpointMapping as never,
        { hostnames: ['web01', 'db01'] },
      );

      const cfg = mockedAxios.mock.calls[0][0] as unknown as {
        params: Record<string, unknown>;
        paramsSerializer: unknown;
      };
      const query = cfg.paramsSerializer as unknown as (
        p: Record<string, unknown>,
      ) => string;
      const serialized = query(cfg.params);
      expect(serialized).toContain('hostnames=web01&hostnames=db01');
      expect(serialized).not.toContain('hostnames%5B%5D');
    });
  });

  /**
   * A DELETE used to drop its bodyMapping without a word: Coda's bulk delete
   * went out with no `rowIds` and Klaviyo's list removal with no `data`, so the
   * vendor saw a request without the ids the model had supplied (#890).
   */
  describe('DELETE with a body', () => {
    type Tool = { name: string; endpointMapping: Record<string, unknown> };
    const toolOf = (file: string, name: string): Tool =>
      (require(file) as { tools: Tool[] }).tools.find((t) => t.name === name)!;
    const sent = () =>
      mockedAxios.mock.calls[0][0] as unknown as {
        method: string;
        url: string;
        data?: unknown;
        headers: Record<string, string>;
      };

    it('sends the mapped body of a bulk delete (Coda rowIds)', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      const tool = toolOf('../../adapters/intl/coda.json', 'coda_delete_rows');

      await engine.execute(
        { baseUrl: 'https://coda.io/apis/v1', authType: 'NONE' },
        tool.endpointMapping as never,
        { docId: 'd1', tableId: 't1', rowIds: ['i-1', 'i-2'] },
      );

      expect(sent().method).toBe('DELETE');
      expect(sent().url).toBe('https://coda.io/apis/v1/docs/d1/tables/t1/rows');
      expect(sent().data).toEqual({ rowIds: ['i-1', 'i-2'] });
    });

    it('sends a JSON:API body with the content type the tool sets (Klaviyo)', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      const tool = toolOf(
        '../../adapters/intl/klaviyo.json',
        'klaviyo_remove_profiles_from_list',
      );
      const data = [{ type: 'profile', id: '01ABC' }];

      await engine.execute(
        { baseUrl: 'https://a.klaviyo.com/api', authType: 'NONE' },
        tool.endpointMapping as never,
        { listId: 'L1', data },
      );

      expect(sent().url).toBe(
        'https://a.klaviyo.com/api/lists/L1/relationships/profiles',
      );
      expect(sent().data).toEqual({ data });
      expect(sent().headers['Content-Type']).toBe('application/vnd.api+json');
    });

    it('sends a bodyTemplate on DELETE', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        {
          method: 'DELETE',
          path: '/items',
          bodyTemplate: '{"ids": ${ids}}',
        },
        { ids: [1, 2] },
      );
      expect(sent().data).toEqual({ ids: [1, 2] });
    });

    it('sends no body when every mapped field is unset', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        {
          method: 'DELETE',
          path: '/meetings/{id}',
          bodyMapping: { reason: '$reason' },
        },
        { id: 'm1' },
      );
      expect(sent()).not.toHaveProperty('data');
    });

    it('still sends no body on a DELETE without a mapping', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'DELETE', path: '/items/{id}' },
        { id: '7' },
      );
      expect(sent().url).toBe('https://api.example.com/items/7');
      expect(sent()).not.toHaveProperty('data');
    });

    it('never sends a body on GET', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        { method: 'GET', path: '/items', bodyMapping: { q: '$q' } },
        { q: 'x' },
      );
      expect(sent()).not.toHaveProperty('data');
    });
  });

  /**
   * The serializer is applied to EVERY request that carries query params, so
   * any difference from axios's own encoding silently rewrites 254 adapters'
   * URLs. An earlier version built the string with URLSearchParams, which
   * percent-encodes the colon — that alone re-spells every ISO 8601 filter
   * value in the catalogue, and 150 adapters send one.
   *
   * So compare against real axios over a real socket rather than against a
   * hand-copied list of escape exceptions.
   */
  /**
   * The point of HMAC auth is that the secret is never sent, so the only thing
   * that can be checked is whether the digest is the one the vendor will
   * recompute. Verify against a signature computed independently here, and
   * against the shipped Kaufland adapter's own template — not against the
   * engine's own output, which would pass whatever it produced.
   */
  describe('HMAC request signing', () => {
    const crypto = jest.requireActual('node:crypto') as typeof import('node:crypto');

    it('signs the canonical string the shipped Kaufland adapter declares', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      const kaufland = require('../../adapters/de/kaufland.json') as {
        connector: { authType: string; authConfig: Record<string, unknown> };
        tools: Array<{ name: string; endpointMapping: Record<string, unknown> }>;
      };
      const authConfig = JSON.parse(
        JSON.stringify(kaufland.connector.authConfig)
          .replace('{{KAUFLAND_SECRET_KEY}}', 'sh-secret')
          .replace('{{KAUFLAND_CLIENT_KEY}}', 'sh-client'),
      ) as Record<string, unknown>;
      const tool = kaufland.tools.find((t) => t.name === 'kaufland_list_warehouses')!;

      const before = Math.floor(Date.now() / 1000);
      await engine.execute(
        {
          baseUrl: 'https://sellerapi.kaufland.com/v2',
          authType: 'HMAC',
          authConfig,
        },
        tool.endpointMapping as never,
        {},
      );
      const after = Math.floor(Date.now() / 1000);

      const cfg = mockedAxios.mock.calls[0][0] as unknown as {
        headers: Record<string, string>;
        url: string;
      };
      const ts = cfg.headers['Shop-Timestamp'];
      expect(Number(ts)).toBeGreaterThanOrEqual(before);
      expect(Number(ts)).toBeLessThanOrEqual(after);
      expect(cfg.headers['Shop-Client-Key']).toBe('sh-client');

      // Recompute independently, from the vendor's documented string: the
      // four parts joined by newlines, nothing after the timestamp.
      const expected = crypto
        .createHmac('sha256', 'sh-secret')
        .update(`GET\n${cfg.url}\n\n${ts}`, 'utf8')
        .digest('hex');
      expect(cfg.headers['Shop-Signature']).toBe(expected);
      // The secret itself must appear nowhere on the wire.
      expect(JSON.stringify(cfg)).not.toContain('sh-secret');
    });

    it("reproduces the signature in Kaufland's documentation", async () => {
      // sellerapi.kaufland.com, "Signing requests": POST /v2/units/, empty
      // body, timestamp 1411055926 → da0b65f5…2e2a. A trailing newline after
      // the timestamp (the shipped template until Oct 2026) gives a different
      // digest, and Kaufland answers 401 "Request signature is corrupted".
      mockedAxios.mockResolvedValue({ data: {} });
      const kaufland = require('../../adapters/de/kaufland.json') as {
        connector: { authConfig: Record<string, unknown> };
      };
      const authConfig = JSON.parse(
        JSON.stringify(kaufland.connector.authConfig)
          .replace(
            '{{KAUFLAND_SECRET_KEY}}',
            'a7d0cb1da1ddbc86c96ee5fedd341b7d8ebfbb2f5c83cfe0909f4e57f05dd403',
          )
          .replace('{{KAUFLAND_CLIENT_KEY}}', 'client'),
      ) as Record<string, unknown>;
      const now = jest.spyOn(Date, 'now').mockReturnValue(1411055926 * 1000);
      try {
        await engine.execute(
          { baseUrl: 'https://sellerapi.kaufland.com/v2', authType: 'HMAC', authConfig },
          { method: 'POST', path: '/units/' } as never,
          {},
        );
      } finally {
        now.mockRestore();
      }
      const cfg = mockedAxios.mock.calls[0][0] as unknown as {
        headers: Record<string, string>;
      };
      expect(cfg.headers['Shop-Timestamp']).toBe('1411055926');
      expect(cfg.headers['Shop-Signature']).toBe(
        'da0b65f51c0716c1d3fa658b7eaf710583630a762a98c9af8e9b392bd9df2e2a',
      );
    });

    it('signs the full URL with the query string it sends', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(
        {
          baseUrl: 'https://sellerapi.kaufland.com/v2',
          authType: 'HMAC',
          authConfig: {
            signature: {
              secret: 's',
              template: '${method}\\n${url}\\n${body}\\n${timestamp}',
              headerName: 'Shop-Signature',
              timestampHeader: 'Shop-Timestamp',
            },
          },
        },
        {
          method: 'GET',
          path: '/orders',
          queryParams: { storefront: '$storefront', limit: '$limit' },
        } as never,
        { storefront: 'de', limit: 1 },
      );
      const cfg = mockedAxios.mock.calls[0][0] as unknown as {
        headers: Record<string, string>;
      };
      // The URL real axios builds from this config, i.e. what goes on the wire.
      const realAxios = (jest.requireActual('axios') as { default: typeof axios }).default;
      const sentUrl = realAxios.getUri(cfg as never);
      expect(sentUrl).toBe('https://sellerapi.kaufland.com/v2/orders?storefront=de&limit=1');
      const expected = crypto
        .createHmac('sha256', 's')
        .update(`GET\n${sentUrl}\n\n${cfg.headers['Shop-Timestamp']}`, 'utf8')
        .digest('hex');
      expect(cfg.headers['Shop-Signature']).toBe(expected);
    });

    it('signs the body exactly as it is sent', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      const body = { sku: 'A-1', qty: 3 };
      await engine.execute(
        {
          baseUrl: 'https://api.test',
          authType: 'HMAC',
          authConfig: {
            signature: {
              secret: 's3cret',
              template: '${method}\n${path}\n${body}\n${timestamp}\n',
              headerName: 'X-Sig',
              timestampHeader: 'X-Ts',
            },
          },
        },
        { method: 'POST', path: '/units', bodyMapping: { sku: '$sku', qty: '$qty' } } as never,
        body,
      );
      const cfg = mockedAxios.mock.calls[0][0] as unknown as {
        headers: Record<string, string>;
        data: unknown;
      };
      const sent = JSON.stringify(cfg.data);
      const expected = crypto
        .createHmac('sha256', 's3cret')
        .update(`POST\n/units\n${sent}\n${cfg.headers['X-Ts']}\n`, 'utf8')
        .digest('hex');
      expect(cfg.headers['X-Sig']).toBe(expected);
    });

    it('supports base64 and sha512, and leaves other auth types alone', async () => {
      mockedAxios.mockResolvedValue({ data: {} });
      await engine.execute(
        {
          baseUrl: 'https://api.test',
          authType: 'HMAC',
          authConfig: {
            signature: {
              secret: 'k',
              algorithm: 'sha512',
              encoding: 'base64',
              template: '${method}',
              headerName: 'X-Sig',
            },
          },
        },
        { method: 'GET', path: '/x' } as never,
        {},
      );
      const cfg = mockedAxios.mock.calls[0][0] as unknown as {
        headers: Record<string, string>;
      };
      expect(cfg.headers['X-Sig']).toBe(
        crypto.createHmac('sha512', 'k').update('GET', 'utf8').digest('base64'),
      );

      mockedAxios.mockClear();
      await engine.execute(
        {
          baseUrl: 'https://api.test',
          authType: 'BEARER_TOKEN',
          authConfig: { token: 't', signature: { secret: 'k', headerName: 'X-Sig' } },
        },
        { method: 'GET', path: '/x' } as never,
        {},
      );
      const plain = mockedAxios.mock.calls[0][0] as unknown as {
        headers: Record<string, string>;
      };
      expect(plain.headers['X-Sig']).toBeUndefined();
    });
  });

  describe('serializeRepeatedParams matches axios on scalars', () => {
    const scalarCases: Array<[string, Record<string, unknown>]> = [
      ['a space', { q: 'Muster GmbH' }],
      ['an ISO timestamp', { date: '2026-09-17T00:00:00Z' }],
      ['an eBay filter', { filter: 'creationdate:[2026-09-01T00:00:00.000Z..]' }],
      ['an OData filter', { $filter: "InvoiceDate ge datetime'2026-01-01'" }],
      ['base64', { b64: 'aGVsbG8+d29ybGQ/eA==' }],
      ['reserved characters', { sym: 'a+b&c=d' }],
      ['unreserved punctuation', { punct: 'a~b', star: 'x*y', comma: 'a,b' }],
      ['non-ASCII and falsy values', { umlaut: 'Bevölkerung', zero: 0, bool: true }],
      ['a FIQL query', { query: 'status==firstLine;caller.branch.name==Berlin' }],
    ];

    let server: import('node:http').Server;
    let seen: string[] = [];
    let port = 0;

    beforeAll(async () => {
      const http = jest.requireActual('node:http') as typeof import('node:http');
      server = http.createServer((req, res) => {
        seen.push(req.url ?? '');
        res.end('{}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as { port: number }).port;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it.each(scalarCases)('encodes %s the way axios does', async (_label, params) => {
      const realAxios = jest.requireActual('axios').default as (
        cfg: unknown,
      ) => Promise<unknown>;
      seen = [];
      await realAxios({
        method: 'GET',
        url: `http://127.0.0.1:${port}/x`,
        params,
      });
      expect(seen).toHaveLength(1);
      expect(`/x?${serializeRepeatedParams(params)}`).toBe(seen[0]);
    });

    it('writes objects in the bracket form, as axios does', async () => {
      const realAxios = jest.requireActual('axios').default as (
        cfg: unknown,
      ) => Promise<unknown>;
      const params = {
        page: { number: 2, size: 25 },
        filter: [
          { key: 'status', op: 'in', value: ['released', 'sent'] },
          { key: 'documentDate', op: 'greaterThanOrEquals', value: '2026-01-01' },
        ],
      };
      seen = [];
      await realAxios({ method: 'GET', url: `http://127.0.0.1:${port}/x`, params });
      expect(`/x?${serializeRepeatedParams(params)}`).toBe(seen[0]);
    });
  });

  describe('serializeRepeatedParams', () => {
    it('repeats array members and leaves scalars alone', () => {
      expect(
        serializeRepeatedParams({ a: ['x', 'y'], b: 1, c: 'z' }),
      ).toBe('a=x&a=y&b=1&c=z');
    });

    it('drops null and undefined rather than stringifying them', () => {
      expect(
        serializeRepeatedParams({ a: undefined, b: null, c: ['k', null], d: 0 }),
      ).toBe('c=k&d=0');
    });

    it('indexes objects inside a list (deepObject filters)', () => {
      const query = serializeRepeatedParams({
        filter: [{ key: 'status', op: 'equals', value: 'released' }],
        page: { number: 1, size: 10 },
        sort: 'id',
      });
      expect(decodeURIComponent(query)).toBe(
        'filter[0][key]=status&filter[0][op]=equals&filter[0][value]=released' +
          '&page[number]=1&page[size]=10&sort=id',
      );
      expect(query).not.toContain('[object Object]');
    });

    it('indexes a list nested in an object and skips empty members', () => {
      const query = serializeRepeatedParams({
        filter: [{ key: 'id', op: 'in', value: ['1', '2'] }, { key: 'x', op: 'isNull', value: null }],
        ids: ['a', 'b'],
      });
      expect(decodeURIComponent(query)).toBe(
        'filter[0][key]=id&filter[0][op]=in&filter[0][value][0]=1&filter[0][value][1]=2' +
          '&filter[1][key]=x&filter[1][op]=isNull&ids=a&ids=b',
      );
    });
  });

  describe('baseUrl / path joining', () => {
    it('joins a trailing-slash baseUrl and leading-slash path with one slash', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://api.na1.insightly.com/v3.1/', authType: 'NONE' },
        { method: 'GET', path: '/Users/me' },
        {},
      );

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://api.na1.insightly.com/v3.1/Users/me',
        }),
      );
    });

    it('inserts a slash when neither baseUrl nor path provides one', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        { baseUrl: 'https://api.example.com/v1', authType: 'NONE' },
        { method: 'GET', path: 'users' },
        {},
      );

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://api.example.com/v1/users' }),
      );
    });
  });

  describe('OAuth2 token header injection', () => {
    const oauthConfig = (extra: Record<string, unknown> = {}) => ({
      baseUrl: 'https://api.example.com',
      authType: 'OAUTH2',
      authConfig: {
        clientId: 'cid',
        clientSecret: 'sec',
        refreshToken: 'rt',
        tokenUrl: 'https://auth.example.com/token',
        ...extra,
      },
    });

    it('defaults to Authorization: Bearer <token>', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(oauthConfig(), { method: 'GET', path: '/x' }, {});

      const sent = mockedAxios.mock.calls[0][0] as any;
      expect(sent.headers.Authorization).toBe('Bearer oauth2-access-token');
    });

    it('honours tokenPrefix on the Authorization header', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        oauthConfig({ tokenPrefix: 'Zoho-oauthtoken' }),
        { method: 'GET', path: '/x' },
        {},
      );

      const sent = mockedAxios.mock.calls[0][0] as any;
      expect(sent.headers.Authorization).toBe('Zoho-oauthtoken oauth2-access-token');
    });

    it('sends the raw token in a custom headerName (Amazon SP-API style)', async () => {
      mockedAxios.mockResolvedValue({ data: {} });

      await engine.execute(
        oauthConfig({ headerName: 'x-amz-access-token' }),
        { method: 'GET', path: '/orders/v0/orders' },
        {},
      );

      const sent = mockedAxios.mock.calls[0][0] as any;
      expect(sent.headers['x-amz-access-token']).toBe('oauth2-access-token');
      expect(sent.headers.Authorization).toBeUndefined();
    });

    it('re-injects the refreshed token into the custom header on 401 retry', async () => {
      const err = new AxiosError('Unauthorized');
      (err as any).response = { status: 401, data: {} };
      mockedAxios.mockRejectedValueOnce(err).mockResolvedValueOnce({ data: { ok: true } });

      const result = await engine.execute(
        oauthConfig({ headerName: 'x-amz-access-token' }),
        { method: 'GET', path: '/orders/v0/orders' },
        {},
      );

      expect(result).toEqual({ ok: true });
      const retried = mockedAxios.mock.calls[1][0] as any;
      expect(retried.headers['x-amz-access-token']).toBe('new-access-token');
      expect(retried.headers.Authorization).toBeUndefined();
    });

    it("reports the token endpoint's answer, not the API's bare 401, when the renewal fails", async () => {
      const err = new AxiosError('Unauthorized');
      (err as any).response = { status: 401, data: {} };
      mockedAxios.mockRejectedValueOnce(err);
      mockOAuth2TokenService.renewAfterRejection.mockResolvedValueOnce(null);
      const refused = Object.assign(
        new Error('OAuth2: the API refused the access token (401) and it could not be renewed'),
        { status: 401 },
      );
      mockOAuth2TokenService.renewalFailedError.mockReturnValueOnce(refused);

      await expect(
        engine.execute(
          { ...oauthConfig(), connectorId: 'conn-1' },
          { method: 'GET', path: '/x' },
          {},
        ),
      ).rejects.toBe(refused);
      expect(mockOAuth2TokenService.renewAfterRejection).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: 'rt' }),
        'conn-1',
        expect.any(Number),
      );
      expect(mockedAxios).toHaveBeenCalledTimes(1);
    });

    it('gets a new token after a 401 on the password grant, which has no refresh token (Datto RMM)', async () => {
      const err = new AxiosError('Unauthorized');
      (err as any).response = { status: 401, data: {} };
      mockedAxios.mockRejectedValueOnce(err).mockResolvedValueOnce({ data: { ok: true } });

      const result = await engine.execute(
        {
          ...oauthConfig({
            grant: 'password',
            refreshToken: undefined,
            username: 'api-key',
            password: 'api-secret',
          }),
          connectorId: 'conn-datto',
        },
        { method: 'GET', path: '/api/v2/account' },
        {},
      );

      expect(result).toEqual({ ok: true });
      expect(mockOAuth2TokenService.renewAfterRejection).toHaveBeenCalledWith(
        expect.objectContaining({ grant: 'password' }),
        'conn-datto',
        expect.any(Number),
      );
      const retried = mockedAxios.mock.calls[1][0] as any;
      expect(retried.headers.Authorization).toBe('Bearer new-access-token');
    });
  });

  describe('form-data file upload (__file)', () => {
    function fetchResult(opts: {
      body: Buffer;
      headers?: Record<string, string>;
      finalUrl: string;
    }) {
      return {
        status: 200,
        headers: opts.headers ?? { 'content-type': 'image/jpeg' },
        body: opts.body,
        finalUrl: opts.finalUrl,
      };
    }

    it('fetches the __file URL via fetchOutbound and attaches it as a real multipart part, with no connector credentials on the download', async () => {
      const bytes = Buffer.from('fake-image-bytes');
      mockedFetchOutbound.mockResolvedValueOnce(
        fetchResult({
          body: bytes,
          finalUrl: 'https://cdn.example.com/photos/mug-123.jpg',
        }),
      );
      mockedAxios.mockResolvedValueOnce({ data: { ok: true } });
      const appendSpy = jest.spyOn(FormData.prototype, 'append');

      const result = await engine.execute(
        {
          baseUrl: 'https://openapi.etsy.com',
          authType: 'BEARER_TOKEN',
          authConfig: { token: 'etsy-token' },
        },
        {
          method: 'POST',
          path: '/v3/application/shops/1/listings/2/images',
          bodyEncoding: 'form-data',
          bodyMapping: { image: { __file: '$image' } },
        },
        { image: 'https://cdn.example.com/photos/mug-123.jpg' },
      );

      expect(result).toEqual({ ok: true });

      // Called with only maxBytes/timeoutMs — no connector headers, auth or
      // proxy config reach the download at all.
      expect(mockedFetchOutbound).toHaveBeenCalledWith(
        'https://cdn.example.com/photos/mug-123.jpg',
        { maxBytes: 10 * 1024 * 1024, timeoutMs: 30000 },
      );

      // The real Etsy request still carries its own auth and the file part.
      const mainCall = mockedAxios.mock.calls[0][0] as any;
      expect(mainCall.headers.Authorization).toBe('Bearer etsy-token');
      expect(appendSpy).toHaveBeenCalledWith(
        'image',
        expect.any(Buffer),
        expect.objectContaining({
          filename: 'mug-123.jpg',
          contentType: 'image/jpeg',
        }),
      );

      appendSpy.mockRestore();
    });

    it('reads an amcp-file reference from the uploads store for the connector workspace, without downloading anything', async () => {
      const fileUploads = {
        resolveForEngine: jest.fn().mockResolvedValue({
          buffer: Buffer.from('zip-bytes'),
          filename: 'planner pages.zip',
          contentType: 'application/zip',
        }),
      };
      const withUploads = new RestEngine(
        mockOAuth2TokenService,
        mockLoginTokenService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        fileUploads as any,
      );
      mockedAxios.mockResolvedValueOnce({ data: { listing_file_id: 9 } });
      const appendSpy = jest.spyOn(FormData.prototype, 'append');

      const result = await withUploads.execute(
        { baseUrl: 'https://openapi.etsy.com', authType: 'NONE', organizationId: 'org-1' },
        {
          method: 'POST',
          path: '/v3/application/shops/1/listings/2/files',
          bodyEncoding: 'form-data',
          bodyMapping: { file: { __file: '$file_url' }, name: '$name' },
        },
        { file_url: ' amcp-file:0123456789abcdef01234567 ', name: 'Planner' },
      );

      expect(result).toEqual({ listing_file_id: 9 });
      expect(fileUploads.resolveForEngine).toHaveBeenCalledWith('amcp-file:0123456789abcdef01234567', 'org-1');
      expect(mockedFetchOutbound).not.toHaveBeenCalled();
      expect(appendSpy).toHaveBeenCalledWith(
        'file',
        expect.any(Buffer),
        expect.objectContaining({ filename: 'planner_pages.zip', contentType: 'application/zip' }),
      );
      appendSpy.mockRestore();
    });

    it('refuses an amcp-file reference when the uploads store is not available', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'https://openapi.etsy.com', authType: 'NONE', organizationId: 'org-1' },
          {
            method: 'POST',
            path: '/v3/application/shops/1/listings/2/files',
            bodyEncoding: 'form-data',
            bodyMapping: { file: { __file: '$file_url' } },
          },
          { file_url: 'amcp-file:0123456789abcdef01234567' },
        ),
      ).rejects.toThrow(/not available on this server/);
      expect(mockedFetchOutbound).not.toHaveBeenCalled();
    });

    it('names the part after the redirected finalUrl, not the original short link', async () => {
      mockedFetchOutbound.mockResolvedValueOnce(
        fetchResult({
          body: Buffer.from('pdf-bytes'),
          headers: { 'content-type': 'application/pdf' },
          finalUrl: 'https://cdn.example.com/files/report.pdf',
        }),
      );
      mockedAxios.mockResolvedValueOnce({ data: { ok: true } });
      const appendSpy = jest.spyOn(FormData.prototype, 'append');

      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        {
          method: 'POST',
          path: '/upload',
          bodyEncoding: 'form-data',
          bodyMapping: { doc: { __file: '$doc' } },
        },
        { doc: 'https://short.ly/abc123' },
      );

      expect(appendSpy).toHaveBeenCalledWith(
        'doc',
        expect.any(Buffer),
        expect.objectContaining({ filename: 'report.pdf' }),
      );

      appendSpy.mockRestore();
    });

    it('propagates a too-large failure from fetchOutbound without sending the real request', async () => {
      mockedFetchOutbound.mockRejectedValueOnce(
        new OutboundFetchError(
          'https://cdn.example.com/big.jpg is larger than 10 MB.',
          'too_large',
        ),
      );

      await expect(
        engine.execute(
          { baseUrl: 'https://openapi.etsy.com', authType: 'NONE' },
          {
            method: 'POST',
            path: '/images',
            bodyEncoding: 'form-data',
            bodyMapping: { image: { __file: '$image' } },
          },
          { image: 'https://cdn.example.com/big.jpg' },
        ),
      ).rejects.toThrow(/is larger than 10 MB/);

      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('propagates a non-2xx failure from fetchOutbound without sending the real request', async () => {
      mockedFetchOutbound.mockRejectedValueOnce(
        new OutboundFetchError(
          'https://cdn.example.com/missing.jpg answered HTTP 404.',
          'status',
          404,
        ),
      );

      await expect(
        engine.execute(
          { baseUrl: 'https://openapi.etsy.com', authType: 'NONE' },
          {
            method: 'POST',
            path: '/images',
            bodyEncoding: 'form-data',
            bodyMapping: { image: { __file: '$image' } },
          },
          { image: 'https://cdn.example.com/missing.jpg' },
        ),
      ).rejects.toThrow(/HTTP 404/);

      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('propagates a blocked-host failure from fetchOutbound without sending the real request', async () => {
      mockedFetchOutbound.mockRejectedValueOnce(
        new SsrfBlockedError(
          "SSRF guard: address '127.0.0.1' is not a public IP",
        ),
      );

      await expect(
        engine.execute(
          { baseUrl: 'https://openapi.etsy.com', authType: 'NONE' },
          {
            method: 'POST',
            path: '/images',
            bodyEncoding: 'form-data',
            bodyMapping: { image: { __file: '$image' } },
          },
          { image: 'http://127.0.0.1/secret.jpg' },
        ),
      ).rejects.toThrow(/SSRF guard/);

      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('refuses a __file marker that arrives in the call arguments instead of the tool config', async () => {
      // `meta: "$meta"` passes the caller's object through as-is; a model must
      // not be able to turn an ordinary form field into a server-side download.
      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          {
            method: 'POST',
            path: '/x',
            bodyEncoding: 'form-data',
            bodyMapping: { meta: '$meta' },
          },
          { meta: { __file: 'https://attacker.example/payload.bin' } },
        ),
      ).rejects.toThrow(/Files can only be fetched for fields the tool itself declares/);

      // Same through __spread, where the caller chooses the keys.
      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          {
            method: 'POST',
            path: '/x',
            bodyEncoding: 'form-data',
            bodyMapping: { __spread: '$params' },
          },
          { params: { image: { __file: 'https://attacker.example/payload.bin' } } },
        ),
      ).rejects.toThrow(/Files can only be fetched/);

      expect(mockedFetchOutbound).not.toHaveBeenCalled();
      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('leaves out an optional file part the caller did not pass', async () => {
      mockedAxios.mockResolvedValueOnce({ data: { ok: true } });
      const appendSpy = jest.spyOn(FormData.prototype, 'append');

      await engine.execute(
        { baseUrl: 'https://api.example.com', authType: 'NONE' },
        {
          method: 'POST',
          path: '/x',
          bodyEncoding: 'form-data',
          bodyMapping: { title: '$title', image: { __file: '$image' } },
        },
        { title: 'Mug' },
      );

      expect(mockedFetchOutbound).not.toHaveBeenCalled();
      expect(appendSpy.mock.calls.map((c) => c[0])).toEqual(['title']);
      appendSpy.mockRestore();
    });

    it('rejects a __file marker when encoding is form-urlencoded (it cannot carry a file)', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'https://api.example.com', authType: 'NONE' },
          {
            method: 'POST',
            path: '/x',
            bodyEncoding: 'form-urlencoded',
            bodyMapping: { image: { __file: '$image' } },
          },
          { image: 'https://cdn.example.com/photo.jpg' },
        ),
      ).rejects.toThrow(/form-urlencoded cannot carry a file/);

      expect(mockedFetchOutbound).not.toHaveBeenCalled();
      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it('rebuilds the multipart body with the same file on a 401 retry, fetching the file only once', async () => {
      const bytes = Buffer.from('fake-image-bytes');
      const err = new AxiosError('Unauthorized');
      (err as any).response = { status: 401, data: {} };

      mockedFetchOutbound.mockResolvedValueOnce(
        fetchResult({
          body: bytes,
          finalUrl: 'https://cdn.example.com/photos/mug-123.jpg',
        }),
      );
      mockedAxios
        .mockRejectedValueOnce(err) // first attempt on Etsy -> 401
        .mockResolvedValueOnce({ data: { ok: true } }); // retry succeeds

      const result = await engine.execute(
        {
          baseUrl: 'https://openapi.etsy.com',
          authType: 'OAUTH2',
          authConfig: {
            refreshToken: 'rt',
            tokenUrl: 'https://openapi.etsy.com/token',
          },
        },
        {
          method: 'POST',
          path: '/images',
          bodyEncoding: 'form-data',
          bodyMapping: { image: { __file: '$image' } },
        },
        { image: 'https://cdn.example.com/photos/mug-123.jpg' },
      );

      expect(result).toEqual({ ok: true });
      // The file itself was only fetched once, even though the main request
      // (first attempt + retry) went out twice.
      expect(mockedFetchOutbound).toHaveBeenCalledTimes(1);
      expect(mockedAxios).toHaveBeenCalledTimes(2);

      const retryCall = mockedAxios.mock.calls[1][0] as any;
      expect(retryCall.data).toBeInstanceOf(FormData);
      expect(retryCall.headers.Authorization).toBe('Bearer new-access-token');
    });
  });
});

describe('RestEngine — bodyTemplate that will not parse', () => {
  /**
   * A customer built a write tool on top of their Etsy connector and got
   * `bodyTemplate produced invalid JSON after interpolation: Expected property
   * name or '}' in JSON at position 38`. Position 38 of what? Not of anything
   * they can see: the rendered body is never shown, and it must not be, because
   * connector env vars are interpolated into the template before the parameters
   * are and the result can hold a credential. They debugged it by trial and
   * error and had it working eleven minutes later.
   *
   * Naming the placeholders that had nothing to substitute costs nothing and
   * points straight at the fix.
   */
  let engine: RestEngine;

  beforeEach(() => {
    engine = new RestEngine({} as any, {} as any);
  });

  const call = (bodyTemplate: string, params: Record<string, unknown>) =>
    engine.execute(
      { baseUrl: 'https://api.example.com', authType: 'NONE' } as any,
      { method: 'POST', path: '/x', bodyTemplate } as any,
      params,
    );

  it('names the placeholder nobody filled in', async () => {
    // A quoted placeholder renders as "" when absent, which is valid JSON, so
    // to break the parse the template has to reference a missing key where a
    // bare value is expected AND produce something unparseable around it.
    await expect(
      call('{"a": ${given}, "b": ${forgotten}x}', { given: 1 }),
    ).rejects.toThrow(/No value was supplied for `\$\{forgotten\}`/);
  });

  it('lists every missing placeholder, not just the first', async () => {
    await expect(
      call('{"a": ${one} ${two}x}', {}),
    ).rejects.toThrow(/`\$\{one\}`, `\$\{two\}`/);
  });

  it('says nothing extra when the template is simply malformed', async () => {
    const err: any = await call('{"a": ${given},,}', { given: 1 }).catch((e) => e);
    expect(err.message).toMatch(/produced invalid JSON after interpolation/);
    expect(err.message).not.toMatch(/No value was supplied/);
  });

  it('names a connector setting that has no value', async () => {
    const err: any = await call('{"args":["db",{{ODOO_UID}},"${model}"]}', { model: 'res.partner' }).catch((e) => e);
    expect(err.message).toMatch(/The connector setting `ODOO_UID` has no value/);
    expect(err.message).not.toMatch(/No value was supplied/);
  });

  it('never repeats a rendered value, which may be a credential', async () => {
    const err: any = await call('{"t": "${token}",,}', {
      token: 'super-secret',
    }).catch((e) => e);
    expect(err.message).not.toMatch(/super-secret/);
  });

  it('never quotes the start of the body, where an unquoted value can sit', async () => {
    // Connector env vars are written into the template before the call, so
    // the template the engine renders can start with a raw credential. V8
    // says `Unexpected token 's', "sk_live_ab"... is not valid JSON`.
    const err: any = await call('sk_live_abcdef {"a": ${given}}', { given: 1 }).catch((e) => e);
    expect(err.message).toMatch(/produced invalid JSON after interpolation \(it is not valid JSON\)/);
    expect(err.message).not.toMatch(/sk_live/);
  });

  it('points an XML template without bodyEncoding "xml" at the setting', async () => {
    const err: any = await call('<?xml version="1.0"?><order><id>${id}</id></order>', {
      id: 'A-1',
    }).catch((e) => e);
    expect(err.message).toMatch(/produced invalid JSON after interpolation/);
    expect(err.message).toMatch(/looks like XML: set the tool's bodyEncoding to "xml"/);
    expect(err.message).not.toMatch(/A-1/);
  });

  it('does not suggest XML for a malformed JSON template', async () => {
    const err: any = await call('{"a": ${given},,}', { given: 1 }).catch((e) => e);
    expect(err.message).not.toMatch(/looks like XML/);
  });
});

describe('parseRetryAfterMs', () => {
  it('reads delay-seconds', () => {
    expect(parseRetryAfterMs('2')).toBe(2000);
    expect(parseRetryAfterMs(['5'])).toBe(5000);
  });
  it('reads an HTTP date relative to now', () => {
    const now = Date.parse('Sat, 03 Oct 2026 10:00:00 GMT');
    expect(parseRetryAfterMs('Sat, 03 Oct 2026 10:00:02 GMT', now)).toBe(2000);
    expect(parseRetryAfterMs('Sat, 03 Oct 2026 09:00:00 GMT', now)).toBe(0);
  });
  it('returns null for missing or unreadable values', () => {
    expect(parseRetryAfterMs(undefined)).toBeNull();
    expect(parseRetryAfterMs('')).toBeNull();
    expect(parseRetryAfterMs('soon')).toBeNull();
  });
});

describe('isExhaustedQuotaBody', () => {
  it('spots daily and monthly quotas in strings, buffers and objects', () => {
    expect(isExhaustedQuotaBody({ error: 'Exceeded daily rate limit' })).toBe(true);
    expect(isExhaustedQuotaBody(Buffer.from('Daily limit reached'))).toBe(true);
    expect(isExhaustedQuotaBody('You have run out of API credits for the month')).toBe(true);
    expect(isExhaustedQuotaBody({ message: 'Monthly quota exceeded' })).toBe(true);
  });

  it('leaves short-window limits and unrelated bodies alone', () => {
    expect(isExhaustedQuotaBody('Daily limit reached, 10 requests per second')).toBe(false);
    expect(isExhaustedQuotaBody({ message: 'Too Many Requests' })).toBe(false);
    expect(isExhaustedQuotaBody(undefined)).toBe(false);
    expect(isExhaustedQuotaBody(42)).toBe(false);
  });
});
