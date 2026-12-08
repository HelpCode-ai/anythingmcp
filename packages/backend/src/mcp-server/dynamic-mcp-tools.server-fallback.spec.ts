import { AxiosError } from 'axios';
import { Logger } from '@nestjs/common';
import { DynamicMcpTools } from './dynamic-mcp-tools';
import type { RegisteredTool } from './tool-registry';
import { REFUSALS_BEFORE_MARK } from '../connectors/engines/credential-refusal-tracker';

/**
 * Billbee asks integrations to use one application key for all their users.
 * A Billbee connector without a key of its own sends the server's
 * BILLBEE_PLATFORM_API_KEY: in memory, per call, never in the result, the
 * call log or an error. When Billbee refuses calls that sent it, the operator
 * gets one aggregated alert and no connector is marked.
 */
describe('DynamicMcpTools: server-provided Billbee key', () => {
  const PLATFORM_KEY = 'platform-key-abcdef123456';
  const ORIGINAL = process.env.BILLBEE_PLATFORM_API_KEY;

  function billbeeTool(connectorId: string, key = ''): RegisteredTool {
    return {
      id: `tool-${connectorId}`,
      connectorId,
      organizationId: 'org-1',
      name: 'billbee_list_orders',
      description: 'List orders',
      parameters: { type: 'object', properties: {} },
      connectorType: 'REST',
      connectorConfig: {
        baseUrl: 'https://api.billbee.io/api/v1',
        authType: 'BASIC_AUTH',
        authConfig: JSON.stringify({ username: '{{BILLBEE_LOGIN_EMAIL}}', password: '{{BILLBEE_API_PASSWORD}}' }),
        headers: { 'X-Billbee-Api-Key': key, Accept: 'application/json' },
        envVars: { BILLBEE_LOGIN_EMAIL: 'shop@example.test', BILLBEE_API_PASSWORD: 'api-pw-123', BILLBEE_API_KEY: key },
        config: { adapterSlug: 'billbee' },
      },
      endpointMapping: { method: 'GET', path: '/orders' },
    } as unknown as RegisteredTool;
  }

  const refused = (status: number) =>
    new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
      status,
      statusText: 'Unauthorized',
      headers: {},
      config: {} as any,
      data: { Message: 'Authorization has been denied for this request.' },
    });

  function build(tools: Record<string, RegisteredTool>, rest: jest.Mock) {
    let current = Object.values(tools)[0];
    const audit = { logInvocation: jest.fn().mockResolvedValue(undefined) };
    const redis = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      incr: jest.fn().mockResolvedValue(0),
      expire: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
      ttl: jest.fn(),
    };
    const prisma = { toolInvocation: { findFirst: jest.fn().mockResolvedValue({ id: 'inv-1' }) } };
    const unexpected = { execute: jest.fn().mockRejectedValue(new Error('unexpected engine')) };
    const authStatus = {
      get: jest.fn().mockResolvedValue(null),
      mark: jest.fn().mockResolvedValue(undefined),
      clear: jest.fn().mockResolvedValue(undefined),
    };
    const executor = new DynamicMcpTools(
      { getTool: () => current, getToolForOrg: () => current } as any,
      audit as any,
      redis as any,
      { checkLicenseActive: jest.fn().mockResolvedValue(undefined) } as any,
      { isCloud: () => true } as any,
      prisma as any,
      { execute: rest } as any,
      unexpected as any,
      unexpected as any,
      unexpected as any,
      unexpected as any,
      { scheduleObservationalIngest: jest.fn() } as any,
      { recentEvents: jest.fn().mockResolvedValue([]) } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      authStatus as any,
    );
    const use = (connectorId: string) => {
      current = tools[connectorId];
    };
    return { executor, authStatus, audit, use };
  }

  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.BILLBEE_PLATFORM_API_KEY = PLATFORM_KEY;
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (ORIGINAL === undefined) delete process.env.BILLBEE_PLATFORM_API_KEY;
    else process.env.BILLBEE_PLATFORM_API_KEY = ORIGINAL;
  });

  it('sends the server key and keeps it out of the result and the call log', async () => {
    // An API that echoes the request would hand the key back: it is masked.
    const rest = jest.fn().mockImplementation(async (config) => ({ echoed: config.headers['X-Billbee-Api-Key'] }));
    const tool = billbeeTool('conn-a');
    const { executor, audit } = build({ 'conn-a': tool }, rest);
    const res: any = await executor.executeTool('billbee_list_orders', {});
    expect(rest).toHaveBeenCalledTimes(1);
    expect(rest.mock.calls[0][0].headers['X-Billbee-Api-Key']).toBe(PLATFORM_KEY);
    expect(JSON.stringify(res)).not.toContain(PLATFORM_KEY);
    expect(JSON.stringify(audit.logInvocation.mock.calls)).not.toContain(PLATFORM_KEY);
    // The registered connector is untouched.
    expect(JSON.stringify(tool)).not.toContain(PLATFORM_KEY);
  });

  it("sends the connector's own key when it has one", async () => {
    const rest = jest.fn().mockResolvedValue({ Data: [] });
    const { executor } = build({ 'conn-own': billbeeTool('conn-own', 'own-key-0001') }, rest);
    await executor.executeTool('billbee_list_orders', {});
    expect(rest.mock.calls[0][0].headers['X-Billbee-Api-Key']).toBe('own-key-0001');
  });

  it('401s with the server key: one aggregated alert, no connector marked, no email', async () => {
    const rest = jest.fn().mockRejectedValue(refused(401));
    const ids = ['conn-a', 'conn-b', 'conn-c'];
    const { executor, authStatus, use } = build(Object.fromEntries(ids.map((id) => [id, billbeeTool(id)])), rest);
    for (const id of ids) {
      use(id);
      for (let i = 0; i < REFUSALS_BEFORE_MARK + 1; i++) {
        const res: any = await executor.executeTool('billbee_list_orders', {});
        expect(res.isError).toBe(true);
        expect(JSON.stringify(res)).not.toContain(PLATFORM_KEY);
      }
    }
    await flush();
    expect(authStatus.mark).not.toHaveBeenCalled();
    const alerts = errorSpy.mock.calls.filter(([m]) => String(m).includes('BILLBEE_PLATFORM_API_KEY'));
    expect(alerts).toHaveLength(1);
    expect(String(alerts[0][0])).not.toContain(PLATFORM_KEY);
  });

  it("401s on a connector with its own key keep today's behaviour", async () => {
    const rest = jest.fn().mockRejectedValue(refused(401));
    const { executor, authStatus } = build({ 'conn-own': billbeeTool('conn-own', 'own-key-0001') }, rest);
    for (let i = 0; i < REFUSALS_BEFORE_MARK; i++) await executor.executeTool('billbee_list_orders', {});
    await flush();
    expect(authStatus.mark).toHaveBeenCalledTimes(1);
    expect(authStatus.mark.mock.calls[0][1]).toMatchObject({ status: 'needs_reauth', code: 'credential_refused' });
    expect(errorSpy.mock.calls.filter(([m]) => String(m).includes('BILLBEE_PLATFORM_API_KEY'))).toHaveLength(0);
  });
});
