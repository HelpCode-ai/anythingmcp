// `openid-client` v6 is ESM-only and Jest cannot parse it; the controller
// imports SsoService, whose network half these tests do not exercise.
jest.mock('openid-client', () => ({}));

import { PLAN_ENDED_MESSAGE, PlanEndedException } from '../license/license-guard.service';
import { McpOAuthCallbackController } from './mcp-oauth-callback.controller';
import { renderConnectPage } from './connect-page';

/**
 * The connect page (/auth/connect/:connectorId) for a connector whose users
 * enter their own API key or token (per-user variables): the form, saving
 * only after the connection test, removal, and who may use it.
 */
const FRONTEND = 'https://aibridge.example.com';

function setup(
  opts: {
    member?: boolean;
    connected?: boolean;
    test?: { ok: boolean; message: string; kind?: string };
    restrictedHidden?: boolean;
    flag?: boolean;
    planEnded?: boolean;
  } = {},
) {
  const connector = {
    id: 'conn-1',
    name: 'weclapp ERP',
    organizationId: 'org-1',
    credentialScope: 'USER',
    authType: 'API_KEY',
    type: 'REST',
    baseUrl: 'https://acme.weclapp.com/webapp/api/v2',
    authConfig: null,
    envVars: { WECLAPP_API_TOKEN: '' },
    config: { adapterSlug: 'weclapp', userVariables: ['WECLAPP_API_TOKEN'] },
    headers: null,
    userId: 'u-admin',
    tools: [{ id: 't1' }],
  };
  const prisma: any = {
    connector: { findUnique: jest.fn().mockResolvedValue(connector) },
    user: {
      findUnique: jest.fn().mockResolvedValue({ id: 'u1', email: 'peter@example.com', sessionsValidFrom: null }),
    },
    organizationMember: {
      findFirst: jest.fn().mockResolvedValue(opts.member === false ? null : { id: 'm1', role: 'VIEWER' }),
    },
    identityProvider: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const connectorsService: any = {
    testConnection: jest.fn().mockResolvedValue(opts.test ?? { ok: true, message: 'Connection successful' }),
  };
  const config: any = {
    get: (k: string) => ({ FRONTEND_URL: FRONTEND, SERVER_URL: FRONTEND, ENCRYPTION_KEY: 'k'.repeat(64) })[k],
  };
  const userCredentials: any = {
    status: jest.fn().mockResolvedValue(
      opts.connected ? { connected: true, authorizedAt: '2026-11-30T08:00:00.000Z' } : { connected: false },
    ),
    storeVariables: jest.fn(),
    remove: jest.fn().mockResolvedValue(true),
  };
  const edition: any = { hasEnterprise: jest.fn().mockResolvedValue(true) };
  const deployment: any = { isCloud: () => false };
  const authService: any = {
    verifyToken: jest.fn(() => {
      throw new Error('no session');
    }),
  };
  const visibility: any = {
    scopeFor: jest.fn().mockResolvedValue(
      opts.restrictedHidden
        ? { restricted: true, userId: 'u1', allowedToolIds: [], ownerAccess: false }
        : { restricted: false },
    ),
  };
  const checkPlanNotEnded = jest.fn(async () => {
    if (opts.planEnded) throw new PlanEndedException();
  });
  process.env.USER_VARIABLE_CREDENTIALS = opts.flag === false ? 'false' : 'true';
  const controller = new McpOAuthCallbackController(
    {} as any,
    connectorsService,
    {} as any,
    prisma,
    {} as any,
    config,
    undefined,
    userCredentials,
    authService,
    undefined,
    edition,
    deployment,
    visibility,
    { checkPlanNotEnded } as any,
  );
  return { controller, connectorsService, userCredentials, visibility, checkPlanNotEnded };
}

function makeRes() {
  const res: any = { cookie: jest.fn(), clearCookie: jest.fn(), redirect: jest.fn(), setHeader: jest.fn(), send: jest.fn() };
  res.status = jest.fn(() => res);
  return res;
}

function makeReq(signedIn = true, csrf = true) {
  return {
    headers: { 'x-forwarded-proto': 'https', 'user-agent': 'jest' },
    ip: '203.0.113.7',
    cookies: {},
    signedCookies: {
      ...(signedIn ? { connect_user: JSON.stringify({ uid: 'u1', iat: Date.now() }) } : {}),
      ...(csrf ? { connect_csrf: 'tok-1' } : {}),
    },
  } as any;
}

const html = (res: any) => String(res.send.mock.calls[0][0]);
const savedFlag = process.env.USER_VARIABLE_CREDENTIALS;
const savedFrontend = process.env.FRONTEND_URL;
beforeAll(() => {
  process.env.FRONTEND_URL = FRONTEND;
});
afterAll(() => {
  if (savedFlag === undefined) delete process.env.USER_VARIABLE_CREDENTIALS;
  else process.env.USER_VARIABLE_CREDENTIALS = savedFlag;
  if (savedFrontend === undefined) delete process.env.FRONTEND_URL;
  else process.env.FRONTEND_URL = savedFrontend;
});

describe('connect page for per-user variables', () => {
  it('shows a member a password field per variable, never a stored value, and no provider button', async () => {
    const { controller } = setup();
    const res = makeRes();
    await controller.connectPage('conn-1', undefined, undefined, undefined, makeReq(), res);
    const page = html(res);
    expect(page).toContain('API token');
    expect(page).toContain('name="v_WECLAPP_API_TOKEN" type="password"');
    expect(page).toContain('action="/auth/connect/conn-1/variables"');
    expect(page).not.toContain('/auth/connect/conn-1/connect"');
    // The only prefilled field is the CSRF token.
    const prefilled = page.match(/<input[^>]*value="/g) ?? [];
    expect(prefilled.length).toBeGreaterThan(0);
    expect(prefilled.every((tag) => tag === '<input type="hidden" name="csrf" value="')).toBe(true);
  });

  it('names no connector to a stranger', async () => {
    const { controller } = setup();
    const res = makeRes();
    await controller.connectPage('conn-1', undefined, undefined, undefined, makeReq(false), res);
    expect(html(res)).not.toContain('weclapp');
  });

  it('hides a connector a restricted member may not see', async () => {
    const { controller } = setup({ restrictedHidden: true });
    const res = makeRes();
    await controller.connectPage('conn-1', undefined, undefined, undefined, makeReq(), res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(html(res)).not.toContain('weclapp');
  });

  it('says so when the server switch is off', async () => {
    const { controller } = setup({ flag: false });
    const res = makeRes();
    await controller.connectPage('conn-1', undefined, undefined, undefined, makeReq(), res);
    expect(html(res)).toContain('switched off on this server');
    expect(html(res)).not.toContain('name="v_WECLAPP_API_TOKEN"');
  });

  it('saves only the fields of its own variables, after the test, for the signed-in user', async () => {
    const { controller, connectorsService, userCredentials } = setup();
    const res = makeRes();
    await controller.connectPageVariables(
      'conn-1',
      { csrf: 'tok-1', v_WECLAPP_API_TOKEN: 'tok-abcdef', WECLAPP_TENANT: 'evil', userId: 'u-other' },
      makeReq(),
      res,
    );
    expect(connectorsService.testConnection).toHaveBeenCalledWith('conn-1', {
      userId: 'u1',
      userVariables: { WECLAPP_API_TOKEN: 'tok-abcdef' },
    });
    expect(userCredentials.storeVariables).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'conn-1' }),
      'u1',
      { WECLAPP_API_TOKEN: 'tok-abcdef' },
      { via: 'connect_page', ip: '203.0.113.7', userAgent: 'jest' },
    );
    expect(res.redirect).toHaveBeenCalledWith(303, '/auth/connect/conn-1?connected=1');
  });

  it('stores nothing on a failed test and keeps the value out of the redirect', async () => {
    const { controller, userCredentials } = setup({
      test: { ok: false, kind: 'auth_failed', message: 'Token tok-abcdef was refused (401).' },
    });
    const res = makeRes();
    await controller.connectPageVariables('conn-1', { csrf: 'tok-1', v_WECLAPP_API_TOKEN: 'tok-abcdef' }, makeReq(), res);
    expect(userCredentials.storeVariables).not.toHaveBeenCalled();
    const [, url] = res.redirect.mock.calls[0];
    expect(url.startsWith('/auth/connect/conn-1?error=')).toBe(true);
    expect(decodeURIComponent(url)).not.toContain('tok-abcdef');
  });

  it('refuses a form without the CSRF token, and a stranger', async () => {
    const { controller, userCredentials, connectorsService } = setup();
    const res = makeRes();
    await controller.connectPageVariables('conn-1', { csrf: 'other', v_WECLAPP_API_TOKEN: 'x' }, makeReq(), res);
    await controller.connectPageVariables('conn-1', { csrf: 'tok-1', v_WECLAPP_API_TOKEN: 'x' }, makeReq(false), makeRes());
    expect(connectorsService.testConnection).not.toHaveBeenCalled();
    expect(userCredentials.storeVariables).not.toHaveBeenCalled();
  });

  it('stores and removes nothing once the plan has ended and says why', async () => {
    const { controller, connectorsService, userCredentials, checkPlanNotEnded } = setup({ planEnded: true, connected: true });
    const res = makeRes();
    await controller.connectPageVariables('conn-1', { csrf: 'tok-1', v_WECLAPP_API_TOKEN: 'tok-abcdef' }, makeReq(), res);
    expect(checkPlanNotEnded).toHaveBeenCalledWith('org-1');
    expect(connectorsService.testConnection).not.toHaveBeenCalled();
    expect(userCredentials.storeVariables).not.toHaveBeenCalled();
    const target = new URL(res.redirect.mock.calls[0][1], FRONTEND);
    expect(target.searchParams.get('error')).toBe(PLAN_ENDED_MESSAGE);

    const removal = makeRes();
    await controller.connectPageRemove('conn-1', { csrf: 'tok-1' }, makeReq(), removal);
    expect(userCredentials.remove).not.toHaveBeenCalled();
    expect(new URL(removal.redirect.mock.calls[0][1], FRONTEND).searchParams.get('error')).toBe(PLAN_ENDED_MESSAGE);
  });

  it("removes the signed-in user's own values only", async () => {
    const { controller, userCredentials } = setup({ connected: true });
    const res = makeRes();
    await controller.connectPageRemove('conn-1', { csrf: 'tok-1' }, makeReq(), res);
    expect(userCredentials.remove).toHaveBeenCalledWith('conn-1', 'org-1', 'u1', {
      via: 'connect_page',
      ip: '203.0.113.7',
      userAgent: 'jest',
    });
    expect(res.redirect).toHaveBeenCalledWith(303, '/auth/connect/conn-1?removed=1');
  });

  it('does not start a provider sign-in for a variables connector', async () => {
    const { controller } = setup();
    const res = makeRes();
    await controller.connectPageConnect('conn-1', { csrf: 'tok-1' }, makeReq(), res);
    expect(res.redirect).toHaveBeenCalledWith(303, '/auth/connect/conn-1');
  });
});

describe('renderConnectPage (variables)', () => {
  it('escapes labels and help', () => {
    const page = renderConnectPage({
      view: {
        kind: 'ready',
        connectorName: '<b>x</b>',
        email: 'a@example.com',
        canSwitch: false,
        connected: true,
        needsReauth: false,
        mode: 'variables',
        fields: [{ name: 'K', label: '<script>1</script>', secret: false, help: '"><img>' }],
      },
      action: '/auth/connect/c1',
      csrfToken: 't',
      trust: { cloud: false },
    });
    expect(page).not.toContain('<script>1</script>');
    expect(page).not.toContain('"><img>');
    expect(page).toContain('Remove my access data');
    expect(page).toContain('type="text"');
  });
});
