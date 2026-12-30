import { USAGE_DEFAULT_DAYS, USAGE_MAX_DAYS } from './usage-analytics-builtins';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole UTC days, both ends included. */
export interface UsagePeriod {
  from: string;
  to: string;
  days: number;
}

export class UsageAnalyticsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageAnalyticsInputError';
  }
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function parseDay(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  // The round trip refuses days that do not exist (2026-02-30 is not March 2).
  if (!Number.isFinite(ms) || isoDay(ms) !== value) {
    throw new UsageAnalyticsInputError(`${name} must be a date such as 2026-01-31.`);
  }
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
