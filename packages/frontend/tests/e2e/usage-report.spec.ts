import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

type Options = {
  role?: string; enabled?: boolean; names?: boolean; groupsFrom?: string; groups?: Array<{ id: string; name: string }>;
  reportFails?: string; exportFails?: string;
};

const PEOPLE = [
  { id: 'p1', name: 'Ada Example', email: 'ada@example.com' },
  { id: 'p2', name: 'Ben Example', email: 'ben@example.com' },
];
const CONNECTORS = [{ id: 'c1', name: 'CRM' }, { id: 'c2', name: 'Shop' }];
const TOTAL_ROWS = 60;
const GROUPS = [{ id: 'g1', name: 'North' }, { id: 'g2', name: 'South' }];

async function fakeSession(page: Page, opts: Options = {}) {
  const user = {
    id: 'u1', email: 'test@example.com', name: 'Test User', role: opts.role ?? 'ADMIN',
    organizationId: 'o1', emailVerified: true,
  };
  let names = opts.names ?? true;
  const split = opts.groupsFrom ? 'group' : 'role';
  const splits = opts.groupsFrom ? [{ from: opts.groupsFrom, split }] : [];
  const groups = opts.groups ?? [];
  const reports: URLSearchParams[] = [];
  const exports: URLSearchParams[] = [];
  await page.clock.setFixedTime(new Date('2026-11-20T10:00:00Z'));
  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' }]);
  await page.addInitScript((u) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(u));
  }, user);
  await page.route(/\/(api|health)\//, async (route) => {
    const { pathname: path, searchParams: query } = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/api/usage-analytics/settings') return json({ enabled: opts.enabled ?? true, names: names && (opts.enabled ?? true), split, splits });
    if (path === '/api/usage-analytics/connector') return json({ connector: null });
    if (path === '/api/usage-analytics/report/options') return json({ names, split, splits, groups, connectors: CONNECTORS, people: names ? PEOPLE : [] });
    if (path === '/api/usage-analytics/report/export') {
      exports.push(query);
      if (opts.exportFails) return json({ message: opts.exportFails }, 400);
      return route.fulfill({
        status: 200, contentType: 'text/csv; charset=utf-8', body: '\uFEFFname,calls\r\nZoë,1\r\n',
        headers: { 'content-disposition': 'attachment; filename="usage-report-person.csv"', 'access-control-expose-headers': 'content-disposition' },
      });
    }
    if (path === '/api/usage-analytics/report') {
      reports.push(query);
      if (opts.reportFails) return json({ message: opts.reportFails }, 500);
      if (!names && (query.has('people') || query.has('groups'))) return json({ message: 'User names are switched off in this workspace, so a report cannot be limited to people.' }, 400);
      if (!names && query.get('view') === 'person' && (query.has('connectors') || !query.get('from')!.endsWith('-01'))) {
        return json({ message: 'While user names are switched off, the list of people covers complete calendar months only.' }, 400);
      }
      const severalUnnamed = !names && (query.get('connectors') ?? '').includes(',');
      const view = query.get('view')!;
      const offset = Number(query.get('offset'));
      const [from, to] = [query.get('from')!, query.get('to')!];
      if (view === 'group') return json({
        period: { from, to, days: 30 }, names, split, splits, view, totals: { calls: 95, errors: 3, activeUsers: 9 }, daily: [],
        rows: [
          { group: { id: 'g1', name: 'North' }, people: 5, activeUsers: 4, calls: 60, errors: 2, activeDays: 10 },
          names
            ? { group: { id: 'none', name: '(no group)' }, people: 2, activeUsers: 0, calls: 0, errors: 0, activeDays: 0 }
            : { group: { id: null, name: '(small groups, together)' }, people: 6, activeUsers: 5, calls: 30, errors: 1, activeDays: 15 },
          { group: { id: 'no-user', name: '(without a user)' }, people: 0, activeUsers: 0, calls: 5, errors: 0, activeDays: 0 },
        ],
        totalRows: 3, callsStoredSince: '2026-10-30',
      });
      const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
      const total = view === 'connector' ? 2 : view === 'detail' && !names ? 30 : TOTAL_ROWS;
      return json({
        period: { from, to, days }, names, split, splits, view, totals: { calls: 1234, errors: 25, activeUsers: severalUnnamed ? null : 7 },
        daily: Array.from({ length: days }, (_, i) => ({
          day: new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10), calls: 10 + (i % 7) * 8, errors: i % 3, activeUsers: severalUnnamed ? null : 2,
        })),
        rows: Array.from({ length: Math.max(0, Math.min(50, total - offset)) }, (_, i) => {
          const n = offset + i;
          const person = !names ? { name: `Person ${n + 1}` } : n === 1 ? null : { id: `p${n}`, name: `Member ${n + 1}`, email: `member${n + 1}@example.com` };
          return {
            ...(view === 'detail' ? { day: to } : {}),
            ...(view === 'person' || (view === 'detail' && names) ? { person } : {}),
            ...(view === 'person' && names ? { group: groups[n] ?? null } : {}),
            ...(view !== 'person' ? { connector: CONNECTORS[n % 2] } : {}),
            calls: 500 - n, errors: n % 4, ...(view === 'person' ? { activeDays: 3 } : {}), ...(view === 'connector' ? { activeUsers: 4 } : {}),
          };
        }),
        totalRows: total, callsStoredSince: '2026-10-30',
      });
    }
    if (path === '/health/server-info') return json({ deploymentMode: 'self-hosted', hasUsers: true, ssoProviders: [] });
    if (path === '/api/users/me/onboarding-state') return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (path === '/api/users/me') return json(user);
    if (path === '/api/organizations/current') return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (path === '/api/organizations/mine') return json([{ id: 'o1', name: 'Acme', role: user.role }]);
    if (path === '/api/license/status') return json({ plan: 'community', status: 'active' });
    if (path === '/api/connectors' || path === '/api/mcp-servers') return json([]);
    if (path === '/api/audit/tool-performance') return json({ items: [], hasMore: false });
    if (path === '/api/audit/analytics') return json({ daily: [], topTools: [], totalInvocations: 0, successRate: 100, avgDuration: 0 });
    if (path === '/api/audit/breakdowns') return json({
      days: 30, total: 0, errors: 0, proxyCalls: 0, estCostMicros: 0,
      rates: { callMicros: 0, proxyCallMicros: 0 }, byConnector: [], byServer: [], byUser: [],
    });
    return json({});
  });
  const last = () => Object.fromEntries(reports[reports.length - 1] ?? []);
  return { reports, exports, last, switchNamesOff: () => { names = false; } };
}

const table = (page: Page) => page.getByRole('table');
const view = (page: Page, name: string) => page.getByRole('group', { name: 'Rows' }).getByRole('button', { name });

test('an administrator opens the report from the Analytics page', async ({ page }, testInfo) => {
  const { last } = await fakeSession(page);
  await page.goto('/analytics');
  await page.getByRole('navigation', { name: 'Analytics pages' }).getByRole('link', { name: 'Report' }).click();
  await expect(page).toHaveURL(/\/analytics\/report$/);
  await expect(page.getByText('1,234', { exact: true })).toBeVisible();
  await expect(page.getByText('2% of all calls')).toBeVisible();
  await expect(table(page).getByText('member1@example.com')).toBeVisible();
  await expect(table(page).getByText('(without a user)')).toBeVisible();
  expect(last()).toEqual({ from: '2026-10-22', to: '2026-11-20', view: 'person', limit: '50', offset: '0' });
  await expect(page.getByText('The oldest stored call is from 2026-10-30.')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('report.png'), fullPage: true });
});

test('period, people, connectors and rows change the report, and start at its first page', async ({ page }, testInfo) => {
  const { last } = await fakeSession(page);
  await page.goto('/analytics/report');
  await expect(page.getByText('1 to 50 of 60')).toBeVisible();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('51 to 60 of 60')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();

  await page.getByRole('combobox', { name: 'Period' }).click();
  await page.getByRole('option', { name: 'Last month' }).click();
  await expect(page.getByText('1 to 50 of 60')).toBeVisible();
  expect(last()).toMatchObject({ from: '2026-10-01', to: '2026-10-31', offset: '0' });

  await page.getByText('All people').click();
  await page.getByText('Ada Example (ada@example.com)').click();
  await page.keyboard.press('Escape');
  await page.getByText('All connectors').click();
  await page.getByText('Shop', { exact: true }).last().click();
  await page.keyboard.press('Escape');
  await view(page, 'In detail').click();
  await expect(table(page).getByRole('columnheader', { name: 'Day', exact: true })).toBeVisible();
  await expect.poll(last).toMatchObject({ people: 'p1', connectors: 'c2', view: 'detail', offset: '0' });
  await page.screenshot({ path: testInfo.outputPath('report-detail.png'), fullPage: true });

  await view(page, 'By connector').click();
  await expect(table(page).getByRole('columnheader', { name: 'Active users' })).toBeVisible();
  await expect(table(page).getByRole('row')).toHaveCount(3);
});

test('an impossible period asks for another one and sends nothing', async ({ page }) => {
  const { reports } = await fakeSession(page);
  await page.goto('/analytics/report');
  await expect(table(page)).toBeVisible();
  const before = reports.length;
  await page.getByLabel('From', { exact: true }).fill('2026-12-24');
  await expect(page.getByText('Choose a first day that is not after the last one')).toBeVisible();
  await expect(table(page)).toHaveCount(0);
  expect(reports).toHaveLength(before);
});

test('exports the chosen rows as a file Excel can read', async ({ page }) => {
  const { exports } = await fakeSession(page);
  await page.goto('/analytics/report');
  await page.getByRole('button', { name: 'Export' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'CSV, semicolon' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('usage-report-person.csv');
  expect(await readFile(await file.path(), 'utf8')).toBe('\uFEFFname,calls\r\nZoë,1\r\n');
  expect(Object.fromEntries(exports[0])).toEqual({ from: '2026-10-22', to: '2026-11-20', view: 'person', separator: 'semicolon' });
});

test('says why a report or an export failed', async ({ page }) => {
  await fakeSession(page, { exportFails: 'The report has 60000 rows' });
  await page.goto('/analytics/report');
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: 'CSV, comma' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('The report has 60000 rows');
  await expect(table(page)).toBeVisible();
});

test('an error shows no figures', async ({ page }) => {
  await fakeSession(page, { reportFails: 'Try again later' });
  await page.goto('/analytics/report');
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Try again later');
  await expect(table(page)).toHaveCount(0);
});

test('without user names: ranks, no filter for people, and no list of people per connector', async ({ page }, testInfo) => {
  const { last } = await fakeSession(page, { names: false });
  await page.goto('/analytics/report');
  await expect(table(page).getByText('Person 1', { exact: true })).toBeVisible();
  await expect(page.getByText('User names are switched off')).toBeVisible();
  await expect(page.getByText('All people')).toHaveCount(0);
  // The list of people is there for complete months only, so the page starts with the last one.
  expect(last()).toMatchObject({ view: 'person', from: '2026-10-01', to: '2026-10-31' });
  await page.screenshot({ path: testInfo.outputPath('report-no-names.png'), fullPage: true });
  await page.getByRole('combobox', { name: 'Period' }).click();
  await page.getByRole('option', { name: 'This month' }).click();
  await expect(view(page, 'By person')).toBeDisabled();
  await expect.poll(last).toMatchObject({ view: 'connector', from: '2026-11-01' });
  await page.getByRole('combobox', { name: 'Period' }).click();
  await page.getByRole('option', { name: 'Last month' }).click();
  await view(page, 'By person').click();
  await expect.poll(last).toMatchObject({ view: 'person', from: '2026-10-01' });
  await page.getByText('All connectors').click();
  await page.getByText('CRM', { exact: true }).last().click();
  await page.keyboard.press('Escape');
  await expect(view(page, 'By person')).toBeDisabled();
  await expect(view(page, 'By connector')).toHaveAttribute('aria-pressed', 'true');
  expect(last()).toMatchObject({ view: 'connector', connectors: 'c1' });
  await view(page, 'In detail').click();
  await expect(table(page).getByRole('columnheader', { name: 'Day', exact: true })).toBeVisible();
  await expect(table(page).getByRole('columnheader', { name: 'Person' })).toHaveCount(0);
});

test('without user names: no number of active users for several connectors', async ({ page }) => {
  const { last } = await fakeSession(page, { names: false });
  await page.goto('/analytics/report');
  const hint = page.getByText('Not shown for several connectors while user names are off.');
  await page.getByText('All connectors').click();
  await page.getByText('CRM', { exact: true }).last().click();
  await expect.poll(last).toMatchObject({ connectors: 'c1' });
  await expect(hint).toHaveCount(0);
  await page.getByText('Shop', { exact: true }).last().click();
  await expect.poll(last).toMatchObject({ connectors: 'c1,c2' });
  await expect(hint).toBeVisible();
});

test('names switched off while the page is open: the chosen people are cleared and the report comes back', async ({ page }) => {
  const { last, switchNamesOff } = await fakeSession(page);
  await page.goto('/analytics/report');
  await page.getByText('All people').click();
  await page.getByText('Ada Example (ada@example.com)').last().click();
  await page.keyboard.press('Escape');
  await expect.poll(last).toMatchObject({ people: 'p1' });
  switchNamesOff();
  await view(page, 'In detail').click();
  await expect.poll(last).toEqual(expect.not.objectContaining({ people: expect.anything() }));
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
  await expect(table(page).getByRole('columnheader', { name: 'Day', exact: true })).toBeVisible();
  await expect(table(page).getByRole('columnheader', { name: 'Person' })).toHaveCount(0);
  await expect(page.getByText('User names are switched off')).toBeVisible();
});

test('names switched off on the second page of the table: the report starts at the first page again', async ({ page }) => {
  const { last, switchNamesOff } = await fakeSession(page);
  await page.goto('/analytics/report');
  await expect(page.getByText('1 to 50 of 60')).toBeVisible();
  switchNamesOff();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect.poll(last).toMatchObject({ view: 'connector', offset: '0' });
  await expect(table(page).getByRole('row')).toHaveCount(3);
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
});

test('names switched off on the second page in detail: the shorter table starts at its first page', async ({ page }) => {
  const { last, switchNamesOff } = await fakeSession(page);
  await page.goto('/analytics/report');
  await view(page, 'In detail').click();
  await expect(page.getByText('1 to 50 of 60')).toBeVisible();
  switchNamesOff();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect.poll(last).toMatchObject({ view: 'detail', offset: '0' });
  await expect(table(page).getByRole('row')).toHaveCount(31);
});

test('by group: people, active users and their average of active days, with a filter for groups', async ({ page }, testInfo) => {
  const { last } = await fakeSession(page, { groups: GROUPS });
  await page.goto('/analytics/report');
  // The list of people says who is in which group.
  await expect(table(page).getByRole('row', { name: /Member 1 / })).toContainText('North');
  await page.getByText('All groups').click();
  await page.getByText('South', { exact: true }).last().click();
  await page.getByText('(no group)', { exact: true }).last().click();
  await page.keyboard.press('Escape');
  await expect.poll(last).toMatchObject({ groups: 'g2,none' });
  await view(page, 'By group').click();
  await expect.poll(last).toMatchObject({ view: 'group', groups: 'g2,none', offset: '0' });
  await expect(table(page).getByRole('row', { name: /^North/ }).getByRole('cell')).toHaveText(['North', '5', '4', '60', '2', '2.5']);
  // Nobody was active: no average instead of a division by zero.
  await expect(table(page).getByRole('row', { name: /^\(no group\)/ }).getByRole('cell')).toHaveText(['(no group)', '2', '0', '0', '0', '–']);
  await expect(table(page).getByText('(without a user)')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('report-groups.png'), fullPage: true });
});

test('without groups in the workspace nothing about groups is shown', async ({ page }) => {
  await fakeSession(page);
  await page.goto('/analytics/report');
  await expect(table(page)).toBeVisible();
  await expect(view(page, 'By group')).toHaveCount(0);
  await expect(page.getByText('All groups')).toHaveCount(0);
  await expect(table(page).getByRole('columnheader', { name: 'Group' })).toHaveCount(0);
});

test('without user names: groups only where the workspace reports by group, for complete months, and no filter', async ({ page }) => {
  const { last } = await fakeSession(page, { names: false, groupsFrom: '2026-10', groups: GROUPS });
  await page.goto('/analytics/report');
  await expect(page.getByText('All groups')).toHaveCount(0);
  await view(page, 'By group').click();
  await expect.poll(last).toMatchObject({ view: 'group', from: '2026-10-01', to: '2026-10-31' });
  await expect(table(page).getByText('(small groups, together)')).toBeVisible();
  await page.getByRole('combobox', { name: 'Period' }).click();
  await page.getByRole('option', { name: 'This month' }).click();
  await expect(view(page, 'By group')).toBeDisabled();
  await expect.poll(last).toMatchObject({ view: 'connector' });
});

test('without user names: a workspace that reports by role offers no groups, and says where to change that', async ({ page }) => {
  await fakeSession(page, { names: false, groups: GROUPS });
  await page.goto('/analytics/report');
  await expect(view(page, 'By group')).toBeDisabled();
  await expect(view(page, 'By group')).toHaveAttribute('title', /reports by role, not by group/);
});

test('without user names: the first report by group comes when its month is over', async ({ page }) => {
  const { last } = await fakeSession(page, { names: false, groupsFrom: '2026-11', groups: GROUPS });
  await page.goto('/analytics/report');
  await expect(view(page, 'By group')).toBeDisabled();
  await expect(view(page, 'By group')).toHaveAttribute('title', /by group from November 2026 on\. The first report by group comes when that month is over/);
  await expect.poll(last).toMatchObject({ view: 'person', from: '2026-10-01' });
});

test('without user names: a period with one month by role has no list of groups', async ({ page }) => {
  const { last } = await fakeSession(page, { names: false, groupsFrom: '2026-10', groups: GROUPS });
  await page.goto('/analytics/report');
  await view(page, 'By group').click();
  await expect.poll(last).toMatchObject({ view: 'group' });
  await page.getByLabel('From').fill('2026-09-01');
  await expect(view(page, 'By group')).toBeDisabled();
  await expect.poll(last).toMatchObject({ view: 'connector', from: '2026-09-01', to: '2026-10-31' });
});

test('names switched off while the page is open: the chosen groups are cleared too', async ({ page }) => {
  const { last, switchNamesOff } = await fakeSession(page, { groups: GROUPS });
  await page.goto('/analytics/report');
  await page.getByText('All groups').click();
  await page.getByText('South', { exact: true }).last().click();
  await page.keyboard.press('Escape');
  await expect.poll(last).toMatchObject({ groups: 'g2' });
  switchNamesOff();
  await view(page, 'In detail').click();
  await expect.poll(last).toEqual(expect.not.objectContaining({ groups: expect.anything() }));
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
});

test('fits a phone', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await fakeSession(page);
  await page.goto('/analytics/report');
  await view(page, 'In detail').click();
  await expect(table(page).getByRole('columnheader', { name: 'Day', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: testInfo.outputPath('report-phone.png'), fullPage: true });
});

test('switched off: no request for figures, and the way to the switch', async ({ page }) => {
  const { reports } = await fakeSession(page, { enabled: false });
  await page.goto('/analytics/report');
  await expect(page.getByText('Usage reports are switched off in this workspace.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Switch them on in Analytics' })).toHaveAttribute('href', /^\/analytics#/);
  // The panels above the card load last and push it down.
  await page.route('**/api/audit/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.fallback();
  });
  await page.getByRole('link', { name: 'Switch them on in Analytics' }).click();
  await expect(page.getByText('Top tools', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Usage reports' }).getByRole('heading')).toBeInViewport();
  expect(reports).toHaveLength(0);
});

test('a member who is no administrator gets neither the tab nor the report', async ({ page }) => {
  const { reports } = await fakeSession(page, { role: 'EDITOR' });
  await page.goto('/analytics');
  await expect(page.getByText('Top tools', { exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Analytics pages' })).toHaveCount(0);
  await page.goto('/analytics/report');
  await expect(page.getByText('Only workspace administrators can see usage reports.')).toBeVisible();
  expect(reports).toHaveLength(0);
});
