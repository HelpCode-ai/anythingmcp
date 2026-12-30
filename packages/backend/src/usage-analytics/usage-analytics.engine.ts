import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { RolesService } from '../roles/roles.service';
import { UsageAnalyticsSettingsService, splitRefusal, type UsageSplit, type UsageSplitChange } from './usage-analytics-settings';
import {
  USAGE_ANALYTICS_BASE_URL,
  USAGE_ANALYTICS_CONNECTOR_TYPE,
  USAGE_BULK_CALLS,
  USAGE_MIN_GROUP,
  USAGE_PERSON_METHOD,
  isUsageAnalyticsMethod,
  type UsageAnalyticsMethod,
} from './usage-analytics-builtins';
import {
  UsageAnalyticsError,
  UsageAnalyticsInputError,
  UsageAnalyticsUnavailableError,
  callRetentionDays,
  overlapDays,
  parseComparePeriod,
  parsePeriod,
  parseWholeMonths,
  type UsagePeriod,
} from './usage-period';
import {
  activeDaysByUserAndMonthQuery,
  oldestCallQuery,
  usageByConnectorQuery,
  usageByUserAndConnectorQuery,
  usageByUserConnectorAndMonthQuery,
  usageByUserQuery,
  usageTrendQuery,
  type ConnectorUsageRow,
  type TrendRow,
  type UsageInterval,
  type UserConnectorMonthUsageRow,
  type UserConnectorUsageRow,
  type UserMonthDaysRow,
  type UsageFilter,
  type UserUsageRow,
} from './usage-analytics.queries';
import { NO_GROUP, monthsOf, readGroupHistory } from './usage-groups';
import { UsageQueryGate } from './usage-query-gate';
import { ADMIN_GROUP, FORMER_GROUP, NO_ROLE_GROUP, anonymousGroups, anonymousRoleGroups } from './usage-role-groups';

export interface UsageAnalyticsContext {
  organizationId: string;
  connectorId: string;
  toolId: string;
  toolName: string;
  userId?: string;
}

export interface Person {
  id: string;
  name: string | null;
  email: string;
  status: 'active' | 'deactivated' | 'former';
  isAdmin: boolean;
  roles: string[];
  /** Of the membership; not set for someone whose membership is gone. */
  joinedAt?: Date;
  deactivatedAt?: Date | null;
}

interface Totals {
  calls: number;
  errors: number;
}

/** What a caller sees. `seesPeople`: names are on, and this caller may see figures per person. */
interface Access {
  names: boolean;
  seesPeople: boolean;
  splits: UsageSplitChange[];
}

export interface GroupUsage extends Totals {
  /** The id of a group, NO_GROUP, or `null` for the small groups shown together. */
  id: string | null;
  name: string;
  people: number;
  activeUsers: number;
  /** Active days of all its people, added up. */
  activeDays: number;
  /** Without figures per person: only connectors enough people used. */
  rows: UserConnectorMonthUsageRow[];
}

/** The order "Person 1", "Person 2" are numbered in. Rows that are still equal have the same figures. */
export const byUsage = (a: UserUsageRow, b: UserUsageRow) =>
  b.calls - a.calls || b.days - a.days || b.errors - a.errors || b.bulk_days - a.bulk_days || b.bulk_calls - a.bulk_calls;

/** A report must not hold a database connection longer than this. */
const STATEMENT_TIMEOUT_MS = 5_000;
/** How long a query waits while another process computes a report for the same workspace, and how often it looks. */
const LOCK_WAIT_MS = 6_000;
const LOCK_RETRY_MS = 150;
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
  private readonly logger = new Logger(UsageAnalyticsEngine.name);
  private readonly gate = new UsageQueryGate();

  constructor(
    private readonly prisma: PrismaService,
    private readonly roles: RolesService,
    private readonly settings: UsageAnalyticsSettingsService,
    private readonly deployment: DeploymentService,
  ) {}

  async execute(method: unknown, params: Record<string, unknown>, ctx: UsageAnalyticsContext): Promise<unknown> {
    return this.guarded(() => this.run(method, params, ctx));
  }

  /** Passes on only what the reports say themselves, never an error of the database. */
  async guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (e instanceof UsageAnalyticsError || e instanceof HttpException) throw e;
      this.logger.error(`Usage report failed: ${(e as Error)?.message ?? e}`);
      throw new UsageAnalyticsUnavailableError('The usage report could not be computed. Try again later.');
    }
  }

  private async run(method: unknown, params: Record<string, unknown>, ctx: UsageAnalyticsContext): Promise<unknown> {
    if (!isUsageAnalyticsMethod(method) || ctx.toolName !== method) {
      throw new UsageAnalyticsError('This Usage Analytics tool was changed. An administrator can delete the connector and add it again on the Analytics page.');
    }
    const access = await this.authorize(ctx);
    const deliver = await this.report(method, params, ctx, access).then(
      (answer) => () => answer,
      (e: unknown) => () => { throw e; },
    );
    // A report can wait and compute for many seconds. What was switched off or
    // taken away meanwhile applies to it as well, also to a refusal: one lists
    // the e-mail addresses of people with the same name.
    const now = await this.authorize(ctx);
    if (now.names !== access.names || now.seesPeople !== access.seesPeople || JSON.stringify(now.splits) !== JSON.stringify(access.splits)) {
      throw new UsageAnalyticsUnavailableError('What you may see was changed while the report was computed. Try again.');
    }
    return deliver();
  }

  private report(
    method: UsageAnalyticsMethod,
    params: Record<string, unknown>,
    ctx: UsageAnalyticsContext,
    { seesPeople, names, splits }: Access,
  ): Promise<unknown> {
    switch (method) {
      case 'usage_overview':
        return this.overview(ctx.organizationId, params);
      case 'usage_by_connector':
        return this.byConnector(ctx.organizationId, params, names);
      case 'usage_by_role':
        return seesPeople ? this.byRole(ctx.organizationId, params) : this.byRoleWithoutPeople(ctx.organizationId, params, { names, splits });
      case 'usage_by_group':
        return this.byGroup(ctx.organizationId, params, { seesPeople, names, splits });
      case 'usage_trend':
        return this.trend(ctx.organizationId, params, { seesPeople, names });
      case 'usage_by_person':
        return names ? this.byPerson(ctx.organizationId, params) : this.byUnnamedPerson(ctx.organizationId, params);
    }
  }

  // ── Access ────────────────────────────────────────────────────────────────

  private async authorize(ctx: UsageAnalyticsContext): Promise<Access> {
    if (!ctx.userId) {
      throw new UsageAnalyticsError(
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
      throw new UsageAnalyticsError(
        'The Usage Analytics connector must belong to a workspace administrator. An administrator can take it over on the Analytics page.',
      );
    }
    const { enabled, names, splits } = await this.settings.get(ctx.organizationId);
    if (!enabled) {
      throw new UsageAnalyticsError('Usage reports are switched off in this workspace. An administrator can switch them on on the Analytics page.');
    }
    // null: no role limits this user. That is an administrator, or a member
    // without a role, who has no access to these tools.
    const allowed = await this.roles.getAllowedToolIds(ctx.userId, ctx.organizationId);
    if (allowed === null ? !(await this.roles.isWorkspaceAdmin(ctx.userId, ctx.organizationId)) : !allowed.includes(ctx.toolId)) {
      throw new UsageAnalyticsError(
        'Access denied: Usage Analytics is for workspace administrators and members whose role lists this tool.',
      );
    }
    const personTool = tool.connector.tools.some((t) => allowed === null || allowed.includes(t.id));
    return { names, seesPeople: names && personTool, splits };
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
      const rows = await this.query<UserUsageRow>(organizationId, usageByUserQuery(organizationId, p));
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

  private async byConnector(organizationId: string, params: Record<string, unknown>, names: boolean) {
    const period = parsePeriod(params);
    const byTool = params.group_by === 'tool';
    const limit = clamp(params.limit, 50, 1, 200);
    const connectorId = await this.connectorId(organizationId, params.connector);
    const rows = await this.query<ConnectorUsageRow>(
      organizationId,
      usageByConnectorQuery(organizationId, period, { byTool, connectorId, limit: limit + 1 }),
    );
    return {
      period,
      rows: rows.slice(0, limit).map((r) => ({
        connector: label(connectorLabel(r), names),
        connector_id: r.connector_id,
        ...(byTool ? { tool: r.tool_name === null ? null : label(r.tool_name, names) } : {}),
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
    const rows = await this.query<TrendRow>(organizationId, usageTrendQuery(organizationId, period, interval, { connectorId, userId: person?.id }));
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

  private async byRole(organizationId: string, params: Record<string, unknown>) {
    const period = parsePeriod(params);
    const byConnector = params.by_connector === true;
    const rows = await this.query<UserConnectorUsageRow>(organizationId, usageByUserAndConnectorQuery(organizationId, period));
    const people = await this.people(organizationId, rows.map((r) => r.user_id));

    // The people of each group. Someone with several roles is in several.
    const groups = new Map<string, Set<string>>();
    const add = (group: string, id: string) => groups.set(group, (groups.get(group) ?? new Set()).add(id));
    for (const p of people.values()) {
      if (p.status !== 'active') add(FORMER_GROUP, p.id);
      else if (p.roles.length) p.roles.forEach((role) => add(role, p.id));
      else add(p.isAdmin ? ADMIN_GROUP : NO_ROLE_GROUP, p.id);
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
      note: 'A person with several roles counts in each of them. "people" is the current assignment, not the one at the time of the calls.',
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  /** The role report for a caller without figures per person: see anonymousRoleGroups. */
  private async byRoleWithoutPeople(organizationId: string, params: Record<string, unknown>, { names, splits }: Pick<Access, 'names' | 'splits'>) {
    const { months, ...period } = await this.monthsBy('role', organizationId, params, splits);
    const rows = await this.query<UserConnectorMonthUsageRow>(organizationId, usageByUserConnectorAndMonthQuery(organizationId, period));
    const people = await this.people(organizationId, rows.map((r) => r.user_id));
    const groups = anonymousRoleGroups(people.values(), rows, months);
    const result = groups.map((g) => {
      const active = new Set(g.rows.map((r) => r.user_id)).size;
      const own = sum(g.rows);
      return {
        role: g.name === null ? '(small roles, together)' : label(g.name, names),
        people: g.members.size,
        active_users: active,
        active_share_percent: percent(active, g.members.size),
        ...figures(own, active),
        ...(params.by_connector === true && g.name !== null
          ? { connectors: connectorShares(g.rows.filter((r) => r.connector_id !== null && g.connectorIds.has(r.connector_id)), own.calls, names) }
          : {}),
      };
    });
    result.sort((a, b) => b.calls - a.calls || a.role.localeCompare(b.role));
    return {
      period,
      rows: result,
      total: sum(rows),
      calls_without_user: sum(rows.filter((r) => r.user_id === null)).calls,
      note:
        'This user gets no figures per person. Each person counts once, in the smallest of their roles as assigned today. ' +
        `Roles with fewer than ${USAGE_MIN_GROUP} active people in a month of the period are shown together.` +
        (params.by_connector === true
          ? ` Connectors are listed when at least ${USAGE_MIN_GROUP} people of the role used them, with their share of its calls to the nearest 5 percent.`
          : ''),
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  /** The period of a report by role or by group without figures per person. One split of the same people per month: see UsageSplit. */
  private async monthsBy(split: UsageSplit, organizationId: string, params: Record<string, unknown>, splits: UsageSplitChange[]) {
    const period = await this.wholeMonths(organizationId, params, `Without figures per person, usage_by_${split}`);
    const refusal = splitRefusal(splits, split, period.months);
    if (refusal) throw new UsageAnalyticsInputError(refusal.other ? `${refusal.message} Use usage_by_${refusal.other} for that month.` : refusal.message);
    return period;
  }

  private async byGroup(organizationId: string, params: Record<string, unknown>, { seesPeople, names, splits }: Access) {
    const byConnector = params.by_connector === true;
    const { from, to, days } = seesPeople
      ? parsePeriod(params)
      : await this.monthsBy('group', organizationId, params, splits);
    const period = { from, to, days };
    const { groups, total, withoutUser, anyGroup } = await this.groupUsage(organizationId, period, { seesPeople, names });
    return {
      period,
      rows: groups.map((g) => ({
        group: g.name,
        people: g.people,
        active_users: g.activeUsers,
        active_share_percent: percent(g.activeUsers, g.people),
        ...figures(g, g.activeUsers),
        average_active_days: g.activeUsers ? round1(g.activeDays / g.activeUsers) : 0,
        ...(!byConnector || g.id === null
          ? {}
          : { connectors: seesPeople ? connectorsOf(g.rows) : connectorShares(g.rows, g.calls, names) }),
      })),
      total,
      calls_without_user: withoutUser.calls,
      note:
        'In each month a person counts in the group they had at its end; who changed group in the period counts in both.' +
        (anyGroup ? '' : ' No groups are set up in this workspace. An administrator does that under Settings, Users.') +
        (seesPeople
          ? ''
          : ` This user gets no figures per person: groups with fewer than ${USAGE_MIN_GROUP} active people in a month of the period are shown together.` +
            (byConnector
              ? ` Connectors are listed when at least ${USAGE_MIN_GROUP} people of the group used them, with their share of its calls to the nearest 5 percent.`
              : '')),
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  /**
   * Usage per group, most used first. Without figures per person the period
   * must be complete months, and small groups are put together by
   * `anonymousGroups`; groups are told apart by their id there, because a new
   * name must not change which ones are put together.
   */
  async groupUsage(
    organizationId: string,
    period: UsagePeriod,
    { seesPeople, names, only = {} }: { seesPeople: boolean; names: boolean; only?: UsageFilter },
  ): Promise<{ groups: GroupUsage[]; total: Totals; withoutUser: Totals; anyGroup: boolean }> {
    const history = await readGroupHistory(this.prisma, organizationId);
    const rows = await this.query<UserConnectorMonthUsageRow>(organizationId, usageByUserConnectorAndMonthQuery(organizationId, period, only));
    const days = await this.query<UserMonthDaysRow>(organizationId, activeDaysByUserAndMonthQuery(organizationId, period, only));
    const groupOf = (userId: string, month: string) => history.at(userId, month) ?? NO_GROUP;
    const months = monthsOf(period);

    const members = new Map<string, Set<string>>();
    const byGroup = new Map<string, UserConnectorMonthUsageRow[]>();
    const add = (group: string, userId: string) => {
      members.set(group, (members.get(group) ?? new Set()).add(userId));
      if (!byGroup.has(group)) byGroup.set(group, []);
    };
    for (const p of (await this.people(organizationId, [])).values()) {
      for (const m of months) {
        // As it was then, so that somebody who leaves later changes no old report.
        if (p.joinedAt! < m.until && (!p.deactivatedAt || p.deactivatedAt >= m.from)) add(groupOf(p.id, m.month), p.id);
      }
    }
    for (const r of rows) {
      if (r.user_id === null) continue;
      const group = groupOf(r.user_id, r.month);
      add(group, r.user_id);
      byGroup.get(group)!.push(r);
    }
    const activeDays = new Map(days.map((d) => [`${d.month} ${d.user_id}`, d.days]));

    const shown = seesPeople
      ? [...byGroup].map(([name, own]) => ({ name, members: members.get(name)!, rows: own, connectorIds: null }))
      : anonymousGroups(members, byGroup, months.map((m) => m.month));
    const chosen = only.groups?.chosen;
    const groups = shown
      .filter((g) => !chosen || (g.name !== null && chosen.includes(g.name)))
      .map((g): GroupUsage => {
        const personMonths = new Set(g.rows.map((r) => `${r.month} ${r.user_id}`));
        return {
          id: g.name,
          name: g.name === null ? '(small groups, together)' : g.name === NO_GROUP ? '(no group)' : label(history.name(g.name) ?? '(deleted group)', names),
          people: g.members.size,
          activeUsers: new Set(g.rows.map((r) => r.user_id)).size,
          ...sum(g.rows),
          activeDays: [...personMonths].reduce((n, key) => n + (activeDays.get(key) ?? 0), 0),
          rows: g.connectorIds ? g.rows.filter((r) => r.connector_id !== null && g.connectorIds.has(r.connector_id)) : g.rows,
        };
      })
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
    return {
      groups,
      total: sum(rows),
      withoutUser: sum(rows.filter((r) => r.user_id === null)),
      anyGroup: history.groups.length > 0,
    };
  }

  private async byPerson(organizationId: string, params: Record<string, unknown>) {
    const period = parsePeriod(params);
    const history = await readGroupHistory(this.prisma, organizationId);
    const limit = clamp(params.limit, 200, 1, 500);
    const offset = clamp(params.offset, 0, 0, 1_000_000);
    const usage = await this.query<UserUsageRow>(organizationId, usageByUserQuery(organizationId, period));
    const people = await this.people(organizationId, usage.map((r) => r.user_id));
    const byUser = new Map(usage.map((r) => [r.user_id, r]));
    const list = [...people.values()]
      .map((p) => ({ person: p, usage: byUser.get(p.id) }))
      .filter((x) => x.usage || (params.include_inactive !== false && x.person.status === 'active'))
      .sort((a, b) => (b.usage?.calls ?? 0) - (a.usage?.calls ?? 0) || a.person.email.localeCompare(b.person.email));
    const page = list.slice(offset, offset + limit);

    const connectors = new Map<string, UserConnectorUsageRow[]>();
    if (params.by_connector === true) {
      for (const r of await this.query<UserConnectorUsageRow>(organizationId, usageByUserAndConnectorQuery(organizationId, period))) {
        if (r.user_id) connectors.set(r.user_id, [...(connectors.get(r.user_id) ?? []), r]);
      }
    }
    return {
      period,
      people: page.map(({ person, usage: u }) => ({
        name: person.name,
        email: person.email || null,
        status: person.status,
        roles: person.roles,
        // At the end of the period.
        group: history.name(history.at(person.id, period.to.slice(0, 7))),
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
   * are left out too, because each of them can point to one person. Complete
   * months only: the figures tell which "Person N" of two answers is the same
   * one, so with free days a person could be followed from day to day.
   */
  private async byUnnamedPerson(organizationId: string, params: Record<string, unknown>) {
    const { months: _months, ...period } = await this.wholeMonths(organizationId, params, 'While user names are switched off, usage_by_person');
    const limit = clamp(params.limit, 200, 1, 500);
    const offset = clamp(params.offset, 0, 0, 1_000_000);
    const usage = await this.query<UserUsageRow>(organizationId, usageByUserQuery(organizationId, period));
    const list = usage
      .filter((r) => r.user_id !== null)
      .sort(byUsage);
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
        'User names are switched off in this workspace. The numbers of the people are only their rank in this answer. ' +
        'These are still the figures of single people, not anonymous ones: someone who knows how a colleague works may ' +
        'recognize them. Only people with a call in the period are listed.',
      ...(await this.storedSince(organizationId, period.from)),
    };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  async wholeMonths(organizationId: string, params: Record<string, unknown>, report: string) {
    const workspaceDays = await this.settings.workspaceRetentionDays(organizationId);
    return parseWholeMonths(params, report, callRetentionDays(this.deployment.isCloud(), workspaceDays));
  }

  /**
   * One usage query at a time per workspace: in this process through the gate,
   * across processes through a lock in PostgreSQL. A query that does not get
   * the lock gives its connection back before it tries again.
   */
  query<T>(organizationId: string, sql: Prisma.Sql): Promise<T[]> {
    return this.gate.run(organizationId, async () => {
      const giveUp = Date.now() + LOCK_WAIT_MS;
      for (;;) {
        const rows = await this.prisma.$transaction(async (tx) => {
          const [lock] = await tx.$queryRaw<Array<{ taken: boolean }>>`
            SELECT pg_try_advisory_xact_lock(hashtextextended(${`usage-analytics:${organizationId}`}, 0)) AS taken`;
          if (!lock.taken) return null;
          await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
          return tx.$queryRaw<T[]>(sql);
        }, { timeout: STATEMENT_TIMEOUT_MS + 2_000 }).catch((e: unknown) => {
          if (isStatementTimeout(e)) {
            throw new UsageAnalyticsUnavailableError('The usage report took too long. Choose a shorter period.');
          }
          throw e;
        });
        if (rows) return rows;
        if (Date.now() > giveUp) {
          throw new UsageAnalyticsUnavailableError('Another usage report of this workspace is being computed. Try again in a moment.');
        }
        await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
      }
    });
  }

  /** The members of the workspace, plus the people behind `userIds` who left it. */
  async people(organizationId: string, userIds: Array<string | null>): Promise<Map<string, Person>> {
    const members = await this.prisma.organizationMember.findMany({
      where: { organizationId },
      select: { role: true, joinedAt: true, deactivatedAt: true, user: { select: { id: true, name: true, email: true } } },
    });
    const people = new Map<string, Person>();
    for (const m of members) {
      people.set(m.user.id, {
        ...m.user,
        status: m.deactivatedAt ? 'deactivated' : 'active',
        isAdmin: m.role === 'ADMIN',
        roles: [],
        joinedAt: m.joinedAt,
        deactivatedAt: m.deactivatedAt,
      });
    }
    const left = [...new Set(userIds)].filter((id): id is string => id !== null && !people.has(id));
    if (left.length) {
      // Not by name: an account belongs to its owner, not to the workspace,
      // and may have another name and address since they left.
      for (const id of left) people.set(id, { id, name: 'Former member', email: '', status: 'former', isAdmin: false, roles: [] });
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
    const usage = await this.query<UserUsageRow>(organizationId, usageByUserQuery(organizationId, period));
    const people = [...(await this.people(organizationId, usage.map((r) => r.user_id))).values()].filter((p) => p.status !== 'former');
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

  async storedSince(organizationId: string, from: string) {
    const [row] = await this.query<{ day: string | null }>(organizationId, oldestCallQuery(organizationId));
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

/** Connector, tool and role names are free text. While user names are off, an e-mail address in one is not shown. */
export function label(text: string, names: boolean): string {
  return names || !text.includes('@') ? text : text.split(/(\s+)/).map((word) => (word.includes('@') ? '(e-mail address)' : word)).join('');
}

/** PostgreSQL 57014: canceled because of statement_timeout. */
function isStatementTimeout(e: unknown): boolean {
  const err = e as { message?: unknown; meta?: unknown } | null;
  return /\b57014\b|statement timeout/.test(`${String(err?.message ?? '')} ${JSON.stringify(err?.meta ?? null)}`);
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

/** Rounded, so that the rest of the group's calls says nothing exact about a connector that is left out. */
function connectorShares(rows: UserConnectorUsageRow[], calls: number, names: boolean) {
  return connectorsOf(rows).map((c) => ({
    connector: label(c.connector, names),
    share_of_calls_percent_about: Math.round((c.calls / calls) * 20) * 5,
  }));
}

/** First day of every interval that touches the period, as date_trunc names it. */
export function intervalStarts(period: UsagePeriod, interval: UsageInterval): string[] {
  const d = new Date(`${period.from}T00:00:00Z`);
  if (interval === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (interval === 'month') d.setUTCDate(1);
  const starts: string[] = [];
  // Compared as numbers: as text, a day after the year 9999 comes before every other one.
  const end = Date.parse(`${period.to}T00:00:00Z`);
  while (d.getTime() <= end) {
    starts.push(d.toISOString().slice(0, 10));
    if (interval === 'month') d.setUTCMonth(d.getUTCMonth() + 1);
    else d.setUTCDate(d.getUTCDate() + (interval === 'week' ? 7 : 1));
  }
  return starts;
}
