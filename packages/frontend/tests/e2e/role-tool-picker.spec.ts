import { expect, test, type Page } from '@playwright/test';

/**
 * The tool picker of Settings → Roles → Manage tools in a workspace with many
 * connectors. The page used to request the tools of every connector one by
 * one; past about 100 connectors that hit the API's rate limit (100 requests
 * a minute), and the picker said "No tools available" although every tool
 * existed. It now takes the tools from the connector list: one request.
 */

const USER = {
  id: 'u1',
  email: 'admin@example.com',
  name: 'Admin',
  role: 'ADMIN',
  organizationId: 'o1',
  emailVerified: true,
};

const CONNECTOR_COUNT = 150;

function manyConnectors() {
  return Array.from({ length: CONNECTOR_COUNT }, (_, i) => ({
    id: `c${i}`,
    name: `DB ${String(i).padStart(3, '0')}`,
    type: 'DATABASE',
    tools: [
      { id: `t${i}-q`, name: `db${i}_execute_query`, createdAt: '2026-01-02T00:00:00Z' },
      { id: `t${i}-s`, name: `db${i}_get_database_schema`, createdAt: '2026-01-01T00:00:00Z' },
    ],
  }));
}

async function openRoles(page: Page, connectorsResponse: { status: number; body: unknown }) {
  const perConnectorToolRequests: string[] = [];
  const puts: string[] = [];
  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);

  await page.route(/\/api\//, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (req.method() === 'PUT') {
      puts.push(url.pathname);
      return json({ message: 'ok' });
    }
    if (/^\/api\/connectors\/[^/]+\/tools$/.test(url.pathname)) {
      perConnectorToolRequests.push(url.pathname);
      return json({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }, 429);
    }
    if (url.pathname === '/api/connectors') return json(connectorsResponse.body, connectorsResponse.status);
    if (url.pathname === '/api/roles') {
      return json([
        { id: 'r1', name: 'Client DB', description: null, isSystem: false, _count: { users: 1, toolAccess: 2 } },
      ]);
    }
    if (url.pathname === '/api/roles/r1/tools') {
      return json([
        { id: 'g1', roleId: 'r1', toolId: 't7-q', callsPerMinute: null, callsPerHour: null, tool: { id: 't7-q', name: 'db7_execute_query', connector: { id: 'c7', name: 'DB 007' } } },
        { id: 'g2', roleId: 'r1', toolId: 't7-s', callsPerMinute: null, callsPerHour: null, tool: { id: 't7-s', name: 'db7_get_database_schema', connector: { id: 'c7', name: 'DB 007' } } },
      ]);
    }
    if (url.pathname === '/api/users') return json([]);
    if (url.pathname.startsWith('/api/users/me/onboarding-state')) return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (url.pathname === '/api/users/me') return json(USER);
    if (url.pathname === '/api/organizations/current') return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (url.pathname === '/api/organizations/mine') return json([{ id: 'o1', name: 'Acme', role: 'ADMIN', joinedAt: '2026-01-01' }]);
    if (url.pathname === '/api/license/status') return json({ plan: 'team', status: 'active' });
    return json({});
  });

  await page.goto('/settings/roles');
  await page.getByRole('button', { name: 'Manage tools' }).click();
  return { perConnectorToolRequests, puts };
}

test.describe('role tool picker', () => {
  test('lists the tools of 150 connectors without one request per connector', async ({ page }) => {
    const { perConnectorToolRequests } = await openRoles(page, { status: 200, body: manyConnectors() });

    await expect(page.getByText(`Select all (${CONNECTOR_COUNT * 2})`)).toBeVisible();
    await expect(page.getByText(`2/${CONNECTOR_COUNT * 2} selected`)).toBeVisible();
    await expect(page.getByText('No tools available', { exact: false })).toHaveCount(0);
    await expect(page.getByTestId('tools-load-failed')).toHaveCount(0);
    expect(perConnectorToolRequests).toEqual([]);
  });

  test('says the list failed to load and blocks Save instead of showing no tools', async ({ page }) => {
    const { puts } = await openRoles(page, {
      status: 429,
      body: { statusCode: 429, message: 'ThrottlerException: Too Many Requests' },
    });

    // The roles still show although the connector list failed.
    await expect(page.getByText('Client DB', { exact: true })).toBeVisible();
    await expect(page.getByTestId('tools-load-failed')).toBeVisible();
    await expect(page.getByText('No tools available', { exact: false })).toHaveCount(0);
    const save = page.getByRole('button', { name: /^Save \(2 tools\)$/ });
    await expect(save).toBeDisabled();
    expect(puts).toEqual([]);
  });
});
