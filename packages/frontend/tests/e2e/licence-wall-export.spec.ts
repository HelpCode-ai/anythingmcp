import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

/**
 * Cloud: on the licence wall of an ended plan or trial an administrator can
 * download the connectors and tools; the wall stays, and nobody else sees it.
 */

const FILE = { version: '1.0', secretsIncluded: false, connectors: [{ name: 'Shop', type: 'REST', tools: [] }] };
const TRIAL_ENDED = { plan: 'trial', status: 'expired', trialDaysLeft: 0 };

async function cloudSession(page: Page, role: string, status: Record<string, unknown>, exportStatus = 200) {
  const seen = { exports: 0 };
  const user = { id: 'u1', email: 'member@example.test', name: 'Mia Member', role, organizationId: 'o1', emailVerified: true };
  const origin = test.info().project.use.baseURL ?? 'http://localhost:3100';
  await page.context().addCookies([{ name: 'amcp_token', value: 't', url: origin }]);
  await page.addInitScript((u) => {
    localStorage.setItem('amcp_token', 't');
    localStorage.setItem('amcp_user', JSON.stringify(u));
  }, user);
  await page.route(/\/(api|health)\//, async (route) => {
    const p = new URL(route.request().url()).pathname;
    const json = (body: unknown, code = 200) =>
      route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/health/server-info') {
      return json({ deploymentMode: 'cloud', mcpAuthMode: 'oauth2', hasUsers: true, registrationEnabled: true, ssoProviders: [] });
    }
    if (p.endsWith('/connectors/export-all')) {
      seen.exports += 1;
      return json(exportStatus === 200 ? FILE : { message: 'no' }, exportStatus);
    }
    if (p.endsWith('/license/status')) return json({ features: null, expiresAt: null, instanceId: null, ...status });
    if (p.endsWith('/license/wall')) return json({ wall: { variant: 'control' } });
    if (p.endsWith('/license/usage')) {
      const cap = { current: 1, max: null, isOver: false };
      return json({ plan: null, connectors: cap, mcpServers: cap, users: cap, isOverAny: false });
    }
    if (p.endsWith('/license/refresh')) return json({ refreshed: false });
    if (p.endsWith('/users/me/onboarding-state')) return json({ onboardingCompletedAt: null });
    if (p.endsWith('/users/me')) return json(user);
    if (p.endsWith('/organizations/current')) return json({ id: 'o1', name: 'Example GmbH', createdAt: new Date().toISOString() });
    if (p.endsWith('/organizations/mine')) return json([{ id: 'o1', name: 'Example GmbH', role, joinedAt: new Date().toISOString() }]);
    if (p.endsWith('/audit/stats')) return json({ invocations24h: 0, errors24h: 0 });
    if (p.endsWith('/connectors') || p.endsWith('/adapters') || p.endsWith('/mcp-servers')) return json([]);
    return json({});
  });
  return seen;
}

const wallAction = (page: Page) => page.getByRole('button', { name: 'Export your connectors and tools' });

test.describe('Licence wall: export (cloud)', () => {
  test('an administrator downloads the file and stays on the wall', async ({ page }) => {
    await cloudSession(page, 'ADMIN', TRIAL_ENDED);
    await page.goto('/connectors');
    await expect(wallAction(page)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('wall-export')).toContainText('Passwords, keys and tokens are not in the file.');

    const [download] = await Promise.all([page.waitForEvent('download'), wallAction(page).click()]);
    expect(download.suggestedFilename()).toMatch(/^anythingmcp-backup-\d{4}-\d{2}-\d{2}\.json$/);
    expect(JSON.parse(readFileSync(await download.path(), 'utf8'))).toEqual(FILE);
    await expect(page.getByTestId('wall-export')).toContainText('The file was downloaded.');
    await expect(page.getByRole('heading', { name: 'Your Trial Has Expired' })).toBeVisible();
  });

  test('a lapsed plan offers it too', async ({ page }) => {
    await cloudSession(page, 'ADMIN', { plan: 'team', status: 'expired' });
    await page.goto('/');
    await expect(wallAction(page)).toBeVisible({ timeout: 20_000 });
  });

  test('says so when the export fails', async ({ page }) => {
    await cloudSession(page, 'ADMIN', TRIAL_ENDED, 500);
    await page.goto('/');
    await wallAction(page).click({ timeout: 20_000 });
    await expect(page.getByTestId('wall-export')).toContainText('The export did not work.');
  });

  test('a member who is not an administrator does not see it', async ({ page }) => {
    const seen = await cloudSession(page, 'EDITOR', TRIAL_ENDED);
    await page.goto('/connectors');
    await expect(page.getByRole('heading', { name: 'Your Trial Has Expired' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('wall-export')).toHaveCount(0);
    expect(seen.exports).toBe(0);
  });

  test('a workspace that never had a plan does not offer it', async ({ page }) => {
    await cloudSession(page, 'ADMIN', { plan: null, status: 'none' });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Start 7-Day Free Trial' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('wall-export')).toHaveCount(0);
  });
});
