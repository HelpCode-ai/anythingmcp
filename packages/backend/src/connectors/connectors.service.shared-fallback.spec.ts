import { ConnectorsService } from './connectors.service';
import { encrypt } from '../common/crypto/encryption.util';

/**
 * The shared fallback of a connector with per-user variables: off by
 * default, it keeps the connector's own values only when an administrator
 * asks for it, and turning it off empties them again.
 */
describe('ConnectorsService.setCredentialScope with a shared fallback', () => {
  const KEY = 'k'.repeat(24) + 'Zq7!pL2@vN9#xR4$';

  function setup(connector: Record<string, unknown>) {
    const prisma = {
      connector: {
        findUnique: jest.fn().mockResolvedValue(connector),
        update: jest.fn(async ({ data }: any) => ({ ...connector, ...data })),
      },
    };
    const userCredentials = { removeAll: jest.fn().mockResolvedValue(0) };
    const oauth2Tokens = { forget: jest.fn() };
    const authStatus = { clear: jest.fn().mockResolvedValue(undefined) };
    const service = new ConnectorsService(
      prisma as any,
      { get: () => KEY } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      oauth2Tokens as any,
      authStatus as any,
      undefined,
      userCredentials as any,
    );
    return { service, prisma, oauth2Tokens };
  }

  const weclapp = (over: Record<string, unknown> = {}) => ({
    id: 'c1',
    name: 'weclapp ERP',
    type: 'REST',
    baseUrl: 'https://acme.weclapp.com/webapp/api/v2',
    authType: 'API_KEY',
    authConfig: encrypt(JSON.stringify({ headerName: 'AuthenticationToken', apiKey: '{{WECLAPP_API_TOKEN}}' }), KEY),
    headers: null,
    specUrl: null,
    credentialScope: 'SHARED',
    organizationId: 'org1',
    config: {},
    envVars: { WECLAPP_TENANT: 'acme', WECLAPP_API_TOKEN: 'admin-token-123' },
    tools: [],
    ...over,
  });

  it("empties the connector's value by default", async () => {
    const { service, prisma } = setup(weclapp());
    await service.setCredentialScope('c1', 'USER', { userVariables: ['WECLAPP_API_TOKEN'] });
    const { data } = prisma.connector.update.mock.calls[0][0];
    expect(data.envVars).toEqual({ WECLAPP_TENANT: 'acme', WECLAPP_API_TOKEN: '' });
    expect(data.config).toEqual({ userVariables: ['WECLAPP_API_TOKEN'] });
  });

  it("keeps the connector's value only when the fallback is asked for", async () => {
    const { service, prisma } = setup(weclapp());
    await service.setCredentialScope('c1', 'USER', { userVariables: ['WECLAPP_API_TOKEN'], sharedFallback: true });
    const { data } = prisma.connector.update.mock.calls[0][0];
    expect(data.envVars).toEqual({ WECLAPP_TENANT: 'acme', WECLAPP_API_TOKEN: 'admin-token-123' });
    expect(data.config).toEqual({ userVariables: ['WECLAPP_API_TOKEN'], userVariablesSharedFallback: true });
  });

  it("turning the fallback off empties the connector's value and forgets its cached sign-in", async () => {
    const { service, prisma, oauth2Tokens } = setup(
      weclapp({
        credentialScope: 'USER',
        config: { userVariables: ['WECLAPP_API_TOKEN'], userVariablesSharedFallback: true },
      }),
    );
    await service.setCredentialScope('c1', 'USER', { userVariables: ['WECLAPP_API_TOKEN'], sharedFallback: false });
    const { data } = prisma.connector.update.mock.calls[0][0];
    expect(data.config).toEqual({ userVariables: ['WECLAPP_API_TOKEN'] });
    expect(data.envVars).toEqual({ WECLAPP_TENANT: 'acme', WECLAPP_API_TOKEN: '' });
    expect(oauth2Tokens.forget).toHaveBeenCalledWith('c1');
  });

  it('drops the fallback with the way back to shared', async () => {
    const { service, prisma } = setup(
      weclapp({
        credentialScope: 'USER',
        config: { userVariables: ['WECLAPP_API_TOKEN'], userVariablesSharedFallback: true },
      }),
    );
    await service.setCredentialScope('c1', 'SHARED');
    const { data } = prisma.connector.update.mock.calls[0][0];
    expect(data.config).toEqual({});
  });

  it('writes nothing when nothing changes', async () => {
    const { service, prisma } = setup(
      weclapp({ credentialScope: 'USER', config: { userVariables: ['WECLAPP_API_TOKEN'] } }),
    );
    await service.setCredentialScope('c1', 'USER', { userVariables: ['WECLAPP_API_TOKEN'] });
    expect(prisma.connector.update).not.toHaveBeenCalled();
  });
});
