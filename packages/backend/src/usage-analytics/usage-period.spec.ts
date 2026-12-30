import { UsageAnalyticsInputError, overlapDays, parseComparePeriod, parsePeriod } from './usage-period';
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
  ])('refuses %j', (params, message) => {
    expect(() => parsePeriod(params, NOW)).toThrow(UsageAnalyticsInputError);
    expect(() => parsePeriod(params, NOW)).toThrow(message);
  });

  it('compares with the days just before by default', () => {
    const main = parsePeriod({ from: '2026-11-01', to: '2026-11-30' }, NOW);
    expect(parseComparePeriod({}, main)).toEqual({ from: '2026-10-02', to: '2026-10-31', days: 30 });
    expect(parseComparePeriod({ compare_from: '2026-10-01', compare_to: '2026-10-31' }, main).days).toBe(31);
    expect(() => parseComparePeriod({ compare_from: '2026-10-01' }, main)).toThrow(/both compare_from and compare_to/);
  });

  it('counts shared days', () => {
    const p = (from: string, to: string) => parsePeriod({ from, to }, NOW);
    expect(overlapDays(p('2026-11-01', '2026-11-30'), p('2026-10-01', '2026-10-31'))).toBe(0);
    expect(overlapDays(p('2026-11-01', '2026-11-30'), p('2026-10-15', '2026-11-03'))).toBe(3);
  });

  it('names every interval as date_trunc does, also across a year', () => {
    const p = parsePeriod({ from: '2026-12-30', to: '2027-01-05' }, Date.parse('2027-01-10T00:00:00Z'));
    expect(intervalStarts(p, 'day')).toHaveLength(7);
    expect(intervalStarts(p, 'week')).toEqual(['2026-12-28', '2027-01-04']);
    expect(intervalStarts(p, 'month')).toEqual(['2026-12-01', '2027-01-01']);
  });
});
