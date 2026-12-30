import { Logger } from '@nestjs/common';
import { UsageAnalyticsEngine, label } from './usage-analytics.engine';
import { UsageAnalyticsUnavailableError } from './usage-period';

const ctx = { organizationId: 'org', connectorId: 'c', toolId: 't', toolName: 'usage_by_connector', userId: 'u' };

/** `transaction` stands for the database behind one report query. */
function build(transaction: jest.Mock, over: { allowed?: string[] | null; admin?: boolean } = {}) {
  const prisma = {
    mcpTool: { findFirst: jest.fn().mockResolvedValue({ connector: { userId: 'owner', tools: [{ id: 'p' }] } }) },
    organizationMember: { findUnique: jest.fn().mockResolvedValue({ role: 'ADMIN', deactivatedAt: null }) },
    $transaction: transaction,
  };
  const roles = {
    getAllowedToolIds: jest.fn().mockResolvedValue(over.allowed === undefined ? null : over.allowed),
    isWorkspaceAdmin: jest.fn().mockResolvedValue(over.admin ?? true),
  };
  const settings = {
    get: jest.fn().mockResolvedValue({ enabled: true, names: false }),
    workspaceRetentionDays: jest.fn().mockResolvedValue(null),
  };
  return { engine: new UsageAnalyticsEngine(prisma as never, roles as never, settings as never, { isCloud: () => false } as never), prisma, roles, settings };
}

describe('UsageAnalyticsEngine', () => {
  let logged: jest.SpyInstance;
  beforeEach(() => { logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  it('takes "no role limits" as allowed for an administrator only', async () => {
    const none = jest.fn().mockResolvedValue([]);
    await expect(build(none, { admin: false }).engine.execute('usage_by_connector', {}, ctx)).rejects.toThrow(/Access denied/);
    expect(none).not.toHaveBeenCalled();
    await expect(build(none).engine.execute('usage_by_connector', {}, ctx)).resolves.toMatchObject({ rows: [] });
    const role = build(none, { allowed: ['t'], admin: false });
    await expect(role.engine.execute('usage_by_connector', {}, ctx)).resolves.toMatchObject({ rows: [] });
    expect(role.roles.isWorkspaceAdmin).not.toHaveBeenCalled();
  });

  describe('what changes while a report is computed applies to it', () => {
    const report = () => jest.fn().mockResolvedValue([]);

    it.each([
      ['usage reports off', { enabled: false, names: false }, /switched off/],
      ['user names off', { enabled: true, names: false }, /was changed while the report was computed/],
    ])('%s', async (_label, after, message) => {
      const { engine, settings } = build(report());
      settings.get.mockResolvedValueOnce({ enabled: true, names: true }).mockResolvedValue(after);
      await expect(engine.execute('usage_by_connector', {}, ctx)).rejects.toThrow(message);
    });

    it('the role or the membership of the caller', async () => {
      const { engine, roles } = build(report(), { allowed: ['t'] });
      roles.getAllowedToolIds.mockResolvedValueOnce(['t']).mockResolvedValue([]);
      await expect(engine.execute('usage_by_connector', {}, ctx)).rejects.toThrow(/Access denied/);
    });

    it('losing usage_by_person only', async () => {
      const { engine, roles, settings } = build(report(), { allowed: ['t'] });
      settings.get.mockResolvedValue({ enabled: true, names: true });
      roles.getAllowedToolIds.mockResolvedValueOnce(['t', 'p']).mockResolvedValue(['t']);
      await expect(engine.execute('usage_by_connector', {}, ctx)).rejects.toThrow(/was changed while/);
    });

    it('also when the report ends in a refusal, which can name people', async () => {
      const { engine, prisma, settings } = build(report());
      settings.get.mockResolvedValueOnce({ enabled: true, names: true }).mockResolvedValue({ enabled: true, names: false });
      const twin = (id: string) => ({ role: 'VIEWER', deactivatedAt: null, user: { id, name: 'Jane', email: `${id}@example.invalid` } });
      Object.assign(prisma.organizationMember, { findMany: jest.fn().mockResolvedValue([twin('a'), twin('b')]) });
      Object.assign(prisma, { userRoleAssignment: { findMany: jest.fn().mockResolvedValue([]) } });
      const failure = await engine.execute('usage_trend', { person: 'Jane' }, { ...ctx, toolName: 'usage_trend' }).catch((e: Error) => e);
      expect((failure as Error).message).toMatch(/was changed while/);
      expect((failure as Error).message).not.toContain('example.invalid');
    });
  });

  it.each(['day', 'week', 'month'])('refuses a trend per %s up to the last date there is', async (interval) => {
    const { engine } = build(jest.fn().mockResolvedValue([]));
    await expect(engine.execute('usage_trend', { from: '9999-12-01', to: '9999-12-31', interval }, { ...ctx, toolName: 'usage_trend' }))
      .rejects.toThrow(/must not be later than tomorrow/);
  });

  it('waits while another process computes a report for the workspace', async () => {
    const busyOnce = jest.fn().mockResolvedValueOnce(null).mockResolvedValue([]);
    await expect(build(busyOnce).engine.execute('usage_by_connector', {}, ctx)).resolves.toMatchObject({ rows: [] });
    expect(busyOnce).toHaveBeenCalledTimes(3); // refused, the report, the oldest call
  });

  it('says so when the report takes too long', async () => {
    const slow = jest.fn().mockRejectedValue(new Error('Code: `57014`. Message: `canceling statement due to statement timeout`'));
    await expect(build(slow).engine.execute('usage_by_connector', {}, ctx)).rejects.toThrow(/took too long\. Choose a shorter period/);
  });

  it('logs any other error of the database and passes none of it on', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('column "secret_column" does not exist'));
    const failure = await build(failing).engine.execute('usage_by_connector', {}, ctx).catch((e: Error) => e);
    expect(failure).toBeInstanceOf(UsageAnalyticsUnavailableError);
    expect((failure as Error).message).toBe('The usage report could not be computed. Try again later.');
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('secret_column'));
  });
});

describe('label', () => {
  it('hides an e-mail address while user names are off, and nothing else', () => {
    expect(label('CRM jane.doe@example.com', false)).toBe('CRM (e-mail address)');
    expect(label('CRM Jane Doe', false)).toBe('CRM Jane Doe');
    expect(label('CRM jane.doe@example.com', true)).toBe('CRM jane.doe@example.com');
  });
});
