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
  const settings = { get: jest.fn().mockResolvedValue({ enabled: true, names: false }) };
  return { engine: new UsageAnalyticsEngine(prisma as never, roles as never, settings as never), roles };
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
