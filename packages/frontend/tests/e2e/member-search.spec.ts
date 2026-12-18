import { test, expect, type Page } from '@playwright/test';

/**
 * Settings → Users: the search box filters the member list by name, email and
 * the admin-only description, ignoring case and accents (issue #2110).
 */

const ADMIN = {
  id: 'u1',
  email: 'admin@example.test',
  name: 'Ada Admin',
  role: 'ADMIN',
  organizationId: 'o1',
  emailVerified: true,
};

const member = (over: Record<string, unknown>) => ({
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

const MEMBERS = [
  member({ ...ADMIN, role: 'ADMIN' }),
  member({ id: 'u2', email: 'agne@example.test', name: 'Agnė Petrauskienė', description: 'Payroll' }),
  member({ id: 'u3', email: 'sigita@example.test', name: 'Sigita R.', description: 'Accounting, client A' }),
];

async function session(page: Page) {
  const origin = test.info().project.use.baseURL ?? 'http://localhost:3100';
  await page.context().addCookies([{ name: 'amcp_token', value: 't', url: origin }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 't');
    localStorage.setItem('amcp_user', JSON.stringify(user));
    localStorage.setItem('amcp_card_trial_prompt:u1', 'shown');
  }, ADMIN);
  await page.route(/\/(api|health)\//, async (route) => {
    const p = new URL(route.request().url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/health/server-info') {
      return json({ deploymentMode: 'self-hosted', mcpAuthMode: 'oauth2', hasUsers: true, registrationEnabled: true, ssoProviders: [] });
    }
    if (p.endsWith('/users/me/onboarding-state')) return json({ onboardingCompletedAt: new Date().toISOString() });
    if (p.endsWith('/users/me')) return json(ADMIN);
    if (p === '/api/users') return json(MEMBERS);
    if (p.endsWith('/users/invitations')) {
      return json([
        { id: 'i1', email: 'new.hire@example.test', role: 'VIEWER', expiresAt: '2099-01-01T00:00:00.000Z', createdAt: '2026-12-10T08:00:00.000Z' },
      ]);
    }
    if (p.endsWith('/license/status')) return json({ plan: null, status: 'none', features: {} });
    if (p.endsWith('/roles')) return json([]);
    return json({});
  });
}

const rowOf = (page: Page, email: string) => page.getByRole('row').filter({ hasText: email });

test('the search finds a member by name without accents, by email and by description', async ({ page }) => {
  await session(page);
  await page.goto('/settings/users');
  const search = page.getByLabel('Search users');
  await expect(search).toBeVisible({ timeout: 15_000 });

  await search.fill('agne petrauskiene');
  await expect(rowOf(page, 'agne@example.test')).toBeVisible();
  await expect(rowOf(page, 'sigita@example.test')).toHaveCount(0);
  await expect(rowOf(page, 'new.hire@example.test')).toHaveCount(0);
  await expect(page.getByTestId('member-search-count')).toHaveText('1 of 3 users');

  await search.fill('CLIENT a');
  await expect(rowOf(page, 'sigita@example.test')).toBeVisible();
  await expect(rowOf(page, 'agne@example.test')).toHaveCount(0);

  await search.fill('new.hire');
  await expect(rowOf(page, 'new.hire@example.test')).toBeVisible();
  await expect(rowOf(page, 'admin@example.test')).toHaveCount(0);

  await search.fill('nobody');
  await expect(page.getByText('No user matches "nobody".')).toBeVisible();

  await search.fill('');
  for (const email of ['admin@example.test', 'agne@example.test', 'sigita@example.test', 'new.hire@example.test']) {
    await expect(rowOf(page, email)).toBeVisible();
  }
});

test('select all selects only the members the search shows', async ({ page }) => {
  await session(page);
  await page.goto('/settings/users');
  await page.getByLabel('Search users').fill('sigita', { timeout: 15_000 });
  await page.getByLabel('Select all users').check();
  await expect(page.getByText('1 selected · Skill learning:')).toBeVisible();

  await page.getByLabel('Search users').fill('');
  await expect(page.getByLabel('Select sigita@example.test')).toBeChecked();
  await expect(page.getByLabel('Select agne@example.test')).not.toBeChecked();
});
