import { expect, test, type Page } from '@playwright/test';

/**
 * Signing in where a dashboard page sent the visitor.
 *
 * Regression: a page opened in the browser while signed out (or with an
 * expired session) was answered with the proxy's redirect to /login. The
 * client router kept that answer, and after a successful sign-in its
 * `router.push` to the same page reused it: back to /login, with no request
 * to the server. The button stopped spinning and nothing else happened; only
 * a reload or a typed address got in.
 */
const USER = {
  id: 'u1',
  email: 'jane@example.test',
  name: 'Jane',
  role: 'ADMIN',
  organizationId: 'o1',
  emailVerified: true,
};

async function backend(page: Page, opts: { staleSession?: boolean } = {}) {
  if (opts.staleSession) {
    await page.addInitScript((user) => {
      // Seed once: the sign-in later in the test must not be overwritten.
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('amcp_token', 'stale-token');
      localStorage.setItem('amcp_user', JSON.stringify(user));
      document.cookie = 'amcp_token=stale-token; path=/';
    }, USER);
  }
  await page.route(/\/(api|health)\//, async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/health/server-info') {
      return json({ deploymentMode: 'self-hosted', mcpAuthMode: 'oauth2', hasUsers: true, registrationEnabled: true, ssoProviders: [] });
    }
    if (p === '/api/auth/login' && req.method() === 'POST') return json({ accessToken: 'fresh-token', user: USER });
    if (!(req.headers()['authorization'] ?? '').includes('fresh-token')) {
      // No session yet, or the stale one: every authenticated call is refused.
      return json({ statusCode: 401, message: 'Unauthorized' }, 401);
    }
    if (p === '/api/users/me') return json(USER);
    if (p === '/api/organizations/mine') return json([{ id: 'o1', name: 'Main', role: 'ADMIN', joinedAt: '2026-10-01' }]);
    if (p === '/api/organizations/current') return json({ id: 'o1', name: 'Main', createdAt: '2026-10-01' });
    if (p === '/api/connectors' || p === '/api/adapters' || p === '/api/adapters/starter-pack') return json([]);
    return json({});
  });
}

async function signIn(page: Page) {
  await page.locator('#auth-email').fill(USER.email);
  await page.locator('#auth-password').fill('Str0ng#Passw0rd');
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
}

test.describe('signing in after a redirect to /login', () => {
  // The first client-side visit to /connectors compiles that route in
  // `next dev`; on a cold CI runner that alone can take most of the default
  // 30 s, and the test then timed out waiting for the redirect to /login.
  test.setTimeout(60_000);

  test('reaches the page the router last saw redirected to /login', async ({ page }) => {
    await backend(page);
    await page.goto('/login');
    await expect(page.locator('#auth-email')).toBeVisible({ timeout: 15_000 });

    // A client-side visit while signed out: the proxy answers with /login,
    // and the router remembers that answer for /connectors.
    await page.evaluate(() => (window as any).next.router.push('/connectors'));
    await page.waitForURL(/\/login\?redirect=%2Fconnectors$/, { timeout: 30_000 });

    await signIn(page);
    await page.waitForURL((url) => url.pathname === '/connectors', { timeout: 15_000 });
  });

  test('a connector page opened with an expired session comes back to that connector', async ({ page }) => {
    await backend(page, { staleSession: true });
    await page.goto('/connectors/c1');

    // The connector page's own failed load must not replace the way back.
    await page.waitForURL(/\/login\?redirect=/, { timeout: 15_000 });
    await expect(page.locator('#auth-email')).toBeVisible();
    expect(new URL(page.url()).searchParams.get('redirect')).toBe('/connectors/c1');

    await signIn(page);
    await page.waitForURL((url) => url.pathname === '/connectors/c1', { timeout: 15_000 });
  });
});
