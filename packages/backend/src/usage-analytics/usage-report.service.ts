import { BadRequestException, ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { RolesService } from '../roles/roles.service';
import { UsageAnalyticsEngine, byUsage, label } from './usage-analytics.engine';
import {
  usageByUserQuery,
  usageReportQuery,
  usageTotalsQuery,
  usageTrendQuery,
  type TrendRow,
  type UsageFilter,
  type UsageReportRow,
  type UserUsageRow,
} from './usage-analytics.queries';
import { UsageAnalyticsSettingsService, splitRefusal, type UsageAnalyticsSettings } from './usage-analytics-settings';
import { readGroupHistory } from './usage-groups';
import { UsageAnalyticsInputError, UsageAnalyticsUnavailableError, parsePeriod, type UsagePeriod } from './usage-period';
import { toCsv } from './usage-report.csv';
import type { UsageReportExportDto, UsageReportFilterDto, UsageReportQueryDto, UsageReportView } from './usage-report.dto';

export const USAGE_REPORT_DEFAULT_ROWS = 50;
/** A larger export is refused, never cut. */
export const USAGE_REPORT_EXPORT_MAX_ROWS = 50_000;

const NO_USER = 'no-user';

/** The administrator who asks, as the controller let them in. */
interface Reader {
  sub: string;
  organizationId: string;
}

/** The settings a report is computed with. */
type Shown = Pick<UsageAnalyticsSettings, 'names' | 'split' | 'splits'>;

interface Prepared {
  names: boolean;
  period: UsagePeriod;
  view: UsageReportView;
  only: UsageFilter;
}

export interface ReportRow {
  /** `detail` only. */
  day?: string;
  /** Not while user names are off, except as a rank in the `person` view. `null`: calls made without a user. */
  person?: { id?: string; name: string; email?: string } | null;
  /**
   * The group of a `group` row: its id, `none` for people without one,
   * `no-user` for calls made without a user, or `null` for the small groups
   * shown together. In the `person` view the group
   * at the end of the period; `null` without one, not set while names are off.
   */
  group?: { id: string | null; name: string } | null;
  connector?: { id: string | null; name: string };
  calls: number;
  errors: number;
  /** In the `group` view added up over its people. */
  activeDays?: number;
  activeUsers?: number;
  /** `group` only: how many people are in it. */
  people?: number;
}

/**
 * The report page (#2249): the figures of the Usage Analytics tools, from the
 * same queries, for administrators in the dashboard. The controller checks the
 * caller; the two switches are checked here, for every route.
 */
@Injectable()
export class UsageReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: UsageAnalyticsEngine,
    private readonly settings: UsageAnalyticsSettingsService,
    private readonly roles: RolesService,
  ) {}

  /** What the filters offer. No people while user names are off. */
  options(reader: Reader, query: { from?: string; to?: string }) {
    return this.answer(reader, (shown) => this.readOptions(reader.organizationId, query, shown));
  }

  report(reader: Reader, query: UsageReportQueryDto) {
    return this.answer(reader, (shown) => this.readReport(reader.organizationId, query, shown));
  }

  export(reader: Reader, query: UsageReportExportDto) {
    return this.answer(reader, (shown) => this.readExport(reader.organizationId, query, shown));
  }

  /**
   * Checks the switches, computes, and checks again: a report can wait and
   * compute for many seconds, and what was switched off or taken away
   * meanwhile applies to it as well. What the reports say about a failure
   * themselves becomes an HTTP answer; anything else is logged by the engine
   * and not passed on.
   */
  private async answer<T>({ sub, organizationId }: Reader, work: (shown: Shown) => Promise<T>): Promise<T> {
    try {
      return await this.engine.guarded(async () => {
        const shown = await this.shown(organizationId);
        const result = await work(shown);
        const now = await this.shown(organizationId);
        if (now.names !== shown.names || JSON.stringify(now.splits) !== JSON.stringify(shown.splits)) {
          throw new UsageAnalyticsUnavailableError('The settings of usage reports were changed while the report was computed. Try again.');
        }
        if (!(await this.roles.isWorkspaceAdmin(sub, organizationId))) {
          throw new ForbiddenException('Only workspace administrators can see usage reports.');
        }
        return result;
      });
    } catch (e) {
      if (e instanceof UsageAnalyticsInputError) throw new BadRequestException(e.message);
      if (e instanceof UsageAnalyticsUnavailableError) throw new ServiceUnavailableException(e.message);
      throw e;
    }
  }

  private async readOptions(organizationId: string, query: { from?: string; to?: string }, { names, split, splits }: Shown) {
    const period = parsePeriod({ from: query.from, to: query.to });
    const found = await this.prisma.connector.findMany({
      where: { organizationId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    const connectors = found.map((c) => ({ id: c.id, name: label(c.name, names) }));
    const { from, to } = period;
    // Which groups there are, not who is in them.
    const groups = (await readGroupHistory(this.prisma, organizationId)).groups.map((g) => ({ id: g.id, name: label(g.name, names) }));
    if (!names) return { names, split, splits, period: { from, to }, connectors, groups, people: [] };
    const usage = await this.engine.query<UserUsageRow>(organizationId, usageByUserQuery(organizationId, period));
    const people = [...(await this.engine.people(organizationId, usage.map((r) => r.user_id))).values()]
      // People who left have no name to choose them by. Their calls stay in the report.
      .filter((p) => p.status !== 'former')
      .map(({ id, name, email }) => ({ id, name: name?.trim() || email, email }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
    return { names, split, splits, period: { from, to }, connectors, groups, people };
  }

  private async readReport(organizationId: string, query: UsageReportQueryDto, shown: Shown) {
    const { names, split, splits } = shown;
    const prepared = await this.prepare(organizationId, query, shown);
    const { period, view, only } = prepared;
    const limit = query.limit ?? USAGE_REPORT_DEFAULT_ROWS;
    const offset = query.offset ?? 0;
    const [totals] = await this.engine.query<{ calls: number; errors: number; active_users: number }>(
      organizationId,
      usageTotalsQuery(organizationId, period, only),
    );
    const trend = await this.engine.query<TrendRow>(organizationId, usageTrendQuery(organizationId, period, 'day', only));
    const { rows, total } = await this.rows(organizationId, prepared, limit, offset);
    const { calls_stored_since } = await this.engine.storedSince(organizationId, period.from);
    const byDay = new Map(trend.map((r) => [r.start, r]));
    // How many people use a set of connectors, compared with each one alone,
    // tells which connectors one unnamed person uses, day by day.
    const activeUsers = (n: number) => (!names && (only.connectorIds?.length ?? 0) > 1 ? null : n);
    return {
      period,
      names,
      split,
      splits,
      view,
      totals: { calls: totals.calls, errors: totals.errors, activeUsers: activeUsers(totals.active_users) },
      daily: days(period).map((day) => {
        const r = byDay.get(day);
        return { day, calls: r?.calls ?? 0, errors: r?.errors ?? 0, activeUsers: activeUsers(r?.active_users ?? 0) };
      }),
      rows,
      totalRows: total,
      callsStoredSince: calls_stored_since,
    };
  }

  private async readExport(organizationId: string, query: UsageReportExportDto, shown: Shown) {
    const { names } = shown;
    const prepared = await this.prepare(organizationId, query, shown);
    const { rows, total } = await this.rows(organizationId, prepared, USAGE_REPORT_EXPORT_MAX_ROWS, 0);
    if (total > USAGE_REPORT_EXPORT_MAX_ROWS) {
      throw new BadRequestException(
        `The report has ${total} rows; an export holds at most ${USAGE_REPORT_EXPORT_MAX_ROWS}. Choose a shorter period or a filter.`,
      );
    }
    const { view, period } = prepared;
    const person = (r: ReportRow): Array<string | null> =>
      names ? [r.person?.name ?? '(without a user)', r.person?.email ?? null] : [r.person?.name ?? '(without a user)'];
    const personHeader = names ? ['name', 'email'] : ['person'];
    const table: Record<UsageReportView, { header: string[]; row: (r: ReportRow) => Array<string | number | null> }> = {
      person: {
        header: [...personHeader, ...(names ? ['group'] : []), 'calls', 'errors', 'active_days'],
        row: (r) => [...person(r), ...(names ? [r.group?.name ?? null] : []), r.calls, r.errors, r.activeDays ?? 0],
      },
      group: {
        header: ['group', 'people', 'active_users', 'calls', 'errors', 'active_days'],
        row: (r) => [r.group!.name, r.people ?? 0, r.activeUsers ?? 0, r.calls, r.errors, r.activeDays ?? 0],
      },
      connector: {
        header: ['connector', 'calls', 'errors', 'active_users'],
        row: (r) => [r.connector!.name, r.calls, r.errors, r.activeUsers ?? 0],
      },
      detail: {
        header: ['day', ...(names ? personHeader : []), 'connector', 'calls', 'errors'],
        row: (r) => [r.day!, ...(names ? person(r) : []), r.connector!.name, r.calls, r.errors],
      },
    };
    return {
      fileName: `usage-report-${view}-${period.from}-to-${period.to}.csv`,
      csv: toCsv(table[view].header, rows.map(table[view].row), query.separator === 'semicolon' ? ';' : ','),
      log: { from: period.from, to: period.to, view, names, rows: rows.length },
    };
  }

  /** Refused while the usage reports of the workspace are off. */
  private async shown(organizationId: string): Promise<Shown> {
    const { enabled, names, split, splits } = await this.settings.get(organizationId);
    if (!enabled) throw new ConflictException('Usage reports are switched off in this workspace.');
    return { names, split, splits };
  }

  private async prepare(organizationId: string, query: UsageReportFilterDto, { names, splits }: Shown): Promise<Prepared> {
    const view = query.view ?? 'person';
    if (!names && (query.people?.length || query.groups?.length)) {
      throw new BadRequestException('User names are switched off in this workspace, so a report cannot be limited to people or groups.');
    }
    const months = !names && (view === 'person' || view === 'group');
    // One connector at a time would show, rank by rank, what each unnamed person uses, and who the small groups are made of.
    if (months && query.connectors?.length) {
      throw new BadRequestException('While user names are switched off, the list of people or groups cannot be limited to connectors.');
    }
    const given = { from: query.from, to: query.to };
    return {
      names,
      view,
      period: months ? await this.wholeMonths(organizationId, given, view, splits) : parsePeriod(given),
      only: {
        ...(query.people?.length ? { userIds: query.people } : {}),
        ...(query.connectors?.length ? { connectorIds: query.connectors } : {}),
        ...(query.groups?.length ? { groups: (await readGroupHistory(this.prisma, organizationId)).filter(query.groups) } : {}),
      },
    };
  }

  /**
   * As in usage_by_person: with free days, the figures of an unnamed person
   * could be followed from day to day. And as in usage_by_group: with the
   * report by role on the same month, a role and a group could be subtracted
   * down to one person.
   */
  private async wholeMonths(organizationId: string, given: { from?: string; to?: string }, view: UsageReportView, splits: Shown['splits']): Promise<UsagePeriod> {
    const { from, to, days, months } = await this.engine.wholeMonths(organizationId, given, `While user names are switched off, the list of ${view === 'group' ? 'groups' : 'people'}`);
    const refusal = view === 'group' ? splitRefusal(splits, 'group', months) : null;
    if (refusal) throw new BadRequestException(refusal.message);
    return { from, to, days };
  }

  /** The people of usage_by_person without names, with the same numbers, then the calls made without a user. */
  private async unnamedPeople(organizationId: string, period: UsagePeriod): Promise<ReportRow[]> {
    const usage = await this.engine.query<UserUsageRow>(organizationId, usageByUserQuery(organizationId, period));
    const row = (person: ReportRow['person']) => (r: UserUsageRow): ReportRow => ({ person, calls: r.calls, errors: r.errors, activeDays: r.days });
    return [
      ...usage.filter((r) => r.user_id !== null).sort(byUsage).map((r, i) => row({ name: `Person ${i + 1}` })(r)),
      ...usage.filter((r) => r.user_id === null).map(row(null)),
    ];
  }

  private async rows(organizationId: string, p: Prepared, limit: number, offset: number): Promise<{ rows: ReportRow[]; total: number }> {
    if (p.view === 'person' && !p.names) {
      const all = await this.unnamedPeople(organizationId, p.period);
      return { rows: all.slice(offset, offset + limit), total: all.length };
    }
    if (p.view === 'group') {
      // Names are on for the administrators who read the page, or for nobody.
      const { groups, withoutUser } = await this.engine.groupUsage(organizationId, p.period, { seesPeople: p.names, names: p.names, only: p.only });
      const all = groups.map(({ id, name, people, activeUsers, activeDays, calls, errors }): ReportRow => ({
        group: { id, name }, people, activeUsers, activeDays, calls, errors,
      }));
      // So that the rows add up to the total, as in the list of people.
      if (withoutUser.calls) all.push({ group: { id: NO_USER, name: '(without a user)' }, people: 0, activeUsers: 0, activeDays: 0, ...withoutUser });
      return { rows: all.slice(offset, offset + limit), total: all.length };
    }
    const by = {
      day: p.view === 'detail',
      connector: p.view !== 'person',
      person: p.view === 'person' || (p.view === 'detail' && p.names),
    };
    const found = await this.engine.query<UsageReportRow>(organizationId, usageReportQuery(organizationId, p.period, { by, only: p.only, limit, offset }));
    const people = by.person ? await this.engine.people(organizationId, found.map((r) => r.user_id)) : null;
    const history = p.view === 'person' ? await readGroupHistory(this.prisma, organizationId) : null;
    const lastMonth = p.period.to.slice(0, 7);
    const group = (userId: string | null): ReportRow['group'] => {
      const id = userId === null ? null : history!.at(userId, lastMonth);
      return id === null ? null : { id, name: history!.name(id) ?? '' };
    };
    const rows = found.map((r): ReportRow => {
      const known = r.user_id === null ? undefined : people?.get(r.user_id);
      const person =
        r.user_id === null
          ? null
          : { id: r.user_id, name: known?.name?.trim() || known?.email || '(deleted user)', email: known?.email ?? '' };
      return {
        ...(by.day ? { day: r.day! } : {}),
        ...(by.person ? { person } : {}),
        ...(history ? { group: group(r.user_id) } : {}),
        ...(by.connector ? { connector: { id: r.connector_id, name: label(r.connector_name ?? '(deleted connector)', p.names) } } : {}),
        calls: r.calls,
        errors: r.errors,
        ...(p.view === 'person' ? { activeDays: r.active_days } : {}),
        ...(p.view === 'connector' ? { activeUsers: r.active_users } : {}),
      };
    });
    // A page after the last one has no row to read the total from.
    if (!found.length && offset > 0) return { rows, total: (await this.rows(organizationId, p, 1, 0)).total };
    return { rows, total: found[0]?.total_rows ?? 0 };
  }
}

function days(period: UsagePeriod): string[] {
  const start = Date.parse(`${period.from}T00:00:00Z`);
  return Array.from({ length: period.days }, (_, i) => new Date(start + i * 86_400_000).toISOString().slice(0, 10));
}
