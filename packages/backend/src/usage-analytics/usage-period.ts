import { USAGE_DEFAULT_DAYS, USAGE_MAX_DAYS } from './usage-analytics-builtins';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole UTC days, both ends included. */
export interface UsagePeriod {
  from: string;
  to: string;
  days: number;
}

/** Everything the reports say about a failure themselves. Any other error is logged and never passed on. */
export class UsageAnalyticsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageAnalyticsError';
  }
}

export class UsageAnalyticsInputError extends UsageAnalyticsError {
  constructor(message: string) {
    super(message);
    this.name = 'UsageAnalyticsInputError';
  }
}

/** Not now: too much at once, too slow, or the database failed. */
export class UsageAnalyticsUnavailableError extends UsageAnalyticsError {
  constructor(message: string) {
    super(message);
    this.name = 'UsageAnalyticsUnavailableError';
  }
}

/** Before any call log. PostgreSQL refuses some earlier dates that JavaScript accepts. */
const FIRST_DAY = '2000-01-01';

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function parseDay(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  // The round trip refuses days that do not exist (2026-02-30 is not March 2).
  if (!Number.isFinite(ms) || isoDay(ms) !== value) {
    throw new UsageAnalyticsInputError(`${name} must be a date such as 2026-01-31.`);
  }
  if (value < FIRST_DAY) throw new UsageAnalyticsInputError(`${name} must not be before ${FIRST_DAY}.`);
  return ms;
}

function period(from: number, to: number, names: string): UsagePeriod {
  const days = Math.round((to - from) / DAY_MS) + 1;
  if (days < 1) throw new UsageAnalyticsInputError(`${names}: the first day is after the last one.`);
  if (days > USAGE_MAX_DAYS) {
    throw new UsageAnalyticsInputError(`${names}: a period covers at most ${USAGE_MAX_DAYS} days.`);
  }
  return { from: isoDay(from), to: isoDay(to), days };
}

export function parsePeriod(params: Record<string, unknown>, now = Date.now()): UsagePeriod {
  const to = parseDay(params.to, 'to') ?? Math.floor(now / DAY_MS) * DAY_MS;
  const from = parseDay(params.from, 'from') ?? to - (USAGE_DEFAULT_DAYS - 1) * DAY_MS;
  return period(from, to, 'from/to');
}

/** The second period of a comparison; by default the days just before the first. */
export function parseComparePeriod(params: Record<string, unknown>, main: UsagePeriod): UsagePeriod {
  const from = parseDay(params.compare_from, 'compare_from');
  const to = parseDay(params.compare_to, 'compare_to');
  if ((from === undefined) !== (to === undefined)) {
    throw new UsageAnalyticsInputError('Give both compare_from and compare_to, or neither.');
  }
  if (from !== undefined && to !== undefined) return period(from, to, 'compare_from/compare_to');
  const end = Date.parse(`${main.from}T00:00:00Z`) - DAY_MS;
  return period(end - (main.days - 1) * DAY_MS, end, 'compare_from/compare_to');
}

/** Days both periods share: an overlap hides part of a change. */
export function overlapDays(a: UsagePeriod, b: UsagePeriod): number {
  const from = a.from > b.from ? a.from : b.from;
  const to = a.to < b.to ? a.to : b.to;
  return from > to ? 0 : Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
}

/**
 * The period of a role report without figures per person: complete calendar
 * months, by default the last one. With free days, the difference between two
 * periods would be what one group did on a single day.
 */
export function parseWholeMonths(params: Record<string, unknown>, now = Date.now()): UsagePeriod & { months: string[] } {
  const today = new Date(now);
  const thisMonth = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1);
  const given = parseDay(params.from, 'from') !== undefined || parseDay(params.to, 'to') !== undefined;
  const p = given
    ? parsePeriod(params, now)
    : period(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1), thisMonth - DAY_MS, 'from/to');
  const end = Date.parse(`${p.to}T00:00:00Z`) + DAY_MS;
  if (!p.from.endsWith('-01') || new Date(end).getUTCDate() !== 1 || end > thisMonth) {
    throw new UsageAnalyticsInputError(
      'Without figures per person, usage_by_role covers complete calendar months only: from the first day of a month ' +
        `to the last day of a month that is over, at the latest ${isoDay(thisMonth - DAY_MS)}. Leave out from and to for the last month.`,
    );
  }
  const months: string[] = [];
  for (const d = new Date(`${p.from}T00:00:00Z`); d.getTime() < end; d.setUTCMonth(d.getUTCMonth() + 1)) {
    months.push(d.toISOString().slice(0, 7));
  }
  return { ...p, months };
}
