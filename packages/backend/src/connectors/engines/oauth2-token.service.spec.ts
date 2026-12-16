import { OAuth2TokenService } from './oauth2-token.service';
import { PrismaService } from '../../common/prisma.service';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { generateKeyPairSync, verify } from 'crypto';
import { encrypt, decrypt } from '../../common/crypto/encryption.util';
import * as etsyAdapter from '../../adapters/intl/etsy.json';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('OAuth2TokenService', () => {
  let service: OAuth2TokenService;
  let mockPrisma: any;
  let mockConfigService: jest.Mocked<ConfigService>;

  const encryptionKey = 'test-encryption-key-32-chars!!!!';

  beforeEach(() => {
    mockPrisma = {
      connector: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };

    mockConfigService = {
      get: jest.fn().mockReturnValue(encryptionKey),
    } as any;

    service = new OAuth2TokenService(mockPrisma, mockConfigService);
    jest.clearAllMocks();
    // Re-mock configService.get since clearAllMocks resets it
    mockConfigService.get.mockReturnValue(encryptionKey);
  });

  describe('getAccessToken', () => {
    it('should return accessToken from authConfig when no cached token and no expiry info', async () => {
      // No expiresAt, no refreshToken → returns stored token (no refresh attempt)
      const result = await service.getAccessToken(
        { accessToken: 'stored-token' },
        'conn-1',
      );
      expect(result).toBe('stored-token');
    });

    it('should return empty string when no accessToken in authConfig', async () => {
      const result = await service.getAccessToken({}, 'conn-1');
      expect(result).toBe('');
    });

    it('should return cached token when well within validity', async () => {
      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'refreshed-token',
          expires_in: 3600,
        },
      });

      await service.refreshToken(
        {
          tokenUrl: 'https://auth/token',
          refreshToken: 'rt-123',
        },
        'conn-1',
      );

      const result = await service.getAccessToken(
        { accessToken: 'old-token', tokenUrl: 'https://auth/token' },
        'conn-1',
      );
      expect(result).toBe('refreshed-token');
    });

    it('should proactively refresh when token is near expiry', async () => {
      // First, populate the cache with a one-hour token
      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'first-token',
          expires_in: 3600,
        },
      });

      await service.refreshToken(
        { tokenUrl: 'https://auth/token', refreshToken: 'rt-123' },
        'conn-1',
      );
      // ...that now has 2 minutes left, inside the 5-minute window
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 58 * 60 * 1000);

      // Now mock the second refresh
      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'proactively-refreshed',
          expires_in: 3600,
        },
      });

      const result = await service.getAccessToken(
        {
          accessToken: 'old-token',
          tokenUrl: 'https://auth/token',
          refreshToken: 'rt-123',
        },
        'conn-1',
      );

      expect(result).toBe('proactively-refreshed');
      // Two POST calls total: initial + proactive
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
      clock.mockRestore();
    });

    it('should proactively refresh when authConfig.expiresAt is near expiry', async () => {
      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'proactive-token',
          expires_in: 3600,
        },
      });

      const result = await service.getAccessToken(
        {
          accessToken: 'old-token',
          tokenUrl: 'https://auth/token',
          refreshToken: 'rt-123',
          expiresAt: Date.now() + 60000, // 1 minute — within 5-min buffer
        },
        'conn-1',
      );

      expect(result).toBe('proactive-token');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('should fall back to stored token when proactive refresh fails', async () => {
      mockedAxios.post.mockRejectedValue(new Error('Network error'));

      const result = await service.getAccessToken(
        {
          accessToken: 'stored-token',
          tokenUrl: 'https://auth/token',
          refreshToken: 'rt-123',
          expiresAt: Date.now() + 60000, // near expiry
        },
        'conn-1',
      );

      expect(result).toBe('stored-token');
    });

    it('should deduplicate concurrent refresh calls (mutex)', async () => {
      let resolveRefresh: (value: any) => void;
      const refreshPromise = new Promise((resolve) => {
        resolveRefresh = resolve;
      });

      mockedAxios.post.mockImplementation(() => refreshPromise as any);

      const authConfig = {
        accessToken: 'old-token',
        tokenUrl: 'https://auth/token',
        refreshToken: 'rt-123',
        expiresAt: Date.now() - 1000, // expired
      };

      // Launch two concurrent getAccessToken calls
      const p1 = service.getAccessToken(authConfig, 'conn-1');
      const p2 = service.getAccessToken(authConfig, 'conn-1');

      // Resolve the single refresh
      resolveRefresh!({
        data: {
          access_token: 'deduped-token',
          expires_in: 3600,
        },
      });

      const [r1, r2] = await Promise.all([p1, p2]);

      // Both should get the same token
      expect(r1).toBe('deduped-token');
      expect(r2).toBe('deduped-token');
      // Only one POST call should have been made
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('refreshToken', () => {
    it('should POST to tokenUrl with grant_type=refresh_token', async () => {
      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'new-at',
          expires_in: 3600,
        },
      });

      const result = await service.refreshToken({
        tokenUrl: 'https://auth.example.com/token',
        refreshToken: 'rt-abc',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      });

      expect(result).toBe('new-at');
      expect(mockedAxios.post).toHaveBeenCalledWith(
        'https://auth.example.com/token',
        expect.stringContaining('grant_type=refresh_token'),
        expect.objectContaining({
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 10000,
        }),
      );

      // Verify client_id and client_secret are included
      const postedBody = mockedAxios.post.mock.calls[0][1] as string;
      expect(postedBody).toContain('client_id=client-id');
      expect(postedBody).toContain('client_secret=client-secret');
    });

    it('renews at refreshUrl when the provider has a separate refresh endpoint (Worksection)', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'ws-at', refresh_token: 'ws-rt2', expires_in: 86400 },
      });

      const result = await service.refreshToken({
        tokenUrl: 'https://worksection.com/oauth2/token',
        refreshUrl: 'https://worksection.com/oauth2/refresh',
        refreshToken: 'ws-rt',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      });

      expect(result).toBe('ws-at');
      const [url, body] = mockedAxios.post.mock.calls[0] as any;
      expect(url).toBe('https://worksection.com/oauth2/refresh');
      expect(body).toContain('grant_type=refresh_token');
      expect(body).toContain('refresh_token=ws-rt');
      expect(body).toContain('client_id=client-id');
      expect(body).toContain('client_secret=client-secret');
    });

    it('ignores refreshUrl for a machine grant, which always asks the token endpoint', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'cc-at', expires_in: 3600 } });

      await service.refreshToken({
        grant: 'client_credentials',
        tokenUrl: 'https://auth.example.com/token',
        refreshUrl: 'https://auth.example.com/refresh',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      });

      expect(mockedAxios.post.mock.calls[0][0]).toBe('https://auth.example.com/token');
    });

    it('should return null when tokenUrl is missing', async () => {
      const result = await service.refreshToken({
        refreshToken: 'rt-abc',
      });
      expect(result).toBeNull();
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('should return null when refreshToken is missing', async () => {
      const result = await service.refreshToken({
        tokenUrl: 'https://auth/token',
      });
      expect(result).toBeNull();
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('should return null when token endpoint returns no access_token', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { error: 'invalid_grant' },
      });

      const result = await service.refreshToken({
        tokenUrl: 'https://auth/token',
        refreshToken: 'rt-expired',
      });
      expect(result).toBeNull();
    });

    it('should return null on network error', async () => {
      mockedAxios.post.mockRejectedValue(new Error('Network error'));

      const result = await service.refreshToken({
        tokenUrl: 'https://auth/token',
        refreshToken: 'rt-abc',
      });
      expect(result).toBeNull();
    });

    it('should cache the refreshed token', async () => {
      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'cached-token',
          expires_in: 3600,
        },
      });

      await service.refreshToken(
        { tokenUrl: 'https://auth/token', refreshToken: 'rt' },
        'conn-1',
      );

      // Should return cached token, not the one from authConfig
      const token = await service.getAccessToken(
        { accessToken: 'old', tokenUrl: 'https://auth/token' },
        'conn-1',
      );
      expect(token).toBe('cached-token');
    });

    it('should persist refreshed token to DB when connectorId is provided', async () => {
      const authConfigObj = {
        accessToken: 'old-at',
        refreshToken: 'old-rt',
        tokenUrl: 'https://auth/token',
      };

      mockPrisma.connector.findUnique.mockResolvedValue({
        authConfig: encrypt(JSON.stringify(authConfigObj), encryptionKey),
      } as any);
      mockPrisma.connector.update.mockResolvedValue({} as any);

      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'new-at',
          expires_in: 3600,
          refresh_token: 'new-rt',
        },
      });

      await service.refreshToken(
        { tokenUrl: 'https://auth/token', refreshToken: 'old-rt' },
        'conn-42',
      );

      expect(mockPrisma.connector.findUnique).toHaveBeenCalledWith({
        where: { id: 'conn-42' },
        select: { authConfig: true },
      });
      expect(mockPrisma.connector.update).toHaveBeenCalledWith({
        where: { id: 'conn-42' },
        data: { authConfig: expect.any(String) },
      });
    });

    it('should not persist to DB when connectorId is not provided', async () => {
      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'new-at',
          expires_in: 3600,
        },
      });

      await service.refreshToken({
        tokenUrl: 'https://auth/token',
        refreshToken: 'rt',
      });

      expect(mockPrisma.connector.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.connector.update).not.toHaveBeenCalled();
    });

    it('should use original refreshToken if provider does not return a new one', async () => {
      const authConfigObj = {
        accessToken: 'old-at',
        refreshToken: 'original-rt',
        tokenUrl: 'https://auth/token',
      };

      mockPrisma.connector.findUnique.mockResolvedValue({
        authConfig: encrypt(JSON.stringify(authConfigObj), encryptionKey),
      } as any);
      mockPrisma.connector.update.mockResolvedValue({} as any);

      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: 'new-at',
          expires_in: 3600,
          // No refresh_token returned — should keep original
        },
      });

      await service.refreshToken(
        { tokenUrl: 'https://auth/token', refreshToken: 'original-rt' },
        'conn-1',
      );

      expect(mockPrisma.connector.update).toHaveBeenCalled();
    });
  });

  describe('MCP bridges', () => {
    it('sends the RFC 8707 resource on refresh, and no secret for a public client', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'new', expires_in: 3600 } });

      await service.refreshToken({
        tokenUrl: 'https://access.stripe.com/mcp/oauth2/token',
        refreshToken: 'rt',
        clientId: 'pub-1',
        clientSecret: 'leftover',
        tokenAuthMethod: 'none',
        resource: 'https://mcp.stripe.com',
      });

      const form = new URLSearchParams(String(mockedAxios.post.mock.calls[0][1]));
      expect(form.get('grant_type')).toBe('refresh_token');
      expect(form.get('resource')).toBe('https://mcp.stripe.com');
      expect(form.get('client_id')).toBe('pub-1');
      expect(form.get('client_secret')).toBeNull();
    });

    it('sends no resource for a connector that was not authorized with one', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'new', expires_in: 3600 } });
      await service.refreshToken({ tokenUrl: 'https://x.example/token', refreshToken: 'rt', clientId: 'c', clientSecret: 's' });
      const form = new URLSearchParams(String(mockedAxios.post.mock.calls[0][1]));
      expect(form.has('resource')).toBe(false);
      expect(form.get('client_secret')).toBe('s');
    });
  });

  describe('client_credentials grant', () => {
    it('posts grant_type=client_credentials with HTTP Basic auth header', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 's4-at', expires_in: 3600 },
      });

      const token = await service.refreshToken({
        grant: 'client_credentials',
        tokenUrl:
          'https://my300000.authentication.eu10.hana.ondemand.com/oauth/token',
        clientId: 'my-client-id',
        clientSecret: 'my-client-secret',
        scope: 'API_BUSINESS_PARTNER_0001',
      });

      expect(token).toBe('s4-at');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      const [url, body, opts] = mockedAxios.post.mock.calls[0] as any;
      expect(url).toContain('hana.ondemand.com');
      expect(body).toContain('grant_type=client_credentials');
      expect(body).toContain('scope=API_BUSINESS_PARTNER_0001');
      // Critical: client creds in Basic header, NOT in body.
      const expectedBasic =
        'Basic ' +
        Buffer.from('my-client-id:my-client-secret').toString('base64');
      expect(opts.headers.Authorization).toBe(expectedBasic);
      expect(body).not.toContain('client_id=');
      expect(body).not.toContain('client_secret=');
    });

    it('sends client credentials as form fields when tokenAuthMethod is client_secret_post (Amadeus)', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'amadeus-at', expires_in: 1799 },
      });

      const token = await service.refreshToken({
        grant: 'client_credentials',
        tokenAuthMethod: 'client_secret_post',
        tokenUrl: 'https://api.amadeus.com/v1/security/oauth2/token',
        clientId: 'api-key',
        clientSecret: 'api-secret',
      });

      expect(token).toBe('amadeus-at');
      const [, body, opts] = mockedAxios.post.mock.calls[0] as any;
      expect(new URLSearchParams(body)).toEqual(
        new URLSearchParams(
          'grant_type=client_credentials&client_id=api-key&client_secret=api-secret',
        ),
      );
      expect(opts.headers['Content-Type']).toBe(
        'application/x-www-form-urlencoded',
      );
      expect(opts.headers.Authorization).toBeUndefined();
    });

    it('returns null when client_credentials grant lacks clientId/Secret', async () => {
      const token = await service.refreshToken({
        grant: 'client_credentials',
        tokenUrl: 'https://example.com/oauth/token',
      });
      expect(token).toBeNull();
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('client_credentials path is reachable from getAccessToken without a refreshToken', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'fresh', expires_in: 3600 },
      });

      const token = await service.getAccessToken({
        grant: 'client_credentials',
        tokenUrl: 'https://example.com/oauth/token',
        clientId: 'id',
        clientSecret: 'secret',
      });

      expect(token).toBe('fresh');
    });

    it("forwards the adapter's User-Agent to the token request, and nothing else from extraHeaders", async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'rd', expires_in: 3600 },
      });

      await service.refreshToken({
        grant: 'client_credentials',
        tokenUrl: 'https://www.reddit.com/api/v1/access_token',
        clientId: 'id',
        clientSecret: 'secret',
        extraHeaders: {
          'User-Agent': 'web:anythingmcp:v1 (by /u/anythingmcp)',
          'x-api-key': 'belongs-to-the-api',
        },
      });

      const [, , opts] = mockedAxios.post.mock.calls[0] as any;
      expect(opts.headers['User-Agent']).toBe(
        'web:anythingmcp:v1 (by /u/anythingmcp)',
      );
      expect(opts.headers['x-api-key']).toBeUndefined();
    });

    it('sends the User-Agent on a refresh_token grant too', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'rd', expires_in: 3600 },
      });

      await service.refreshToken({
        tokenUrl: 'https://www.reddit.com/api/v1/access_token',
        refreshToken: 'rt',
        clientId: 'id',
        clientSecret: 'secret',
        tokenAuthMethod: 'client_secret_basic',
        extraHeaders: { 'User-Agent': 'web:anythingmcp:v1 (by /u/anythingmcp)' },
      });

      const [, , opts] = mockedAxios.post.mock.calls[0] as any;
      expect(opts.headers['User-Agent']).toBe('web:anythingmcp:v1 (by /u/anythingmcp)');
    });

    it("falls back to the User-Agent in the connector's own headers, as the API calls send it", async () => {
      mockPrisma.connector.findUnique.mockResolvedValue({
        authConfig: encrypt(
          JSON.stringify({ tokenUrl: 'https://auth.example/token', refreshToken: 'rt' }),
          encryptionKey,
        ),
        envVars: { VER: '3' },
        headers: { 'user-agent': 'example-client/{{VER}}', Accept: 'application/json' },
      });
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'x', expires_in: 3600 } });

      await service.refreshToken({ tokenUrl: 'https://auth.example/token', refreshToken: 'rt' }, 'conn-ua');

      const [, , opts] = mockedAxios.post.mock.calls[0] as any;
      expect(opts.headers['User-Agent']).toBe('example-client/3');
      expect(opts.headers.Accept).toBeUndefined();
    });

    it('throws what the token endpoint said instead of sending an empty bearer', async () => {
      // Reddit's real answer to a wrong client ID/secret.
      mockedAxios.post.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 401'), {
          response: { status: 401, data: { message: 'Unauthorized', error: 401 } },
        }),
      );

      const call = service.getAccessToken(
        {
          grant: 'client_credentials',
          tokenUrl: 'https://www.reddit.com/api/v1/access_token',
          clientId: 'wrong-id',
          clientSecret: 'wrong-secret',
        },
        'conn-rd',
      );

      await expect(call).rejects.toMatchObject({
        status: 401,
        message: expect.stringContaining(
          'could not obtain an access token from www.reddit.com (HTTP 401: Unauthorized)',
        ),
      });
      await expect(call).rejects.not.toThrow(/wrong-secret|wrong-id/);
    });

    it('still falls back to a stored token when a client_credentials refresh fails', async () => {
      mockedAxios.post.mockRejectedValue(new Error('ETIMEDOUT'));

      const token = await service.getAccessToken({
        grant: 'client_credentials',
        tokenUrl: 'https://example.com/oauth/token',
        clientId: 'id',
        clientSecret: 'secret',
        accessToken: 'persisted-at',
      });

      expect(token).toBe('persisted-at');
    });
  });

  describe('client_credentials with tokenRequestMethod GET (Flipkart)', () => {
    // Flipkart documents its token request only as a GET: grant_type and
    // scope in the query string, the application id and secret as HTTP Basic.
    const flipkart = (extra: Record<string, unknown> = {}) => ({
      grant: 'client_credentials',
      tokenUrl: 'https://api.flipkart.net/oauth-service/oauth/token',
      tokenAuthMethod: 'client_secret_basic',
      tokenRequestMethod: 'GET',
      clientId: 'app-id',
      clientSecret: 'app-secret',
      scope: 'Seller_Api',
      ...extra,
    });
    const basic = 'Basic ' + Buffer.from('app-id:app-secret').toString('base64');

    it('sends a GET with the parameters in the query and the client as HTTP Basic', async () => {
      mockedAxios.get.mockResolvedValue({
        data: { access_token: 'fk-at', token_type: 'bearer', expires_in: 3330779 },
      });

      expect(await service.refreshToken(flipkart())).toBe('fk-at');

      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
      const [url, opts] = mockedAxios.get.mock.calls[0] as any;
      expect(url).toBe(
        'https://api.flipkart.net/oauth-service/oauth/token?grant_type=client_credentials&scope=Seller_Api',
      );
      expect(opts.headers.Authorization).toBe(basic);
      expect(opts.headers['Content-Type']).toBeUndefined();
      expect(opts.data).toBeUndefined();
    });

    it('keeps a query the token URL already has, and reads the method in any case', async () => {
      mockedAxios.get.mockResolvedValue({ data: { access_token: 'at', expires_in: 60 } });

      await service.refreshToken(
        flipkart({ tokenUrl: 'https://example.com/token?tenant=7', tokenRequestMethod: 'get', scope: undefined }),
      );

      expect((mockedAxios.get.mock.calls[0] as any)[0]).toBe(
        'https://example.com/token?tenant=7&grant_type=client_credentials',
      );
    });

    it('never puts the secret into the URL, even with client_secret_post', async () => {
      mockedAxios.get.mockResolvedValue({ data: { access_token: 'at', expires_in: 60 } });

      await service.refreshToken(flipkart({ tokenAuthMethod: 'client_secret_post' }));

      const [url, opts] = mockedAxios.get.mock.calls[0] as any;
      expect(url).not.toContain('app-secret');
      expect(url).not.toContain('client_id');
      expect(opts.headers.Authorization).toBe(basic);
    });

    it('caches the token like the POST request does', async () => {
      mockedAxios.get.mockResolvedValue({ data: { access_token: 'fk-at', expires_in: 3330779 } });

      expect(await service.getAccessToken(flipkart(), 'conn-fk')).toBe('fk-at');
      expect(await service.getAccessToken(flipkart(), 'conn-fk')).toBe('fk-at');
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    });

    it('is ignored for the password and refresh-token grants, which stay a POST', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'at', expires_in: 60 } });

      await service.refreshToken({
        grant: 'password',
        tokenUrl: 'https://example.com/token',
        tokenRequestMethod: 'GET',
        username: 'u',
        password: 'p',
      });
      await service.refreshToken({
        tokenUrl: 'https://example.com/token',
        tokenRequestMethod: 'GET',
        refreshToken: 'rt',
        clientId: 'c',
        clientSecret: 's',
      });

      expect(mockedAxios.get).not.toHaveBeenCalled();
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });

    it('names the media type of a refusal that is not the token endpoint\'s own error', async () => {
      // A gateway or firewall page: no error / error_description / message.
      mockedAxios.get.mockRejectedValue({
        response: { status: 403, data: '<html><body>Access Denied</body></html>', headers: { 'Content-Type': 'text/html; charset=UTF-8' } },
      });

      const call = service.getAccessToken(flipkart());

      await expect(call).rejects.toThrow(
        'could not obtain an access token from api.flipkart.net (HTTP 403, answered with text/html)',
      );
      await expect(call).rejects.not.toThrow(/Access Denied|app-secret/);
    });

    it('keeps the provider\'s own words when the answer carries them', async () => {
      mockedAxios.get.mockRejectedValue({
        response: {
          status: 401,
          data: { error: 'unauthorized', error_description: 'No client with requested id: app-id' },
          headers: { 'content-type': 'application/json' },
        },
      });

      await expect(service.getAccessToken(flipkart())).rejects.toThrow(
        '(HTTP 401: unauthorized: No client with requested id: app-id)',
      );
    });

    it('reads the error_msg of the gateway in front of the token endpoint', async () => {
      // The shape Flipkart's gateway answers in, seen on its rate limit.
      mockedAxios.get.mockRejectedValue({
        response: {
          status: 429,
          data: { error_msg: 'Rate limit(req) exceeded for route' },
          headers: { 'content-type': 'application/json' },
        },
      });

      await expect(service.getAccessToken(flipkart())).rejects.toThrow(
        '(HTTP 429: Rate limit(req) exceeded for route)',
      );
    });

    it('says only the status when the refusal names no media type', async () => {
      mockedAxios.get.mockRejectedValue({ response: { status: 403, data: '' } });

      await expect(service.getAccessToken(flipkart())).rejects.toThrow(
        'could not obtain an access token from api.flipkart.net (HTTP 403)',
      );
    });
  });

  describe('password grant (Datto RMM)', () => {
    // Datto RMM: the API key and secret are the username and password, the
    // fixed client `public-client` / `public` goes in a Basic header, and the
    // token lasts 100 hours with no refresh token.
    const datto = (extra: Record<string, unknown> = {}) => ({
      grant: 'password',
      tokenUrl: 'https://merlot-api.centrastage.net/auth/oauth/token',
      clientId: 'public-client',
      clientSecret: 'public',
      username: 'api-key',
      password: 'api-secret',
      ...extra,
    });

    it('posts grant_type=password with the credentials, the client as HTTP Basic', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'datto-at', token_type: 'bearer', expires_in: 359999 },
      });

      const token = await service.refreshToken(datto());

      expect(token).toBe('datto-at');
      const [url, body, opts] = mockedAxios.post.mock.calls[0] as any;
      expect(url).toBe('https://merlot-api.centrastage.net/auth/oauth/token');
      expect(new URLSearchParams(body)).toEqual(
        new URLSearchParams('grant_type=password&username=api-key&password=api-secret'),
      );
      expect(opts.headers.Authorization).toBe(
        'Basic ' + Buffer.from('public-client:public').toString('base64'),
      );
    });

    it('gets a token on the first call, with nothing stored and no refresh token', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'first', expires_in: 359999 },
      });

      expect(await service.getAccessToken(datto(), 'conn-datto')).toBe('first');
      expect(await service.getAccessToken(datto(), 'conn-datto')).toBe('first');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('asks for a new token when the 100 hours run out, never with a refresh token', async () => {
      const start = Date.now();
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        mockedAxios.post
          .mockResolvedValueOnce({ data: { access_token: 'first', expires_in: 360000 } })
          .mockResolvedValueOnce({ data: { access_token: 'second', expires_in: 360000 } });
        // Left over from the authorization-code flow the connector used before.
        const config = datto({ refreshToken: 'stale-rt', accessToken: 'old-at' });

        expect(await service.getAccessToken(config, 'conn-datto')).toBe('first');
        now.mockReturnValue(start + 100 * 3600 * 1000 - 60 * 1000);
        expect(await service.getAccessToken(config, 'conn-datto')).toBe('second');

        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
        for (const call of mockedAxios.post.mock.calls) {
          const body = new URLSearchParams((call as any)[1]);
          expect(body.get('grant_type')).toBe('password');
          expect(body.get('refresh_token')).toBeNull();
        }
      } finally {
        now.mockRestore();
      }
    });

    it('gets a new token after a 401', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'after-401', expires_in: 360000 },
      });

      const token = await service.renewAfterRejection(datto(), 'conn-datto', Date.now());

      expect(token).toBe('after-401');
      const body = new URLSearchParams((mockedAxios.post.mock.calls[0] as any)[1]);
      expect(body.get('grant_type')).toBe('password');
    });

    it('sends the scopes typed in the connector form', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'at', expires_in: 60 } });

      await service.refreshToken(datto({ scopes: 'read write' }));

      const body = new URLSearchParams((mockedAxios.post.mock.calls[0] as any)[1]);
      expect(body.get('scope')).toBe('read write');
    });

    it('identifies a public client in the body, with no secret and no Basic header', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'at', expires_in: 60 } });

      await service.refreshToken(datto({ clientId: 'my-app', clientSecret: undefined }));

      const [, body, opts] = mockedAxios.post.mock.calls[0] as any;
      expect(new URLSearchParams(body).get('client_id')).toBe('my-app');
      expect(new URLSearchParams(body).get('client_secret')).toBeNull();
      expect(opts.headers.Authorization).toBeUndefined();
    });

    it('sends the client in the body when tokenAuthMethod says so', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'at', expires_in: 60 } });

      await service.refreshToken(datto({ tokenAuthMethod: 'client_secret_post' }));

      const [, body, opts] = mockedAxios.post.mock.calls[0] as any;
      expect(new URLSearchParams(body).get('client_id')).toBe('public-client');
      expect(new URLSearchParams(body).get('client_secret')).toBe('public');
      expect(opts.headers.Authorization).toBeUndefined();
    });

    it('does not call the token endpoint without a username and password', async () => {
      expect(await service.refreshToken(datto({ password: '' }))).toBeNull();
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('says what the token endpoint answered instead of sending an empty bearer', async () => {
      mockedAxios.post.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 400'), {
          response: {
            status: 400,
            data: { error: 'invalid_grant', error_description: 'Bad credentials' },
          },
        }),
      );

      const call = service.getAccessToken(datto(), 'conn-datto-bad');

      await expect(call).rejects.toMatchObject({
        status: 401,
        message: expect.stringContaining(
          'OAuth2 password: could not obtain an access token from merlot-api.centrastage.net ' +
            '(HTTP 400: invalid_grant: Bad credentials)',
        ),
      });
      await expect(call).rejects.not.toThrow(/api-secret/);
    });
  });

  describe('rolling refresh tokens', () => {
    it('refreshes using the freshest refresh token from the DB, not the stale snapshot', async () => {
      // DB holds the rotated ("fresh") refresh token; the caller passes a stale
      // snapshot. The refresh must use the DB value (DATEV invalidates the old one).
      mockPrisma.connector.findUnique.mockResolvedValue({
        authConfig: encrypt(
          JSON.stringify({
            tokenUrl: 'https://sandbox-api.datev.de/token',
            refreshToken: 'FRESH_RT',
            clientId: 'cid',
            clientSecret: 'sec',
            tokenAuthMethod: 'basic',
          }),
          encryptionKey,
        ),
      });
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'AT2', refresh_token: 'RT2', expires_in: 3600 },
      });

      const result = await service.refreshToken(
        {
          tokenUrl: 'https://sandbox-api.datev.de/token',
          refreshToken: 'STALE_RT',
          clientId: 'cid',
          clientSecret: 'sec',
          tokenAuthMethod: 'basic',
        },
        'conn-1',
      );

      expect(result).toBe('AT2');
      const body = String(mockedAxios.post.mock.calls[0][1]);
      expect(body).toContain('refresh_token=FRESH_RT');
      expect(body).not.toContain('STALE_RT');
      // Basic auth used (DATEV requires client_secret_basic), secret not in body.
      const cfg = mockedAxios.post.mock.calls[0][2] as any;
      expect(cfg.headers.Authorization).toBe(
        'Basic ' + Buffer.from('cid:sec').toString('base64'),
      );
      expect(body).not.toContain('client_secret=');
      // Okta (Constant Contact) refuses a body client_id next to the header.
      expect(body).not.toContain('client_id=');
    });
  });

  /**
   * Etsy connectors installed with a pasted refresh token are in daily use.
   * The adapter gained an authorization URL (so new installs can authorize in
   * the browser), but installed rows keep the authConfig they were created
   * with — the catalog re-sync never touches auth. These pin the refresh path
   * those rows depend on, with the row shaped exactly as an import produces it.
   */
  describe('Etsy connectors installed with a refresh token (existing rows)', () => {
    const etsyTemplate = (etsyAdapter as any).connector.authConfig as Record<string, unknown>;
    const fill = (value: unknown, vars: Record<string, string>): any =>
      JSON.parse(
        JSON.stringify(value).replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? vars[k] : m)),
      );
    const creds = {
      ETSY_CLIENT_ID: 'keystring123',
      ETSY_CLIENT_SECRET: 'sharedsecret456',
      ETSY_REFRESH_TOKEN: '12345678.pasted-refresh-token',
    };
    // A row created before the adapter had authorizationUrl/scopes.
    const legacyRow = () => {
      const row = fill(etsyTemplate, creds);
      delete row.authorizationUrl;
      delete row.scopes;
      return row;
    };
    const storeRow = (row: Record<string, unknown>, envVars?: Record<string, string>) =>
      mockPrisma.connector.findUnique.mockResolvedValue({
        authConfig: encrypt(JSON.stringify(row), encryptionKey),
        envVars: envVars ?? null,
      });

    it('refreshes with the stored token, client credentials in the body, no Basic header', async () => {
      const row = legacyRow();
      storeRow(row);
      mockedAxios.post.mockResolvedValue({
        data: {
          access_token: '12345678.new-access',
          refresh_token: '12345678.rotated-refresh',
          expires_in: 3600,
        },
      });

      const token = await service.getAccessToken(row, 'etsy-conn');

      expect(token).toBe('12345678.new-access');
      const [url, body, opts] = mockedAxios.post.mock.calls[0] as any[];
      expect(url).toBe('https://api.etsy.com/v3/public/oauth/token');
      const params = new URLSearchParams(String(body));
      expect(params.get('grant_type')).toBe('refresh_token');
      expect(params.get('refresh_token')).toBe('12345678.pasted-refresh-token');
      expect(params.get('client_id')).toBe('keystring123');
      expect(params.get('client_secret')).toBe('sharedsecret456');
      expect(opts.headers.Authorization).toBeUndefined();
      // The API key belongs to the API calls, not the token request.
      expect(opts.headers['x-api-key']).toBeUndefined();
    });

    it('stores the rotated refresh token and uses it for the next refresh', async () => {
      const row = legacyRow();
      storeRow(row);
      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: 'AT1', refresh_token: 'RT-rotated-1', expires_in: 3600 },
      });

      await service.refreshToken(row, 'etsy-conn');

      const saved = mockPrisma.connector.update.mock.calls[0][0].data.authConfig;
      const persisted = JSON.parse(decrypt(saved, encryptionKey));
      expect(persisted.refreshToken).toBe('RT-rotated-1');
      expect(persisted.accessToken).toBe('AT1');
      // Everything else on the row is kept as it was.
      expect(persisted.extraHeaders).toEqual(row.extraHeaders);
      expect(persisted.clientId).toBe('keystring123');
      expect(persisted.authorizationUrl).toBeUndefined();

      // Second refresh: the registry still holds the old snapshot, the DB the
      // rotated token. Etsy has already invalidated the old one.
      storeRow(persisted);
      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: 'AT2', refresh_token: 'RT-rotated-2', expires_in: 3600 },
      });
      await service.refreshToken(row, 'etsy-conn');
      const second = new URLSearchParams(String(mockedAxios.post.mock.calls[1][1]));
      expect(second.get('refresh_token')).toBe('RT-rotated-1');
    });

    it('behaves the same once the row also carries the new authorization settings', async () => {
      // A row authorized in the browser: same template, plus authorizationUrl
      // and scopes. The refresh request must be byte-for-byte the same shape.
      const row = fill(etsyTemplate, creds);
      expect(row.authorizationUrl).toBe('https://www.etsy.com/oauth/connect');
      storeRow(row);
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'AT', refresh_token: 'RT2', expires_in: 3600 },
      });

      await expect(service.getAccessToken(row, 'etsy-conn')).resolves.toBe('AT');
      const params = new URLSearchParams(String(mockedAxios.post.mock.calls[0][1]));
      expect([...params.keys()].sort()).toEqual(
        ['client_id', 'client_secret', 'grant_type', 'refresh_token'],
      );
    });

    it('keeps serving a stored access token when a refresh fails', async () => {
      const row = { ...legacyRow(), accessToken: 'still-valid', expiresAt: Date.now() + 60_000 };
      storeRow(row);
      mockedAxios.post.mockRejectedValue(new Error('ETIMEDOUT'));

      await expect(service.getAccessToken(row, 'etsy-conn')).resolves.toBe('still-valid');
    });

    it('resolves credentials that live in env vars when reading the row back', async () => {
      // Credentials typed after install: authConfig keeps the placeholders, the
      // values are in envVars. The tool path hands us a resolved snapshot, and
      // the fresh read from the DB must not put the placeholders back.
      const row = fill(etsyTemplate, {});
      delete row.authorizationUrl;
      delete row.scopes;
      storeRow(row, creds);
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'AT', refresh_token: 'RT2', expires_in: 3600 },
      });

      await service.getAccessToken(fill(row, creds), 'etsy-conn');

      const params = new URLSearchParams(String(mockedAxios.post.mock.calls[0][1]));
      expect(params.get('refresh_token')).toBe('12345678.pasted-refresh-token');
      expect(params.get('client_id')).toBe('keystring123');
      expect(String(mockedAxios.post.mock.calls[0][1])).not.toContain('%7B%7B');
    });
  });

  describe('short-lived tokens and rotating refresh tokens (Sage, JTL)', () => {
    const cfg = {
      tokenUrl: 'https://oauth.accounting.sage.com/token',
      refreshToken: 'rt-1',
      clientId: 'id',
      clientSecret: 'secret',
    };

    it('does not refresh a 5-minute token on every call', async () => {
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'at-1', expires_in: 300, refresh_token: 'rt-2' },
      });
      await service.refreshToken(cfg, 'conn-sage');
      mockedAxios.post.mockClear();

      // A minute later the token has 4 minutes left: still inside a flat
      // 5-minute window, but more than half its lifetime remains.
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 60 * 1000);
      expect(await service.getAccessToken(cfg, 'conn-sage')).toBe('at-1');
      expect(mockedAxios.post).not.toHaveBeenCalled();

      // Past half its lifetime it is renewed.
      clock.mockReturnValue(now + 160 * 1000);
      mockedAxios.post.mockResolvedValue({
        data: { access_token: 'at-2', expires_in: 300, refresh_token: 'rt-3' },
      });
      expect(await service.getAccessToken(cfg, 'conn-sage')).toBe('at-2');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      clock.mockRestore();
    });

    it('uses the stored expiresIn to size the window before anything is cached', async () => {
      const now = Date.now();
      const result = await service.getAccessToken(
        { ...cfg, accessToken: 'stored', expiresAt: now + 240 * 1000, expiresIn: 300 },
        'conn-sage',
      );
      expect(result).toBe('stored');
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('refreshes once for a burst of 401s and hands the new token to all of them', async () => {
      let resolvePost: (v: unknown) => void = () => undefined;
      mockedAxios.post.mockReturnValue(
        new Promise((r) => {
          resolvePost = r;
        }) as any,
      );
      const sentAt = Date.now();
      const renewals = [1, 2, 3].map(() =>
        service.renewAfterRejection(cfg, 'conn-jtl', sentAt),
      );
      resolvePost({ data: { access_token: 'at-new', expires_in: 1800, refresh_token: 'rt-2' } });
      expect(await Promise.all(renewals)).toEqual(['at-new', 'at-new', 'at-new']);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);

      // A call that was sent before that refresh and comes back with 401 later
      // takes the token already obtained instead of spending rt-2.
      expect(await service.renewAfterRejection(cfg, 'conn-jtl', sentAt)).toBe('at-new');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('says what the token endpoint answered when the renewal after a 401 fails', async () => {
      mockedAxios.post.mockRejectedValue({
        response: {
          status: 401,
          data: {
            error: 'invalid_request',
            error_description: 'The refresh token is invalid.',
          },
        },
      });
      expect(await service.renewAfterRejection(cfg, 'conn-jtl', Date.now())).toBeNull();
      const err = service.renewalFailedError(cfg, 'conn-jtl');
      expect(err?.message).toContain('could not be renewed at oauth.accounting.sage.com');
      expect(err?.message).toContain('HTTP 401: invalid_request: The refresh token is invalid.');
      expect(err?.status).toBe(401);
    });

    it('has no renewal error to report when none failed', () => {
      expect(service.renewalFailedError(cfg, 'conn-other')).toBeUndefined();
    });

    it('forgets the cached token and the last error after a new authorization', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { error: 'invalid_grant' } },
      });
      await service.refreshToken(cfg, 'conn-jtl');
      expect(service.renewalFailedError(cfg, 'conn-jtl')).toBeDefined();

      service.forget('conn-jtl');
      expect(service.renewalFailedError(cfg, 'conn-jtl')).toBeUndefined();
    });

    it('never serves one unsaved config the token another one obtained from the same provider', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: 'workspace-a-token', expires_in: 3600 },
      });
      const a = { ...cfg, refreshToken: 'rt-workspace-a' };
      const b = { ...cfg, clientId: 'other-client', refreshToken: 'rt-workspace-b' };
      expect(await service.getAccessToken(a)).toBe('workspace-a-token');

      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: 'workspace-b-token', expires_in: 3600 },
      });
      expect(await service.getAccessToken(b)).toBe('workspace-b-token');
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });
  });

  describe('no token to send', () => {
    it('says the refresh token was refused instead of sending an empty bearer', async () => {
      // Etsy's answer to `Bearer ` is "403 Invalid access token: not a Bearer
      // token", which sends people looking at the wrong thing.
      mockedAxios.post.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 400'), {
          response: {
            status: 400,
            data: { error: 'invalid_grant', error_description: 'Invalid refresh token' },
          },
        }),
      );

      const call = service.getAccessToken(
        {
          tokenUrl: 'https://api.etsy.com/v3/public/oauth/token',
          clientId: 'id',
          clientSecret: 'secret',
          refreshToken: 'bad-token',
        },
        'conn-bad',
      );

      // invalid_grant is a refused refresh token: the message says so, names
      // the provider's reason and the way out.
      await expect(call).rejects.toMatchObject({
        status: 401,
        message: expect.stringContaining(
          '(api.etsy.com) refused the refresh token (HTTP 400: invalid_grant: Invalid refresh token)',
        ),
      });
      await expect(call).rejects.toThrow(/No request was sent to the API.*Authorize with Provider/);
      await expect(call).rejects.not.toThrow(/bad-token|secret/);
    });

    it('says the connector has not been authorized when it never was', async () => {
      const call = service.getAccessToken(
        {
          authorizationUrl: 'https://www.etsy.com/oauth/connect',
          tokenUrl: 'https://api.etsy.com/v3/public/oauth/token',
          clientId: 'id',
          refreshToken: '',
        },
        'conn-new',
      );

      await expect(call).rejects.toMatchObject({
        status: 401,
        message: expect.stringContaining('has not been authorized yet'),
      });
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('still returns an empty token for a connector without an authorization URL', async () => {
      await expect(service.getAccessToken({ clientId: 'id' }, 'conn-x')).resolves.toBe('');
    });

    it('refuses to send an empty bearer when the pasted refresh token is missing (eBay Sell)', async () => {
      const call = service.getAccessToken(
        {
          clientId: 'id',
          clientSecret: 'secret',
          refreshToken: '',
          tokenUrl: 'https://api.ebay.com/identity/v1/oauth2/token',
          tokenAuthMethod: 'basic',
        },
        'conn-ebay',
      );
      await expect(call).rejects.toMatchObject({
        status: 401,
        message: expect.stringContaining('no access token and no refresh token yet'),
      });
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('still sends a stored access token when the refresh token is empty', async () => {
      await expect(
        service.getAccessToken({ accessToken: 'pasted-token', refreshToken: '' }, 'conn-pasted'),
      ).resolves.toBe('pasted-token');
    });
  });

  describe('private_key_jwt (Revolut Business)', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    // What an env var holds after a paste into a single-line input.
    const pastedPem = privateKey
      .export({ type: 'pkcs1', format: 'pem' })
      .toString()
      .replace(/\n/g, '');
    const revolut = {
      tokenUrl: 'https://b2b.revolut.com/api/1.0/auth/token',
      clientId: 'revolut-client-id',
      refreshToken: 'oa_prod_refresh',
      tokenAuthMethod: 'private_key_jwt',
      clientAssertion: {
        privateKey: pastedPem,
        claims: { iss: 'cloud.anythingmcp.com', aud: 'https://revolut.com' },
      },
    };

    it('refreshes with a freshly signed assertion and no client secret', async () => {
      mockedAxios.post.mockResolvedValue({
        // Revolut's refresh answer carries no new refresh token.
        data: { access_token: 'oa_prod_new', token_type: 'bearer', expires_in: 2399 },
      });

      await expect(service.refreshToken(revolut)).resolves.toBe('oa_prod_new');

      const [url, body, opts] = mockedAxios.post.mock.calls[0] as any;
      expect(url).toBe('https://b2b.revolut.com/api/1.0/auth/token');
      const form = new URLSearchParams(body);
      expect(form.get('grant_type')).toBe('refresh_token');
      expect(form.get('refresh_token')).toBe('oa_prod_refresh');
      expect(form.get('client_assertion_type')).toBe(
        'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      );
      expect(form.has('client_id')).toBe(false);
      expect(form.has('client_secret')).toBe(false);
      expect(opts.headers.Authorization).toBeUndefined();

      const [h, p, sig] = String(form.get('client_assertion')).split('.');
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
      expect(claims.iss).toBe('cloud.anythingmcp.com');
      expect(claims.sub).toBe('revolut-client-id');
      expect(claims.aud).toBe('https://revolut.com');
      expect(claims.exp - claims.iat).toBe(300);
      expect(
        verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, 'base64url')),
      ).toBe(true);
    });

    it('keeps the refresh token Revolut did not rotate', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'at2', expires_in: 2399 } });
      mockPrisma.connector.findUnique.mockResolvedValue({
        authConfig: encrypt(JSON.stringify(revolut), encryptionKey),
        envVars: {},
      });
      await service.refreshToken(revolut, 'conn-rev');
      const saved = JSON.parse(
        decrypt(mockPrisma.connector.update.mock.calls[0][0].data.authConfig, encryptionKey),
      );
      expect(saved.accessToken).toBe('at2');
      expect(saved.refreshToken).toBe('oa_prod_refresh');
    });

    it('resolves the key from env vars when reading the row back', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'at3', expires_in: 2399 } });
      const stored = {
        ...revolut,
        clientAssertion: {
          privateKey: '{{REVOLUT_PRIVATE_KEY}}',
          claims: { iss: '{{REVOLUT_REDIRECT_DOMAIN}}', aud: 'https://revolut.com' },
        },
      };
      mockPrisma.connector.findUnique.mockResolvedValue({
        authConfig: encrypt(JSON.stringify(stored), encryptionKey),
        envVars: {
          REVOLUT_PRIVATE_KEY: pastedPem,
          REVOLUT_REDIRECT_DOMAIN: 'amcp.example.org',
        },
      });
      await expect(service.refreshToken(stored, 'conn-rev2')).resolves.toBe('at3');
      const form = new URLSearchParams((mockedAxios.post.mock.calls[0] as any)[1]);
      const p = String(form.get('client_assertion')).split('.')[1];
      expect(JSON.parse(Buffer.from(p, 'base64url').toString()).iss).toBe('amcp.example.org');
    });

    it('says the key is missing instead of calling the token endpoint', async () => {
      const unset = {
        ...revolut,
        clientAssertion: { privateKey: '{{REVOLUT_PRIVATE_KEY}}', claims: revolut.clientAssertion.claims },
      };
      await expect(service.refreshToken(unset, undefined)).resolves.toBeNull();
      expect(mockedAxios.post).not.toHaveBeenCalled();
      await expect(service.getAccessToken(unset)).rejects.toThrow(
        /client assertion: the private key is not set \(\{\{REVOLUT_PRIVATE_KEY\}\} has no value\)/,
      );
    });

    it('also authenticates a client_credentials grant without a secret', async () => {
      mockedAxios.post.mockResolvedValue({ data: { access_token: 'cc-at', expires_in: 600 } });
      await expect(
        service.getAccessToken({
          grant: 'client_credentials',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'svc',
          tokenAuthMethod: 'private_key_jwt',
          clientAssertion: { privateKey: pastedPem },
        }),
      ).resolves.toBe('cc-at');
      const form = new URLSearchParams((mockedAxios.post.mock.calls[0] as any)[1]);
      expect(form.get('grant_type')).toBe('client_credentials');
      const p = String(form.get('client_assertion')).split('.')[1];
      // RFC 7523 defaults: iss = sub = client id, aud = token endpoint.
      expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toMatchObject({
        iss: 'svc',
        sub: 'svc',
        aud: 'https://idp.example.com/token',
      });
    });
  });
});
