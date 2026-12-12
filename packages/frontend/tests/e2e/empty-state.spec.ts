import { expect, test, type Page } from '@playwright/test';

const USER = {
  id: 'u1',
  email: 'test@example.com',
  name: 'Test User',
  role: 'ADMIN',
  organizationId: 'o1',
  emailVerified: true,
};

async function fakeSession(
  page: Page,
  options: { servers?: unknown[] } = {}
) {
  await page.context().addCookies([
    { name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' },
  ]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);

  await page.route(/\/api\//, async (route) => {
    const url = route.request().url();
    const json = (body: unknown) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });

    if (url.includes('/api/users/me/onboarding-state'))
      return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (url.includes('/api/users/me')) return json(USER);
    if (url.includes('/api/organizations/current'))
      return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (url.includes('/api/organizations/mine'))
      return json([{ id: 'o1', name: 'Acme', role: 'ADMIN', joinedAt: '2026-01-01' }]);
    if (url.includes('/api/license/status'))
      return json({ plan: 'community', status: 'active' });
    if (url.includes('/api/connectors')) return json([]);
    if (url.includes('/api/mcp-servers')) return json(options.servers ?? []);
    if (url.includes('/api/audit/logs'))
      return json({ logs: [], total: 0, page: 0, pageSize: 50 });
    if (url.includes('/api/audit/stats'))
      return json({ invocations24h: 0, errors24h: 0 });
    if (url.includes('/api/audit/analytics'))
      return json({ daily: [], topTools: [], totalInvocations: 0, successRate: 100, avgDuration: 0 });
    return json({});
  });
}

test.describe('shared EmptyState component', () => {
  test('empty connectors screen renders page variant with accessible actions', async ({ page }) => {
    await fakeSession(page);
    await page.goto('/connectors');

    const heading = page.getByRole('heading', { name: 'No connectors yet' });
    await expect(heading).toBeVisible();
    await expect(
      page.getByText('Add your first API connector to start generating MCP tools.')
    ).toBeVisible();

    // Decorative icon container is hidden from assistive technology.
    const iconContainer = page.locator('[aria-hidden="true"]').filter({ has: page.locator('svg') }).first();
    await expect(iconContainer).toHaveAttribute('aria-hidden', 'true');

    // Primary and secondary actions are keyboard-accessible.
    const browseLink = page.getByRole('link', { name: 'Browse Adapters' });
    await expect(browseLink).toBeVisible();
    await browseLink.focus();
    await expect(browseLink).toBeFocused();
  });

  test('empty MCP servers screen renders page variant and inline search empty state', async ({ page }) => {
    await fakeSession(page);
    await page.goto('/mcp-server');

    const createBtn = page.getByRole('button', { name: 'Create your first MCP Server' });
    await expect(createBtn).toBeVisible();
    await createBtn.click();
    await expect(page.getByRole('heading', { name: 'Create MCP Server' })).toBeVisible();

    // Now test inline variant when servers exist but search matches none.
    await fakeSession(page, {
      servers: [
        {
          id: 's1',
          name: 'Default Server',
          slug: 'default',
          isActive: true,
          description: '',
          connectors: [],
          apiKeys: [],
          clientsConnected: 0,
        },
      ],
    });
    await page.goto('/mcp-server');
    const searchInput = page.getByRole('textbox').first();
    await expect(searchInput).toBeVisible();
    await searchInput.fill('nonexistent-server-xyz');
    await expect(
      page.getByRole('heading', { name: 'No MCP servers match your search.' })
    ).toBeVisible();
  });

  test('logs page renders inline empty state when no tool calls recorded yet', async ({ page }) => {
    await fakeSession(page);
    await page.goto('/logs');

    await expect(
      page.getByRole('heading', { name: 'No tool calls recorded yet.' })
    ).toBeVisible();
    await expect(
      page.getByText('Every call an AI client makes to one of your tools shows up here', { exact: false })
    ).toBeVisible();
  });

  test('responsive layout at 390px viewport has no horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await fakeSession(page);

    for (const path of ['/connectors', '/mcp-server', '/logs']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(() => {
        const doc = document.documentElement;
        return doc.scrollWidth > doc.clientWidth;
      });
      expect(overflow, `Expected no horizontal overflow on ${path} at 390px`).toBe(false);
    }
  });

  test('light and dark theme compatibility on empty connectors screen', async ({ page }) => {
    await fakeSession(page);
    await page.goto('/connectors');

    const heading = page.getByRole('heading', { name: 'No connectors yet' });
    await expect(heading).toBeVisible();

    const html = page.locator('html');
    const wasDark = await html.evaluate((el) => el.classList.contains('dark'));
    const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);

    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(html).evaluate((el, prev) => el.classList.contains('dark') !== prev, wasDark);
    await expect(heading).toBeVisible();

    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(darkBg).not.toBe(lightBg);
  });
});
