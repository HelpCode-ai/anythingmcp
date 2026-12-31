import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type UserRole } from '../generated/prisma/client';
import { RolesService } from '../roles/roles.service';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { UsageAnalyticsEngine } from './usage-analytics.engine';
import { UsageAnalyticsSettingsService } from './usage-analytics-settings';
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
    expect(await settings.get(org)).toEqual({ enabled: true, names: false });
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
      ['usage_by_connector', 'usage_by_person', 'usage_by_role', 'usage_overview', 'usage_trend'],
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
    expect(await settings.get(otherOrg)).toEqual({ enabled: false, names: false });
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
      expect(await settings.get(older.id)).toEqual({ enabled: false, names: false });
      expect(await settings.get(newer.id)).toEqual({ enabled: true, names: false });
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
      expect(await settings.get(otherOrg)).toEqual({ enabled: false, names: false });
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
        { person: { id: users.sales1, name: 'sales1', email: `sales1-${run}@example.invalid` }, calls: 18, errors: 5, activeDays: 3 },
        { person: null, calls: 6, errors: 0, activeDays: 1 },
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
