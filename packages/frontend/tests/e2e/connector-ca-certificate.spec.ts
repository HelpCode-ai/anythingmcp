import { X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { expect, test, type Page } from '@playwright/test';

/**
 * The CA certificate of a PostgreSQL connector: a text area on the create,
 * edit and catalog setup pages. A malformed one is refused next to the field
 * before anything is sent. The server never sends a stored one, only that it
 * is there: the edit page keeps, replaces or removes it.
 */

const CA = new X509Certificate(rootCertificates[0]).toString();
const USER = { id: 'u1', email: 'test@example.com', name: 'Test User', role: 'ADMIN', organizationId: 'o1', emailVerified: true };

const CONNECTOR = {
  id: 'c1',
  name: 'Shop database',
  type: 'DATABASE',
  baseUrl: 'postgresql://db.example.com:5432/shop',
  authType: 'NONE',
  hasCaCertificate: true,
  isActive: true,
  headers: {},
  maskedHeaders: [],
  envVars: {},
  maskedEnvVars: [],
  config: { readOnly: true },
  tools: [],
  createdAt: '2026-09-01T00:00:00Z',
  userId: 'u1',
  organizationId: 'o1',
};

const POSTGRES = {
  slug: 'postgres',
  name: 'PostgreSQL',
  description: 'Query a PostgreSQL database',
  icon: 'postgres',
  connector: { name: 'PostgreSQL', type: 'DATABASE', baseUrl: 'postgres://{{POSTGRES_HOST}}/db', authType: 'CONNECTION_STRING' },
  setupKind: 'credentials',
  envVars: [
    { name: 'POSTGRES_HOST', required: true, label: 'Host', kind: 'address', secret: false },
    { name: 'POSTGRES_CA_CERT', required: false, label: 'CA certificate', kind: 'credential', secret: true, format: 'pem-certificate', help: 'Private CA' },
  ],
};

async function setup(page: Page, options: { lang?: string; refuse?: boolean; connector?: object } = {}) {
  const sent = { created: [] as any[], saved: [] as any[], verified: [] as any[] };
  await page.context().addCookies([
    { name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' },
    ...(options.lang ? [{ name: 'amcp_locale', value: options.lang, url: 'http://localhost:3100' }] : []),
  ]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);
  await page.route(/\/api\//, async (route) => {
    const req = route.request();
    const url = req.url();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const connector = { ...CONNECTOR, ...options.connector };
    if (/\/api\/adapters\/postgres\/verify$/.test(url)) {
      sent.verified.push(req.postDataJSON());
      return json({ ok: false, kind: 'error', message: 'stop here' });
    }
    if (url.endsWith('/api/adapters/postgres')) return json(POSTGRES);
    if (/\/api\/connectors$/.test(url) && req.method() === 'POST') {
      sent.created.push(req.postDataJSON());
      return options.refuse
        ? json({ statusCode: 400, code: 'invalid_values', reason: 'unreadable', fields: { caCertificate: 'x' }, message: 'x' }, 400)
        : json({ ...connector, attachedToServer: null });
    }
    if (url.includes('/api/connectors/c1') && req.method() === 'PUT') {
      sent.saved.push(req.postDataJSON());
      return json(connector);
    }
    if (url.includes('/api/connectors/proxy-availability')) return json({ available: false });
    if (url.includes('/api/connectors/c1/catalog-diff')) return json({ catalogManaged: false });
    if (url.includes('/api/connectors/c1')) return json(connector);
    if (url.includes('/api/product-events')) return json({ ok: true });
    if (url.includes('/api/users/me/onboarding-state')) return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (url.includes('/api/users/me')) return json(USER);
    if (url.includes('/api/organizations/current')) return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (url.includes('/api/organizations/mine')) return json([{ id: 'o1', name: 'Acme', role: 'ADMIN', joinedAt: '2026-01-01' }]);
    if (url.includes('/api/license/status')) return json({ plan: 'community', status: 'active' });
    if (url.includes('/api/connectors')) return json([connector]);
    return json({});
  });
  return sent;
}

const field = (page: Page) => page.getByRole('textbox', { name: /^CA certificate/ });

test.describe('new database connector', () => {
  const open = async (page: Page) => {
    await page.goto('/connectors/new');
    await page.getByRole('button', { name: /^Database/ }).click();
    await page.getByPlaceholder(/^postgresql:/).fill('postgresql://app:pw@db.example.com:5432/shop');
    await page.locator('input[required]').first().fill('Shop database');
  };
  const create = (page: Page) => page.locator('form button[type="submit"]').click();

  test('shows the field for PostgreSQL only, and sends the certificate on its own', async ({ page }) => {
    const sent = await setup(page);
    await open(page);
    await expect(field(page)).toBeVisible();
    const url = page.getByPlaceholder(/^postgresql:/);
    await url.fill('mysql://app:pw@db.example.com:3306/shop');
    await expect(field(page)).toHaveCount(0);
    await url.fill('postgresql://app:pw@db.example.com:5432/shop');

    await field(page).fill(CA);
    await create(page);
    await expect.poll(() => sent.created.length).toBe(1);
    expect(sent.created[0].caCertificate).toBe(CA);
    expect(sent.created[0]).not.toHaveProperty('authConfig');
  });

  test('sends nothing for an empty field', async ({ page }) => {
    const sent = await setup(page);
    await open(page);
    await create(page);
    await expect.poll(() => sent.created.length).toBe(1);
    expect(sent.created[0]).not.toHaveProperty('caCertificate');
  });

  test('refuses a malformed certificate next to the field, without sending it', async ({ page }) => {
    const sent = await setup(page);
    await open(page);
    for (const [text, said] of [
      ['not a certificate', 'This is not a PEM certificate.'],
      [CA.slice(0, 400), 'This certificate cannot be read.'],
      [CA.replace(/\n.{64}\n/, '\n'), 'This certificate cannot be read.'],
      ['-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----', 'This contains a private key.'],
    ]) {
      await field(page).fill(text);
      await create(page);
      await expect(page.locator('#caCertificate-error')).toContainText(said);
      await expect(field(page)).toHaveAttribute('aria-invalid', 'true');
    }
    expect(sent.created).toHaveLength(0);
  });

  test('shows a refusal of the server next to the field', async ({ page }) => {
    const sent = await setup(page, { refuse: true });
    await open(page);
    await field(page).fill(CA);
    await create(page);
    await expect(page.locator('#caCertificate-error')).toContainText('This certificate cannot be read.');
    expect(sent.created).toHaveLength(1);
  });
});

test.describe('edit page', () => {
  const open = async (page: Page) => {
    await page.goto('/connectors/c1');
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  };
  const save = (page: Page) => page.getByRole('button', { name: 'Save Changes' }).click();

  test('says that one is stored and leaves it alone', async ({ page }) => {
    const sent = await setup(page);
    await open(page);
    await expect(field(page)).toHaveValue('');
    await expect(field(page)).toHaveAttribute('placeholder', /^Stored\./);
    await save(page);
    await expect.poll(() => sent.saved.length).toBe(1);
    expect(sent.saved[0]).not.toHaveProperty('caCertificate');
  });

  test('replaces it, and refuses a malformed one', async ({ page }) => {
    const sent = await setup(page);
    await open(page);
    await field(page).fill('nope');
    await save(page);
    await expect(page.locator('#caCertificate-error')).toContainText('This is not a PEM certificate.');
    // The save button is far below the field on this page.
    await expect(page.locator('#caCertificate-error')).toBeInViewport();
    await expect(field(page)).toBeFocused();
    expect(sent.saved).toHaveLength(0);
    await field(page).fill(CA);
    await expect(page.locator('#caCertificate-error')).toHaveCount(0);
    await save(page);
    await expect.poll(() => sent.saved.length).toBe(1);
    expect(sent.saved[0].caCertificate).toBe(CA);
  });

  test('removes it', async ({ page }) => {
    const sent = await setup(page);
    await open(page);
    await page.getByLabel('Remove the stored CA certificate').check();
    await expect(field(page)).toHaveCount(0);
    await save(page);
    await expect.poll(() => sent.saved.length).toBe(1);
    expect(sent.saved[0].caCertificate).toBe('');
  });

  test('is not there for another database', async ({ page }) => {
    await setup(page, { connector: { baseUrl: 'mysql://db.example.com:3306/shop', hasCaCertificate: false } });
    await open(page);
    await expect(page.locator('#deniedTables')).toBeVisible();
    await expect(field(page)).toHaveCount(0);
  });
});

for (const [lang, label, said] of [
  ['de', 'CA-Zertifikat', 'Das ist kein PEM-Zertifikat.'],
  ['it', 'Certificato CA', 'Questo non è un certificato PEM.'],
]) {
  test(`edit and setup pages in ${lang}`, async ({ page }) => {
    await setup(page, { lang });
    await page.goto('/connectors/c1');
    await page.getByRole('button', { name: /^(Bearbeiten|Modifica)$/ }).first().click();
    await expect(page.locator('label[for="caCertificate"]')).toContainText(label);
    await page.goto('/connectors/setup/postgres');
    const area = page.locator('#field-POSTGRES_CA_CERT');
    await expect(page.locator('label[for="field-POSTGRES_CA_CERT"]')).toContainText(label);
    await area.fill('nope');
    await page.locator('#field-POSTGRES_HOST').fill('db.example.com');
    await page.getByRole('button', { name: /^(Prüfen und installieren|Verifica e installa|Controlla e installa)$/ }).click();
    await expect(page.getByText(said)).toBeVisible();
  });
}

test('catalog setup page: a text area, refused when malformed', async ({ page }) => {
  const sent = await setup(page);
  await page.goto('/connectors/setup/postgres');
  await page.getByLabel('Host').fill('db.example.com');
  const area = field(page);
  expect(await area.evaluate((el) => el.tagName)).toBe('TEXTAREA');
  await area.fill('nope');
  await page.getByRole('button', { name: 'Check and install' }).click();
  await expect(page.getByText('This is not a PEM certificate.')).toBeVisible();
  expect(sent.verified).toHaveLength(0);
  await area.fill(CA);
  await page.getByRole('button', { name: 'Check and install' }).click();
  await expect.poll(() => sent.verified.length).toBe(1);
  expect(sent.verified[0].credentials.POSTGRES_CA_CERT.trim()).toBe(CA.trim());
});
