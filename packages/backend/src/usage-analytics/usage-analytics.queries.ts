import { Prisma } from '../generated/prisma/client';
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
function scope(organizationId: string, period: UsagePeriod, connectorId?: string): Prisma.Sql {
  const connector = connectorId === undefined ? Prisma.empty : Prisma.sql`AND ti.connector_id = ${connectorId}`;
  return Prisma.sql`
    ti.organization_id = ${organizationId}
    AND ti.created_at >= ${period.from}::date
    AND ti.created_at < (${period.to}::date + 1)
    ${connector}`;
}

const CALLS = Prisma.sql`COALESCE(SUM(ti.repeat_count), 0)::int AS calls`;
const ERRORS = Prisma.sql`COALESCE(SUM(ti.repeat_count) FILTER (WHERE ti.status::text <> 'SUCCESS'), 0)::int AS errors`;

export interface UserUsageRow {
  user_id: string | null;
  calls: number;
  errors: number;
  days: number;
  last_day: string;
}

/** One row per person; `user_id` null holds the calls made without a user. */
export function usageByUserQuery(organizationId: string, period: UsagePeriod): Prisma.Sql {
  return Prisma.sql`
    SELECT ti.user_id, ${CALLS}, ${ERRORS},
      COUNT(DISTINCT ti.created_at::date)::int AS days,
      to_char(MAX(ti.created_at), 'YYYY-MM-DD') AS last_day
    FROM tool_invocations ti
    WHERE ${scope(organizationId, period)}
    GROUP BY ti.user_id`;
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
      FROM tool_invocations ti
      WHERE ${scope(organizationId, period)}
      GROUP BY ti.user_id, ti.connector_id
    ) u
    LEFT JOIN connectors c ON c.id = u.connector_id AND c.organization_id = ${organizationId}`;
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
      FROM tool_invocations ti
      WHERE ${scope(organizationId, period, opts.connectorId)}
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
  connectorId?: string,
): Prisma.Sql {
  return Prisma.sql`
    SELECT to_char(b.bucket, 'YYYY-MM-DD') AS start, b.calls, b.errors, b.active_users
    FROM (
      SELECT date_trunc(${interval}::text, ti.created_at) AS bucket, ${CALLS}, ${ERRORS},
        COUNT(DISTINCT ti.user_id)::int AS active_users
      FROM tool_invocations ti
      WHERE ${scope(organizationId, period, connectorId)}
      GROUP BY 1
    ) b
    ORDER BY b.bucket`;
}

/** The day of the oldest stored call (Cloud deletes old ones). */
export function oldestCallQuery(organizationId: string): Prisma.Sql {
  return Prisma.sql`
    SELECT to_char(MIN(ti.created_at), 'YYYY-MM-DD') AS day
    FROM tool_invocations ti
    WHERE ti.organization_id = ${organizationId}`;
}
