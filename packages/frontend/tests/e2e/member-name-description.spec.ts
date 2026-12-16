import { test, expect, type Page } from '@playwright/test';

/**
 * Settings → Users: an admin edits a member's name and the admin-only
 * description (issue #2096). The backend decides whether a rename is allowed;
 * the page shows its answer and never sends an unchanged name, so a member of
 * several Cloud workspaces can still get a description.
 */

const ADMIN = {
  id: 'u1',
  email: 'admin@example.test',
  name: 'Ada Admin',
  role: 'ADMIN',
  organizationId: 'o1',
  emailVerified: true,
};

const member = (over: Record<string, unknown> = {}) => ({
  id: 'u2',
  email: 'sigita@example.test',
  name: 'sigita@example.test',
  role: 'VIEWER',
  organizationId: 'o1',
  mcpRoles: [],
  createdAt: '2026-12-01T08:00:00.000Z',
  joinedAt: '2026-12-01T08:00:00.000Z',
  deactivatedAt: null,
  active: true,
  learningMode: 'inherit',
  learningOptOut: false,
  memoryAccess: 'inherit',
  description: null,
  ...over,
});

async function session(page: Page, patch: (body: any) => { status: number; body: unknown }) {
  const origin = test.info().project.use.baseURL ?? 'http://localhost:3100';
  const patches: any[] = [];
  await page.context().addCookies([{ name: 'amcp_token', value: 't', url: origin }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 't');
    localStorage.setItem('amcp_user', JSON.stringify(user));
    localStorage.setItem('amcp_card_trial_prompt:u1', 'shown');
  }, ADMIN);
  await page.route(/\/(api|health)\//, async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/health/server-info') {
      return json({ deploymentMode: 'self-hosted', mcpAuthMode: 'oauth2', hasUsers: true, registrationEnabled: true, ssoProviders: [] });
    }
    if (p.endsWith('/users/me/onboarding-state')) return json({ onboardingCompletedAt: new Date().toISOString() });
    if (p.endsWith('/users/me')) return json(ADMIN);
    if (p === '/api/users/u2' && req.method() === 'PATCH') {
      const body = req.postDataJSON();
      patches.push(body);
      const res = patch(body);
      return json(res.body, res.status);
    }
    if (p === '/api/users') return json([member({ ...ADMIN, id: 'u1' }), member()]);
    if (p.endsWith('/license/status')) return json({ plan: null, status: 'none', features: {} });
    if (p.endsWith('/users/invitations') || p.endsWith('/roles')) return json([]);
    return json({});
  });
  return patches;
}

test('an admin renames a member and adds a description', async ({ page }) => {
  const patches = await session(page, (body) => ({
    status: 200,
    body: { id: 'u2', name: body.name ?? 'sigita@example.test', description: body.description || null, changed: ['name', 'description'] },
  }));
  await page.goto('/settings/users');
  await page.getByRole('button', { name: 'Edit name and description of sigita@example.test' }).click({ timeout: 15_000 });

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Name')).toHaveValue('sigita@example.test');
  await dialog.getByLabel('Name').fill('Sigita Ripinskiene');
  await dialog.getByLabel('Description').fill('Accounting, works with client A');
  await expect(dialog.getByText('Only administrators of this workspace see this note.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Save' }).click();

  await expect(dialog).toBeHidden();
  expect(patches).toEqual([{ name: 'Sigita Ripinskiene', description: 'Accounting, works with client A' }]);
  await expect(page.getByRole('cell', { name: /Sigita Ripinskiene/ })).toBeVisible();
  await expect(page.getByTestId('member-description')).toHaveText('Accounting, works with client A');
});

test('an unchanged name is not sent, so only the description is saved', async ({ page }) => {
  const patches = await session(page, (body) => ({
    status: 200,
    body: { id: 'u2', name: 'sigita@example.test', description: body.description || null, changed: ['description'] },
  }));
  await page.goto('/settings/users');
  await page.getByRole('button', { name: 'Edit name and description of sigita@example.test' }).click({ timeout: 15_000 });
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Description').fill('Support');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  expect(patches).toEqual([{ description: 'Support' }]);
});

test('a refused rename keeps the dialog open with the reason', async ({ page }) => {
  await session(page, () => ({
    status: 409,
    body: { statusCode: 409, code: 'name_shared', message: 'shared' },
  }));
  await page.goto('/settings/users');
  await page.getByRole('button', { name: 'Edit name and description of sigita@example.test' }).click({ timeout: 15_000 });
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Someone else');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('edit-member-error')).toContainText('also belongs to other workspaces');
  await expect(dialog).toBeVisible();
});

test('an empty name is refused before any request', async ({ page }) => {
  const patches = await session(page, () => ({ status: 200, body: {} }));
  await page.goto('/settings/users');
  await page.getByRole('button', { name: 'Edit name and description of sigita@example.test' }).click({ timeout: 15_000 });
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('   ');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('edit-member-error')).toHaveText('The name cannot be empty.');
  expect(patches).toEqual([]);
});
