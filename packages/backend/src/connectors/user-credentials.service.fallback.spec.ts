import { ConfigService } from '@nestjs/config';
import { encrypt } from '../common/crypto/encryption.util';
import { UserCredentialsService } from './user-credentials.service';

/**
 * Per-user variables: the administrator's explicit shared fallback, the
 * security log of every change of a user's own values, and the list of who
 * connected that a connector's owner or an admin sees.
 */
const KEY = 'test-encryption-key-32-chars!!!!';

function setup(opts: { enterprise?: boolean; rows?: Array<Record<string, unknown>> } = {}) {
  const rows = opts.rows ?? [];
  const userConnectorCredential = {
    findFirst: jest.fn(
      async ({ where }: any) =>
        rows.find(
          (r) =>
            r.connectorId === where.connectorId &&
            r.userId === where.userId &&
            r.organizationId === where.organizationId,
        ) ?? null,
    ),
    findMany: jest.fn(async ({ where }: any) =>
      rows.filter((r) => r.connectorId === where.connectorId && r.organizationId === where.organizationId),
    ),
    upsert: jest.fn(async () => ({})),
    deleteMany: jest.fn(async () => ({ count: 1 })),
  };
  const edition = { hasEnterprise: jest.fn(async () => opts.enterprise ?? true) };
  const oauth2Tokens = { forget: jest.fn() };
  const securityEvents = { log: jest.fn(async () => undefined) };
  const svc = new UserCredentialsService(
    { userConnectorCredential } as any,
    edition as any,
    oauth2Tokens as any,
    { get: jest.fn().mockReturnValue(KEY) } as unknown as ConfigService,
    securityEvents as any,
  );
  return { svc, userConnectorCredential, securityEvents };
}

const row = (userId: string, stored: Record<string, unknown>) => ({
  connectorId: 'c1',
  userId,
  organizationId: 'org1',
  authConfig: encrypt(JSON.stringify(stored), KEY),
});

const NAMES = ['ACME_API_KEY'];
const input = (userId: string | undefined, sharedFallback?: Record<string, string>) => ({
  connectorId: 'c1',
  connectorName: 'Acme',
  organizationId: 'org1',
  userId,
  userVariables: NAMES,
  ...(sharedFallback ? { sharedFallback } : {}),
});

describe('UserCredentialsService.variablesForCall with a shared fallback', () => {
  it("uses the caller's own values even when a shared fallback is allowed", async () => {
    const { svc } = setup({ rows: [row('u1', { userVars: { ACME_API_KEY: 'u1-key' } })] });
    await expect(svc.variablesForCall(input('u1', { ACME_API_KEY: 'shared-key' }))).resolves.toEqual({
      userVars: { ACME_API_KEY: 'u1-key' },
      credentialKey: 'c1:user:u1',
    });
  });

  it("uses the connector's values under its own key only for a caller without their own, and only when allowed", async () => {
    const { svc } = setup({ rows: [row('u1', { userVars: { ACME_API_KEY: 'u1-key' } })] });
    await expect(svc.variablesForCall(input('u2', { ACME_API_KEY: 'shared-key' }))).resolves.toEqual({
      userVars: { ACME_API_KEY: 'shared-key' },
      credentialKey: 'c1',
      shared: true,
    });
    // Another user's values are never the fallback.
    await expect(svc.variablesForCall(input('u2'))).rejects.toMatchObject({ code: 'not_connected' });
    // An empty shared value is no fallback either.
    await expect(svc.variablesForCall(input('u2', { ACME_API_KEY: '' }))).rejects.toMatchObject({
      code: 'not_connected',
    });
  });

  it('serves a call without a user from the fallback, but still needs the licence', async () => {
    const licensed = setup();
    await expect(
      licensed.svc.variablesForCall(input(undefined, { ACME_API_KEY: 'shared-key' })),
    ).resolves.toMatchObject({ shared: true });
    await expect(licensed.svc.variablesForCall(input(undefined))).rejects.toMatchObject({ code: 'no_user' });
    const unlicensed = setup({ enterprise: false });
    await expect(
      unlicensed.svc.variablesForCall(input(undefined, { ACME_API_KEY: 'shared-key' })),
    ).rejects.toMatchObject({ code: 'not_licensed' });
    await expect(
      unlicensed.svc.variablesForCall(input('u2', { ACME_API_KEY: 'shared-key' })),
    ).rejects.toMatchObject({ code: 'not_licensed' });
  });
});

describe('UserCredentialsService security log', () => {
  it('logs a first save as set and a later one as updated, with variable names and never a value', async () => {
    const first = setup();
    await first.svc.storeVariables(
      { id: 'c1', organizationId: 'org1' },
      'u1',
      { ACME_API_KEY: 'u1-secret-key' },
      { via: 'connect_page', ip: '203.0.113.9' },
    );
    expect(first.securityEvents.log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'USER_CONNECTOR_SIGN_IN_SET',
        organizationId: 'org1',
        actorUserId: 'u1',
        targetUserId: 'u1',
        ip: '203.0.113.9',
        metadata: { connectorId: 'c1', via: 'connect_page', mode: 'variables', variables: ['ACME_API_KEY'] },
      }),
    );
    expect(JSON.stringify(first.securityEvents.log.mock.calls)).not.toContain('u1-secret-key');

    const again = setup({ rows: [row('u1', { userVars: { ACME_API_KEY: 'old' } })] });
    await again.svc.storeVariables(
      { id: 'c1', organizationId: 'org1' },
      'u1',
      { ACME_API_KEY: 'new-key-123' },
      { via: 'dashboard' },
    );
    expect(again.securityEvents.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'USER_CONNECTOR_SIGN_IN_UPDATED' }),
    );
  });

  it('logs an OAuth sign-in too, without its tokens', async () => {
    const { svc, securityEvents } = setup();
    await svc.store({ id: 'c1', organizationId: 'org1' }, 'u1', { accessToken: 'at-secret', refreshToken: 'rt-secret' }, {
      via: 'dashboard',
    });
    expect(securityEvents.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'USER_CONNECTOR_SIGN_IN_SET', metadata: { connectorId: 'c1', via: 'dashboard', mode: 'oauth' } }),
    );
    expect(JSON.stringify(securityEvents.log.mock.calls)).not.toMatch(/at-secret|rt-secret/);
  });

  it('logs a removal only when there was something to remove, and the clearing of all users', async () => {
    const { svc, securityEvents, userConnectorCredential } = setup({
      rows: [row('u1', { userVars: { ACME_API_KEY: 'k' } })],
    });
    await svc.remove('c1', 'org1', 'u1', { via: 'dashboard' });
    expect(securityEvents.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'USER_CONNECTOR_SIGN_IN_REMOVED', targetUserId: 'u1' }),
    );
    securityEvents.log.mockClear();
    userConnectorCredential.deleteMany.mockResolvedValueOnce({ count: 0 });
    await svc.remove('c1', 'org1', 'u9');
    expect(securityEvents.log).not.toHaveBeenCalled();
    await svc.removeAll('c1', 'org1', 'u-admin');
    expect(securityEvents.log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'USER_CONNECTOR_SIGN_INS_CLEARED',
        actorUserId: 'u-admin',
        metadata: { connectorId: 'c1', count: 1 },
      }),
    );
  });
});

describe('UserCredentialsService.listConnected', () => {
  it('lists who connected, scoped to the workspace, without any token or value', async () => {
    const { svc, userConnectorCredential } = setup();
    const created = new Date('2026-11-30T08:00:00.000Z');
    userConnectorCredential.findMany.mockResolvedValueOnce([
      {
        userId: 'u1',
        authConfig: encrypt(JSON.stringify({ userVars: { ACME_API_KEY: 'u1-secret-key' } }), KEY),
        authStatus: null,
        createdAt: created,
        updatedAt: created,
        user: { email: 'u1@example.test', name: 'User One' },
      },
      {
        userId: 'u2',
        authConfig: encrypt(JSON.stringify({ userVars: {} }), KEY),
        authStatus: null,
        createdAt: created,
        updatedAt: created,
        user: { email: 'u2@example.test', name: null },
      },
    ] as any);
    const users = await svc.listConnected('c1', 'org1', ['ACME_API_KEY']);
    expect((userConnectorCredential.findMany.mock.calls as any[]).at(-1)[0].where).toEqual({
      connectorId: 'c1',
      organizationId: 'org1',
    });
    expect(users).toEqual([
      expect.objectContaining({ userId: 'u1', email: 'u1@example.test', complete: true }),
      expect.objectContaining({ userId: 'u2', complete: false }),
    ]);
    expect(JSON.stringify(users)).not.toContain('u1-secret-key');
    expect(JSON.stringify(users)).not.toContain('authConfig');
  });
});
