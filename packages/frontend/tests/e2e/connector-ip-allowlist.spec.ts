import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * A provider that only accepts calls from registered IP addresses (SHEIN,
 * Temu, OpenCart), set up with a step-by-step guide: the step that tells the
 * user to register the address shows it, and a check it fails says so instead
 * of blaming the credentials. The guides are the catalog's own.
 */

const USER = { id: 'u1', email: 'test@example.com', name: 'Test User', role: 'ADMIN', organizationId: 'o1', emailVerified: true };
const IP = '203.0.113.7';

const catalogEntry = (slug: string) =>
  JSON.parse(readFileSync(join(__dirname, `../../../backend/src/adapters/intl/${slug}.json`), 'utf8'));

function adapterInfo(slug: string, egressIps: string[]) {
  const a = catalogEntry(slug);
  return {
    slug,
    name: a.name,
    description: a.description,
    icon: a.icon,
    connector: a.connector,
    setupKind: slug === 'shein' ? 'oauth_browser' : 'credentials',
    envVars: a.requiredEnvVars.map((name: string) => ({ name, required: true, label: name, kind: 'credential', secret: false })),
    requiresIpAllowlist: a.requiresIpAllowlist,
    egressIps,
    setupGuide: a.setupGuide,
  };
}

async function setup(page: Page, slug: string, opts: { ips?: string[]; tests?: any[] } = {}) {
  const info = adapterInfo(slug, opts.ips ?? [IP]);
  const events: any[] = [];
  const tests = [...(opts.tests ?? [])];
  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);
  await page.route(/\/api\//, async (route) => {
    const req = route.request();
    const url = req.url();
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.endsWith(`/api/adapters/${slug}`)) return json(info);
    if (url.includes('/api/connectors/c9/test')) return json(tests.shift() ?? { ok: true, kind: 'ok', message: 'Connection successful' });
    if (url.includes('/redirect-uri')) return json({ redirectUri: 'https://cloud.example.com/api/shein/callback' });
    if (url.includes('/api/connectors/c9')) return json({ id: 'c9', setupStatus: 'ready', envVars: {}, maskedEnvVars: [] });
    if (url.includes('/api/product-events')) {
      events.push(req.postDataJSON());
      return json({ ok: true });
    }
    if (url.includes('/api/users/me/onboarding-state')) return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (url.includes('/api/users/me')) return json(USER);
    if (url.includes('/api/organizations/current')) return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (url.includes('/api/organizations/mine')) return json([{ id: 'o1', name: 'Acme', role: 'ADMIN', joinedAt: '2026-01-01' }]);
    if (url.includes('/api/license/status')) return json({ plan: 'community', status: 'active' });
    return json({});
  });
  return { info, events };
}

/** Opens the guide at a step, as a setup left there resumes. */
async function openStep(page: Page, slug: string, step: string, query = '') {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [`amcp:setup_guide:${slug}`, JSON.stringify({ step })],
  );
  await page.goto(`/connectors/setup/${slug}${query}`);
  await page.getByRole('button', { name: /^Continue at step/ }).click();
}

const box = (page: Page) => page.getByText("AnythingMCP's outbound IP address", { exact: true });

for (const slug of ['shein', 'temu', 'opencart']) {
  test(`${slug}: the step that asks for the address shows it`, async ({ page }) => {
    const { info } = await setup(page, slug);
    const step = info.setupGuide.steps.find((s: any) => s.showEgressIps);
    await openStep(page, slug, step.id);
    await expect(page.getByRole('heading', { name: step.title })).toBeVisible();
    await expect(box(page)).toBeVisible();
    await expect(page.getByText(IP, { exact: true })).toBeVisible();
    if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, `${slug}-step.png`), fullPage: true });
  });
}

test('without a known address the step says which one it is', async ({ page }) => {
  await setup(page, 'shein', { ips: [] });
  await openStep(page, 'shein', 'permissions');
  await expect(box(page)).toBeVisible();
  await expect(page.getByText(/from the public IP address of the server it runs on/)).toBeVisible();
  if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, 'shein-step-no-ips.png'), fullPage: true });
});

test('finishing an existing connector skips to the last step, which shows the address too', async ({ page }) => {
  await setup(page, 'shein');
  await page.goto('/connectors/setup/shein?connector=c9');
  await page.getByRole('button', { name: /Go to step/ }).click();
  await expect(page.getByText(IP, { exact: true })).toBeVisible();
});

test('after the sign-in, a refused address is named and can be checked again without a new sign-in', async ({ page }) => {
  // As the backend words it (connectors.service.interactive-test.spec.ts).
  const { hint } = catalogEntry('shein').verifyHints.openapi00002;
  const message = `${hint} AnythingMCP Cloud calls from ${IP}. (The API answered with an error in a successful response: openapi00002 IP is not in the whitelist)`;
  const { events } = await setup(page, 'shein', {
    tests: [{ ok: false, kind: 'auth_failed', httpStatus: 403, code: 'openapi00002', reason: 'ip_not_allowed', message }],
  });
  await page.goto('/connectors/setup/shein?connector=c9&step=done');
  await expect(page.getByText("SHEIN Seller does not accept calls from AnythingMCP's IP address yet.")).toBeVisible();
  await expect(page.getByText(message)).toBeVisible();
  await expect(page.getByText('did not accept these credentials')).toHaveCount(0);
  if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, 'shein-after-sign-in.png'), fullPage: true });

  // The code, and no status: a 403 there means an Etsy app awaiting approval.
  await expect.poll(() => events.find((e) => e.event === 'setup_verify_failed')?.metadata).toEqual({
    adapterSlug: 'shein',
    kind: 'after_authorization',
    code: 'openapi00002',
  });

  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByRole('heading', { name: 'SHEIN Seller is connected' })).toBeVisible();
});
