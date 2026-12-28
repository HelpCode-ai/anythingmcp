import { ConnectorsService } from './connectors.service';
import { assertNoResponseBodyError } from './engines/response-error.util';
import { encrypt } from '../common/crypto/encryption.util';
import { getAdapter } from '../adapters/catalog';

/**
 * The test a user asks for (`interactive`): Test connection, and the check
 * after a sign-in at the provider. SHEIN has no test path, so that check used
 * to send a signed `GET /`, which the gateway refuses, and worded every
 * refusal as wrong credentials, also the one for an address missing from the
 * app's IP whitelist.
 */
describe('ConnectorsService.testConnection, asked for by a user', () => {
  const KEY = 'k'.repeat(24) + 'Zq7!pL2@vN9#xR4$';
  const SECRET_KEY = 'shop-secret-key-0123456789';
  const adapter = getAdapter('shein')!;
  const probe = adapter.tools.find((t) => t.name === adapter.probe!.tool)!;
  const errorWhen = (adapter.connector.config as { errorWhen: unknown }).errorWhen;
  const env = { ...process.env };

  let row: any;
  let restEngine: { execute: jest.Mock };
  let service: ConnectorsService;

  const httpError = (status: number, data: unknown) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
  /** What the engine throws for a 200 whose body is an error. */
  const bodyError = (body: unknown) => {
    try {
      assertNoResponseBodyError(body, errorWhen as any);
    } catch (e) {
      return e;
    }
    throw new Error('not an error body');
  };
  const test = () => service.testConnection('c1', { userId: 'u1', interactive: true });

  beforeEach(() => {
    delete process.env.EGRESS_IPS;
    delete process.env.DEPLOYMENT_MODE;
    row = {
      id: 'c1',
      organizationId: 'org1',
      name: 'SHEIN Seller',
      type: 'REST',
      baseUrl: adapter.connector.baseUrl,
      authType: 'HMAC',
      authConfig: encrypt(
        JSON.stringify({ ...(adapter.connector.authConfig as object), openKeyId: 'OPENKEY1', secretKey: SECRET_KEY }),
        KEY,
      ),
      headers: null,
      envVars: {
        SHEIN_API_HOST: 'https://openapi.sheincorp.com',
        SHEIN_APP_ID: '11B8B9DE9C3B2B5C',
        SHEIN_APP_SECRET: 'APPSECRET0123456789ABCDEF',
      },
      healthcheckPath: null,
      config: { ...(adapter.connector.config as object), adapterSlug: 'shein' },
      tools: adapter.tools.map((t) => ({ ...t, useProxy: false })),
    };
    restEngine = { execute: jest.fn().mockResolvedValue({ code: '0', msg: 'OK', info: {} }) };
    service = new ConnectorsService(
      { connector: { findUnique: jest.fn(async () => row) } } as any,
      { get: () => KEY } as any,
      restEngine as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });
  afterAll(() => {
    process.env = env;
  });

  it("runs the adapter's check call, not a GET on the base URL", async () => {
    await expect(test()).resolves.toEqual({ ok: true, kind: 'ok', message: 'Connection successful' });
    expect(restEngine.execute).toHaveBeenCalledTimes(1);
    expect(restEngine.execute.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      path: (probe.endpointMapping as { path: string }).path,
    });
  });

  it('leaves a test nobody reads the answer of as it was', async () => {
    restEngine.execute.mockRejectedValue(httpError(401, { code: 'openapi00007' }));
    const out = await service.testConnection('c1');
    expect(restEngine.execute.mock.calls[0][1]).toMatchObject({ method: 'GET', path: '/' });
    expect(out.message).toMatch(/^Auth handshake reached the API/);
    expect(out).not.toHaveProperty('code');
  });

  it.each([
    ['a 200 body', () => bodyError({ code: 'openapi00002', msg: 'IP is not in the whitelist' })],
    ['HTTP 403', () => httpError(403, { code: 'openapi00002', msg: 'IP is not in the whitelist' })],
    ['HTTP 401', () => httpError(401, { code: 'openapi00002', msg: 'IP is not in the whitelist' })],
  ])('names the IP whitelist and the address to add (%s)', async (_how, error) => {
    process.env.EGRESS_IPS = '203.0.113.7';
    process.env.DEPLOYMENT_MODE = 'cloud';
    restEngine.execute.mockRejectedValue(error());
    const out = await test();
    expect(out).toMatchObject({ ok: false, kind: 'auth_failed', code: 'openapi00002', reason: 'ip_not_allowed' });
    expect(out.message).toContain("not on your app's IP whitelist");
    expect(out.message).toContain('AnythingMCP Cloud calls from 203.0.113.7.');
    expect(out.message).toContain('IP is not in the whitelist');
    expect(out.message).not.toMatch(/credentials were rejected/i);
  });

  it('says which address it is when the instance does not know it', async () => {
    restEngine.execute.mockRejectedValue(bodyError({ code: 'openapi00002', msg: 'IP is not in the whitelist' }));
    expect((await test()).message).toContain('the public IP address of the server AnythingMCP runs on');
  });

  it('tells a missing permission from a wrong key', async () => {
    restEngine.execute.mockRejectedValue(
      bodyError({ code: 'openapi00003', msg: 'The application does not have access permission to this interface' }),
    );
    const permission = await test();
    expect(permission).toMatchObject({ ok: false, code: 'openapi00003', reason: 'permission' });
    expect(permission.message).toContain('API Permission Package');

    restEngine.execute.mockRejectedValue(httpError(401, { code: 'openapi00007', msg: 'Signature error' }));
    const key = await test();
    expect(key).toMatchObject({ ok: false, kind: 'auth_failed', httpStatus: 401, code: 'openapi00007' });
    expect(key).not.toHaveProperty('reason');
    expect(key.message).toContain('SHEIN_APP_SECRET');
  });

  it('shows no stored secret an error answer quotes', async () => {
    restEngine.execute.mockRejectedValue(
      httpError(401, { code: 'openapi00001', msg: `signed with ${SECRET_KEY} for APPSECRET0123456789ABCDEF` }),
    );
    const { message } = await test();
    expect(message).toContain('openapi00001');
    expect(message).not.toContain(SECRET_KEY);
    expect(message).not.toContain('APPSECRET0123456789ABCDEF');
  });

  it('keeps a network failure as it was', async () => {
    restEngine.execute.mockRejectedValue(new Error('connect ETIMEDOUT 1.2.3.4:443'));
    await expect(test()).resolves.toEqual({ ok: false, kind: 'unreachable', message: 'connect ETIMEDOUT 1.2.3.4:443' });
  });

  it('falls back to the base URL when the connector no longer has the check tool', async () => {
    row.tools = [];
    await test();
    expect(restEngine.execute.mock.calls[0][1]).toMatchObject({ method: 'GET', path: '/' });
  });

  it("uses a test path when there is one, with the adapter's advice for a refusal only", async () => {
    row.healthcheckPath = '/ping';
    restEngine.execute.mockRejectedValue(httpError(403, { code: 'openapi00002', msg: 'IP is not in the whitelist' }));
    expect(await test()).toMatchObject({ reason: 'ip_not_allowed' });
    expect(restEngine.execute.mock.calls[0][1]).toMatchObject({ method: 'GET', path: '/ping' });

    restEngine.execute.mockRejectedValue(httpError(404, {}));
    expect((await test()).message).toContain('Healthcheck path "/ping" returned 404');
  });
});
