import {
  oldestCallQuery,
  usageByConnectorQuery,
  usageByUserAndConnectorQuery,
  usageByUserConnectorAndMonthQuery,
  usageByUserQuery,
  usageReportQuery,
  usageTotalsQuery,
  usageTrendQuery,
} from './usage-analytics.queries';

const period = { from: '2026-11-01', to: '2026-11-30', days: 30 };

/** Privacy: the reports count calls. What a call asked or answered is never read. */
describe('Usage Analytics queries', () => {
  it.each([
    ['by user', usageByUserQuery('org', period)],
    ['by user and connector', usageByUserAndConnectorQuery('org', period)],
    ['by user, connector and month', usageByUserConnectorAndMonthQuery('org', period)],
    ['by connector', usageByConnectorQuery('org', period, { byTool: false, limit: 50 })],
    ['by tool', usageByConnectorQuery('org', period, { byTool: true, connectorId: 'c', limit: 50 })],
    ['trend', usageTrendQuery('org', period, 'day', { connectorId: 'c', userId: 'u' })],
    ['totals', usageTotalsQuery('org', period, { connectorIds: ['c'], userIds: ['u'] })],
    ['report', usageReportQuery('org', period, { by: { day: true, person: true, connector: true }, only: {}, limit: 50, offset: 0 })],
    ['oldest call', oldestCallQuery('org')],
  ])('%s reads no call content and stays in the workspace', (_name, query) => {
    expect(query.sql).not.toMatch(/\b(input|output|error|intent)\b|ti\.\*/i);
    expect(query.sql).toMatch(/ti\.organization_id = \?/);
    expect(query.values).toContain('org');
  });
});
