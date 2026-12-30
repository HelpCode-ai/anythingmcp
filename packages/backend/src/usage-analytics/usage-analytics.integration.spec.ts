import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type UserRole } from '../generated/prisma/client';
import { RolesService } from '../roles/roles.service';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { UsageAnalyticsEngine } from './usage-analytics.engine';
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
  let org: string;
  let otherOrg: string;
  let usageConnector: string;
  let crmTool: string;
  let usageTools: Map<string, string>;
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
    engine = new UsageAnalyticsEngine(prisma as never, roles);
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

    usageConnector = (await connectors.ensure({ sub: users.admin, organizationId: org })).id;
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
    expect(await connectors.ensure({ sub: users.admin, organizationId: org })).toMatchObject({ id: usageConnector, needsOwner: false });
    expect(await prisma.connector.count({ where: { organizationId: org, baseUrl: 'usage-analytics:' } })).toBe(1);
    expect(await connectors.find(otherOrg)).toBeNull();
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
      expect(r.people[1]).toMatchObject({ name: 'left', status: 'former', calls: 4 });
      expect(r.people.map((p: any) => p.name)).not.toContain('stranger');
      expect((await call('admin', 'usage_by_person', { ...PERIOD, include_inactive: false })).total_people).toBe(3);
      const page = await call('admin', 'usage_by_person', { ...PERIOD, limit: 2, offset: 1 });
      expect(page.people.map((p: any) => p.name)).toEqual(['left', 'sales2']);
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

  describe('access', () => {
    it('a member without a role keeps every other tool and gets none of these', async () => {
      const before = await roles.getAllowedToolIds(users.editor, org);
      expect(before).toContain(crmTool);
      for (const id of usageTools.values()) expect(before).not.toContain(id);
      await expect(call('editor', 'usage_overview')).rejects.toThrow(/Access denied/);

      // Giving one role the report changes nothing for them.
      await setTools(roleIds.Report, [usageTools.get('usage_overview')!, usageTools.get('usage_by_role')!]);
      expect((await roles.getAllowedToolIds(users.editor, org))!.sort()).toEqual([...before!].sort());
    });

    it('a role gives exactly the tools it lists', async () => {
      expect((await call('reporter', 'usage_overview')).current.calls).toBe(30);
      await expect(call('reporter', 'usage_by_person')).rejects.toThrow(/Access denied/);
      await expect(call('sales1', 'usage_overview')).rejects.toThrow(/Access denied/);
    });

    it('shows small roles together to someone who may not see people', async () => {
      const r = await call('reporter', 'usage_by_role');
      expect(r.rows.map((x: any) => x.role)).toEqual(['(small roles, together)', 'Sales']);
      expect(r.rows[0]).toMatchObject({ people: 6, calls: 22 });
      expect(r.note).toMatch(/fewer than 5 people are shown together/);
      expect(JSON.stringify(r)).not.toMatch(/example\.invalid|sales1/);

      await setTools(roleIds['Personal report'], [usageTools.get('usage_by_person')!, usageTools.get('usage_by_role')!]);
      expect((await call('manager', 'usage_by_role')).rows.map((x: any) => x.role)).toContain('Controlling');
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
      await prisma.organizationMember.update({ where: member, data: { role: 'EDITOR' } });
      expect(await connectors.find(org)).toMatchObject({ needsOwner: true });
      await expect(call('admin2', 'usage_overview')).rejects.toThrow(/take it over/);

      const old = usageTools.get('usage_overview')!;
      expect(await connectors.ensure({ sub: users.admin2, organizationId: org })).toMatchObject({ id: usageConnector, needsOwner: false });
      await loadTools();
      expect(usageTools.size).toBe(5);
      expect(usageTools.get('usage_overview')).not.toBe(old);
      expect((await call('admin2', 'usage_overview')).current.calls).toBe(30);
      // The grants went with the old tools.
      await expect(call('reporter', 'usage_overview')).rejects.toThrow(/Access denied/);
      expect(mcpServers.attachToDefaultServer).toHaveBeenCalledTimes(1);
    });
  });
});
