import { expect, test } from '@playwright/test';

/**
 * Safari throws `SecurityError: The operation is insecure` on any access to
 * `window.sessionStorage` when the browser blocks site storage. The connector
 * page read a one-time notice from sessionStorage on mount, so the error took
 * the whole page down (Sentry CLOUD-FRONTEND-12). It must render anyway.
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
  name: 'Storage Blocked Connector',
  type: 'REST',
  baseUrl: 'https://api.example.com',
  authType: 'NONE',
  authConfig: null,
  isActive: true,
  headers: {},
  envVars: { API_REGION: 'eu' },
  maskedEnvVars: [],
  config: {},
  tools: [],
  createdAt: '2026-09-01T00:00:00Z',
  userId: 'u1',
  organizationId: 'o1',
};

test('connector page renders when sessionStorage throws SecurityError', async ({ page, baseURL }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: baseURL! }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(user));
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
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

  await expect(page.getByRole('button', { name: 'Edit (1)' })).toBeVisible();
  expect(pageErrors.filter((m) => m.includes('insecure'))).toEqual([]);
});
