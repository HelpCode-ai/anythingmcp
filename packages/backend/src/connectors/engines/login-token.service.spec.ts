import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { inspect } from 'util';
import axios from 'axios';
import * as bcrypt from 'bcrypt';
import { HttpsProxyAgent } from 'https-proxy-agent';
import {
  LoginTokenService,
  jsonPath,
  interpolateDeep,
  extractSetCookieValue,
  extractAllSetCookies,
  extractLoginRefusal,
  LoginTokenAuthConfig,
  proactiveRefreshWindowMs,
  signLoginJwt,
  loginBasicAuthHeader,
  renderXmlLoginBody,
  parseXmlLoginAnswer,
  extractXmlLoginRefusal,
} from './login-token.service';
import { generateKeyPairSync, verify } from 'crypto';
import { injectLoginTokenHeaders } from './rest.engine';
import signavio from '../../adapters/intl/sap-signavio.json';
import { encrypt, decrypt } from '../../common/crypto/encryption.util';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('jsonPath helper', () => {
  it('reads nested object path', () => {
    expect(jsonPath({ a: { b: { c: 42 } } }, 'a.b.c')).toBe(42);
  });

  it('reads array index path', () => {
    expect(jsonPath({ arr: [{ id: 9 }] }, 'arr[0].id')).toBe(9);
  });

  it('returns undefined for missing keys', () => {
    expect(jsonPath({ a: 1 }, 'a.b.c')).toBeUndefined();
  });

  it('handles null root', () => {
    expect(jsonPath(null, 'a.b')).toBeUndefined();
  });
});

describe('interpolateDeep helper', () => {
  it('substitutes full-string references and preserves structure', () => {
    const out = interpolateDeep(
      { query: 'mutation', variables: { email: '${u}', otp: '${o}' } },
      { u: 'a@b.co', o: '' },
    );
    expect(out).toEqual({
      query: 'mutation',
      variables: { email: 'a@b.co', otp: '' },
    });
  });

  it('interpolates embedded placeholders in strings', () => {
    expect(interpolateDeep('/users/${u}', { u: 'x' })).toBe('/users/x');
  });

  it('leaves non-string leaves untouched', () => {
    expect(interpolateDeep({ n: 42, b: true }, {})).toEqual({ n: 42, b: true });
  });
});

describe('LoginTokenService', () => {
  let service: LoginTokenService;
  let mockPrisma: any;
  let mockConfig: jest.Mocked<ConfigService>;
  const encryptionKey = 'test-encryption-key-32-chars-ok!';

  const baseAuth: LoginTokenAuthConfig = {
    loginUrl: 'https://api.example.com/graphql',
    username: 'user@example.com',
    password: 'plain-password',
    aud: 'test-client',
    loginBody: {
      query:
        'mutation SignIn($email: String!, $password: String!) { signIn(input: {email: $email, password: $password}) { token aud expiresAt } }',
      variables: {
        email: '${username}',
        password: '${passwordHashed}',
      },
    },
    passwordHashing: {
      scheme: 'bcrypt',
      saltSource: {
        type: 'fetch',
        method: 'GET',
        url: 'https://api.example.com/users/${username}',
        responsePath: 'salt',
      },
      outputParam: 'passwordHashed',
    },
    tokenJsonPath: 'data.signIn.token',
    audJsonPath: 'data.signIn.aud',
    expiryJsonPath: 'data.signIn.expiresAt',
    expiryFormat: 'iso8601',
    tokenTTLSeconds: 30 * 24 * 60 * 60,
  };

  beforeEach(() => {
    mockPrisma = {
      connectorAuthCache: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    mockConfig = { get: jest.fn().mockReturnValue(encryptionKey) } as any;
    service = new LoginTokenService(mockPrisma, mockConfig);
    jest.clearAllMocks();
    mockConfig.get.mockReturnValue(encryptionKey);
  });

  it('fetches salt, bcrypt-hashes password, then logs in and caches token', async () => {
    const salt = bcrypt.genSaltSync(4);
    const expectedHash = bcrypt.hashSync('plain-password', salt);

    (mockedAxios as unknown as jest.Mock).mockImplementation(
      async (config: any) => {
        if (config.url.includes('/users/')) {
          return { data: { salt } };
        }
        // Login POST: verify the bcrypt hash made it into the request body
        const body = config.data;
        expect(body.variables.password).toBe(expectedHash);
        expect(body.variables.email).toBe('user@example.com');
        return {
          data: {
            data: {
              signIn: {
                token: 'jwt-abc',
                aud: 'test-client',
                expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
              },
            },
          },
        };
      },
    );

    const bundle = await service.getToken(baseAuth, 'conn-1');

    expect(bundle.token).toBe('jwt-abc');
    expect(bundle.aud).toBe('test-client');
    expect(bundle.expiresAt).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    expect(mockPrisma.connectorAuthCache.upsert).toHaveBeenCalled();
  });

  it('returns cached token without re-logging in on subsequent calls', async () => {
    const salt = bcrypt.genSaltSync(4);
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      if (config.url.includes('/users/')) return { data: { salt } };
      return {
        data: {
          data: {
            signIn: {
              token: 'jwt-cached',
              aud: 'test-client',
              expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            },
          },
        },
      };
    });

    await service.getToken(baseAuth, 'conn-2');
    const callsAfterFirst = (mockedAxios as unknown as jest.Mock).mock.calls.length;

    const second = await service.getToken(baseAuth, 'conn-2');
    expect(second.token).toBe('jwt-cached');

    const callsAfterSecond = (mockedAxios as unknown as jest.Mock).mock.calls.length;
    expect(callsAfterSecond).toBe(callsAfterFirst); // no new HTTP calls
  });

  it('hydrates token from DB when memory cache is cold', async () => {
    const expiresAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    mockPrisma.connectorAuthCache.findUnique.mockResolvedValue({
      token: encrypt('persisted-token', encryptionKey),
      metadata: { aud: 'test-client' },
      expiresAt,
    });

    const bundle = await service.getToken(baseAuth, 'conn-3');
    expect(bundle.token).toBe('persisted-token');
    expect(bundle.aud).toBe('test-client');
    expect(mockedAxios as unknown as jest.Mock).not.toHaveBeenCalled();
  });

  describe('audSecret: the second login value is a credential', () => {
    const USER_TOKEN = 'user-token-SECRET-123';
    const secretAuth: LoginTokenAuthConfig = {
      loginUrl: 'https://app.skuvault.example/api/gettokens',
      username: 'warehouse@example.com',
      password: 'plain-password',
      loginBody: { Email: '${username}', Password: '${password}' },
      tokenJsonPath: 'TenantToken',
      audJsonPath: 'UserToken',
      tokenTTLSeconds: 30 * 24 * 60 * 60,
      tokenPlacement: 'body',
      audSecret: true,
    };
    const answerLogin = () =>
      (mockedAxios as unknown as jest.Mock).mockResolvedValue({
        data: { TenantToken: 'tenant-token-1', UserToken: USER_TOKEN },
      });
    const storedRow = () => mockPrisma.connectorAuthCache.upsert.mock.calls[0][0];

    it('stores the aud encrypted: no plain UserToken in the cached row', async () => {
      answerLogin();
      const bundle = await service.getToken(secretAuth, 'conn-secret-1');
      expect(bundle.aud).toBe(USER_TOKEN);

      const { create, update } = storedRow();
      for (const row of [create, update]) {
        expect(JSON.stringify(row)).not.toContain(USER_TOKEN);
        expect(row.metadata.aud).toBeUndefined();
        expect(typeof row.metadata.audEnc).toBe('string');
        expect(decrypt(row.metadata.audEnc, encryptionKey)).toBe(USER_TOKEN);
      }
    });

    it('gives the right aud back from a cached row (round trip)', async () => {
      answerLogin();
      await service.getToken(secretAuth, 'conn-secret-2');
      const { create } = storedRow();
      mockPrisma.connectorAuthCache.findUnique.mockResolvedValue({
        token: create.token,
        metadata: create.metadata,
        expiresAt: create.expiresAt,
      });
      (mockedAxios as unknown as jest.Mock).mockClear();

      // A new service has a cold memory cache, so the row is what answers.
      const cold = new LoginTokenService(mockPrisma, mockConfig);
      const bundle = await cold.getToken(secretAuth, 'conn-secret-2');
      expect(bundle.token).toBe('tenant-token-1');
      expect(bundle.aud).toBe(USER_TOKEN);
      expect(bundle.metadata).toBeUndefined();
      expect(mockedAxios as unknown as jest.Mock).not.toHaveBeenCalled();
    });

    it('does not rewrite the aud in plain text when a cached secret bundle is stored again', async () => {
      answerLogin();
      await service.getToken(secretAuth, 'conn-secret-3');
      mockPrisma.connectorAuthCache.upsert.mockClear();
      await service.forceRelogin(secretAuth, 'conn-secret-3');
      const { create } = storedRow();
      expect(JSON.stringify(create)).not.toContain(USER_TOKEN);
    });

    it('still reads an older row that holds a plain aud', async () => {
      mockPrisma.connectorAuthCache.findUnique.mockResolvedValue({
        token: encrypt('tenant-token-old', encryptionKey),
        metadata: { aud: USER_TOKEN },
        expiresAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
      });
      const bundle = await service.getToken(secretAuth, 'conn-secret-4');
      expect(bundle.token).toBe('tenant-token-old');
      expect(bundle.aud).toBe(USER_TOKEN);
    });

    it('keeps the plain aud row for an adapter without the flag', async () => {
      answerLogin();
      await service.getToken({ ...secretAuth, audSecret: undefined }, 'conn-secret-5');
      const { create } = storedRow();
      expect(create.metadata).toEqual({ aud: USER_TOKEN });
    });

    it('keeps the aud out of the logs, including a failed persist', async () => {
      const logged: string[] = [];
      for (const level of ['log', 'debug', 'warn', 'error', 'verbose'] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
      }
      answerLogin();
      mockPrisma.connectorAuthCache.upsert.mockRejectedValue(new Error('database is down'));
      const bundle = await service.getToken(secretAuth, 'conn-secret-6');
      expect(bundle.aud).toBe(USER_TOKEN);
      expect(logged.some((line) => /failed to persist token/.test(line))).toBe(true);
      expect(logged.join('\n')).not.toContain(USER_TOKEN);
      expect(logged.join('\n')).not.toContain('tenant-token-1');
      jest.restoreAllMocks();
    });
  });

  it('forceRelogin bypasses cache and re-issues token', async () => {
    const salt = bcrypt.genSaltSync(4);
    let loginCount = 0;
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      if (config.url.includes('/users/')) return { data: { salt } };
      loginCount++;
      return {
        data: {
          data: {
            signIn: {
              token: `jwt-${loginCount}`,
              aud: 'test-client',
              expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            },
          },
        },
      };
    });

    const first = await service.getToken(baseAuth, 'conn-4');
    const refreshed = await service.forceRelogin(baseAuth, 'conn-4');
    expect(first.token).toBe('jwt-1');
    expect(refreshed.token).toBe('jwt-2');
  });

  it('falls back to tokenTTLSeconds when expiryJsonPath is missing in response', async () => {
    const salt = bcrypt.genSaltSync(4);
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      if (config.url.includes('/users/')) return { data: { salt } };
      return {
        data: { data: { signIn: { token: 'jwt-ttl', aud: 'x' } } },
      };
    });

    const bundle = await service.getToken(
      { ...baseAuth, tokenTTLSeconds: 60 },
      'conn-5',
    );
    expect(bundle.expiresAt).toBeGreaterThan(Date.now() + 50 * 1000);
    expect(bundle.expiresAt).toBeLessThan(Date.now() + 70 * 1000);
  });

  it('supports static salt source', async () => {
    const staticSalt = bcrypt.genSaltSync(4);
    const expectedHash = bcrypt.hashSync('plain-password', staticSalt);
    let observed = '';
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      observed = config.data.variables.password;
      return {
        data: { data: { signIn: { token: 'jwt-static', aud: 'x' } } },
      };
    });

    const auth: LoginTokenAuthConfig = {
      ...baseAuth,
      passwordHashing: {
        scheme: 'bcrypt',
        saltSource: { type: 'static', value: staticSalt },
        outputParam: 'passwordHashed',
      },
    };
    const bundle = await service.getToken(auth, 'conn-6');
    expect(bundle.token).toBe('jwt-static');
    expect(observed).toBe(expectedHash);
  });

  it('passes plain password through when passwordHashing.scheme=none', async () => {
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      expect(config.data.variables.password).toBe('plain-password');
      return {
        data: { data: { signIn: { token: 'jwt-plain', aud: 'x' } } },
      };
    });

    const auth: LoginTokenAuthConfig = {
      ...baseAuth,
      passwordHashing: { scheme: 'none' },
    };
    const bundle = await service.getToken(auth, 'conn-7');
    expect(bundle.token).toBe('jwt-plain');
  });

  it('sends the login, salt fetch included, through the proxy the tool call uses', async () => {
    // Playtomic answers logins from our server's IP with a 403 page; through
    // the connector proxy it answers normally. A proxied tool whose login went
    // out directly could never get a token.
    const seen: any[] = [];
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      seen.push(config);
      if (config.url.includes('/users/')) {
        return { data: { salt: bcrypt.genSaltSync(4) } };
      }
      return { data: { data: { signIn: { token: 'jwt-proxied', aud: 'x' } } } };
    });

    const bundle = await service.getToken(baseAuth, 'conn-proxy', {
      proxyUrl: 'http://key:@proxy.example.com:8011',
    });

    expect(bundle.token).toBe('jwt-proxied');
    expect(seen).toHaveLength(2);
    for (const config of seen) {
      expect(config.proxy).toBe(false);
      expect(config.httpsAgent).toBeInstanceOf(HttpsProxyAgent);
      expect(config.httpsAgent.proxy.host).toBe('proxy.example.com:8011');
    }
  });

  it('logs in directly when the call is not proxied', async () => {
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      expect(config.httpsAgent).not.toBeInstanceOf(HttpsProxyAgent);
      expect(config.proxy).toBeUndefined();
      return { data: { data: { signIn: { token: 'jwt-direct', aud: 'x' } } } };
    });

    const auth: LoginTokenAuthConfig = { ...baseAuth, passwordHashing: { scheme: 'none' } };
    await expect(service.getToken(auth, 'conn-direct')).resolves.toMatchObject({
      token: 'jwt-direct',
    });
  });

  it('never quotes the rendered login body when its template is not valid JSON', async () => {
    // V8 quotes the start of the input ("hunter2-se"... is not valid JSON),
    // and the login body holds the password.
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({ data: {} });
    const auth: LoginTokenAuthConfig = {
      ...baseAuth,
      loginBody: undefined,
      loginBodyTemplate: '${password} {"user": "${username}"}',
      passwordHashing: { scheme: 'none' },
      password: 'hunter2-secret',
    };
    const err: any = await service.getToken(auth, 'conn-bad-template').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/loginBodyTemplate produced invalid JSON \(it is not valid JSON\)/);
    expect(err.message).not.toMatch(/hunter2/);
  });

  it("surfaces the service's own refusal rather than our json path", async () => {
    // This body is what a rejected sign-in actually looks like: HTTP 200, no
    // token, and the reason in `errors`. Reporting the missing json path here
    // describes our configuration and hides theirs.
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      if (config.url.includes('/users/')) {
        return { data: { salt: bcrypt.genSaltSync(4) } };
      }
      return { data: { data: { signIn: null, errors: [{ message: 'bad creds' }] } } };
    });

    await expect(service.getToken(baseAuth, 'conn-8')).rejects.toThrow(
      /refused the login — bad creds/,
    );
  });

  it('still names tokenJsonPath when the response explains nothing', async () => {
    (mockedAxios as unknown as jest.Mock).mockImplementation(async (config: any) => {
      if (config.url.includes('/users/')) {
        return { data: { salt: bcrypt.genSaltSync(4) } };
      }
      // A 200 with a plausible-looking body and the token somewhere else:
      // nothing to quote, so the json path is the most useful thing to say.
      return { data: { data: { signIn: { currentUser: { slug: 'me' } } } } };
    });

    await expect(service.getToken(baseAuth, 'conn-9')).rejects.toThrow(
      /token not found at "data.signIn.token"/,
    );
  });

  describe('tokenJsonPath as a list (login answer not documented)', () => {
    const listAuth: LoginTokenAuthConfig = {
      loginUrl: 'https://login.example.com/token',
      loginHeaders: { 'x-api-key': 'key-1' },
      loginBody: { username: '${username}', password: '${password}' },
      username: 'seller@example.com',
      password: 'plain-password',
      tokenJsonPath: ['AuthenticationResult.IdToken', 'data.idToken', 'token', '.'],
      tokenTTLSeconds: 3600,
    };
    const answer = (data: unknown) =>
      (mockedAxios as unknown as jest.Mock).mockImplementation(async () => ({ data }));

    it('takes the first path that holds a string', async () => {
      answer({ data: { idToken: 'id-2' }, token: 'later-3' });
      const bundle = await service.getToken(listAuth, 'conn-list-1');
      expect(bundle.token).toBe('id-2');
    });

    it('reads a Cognito-shaped answer from the first path', async () => {
      answer({ AuthenticationResult: { IdToken: 'id-1', AccessToken: 'acc-1', ExpiresIn: 3600 } });
      const bundle = await service.getToken(listAuth, 'conn-list-2');
      expect(bundle.token).toBe('id-1');
    });

    it('skips empty strings and non-strings', async () => {
      answer({ AuthenticationResult: { IdToken: '' }, data: { idToken: { nested: true } }, token: 'tok-3' });
      const bundle = await service.getToken(listAuth, 'conn-list-3');
      expect(bundle.token).toBe('tok-3');
    });

    it('takes a bare string answer through "."', async () => {
      answer('bare-jwt');
      const bundle = await service.getToken(listAuth, 'conn-list-4');
      expect(bundle.token).toBe('bare-jwt');
    });

    it('reports a null token field as a refused login', async () => {
      answer({ TenantToken: null, UserToken: null });
      await expect(
        service.getToken({ ...listAuth, tokenJsonPath: 'TenantToken', audJsonPath: 'UserToken' }, 'conn-null'),
      ).rejects.toThrow(/refused the login — the token at "TenantToken" was null/);
    });

    it('names every path when none holds a token', async () => {
      answer({ ok: true });
      await expect(
        service.getToken({ ...listAuth, tokenJsonPath: ['a.b', 'c'] }, 'conn-list-5'),
      ).rejects.toThrow(/token not found at "a.b", "c" in login response/);
    });

    it('still quotes the refusal the service gave', async () => {
      answer({ errors: [{ message: 'Usuario o contraseña inválidos' }] });
      await expect(service.getToken(listAuth, 'conn-list-6')).rejects.toThrow(
        /refused the login — Usuario o contraseña inválidos/,
      );
    });

    it('reads an empty list as the whole body', async () => {
      answer('  bare-jwt\n');
      const bundle = await service.getToken({ ...listAuth, tokenJsonPath: [] }, 'conn-list-7');
      expect(bundle.token).toBe('bare-jwt');
    });

    it('refuses a non-string entry before logging in', async () => {
      const calls = (mockedAxios as unknown as jest.Mock).mock.calls.length;
      await expect(
        service.getToken(
          { ...listAuth, tokenJsonPath: ['token', 5 as unknown as string] },
          'conn-list-8',
        ),
      ).rejects.toThrow(/tokenJsonPath must be a path, or a list of paths/);
      expect((mockedAxios as unknown as jest.Mock).mock.calls.length).toBe(calls);
    });
  });
});

describe('proactiveRefreshWindowMs', () => {
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const at = (lifetimeMs: number) => ({ obtainedAt: 1_000, expiresAt: 1_000 + lifetimeMs });

  it('takes a fifth of a one-hour token, not the 24h default', () => {
    expect(proactiveRefreshWindowMs(at(HOUR))).toBe(12 * 60 * 1000);
  });

  it('keeps the configured window when it is already shorter', () => {
    expect(proactiveRefreshWindowMs(at(HOUR), 300)).toBe(300 * 1000);
  });

  it('caps a configured window as long as the token itself', () => {
    expect(proactiveRefreshWindowMs(at(HOUR), 3600)).toBe(12 * 60 * 1000);
  });

  it('keeps the 24h default for tokens that live five days or more', () => {
    expect(proactiveRefreshWindowMs(at(30 * DAY))).toBe(DAY);
    expect(proactiveRefreshWindowMs(at(5 * DAY))).toBe(DAY);
  });

  it('never goes under 30 s, or half the lifetime of a token under a minute', () => {
    expect(proactiveRefreshWindowMs(at(2 * 60 * 1000))).toBe(30 * 1000);
    expect(proactiveRefreshWindowMs(at(20 * 1000))).toBe(10 * 1000);
  });

  it('falls back to the configured window when the lifetime is unknown', () => {
    expect(proactiveRefreshWindowMs({ expiresAt: 5 * HOUR })).toBe(DAY);
    expect(proactiveRefreshWindowMs({ expiresAt: 5 * HOUR }, 120)).toBe(120 * 1000);
  });
});

/**
 * Supabase's password grant hands out one-hour access tokens. With the 24h
 * default refresh window every cached token counted as about to expire, and
 * the 1885Data connector logged in before each of ~91k calls in 72h; Supabase
 * answered a third of those logins with 429.
 */
describe('LoginTokenService — short-lived tokens (Supabase password grant)', () => {
  const encryptionKey = 'test-encryption-key-32-chars-ok!';
  const supabaseAuth: LoginTokenAuthConfig = {
    loginUrl: 'https://project.supabase.co/auth/v1/token?grant_type=password',
    loginMethod: 'POST',
    loginBody: { email: '${username}', password: '${password}' },
    username: 'mcp@example.com',
    password: 'pw',
    tokenJsonPath: 'access_token',
    tokenTTLSeconds: 3600,
    refreshOn401: true,
  };

  let service: LoginTokenService;
  let mockPrisma: any;
  let now: number;
  let logins: number;
  let loginMock: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    now = Date.UTC(2026, 9, 18, 8, 0, 0);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockPrisma = {
      connectorAuthCache: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const config = { get: jest.fn().mockReturnValue(encryptionKey) } as any;
    service = new LoginTokenService(mockPrisma, config);
    logins = 0;
    loginMock = mockedAxios as unknown as jest.Mock;
    loginMock.mockImplementation(async () => {
      logins++;
      // Let concurrent callers pile up while the login is on the wire.
      await new Promise((r) => setImmediate(r));
      return { data: { access_token: `jwt-${logins}`, expires_in: 3600 } };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reuses a one-hour token across many calls', async () => {
    for (let i = 0; i < 200; i++) {
      const bundle = await service.getToken(supabaseAuth, 'conn-supabase');
      expect(bundle.token).toBe('jwt-1');
      now += 10 * 1000; // a call every 10 s: 200 calls span 33 minutes
    }
    expect(logins).toBe(1);
  });

  it('logs in again once the token is near expiry, and keeps the new one', async () => {
    await service.getToken(supabaseAuth, 'conn-supabase');
    now += 47 * 60 * 1000; // 13 min left: outside the 12 min window
    expect((await service.getToken(supabaseAuth, 'conn-supabase')).token).toBe('jwt-1');
    now += 2 * 60 * 1000; // 11 min left: inside it
    expect((await service.getToken(supabaseAuth, 'conn-supabase')).token).toBe('jwt-2');
    now += 60 * 1000;
    expect((await service.getToken(supabaseAuth, 'conn-supabase')).token).toBe('jwt-2');
    expect(logins).toBe(2);
  });

  it('logs in once for a burst of parallel calls on a cold cache', async () => {
    const bundles = await Promise.all(
      Array.from({ length: 25 }, () => service.getToken(supabaseAuth, 'conn-supabase')),
    );
    expect(new Set(bundles.map((b) => b.token))).toEqual(new Set(['jwt-1']));
    expect(logins).toBe(1);
    expect(mockPrisma.connectorAuthCache.findUnique).toHaveBeenCalledTimes(1);
  });

  it('logs in once for a burst of parallel calls on a token due for renewal', async () => {
    await service.getToken(supabaseAuth, 'conn-supabase');
    now += 55 * 60 * 1000;
    const bundles = await Promise.all(
      Array.from({ length: 25 }, () => service.getToken(supabaseAuth, 'conn-supabase')),
    );
    expect(new Set(bundles.map((b) => b.token))).toEqual(new Set(['jwt-2']));
    expect(logins).toBe(2);
  });

  it('reuses a one-hour token loaded from the DB after a restart', async () => {
    mockPrisma.connectorAuthCache.findUnique.mockResolvedValue({
      token: encrypt('persisted-jwt', encryptionKey),
      metadata: null,
      expiresAt: new Date(now + 50 * 60 * 1000),
      updatedAt: new Date(now - 10 * 60 * 1000),
    });
    for (let i = 0; i < 5; i++) {
      expect((await service.getToken(supabaseAuth, 'conn-supabase')).token).toBe('persisted-jwt');
    }
    expect(logins).toBe(0);
  });

  it('keeps serving the current token when the early re-login is refused, and backs off', async () => {
    await service.getToken(supabaseAuth, 'conn-supabase');
    now += 55 * 60 * 1000; // due for renewal, 5 min still valid
    loginMock.mockImplementation(async () => {
      logins++;
      throw new Error('Request failed with status code 429');
    });
    expect((await service.getToken(supabaseAuth, 'conn-supabase')).token).toBe('jwt-1');
    expect((await service.getToken(supabaseAuth, 'conn-supabase')).token).toBe('jwt-1');
    expect(logins).toBe(2); // the first login plus one refused retry, not one per call
    now += 31 * 1000; // backoff over: try again
    expect((await service.getToken(supabaseAuth, 'conn-supabase')).token).toBe('jwt-1');
    expect(logins).toBe(3);
  });

  it('fails once the token has actually expired and the login is still refused', async () => {
    await service.getToken(supabaseAuth, 'conn-supabase');
    now += 61 * 60 * 1000;
    loginMock.mockRejectedValue(new Error('Request failed with status code 429'));
    await expect(service.getToken(supabaseAuth, 'conn-supabase')).rejects.toThrow(/429/);
  });
});

describe('extractSetCookieValue helper', () => {
  it('reads single Set-Cookie string', () => {
    const headers = {
      'set-cookie': 'B1SESSION=ABC123; Path=/; HttpOnly',
    };
    expect(extractSetCookieValue(headers, 'B1SESSION')).toBe('ABC123');
  });

  it('reads from an array of Set-Cookie headers and skips non-matching', () => {
    const headers = {
      'set-cookie': [
        'route=node1; Path=/',
        'B1SESSION=XYZ789; Path=/; Secure; HttpOnly',
      ],
    };
    expect(extractSetCookieValue(headers, 'B1SESSION')).toBe('XYZ789');
  });

  it('skips a deletion of the same cookie and returns the value that is set', () => {
    // Vinted's anonymous session: the cookie is cleared on one domain and set
    // on another in the same response, deletion first.
    const headers = {
      'set-cookie': [
        'access_token_web=; Max-Age=-1; Domain=.www.vinted.fr; Path=/',
        'access_token_web=eyJ.real.token; Domain=.vinted.fr; Path=/; HttpOnly',
      ],
    };
    expect(extractSetCookieValue(headers, 'access_token_web')).toBe(
      'eyJ.real.token',
    );
  });

  it('returns null when the cookie is only ever cleared', () => {
    expect(
      extractSetCookieValue(
        { 'set-cookie': ['B1SESSION=; Max-Age=-1; Path=/'] },
        'B1SESSION',
      ),
    ).toBeNull();
  });

  it('returns null when the named cookie is absent', () => {
    expect(
      extractSetCookieValue({ 'set-cookie': 'other=1' }, 'B1SESSION'),
    ).toBeNull();
  });

  it('handles missing headers safely', () => {
    expect(extractSetCookieValue(undefined, 'B1SESSION')).toBeNull();
    expect(extractSetCookieValue({}, 'B1SESSION')).toBeNull();
  });
});

describe('LoginTokenService — tokenSource=cookie (SAP B1 pattern)', () => {
  let service: LoginTokenService;
  let mockPrisma: any;
  let mockConfigService: jest.Mocked<ConfigService>;
  const encryptionKey = 'test-encryption-key-32-chars!!!!';

  beforeEach(() => {
    mockPrisma = { connector: { findUnique: jest.fn(), update: jest.fn() } } as any;
    mockConfigService = { get: jest.fn().mockReturnValue(encryptionKey) } as any;
    service = new LoginTokenService(mockPrisma, mockConfigService);
    jest.clearAllMocks();
  });

  const cookieAuth: LoginTokenAuthConfig = {
    loginUrl: 'https://b1.example.com:50000/b1s/v2/Login',
    loginMethod: 'POST',
    loginBody: {
      UserName: '${username}',
      Password: '${password}',
      CompanyDB: 'SBODEMO',
    },
    username: 'manager',
    password: 'secret',
    tokenSource: 'cookie',
    cookieName: 'B1SESSION',
    tokenJsonPath: 'SessionId',
    tokenTTLSeconds: 1500,
    proactiveRefreshSeconds: 120,
    headerName: 'Cookie',
    headerTemplate: 'B1SESSION=${token}',
  };

  it('extracts B1SESSION from the Set-Cookie header on login', async () => {
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: { SessionId: 'SID-IGNORED' },
      headers: {
        'set-cookie': 'B1SESSION=cookie-abc-123; Path=/; HttpOnly',
      },
    });

    const bundle = await service.getToken(cookieAuth, 'conn-b1');
    expect(bundle.token).toBe('cookie-abc-123');
    expect(bundle.expiresAt).toBeGreaterThan(Date.now() + 1_400_000);
  });

  it('throws when cookieName is missing', async () => {
    const broken = { ...cookieAuth, cookieName: undefined };
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: {},
      headers: { 'set-cookie': 'whatever=1' },
    });
    await expect(service.getToken(broken, 'conn-bad')).rejects.toThrow(
      /cookieName/,
    );
  });

  it('throws when the named cookie is absent from the response', async () => {
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: {},
      headers: { 'set-cookie': 'OTHER=1; Path=/' },
    });
    await expect(service.getToken(cookieAuth, 'conn-x')).rejects.toThrow(
      /B1SESSION/,
    );
  });
});

describe('extractAllSetCookies helper', () => {
  it('joins every cookie as a Cookie header value, without attributes', () => {
    expect(
      extractAllSetCookies({
        'set-cookie': [
          'JSESSIONID=abc123; Path=/; Secure; HttpOnly',
          'AWSALB=lb-node-7; Expires=Tue, 14 Oct 2026 07:00:00 GMT; Path=/',
        ],
      }),
    ).toBe('JSESSIONID=abc123; AWSALB=lb-node-7');
  });

  it('accepts a single header string', () => {
    expect(extractAllSetCookies({ 'set-cookie': 'B1SESSION=x; Path=/' })).toBe('B1SESSION=x');
  });

  it('lets the last value win and drops deleted cookies', () => {
    expect(
      extractAllSetCookies({
        'set-cookie': [
          'a=1; Path=/',
          'b=old',
          'gone=x',
          'b=new; Path=/',
          'gone=; Max-Age=0',
          'c=3; Max-Age=-1',
        ],
      }),
    ).toBe('a=1; b=new');
  });

  it('keeps an = inside a value', () => {
    expect(extractAllSetCookies({ 'set-cookie': 'tok=YWJj==; Path=/' })).toBe('tok=YWJj==');
  });

  it('returns null when nothing usable was set', () => {
    expect(extractAllSetCookies(undefined)).toBeNull();
    expect(extractAllSetCookies({})).toBeNull();
    expect(extractAllSetCookies({ 'set-cookie': ['x=; Max-Age=0', 'garbage'] })).toBeNull();
  });
});

describe('LoginTokenService — cookieMode=all (SAP Signavio pattern)', () => {
  let service: LoginTokenService;
  const encryptionKey = 'test-encryption-key-32-chars!!!!';

  beforeEach(() => {
    const mockPrisma = { connector: { findUnique: jest.fn(), update: jest.fn() } } as any;
    const mockConfigService = { get: jest.fn().mockReturnValue(encryptionKey) } as any;
    service = new LoginTokenService(mockPrisma, mockConfigService);
    jest.clearAllMocks();
  });

  // The catalog adapter's own settings, with the credentials filled in.
  const signavioAuth = {
    ...(signavio.connector.authConfig as unknown as LoginTokenAuthConfig),
    loginUrl: 'https://editor.signavio.com/p/login',
    username: 'tech@example.com',
    password: 'secret',
    loginBody: { name: '${username}', password: '${password}', tokenonly: 'true', tenant: '' },
  } as LoginTokenAuthConfig;

  it('is what the Signavio adapter asks for', () => {
    expect(signavioAuth.tokenSource).toBe('cookie');
    expect(signavioAuth.cookieMode).toBe('all');
    expect(signavioAuth.headerName).toBe('Cookie');
    expect(signavioAuth.headerTemplate).toBe('${token}');
    expect((signavio as { unlisted?: boolean }).unlisted).toBeUndefined();
  });

  it('sends back every cookie the login set, plus the token from the body', async () => {
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: 'x-signavio-token-42',
      headers: {
        'set-cookie': [
          'JSESSIONID=sess-1; Path=/; Secure; HttpOnly',
          'LBROUTE=node-3; Path=/',
        ],
      },
    });

    const bundle = await service.getToken(signavioAuth, 'conn-signavio');
    expect(bundle.token).toBe('JSESSIONID=sess-1; LBROUTE=node-3');
    expect(bundle.aud).toBe('x-signavio-token-42');

    const request: any = { headers: { Accept: 'application/json' } };
    injectLoginTokenHeaders(request, signavioAuth, bundle.token, bundle.aud);
    expect(request.headers.Cookie).toBe('JSESSIONID=sess-1; LBROUTE=node-3');
    expect(request.headers['x-signavio-id']).toBe('x-signavio-token-42');
  });

  it('fails when the required cookie is missing', async () => {
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: 'tok',
      headers: { 'set-cookie': 'LBROUTE=node-3; Path=/' },
    });
    await expect(service.getToken(signavioAuth, 'conn-s2')).rejects.toThrow(/JSESSIONID/);
  });

  it('fails when the login set no cookies at all', async () => {
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({ data: 'tok', headers: {} });
    await expect(
      service.getToken({ ...signavioAuth, cookieName: undefined }, 'conn-s3'),
    ).rejects.toThrow(/set no cookies/);
  });

  it('without cookieMode still forwards only the named cookie', async () => {
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: 'tok',
      headers: { 'set-cookie': ['JSESSIONID=sess-1; Path=/', 'LBROUTE=node-3'] },
    });
    const bundle = await service.getToken(
      { ...signavioAuth, cookieMode: undefined },
      'conn-s4',
    );
    expect(bundle.token).toBe('sess-1');
  });
});

describe('LoginTokenService — signedJwt login (noon Partner API pattern)', () => {
  let service: LoginTokenService;
  const encryptionKey = 'test-encryption-key-32-chars!!!!';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

  const decode = (jwt: string) => {
    const [h, p, sig] = jwt.split('.');
    const parse = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
    return {
      header: parse(h),
      payload: parse(p),
      valid: verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, 'base64url')),
    };
  };

  const noonAuth = {
    loginUrl: 'https://noon-api-gateway.noon.partners/identity/public/v1/api/login',
    loginMethod: 'POST',
    loginHeaders: { 'User-Agent': 'AnythingMCP/1.0' },
    loginBody: { token: '${signedJwt}', default_project_code: 'PRJ1' },
    signedJwt: { privateKey: pem, algorithm: 'RS256', claims: { sub: 'key-abc' } },
    tokenSource: 'cookie',
    cookieMode: 'all',
    headerName: 'Cookie',
    headerTemplate: '${token}',
  } as unknown as LoginTokenAuthConfig;

  beforeEach(() => {
    const mockPrisma = { connector: { findUnique: jest.fn(), update: jest.fn() } } as any;
    const mockConfigService = { get: jest.fn().mockReturnValue(encryptionKey) } as any;
    service = new LoginTokenService(mockPrisma, mockConfigService);
    jest.clearAllMocks();
  });

  it('logs in with a freshly signed RS256 token instead of a username and password', async () => {
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: {},
      headers: { 'set-cookie': ['session=s1; Path=/; HttpOnly', 'route=r2; Path=/'] },
    });
    const before = Math.floor(Date.now() / 1000);
    const bundle = await service.getToken(noonAuth, 'conn-noon');
    expect(bundle.token).toBe('session=s1; route=r2');

    const call = (mockedAxios as unknown as jest.Mock).mock.calls[0][0];
    expect(call.headers['User-Agent']).toBe('AnythingMCP/1.0');
    expect(call.data.default_project_code).toBe('PRJ1');
    const jwt = decode(call.data.token);
    expect(jwt.valid).toBe(true);
    expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(jwt.payload.sub).toBe('key-abc');
    expect(jwt.payload.iat).toBeGreaterThanOrEqual(before);
    expect(Number.isInteger(jwt.payload.iat)).toBe(true);
    expect(jwt.payload.jti).toMatch(/^[0-9a-f-]{36}$/);
    expect(jwt.payload.exp).toBeUndefined();
  });

  it('signs a new token, with a new jti, for every login', async () => {
    (mockedAxios as unknown as jest.Mock).mockResolvedValue({ data: {}, headers: { 'set-cookie': 'session=s1' } });
    await service.forceRelogin(noonAuth, 'conn-noon-2');
    await service.forceRelogin(noonAuth, 'conn-noon-2');
    const calls = (mockedAxios as unknown as jest.Mock).mock.calls;
    expect(decode(calls[0][0].data.token).payload.jti).not.toBe(decode(calls[1][0].data.token).payload.jti);
  });

  it('adds exp only when a lifetime is configured, and a kid when a key id is', () => {
    const jwt = decode(
      signLoginJwt({ privateKey: pem, keyId: 'k1', ttlSeconds: 120, claims: { sub: 'key-abc' } }, 1_700_000_000_500),
    );
    expect(jwt.header.kid).toBe('k1');
    expect(jwt.payload.iat).toBe(1_700_000_000);
    expect(jwt.payload.exp).toBe(1_700_000_120);
  });

  it('names an empty claim variable instead of signing a token the API will refuse', () => {
    expect(() => signLoginJwt({ privateKey: pem, claims: { sub: '{{NOON_KEY_ID}}' } })).toThrow(
      'LOGIN_TOKEN: signedJwt: the "sub" claim is not set ({{NOON_KEY_ID}} has no value)',
    );
  });

  it('explains a bad key without quoting it', () => {
    const notPem = 'MIIEowIBAAKCAQEAsecretmaterial';
    let message = '';
    try {
      signLoginJwt({ privateKey: notPem, claims: { sub: 'k' } });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^LOGIN_TOKEN: signedJwt: the private key is not a PEM key/);
    expect(message).not.toContain('secretmaterial');
  });

  it('still asks for username and password when there is no signedJwt and the body uses them', async () => {
    const { signedJwt: _omit, ...withoutJwt } = noonAuth as LoginTokenAuthConfig & { signedJwt?: unknown };
    await expect(
      service.getToken(
        { ...withoutJwt, loginBody: { user: '${username}', pass: '${password}' } } as LoginTokenAuthConfig,
        'conn-noon-3',
      ),
    ).rejects.toThrow(/username/);
  });
});

/**
 * loginBasicAuth (#982, Wazuh): the login request carries
 * `Authorization: Basic base64(username:password)`, built by the engine and
 * never through a template. An Authorization in loginHeaders is a
 * configuration error, refused before any request, so there is no doubt about
 * which credentials the vendor sees.
 */
describe('LoginTokenService - loginBasicAuth (Wazuh pattern)', () => {
  let service: LoginTokenService;
  const encryptionKey = 'test-encryption-key-32-chars-ok!';
  // Built at runtime so no literal looks like a real credential.
  const PASSWORD = ['pw', 'x'.repeat(8), ':*'].join('');
  const ENCODED = Buffer.from(`api-reader:${PASSWORD}`).toString('base64');

  const wazuhAuth: LoginTokenAuthConfig = {
    loginUrl: 'https://wazuh.example.com:55000/security/user/authenticate',
    loginMethod: 'POST',
    loginHeaders: { Accept: 'application/json' },
    loginBody: {},
    loginBasicAuth: true,
    username: 'api-reader',
    password: PASSWORD,
    tokenJsonPath: 'data.token',
    tokenTTLSeconds: 900,
  };
  const axiosMock = () => mockedAxios as unknown as jest.Mock;
  const logSpies = () =>
    (['log', 'debug', 'warn', 'error', 'verbose'] as const).map((m) =>
      jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined),
    );
  const logged = (spies: jest.SpyInstance[]) =>
    spies.flatMap((s) => s.mock.calls.map((c) => c.map((x: unknown) => String(x)).join(' '))).join('\n');

  beforeEach(() => {
    const mockPrisma = {
      connectorAuthCache: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    } as any;
    service = new LoginTokenService(mockPrisma, { get: jest.fn().mockReturnValue(encryptionKey) } as any);
    jest.clearAllMocks();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    axiosMock().mockReset();
  });

  it('sends Authorization: Basic base64(username:password) on the login, and the token as Bearer afterwards', async () => {
    axiosMock().mockResolvedValue({ data: { data: { token: 'jwt-1' } }, headers: {} });
    const bundle = await service.getToken(wazuhAuth, 'conn-wazuh');
    const call = axiosMock().mock.calls[0][0];
    expect(call.method).toBe('POST');
    expect(call.headers.Authorization).toBe(`Basic ${ENCODED}`);
    expect(call.headers.Accept).toBe('application/json');
    expect(call.data).toEqual({});
    expect(call.params).toBeUndefined();
    expect(bundle.token).toBe('jwt-1');
    const request: any = { headers: {} };
    injectLoginTokenHeaders(request, wazuhAuth, bundle.token, bundle.aud);
    expect(request.headers.Authorization).toBe('Bearer jwt-1');
  });

  it('never offers the password to templates, and sends no body without a loginBody', async () => {
    axiosMock().mockResolvedValue({ data: { data: { token: 'jwt-2' } }, headers: {} });
    await service.getToken({ ...wazuhAuth, loginBody: { user: '${username}', pass: '${password}', h: '${passwordHashed}' } }, 'conn-wazuh-tpl');
    expect(axiosMock().mock.calls[0][0].data).toEqual({ user: 'api-reader', pass: '', h: '' });

    const { loginBody: _omit, ...noBody } = wazuhAuth;
    await service.getToken(noBody as LoginTokenAuthConfig, 'conn-wazuh-nobody');
    const call = axiosMock().mock.calls[1][0];
    expect(call.data).toBeUndefined();
    expect(call.params).toBeUndefined();
    expect(call.headers.Authorization).toBe(`Basic ${ENCODED}`);
  });

  it('refuses an explicit Authorization in loginHeaders (any case) before any request', async () => {
    for (const name of ['Authorization', 'authorization', 'AUTHORIZATION']) {
      const cfg = { ...wazuhAuth, loginHeaders: { [name]: 'Basic something-else' } };
      const err = await service.forceRelogin(cfg, `conn-${name}`).catch((e: Error) => e);
      expect((err as Error).message).toBe(
        'LOGIN_TOKEN: loginBasicAuth sets the login Authorization header itself; remove Authorization from loginHeaders',
      );
      expect(inspect(err)).not.toContain(PASSWORD);
    }
    expect(axiosMock()).not.toHaveBeenCalled();
    // Without the flag an explicit Authorization header is sent as before.
    axiosMock().mockResolvedValue({ data: { data: { token: 'jwt-3' } }, headers: {} });
    const { loginBasicAuth: _f, ...plain } = wazuhAuth;
    await service.getToken({ ...plain, loginHeaders: { Authorization: 'Token abc' } }, 'conn-plain');
    expect(axiosMock().mock.calls[0][0].headers.Authorization).toBe('Token abc');
  });

  it('keeps the credentials out of a failed login error and out of the logs', async () => {
    const spies = logSpies();
    const header = `Basic ${ENCODED}`;
    axiosMock().mockImplementation(async (cfg: any) => {
      const err: any = new Error(`Request failed with status code 401 (${header})`);
      err.isAxiosError = true;
      err.config = { ...cfg, headers: { ...cfg.headers } };
      err.request = { _header: `POST /security/user/authenticate HTTP/1.1\r\nAuthorization: ${header}\r\nHost: x\r\n\r\n` };
      err.response = { status: 401, data: { title: 'Unauthorized' }, headers: {}, config: { headers: { authorization: header } } };
      throw err;
    });
    const err: any = await service.getToken(wazuhAuth, 'conn-wazuh-401').catch((e) => e);
    expect(err.response.status).toBe(401);
    for (const text of [err.message, inspect(err, { depth: 6 }), JSON.stringify({ c: err.config, r: err.response, q: err.request }), logged(spies)]) {
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(ENCODED);
    }
    expect(err.config.headers.Accept).toBe('application/json');
  });

  it('keeps the credentials out of the proactive re-login warning', async () => {
    const spies = logSpies();
    axiosMock().mockResolvedValueOnce({ data: { data: { token: 'jwt-old' } }, headers: {} });
    // 900 s token: 800 s later it is inside the refresh window but still valid.
    const cfg = { ...wazuhAuth, proactiveRefreshSeconds: 120, tokenTTLSeconds: 900 };
    await service.getToken(cfg, 'conn-wazuh-warn');
    const later = Date.now() + 800_000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    axiosMock().mockRejectedValueOnce(Object.assign(new Error(`boom ${PASSWORD} ${ENCODED}`), { config: { headers: { Authorization: 'x' } } }));
    const bundle = await service.getToken(cfg, 'conn-wazuh-warn');
    expect(bundle.token).toBe('jwt-old');
    const text = logged(spies);
    expect(text).toContain('proactive re-login failed');
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(ENCODED);
  });

  it('refuses combinations it cannot honour, without quoting credentials', () => {
    const cases: Array<[Partial<LoginTokenAuthConfig> & Record<string, unknown>, RegExp]> = [
      [{ loginBasicAuth: 'true' as unknown as boolean }, /loginBasicAuth must be true or false/],
      [{ signedJwt: { privateKey: 'k' } }, /cannot be combined with signedJwt/],
      [{ passwordHashing: { scheme: 'bcrypt', saltSource: { type: 'static', value: 's' } } }, /cannot be combined with passwordHashing/],
      [{ username: 'a:b' }, /username must not contain ":"/],
      [{ password: '' }, /authConfig\.password is required/],
    ];
    for (const [patch, re] of cases) {
      let message = '';
      try {
        loginBasicAuthHeader({ ...wazuhAuth, ...patch } as LoginTokenAuthConfig);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(re);
      expect(message).not.toContain(PASSWORD);
    }
    expect(loginBasicAuthHeader({ ...wazuhAuth, passwordHashing: { scheme: 'none' } })?.header).toBe(`Basic ${ENCODED}`);
    expect(loginBasicAuthHeader({ ...wazuhAuth, loginBasicAuth: false })).toBeUndefined();
  });

  it('encodes non-ASCII credentials as UTF-8', () => {
    const h = loginBasicAuthHeader({ ...wazuhAuth, username: 'jos\u00e9', password: 'p\u00e4ss' })!.header;
    expect(Buffer.from(h.replace(/^Basic /, ''), 'base64').toString('utf8')).toBe('jos\u00e9:p\u00e4ss');
  });
});

/**
 * A login that is refused answers 200 with the reason in the body. Reporting
 * "token not found at <our json path>" describes our own configuration and
 * hides theirs, which is what thirteen Sorare failures looked like.
 */
describe('LoginTokenService - form-encoded client-credentials login with ${uuid} headers (Walmart pattern)', () => {
  let service: LoginTokenService;
  const SECRET = ['cs', 'y'.repeat(10)].join('');
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const walmartAuth: LoginTokenAuthConfig = {
    loginUrl: 'https://marketplace.walmartapis.com/v3/token',
    loginMethod: 'POST',
    loginBasicAuth: true,
    username: 'client-id-1',
    password: SECRET,
    loginBody: 'grant_type=client_credentials',
    loginHeaders: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'WM_SVC.NAME': 'AnythingMCP',
      'WM_QOS.CORRELATION_ID': '${uuid}',
    },
    tokenJsonPath: 'access_token',
    tokenTTLSeconds: 900,
    headerName: 'WM_SEC.ACCESS_TOKEN',
    headerTemplate: '${token}',
    extraHeaders: { 'WM_SVC.NAME': 'AnythingMCP', 'WM_QOS.CORRELATION_ID': '${uuid}', 'X-Trace': 'a-${uuid}' },
  };
  const axiosMock = () => mockedAxios as unknown as jest.Mock;

  beforeEach(() => {
    const mockPrisma = {
      connectorAuthCache: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    } as any;
    service = new LoginTokenService(mockPrisma, { get: jest.fn().mockReturnValue('test-encryption-key-32-chars-ok!') } as any);
    jest.clearAllMocks();
  });

  it('posts the string body as is, with the form content type and a fresh correlation id', async () => {
    axiosMock().mockResolvedValue({ data: { access_token: 'tok-1', token_type: 'Bearer', expires_in: 900 }, headers: {} });
    const bundle = await service.getToken(walmartAuth, 'conn-walmart');
    const call = axiosMock().mock.calls[0][0];
    expect(call.data).toBe('grant_type=client_credentials');
    expect(call.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(call.headers.Authorization).toBe(`Basic ${Buffer.from(`client-id-1:${SECRET}`).toString('base64')}`);
    expect(call.headers['WM_QOS.CORRELATION_ID']).toMatch(UUID_RE);
    expect(bundle.token).toBe('tok-1');
  });

  it('puts the token in its own header and draws one new UUID per request', () => {
    const first: any = { headers: {} };
    const second: any = { headers: {} };
    injectLoginTokenHeaders(first, walmartAuth, 'tok-1');
    injectLoginTokenHeaders(second, walmartAuth, 'tok-1');
    expect(first.headers['WM_SEC.ACCESS_TOKEN']).toBe('tok-1');
    expect(first.headers.Authorization).toBeUndefined();
    expect(first.headers['WM_QOS.CORRELATION_ID']).toMatch(UUID_RE);
    expect(first.headers['X-Trace']).toBe(`a-${first.headers['WM_QOS.CORRELATION_ID']}`);
    expect(second.headers['WM_QOS.CORRELATION_ID']).toMatch(UUID_RE);
    expect(second.headers['WM_QOS.CORRELATION_ID']).not.toBe(first.headers['WM_QOS.CORRELATION_ID']);
  });
});

describe('LoginTokenService - XML login (Fnac Darty pattern)', () => {
  let service: LoginTokenService;
  // Built at runtime so no literal looks like a real credential.
  const KEY = ['k', 'e'.repeat(6), '&<y>'].join('');
  const TOKEN = '61DF8A84-4465-7D36-20A4-00F941207026';
  const xmlAuth: LoginTokenAuthConfig = {
    loginUrl: 'https://vendeur.fnac.com/api.php/auth',
    loginMethod: 'POST',
    loginBodyFormat: 'xml',
    loginBody:
      '<?xml version="1.0" encoding="utf-8"?><auth xmlns="http://www.fnac.com/schemas/mp-dialog.xsd">' +
      '<partner_id>${username}</partner_id><shop_id>${aud}</shop_id><key>${password}</key></auth>',
    username: 'PARTNER-1',
    password: KEY,
    aud: 'SHOP "A"',
    loginResponseFormat: 'xml',
    tokenJsonPath: 'auth_response.token',
    expiryJsonPath: 'auth_response.validity',
    expiryFormat: 'iso8601',
    tokenTTLSeconds: 900,
    tokenPlacement: 'body',
  };
  const answer = (validity: string) =>
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<auth_response status="OK" xmlns="http://www.fnac.com/schemas/mp-dialog.xsd">\n' +
    `  <token>${TOKEN}</token>\n  <validity>${validity}</validity>\n  <version>2.6.0</version>\n</auth_response>`;
  const axiosMock = () => mockedAxios as unknown as jest.Mock;

  beforeEach(() => {
    const mockPrisma = {
      connectorAuthCache: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    } as any;
    service = new LoginTokenService(mockPrisma, { get: jest.fn().mockReturnValue('test-encryption-key-32-chars-ok!') } as any);
    jest.clearAllMocks();
  });

  it('reads the token and its expiry from an XML answer declared as text/xml', async () => {
    const validity = new Date(Date.now() + 40 * 60 * 1000).toISOString();
    axiosMock().mockResolvedValue({ data: answer(validity), headers: { 'content-type': 'text/xml; charset=UTF-8' } });
    const bundle = await service.getToken(xmlAuth, 'conn-fnac');
    expect(bundle.token).toBe(TOKEN);
    expect(bundle.expiresAt).toBe(Date.parse(validity));
    // The shop id stays available as ${aud}.
    expect(bundle.aud).toBe('SHOP "A"');
  });

  it('parses an XML answer that carries no XML content type but starts with <', async () => {
    axiosMock().mockResolvedValue({ data: `\n  ${answer('2031-04-01T18:04:13+02:00')}`, headers: { 'content-type': 'text/html' } });
    const bundle = await service.getToken(xmlAuth, 'conn-fnac');
    expect(bundle.token).toBe(TOKEN);
    expect(bundle.expiresAt).toBe(Date.parse('2031-04-01T18:04:13+02:00'));
  });

  it('leaves an XML answer as text without loginResponseFormat, as before', async () => {
    const { loginResponseFormat: _format, ...plain } = xmlAuth;
    axiosMock().mockResolvedValue({ data: answer('2031-04-01T18:04:13+02:00'), headers: { 'content-type': 'text/xml' } });
    await expect(service.getToken(plain, 'conn-fnac')).rejects.toThrow(/token not found at "auth_response\.token"/);
  });

  it('still reads a JSON answer with loginResponseFormat xml', async () => {
    axiosMock().mockResolvedValue({ data: { auth_response: { token: 'json-token' } }, headers: { 'content-type': 'application/json' } });
    const bundle = await service.getToken(xmlAuth, 'conn-fnac');
    expect(bundle.token).toBe('json-token');
  });

  it("reports the service's own refusal when the XML answer carries an error instead of a token", async () => {
    axiosMock().mockResolvedValue({
      data:
        '<?xml version="1.0" encoding="UTF-8" ?>\n<auth_response status="ERROR" xmlns="http://www.fnac.com/schemas/mp-dialog.xsd">\n' +
        '    <error severity="ERROR" code="ERR_097">Authentication failed : one of the parameters (partner_id, key, shop_id) is invalid</error>\n</auth_response>',
      headers: { 'content-type': 'text/xml; charset=UTF-8' },
    });
    await expect(service.getToken(xmlAuth, 'conn-fnac')).rejects.toThrow(
      'LOGIN_TOKEN: the service refused the login — ERR_097: Authentication failed : one of the parameters (partner_id, key, shop_id) is invalid',
    );
  });

  it('sends the XML login body with every value escaped and labels it as XML', async () => {
    axiosMock().mockResolvedValue({ data: answer('2031-04-01T18:04:13+02:00'), headers: { 'content-type': 'text/xml' } });
    await service.getToken(xmlAuth, 'conn-fnac');
    const call = axiosMock().mock.calls[0][0];
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://vendeur.fnac.com/api.php/auth');
    expect(call.data).toBe(
      '<?xml version="1.0" encoding="utf-8"?><auth xmlns="http://www.fnac.com/schemas/mp-dialog.xsd">' +
        '<partner_id>PARTNER-1</partner_id><shop_id>SHOP &quot;A&quot;</shop_id><key>keeeeee&amp;&lt;y&gt;</key></auth>',
    );
    expect(call.headers['Content-Type']).toBe('application/xml; charset=utf-8');
  });

  it("keeps the adapter's own login Content-Type, in any spelling", async () => {
    for (const [name, value] of [
      ['Content-Type', 'text/xml; charset=utf-8'],
      ['content-type', 'text/xml'],
    ]) {
      jest.clearAllMocks();
      axiosMock().mockResolvedValue({ data: answer('2031-04-01T18:04:13+02:00'), headers: { 'content-type': 'text/xml' } });
      await service.forceRelogin({ ...xmlAuth, loginHeaders: { [name]: value } }, 'conn-fnac');
      const sent = axiosMock().mock.calls[0][0].headers as Record<string, string>;
      const types = Object.entries(sent).filter(([k]) => k.toLowerCase() === 'content-type');
      expect(types).toEqual([[name, value]]);
    }
  });

  it('sends a string loginBody unescaped and as JSON without loginBodyFormat, as before', async () => {
    const { loginBodyFormat: _format, ...plain } = xmlAuth;
    axiosMock().mockResolvedValue({ data: answer('2031-04-01T18:04:13+02:00'), headers: { 'content-type': 'text/xml' } });
    await service.getToken(plain, 'conn-fnac');
    const call = axiosMock().mock.calls[0][0];
    expect(call.data).toContain(`<key>${KEY}</key>`);
    expect(call.data).toContain('<shop_id>SHOP "A"</shop_id>');
    expect(call.headers['Content-Type']).toBe('application/json');
  });

  it('ignores loginBodyFormat for a structured loginBody', async () => {
    axiosMock().mockResolvedValue({ data: answer('2031-04-01T18:04:13+02:00'), headers: { 'content-type': 'text/xml' } });
    await service.getToken({ ...xmlAuth, loginBody: { key: '${password}' } }, 'conn-fnac');
    const call = axiosMock().mock.calls[0][0];
    expect(call.data).toEqual({ key: KEY });
    expect(call.headers['Content-Type']).toBe('application/json');
  });

  it('sends no token header for tokenPlacement body, but keeps extraHeaders', () => {
    const request: any = { headers: { 'Content-Type': 'text/xml' } };
    injectLoginTokenHeaders(request, { ...xmlAuth, extraHeaders: { 'X-Shop': '${aud}' } }, TOKEN, 'SHOP');
    expect(request.headers).toEqual({ 'Content-Type': 'text/xml', 'X-Shop': 'SHOP' });
    const header: any = { headers: {} };
    injectLoginTokenHeaders(header, { ...xmlAuth, tokenPlacement: 'header' }, TOKEN);
    expect(header.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });
});

describe('XML login helpers', () => {
  it('renderXmlLoginBody escapes values, empties unknown names and never reads the prototype', () => {
    expect(renderXmlLoginBody('<a k="${k}">${v}</a><b>${missing}</b><c>${constructor}</c>', { k: '"q"', v: 'Tom & Jerry <3' })).toBe(
      '<a k="&quot;q&quot;">Tom &amp; Jerry &lt;3</a><b></b><c></c>',
    );
  });

  it('parseXmlLoginAnswer hoists attributes, drops namespace prefixes and keeps values as strings', () => {
    expect(
      parseXmlLoginAnswer({
        data: '<m:auth_response xmlns:m="urn:x" status="OK"><m:token>0810</m:token></m:auth_response>',
        headers: { 'content-type': 'application/xml' },
      }),
    ).toMatchObject({ auth_response: { status: 'OK', token: '0810' } });
  });

  it('parseXmlLoginAnswer returns anything that is not an XML document as it arrived', () => {
    const object = { token: 't' };
    expect(parseXmlLoginAnswer({ data: object, headers: {} })).toBe(object);
    expect(parseXmlLoginAnswer({ data: 'plain-token', headers: { 'content-type': 'text/plain' } })).toBe('plain-token');
    expect(parseXmlLoginAnswer({ data: 'not xml at all', headers: { 'content-type': 'text/xml' } })).toBe('not xml at all');
    expect(parseXmlLoginAnswer({ data: 'plain-token' })).toBe('plain-token');
  });

  it('extractXmlLoginRefusal reads the first error element, with its code when there is one', () => {
    expect(extractXmlLoginRefusal({ auth_response: { status: 'ERROR', error: { '#text': 'Bad key', code: 'ERR_097', severity: 'ERROR' } } })).toBe('ERR_097: Bad key');
    expect(extractXmlLoginRefusal({ r: { error: [{ '#text': 'First' }, { '#text': 'Second', code: 'E2' }] } })).toBe('First');
    expect(extractXmlLoginRefusal({ auth_response: { status: 'OK' } })).toBeNull();
    expect(extractXmlLoginRefusal('text')).toBeNull();
  });
});

describe('extractLoginRefusal', () => {
  it('reads a GraphQL errors array nested under the mutation payload', () => {
    expect(
      extractLoginRefusal({
        data: { signIn: { errors: [{ message: 'Invalid email or password' }] } },
      }),
    ).toBe('Invalid email or password');
  });

  it('reads a root-level GraphQL errors array', () => {
    expect(
      extractLoginRefusal({ errors: [{ message: 'Rate limited' }] }),
    ).toBe('Rate limited');
  });

  it('joins several messages', () => {
    expect(
      extractLoginRefusal({ errors: [{ message: 'a' }, { message: 'b' }] }),
    ).toBe('a; b');
  });

  it('reads plain-string error shapes', () => {
    expect(extractLoginRefusal({ error_description: 'bad creds' })).toBe(
      'bad creds',
    );
    expect(extractLoginRefusal({ error: 'unauthorized' })).toBe('unauthorized');
    expect(extractLoginRefusal({ detail: { message: 'nope' } })).toBe('nope');
  });

  it('returns null when there is nothing to report', () => {
    // The caller must then fall back to naming the json path — saying
    // "the service refused the login — null" would be worse than either.
    expect(extractLoginRefusal({ data: { signIn: { currentUser: {} } } })).toBeNull();
    expect(extractLoginRefusal(null)).toBeNull();
    expect(extractLoginRefusal('a string')).toBeNull();
    expect(extractLoginRefusal({ errors: [] })).toBeNull();
  });

  it('survives a cyclic body without recursing forever', () => {
    const body: Record<string, unknown> = { a: {} };
    (body.a as Record<string, unknown>).self = body;
    expect(extractLoginRefusal(body)).toBeNull();
  });
});

/**
 * Two of the shipped adapters log in over GET, which is the shape with the
 * sharp edge: LoginTokenService uses `loginUrl` verbatim (a `${username}`
 * written there is sent literally) and, when no `loginBody` is given, turns
 * every template param — including the password — into a query parameter.
 *
 * Both of those were live bugs in these adapters before this test existed, so
 * the real authConfigs are driven here rather than a paraphrase of them.
 */
describe('shipped GET-login adapters build the request they intend', () => {
  let service: LoginTokenService;
  let mockPrisma: any;
  const encryptionKey = 'test-encryption-key-32-chars-ok!';

  const resolve = (value: unknown, env: Record<string, string>): any => {
    if (typeof value === 'string') {
      return value.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => env[k] ?? _m);
    }
    if (Array.isArray(value)) return value.map((v) => resolve(v, env));
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, resolve(v, env)]),
      );
    }
    return value;
  };

  beforeEach(() => {
    mockPrisma = {
      connectorAuthCache: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    service = new LoginTokenService(
      mockPrisma,
      { get: jest.fn().mockReturnValue(encryptionKey) } as any,
    );
    jest.clearAllMocks();
  });

  it('glpi sends a revocable user token in a header and nothing in the URL', async () => {
    const adapter = require('../../adapters/intl/glpi.json');
    const cfg = resolve(adapter.connector.authConfig, {
      GLPI_URL: 'https://glpi.example.test',
      GLPI_APP_TOKEN: 'app-tok-111',
      GLPI_USER_TOKEN: 'user-tok-222',
    }) as LoginTokenAuthConfig;

    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: { session_token: 'sess-abc' },
      headers: {},
    });

    const bundle = await service.getToken(cfg);
    expect(bundle.token).toBe('sess-abc');

    const req = (mockedAxios as unknown as jest.Mock).mock.calls[0][0];
    expect(req.method).toBe('GET');
    expect(req.url).toBe('https://glpi.example.test/apirest.php/initSession');
    expect(req.headers.Authorization).toBe('user_token user-tok-222');
    expect(req.headers['App-Token']).toBe('app-tok-111');
    // The empty loginBody is what keeps the credential out of the query
    // string — and therefore out of the web server's access log.
    expect(req.params).toEqual({});
    expect(JSON.stringify(req.params ?? {})).not.toContain('user-tok-222');
  });

  it('synology interpolates the account and password into the query DSM reads', async () => {
    const adapter = require('../../adapters/intl/synology.json');
    const cfg = resolve(adapter.connector.authConfig, {
      SYNOLOGY_URL: 'https://nas.example.test:5001',
      SYNOLOGY_USERNAME: 'amcpbot',
      SYNOLOGY_PASSWORD: 'nas@pw:9',
    }) as LoginTokenAuthConfig;

    (mockedAxios as unknown as jest.Mock).mockResolvedValue({
      data: { success: true, data: { sid: 'sid-xyz' } },
      headers: {},
    });

    const bundle = await service.getToken(cfg);
    expect(bundle.token).toBe('sid-xyz');

    const req = (mockedAxios as unknown as jest.Mock).mock.calls[0][0];
    expect(req.method).toBe('GET');
    // No placeholder survives into the URL: loginUrl is never interpolated.
    expect(req.url).toBe('https://nas.example.test:5001/webapi/auth.cgi');
    expect(req.url).not.toContain('${');
    expect(req.params).toMatchObject({
      api: 'SYNO.API.Auth',
      method: 'login',
      account: 'amcpbot',
      passwd: 'nas@pw:9',
      format: 'sid',
    });
  });
});
