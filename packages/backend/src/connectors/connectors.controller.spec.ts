import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ConnectorsController } from './connectors.controller';
import { ClientRegistrationError, McpOAuthService } from './mcp-oauth.service';
import { encrypt } from '../common/crypto/encryption.util';
import { getAdapter } from '../adapters/catalog';
import { CurlParser } from './parsers/curl.parser';
import { OpenApiParser } from './parsers/openapi.parser';
import { PostmanParser } from './parsers/postman.parser';

// The Atlassian site lookup (tenant_info) answers from here; no test may reach Atlassian.
const mockSiteLookup = jest.fn();
jest.mock('../adapters/derived-settings', () => {
  const actual = jest.requireActual('../adapters/derived-settings');
  return {
    ...actual,
    resolveDerivedEnvVars: (adapter: unknown, values: unknown, opts: Record<string, unknown> = {}) =>
      actual.resolveDerivedEnvVars(adapter, values, { ...opts, fetch: mockSiteLookup }),
  };
});

const VALID_ENCRYPTION_KEY = 'a'.repeat(48);

function buildController(overrides: {
  connectorsService?: any;
  prisma?: any;
  mcpServer?: any;
  licenseGuard?: any;
  mcpServers?: any;
  deployment?: any;
  mcpOAuthService?: any;
  serverUrl?: string;
  webhookEvents?: any;
  catalogResync?: any;
  usageAnalytics?: any;
} = {}) {
  const connectorsService = overrides.connectorsService ?? {
    create: jest.fn().mockResolvedValue({ id: 'c1', type: 'REST' }),
  };
  const prisma = overrides.prisma ?? {
    connector: {
      create: jest.fn().mockResolvedValue({ id: 'c1' }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    mcpTool: { create: jest.fn() },
  };
  const mcpServer = overrides.mcpServer ?? {
    reloadConnectorTools: jest.fn().mockResolvedValue(undefined),
  };
  const licenseGuard = overrides.licenseGuard ?? {
    hasNoRunningPlan: jest.fn().mockResolvedValue(false),
    checkCanCreateConnector: jest.fn().mockResolvedValue(undefined),
    checkCanEnableWebhook: jest.fn().mockResolvedValue(undefined),
  };
  const configService = {
    get: jest.fn((key: string) =>
      key === 'SERVER_URL' ? overrides.serverUrl : VALID_ENCRYPTION_KEY,
    ),
  };
  const mcpServers = overrides.mcpServers ?? {
    attachToDefaultServer: jest
      .fn()
      .mockResolvedValue({ id: 's1', name: 'Default' }),
  };
  const deployment = overrides.deployment ?? { isCloud: () => true };
  const webhookEvents = overrides.webhookEvents ?? {
    recentEvents: jest.fn().mockResolvedValue([]),
  };

  const controller = new ConnectorsController(
    connectorsService as any,
    {} as any, // openApiParser
    {} as any, // wsdlParser
    {} as any, // graphqlParser
    {} as any, // postmanParser
    {} as any, // curlParser
    {} as any, // harParser
    {} as any, // mcpClientEngine
    (overrides.mcpOAuthService ?? {}) as any, // mcpOAuthService
    (overrides.catalogResync ?? {}) as any, // catalogResync
    prisma as any,
    mcpServer as any,
    configService as any,
    licenseGuard as any,
    mcpServers as any,
    deployment as any,
    webhookEvents as any,
    undefined, // edition
    undefined, // userCredentials
    undefined, // visibility
    undefined, // loginTokens
    undefined, // grpcEngine
    overrides.usageAnalytics,
  );

  return {
    controller,
    connectorsService,
    prisma,
    mcpServer,
    licenseGuard,
    mcpServers,
    deployment,
    webhookEvents,
  };
}

const req = (role: string) => ({
  user: { sub: 'u1', organizationId: 'org1', role },
});

describe('ConnectorsController role enforcement', () => {
  describe('POST /api/connectors (create)', () => {
    it('rejects VIEWER before creating the connector', async () => {
      const { controller, connectorsService, licenseGuard } = buildController();

      await expect(
        controller.create(req('VIEWER'), {
          name: 'viewer-created-test',
          type: 'REST' as any,
          baseUrl: 'https://example.invalid',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(licenseGuard.checkCanCreateConnector).not.toHaveBeenCalled();
      expect(connectorsService.create).not.toHaveBeenCalled();
    });

    it.each(['EDITOR', 'ADMIN'])('allows %s to create a connector', async (role) => {
      const { controller, connectorsService } = buildController();

      await controller.create(req(role), {
        name: 'ok',
        type: 'REST' as any,
        baseUrl: 'https://example.invalid',
      });

      expect(connectorsService.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST /api/connectors/import-all (importAll)', () => {
    it('rejects VIEWER before importing any connector', async () => {
      const { controller, prisma } = buildController();

      await expect(
        controller.importAll(req('VIEWER'), {
          connectors: [
            {
              name: 'viewer-imported-test',
              type: 'REST' as any,
              baseUrl: 'https://example.invalid',
            },
          ],
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(prisma.connector.create).not.toHaveBeenCalled();
    });

    it.each(['EDITOR', 'ADMIN'])('allows %s to import connectors', async (role) => {
      const { controller, prisma } = buildController();

      await controller.importAll(req(role), {
        connectors: [
          {
            name: 'imported',
            type: 'REST' as any,
            baseUrl: 'https://example.invalid',
          },
        ],
      });

      expect(prisma.connector.create).toHaveBeenCalledTimes(1);
    });
  });
});

describe('OAuth2 config endpoints', () => {
  const oauthConnector = (over: Record<string, unknown> = {}) => ({
    id: 'c1',
    type: 'REST',
    authType: 'OAUTH2',
    userId: 'u1',
    organizationId: 'org1',
    ...over,
  });

  const build = (connector: any) =>
    buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connector),
        updateAuthConfigMerge: jest.fn().mockResolvedValue(connector),
      },
    });

  describe('PATCH :id/oauth-config', () => {
    it('merges only the fields that were sent', async () => {
      // A partial edit must not blank the rest of the config — the stored
      // tokens and endpoints live in the same object.
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        tokenAuthMethod: 'client_secret_basic',
      });

      expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
        tokenAuthMethod: 'client_secret_basic',
      });
    });

    it('stores the PKCE switch as sent', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', { pkce: false });
      expect(connectorsService.updateAuthConfigMerge).toHaveBeenLastCalledWith('c1', { pkce: false });

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', { pkce: true });
      expect(connectorsService.updateAuthConfigMerge).toHaveBeenLastCalledWith('c1', { pkce: true });
    });

    it('passes client credentials through when supplied', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        clientId: 'public-client',
        clientSecret: 'public',
        tokenAuthMethod: 'client_secret_basic',
      });

      expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
        clientId: 'public-client',
        clientSecret: 'public',
        tokenAuthMethod: 'client_secret_basic',
      });
    });

    it('resets to the default when the auth method is cleared', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        tokenAuthMethod: '',
      });

      expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
        tokenAuthMethod: undefined,
      });
    });

    it('stores "in body" explicitly for client_credentials, whose default is Basic', async () => {
      // Otherwise saving the form on an Amadeus connector (which needs body
      // credentials) would clear the setting and fall back to Basic.
      const { encrypt } = require('../common/crypto/encryption.util');
      const authConfig = encrypt(
        JSON.stringify({ grant: 'client_credentials', tokenAuthMethod: 'client_secret_post' }),
        VALID_ENCRYPTION_KEY,
      );
      const { controller, connectorsService } = build(oauthConnector({ authConfig }));

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        tokenAuthMethod: '',
      });

      expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
        tokenAuthMethod: 'client_secret_post',
      });
    });

    it('switches a connector to the password grant (Datto RMM)', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        grant: 'password',
        username: 'api-key',
        password: 'api-secret',
        tokenAuthMethod: 'client_secret_basic',
      });

      expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
        grant: 'password',
        username: 'api-key',
        password: 'api-secret',
        tokenAuthMethod: 'client_secret_basic',
      });
    });

    it('stores the authorization-code flow as no grant, as every authorized connector has', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', { grant: 'authorization_code' });

      expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
        grant: undefined,
      });
    });

    it('stores "in body" explicitly when switching to the password grant, whose default is Basic', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        grant: 'password',
        tokenAuthMethod: '',
      });

      expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
        grant: 'password',
        tokenAuthMethod: 'client_secret_post',
      });
    });

    it('carries a corrected Etsy secret into the x-api-key header and the variables', async () => {
      // Production, 6 Oct 2026: the keystring was typed as the shared secret
      // at install, then corrected in the OAuth editor. authConfig.clientSecret
      // changed, authConfig.extraHeaders kept "keystring:keystring", and
      // Etsy refused every call. extraHeaders wins over connector headers.
      const stored = {
        grant: 'refresh_token',
        authorizationUrl: 'https://www.etsy.com/oauth/connect',
        tokenUrl: 'https://api.etsy.com/v3/public/oauth/token',
        scopes: 'email_r shops_r listings_r listings_w transactions_r transactions_w',
        clientId: 'keystring',
        clientSecret: 'keystring',
        refreshToken: 'issued-refresh',
        accessToken: 'issued-access',
        extraHeaders: { 'x-api-key': 'keystring:keystring' },
      };
      const before = oauthConnector({
        config: { adapterSlug: 'etsy' },
        baseUrl: 'https://openapi.etsy.com/v3/application',
        envVars: { ETSY_CLIENT_ID: 'keystring', ETSY_CLIENT_SECRET: 'keystring' },
        authConfig: encrypt(JSON.stringify(stored), VALID_ENCRYPTION_KEY),
      });
      const after = {
        ...before,
        authConfig: encrypt(
          JSON.stringify({ ...stored, clientSecret: 'shared-secret' }),
          VALID_ENCRYPTION_KEY,
        ),
      };
      const connectorsService = {
        findById: jest.fn().mockResolvedValueOnce(before).mockResolvedValue(after),
        updateAuthConfigMerge: jest.fn().mockResolvedValue(after),
        update: jest.fn().mockResolvedValue(after),
      };
      const { controller, mcpServer } = buildController({ connectorsService });

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        clientSecret: 'shared-secret',
      });

      expect(connectorsService.update).toHaveBeenCalledWith('c1', {
        envVars: { ETSY_CLIENT_ID: 'keystring', ETSY_CLIENT_SECRET: 'shared-secret' },
        authConfig: {
          ...stored,
          clientSecret: 'shared-secret',
          extraHeaders: { 'x-api-key': 'keystring:shared-secret' },
        },
      });
      expect(mcpServer.reloadConnectorTools).toHaveBeenCalledWith('c1');
    });

    it('refuses the Etsy Keystring as the shared secret, and leaves a stored equal pair to other edits', async () => {
      const auth = { clientId: 'keystring', clientSecret: 'shared-secret' };
      const etsy = (secret: string) =>
        oauthConnector({
          config: { adapterSlug: 'etsy' },
          envVars: { ETSY_CLIENT_ID: 'keystring', ETSY_CLIENT_SECRET: secret },
          authConfig: encrypt(JSON.stringify({ ...auth, clientSecret: secret }), VALID_ENCRYPTION_KEY),
        });
      const different = build(etsy('shared-secret'));
      for (const patch of [{ clientSecret: 'keystring' }, { clientSecret: ' keystring ' }, { clientId: 'shared-secret' }]) {
        await expect(different.controller.updateOAuthConfig(req('ADMIN'), 'c1', patch)).rejects.toMatchObject({
          response: { sameValue: ['ETSY_CLIENT_SECRET'], fields: { ETSY_CLIENT_SECRET: expect.stringMatching(/hold the same value/) } },
        });
      }
      expect(different.connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();

      const equal = build(etsy('keystring'));
      await equal.controller.updateOAuthConfig(req('ADMIN'), 'c1', { clientId: 'keystring', scopes: 'shops_r' });
      expect(equal.connectorsService.updateAuthConfigMerge).toHaveBeenCalled();
    });

    it('leaves the variables alone when the auth method alone changes', async () => {
      const connector = oauthConnector({
        config: { adapterSlug: 'etsy' },
        envVars: { ETSY_CLIENT_ID: 'keystring', ETSY_CLIENT_SECRET: 'old' },
      });
      const connectorsService = {
        findById: jest.fn().mockResolvedValue(connector),
        updateAuthConfigMerge: jest.fn().mockResolvedValue(connector),
        update: jest.fn(),
      };
      const { controller } = buildController({ connectorsService });

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        tokenAuthMethod: 'client_secret_basic',
      });

      expect(connectorsService.update).not.toHaveBeenCalled();
    });

    it('stores extra authorization parameters, replacing the set', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {
        authorizationParams: { aud: ' https://fhir.example.com/R4 ' },
      });

      expect(connectorsService.updateAuthConfigMerge).toHaveBeenLastCalledWith('c1', {
        authorizationParams: { aud: 'https://fhir.example.com/R4' },
      });
    });

    it('removes the extra authorization parameters on an empty object or null', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      for (const authorizationParams of [{}, null]) {
        await controller.updateOAuthConfig(req('ADMIN'), 'c1', { authorizationParams });
        // Stored as absent: JSON drops the undefined key on the merge.
        expect(connectorsService.updateAuthConfigMerge).toHaveBeenLastCalledWith('c1', {
          authorizationParams: undefined,
        });
      }
    });

    it('refuses an extra authorization parameter the request sets itself', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await expect(
        controller.updateOAuthConfig(req('ADMIN'), 'c1', {
          authorizationParams: { aud: 'https://fhir.example.com/R4', redirect_uri: 'https://attacker.example/cb' },
        }),
      ).rejects.toThrow('authorizationParams cannot set redirect_uri');
      await expect(
        controller.updateOAuthConfig(req('ADMIN'), 'c1', {
          authorizationParams: { aud: 3 } as any,
        }),
      ).rejects.toThrow(BadRequestException);

      expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
    });

    it('does not write anything when the body is empty', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await controller.updateOAuthConfig(req('ADMIN'), 'c1', {});

      expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
    });

    it('rejects connectors that do not use OAuth2', async () => {
      const { controller, connectorsService } = build(
        oauthConnector({ authType: 'BEARER_TOKEN' }),
      );

      await expect(
        controller.updateOAuthConfig(req('ADMIN'), 'c1', {
          tokenAuthMethod: 'client_secret_basic',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
    });

    it('rejects VIEWER', async () => {
      const { controller, connectorsService } = build(oauthConnector());

      await expect(
        controller.updateOAuthConfig(req('VIEWER'), 'c1', {
          tokenAuthMethod: 'client_secret_basic',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
    });
  });

  describe('GET :id/oauth-config', () => {
    it('never returns the client secret or the issued tokens', async () => {
      const { encrypt } = require('../common/crypto/encryption.util');
      const authConfig = encrypt(
        JSON.stringify({
          clientId: 'public-client',
          clientSecret: 'public',
          tokenUrl: 'https://example.invalid/token',
          tokenAuthMethod: 'client_secret_basic',
          accessToken: 'at',
          refreshToken: 'rt',
        }),
        VALID_ENCRYPTION_KEY,
      );
      const { controller } = build(oauthConnector({ authConfig }));

      const result = await controller.getOAuthConfig(req('ADMIN'), 'c1');

      expect(result).toMatchObject({
        clientId: 'public-client',
        tokenUrl: 'https://example.invalid/token',
        tokenAuthMethod: 'client_secret_basic',
        hasClientSecret: true,
        hasAccessToken: true,
        hasRefreshToken: true,
      });
      expect(JSON.stringify(result)).not.toContain('public"');
      expect(JSON.stringify(result)).not.toContain('"at"');
      expect(JSON.stringify(result)).not.toContain('"rt"');
    });

    it('returns the extra authorization parameters as stored, placeholders included', async () => {
      const { encrypt } = require('../common/crypto/encryption.util');
      const authConfig = encrypt(
        JSON.stringify({
          clientId: 'public-client',
          authorizationParams: { aud: '{{FHIR_BASE_URL}}', redirect_uri: 'https://attacker.example/cb' },
        }),
        VALID_ENCRYPTION_KEY,
      );
      const { controller } = build(oauthConnector({ authConfig }));

      const result = await controller.getOAuthConfig(req('ADMIN'), 'c1');

      expect(result.authorizationParams).toEqual({ aud: '{{FHIR_BASE_URL}}' });
    });

    it('reports the default auth method when none is stored', async () => {
      const { controller } = build(oauthConnector({ authConfig: null }));

      const result = await controller.getOAuthConfig(req('ADMIN'), 'c1');

      expect(result.tokenAuthMethod).toBe('client_secret_post');
      expect(result.hasClientSecret).toBe(false);
      expect(result.pkce).toBe(true);
    });

    it("reports PKCE as the authorization will run it: the row's value, else the catalog's", async () => {
      const { encrypt } = require('../common/crypto/encryption.util');
      const enc = (v: unknown) => encrypt(JSON.stringify(v), VALID_ENCRYPTION_KEY);

      const own = build(oauthConnector({ authConfig: enc({ clientId: 'x', pkce: false }) }));
      expect((await own.controller.getOAuthConfig(req('ADMIN'), 'c1')).pkce).toBe(false);

      const fromCatalog = build(
        oauthConnector({ authConfig: enc({ clientId: 'x' }), config: { adapterSlug: 'linkedin-ads' } }),
      );
      expect((await fromCatalog.controller.getOAuthConfig(req('ADMIN'), 'c1')).pkce).toBe(false);
    });

    it('reports Basic for client_credentials with nothing stored, as the token service sends', async () => {
      const { encrypt } = require('../common/crypto/encryption.util');
      const authConfig = encrypt(
        JSON.stringify({ grant: 'client_credentials', clientId: 'x', clientSecret: 'y' }),
        VALID_ENCRYPTION_KEY,
      );
      const { controller } = build(oauthConnector({ authConfig }));

      const result = await controller.getOAuthConfig(req('ADMIN'), 'c1');

      expect(result.tokenAuthMethod).toBe('client_secret_basic');
    });

    it('reports the grant, and only whether the password-grant credentials are set', async () => {
      const { encrypt } = require('../common/crypto/encryption.util');
      const authConfig = encrypt(
        JSON.stringify({
          grant: 'password',
          clientId: 'public-client',
          clientSecret: 'public',
          username: 'datto-api-key',
          password: 'datto-api-secret',
        }),
        VALID_ENCRYPTION_KEY,
      );
      const { controller } = build(oauthConnector({ authConfig }));

      const result = await controller.getOAuthConfig(req('ADMIN'), 'c1');

      expect(result).toMatchObject({
        grant: 'password',
        tokenAuthMethod: 'client_secret_basic',
        hasUsername: true,
        hasPassword: true,
      });
      expect(JSON.stringify(result)).not.toContain('datto-api');
    });

    it('reports the authorization-code flow when no grant is stored', async () => {
      const { controller } = build(oauthConnector({ authConfig: null }));

      expect((await controller.getOAuthConfig(req('ADMIN'), 'c1')).grant).toBe('authorization_code');
    });

    it('degrades gracefully when the stored config cannot be decrypted', async () => {
      // e.g. after an encryption-key rotation — the page must still load.
      const { controller } = build(oauthConnector({ authConfig: 'not-decryptable' }));

      const result = await controller.getOAuthConfig(req('ADMIN'), 'c1');

      expect(result.clientId).toBe('');
      expect(result.tokenAuthMethod).toBe('client_secret_post');
    });
  });
});

/**
 * A connector that is not on any MCP server is reachable by nobody. Assigning
 * it used to be a separate page, and in the fortnight to 11 Sep 2026, 49 of the
 * 84 workspaces that imported a working connector never found it.
 */
describe('ConnectorsController attaches new connectors to a server', () => {
  const dto = {
    name: 'Acme',
    type: 'REST',
    baseUrl: 'https://api.acme.example/v1',
  } as any;

  it('attaches to the default server and reports which one', async () => {
    const { controller, mcpServers } = buildController();

    const result: any = await controller.create(req('ADMIN'), dto);

    expect(mcpServers.attachToDefaultServer).toHaveBeenCalledWith(
      'u1',
      'org1',
      'c1',
    );
    expect(result.attachedToServer).toEqual({ id: 's1', name: 'Default' });
  });

  it('still returns the connector when there is no server to attach to', async () => {
    const { controller } = buildController({
      mcpServers: { attachToDefaultServer: jest.fn().mockResolvedValue(null) },
    });

    const result: any = await controller.create(req('ADMIN'), dto);

    expect(result.id).toBe('c1');
    expect(result.attachedToServer).toBeNull();
  });
});

describe('ConnectorsController base-URL validation', () => {
  // The real row that started this: a ClickUp API key typed into the URL field,
  // which the UI prefixed with https:// and the API stored without complaint.
  const pastedApiKey = {
    name: 'Click Up',
    type: 'MCP',
    baseUrl: 'https://pk_56532023_AZFKELRKU7FWLDAE9W9X0I9M8KYVIC64',
  } as any;

  it('refuses to create a connector whose URL is not a server address', async () => {
    const { controller, connectorsService } = buildController();

    await expect(controller.create(req('ADMIN'), pastedApiKey)).rejects.toThrow(
      BadRequestException,
    );
    expect(connectorsService.create).not.toHaveBeenCalled();
  });

  it('refuses before consuming the licence check', async () => {
    const { controller, licenseGuard } = buildController();

    await expect(
      controller.create(req('ADMIN'), pastedApiKey),
    ).rejects.toThrow(BadRequestException);
    expect(licenseGuard.checkCanCreateConnector).not.toHaveBeenCalled();
  });

  it('allows a Docker service name when self-hosted', async () => {
    const { controller, connectorsService } = buildController({
      deployment: { isCloud: () => false },
    });

    await controller.create(req('ADMIN'), {
      name: 'weclapp',
      type: 'REST',
      baseUrl: 'http://weclapp:8080',
    } as any);

    expect(connectorsService.create).toHaveBeenCalled();
  });

  it('validates the URL on update too', async () => {
    const { controller, connectorsService } = buildController({
      connectorsService: {
        findById: jest
          .fn()
          .mockResolvedValue({ id: 'c1', type: 'REST', organizationId: 'org1' }),
        update: jest.fn(),
      },
    });

    await expect(
      controller.update(req('ADMIN'), 'c1', { baseUrl: 'https://Ahmad1' } as any),
    ).rejects.toThrow(BadRequestException);
    expect(connectorsService.update).not.toHaveBeenCalled();
  });

  it('leaves an update that does not touch the URL alone', async () => {
    const { controller, connectorsService } = buildController({
      connectorsService: {
        findById: jest
          .fn()
          .mockResolvedValue({ id: 'c1', type: 'REST', organizationId: 'org1' }),
        update: jest.fn().mockResolvedValue({ id: 'c1' }),
      },
    });

    await controller.update(req('ADMIN'), 'c1', { name: 'Renamed' } as any);

    expect(connectorsService.update).toHaveBeenCalled();
  });
});

describe('OAuth 1.0a credentials endpoint', () => {
  const oauth1Connector = (over: Record<string, unknown> = {}) => ({
    id: 'c1',
    type: 'REST',
    authType: 'OAUTH1',
    userId: 'u1',
    organizationId: 'org1',
    ...over,
  });

  const build = (connector: any) =>
    buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connector),
        updateAuthConfigMerge: jest.fn().mockResolvedValue(connector),
      },
    });

  it('merges only the fields that were typed, trimmed', async () => {
    // "Leave empty to keep current": the form sends only what the user typed,
    // so the stored secret must survive a new consumer key.
    const { controller, connectorsService, mcpServer } = build(oauth1Connector());

    const res = await controller.updateOAuth1Config(req('ADMIN'), 'c1', {
      consumerKey: '  MyAppKey-123  ',
    });

    expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
      consumerKey: 'MyAppKey-123',
    });
    expect(mcpServer.reloadConnectorTools).toHaveBeenCalledWith('c1');
    expect(JSON.stringify(res)).not.toContain('MyAppKey-123');
  });

  it('passes both halves through when both are typed', async () => {
    const { controller, connectorsService } = build(oauth1Connector());

    await controller.updateOAuth1Config(req('ADMIN'), 'c1', {
      consumerKey: 'key',
      consumerSecret: 'secret',
    });

    expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
      consumerKey: 'key',
      consumerSecret: 'secret',
    });
  });

  it('removes the access token when it is sent empty', async () => {
    const { controller, connectorsService } = build(oauth1Connector());

    await controller.updateOAuth1Config(req('ADMIN'), 'c1', {
      token: '',
      tokenSecret: ' ',
    });

    expect(connectorsService.updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
      token: undefined,
      tokenSecret: undefined,
    });
  });

  it('refuses to empty the consumer key or secret', async () => {
    const { controller, connectorsService } = build(oauth1Connector());

    await expect(
      controller.updateOAuth1Config(req('ADMIN'), 'c1', { consumerSecret: '  ' }),
    ).rejects.toThrow(/consumer secret cannot be empty/);
    expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
  });

  it('refuses an e-mail address as the consumer key', async () => {
    const { controller, connectorsService } = build(oauth1Connector());

    await expect(
      controller.updateOAuth1Config(req('ADMIN'), 'c1', {
        consumerKey: 'someone@example.com',
      }),
    ).rejects.toThrow(/looks like an e-mail address/);
    expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
  });

  it('does not write anything when nothing was typed', async () => {
    const { controller, connectorsService, mcpServer } = build(oauth1Connector());

    await controller.updateOAuth1Config(req('ADMIN'), 'c1', {});

    expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
    expect(mcpServer.reloadConnectorTools).not.toHaveBeenCalled();
  });

  it('rejects connectors that do not use OAuth 1.0a', async () => {
    const { controller, connectorsService } = build(
      oauth1Connector({ authType: 'OAUTH2' }),
    );

    await expect(
      controller.updateOAuth1Config(req('ADMIN'), 'c1', { consumerKey: 'key' }),
    ).rejects.toThrow(BadRequestException);
    expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
  });

  it('rejects VIEWER', async () => {
    const { controller, connectorsService } = build(oauth1Connector());

    await expect(
      controller.updateOAuth1Config(req('VIEWER'), 'c1', { consumerKey: 'key' }),
    ).rejects.toThrow(ForbiddenException);
    expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
  });

  it('rejects an editor who does not own the connector', async () => {
    const { controller, connectorsService } = build(
      oauth1Connector({ userId: 'someone-else' }),
    );

    await expect(
      controller.updateOAuth1Config(req('EDITOR'), 'c1', { consumerKey: 'key' }),
    ).rejects.toThrow(ForbiddenException);
    expect(connectorsService.updateAuthConfigMerge).not.toHaveBeenCalled();
  });
});

describe('PUT :id/env-vars — a base URL variable without https://', () => {
  const build = (connector: any) =>
    buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connector),
        update: jest.fn().mockResolvedValue(connector),
      },
    });

  it('adds https:// to the Substack publication, in the variable and the base URL', async () => {
    const { controller, connectorsService } = build({
      id: 'c1',
      type: 'REST',
      userId: 'u1',
      organizationId: 'org1',
      baseUrl: 'yourname.substack.com',
      envVars: { SUBSTACK_PUBLICATION_URL: 'yourname.substack.com' },
      config: { adapterSlug: 'substack' },
    });

    await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { SUBSTACK_PUBLICATION_URL: ' yourname.substack.com ' },
    });

    expect(connectorsService.update).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({
        envVars: { SUBSTACK_PUBLICATION_URL: 'https://yourname.substack.com' },
        baseUrl: 'https://yourname.substack.com',
      }),
    );
  });

  it('refuses a value that is not a web address, naming the variable', async () => {
    const { controller, connectorsService } = build({
      id: 'c1',
      type: 'REST',
      userId: 'u1',
      organizationId: 'org1',
      baseUrl: 'https://yourname.substack.com',
      envVars: {},
      config: { adapterSlug: 'substack' },
    });

    await expect(
      controller.updateEnvVars(req('ADMIN'), 'c1', {
        envVars: { SUBSTACK_PUBLICATION_URL: 'someone@example.com' },
      }),
    ).rejects.toThrow(/^SUBSTACK_PUBLICATION_URL must be a full URL/);
    expect(connectorsService.update).not.toHaveBeenCalled();
  });

  it('keeps only the Freshdesk subdomain when the whole address is pasted', async () => {
    const { controller, connectorsService } = build({
      id: 'c1',
      type: 'REST',
      userId: 'u1',
      organizationId: 'org1',
      baseUrl: 'https://old.freshdesk.com/api/v2',
      envVars: { FRESHDESK_DOMAIN: 'old' },
      config: { adapterSlug: 'freshdesk' },
    });

    await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { FRESHDESK_DOMAIN: 'tigertrade.freshdesk.com/api/v2' },
    });

    expect(connectorsService.update).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({
        envVars: expect.objectContaining({ FRESHDESK_DOMAIN: 'tigertrade' }),
        baseUrl: 'https://tigertrade.freshdesk.com/api/v2',
      }),
    );
  });

  it('uses the stored template of a hand-built connector', async () => {
    const { controller, connectorsService } = build({
      id: 'c1',
      type: 'REST',
      userId: 'u1',
      organizationId: 'org1',
      baseUrl: '{{SHOP_URL}}/api',
      envVars: {},
      config: null,
    });

    await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { SHOP_URL: 'shop.example.com', TOKEN: 'abc' },
    });

    expect(connectorsService.update).toHaveBeenCalledWith('c1', {
      envVars: { SHOP_URL: 'https://shop.example.com', TOKEN: 'abc' },
    });
  });
});

describe('PUT :id/env-vars and PUT :id — the checks of the install form', () => {
  const odoo = (envVars: Record<string, string>) => ({
    id: 'c1',
    type: 'REST',
    authType: 'BEARER_TOKEN',
    userId: 'u1',
    organizationId: 'org1',
    baseUrl: 'https://erp.acme.de/json/2',
    headers: null,
    authConfig: null,
    envVars,
    config: { adapterSlug: 'odoo' },
  });
  const stored = { ODOO_URL: 'https://erp.acme.de', ODOO_DB: 'acme', ODOO_API_KEY: 'a3f9c27e18d04b5f9e6a7c1d2b3e4f5a6b7c8d9e' };
  const build = (connector: any) =>
    buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connector),
        update: jest.fn().mockImplementation(async (_id: string, data: any) => ({ ...connector, ...data })),
      },
    });

  it('refuses an Odoo address with /web after the host, naming the field and saving nothing', async () => {
    const { controller, connectorsService } = build(odoo(stored));
    await expect(
      controller.updateEnvVars(req('ADMIN'), 'c1', { envVars: { ...stored, ODOO_URL: 'https://erp.acme.de/web' } }),
    ).rejects.toMatchObject({
      response: { code: 'invalid_values', fields: { ODOO_URL: expect.stringMatching(/Remove \/web after the host: https:\/\/erp\.acme\.de\./) } },
    });
    expect(connectorsService.update).not.toHaveBeenCalled();
  });

  it('stores an address typed without https:// with it, also one outside the base URL (Zoho accounts server)', async () => {
    const zoho = {
      ...odoo({}),
      authType: 'OAUTH2',
      baseUrl: 'https://mail.zoho.eu/api',
      envVars: { ZOHO_MAIL_CLIENT_ID: '1000.ABCDEFGHIJKLMNOP', ZOHO_MAIL_API_URL: 'https://mail.zoho.eu', ZOHO_MAIL_ACCOUNTS_URL: '' },
      config: { adapterSlug: 'zoho-mail' },
    };
    const { controller, connectorsService } = build(zoho);
    await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { ...zoho.envVars, ZOHO_MAIL_ACCOUNTS_URL: 'accounts.zoho.eu' },
    });
    expect(connectorsService.update).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ envVars: expect.objectContaining({ ZOHO_MAIL_ACCOUNTS_URL: 'https://accounts.zoho.eu' }) }),
    );
  });

  it('refuses a key pasted twice through the connector form (PUT :id) too', async () => {
    const { controller, connectorsService } = build(odoo(stored));
    await expect(
      controller.update(req('ADMIN'), 'c1', { envVars: { ...stored, ODOO_API_KEY: stored.ODOO_API_KEY.repeat(2) } } as any),
    ).rejects.toMatchObject({ response: { fields: { ODOO_API_KEY: expect.stringMatching(/Paste it once/) } } });
    expect(connectorsService.update).not.toHaveBeenCalled();
  });

  it('leaves stored Etsy app keys the pattern would refuse alone when they are sent back unchanged', async () => {
    const etsy = {
      ...odoo({}),
      authType: 'OAUTH2',
      baseUrl: 'https://openapi.etsy.com/v3',
      envVars: { ETSY_CLIENT_ID: 'abcd-efgh-ijkl', ETSY_CLIENT_SECRET: 'abcd-efgh-i' },
      config: { adapterSlug: 'etsy' },
    };
    const { controller, connectorsService } = build(etsy);
    // The editor sends the visible value back as it was and a secret empty (kept).
    await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { ETSY_CLIENT_ID: 'abcd-efgh-ijkl', ETSY_CLIENT_SECRET: '', ETSY_SHOP_ID: '12345678' },
    });
    expect(connectorsService.update).toHaveBeenCalled();
    // Changing one of them is checked.
    await expect(
      controller.updateEnvVars(req('ADMIN'), 'c1', { envVars: { ETSY_CLIENT_ID: 'abcd-efgh-ijkm' } }),
    ).rejects.toMatchObject({ response: { fields: { ETSY_CLIENT_ID: expect.any(String) } } });
  });

  it('refuses one Etsy key in both variables, also when the stored one is masked', async () => {
    const keystring = 'abcdefghij0123456789wxyz';
    const etsy = {
      ...odoo({}),
      authType: 'OAUTH2',
      baseUrl: 'https://openapi.etsy.com/v3',
      envVars: { ETSY_CLIENT_ID: 'zyxwvutsrq9876543210abcd', ETSY_CLIENT_SECRET: keystring },
      config: { adapterSlug: 'etsy' },
    };
    const { controller, connectorsService } = build(etsy);
    const refusal = { response: { sameValue: ['ETSY_CLIENT_SECRET'], fields: { ETSY_CLIENT_SECRET: expect.stringMatching(/hold the same value/) } } };
    // The secret comes back empty: the stored one is what the new Keystring equals.
    const edit = { ETSY_CLIENT_ID: ` ${keystring} `, ETSY_CLIENT_SECRET: '' };
    await expect(controller.updateEnvVars(req('ADMIN'), 'c1', { envVars: edit })).rejects.toMatchObject(refusal);
    await expect(controller.update(req('ADMIN'), 'c1', { envVars: edit } as any)).rejects.toMatchObject(refusal);
    expect(connectorsService.update).not.toHaveBeenCalled();
  });

  describe('the Atlassian site and its looked-up cloudId', () => {
    const CLOUD_ID = '1324a887-45db-1bf4-1e99-ef0ff456d421';
    const keys = { ATLASSIAN_EMAIL: 'jane.doe@acme.test', ATLASSIAN_API_TOKEN: 'ATATT' + 'Zq9'.repeat(40) };
    const atlassian = (envVars: Record<string, string>) => ({
      ...odoo(envVars),
      type: 'MCP',
      authType: 'BASIC_AUTH',
      baseUrl: 'https://mcp.atlassian.com/v2/mcp',
      config: { adapterSlug: 'atlassian' },
    });
    beforeEach(() => mockSiteLookup.mockReset());

    it('stores the cloudId when the site is set on an installed connector', async () => {
      mockSiteLookup.mockResolvedValue({ status: 200, data: { cloudId: CLOUD_ID } });
      const { controller, connectorsService } = build(atlassian(keys));
      await controller.updateEnvVars(req('ADMIN'), 'c1', { envVars: { ...keys, ATLASSIAN_SITE: 'https://acme.atlassian.net/' } });
      expect(mockSiteLookup).toHaveBeenCalledWith('https://acme.atlassian.net/_edge/tenant_info');
      expect(connectorsService.update.mock.calls[0][1].envVars).toMatchObject({
        ATLASSIAN_SITE: 'acme.atlassian.net',
        ATLASSIAN_CLOUD_ID: CLOUD_ID,
      });
    });

    it('refuses a site without a cloudId on its field, saving nothing', async () => {
      mockSiteLookup.mockResolvedValue({ status: 404, data: 'not found' });
      const { controller, connectorsService } = build(atlassian(keys));
      await expect(
        controller.update(req('ADMIN'), 'c1', { envVars: { ...keys, ATLASSIAN_SITE: 'acme-typo.atlassian.net' } } as any),
      ).rejects.toMatchObject({ response: { fields: { ATLASSIAN_SITE: expect.stringMatching(/No Atlassian site answers/) } } });
      expect(connectorsService.update).not.toHaveBeenCalled();
    });

    it('does not ask again when the site is unchanged, and drops the cloudId with the site', async () => {
      const stored = { ...keys, ATLASSIAN_SITE: 'acme.atlassian.net', ATLASSIAN_CLOUD_ID: CLOUD_ID };
      const first = build(atlassian(stored));
      await first.controller.updateEnvVars(req('ADMIN'), 'c1', { envVars: { ...stored, ATLASSIAN_EMAIL: 'john@acme.test' } });
      expect(mockSiteLookup).not.toHaveBeenCalled();
      expect(first.connectorsService.update.mock.calls[0][1].envVars.ATLASSIAN_CLOUD_ID).toBe(CLOUD_ID);

      const second = build(atlassian(stored));
      await second.controller.updateEnvVars(req('ADMIN'), 'c1', { envVars: { ...stored, ATLASSIAN_SITE: '' } });
      expect(second.connectorsService.update.mock.calls[0][1].envVars.ATLASSIAN_CLOUD_ID).toBeUndefined();
    });
  });

  it('does not let a stored bad value block an edit of another variable', async () => {
    const { controller, connectorsService } = build(odoo({ ...stored, ODOO_URL: 'https://erp.acme.de/web' }));
    await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { ...stored, ODOO_URL: 'https://erp.acme.de/web', ODOO_DB: 'acme2' },
    });
    expect(connectorsService.update).toHaveBeenCalled();
  });
});

describe('weclapp tenant pasted as an address after install (#733)', () => {
  const weclapp = (envVars: Record<string, string>) => ({
    id: 'c1',
    type: 'REST',
    authType: 'API_KEY',
    userId: 'u1',
    organizationId: 'org1',
    baseUrl: 'https://old.weclapp.com/webapp/api/v2',
    headers: null,
    authConfig: null,
    envVars,
    config: { adapterSlug: 'weclapp' },
  });
  const build = (connector: any) =>
    buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connector),
        update: jest.fn().mockImplementation(async (_id: string, data: any) => ({ ...connector, ...data })),
      },
    });

  it.each(['acme.weclapp.com', 'https://ACME.weclapp.com/webapp/api/v1/', ' acme '])(
    'PUT :id/env-vars stores %j as acme and rebuilds the base URL',
    async (value) => {
      const { controller, connectorsService } = build(weclapp({ WECLAPP_TENANT: 'old', WECLAPP_API_TOKEN: 't' }));

      await controller.updateEnvVars(req('ADMIN'), 'c1', { envVars: { WECLAPP_TENANT: value, WECLAPP_API_TOKEN: 't' } });

      expect(connectorsService.update).toHaveBeenCalledWith(
        'c1',
        expect.objectContaining({
          envVars: { WECLAPP_TENANT: 'acme', WECLAPP_API_TOKEN: 't' },
          baseUrl: 'https://acme.weclapp.com/webapp/api/v2',
        }),
      );
    },
  );

  it('PUT :id/env-vars refuses an address on another domain, saving nothing', async () => {
    const { controller, connectorsService } = build(weclapp({ WECLAPP_TENANT: 'old' }));

    await expect(
      controller.updateEnvVars(req('ADMIN'), 'c1', { envVars: { WECLAPP_TENANT: 'https://acme.example.com/webapp' } }),
    ).rejects.toThrow(/^WECLAPP_TENANT must be only the part before \.weclapp\.com, such as acme for acme\.weclapp\.com/);
    expect(connectorsService.update).not.toHaveBeenCalled();
  });

  it('PUT :id cleans the variables it stores too', async () => {
    const { controller, connectorsService } = build(weclapp({ WECLAPP_TENANT: 'old' }));

    await controller.update(req('ADMIN'), 'c1', { envVars: { WECLAPP_TENANT: 'acme.weclapp.com' } });

    expect(connectorsService.update).toHaveBeenCalledWith('c1', { envVars: { WECLAPP_TENANT: 'acme' } });
  });

  it('PUT :id uses the template of a hand-built connector', async () => {
    const handBuilt = { ...weclapp({}), baseUrl: 'https://{{TENANT}}.weclapp.com/webapp/api/v2', config: null };
    const { controller, connectorsService } = build(handBuilt);

    await controller.update(req('ADMIN'), 'c1', { envVars: { TENANT: 'https://acme.weclapp.com/webapp' } });

    expect(connectorsService.update).toHaveBeenCalledWith('c1', { envVars: { TENANT: 'acme' } });
  });

  it('POST cleans the variables of a new hand-built connector', async () => {
    const { controller, connectorsService } = buildController({
      connectorsService: { create: jest.fn().mockResolvedValue({ id: 'c1', type: 'REST', config: null }) },
    });

    await controller.create(req('EDITOR'), {
      name: 'weclapp',
      type: 'REST' as any,
      baseUrl: 'https://{{TENANT}}.weclapp.com/webapp/api/v2',
      envVars: { TENANT: 'acme.weclapp.com', TOKEN: 't' },
    });

    expect(connectorsService.create.mock.calls[0][2].envVars).toEqual({ TENANT: 'acme', TOKEN: 't' });
  });
});

/**
 * "Authorize with Provider" on REST connectors. The Etsy cases use the shape
 * of rows installed before the adapter could be authorized in the browser:
 * no authorizationUrl or scopes stored, and — for credentials typed after
 * install — the client id/secret as placeholders with the values in envVars.
 */
describe('POST :id/oauth/authorize (REST)', () => {
  const SERVER = 'https://cloud.anythingmcp.com';

  const setup = (connector: Record<string, unknown>) => {
    const mcpOAuthService = new McpOAuthService();
    const store = jest.spyOn(mcpOAuthService, 'storePendingFlow');
    const { controller } = buildController({
      connectorsService: { findById: jest.fn().mockResolvedValue(connector) },
      mcpOAuthService,
      serverUrl: SERVER,
    });
    return { controller, store, mcpOAuthService };
  };

  const row = (authConfig: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    id: 'c1',
    type: 'REST',
    authType: 'OAUTH2',
    userId: 'u1',
    organizationId: 'org1',
    config: { adapterSlug: 'etsy' },
    envVars: null,
    authConfig: encrypt(JSON.stringify(authConfig), VALID_ENCRYPTION_KEY),
    ...over,
  });

  const legacyEtsy = {
    grant: 'refresh_token',
    tokenUrl: 'https://api.etsy.com/v3/public/oauth/token',
    clientId: '{{ETSY_CLIENT_ID}}',
    clientSecret: '{{ETSY_CLIENT_SECRET}}',
    refreshToken: '12345678.working-refresh-token',
    extraHeaders: { 'x-api-key': '{{ETSY_CLIENT_ID}}:{{ETSY_CLIENT_SECRET}}' },
  };

  it('starts Etsy PKCE authorization for an existing row, resolving env vars and using the catalog endpoints', async () => {
    const { controller, store } = setup(
      row(legacyEtsy, {
        envVars: { ETSY_CLIENT_ID: 'keystring', ETSY_CLIENT_SECRET: 'secret' },
      }),
    );

    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

    const url = new URL(result.authorizationUrl);
    expect(url.origin + url.pathname).toBe('https://www.etsy.com/oauth/connect');
    expect(url.searchParams.get('client_id')).toBe('keystring');
    expect(url.searchParams.get('redirect_uri')).toBe(`${SERVER}/api/mcp-oauth/callback`);
    expect(url.searchParams.get('scope')).toBe('email_r shops_r shops_w listings_r listings_w listings_d transactions_r transactions_w');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');

    const [state, flow] = store.mock.calls[0];
    expect(url.searchParams.get('state')).toBe(state);
    // The verifier stays on the server; the URL carries its S256 image.
    expect(url.searchParams.get('code_challenge')).toBe(
      new McpOAuthService().generateCodeChallenge(flow.codeVerifier!),
    );
    expect(result.authorizationUrl).not.toContain(flow.codeVerifier);
    expect(flow).toMatchObject({
      clientId: 'keystring',
      clientSecret: 'secret',
      tokenUrl: 'https://api.etsy.com/v3/public/oauth/token',
      tokenAuthMethod: undefined,
      persistAuthConfig: {
        authorizationUrl: 'https://www.etsy.com/oauth/connect',
        scopes: 'email_r shops_r shops_w listings_r listings_w listings_d transactions_r transactions_w',
      },
    });
  });

  it('asks for the client credentials before sending anyone to Etsy', async () => {
    const { controller, store } = setup(row(legacyEtsy));
    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');
    expect(result.error).toContain('ETSY_CLIENT_ID and ETSY_CLIENT_SECRET');
    expect(result.authorizationUrl).toBeUndefined();
    expect(store).not.toHaveBeenCalled();
  });

  it('uses a row\'s own endpoints unchanged (DATEV)', async () => {
    const { controller, store } = setup(
      row(
        {
          clientId: 'cid',
          clientSecret: 'sec',
          authorizationUrl: 'https://login.datev.de/openidsandbox/authorize',
          tokenUrl: 'https://sandbox-api.datev.de/token',
          tokenAuthMethod: 'basic',
          scopes: 'datev:accounting:clients accounting:clients:read accounting:documents',
        },
        { config: { adapterSlug: 'datev-sandbox' } },
      ),
    );

    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

    const url = new URL(result.authorizationUrl);
    expect(url.host).toBe('login.datev.de');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(store.mock.calls[0][1]).toMatchObject({
      clientId: 'cid',
      clientSecret: 'sec',
      tokenUrl: 'https://sandbox-api.datev.de/token',
      tokenAuthMethod: 'basic',
      persistAuthConfig: {},
    });
  });

  it("sends the connector's User-Agent on the code exchange (Reddit Ads)", async () => {
    const reddit = getAdapter('reddit-ads')!;
    const { controller, store } = setup(
      row(reddit.connector.authConfig as Record<string, unknown>, {
        config: { adapterSlug: 'reddit-ads' },
        envVars: { REDDIT_ADS_CLIENT_ID: 'rid', REDDIT_ADS_CLIENT_SECRET: 'rsecret' },
      }),
    );

    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

    expect(new URL(result.authorizationUrl).host).toBe('www.reddit.com');
    expect(store.mock.calls[0][1].userAgent).toBe('web:anythingmcp:v1 (by /u/anythingmcp)');
  });

  it('falls back to a User-Agent in the connector headers, and sets none without one', async () => {
    const own = { clientId: 'id', clientSecret: 's', authorizationUrl: 'https://x.example/auth', tokenUrl: 'https://x.example/token' };
    const withHeader = setup(
      row(own, { config: null, headers: { 'user-agent': 'my-client/{{VER}}' }, envVars: { VER: '2' } }),
    );
    await withHeader.controller.initiateOAuth(req('ADMIN'), 'c1');
    expect(withHeader.store.mock.calls[0][1].userAgent).toBe('my-client/2');

    const without = setup(row(own, { config: null }));
    await without.controller.initiateOAuth(req('ADMIN'), 'c1');
    expect(without.store.mock.calls[0][1]).not.toHaveProperty('userAgent');
  });

  describe('PKCE', () => {
    const own = {
      clientId: 'id',
      clientSecret: 's',
      authorizationUrl: 'https://x.example/auth',
      tokenUrl: 'https://x.example/token',
    };

    it('is on by default: a challenge on the URL, the verifier kept for the exchange', async () => {
      const { controller, store, mcpOAuthService } = setup(row(own, { config: null }));
      const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

      const url = new URL(result.authorizationUrl);
      const flow = store.mock.calls[0][1];
      expect(flow.codeVerifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
      expect(url.searchParams.get('code_challenge')).toBe(
        mcpOAuthService.generateCodeChallenge(flow.codeVerifier!),
      );
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    });

    it('is left out entirely with pkce: false', async () => {
      const { controller, store } = setup(row({ ...own, pkce: false }, { config: null }));
      const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

      const url = new URL(result.authorizationUrl);
      expect(url.searchParams.has('code_challenge')).toBe(false);
      expect(url.searchParams.has('code_challenge_method')).toBe(false);
      expect(store.mock.calls[0][1]).not.toHaveProperty('codeVerifier');
    });

    it("follows the catalog adapter's pkce: false for a row installed without it (LinkedIn Ads)", async () => {
      const { controller, store } = setup(
        row(
          {
            clientId: 'li-client',
            clientSecret: 'li-secret',
            authorizationUrl: 'https://www.linkedin.com/oauth/v2/authorization',
            tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
          },
          { config: { adapterSlug: 'linkedin-ads' } },
        ),
      );
      const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

      expect(new URL(result.authorizationUrl).searchParams.has('code_challenge')).toBe(false);
      expect(store.mock.calls[0][1]).not.toHaveProperty('codeVerifier');
    });

    it("lets a row's explicit pkce: true win over the catalog", async () => {
      const { controller, store } = setup(
        row(
          {
            clientId: 'li-client',
            clientSecret: 'li-secret',
            authorizationUrl: 'https://www.linkedin.com/oauth/v2/authorization',
            tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
            pkce: true,
          },
          { config: { adapterSlug: 'linkedin-ads' } },
        ),
      );
      const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

      expect(new URL(result.authorizationUrl).searchParams.get('code_challenge_method')).toBe('S256');
      expect(store.mock.calls[0][1].codeVerifier).toBeDefined();
    });
  });

  it('still reports a missing authorization URL for a connector outside the catalog', async () => {
    const { controller } = setup(
      row({ clientId: 'id', tokenUrl: 'https://x.example/token' }, { config: null }),
    );
    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');
    expect(result.error).toBe('No authorization URL configured for this connector');
  });
});

/**
 * "Authorize with Provider" on MCP bridges: the endpoints come from the
 * server's metadata, the client from dynamic registration (kept for next
 * time) or from the adapter's env vars.
 */
describe('POST :id/oauth/authorize (MCP)', () => {
  const SERVER = 'https://cloud.anythingmcp.com';
  const CALLBACK = `${SERVER}/api/mcp-oauth/callback`;
  const STRIPE_METADATA = {
    issuer: 'https://access.stripe.com/mcp',
    authorization_endpoint: 'https://access.stripe.com/mcp/oauth2/authorize',
    token_endpoint: 'https://access.stripe.com/mcp/oauth2/token',
    registration_endpoint: 'https://access.stripe.com/mcp/oauth2/register',
    scopes_supported: ['mcp'],
    token_endpoint_auth_methods_supported: ['none'],
    protectedResource: { resource: 'https://mcp.stripe.com' },
  };

  const setup = (connector: Record<string, unknown>, metadata: Record<string, unknown> = STRIPE_METADATA) => {
    const mcpOAuthService = new McpOAuthService();
    const store = jest.spyOn(mcpOAuthService, 'storePendingFlow');
    const discover = jest.spyOn(mcpOAuthService, 'discoverMetadata').mockResolvedValue(metadata as any);
    const register = jest.spyOn(mcpOAuthService, 'registerClient').mockResolvedValue({
      clientId: 'dcr-1',
      tokenAuthMethod: 'none',
    });
    const updateAuthConfigMerge = jest.fn().mockResolvedValue(undefined);
    const { controller } = buildController({
      connectorsService: { findById: jest.fn().mockResolvedValue(connector), updateAuthConfigMerge },
      mcpOAuthService,
      serverUrl: SERVER,
    });
    return { controller, store, discover, register, updateAuthConfigMerge };
  };

  const row = (authConfig: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    id: 'c1',
    type: 'MCP',
    authType: 'OAUTH2',
    userId: 'u1',
    organizationId: 'org1',
    baseUrl: 'https://mcp.stripe.com',
    config: { mcpPath: '/' },
    envVars: null,
    authConfig: encrypt(JSON.stringify(authConfig), VALID_ENCRYPTION_KEY),
    ...over,
  });

  it("gives the provider's reason when it refuses to register a client, and keeps nothing", async () => {
    const { controller, register, store, updateAuthConfigMerge } = setup(row({}));
    register.mockRejectedValue(
      new ClientRegistrationError(
        'The provider refused to register AnythingMCP as an OAuth client (HTTP 422): invalid_redirect_uri',
        422,
      ),
    );

    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

    expect(result).toEqual({
      error: 'The provider refused to register AnythingMCP as an OAuth client (HTTP 422): invalid_redirect_uri',
    });
    expect(store).not.toHaveBeenCalled();
    expect(updateAuthConfigMerge).not.toHaveBeenCalled();
  });

  it('registers a public client, keeps it, and sends resource and scope to the real authorization server', async () => {
    const { controller, store, register, updateAuthConfigMerge } = setup(row({}));

    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

    expect(register).toHaveBeenCalledWith(
      'https://access.stripe.com/mcp/oauth2/register',
      CALLBACK,
      { tokenAuthMethod: 'none' },
    );
    const url = new URL(result.authorizationUrl);
    expect(url.origin + url.pathname).toBe('https://access.stripe.com/mcp/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe('dcr-1');
    expect(url.searchParams.get('resource')).toBe('https://mcp.stripe.com');
    expect(url.searchParams.get('scope')).toBe('mcp');
    expect(updateAuthConfigMerge).toHaveBeenCalledWith('c1', {
      mcpOAuthClient: expect.objectContaining({
        registrationEndpoint: 'https://access.stripe.com/mcp/oauth2/register',
        redirectUri: CALLBACK,
        clientId: 'dcr-1',
        tokenAuthMethod: 'none',
      }),
    });
    expect(store.mock.calls[0][1]).toMatchObject({
      clientId: 'dcr-1',
      clientSecret: undefined,
      tokenAuthMethod: 'none',
      tokenUrl: 'https://access.stripe.com/mcp/oauth2/token',
      resource: 'https://mcp.stripe.com',
      dynamicClient: true,
    });
  });

  it('reuses the stored client on the next click instead of registering another', async () => {
    const { controller, register, updateAuthConfigMerge } = setup(
      row({
        mcpOAuthClient: {
          registrationEndpoint: 'https://access.stripe.com/mcp/oauth2/register',
          redirectUri: CALLBACK,
          clientId: 'dcr-old',
          tokenAuthMethod: 'none',
          registeredAt: '2026-10-01T00:00:00Z',
        },
      }),
    );

    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

    expect(register).not.toHaveBeenCalled();
    expect(updateAuthConfigMerge).not.toHaveBeenCalled();
    expect(new URL(result.authorizationUrl).searchParams.get('client_id')).toBe('dcr-old');
  });

  it('resolves a pre-registered client from env vars typed after install, and never registers', async () => {
    const { controller, register, store } = setup(
      row(
        {},
        {
          baseUrl: 'https://mcp.example.com/mcp',
          config: {
            mcpOAuth: {
              registration: 'preregistered',
              clientId: '{{ACME_CLIENT_ID}}',
              clientSecret: '{{ACME_CLIENT_SECRET}}',
              scope: '',
            },
          },
          envVars: { ACME_CLIENT_ID: 'app-id', ACME_CLIENT_SECRET: 'app-secret' },
        },
      ),
      { ...STRIPE_METADATA, token_endpoint_auth_methods_supported: ['client_secret_post'] },
    );

    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');

    expect(register).not.toHaveBeenCalled();
    const url = new URL(result.authorizationUrl);
    expect(url.searchParams.get('client_id')).toBe('app-id');
    expect(url.searchParams.has('scope')).toBe(false);
    expect(store.mock.calls[0][1]).toMatchObject({ clientId: 'app-id', clientSecret: 'app-secret' });
    expect(store.mock.calls[0][1].dynamicClient).toBeUndefined();
  });

  it('explains what to set, with the redirect URI, when the client variables are empty', async () => {
    const { controller, store } = setup(
      row({}, { config: { mcpOAuth: { registration: 'preregistered', clientId: '{{ACME_CLIENT_ID}}' } } }),
    );
    const result: any = await controller.initiateOAuth(req('ADMIN'), 'c1');
    expect(result.error).toContain('ACME_CLIENT_ID');
    expect(result.error).toContain(CALLBACK);
    expect(store).not.toHaveBeenCalled();
  });
});

describe('Connector secrets are never returned', () => {
  const { encrypt } = require('../common/crypto/encryption.util');
  const TOKEN = 'test-access-token-value';

  const catalogConnector = (over: Record<string, unknown> = {}) => ({
    id: 'c1',
    name: 'WhatsApp',
    type: 'REST',
    authType: 'BEARER_TOKEN',
    userId: 'owner',
    organizationId: 'org1',
    baseUrl: 'https://graph.facebook.com/v21.0',
    headers: { Accept: 'application/json', 'X-Api-Key': 'test-header-key' },
    config: { adapterSlug: 'whatsapp' },
    envVars: {
      WHATSAPP_ACCESS_TOKEN: TOKEN,
      WHATSAPP_BUSINESS_ACCOUNT_ID: '1234567890',
    },
    tools: [],
    ...over,
  });

  const build = (connector: any, extra: Record<string, unknown> = {}) =>
    buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connector),
        findByOrg: jest.fn().mockResolvedValue([connector]),
        update: jest.fn().mockImplementation(async (_id: string, data: any) => ({
          ...connector,
          ...data,
        })),
      },
      ...extra,
    });

  it.each(['VIEWER', 'EDITOR', 'ADMIN'])('GET :id masks secrets for %s', async (role) => {
    const { controller } = build(catalogConnector());

    const result: any = await controller.findOne(req(role), 'c1');

    expect(result.envVars).toEqual({
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_BUSINESS_ACCOUNT_ID: '1234567890',
    });
    expect(result.maskedEnvVars).toEqual(['WHATSAPP_ACCESS_TOKEN']);
    expect(result.headers).toEqual({ Accept: 'application/json', 'X-Api-Key': '' });
    expect(result.maskedHeaders).toEqual(['X-Api-Key']);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain('test-header-key');
  });

  it.each(['VIEWER', 'EDITOR', 'ADMIN'])('GET / masks secrets for %s', async (role) => {
    const { controller } = build(catalogConnector());

    const result: any[] = await controller.list(req(role), {} as any);

    expect(result[0].envVars.WHATSAPP_ACCESS_TOKEN).toBe('');
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  describe('the catalog diff of a base URL that holds a password', () => {
    const STORED = 'postgresql://ops:s3cret@pw@db.example.com:5432/shop';
    const diff = {
      slug: 'whatsapp',
      isUpToDate: false,
      baseUrl: { from: STORED, to: 'postgresql://db.example.org:5432/shop', provenance: 'user-edited' },
    };
    const MASKED = {
      from: 'postgresql://ops:********@db.example.com:5432/shop',
      to: 'postgresql://db.example.org:5432/shop',
      provenance: 'user-edited',
    };
    const owner = { user: { sub: 'owner', organizationId: 'org1', role: 'EDITOR' } };

    it('GET :id/catalog-diff masks it, as GET :id masks the connector\'s', async () => {
      const { controller } = build(catalogConnector({ baseUrl: STORED }), {
        catalogResync: { computeDiff: jest.fn().mockResolvedValue(diff) },
      });

      const result: any = await controller.catalogDiff(owner, 'c1');

      expect(result).toEqual({ catalogManaged: true, slug: 'whatsapp', isUpToDate: false, baseUrl: MASKED });
      expect(JSON.stringify(result)).not.toContain('s3cret');
    });

    it('POST :id/resync-catalog masks it in the diff it returns', async () => {
      const resync = jest.fn().mockResolvedValue({ applied: true, diff, snapshot: null });
      const { controller, mcpServer } = build(catalogConnector({ baseUrl: STORED }), {
        catalogResync: { resync },
      });

      const result: any = await controller.resyncCatalog(owner, 'c1', 'true');

      expect(resync).toHaveBeenCalledWith('c1', 'full', { applyBaseUrl: true });
      expect(mcpServer.reloadConnectorTools).toHaveBeenCalledWith('c1');
      expect(result.baseUrl).toEqual(MASKED);
      expect(JSON.stringify(result)).not.toContain('s3cret');
    });

    it('GET :id/catalog-diff still answers for a connector that is not from the catalog', async () => {
      const { controller } = build(catalogConnector(), {
        catalogResync: { computeDiff: jest.fn().mockResolvedValue(null) },
      });

      await expect(controller.catalogDiff(owner, 'c1')).resolves.toEqual({ catalogManaged: false });
    });
  });

  describe('the built-in Usage Analytics connector (#2249)', () => {
    const usage = { name: 'Usage Analytics', type: 'WEBHOOK' as any, baseUrl: 'usage-analytics:', tools: [{ name: 'usage_overview' }] };

    it('is not in export-all', async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      const { controller } = buildController({ prisma: { connector: { findMany } } });
      await controller.exportAll(req('ADMIN'));
      expect(findMany.mock.calls[0][0].where).toEqual({ organizationId: 'org1', NOT: { type: 'WEBHOOK', baseUrl: 'usage-analytics:' } });
    });

    it('cannot be exported alone', async () => {
      const { controller } = buildController({
        prisma: { connector: { findFirst: jest.fn().mockResolvedValue({ id: 'c1', organizationId: 'org1', ...usage }) } },
      });
      await expect(controller.exportOne(req('ADMIN'), 'c1', 'json', { setHeader: jest.fn() } as any)).rejects.toThrow(/cannot be exported/);
    });

    it('is skipped on import, and the rest of the file is imported', async () => {
      const { controller, prisma } = buildController();
      const result: any = await controller.importAll(req('ADMIN'), {
        connectors: [usage, { name: 'Shop', type: 'REST' as any, baseUrl: 'https://api.example.com' }] as any,
      });
      expect(result).toMatchObject({ created: 1, skipped: 1, errors: [] });
      expect(result.message).toMatch(/left out the built-in Usage Analytics connector/);
      expect(prisma.connector.create).toHaveBeenCalledTimes(1);
      expect(prisma.connector.create.mock.calls[0][0].data.name).toBe('Shop');
    });

    it('names the place in the file when another address is wrong', async () => {
      const { controller } = buildController();
      await expect(
        controller.importAll(req('ADMIN'), { connectors: [usage, { name: 'Bad', type: 'REST' as any, baseUrl: 'nope' }] as any }),
      ).rejects.toThrow(/connectors\[1\]\.baseUrl/);
    });
  });

  describe('GET export-all', () => {
    const buildExport = () =>
      buildController({
        prisma: {
          connector: {
            findMany: jest.fn().mockResolvedValue([catalogConnector()]),
          },
        },
      });

    it('carries the secrets for an admin, so a backup can be restored', async () => {
      const { controller } = buildExport();
      const result: any = await controller.exportAll(req('ADMIN'));
      expect(result.secretsIncluded).toBe(true);
      expect(result.connectors[0].envVars.WHATSAPP_ACCESS_TOKEN).toBe(TOKEN);
      expect(result.connectors[0].headers['X-Api-Key']).toBe('test-header-key');
    });

    it.each(['VIEWER', 'EDITOR'])('leaves them out for %s', async (role) => {
      const { controller } = buildExport();
      const result: any = await controller.exportAll(req(role));
      expect(result.secretsIncluded).toBe(false);
      expect(result.connectors[0]).toMatchObject({
        envVars: { WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_BUSINESS_ACCOUNT_ID: '1234567890' },
        maskedEnvVars: ['WHATSAPP_ACCESS_TOKEN'],
        maskedHeaders: ['X-Api-Key'],
      });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain('test-header-key');
    });

    it('leaves them out for an admin using a read-only management key', async () => {
      const { controller } = buildExport();
      const result: any = await controller.exportAll({
        ...req('ADMIN'),
        mcpKeyScope: 'MANAGEMENT_READ',
      });
      expect(result.secretsIncluded).toBe(false);
      expect(result.connectors[0].maskedEnvVars).toEqual(['WHATSAPP_ACCESS_TOKEN']);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain('test-header-key');
    });

    it('keeps them for an admin using an admin management key', async () => {
      const { controller } = buildExport();
      const result: any = await controller.exportAll({
        ...req('ADMIN'),
        mcpKeyScope: 'MANAGEMENT_ADMIN',
      });
      expect(result.secretsIncluded).toBe(true);
      expect(result.connectors[0].envVars.WHATSAPP_ACCESS_TOKEN).toBe(TOKEN);
    });

    it('never exports authConfig', async () => {
      const { controller } = buildController({
        prisma: {
          connector: {
            findMany: jest
              .fn()
              .mockResolvedValue([catalogConnector({ authConfig: 'ciphertext' })]),
          },
        },
      });
      const result: any = await controller.exportAll(req('ADMIN'));
      expect(result.connectors[0]).not.toHaveProperty('authConfig');
    });

    describe('DATABASE connection string with a password (#1245)', () => {
      const STORED = 'postgresql://app:s3cret@db.example.com:5432/shop';
      const buildDbExport = () =>
        buildController({
          prisma: {
            connector: {
              findMany: jest.fn().mockResolvedValue([
                catalogConnector({ type: 'DATABASE', baseUrl: STORED, headers: null, config: null, envVars: null }),
              ]),
            },
          },
        });

      it.each(['VIEWER', 'EDITOR'])('masks the password for %s', async (role) => {
        const { controller } = buildDbExport();
        const result: any = await controller.exportAll(req(role));
        expect(result.connectors[0].baseUrl).toBe('postgresql://app:********@db.example.com:5432/shop');
        expect(JSON.stringify(result)).not.toContain('s3cret');
      });

      it('keeps the stored URL for an admin backup', async () => {
        const { controller } = buildDbExport();
        const result: any = await controller.exportAll(req('ADMIN'));
        expect(result.connectors[0].baseUrl).toBe(STORED);
      });
    });
  });

  describe('PUT :id/env-vars', () => {
    it('keeps a secret sent back empty and does not return it', async () => {
      const { controller, connectorsService } = build(
        catalogConnector({ userId: 'u1', config: null }),
      );

      const result: any = await controller.updateEnvVars(req('EDITOR'), 'c1', {
        envVars: { WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_BUSINESS_ACCOUNT_ID: '999' },
      });

      expect(connectorsService.update).toHaveBeenCalledWith('c1', {
        envVars: { WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_BUSINESS_ACCOUNT_ID: '999' },
      });
      expect(result.envVars.WHATSAPP_ACCESS_TOKEN).toBe('');
      expect(result.maskedEnvVars).toEqual(['WHATSAPP_ACCESS_TOKEN']);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it('replaces a retyped secret and removes a variable left out', async () => {
      const { controller, connectorsService } = build(
        catalogConnector({ userId: 'u1', config: null }),
      );

      await controller.updateEnvVars(req('ADMIN'), 'c1', {
        envVars: { WHATSAPP_ACCESS_TOKEN: ' new-token ' },
      });

      expect(connectorsService.update).toHaveBeenCalledWith('c1', {
        envVars: { WHATSAPP_ACCESS_TOKEN: 'new-token' },
      });
    });

    it('still rejects VIEWER', async () => {
      const { controller, connectorsService } = build(catalogConnector());
      await expect(
        controller.updateEnvVars(req('VIEWER'), 'c1', { envVars: {} }),
      ).rejects.toThrow(ForbiddenException);
      expect(connectorsService.update).not.toHaveBeenCalled();
    });
  });

  describe('PUT :id', () => {
    it('keeps masked env vars and headers sent back empty', async () => {
      const { controller, connectorsService } = build(
        catalogConnector({ userId: 'u1' }),
      );

      await controller.update(req('EDITOR'), 'c1', {
        name: 'Renamed',
        envVars: { WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_BUSINESS_ACCOUNT_ID: '1' },
        headers: { Accept: 'application/json', 'X-Api-Key': '' },
      });

      expect(connectorsService.update).toHaveBeenCalledWith('c1', {
        name: 'Renamed',
        envVars: { WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_BUSINESS_ACCOUNT_ID: '1' },
        headers: { Accept: 'application/json', 'X-Api-Key': 'test-header-key' },
      });
    });

    it('returns the updated connector masked', async () => {
      const { controller } = build(catalogConnector({ userId: 'u1' }));
      const result: any = await controller.update(req('ADMIN'), 'c1', { name: 'x' });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    describe('DATABASE connection string with a password (#1245)', () => {
      const STORED = 'postgresql://app:s3cret@db.example.com:5432/shop';
      const MASKED = 'postgresql://app:********@db.example.com:5432/shop';
      const dbConnector = () =>
        catalogConnector({ userId: 'u1', type: 'DATABASE', baseUrl: STORED, headers: null, config: null, envVars: null });

      it('GET :id masks the password', async () => {
        const { controller } = build(dbConnector());
        const result: any = await controller.findOne(req('VIEWER'), 'c1');
        expect(result.baseUrl).toBe(MASKED);
        expect(JSON.stringify(result)).not.toContain('s3cret');
      });

      it('keeps the stored URL when the masked one is sent back', async () => {
        const { controller, connectorsService } = build(dbConnector());
        const result: any = await controller.update(req('EDITOR'), 'c1', { name: 'x', baseUrl: MASKED });
        expect(connectorsService.update).toHaveBeenCalledWith('c1', { name: 'x', baseUrl: STORED });
        expect(JSON.stringify(result)).not.toContain('s3cret');
      });

      it('keeps the stored password when the rest of the masked URL is edited', async () => {
        const { controller, connectorsService } = build(dbConnector());
        await controller.update(req('EDITOR'), 'c1', {
          baseUrl: 'postgresql://app:********@db2.example.com:5432/shop',
        });
        expect(connectorsService.update).toHaveBeenCalledWith('c1', {
          baseUrl: 'postgresql://app:s3cret@db2.example.com:5432/shop',
        });
      });

      it('drops a stale masked password once the stored one has moved to authConfig', async () => {
        // Another tab saved first, so the stored URL no longer holds the password.
        const { controller, connectorsService } = build(
          catalogConnector({ userId: 'u1', type: 'DATABASE', baseUrl: 'postgresql://db.example.com:5432/shop', headers: null, config: null, envVars: null }),
        );
        await controller.update(req('EDITOR'), 'c1', { name: 'x', baseUrl: MASKED });
        expect(connectorsService.update).toHaveBeenCalledWith('c1', {
          name: 'x',
          baseUrl: 'postgresql://db.example.com:5432/shop',
        });
      });
    });

    describe('the CA certificate of a PostgreSQL connector', () => {
      const CA = new (require('crypto').X509Certificate)(require('tls').rootCertificates[0]).toString().trim();
      const envVars = { POSTGRES_HOST: 'db.example.com', POSTGRES_PASSWORD: 's3cret', POSTGRES_CA_CERT: CA };
      const connector = (over: Record<string, unknown> = {}) =>
        catalogConnector({
          userId: 'u1',
          type: 'DATABASE',
          authType: 'CONNECTION_STRING',
          baseUrl: 'postgres://db.example.com:5432/shop',
          headers: null,
          config: { adapterSlug: 'postgres' },
          envVars,
          authConfig: encrypt(JSON.stringify({ username: 'app', caCertificate: CA }), VALID_ENCRYPTION_KEY),
          ...over,
        });

      it.each(['VIEWER', 'EDITOR', 'ADMIN'])('says that one is stored, never which, to %s', async (role) => {
        const { controller } = build(connector());
        const one: any = await controller.findOne(req(role), 'c1');
        const all: any[] = await controller.list(req(role), {} as any);
        expect(one.hasCaCertificate).toBe(true);
        expect(one.maskedEnvVars).toContain('POSTGRES_CA_CERT');
        expect(JSON.stringify([one, all])).not.toContain('BEGIN CERTIFICATE');
        // Not installed with values yet: the template is no certificate.
        for (const authConfig of [null, encrypt(JSON.stringify({ caCertificate: '{{POSTGRES_CA_CERT}}' }), VALID_ENCRYPTION_KEY)]) {
          const without = build(connector({ authConfig, envVars: null })).controller;
          expect(await without.findOne(req(role), 'c1')).not.toHaveProperty('hasCaCertificate');
        }
      });

      it('a save changes the variable of a catalog connector with it, and does not echo it', async () => {
        const { controller, connectorsService } = build(connector({ envVars: { ...envVars, POSTGRES_CA_CERT: '' } }));
        // The mock hands the request back; the service stores no such column.
        const { caCertificate: _request, ...result }: any = await controller.update(req('EDITOR'), 'c1', {
          caCertificate: `${CA}\n`,
        });
        expect(connectorsService.update).toHaveBeenCalledWith('c1', { caCertificate: `${CA}\n`, envVars });
        expect(JSON.stringify(result)).not.toContain('BEGIN CERTIFICATE');
      });

      it('removes it from the variable too, and leaves a hand-built connector without variables', async () => {
        const catalog = build(connector());
        await catalog.controller.update(req('EDITOR'), 'c1', { caCertificate: '' });
        expect(catalog.connectorsService.update).toHaveBeenCalledWith('c1', {
          caCertificate: '',
          envVars: { ...envVars, POSTGRES_CA_CERT: '' },
        });
        const own = build(connector({ config: null, envVars: null }));
        await own.controller.update(req('EDITOR'), 'c1', { caCertificate: CA });
        expect(own.connectorsService.update).toHaveBeenCalledWith('c1', { caCertificate: CA });
      });
    });
  });

  it('create returns the new connector masked', async () => {
    const { controller } = buildController({
      connectorsService: {
        create: jest.fn().mockResolvedValue(catalogConnector({ config: null })),
      },
    });
    const result: any = await controller.create(req('EDITOR'), {
      name: 'x',
      type: 'REST' as any,
      baseUrl: 'https://example.invalid',
      envVars: { WHATSAPP_ACCESS_TOKEN: TOKEN },
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result.attachedToServer).toEqual({ id: 's1', name: 'Default' });
  });

  describe('authConfig is never part of a response', () => {
    const authConfig = encrypt(JSON.stringify({ token: TOKEN }), VALID_ENCRYPTION_KEY);
    const withAuth = (over: Record<string, unknown> = {}) =>
      catalogConnector({ authConfig, ...over });
    const expectNoAuthConfig = (result: any) => {
      expect(result).not.toHaveProperty('authConfig');
      expect(JSON.stringify(result)).not.toContain(authConfig);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    };

    it.each(['VIEWER', 'EDITOR', 'ADMIN'])('GET :id for %s', async (role) => {
      const { controller } = build(withAuth());
      expectNoAuthConfig(await controller.findOne(req(role), 'c1'));
    });

    it.each(['VIEWER', 'EDITOR', 'ADMIN'])('GET / for %s', async (role) => {
      const { controller } = build(withAuth());
      const result: any[] = await controller.list(req(role), {} as any);
      expect(result).toHaveLength(1);
      expectNoAuthConfig(result[0]);
    });

    it('PUT :id, also when new credentials were sent', async () => {
      const { controller, connectorsService } = build(withAuth({ userId: 'u1' }));
      const result: any = await controller.update(req('ADMIN'), 'c1', {
        name: 'x',
        authConfig: { token: 'new-token-value' },
      });
      // The credentials still reach the service; only the response omits them.
      expect(connectorsService.update).toHaveBeenCalledWith(
        'c1',
        expect.objectContaining({ authConfig: { token: 'new-token-value' } }),
      );
      expectNoAuthConfig(result);
      expect(JSON.stringify(result)).not.toContain('new-token-value');
    });

    it('POST / (create)', async () => {
      const { controller } = buildController({
        connectorsService: {
          create: jest.fn().mockResolvedValue(withAuth({ config: null })),
        },
      });
      const result: any = await controller.create(req('EDITOR'), {
        name: 'x',
        type: 'REST' as any,
        baseUrl: 'https://example.invalid',
        authType: 'BEARER_TOKEN' as any,
        authConfig: { token: TOKEN },
      });
      expectNoAuthConfig(result);
      expect(result.attachedToServer).toEqual({ id: 's1', name: 'Default' });
    });

    it('PUT :id/env-vars', async () => {
      const { controller } = build(withAuth({ userId: 'u1', config: null }));
      const result: any = await controller.updateEnvVars(req('EDITOR'), 'c1', {
        envVars: { WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_BUSINESS_ACCOUNT_ID: '1' },
      });
      expectNoAuthConfig(result);
      expect(result).toHaveProperty('warnings');
    });

    it('drops a decrypted authConfig as well as the stored ciphertext', async () => {
      const { controller } = build(withAuth({ authConfig: { token: TOKEN } }));
      expectNoAuthConfig(await controller.findOne(req('ADMIN'), 'c1'));
    });
  });
});

describe('PUT :id/env-vars on a catalog connector keeps working credentials', () => {
  const { encrypt, decrypt } = require('../common/crypto/encryption.util');

  const is24 = (authConfig: Record<string, unknown>, envVars: Record<string, string>) => ({
    id: 'c1',
    name: 'ImmobilienScout24',
    type: 'REST',
    authType: 'OAUTH1',
    userId: 'u1',
    organizationId: 'org1',
    baseUrl: 'https://rest.immobilienscout24.de/restapi/api',
    headers: null,
    config: { adapterSlug: 'immobilienscout24' },
    authConfig: encrypt(JSON.stringify(authConfig), VALID_ENCRYPTION_KEY),
    envVars,
  });

  const build = (connector: any) =>
    buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connector),
        update: jest.fn().mockImplementation(async (_id: string, data: any) => ({
          ...connector,
          ...data,
        })),
      },
    });

  it('does not overwrite a consumer key corrected in the auth editor', async () => {
    const connector = is24(
      { consumerKey: 'corrected-key', consumerSecret: 'app-secret' },
      { IS24_CONSUMER_KEY: 'someone@example.test', IS24_CONSUMER_SECRET: 'app-secret' },
    );
    const { controller, connectorsService } = build(connector);

    // The editor sends the (masked) secrets back empty and changes nothing.
    await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { IS24_CONSUMER_KEY: '', IS24_CONSUMER_SECRET: '' },
    });

    const data = connectorsService.update.mock.calls[0][1];
    expect(data.envVars).toEqual(connector.envVars);
    expect(data).not.toHaveProperty('authConfig');
    expect(data).not.toHaveProperty('baseUrl');
  });

  it('repairs an install from before the rename, reading the old variable names', async () => {
    const connector = is24(
      { consumerKey: '{{IS24_CONSUMER_KEY}}', consumerSecret: '{{IS24_CONSUMER_SECRET}}' },
      { IS24_CLIENT_ID: 'app-key', IS24_CLIENT_SECRET: 'app-secret' },
    );
    const { controller, connectorsService } = build(connector);

    const result: any = await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { IS24_CLIENT_ID: '', IS24_CLIENT_SECRET: '' },
    });

    const data = connectorsService.update.mock.calls[0][1];
    expect(data.authConfig).toEqual({ consumerKey: 'app-key', consumerSecret: 'app-secret' });
    expect(result.warnings).toEqual([
      expect.stringMatching(/^IS24_CONSUMER_KEY is not set; used IS24_CLIENT_ID/),
      expect.stringMatching(/^IS24_CONSUMER_SECRET is not set; used IS24_CLIENT_SECRET/),
    ]);
    expect(JSON.stringify(result)).not.toContain('app-secret');
  });

  it('applies a changed variable to the field that uses it', async () => {
    const connector = is24(
      { consumerKey: 'old-key', consumerSecret: 'app-secret', token: 'kept-token' },
      { IS24_CONSUMER_KEY: 'old-key', IS24_CONSUMER_SECRET: 'app-secret' },
    );
    const { controller, connectorsService } = build(connector);

    await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { IS24_CONSUMER_KEY: 'new-key', IS24_CONSUMER_SECRET: '' },
    });

    const data = connectorsService.update.mock.calls[0][1];
    expect(data.authConfig).toEqual({
      consumerKey: 'new-key',
      consumerSecret: 'app-secret',
      token: 'kept-token',
    });
    expect(decrypt(connector.authConfig, VALID_ENCRYPTION_KEY)).toContain('old-key');
  });

  it('keeps the stored key and names the variable when it is removed', async () => {
    const connector = is24(
      { consumerKey: 'working-key', consumerSecret: 'app-secret' },
      { IS24_CONSUMER_KEY: 'working-key', IS24_CONSUMER_SECRET: 'app-secret' },
    );
    const { controller, connectorsService } = build(connector);

    const result: any = await controller.updateEnvVars(req('ADMIN'), 'c1', {
      envVars: { IS24_CONSUMER_SECRET: '' },
    });

    const data = connectorsService.update.mock.calls[0][1];
    expect(data).not.toHaveProperty('authConfig');
    expect(result.warnings).toEqual([
      'IS24_CONSUMER_KEY is not set, so authConfig.consumerKey kept its stored ' +
        'value. Add IS24_CONSUMER_KEY to change it.',
    ]);
  });

  it('refuses an e-mail address arriving as the consumer key through a variable', async () => {
    const connector = is24(
      { consumerKey: 'working-key', consumerSecret: 'app-secret' },
      { IS24_CONSUMER_KEY: 'working-key', IS24_CONSUMER_SECRET: 'app-secret' },
    );
    const { controller, connectorsService } = build(connector);

    await expect(
      controller.updateEnvVars(req('ADMIN'), 'c1', {
        envVars: { IS24_CONSUMER_KEY: 'someone@example.test', IS24_CONSUMER_SECRET: '' },
      }),
    ).rejects.toThrow(/consumer key \(IS24_CONSUMER_KEY\) looks like an e-mail/);
    expect(connectorsService.update).not.toHaveBeenCalled();
  });
});

describe('PUT :id — switching to OAuth 1.0a', () => {
  const build = (connector: any) =>
    buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connector),
        update: jest.fn().mockResolvedValue(connector),
      },
    });
  const apiKeyConnector = {
    id: 'c1',
    type: 'REST',
    authType: 'API_KEY',
    userId: 'u1',
    organizationId: 'org1',
    baseUrl: 'https://api.example.test',
    config: null,
    envVars: null,
    headers: null,
  };

  it('refuses an e-mail address as the consumer key', async () => {
    const { controller, connectorsService } = build(apiKeyConnector);
    await expect(
      controller.update(req('ADMIN'), 'c1', {
        authType: 'OAUTH1' as any,
        authConfig: { consumerKey: ' someone@example.test ', consumerSecret: 's' },
      }),
    ).rejects.toThrow(/looks like an e-mail address/);
    expect(connectorsService.update).not.toHaveBeenCalled();
  });

  it('accepts a real consumer key', async () => {
    const { controller, connectorsService } = build(apiKeyConnector);
    await controller.update(req('ADMIN'), 'c1', {
      authType: 'OAUTH1' as any,
      authConfig: { consumerKey: 'app-key', consumerSecret: 's' },
    });
    expect(connectorsService.update).toHaveBeenCalledTimes(1);
  });

  it('does not apply the check to other auth types', async () => {
    const { controller, connectorsService } = build(apiKeyConnector);
    await controller.update(req('ADMIN'), 'c1', {
      authType: 'BASIC_AUTH' as any,
      authConfig: { consumerKey: 'someone@example.test', username: 'someone@example.test' },
    });
    expect(connectorsService.update).toHaveBeenCalledTimes(1);
  });
});

describe('PUT :id — config is merged, not replaced', () => {
  const stored = {
    id: 'c1',
    type: 'DATABASE',
    organizationId: 'org1',
    config: {
      adapterSlug: 'sap-s4hana-hana',
      adapterVersion: 'v1',
      readOnly: true,
      deniedTables: ['PA####'],
    },
  };

  it('keeps adapter keys and deniedTables when the form sends only readOnly', async () => {
    const { controller, connectorsService } = buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(stored),
        update: jest.fn().mockResolvedValue({ id: 'c1' }),
      },
    });
    await controller.update(req('ADMIN'), 'c1', { config: { readOnly: false } } as any);
    expect(connectorsService.update).toHaveBeenCalledWith('c1', {
      config: {
        adapterSlug: 'sap-s4hana-hana',
        adapterVersion: 'v1',
        readOnly: false,
        deniedTables: ['PA####'],
      },
    });
  });

  it('clears a key sent as null', async () => {
    const { controller, connectorsService } = buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(stored),
        update: jest.fn().mockResolvedValue({ id: 'c1' }),
      },
    });
    await controller.update(req('ADMIN'), 'c1', { config: { deniedTables: null } } as any);
    expect(connectorsService.update.mock.calls[0][1].config).not.toHaveProperty('deniedTables');
  });
});

describe('PUT :id — webhookEnabled toggled on update', () => {
  const baseConnector = {
    id: 'c1',
    type: 'REST',
    userId: 'u1',
    organizationId: 'org1',
    name: 'Stripe Billing',
    baseUrl: 'https://api.example.test',
    authType: 'NONE',
    config: null,
    envVars: null,
    headers: null,
    webhookEnabled: false,
    tools: [] as Array<{ id: string; endpointMapping: unknown }>,
  };

  it('creates the webhook builtin tool when webhookEnabled flips false -> true', async () => {
    const mcpToolCreate = jest.fn().mockResolvedValue(undefined);
    const { controller, prisma } = buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(baseConnector),
        update: jest.fn().mockResolvedValue({ ...baseConnector, webhookEnabled: true }),
      },
      prisma: {
        connector: { create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
        mcpTool: { create: mcpToolCreate, deleteMany: jest.fn() },
      },
    });

    await controller.update(req('ADMIN'), 'c1', {
      webhookEnabled: true,
      webhookProvider: 'stripe',
      webhookSecret: 'whsec_x',
    } as any);

    expect(mcpToolCreate).toHaveBeenCalledTimes(1);
    expect(mcpToolCreate.mock.calls[0][0].data).toMatchObject({
      connectorId: 'c1',
      name: 'stripe_billing_recent_events',
    });
    expect(prisma.mcpTool.deleteMany).not.toHaveBeenCalled();
  });

  it('removes the webhook builtin tool when webhookEnabled flips true -> false, matched by endpointMapping not name', async () => {
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const connectorWithTool = {
      ...baseConnector,
      webhookEnabled: true,
      // Renamed by hand after creation — removal must not depend on the name.
      tools: [{ id: 'tool_1', endpointMapping: { method: 'webhook_recent_events', path: '' } }],
    };
    const { controller, prisma } = buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(connectorWithTool),
        update: jest.fn().mockResolvedValue({ ...connectorWithTool, webhookEnabled: false }),
      },
      prisma: {
        connector: { create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
        mcpTool: { create: jest.fn(), deleteMany },
      },
    });

    await controller.update(req('ADMIN'), 'c1', { webhookEnabled: false } as any);

    expect(deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['tool_1'] } } });
    expect(prisma.mcpTool.create).not.toHaveBeenCalled();
  });

  it('does nothing tool-related when webhookEnabled is left unchanged', async () => {
    const { controller, prisma } = buildController({
      connectorsService: {
        findById: jest.fn().mockResolvedValue(baseConnector),
        update: jest.fn().mockResolvedValue(baseConnector),
      },
      prisma: {
        connector: { create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
        mcpTool: { create: jest.fn(), deleteMany: jest.fn() },
      },
    });

    await controller.update(req('ADMIN'), 'c1', { name: 'Stripe Billing v2' } as any);

    expect(prisma.mcpTool.create).not.toHaveBeenCalled();
    expect(prisma.mcpTool.deleteMany).not.toHaveBeenCalled();
  });
});

describe('GET :id/webhook/url and :id/webhook/events', () => {
  const baseConnector = {
    id: 'c1',
    userId: 'u1',
    organizationId: 'org1',
    name: 'Stripe Billing',
  };

  describe('webhookUrl', () => {
    it('builds the URL from SERVER_URL for the connector owner', async () => {
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
        serverUrl: 'https://amcp.example.com',
      });
      const result = await controller.webhookUrl(req('MEMBER'), 'c1');
      expect(result).toEqual({ url: 'https://amcp.example.com/api/webhooks/c1' });
    });

    it('falls back to localhost:4000 when SERVER_URL is unset, like oauthRedirectUri', async () => {
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
      });
      const result = await controller.webhookUrl(req('ADMIN'), 'c1');
      expect(result).toEqual({ url: 'http://localhost:4000/api/webhooks/c1' });
    });

    it('rejects a viewer, like any other connector setting', async () => {
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
      });
      await expect(controller.webhookUrl(req('VIEWER'), 'c1')).rejects.toThrow(ForbiddenException);
    });

    it('rejects a non-owner, non-admin member', async () => {
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
      });
      const otherMember = { user: { sub: 'u2', organizationId: 'org1', role: 'MEMBER' } };
      await expect(controller.webhookUrl(otherMember, 'c1')).rejects.toThrow(ForbiddenException);
    });

    it('rejects a caller from a different organization', async () => {
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
      });
      const otherOrg = { user: { sub: 'u1', organizationId: 'org2', role: 'ADMIN' } };
      await expect(controller.webhookUrl(otherOrg, 'c1')).rejects.toThrow(ForbiddenException);
    });
  });

  describe('webhookEventsList', () => {
    it('reads through to the service, scoped by connector and organization', async () => {
      const receivedAt = new Date('2026-01-01T00:00:00Z');
      const recentEvents = jest.fn().mockResolvedValue([
        {
          id: 'evt_1',
          provider: 'stripe',
          eventType: 'payment_intent.succeeded',
          externalId: 'evt_ext_1',
          payload: { customer: { name: 'Jane Doe', email: 'jane@example.com' } },
          receivedAt,
        },
      ]);
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
        webhookEvents: { recentEvents },
      });
      const result = await controller.webhookEventsList(req('ADMIN'), 'c1', '10', '2026-01-01T00:00:00Z');
      expect(recentEvents).toHaveBeenCalledWith('c1', 'org1', { limit: 10, since: '2026-01-01T00:00:00Z' });
      expect(result).toEqual({
        events: [{ id: 'evt_1', provider: 'stripe', eventType: 'payment_intent.succeeded', externalId: 'evt_ext_1', receivedAt }],
      });
    });

    it('never returns payload, unlike the MCP tool reading the same table', async () => {
      const recentEvents = jest.fn().mockResolvedValue([
        {
          id: 'evt_1',
          provider: 'stripe',
          eventType: 'payment_intent.succeeded',
          externalId: 'evt_ext_1',
          payload: { customer: { name: 'Jane Doe', email: 'jane@example.com' } },
          receivedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ]);
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
        webhookEvents: { recentEvents },
      });
      const result = await controller.webhookEventsList(req('ADMIN'), 'c1');
      expect(result.events[0]).not.toHaveProperty('payload');
      expect(JSON.stringify(result)).not.toContain('Jane Doe');
    });

    it('passes limit/since through as undefined when not given, leaving the service default', async () => {
      const recentEvents = jest.fn().mockResolvedValue([]);
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
        webhookEvents: { recentEvents },
      });
      await controller.webhookEventsList(req('ADMIN'), 'c1');
      expect(recentEvents).toHaveBeenCalledWith('c1', 'org1', { limit: undefined, since: undefined });
    });

    it('rejects a viewer', async () => {
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
      });
      await expect(controller.webhookEventsList(req('VIEWER'), 'c1')).rejects.toThrow(ForbiddenException);
    });

    it('rejects a non-owner, non-admin member', async () => {
      const { controller } = buildController({
        connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector) },
      });
      const otherMember = { user: { sub: 'u2', organizationId: 'org1', role: 'MEMBER' } };
      await expect(controller.webhookEventsList(otherMember, 'c1')).rejects.toThrow(ForbiddenException);
    });
  });
});

describe('PUT :id and POST — the webhook plan cap (#1393)', () => {
  const baseConnector = {
    id: 'c1',
    type: 'REST',
    userId: 'u1',
    organizationId: 'org1',
    name: 'Stripe Billing',
    baseUrl: 'https://api.example.test',
    authType: 'NONE',
    config: null,
    envVars: null,
    headers: null,
    webhookEnabled: false,
    isActive: true,
    tools: [] as Array<{ id: string; endpointMapping: unknown }>,
  };
  const prisma = () => ({
    connector: { create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
    mcpTool: { create: jest.fn(), deleteMany: jest.fn() },
  });

  it('checks the cap when webhooks go from off to on, before anything is saved', async () => {
    const update = jest.fn().mockResolvedValue({ ...baseConnector, webhookEnabled: true });
    const { controller, licenseGuard } = buildController({
      connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector), update },
      prisma: prisma(),
    });
    await controller.update(req('ADMIN'), 'c1', { webhookEnabled: true } as any);
    expect(licenseGuard.checkCanEnableWebhook).toHaveBeenCalledWith('org1');
    expect(licenseGuard.checkCanEnableWebhook.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[0]);
  });

  it('saves nothing when the cap refuses', async () => {
    const update = jest.fn();
    const refusal = new Error('Your plan includes inbound webhooks on 1 connector.');
    const { controller } = buildController({
      connectorsService: { findById: jest.fn().mockResolvedValue(baseConnector), update },
      prisma: prisma(),
      licenseGuard: {
        checkCanCreateConnector: jest.fn(),
        checkCanEnableWebhook: jest.fn().mockRejectedValue(refusal),
      },
    });
    await expect(controller.update(req('ADMIN'), 'c1', { webhookEnabled: true } as any)).rejects.toBe(refusal);
    expect(update).not.toHaveBeenCalled();
  });

  it('never checks when webhooks stay on or are turned off', async () => {
    const on = { ...baseConnector, webhookEnabled: true };
    for (const dto of [{ webhookEnabled: true }, { webhookEnabled: false }, { name: 'Renamed' }]) {
      const { controller, licenseGuard } = buildController({
        connectorsService: {
          findById: jest.fn().mockResolvedValue(on),
          update: jest.fn().mockResolvedValue({ ...on, ...dto }),
        },
        prisma: prisma(),
      });
      await controller.update(req('ADMIN'), 'c1', dto as any);
      expect(licenseGuard.checkCanEnableWebhook).not.toHaveBeenCalled();
    }
  });

  it('checks the cap when a connector is created with webhooks on, and only then', async () => {
    const withWebhook = buildController();
    await withWebhook.controller.create(req('ADMIN'), { name: 'Stripe', type: 'REST', baseUrl: 'https://api.example.test', webhookEnabled: true } as any);
    expect(withWebhook.licenseGuard.checkCanEnableWebhook).toHaveBeenCalledWith('org1');

    const without = buildController();
    await without.controller.create(req('ADMIN'), { name: 'Plain', type: 'REST', baseUrl: 'https://api.example.test' } as any);
    expect(without.licenseGuard.checkCanEnableWebhook).not.toHaveBeenCalled();
  });
});

describe('POST :id/import — JSON definitions are additive', () => {
  const existing = [
    { id: 't1', name: 'sap_guide', operationId: null, endpointMapping: { method: 'static', path: '' }, deprecatedAt: new Date(), isEnabled: false },
    { id: 't2', name: 'sap_query', operationId: null, endpointMapping: { method: 'query', path: '${query}' }, deprecatedAt: null, isEnabled: true },
  ];

  function build() {
    const prisma = {
      connector: { update: jest.fn() },
      mcpTool: {
        findMany: jest.fn().mockResolvedValue(existing),
        update: jest.fn().mockImplementation(({ where, data }: any) => Promise.resolve({ id: where.id, ...data })),
        create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'new', ...data })),
      },
    };
    const { controller } = buildController({
      prisma,
      connectorsService: {
        findById: jest.fn().mockResolvedValue({ id: 'c1', type: 'DATABASE', organizationId: 'org1' }),
      },
    });
    return { controller, prisma };
  }

  it('adds a tool without retiring the others, and matches a static tool by name', async () => {
    const { controller, prisma } = build();
    const tools = [
      { name: 'kpi_dso', description: 'DSO', parameters: {}, endpointMapping: { method: 'query', path: 'SELECT 1 FROM DUMMY' } },
      { name: 'sap_guide', description: 'Guide', parameters: {}, endpointMapping: { method: 'static', path: '', staticResponse: 'x' } },
    ];
    const out: any = await controller.importTools(req('ADMIN'), 'c1', { source: 'json', content: JSON.stringify(tools) } as any);

    expect(out.deprecated).toEqual([]);
    expect(prisma.mcpTool.create).toHaveBeenCalledTimes(1);
    const guideUpdate = prisma.mcpTool.update.mock.calls.find((c: any) => c[0].where.id === 't1');
    expect(guideUpdate[0].data).toMatchObject({ deprecatedAt: null, isEnabled: true });
    expect(prisma.mcpTool.update.mock.calls.find((c: any) => c[0].where.id === 't2')).toBeUndefined();
  });
});

describe('re-import never renames a tool onto a name in use (ANYTHINGMCP-CLOUD-BACKEND-9)', () => {
  type Row = {
    id: string;
    connectorId: string;
    name: string;
    operationId: string | null;
    endpointMapping: any;
    description?: string;
    deprecatedAt: Date | null;
    isEnabled: boolean;
  };

  /** In-memory mcpTool table with the (connectorId, name) unique key enforced like Postgres. */
  function build(rows: Row[]) {
    let seq = 0;
    const unique = (connectorId: string, name: string, id?: string) => {
      if (rows.some((r) => r.connectorId === connectorId && r.name === name && r.id !== id)) {
        throw Object.assign(new Error('Unique constraint failed on mcp_tools_connector_id_name_key'), { code: 'P2002' });
      }
    };
    const prisma = {
      mcpTool: {
        findMany: jest.fn(async () => rows.map((r) => ({ ...r }))),
        update: jest.fn(async ({ where, data }: any) => {
          const target = rows.find((r) => r.id === where.id)!;
          if (data.name !== undefined) unique(target.connectorId, data.name, target.id);
          Object.assign(target, data);
          return { ...target };
        }),
        create: jest.fn(async ({ data }: any) => {
          unique(data.connectorId, data.name);
          const created = { id: `new${++seq}`, deprecatedAt: null, isEnabled: true, ...data };
          rows.push(created);
          return { ...created };
        }),
      },
    };
    const { controller } = buildController({ prisma, connectorsService: { addEnvVars: jest.fn() } });
    const connector = { id: 'c1', name: 'Shop', type: 'REST', envVars: null };
    const run = (parsedTools: any[]): Promise<any> => (controller as any).createToolsFromParsed(connector, parsedTools);
    return { run, rows };
  }

  const row = (id: string, name: string, method: string, path: string, operationId: string | null = null): Row => ({
    id,
    connectorId: 'c1',
    name,
    operationId,
    endpointMapping: { method, path },
    deprecatedAt: null,
    isEnabled: true,
  });
  const parsed = (name: string, method: string, path: string, extra: Record<string, unknown> = {}) => ({
    name,
    description: `${name} v2`,
    parameters: { type: 'object', properties: {} },
    endpointMapping: { method, path },
    ...extra,
  });

  it('two endpoints that swapped names keep their names, refresh the rest and report both', async () => {
    const { run, rows } = build([row('a', 'list_orders', 'GET', '/orders'), row('b', 'list_items', 'GET', '/items')]);
    const out = await run([parsed('list_items', 'GET', '/orders'), parsed('list_orders', 'GET', '/items')]);

    expect(out.updated).toBe(2);
    expect(out.created).toBe(0);
    expect(out.renameConflicts).toEqual([
      { toolId: 'a', kept: 'list_orders', wanted: 'list_items' },
      { toolId: 'b', kept: 'list_items', wanted: 'list_orders' },
    ]);
    expect(rows.find((r) => r.id === 'a')).toMatchObject({ name: 'list_orders', description: 'list_items v2' });
    expect(rows.find((r) => r.id === 'b')).toMatchObject({ name: 'list_items', description: 'list_orders v2' });
  });

  it('a rename onto the name of another existing tool keeps the old name instead of failing', async () => {
    const { run, rows } = build([
      row('a', 'get_customer', 'GET', '/customers/{id}', 'getCustomer'),
      row('b', 'get_customer_v2', 'GET', '/v2/customers/{id}'),
    ]);
    const out = await run([
      parsed('get_customer_v2', 'GET', '/customers/{id}', { operationId: 'getCustomer' }),
      parsed('get_customer_v2', 'GET', '/v2/customers/{id}'),
    ]);

    expect(out.renameConflicts).toEqual([{ toolId: 'a', kept: 'get_customer', wanted: 'get_customer_v2' }]);
    expect(out.deprecated).toEqual([]);
    expect(rows.find((r) => r.id === 'a')).toMatchObject({ name: 'get_customer', description: 'get_customer_v2 v2' });
    expect(rows.find((r) => r.id === 'b')).toMatchObject({ name: 'get_customer_v2', description: 'get_customer_v2 v2' });
  });

  it('a rename onto the name of a retired tool keeps the old name', async () => {
    const { run, rows } = build([row('a', 'orders', 'GET', '/orders'), row('b', 'list_orders', 'GET', '/legacy/orders')]);
    const out = await run([parsed('list_orders', 'GET', '/orders')]);

    expect(out.renameConflicts).toEqual([{ toolId: 'a', kept: 'orders', wanted: 'list_orders' }]);
    expect(out.deprecated).toEqual(['list_orders']);
    expect(rows.find((r) => r.id === 'a')!.name).toBe('orders');
  });

  it('applies a rename once a later entry of the same import frees the name', async () => {
    const { run, rows } = build([row('a', 'orders', 'GET', '/orders'), row('b', 'list_orders', 'GET', '/v1/orders')]);
    const out = await run([parsed('list_orders', 'GET', '/orders'), parsed('list_orders_v1', 'GET', '/v1/orders')]);

    expect(out.renameConflicts).toEqual([]);
    expect(rows.map((r) => r.name).sort()).toEqual(['list_orders', 'list_orders_v1']);
    expect(out.tools.find((t: any) => t.id === 'a').name).toBe('list_orders');
  });

  it('two parsed tools with the same name: the first is created, the second skipped and reported', async () => {
    const { run, rows } = build([]);
    const out = await run([parsed('search', 'GET', '/search'), parsed('search', 'POST', '/search')]);

    expect(out.created).toBe(1);
    expect(out.skipped).toEqual(['search']);
    expect(rows).toHaveLength(1);
    expect(rows[0].endpointMapping).toEqual({ method: 'GET', path: '/search' });
  });

  it('a duplicate name does not overwrite the existing tool the first entry matched', async () => {
    const { run, rows } = build([row('a', 'search', 'GET', '/search')]);
    const out = await run([parsed('search', 'GET', '/search'), parsed('search', 'POST', '/search')]);

    expect(out.updated).toBe(1);
    expect(out.skipped).toEqual(['search']);
    expect(rows).toHaveLength(1);
    expect(rows[0].endpointMapping).toEqual({ method: 'GET', path: '/search' });
  });

  it('a normal re-import updates in place, renames freely and reports nothing', async () => {
    const { run, rows } = build([
      row('a', 'list_orders', 'GET', '/orders', 'listOrders'),
      row('b', 'get_order', 'GET', '/orders/{id}'),
      row('c', 'old_tool', 'GET', '/gone'),
    ]);
    const out = await run([
      parsed('orders_list', 'GET', '/orders', { operationId: 'listOrders' }),
      parsed('get_order', 'GET', '/orders/{id}'),
      parsed('create_order', 'POST', '/orders'),
    ]);

    expect(out).toMatchObject({ created: 1, updated: 2, deprecated: ['old_tool'], skipped: [], renameConflicts: [] });
    expect(out.message).toBe('Imported tools: created 1, updated 2, deprecated 1');
    expect(rows.find((r) => r.id === 'a')!.name).toBe('orders_list');
    expect(rows.find((r) => r.id === 'c')).toMatchObject({ isEnabled: false });
  });
});

describe('POST :id/import — several tools on one method and path', () => {
  type Row = { id: string; name: string; origin: string; operationId: string | null; endpointMapping: any; deprecatedAt: Date | null; isEnabled: boolean };
  const body = (kind: string) => ({ method: 'POST', path: '/messages', bodyTemplate: `{"type":"${kind}"}` });
  const row = (id: string, name: string, endpointMapping: unknown, over: Partial<Row> = {}): Row => ({
    id, name, endpointMapping, origin: 'catalog', operationId: null, deprecatedAt: null, isEnabled: true, ...over,
  });
  const def = (name: string, endpointMapping: unknown) => ({
    name, description: name, parameters: { type: 'object', properties: {} }, endpointMapping,
  });
  const catalog = () => [
    row('m', 'chat_send_message', body('text')),
    row('e', 'chat_send_email', body('email')),
    row('t', 'chat_send_template', body('template')),
  ];

  function build(rows: Row[], parsers: Record<string, unknown> = {}) {
    const before = JSON.parse(JSON.stringify(rows));
    let seq = 0;
    const prisma = {
      connector: { update: jest.fn() },
      mcpTool: {
        findMany: jest.fn(async () => rows.map((r) => ({ ...r }))),
        update: jest.fn(async ({ where, data }: any) => {
          const target = rows.find((r) => r.id === where.id)!;
          // Prisma skips undefined fields.
          Object.assign(target, JSON.parse(JSON.stringify(data)));
          return { ...target };
        }),
        create: jest.fn(async ({ data }: any) => {
          const created = { id: `new${++seq}`, origin: 'user', deprecatedAt: null, isEnabled: true, ...data };
          rows.push(created);
          return { ...created };
        }),
      },
    };
    const { controller } = buildController({
      prisma,
      connectorsService: {
        findById: jest.fn().mockResolvedValue({
          id: 'c1', name: 'Chat', type: 'REST', baseUrl: 'https://api.example.test', organizationId: 'org1', userId: 'u1', envVars: null,
        }),
        addEnvVars: jest.fn(),
      },
    });
    Object.assign(controller, parsers);
    const run = (source: string, content: unknown): Promise<any> =>
      controller.importTools(req('ADMIN'), 'c1', {
        source, content: typeof content === 'string' ? content : JSON.stringify(content),
      } as any);
    const kind = (name: string) => rows.find((r) => r.name === name)?.endpointMapping.bodyTemplate;
    return { rows, before, run, kind };
  }

  it('JSON: new names are new tools, and restoring one catalog tool touches no other', async () => {
    const { rows, before, run, kind } = build(catalog());
    const out = await run('json', [
      def('chat_upload_file', { method: 'POST', path: '/files' }),
      def('chat_send_file', body('media')),
      def('chat_send_template_file', body('template-file')),
    ]);
    expect(out).toMatchObject({ created: 3, updated: 0, deprecated: [], renameConflicts: [] });
    expect(rows.slice(0, 3)).toEqual(before);
    expect(rows.slice(3).every((r) => r.origin === 'user')).toBe(true);

    const restored = await run('json', [def('chat_send_template', body('template'))]);
    expect(restored).toMatchObject({ created: 0, updated: 1 });
    expect(rows).toHaveLength(6);
    expect(rows.find((r) => r.id === 't')).toMatchObject({ name: 'chat_send_template', origin: 'catalog' });
    expect(kind('chat_send_template_file')).toBe(body('template-file').bodyTemplate);
    expect(kind('chat_send_file')).toBe(body('media').bodyTemplate);
  });

  // Whatever order the database returns the rows in.
  it.each([0, 1, 2])('JSON: a tool imported under its own name updates that tool only (row order %i)', async (shift) => {
    const all = catalog();
    const { rows, run } = build([...all.slice(shift), ...all.slice(0, shift)]);
    const out = await run('json', [def('chat_send_email', body('email-v2'))]);
    expect(out).toMatchObject({ created: 0, updated: 1, renameConflicts: [] });
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.name, r.endpointMapping.bodyTemplate]]))).toEqual({
      m: ['chat_send_message', body('text').bodyTemplate],
      e: ['chat_send_email', body('email-v2').bodyTemplate],
      t: ['chat_send_template', body('template').bodyTemplate],
    });
  });

  it('cURL: adds a tool next to the ones sharing its address, and updates it when run again', async () => {
    const { rows, before, run } = build(catalog(), { curlParser: new CurlParser() });
    const curl = `curl -X POST 'https://api.example.test/messages' -H 'Content-Type: application/json' -d '{"body":"hi"}'`;
    expect(await run('curl', curl)).toMatchObject({ created: 1, updated: 0, deprecated: [] });
    expect(rows.slice(0, 3)).toEqual(before);
    expect(await run('curl', curl)).toMatchObject({ created: 0, updated: 1, deprecated: [] });
    expect(rows).toHaveLength(4);
  });

  it('cURL: leaves a catalog tool alone, but still updates the one tool of the user on that address', async () => {
    const curl = `curl 'https://api.example.test/channels'`;
    const get = { method: 'GET', path: '/channels' };
    const shipped = build([row('c', 'chat_list_channels', get)], { curlParser: new CurlParser() });
    expect(await shipped.run('curl', curl)).toMatchObject({ created: 1, updated: 0 });
    expect(shipped.rows[0]).toEqual(shipped.before[0]);

    const own = build([row('c', 'my_channels', get, { origin: 'user' })], { curlParser: new CurlParser() });
    expect(await own.run('curl', curl)).toMatchObject({ created: 0, updated: 1 });
  });

  it('Postman: a re-import updates each request in its own tool, whatever the order', async () => {
    const request = (name: string, type: string) => ({
      name,
      request: {
        method: 'POST',
        url: { raw: 'https://api.example.test/messages', path: ['messages'] },
        body: { mode: 'raw', raw: JSON.stringify({ [type]: 'x' }), options: { raw: { language: 'json' } } },
      },
    });
    const items = [request('Send text', 'text'), request('Send email', 'email'), request('Send template', 'template')];
    const collection = (item: unknown[]) => ({ info: { name: 'Chat', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item });
    const { rows, run } = build([], { postmanParser: new PostmanParser() });
    expect(await run('postman', collection(items))).toMatchObject({ created: 3, skipped: [] });
    const first = JSON.parse(JSON.stringify(rows.map((r) => [r.id, r.name, r.endpointMapping])));

    expect(await run('postman', collection([...items].reverse()))).toMatchObject({
      created: 0, updated: 3, deprecated: [], skipped: [], renameConflicts: [],
    });
    expect(rows.map((r) => [r.id, r.name, r.endpointMapping])).toEqual(first);
  });

  it('OpenAPI: a renamed operation keeps its tool; a catalog tool it renames becomes the user\'s', async () => {
    const spec = (operationId: string) => ({
      openapi: '3.0.0', info: { title: 'Chat', version: '1' },
      paths: { '/channels': { get: { operationId, responses: { 200: { description: 'ok' } } } } },
    });
    const get = { method: 'GET', path: '/channels' };
    const { rows, run } = build([row('c', 'chat_list_channels', get)], { openApiParser: new OpenApiParser() });
    expect(await run('openapi', spec('listChannels'))).toMatchObject({ created: 0, updated: 1, deprecated: [] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'c', operationId: 'listChannels', origin: 'user', isEnabled: true });
    const name = rows[0].name;
    expect(await run('openapi', spec('getChannels'))).toMatchObject({ created: 0, updated: 1, deprecated: [] });
    expect(rows[0].id).toBe('c');
    expect(rows[0].name).not.toBe(name);
  });
});

describe('ConnectorsController — switching a connector back on at the plan limit', () => {
  const build = (over: Record<string, unknown>, usageAnalytics?: unknown) => {
    const connector = {
      id: 'c1', userId: 'u1', organizationId: 'org1', type: 'WEBHOOK', baseUrl: 'usage-analytics:', authType: 'NONE',
      isActive: false, config: {}, ...over,
    };
    const licenseGuard = { checkCanActivateConnector: jest.fn().mockRejectedValue(new Error('PLAN_LIMIT')) };
    const connectorsService = {
      findById: jest.fn().mockResolvedValue(connector),
      update: jest.fn().mockResolvedValue({ ...connector, isActive: true }),
    };
    const mcpServer = { reloadConnectorTools: jest.fn().mockResolvedValue(undefined) };
    return { ...buildController({ connectorsService, licenseGuard, mcpServer, usageAnalytics }), licenseGuard, service: connectorsService };
  };
  const admin = { user: { sub: 'u1', role: 'ADMIN', organizationId: 'org1' } } as any;

  it('never counts Usage Analytics (#2249)', async () => {
    const settings = { get: jest.fn().mockResolvedValue({ enabled: true, names: false }) };
    const { controller, licenseGuard, service } = build({}, settings);
    await controller.update(admin, 'c1', { isActive: true } as any);
    expect(settings.get).toHaveBeenCalledWith('org1');
    expect(licenseGuard.checkCanActivateConnector).not.toHaveBeenCalled();
    expect(service.update).toHaveBeenCalled();
  });

  it('pauses it again when usage reports were switched off meanwhile', async () => {
    const settings = { get: jest.fn().mockResolvedValueOnce({ enabled: true, names: false }).mockResolvedValue({ enabled: false, names: false }) };
    const { controller, service } = build({}, settings);
    await controller.update(admin, 'c1', { isActive: true } as any);
    expect(service.update).toHaveBeenLastCalledWith('c1', { isActive: false });
  });

  it.each([
    ['off', { get: jest.fn().mockResolvedValue({ enabled: false, names: false }) }],
    ['unknown', undefined],
  ])('refuses Usage Analytics while its switch is %s', async (_label, settings) => {
    const { controller, service } = build({}, settings);
    await expect(controller.update(admin, 'c1', { isActive: true } as any)).rejects.toThrow(ConflictException);
    expect(service.update).not.toHaveBeenCalled();
    // Pausing it, or a change that leaves it paused, is never refused.
    await controller.update(admin, 'c1', { name: 'Usage' } as any);
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it('counts any other connector', async () => {
    const { controller, service } = build({ type: 'REST', baseUrl: 'https://api.example.com' });
    await expect(controller.update(admin, 'c1', { isActive: true } as any)).rejects.toThrow('PLAN_LIMIT');
    expect(service.update).not.toHaveBeenCalled();
  });
});
