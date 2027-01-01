import { expect, test, type Page } from '@playwright/test';

/**
 * Cloud: an account whose workspace was deleted signs in to a new, empty one
 * (`freeTrial: false` in the licence status). The wall offers the plans and no
 * free trial, and the account can still be deleted in the settings behind it.
 */

const USER = {
  id: 'u1',
  email: 'member@example.test',
  name: 'Mia Member',
  role: 'ADMIN',
  organizationId: 'o2',
  emailVerified: true,
};

async function cloudSession(page: Page, status: Record<string, unknown>) {
  const deleted: unknown[] = [];
  const origin = test.info().project.use.baseURL ?? 'http://localhost:3100';
  await page.context().addCookies([{ name: 'amcp_token', value: 't', url: origin }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 't');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);
  await page.route(/\/(api|health)\//, async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/health/server-info') {
      return json({ deploymentMode: 'cloud', mcpAuthMode: 'oauth2', hasUsers: true, registrationEnabled: true, ssoProviders: [] });
    }
    if (req.method() === 'DELETE' && p.endsWith('/users/me')) {
      deleted.push(req.postDataJSON());
      return json({ message: 'Account deleted' });
    }
    if (p.endsWith('/license/status')) return json({ features: null, expiresAt: null, instanceId: null, ...status });
    if (p.endsWith('/users/me/onboarding-state')) return json({ onboardingCompletedAt: null });
    if (p.endsWith('/users/me')) return json(USER);
    if (p.endsWith('/organizations/current')) return json({ id: 'o2', name: "Mia Member's Workspace", createdAt: new Date().toISOString() });
    if (p.endsWith('/organizations/mine')) return json([{ id: 'o2', name: "Mia Member's Workspace", role: 'ADMIN', joinedAt: new Date().toISOString() }]);
    if (p.endsWith('/auth/social/identities')) return json({ hasPassword: true, providers: [] });
    if (p.endsWith('/audit/stats')) return json({ invocations24h: 0, errors24h: 0 });
    if (p.endsWith('/connectors') || p.endsWith('/adapters') || p.endsWith('/mcp-servers')) return json([]);
    return json({});
  });
  return { deleted };
}

test.describe('Licence wall of a new workspace after a deletion (cloud)', () => {
  test('offers the plans, not a free trial, and the account can be deleted', async ({ page }) => {
    const { deleted } = await cloudSession(page, { plan: null, status: 'none', freeTrial: false });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Choose a plan for your new workspace' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('link', { name: 'View Plans & Purchase License' })).toBeVisible();
    await expect(page.getByRole('button', { name: /trial/i })).toHaveCount(0);

    await page.getByRole('link', { name: 'Delete your account' }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await page.getByRole('button', { name: /^Delete/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('input[type="password"]').fill('Correct#Horse1');
    await dialog.locator('input[type="text"]').fill('DELETE');
    await dialog.getByRole('button', { name: /^Delete/ }).click();
    await expect.poll(() => deleted).toEqual([{ password: 'Correct#Horse1', confirm: 'DELETE' }]);
  });

  test('the licence settings do not offer a free trial either', async ({ page }) => {
    await cloudSession(page, { plan: null, status: 'none', freeTrial: false });
    await page.goto('/settings/license');
    await expect(page.getByRole('heading', { name: 'Current plan' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: /trial/i })).toHaveCount(0);
  });

  test('a workspace that never had a licence still starts its free trial here', async ({ page }) => {
    await cloudSession(page, { plan: null, status: 'none' });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Start 7-Day Free Trial' })).toBeVisible({ timeout: 20_000 });
  });
});
