import { expect, test, type Page } from '@playwright/test';

/**
 * An adapter with a `setupGuide` is set up one step at a time: an intro,
 * the steps (what to open at the provider, what to type there, the fields),
 * then the success screen with the way into an AI client. The check, the
 * install and the sign-in are the guided setup's own (connector-guided-setup).
 */

const USER = { id: 'u1', email: 'test@example.com', name: 'Test User', role: 'ADMIN', organizationId: 'o1', emailVerified: true };
const REDIRECT = 'https://cloud.example.com/api/mcp-oauth/callback';

const ETSY = {
  slug: 'etsy',
  name: 'Etsy',
  description: 'Your Etsy shop',
  icon: 'etsy',
  connector: { name: 'Etsy', type: 'REST', baseUrl: 'https://openapi.etsy.com/v3/application', authType: 'OAUTH2' },
  setupKind: 'oauth_browser',
  envVars: [
    { name: 'ETSY_CLIENT_ID', required: true, label: 'Keystring', kind: 'credential', secret: false },
    { name: 'ETSY_CLIENT_SECRET', required: true, label: 'Shared secret', kind: 'credential', secret: true, differsFrom: 'ETSY_CLIENT_ID' },
    { name: 'ETSY_REFRESH_TOKEN', required: false, label: 'Refresh token', kind: 'credential', secret: true, advanced: true },
  ],
  setupGuide: {
    effort: 'own_app',
    minutes: 10,
    examples: ["Which orders haven't shipped yet?"],
    needs: ['Your Etsy seller account'],
    why: 'Etsy lets other tools reach a shop only through an app the owner registers.',
    steps: [
      {
        id: 'create-app',
        title: 'Create your Etsy app',
        body: 'Fill in the form as below.',
        action: { label: "Open Etsy's app form", url: 'https://www.etsy.com/developers/register' },
        values: [
          { label: 'Name', value: 'AnythingMCP' },
          { label: 'Application type', value: 'Seller Tools', pick: true },
        ],
        confirm: 'I created the app',
        problems: [{ q: 'Etsy shows a sign-in page', a: 'Sign in first.' }],
      },
      {
        id: 'keys',
        title: 'Copy your two keys',
        fields: ['ETSY_CLIENT_ID', 'ETSY_CLIENT_SECRET'],
        saveAndCheck: true,
      },
      {
        id: 'approval',
        title: "Wait for Etsy's approval",
        body: 'Etsy reviews every new app before it can be used.',
        waitForProvider: true,
        problems: [{ q: "Clicking my app's name does nothing", a: 'That is normal while the app is pending.' }],
      },
      {
        id: 'callback',
        title: 'Add the callback URL',
        values: [{ label: 'Callback URL', value: '{{redirectUri}}' }],
        confirm: 'I added the callback URL and saved',
      },
      { id: 'sign-in', title: 'Sign in with Etsy', body: 'AnythingMCP checks your keys once more, then opens Etsy.' },
    ],
  },
};

const WOO = {
  slug: 'woocommerce',
  name: 'WooCommerce',
  description: 'Your shop',
  icon: 'woocommerce',
  connector: { name: 'WooCommerce', type: 'REST', baseUrl: '{{WOOCOMMERCE_URL}}/wp-json/wc/v3', authType: 'QUERY_AUTH' },
  setupKind: 'credentials',
  envVars: [
    { name: 'WOOCOMMERCE_URL', required: true, label: 'Shop address', kind: 'address', secret: false, pattern: '^https://[^\\s?#]+[^/\\s?#]$', patternMessage: 'The https:// address of the site root.' },
    { name: 'WOOCOMMERCE_CONSUMER_KEY', required: true, label: 'Consumer key', kind: 'credential', secret: true },
    { name: 'WOOCOMMERCE_CONSUMER_SECRET', required: true, label: 'Consumer secret', kind: 'credential', secret: true },
  ],
  setupGuide: {
    effort: 'api_key',
    minutes: 4,
    examples: ['Which orders came in today?', 'Which products are out of stock?'],
    steps: [
      { id: 'shop', title: "Your shop's address", fields: ['WOOCOMMERCE_URL'] },
      {
        id: 'api-key',
        title: 'Create a REST API key',
        action: { label: 'Open the REST API keys', url: '{{WOOCOMMERCE_URL}}/wp-admin/admin.php?page=wc-settings&tab=advanced&section=keys&create-key=1' },
        fields: ['WOOCOMMERCE_CONSUMER_KEY', 'WOOCOMMERCE_CONSUMER_SECRET'],
      },
    ],
  },
};

interface Calls {
  verify: any[];
  imports: any[];
  authorize: any[];
  events: any[];
}

const PENDING = { ok: false, kind: 'auth_failed', status: 403, message: 'Etsy does not accept these app keys yet. A new Etsy app stays Pending until Etsy approves it.' };

async function setup(
  page: Page,
  opts: {
    /** The check's answer; a function answers each call in turn (the app approved between two checks). */
    verify?: any | ((n: number) => any);
    calls30d?: number;
    authMode?: string;
    /** What the existing connector c9 already stores. */
    stored?: { envVars: Record<string, string>; maskedEnvVars: string[] };
  } = {},
): Promise<Calls> {
  const calls: Calls = { verify: [], imports: [], authorize: [], events: [] };
  await page.context().addCookies([{ name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 'test-token');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);
  await page.route(/\/health\/server-info/, (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ mcpAuthMode: opts.authMode ?? 'oauth2', serverUrl: '', mcpEndpoint: '', deploymentMode: 'self-hosted' }),
    }),
  );
  await page.route(/\/api\//, async (route) => {
    const req = route.request();
    const url = req.url();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (/\/api\/adapters\/(etsy|woocommerce)\/verify$/.test(url)) {
      calls.verify.push(req.postDataJSON());
      const answer = typeof opts.verify === 'function' ? opts.verify(calls.verify.length) : opts.verify;
      return json(answer ?? { ok: true, toolName: 'probe', durationMs: 90, sample: '{"ok":true}' });
    }
    if (/\/api\/adapters\/(etsy|woocommerce)\/import$/.test(url)) {
      calls.imports.push(req.postDataJSON());
      return json({ message: 'ok', connectorId: 'c9', toolsCreated: 12, attachedToServer: { id: 's1', name: 'Default' } });
    }
    if (url.endsWith('/api/adapters/etsy')) return json(ETSY);
    if (url.endsWith('/api/adapters/woocommerce')) return json(WOO);
    if (url.includes('/api/connectors/oauth/redirect-uri')) return json({ redirectUri: REDIRECT });
    if (url.includes('/api/connectors/c9/oauth/authorize')) {
      calls.authorize.push(req.postDataJSON());
      return json({ authorizationUrl: 'https://www.etsy.com/oauth/connect?state=s1' });
    }
    if (url.includes('/api/connectors/c9/test')) return json({ ok: true, message: 'Connected' });
    if (url.includes('/api/connectors/c9')) {
      return json({ id: 'c9', setupStatus: 'ready', envVars: {}, maskedEnvVars: [], ...opts.stored, mcpServers: [{ mcpServerId: 's1' }] });
    }
    if (url.includes('/api/mcp-servers/s1/activity')) return json({ calls30d: opts.calls30d ?? 0, lastCallAt: null });
    if (url.includes('/api/mcp-servers/s1')) return json({ id: 's1', name: 'Default', slug: 'default' });
    if (url.includes('/api/product-events')) {
      calls.events.push(req.postDataJSON());
      return json({ ok: true });
    }
    if (url.includes('/api/users/me/onboarding-state')) return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (url.includes('/api/users/me')) return json(USER);
    if (url.includes('/api/organizations/current')) return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (url.includes('/api/organizations/mine')) return json([{ id: 'o1', name: 'Acme', role: 'ADMIN', joinedAt: '2026-01-01' }]);
    if (url.includes('/api/license/status')) return json({ plan: 'community', status: 'active' });
    return json({});
  });
  return calls;
}

test('Etsy: intro, then one step at a time; an app already approved skips the wait', async ({ page }) => {
  const calls = await setup(page);
  await page.route('https://www.etsy.com/**', (route) => route.fulfill({ status: 200, body: 'Etsy consent page' }));
  await page.goto('/connectors/setup/etsy');

  // Intro: what it is for, what it takes, and why.
  await expect(page.getByRole('heading', { name: 'Connect Etsy to your AI' })).toBeVisible();
  await expect(page.getByText('Own app · 10 min')).toBeVisible();
  await expect(page.getByText("“Which orders haven't shipped yet?”")).toBeVisible();
  await page.getByText('Why do I need my own Etsy app?').click();
  await expect(page.getByText('only through an app the owner registers')).toBeVisible();
  await page.getByRole('button', { name: 'Start' }).click();

  // Step 1: the provider page opens in a new tab; what to type there.
  await expect(page.getByRole('heading', { name: 'Create your Etsy app' })).toBeVisible();
  const open = page.getByRole('link', { name: /Open Etsy's app form/ });
  await expect(open).toHaveAttribute('href', 'https://www.etsy.com/developers/register');
  await expect(open).toHaveAttribute('target', '_blank');
  await expect(open).toHaveAttribute('rel', /noopener/);
  await expect(page.locator('code', { hasText: 'AnythingMCP' })).toBeVisible();
  await expect(page.getByText('Select Seller Tools')).toBeVisible();
  // Done at Etsy: confirmed before going on.
  const next = page.getByRole('button', { name: 'Continue' });
  await expect(next).toBeDisabled();
  await page.getByLabel('I created the app').check();
  await next.click();

  // Step 2: the keys, checked here, saved, then asked about at Etsy.
  await expect(page.getByRole('heading', { name: 'Copy your two keys' })).toBeVisible();
  await expect(page.getByLabel('Refresh token')).toBeHidden();
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();
  await expect(page.getByText('Required').first()).toBeVisible();
  expect(calls.verify).toHaveLength(0);
  await page.getByLabel('Keystring').fill('a1b2c3d4e5f6g7h8i9j0k1l2');
  await page.getByLabel('Shared secret').fill('s3cr3t0abc');
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();

  // Etsy accepts them: no wait, straight to the callback URL.
  await expect(page.getByRole('heading', { name: 'Add the callback URL' })).toBeVisible();
  await expect(page).toHaveURL(/\/connectors\/setup\/etsy\?connector=c9$/);
  expect(calls.imports).toHaveLength(1);
  expect(calls.imports[0].credentials).toMatchObject({ ETSY_CLIENT_ID: 'a1b2c3d4e5f6g7h8i9j0k1l2', ETSY_CLIENT_SECRET: 's3cr3t0abc' });
  expect(calls.verify[0]).toMatchObject({ connectorId: 'c9' });
  await expect(page.getByText(REDIRECT)).toBeVisible();
  // Back skips the wait Etsy already cleared.
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('heading', { name: 'Copy your two keys' })).toBeVisible();
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();
  await page.getByLabel('I added the callback URL and saved').check();
  await page.getByRole('button', { name: 'Continue' }).click();

  // Last step: checked once more, then off to Etsy, without a second connector.
  await expect(page.getByRole('heading', { name: 'Sign in with Etsy' })).toBeVisible();
  await page.getByRole('button', { name: 'Check and sign in to Etsy' }).click();
  await page.waitForURL('https://www.etsy.com/oauth/connect?state=s1');
  expect(calls.imports).toHaveLength(1);
  expect(calls.authorize).toEqual([{ returnTo: '/connectors/setup/etsy?connector=c9&step=done' }]);

  const viewed = calls.events.filter((e) => e.event === 'setup_step_viewed').map((e) => e.metadata.step);
  expect(viewed).toEqual(['create-app', 'keys', 'callback', 'sign-in']);
});

test('Etsy: an app awaiting approval waits with its keys saved, and goes on once Etsy approves it', async ({ page }) => {
  let approved = false;
  const calls = await setup(page, { verify: () => (approved ? { ok: null, kind: 'needs_authorization' } : PENDING) });
  await page.goto('/connectors/setup/etsy');
  await page.getByRole('button', { name: 'Start' }).click();
  await page.getByLabel('I created the app').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Keystring').fill('a1b2c3d4e5f6g7h8i9j0k1l2');
  await page.getByLabel('Shared secret').fill('s3cr3t0abc');
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();

  // The wait: what it is, that the keys are kept, and no way past it yet.
  await expect(page.getByRole('heading', { name: "Wait for Etsy's approval" })).toBeVisible();
  await expect(page.getByText('Etsy does not accept these keys yet')).toBeVisible();
  await expect(page.getByText(/Your keys are saved/)).toBeVisible();
  await expect(page.getByText(/Last checked at/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  expect(calls.imports).toHaveLength(1);

  // Tomorrow, after Etsy's e-mail: the same connector, the wait step, and
  // the page asks Etsy again on its own.
  approved = true;
  await page.reload();
  await expect(page).toHaveURL(/connector=c9/);
  await page.getByRole('button', { name: "Continue at step 3: Wait for Etsy's approval" }).click();
  await expect(page.getByText('Etsy approved your app.')).toBeVisible();
  expect(calls.verify.at(-1)).toMatchObject({ connectorId: 'c9', credentials: {} });
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Add the callback URL' })).toBeVisible();
  expect(calls.imports).toHaveLength(1);
});

test('Etsy: "Check again" asks right away, and a wrong secret leads back to the keys', async ({ page }) => {
  let approved = false;
  const calls = await setup(page, { verify: () => (approved ? { ok: null, kind: 'needs_authorization' } : PENDING) });
  await page.goto('/connectors/setup/etsy');
  await page.getByRole('button', { name: 'Start' }).click();
  await page.getByLabel('I created the app').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Keystring').fill('a1b2c3d4e5f6g7h8i9j0k1l2');
  await page.getByLabel('Shared secret').fill('s3cr3t0abc');
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();
  await expect(page.getByText('Etsy does not accept these keys yet')).toBeVisible();

  // Already approved at Etsy, still refused: the keys again, from the same row.
  await page.getByRole('button', { name: /Already approved, but this still waits/ }).click();
  await expect(page.getByRole('heading', { name: 'Copy your two keys' })).toBeVisible();
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();
  await expect(page.getByText('Etsy does not accept these keys yet')).toBeVisible();

  const before = calls.verify.length;
  approved = true;
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByText('Etsy approved your app.')).toBeVisible();
  expect(calls.verify.length).toBe(before + 1);
  await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled();
});

test('Etsy: the setup reports the device, the visit to Etsy and a key the page itself refuses', async ({ page }) => {
  const calls = await setup(page);
  // The Keystring's pattern, as the catalog adapter has it (registered last, so it answers first).
  await page.route(/\/api\/adapters\/etsy$/, (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        ...ETSY,
        envVars: [
          { ...ETSY.envVars[0], pattern: '^[a-z0-9]{20,30}$', patternMessage: 'The Keystring is 24 lowercase letters and digits.' },
          ...ETSY.envVars.slice(1),
        ],
      }),
    }),
  );
  await page.context().route('https://www.etsy.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'Etsy' }));
  await page.goto('/connectors/setup/etsy');
  await page.getByRole('button', { name: 'Start' }).click();

  // Step 1: off to Etsy's form in a new tab, then back.
  const [etsyTab] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('link', { name: /Open Etsy's app form/ }).click(),
  ]);
  await etsyTab.close();
  await page.getByLabel('I created the app').check();
  await page.getByRole('button', { name: 'Continue' }).click();

  // Step 2: nothing entered, then "keystring:secret" pasted into the Keystring.
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();
  await expect(page.getByText('Required').first()).toBeVisible();
  await page.getByLabel('Keystring').fill('a1b2c3d4e5f6g7h8i9j0k1l2:s3cr3t0abc');
  await page.getByLabel('Shared secret').fill('s3cr3t0abc');
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();
  await expect(page.getByText('The Keystring is 24 lowercase letters and digits.')).toBeVisible();
  // Neither try reached the server: only these events say that it happened.
  expect(calls.verify).toHaveLength(0);
  expect(calls.imports).toHaveLength(0);

  const of = (event: string) => calls.events.filter((e) => e.event === event).map((e) => e.metadata);
  await expect.poll(() => of('setup_fields_refused').length).toBe(2);
  expect(of('setup_started')).toEqual([{ adapterSlug: 'etsy', kind: 'oauth_browser', device: 'desktop' }]);
  expect(of('setup_step_action_opened')).toEqual([{ adapterSlug: 'etsy', step: 'create-app', index: 1 }]);
  expect(of('setup_fields_refused')).toEqual([
    { adapterSlug: 'etsy', kind: 'required', field: 'ETSY_CLIENT_ID,ETSY_CLIENT_SECRET', step: 'keys', index: 2 },
    { adapterSlug: 'etsy', kind: 'format', field: 'ETSY_CLIENT_ID', step: 'keys', index: 2 },
  ]);
  // Names of fields only: nothing that was typed leaves the page this way.
  expect(JSON.stringify(calls.events)).not.toContain('a1b2c3d4');
  expect(JSON.stringify(calls.events)).not.toContain('s3cr3t0abc');
});

const SAME = {
  en: "Keystring and Shared secret hold the same value. Etsy shows two different ones: copy the Shared secret again from your app's page at Etsy.",
  de: 'Keystring und Shared secret enthalten denselben Wert. Etsy zeigt zwei verschiedene an: Kopieren Sie „Shared secret“ erneut von der Seite Ihrer App bei Etsy.',
  it: 'Keystring e Shared secret contengono lo stesso valore. Etsy ne mostra due diversi: copia di nuovo “Shared secret” dalla pagina della tua app su Etsy.',
};
const KEYSTRING = 'a1b2c3d4e5f6g7h8i9j0k1l2';
/** The server's answer for a stored pair the page cannot compare (the secret never reaches it). */
const SAME_REFUSAL = {
  ok: false,
  kind: 'invalid_input',
  fields: { ETSY_CLIENT_SECRET: SAME.en },
  sameValue: ['ETSY_CLIENT_SECRET'],
  message: SAME.en,
};

for (const lang of ['en', 'de', 'it'] as const) {
  test(`Etsy: one value in both key fields is told at the field, not sent (${lang})`, async ({ page }) => {
    const calls = await setup(page, { verify: PENDING });
    await page.context().addCookies([{ name: 'amcp_locale', value: lang, url: 'http://localhost:3100' }]);
    await page.goto('/connectors/setup/etsy');
    await page.locator('button', { hasText: /one page|einer Seite|una pagina/i }).click();
    await page.getByLabel('Keystring').fill(KEYSTRING);
    // Pasted with spaces around it: still the same value.
    await page.getByLabel('Shared secret').fill(`  ${KEYSTRING} `);
    await page.getByRole('button', { name: /Etsy/ }).last().click();
    await expect(page.getByText(SAME[lang])).toBeVisible();
    expect(calls.verify).toHaveLength(0);
    expect(calls.imports).toHaveLength(0);
  });
}

test('Etsy: the same value in both fields stays on the keys step; two different ones go on to the wait', async ({ page }) => {
  const calls = await setup(page, { verify: PENDING });
  await page.goto('/connectors/setup/etsy');
  await page.getByRole('button', { name: 'Start' }).click();
  await page.getByLabel('I created the app').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Keystring').fill(KEYSTRING);
  await page.getByLabel('Shared secret').fill(KEYSTRING);
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();
  await expect(page.getByText(SAME.en)).toBeVisible();
  await expect(page.getByText(/does not accept these/)).toHaveCount(0);
  expect(calls.imports).toHaveLength(0);
  expect(calls.verify).toHaveLength(0);

  await page.getByLabel('Shared secret').fill('s3cr3t0abc');
  await page.getByRole('button', { name: 'Save and check with Etsy' }).click();
  await expect(page.getByRole('heading', { name: "Wait for Etsy's approval" })).toBeVisible();
  await expect(page.getByText('Etsy does not accept these keys yet')).toBeVisible();
  expect(JSON.stringify(calls.events)).not.toContain(KEYSTRING);
});

test('Etsy: a pair stored equal leads from the wait back to the keys, in the language of the page', async ({ page }) => {
  await setup(page, {
    verify: SAME_REFUSAL,
    stored: { envVars: { ETSY_CLIENT_ID: KEYSTRING }, maskedEnvVars: ['ETSY_CLIENT_SECRET'] },
  });
  await page.context().addCookies([{ name: 'amcp_locale', value: 'de', url: 'http://localhost:3100' }]);
  await page.addInitScript(() => localStorage.setItem('amcp:setup_guide:etsy', JSON.stringify({ step: 'approval', connectorId: 'c9' })));
  await page.goto('/connectors/setup/etsy?connector=c9');
  await page.getByRole('button', { name: /Wait for Etsy's approval/ }).click();
  await expect(page.getByRole('heading', { name: 'Copy your two keys' })).toBeVisible();
  await expect(page.getByText(SAME.de)).toBeVisible();
});

test('Etsy: a new Keystring equal to the stored secret is refused by the save, and told at the field', async ({ page }) => {
  const calls = await setup(page, {
    stored: { envVars: { ETSY_CLIENT_ID: 'zyxwvutsrq9876543210abcd' }, maskedEnvVars: ['ETSY_CLIENT_SECRET'] },
  });
  await page.route(/\/api\/connectors\/c9\/env-vars$/, (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ statusCode: 400, code: 'invalid_values', fields: SAME_REFUSAL.fields, sameValue: SAME_REFUSAL.sameValue, message: SAME.en }),
    }),
  );
  await page.context().addCookies([{ name: 'amcp_locale', value: 'it', url: 'http://localhost:3100' }]);
  await page.addInitScript(() => localStorage.setItem('amcp:setup_guide:etsy', JSON.stringify({ step: 'keys', connectorId: 'c9' })));
  await page.goto('/connectors/setup/etsy?connector=c9');
  await page.getByRole('button', { name: /Copy your two keys/ }).click();
  await page.getByLabel('Keystring').fill(KEYSTRING);
  await page.getByRole('button', { name: /Salva.*Etsy/ }).click();
  await expect(page.getByText(SAME.it).first()).toBeVisible();
  await expect(page.getByLabel('Shared secret')).toHaveAttribute('aria-invalid', 'true');
  expect(calls.verify).toHaveLength(0);
});

test('the guide can be left for the one-page form, and back', async ({ page }) => {
  await setup(page);
  await page.goto('/connectors/setup/etsy');
  await page.getByRole('button', { name: 'Enter everything on one page' }).click();
  await expect(page.getByRole('heading', { name: 'Set up Etsy' })).toBeVisible();
  await expect(page.getByLabel('Keystring')).toBeVisible();
  await page.getByRole('button', { name: 'Prefer step by step? Use the guided setup' }).click();
  await expect(page.getByRole('heading', { name: 'Connect Etsy to your AI' })).toBeVisible();
});

test('the intro has a way back to the welcome wizard it was picked in', async ({ page }) => {
  await setup(page);
  await page.goto('/connectors/setup/etsy?back=welcome');
  await expect(page.getByRole('heading', { name: 'Connect Etsy to your AI' })).toBeVisible();
  await page.getByRole('button', { name: '← Back' }).click();
  await expect(page).toHaveURL(/\/welcome$/);
});

test('opened from elsewhere, Back on the intro goes to the dashboard', async ({ page }) => {
  await setup(page);
  await page.goto('/connectors/setup/etsy');
  await page.getByRole('button', { name: '← Back' }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/');
});

test('WooCommerce: the link into the shop is built from the address of the step before', async ({ page }) => {
  const calls = await setup(page);
  await page.goto('/connectors/setup/woocommerce');
  await page.getByRole('button', { name: 'Start' }).click();
  await page.getByLabel('Shop address').fill('https://shop.example.com/');
  await page.getByRole('button', { name: 'Continue' }).click();
  // The refusal says what to change, not only what the address should look like.
  await expect(page.getByText('Remove the / at the end: https://shop.example.com')).toBeVisible();
  await page.getByLabel('Shop address').fill('https://shop.example.com');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('link', { name: /Open the REST API keys/ })).toHaveAttribute(
    'href',
    'https://shop.example.com/wp-admin/admin.php?page=wc-settings&tab=advanced&section=keys&create-key=1',
  );
  await page.getByLabel('Consumer key').fill('ck_' + 'a'.repeat(40));
  await page.getByLabel('Consumer secret').fill('cs_' + 'b'.repeat(40));
  await page.getByRole('button', { name: 'Check and connect' }).click();

  // Success: what to ask, and how to reach it from an AI client.
  await expect(page.getByRole('heading', { name: 'WooCommerce is connected' })).toBeVisible();
  await expect(page.getByText('“Which products are out of stock?”')).toBeVisible();
  await expect(page.getByText('http://localhost:4000/mcp/s1').first()).toBeVisible();
  await expect(page.getByRole('link', { name: /Add to Claude/ })).toHaveAttribute('href', /claude\.ai/);
  await page.getByRole('tab', { name: 'ChatGPT' }).click();
  await expect(page.getByRole('link', { name: /Open ChatGPT Plugins/ })).toHaveAttribute('href', 'https://chatgpt.com/plugins');
  expect(calls.imports[0].credentials).toMatchObject({ WOOCOMMERCE_URL: 'https://shop.example.com' });
});

test('success: a server an AI client already uses needs no new connection', async ({ page }) => {
  await setup(page, { calls30d: 12 });
  await page.goto('/connectors/setup/woocommerce?connector=c9&step=done');
  await expect(page.getByRole('heading', { name: 'WooCommerce is connected' })).toBeVisible();
  await expect(page.getByText('which your AI client already uses')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Claude' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect another AI client' }).click();
  await expect(page.getByRole('tab', { name: 'Claude' })).toBeVisible();
});

test('marketplace: each card says what the setup takes, and can be filtered by it', async ({ page }) => {
  await setup(page);
  const card = (slug: string, name: string, category: string, setupEffort: object) => ({
    slug, name, description: `${name} connector`, region: 'intl', category, icon: slug,
    docsUrl: 'https://example.test', requiredEnvVars: [], toolCount: 5, authType: 'API_KEY', setupEffort,
  });
  await page.route(/\/api\/adapters$/, (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([
        card('etsy', 'Etsy', 'e-commerce', { effort: 'own_app', minutes: 10 }),
        card('telegram-bot', 'Telegram Bot', 'messaging', { effort: 'api_key', minutes: 2 }),
        card('open-meteo', 'Open-Meteo', 'weather', { effort: 'none', minutes: 0 }),
      ]),
    }),
  );
  await page.route(/\/api\/adapters\/popular-connectors$/, (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: [{ slug: 'telegram-bot' }] }) }),
  );
  await page.goto('/connectors/store');
  await expect(page.getByText('Own app · 10 min')).toBeVisible();
  await expect(page.getByText('API key · 2 min')).toBeVisible();
  await expect(page.getByText('No setup', { exact: true }).last()).toBeVisible();
  await expect(page.getByText('Popular', { exact: true })).toHaveCount(1);

  await page.getByRole('group', { name: 'Setup' }).getByRole('button', { name: /Own app/ }).click();
  await expect(page.getByText('1 of 3 adapters')).toBeVisible();
  await expect(page.getByText('Telegram Bot', { exact: true })).toHaveCount(0);
});

test('finishing an existing connector can skip to the sign-in; an app still pending waits there', async ({ page }) => {
  const calls = await setup(page, {
    verify: PENDING,
    stored: { envVars: { ETSY_CLIENT_ID: 'a1b2c3d4e5f6g7h8i9j0k1l2' }, maskedEnvVars: ['ETSY_CLIENT_SECRET'] },
  });
  await page.goto('/connectors/setup/etsy?connector=c9');
  await page.getByRole('button', { name: 'Done the rest already? Go to step 5: Sign in with Etsy' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in with Etsy' })).toBeVisible();
  await page.getByRole('button', { name: 'Check and sign in to Etsy' }).click();
  // Refused: not an error at the last step, but the wait, with the keys kept.
  await expect(page.getByRole('heading', { name: "Wait for Etsy's approval" })).toBeVisible();
  await expect(page.getByText('Etsy does not accept these keys yet')).toBeVisible();
  expect(calls.imports).toHaveLength(0);
  expect(calls.authorize).toHaveLength(0);
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('heading', { name: 'Copy your two keys' })).toBeVisible();
  await expect(page.getByText('Etsy does not accept these app keys yet.')).toHaveCount(0);
});

test('success: an instance on API keys does not send people to add the URL in Claude', async ({ page }) => {
  await setup(page, { authMode: 'legacy' });
  await page.goto('/connectors/setup/woocommerce?connector=c9&step=done');
  await expect(page.getByRole('heading', { name: 'WooCommerce is connected' })).toBeVisible();
  await expect(page.getByTestId('setup-no-oauth')).toBeVisible();
  await expect(page.getByRole('link', { name: /Add to Claude/ })).toHaveCount(0);
});
