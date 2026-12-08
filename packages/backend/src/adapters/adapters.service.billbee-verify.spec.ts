import { AdaptersService } from './adapters.service';

/**
 * The setup check ("Check and save") for Billbee, whose application key the
 * server may provide (BILLBEE_PLATFORM_API_KEY): login email and API password
 * are enough then; without it the check names both places a key can come from.
 */
describe('AdaptersService.verifyCredentials for Billbee', () => {
  const ORIGINAL = process.env.BILLBEE_PLATFORM_API_KEY;
  const PLATFORM_KEY = 'platform-key-abcdef123456';
  const LOGIN = { BILLBEE_LOGIN_EMAIL: 'shop@example.test', BILLBEE_API_PASSWORD: 'Api-Pw-7731' };

  function build(execute: jest.Mock) {
    const prisma = { connector: { create: jest.fn(), findFirst: jest.fn() }, mcpTool: { create: jest.fn() } };
    const service = new AdaptersService(
      prisma as any,
      { reloadConnectorTools: jest.fn() } as any,
      { get: (k: string) => (k === 'ENCRYPTION_KEY' ? 'a'.repeat(48) : undefined) } as any,
      { executeConnectorCall: execute } as any,
    );
    return { service, prisma };
  }

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.BILLBEE_PLATFORM_API_KEY;
    else process.env.BILLBEE_PLATFORM_API_KEY = ORIGINAL;
  });

  it('passes with login and API password when the server has the key, and stores no key', async () => {
    process.env.BILLBEE_PLATFORM_API_KEY = PLATFORM_KEY;
    const execute = jest.fn().mockResolvedValue({ Data: [], Paging: { Page: 1, TotalPages: 1 } });
    const { service, prisma } = build(execute);
    const out = await service.verifyCredentials('billbee', 'org1', LOGIN);
    expect(out).toMatchObject({ ok: true });
    const [connector] = execute.mock.calls[0];
    // The in-memory connector asks for the server key by leaving its own empty;
    // executeConnectorCall fills it per request (connectors.service spec).
    expect(connector.config).toMatchObject({ adapterSlug: 'billbee' });
    expect(connector.envVars.BILLBEE_API_KEY).toBe('');
    expect(connector.headers['X-Billbee-Api-Key']).toBe('');
    expect(JSON.stringify(connector)).not.toContain(PLATFORM_KEY);
    expect(JSON.stringify(out)).not.toContain(PLATFORM_KEY);
    expect(prisma.connector.create).not.toHaveBeenCalled();
  });

  it('asks for a key, naming BILLBEE_PLATFORM_API_KEY, on a server without one', async () => {
    delete process.env.BILLBEE_PLATFORM_API_KEY;
    const execute = jest.fn();
    const { service } = build(execute);
    const out: any = await service.verifyCredentials('billbee', 'org1', LOGIN);
    expect(out).toMatchObject({ ok: false, kind: 'invalid_input', missing: ['BILLBEE_API_KEY'] });
    expect(out.fields.BILLBEE_API_KEY).toMatch(/Billbee API key is required/);
    expect(out.fields.BILLBEE_API_KEY).toMatch(/BILLBEE_PLATFORM_API_KEY/);
    expect(out.message).toMatch(/BILLBEE_PLATFORM_API_KEY/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('checks a key of the connector\'s own with or without a server key', async () => {
    for (const serverKey of [undefined, PLATFORM_KEY]) {
      if (serverKey) process.env.BILLBEE_PLATFORM_API_KEY = serverKey;
      else delete process.env.BILLBEE_PLATFORM_API_KEY;
      const execute = jest.fn().mockResolvedValue({ Data: [] });
      const { service } = build(execute);
      const out = await service.verifyCredentials('billbee', 'org1', { ...LOGIN, BILLBEE_API_KEY: 'own-key-0001' });
      expect(out).toMatchObject({ ok: true });
      expect(execute.mock.calls[0][0].headers['X-Billbee-Api-Key']).toBe('own-key-0001');
    }
  });

  it('a refused login names the API password, not a key to request', async () => {
    process.env.BILLBEE_PLATFORM_API_KEY = PLATFORM_KEY;
    const err: any = new Error('Request failed with status code 401');
    err.status = 401;
    const { service } = build(jest.fn().mockRejectedValue(err));
    const out: any = await service.verifyCredentials('billbee', 'org1', LOGIN);
    expect(out).toMatchObject({ ok: false, kind: 'auth_failed', status: 401 });
    expect(JSON.stringify(out)).toMatch(/API password/);
    expect(JSON.stringify(out)).not.toContain(PLATFORM_KEY);
  });
});
