import { expect, test, type Page } from '@playwright/test';

/**
 * A connector whose users each enter their own API token (per-user values):
 * a member types their own token into the Sign-in card, it goes to
 * PUT /my-credential and is never shown back; the card then says it is
 * saved. The API is mocked.
 */

const USER = {
  id: 'u2',
  email: 'member@example.com',
  name: 'Member',
  role: 'EDITOR',
  organizationId: 'o1',
  emailVerified: true,
};

const CONNECTOR = {
  id: 'c1',
  name: 'weclapp ERP',
  type: 'REST',
  baseUrl: 'https://{{WECLAPP_TENANT}}.weclapp.com/webapp/api/v2',
  authType: 'API_KEY',
  isActive: true,
  headers: null,
  envVars: { WECLAPP_TENANT: 'acme', WECLAPP_API_TOKEN: '' },
  maskedEnvVars: ['WECLAPP_API_TOKEN'],
  missingVariables: [],
  config: { adapterSlug: 'weclapp', userVariables: ['WECLAPP_API_TOKEN'] },
  credentialScope: 'USER',
  setupStatus: 'ready',
  tools: [],
  createdAt: '2026-11-01T00:00:00Z',
  userId: 'u1',
  organizationId: 'o1',
};

async function signIn(page: Page) {
  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);
}

async function mockApi(page: Page) {
  const puts: unknown[] = [];
  let connected = false;
  await page.route(/\/api\//, async (route) => {
    const req = route.request();
    const url = req.url();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.includes('/api/connectors/c1/my-credential')) {
      if (req.method() === 'PUT') {
        puts.push(req.postDataJSON());
        connected = true;
        return json({ connected: true, authorizedAt: '2026-11-30T09:00:00.000Z' });
      }
      return json({
        connected,
        available: true,
        variablesEnabled: true,
        mode: 'variables',
        variables: [{ name: 'WECLAPP_API_TOKEN', label: 'API token', secret: true }],
        ...(connected ? {} : { missingVariables: ['WECLAPP_API_TOKEN'] }),
        sharedFallback: false,
      });
    }
    if (url.includes('/api/connectors/proxy-availability')) return json({ available: false });
    if (url.includes('/api/connectors/c1/catalog-diff')) return json({ catalogManaged: false });
    if (url.includes('/api/connectors/c1')) return json(CONNECTOR);
    if (url.includes('/api/users/me/onboarding-state')) return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (url.includes('/api/users/me')) return json(USER);
    if (url.includes('/api/organizations/current')) return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (url.includes('/api/organizations/mine')) return json([{ id: 'o1', name: 'Acme', role: 'EDITOR', joinedAt: '2026-01-01' }]);
    if (url.includes('/api/license/status')) return json({ plan: 'enterprise', status: 'active' });
    if (url.includes('/api/connectors')) return json([CONNECTOR]);
    return json({});
  });
  return puts;
}

test.describe('Connector page: per-user values', () => {
  test('a member saves their own token, which is never shown back', async ({ page }) => {
    await signIn(page);
    const puts = await mockApi(page);
    await page.goto('/connectors/c1');

    const card = page.getByTestId('own-values');
    await expect(card.getByText('Not connected yet')).toBeVisible();
    const field = card.getByLabel('API token');
    await expect(field).toHaveAttribute('type', 'password');
    await field.fill('my-own-token-123');
    await card.getByRole('button', { name: 'Save and connect' }).click();

    await expect(page.getByRole('status').filter({ hasText: 'Saved. Your calls now use your own account.' })).toBeVisible();
    expect(puts).toEqual([{ variables: { WECLAPP_API_TOKEN: 'my-own-token-123' } }]);
    await expect(field).toHaveValue('');
    await expect(card.getByRole('button', { name: 'Remove my access data' })).toBeVisible();
    // A member who does not own the connector sees no admin list and no switch.
    await expect(page.getByTestId('connected-users')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Use one shared sign-in' })).toHaveCount(0);
  });
});
