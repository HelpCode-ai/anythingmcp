import { expect, test, type Page } from '@playwright/test';

type Settings = { enabled: boolean; names: boolean; split?: 'role' | 'group' | null };
type Connector = { id: string; name: string; isActive: boolean; needsOwner: boolean };

const ADDED: Connector = { id: 'u1', name: 'Usage Analytics', isActive: true, needsOwner: false };

const CONNECTOR = {
  id: 'u1', name: 'Usage Analytics', type: 'WEBHOOK', baseUrl: 'usage-analytics:', authType: 'NONE', authConfig: null,
  isActive: true, headers: {}, maskedHeaders: [], envVars: {}, maskedEnvVars: [], config: { usageAnalytics: true },
  createdAt: '2026-11-01T00:00:00Z', userId: 'u1', organizationId: 'o1',
  tools: [{
    id: 't1', name: 'usage_overview', description: 'Usage of this workspace', isEnabled: true,
    parameters: { type: 'object', properties: {} }, endpointMapping: { method: 'usage_overview', path: '' },
  }],
};

async function fakeSession(page: Page, opts: { role?: string; connector?: Connector | null; addFails?: string; settings?: Settings; saveFails?: string } = {}) {
  const user = {
    id: 'u1', email: 'test@example.com', name: 'Test User', role: opts.role ?? 'ADMIN',
    organizationId: 'o1', emailVerified: true,
  };
  const calls: string[] = [];
  const saved: Settings[] = [];
  let settings: Settings = { split: 'role', ...(opts.settings ?? { enabled: true, names: false }) };
  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' }]);
  await page.addInitScript((u) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(u));
  }, user);
  await page.route(/\/(api|health)\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/api/usage-analytics/settings') {
      calls.push(`settings ${route.request().method()}`);
      if (route.request().method() === 'PUT') {
        if (opts.saveFails) return json({ message: opts.saveFails }, 500);
        const sent = route.request().postDataJSON() as Settings;
        saved.push(sent);
        settings = { ...settings, ...sent };
      }
      return json(settings);
    }
    if (path === '/api/usage-analytics/connector') {
      calls.push(route.request().method());
      if (route.request().method() === 'GET') {
        return json({ connector: opts.connector ? { ...opts.connector, isActive: settings.enabled } : null });
      }
      return opts.addFails ? json({ message: opts.addFails }, 409) : json(ADDED);
    }
    if (path === '/health/server-info') return json({ deploymentMode: 'self-hosted', hasUsers: true, ssoProviders: [] });
    if (path === '/api/users/me/onboarding-state') return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (path === '/api/users/me') return json(user);
    if (path === '/api/organizations/current') return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (path === '/api/organizations/mine') return json([{ id: 'o1', name: 'Acme', role: user.role }]);
    if (path === '/api/license/status') return json({ plan: 'community', status: 'active' });
    if (path === '/api/connectors/proxy-availability') return json({ available: true });
    if (path === '/api/connectors/u1/catalog-diff') return json({ catalogManaged: false });
    if (path === '/api/connectors/u1') return json(CONNECTOR);
    if (path === '/api/connectors' || path === '/api/mcp-servers') return json([]);
    if (path === '/api/audit/tool-performance') return json({ items: [], hasMore: false });
    if (path === '/api/audit/analytics') return json({ daily: [], topTools: [], totalInvocations: 0, successRate: 100, avgDuration: 0 });
    if (path === '/api/audit/breakdowns') return json({
      days: 30, total: 0, errors: 0, proxyCalls: 0, estCostMicros: 0,
      rates: { callMicros: 0, proxyCallMicros: 0 }, byConnector: [], byServer: [], byUser: [],
    });
    return json({});
  });
  return { calls, saved };
}

const card = (page: Page) => page.getByRole('region', { name: 'Usage reports' });
const reports = (page: Page) => card(page).getByRole('switch', { name: 'Usage reports' });
const names = (page: Page) => card(page).getByRole('switch', { name: 'User names' });

test('reports start on and user names off, without a connector', async ({ page }, testInfo) => {
  const { saved, calls } = await fakeSession(page);
  await page.goto('/analytics');
  await expect(reports(page)).toBeChecked();
  await expect(names(page)).not.toBeChecked();
  await expect(names(page)).toBeEnabled();
  await expect(card(page).getByRole('button', { name: 'Add connector' })).toBeVisible();
  await card(page).screenshot({ path: testInfo.outputPath('usage-default.png') });
  // Opening the page neither stores a setting nor adds the connector.
  expect(saved).toEqual([]);
  expect(calls).not.toContain('POST');
});

test('an administrator switches reports and user names on and off', async ({ page }, testInfo) => {
  const { saved } = await fakeSession(page, { settings: { enabled: false, names: false } });
  await page.goto('/analytics');
  await expect(reports(page)).not.toBeChecked();
  await expect(names(page)).toBeDisabled();
  await expect(card(page)).toContainText('Usage reports are off in this workspace. By switching them on, you instruct AnythingMCP');
  await expect(card(page).getByRole('button', { name: 'Add connector' })).toHaveCount(0);
  await card(page).screenshot({ path: testInfo.outputPath('usage-off.png') });

  await reports(page).click();
  await expect(reports(page)).toBeChecked();
  await expect(card(page)).not.toContainText('Usage reports are off');
  await expect(names(page)).not.toBeChecked();
  await expect(card(page).getByRole('button', { name: 'Add connector' })).toBeVisible();
  await names(page).click();
  await expect(names(page)).toBeChecked();
  await reports(page).click();
  await expect(reports(page)).not.toBeChecked();
  await expect(names(page)).not.toBeChecked();
  expect(saved).toEqual([{ enabled: true, names: false }, { enabled: true, names: true }, { enabled: false, names: false }]);
});

test('an administrator chooses the report for readers without figures per person', async ({ page }, testInfo) => {
  const { saved } = await fakeSession(page);
  await page.goto('/analytics');
  const choice = card(page).getByRole('group', { name: 'Report without figures per person' });
  await expect(choice.getByRole('radio', { name: 'By MCP role' })).toBeChecked();
  await choice.getByRole('radio', { name: 'By group of people' }).click();
  await expect(choice.getByRole('radio', { name: 'By group of people' })).toBeChecked();
  expect(saved).toEqual([{ enabled: true, names: false, split: 'group' }]);
  // The two switches leave the choice alone.
  await names(page).click();
  await expect(names(page)).toBeChecked();
  expect(saved[1]).toEqual({ enabled: true, names: true });
  await expect(choice.getByRole('radio', { name: 'By group of people' })).toBeChecked();
  await expect(choice.getByRole('link', { name: 'Settings → Users' })).toHaveAttribute('href', '/settings/users#usage-groups-title');
  await card(page).screenshot({ path: testInfo.outputPath('usage-split.png') });
});

test('a choice that could not be read has to be made again', async ({ page }) => {
  const { saved } = await fakeSession(page, { settings: { enabled: true, names: false, split: null } });
  await page.goto('/analytics');
  const note = card(page).getByText('The stored choice could not be read');
  await expect(note).toBeVisible();
  await expect(card(page).getByRole('radio', { checked: true })).toHaveCount(0);
  await card(page).getByRole('radio', { name: 'By MCP role' }).click();
  await expect(note).toHaveCount(0);
  expect(saved).toEqual([{ enabled: true, names: false, split: 'role' }]);
});

test('a switch that could not be saved keeps its state and says why', async ({ page }) => {
  await fakeSession(page, { saveFails: 'Try again later' });
  await page.goto('/analytics');
  await names(page).click();
  await expect(card(page).getByRole('alert')).toContainText('Try again later');
  await expect(names(page)).not.toBeChecked();
});

test('an administrator adds the connector from the Analytics page', async ({ page }, testInfo) => {
  const { calls } = await fakeSession(page);
  await page.goto('/analytics');
  await card(page).getByRole('button', { name: 'Add connector' }).click();
  await expect(card(page).getByRole('status')).toContainText('Connector added to your default MCP server.');
  await expect(card(page).getByRole('button')).toHaveCount(0);
  await expect(card(page).getByRole('link', { name: 'Open connector' })).toHaveAttribute('href', '/connectors/u1');
  await expect(card(page).getByRole('link', { name: 'Manage roles' })).toHaveAttribute('href', '/settings/roles');
  expect(calls.filter((m) => m === 'POST')).toHaveLength(1);
  await card(page).screenshot({ path: testInfo.outputPath('usage-connector.png') });
});

test('an existing connector offers no second one', async ({ page }) => {
  await fakeSession(page, { connector: ADDED });
  await page.goto('/analytics');
  await expect(card(page).getByRole('status')).toHaveText('The connector is in this workspace.');
  await expect(card(page).getByRole('button')).toHaveCount(0);
});

test('an administrator takes over a connector without an administrator as its owner', async ({ page }) => {
  await fakeSession(page, { connector: { ...ADDED, needsOwner: true } });
  await page.goto('/analytics');
  await expect(card(page).getByRole('status')).toContainText('its tools do not run');
  await card(page).getByRole('button', { name: 'Take over' }).click();
  await expect(card(page).getByRole('status')).toContainText('You now own the connector.');
});

test('shows why the connector could not be added', async ({ page }) => {
  await fakeSession(page, { addFails: 'A tool named usage_trend already exists in this workspace.' });
  await page.goto('/analytics');
  await card(page).getByRole('button', { name: 'Add connector' }).click();
  await expect(card(page).getByRole('alert')).toContainText('A tool named usage_trend already exists');
  await expect(card(page).getByRole('button', { name: 'Add connector' })).toBeEnabled();
});

test('a member who is no administrator does not see the card', async ({ page }) => {
  const { calls } = await fakeSession(page, { role: 'EDITOR' });
  await page.goto('/analytics');
  await expect(page.getByText('Top tools', { exact: true })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  expect(calls).toHaveLength(0);
});

test('the connector page has no settings to edit, only tools to switch off', async ({ page }) => {
  await fakeSession(page);
  await page.goto('/connectors/u1');
  await expect(page.getByRole('heading', { name: 'Usage reports in your AI client' })).toBeVisible();
  await expect(page.getByText('usage_overview', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disable', exact: true })).toBeVisible();
  for (const name of ['Edit', 'Add Tool', 'Import Tools', 'Export']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  // Both delete the connector (page header and danger zone); the tool has no such button.
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(2);
  await expect(page.locator('#connector-details, #connector-variables')).toHaveCount(0);
});
