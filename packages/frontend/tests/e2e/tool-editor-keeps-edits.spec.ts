import { expect, test } from '@playwright/test';

/**
 * The connector page hands the tool editor a new `existingTool` object on
 * every render. The editor reset its form whenever that object changed, so
 * any re-render of the page while a tool was open (here: opening the
 * "Add Tool" panel) threw away what the user had typed.
 */

const USER = {
  id: 'u1',
  email: 'test@example.com',
  name: 'Test User',
  role: 'ADMIN',
  organizationId: 'o1',
  emailVerified: true,
};

const CONNECTOR = {
  id: 'c1',
  name: 'Tool Edit Connector',
  type: 'REST',
  baseUrl: 'https://api.example.com',
  authType: 'NONE',
  authConfig: null,
  isActive: true,
  headers: {},
  envVars: { API_REGION: 'eu' },
  maskedEnvVars: [],
  config: {},
  tools: [
    {
      id: 't1',
      name: 'get_users',
      description: 'List users.',
      isEnabled: true,
      parameters: { type: 'object', properties: {} },
      endpointMapping: { method: 'GET', path: '/users' },
      responseMapping: null,
    },
  ],
  createdAt: '2026-09-01T00:00:00Z',
  userId: 'u1',
  organizationId: 'o1',
};

test('editing a tool keeps typed text when the page re-renders', async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: baseURL! }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);

  await page.route(/\/api\//, async (route) => {
    const url = route.request().url();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.includes('/api/connectors/proxy-availability')) return json({ available: false });
    if (url.includes('/api/connectors/c1/catalog-diff')) return json({ catalogManaged: false });
    if (url.includes('/api/connectors/c1')) return json(CONNECTOR);
    if (url.includes('/api/users/me/onboarding-state')) return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (url.includes('/api/users/me')) return json(USER);
    if (url.includes('/api/organizations/current')) return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (url.includes('/api/organizations/mine')) return json([{ id: 'o1', name: 'Acme', role: 'ADMIN', joinedAt: '2026-01-01' }]);
    if (url.includes('/api/license/status')) return json({ plan: 'community', status: 'active' });
    if (url.includes('/api/connectors')) return json([CONNECTOR]);
    return json({});
  });

  await page.goto('/connectors/c1');

  const card = page.locator('div', { has: page.getByText('get_users', { exact: true }) }).filter({
    has: page.getByRole('button', { name: 'Edit', exact: true }),
  });
  await card.last().getByRole('button', { name: 'Edit', exact: true }).click();

  const nameField = page.getByPlaceholder('get_users');
  await expect(nameField).toHaveValue('get_users');
  await nameField.fill('list_active_users');

  // Re-renders the page while the editor stays open.
  await page.getByRole('button', { name: 'Add Tool' }).click();

  await expect(page.getByPlaceholder('get_users')).toHaveCount(2);
  await expect(page.getByPlaceholder('get_users').last()).toHaveValue('list_active_users');
});
