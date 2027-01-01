jest.mock('axios');
jest.mock('openid-client', () => ({}));

import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { PrismaPg } from '@prisma/adapter-pg';
import axios from 'axios';
import { SecurityEventService } from '../audit/security-event.service';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { PrismaClient } from '../generated/prisma/client';
import { LicenseGuardService, PlanEndedException } from '../license/license-guard.service';
import { LicenseReleaseService } from '../license/license-release.service';
import { LicenseService, NoFreeTrialError } from '../license/license.service';
import { WITHOUT_TRIAL_PREFIX } from '../license/workspace-without-trial';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { SiteSettingsService } from '../settings/site-settings.service';
import { UsersService } from '../users/users.service';
import { WorkspaceRetentionService } from '../workspace-retention/workspace-retention.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { validateDashboardPayload } from './jwt.strategy';
import { RecentSignInService } from './recent-sign-in.service';
import { CloudAccountService } from './social/cloud-account.service';

/**
 * An account whose last workspace was deleted: it signs in, gets a new, empty
 * workspace without a free trial, and can be deleted. Needs a migrated
 * PostgreSQL in AUDIT_TEST_DATABASE_URL (as in CI). Rows of other specs may be
 * there: only this spec's rows are looked at. It deletes what it created.
 */
const url = process.env.AUDIT_TEST_DATABASE_URL;
const PASSWORD = 'Correct#Horse1';

(url ? describe : describe.skip)('signing in without a workspace (PostgreSQL)', () => {
  jest.setTimeout(60_000);
  const run = `ws-${randomUUID().slice(0, 8)}`;
  const id = (name: string) => `${run}-${name}`;
  const address = (name: string) => `${id(name)}@example.com`;
  const env = { ...process.env };
  const post = axios.post as jest.Mock;
  let prisma: PrismaClient;
  let db: PrismaService;
  let auth: AuthService;
  let accounts: CloudAccountService;
  let organizations: OrganizationsService;
  let licenses: LicenseService;
  let users: UsersService;
  let controller: AuthController;
  let recent: RecentSignInService;
  let passwordHash: string;

  const person = (name: string) =>
    prisma.user.create({ data: { id: id(name), email: address(name), name, passwordHash, emailVerified: true } });
  const workspace = async (name: string, members: Record<string, 'ADMIN' | 'EDITOR'>, licence?: { status: string; expiresAt: Date }) => {
    await prisma.organization.create({ data: { id: id(name), name } });
    for (const [member, role] of Object.entries(members)) {
      await prisma.organizationMember.create({ data: { userId: id(member), organizationId: id(name), role } });
      await prisma.user.update({ where: { id: id(member) }, data: { organizationId: id(name), role } });
    }
    if (licence) {
      await prisma.license.create({
        data: { licenseKey: id(`key-${name}`), organizationId: id(name), plan: 'trial', ...licence },
      });
    }
  };
  const ended = { status: 'expired', expiresAt: new Date(Date.now() - 90 * 86_400_000) };
  const login = (name: string) => controller.login({}, { email: address(name), password: PASSWORD } as never);
  const session = (accessToken: string) => validateDashboardPayload(auth.verifyToken(accessToken), db);
  const workspacesOf = (name: string) =>
    prisma.organizationMember.findMany({
      where: { userId: id(name) },
      include: { organization: { include: { licenses: true, connectors: true, mcpServers: true } } },
    });

  beforeAll(async () => {
    process.env.DEPLOYMENT_MODE = 'cloud';
    process.env.ENCRYPTION_KEY = 'k'.repeat(32);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    db = prisma as unknown as PrismaService;
    const deployment = new DeploymentService();
    const settings = new SiteSettingsService(db);
    const events = new SecurityEventService(db);
    const release = new LicenseReleaseService(db, deployment, settings);
    jest.spyOn(release, 'releaseInBackground').mockImplementation(() => undefined);
    auth = new AuthService(new JwtService({ secret: 's'.repeat(32), signOptions: { expiresIn: '1h' } }));
    organizations = new OrganizationsService(db, events, release, deployment);
    licenses = new LicenseService(db, settings, deployment);
    const servers = new McpServersService(db, {} as never, {} as never);
    accounts = new CloudAccountService(db, organizations, servers, licenses, auth, deployment);
    users = new UsersService(db, organizations, {} as never, events, release);
    const sso = { isPasswordLoginBlocked: async () => false };
    recent = new RecentSignInService(db, auth, organizations, sso as never, deployment, accounts);
    const config = { get: (key: string) => (key === 'DEPLOYMENT_MODE' ? 'cloud' : undefined) };
    controller = new AuthController(
      auth, users, servers, db, {} as never, config as never, settings, organizations, licenses, events,
      {} as never, {} as never, sso as never, {} as never, {} as never,
      undefined, undefined, undefined, undefined, undefined, undefined, accounts,
    );
    passwordHash = await auth.hashPassword(PASSWORD);
  });
  beforeEach(() => post.mockReset().mockRejectedValue(new Error('the licence site must not be asked')));

  afterAll(async () => {
    const ids = (await prisma.organizationMember.findMany({ where: { userId: { startsWith: run } }, select: { organizationId: true } }))
      .map((m) => m.organizationId);
    await prisma.license.deleteMany({ where: { licenseKey: { startsWith: run } } });
    await prisma.organization.deleteMany({ where: { OR: [{ id: { in: ids } }, { id: { startsWith: run } }] } });
    await prisma.siteSettings.deleteMany({ where: { key: { in: ids.map((i) => `${WITHOUT_TRIAL_PREFIX}${i}`) } } });
    await prisma.siteSettings.deleteMany({ where: { key: { startsWith: 'account_erasure:' } } });
    await prisma.user.deleteMany({ where: { id: { startsWith: run } } });
    await prisma.$disconnect();
    process.env = env;
  });

  it('a member who is not an administrator: the workspace is deleted, they sign in, then delete the account', async () => {
    await person('boss');
    await person('member');
    await workspace('team', { boss: 'ADMIN', member: 'EDITOR' }, ended);
    const before = await login('member');
    await organizations.deleteOrganization(id('boss'), id('team'), 'team');
    // The session they still had does not open anything.
    await expect(session(before.accessToken)).rejects.toThrow('No active workspace');

    const answer = await login('member');

    const [own, ...more] = await workspacesOf('member');
    expect(more).toEqual([]);
    expect(own).toMatchObject({ role: 'ADMIN', organization: { name: "member's Workspace", licenses: [], connectors: [] } });
    expect(own.organization.mcpServers).toHaveLength(1);
    expect(answer.user).toMatchObject({ role: 'ADMIN', organizationId: own.organizationId });
    // Nothing to start: the wall offers the plans.
    expect(answer).not.toHaveProperty('needsLicenseSetup');
    await expect(session(answer.accessToken)).resolves.toMatchObject({ sub: id('member'), organizationId: own.organizationId });

    // Signing in again changes nothing.
    await login('member');
    expect(await workspacesOf('member')).toHaveLength(1);

    await users.deleteSelf(id('member'));
    expect(await prisma.user.count({ where: { id: id('member') } })).toBe(0);
    expect(await prisma.organization.count({ where: { id: own.organizationId } })).toBe(0);
  });

  it('gets no free trial, whoever asks, and the count of ended workspaces does not look at it', async () => {
    await person('returning');
    await login('returning');
    const [own] = await workspacesOf('returning');

    await accounts.ensureCloudTrial(id('returning'));
    await expect(licenses.requestTrialLicense(address('returning'), 'x', own.organizationId)).rejects.toBeInstanceOf(NoFreeTrialError);
    await licenses.repairMissingTrials(1000);
    expect(post.mock.calls.filter(([, body]) => body?.email === address('returning'))).toEqual([]);
    expect(await prisma.license.count({ where: { organizationId: own.organizationId } })).toBe(0);
    expect(await licenses.hasNoFreeTrial(own.organizationId)).toBe(true);

    const asked: string[] = [];
    const retention = new WorkspaceRetentionService(db, new DeploymentService(), {
      facts: async (queries: Array<{ organizationId: string }>) => {
        asked.push(...queries.map((q) => q.organizationId));
        return null;
      },
    } as never);
    await retention.count(new Date('2030-01-01T00:00:00Z'), 0).catch(() => undefined);
    expect(asked).not.toContain(own.organizationId);
  });

  it('two sign-ins at once make one workspace', async () => {
    await person('twice');
    const results = await Promise.all([1, 2, 3, 4].map(() => accounts.ensureWorkspace(id('twice'))));
    const [own, ...more] = await workspacesOf('twice');
    expect(more).toEqual([]);
    expect(new Set(results.filter(Boolean).map((u) => u!.organizationId))).toEqual(new Set([own.organizationId]));
  });

  it('"Continue as" after connecting an AI client opens the new workspace', async () => {
    await person('recent');
    const opened = await recent.session(id('recent'));
    const [own] = await workspacesOf('recent');
    expect(opened?.user.organizationId).toBe(own.organizationId);
  });

  it('leaves an account alone that a workspace deactivated, and one that has a workspace', async () => {
    await person('off');
    await workspace('strict', { off: 'EDITOR' });
    await prisma.organizationMember.updateMany({ where: { userId: id('off') }, data: { deactivatedAt: new Date() } });
    await expect(accounts.ensureWorkspace(id('off'))).resolves.toBeNull();
    expect(await workspacesOf('off')).toHaveLength(1);
    await expect(session((await login('off')).accessToken)).rejects.toThrow('No active workspace');

    await person('fine');
    await workspace('home', { fine: 'EDITOR' });
    await expect(accounts.ensureWorkspace(id('fine'))).resolves.toBeNull();
  });

  /** One connector with a shared credential, a tool, a member's own credential and an MCP server. */
  const withConnector = async (name: string, owner: string) => {
    const organizationId = id(name);
    const connectorId = id(`connector-${name}`);
    await prisma.connector.create({
      data: {
        id: connectorId, organizationId, userId: id(owner), name, type: 'REST', baseUrl: 'https://api.example.com',
        authType: 'API_KEY', authConfig: 'encrypted',
        tools: { create: { name: 'list', description: 'd', parameters: {}, endpointMapping: {} } },
        userCredentials: { create: { userId: id(owner), organizationId, authConfig: 'encrypted' } },
      },
    });
    await prisma.mcpServerConfig.create({
      data: { organizationId, userId: id(owner), name, slug: id(`server-${name}`), connectors: { create: { connectorId } } },
    });
    return async () => ({
      workspaces: await prisma.organization.count({ where: { id: organizationId } }),
      connectors: await prisma.connector.count({ where: { organizationId } }),
      tools: await prisma.mcpTool.count({ where: { connectorId } }),
      credentials: await prisma.userConnectorCredential.count({ where: { connectorId } }),
      servers: await prisma.mcpServerConfig.count({ where: { organizationId } }),
    });
  };
  const everything = { workspaces: 1, connectors: 1, tools: 1, credentials: 1, servers: 1 };
  const nothing = { workspaces: 0, connectors: 0, tools: 0, credentials: 0, servers: 0 };

  // The routes that remove a single connector, tool or credential are refused
  // then (plan-caps/plan-ended.routes.ts).
  it.each([
    ['the workspace', () => organizations.deleteOrganization(id('leaves-workspace'), id('gone-workspace'), 'gone-workspace')],
    ['the account', () => users.deleteSelf(id('leaves-account'))],
  ] as const)('after the trial has ended, deleting %s takes connectors, tools and credentials with it', async (what, remove) => {
    const name = what.replace('the ', '');
    await person(`leaves-${name}`);
    await workspace(`gone-${name}`, { [`leaves-${name}`]: 'ADMIN' }, ended);
    const left = await withConnector(`gone-${name}`, `leaves-${name}`);
    const guard = new LicenseGuardService(db, licenses, new DeploymentService());
    await expect(guard.checkPlanNotEnded(id(`gone-${name}`))).rejects.toThrow(PlanEndedException);
    expect(await left()).toEqual(everything);

    await remove();

    expect(await left()).toEqual(nothing);
  });

  it('a wrong password makes nothing', async () => {
    await person('guess');
    await expect(controller.login({}, { email: address('guess'), password: 'Wrong#Pass1' } as never)).rejects.toThrow('Invalid email or password');
    expect(await workspacesOf('guess')).toEqual([]);
  });

  it('self-hosted: sign-in never makes a workspace', async () => {
    await person('local');
    const selfHosted = { isCloud: () => false, isSelfHosted: () => true } as DeploymentService;
    const local = new CloudAccountService(db, organizations, {} as never, licenses, auth, selfHosted);
    await expect(local.ensureWorkspace(id('local'))).resolves.toBeNull();
    expect(await workspacesOf('local')).toEqual([]);
  });

  it.each([
    ['ended', ended, true],
    ['running', { status: 'active', expiresAt: new Date(Date.now() + 3 * 86_400_000) }, false],
  ] as const)('the workspace an administrator gets for a deleted one, trial %s', async (name, licence, withoutTrial) => {
    await person(`admin-${name}`);
    await workspace(`old-${name}`, { [`admin-${name}`]: 'ADMIN' }, licence);
    const { activeOrganization } = await organizations.deleteOrganization(id(`admin-${name}`), id(`old-${name}`), `old-${name}`);
    expect(await licenses.hasNoFreeTrial(activeOrganization.id)).toBe(withoutTrial);
  });
});
