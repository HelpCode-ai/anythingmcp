import { expect, test, type Page } from '@playwright/test';

/**
 * The OAuth2 editor takes extra authorization parameters, one name=value per
 * line. A SMART on FHIR server refuses clinical scopes without `aud`, and
 * with a pushed authorization request the parameter has to be sent by the
 * server, so there was nowhere to put it.
 */

const USER = {
  id: 'u1',
  email: 'test@example.com',
  name: 'Test User',
  role: 'ADMIN',
  organizationId: 'o1',
  emailVerified: true,
};

const CONNECTOR = {
  id: 'c1',
  name: 'FHIR records',
  type: 'REST',
  baseUrl: 'https://fhir.provider.example',
  authType: 'OAUTH2',
  authConfig: 'opaque-ciphertext',
  isActive: true,
  headers: null,
  envVars: null,
  config: null,
  tools: [],
  createdAt: '2026-12-01T00:00:00Z',
  userId: 'u1',
  organizationId: 'o1',
};

const OAUTH_CONFIG = {
  clientId: 'public-client',
  authorizationUrl: 'https://auth.provider.example/authorize',
  tokenUrl: 'https://auth.provider.example/token',
  scopes: 'patient/Observation.rs',
  parUrl: 'https://auth.provider.example/par',
  tokenAuthMethod: 'client_secret_post',
  pkce: true,
  hasClientSecret: true,
  hasAccessToken: true,
  hasRefreshToken: true,
};

async function openConnector(page: Page, oauthConfig: Record<string, unknown>) {
  const patches: Record<string, unknown>[] = [];
  let connectorWrites = 0;
  await page.context().addCookies([
    { name: 'amcp_token', value: 'test-token', url: 'http://localhost:3100' },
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

    if (url.includes('/api/connectors/c1/oauth-config')) {
      if (req.method() === 'PATCH') {
        patches.push(req.postDataJSON());
        return json({ message: 'OAuth configuration updated' });
      }
      return json(oauthConfig);
    }
    if (url.includes('/api/connectors/c1') && req.method() === 'PUT') {
      connectorWrites += 1;
      return json(CONNECTOR);
    }
    if (url.includes('/api/connectors/proxy-availability')) return json({ available: false });
    if (url.includes('/api/connectors/c1/catalog-diff')) return json({ catalogManaged: false });
    if (url.includes('/api/connectors/c1')) return json(CONNECTOR);
    if (url.includes('/api/users/me/onboarding-state')) return json({ onboardingCompletedAt: '2026-01-01T00:00:00Z' });
    if (url.includes('/api/users/me')) return json(USER);
    if (url.includes('/api/organizations/current')) return json({ id: 'o1', name: 'Acme', createdAt: '2026-01-01' });
    if (url.includes('/api/organizations/mine')) return json([{ id: 'o1', name: 'Acme', role: 'ADMIN', joinedAt: '2026-01-01' }]);
    if (url.includes('/api/license/status')) return json({ plan: 'community', status: 'active' });
    if (url.includes('/api/connectors')) return json([CONNECTOR]);
    return json({});
  });

  await page.goto('/connectors/c1');
  return { patches, connectorWrites: () => connectorWrites };
}

const FIELD = 'Extra authorization parameters (optional)';

test.describe('Connector editor — extra authorization parameters', () => {
  test('saves name=value lines as authorizationParams', async ({ page }) => {
    const { patches } = await openConnector(page, OAUTH_CONFIG);

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.getByLabel(FIELD)).toHaveValue('');
    await page
      .getByLabel(FIELD)
      .fill('aud=https://fhir.provider.example/R4\n\nlogin_hint = a=b ');
    await page.getByRole('button', { name: 'Save Changes' }).click();

    await expect(page.getByText('Connector updated')).toBeVisible();
    expect(patches).toHaveLength(1);
    // The first "=" separates name and value; blank lines are skipped.
    expect(patches[0].authorizationParams).toEqual({
      aud: 'https://fhir.provider.example/R4',
      login_hint: 'a=b',
    });
    // The other settings travel as before.
    expect(patches[0]).toMatchObject({
      parUrl: 'https://auth.provider.example/par',
      scopes: 'patient/Observation.rs',
    });
    expect(patches[0]).not.toHaveProperty('pkce');
  });

  test('shows the stored parameters and leaves them alone when untouched', async ({ page }) => {
    const { patches } = await openConnector(page, {
      ...OAUTH_CONFIG,
      authorizationParams: { aud: 'https://fhir.provider.example/R4', prompt: 'consent' },
    });

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.getByLabel(FIELD)).toHaveValue(
      'aud=https://fhir.provider.example/R4\nprompt=consent',
    );
    await page.getByRole('button', { name: 'Save Changes' }).click();

    await expect(page.getByText('Connector updated')).toBeVisible();
    expect(patches).toHaveLength(1);
    expect(patches[0]).not.toHaveProperty('authorizationParams');
  });

  test('removes them when the field is emptied', async ({ page }) => {
    const { patches } = await openConnector(page, {
      ...OAUTH_CONFIG,
      authorizationParams: { aud: 'https://fhir.provider.example/R4' },
    });

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByLabel(FIELD).fill('');
    await page.getByRole('button', { name: 'Save Changes' }).click();

    await expect(page.getByText('Connector updated')).toBeVisible();
    expect(patches).toHaveLength(1);
    expect(patches[0].authorizationParams).toEqual({});
  });

  test('refuses a line that is not name=value before saving anything', async ({ page }) => {
    const { patches, connectorWrites } = await openConnector(page, OAUTH_CONFIG);

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByLabel(FIELD).fill('https://fhir.provider.example/R4');
    await page.getByRole('button', { name: 'Save Changes' }).click();

    await expect(page.getByText(/is not a name=value line/)).toBeVisible();
    expect(patches).toEqual([]);
    expect(connectorWrites()).toBe(0);
  });
});
