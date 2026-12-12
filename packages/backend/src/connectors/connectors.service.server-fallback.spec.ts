import { ConnectorsService } from './connectors.service';
import { encrypt } from '../common/crypto/encryption.util';

/**
 * Billbee asks integrations to use one application key for all their users:
 * a Billbee connector without a key of its own sends the server's
 * BILLBEE_PLATFORM_API_KEY. "Run Test", the setup check (executeConnectorCall)
 * and the connection test send it like a real call, in memory only.
 */
describe('ConnectorsService with a server-provided Billbee key', () => {
  const ENC = 'k'.repeat(24) + 'Zq7!pL2@vN9#xR4$';
  const PLATFORM_KEY = 'platform-key-abcdef123456';
  const ORIGINAL = process.env.BILLBEE_PLATFORM_API_KEY;
  const restEngine = { execute: jest.fn(), executeWithMeta: jest.fn() };
  const service = new ConnectorsService(
    {} as any,
    { get: () => ENC } as any,
    restEngine as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );

  const billbee = (key: string, header = key) =>
    ({
      id: 'c1',
      name: 'Billbee',
      type: 'REST',
      baseUrl: 'https://api.billbee.io/api/v1',
      authType: 'BASIC_AUTH',
      authConfig: encrypt(JSON.stringify({ username: 'shop@example.test', password: 'api-pw-123' }), ENC),
      headers: { 'X-Billbee-Api-Key': header, Accept: 'application/json' },
      specUrl: null,
      config: { adapterSlug: 'billbee' },
      envVars: { BILLBEE_LOGIN_EMAIL: 'shop@example.test', BILLBEE_API_PASSWORD: 'api-pw-123', BILLBEE_API_KEY: key },
      credentialScope: 'SHARED',
      organizationId: 'org1',
    }) as any;

  beforeEach(() => {
    restEngine.execute.mockReset().mockResolvedValue({ Data: [] });
    process.env.BILLBEE_PLATFORM_API_KEY = PLATFORM_KEY;
  });
  afterAll(() => {
    if (ORIGINAL === undefined) delete process.env.BILLBEE_PLATFORM_API_KEY;
    else process.env.BILLBEE_PLATFORM_API_KEY = ORIGINAL;
  });

  const sentConfig = () => restEngine.execute.mock.calls[0][0];

  it('sends the server key for a connector without one, and masks it', async () => {
    const connector = billbee('');
    await service.executeConnectorCall(connector, { method: 'GET', path: '/orders' }, {}, 'billbee_list_orders');
    expect(sentConfig().headers['X-Billbee-Api-Key']).toBe(PLATFORM_KEY);
    expect(sentConfig().logSecrets).toContain(PLATFORM_KEY);
    // Nothing is written back onto the connector.
    expect(connector.headers['X-Billbee-Api-Key']).toBe('');
    expect(JSON.stringify(connector)).not.toContain(PLATFORM_KEY);
  });

  it('a header still holding {{BILLBEE_API_KEY}} is filled instead of refused', async () => {
    const connector = billbee('', '{{BILLBEE_API_KEY}}');
    connector.envVars = { BILLBEE_LOGIN_EMAIL: 'shop@example.test', BILLBEE_API_PASSWORD: 'api-pw-123' };
    await service.executeConnectorCall(connector, { method: 'GET', path: '/orders' }, {}, 'billbee_list_orders');
    expect(sentConfig().headers['X-Billbee-Api-Key']).toBe(PLATFORM_KEY);
  });

  it("keeps the connector's own key", async () => {
    await service.executeConnectorCall(billbee('own-key-0001'), { method: 'GET', path: '/orders' }, {}, 'billbee_list_orders');
    expect(sentConfig().headers['X-Billbee-Api-Key']).toBe('own-key-0001');
    expect(sentConfig().logSecrets).not.toContain(PLATFORM_KEY);
  });

  it('without a server key nothing changes', async () => {
    delete process.env.BILLBEE_PLATFORM_API_KEY;
    await service.executeConnectorCall(billbee(''), { method: 'GET', path: '/orders' }, {}, 'billbee_list_orders');
    expect(sentConfig().headers['X-Billbee-Api-Key']).toBe('');
  });

  it('the connection test (health check) sends the server key too', async () => {
    jest.spyOn(service, 'findById').mockResolvedValue(billbee(''));
    const out = await service.testConnection('c1');
    expect(out.ok).toBe(true);
    expect(sentConfig().headers['X-Billbee-Api-Key']).toBe(PLATFORM_KEY);
    expect(JSON.stringify(out)).not.toContain(PLATFORM_KEY);
  });
});
