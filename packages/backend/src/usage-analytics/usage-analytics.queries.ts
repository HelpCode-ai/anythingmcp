import { Prisma } from '../generated/prisma/client';
import { USAGE_BULK_CALLS } from './usage-analytics-builtins';
import { NO_GROUP, type GroupFilter } from './usage-groups';
import type { UsagePeriod } from './usage-period';

/**
 * SQL of the Usage Analytics tools. Every query is scoped by the denormalized
 * `organization_id` column and a day range, the index
 * (organization_id, created_at). No query reads `input`, `output`, `error` or
 * `intent`.
 *
 * `created_at` is a UTC `timestamp without time zone`: comparing it with a
 * `::date` is a comparison in UTC whatever the session time zone is. A stored
 * row stands for `repeat_count` calls.
 */
export interface UsageFilter {
  connectorId?: string;
  userId?: string;
  connectorIds?: string[];
  userIds?: string[];
  /** Calls count for the group their user had in that month. Calls without a user are in no group, not in "without a group". */
  groups?: GroupFilter;
}

/** The calls of a query: FROM and WHERE. */
function calls(organizationId: string, period: UsagePeriod, only: UsageFilter = {}): Prisma.Sql {
  const connector = only.connectorId === undefined ? Prisma.empty : Prisma.sql`AND ti.connector_id = ${only.connectorId}`;
  const user = only.userId === undefined ? Prisma.empty : Prisma.sql`AND ti.user_id = ${only.userId}`;
  const connectors = only.connectorIds === undefined ? Prisma.empty : Prisma.sql`AND ti.connector_id = ANY(${only.connectorIds}::text[])`;
  const users = only.userIds === undefined ? Prisma.empty : Prisma.sql`AND ti.user_id = ANY(${only.userIds}::text[])`;
  const spans = only.groups?.spans;
  // The spans of one person do not overlap, so no call is counted twice.
  const group = !spans
    ? Prisma.empty
    : Prisma.sql`LEFT JOIN unnest(${spans.users}::text[], ${spans.from}::date[], ${spans.until}::date[], ${spans.groups}::text[])
        AS span(person, first_day, until_day, group_id)
      ON span.person = ti.user_id AND ti.created_at >= span.first_day AND ti.created_at < span.until_day`;
  const groups = !only.groups
    ? Prisma.empty
    : Prisma.sql`AND ti.user_id IS NOT NULL AND COALESCE(span.group_id, ${NO_GROUP}) = ANY(${only.groups.chosen}::text[])`;
  return Prisma.sql`
    FROM tool_invocations ti
    ${group}
    WHERE ti.organization_id = ${organizationId}
    AND ti.created_at >= ${period.from}::date
    AND ti.created_at < (${period.to}::date + 1)
    ${connector}
    ${user}
    ${connectors}
    ${users}
    ${groups}`;
}

const CALLS = Prisma.sql`COALESCE(SUM(ti.repeat_count), 0)::int AS calls`;
const ERRORS = Prisma.sql`COALESCE(SUM(ti.repeat_count) FILTER (WHERE ti.status::text <> 'SUCCESS'), 0)::int AS errors`;

export interface UserUsageRow {
  user_id: string | null;
  calls: number;
  errors: number;
  days: number;
  last_day: string;
  /** Days with more than USAGE_BULK_CALLS calls, and the calls of those days. */
  bulk_days: number;
  bulk_calls: number;
}

/** One row per person; `user_id` null holds the calls made without a user. */
export function usageByUserQuery(organizationId: string, period: UsagePeriod): Prisma.Sql {
  return Prisma.sql`
    SELECT d.user_id, SUM(d.calls)::int AS calls, SUM(d.errors)::int AS errors,
      COUNT(*)::int AS days,
      to_char(MAX(d.day), 'YYYY-MM-DD') AS last_day,
      COUNT(*) FILTER (WHERE d.calls > ${USAGE_BULK_CALLS}::int)::int AS bulk_days,
      COALESCE(SUM(d.calls) FILTER (WHERE d.calls > ${USAGE_BULK_CALLS}::int), 0)::int AS bulk_calls
    FROM (
      SELECT ti.user_id, ti.created_at::date AS day, ${CALLS}, ${ERRORS}
      ${calls(organizationId, period)}
      GROUP BY 1, 2
    ) d
    GROUP BY d.user_id`;
}

export interface UserConnectorUsageRow {
  user_id: string | null;
  connector_id: string | null;
  connector_name: string | null;
  calls: number;
  errors: number;
}

export function usageByUserAndConnectorQuery(organizationId: string, period: UsagePeriod): Prisma.Sql {
  return Prisma.sql`
    SELECT u.*, c.name AS connector_name
    FROM (
      SELECT ti.user_id, ti.connector_id, ${CALLS}, ${ERRORS}
      ${calls(organizationId, period)}
      GROUP BY ti.user_id, ti.connector_id
    ) u
    LEFT JOIN connectors c ON c.id = u.connector_id AND c.organization_id = ${organizationId}`;
}

export interface UserConnectorMonthUsageRow extends UserConnectorUsageRow {
  /** YYYY-MM */
  month: string;
}

export function usageByUserConnectorAndMonthQuery(organizationId: string, period: UsagePeriod, only: UsageFilter = {}): Prisma.Sql {
  return Prisma.sql`
    SELECT u.user_id, u.connector_id, to_char(u.month, 'YYYY-MM') AS month, u.calls, u.errors, c.name AS connector_name
    FROM (
      SELECT ti.user_id, ti.connector_id, date_trunc('month', ti.created_at) AS month, ${CALLS}, ${ERRORS}
      ${calls(organizationId, period, only)}
      GROUP BY 1, 2, 3
    ) u
    LEFT JOIN connectors c ON c.id = u.connector_id AND c.organization_id = ${organizationId}`;
}

export interface UserMonthDaysRow {
  user_id: string | null;
  /** YYYY-MM */
  month: string;
  days: number;
}

export function activeDaysByUserAndMonthQuery(organizationId: string, period: UsagePeriod, only: UsageFilter = {}): Prisma.Sql {
  return Prisma.sql`
    SELECT ti.user_id, to_char(ti.created_at, 'YYYY-MM') AS month, COUNT(DISTINCT ti.created_at::date)::int AS days
    ${calls(organizationId, period, only)}
    GROUP BY 1, 2`;
}

export interface ConnectorUsageRow {
  connector_id: string | null;
  connector_name: string | null;
  tool_name: string | null;
  calls: number;
  errors: number;
  active_users: number;
}

export function usageByConnectorQuery(
  organizationId: string,
  period: UsagePeriod,
  opts: { byTool: boolean; connectorId?: string; limit: number },
): Prisma.Sql {
  const tool = opts.byTool ? Prisma.sql`, ti.tool_id` : Prisma.empty;
  const toolName = opts.byTool ? Prisma.sql`t.name` : Prisma.sql`NULL::text`;
  const toolJoin = opts.byTool ? Prisma.sql`LEFT JOIN mcp_tools t ON t.id = u.tool_id` : Prisma.empty;
  return Prisma.sql`
    SELECT u.connector_id, c.name AS connector_name, ${toolName} AS tool_name, u.calls, u.errors, u.active_users
    FROM (
      SELECT ti.connector_id ${tool}, ${CALLS}, ${ERRORS}, COUNT(DISTINCT ti.user_id)::int AS active_users
      ${calls(organizationId, period, opts)}
      GROUP BY ti.connector_id ${tool}
    ) u
    LEFT JOIN connectors c ON c.id = u.connector_id AND c.organization_id = ${organizationId}
    ${toolJoin}
    ORDER BY u.calls DESC, c.name, tool_name
    LIMIT ${opts.limit}`;
}

export type UsageInterval = 'day' | 'week' | 'month';

export interface TrendRow {
  start: string;
  calls: number;
  errors: number;
  active_users: number;
}

/** `date_trunc('week')` starts on Monday. Intervals without a call have no row. */
export function usageTrendQuery(
  organizationId: string,
  period: UsagePeriod,
  interval: UsageInterval,
  only: UsageFilter = {},
): Prisma.Sql {
  return Prisma.sql`
    SELECT to_char(b.bucket, 'YYYY-MM-DD') AS start, b.calls, b.errors, b.active_users
    FROM (
      SELECT date_trunc(${interval}::text, ti.created_at) AS bucket, ${CALLS}, ${ERRORS},
        COUNT(DISTINCT ti.user_id)::int AS active_users
      ${calls(organizationId, period, only)}
      GROUP BY 1
    ) b
    ORDER BY b.bucket`;
}

export function usageTotalsQuery(organizationId: string, period: UsagePeriod, only: UsageFilter = {}): Prisma.Sql {
  return Prisma.sql`
    SELECT ${CALLS}, ${ERRORS}, COUNT(DISTINCT ti.user_id)::int AS active_users
    ${calls(organizationId, period, only)}`;
}

export interface UsageReportRow {
  day: string | null;
  user_id: string | null;
  connector_id: string | null;
  connector_name: string | null;
  calls: number;
  errors: number;
  active_users: number;
  active_days: number;
  /** Rows of the whole report, not of this page. */
  total_rows: number;
}

/** The table of the report page: one row per chosen combination of day, person and connector. */
export function usageReportQuery(
  organizationId: string,
  period: UsagePeriod,
  opts: { by: { day: boolean; person: boolean; connector: boolean }; only: UsageFilter; limit: number; offset: number },
): Prisma.Sql {
  const { by } = opts;
  const day = by.day ? Prisma.sql`ti.created_at::date` : Prisma.sql`NULL::date`;
  const person = by.person ? Prisma.sql`ti.user_id` : Prisma.sql`NULL::text`;
  const connector = by.connector ? Prisma.sql`ti.connector_id` : Prisma.sql`NULL::text`;
  return Prisma.sql`
    SELECT to_char(u.day, 'YYYY-MM-DD') AS day, u.user_id, u.connector_id, c.name AS connector_name,
      u.calls, u.errors, u.active_users, u.active_days, u.total_rows
    FROM (
      SELECT ${day} AS day, ${person} AS user_id, ${connector} AS connector_id, ${CALLS}, ${ERRORS},
        COUNT(DISTINCT ti.user_id)::int AS active_users,
        COUNT(DISTINCT ti.created_at::date)::int AS active_days,
        COUNT(*) OVER ()::int AS total_rows
      ${calls(organizationId, period, opts.only)}
      GROUP BY 1, 2, 3
      ORDER BY 1 DESC, calls DESC, 2, 3
      LIMIT ${opts.limit} OFFSET ${opts.offset}
    ) u
    LEFT JOIN connectors c ON c.id = u.connector_id AND c.organization_id = ${organizationId}
    ORDER BY u.day DESC, u.calls DESC, u.user_id, u.connector_id`;
}

/** The day of the oldest stored call (Cloud deletes old ones). */
export function oldestCallQuery(organizationId: string): Prisma.Sql {
  return Prisma.sql`
    SELECT to_char(MIN(ti.created_at), 'YYYY-MM-DD') AS day
    FROM tool_invocations ti
    WHERE ti.organization_id = ${organizationId}`;
}
