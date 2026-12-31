jest.mock('openid-client', () => ({
  randomState: () => 'state-1',
  randomNonce: () => 'nonce-1',
  randomPKCECodeVerifier: () => 'verifier-1',
  calculatePKCECodeChallenge: async () => 'challenge-1',
}));

import { createHash } from 'crypto';
import { SocialAuthError, SocialAuthService, networkCause, safeReturnTo } from './social-auth.service';
import type { SocialProfile } from './social-providers';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const CALLBACK = 'https://cloud.example/auth/social/google/callback?code=c&state=state-1';

function makeAttempt(over: Record<string, unknown> = {}) {
  return {
    id: 'att1',
    state: 'state-1',
    nonce: 'nonce-1',
    codeVerifier: 'verifier-1',
    provider: 'google',
    surface: 'DASHBOARD',
    browserBindingHash: sha('bind-token'),
    linkUserId: null,
    oauthSessionId: null,
    returnTo: '/',
    attribution: null,
    handoffCodeHash: null,
    resolvedUserId: null,
    isNewUser: false,
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    ...over,
  };
}

function makeUser(over: Record<string, unknown> = {}) {
  return {
    id: 'u1',
    email: 'ann@example.com',
    name: 'Ann',
    role: 'ADMIN',
    organizationId: 'o1',
    emailVerified: true,
    passwordHash: 'hash',
    passwordLoginDisabled: false,
    mcpRoleId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

function setup(opts: {
  profile?: Partial<SocialProfile>;
  attempt?: Record<string, unknown> | null;
  claimed?: number;
  identity?: any;
  owners?: any[];
  env?: Record<string, string>;
} = {}) {
  const profile: SocialProfile = {
    subject: 'sub-1',
    email: 'ann@example.com',
    emailVerified: true,
    name: 'Ann',
    ...opts.profile,
  };
  const adapter = {
    id: 'google',
    label: 'Google',
    authorizationUrl: jest.fn(async (_p: any) => new URL('https://accounts.google.com/o/oauth2/auth?x=1')),
    complete: jest.fn(async () => profile),
  };
  const providers = {
    get: jest.fn((id: unknown) => (id === 'google' ? adapter : null)),
    enabled: jest.fn(() => [{ id: 'google', name: 'Google' }]),
  };
  const calls: string[] = [];
  const attempt = opts.attempt === null ? null : makeAttempt(opts.attempt ?? {});
  const tx = {
    user: { update: jest.fn(async (_a: any) => ({})) },
    emailVerificationToken: { updateMany: jest.fn(async () => ({ count: 0 })) },
    passwordResetToken: { updateMany: jest.fn(async () => ({ count: 0 })) },
    socialIdentity: {
      create: jest.fn(async () => ({})),
      findMany: jest.fn(async (_a: any) => [] as { id: string; provider: string }[]),
      deleteMany: jest.fn(async (_a: any) => ({ count: 0 })),
    },
    mcpApiKey: { updateMany: jest.fn(async (_a: any) => ({ count: 0 })) },
  };
  const prisma: any = {
    socialLoginAttempt: {
      create: jest.fn(async () => ({})),
      deleteMany: jest.fn(async () => ({ count: 1 })),
      updateMany: jest.fn(async () => ({ count: opts.claimed ?? 1 })),
      findUnique: jest.fn(async () => attempt),
      update: jest.fn(async () => ({})),
    },
    socialIdentity: {
      findUnique: jest.fn(async (args: any) => (args.where.provider_subject ? opts.identity ?? null : null)),
      update: jest.fn(async () => ({})),
      create: jest.fn(async () => ({})),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      delete: jest.fn(async () => ({})),
    },
    user: {
      findMany: jest.fn(async () => opts.owners ?? []),
      findUnique: jest.fn(async () => makeUser()),
    },
    organizationMember: { findFirst: jest.fn(async () => ({ userId: 'u1' })) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  // Social sign-in is Cloud only (CloudOnlyGuard).
  const env = { DEPLOYMENT_MODE: 'cloud', ALLOW_OPEN_REGISTRATION: 'true', FRONTEND_URL: 'https://cloud.example', ...opts.env };
  const config = { get: (k: string) => (env as any)[k] };
  const accounts = {
    createPasswordlessAccount: jest.fn(async () => makeUser({ id: 'new1', passwordHash: null })),
    ensureCloudTrial: jest.fn(async () => {
      calls.push('trial');
    }),
    loginResponse: jest.fn(async (u: any) => ({ accessToken: 'jwt', user: { id: u.id, organizationId: u.organizationId } })),
    ensureWorkspace: jest.fn(async (_id: string): Promise<any> => null),
  };
  const securityEvents = { log: jest.fn(async () => undefined) };
  const ssoEnforcement = { isPasswordLoginBlocked: jest.fn(async () => false) };
  const productEvents = {
    log: jest.fn(async () => {
      calls.push('attribution');
    }),
  };
  const adsSignup = {
    onEmailVerified: jest.fn(() => {
      calls.push('ads');
    }),
  };
  const service = new SocialAuthService(
    prisma,
    config as any,
    providers as any,
    accounts as any,
    securityEvents as any,
    ssoEnforcement as any,
    productEvents as any,
    adsSignup as any,
  );
  return { service, prisma, tx, adapter, accounts, securityEvents, productEvents, adsSignup, calls, ssoEnforcement };
}

const events = (log: jest.Mock) => log.mock.calls.map((c) => c[0].event);
const complete = (s: SocialAuthService, browser = { bindingToken: 'bind-token' }, url = CALLBACK) =>
  s.complete('google', new URL(url), browser);

describe('safeReturnTo', () => {
  it.each([
    ['/settings', '/settings'],
    ['https://evil.tld', '/'],
    ['//evil.tld', '/'],
    ['/\\evil.tld', '/'],
    [undefined, '/'],
  ])('%s → %s', (input, expected) => expect(safeReturnTo(input)).toBe(expected));
});

describe('networkCause', () => {
  it('names the code and class of a fetch failure cause', () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    expect(networkCause(new TypeError('fetch failed', { cause }))).toBe(' (cause: ENOTFOUND Error)');
  });

  it('adds nothing when there is no cause', () => {
    expect(networkCause(new Error('invalid_grant'))).toBe('');
    expect(networkCause(undefined)).toBe('');
    expect(networkCause(new TypeError('fetch failed', { cause: 'text' }))).toBe('');
  });
});

describe('SocialAuthService.start', () => {
  it('stores only a hash of the browser binding and returns the provider URL', async () => {
    const { service, prisma } = setup();
    const out = await service.start({ provider: 'google', surface: 'DASHBOARD', returnTo: '//evil' });
    expect(out.authorizationUrl).toContain('accounts.google.com');
    const data = prisma.socialLoginAttempt.create.mock.calls[0][0].data;
    expect(data.browserBindingHash).toBe(sha(out.bindingToken));
    expect(JSON.stringify(data)).not.toContain(out.bindingToken);
    expect(data.returnTo).toBe('/');
  });

  it('builds the redirect URI from configuration', async () => {
    const { service, adapter } = setup();
    await service.start({ provider: 'google', surface: 'DASHBOARD' });
    expect(adapter.authorizationUrl.mock.calls[0][0].redirectUri).toBe(
      'https://cloud.example/auth/social/google/callback',
    );
  });

  it('refuses a provider that is not enabled', async () => {
    const { service } = setup();
    await expect(service.start({ provider: 'facebook', surface: 'DASHBOARD' })).rejects.toBeInstanceOf(SocialAuthError);
  });

  it('refuses an MCP start without a pending authorization', async () => {
    const { service } = setup();
    await expect(service.start({ provider: 'google', surface: 'MCP' })).rejects.toMatchObject({
      reason: 'mcp_without_oauth_session',
    });
  });
});

describe('SocialAuthService.complete — the round trip', () => {
  it('refuses a replayed or expired state', async () => {
    const { service } = setup({ claimed: 0 });
    await expect(complete(service)).rejects.toMatchObject({ reason: 'state_replayed_or_expired' });
  });

  it('refuses a callback finished in another browser', async () => {
    const { service, adapter } = setup();
    await expect(complete(service, { bindingToken: 'someone-else' })).rejects.toMatchObject({
      reason: 'browser_binding_mismatch',
    });
    expect(adapter.complete).not.toHaveBeenCalled();
  });

  it('refuses a callback on another provider path', async () => {
    const { service } = setup({ attempt: { provider: 'github' } });
    await expect(complete(service)).rejects.toMatchObject({ reason: 'provider_mismatch' });
  });

  it('binds the MCP surface to the pending authorization', async () => {
    const { service } = setup({ attempt: { surface: 'MCP', oauthSessionId: 'sess-a' } });
    await expect(
      service.complete('google', new URL(CALLBACK), { bindingToken: 'bind-token', oauthSessionId: 'sess-b' }),
    ).rejects.toMatchObject({ reason: 'mcp_session_binding_mismatch', surface: 'MCP' });
  });

  it('turns a cancelled consent into a friendly message', async () => {
    const { service } = setup();
    await expect(complete(service, undefined, `${CALLBACK}&error=access_denied`)).rejects.toMatchObject({
      userMessage: 'Sign-in was cancelled.',
    });
  });

  it('logs the network cause of a failed token exchange, not just "fetch failed"', async () => {
    const { service, adapter } = setup();
    const cause = Object.assign(new Error('Connect Timeout Error (attempted address: oauth2.googleapis.com:443)'), {
      name: 'ConnectTimeoutError',
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    adapter.complete.mockRejectedValueOnce(new TypeError('fetch failed', { cause }));
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    await expect(complete(service)).rejects.toMatchObject({ reason: 'token_exchange_failed' });
    expect(warn).toHaveBeenCalledWith(
      'Social sign-in with google failed: fetch failed (cause: UND_ERR_CONNECT_TIMEOUT ConnectTimeoutError)',
    );
  });

  it('ends a dashboard sign-in with a one-time code, never a token', async () => {
    const { service, prisma } = setup({ identity: { id: 'i1', user: makeUser() } });
    const out = await complete(service);
    expect(out.kind).toBe('LOGIN');
    const data = prisma.socialLoginAttempt.update.mock.calls[0][0].data;
    expect(data.handoffCodeHash).toBe(sha((out as any).handoffCode));
    expect(data.resolvedUserId).toBe('u1');
  });

  it('ends an MCP sign-in with the user, for the consent page to finish', async () => {
    const { service } = setup({
      attempt: { surface: 'MCP', oauthSessionId: 'sess' },
      identity: { id: 'i1', user: makeUser() },
    });
    await expect(
      service.complete('google', new URL(CALLBACK), { bindingToken: 'bind-token', oauthSessionId: 'sess' }),
    ).resolves.toEqual({ kind: 'MCP', provider: 'google', user: { id: 'u1', email: 'ann@example.com', name: 'Ann' } });
  });
});

describe('SocialAuthService — account resolution', () => {
  it('signs a known provider account in, whatever its email says now', async () => {
    const { service, accounts } = setup({
      identity: { id: 'i1', user: makeUser() },
      profile: { email: 'changed@else.com', emailVerified: false },
    });
    await expect(complete(service)).resolves.toMatchObject({ kind: 'LOGIN' });
    expect(accounts.createPasswordlessAccount).not.toHaveBeenCalled();
  });

  describe('an account whose last workspace was deleted', () => {
    const homeless = makeUser({ organizationId: null, role: 'EDITOR' });
    const withWorkspace = makeUser({ organizationId: 'new-org' });

    it.each([
      ['a known provider account', { identity: { id: 'i1', user: homeless } }],
      ['the first sign-in with this provider', { owners: [homeless] }],
    ])('gets a new one: %s', async (_name, opts) => {
      const { service, prisma, accounts, securityEvents } = setup(opts);
      prisma.organizationMember.findFirst.mockResolvedValue(null);
      accounts.ensureWorkspace.mockResolvedValue(withWorkspace);
      prisma.user.findUnique.mockResolvedValue(withWorkspace);
      await expect(complete(service)).resolves.toMatchObject({ kind: 'LOGIN' });
      expect(accounts.ensureWorkspace).toHaveBeenCalledWith('u1');
      expect(accounts.ensureCloudTrial).not.toHaveBeenCalled();
      const success = securityEvents.log.mock.calls.map((c: any[]) => c[0]).find((e: any) => e.event.endsWith('LOGIN_SUCCESS') || /login.*success/i.test(e.event));
      expect(success).toMatchObject({ organizationId: 'new-org' });
    });

    it('is still refused when none is made for it (deactivated by an administrator)', async () => {
      const { service, prisma } = setup({ identity: { id: 'i1', user: homeless } });
      prisma.organizationMember.findFirst.mockResolvedValue(null);
      await expect(complete(service)).rejects.toMatchObject({ reason: 'no_active_workspace' });
    });

    it('gets none while its organization requires single sign-on', async () => {
      const { service, prisma, accounts, ssoEnforcement } = setup({ identity: { id: 'i1', user: homeless } });
      prisma.organizationMember.findFirst.mockResolvedValue(null);
      ssoEnforcement.isPasswordLoginBlocked.mockResolvedValue(true);
      await expect(complete(service)).rejects.toMatchObject({ reason: 'idp_enforced' });
      expect(accounts.ensureWorkspace).not.toHaveBeenCalled();
    });
  });

  it('refuses a known account that its organization keeps on SSO', async () => {
    const { service, ssoEnforcement } = setup({ identity: { id: 'i1', user: makeUser() } });
    ssoEnforcement.isPasswordLoginBlocked.mockResolvedValue(true);
    await expect(complete(service)).rejects.toMatchObject({ reason: 'idp_enforced' });
  });

  it('refuses a first sign-in without an email', async () => {
    const { service } = setup({ profile: { email: null, emailVerified: false } });
    await expect(complete(service)).rejects.toMatchObject({ reason: 'provider_no_email' });
  });

  it('refuses a first sign-in whose email the provider does not vouch for', async () => {
    const { service, accounts, prisma } = setup({ profile: { emailVerified: false }, owners: [makeUser()] });
    await expect(complete(service)).rejects.toMatchObject({ reason: 'email_not_verified_by_provider' });
    expect(accounts.createPasswordlessAccount).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('creates a workspace for a new verified address', async () => {
    const { service, accounts, prisma, securityEvents } = setup();
    const out = await complete(service);
    expect(out.kind).toBe('LOGIN');
    expect(accounts.createPasswordlessAccount).toHaveBeenCalledWith({
      email: 'ann@example.com',
      name: 'Ann',
      emailVerified: true,
    });
    expect(prisma.socialIdentity.create.mock.calls[0][0].data).toMatchObject({
      provider: 'google',
      subject: 'sub-1',
      userId: 'new1',
    });
    expect(events(securityEvents.log)).toEqual(['SOCIAL_SIGNUP', 'SOCIAL_LOGIN_SUCCESS']);
    expect(prisma.socialLoginAttempt.update.mock.calls[0][0].data.isNewUser).toBe(true);
  });

  it('records the attribution before reporting the ad sign-up', async () => {
    const { service, calls } = setup({ attempt: { attribution: { first_touch: { utm_source: 'x' } } } });
    await complete(service);
    expect(calls).toEqual(['attribution', 'ads']);
  });

  it('starts the trial itself only on the MCP page', async () => {
    const dash = setup();
    await complete(dash.service);
    expect(dash.accounts.ensureCloudTrial).not.toHaveBeenCalled();

    const mcp = setup({ attempt: { surface: 'MCP', oauthSessionId: 's' } });
    await mcp.service.complete('google', new URL(CALLBACK), { bindingToken: 'bind-token', oauthSessionId: 's' });
    expect(mcp.accounts.ensureCloudTrial).toHaveBeenCalledWith('new1');
  });

  it('refuses a throwaway address', async () => {
    const { service } = setup({ profile: { email: 'x@mailinator.com' } });
    await expect(complete(service)).rejects.toMatchObject({ reason: 'disposable_email' });
  });

  it('accepts a throwaway address when DISPOSABLE_EMAIL_CHECK=off', async () => {
    const { service, accounts } = setup({ profile: { email: 'x@mailinator.com' }, env: { DISPOSABLE_EMAIL_CHECK: 'off' } });
    await complete(service);
    expect(accounts.createPasswordlessAccount).toHaveBeenCalled();
  });

  it('refuses a new account when registration is closed', async () => {
    const { service } = setup({ env: { ALLOW_OPEN_REGISTRATION: 'false' } });
    await expect(complete(service)).rejects.toMatchObject({ reason: 'registration_closed' });
  });

  it('attaches to the verified account that owns the address', async () => {
    const { service, tx, accounts, securityEvents } = setup({ owners: [makeUser()] });
    await complete(service);
    expect(tx.socialIdentity.create).toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(accounts.createPasswordlessAccount).not.toHaveBeenCalled();
    expect(events(securityEvents.log)).toContain('SOCIAL_IDENTITY_LINKED');
  });

  it('reclaims an account whose address was never verified', async () => {
    const { service, tx, securityEvents, accounts } = setup({ owners: [makeUser({ emailVerified: false })] });
    await complete(service);
    expect(tx.user.update.mock.calls[0][0].data).toMatchObject({
      passwordHash: null,
      emailVerified: true,
      sessionsValidFrom: expect.any(Date),
    });
    expect(tx.passwordResetToken.updateMany).toHaveBeenCalled();
    expect(events(securityEvents.log)).toContain('SOCIAL_ACCOUNT_RECLAIMED');
    expect(accounts.ensureCloudTrial).toHaveBeenCalledWith('u1');
  });

  it('reclaiming also removes the other connected providers and deactivates API keys', async () => {
    const { service, tx, securityEvents } = setup({ owners: [makeUser({ emailVerified: false })] });
    tx.socialIdentity.findMany.mockResolvedValueOnce([{ id: 'i-gh', provider: 'github' }]);
    tx.mcpApiKey.updateMany.mockResolvedValueOnce({ count: 2 });
    await complete(service);

    expect(tx.socialIdentity.findMany.mock.calls[0][0]).toMatchObject({ where: { userId: 'u1' } });
    expect(tx.socialIdentity.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['i-gh'] } } });
    expect(tx.mcpApiKey.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', isActive: true, isSupport: false },
      data: { isActive: false },
    });
    // The identity of this sign-in is created after the others were removed.
    expect(tx.socialIdentity.create.mock.invocationCallOrder[0]).toBeGreaterThan(
      tx.socialIdentity.deleteMany.mock.invocationCallOrder[0],
    );
    const reclaimed = securityEvents.log.mock.calls
      .map((c: any[]) => c[0])
      .find((e: any) => e.event === 'SOCIAL_ACCOUNT_RECLAIMED');
    expect(reclaimed.metadata).toEqual({ provider: 'google', removedIdentities: ['github'], deactivatedApiKeys: 2 });
  });

  it('reclaims an unverified account even when it already has this provider connected', async () => {
    const { service, prisma, tx } = setup({ owners: [makeUser({ emailVerified: false })] });
    prisma.socialIdentity.findUnique.mockImplementation(async (args: any) =>
      args.where.userId_provider ? { id: 'i-old' } : null,
    );
    tx.socialIdentity.findMany.mockResolvedValueOnce([{ id: 'i-old', provider: 'google' }]);
    await complete(service);
    expect(tx.socialIdentity.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['i-old'] } } });
    expect(tx.socialIdentity.create).toHaveBeenCalled();
  });

  it('leaves identities and API keys of a verified account alone', async () => {
    const { service, tx } = setup({ owners: [makeUser()] });
    await complete(service);
    expect(tx.socialIdentity.deleteMany).not.toHaveBeenCalled();
    expect(tx.mcpApiKey.updateMany).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('refuses an address with several legacy accounts', async () => {
    const { service } = setup({ owners: [makeUser(), makeUser({ id: 'u2' })] });
    await expect(complete(service)).rejects.toMatchObject({ reason: 'ambiguous_email' });
  });
});

describe('SocialAuthService.exchange', () => {
  it('returns the login response once', async () => {
    const { service, prisma } = setup({
      attempt: { handoffCodeHash: sha('code'), resolvedUserId: 'u1', isNewUser: true },
    });
    await expect(service.exchange('code')).resolves.toMatchObject({ accessToken: 'jwt', isNewUser: true });
    prisma.socialLoginAttempt.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.exchange('code')).rejects.toMatchObject({ reason: 'handoff_invalid_or_expired' });
  });

  it('refuses an expired code', async () => {
    const { service } = setup({
      attempt: { resolvedUserId: 'u1', expiresAt: new Date(Date.now() - 1) },
    });
    await expect(service.exchange('code')).rejects.toBeInstanceOf(SocialAuthError);
  });
});

describe('SocialAuthService — connected accounts', () => {
  it('links a provider account to the signed-in user', async () => {
    const { service, prisma } = setup({ attempt: { surface: 'LINK', linkUserId: 'u1', returnTo: '/settings' } });
    await expect(complete(service)).resolves.toEqual({ kind: 'LINK', returnTo: '/settings', provider: 'google' });
    expect(prisma.socialIdentity.create.mock.calls[0][0].data).toMatchObject({ userId: 'u1', subject: 'sub-1' });
  });

  it('refuses to link a provider to an account whose email is not verified', async () => {
    const { service, prisma } = setup({ attempt: { surface: 'LINK', linkUserId: 'u1' } });
    prisma.user.findUnique.mockResolvedValue(makeUser({ emailVerified: false }));
    await expect(complete(service)).rejects.toMatchObject({ reason: 'link_requires_verified_email', surface: 'LINK' });
    expect(prisma.socialIdentity.create).not.toHaveBeenCalled();
  });

  it('refuses a provider account already linked to someone else', async () => {
    const { service } = setup({
      attempt: { surface: 'LINK', linkUserId: 'u1' },
      identity: { id: 'i9', userId: 'other', user: makeUser({ id: 'other' }) },
    });
    await expect(complete(service)).rejects.toMatchObject({ reason: 'identity_linked_to_another_user' });
  });

  it('refuses to unlink the last way into an account', async () => {
    const { service, prisma } = setup();
    prisma.socialIdentity.findUnique.mockResolvedValue({ id: 'i1', provider: 'google' });
    prisma.user.findUnique.mockResolvedValue({ passwordHash: null, organizationId: 'o1' });
    await expect(service.unlink('u1', 'google')).rejects.toMatchObject({ reason: 'would_lock_account_out' });
    expect(prisma.socialIdentity.delete).not.toHaveBeenCalled();
  });

  it('unlinks when a password remains', async () => {
    const { service, prisma } = setup();
    prisma.socialIdentity.findUnique.mockResolvedValue({ id: 'i1', provider: 'google' });
    prisma.user.findUnique.mockResolvedValue({ passwordHash: 'h', organizationId: 'o1' });
    await service.unlink('u1', 'google');
    expect(prisma.socialIdentity.delete).toHaveBeenCalledWith({ where: { id: 'i1' } });
  });
});
