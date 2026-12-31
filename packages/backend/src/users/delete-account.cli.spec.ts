import { runDeleteAccountCli } from './delete-account.cli';

const USER = {
  id: 'user-1',
  email: 'ann@example.com',
  createdAt: new Date('2026-03-01'),
  updatedAt: new Date('2026-03-01'),
};
const REQUEST = { key: 'account_erasure:1', value: 'sealed' };

function setup(over: { users?: unknown[]; admin?: unknown[]; otherAdmins?: number; confirm?: boolean; pending?: number } = {}) {
  const lines: string[] = [];
  const prisma: any = {
    user: {
      findUnique: jest.fn(async ({ where }: any) => (where.id === USER.id ? USER : null)),
      findMany: jest.fn(async () => over.users ?? [USER]),
      delete: jest.fn(),
    },
    organization: { delete: jest.fn() },
    organizationMember: {
      findMany: jest.fn(async ({ where }: any) =>
        where.role === 'ADMIN' ? (over.admin ?? []) : [{ organization: { id: 'org-2', name: 'Shared' } }],
      ),
      count: jest.fn(async () => over.otherAdmins ?? 0),
    },
    oAuthAuthorizationCode: { deleteMany: jest.fn() },
    oAuthUserProfile: { findMany: jest.fn(async () => []), deleteMany: jest.fn() },
    siteSettings: { create: jest.fn() },
    invitationToken: { findMany: jest.fn(async () => []), deleteMany: jest.fn() },
    $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
  };
  const licenseRelease: any = {
    accountErasureRequest: jest.fn(() => REQUEST),
    assertNoLiveSubscription: jest.fn(),
    releaseOrphanedLicenses: jest.fn(async () => ({})),
    pendingAccountErasures: jest.fn(async () => over.pending ?? 0),
  };
  const securityEvents: any = { log: jest.fn() };
  const io = { out: (l: string) => void lines.push(l), confirm: jest.fn(async () => over.confirm ?? true) };
  const run = (...argv: string[]) => runDeleteAccountCli(argv, { prisma, licenseRelease, securityEvents }, io);
  return { prisma, licenseRelease, securityEvents, io, run, text: () => lines.join('\n') };
}

const membership = (id: string, name: string, members: number) => ({
  organizationId: id,
  organization: { id, name, _count: { members } },
});

describe('delete-account command', () => {
  it('shows what goes and what stays, then deletes and records who did it', async () => {
    const t = setup({ admin: [membership('org-1', 'Own', 1)] });
    expect(await t.run('--user', USER.email, '--operator', 'matteo')).toBe(0);

    expect(t.text()).toContain('workspaces deleted Own (org-1)');
    expect(t.text()).toContain('workspaces left    Shared (org-2)');
    expect(t.prisma.organization.delete).toHaveBeenCalledWith({ where: { id: 'org-1' } });
    expect(t.prisma.user.delete).toHaveBeenCalledWith({ where: { id: USER.id } });
    expect(t.prisma.siteSettings.create).toHaveBeenCalledWith({ data: REQUEST });
    expect(t.licenseRelease.releaseOrphanedLicenses).toHaveBeenCalledTimes(1);
    const event = t.securityEvents.log.mock.calls[0][0];
    expect(event).toEqual({
      event: 'ACCOUNT_DELETED_BY_OPERATOR',
      actorType: 'SYSTEM',
      metadata: { operator: 'matteo', workspacesDeleted: 1 },
    });
    expect(JSON.stringify(event)).not.toContain(USER.email);
  });

  it('deletes nothing without a yes', async () => {
    const t = setup({ confirm: false });
    expect(await t.run('--user', USER.id, '--operator', 'matteo')).toBe(1);
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
    expect(t.securityEvents.log).not.toHaveBeenCalled();
  });

  it('does not ask with --yes', async () => {
    const t = setup();
    expect(await t.run('--user', USER.id, '--operator', 'matteo', '--yes')).toBe(0);
    expect(t.io.confirm).not.toHaveBeenCalled();
    expect(t.prisma.user.delete).toHaveBeenCalledTimes(1);
  });

  it('refuses for the only admin of a workspace with other members', async () => {
    const t = setup({ admin: [membership('org-1', 'Team', 4)] });
    await expect(t.run('--user', USER.id, '--operator', 'matteo', '--yes')).rejects.toThrow('The only admin of Team (org-1)');
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses while a workspace that would go has a live subscription', async () => {
    const t = setup({ admin: [membership('org-1', 'Own', 1)] });
    t.licenseRelease.assertNoLiveSubscription.mockRejectedValue(new Error('active subscription'));
    await expect(t.run('--user', USER.id, '--operator', 'matteo', '--yes')).rejects.toThrow('active subscription');
    expect(t.licenseRelease.assertNoLiveSubscription).toHaveBeenCalledWith(['org-1']);
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('asks for the id when several accounts share the address', async () => {
    const t = setup({ users: [USER, { ...USER, id: 'user-2', email: 'Ann@example.com' }] });
    await expect(t.run('--user', USER.email, '--operator', 'matteo', '--yes')).rejects.toThrow(/user-1 .*user-2/);
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('keeps the deletion and says so when the licence site does not answer', async () => {
    const t = setup({ pending: 1 });
    t.licenseRelease.releaseOrphanedLicenses.mockRejectedValue(new Error('down'));
    expect(await t.run('--user', USER.id, '--operator', 'matteo', '--yes')).toBe(0);
    expect(t.text()).toContain('1 clean-up request(s) still wait');
  });

  it('needs an account and an operator', async () => {
    const t = setup();
    expect(await t.run('--operator', 'matteo')).toBe(2);
    await expect(t.run('--user', USER.id)).rejects.toThrow('--operator is required');
    await expect(t.run('--user', 'nobody', '--operator', 'matteo')).rejects.toThrow('No account with this id');
  });
});
