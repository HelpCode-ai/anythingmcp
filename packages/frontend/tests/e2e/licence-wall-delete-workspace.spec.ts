import { expect, test, type Page } from '@playwright/test';

/**
 * Cloud: on the licence wall of an ended plan or trial an administrator can
 * delete the workspace, with the confirmation of the organization settings.
 * The dialog opens on the wall; no page behind it does.
 */

const NAME = 'Example GmbH';
const TRIAL_ENDED = { plan: 'trial', status: 'expired', trialDaysLeft: 0 };
const NEXT = { id: 'o2', name: "Mia's Workspace" };

async function cloudSession(
  page: Page,
  { role = 'ADMIN', status = TRIAL_ENDED as Record<string, unknown>, answer = null as null | { status: number; body: unknown } } = {},
) {
  const deleted: unknown[] = [];
  const portal: unknown[] = [];
  const user = { id: 'u1', email: 'member@example.test', name: 'Mia Member', role, organizationId: 'o1', emailVerified: true };
  const origin = test.info().project.use.baseURL ?? 'http://localhost:3100';
  await page.context().addCookies([{ name: 'amcp_token', value: 't', url: origin }]);
  await page.addInitScript((u) => {
    localStorage.setItem('amcp_token', 't');
    localStorage.setItem('amcp_user', JSON.stringify(u));
  }, user);
  await page.route(/\/(api|health)\//, async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const json = (body: unknown, code = 200) =>
      route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/health/server-info') {
      return json({ deploymentMode: 'cloud', mcpAuthMode: 'oauth2', hasUsers: true, registrationEnabled: true, ssoProviders: [] });
    }
    if (req.method() === 'DELETE' && p.endsWith('/organizations/current')) {
      deleted.push(req.postDataJSON());
      if (answer) return json(answer.body, answer.status);
      return json({ accessToken: 't2', user: { ...user, organizationId: NEXT.id }, organization: NEXT, autoCreated: true });
    }
    if (p.endsWith('/license/billing-portal')) {
      portal.push(req.postDataJSON());
      return json({ message: 'no' }, 500);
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
    if (p.endsWith('/organizations/current')) return json({ id: 'o1', name: NAME, createdAt: new Date().toISOString() });
    if (p.endsWith('/organizations/mine')) return json([{ id: 'o1', name: NAME, role, joinedAt: new Date().toISOString() }]);
    if (p.endsWith('/audit/stats')) return json({ invocations24h: 0, errors24h: 0 });
    if (p.endsWith('/connectors') || p.endsWith('/adapters') || p.endsWith('/mcp-servers')) return json([]);
    return json({});
  });
  return { deleted, portal };
}

const wallAction = (page: Page) => page.getByRole('button', { name: 'Delete this workspace' });

test.describe('Licence wall: delete the workspace (cloud)', () => {
  test('asks for the name, then deletes and opens the next workspace', async ({ page }) => {
    const { deleted } = await cloudSession(page);
    await page.goto('/connectors');
    await wallAction(page).click({ timeout: 20_000 });

    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('It cannot be undone. Your account stays.');
    const submit = dialog.getByRole('button', { name: 'Delete workspace' });
    await expect(submit).toBeDisabled();
    await dialog.getByRole('textbox').fill('Example');
    await expect(submit).toBeDisabled();
    await dialog.getByRole('textbox').fill(NAME);
    await submit.click();

    await expect.poll(() => deleted).toEqual([{ confirmName: NAME }]);
    await page.waitForURL((url) => url.pathname === '/');
  });

  test('cancelling leaves the wall as it was', async ({ page }) => {
    const { deleted } = await cloudSession(page);
    await page.goto('/');
    await wallAction(page).click({ timeout: 20_000 });
    await page.getByRole('dialog').getByRole('textbox').fill(NAME);
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Your Trial Has Expired' })).toBeVisible();
    await wallAction(page).click();
    await expect(page.getByRole('dialog').getByRole('textbox')).toHaveValue('');
    expect(deleted).toEqual([]);
  });

  test('a subscription that is still charged has to be cancelled first', async ({ page }) => {
    const { portal } = await cloudSession(page, {
      status: { plan: 'team', status: 'expired', paymentFailed: true },
      answer: { status: 409, body: { code: 'active_subscription', message: 'x', organizations: [{ id: 'o1', name: NAME }] } },
    });
    await page.goto('/');
    await wallAction(page).click({ timeout: 20_000 });
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox').fill(NAME);
    await dialog.getByRole('button', { name: 'Delete workspace' }).click();
    await dialog.getByRole('button', { name: 'Cancel subscription' }).click();
    await expect.poll(() => portal.length).toBe(1);
  });

  test('a member who is not an administrator does not see it', async ({ page }) => {
    await cloudSession(page, { role: 'EDITOR' });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Your Trial Has Expired' })).toBeVisible({ timeout: 20_000 });
    await expect(wallAction(page)).toHaveCount(0);
  });

  test('is not offered in a workspace that never had a plan', async ({ page }) => {
    await cloudSession(page, { status: { plan: null, status: 'none' } });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Start 7-Day Free Trial' })).toBeVisible({ timeout: 20_000 });
    await expect(wallAction(page)).toHaveCount(0);
  });

  test('the organization settings stay behind the wall', async ({ page }) => {
    await cloudSession(page);
    await page.goto('/settings/organization');
    await expect(page.getByRole('heading', { name: 'Your Trial Has Expired' })).toBeVisible({ timeout: 20_000 });
  });
});

test('Spanish: the dialog and the notice are in the language of the wall', async ({ browser }) => {
  const context = await browser.newContext({ locale: 'es-ES' });
  const page = await context.newPage();
  await cloudSession(page, {
    answer: { status: 409, body: { code: 'active_subscription', message: 'x', organizations: [{ id: 'o1', name: NAME }] } },
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Eliminar este workspace' }).click({ timeout: 20_000 });
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill(NAME);
  await dialog.getByRole('button', { name: 'Eliminar workspace' }).click();
  await expect(dialog.getByRole('button', { name: 'Cancelar la suscripción' })).toBeVisible();
  await context.close();
});
