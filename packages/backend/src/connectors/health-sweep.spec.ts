import { ConnectorsController } from './connectors.controller';
import { ConnectorsService } from './connectors.service';
import { createHash } from 'crypto';
import { MAX_REMEMBERED, PassedChecks, SWEEP_PASS_REUSE_MS, checkedSettings, passedEarlierMessage } from './health-sweep.util';
import { encrypt } from '../common/crypto/encryption.util';
import { getAdapter, listAdapters } from '../adapters/catalog';

/**
 * The health check of all connectors (every dashboard load). It sent `GET /`
 * to a connector without a test path, so a working SHEIN connector, whose
 * gateway refuses that, showed as not working.
 */
describe('the health check sweep of a connector without a test path', () => {
  const KEY = 'k'.repeat(24) + 'Zq7!pL2@vN9#xR4$';
  const env = { ...process.env };

  let row: any;
  let restEngine: { execute: jest.Mock };
  let service: ConnectorsService;

  const connectorOf = (slug: string, auth: Record<string, unknown>, envVars: Record<string, string>) => {
    const adapter = getAdapter(slug)!;
    return {
      id: 'c1',
      organizationId: 'org1',
      name: adapter.connector.name,
      type: 'REST',
      baseUrl: adapter.connector.baseUrl,
      authType: adapter.connector.authType,
      authConfig: encrypt(JSON.stringify({ ...(adapter.connector.authConfig as object), ...auth }), KEY),
      headers: null,
      envVars,
      healthcheckPath: null,
      credentialScope: 'SHARED',
      config: { ...(adapter.connector.config as object), adapterSlug: slug },
      tools: structuredClone(adapter.tools).map((t) => ({ ...t, useProxy: false })) as any[],
    };
  };
  const SHEIN_PATH = '/open-api/openapi-business-backend/query-store-info';
  const httpError = (status: number, data: unknown) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
  const sweep = () => service.testConnection('c1', { sweep: true });
  const press = () => service.testConnection('c1', { userId: 'u1', interactive: true });
  const calls = () => restEngine.execute.mock.calls.map(([, mapping]) => `${mapping.method} ${mapping.path}`);
  const setAuth = (auth: Record<string, unknown>) => {
    row.authConfig = encrypt(JSON.stringify({ ...(getAdapter('shein')!.connector.authConfig as object), ...auth }), KEY);
  };

  beforeEach(() => {
    delete process.env.EGRESS_IPS;
    delete process.env.DEPLOYMENT_MODE;
    row = connectorOf(
      'shein',
      { openKeyId: 'OPENKEY1', secretKey: 'shop-secret-key-0123456789' },
      {
        SHEIN_API_HOST: 'https://openapi.sheincorp.com',
        SHEIN_APP_ID: '11B8B9DE9C3B2B5C',
        SHEIN_APP_SECRET: 'APPSECRET0123456789ABCDEF',
      },
    );
    restEngine = { execute: jest.fn().mockResolvedValue({ code: '0', msg: 'OK', info: {} }) };
    service = new ConnectorsService(
      {
        connector: {
          findUnique: jest.fn(async () => row),
          update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
        },
      } as any,
      { get: () => KEY } as any,
      restEngine as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    process.env = env;
  });

  it('makes the call Test connection makes', async () => {
    await expect(sweep()).resolves.toEqual({ ok: true, kind: 'ok', message: 'Connection successful' });
    service['passedChecks'].forget('c1');
    await press();
    expect(calls()).toEqual([`POST ${SHEIN_PATH}`, `POST ${SHEIN_PATH}`]);
    expect(restEngine.execute.mock.calls[0]).toEqual(restEngine.execute.mock.calls[1]);
  });

  it('is what GET /api/connectors/health-check asks for', async () => {
    const connectors = {
      findByOrg: jest.fn().mockResolvedValue([{ id: 'c1', name: 'SHEIN', type: 'REST', isActive: true }]),
      testConnection: jest.fn().mockResolvedValue({ ok: true, message: 'Connection successful' }),
    };
    const controller = Object.assign(Object.create(ConnectorsController.prototype), {
      connectorsService: connectors,
      scopeFor: async () => ({ restricted: false }),
    });
    const out = await controller.healthCheck({ user: { organizationId: 'org1' } });
    expect(out).toMatchObject({ total: 1, healthy: 1, unhealthy: 0 });
    expect(connectors.testConnection).toHaveBeenCalledWith('c1', { sweep: true });
  });

  it("words a refusal with the adapter's advice, not as a missing test path", async () => {
    restEngine.execute.mockRejectedValue(httpError(400, { code: 'openapi00002', msg: 'IP is not in the whitelist' }));
    const out = await sweep();
    expect(out).toMatchObject({ ok: false, reason: 'ip_not_allowed' });
    expect(out.message).toContain("not on your app's IP whitelist");
  });

  describe('sends nothing that could write', () => {
    it("falls back to GET / when the connector's copy of a POST check is not the catalog's", async () => {
      const tool = row.tools.find((t: any) => t.name === 'shein_get_store_info');
      tool.endpointMapping = { ...tool.endpointMapping, path: '/open-api/goods/product/publishOrEdit' };
      await sweep();
      expect(calls()).toEqual(['GET /']);
    });

    it('runs a GET check also when the copy differs (an install from before a catalog update)', async () => {
      row = connectorOf('falco', {}, { FALCO_API_KEY: 'key-0123456789', FALCO_APP_SECRET: 'secret-0123456789' });
      const tool = row.tools.find((t: any) => t.name === 'falco_get_organization');
      tool.endpointMapping = { ...tool.endpointMapping, queryParams: { v: '1' } };
      await sweep();
      expect(calls()).toEqual(['GET /organization/whoami']);
    });

    it('falls back to GET / when the connector no longer has the check tool', async () => {
      row.tools = [];
      await sweep();
      expect(calls()).toEqual(['GET /']);
    });

    // The sweep trusts the catalog's word that a check sent with another verb
    // reads. Add one here only after reading the vendor's documentation.
    const REVIEWED = {
      bitrix24: { tool: 'bitrix24_call', params: { method: 'scope' } },
      buchhaltungsbutler: { tool: 'buchhaltungsbutler_list_customers' },
      dadata: { tool: 'dadata_find_party', params: { query: '7707083893', count: 1 } },
      opentable: {
        tool: 'opentable_search_restaurants',
        params: { latitude: 51.5074, longitude: -0.1278, covers: 2, leadTime: 14, size: 5 },
      },
      trenitalia: { tool: 'trenitalia_search_trips' },
      'vies-vat': { tool: 'vies_check_vat' },
      youcom: { tool: 'youcom_search' },
    } as Record<string, object>;

    it('has only read calls to pick from in the catalog', () => {
      const unreviewed: string[] = [];
      for (const { slug } of listAdapters()) {
        const adapter = getAdapter(slug)!;
        const { probe, connector } = adapter;
        if (!probe?.tool || connector.type !== 'REST' || connector.healthcheckPath?.trim()) continue;
        const tool = adapter.tools.find((t) => t.name === probe.tool);
        if (!tool || String((tool.endpointMapping as any).method).toUpperCase() === 'GET') continue;
        if ((tool.annotations as any)?.readOnlyHint === true) continue;
        if (REVIEWED[slug]) expect(probe).toMatchObject(REVIEWED[slug]);
        else unreviewed.push(slug);
      }
      expect(unreviewed).toEqual([]);
    });
  });

  describe('does not repeat a check that passed', () => {
    let now: number;
    beforeEach(() => {
      now = Date.parse('2026-12-28T08:00:00Z');
      jest.spyOn(Date, 'now').mockImplementation(() => now);
    });

    it('for 12 hours, and says when it ran', async () => {
      await sweep();
      now += 3 * 60 * 60 * 1000;
      await expect(sweep()).resolves.toEqual({
        ok: true,
        kind: 'ok',
        message: 'Connection successful (checked 3 h ago; Test connection checks again)',
      });
      expect(restEngine.execute).toHaveBeenCalledTimes(1);
      now += SWEEP_PASS_REUSE_MS;
      await sweep();
      expect(restEngine.execute).toHaveBeenCalledTimes(2);
    });

    it('but repeats one that failed, so a fix shows at once', async () => {
      restEngine.execute.mockRejectedValueOnce(httpError(401, { code: 'openapi00007' }));
      expect((await sweep()).ok).toBe(false);
      expect((await sweep()).ok).toBe(true);
      expect(restEngine.execute).toHaveBeenCalledTimes(2);
    });

    it('nor one that Test connection passed, which itself always calls', async () => {
      await press();
      await sweep();
      expect(restEngine.execute).toHaveBeenCalledTimes(1);
      await press();
      expect(restEngine.execute).toHaveBeenCalledTimes(2);
    });

    it('but does after Test connection failed', async () => {
      await sweep();
      restEngine.execute.mockRejectedValueOnce(httpError(401, { code: 'openapi00007' }));
      await press();
      await sweep();
      expect(restEngine.execute).toHaveBeenCalledTimes(3);
    });

    it('but does after a variable, the credentials or the authorization changed', async () => {
      await sweep();
      row.envVars = { ...row.envVars, SHEIN_APP_ID: 'OTHER' };
      await sweep();
      expect(restEngine.execute).toHaveBeenCalledTimes(2);
      setAuth({ openKeyId: 'OPENKEY2', secretKey: 'another-secret-key-0123456789' });
      await sweep();
      expect(restEngine.execute).toHaveBeenCalledTimes(3);
      await service.updateAuthConfigMerge('c1', { accessToken: 'signed-in-again' });
      await sweep();
      expect(restEngine.execute).toHaveBeenCalledTimes(4);
    });

    it('also after an access token was renewed', async () => {
      const auth = { openKeyId: 'OPENKEY1', secretKey: 'shop-secret-key-0123456789' };
      setAuth({ ...auth, accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: 1 });
      await sweep();
      setAuth({ ...auth, accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: 2 });
      await sweep();
      expect(restEngine.execute).toHaveBeenCalledTimes(1);
    });

    it("but does for a connector with per-user credentials: one user's pass is not another's", async () => {
      row.credentialScope = 'USER';
      const resolveForCall = jest.fn(async ({ connectorAuthConfig }: any) => ({
        authConfig: connectorAuthConfig,
        credentialKey: 'c1:u1',
      }));
      Object.assign(service, { userCredentials: { resolveForCall } });
      expect((await press()).ok).toBe(true);
      await sweep();
      expect(restEngine.execute).toHaveBeenCalledTimes(2);
    });

    it('also when it passed on an error status (probe.passStatuses)', async () => {
      const adapter = getAdapter('dachser')!;
      const vars = Object.fromEntries(
        [...(adapter.requiredEnvVars ?? []), ...(adapter.optionalEnvVars ?? [])].map((name) => [name, 'value-0123456789']),
      );
      row = { ...connectorOf('dachser', {}, vars), baseUrl: 'https://api.example.com' };
      restEngine.execute.mockRejectedValue(httpError(422, {}));
      expect((await sweep()).ok).toBe(true);
      expect((await sweep()).message).toContain('checked just now');
      expect(restEngine.execute).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves a connector with a test path as it was, call by call', async () => {
    row.healthcheckPath = '/ping';
    await sweep();
    await sweep();
    expect(calls()).toEqual(['GET /ping', 'GET /ping']);
  });

  it('remembers a bounded number of connectors, the latest ones', () => {
    const passed = new PassedChecks();
    for (let i = 0; i <= MAX_REMEMBERED; i++) passed.remember(`c${i}`, 's');
    expect(passed.passedAt('c0', 's')).toBeNull();
    expect(passed.passedAt(`c${MAX_REMEMBERED}`, 's')).not.toBeNull();
  });

  it('words the age of a check', () => {
    expect(passedEarlierMessage(0, 5 * 60_000)).toContain('checked 5 min ago');
  });
});

describe('the settings fingerprint of a passed check', () => {
  const connector = { baseUrl: 'https://api.example.com', authType: 'API_KEY', headers: {}, envVars: {}, config: {} };
  const mapping = { method: 'GET', path: '/me' };

  it('stays the same for the same settings and ignores a renewed access token', () => {
    const a = checkedSettings(connector, { apiKey: 'k1', accessToken: 't1' }, mapping);
    expect(checkedSettings(connector, { apiKey: 'k1', accessToken: 't2' }, mapping)).toBe(a);
  });

  it('changes when a credential changes', () => {
    expect(checkedSettings(connector, { apiKey: 'k2' }, mapping)).not.toBe(checkedSettings(connector, { apiKey: 'k1' }, mapping));
  });

  it('is keyed, so it is not a plain hash of the credentials', () => {
    const plain = createHash('sha256')
      .update(JSON.stringify([connector.baseUrl, connector.authType, {}, {}, {}, [['apiKey', 'k1']], mapping]))
      .digest('hex');
    expect(checkedSettings(connector, { apiKey: 'k1' }, mapping)).not.toBe(plain);
  });
});
