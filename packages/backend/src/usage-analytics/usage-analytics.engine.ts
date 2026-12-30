import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../common/prisma.service';
import { RolesService } from '../roles/roles.service';
import { UsageAnalyticsSettingsService } from './usage-analytics-settings';
import {
  USAGE_ANALYTICS_BASE_URL,
  USAGE_ANALYTICS_CONNECTOR_TYPE,
  USAGE_BULK_CALLS,
  USAGE_MIN_GROUP,
  USAGE_PERSON_METHOD,
  isUsageAnalyticsMethod,
} from './usage-analytics-builtins';
import {
  UsageAnalyticsInputError,
  overlapDays,
  parseComparePeriod,
  parsePeriod,
  type UsagePeriod,
} from './usage-period';
import {
  oldestCallQuery,
  usageByConnectorQuery,
  usageByUserAndConnectorQuery,
  usageByUserQuery,
  usageTrendQuery,
  type ConnectorUsageRow,
  type TrendRow,
  type UsageInterval,
  type UserConnectorUsageRow,
  type UserUsageRow,
} from './usage-analytics.queries';

export interface UsageAnalyticsContext {
  organizationId: string;
  connectorId: string;
  toolId: string;
  toolName: string;
  userId?: string;
}

interface Person {
  id: string;
  name: string | null;
  email: string;
  status: 'active' | 'deactivated' | 'former';
  isAdmin: boolean;
  roles: string[];
}

interface Totals {
  calls: number;
  errors: number;
}

/** A report must not hold a database connection longer than this. */
const STATEMENT_TIMEOUT_MS = 20_000;
const INTENSIVE_DAYS = 15;

/**
 * Runs the `usage_*` tools (#2249) on the workspace's own call log.
 *
 * Nothing runs while an administrator has the feature switched off, and nothing
 * names a person while user names are switched off (UsageAnalyticsSettings).
 *
 * Who may call is decided here again, whatever the endpoint already filtered:
 * a workspace administrator, or a member whose MCP role lists the tool. The
 * connector must be the built-in one and belong to an administrator, because
 * its owner can edit its tools.
 */
@Injectable()
export class UsageAnalyticsEngine {
  constructor(
    private readonly prisma: PrismaService,
    private readonly roles: RolesService,
    private readonly settings: UsageAnalyticsSettingsService,
  ) {}

  async execute(method: unknown, params: Record<string, unknown>, ctx: UsageAnalyticsContext): Promise<unknown> {
    if (!isUsageAnalyticsMethod(method) || ctx.toolName !== method) {
      throw new Error('This Usage Analytics tool was changed. An administrator can delete the connector and add it again on the Analytics page.');
    }
    const { seesPeople, names } = await this.authorize(ctx);
    switch (method) {
      case 'usage_overview':
        return this.overview(ctx.organizationId, params);
      case 'usage_by_connector':
        return this.byConnector(ctx.organizationId, params);
      case 'usage_by_role':
        return this.byRole(ctx.organizationId, params, seesPeople);
      case 'usage_trend':
        return this.trend(ctx.organizationId, params, { seesPeople, names });
      case 'usage_by_person':
        return names ? this.byPerson(ctx.organizationId, params) : this.byUnnamedPerson(ctx.organizationId, params);
    }
  }

  // ── Access ────────────────────────────────────────────────────────────────

  /** `names`: the workspace shows user names. `seesPeople`: it does, and this caller may see figures per person. */
  private async authorize(ctx: UsageAnalyticsContext): Promise<{ seesPeople: boolean; names: boolean }> {
    if (!ctx.userId) {
      throw new Error(
        'Usage Analytics needs a signed-in user. Connect with OAuth or a personal MCP API key instead of a shared token.',
      );
    }
    const tool = await this.prisma.mcpTool.findFirst({
      where: {
        id: ctx.toolId,
        connectorId: ctx.connectorId,
        connector: {
          organizationId: ctx.organizationId,
          type: USAGE_ANALYTICS_CONNECTOR_TYPE,
          baseUrl: USAGE_ANALYTICS_BASE_URL,
        },
      },
      select: {
        connector: {
          select: {
            userId: true,
            tools: { where: { name: USAGE_PERSON_METHOD, isEnabled: true }, select: { id: true } },
          },
        },
      },
    });
    const owner = tool
      ? await this.prisma.organizationMember.findUnique({
          where: { userId_organizationId: { userId: tool.connector.userId, organizationId: ctx.organizationId } },
          select: { role: true, deactivatedAt: true },
        })
      : null;
    if (!tool || owner?.role !== 'ADMIN' || owner.deactivatedAt) {
      throw new Error(
        'The Usage Analytics connector must belong to a workspace administrator. An administrator can take it over on the Analytics page.',
      );
    }
    const { enabled, names } = await this.settings.get(ctx.organizationId);
    if (!enabled) {
      throw new Error('Usage reports are switched off in this workspace. An administrator can switch them on on the Analytics page.');
    }
    // null: administrator. A member without a role never gets null in a
    // workspace that has this connector (RolesService.getAllowedToolIds).
    const allowed = await this.roles.getAllowedToolIds(ctx.userId, ctx.organizationId);
    if (allowed !== null && !allowed.includes(ctx.toolId)) {
      throw new Error(
        'Access denied: Usage Analytics is for workspace administrators and members whose role lists this tool.',
      );
    }
    const personTool = tool.connector.tools.some((t) => allowed === null || allowed.includes(t.id));
    return { names, seesPeople: names && personTool };
  }

  // ── Tools ─────────────────────────────────────────────────────────────────

  private async overview(organizationId: string, params: Record<string, unknown>) {
    const period = parsePeriod(params);
    const compare = parseComparePeriod(params, period);
    const members = await this.prisma.organizationMember.findMany({
      where: { organizationId, deactivatedAt: null },
      select: { userId: true },
    });
    const memberIds = new Set(members.map((m) => m.userId));
    const summary = async (p: UsagePeriod) => {
      const rows = await this.query<UserUsageRow>(usageByUserQuery(organizationId, p));
      const people = rows.filter((r) => r.user_id !== null);
      const all = sum(rows);
      const bulk = people.filter((r) => r.bulk_days > 0);
      const bulkCalls = bulk.reduce((n, r) => n + r.bulk_calls, 0);
      return {
        period: p,
        ...figures(all, people.length),
        // Calls without a user would otherwise inflate the average.
        calls_per_active_user: perUser(sum(people).calls, people.length),
        calls_without_user: all.calls - sum(people).calls,
        active_users: people.length,
        active_members: people.filter((r) => memberIds.has(r.user_id as string)).length,
        [`users_active_on_${INTENSIVE_DAYS}_or_more_days`]: people.filter((r) => r.days >= INTENSIVE_DAYS).length,
        average_active_days: people.length ? round1(people.reduce((n, r) => n + r.days, 0) / people.length) : 0,
        bulk_use: {
          people: bulk.length,
          days: bulk.reduce((n, r) => n + r.bulk_days, 0),
          calls: bulkCalls,
          share_of_calls_percent: percent(bulkCalls, all.calls),
        },
      };
    };
    const current = await summary(period);
    const previous = await summary(compare);
    const stored = await this.storedSince(organizationId, period.from < compare.from ? period.from : compare.from);
    const shared = overlapDays(period, compare);
    return {
      set_up_users_today: members.length,
      active_share_percent: percent(current.active_members, members.length),
      current,
      previous,
      change: {
        calls_percent: change(current.calls, previous.calls),
        active_users: current.active_users - previous.active_users,
        calls_per_active_user_percent: change(current.calls_per_active_user, previous.calls_per_active_user),
      },
      bulk_note: `Bulk use: more than ${USAGE_BULK_CALLS} calls by one person on one day, usually an automated job. "days" adds up the days of all people.`,
      ...stored,
      ...(shared > 0 ? { overlap_note: `The two periods share ${shared} days, so the change shows only part of the development.` } : {}),
    };
  }

  private async byConnector(organizationId: string, params: Record<string, unknown>) {
    const period = parsePeriod(params);
    const byTool = params.group_by === 'tool';
    const limit = clamp(params.limit, 50, 1, 200);
    const connectorId = await this.connectorId(organizationId, params.connector);
    const rows = await this.query<ConnectorUsageRow>(
      usageByConnectorQuery(organizationId, period, { byTool, connectorId, limit: limit + 1 }),
    );
    return {
      period,
      rows: rows.slice(0, limit).map((r) => ({
        connector: connectorLabel(r),
        connector_id: r.connector_id,
        ...(byTool ? { tool: r.tool_name } : {}),
        active_users: r.active_users,
        ...figures(r, r.active_users),
      })),
      has_more: rows.length > limit,
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  private async trend(organizationId: string, params: Record<string, unknown>, access: { seesPeople: boolean; names: boolean }) {
    const period = parsePeriod(params);
    const person = await this.selectedPerson(organizationId, period, params.person, access);
    const interval: UsageInterval = params.interval === 'week' || params.interval === 'month' ? params.interval : 'day';
    const connectorId = await this.connectorId(organizationId, params.connector);
    const rows = await this.query<TrendRow>(usageTrendQuery(organizationId, period, interval, { connectorId, userId: person?.id }));
    const byStart = new Map(rows.map((r) => [r.start, r]));
    return {
      period,
      interval,
      ...(person ? { person: { name: person.name, email: person.email } } : {}),
      rows: intervalStarts(period, interval).map((start) => {
        const r = byStart.get(start) ?? { calls: 0, errors: 0, active_users: 0 };
        return person
          ? { start, calls: r.calls, errors: r.errors, error_rate_percent: percent(r.errors, r.calls) }
          : { start, active_users: r.active_users, ...figures(r, r.active_users) };
      }),
      ...(interval === 'day' ? {} : { note: 'The first and the last interval count only the days inside the period.' }),
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  private async byRole(organizationId: string, params: Record<string, unknown>, seesPeople: boolean) {
    const period = parsePeriod(params);
    const byConnector = params.by_connector === true;
    const rows = await this.query<UserConnectorUsageRow>(usageByUserAndConnectorQuery(organizationId, period));
    const people = await this.people(organizationId, rows.map((r) => r.user_id));

    // The people of each group. Someone with several roles is in several.
    const groups = new Map<string, Set<string>>();
    const add = (group: string, id: string) => groups.set(group, (groups.get(group) ?? new Set()).add(id));
    for (const p of people.values()) {
      if (p.status !== 'active') add('(former or deactivated members)', p.id);
      else if (p.roles.length) p.roles.forEach((role) => add(role, p.id));
      else add(p.isAdmin ? '(administrators without a role)' : '(members without a role)', p.id);
    }

    // Small groups are shown together, never left out: next to the total, a
    // missing group would give away what its one member did.
    let merged = false;
    if (!seesPeople) {
      const bySize = [...groups].sort((a, b) => a[1].size - b[1].size);
      const together = new Set<string>();
      for (const [name, ids] of bySize) {
        if (ids.size >= USAGE_MIN_GROUP && (together.size === 0 || together.size >= USAGE_MIN_GROUP)) break;
        ids.forEach((id) => together.add(id));
        groups.delete(name);
        merged = true;
      }
      if (merged) groups.set('(small roles, together)', together);
    }

    const result = [...groups].map(([role, ids]) => {
      const own = rows.filter((r) => r.user_id !== null && ids.has(r.user_id));
      const active = new Set(own.map((r) => r.user_id)).size;
      return {
        role,
        people: ids.size,
        active_users: active,
        active_share_percent: percent(active, ids.size),
        ...figures(sum(own), active),
        ...(byConnector ? { connectors: connectorsOf(own) } : {}),
      };
    });
    result.sort((a, b) => b.calls - a.calls || a.role.localeCompare(b.role));
    return {
      period,
      rows: result,
      total: sum(rows),
      calls_without_user: sum(rows.filter((r) => r.user_id === null)).calls,
      note:
        'A person with several roles counts in each of them. "people" is the current assignment, not the one at the time of the calls.' +
        (merged
          ? ` Roles with fewer than ${USAGE_MIN_GROUP} people are shown together, because usage per person is not available to this user.`
          : ''),
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  private async byPerson(organizationId: string, params: Record<string, unknown>) {
    const period = parsePeriod(params);
    const limit = clamp(params.limit, 200, 1, 500);
    const offset = clamp(params.offset, 0, 0, 1_000_000);
    const usage = await this.query<UserUsageRow>(usageByUserQuery(organizationId, period));
    const people = await this.people(organizationId, usage.map((r) => r.user_id));
    const byUser = new Map(usage.map((r) => [r.user_id, r]));
    const list = [...people.values()]
      .map((p) => ({ person: p, usage: byUser.get(p.id) }))
      .filter((x) => x.usage || (params.include_inactive !== false && x.person.status === 'active'))
      .sort((a, b) => (b.usage?.calls ?? 0) - (a.usage?.calls ?? 0) || a.person.email.localeCompare(b.person.email));
    const page = list.slice(offset, offset + limit);

    const connectors = new Map<string, UserConnectorUsageRow[]>();
    if (params.by_connector === true) {
      for (const r of await this.query<UserConnectorUsageRow>(usageByUserAndConnectorQuery(organizationId, period))) {
        if (r.user_id) connectors.set(r.user_id, [...(connectors.get(r.user_id) ?? []), r]);
      }
    }
    return {
      period,
      people: page.map(({ person, usage: u }) => ({
        name: person.name,
        email: person.email,
        status: person.status,
        roles: person.roles,
        calls: u?.calls ?? 0,
        errors: u?.errors ?? 0,
        error_rate_percent: percent(u?.errors ?? 0, u?.calls ?? 0),
        active_days: u?.days ?? 0,
        last_active_day: u?.last_day ?? null,
        bulk_days: u?.bulk_days ?? 0,
        bulk_calls: u?.bulk_calls ?? 0,
        ...(params.by_connector === true ? { connectors: connectorsOf(connectors.get(person.id) ?? []) } : {}),
      })),
      total_people: list.length,
      has_more: offset + limit < list.length,
      calls_without_user: byUser.get(null)?.calls ?? 0,
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  /**
   * With user names switched off: how use is spread over the people, without
   * anything that says who they are. Roles, status, last day and connectors
   * are left out too, because each of them can point to one person.
   */
  private async byUnnamedPerson(organizationId: string, params: Record<string, unknown>) {
    const period = parsePeriod(params);
    const limit = clamp(params.limit, 200, 1, 500);
    const offset = clamp(params.offset, 0, 0, 1_000_000);
    const usage = await this.query<UserUsageRow>(usageByUserQuery(organizationId, period));
    const list = usage
      .filter((r) => r.user_id !== null)
      .sort((a, b) => b.calls - a.calls || b.days - a.days || b.errors - a.errors || b.bulk_days - a.bulk_days || b.bulk_calls - a.bulk_calls);
    return {
      period,
      names_switched_off: true,
      people: list.slice(offset, offset + limit).map((u, i) => ({
        person: `Person ${offset + i + 1}`,
        calls: u.calls,
        errors: u.errors,
        error_rate_percent: percent(u.errors, u.calls),
        active_days: u.days,
        bulk_days: u.bulk_days,
        bulk_calls: u.bulk_calls,
      })),
      total_people: list.length,
      has_more: offset + limit < list.length,
      calls_without_user: usage.find((r) => r.user_id === null)?.calls ?? 0,
      note:
        'User names are switched off in this workspace. The numbers of the people are their rank in this answer: ' +
        '"Person 1" of another period can be someone else. Only people with a call in the period are listed.',
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private query<T>(sql: Prisma.Sql): Promise<T[]> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
      return tx.$queryRaw<T[]>(sql);
    }, { timeout: STATEMENT_TIMEOUT_MS + 5_000 });
  }

  /** The members of the workspace, plus the people behind `userIds` who left it. */
  private async people(organizationId: string, userIds: Array<string | null>): Promise<Map<string, Person>> {
    const members = await this.prisma.organizationMember.findMany({
      where: { organizationId },
      select: { role: true, deactivatedAt: true, user: { select: { id: true, name: true, email: true } } },
    });
    const people = new Map<string, Person>();
    for (const m of members) {
      people.set(m.user.id, {
        ...m.user,
        status: m.deactivatedAt ? 'deactivated' : 'active',
        isAdmin: m.role === 'ADMIN',
        roles: [],
      });
    }
    const left = [...new Set(userIds)].filter((id): id is string => id !== null && !people.has(id));
    if (left.length) {
      const users = await this.prisma.user.findMany({
        where: { id: { in: left } },
        select: { id: true, name: true, email: true },
      });
      for (const u of users) people.set(u.id, { ...u, status: 'former', isAdmin: false, roles: [] });
    }
    // Same scope as RolesService: grants in this workspace, plus grants with
    // no workspace, which apply everywhere.
    const assignments = await this.prisma.userRoleAssignment.findMany({
      where: { userId: { in: members.map((m) => m.user.id) }, OR: [{ organizationId }, { organizationId: null }] },
      select: { userId: true, role: { select: { name: true } } },
    });
    for (const a of assignments) {
      const person = people.get(a.userId);
      // The same role can be assigned by hand and by the identity provider.
      if (person && !person.roles.includes(a.role.name)) person.roles.push(a.role.name);
    }
    return people;
  }

  /** The person a trend is limited to, among the people usage_by_person lists for the same period. */
  private async selectedPerson(
    organizationId: string,
    period: UsagePeriod,
    value: unknown,
    access: { seesPeople: boolean; names: boolean },
  ): Promise<Person | undefined> {
    if (value === undefined || value === null || value === '') return undefined;
    if (!access.names) {
      throw new UsageAnalyticsInputError('User names are switched off in this workspace, so "person" cannot be used.');
    }
    if (!access.seesPeople) {
      throw new UsageAnalyticsInputError('"person" is only for people who may use usage_by_person.');
    }
    const wanted = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!wanted) throw new UsageAnalyticsInputError('person must be an e-mail address or a name.');
    const usage = await this.query<UserUsageRow>(usageByUserQuery(organizationId, period));
    const people = [...(await this.people(organizationId, usage.map((r) => r.user_id))).values()];
    const byEmail = people.filter((p) => p.email.toLowerCase() === wanted);
    const found = byEmail.length ? byEmail : people.filter((p) => p.name?.trim().toLowerCase() === wanted);
    if (found.length === 1) return found[0];
    throw new UsageAnalyticsInputError(
      found.length
        ? `Several people have this name. Use the e-mail address: ${found.map((p) => p.email).join(', ')}.`
        : 'Nobody with this e-mail address or name in this workspace. usage_by_person lists the people.',
    );
  }

  private async connectorId(organizationId: string, value: unknown): Promise<string | undefined> {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    const wanted = value.trim();
    const found = await this.prisma.connector.findMany({
      where: { organizationId, OR: [{ id: wanted }, { name: { equals: wanted, mode: 'insensitive' } }] },
      select: { id: true },
      take: 5,
    });
    if (found.length === 1) return found[0].id;
    throw new UsageAnalyticsInputError(
      found.length
        ? `Several connectors are named "${wanted}". Use one of these ids: ${found.map((c) => c.id).join(', ')}.`
        : `No connector "${wanted}" in this workspace. usage_by_connector lists the names and ids.`,
    );
  }

  private async storedSince(organizationId: string, from: string) {
    const [row] = await this.query<{ day: string | null }>(oldestCallQuery(organizationId));
    const day = row?.day ?? null;
    return {
      calls_stored_since: day,
      ...(day && from < day
        ? { incomplete_note: `The oldest stored call is from ${day}. Earlier days have no figures: their calls were deleted, or there were none yet.` }
        : {}),
    };
  }
}

function sum(rows: Totals[]): Totals {
  return rows.reduce((t, r) => ({ calls: t.calls + r.calls, errors: t.errors + r.errors }), { calls: 0, errors: 0 });
}

function figures(t: Totals, activeUsers: number) {
  return {
    calls: t.calls,
    calls_per_active_user: perUser(t.calls, activeUsers),
    errors: t.errors,
    error_rate_percent: percent(t.errors, t.calls),
  };
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const perUser = (calls: number, users: number) => (users ? round1(calls / users) : 0);
const percent = (part: number, whole: number) => (whole ? round1((part / whole) * 100) : 0);
/** null: nothing to compare with. */
const change = (now: number, before: number) => (before ? round1(((now - before) / before) * 100) : null);

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(value ?? fallback));
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

function connectorLabel(r: { connector_id: string | null; connector_name: string | null }): string {
  return r.connector_name ?? '(deleted connector)';
}

function connectorsOf(rows: UserConnectorUsageRow[]) {
  const map = new Map<string, { connector: string; users: Set<string | null> } & Totals>();
  for (const r of rows) {
    const key = r.connector_id ?? '';
    const c = map.get(key) ?? { connector: connectorLabel(r), users: new Set(), calls: 0, errors: 0 };
    c.calls += r.calls;
    c.errors += r.errors;
    c.users.add(r.user_id);
    map.set(key, c);
  }
  return [...map.values()]
    .sort((a, b) => b.calls - a.calls || a.connector.localeCompare(b.connector))
    .map(({ connector, users, calls, errors }) => ({ connector, calls, errors, active_users: users.size }));
}

/** First day of every interval that touches the period, as date_trunc names it. */
export function intervalStarts(period: UsagePeriod, interval: UsageInterval): string[] {
  const d = new Date(`${period.from}T00:00:00Z`);
  if (interval === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (interval === 'month') d.setUTCDate(1);
  const starts: string[] = [];
  for (let day = d.toISOString().slice(0, 10); day <= period.to; day = d.toISOString().slice(0, 10)) {
    starts.push(day);
    if (interval === 'month') d.setUTCMonth(d.getUTCMonth() + 1);
    else d.setUTCDate(d.getUTCDate() + (interval === 'week' ? 7 : 1));
  }
  return starts;
}
