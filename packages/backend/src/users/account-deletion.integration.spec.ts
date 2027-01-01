import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import axios from 'axios';
import { SecurityEventService } from '../audit/security-event.service';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { PrismaClient } from '../generated/prisma/client';
import { LicenseReleaseService } from '../license/license-release.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { SiteSettingsService } from '../settings/site-settings.service';
import { runDeleteAccountCli } from './delete-account.cli';
import { ERASED_OPT_OUT_PREFIX, erasedOptOutKey } from './erased-opt-out';
import { UsersService } from './users.service';

jest.mock('axios');

/**
 * What a deletion leaves behind, against the migrated schema. Needs a migrated
 * PostgreSQL in AUDIT_TEST_DATABASE_URL (as in CI). Rows of other specs may be
 * there: only this spec's rows are looked at. It deletes what it created.
 */
const url = process.env.AUDIT_TEST_DATABASE_URL;

(url ? describe : describe.skip)('deleting an account (PostgreSQL)', () => {
  jest.setTimeout(30_000);
  const run = `del-${randomUUID().slice(0, 8)}`;
  const id = (name: string) => `${run}-${name}`;
  const address = (name: string) => `${id(name)}@example.com`;
  const env = { ...process.env };
  let prisma: PrismaClient;
  let db: PrismaService;
  let licenseRelease: LicenseReleaseService;
  let users: UsersService;
  const post = axios.post as jest.Mock;
  /** Addresses the licence site was asked to forget. */
  const asked = () => post.mock.calls.filter(([u]) => String(u).endsWith('/api/account/erase')).map(([, body]) => body.email);

  const person = async (name: string, memberships: Record<string, 'ADMIN' | 'EDITOR'>) => {
    await prisma.user.create({ data: { id: id(name), email: address(name), name, passwordHash: 'x' } });
    for (const [workspace, role] of Object.entries(memberships)) {
      await prisma.organization.upsert({
        where: { id: id(workspace) },
        create: { id: id(workspace), name: workspace },
        update: {},
      });
      await prisma.organizationMember.create({ data: { userId: id(name), organizationId: id(workspace), role } });
    }
    await prisma.oAuthUserProfile.create({
      data: {
        id: id(`profile-${name}`),
        profileId: id(`profile-${name}`),
        externalId: id(name),
        username: address(name),
        email: address(name),
        displayName: name,
        provider: 'local',
      },
    });
  };
  const left = async (name: string) => ({
    account: await prisma.user.count({ where: { id: id(name) } }),
    profile: await prisma.oAuthUserProfile.count({ where: { externalId: id(name) } }),
  });

  beforeAll(() => {
    process.env.DEPLOYMENT_MODE = 'cloud';
    process.env.LICENSE_SERVICE_TOKEN = 'x'.repeat(40);
    process.env.ENCRYPTION_KEY = 'k'.repeat(32);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    db = prisma as unknown as PrismaService;
    licenseRelease = new LicenseReleaseService(db, new DeploymentService(), new SiteSettingsService(db));
    // The background pass is awaited by the tests instead.
    jest.spyOn(licenseRelease, 'releaseInBackground').mockImplementation(() => undefined);
    // Only the requests of deleted accounts are looked at here: the pass over
    // orphaned licences would touch rows of other specs in the same database.
    jest
      .spyOn(licenseRelease as unknown as { runPass: () => Promise<unknown> }, 'runPass')
      .mockResolvedValue({ examined: 0, released: 0, refused: 0, failed: 0 });
    const organizations = Object.create(OrganizationsService.prototype);
    organizations.prisma = db;
    users = new UsersService(db, organizations, {} as never, new SecurityEventService(db), licenseRelease);
  });
  beforeEach(() => post.mockReset().mockResolvedValue({ data: {} }));

  afterAll(async () => {
    await prisma.siteSettings.deleteMany({ where: { key: { startsWith: 'account_erasure:' } } });
    await prisma.siteSettings.deleteMany({ where: { key: { startsWith: ERASED_OPT_OUT_PREFIX } } });
    await prisma.securityEvent.deleteMany({ where: { metadata: { path: ['operator'], equals: run } } });
    await prisma.securityEvent.deleteMany({ where: { id: { startsWith: run } } });
    await prisma.oAuthUserProfile.deleteMany({ where: { id: { startsWith: run } } });
    await prisma.organization.deleteMany({ where: { id: { startsWith: run } } });
    await prisma.user.deleteMany({ where: { id: { startsWith: run } } });
    await prisma.$disconnect();
    process.env = env;
  });

  it('an administrator removes a member without another workspace', async () => {
    await person('boss', { team: 'ADMIN' });
    await person('member', { team: 'EDITOR' });
    const ctx = { reason: 'admin' as const, actor: { type: 'USER' as const, userId: id('boss') } };

    const invite = (name: string, email: string, over: { usedAt?: Date; expiresAt?: Date }) =>
      prisma.invitationToken.create({
        data: {
          id: id(name),
          token: id(name),
          email,
          invitedBy: id('boss'),
          organizationId: id('team'),
          expiresAt: new Date(Date.now() + 86_400_000),
          ...over,
        },
      });
    await invite('used', address('member').toUpperCase(), { usedAt: new Date() });
    await invite('expired', address('member'), { expiresAt: new Date(0) });
    await invite('open', address('member'), {});
    await invite('other', address('boss'), { usedAt: new Date() });

    // The licence site is down: the account goes all the same, and the request waits.
    post.mockRejectedValue({ response: { status: 503 } });
    expect(await users.deleteInOrg(id('member'), id('team'), ctx)).toBe(true);
    expect(await left('member')).toEqual({ account: 0, profile: 0 });
    const invitations = await prisma.invitationToken.findMany({ where: { organizationId: id('team') }, orderBy: { id: 'asc' } });
    expect(invitations.map((i) => i.id)).toEqual([id('open'), id('other')]);
    await licenseRelease.releaseOrphanedLicenses();
    expect(await licenseRelease.pendingAccountErasures()).toBe(1);
    const [waiting] = await prisma.siteSettings.findMany({ where: { key: { startsWith: 'account_erasure:' } } });
    expect(waiting.value).not.toContain(run);

    post.mockReset().mockResolvedValue({ data: {} });
    await licenseRelease.releaseOrphanedLicenses();
    expect(asked()).toEqual([address('member')]);
    expect(await licenseRelease.pendingAccountErasures()).toBe(0);

    expect(await left('boss')).toEqual({ account: 1, profile: 1 });
    expect(await prisma.organization.count({ where: { id: id('team') } })).toBe(1);
  });

  it('an operator deletes an account on request', async () => {
    await person('guest', { own: 'ADMIN', shared: 'EDITOR' });
    await person('host', { shared: 'ADMIN' });
    const lines: string[] = [];
    const code = await runDeleteAccountCli(
      ['--user', address('guest').toUpperCase(), '--operator', run],
      { prisma: db, licenseRelease, securityEvents: new SecurityEventService(db) },
      { out: (l) => void lines.push(l), confirm: async () => true },
    );

    expect(code).toBe(0);
    expect(await left('guest')).toEqual({ account: 0, profile: 0 });
    expect(await prisma.organization.count({ where: { id: id('own') } })).toBe(0);
    expect(await prisma.organization.count({ where: { id: id('shared') } })).toBe(1);
    expect(asked()).toEqual([address('guest')]);
    expect(lines.at(-1)).toBe('No clean-up request is waiting for the licence site.');
    const events = await prisma.securityEvent.findMany({ where: { metadata: { path: ['operator'], equals: run } } });
    expect(events.map((e) => [e.event, e.metadata])).toEqual([
      ['ACCOUNT_DELETED_BY_OPERATOR', { operator: run, workspacesDeleted: 1 }],
    ]);
  });

  it('an unsubscribe outlives the account, until the person switches the emails on again', async () => {
    const email = address('reader');
    const signUp = () =>
      users.create({ email: email.toUpperCase(), passwordHash: 'x', name: 'reader', organizationId: id('reading') });
    const kept = () => prisma.siteSettings.findMany({ where: { key: erasedOptOutKey(email) } });
    await prisma.organization.create({ data: { id: id('reading'), name: 'reading' } });

    // Never unsubscribed: nothing is kept, and a new account gets the emails.
    const first = await signUp();
    await users.deleteSelf(first.id);
    expect(await kept()).toEqual([]);

    const second = await signUp();
    expect(second.emailMarketingOptOut).toBe(false);
    await users.updateOnboardingState(second.id, { emailMarketingOptOut: true });
    await users.deleteSelf(second.id);
    const [row] = await kept();
    expect(JSON.stringify(row)).not.toContain(run);

    // The same address starts unsubscribed; somebody else does not.
    const third = await signUp();
    expect(third.emailMarketingOptOut).toBe(true);
    const other = await users.create({
      email: address('other-reader'),
      passwordHash: 'x',
      name: 'other',
      organizationId: id('reading'),
    });
    expect(other.emailMarketingOptOut).toBe(false);
    await prisma.user.delete({ where: { id: other.id } });

    // Switched on again: stays on, also in the account after this one.
    await users.updateOnboardingState(third.id, { emailMarketingOptOut: false });
    expect((await users.getOnboardingState(third.id)).emailMarketingOptOut).toBe(false);
    await users.deleteSelf(third.id);
    expect(await kept()).toEqual([]);
    const fourth = await signUp();
    expect(fourth.emailMarketingOptOut).toBe(false);
    await users.deleteSelf(fourth.id);
  });

  describe('its entries in the security log', () => {
    const day = 86_400_000;
    /** Entries of a person who is about to be deleted, and of the people around. `ws`: workspaces by role. */
    const entries = async (prefix: string, who: string, other: string, ws: { shared: string; own?: string }) => {
      const row = (name: string, org: string | null, actor: string | null, target: string | null = null) =>
        prisma.securityEvent.create({
          data: {
            id: id(`${prefix}-${name}`),
            event: 'SOCIAL_LOGIN_SUCCESS',
            actorType: 'USER',
            organizationId: org && id(org),
            actorUserId: actor && id(actor),
            targetUserId: target && id(target),
            createdAt: new Date(Date.now() - 200 * day),
          },
        });
      if (ws.own) await row('own-workspace', ws.own, who);
      await row('shared-workspace', ws.shared, who, who);
      await row('no-workspace', null, who, who);
      await row('no-workspace-with-other', null, other, who);
      await row('other-no-workspace', null, other);
      await row('other-shared-workspace', ws.shared, other);
    };
    /** The marked ones, by name, and that each mark is from now. */
    const marked = async (prefix: string) => {
      const rows = await prisma.securityEvent.findMany({
        where: { id: { startsWith: id(`${prefix}-`) }, detachedAt: { not: null } },
        orderBy: { id: 'asc' },
      });
      for (const r of rows) expect(Math.abs(Date.now() - r.detachedAt!.getTime())).toBeLessThan(5 * 60_000);
      return rows.map((r) => r.id.slice(id(`${prefix}-`).length));
    };
    const linked = (prefix: string, name: string) =>
      prisma.securityEvent.findUniqueOrThrow({ where: { id: id(`${prefix}-${name}`) } });

    it('deleted in the settings: marks those of the account and of the workspace that goes with it', async () => {
      await person('s-boss', { 's-team': 'ADMIN' });
      await person('s-leaver', { 's-own': 'ADMIN', 's-team': 'EDITOR' });
      await entries('s', 's-leaver', 's-boss', { own: 's-own', shared: 's-team' });

      await users.deleteSelf(id('s-leaver'));

      expect(await marked('s')).toEqual(['no-workspace', 'own-workspace']);
      // The workspace goes on: its entry stays with it, without the person.
      expect(await linked('s', 'shared-workspace')).toMatchObject({
        organizationId: id('s-team'),
        actorUserId: null,
        targetUserId: null,
      });
      // The other person's account still exists.
      expect(await linked('s', 'no-workspace-with-other')).toMatchObject({ actorUserId: id('s-boss'), targetUserId: null });
    });

    it('removed by an administrator, no other workspace: marks those of the account only', async () => {
      await person('a-boss', { 'a-team': 'ADMIN' });
      await person('a-leaver', { 'a-team': 'EDITOR' });
      await entries('a', 'a-leaver', 'a-boss', { shared: 'a-team' });

      const ctx = { reason: 'admin' as const, actor: { type: 'USER' as const, userId: id('a-boss') } };
      expect(await users.deleteInOrg(id('a-leaver'), id('a-team'), ctx)).toBe(true);

      expect(await marked('a')).toEqual(['no-workspace']);
    });

    it('deleted by an operator: marks the same, and its own record stays unmarked', async () => {
      await person('o-boss', { 'o-team': 'ADMIN' });
      await person('o-leaver', { 'o-own': 'ADMIN', 'o-team': 'EDITOR' });
      await entries('o', 'o-leaver', 'o-boss', { own: 'o-own', shared: 'o-team' });
      const operator = `${run}-op`;

      const code = await runDeleteAccountCli(
        ['--user', id('o-leaver'), '--operator', operator, '--yes'],
        { prisma: db, licenseRelease, securityEvents: new SecurityEventService(db) },
        { out: () => undefined, confirm: async () => false },
      );
      expect(code).toBe(0);

      expect(await marked('o')).toEqual(['no-workspace', 'own-workspace']);
      const records = await prisma.securityEvent.findMany({ where: { metadata: { path: ['operator'], equals: operator } } });
      await prisma.securityEvent.deleteMany({ where: { id: { in: records.map((r) => r.id) } } });
      // Names nobody and belongs to no workspace: only the period for every entry applies.
      expect(records).toEqual([
        expect.objectContaining({
          event: 'ACCOUNT_DELETED_BY_OPERATOR',
          organizationId: null,
          actorUserId: null,
          targetUserId: null,
          detachedAt: null,
        }),
      ]);
    });

    it('removed from one of two workspaces: the account stays, nothing is marked', async () => {
      await person('m-boss', { 'm-team': 'ADMIN' });
      await person('m-member', { 'm-team': 'EDITOR', 'm-other': 'ADMIN' });
      await entries('m', 'm-member', 'm-boss', { own: 'm-other', shared: 'm-team' });
      const lifecycle = { deactivateInOrganization: jest.fn() };
      const organizations = Object.create(OrganizationsService.prototype);
      organizations.prisma = db;
      const service = new UsersService(db, organizations, lifecycle as never, new SecurityEventService(db), licenseRelease);

      const ctx = { reason: 'admin' as const, actor: { type: 'USER' as const, userId: id('m-boss') } };
      expect(await service.deleteInOrg(id('m-member'), id('m-team'), ctx)).toBe(true);

      expect(await left('m-member')).toEqual({ account: 1, profile: 1 });
      expect(await marked('m')).toEqual([]);
      await prisma.securityEvent.deleteMany({ where: { event: 'MEMBERSHIP_REMOVED', targetUserId: id('m-member') } });
    });
  });
});
