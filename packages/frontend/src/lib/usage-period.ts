/** Periods of the usage report: whole UTC days, both ends included, as the API counts them. */
export const PERIOD_PRESETS = ['7', '30', '90', 'thisMonth', 'lastMonth'] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];
export const MAX_PERIOD_DAYS = 366;

export interface Period {
  from: string;
  to: string;
}

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function presetPeriod(preset: PeriodPreset, now = new Date()): Period {
  const [y, m, d] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  const today = Date.UTC(y, m, d);
  if (preset === 'thisMonth') return { from: iso(Date.UTC(y, m, 1)), to: iso(today) };
  if (preset === 'lastMonth') return { from: iso(Date.UTC(y, m - 1, 1)), to: iso(Date.UTC(y, m, 0)) };
  return { from: iso(today - (Number(preset) - 1) * DAY_MS), to: iso(today) };
}

export function isValidPeriod({ from, to }: Period): boolean {
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;
  return days >= 1 && days <= MAX_PERIOD_DAYS;
}

/** Complete calendar months that are over: all the API accepts for the list of people while user names are off. */
export function coversWholeMonths({ from, to }: Period, now = new Date()): boolean {
  const end = Date.parse(`${to}T00:00:00Z`) + DAY_MS;
  return (
    isValidPeriod({ from, to }) && from.endsWith('-01') && new Date(end).getUTCDate() === 1 &&
    end <= Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  );
}

/** The calendar months a valid period touches, as YYYY-MM. */
export function monthsOf({ from, to }: Period): string[] {
  const months: string[] = [];
  for (const d = new Date(`${from.slice(0, 7)}-01T00:00:00Z`); iso(d.getTime()) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) months.push(iso(d.getTime()).slice(0, 7));
  return months;
}

/** One bar per day, or per week (starting Monday) where days would be too thin to see. */
export function chartBars(daily: Array<{ day: string; calls: number; errors: number }>) {
  const weekly = daily.length > 92;
  const bars = new Map<string, { date: string; success: number; error: number; timeout: number }>();
  for (const d of daily) {
    const ms = Date.parse(`${d.day}T00:00:00Z`);
    const date = weekly ? iso(ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS) : d.day;
    const bar = bars.get(date) ?? { date, success: 0, error: 0, timeout: 0 };
    bar.success += d.calls - d.errors;
    bar.error += d.errors;
    bars.set(date, bar);
  }
  return { weekly, bars: [...bars.values()] };
}
