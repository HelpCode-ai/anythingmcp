import axios from 'axios';
import { encrypt } from '../common/crypto/encryption.util';
import { startConnectorAuthorization } from './connector-authorization';
import { McpOAuthService } from './mcp-oauth.service';
import { resolveRestAuthorizeSettings } from './oauth-authorize-settings';

jest.mock('axios');
// assertSafeOutboundUrl performs DNS/SSRF checks — stub it out for unit tests.
jest.mock('../common/ssrf.util', () => ({
  ...jest.requireActual('../common/ssrf.util'),
  assertSafeOutboundUrl: jest.fn().mockResolvedValue(undefined),
}));

const mockedAxios = axios as jest.Mocked<typeof axios>;
const KEY = 'a'.repeat(48);
const CALLBACK = 'https://cloud.anythingmcp.com/api/mcp-oauth/callback';
const PAR = 'https://provider.example/oauth2/par';
const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:6esc_11ACC5bwc014ltc14eY22c';

/**
 * Pushed authorization requests (RFC 9126): the authorization parameters go
 * to the provider in a back-channel POST, and the browser carries only
 * `client_id` and the returned `request_uri`.
 */
describe('startConnectorAuthorization with a PAR endpoint', () => {
  let service: McpOAuthService;

  beforeEach(() => {
    service = new McpOAuthService();
    mockedAxios.post.mockReset();
    mockedAxios.post.mockResolvedValue({
      status: 201,
      data: { request_uri: REQUEST_URI, expires_in: 60 },
    } as any);
  });

  const deps = () => ({
    connectorsService: { updateAuthConfigMerge: jest.fn() },
    mcpOAuthService: service,
    logger: { log: jest.fn() },
    encryptionKey: KEY,
    callbackUrl: CALLBACK,
  });

  const row = (authConfig: Record<string, unknown>, envVars: Record<string, string> = {}) => ({
    id: 'c1',
    type: 'REST' as const,
    baseUrl: 'https://api.example.com',
    authConfig: encrypt(JSON.stringify(authConfig), KEY),
    envVars,
    config: {},
    headers: null,
  });

  const base = {
    clientId: 'cid',
    clientSecret: 'sec',
    authorizationUrl: 'https://provider.example/authorize',
    tokenUrl: 'https://provider.example/token',
    scopes: 'openid patient/*.read',
    parUrl: PAR,
  };

  const pushed = () => {
    const [url, body, options] = mockedAxios.post.mock.calls[0];
    return {
      url,
      body: new URLSearchParams(String(body)),
      headers: (options as any).headers as Record<string, string>,
    };
  };

  it('pushes the authorization request and sends the browser with request_uri only', async () => {
    const started = await startConnectorAuthorization(deps(), row(base) as any, { userId: 'u1' });
    if ('error' in started) throw new Error(started.error);

    const { url, body, headers } = pushed();
    expect(url).toBe(PAR);
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(body.get('response_type')).toBe('code');
    expect(body.get('client_id')).toBe('cid');
    // client_secret_post by default, like the code exchange.
    expect(body.get('client_secret')).toBe('sec');
    expect(body.get('redirect_uri')).toBe(CALLBACK);
    expect(body.get('state')).toBe(started.state);
    expect(body.get('scope')).toBe('openid patient/*.read');
    expect(body.get('code_challenge_method')).toBe('S256');
    expect(body.get('code_challenge')).toBeTruthy();

    const authUrl = new URL(started.authorizationUrl);
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe('https://provider.example/authorize');
    expect([...authUrl.searchParams.keys()].sort()).toEqual(['client_id', 'request_uri']);
    expect(authUrl.searchParams.get('client_id')).toBe('cid');
    expect(authUrl.searchParams.get('request_uri')).toBe(REQUEST_URI);

    // The pushed challenge belongs to the stored verifier, so the code
    // exchange after the callback still proves it.
    const flow = (await service.getPendingFlow(started.state))!.flow;
    expect(service.generateCodeChallenge(flow.codeVerifier!)).toBe(body.get('code_challenge'));
  });

  it('authenticates with HTTP Basic when the connector uses client_secret_basic, keeping client_id', async () => {
    await startConnectorAuthorization(
      deps(),
      row({ ...base, tokenAuthMethod: 'client_secret_basic' }) as any,
      { userId: 'u1' },
    );
    const { body, headers } = pushed();
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('cid:sec').toString('base64')}`);
    expect(body.get('client_secret')).toBeNull();
    // RFC 9126 §2.1: client_id is an authorization request parameter.
    expect(body.get('client_id')).toBe('cid');
  });

  it('pushes no PKCE challenge when the connector turned PKCE off', async () => {
    await startConnectorAuthorization(deps(), row({ ...base, pkce: false }) as any, { userId: 'u1' });
    const { body } = pushed();
    expect(body.get('code_challenge')).toBeNull();
    expect(body.get('code_challenge_method')).toBeNull();
  });

  it("returns the provider's reason when the PAR endpoint refuses", async () => {
    mockedAxios.post.mockRejectedValueOnce({
      response: {
        status: 400,
        data: { error: 'invalid_redirect_uri', error_description: 'redirect_uri is not registered' },
      },
    });
    const d = deps();
    const started = await startConnectorAuthorization(d, row(base) as any, { userId: 'u1' });
    expect(started).toEqual({
      error:
        'Pushed authorization request failed: HTTP 400: invalid_redirect_uri: redirect_uri is not registered',
    });
    expect(d.logger.log).toHaveBeenCalled();
  });

  it('refuses an answer without request_uri', async () => {
    mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { expires_in: 60 } } as any);
    const started = await startConnectorAuthorization(deps(), row(base) as any, { userId: 'u1' });
    expect(started).toEqual({
      error: 'Pushed authorization request failed: the answer carries no request_uri',
    });
  });

  it('builds the plain authorization URL without a PAR endpoint, pushing nothing', async () => {
    const { parUrl: _omit, ...withoutPar } = base;
    const started = await startConnectorAuthorization(deps(), row(withoutPar) as any, { userId: 'u1' });
    if ('error' in started) throw new Error(started.error);
    expect(mockedAxios.post).not.toHaveBeenCalled();
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.searchParams.get('request_uri')).toBeNull();
    expect(authUrl.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect(authUrl.searchParams.get('scope')).toBe('openid patient/*.read');
  });

  it('resolves a placeholder in the PAR URL from the env vars', async () => {
    await startConnectorAuthorization(
      deps(),
      row({ ...base, parUrl: 'https://{{TENANT}}.provider.example/par' }, { TENANT: 'acme' }) as any,
      { userId: 'u1' },
    );
    expect(pushed().url).toBe('https://acme.provider.example/par');
  });

  it('asks for the variable when a placeholder in the PAR URL has no value', async () => {
    const started = await startConnectorAuthorization(
      deps(),
      row({ ...base, parUrl: 'https://{{TENANT}}.provider.example/par' }) as any,
      { userId: 'u1' },
    );
    expect('error' in started && started.error).toContain('TENANT');
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });
});

describe('resolveRestAuthorizeSettings parUrl', () => {
  const catalog = {
    authorizationUrl: 'https://provider.example/authorize',
    tokenUrl: 'https://provider.example/token',
    parUrl: PAR,
  };

  it("adopts the catalog's PAR URL for a row without an authorization URL", () => {
    const s = resolveRestAuthorizeSettings({ clientId: 'cid', clientSecret: 'sec' }, {}, catalog);
    expect(s.parUrl).toBe(PAR);
    expect(s.adopted.parUrl).toBe(PAR);
  });

  it("does not mix the catalog's PAR URL into a row configured with its own endpoints", () => {
    const s = resolveRestAuthorizeSettings(
      {
        clientId: 'cid',
        clientSecret: 'sec',
        authorizationUrl: 'https://other.example/authorize',
        tokenUrl: 'https://other.example/token',
      },
      {},
      catalog,
    );
    expect(s.parUrl).toBeUndefined();
    expect(s.adopted.parUrl).toBeUndefined();
  });

  it('treats an empty PAR URL as unset', () => {
    const s = resolveRestAuthorizeSettings(
      { clientId: 'cid', authorizationUrl: 'https://p.example/a', tokenUrl: 'https://p.example/t', parUrl: '  ' },
      {},
    );
    expect(s.parUrl).toBeUndefined();
  });
});

describe('McpOAuthService.pushAuthorizationRequest client authentication', () => {
  beforeEach(() => {
    mockedAxios.post.mockReset();
    mockedAxios.post.mockResolvedValue({ status: 201, data: { request_uri: REQUEST_URI } } as any);
  });

  it('sends only client_id for a public client', async () => {
    const service = new McpOAuthService();
    const result = await service.pushAuthorizationRequest({
      parUrl: PAR,
      clientId: 'cid',
      tokenAuthMethod: 'none',
      redirectUri: CALLBACK,
      state: 's',
      resource: 'https://mcp.example/mcp',
    });
    expect(result).toEqual({ requestUri: REQUEST_URI });
    const [, raw, options] = mockedAxios.post.mock.calls[0];
    const body = new URLSearchParams(String(raw));
    expect(body.get('client_id')).toBe('cid');
    expect(body.get('client_secret')).toBeNull();
    expect(body.get('resource')).toBe('https://mcp.example/mcp');
    expect((options as any).headers.Authorization).toBeUndefined();
  });

  it('refuses a javascript: authorization endpoint', () => {
    const service = new McpOAuthService();
    expect(() =>
      service.buildPushedAuthorizationUrl({
        authorizationEndpoint: 'javascript:alert(1)',
        clientId: 'cid',
        requestUri: REQUEST_URI,
      }),
    ).toThrow('is not a web address');
  });
});

describe('startConnectorAuthorization for an MCP server', () => {
  let service: McpOAuthService;

  beforeEach(() => {
    service = new McpOAuthService();
    mockedAxios.post.mockReset();
    mockedAxios.post.mockResolvedValue({ status: 201, data: { request_uri: REQUEST_URI } } as any);
  });

  const deps = () => ({
    connectorsService: { updateAuthConfigMerge: jest.fn() },
    mcpOAuthService: service,
    logger: { log: jest.fn() },
    encryptionKey: KEY,
    callbackUrl: CALLBACK,
  });

  const mcpRow = {
    id: 'm1',
    type: 'MCP' as const,
    baseUrl: 'https://mcp.example/mcp',
    authConfig: encrypt(JSON.stringify({ clientId: 'pre-cid', clientSecret: 'pre-sec' }), KEY),
    envVars: {},
    config: {},
    headers: null,
  };

  const metadata = (extra: Record<string, unknown>) => ({
    issuer: 'https://auth.mcp.example',
    authorization_endpoint: 'https://auth.mcp.example/authorize',
    token_endpoint: 'https://auth.mcp.example/token',
    pushed_authorization_request_endpoint: 'https://auth.mcp.example/par',
    ...extra,
  });

  it('pushes the request when the server metadata requires PAR', async () => {
    jest
      .spyOn(service, 'discoverMetadata')
      .mockResolvedValue(metadata({ require_pushed_authorization_requests: true }) as any);
    const started = await startConnectorAuthorization(deps(), mcpRow as any, { userId: 'u1' });
    if ('error' in started) throw new Error(started.error);
    expect(mockedAxios.post.mock.calls[0][0]).toBe('https://auth.mcp.example/par');
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.searchParams.get('request_uri')).toBe(REQUEST_URI);
    expect(authUrl.searchParams.get('client_id')).toBe('pre-cid');
  });

  it('keeps the plain authorization URL when the server only offers PAR', async () => {
    jest.spyOn(service, 'discoverMetadata').mockResolvedValue(metadata({}) as any);
    const started = await startConnectorAuthorization(deps(), mcpRow as any, { userId: 'u1' });
    if ('error' in started) throw new Error(started.error);
    expect(mockedAxios.post).not.toHaveBeenCalled();
    expect(new URL(started.authorizationUrl).searchParams.get('request_uri')).toBeNull();
  });
});
