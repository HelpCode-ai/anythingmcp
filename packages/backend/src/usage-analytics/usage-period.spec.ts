import { UsageAnalyticsInputError, callRetentionDays, overlapDays, positiveDays, parseComparePeriod, parsePeriod, parseWholeMonths } from './usage-period';
import { intervalStarts } from './usage-analytics.engine';

const NOW = Date.parse('2026-12-28T23:30:00Z');

describe('usage period', () => {
  it('defaults to the last 30 days including today, in UTC', () => {
    expect(parsePeriod({}, NOW)).toEqual({ from: '2026-11-29', to: '2026-12-28', days: 30 });
  });

  it('counts both ends and accepts a single day', () => {
    expect(parsePeriod({ from: '2026-11-01', to: '2026-11-30' }, NOW).days).toBe(30);
    expect(parsePeriod({ from: '2026-11-01', to: '2026-11-01' }, NOW).days).toBe(1);
  });

  it.each([
    [{ from: '2026-02-30' }, /from must be a date/],
    [{ to: '30.11.2026' }, /to must be a date/],
    [{ from: 20261101 }, /from must be a date/],
    [{ from: '2026-11-02', to: '2026-11-01' }, /after the last one/],
    [{ from: '2025-01-01', to: '2026-12-01' }, /at most 366 days/],
    [{ from: '0001-01-01', to: '0001-01-02' }, /not be before 2000-01-01/],
    [{ from: '1999-12-31', to: '2000-01-02' }, /not be before 2000-01-01/],
    [{ from: '9999-12-01', to: '2026-12-01' }, /from must not be later than tomorrow/],
    [{ to: '9999-12-31' }, /to must not be later than tomorrow/],
    [{ to: '2026-12-30' }, /to must not be later than tomorrow/],
  ])('refuses %j', (params, message) => {
    expect(() => parsePeriod(params, NOW)).toThrow(UsageAnalyticsInputError);
    expect(() => parsePeriod(params, NOW)).toThrow(message);
  });

  it('accepts tomorrow, which it already is east of UTC', () => {
    expect(parsePeriod({ from: '2026-12-29', to: '2026-12-29' }, NOW).days).toBe(1);
  });

  it('compares with the days just before by default', () => {
    const main = parsePeriod({ from: '2026-11-01', to: '2026-11-30' }, NOW);
    expect(parseComparePeriod({}, main)).toEqual({ from: '2026-10-02', to: '2026-10-31', days: 30 });
    expect(parseComparePeriod({ compare_from: '2026-10-01', compare_to: '2026-10-31' }, main).days).toBe(31);
    expect(() => parseComparePeriod({ compare_from: '2026-10-01' }, main)).toThrow(/both compare_from and compare_to/);
    for (const p of [{ compare_from: '9999-12-01', compare_to: '9999-12-31' }, { compare_from: '2026-12-01', compare_to: '2026-12-30' }]) {
      expect(() => parseComparePeriod(p, main, NOW)).toThrow(/must not be later than tomorrow/);
    }
  });

  it('counts shared days', () => {
    const p = (from: string, to: string) => parsePeriod({ from, to }, NOW);
    expect(overlapDays(p('2026-11-01', '2026-11-30'), p('2026-10-01', '2026-10-31'))).toBe(0);
    expect(overlapDays(p('2026-11-01', '2026-11-30'), p('2026-10-15', '2026-11-03'))).toBe(3);
  });

  it('takes complete calendar months only, by default the last one', () => {
    const months = (params: Record<string, unknown>, now = NOW) => parseWholeMonths(params, 'usage_by_role', null, now);
    expect(months({})).toEqual({ from: '2026-11-01', to: '2026-11-30', days: 30, months: ['2026-11'] });
    expect(months({ from: '2026-01-01', to: '2026-03-31' }).months).toEqual(['2026-01', '2026-02', '2026-03']);
    expect(months({}, Date.parse('2027-01-01T00:00:00Z')).months).toEqual(['2026-12']);
    for (const p of [
      { from: '2026-11-02', to: '2026-11-30' }, { from: '2026-11-01', to: '2026-11-29' },
      { from: '2026-12-01', to: '2026-12-28' }, { from: '2026-12-01' }, { to: '2026-10-31' },
    ]) {
      expect(() => months(p)).toThrow(/usage_by_role covers complete calendar months only/);
    }
  });

  it('refuses a month from the day before the deletion reaches its first day', () => {
    const october = (retentionDays: number | null, now: string) => () =>
      parseWholeMonths({ from: '2026-10-01', to: '2026-10-31' }, 'usage_by_role', retentionDays, Date.parse(now));
    // Its calls of October 1 are deleted from December 30 on.
    expect(october(90, '2026-12-29T00:00:00Z')).not.toThrow();
    expect(october(90, '2026-12-29T00:00:01Z')).toThrow(/2026-10 are not complete: calls are deleted after 90 days/);
    expect(october(50, '2026-11-19T00:00:00Z')).not.toThrow();
    expect(october(50, '2026-11-20T00:00:00Z')).toThrow(/deleted after 50 days/);
    // A server that deletes nothing keeps every month, also its first one.
    expect(october(null, '2028-01-01T00:00:00Z')).not.toThrow();
  });

  it('reads the retention like the deletion does', () => {
    const before = process.env.INVOCATION_RETENTION_DAYS;
    const days = (value: string | undefined, isCloud = true, workspaceDays: number | null = null) => {
      if (value === undefined) delete process.env.INVOCATION_RETENTION_DAYS;
      else process.env.INVOCATION_RETENTION_DAYS = value;
      return callRetentionDays(isCloud, workspaceDays);
    };
    try {
      expect([days(undefined), days('50'), days('x'), days('0'), days('-1')]).toEqual([90, 50, 90, null, null]);
      // Self-hosted: nothing is deleted, unless the operator says that a job of their own does it.
      expect([days(undefined, false), days('x', false), days('0', false), days('365', false)]).toEqual([null, null, null, 365]);
      // A workspace can only have a shorter limit.
      expect([days(undefined, true, 30), days('20', true, 30), days(undefined, false, 30), days('0', true, 30)]).toEqual([30, 20, 30, 30]);
    } finally {
      if (before === undefined) delete process.env.INVOCATION_RETENTION_DAYS;
      else process.env.INVOCATION_RETENTION_DAYS = before;
    }
  });

  it.each([['30', 30], ['"30"', 30], [30, 30], ['30.9', 30], ['0', null], ['-5', null], ['', null], ['""', null], ['x', null], ['null', null], [null, null]])(
    'reads %j as a number of days', (value, days) => expect(positiveDays(value)).toBe(days),
  );

  it('names every interval as date_trunc does, also across a year', () => {
    const p = parsePeriod({ from: '2026-12-30', to: '2027-01-05' }, Date.parse('2027-01-10T00:00:00Z'));
    expect(intervalStarts(p, 'day')).toHaveLength(7);
    expect(intervalStarts(p, 'week')).toEqual(['2026-12-28', '2027-01-04']);
    expect(intervalStarts(p, 'month')).toEqual(['2026-12-01', '2027-01-01']);
  });

  it.each([['day', 31], ['week', 5], ['month', 1]] as const)('comes to an end at the last date there is, per %s', (interval, count) => {
    // As text, the day after 9999-12-31 is "+010000-01-01" and sorts before it.
    expect(intervalStarts({ from: '9999-12-01', to: '9999-12-31', days: 31 }, interval)).toHaveLength(count);
  });
});
