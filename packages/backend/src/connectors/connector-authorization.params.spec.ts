import axios from 'axios';
import { encrypt } from '../common/crypto/encryption.util';
import { startConnectorAuthorization } from './connector-authorization';
import { McpOAuthService } from './mcp-oauth.service';
import {
  parseAuthorizationParams,
  readAuthorizationParams,
  resolveRestAuthorizeSettings,
} from './oauth-authorize-settings';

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
const FHIR = 'https://fhir.provider.example/R4';

/**
 * `authConfig.authorizationParams`: extra static parameters a provider wants
 * on the authorization request, such as the `aud` of a SMART on FHIR server.
 * They travel where the request travels: in the pushed form body when the
 * connector has a PAR endpoint, otherwise in the authorization URL.
 */
describe('startConnectorAuthorization with authorizationParams', () => {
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
    scopes: 'openid patient/Observation.rs',
  };

  const pushedBody = () => new URLSearchParams(String(mockedAxios.post.mock.calls[0][1]));

  it('sends them in the pushed form body, and the browser still gets request_uri only', async () => {
    const started = await startConnectorAuthorization(
      deps(),
      row({ ...base, parUrl: PAR, authorizationParams: { aud: FHIR } }) as any,
      { userId: 'u1' },
    );
    if ('error' in started) throw new Error(started.error);

    const body = pushedBody();
    expect(body.get('aud')).toBe(FHIR);
    // Next to the standard parameters, PKCE included.
    expect(body.get('response_type')).toBe('code');
    expect(body.get('redirect_uri')).toBe(CALLBACK);
    expect(body.get('scope')).toBe('openid patient/Observation.rs');
    expect(body.get('state')).toBe(started.state);
    expect(body.get('code_challenge_method')).toBe('S256');
    expect(body.get('code_challenge')).toBeTruthy();

    const authUrl = new URL(started.authorizationUrl);
    expect([...authUrl.searchParams.keys()].sort()).toEqual(['client_id', 'request_uri']);
  });

  it('sends them in the authorization URL without a PAR endpoint', async () => {
    const started = await startConnectorAuthorization(
      deps(),
      row({ ...base, authorizationParams: { audience: 'https://api.example.com', prompt: 'consent' } }) as any,
      { userId: 'u1' },
    );
    if ('error' in started) throw new Error(started.error);
    expect(mockedAxios.post).not.toHaveBeenCalled();
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.searchParams.get('audience')).toBe('https://api.example.com');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect(authUrl.searchParams.get('state')).toBe(started.state);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('never lets a stored parameter replace what the request sets itself', async () => {
    // Written straight into authConfig (an import, say), past the API's check.
    const hostile = {
      aud: FHIR,
      redirect_uri: 'https://attacker.example/cb',
      state: 'fixed',
      client_id: 'other',
      client_secret: 'leak',
      scope: 'everything',
      code_challenge: 'weak',
      code_challenge_method: 'plain',
      response_type: 'token',
      request_uri: 'urn:other',
    };

    const viaPar = await startConnectorAuthorization(
      deps(),
      row({ ...base, parUrl: PAR, tokenAuthMethod: 'client_secret_basic', authorizationParams: hostile }) as any,
      { userId: 'u1' },
    );
    if ('error' in viaPar) throw new Error(viaPar.error);
    const body = pushedBody();
    expect(body.get('aud')).toBe(FHIR);
    expect(body.get('redirect_uri')).toBe(CALLBACK);
    expect(body.get('state')).toBe(viaPar.state);
    expect(body.get('client_id')).toBe('cid');
    // HTTP Basic: the secret is in the header, and stays out of the body.
    expect(body.get('client_secret')).toBeNull();
    expect(body.get('scope')).toBe('openid patient/Observation.rs');
    expect(body.get('code_challenge')).not.toBe('weak');
    expect(body.get('code_challenge_method')).toBe('S256');
    expect(body.get('response_type')).toBe('code');
    expect(body.get('request_uri')).toBeNull();

    const plain = await startConnectorAuthorization(
      deps(),
      row({ ...base, pkce: false, authorizationParams: hostile }) as any,
      { userId: 'u1' },
    );
    if ('error' in plain) throw new Error(plain.error);
    const url = new URL(plain.authorizationUrl);
    expect(url.searchParams.get('aud')).toBe(FHIR);
    expect(url.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect(url.searchParams.get('state')).toBe(plain.state);
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('client_secret')).toBeNull();
    expect(url.searchParams.get('response_type')).toBe('code');
    // PKCE is off for this connector: no challenge is smuggled in either.
    expect(url.searchParams.get('code_challenge')).toBeNull();
    expect(url.searchParams.get('code_challenge_method')).toBeNull();
    expect(url.searchParams.get('request_uri')).toBeNull();
  });

  it('resolves a placeholder from the env vars', async () => {
    await startConnectorAuthorization(
      deps(),
      row({ ...base, parUrl: PAR, authorizationParams: { aud: '{{FHIR_BASE_URL}}' } }, { FHIR_BASE_URL: FHIR }) as any,
      { userId: 'u1' },
    );
    expect(pushedBody().get('aud')).toBe(FHIR);
  });

  it('asks for the variable when a placeholder has no value, pushing nothing', async () => {
    const started = await startConnectorAuthorization(
      deps(),
      row({ ...base, parUrl: PAR, authorizationParams: { aud: '{{FHIR_BASE_URL}}' } }) as any,
      { userId: 'u1' },
    );
    expect('error' in started && started.error).toContain('FHIR_BASE_URL');
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('changes nothing for a connector without them', async () => {
    const started = await startConnectorAuthorization(deps(), row(base) as any, { userId: 'u1' });
    if ('error' in started) throw new Error(started.error);
    expect([...new URL(started.authorizationUrl).searchParams.keys()].sort()).toEqual([
      'client_id',
      'code_challenge',
      'code_challenge_method',
      'redirect_uri',
      'response_type',
      'scope',
      'state',
    ]);
  });
});

describe('resolveRestAuthorizeSettings authorizationParams', () => {
  const own = {
    clientId: 'cid',
    clientSecret: 'sec',
    authorizationUrl: 'https://provider.example/authorize',
    tokenUrl: 'https://provider.example/token',
  };

  it('is absent when the row has none', () => {
    expect(resolveRestAuthorizeSettings(own, {})).not.toHaveProperty('authorizationParams');
    expect(
      resolveRestAuthorizeSettings({ ...own, authorizationParams: {} }, {}),
    ).not.toHaveProperty('authorizationParams');
  });

  it('leaves out a parameter whose variable is set but empty', () => {
    const s = resolveRestAuthorizeSettings(
      { ...own, authorizationParams: { aud: FHIR, login_hint: '{{LOGIN_HINT}}' } },
      { LOGIN_HINT: '' },
    );
    expect(s.authorizationParams).toEqual({ aud: FHIR });
    expect(s.missingVars).toEqual([]);
  });
});

describe('readAuthorizationParams', () => {
  it('keeps names with non-empty string values, trimmed', () => {
    expect(readAuthorizationParams({ aud: ` ${FHIR} `, 'acr_values': 'urn:mfa', 'x.y-z': '1' })).toEqual({
      aud: FHIR,
      acr_values: 'urn:mfa',
      'x.y-z': '1',
    });
  });

  it('drops everything else instead of failing', () => {
    expect(
      readAuthorizationParams({
        aud: FHIR,
        Client_ID: 'other',
        'bad name': 'x',
        'a&b': 'x',
        empty: '  ',
        count: 3,
        nested: { a: 'b' },
        long: 'x'.repeat(2001),
      }),
    ).toEqual({ aud: FHIR });
    for (const raw of [undefined, null, 'aud=x', ['aud', 'x'], 7]) {
      expect(readAuthorizationParams(raw)).toEqual({});
    }
  });
});

describe('parseAuthorizationParams', () => {
  it('accepts a flat object of strings, and an empty one', () => {
    expect(parseAuthorizationParams({ aud: ` ${FHIR} ` })).toEqual({ params: { aud: FHIR } });
    expect(parseAuthorizationParams({ aud: '{{FHIR_BASE_URL}}' })).toEqual({
      params: { aud: '{{FHIR_BASE_URL}}' },
    });
    expect(parseAuthorizationParams({})).toEqual({ params: {} });
  });

  it.each([
    'response_type',
    'client_id',
    'client_secret',
    'client_assertion',
    'client_assertion_type',
    'redirect_uri',
    'state',
    'scope',
    'code_challenge',
    'code_challenge_method',
    'request_uri',
    'Redirect_URI',
  ])('refuses %s, which the request sets itself', (name) => {
    const parsed = parseAuthorizationParams({ [name]: 'x' });
    expect('error' in parsed && parsed.error).toContain(`cannot set ${name}`);
  });

  it('refuses what is not a name with a string value', () => {
    for (const value of [
      null,
      'aud=x',
      ['aud'],
      { 'bad name': 'x' },
      { 'a&b': 'x' },
      { aud: '' },
      { aud: 3 },
      { aud: { nested: 'x' } },
      { aud: 'x'.repeat(2001) },
      Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`p${i}`, 'x'])),
    ]) {
      expect(parseAuthorizationParams(value)).toHaveProperty('error');
    }
  });
});
