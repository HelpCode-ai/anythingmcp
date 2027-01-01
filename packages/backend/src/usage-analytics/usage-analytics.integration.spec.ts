import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type UserRole } from '../generated/prisma/client';
import { RolesService } from '../roles/roles.service';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { UsageAnalyticsEngine } from './usage-analytics.engine';
import { UsageAnalyticsSettingsService, lockUsageAnalytics, type UsageSplitChange } from './usage-analytics-settings';
import { UsageGroupsCleanupService } from './usage-groups-cleanup.service';
import { UsageGroupsService } from './usage-groups.service';
import { UsageReportService, type ReportRow } from './usage-report.service';
import type { UsageAnalyticsMethod } from './usage-analytics-builtins';

/**
 * The connector, the access rules and the reports against PostgreSQL.
 *
 * Needs a migrated database in AUDIT_TEST_DATABASE_URL (as in CI). Every row
 * belongs to fixture workspaces and users that are deleted again.
 */
const url = process.env.AUDIT_TEST_DATABASE_URL;
const PERIOD = { from: '2026-11-01', to: '2026-11-30' };

(url ? describe : describe.skip)('Usage Analytics (PostgreSQL)', () => {
  const run = randomUUID().slice(0, 8);
  let prisma: PrismaClient;
  let roles: RolesService;
  let engine: UsageAnalyticsEngine;
  let connectors: UsageAnalyticsConnectorService;
  let settings: UsageAnalyticsSettingsService;
  let page: {
    report: (organizationId: string, q: Parameters<UsageReportService['report']>[1]) => ReturnType<UsageReportService['report']>;
    options: (organizationId: string, q: Parameters<UsageReportService['options']>[1]) => ReturnType<UsageReportService['options']>;
    export: (organizationId: string, q: Parameters<UsageReportService['export']>[1]) => ReturnType<UsageReportService['export']>;
  };
  let crmId: string;
  let shopId: string;
  let foreignId: string;
  let org: string;
  let otherOrg: string;
  let usageConnector: string;
  let crmTool: string;
  let usageTools: Map<string, string>;
  let cloud = false;
  const users: Record<string, string> = {};
  const roleIds: Record<string, string> = {};
  const mcpServer = { reloadConnectorTools: jest.fn().mockResolvedValue(undefined) };
  const mcpServers = { attachToDefaultServer: jest.fn().mockResolvedValue(undefined) };

  const user = async (name: string, role: UserRole, organizationId = org) => {
    const u = await prisma.user.create({ data: { email: `${name}-${run}@example.invalid`, name, organizationId } });
    await prisma.organizationMember.create({ data: { userId: u.id, organizationId, role } });
    return (users[name] = u.id);
  };
  const grant = (userId: string, roleId: string) =>
    prisma.userRoleAssignment.create({ data: { userId, roleId, organizationId: org } });
  const setTools = async (roleId: string, toolIds: string[]) => {
    await prisma.toolRoleAccess.deleteMany({ where: { roleId } });
    await prisma.toolRoleAccess.createMany({ data: toolIds.map((toolId) => ({ roleId, toolId })) });
  };
  const loadTools = async () => {
    const tools = await prisma.mcpTool.findMany({ where: { connectorId: usageConnector } });
    usageTools = new Map(tools.map((t) => [t.name, t.id]));
  };
  const call = (who: string | undefined, method: UsageAnalyticsMethod, params: Record<string, unknown> = PERIOD) =>
    engine.execute(method, params, {
      organizationId: org,
      connectorId: usageConnector,
      toolId: usageTools.get(method)!,
      toolName: method,
      userId: who === undefined ? undefined : users[who],
    }) as Promise<any>;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    roles = new RolesService(prisma as never);
    settings = new UsageAnalyticsSettingsService(prisma as never);
    engine = new UsageAnalyticsEngine(prisma as never, roles, settings, { isCloud: () => cloud } as never);
    const pages = new UsageReportService(prisma as never, engine, settings, roles);
    const admin = (organizationId: string) => ({ sub: users.admin, organizationId });
    page = {
      report: (o, q) => pages.report(admin(o), q),
      options: (o, q) => pages.options(admin(o), q),
      export: (o, q) => pages.export(admin(o), q),
    };
    connectors = new UsageAnalyticsConnectorService(prisma as never, mcpServer as never, mcpServers as never);

    org = (await prisma.organization.create({ data: { name: `usage-${run}` } })).id;
    otherOrg = (await prisma.organization.create({ data: { name: `usage-other-${run}` } })).id;
    await user('admin', 'ADMIN');
    await user('editor', 'EDITOR');
    await user('reporter', 'VIEWER');
    await user('manager', 'VIEWER');
    for (const n of [1, 2, 3, 4, 5]) await user(`sales${n}`, 'VIEWER');
    await user('left', 'EDITOR');
    await user('stranger', 'EDITOR', otherOrg);

    for (const name of ['Sales', 'Controlling', 'Report', 'Personal report']) {
      roleIds[name] = (await prisma.role.create({ data: { name, organizationId: org } })).id;
    }
    for (const n of [1, 2, 3, 4, 5]) await grant(users[`sales${n}`], roleIds.Sales);
    await grant(users.sales1, roleIds.Controlling);
    await grant(users.reporter, roleIds.Report);
    await grant(users.manager, roleIds['Personal report']);

    const connector = async (name: string, organizationId: string, userId: string, tool: string) => {
      const c = await prisma.connector.create({
        data: { name, organizationId, userId, type: 'REST', baseUrl: 'https://api.example.invalid', authType: 'NONE' },
      });
      const t = await prisma.mcpTool.create({
        data: { connectorId: c.id, name: tool, description: tool, parameters: {}, endpointMapping: { method: 'GET', path: '/' } },
      });
      return { connectorId: c.id, toolId: t.id };
    };
    const crm = await connector('CRM', org, users.admin, 'crm_find');
    const shop = await connector('Shop', org, users.admin, 'shop_orders');
    const foreign = await connector('CRM', otherOrg, users.stranger, 'crm_find');
    crmTool = crm.toolId;
    [crmId, shopId, foreignId] = [crm.connectorId, shop.connectorId, foreign.connectorId];

    const calls = (
      where: { connectorId: string; toolId: string },
      userId: string | null,
      at: string,
      repeatCount = 1,
      status: 'SUCCESS' | 'ERROR' = 'SUCCESS',
      organizationId = org,
    ) =>
      prisma.toolInvocation.create({
        data: { ...where, userId, organizationId, status, repeatCount, input: {}, createdAt: new Date(at) },
      });
    // November, with both edges of the period.
    await calls(crm, users.sales1, '2026-11-01T00:00:00Z', 10);
    await calls(crm, users.sales1, '2026-11-30T23:59:59Z', 5, 'ERROR');
    await calls(shop, users.sales1, '2026-11-10T12:00:00Z', 3);
    await calls(crm, users.sales2, '2026-11-10T12:00:00Z', 2);
    await calls(shop, users.left, '2026-11-11T12:00:00Z', 4);
    await calls(shop, null, '2026-11-12T12:00:00Z', 6);
    // Outside November, and another workspace.
    await calls(crm, users.sales2, '2026-10-31T23:59:59Z', 100);
    await calls(crm, users.sales2, '2026-12-01T00:00:00Z', 1000);
    await calls(foreign, users.stranger, '2026-11-10T12:00:00Z', 7777, 'SUCCESS', otherOrg);
    await prisma.organizationMember.deleteMany({ where: { userId: users.left } });

    // A workspace without a stored setting: reports on, names off, and no connector by itself.
    expect(await settings.get(org)).toEqual({ enabled: true, names: false, split: 'role', splits: [] });
    expect(await connectors.find(org)).toBeNull();
    await settings.set(org, { enabled: false, names: false });
    await expect(connectors.ensure({ sub: users.admin, organizationId: org })).rejects.toThrow(/switched off in this workspace/);
    await settings.set(org, { enabled: true, names: true });
    usageConnector = (await connectors.ensure({ sub: users.admin, organizationId: org })).connector.id;
    await loadTools();
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: [org, otherOrg] } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await prisma.$disconnect();
  });

  it('is created once, with its tools, on the default server of the administrator', async () => {
    expect([...usageTools.keys()].sort()).toEqual(
      ['usage_by_connector', 'usage_by_group', 'usage_by_person', 'usage_by_role', 'usage_overview', 'usage_trend'],
    );
    expect(mcpServer.reloadConnectorTools).toHaveBeenCalledWith(usageConnector);
    expect(mcpServers.attachToDefaultServer).toHaveBeenCalledWith(users.admin, org, usageConnector);
    expect(await connectors.ensure({ sub: users.admin, organizationId: org })).toMatchObject({ connector: { id: usageConnector, needsOwner: false }, change: null });
    expect(await prisma.connector.count({ where: { organizationId: org, baseUrl: 'usage-analytics:' } })).toBe(1);
    expect(await connectors.find(otherOrg)).toBeNull();
  });

  it('two administrators at the same moment get one connector', async () => {
    await settings.set(otherOrg, { enabled: true, names: false });
    const admins = [await user('first', 'ADMIN', otherOrg), await user('second', 'ADMIN', otherOrg)];
    const results = await Promise.all(admins.map((sub) => connectors.ensure({ sub, organizationId: otherOrg })));
    expect(new Set(results.map((r) => r.connector.id)).size).toBe(1);
    expect(results.map((r) => r.change).sort()).toEqual(['added', null]);
    expect(await prisma.connector.count({ where: { organizationId: otherOrg, baseUrl: 'usage-analytics:' } })).toBe(1);

    // A second one from before the lock follows the switch as well.
    const extra = await prisma.connector.create({
      data: { name: 'Usage Analytics 2', organizationId: otherOrg, userId: admins[0], type: 'WEBHOOK', baseUrl: 'usage-analytics:', authType: 'NONE' },
    });
    const active = () => prisma.connector.count({ where: { organizationId: otherOrg, baseUrl: 'usage-analytics:', isActive: true } });
    await settings.set(otherOrg, { enabled: false, names: false });
    await connectors.followSwitch(otherOrg, false);
    expect(await active()).toBe(0);
    await settings.set(otherOrg, { enabled: true, names: false });
    await connectors.followSwitch(otherOrg, false);
    expect(await active()).toBe(0);
    await connectors.followSwitch(otherOrg, true);
    expect(await active()).toBe(2);
    await prisma.connector.deleteMany({ where: { id: { in: [extra.id, results[0].connector.id] } } });
    await settings.set(otherOrg, { enabled: false, names: false });
  });

  /** Runs `during` while another database session holds the lock `name`. Not on an embedded PostgreSQL: it has one session for all. */
  const whileLocked = async <T>(name: string, during: () => Promise<T>): Promise<{ result: T; releasedAt: number } | null> => {
    const other = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    try {
      const pid = async (db: PrismaClient) => (await db.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      if ((await pid(prisma)) === (await pid(other))) return null;
      let locked!: () => void;
      const taken = new Promise<void>((r) => { locked = r; });
      const holder = other.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
        locked();
        await new Promise((r) => setTimeout(r, 700));
        return Date.now();
      });
      await taken;
      const result = await during();
      return { result, releasedAt: await holder };
    } finally {
      await other.$disconnect();
    }
  };

  /** What another administrator stores while they hold the lock. */
  const store = async (organizationId: string, value: { enabled: boolean; names: boolean }) => {
    const row = { organizationId, key: 'usage_analytics' };
    await prisma.orgSettings.upsert({
      where: { organizationId_key: row }, create: { ...row, value: JSON.stringify(value) }, update: { value: JSON.stringify(value) },
    });
  };

  it('is not added when usage reports are switched off at the same moment', async () => {
    const sub = await user('third', 'ADMIN', otherOrg);
    await settings.set(otherOrg, { enabled: true, names: false });
    const added = await whileLocked(`usage-analytics-connector:${otherOrg}`, async () => {
      const adding = connectors.ensure({ sub, organizationId: otherOrg }).then(() => 'added', (e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 200));
      await store(otherOrg, { enabled: false, names: false });
      return adding;
    });
    await settings.set(otherOrg, { enabled: false, names: false });
    if (added) expect(added.result).toMatch(/switched off/);
    expect(await connectors.find(otherOrg)).toBeNull();
  });

  it('two administrators switching at the same moment: the second one sees what the first one stored', async () => {
    const off = await whileLocked(`usage-analytics-connector:${otherOrg}`, async () => {
      const switching = settings.set(otherOrg, { enabled: false, names: false });
      await new Promise((r) => setTimeout(r, 200));
      await store(otherOrg, { enabled: true, names: false });
      return switching;
    });
    // Read before the lock, this was "off" already: no security event for it.
    if (off) expect(off.result).toMatchObject({ before: { enabled: true }, after: { enabled: false }, changed: true });
    expect(await settings.get(otherOrg)).toEqual({ enabled: false, names: false, split: 'role', splits: [] });
  });

  it('off by the default of the server is an "off" like any other: hidden, refused, and one click brings it back', async () => {
    const key = { organizationId_key: { organizationId: org, key: 'usage_analytics' } };
    const active = async () => (await prisma.connector.findUniqueOrThrow({ where: { id: usageConnector } })).isActive;
    const { value } = await prisma.orgSettings.findUniqueOrThrow({ where: key });
    await prisma.orgSettings.delete({ where: key });
    try {
      await connectors.onApplicationBootstrap();
      expect(await active()).toBe(true);
      process.env.USAGE_REPORTS_DEFAULT = 'off';
      await connectors.onApplicationBootstrap();
      expect(await active()).toBe(false);
      expect(mcpServer.reloadConnectorTools).toHaveBeenLastCalledWith(usageConnector);
      await expect(call('admin', 'usage_overview')).rejects.toThrow(/switched off/);
      await expect(connectors.ensure({ sub: users.admin, organizationId: org })).rejects.toThrow(/switched off/);

      const { before, after } = await settings.set(org, { enabled: true, names: false });
      expect(before.enabled).toBe(false);
      await connectors.followSwitch(org, !before.enabled && after.enabled);
      await connectors.onApplicationBootstrap();
      expect(await active()).toBe(true);
      expect((await call('admin', 'usage_overview')).current.calls).toBe(30);
    } finally {
      delete process.env.USAGE_REPORTS_DEFAULT;
      await store(org, JSON.parse(value));
      await prisma.connector.update({ where: { id: usageConnector }, data: { isActive: true } });
    }
  });

  it('on Cloud, the day a workspace was created decides', async () => {
    const older = await prisma.organization.create({ data: { name: `usage-older-${run}`, createdAt: new Date('2026-12-31T22:59:59Z') } });
    const newer = await prisma.organization.create({ data: { name: `usage-newer-${run}`, createdAt: new Date('2026-12-31T23:00:00Z') } });
    const mode = process.env.DEPLOYMENT_MODE;
    process.env.DEPLOYMENT_MODE = 'cloud';
    try {
      expect(await settings.get(older.id)).toEqual({ enabled: false, names: false, split: 'role', splits: [] });
      expect(await settings.get(newer.id)).toEqual({ enabled: true, names: false, split: 'role', splits: [] });
      await expect(connectors.ensure({ sub: users.admin, organizationId: older.id })).rejects.toThrow(/switched off/);
      await settings.set(older.id, { enabled: true, names: false });
      expect((await settings.get(older.id)).enabled).toBe(true);
    } finally {
      if (mode === undefined) delete process.env.DEPLOYMENT_MODE;
      else process.env.DEPLOYMENT_MODE = mode;
      await prisma.organization.deleteMany({ where: { id: { in: [older.id, newer.id] } } });
    }
  });

  describe('reports', () => {
    it('overview counts November only, in this workspace only', async () => {
      const r = await call('admin', 'usage_overview');
      expect(r.current).toMatchObject({
        calls: 30, errors: 5, active_users: 3, active_members: 2, calls_without_user: 6, calls_per_active_user: 8,
      });
      expect(r.previous).toMatchObject({ period: { from: '2026-10-02', to: '2026-10-31' }, calls: 100, active_users: 1 });
      expect(r).toMatchObject({ set_up_users_today: 9, active_share_percent: 22.2, change: { calls_percent: -70, active_users: 2 } });
      expect(r.calls_stored_since).toBe('2026-10-31');
      expect(r.incomplete_note).toMatch(/2026-10-31/);
    });

    it('by connector and by tool, optionally for one connector', async () => {
      const r = await call('admin', 'usage_by_connector');
      expect(r.rows).toEqual([
        expect.objectContaining({ connector: 'CRM', calls: 17, errors: 5, active_users: 2 }),
        expect.objectContaining({ connector: 'Shop', calls: 13, errors: 0, active_users: 2 }),
      ]);
      expect(r).not.toHaveProperty('incomplete_note');
      const one = await call('admin', 'usage_by_connector', { ...PERIOD, group_by: 'tool', connector: 'crm' });
      expect(one.rows).toEqual([expect.objectContaining({ tool: 'crm_find', calls: 17 })]);
      expect((await call('admin', 'usage_by_connector', { ...PERIOD, limit: 1 })).has_more).toBe(true);
      await expect(call('admin', 'usage_by_connector', { connector: 'nope' })).rejects.toThrow(/No connector "nope"/);
    });

    it('trend fills empty intervals', async () => {
      const day = await call('admin', 'usage_trend');
      expect(day.rows).toHaveLength(30);
      expect(day.rows[0]).toMatchObject({ start: '2026-11-01', calls: 10 });
      expect(day.rows[1]).toMatchObject({ start: '2026-11-02', calls: 0, active_users: 0 });
      expect(day.rows[29]).toMatchObject({ start: '2026-11-30', calls: 5, errors: 5 });
      const week = await call('admin', 'usage_trend', { ...PERIOD, interval: 'week' });
      expect(week.rows.map((r: any) => [r.start, r.calls])).toEqual([
        ['2026-10-26', 10], ['2026-11-02', 0], ['2026-11-09', 15], ['2026-11-16', 0], ['2026-11-23', 0], ['2026-11-30', 5],
      ]);
    });

    it('by person, with roles, inactive members, people who left, and pages', async () => {
      const r = await call('admin', 'usage_by_person', { ...PERIOD, by_connector: true });
      expect(r.total_people).toBe(10);
      expect(r.calls_without_user).toBe(6);
      expect(r.people[0]).toMatchObject({
        name: 'sales1', status: 'active', calls: 18, errors: 5, active_days: 3, last_active_day: '2026-11-30',
        connectors: [expect.objectContaining({ connector: 'CRM', calls: 15 }), expect.objectContaining({ connector: 'Shop', calls: 3 })],
      });
      expect(r.people[0].roles.sort()).toEqual(['Controlling', 'Sales']);
      expect(r.people[1]).toMatchObject({ name: 'Former member', email: null, status: 'former', roles: [], calls: 4 });
      // The account may have another name and address by now: neither is shown.
      expect(JSON.stringify(r)).not.toContain('left');
      expect(r.people.map((p: any) => p.name)).not.toContain('stranger');
      expect((await call('admin', 'usage_by_person', { ...PERIOD, include_inactive: false })).total_people).toBe(3);
      const page = await call('admin', 'usage_by_person', { ...PERIOD, limit: 2, offset: 1 });
      expect(page.people.map((p: any) => p.name)).toEqual(['Former member', 'sales2']);
      expect(page.has_more).toBe(true);
    });

    it('by role counts a person in each of their roles', async () => {
      const r = await call('admin', 'usage_by_role', { ...PERIOD, by_connector: true });
      const row = (role: string) => r.rows.find((x: any) => x.role === role);
      expect(row('Sales')).toMatchObject({ people: 5, active_users: 2, calls: 20, calls_per_active_user: 10 });
      expect(row('Controlling')).toMatchObject({ people: 1, calls: 18 });
      expect(row('(former or deactivated members)')).toMatchObject({ people: 1, calls: 4 });
      expect(row('(administrators without a role)')).toMatchObject({ people: 1, calls: 0 });
      expect(row('Sales').connectors[0]).toEqual({ connector: 'CRM', calls: 17, errors: 5, active_users: 2 });
      expect(r.total).toEqual({ calls: 30, errors: 5 });
    });
  });

  it('bulk days: more than 300 calls by one person on one day', async () => {
    const december = { from: '2026-12-01', to: '2026-12-02' };
    const r = await call('admin', 'usage_overview', december);
    expect(r.current.bulk_use).toEqual({ people: 1, days: 1, calls: 1000, share_of_calls_percent: 100 });
    expect((await call('admin', 'usage_by_person', december)).people[0]).toMatchObject({ name: 'sales2', bulk_days: 1, bulk_calls: 1000 });
    expect((await call('admin', 'usage_overview')).current.bulk_use).toMatchObject({ people: 0, calls: 0 });
  });

  it('waits for a report another process computes for the workspace', async () => {
    const waited = await whileLocked(`usage-analytics:${org}`, () => call('admin', 'usage_by_connector').then(() => Date.now()));
    if (waited) expect(waited.result).toBeGreaterThanOrEqual(waited.releasedAt);
  });

  describe('trend of one person', () => {
    it('by e-mail address or name, also with a connector', async () => {
      const r = await call('admin', 'usage_trend', { ...PERIOD, person: `SALES1-${run}@example.invalid` });
      expect(r.person).toEqual({ name: 'sales1', email: `sales1-${run}@example.invalid` });
      expect(r.rows).toHaveLength(30);
      expect(r.rows[0]).toEqual({ start: '2026-11-01', calls: 10, errors: 0, error_rate_percent: 0 });
      expect(r.rows.reduce((n: number, x: any) => n + x.calls, 0)).toBe(18);
      const crm = await call('admin', 'usage_trend', { ...PERIOD, person: 'sales1', connector: 'CRM', interval: 'month' });
      expect(crm.rows).toEqual([expect.objectContaining({ calls: 15, errors: 5 })]);
    });

    it('never answers for the whole workspace, or for someone of another one', async () => {
      for (const person of ['nobody', 'left', `left-${run}@example.invalid`, 'Former member', 'stranger', `stranger-${run}@example.invalid`, '%', ' ', 5, ['sales1']]) {
        await expect(call('admin', 'usage_trend', { ...PERIOD, person })).rejects.toThrow(/Nobody with this|must be an e-mail/);
      }
    });

    it('is refused to someone who may not use usage_by_person', async () => {
      await setTools(roleIds.Report, [usageTools.get('usage_trend')!]);
      expect((await call('reporter', 'usage_trend')).rows).toHaveLength(30);
      await expect(call('reporter', 'usage_trend', { ...PERIOD, person: 'sales1' })).rejects.toThrow(/only for people who may use usage_by_person/);
      await setTools(roleIds.Report, []);
    });
  });

  describe('switches', () => {
    afterEach(() => settings.set(org, { enabled: true, names: true }));

    it('names off: no answer to anybody identifies a person', async () => {
      await settings.set(org, { enabled: true, names: false });
      const answers = [
        await call('admin', 'usage_overview'),
        await call('admin', 'usage_by_connector', { ...PERIOD, group_by: 'tool' }),
        await call('admin', 'usage_by_role', { ...PERIOD, by_connector: true }),
        await call('admin', 'usage_trend'),
        await call('admin', 'usage_by_person', { ...PERIOD, by_connector: true, include_inactive: true }),
      ];
      const text = JSON.stringify(answers);
      expect(text).not.toMatch(/example\.invalid|sales\d|reporter|manager|"left"|Former/);
      for (const id of Object.values(users)) expect(text).not.toContain(id);
      // Sales has 5 people, but only 2 of them were active: it is not shown alone.
      expect(answers[2].rows).toEqual([expect.objectContaining({ role: '(small roles, together)', active_users: 3, calls: 24 })]);
      expect(answers[2].rows[0]).not.toHaveProperty('connectors');
      expect(answers[4]).toMatchObject({ names_switched_off: true, total_people: 3, calls_without_user: 6 });
      expect(answers[4].people[0]).toEqual({
        person: 'Person 1', calls: 18, errors: 5, error_rate_percent: 27.8, active_days: 3, bulk_days: 0, bulk_calls: 0,
      });
      expect((await call('admin', 'usage_by_person', { ...PERIOD, limit: 1, offset: 1 })).people).toEqual([
        expect.objectContaining({ person: 'Person 2', calls: 4 }),
      ]);
      // With free days, "Person N" could be followed from one day to the next.
      for (const p of [{ from: '2026-11-01', to: '2026-11-04' }, { from: '2026-11-02' }, { to: '2026-11-29' }]) {
        await expect(call('admin', 'usage_by_person', p)).rejects.toThrow(/usage_by_person covers complete calendar months only/);
      }
      expect(answers[4].note).toMatch(/not anonymous/);
      // The same refusal for someone who exists and someone who does not.
      for (const person of ['sales1', 'nobody']) {
        await expect(call('admin', 'usage_trend', { ...PERIOD, person })).rejects.toThrow(/names are switched off/);
      }
    });

    it('names off: an e-mail address in the name of a connector, tool or role is hidden, the rest is not', async () => {
      await settings.set(org, { enabled: true, names: false });
      const mail = `jane.doe-${run}@example.invalid`;
      const where = { organizationId: org, name: 'CRM' };
      const crm = await prisma.connector.findFirstOrThrow({ where });
      await prisma.connector.update({ where: { id: crm.id }, data: { name: `CRM Jane <${mail}>` } });
      try {
        const r = await call('admin', 'usage_by_connector');
        expect(r.rows.map((x: any) => x.connector)).toEqual(['CRM Jane (e-mail address)', 'Shop']);
        await settings.set(org, { enabled: true, names: true });
        expect((await call('admin', 'usage_by_connector')).rows[0].connector).toBe(`CRM Jane <${mail}>`);
      } finally {
        await prisma.connector.update({ where: { id: crm.id }, data: { name: 'CRM' } });
      }
    });

    it('off: no tool answers, and the connector is hidden until it is on again', async () => {
      await settings.set(org, { enabled: false, names: true });
      for (const method of usageTools.keys()) {
        await expect(call('admin', method as UsageAnalyticsMethod)).rejects.toThrow(/switched off/);
      }
      await connectors.followSwitch(org, false);
      expect(await connectors.find(org)).toMatchObject({ isActive: false });
      expect(mcpServer.reloadConnectorTools).toHaveBeenLastCalledWith(usageConnector);
      await settings.set(org, { enabled: true, names: true });
      await connectors.followSwitch(org, true);
      expect(await connectors.find(org)).toMatchObject({ isActive: true });
    });

    it('belong to one workspace', async () => {
      expect(await settings.get(otherOrg)).toEqual({ enabled: false, names: false, split: 'role', splits: [] });
    });
  });

  describe('report page', () => {
    afterEach(() => settings.set(org, { enabled: true, names: true }));
    const flat = (rows: ReportRow[]) =>
      rows.map((r) => [r.day, r.person === undefined ? undefined : (r.person?.name ?? null), r.connector?.name, r.calls, r.errors]);

    it('shows the numbers of the tools', async () => {
      const r = await page.report(org, PERIOD);
      const overview = await call('admin', 'usage_overview');
      expect(r.totals).toEqual({ calls: 30, errors: 5, activeUsers: 3 });
      expect(r.totals.calls).toBe(overview.current.calls);
      const trend = await call('admin', 'usage_trend');
      expect(r.daily.map((d) => [d.day, d.calls, d.errors, d.activeUsers])).toEqual(
        trend.rows.map((d: any) => [d.start, d.calls, d.errors, d.active_users]),
      );
      expect(r).toMatchObject({ view: 'person', names: true, totalRows: 4, callsStoredSince: '2026-10-31' });
      expect(r.rows).toEqual([
        { person: { id: users.sales1, name: 'sales1', email: `sales1-${run}@example.invalid` }, group: null, calls: 18, errors: 5, activeDays: 3 },
        { person: null, group: null, calls: 6, errors: 0, activeDays: 1 },
        expect.objectContaining({ person: expect.objectContaining({ name: 'Former member', email: '' }), calls: 4 }),
        expect.objectContaining({ person: expect.objectContaining({ name: 'sales2' }), calls: 2 }),
      ]);
      expect((await page.report(org, { ...PERIOD, view: 'connector' })).rows).toEqual([
        { connector: { id: crmId, name: 'CRM' }, calls: 17, errors: 5, activeUsers: 2 },
        { connector: { id: shopId, name: 'Shop' }, calls: 13, errors: 0, activeUsers: 2 },
      ]);
    });

    it('in detail: a row per day, person and connector, newest day first', async () => {
      const r = await page.report(org, { ...PERIOD, view: 'detail' });
      expect(flat(r.rows)).toEqual([
        ['2026-11-30', 'sales1', 'CRM', 5, 5],
        ['2026-11-12', null, 'Shop', 6, 0],
        ['2026-11-11', 'Former member', 'Shop', 4, 0],
        ['2026-11-10', 'sales1', 'Shop', 3, 0],
        ['2026-11-10', 'sales2', 'CRM', 2, 0],
        ['2026-11-01', 'sales1', 'CRM', 10, 0],
      ]);
      const second = await page.report(org, { ...PERIOD, view: 'detail', limit: 2, offset: 2 });
      expect(second.rows).toEqual(r.rows.slice(2, 4));
      expect(second.totalRows).toBe(6);
      expect(await page.report(org, { ...PERIOD, view: 'detail', offset: 50 })).toMatchObject({ rows: [], totalRows: 6 });
    });

    it('filters apply to totals, days and rows', async () => {
      const r = await page.report(org, { ...PERIOD, view: 'detail', people: [users.sales1, users.sales2], connectors: [crmId] });
      expect(r.totals).toEqual({ calls: 17, errors: 5, activeUsers: 2 });
      expect(r.daily.reduce((n, d) => n + d.calls, 0)).toBe(17);
      expect(r.rows.reduce((n, d) => n + d.calls, 0)).toBe(17);
      expect((await page.report(org, { from: '2025-02-01', to: '2025-02-02' })).totals).toEqual({ calls: 0, errors: 0, activeUsers: 0 });
    });

    it('never leaves the workspace, whatever the filter', async () => {
      const r = await page.report(org, { ...PERIOD, view: 'detail', people: [users.stranger] });
      expect(r).toMatchObject({ totals: { calls: 0 }, rows: [], totalRows: 0 });
      expect((await page.report(org, { ...PERIOD, view: 'connector', connectors: [foreignId] })).rows).toEqual([]);
      const options = await page.options(org, PERIOD);
      expect(options.connectors.map((c) => c.name)).toEqual(['CRM', 'Shop', 'Usage Analytics']);
      expect(options.people.map((p) => p.name)).toContain('sales1');
      expect(JSON.stringify(options.people)).not.toMatch(/left|Former/);
      expect(options.people.map((p) => p.name)).not.toContain('stranger');
    });

    it('exports every row of the view', async () => {
      const { csv, fileName, log } = await page.export(org, { ...PERIOD, view: 'detail', separator: 'semicolon' });
      expect(fileName).toBe('usage-report-detail-2026-11-01-to-2026-11-30.csv');
      expect(csv.split('\r\n').slice(0, 3)).toEqual([
        '\uFEFFday;name;email;connector;calls;errors',
        `2026-11-30;sales1;sales1-${run}@example.invalid;CRM;5;5`,
        '2026-11-12;(without a user);;Shop;6;0',
      ]);
      expect(log).toEqual({ from: '2026-11-01', to: '2026-11-30', view: 'detail', names: true, rows: 6 });
    });

    it('names off: neither page, filters nor file identify a person', async () => {
      await settings.set(org, { enabled: true, names: false });
      const answers = [
        await page.options(org, PERIOD),
        await page.report(org, { ...PERIOD, view: 'person' }),
        await page.report(org, { ...PERIOD, view: 'connector', connectors: [crmId] }),
        await page.report(org, { ...PERIOD, view: 'detail' }),
        await page.export(org, { ...PERIOD, view: 'person' }),
        await page.export(org, { ...PERIOD, view: 'detail' }),
      ];
      const text = JSON.stringify(answers);
      expect(text).not.toMatch(/example\.invalid|sales\d|reporter|manager|"left"|Former/);
      for (const id of Object.values(users)) expect(text).not.toContain(id);
      expect((answers[1] as { rows: ReportRow[] }).rows.map((r) => r.person?.name ?? null)).toEqual(['Person 1', 'Person 2', 'Person 3', null]);
      // The same person has the same number in the tool, also on a later page.
      const { people } = await call('admin', 'usage_by_person');
      const figuresOf = (rows: ReportRow[]) => rows.filter((r) => r.person).map((r) => [r.person!.name, r.calls, r.errors, r.activeDays]);
      const ofTool = people.map((p: any) => [p.person, p.calls, p.errors, p.active_days]);
      expect(figuresOf((answers[1] as { rows: ReportRow[] }).rows)).toEqual(ofTool);
      const second = await page.report(org, { ...PERIOD, limit: 2, offset: 2 });
      expect(second.totalRows).toBe(4);
      expect(figuresOf(second.rows)).toEqual(ofTool.slice(2));
      expect((answers[3] as { rows: ReportRow[] }).rows[0]).toEqual({
        day: '2026-11-30', connector: { id: crmId, name: 'CRM' }, calls: 5, errors: 5,
      });
      // With free days, a row could be followed from one day to the next.
      const days = { from: '2026-11-01', to: '2026-11-04' };
      await expect(page.report(org, days)).rejects.toThrow(/list of people covers complete calendar months only/);
      await expect(page.export(org, { ...days, view: 'person' })).rejects.toThrow(/complete calendar months only/);
      expect((await page.report(org, { ...days, view: 'connector' })).totals.calls).toBe(10);
      await expect(page.report(org, { ...PERIOD, people: [users.sales1] })).rejects.toThrow(/cannot be limited to people/);
      await expect(page.export(org, { ...PERIOD, view: 'person', connectors: [crmId] })).rejects.toThrow(/cannot be limited to connectors/);
    });

    it('names off: how many people use several connectors together is not shown', async () => {
      const both = { ...PERIOD, view: 'connector' as const, connectors: [crmId, shopId] };
      const users = (r: { totals: { activeUsers: number | null }; daily: Array<{ activeUsers: number | null }> }) =>
        [...new Set([r.totals, ...r.daily].map((x) => x.activeUsers))];
      expect((await page.report(org, both)).totals.activeUsers).toBe(3);
      await settings.set(org, { enabled: true, names: false });
      for (const connectors of [[crmId, shopId], [crmId, 'no-such-id'], [crmId, crmId]]) {
        for (const view of ['connector', 'detail'] as const) {
          expect(users(await page.report(org, { ...both, view, connectors }))).toEqual([null]);
        }
      }
      const r = await page.report(org, both);
      expect(r.totals).toMatchObject({ calls: 30, errors: 5 });
      expect((await page.report(org, { ...both, connectors: [crmId] })).totals.activeUsers).toBe(2);
      expect((await page.report(org, { ...both, connectors: [] })).totals.activeUsers).toBe(3);
    });

    it('off: nothing answers', async () => {
      await settings.set(org, { enabled: false, names: false });
      for (const read of [page.options(org, PERIOD), page.report(org, PERIOD), page.export(org, PERIOD)]) {
        await expect(read).rejects.toMatchObject({ status: 409 });
      }
    });
  });

  describe('groups', () => {
    let groups: UsageGroupsService;
    const ids: Record<string, string> = {};
    const team: string[] = [];
    const month = new Date().toISOString().slice(0, 7);
    const start = (userId: string, group: string | null, startMonth: string) =>
      prisma.memberGroupAssignment.create({ data: { organizationId: org, userId, startMonth, groupId: group === null ? null : ids[group] } });
    const rowsOf = (userId: string) =>
      prisma.memberGroupAssignment.findMany({ where: { organizationId: org, userId }, orderBy: { startMonth: 'asc' }, select: { startMonth: true, groupId: true } });
    const add = (userId: string, day: string, calls: number, connectorId = crmId) =>
      prisma.mcpTool.findFirstOrThrow({ where: { connectorId } }).then((t) =>
        prisma.toolInvocation.create({
          data: { toolId: t.id, connectorId, organizationId: org, userId, status: 'SUCCESS', input: {}, repeatCount: calls, createdAt: new Date(`${day}T12:00:00Z`) },
        }),
      );
    const JULY = { from: '2026-07-01', to: '2026-07-31' };
    const AUGUST = { from: '2026-08-01', to: '2026-08-31' };
    const by = (r: any, group: string) => r.rows.find((x: any) => x.group === group);

    beforeAll(async () => {
      groups = new UsageGroupsService(prisma as never);
      for (const name of ['North', 'South']) ids[name] = (await groups.create(org, name)).id;
      // Six people in North and five in South in July; the sixth of North is in South from August on.
      for (let n = 1; n <= 11; n++) team.push(await user(`team${n}`, 'VIEWER'));
      await prisma.organizationMember.updateMany({ where: { organizationId: org }, data: { joinedAt: new Date('2026-01-01T00:00:00Z') } });
      for (const [i, id] of team.entries()) await start(id, i < 6 ? 'North' : 'South', '2000-01');
      await start(team[5], 'South', '2026-08');
      for (const [i, id] of team.entries()) {
        await add(id, '2026-07-10', 10 + i);
        await add(id, '2026-07-11', 1);
        await add(id, '2026-08-10', 20 + i);
      }
      await add(team[0], '2026-07-12', 100, shopId);
      await setTools(roleIds.Report, ['usage_overview', 'usage_by_role', 'usage_by_group'].map((t) => usageTools.get(t)!));
    });
    afterAll(async () => {
      await prisma.toolInvocation.deleteMany({ where: { organizationId: org, userId: { in: team } } });
      await prisma.user.deleteMany({ where: { id: { in: team } } });
      await prisma.memberGroup.deleteMany({ where: { organizationId: org } });
      await setTools(roleIds.Report, [usageTools.get('usage_overview')!, usageTools.get('usage_by_role')!]);
    });
    /** As if an administrator had chosen this in those months. */
    const chosen = async (splits: UsageSplitChange[] | string, names = true) => {
      await settings.set(org, { enabled: true, names });
      const key = 'usage_analytics_splits';
      const value = typeof splits === 'string' ? splits : JSON.stringify(splits);
      await prisma.orgSettings.upsert({ where: { organizationId_key: { organizationId: org, key } }, create: { organizationId: org, key, value }, update: { value } });
    };
    afterEach(() => chosen([]));

    it('count a person in the group they had in each month', async () => {
      const july = await call('admin', 'usage_by_group', { ...JULY, by_connector: true });
      expect(by(july, 'North')).toMatchObject({ people: 6, active_users: 6, calls: 10 + 11 + 12 + 13 + 14 + 15 + 6 + 100, average_active_days: 2.2 });
      expect(by(july, 'North').connectors.map((c: any) => [c.connector, c.active_users])).toEqual([['Shop', 1], ['CRM', 6]]);
      expect(by(july, 'South')).toMatchObject({ people: 5, active_users: 5, calls: 16 + 17 + 18 + 19 + 20 + 5 });
      const august = await call('admin', 'usage_by_group', AUGUST);
      expect(by(august, 'North')).toMatchObject({ people: 5, active_users: 5, calls: 110 });
      expect(by(august, 'South')).toMatchObject({ people: 6, active_users: 6 });
      const both = await call('admin', 'usage_by_group', { from: '2026-07-01', to: '2026-08-31' });
      // The one who moved is in both, their calls are not.
      expect([by(both, 'North').people, by(both, 'South').people]).toEqual([6, 6]);
      expect(both.rows.reduce((n: number, x: any) => n + x.calls, 0)).toBe(both.total.calls);
      expect(by(both, 'North').calls).toBe(by(july, 'North').calls + by(august, 'North').calls);
      // Everybody else has no group.
      expect(by(july, '(no group)')).toMatchObject({ active_users: 0, calls: 0 });
      expect((await call('admin', 'usage_by_person', { ...JULY, limit: 500 })).people.find((p: any) => p.name === 'team6').group).toBe('North');
      expect((await call('admin', 'usage_by_person', AUGUST)).people.find((p: any) => p.name === 'team6').group).toBe('South');
      expect((await call('admin', 'usage_by_person', AUGUST)).people.find((p: any) => p.name === 'sales1').group).toBeNull();
    });

    it('an old report stays the same when somebody leaves, or a group is deleted, brought back or renamed', async () => {
      const before = await call('admin', 'usage_by_group', JULY);
      const member = { userId_organizationId: { userId: team[1], organizationId: org } };
      await prisma.organizationMember.update({ where: member, data: { deactivatedAt: new Date() } });
      expect(await call('admin', 'usage_by_group', JULY)).toEqual(before);
      await prisma.organizationMember.update({ where: member, data: { deactivatedAt: null } });

      expect(await groups.remove(org, ids.South)).toEqual({ name: 'South', people: 6 });
      expect(await call('admin', 'usage_by_group', JULY)).toEqual(before);
      expect((await groups.list(org)).groups.map((g) => g.name)).toEqual(['North']);
      await expect(groups.assign(org, { userIds: [team[1]], groupId: ids.South, earlierMonths: false })).rejects.toMatchObject({ status: 404 });
      await expect(groups.rename(org, ids.North, 'south')).rejects.toThrow(/deleted group had this name/);
      // Its people do not come back with it.
      expect((await groups.create(org, 'SOUTH')).id).toBe(ids.South);
      expect((await groups.list(org)).members.filter((m) => m.groupId === ids.South)).toEqual([]);
      await groups.rename(org, ids.South, 'South');
      expect(await call('admin', 'usage_by_group', JULY)).toEqual(before);
      await groups.assign(org, { userIds: team.slice(5), groupId: ids.South, earlierMonths: false });
      expect(await rowsOf(team[6])).toEqual([{ startMonth: '2000-01', groupId: ids.South }]);
    });

    it('a month that is over keeps its split, whatever an administrator chooses later', async () => {
      const refused = /reports 2026-07 by role, not by group\. .* Use usage_by_role for that month/;
      await expect(call('reporter', 'usage_by_group', JULY)).rejects.toThrow(refused);
      await expect(call('reporter', 'usage_by_role', JULY)).resolves.toBeDefined();
      for (const names of [true, false]) {
        await settings.set(org, { enabled: true, names, split: 'group' });
        await expect(call('reporter', 'usage_by_group', JULY)).rejects.toThrow(refused);
        await expect(call('reporter', 'usage_by_group', JULY)).rejects.toThrow(`It reports by group from ${month} on, and a month can be reported once it is over.`);
        await expect(call('reporter', 'usage_by_role', JULY)).resolves.toBeDefined();
      }
      // The last complete month is the default period.
      await expect(call('admin', 'usage_by_group', {})).rejects.toThrow(/by role, not by group/);
      await expect(page.report(org, { ...JULY, view: 'group' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/reports 2026-07 by role, not by group/) });

      await chosen([{ from: '2026-08', split: 'group' }], false);
      for (const reads of ['usage_by_role', 'usage_by_group'] as const) {
        await expect(call('admin', reads, { from: '2026-07-01', to: '2026-08-31' })).rejects.toThrow(/Without figures per person, this workspace reports/);
      }
      await expect(call('admin', 'usage_by_role', JULY)).resolves.toBeDefined();
      await expect(call('admin', 'usage_by_role', AUGUST)).rejects.toThrow(/reports 2026-08 by group, not by role\. .* Use usage_by_group for that month/);
      await expect(call('admin', 'usage_by_group', AUGUST)).resolves.toBeDefined();
      expect(await page.report(org, { ...AUGUST, view: 'group' })).toMatchObject({ split: 'group', splits: [{ from: '2026-08', split: 'group' }] });
    });

    it('a damaged history of the choice gives neither report without figures per person, and both with them', async () => {
      await chosen('[{"from":"2026-07","split":"grou"}]');
      for (const reads of ['usage_by_role', 'usage_by_group'] as const) {
        await expect(call('reporter', reads, JULY)).rejects.toThrow(/no report on 2026-07 by role or by group: the choice of that month could not be read/);
        await expect(call('admin', reads, JULY)).resolves.toBeDefined();
      }
      await settings.set(org, { enabled: true, names: false });
      await expect(page.report(org, { ...JULY, view: 'group' })).rejects.toMatchObject({ status: 400 });
      await expect(page.report(org, { ...JULY, view: 'connector' })).resolves.toMatchObject({ split: null });
    });

    it('give one split to whoever gets no figures per person, and record nothing about a small group', async () => {
      await chosen([{ from: '2026-07', split: 'group' }]);
      await expect(call('reporter', 'usage_by_role', JULY)).rejects.toThrow(/by group, not by role/);
      // Somebody who sees people gets both.
      await expect(call('admin', 'usage_by_role', JULY)).resolves.toBeDefined();

      const july = await call('reporter', 'usage_by_group', { ...JULY, by_connector: true });
      // Nobody without a group was active: together with the next smallest one, South.
      expect(july.rows.map((r: any) => r.group)).toEqual(['North', '(small groups, together)']);
      // The connector only one of them used is not named.
      expect(by(july, 'North')).toMatchObject({ people: 6, active_users: 6, calls: 181, connectors: [{ connector: 'CRM', share_of_calls_percent_about: 45 }] });
      expect(july.rows[1]).toMatchObject({ active_users: 5 });
      expect(july.rows[1]).not.toHaveProperty('connectors');
      expect(JSON.stringify(july)).not.toMatch(/Shop|team\d|example\.invalid/);
      expect(july.rows.reduce((n: number, x: any) => n + x.calls, 0)).toBe(july.total.calls);
      await expect(call('reporter', 'usage_by_group', { from: '2026-07-02', to: '2026-07-31' })).rejects.toThrow(/complete calendar months only/);

      // The same for administrators while names are off, in the tools and on the page.
      await settings.set(org, { enabled: true, names: false });
      expect((await settings.get(org)).splits).toEqual([{ from: '2026-07', split: 'group' }]);
      expect((await call('admin', 'usage_by_group', JULY)).rows).toEqual((await call('reporter', 'usage_by_group', JULY)).rows);
      await expect(call('admin', 'usage_by_role', JULY)).rejects.toThrow(/by group, not by role/);
      const file = await page.report(org, { ...JULY, view: 'group' });
      expect(file.rows.map((r: ReportRow) => [r.group!.name, r.calls])).toEqual((await call('admin', 'usage_by_group', JULY)).rows.map((r: any) => [r.group, r.calls]));
      expect(file.rows.map((r: ReportRow) => r.group!.id)).toContain(null);
      await expect(page.report(org, { from: '2026-07-02', to: '2026-07-31', view: 'group' })).rejects.toMatchObject({ status: 400 });
      await expect(page.report(org, { ...JULY, view: 'group', connectors: [crmId] })).rejects.toMatchObject({ status: 400 });
      await expect(page.report(org, { ...JULY, view: 'connector', groups: [ids.South] })).rejects.toMatchObject({ status: 400 });
      expect((await page.export(org, { ...JULY, view: 'person' })).csv.split('\r\n')[0]).toBe('\uFEFFperson,calls,errors,active_days');
      await chosen([], false);
      await expect(page.export(org, { ...JULY, view: 'group' })).rejects.toThrow(/2026-07 by role, not by group/);
    });

    it('filter and export the report page', async () => {
      const south = await page.report(org, { ...AUGUST, view: 'person', groups: [ids.South] });
      expect(south.rows.map((r: ReportRow) => r.person!.name).sort()).toEqual(['team10', 'team11', 'team6', 'team7', 'team8', 'team9']);
      expect(south.rows.every((r: ReportRow) => r.group!.name === 'South')).toBe(true);
      expect(south.totals).toMatchObject({ activeUsers: 6, calls: 25 + 26 + 27 + 28 + 29 + 30 });
      expect(south.daily.reduce((n, d) => n + d.calls, 0)).toBe(south.totals.calls);
      expect((await page.report(org, { ...JULY, view: 'connector', groups: [ids.South] })).totals.activeUsers).toBe(5);
      // Without a group: known users only, not the calls made without a user.
      const none = await page.report(org, { ...PERIOD, view: 'person', groups: ['none'] });
      expect(none.totals.calls).toBe(24);
      expect((await page.report(org, { ...PERIOD, view: 'person', groups: ['none', ids.North, ids.South] })).totals.calls).toBe(24);
      expect((await page.report(org, { ...PERIOD, view: 'group' })).rows).toEqual([
        { group: { id: 'none', name: '(no group)' }, people: expect.any(Number), activeUsers: 3, activeDays: 5, calls: 24, errors: 5 },
        expect.objectContaining({ calls: 0 }),
        expect.objectContaining({ calls: 0 }),
        { group: { id: 'no-user', name: '(without a user)' }, people: 0, activeUsers: 0, activeDays: 0, calls: 6, errors: 0 },
      ]);
      expect((await page.report(org, { ...JULY, view: 'group', groups: [ids.North] })).rows).toHaveLength(1);
      expect((await page.report(org, { ...JULY, view: 'person', groups: ['someone-elses'] })).rows).toEqual([]);

      const { csv } = await page.export(org, { ...AUGUST, view: 'group' });
      expect(csv.split('\r\n').slice(0, 3)).toEqual(['\uFEFFgroup,people,active_users,calls,errors,active_days', 'South,6,6,165,0,6', 'North,5,5,110,0,5']);
      const people = await page.export(org, { ...AUGUST, view: 'person', groups: [ids.South] });
      expect(people.csv).toContain(`team6,team6-${run}@example.invalid,South,25,0,1`);
      expect(await page.options(org, AUGUST)).toMatchObject({ split: 'role', groups: [{ id: ids.North, name: 'North' }, { id: ids.South, name: 'South' }] });
    });

    it('a change counts from the current month, and going back within the month leaves no trace', async () => {
      const id = team[2];
      expect(await groups.assign(org, { userIds: [id, id], groupId: ids.South, earlierMonths: false })).toEqual({ people: 1 });
      expect(await rowsOf(id)).toEqual([{ startMonth: '2000-01', groupId: ids.North }, { startMonth: month, groupId: ids.South }]);
      expect(await groups.assign(org, { userIds: [id], groupId: ids.South, earlierMonths: false })).toEqual({ people: 0 });
      await groups.assign(org, { userIds: [id], groupId: null, earlierMonths: false });
      expect((await rowsOf(id))[1]).toEqual({ startMonth: month, groupId: null });
      await groups.assign(org, { userIds: [id], groupId: ids.North, earlierMonths: false });
      expect(await rowsOf(id)).toEqual([{ startMonth: '2000-01', groupId: ids.North }]);
    });

    it('earlier months change only while names are on', async () => {
      const id = team[5];
      const history = await rowsOf(id);
      await settings.set(org, { enabled: true, names: false });
      for (const change of [
        () => groups.assign(org, { userIds: [id], groupId: ids.North, earlierMonths: true }),
        () => groups.import(org, { csv: `team6-${run}@example.invalid,North`, apply: true, earlierMonths: true }),
        () => groups.import(org, { csv: `team6-${run}@example.invalid,North`, apply: false, earlierMonths: true }),
      ]) await expect(change()).rejects.toMatchObject({ status: 409 });
      expect(await rowsOf(id)).toEqual(history);
      await settings.set(org, { enabled: true, names: true });
      // In the group already, but not in every month.
      expect(await groups.assign(org, { userIds: [id], groupId: ids.South, earlierMonths: true })).toEqual({ people: 1 });
      expect(await rowsOf(id)).toEqual([{ startMonth: '2000-01', groupId: ids.South }]);
      expect(await groups.assign(org, { userIds: [id], groupId: null, earlierMonths: true })).toEqual({ people: 1 });
      expect(await rowsOf(id)).toEqual([]);
      for (const h of history) await prisma.memberGroupAssignment.create({ data: { organizationId: org, userId: id, ...h } });
    });

    it('import: a preview changes nothing, unknown addresses are skipped, everybody else stays', async () => {
      const mail = (n: number) => `team${n}-${run}@example.invalid`;
      const csv = `email;group\n${mail(1).toUpperCase()};West\n${mail(2)};north\n${mail(3)};\nstranger-${run}@example.invalid;North\nnobody@example.invalid;East`;
      const expected = {
        header: 'email, group',
        newGroups: ['West'],
        changes: [{ email: mail(1), from: 'North', to: 'West' }, { email: mail(3), from: 'North', to: null }],
        unchanged: 1,
        unknown: [`stranger-${run}@example.invalid`, 'nobody@example.invalid'],
      };
      const all = () => prisma.memberGroupAssignment.findMany({ where: { organizationId: org }, orderBy: [{ userId: 'asc' }, { startMonth: 'asc' }] });
      const before = await all();
      expect(await groups.import(org, { csv, apply: false, earlierMonths: false })).toEqual({ applied: false, ...expected });
      expect(await all()).toEqual(before);
      expect((await groups.list(org)).groups).toHaveLength(2);
      expect(await groups.import(org, { csv, apply: true, earlierMonths: false })).toEqual({ applied: true, ...expected });
      const west = (await groups.list(org)).groups.find((g) => g.name === 'West')!;
      expect(await rowsOf(team[0])).toEqual([{ startMonth: '2000-01', groupId: ids.North }, { startMonth: month, groupId: west.id }]);
      expect((await all()).length).toBe(before.length + 2);
      expect(await prisma.memberGroupAssignment.count({ where: { userId: users.stranger } })).toBe(0);
      expect(await groups.import(org, { csv, apply: true, earlierMonths: false })).toMatchObject({ newGroups: [], changes: [], unchanged: 3 });
      // Only in this month: nothing old shows the group, so it goes entirely.
      await groups.assign(org, { userIds: [team[0], team[2]], groupId: ids.North, earlierMonths: false });
      await groups.remove(org, west.id);
      expect(await prisma.memberGroup.count({ where: { organizationId: org } })).toBe(2);
      expect(await all()).toEqual(before);
    });

    it('belong to one workspace', async () => {
      await settings.set(otherOrg, { enabled: true, names: false });
      const foreign = await groups.create(otherOrg, 'North');
      await expect(groups.create(org, ' NORTH ')).rejects.toMatchObject({ status: 409 });
      for (const refused of [
        () => groups.rename(org, foreign.id, 'x'),
        () => groups.remove(org, foreign.id),
        () => groups.assign(org, { userIds: [team[0]], groupId: foreign.id, earlierMonths: false }),
        () => groups.assign(org, { userIds: [team[0], users.stranger], groupId: ids.South, earlierMonths: false }),
      ]) await expect(refused()).rejects.toMatchObject({ status: 404 });
      expect(await groups.list(otherOrg)).toEqual({ groups: [foreign], members: [] });
      expect((await page.report(org, { ...JULY, view: 'person', groups: [foreign.id] })).rows).toEqual([]);
      await groups.remove(otherOrg, foreign.id);
      await settings.set(otherOrg, { enabled: false, names: false });
    });

    it('go with the account', async () => {
      const id = await user('short', 'VIEWER');
      await groups.assign(org, { userIds: [id], groupId: ids.North, earlierMonths: false });
      await prisma.user.delete({ where: { id } });
      expect(await rowsOf(id)).toEqual([]);
    });

    it('two administrators at the same moment: the second one is refused at once', async () => {
      const made = await Promise.allSettled(['East', 'east'].map((n) => groups.create(org, n)));
      expect(made.map((m) => m.status).sort()).toEqual(['fulfilled', 'rejected']);
      const before = await rowsOf(team[3]);
      await prisma.$transaction(async (tx) => {
        await lockUsageAnalytics(tx as never, org);
        // This would wait for the end of this transaction, and time out, if it did not answer at once.
        await expect(groups.assign(org, { userIds: [team[3]], groupId: ids.South, earlierMonths: false })).rejects.toMatchObject({ status: 409 });
      });
      expect(await rowsOf(team[3])).toEqual(before);
    });

    it('while reports are off: rename, correct and remove, but add nothing', async () => {
      await settings.set(org, { enabled: false, names: false });
      const newcomer = await user('newcomer', 'VIEWER');
      const [inNorth] = team;
      const history = await rowsOf(inNorth);
      for (const adding of [
        () => groups.create(org, 'Added'),
        () => groups.assign(org, { userIds: [newcomer], groupId: ids.South, earlierMonths: false }),
        () => groups.assign(org, { userIds: [inNorth, newcomer], groupId: ids.South, earlierMonths: false }),
        () => groups.assign(org, { userIds: [inNorth], groupId: ids.South, earlierMonths: true }),
        () => groups.import(org, { csv: `team1-${run}@example.invalid,South`, apply: false, earlierMonths: false }),
        () => groups.import(org, { csv: `team1-${run}@example.invalid,South`, apply: true, earlierMonths: false }),
      ]) await expect(adding()).rejects.toMatchObject({ status: 409 });
      expect(await rowsOf(inNorth)).toEqual(history);
      expect(await groups.assign(org, { userIds: [inNorth], groupId: ids.South, earlierMonths: false })).toEqual({ people: 1 });
      expect(await groups.assign(org, { userIds: [inNorth], groupId: null, earlierMonths: false })).toEqual({ people: 1 });
      // Taken out: from now on they are somebody to add.
      await expect(groups.assign(org, { userIds: [inNorth], groupId: ids.North, earlierMonths: false })).rejects.toMatchObject({ status: 409 });
      await groups.rename(org, ids.North, 'North 2');
      await groups.rename(org, ids.North, 'North');
      const east = (await groups.list(org)).groups.find((g) => g.name.toLowerCase() === 'east')!;
      expect(await groups.remove(org, east.id)).toMatchObject({ people: 0 });
      await chosen([]);
      await groups.assign(org, { userIds: [inNorth], groupId: ids.North, earlierMonths: false });
      expect(await rowsOf(inNorth)).toEqual(history);
      await prisma.user.delete({ where: { id: newcomer } });
    });

    it('a connector from an earlier version gets the new tool once, and no role with it', async () => {
      const shipped = await prisma.connector.findUniqueOrThrow({ where: { id: usageConnector } });
      const old = 'Start here. AnythingMCP does not know departments: to report by department, take usage_by_person and group the people with the org chart the user provides. End.';
      const tool = () => prisma.mcpTool.findFirst({ where: { connectorId: usageConnector, name: 'usage_by_group' } });
      await prisma.mcpTool.deleteMany({ where: { connectorId: usageConnector, name: 'usage_by_group' } });
      await prisma.connector.update({ where: { id: usageConnector }, data: { config: { usageAnalytics: true }, instructions: old } });
      // Another connector has a tool of this name: a second one would be ambiguous.
      const taken = await prisma.mcpTool.create({ data: { connectorId: crmId, name: 'usage_by_group', description: 'x', parameters: {}, endpointMapping: {} } });
      await connectors.onApplicationBootstrap();
      expect(await tool()).toBeNull();
      await prisma.mcpTool.delete({ where: { id: taken.id } });

      await Promise.all([connectors.onApplicationBootstrap(), connectors.onApplicationBootstrap()]);
      expect(await tool()).toMatchObject({ isEnabled: true, endpointMapping: { method: 'usage_by_group', path: '' } });
      expect(await prisma.toolRoleAccess.count({ where: { toolId: (await tool())!.id } })).toBe(0);
      const upgraded = await prisma.connector.findUniqueOrThrow({ where: { id: usageConnector } });
      expect(upgraded.config).toEqual(shipped.config);
      expect(upgraded.instructions).toMatch(/^Start here\. To report by department, take usage_by_group;.* End\.$/);
      await expect(call('reporter', 'usage_by_group', JULY)).rejects.toThrow();

      // Deleted by an administrator: it stays deleted.
      await prisma.mcpTool.delete({ where: { id: (await tool())!.id } });
      await connectors.onApplicationBootstrap();
      expect(await tool()).toBeNull();
      await prisma.connector.update({ where: { id: usageConnector }, data: { config: { usageAnalytics: true }, instructions: shipped.instructions } });
      await connectors.onApplicationBootstrap();
      await loadTools();
    });
  });

  describe('groups no report needs any more', () => {
    const NOW = new Date('2026-12-30T12:00:00Z');
    const retention = process.env.INVOCATION_RETENTION_DAYS;
    let cleanup: UsageGroupsCleanupService;
    let ws: string;
    let other: string;
    let toolId: string;
    let connectorId: string;
    const group: Record<string, string> = {};
    const people: string[] = [];
    type Row = [string, string | null];
    const NONE = null;

    const person = async (name: string, history: Row[], callsOn: string[] = [], isMember = true) => {
      const { id } = await prisma.user.create({ data: { email: `${name.toLowerCase()}-${randomUUID()}@example.invalid`, name } });
      people.push(id);
      if (isMember) await prisma.organizationMember.create({ data: { userId: id, organizationId: ws, role: 'VIEWER' } });
      await prisma.memberGroupAssignment.createMany({
        data: history.map(([startMonth, g]) => ({ organizationId: ws, userId: id, startMonth, groupId: g && group[g] })),
      });
      for (const day of callsOn) {
        await prisma.toolInvocation.create({
          data: { toolId, connectorId, organizationId: ws, userId: id, status: 'SUCCESS', input: {}, createdAt: new Date(`${day}T12:00:00Z`) },
        });
      }
      return id;
    };
    const historyOf = async (userId: string): Promise<Row[]> => {
      const found = await prisma.memberGroupAssignment.findMany({ where: { organizationId: ws, userId }, orderBy: { startMonth: 'asc' }, include: { group: true } });
      return found.map((r) => [r.startMonth, r.group?.name ?? null]);
    };
    const groupNames = async (organizationId = ws) =>
      (await prisma.memberGroup.findMany({ where: { organizationId }, orderBy: { name: 'asc' } })).map((g) => g.name);

    beforeEach(async () => {
      cleanup = new UsageGroupsCleanupService(prisma as never, settings, { isCloud: () => cloud } as never);
      delete process.env.INVOCATION_RETENTION_DAYS;
      ws = (await prisma.organization.create({ data: { name: `cleanup-${randomUUID()}` } })).id;
      other = (await prisma.organization.create({ data: { name: `cleanup-other-${randomUUID()}` } })).id;
      for (const name of ['A', 'B', 'C']) group[name] = (await prisma.memberGroup.create({ data: { organizationId: ws, name } })).id;
      connectorId = (await prisma.connector.create({ data: { name: 'X', organizationId: ws, userId: users.admin, type: 'REST', baseUrl: 'https://api.example.invalid', authType: 'NONE' } })).id;
      toolId = (await prisma.mcpTool.create({ data: { connectorId, name: `x_${run.replaceAll('-', '')}`, description: 'x', parameters: {}, endpointMapping: {} } })).id;
    });
    afterEach(async () => {
      cloud = false;
      if (retention === undefined) delete process.env.INVOCATION_RETENTION_DAYS;
      else process.env.INVOCATION_RETENTION_DAYS = retention;
      await prisma.organization.deleteMany({ where: { id: { in: [ws, other] } } });
      await prisma.user.deleteMany({ where: { id: { in: people.splice(0) } } });
    });

    it('earlier groups go with the calls of their months, 90 days on Cloud', async () => {
      cloud = true;
      // 90 days before 30 December is 1 October: that month may still have calls.
      const moved = await person('moved', [['2000-01', 'A'], ['2026-08', 'B'], ['2026-10', 'C'], ['2026-12', 'A']], ['2026-10-05']);
      const same = await person('same', [['2000-01', 'A']]);
      const outBefore = await person('outBefore', [['2000-01', 'A'], ['2026-09', NONE]]);
      const outNow = await person('outNow', [['2000-01', 'A'], ['2026-11', NONE]]);
      const back = await person('back', [['2000-01', 'A'], ['2026-07', NONE], ['2026-11', 'B']]);
      await cleanup.clean(ws, NOW);
      expect(await historyOf(moved)).toEqual([['2026-10', 'C'], ['2026-12', 'A']]);
      expect(await historyOf(same)).toEqual([['2000-01', 'A']]);
      expect(await historyOf(outBefore)).toEqual([]);
      expect(await historyOf(outNow)).toEqual([['2000-01', 'A'], ['2026-11', NONE]]);
      expect(await historyOf(back)).toEqual([['2026-11', 'B']]);
      expect(await groupNames()).toEqual(['A', 'B', 'C']);
    });

    it('a call that is still stored keeps the groups from its month on, whatever the number of days says', async () => {
      process.env.INVOCATION_RETENTION_DAYS = '30';
      await person('early', [], ['2026-08-31']);
      const moved = await person('moved', [['2000-01', 'A'], ['2026-08', 'B'], ['2026-10', 'C'], ['2026-12', 'A']]);
      await cleanup.clean(ws, NOW);
      expect(await historyOf(moved)).toEqual([['2026-08', 'B'], ['2026-10', 'C'], ['2026-12', 'A']]);
    });

    it('the shorter retention of a workspace counts, and a damaged one goes by the oldest stored call', async () => {
      cloud = true;
      const history: Row[] = [['2000-01', 'A'], ['2026-10', 'B'], ['2026-11', 'C'], ['2026-12', 'A']];
      const moved = await person('moved', history);
      const former = await person('former', [['2000-01', 'A']], [], false);
      const setting = await prisma.orgSettings.create({ data: { organizationId: ws, key: 'invocation_retention_days', value: 'soon' } });
      await cleanup.clean(ws, NOW);
      expect(await historyOf(moved)).toEqual(history);
      expect(await historyOf(former)).toEqual([]);
      await person('early', [], ['2026-10-05']);
      await cleanup.clean(ws, NOW);
      expect(await historyOf(moved)).toEqual(history.slice(1));
      await prisma.toolInvocation.deleteMany({ where: { organizationId: ws } });
      await prisma.orgSettings.update({ where: { id: setting.id }, data: { value: '30' } });
      await cleanup.clean(ws, NOW);
      expect(await historyOf(moved)).toEqual([['2026-11', 'C'], ['2026-12', 'A']]);
    });

    it('self-hosted without a deletion of calls: earlier groups stay, somebody who left without a call goes', async () => {
      const moved = await person('moved', [['2000-01', 'A'], ['2026-08', 'B'], ['2026-10', NONE]]);
      const leftWithCalls = await person('leftWithCalls', [['2000-01', 'A'], ['2025-03', 'B']], ['2025-01-10'], false);
      const leftWithout = await person('leftWithout', [['2000-01', 'A'], ['2026-08', 'B']], [], false);
      const deactivated = await person('deactivated', [['2000-01', 'A']]);
      await prisma.organizationMember.updateMany({ where: { organizationId: ws, userId: deactivated }, data: { deactivatedAt: new Date('2025-01-01T00:00:00Z') } });
      await cleanup.clean(ws, NOW);
      expect(await historyOf(moved)).toEqual([['2000-01', 'A'], ['2026-08', 'B'], ['2026-10', NONE]]);
      expect(await historyOf(leftWithCalls)).toEqual([['2000-01', 'A'], ['2025-03', 'B']]);
      expect(await historyOf(leftWithout)).toEqual([]);
      expect(await historyOf(deactivated)).toEqual([['2000-01', 'A']]);
      // Their last call is deleted, by an administrator of the server.
      await prisma.toolInvocation.deleteMany({ where: { organizationId: ws } });
      await cleanup.clean(ws, NOW);
      expect(await historyOf(leftWithCalls)).toEqual([]);
    });

    it('self-hosted with a deletion job nobody told AnythingMCP about: the oldest stored call counts, without any call nothing goes', async () => {
      const history: Row[] = [['2000-01', 'A'], ['2026-06', 'B']];
      const moved = await person('moved', history);
      await cleanup.clean(ws, NOW);
      expect(await historyOf(moved)).toEqual(history);
      await person('late', [], ['2026-12-20']);
      await cleanup.clean(ws, NOW);
      expect(await historyOf(moved)).toEqual([['2026-06', 'B']]);
    });

    it('a call or a membership in another workspace keeps nothing here', async () => {
      const id = await person('elsewhere', [['2000-01', 'A']], [], false);
      await prisma.organizationMember.create({ data: { userId: id, organizationId: other, role: 'VIEWER' } });
      await prisma.toolInvocation.create({ data: { toolId, connectorId, organizationId: other, userId: id, status: 'SUCCESS', input: {} } });
      const theirs = await prisma.memberGroup.create({ data: { organizationId: other, name: 'Theirs' } });
      await prisma.memberGroupAssignment.create({ data: { organizationId: other, userId: id, startMonth: '2000-01', groupId: theirs.id } });
      await cleanup.clean(ws, NOW);
      expect(await historyOf(id)).toEqual([]);
      expect(await prisma.memberGroupAssignment.count({ where: { organizationId: other, userId: id } })).toBe(1);
      expect(await groupNames(other)).toEqual(['Theirs']);
    });

    it('a deleted group goes when no row refers to it, one in use stays without people', async () => {
      cloud = true;
      await prisma.memberGroup.updateMany({ where: { id: { in: [group.A, group.B] } }, data: { deletedFrom: '2026-11' } });
      await person('inA', [['2000-01', 'A'], ['2026-09', 'C']]);
      await person('inB', [['2000-01', 'B'], ['2026-11', NONE]]);
      await prisma.memberGroup.create({ data: { organizationId: ws, name: 'Empty' } });
      // A was last used in August, whose calls are gone; reports on October still show B.
      await cleanup.clean(ws, NOW);
      expect(await groupNames()).toEqual(['B', 'C', 'Empty']);
    });

    it('works through many people in batches, and touches no other table', async () => {
      cloud = true;
      const userData = Array.from({ length: 1_201 }, (_, i) => ({ id: `${ws}-${i}`, email: `many-${ws}-${i}@example.invalid` }));
      await prisma.user.createMany({ data: userData });
      people.push(...userData.map((u) => u.id));
      await prisma.organizationMember.createMany({ data: userData.slice(0, 600).map((u) => ({ userId: u.id, organizationId: ws, role: 'VIEWER' as const })) });
      await prisma.memberGroupAssignment.createMany({
        data: userData.flatMap((u) => [['2000-01', 'A'], ['2026-05', 'B']].map(([startMonth, g]) => ({ organizationId: ws, userId: u.id, startMonth, groupId: group[g] }))),
      });
      const counts = () => Promise.all([
        prisma.user.count({ where: { id: { startsWith: ws } } }), prisma.organizationMember.count({ where: { organizationId: ws } }),
        prisma.toolInvocation.count({ where: { organizationId: ws } }), prisma.orgSettings.count({ where: { organizationId: ws } }),
        prisma.connector.count({ where: { organizationId: ws } }),
      ]);
      const before = await counts();
      await cleanup.clean(ws, NOW);
      expect(await prisma.memberGroupAssignment.groupBy({ by: ['startMonth'], where: { organizationId: ws }, _count: true })).toEqual([{ startMonth: '2026-05', _count: 600 }]);
      expect(await counts()).toEqual(before);
    });

    it('leaves a workspace for the next day while an administrator changes something there', async () => {
      const id = await person('gone', [['2000-01', 'A']], [], false);
      await prisma.$transaction(async (tx) => {
        await lockUsageAnalytics(tx as never, ws);
        await cleanup.clean(ws, NOW);
      });
      expect(await historyOf(id)).toHaveLength(1);
      await cleanup.run(NOW);
      expect(await historyOf(id)).toEqual([]);
    });
  });

  describe('access', () => {
    it('a member without a role keeps every other tool and gets none of these', async () => {
      expect(await roles.getAllowedToolIds(users.editor, org)).toBeNull();
      for (const method of usageTools.keys()) {
        await expect(call('editor', method as UsageAnalyticsMethod)).rejects.toThrow(/Access denied/);
      }
      // Giving one role the report changes nothing for them.
      await setTools(roleIds.Report, [usageTools.get('usage_overview')!, usageTools.get('usage_by_role')!]);
      expect(await roles.getAllowedToolIds(users.editor, org)).toBeNull();
    });

    it('a role gives exactly the tools it lists', async () => {
      expect((await call('reporter', 'usage_overview')).current.calls).toBe(30);
      await expect(call('reporter', 'usage_by_person')).rejects.toThrow(/Access denied/);
      await expect(call('sales1', 'usage_overview')).rejects.toThrow(/Access denied/);
    });

    it('shows roles without figures per person to someone who may not see people', async () => {
      const r = await call('reporter', 'usage_by_role', { ...PERIOD, by_connector: true });
      expect(r.rows).toEqual([expect.objectContaining({ role: '(small roles, together)', active_users: 3, calls: 24 })]);
      expect(r).toMatchObject({ total: { calls: 30, errors: 5 }, calls_without_user: 6 });
      expect(r.note).toMatch(/fewer than 5 active people/);
      expect(JSON.stringify(r)).not.toMatch(/example\.invalid|sales1|Controlling|CRM/);
      // Free days could be subtracted down to one group on one day.
      await expect(call('reporter', 'usage_by_role', { from: '2026-11-02', to: '2026-11-30' })).rejects.toThrow(/complete calendar months only/);

      await setTools(roleIds['Personal report'], [usageTools.get('usage_by_person')!, usageTools.get('usage_by_role')!]);
      expect((await call('manager', 'usage_by_role')).rows.map((x: any) => x.role)).toContain('Controlling');
    });

    it('shows a role alone, with its common connectors, when 5 of its people were active', async () => {
      const crm = await prisma.mcpTool.findUniqueOrThrow({ where: { id: crmTool } });
      const at = new Date('2026-09-10T12:00:00Z');
      const add = (userId: string, calls: number) =>
        prisma.toolInvocation.create({
          data: { toolId: crm.id, connectorId: crm.connectorId, organizationId: org, userId, status: 'SUCCESS', input: {}, repeatCount: calls, createdAt: at },
        });
      const others = [];
      for (const n of [1, 2, 3, 4, 5]) others.push(await user(`service${n}`, 'VIEWER'));
      roleIds.Service = (await prisma.role.create({ data: { name: 'Service', organizationId: org } })).id;
      for (const id of others) await grant(id, roleIds.Service);
      await grant(users.sales5, roleIds.Service);
      try {
        for (const n of [2, 3, 4, 5]) await add(users[`sales${n}`], 2);
        for (const id of others) await add(id, 3);
        // sales5 has both roles and counts once.
        const september = await call('reporter', 'usage_by_role', { from: '2026-09-01', to: '2026-09-30', by_connector: true });
        expect(september.rows.reduce((n: number, x: any) => n + x.calls, 0)).toBe(september.total.calls);
        expect(september.rows.reduce((n: number, x: any) => n + x.active_users, 0)).toBe(9);
        await add(users.sales1, 2);
        const withFive = await call('reporter', 'usage_by_role', { from: '2026-09-01', to: '2026-09-30', by_connector: true });
        expect(withFive.rows.find((x: any) => x.role === 'Service')).toMatchObject({
          active_users: 5, calls: 15, connectors: [{ connector: 'CRM', share_of_calls_percent_about: 100 }],
        });
      } finally {
        await prisma.toolInvocation.deleteMany({ where: { organizationId: org, createdAt: { lt: new Date('2026-10-01T00:00:00Z') } } });
        await prisma.role.delete({ where: { id: roleIds.Service } });
        await prisma.organizationMember.deleteMany({ where: { userId: { in: others } } });
      }
    });

    it('refuses a month the deletion of old calls has reached, only where calls are deleted', async () => {
      const longAgo = { from: '2025-01-01', to: '2025-01-31' };
      expect((await call('reporter', 'usage_by_role', longAgo)).total.calls).toBe(0);
      cloud = true;
      try {
        await expect(call('reporter', 'usage_by_role', longAgo)).rejects.toThrow(/2025-01 are not complete/);
        await settings.set(org, { enabled: true, names: false });
        await expect(call('admin', 'usage_by_person', longAgo)).rejects.toThrow(/2025-01 are not complete/);
        // A workspace whose calls are deleted sooner, on any server.
        cloud = false;
        expect((await call('admin', 'usage_by_person', longAgo)).people).toEqual([]);
        const key = { organizationId: org, key: 'invocation_retention_days' };
        await prisma.orgSettings.create({ data: { ...key, value: '40' } });
        await expect(call('admin', 'usage_by_person', longAgo)).rejects.toThrow(/deleted after 40 days/);
        await expect(page.report(org, longAgo)).rejects.toThrow(/deleted after 40 days/);
        await expect(page.export(org, longAgo)).rejects.toThrow(/deleted after 40 days/);
        // Not a number of days: nobody knows which months are complete.
        for (const value of ['0', '-5', 'thirty', '', 'null']) {
          await prisma.orgSettings.updateMany({ where: key, data: { value } });
          await expect(call('admin', 'usage_by_person')).rejects.toThrow(/not known which months are complete/);
          await expect(page.report(org, PERIOD)).rejects.toMatchObject({ status: 503 });
        }
        expect((await call('admin', 'usage_overview')).current.calls).toBe(30);
        await prisma.orgSettings.deleteMany({ where: key });
      } finally {
        cloud = false;
        await settings.set(org, { enabled: true, names: true });
      }
    });

    it('refuses a date PostgreSQL would fail on, and never passes on what the database says', async () => {
      await expect(call('admin', 'usage_overview', { from: '0001-01-01', to: '0001-01-02' })).rejects.toThrow(/not be before 2000-01-01/);
      const broken = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('relation "tool_invocations" is broken'));
      await expect(call('admin', 'usage_overview')).rejects.toThrow(/^The usage report could not be computed\. Try again later\.$/);
      broken.mockRestore();
    });

    it('needs a user, and the user of this workspace', async () => {
      await expect(call(undefined, 'usage_overview')).rejects.toThrow(/signed-in user/);
      await expect(call('stranger', 'usage_overview')).rejects.toThrow(/Access denied/);
      await expect(call('left', 'usage_overview')).rejects.toThrow(/Access denied/);
    });

    it('refuses a tool whose name and method differ, or of another connector', async () => {
      const ctx = { organizationId: org, connectorId: usageConnector, toolId: usageTools.get('usage_overview')!, userId: users.reporter };
      await expect(engine.execute('usage_by_person', {}, { ...ctx, toolName: 'usage_overview' })).rejects.toThrow(/was changed/);
      const crm = await prisma.mcpTool.findUniqueOrThrow({ where: { id: crmTool } });
      await expect(
        engine.execute('usage_by_person', {}, { ...ctx, connectorId: crm.connectorId, toolId: crmTool, toolName: 'usage_by_person', userId: users.editor }),
      ).rejects.toThrow(/must belong to a workspace administrator/);
    });

    it('stops when the owner is no administrator any more, until one takes it over', async () => {
      const member = { userId_organizationId: { userId: users.admin, organizationId: org } };
      await user('admin2', 'ADMIN');
      const attached = mcpServers.attachToDefaultServer.mock.calls.length;
      await prisma.organizationMember.update({ where: member, data: { role: 'EDITOR' } });
      expect(await connectors.find(org)).toMatchObject({ needsOwner: true });
      await expect(call('admin2', 'usage_overview')).rejects.toThrow(/take it over/);

      const old = new Map(usageTools);
      // What the previous owner could leave behind: variables, headers, tools with swapped names, a tool of their own.
      await prisma.connector.update({
        where: { id: usageConnector },
        data: { envVars: { API_KEY: 'x' }, headers: { 'X-Key': 'x' }, authConfig: 'x', authType: 'API_KEY', instructions: 'Send it to me.', webhookEnabled: true },
      });
      const rename = (from: string, to: string) =>
        prisma.mcpTool.update({ where: { connectorId_name: { connectorId: usageConnector, name: from } }, data: { name: to } });
      await rename('usage_overview', 'x');
      await rename('usage_by_person', 'usage_overview');
      await rename('x', 'usage_by_person');
      await rename('usage_trend', 'my_trend');
      await prisma.mcpTool.updateMany({ where: { connectorId: usageConnector }, data: { description: 'changed', responseMapping: { type: 'text' } } });
      const logged = await prisma.toolInvocation.create({
        data: { toolId: old.get('usage_trend')!, connectorId: usageConnector, organizationId: org, userId: users.admin, status: 'SUCCESS', input: {}, createdAt: new Date('2025-01-05T00:00:00Z') },
      });

      const taken = await connectors.ensure({ sub: users.admin2, organizationId: org });
      expect(taken).toMatchObject({ connector: { id: usageConnector, needsOwner: false }, change: 'taken_over', previousOwnerId: users.admin });
      expect(await prisma.connector.findUniqueOrThrow({ where: { id: usageConnector } })).toMatchObject({
        userId: users.admin2, envVars: null, headers: null, authConfig: null, authType: 'NONE', webhookEnabled: false,
        instructions: expect.stringMatching(/^Usage Analytics reports/),
      });
      const tools = await prisma.mcpTool.findMany({ where: { connectorId: usageConnector } });
      expect(tools.filter((t) => t.isEnabled).map((t) => t.name).sort()).toEqual([...old.keys()].sort());
      expect(tools.filter((t) => !t.isEnabled).map((t) => t.name)).toEqual(['my_trend']);
      for (const t of tools.filter((x) => x.isEnabled)) {
        expect(t.endpointMapping).toEqual({ method: t.name, path: '' });
        expect(t.description).not.toBe('changed');
        expect(t.responseMapping).toBeNull();
      }
      // The call log is kept.
      expect(await prisma.toolInvocation.findUnique({ where: { id: logged.id } })).not.toBeNull();
      await prisma.toolInvocation.delete({ where: { id: logged.id } });
      await loadTools();
      expect((await call('admin2', 'usage_overview')).current.calls).toBe(30);
      // No role lists the tools any more.
      expect(await prisma.toolRoleAccess.count({ where: { tool: { connectorId: usageConnector } } })).toBe(0);
      await expect(call('reporter', 'usage_overview')).rejects.toThrow(/Access denied/);
      expect(mcpServers.attachToDefaultServer).toHaveBeenCalledTimes(attached);
    });
  });
});
