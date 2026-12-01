import { expect, test, type Page } from '@playwright/test';

/**
 * Deleting the account or signing out of all devices already ends the
 * session on the server. The sign-out that follows used to call
 * POST /api/auth/logout anyway with the dead token, which always answered 401.
 * The browser still forgets the session and lands on /login.
 */

const USER = {
  id: 'u1',
  email: 'ada@example.test',
  name: 'Ada',
  role: 'ADMIN',
  organizationId: 'o1',
  emailVerified: true,
};

async function session(page: Page) {
  const calls: string[] = [];
  const origin = test.info().project.use.baseURL ?? 'http://localhost:3100';
  await page.context().addCookies([{ name: 'amcp_token', value: 't', url: origin }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 't');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);
  await page.route(/\/(api|health)\//, async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (req.method() !== 'GET') calls.push(`${req.method()} ${p}`);
    if (p === '/health/server-info') {
      return json({ deploymentMode: 'self-hosted', mcpAuthMode: 'oauth2', hasUsers: true, registrationEnabled: true, ssoProviders: [] });
    }
    if (req.method() === 'DELETE' && p === '/api/users/me') return json({ message: 'Account deleted' });
    if (req.method() === 'POST' && p === '/api/auth/logout-all') return json({ message: 'Signed out everywhere' });
    if (req.method() === 'POST' && p === '/api/auth/logout') return json({ message: 'Unauthorized' }, 401);
    if (p.endsWith('/organizations/current')) return json({ id: 'o1', name: 'Acme', createdAt: new Date().toISOString() });
    if (p.endsWith('/organizations/mine')) return json([{ id: 'o1', name: 'Acme', role: 'ADMIN', joinedAt: new Date().toISOString() }]);
    if (p.endsWith('/users/me/onboarding-state')) return json({ onboardingCompletedAt: new Date().toISOString() });
    if (p === '/api/users/me') return json(USER);
    if (p.endsWith('/license/status')) return json({ plan: 'community', status: 'active', expiresAt: null, features: {} });
    if (p.endsWith('/connectors') || p.endsWith('/adapters') || p.endsWith('/mcp-servers')) return json([]);
    return json({});
  });
  return { calls };
}

test.describe('Sign-out after the server already ended the session', () => {
  test('deleting the account does not call /api/auth/logout', async ({ page }) => {
    const { calls } = await session(page);
    await page.goto('/settings');
    await page.getByRole('button', { name: 'Delete my account' }).click({ timeout: 15_000 });
    const dialog = page.getByRole('dialog');
    await dialog.locator('input[type="password"]').fill('secret-password');
    await dialog.locator('input[type="text"]').fill('DELETE');
    await dialog.getByRole('button', { name: 'Delete my account' }).click();

    await expect(page).toHaveURL(/\/login/);
    expect(calls).toContain('DELETE /api/users/me');
    expect(calls).not.toContain('POST /api/auth/logout');
  });

  test('signing out of all devices does not call /api/auth/logout', async ({ page }) => {
    const { calls } = await session(page);
    await page.goto('/settings');
    await page.getByRole('button', { name: 'Sign out of all devices' }).click({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Yes, sign out everywhere' }).click();

    await expect(page).toHaveURL(/\/login/);
    expect(calls).toContain('POST /api/auth/logout-all');
    expect(calls).not.toContain('POST /api/auth/logout');
  });
});
