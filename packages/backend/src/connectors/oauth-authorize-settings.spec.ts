import {
  resolveProviderRedirectUri,
  resolveRestAuthorizeSettings,
  resolveScopeList,
} from './oauth-authorize-settings';
import { getAdapter } from '../adapters/catalog';

const etsyCatalog = getAdapter('etsy')!.connector.authConfig!;
const pinterestCatalog = getAdapter('pinterest')!.connector.authConfig!;

describe('resolveRestAuthorizeSettings', () => {
  it('uses the stored settings as they are when the row has its own authorization URL', () => {
    const settings = resolveRestAuthorizeSettings(
      {
        clientId: 'cid',
        clientSecret: 'sec',
        authorizationUrl: 'https://login.datev.de/openidsandbox/authorize',
        tokenUrl: 'https://sandbox-api.datev.de/token',
        tokenAuthMethod: 'basic',
        scopes: 'accounting:clients:read',
      },
      null,
      // Even with catalog values at hand, a configured row is not mixed with them.
      { authorizationUrl: 'https://elsewhere.example/authorize', scopes: 'other' },
    );
    expect(settings).toEqual({
      clientId: 'cid',
      clientSecret: 'sec',
      authorizationUrl: 'https://login.datev.de/openidsandbox/authorize',
      tokenUrl: 'https://sandbox-api.datev.de/token',
      scope: 'accounting:clients:read',
      tokenAuthMethod: 'basic',
      pkce: true,
      adopted: {},
      missingVars: [],
    });
  });

  describe('pkce', () => {
    const own = {
      clientId: 'cid',
      authorizationUrl: 'https://x.example/auth',
      tokenUrl: 'https://x.example/token',
    };

    it('is on by default, with or without a catalog adapter', () => {
      expect(resolveRestAuthorizeSettings(own, null).pkce).toBe(true);
      expect(resolveRestAuthorizeSettings(own, null, etsyCatalog).pkce).toBe(true);
    });

    it('is off when the row says so, as a boolean or its string form', () => {
      expect(resolveRestAuthorizeSettings({ ...own, pkce: false }, null).pkce).toBe(false);
      expect(resolveRestAuthorizeSettings({ ...own, pkce: 'false' }, null).pkce).toBe(false);
    });

    it("takes the catalog's value for a row that has none, and the row's over the catalog's", () => {
      const linkedinAds = getAdapter('linkedin-ads')!.connector.authConfig!;
      expect(linkedinAds.pkce).toBe(false);
      expect(resolveRestAuthorizeSettings(own, null, linkedinAds).pkce).toBe(false);
      expect(resolveRestAuthorizeSettings({ ...own, pkce: true }, null, linkedinAds).pkce).toBe(true);
    });
  });

  it('asks for the scopes the catalog added since a connector was installed', () => {
    const previous = getAdapter('etsy')!.previousOAuthScopes;
    const row = {
      clientId: 'cid',
      clientSecret: 'sec',
      authorizationUrl: etsyCatalog.authorizationUrl,
      tokenUrl: etsyCatalog.tokenUrl,
      scopes: 'listings_r shops_r transactions_r email_r',
    };
    const settings = resolveRestAuthorizeSettings(row, null, etsyCatalog, previous);
    expect(settings.scope).toBe(etsyCatalog.scopes);
    // Written back once the authorization succeeds, like every adopted value.
    expect(settings.adopted).toEqual({ scopes: etsyCatalog.scopes });

    // The write set asked for before listings_d was added widens too.
    const writeRow = { ...row, scopes: 'email_r shops_r listings_r listings_w transactions_r transactions_w' };
    expect(resolveRestAuthorizeSettings(writeRow, null, etsyCatalog, previous).adopted).toEqual({ scopes: etsyCatalog.scopes });

    // A hand-picked subset is not one of the adapter's earlier sets: kept.
    const narrowed = resolveRestAuthorizeSettings({ ...row, scopes: 'listings_r' }, null, etsyCatalog, previous);
    expect(narrowed.scope).toBe('listings_r');
    expect(narrowed.adopted).toEqual({});

    // Without a history on the adapter nothing is widened.
    expect(resolveRestAuthorizeSettings(row, null, etsyCatalog).adopted).toEqual({});
  });

  describe('scopes the catalog dropped (Mercado Libre)', () => {
    const meli = getAdapter('mercado-libre')!;
    const meliCatalog = meli.connector.authConfig!;
    const env = {
      MERCADO_LIBRE_CLIENT_ID: '1234567890123456',
      MERCADO_LIBRE_CLIENT_SECRET: 's'.repeat(32),
      MERCADO_LIBRE_SITE_DOMAIN: 'mercadolivre.com.br',
    };
    // As an install copies it: the adapter's authConfig, placeholders kept.
    const installed = (scopes?: string) => ({
      clientId: '{{MERCADO_LIBRE_CLIENT_ID}}',
      clientSecret: '{{MERCADO_LIBRE_CLIENT_SECRET}}',
      authorizationUrl: 'https://auth.{{MERCADO_LIBRE_SITE_DOMAIN}}/authorization',
      tokenUrl: 'https://api.mercadolibre.com/oauth/token',
      ...(scopes !== undefined ? { scopes } : {}),
    });

    it('declares no scopes and lists the set it used to ask for', () => {
      expect(meliCatalog.scopes).toBeUndefined();
      expect(meli.previousOAuthScopes).toEqual(['offline_access read write']);
    });

    it('asks a new connector for no scope', () => {
      const settings = resolveRestAuthorizeSettings(
        { ...meliCatalog },
        env,
        meliCatalog,
        meli.previousOAuthScopes,
      );
      expect(settings.scope).toBeUndefined();
      expect(settings.adopted).toEqual({});
      expect(settings.authorizationUrl).toBe('https://auth.mercadolivre.com.br/authorization');
    });

    it('drops the old set from a connector installed with it, in any order', () => {
      for (const scopes of ['offline_access read write', 'write read offline_access', 'offline_access,read,write']) {
        const settings = resolveRestAuthorizeSettings(
          installed(scopes),
          env,
          meliCatalog,
          meli.previousOAuthScopes,
        );
        expect(settings.scope).toBeUndefined();
        // Stored as empty once the authorization succeeds, as the OAuth
        // settings form stores a cleared field.
        expect(settings.adopted).toEqual({ scopes: '' });
      }
    });

    it('leaves a scope list edited by hand as it is', () => {
      for (const scopes of ['offline_access read', 'offline_access read write urn:ml:all']) {
        const settings = resolveRestAuthorizeSettings(
          installed(scopes),
          env,
          meliCatalog,
          meli.previousOAuthScopes,
        );
        expect(settings.scope).toBe(scopes);
        expect(settings.adopted).toEqual({});
      }
    });

    it('stays without scope once the empty value is stored', () => {
      const settings = resolveRestAuthorizeSettings(
        installed(''),
        env,
        meliCatalog,
        meli.previousOAuthScopes,
      );
      expect(settings.scope).toBeUndefined();
      expect(settings.adopted).toEqual({});
    });

    it('drops nothing without the catalog adapter or its history', () => {
      const row = installed('offline_access read write');
      expect(resolveRestAuthorizeSettings(row, env).scope).toBe('offline_access read write');
      expect(resolveRestAuthorizeSettings(row, env, meliCatalog).scope).toBe('offline_access read write');
      expect(
        resolveRestAuthorizeSettings(row, env, undefined, meli.previousOAuthScopes).scope,
      ).toBe('offline_access read write');
    });
  });

  it('resolves placeholders from the env vars', () => {
    const settings = resolveRestAuthorizeSettings(
      {
        clientId: '{{ETSY_CLIENT_ID}}',
        clientSecret: '{{ETSY_CLIENT_SECRET}}',
        authorizationUrl: 'https://www.etsy.com/oauth/connect',
        tokenUrl: 'https://api.etsy.com/v3/public/oauth/token',
      },
      { ETSY_CLIENT_ID: 'keystring', ETSY_CLIENT_SECRET: 'secret' },
    );
    expect(settings.clientId).toBe('keystring');
    expect(settings.clientSecret).toBe('secret');
    expect(settings.missingVars).toEqual([]);
  });

  it('names the variables that are still unset', () => {
    const settings = resolveRestAuthorizeSettings(
      { clientId: '{{ETSY_CLIENT_ID}}', clientSecret: '{{ETSY_CLIENT_SECRET}}' },
      {},
      etsyCatalog,
    );
    expect(settings.missingVars).toEqual(['ETSY_CLIENT_ID', 'ETSY_CLIENT_SECRET']);
  });

  it('gives an Etsy row installed before the browser flow existed the catalog endpoints', () => {
    // The shape of an existing Etsy row: no authorizationUrl, no scopes.
    const settings = resolveRestAuthorizeSettings(
      {
        grant: 'refresh_token',
        tokenUrl: 'https://api.etsy.com/v3/public/oauth/token',
        clientId: 'keystring',
        clientSecret: 'secret',
        refreshToken: 'rt',
        extraHeaders: { 'x-api-key': 'keystring:secret' },
      },
      null,
      etsyCatalog,
    );
    expect(settings.authorizationUrl).toBe('https://www.etsy.com/oauth/connect');
    expect(settings.scope).toBe('email_r shops_r shops_w listings_r listings_w listings_d transactions_r transactions_w');
    expect(settings.tokenUrl).toBe('https://api.etsy.com/v3/public/oauth/token');
    // Etsy authenticates the client in the body: nothing to adopt there.
    expect(settings.tokenAuthMethod).toBeUndefined();
    expect(settings.adopted).toEqual({
      authorizationUrl: 'https://www.etsy.com/oauth/connect',
      scopes: 'email_r shops_r shops_w listings_r listings_w listings_d transactions_r transactions_w',
    });
  });

  it('adopts HTTP Basic for an existing Pinterest row, as Pinterest requires', () => {
    const settings = resolveRestAuthorizeSettings(
      {
        clientId: 'app-id',
        clientSecret: 'app-secret',
        refreshToken: 'pinr.old',
        tokenUrl: 'https://api.pinterest.com/v5/oauth/token',
      },
      null,
      pinterestCatalog,
    );
    expect(settings.authorizationUrl).toBe('https://www.pinterest.com/oauth/');
    expect(settings.tokenAuthMethod).toBe('basic');
    expect(settings.adopted).toEqual({
      authorizationUrl: 'https://www.pinterest.com/oauth/',
      tokenAuthMethod: 'basic',
      scopes: 'boards:read,boards:write,pins:read,pins:write,user_accounts:read',
    });
  });

  it('keeps what the row has over the catalog when it adopts', () => {
    const settings = resolveRestAuthorizeSettings(
      { clientId: 'id', scopes: 'listings_w', tokenUrl: 'https://own.example/token' },
      null,
      etsyCatalog,
    );
    expect(settings.scope).toBe('listings_w');
    expect(settings.tokenUrl).toBe('https://own.example/token');
    expect(settings.adopted).toEqual({
      authorizationUrl: 'https://www.etsy.com/oauth/connect',
    });
  });

  it('does not adopt a catalog value that needs install-time credentials', () => {
    const settings = resolveRestAuthorizeSettings({ clientId: 'id' }, null, {
      authorizationUrl: 'https://{{TENANT}}.example.com/oauth/authorize',
    });
    expect(settings.authorizationUrl).toBe('');
    expect(settings.adopted).toEqual({});
  });

  describe('private_key_jwt (Revolut Business)', () => {
    const revolut = getAdapter('revolut-business')!.connector.authConfig!;

    it('resolves the signing key and claims from the env vars', () => {
      const settings = resolveRestAuthorizeSettings(revolut, {
        REVOLUT_CLIENT_ID: 'rev-client',
        REVOLUT_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----',
        REVOLUT_REDIRECT_DOMAIN: 'cloud.anythingmcp.com',
      });
      expect(settings.missingVars).toEqual([]);
      expect(settings.clientSecret).toBeUndefined();
      expect(settings.tokenAuthMethod).toBe('private_key_jwt');
      expect(settings.clientAssertion).toEqual({
        privateKey: '-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----',
        clientId: 'rev-client',
        tokenUrl: 'https://b2b.revolut.com/api/1.0/auth/token',
        algorithm: 'RS256',
        ttlSeconds: 300,
        keyId: undefined,
        claims: { iss: 'cloud.anythingmcp.com', aud: 'https://revolut.com' },
      });
    });

    it('names the key and domain variables instead of a client secret when unset', () => {
      const settings = resolveRestAuthorizeSettings(revolut, { REVOLUT_CLIENT_ID: 'rev-client' });
      expect(settings.missingVars).toEqual(['REVOLUT_PRIVATE_KEY', 'REVOLUT_REDIRECT_DOMAIN']);
    });
  });
});


describe('resolveScopeList (optional scope variables)', () => {
  it('returns a list without placeholders or stray separators unchanged', () => {
    for (const list of ['a b c', 'boards:read,boards:write', 'talk_message,profile_nickname', 'openid']) {
      expect(resolveScopeList(list, {})).toBe(list);
    }
    expect(resolveScopeList(undefined, {})).toBeUndefined();
    expect(resolveScopeList(42, {})).toBeUndefined();
  });

  it('resolves a variable and leaves out one that is unset or empty, without stray spaces', () => {
    expect(resolveScopeList('a b {{EXTRA}}', { EXTRA: 'c' })).toBe('a b c');
    expect(resolveScopeList('a b {{EXTRA}}', {})).toBe('a b');
    expect(resolveScopeList('a b {{EXTRA}}', null)).toBe('a b');
    expect(resolveScopeList('a b {{EXTRA}}', { EXTRA: '' })).toBe('a b');
    expect(resolveScopeList('a {{EXTRA}} b', { EXTRA: '  ' })).toBe('a b');
    // What an install stores for an empty option.
    expect(resolveScopeList('a b ', {})).toBe('a b');
  });

  it('keeps a comma-separated list comma-separated', () => {
    expect(resolveScopeList('{{KAKAO_SCOPES}}', { KAKAO_SCOPES: 'talk_message,friends' })).toBe('talk_message,friends');
    expect(resolveScopeList('x,y,{{EXTRA}}', {})).toBe('x,y');
    expect(resolveScopeList('x,{{EXTRA}},y', { EXTRA: '' })).toBe('x,y');
  });

  it('is empty when nothing is left, so no scope is sent', () => {
    expect(resolveScopeList('{{EXTRA}}', {})).toBe('');
    const settings = resolveRestAuthorizeSettings(
      { clientId: 'cid', authorizationUrl: 'https://x.example/auth', tokenUrl: 'https://x.example/token', scopes: '{{EXTRA}}' },
      {},
    );
    expect(settings.scope).toBeUndefined();
  });
});

describe('providerRedirectUri (eBay RuName)', () => {
  const own = {
    clientId: 'cid',
    clientSecret: 'sec',
    authorizationUrl: 'https://auth.ebay.com/oauth2/authorize',
    tokenUrl: 'https://api.ebay.com/identity/v1/oauth2/token',
  };

  it('is absent when neither the row nor the catalog sets it', () => {
    const settings = resolveRestAuthorizeSettings(own, null, etsyCatalog);
    expect(settings.providerRedirectUri).toBeUndefined();
    expect('providerRedirectUri' in settings.adopted).toBe(false);
  });

  it("resolves the row's own value from the env vars and adopts nothing", () => {
    const settings = resolveRestAuthorizeSettings(
      { ...own, providerRedirectUri: '{{RUNAME}}' },
      { RUNAME: 'Jane_Doe-JaneDoe-MyApp-abcdef' },
      { providerRedirectUri: '{{OTHER}}' },
    );
    expect(settings.providerRedirectUri).toBe('Jane_Doe-JaneDoe-MyApp-abcdef');
    expect(settings.adopted).toEqual({});
    expect(settings.missingVars).toEqual([]);
  });

  it("takes the catalog's when the row has none, and adopts it as written", () => {
    const settings = resolveRestAuthorizeSettings(
      own,
      { RUNAME: 'Jane_Doe-JaneDoe-MyApp-abcdef' },
      { providerRedirectUri: '{{RUNAME}}' },
    );
    expect(settings.providerRedirectUri).toBe('Jane_Doe-JaneDoe-MyApp-abcdef');
    expect(settings.adopted.providerRedirectUri).toBe('{{RUNAME}}');
  });

  it('reports the variable as missing while it has no value', () => {
    for (const env of [{}, { RUNAME: '' }, { RUNAME: '   ' }] as Record<string, string>[]) {
      const settings = resolveRestAuthorizeSettings({ ...own, providerRedirectUri: '{{RUNAME}}' }, env);
      expect(settings.providerRedirectUri).toBeUndefined();
      expect(settings.missingVars).toEqual(['RUNAME']);
    }
  });

  it('resolveProviderRedirectUri says where the value came from', () => {
    expect(resolveProviderRedirectUri({ providerRedirectUri: 'Own_Name' }, { providerRedirectUri: 'Cat' }, {})).toEqual({
      raw: 'Own_Name',
      value: 'Own_Name',
      fromCatalog: false,
    });
    expect(resolveProviderRedirectUri({}, { providerRedirectUri: '{{R}}' }, { R: 'X_Y' })).toEqual({
      raw: '{{R}}',
      value: 'X_Y',
      fromCatalog: true,
    });
    expect(resolveProviderRedirectUri(null, null, null)).toEqual({ fromCatalog: false });
  });
});
