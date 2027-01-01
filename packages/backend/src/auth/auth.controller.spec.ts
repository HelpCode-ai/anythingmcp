import { BadRequestException, ConflictException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthController, NEUTRAL_PASSWORD_RESET, NEUTRAL_REGISTRATION } from './auth.controller';
import { ProductEventService } from '../audit/product-event.service';
import { findUserByEmail, normalizeEmail } from '../common/email.util';
import { hashInviteToken } from './invite-token.util';
import { PasswordSignInLimiter } from './password-sign-in-limiter';

/**
 * Sign-up, password reset and login must not say — by their answer or by how
 * long it takes — whether an address has an account.
 */

type Account = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  organizationId: string | null;
  mcpRoleId: string | null;
  emailVerified: boolean;
  passwordHash: string | null;
  passwordLoginDisabled: boolean;
  /** Revocation watermark (JwtStrategy): tokens issued before it are refused. */
  sessionsValidFrom?: Date | null;
};

function makeController({
  mode,
  accounts = [],
  openRegistration = true,
  orgLicense = null,
  orgEndedLicense = null,
  signInLimiter,
  env = {},
  passwordBreach,
}: {
  mode: 'cloud' | 'self-hosted';
  /** Further configuration values (e.g. DISPOSABLE_EMAIL_CHECK). */
  env?: Record<string, string>;
  /** Breached-password check; left out (nothing checked) unless a test is about it. */
  passwordBreach?: { assertNotBreached: jest.Mock };
  accounts?: Account[];
  openRegistration?: boolean;
  /** The workspace's active licence (cloud), if any. */
  orgLicense?: { plan: string } | null;
  /** Its latest ended licence (cloud), if any. */
  orgEndedLicense?: { plan: string; status: string } | null;
  /** Sign-in attempt limits; left out (as before) unless a test is about them. */
  signInLimiter?: PasswordSignInLimiter;
}) {
  const users = [...accounts];
  const sent: string[] = [];
  const tokens: { userId: string; createdAt: Date; usedAt: Date | null }[] = [];
  const events: any[] = [];
  const invites: any[] = [];

  const authService = {
    hashPassword: jest.fn(async (p: string) => `hash:${p}`),
    comparePassword: jest.fn(async (p: string, h: string) => h === `hash:${p}`),
    generateToken: jest.fn(() => 'jwt'),
    // Test sessions are the literal string `sess:<email>` (a dashboard token of
    // the account with that address, issued now) or `mcp:<email>` (a token of
    // the MCP authorization server for it); anything else is an invalid token.
    verifyToken: jest.fn((t: string) => {
      const iat = Math.floor(Date.now() / 1000);
      if (typeof t === 'string' && t.startsWith('sess:')) {
        const email = t.slice(5);
        const sub = users.find((u) => u.email.toLowerCase() === email.toLowerCase())?.id ?? `u-unknown-${email}`;
        return { sub, email, tokenUse: 'dashboard', iat };
      }
      if (typeof t === 'string' && t.startsWith('mcp:')) {
        const email = t.slice(4);
        const sub = users.find((u) => u.email.toLowerCase() === email.toLowerCase())?.id ?? `u-unknown-${email}`;
        return { sub, email, type: 'access', iss: 'http://localhost:4000', aud: 'http://localhost:4000/mcp', user_data: { email }, iat };
      }
      throw new Error('invalid token');
    }),
  };
  // Looks up and stores addresses the way UsersService does: in any case, and
  // normalised on write.
  const usersService = {
    findByEmail: jest.fn(async (email: string) =>
      findUserByEmail<Account>({ user: { findMany: async () => users } }, email),
    ),
    findById: jest.fn(async (id: string) => users.find((u) => u.id === id) ?? null),
    count: jest.fn(async () => users.length),
    create: jest.fn(async (data: any) => {
      const u: Account = {
        id: `u${users.length + 1}`,
        email: normalizeEmail(data.email),
        name: data.name,
        role: data.role,
        organizationId: data.organizationId,
        mcpRoleId: null,
        emailVerified: false,
        passwordHash: data.passwordHash,
        passwordLoginDisabled: false,
      };
      users.push(u);
      return u;
    }),
    update: jest.fn(async (id: string, data: any) => {
      const u = users.find((x) => x.id === id);
      if (u) Object.assign(u, data);
      return u;
    }),
  };
  const prisma = {
    // What JwtStrategy reads for a session: the user, its revocation
    // watermark and its active memberships.
    user: {
      findUnique: jest.fn(async ({ where }: any) => {
        const u = users.find((x) => x.id === where.id);
        if (!u) return null;
        return {
          ...u,
          sessionsValidFrom: u.sessionsValidFrom ?? null,
          memberships: [{ organizationId: u.organizationId ?? 'org-1', role: u.role }],
        };
      }),
      update: jest.fn(async () => undefined),
    },
    organization: { findFirst: jest.fn(async () => ({ id: 'org-first' })) },
    emailVerificationToken: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }: any) => {
        tokens.push({ userId: data.userId, createdAt: new Date(), usedAt: null });
        return data;
      }),
      count: jest.fn(async ({ where }: any) =>
        tokens.filter(
          (t) => t.userId === where.userId && !t.usedAt && t.createdAt > where.createdAt.gt,
        ).length,
      ),
    },
    passwordResetToken: { create: jest.fn(async ({ data }: any) => data) },
    // Role names for the invitation mail.
    role: { findMany: jest.fn(async ({ where }: any) => (where.id.in as string[]).map((id) => ({ name: id }))) },
    invitationToken: {
      findUnique: jest.fn(async ({ where }: any) => invites.find((i) => i.token === where.token) ?? null),
      findFirst: jest.fn(async () => null),
      // Returns the organisation's pending invitations; the controller picks
      // the one for the address.
      findMany: jest.fn(async ({ where }: any) =>
        invites.filter((i) => i.organizationId === where.organizationId && !i.usedAt),
      ),
      create: jest.fn(async ({ data }: any) => {
        invites.push({ ...data });
        return data;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const inv = invites.find((i) => i.token === where.token || i.id === where.id);
        if (inv) Object.assign(inv, data);
        return inv;
      }),
    },
    productEvent: {
      create: jest.fn(async ({ data }: any) => {
        events.push(data);
        return data;
      }),
    },
  };
  const emailService = {
    sendVerificationEmail: jest.fn(async (to: string) => {
      sent.push(`verify ${to}`);
      return true;
    }),
    sendExistingAccountEmail: jest.fn(async (to: string) => {
      sent.push(`existing ${to}`);
      return true;
    }),
    sendPasswordResetEmail: jest.fn(async (to: string) => {
      sent.push(`reset ${to}`);
      return true;
    }),
    sendInvitationEmail: jest.fn(async (to: string) => {
      sent.push(`invite ${to}`);
      return { sent: true };
    }),
  };
  const configService = {
    get: jest.fn((key: string) => {
      if (key === 'DEPLOYMENT_MODE') return mode;
      if (key === 'ALLOW_OPEN_REGISTRATION') return openRegistration ? 'true' : undefined;
      if (key === 'FRONTEND_URL') return 'https://app.example.test';
      return env[key];
    }),
  };
  const siteSettings = { get: jest.fn(async () => null) };
  const organizationsService = {
    create: jest.fn(async () => ({ id: `org-${users.length + 1}` })),
    addMember: jest.fn(async () => undefined),
    getMembership: jest.fn(async () => null),
    switchOrg: jest.fn(async (userId: string, organizationId: string) => {
      const u = users.find((x) => x.id === userId);
      return { ...(u ?? {}), organizationId };
    }),
  };
  const mcpServersService = { createDefaultForUser: jest.fn(async () => undefined) };
  const rolesService = { setUserRoles: jest.fn(async () => undefined) };
  const ssoEnforcement = { isPasswordLoginBlocked: jest.fn(async () => false) };

  const controller = new AuthController(
    authService as any,
    usersService as any,
    mcpServersService as any,
    prisma as any,
    emailService as any,
    configService as any,
    siteSettings as any,
    organizationsService as any,
    {
      getCurrentLicense: jest.fn(async () => orgLicense),
      getLatestInactiveLicense: jest.fn(async () => orgEndedLicense),
      hasNoFreeTrial: jest.fn(async () => false),
    } as any, // licenseService
    {} as any, // securityEvents
    rolesService as any, // rolesService
    {} as any, // recoveryCodes
    ssoEnforcement as any,
    // The real service, so the test sees what would actually be stored.
    new ProductEventService(prisma as any),
    { assertSeatAvailable: jest.fn(async () => undefined), getState: jest.fn(async () => ({ trialAvailable: true })) } as any, // edition
    undefined, // adsSignup
    undefined, // licenseGuard
    undefined, // redis
    signInLimiter,
    passwordBreach as any,
  );
  return {
    controller,
    users,
    sent,
    events,
    invites,
    authService,
    usersService,
    emailService,
    organizationsService,
    ssoEnforcement,
    prisma,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const EXISTING: Account = {
  id: 'u-existing',
  email: 'taken@example.com',
  name: 'Taken',
  role: 'ADMIN',
  organizationId: 'org-x',
  mcpRoleId: null,
  emailVerified: true,
  passwordHash: 'hash:Correct#Horse1',
  passwordLoginDisabled: false,
};

const signup = (email: string) => ({
  email,
  password: 'Some#Password1',
  name: 'Someone',
  acceptTerms: true as const,
});

describe('AuthController — answers that do not reveal accounts', () => {
  const OLD_FLOOR = process.env.AUTH_NEUTRAL_FLOOR_MS;
  beforeEach(() => {
    process.env.AUTH_NEUTRAL_FLOOR_MS = '0';
  });
  afterAll(() => {
    process.env.AUTH_NEUTRAL_FLOOR_MS = OLD_FLOOR;
  });

  describe('cloud sign-up', () => {
    it('answers a new and an already-registered address identically', async () => {
      const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
      const fresh = await a.controller.register({}, signup('new@example.com'));
      const taken = await a.controller.register({}, signup('taken@example.com'));

      expect(fresh).toEqual(NEUTRAL_REGISTRATION);
      expect(taken).toEqual(NEUTRAL_REGISTRATION);
      expect(JSON.stringify(fresh)).not.toMatch(/accessToken|jwt/);
    });

    it('creates the new account and mails it a code; mails the existing owner a sign-in notice instead', async () => {
      const { controller, users, sent } = makeController({ mode: 'cloud', accounts: [EXISTING] });
      await controller.register({}, signup('new@example.com'));
      await controller.register({}, signup('taken@example.com'));
      await flush();

      expect(users.map((u) => u.email)).toEqual(['taken@example.com', 'new@example.com']);
      expect(sent).toEqual(['verify new@example.com', 'existing taken@example.com']);
    });

    it('does the same password hashing for an existing address as for a new one', async () => {
      const { controller, authService } = makeController({ mode: 'cloud', accounts: [EXISTING] });
      await controller.register({}, signup('taken@example.com'));
      expect(authService.hashPassword).toHaveBeenCalledTimes(1);
    });

    it('sends the existing-account notice at most once an hour per address', async () => {
      const { controller, sent } = makeController({ mode: 'cloud', accounts: [EXISTING] });
      for (let i = 0; i < 4; i++) {
        await expect(controller.register({}, signup('taken@example.com'))).resolves.toEqual(
          NEUTRAL_REGISTRATION,
        );
      }
      await flush();
      expect(sent).toEqual(['existing taken@example.com']);
    });

    it('answers no sooner than the floor, whichever path it took', async () => {
      process.env.AUTH_NEUTRAL_FLOOR_MS = '120';
      const { controller } = makeController({ mode: 'cloud', accounts: [EXISTING] });
      for (const email of ['taken@example.com', 'new@example.com']) {
        const started = Date.now();
        await controller.register({}, signup(email));
        expect(Date.now() - started).toBeGreaterThanOrEqual(115);
      }
    });

    it('treats a sign-up that loses a race for the same new address as an existing one', async () => {
      const { controller, usersService, sent } = makeController({ mode: 'cloud' });
      usersService.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
      await expect(controller.register({}, signup('race@example.com'))).resolves.toEqual(
        NEUTRAL_REGISTRATION,
      );
      await flush();
      expect(sent).toEqual(['existing race@example.com']);
    });

    it('lets the new account sign in straight away without mailing a second code', async () => {
      const { controller, sent } = makeController({ mode: 'cloud' });
      await controller.register({}, signup('new@example.com'));
      const session = await controller.login({}, { email: 'new@example.com', password: 'Some#Password1' });
      await flush();

      expect(session.accessToken).toBe('jwt');
      expect(session.user.emailVerified).toBe(false);
      expect(sent).toEqual(['verify new@example.com']);
    });

    it('refuses a throwaway address before looking it up, and creates nothing', async () => {
      const { controller, users, usersService, sent } = makeController({ mode: 'cloud' });
      await expect(controller.register({}, signup('lala@yopmail.com'))).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await flush();
      expect(usersService.findByEmail).not.toHaveBeenCalled();
      expect(users).toEqual([]);
      expect(sent).toEqual([]);
    });

    it('does not sign anyone in to an existing account with the sign-up password', async () => {
      const { controller } = makeController({ mode: 'cloud', accounts: [EXISTING] });
      await controller.register({}, signup('taken@example.com'));
      await expect(
        controller.login({}, { email: 'taken@example.com', password: 'Some#Password1' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('self-hosted sign-up (unchanged: a session straight away)', () => {
    it('returns a session for a new address and a conflict for a taken one', async () => {
      const { controller } = makeController({ mode: 'self-hosted', accounts: [EXISTING] });
      await expect(controller.register({}, signup('new@example.com'))).resolves.toMatchObject({
        accessToken: 'jwt',
        isFirstUser: false,
        user: { email: 'new@example.com', role: 'EDITOR', organizationId: 'org-first' },
      });
      await expect(controller.register({}, signup('taken@example.com'))).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('accepts a throwaway address: the operator decides who signs up', async () => {
      const { controller } = makeController({ mode: 'self-hosted' });
      await expect(controller.register({}, signup('lala@yopmail.com'))).resolves.toMatchObject({
        accessToken: 'jwt',
      });
    });

    it('makes the first user an admin of a new workspace', async () => {
      const { controller } = makeController({ mode: 'self-hosted', openRegistration: false });
      await expect(controller.register({}, signup('first@example.com'))).resolves.toMatchObject({
        isFirstUser: true,
        user: { role: 'ADMIN' },
      });
    });

    it('refuses closed registration before looking at the address', async () => {
      const { controller, usersService } = makeController({
        mode: 'self-hosted',
        accounts: [EXISTING],
        openRegistration: false,
      });
      for (const email of ['taken@example.com', 'new@example.com']) {
        await expect(controller.register({}, signup(email))).rejects.toBeInstanceOf(ForbiddenException);
      }
      expect(usersService.findByEmail).not.toHaveBeenCalled();
    });
  });

  describe('password reset', () => {
    it('answers an unknown, a known and an SSO-only address identically', async () => {
      const sso: Account = { ...EXISTING, id: 'u-sso', email: 'sso@example.com', passwordLoginDisabled: true };
      const { controller, sent } = makeController({ mode: 'cloud', accounts: [EXISTING, sso] });

      const answers = [
        await controller.forgotPassword({}, { email: 'nobody@example.com' }),
        await controller.forgotPassword({}, { email: 'taken@example.com' }),
        await controller.forgotPassword({}, { email: 'sso@example.com' }),
      ];
      for (const a of answers) expect(a).toEqual(NEUTRAL_PASSWORD_RESET);
      await flush();
      expect(sent).toEqual(['reset taken@example.com']);
    });

    it('does not wait for the mail server before answering', async () => {
      const { controller, emailService } = makeController({ mode: 'cloud', accounts: [EXISTING] });
      let release!: (v: boolean) => void;
      emailService.sendPasswordResetEmail.mockReturnValueOnce(new Promise((r) => (release = r)));
      await expect(controller.forgotPassword({}, { email: 'taken@example.com' })).resolves.toEqual(
        NEUTRAL_PASSWORD_RESET,
      );
      release(true);
    });
  });

  describe('login', () => {
    it('spends the same bcrypt work on an unknown address as on a wrong password', async () => {
      const { controller, authService } = makeController({ mode: 'cloud', accounts: [EXISTING] });
      await expect(
        controller.login({}, { email: 'nobody@example.com', password: 'Wrong#Pass1' }),
      ).rejects.toThrow('Invalid email or password');
      await expect(
        controller.login({}, { email: 'taken@example.com', password: 'Wrong#Pass1' }),
      ).rejects.toThrow('Invalid email or password');
      expect(authService.comparePassword).toHaveBeenCalledTimes(2);
    });
  });
});

/**
 * Every cloud admin used to be told they "need licence setup" at each sign-in
 * (the check read an instance-wide key that cloud never writes), and the app
 * showed "Trial Activated!" to paying workspaces. Only a workspace without any
 * licence needs setup now.
 */
describe('AuthController.login — cloud licence setup', () => {
  const login = (controller: any) =>
    controller.login({}, { email: 'taken@example.com', password: 'Correct#Horse1' });

  it('does not ask a workspace with an active licence to set one up', async () => {
    const { controller } = makeController({ mode: 'cloud', accounts: [EXISTING], orgLicense: { plan: 'team' } });
    expect((await login(controller)).needsLicenseSetup).toBeUndefined();
  });

  it('does not ask a workspace whose trial ended (the licence wall offers the plans)', async () => {
    const { controller } = makeController({
      mode: 'cloud',
      accounts: [EXISTING],
      orgEndedLicense: { plan: 'trial', status: 'expired' },
    });
    expect((await login(controller)).needsLicenseSetup).toBeUndefined();
  });

  it('asks a workspace that never had a licence', async () => {
    const { controller } = makeController({ mode: 'cloud', accounts: [EXISTING] });
    expect((await login(controller)).needsLicenseSetup).toBe(true);
  });
});

/**
 * An invitation link is not proof that whoever holds it controls the invited
 * address. Accepting an invite for an address that ALREADY has an account must
 * require that account's password (or a live session for it) — otherwise any
 * admin (i.e. any signed-up user) could invite an arbitrary address and take
 * the account over by accepting the invite themselves.
 */
describe('AuthController — accept-invite ownership check', () => {
  const makeInvite = (over: Partial<any> = {}) => ({
    id: 'inv1',
    token: 'invite-token',
    email: 'taken@example.com',
    role: 'EDITOR',
    mcpRoleId: null,
    mcpRoleIds: [],
    organizationId: 'org-new',
    expiresAt: new Date(Date.now() + 3600_000),
    usedAt: null,
    ...over,
  });

  it('refuses to attach an existing account without the right password', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    a.invites.push(makeInvite());
    await expect(
      a.controller.acceptInvite({ headers: {} }, { token: 'invite-token', password: 'Wrong#Pass9' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(a.organizationsService.addMember).not.toHaveBeenCalled();
  });

  it('refuses with no password at all', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    a.invites.push(makeInvite());
    await expect(
      a.controller.acceptInvite({ headers: {} }, { token: 'invite-token' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(a.organizationsService.addMember).not.toHaveBeenCalled();
  });

  it('accepts an existing account with its correct password', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    a.invites.push(makeInvite());
    const res = await a.controller.acceptInvite(
      { headers: {} },
      { token: 'invite-token', password: 'Correct#Horse1' },
    );
    expect(res.accessToken).toBe('jwt');
    expect(a.organizationsService.addMember).toHaveBeenCalledWith(
      'u-existing',
      'org-new',
      'EDITOR',
    );
  });

  it('accepts an existing account with a live session for the same address, no password', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    a.invites.push(makeInvite());
    const res = await a.controller.acceptInvite(
      { headers: { authorization: 'Bearer sess:taken@example.com' } },
      { token: 'invite-token' },
    );
    expect(res.accessToken).toBe('jwt');
    expect(a.organizationsService.addMember).toHaveBeenCalled();
  });

  it('ignores a session that belongs to a different address', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    a.invites.push(makeInvite());
    await expect(
      a.controller.acceptInvite(
        { headers: { authorization: 'Bearer sess:attacker@example.com' } },
        { token: 'invite-token' },
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(a.organizationsService.addMember).not.toHaveBeenCalled();
  });

  it('does not take a revoked session as proof (sessionsValidFrom after the token)', async () => {
    const revoked: Account = { ...EXISTING, sessionsValidFrom: new Date(Date.now() + 60_000) };
    const a = makeController({ mode: 'cloud', accounts: [revoked] });
    a.invites.push(makeInvite());
    await expect(
      a.controller.acceptInvite(
        { headers: { authorization: 'Bearer sess:taken@example.com' } },
        { token: 'invite-token' },
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(a.organizationsService.addMember).not.toHaveBeenCalled();
    expect(a.authService.generateToken).not.toHaveBeenCalled();
  });

  it('does not take a token of the MCP authorization server as a session', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    a.invites.push(makeInvite());
    await expect(
      a.controller.acceptInvite(
        { headers: { authorization: 'Bearer mcp:taken@example.com' } },
        { token: 'invite-token' },
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(a.organizationsService.addMember).not.toHaveBeenCalled();
  });

  it('does not take a session of a user that no longer exists', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    a.invites.push(makeInvite());
    // A signed token whose user id matches no account.
    a.authService.verifyToken.mockReturnValueOnce({
      sub: 'u-deleted',
      email: 'taken@example.com',
      tokenUse: 'dashboard',
      iat: Math.floor(Date.now() / 1000),
    } as any);
    await expect(
      a.controller.acceptInvite({ headers: { authorization: 'Bearer anything' } }, { token: 'invite-token' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(a.organizationsService.addMember).not.toHaveBeenCalled();
  });

  it('still accepts the password when the bearer is not a valid session', async () => {
    const revoked: Account = { ...EXISTING, sessionsValidFrom: new Date(Date.now() + 60_000) };
    const a = makeController({ mode: 'cloud', accounts: [revoked] });
    a.invites.push(makeInvite());
    const res = await a.controller.acceptInvite(
      { headers: { authorization: 'Bearer sess:taken@example.com' } },
      { token: 'invite-token', password: 'Correct#Horse1' },
    );
    expect(res.accessToken).toBe('jwt');
  });

  it('refuses the password when password sign-in is disabled for the account, before comparing it', async () => {
    const ssoOnly: Account = { ...EXISTING, passwordLoginDisabled: true };
    const a = makeController({ mode: 'self-hosted', accounts: [ssoOnly] });
    a.invites.push(makeInvite());
    await expect(
      a.controller.acceptInvite({ headers: {} }, { token: 'invite-token', password: 'Correct#Horse1' }),
    ).rejects.toThrow('Password sign-in is disabled for this account. Use your organization sign-in.');
    expect(a.authService.comparePassword).not.toHaveBeenCalled();
    expect(a.organizationsService.addMember).not.toHaveBeenCalled();
  });

  it('refuses the password when single sign-on is enforced for the account', async () => {
    const a = makeController({ mode: 'self-hosted', accounts: [EXISTING] });
    a.ssoEnforcement.isPasswordLoginBlocked.mockResolvedValue(true);
    a.invites.push(makeInvite());
    await expect(
      a.controller.acceptInvite({ headers: {} }, { token: 'invite-token', password: 'Correct#Horse1' }),
    ).rejects.toThrow('This workspace requires single sign-on.');
    expect(a.ssoEnforcement.isPasswordLoginBlocked).toHaveBeenCalledWith('u-existing');
    expect(a.authService.comparePassword).not.toHaveBeenCalled();
    expect(a.organizationsService.addMember).not.toHaveBeenCalled();
  });

  it('lets a valid session join even when password sign-in is disabled (it is not the password branch)', async () => {
    const ssoOnly: Account = { ...EXISTING, passwordLoginDisabled: true };
    const a = makeController({ mode: 'self-hosted', accounts: [ssoOnly] });
    a.invites.push(makeInvite());
    const res = await a.controller.acceptInvite(
      { headers: { authorization: 'Bearer sess:taken@example.com' } },
      { token: 'invite-token' },
    );
    expect(res.accessToken).toBe('jwt');
  });

  it('has the same throttle as POST /api/auth/login (5 a minute)', () => {
    const reflector = new Reflector();
    expect(reflector.get('THROTTLER:LIMITdefault', AuthController.prototype.acceptInvite)).toBe(5);
    expect(reflector.get('THROTTLER:TTLdefault', AuthController.prototype.acceptInvite)).toBe(60_000);
    expect(reflector.get('THROTTLER:LIMITdefault', AuthController.prototype.login)).toBe(5);
  });

  it('tells an SSO-only existing account to sign in first (password cannot prove it)', async () => {
    const sso: Account = { ...EXISTING, passwordHash: null };
    const a = makeController({ mode: 'cloud', accounts: [sso] });
    a.invites.push(makeInvite());
    await expect(
      a.controller.acceptInvite({ headers: {} }, { token: 'invite-token', password: 'anything' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('creates a brand-new account from an invite (no ownership check needed)', async () => {
    const a = makeController({ mode: 'cloud', accounts: [] });
    a.invites.push(makeInvite({ email: 'fresh@example.com' }));
    const res = await a.controller.acceptInvite(
      { headers: {} },
      { token: 'invite-token', password: 'Brand#New123', name: 'Fresh' },
    );
    expect(res.accessToken).toBe('jwt');
    expect(a.users.map((u) => u.email)).toContain('fresh@example.com');
  });

  it('rejects a weak password for a brand-new account', async () => {
    const a = makeController({ mode: 'cloud', accounts: [] });
    a.invites.push(makeInvite({ email: 'fresh@example.com' }));
    await expect(
      a.controller.acceptInvite(
        { headers: {} },
        { token: 'invite-token', password: 'weak', name: 'Fresh' },
      ),
    ).rejects.toBeTruthy();
  });

  it('creates a Cloud account unverified and sends it the email code', async () => {
    const a = makeController({ mode: 'cloud', accounts: [] });
    a.invites.push(makeInvite({ email: 'fresh@example.com' }));
    const res: any = await a.controller.acceptInvite(
      { headers: {} },
      { token: 'invite-token', password: 'Brand#New123', name: 'Fresh' },
    );
    await flush();
    const created = a.users.find((u) => u.email === 'fresh@example.com')!;
    expect(created.emailVerified).toBe(false);
    expect(a.usersService.update).not.toHaveBeenCalledWith(created.id, { emailVerified: true });
    expect(a.sent).toContain('verify fresh@example.com');
    expect(res.user.emailVerified).toBe(false);
    expect(res.verificationRequired).toBe(true);
    // The membership in the inviting workspace is created as before.
    expect(a.organizationsService.addMember).toHaveBeenCalledWith(created.id, 'org-new', 'EDITOR');
    expect(a.invites[0].usedAt).toBeInstanceOf(Date);
  });

  it('creates a self-hosted account verified, as before, with no code sent', async () => {
    const a = makeController({ mode: 'self-hosted', accounts: [] });
    a.invites.push(makeInvite({ email: 'fresh@example.com' }));
    const res: any = await a.controller.acceptInvite(
      { headers: {} },
      { token: 'invite-token', password: 'Brand#New123', name: 'Fresh' },
    );
    await flush();
    const created = a.users.find((u) => u.email === 'fresh@example.com')!;
    expect(created.emailVerified).toBe(true);
    expect(a.sent).not.toContain('verify fresh@example.com');
    expect(res.user.emailVerified).toBe(true);
    expect(res.verificationRequired).toBeUndefined();
  });

  it('verifyInvite reports whether the address already exists', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    a.invites.push(makeInvite());
    a.invites.push(makeInvite({ id: 'inv2', token: 't2', email: 'fresh@example.com' }));
    expect(await a.controller.verifyInvite('invite-token')).toMatchObject({ exists: true });
    expect(await a.controller.verifyInvite('t2')).toMatchObject({ exists: false });
  });
});

describe('AuthController — verified sign-up reported for ChatGPT Ads', () => {
  function makeVerifyController() {
    const token = { id: 't-1', userId: 'u-1', token: 'link-token', usedAt: null, expiresAt: new Date(Date.now() + 60_000) };
    const prisma = {
      emailVerificationToken: {
        findFirst: jest.fn(async () => token),
        findUnique: jest.fn(async () => token),
        update: jest.fn(async () => token),
      },
    };
    const usersService = { update: jest.fn(async () => undefined) };
    const configService = { get: jest.fn(() => undefined) };
    const adsSignup = { onEmailVerified: jest.fn(() => undefined) };
    const controller = new AuthController(
      {} as any,
      usersService as any,
      {} as any,
      prisma as any,
      {} as any,
      configService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      adsSignup as any,
    );
    return { controller, adsSignup };
  }

  it('hands a code verification to the sign-up report', async () => {
    const { controller, adsSignup } = makeVerifyController();
    await controller.verifyEmail({ user: { sub: 'u-1' } }, { code: '123456' } as any);
    expect(adsSignup.onEmailVerified).toHaveBeenCalledWith('u-1');
  });

  it('hands a link verification to the sign-up report', async () => {
    const { controller, adsSignup } = makeVerifyController();
    const res = { redirect: jest.fn() };
    await controller.verifyEmailLink({}, 'link-token', res as any);
    expect(adsSignup.onEmailVerified).toHaveBeenCalledWith('u-1');
    expect(res.redirect).toHaveBeenCalled();
  });
});

/**
 * An address is one account whatever its case: a user who registered with
 * capitals and later typed the address in lower case could not sign in, signed
 * up again and got a second, empty workspace.
 */
describe('AuthController — email addresses ignore case', () => {
  const OLD_FLOOR = process.env.AUTH_NEUTRAL_FLOOR_MS;
  beforeEach(() => {
    process.env.AUTH_NEUTRAL_FLOOR_MS = '0';
  });
  afterAll(() => {
    process.env.AUTH_NEUTRAL_FLOOR_MS = OLD_FLOOR;
  });

  /** An account written before addresses were normalised. */
  const LEGACY: Account = { ...EXISTING, id: 'u-legacy', email: 'Legacy.User@Example.COM' };

  it('cloud sign-up refuses a case variant of an existing address, with the usual neutral answer', async () => {
    const { controller, users, sent } = makeController({ mode: 'cloud', accounts: [EXISTING, LEGACY] });
    await expect(controller.register({}, signup('TAKEN@Example.com'))).resolves.toEqual(NEUTRAL_REGISTRATION);
    await expect(controller.register({}, signup('legacy.user@example.com'))).resolves.toEqual(NEUTRAL_REGISTRATION);
    await flush();

    expect(users.map((u) => u.id)).toEqual(['u-existing', 'u-legacy']);
    // The notice goes to the account's own address.
    expect(sent).toEqual(['existing taken@example.com', 'existing Legacy.User@Example.COM']);
  });

  it('cloud sign-up stores a new address normalised', async () => {
    const { controller, users, sent } = makeController({ mode: 'cloud' });
    await controller.register({}, signup('New.Person@Example.com'));
    await flush();
    expect(users.map((u) => u.email)).toEqual(['new.person@example.com']);
    expect(sent).toEqual(['verify new.person@example.com']);
  });

  it('self-hosted sign-up answers a conflict for a case variant, as for the exact address', async () => {
    const { controller, users } = makeController({ mode: 'self-hosted', accounts: [EXISTING, LEGACY] });
    await expect(controller.register({}, signup('Taken@Example.com'))).rejects.toBeInstanceOf(ConflictException);
    await expect(controller.register({}, signup('legacy.user@example.com'))).rejects.toBeInstanceOf(ConflictException);
    expect(users).toHaveLength(2);
  });

  it('signs in with the address typed in another case', async () => {
    const { controller } = makeController({ mode: 'self-hosted', accounts: [EXISTING, LEGACY] });
    await expect(
      controller.login({}, { email: 'TAKEN@example.com', password: 'Correct#Horse1' }),
    ).resolves.toMatchObject({ user: { id: 'u-existing' } });
    await expect(
      controller.login({}, { email: 'legacy.user@example.com', password: 'Correct#Horse1' }),
    ).resolves.toMatchObject({ user: { id: 'u-legacy', email: 'Legacy.User@Example.COM' } });
  });

  it('signs in to the exact spelling when legacy duplicates exist, and creates no third account', async () => {
    const upper: Account = { ...EXISTING, id: 'u-upper', email: 'DUP@example.com', passwordHash: 'hash:Upper#Pass1' };
    const lower: Account = { ...EXISTING, id: 'u-lower', email: 'dup@example.com', passwordHash: 'hash:Lower#Pass1' };
    const { controller, users } = makeController({ mode: 'cloud', accounts: [upper, lower] });

    await expect(
      controller.login({}, { email: 'DUP@example.com', password: 'Upper#Pass1' }),
    ).resolves.toMatchObject({ user: { id: 'u-upper' } });
    await expect(
      controller.login({}, { email: 'dup@example.com', password: 'Lower#Pass1' }),
    ).resolves.toMatchObject({ user: { id: 'u-lower' } });

    await expect(controller.register({}, signup('Dup@Example.com'))).resolves.toEqual(NEUTRAL_REGISTRATION);
    expect(users).toHaveLength(2);
  });

  it('sends a password reset for the address typed in another case', async () => {
    const { controller, sent } = makeController({ mode: 'cloud', accounts: [LEGACY] });
    await expect(controller.forgotPassword({}, { email: 'legacy.user@example.com' })).resolves.toEqual(
      NEUTRAL_PASSWORD_RESET,
    );
    await flush();
    expect(sent).toEqual(['reset Legacy.User@Example.COM']);
  });

  it('accepts an invitation for an account stored with capitals, proven by a session in any case', async () => {
    const a = makeController({ mode: 'cloud', accounts: [LEGACY] });
    a.invites.push({
      id: 'inv1',
      token: 'invite-token',
      email: 'legacy.user@example.com',
      role: 'EDITOR',
      mcpRoleId: null,
      mcpRoleIds: [],
      organizationId: 'org-new',
      expiresAt: new Date(Date.now() + 3600_000),
      usedAt: null,
    });
    expect(await a.controller.verifyInvite('invite-token')).toMatchObject({ exists: true });
    const res = await a.controller.acceptInvite(
      { headers: { authorization: 'Bearer sess:LEGACY.user@example.com' } },
      { token: 'invite-token' },
    );
    expect(res.accessToken).toBe('jwt');
    expect(a.organizationsService.addMember).toHaveBeenCalledWith('u-legacy', 'org-new', 'EDITOR');
    expect(a.users).toHaveLength(1);
  });

  it('stores an invitation normalised and reuses a pending one whatever its case', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    const req = { user: { sub: 'u-existing', organizationId: 'org-x' } };
    a.invites.push({
      id: 'inv-old',
      token: 'old-token',
      email: 'Invitee@Example.com',
      organizationId: 'org-x',
      expiresAt: new Date(Date.now() + 3600_000),
      usedAt: null,
    });

    const reused = await a.controller.inviteUser(req, { email: 'INVITEE@example.com', role: 'EDITOR' as any });
    expect(reused.inviteUrl).not.toContain('old-token');
    expect(a.invites).toHaveLength(1);

    const created = await a.controller.inviteUser(req, { email: 'Other.Person@Example.com', role: 'EDITOR' as any });
    expect(created.inviteUrl).not.toContain('old-token');
    expect(a.invites.map((i) => i.email)).toEqual(['Invitee@Example.com', 'other.person@example.com']);
    expect(a.sent).toContain('invite other.person@example.com');
  });

  it('inviting the same address again applies the new role and MCP roles to the pending invitation', async () => {
    const a = makeController({ mode: 'self-hosted', accounts: [EXISTING] });
    const req = { user: { sub: 'u-existing', organizationId: 'org-x' } };
    a.invites.push({
      id: 'inv-old',
      token: 'old-token',
      email: 'invitee@example.com',
      role: 'EDITOR',
      mcpRoleId: 'role-all',
      mcpRoleIds: ['role-all'],
      invitedBy: 'u-someone-else',
      organizationId: 'org-x',
      expiresAt: new Date(Date.now() + 3600_000),
      usedAt: null,
    });

    const again = await a.controller.inviteUser(req, {
      email: 'invitee@example.com',
      role: 'VIEWER' as any,
      mcpRoleIds: ['role-sales'],
    });

    // A new link (the old one cannot be read back from its hash), on the
    // same row and expiry, granting what the second mail says.
    const newToken = new URL(again.inviteUrl).searchParams.get('token')!;
    expect(newToken).not.toBe('old-token');
    expect(a.invites).toHaveLength(1);
    expect(a.invites[0].token).toBe(hashInviteToken(newToken));
    expect(a.invites[0]).toMatchObject({
      role: 'VIEWER',
      mcpRoleId: 'role-sales',
      mcpRoleIds: ['role-sales'],
      invitedBy: 'u-existing',
      organizationId: 'org-x',
    });
    expect(a.prisma.invitationToken.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'inv-old' } }),
    );

    // No MCP role this time: the earlier ones are cleared, not kept.
    await a.controller.inviteUser(req, { email: 'invitee@example.com', role: 'VIEWER' as any });
    expect(a.invites[0]).toMatchObject({ role: 'VIEWER', mcpRoleId: null, mcpRoleIds: [] });
  });

  it('a re-invite without MCP roles clears the single role an older invitation holds', async () => {
    const a = makeController({ mode: 'self-hosted', accounts: [EXISTING] });
    const req = { user: { sub: 'u-existing', organizationId: 'org-x' } };
    a.invites.push({
      id: 'inv-legacy',
      token: 'legacy-token',
      email: 'invitee@example.com',
      role: 'VIEWER',
      // As the previous release stored it: no list, the single column only.
      mcpRoleId: 'role-all',
      mcpRoleIds: [],
      invitedBy: 'u-existing',
      organizationId: 'org-x',
      expiresAt: new Date(Date.now() + 3600_000),
      usedAt: null,
    });
    await a.controller.inviteUser(req, { email: 'invitee@example.com', role: 'VIEWER' as any });
    expect(a.invites[0]).toMatchObject({ role: 'VIEWER', mcpRoleId: null, mcpRoleIds: [] });
  });
});

describe('AuthController — invitation tokens are stored as hashes', () => {
  const req = { user: { sub: 'u-existing', organizationId: 'org-x' } };

  it('stores only the hash of a new invitation link and accepts the link', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    const res = await a.controller.inviteUser(req, { email: 'new.member@example.com', role: 'EDITOR' as any });
    const token = new URL(res.inviteUrl).searchParams.get('token')!;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(a.invites[0].token).toBe(hashInviteToken(token));
    expect(JSON.stringify(a.invites)).not.toContain(token);

    expect(await a.controller.verifyInvite(token)).toMatchObject({ email: 'new.member@example.com', valid: true });
    const accepted: any = await a.controller.acceptInvite(
      { headers: {} },
      { token, password: 'Brand#New123', name: 'New Member' },
    );
    expect(accepted.accessToken).toBe('jwt');
  });

  it('refuses the stored hash presented as the link token', async () => {
    const a = makeController({ mode: 'cloud', accounts: [EXISTING] });
    await a.controller.inviteUser(req, { email: 'new.member@example.com', role: 'EDITOR' as any });
    const stored = a.invites[0].token as string;
    await expect(a.controller.verifyInvite(stored)).rejects.toBeInstanceOf(BadRequestException);
    await expect(a.controller.verifyInvite(stored.slice('sha256:'.length))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      a.controller.acceptInvite({ headers: {} }, { token: stored, password: 'Brand#New123', name: 'X' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('still accepts a pending invitation stored in plain text by the previous release', async () => {
    const a = makeController({ mode: 'self-hosted', accounts: [] });
    const legacyToken = 'a'.repeat(64);
    a.invites.push({
      id: 'inv-legacy',
      token: legacyToken,
      email: 'legacy.invitee@example.com',
      role: 'EDITOR',
      mcpRoleId: null,
      mcpRoleIds: [],
      organizationId: 'org-x',
      expiresAt: new Date(Date.now() + 3600_000),
      usedAt: null,
    });
    expect(await a.controller.verifyInvite(legacyToken)).toMatchObject({ valid: true });
    const res = await a.controller.acceptInvite(
      { headers: {} },
      { token: legacyToken, password: 'Brand#New123', name: 'Legacy' },
    );
    expect(res.accessToken).toBe('jwt');
    expect(a.invites[0].usedAt).toBeInstanceOf(Date);
  });

  it('refuses an expired plain-text invitation of the previous release', async () => {
    const a = makeController({ mode: 'self-hosted', accounts: [] });
    a.invites.push({
      id: 'inv-legacy',
      token: 'b'.repeat(64),
      email: 'legacy.invitee@example.com',
      role: 'EDITOR',
      organizationId: 'org-x',
      expiresAt: new Date(Date.now() - 1000),
      usedAt: null,
    });
    await expect(a.controller.verifyInvite('b'.repeat(64))).rejects.toThrow('This invitation has expired');
  });
});

/**
 * Sign-in attempt limits per address: every password sign-in of this
 * controller goes through the one PasswordSignInLimiter, and while an
 * address is paused no password is compared.
 */
describe('AuthController — sign-in attempt limits', () => {
  const OLD_FLOOR = process.env.AUTH_NEUTRAL_FLOOR_MS;
  beforeEach(() => {
    process.env.AUTH_NEUTRAL_FLOOR_MS = '0';
  });
  afterAll(() => {
    process.env.AUTH_NEUTRAL_FLOOR_MS = OLD_FLOOR;
  });

  const PAUSED = 'Too many sign-in attempts. Try again in 15 minutes, or reset your password.';

  function setup(accounts: Account[] = [EXISTING]) {
    const securityEvents = { log: jest.fn(async (_input: any) => undefined) };
    const limiterMail = { sendSignInPausedEmail: jest.fn(async (_to: string, _input: any) => true) };
    const signInLimiter = new PasswordSignInLimiter(undefined, securityEvents as any, limiterMail as any, undefined);
    const made = makeController({ mode: 'cloud', accounts, signInLimiter });
    return { ...made, signInLimiter, securityEvents, limiterMail };
  }

  const request = () => {
    const sent: Record<string, string> = {};
    return {
      ip: '203.0.113.7',
      headers: {},
      res: { setHeader: (k: string, v: string) => (sent[k] = v) },
      sent,
    };
  };

  async function failLogins(controller: AuthController, email: string, times: number) {
    for (let i = 0; i < times; i++) {
      await expect(controller.login(request(), { email, password: 'Wrong#Pass1' })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
  }

  it('refuses POST /api/auth/login with 429 while paused, without comparing the password', async () => {
    const { controller, authService } = setup();
    await failLogins(controller, 'taken@example.com', 10);
    expect(authService.comparePassword).toHaveBeenCalledTimes(10);

    const req = request();
    const err: any = await controller
      .login(req, { email: 'Taken@Example.com', password: 'Correct#Horse1' })
      .catch((e) => e);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse().message).toBe(PAUSED);
    expect(req.sent['Retry-After']).toBe('900');
    // Even the right password is not compared while paused.
    expect(authService.comparePassword).toHaveBeenCalledTimes(10);
  });

  it('answers an address with no account the same way', async () => {
    const { controller, authService } = setup();
    await failLogins(controller, 'nobody@example.com', 10);
    const err: any = await controller
      .login(request(), { email: 'nobody@example.com', password: 'Correct#Horse1' })
      .catch((e) => e);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse().message).toBe(PAUSED);
    expect(authService.comparePassword).toHaveBeenCalledTimes(10);
  });

  it('records a failed sign-in with its reason and a successful one', async () => {
    const { controller, securityEvents } = setup();
    await failLogins(controller, 'nobody@example.com', 1);
    await failLogins(controller, 'taken@example.com', 1);
    await controller.login(request(), { email: 'taken@example.com', password: 'Correct#Horse1' });
    const events = securityEvents.log.mock.calls.map((c) => [c[0].event, c[0].metadata.reason ?? null]);
    expect(events).toEqual([
      ['PASSWORD_LOGIN_FAILED', 'unknown_account'],
      ['PASSWORD_LOGIN_FAILED', 'wrong_password'],
      ['PASSWORD_LOGIN_SUCCESS', null],
    ]);
    expect(JSON.stringify(securityEvents.log.mock.calls)).not.toContain('nobody@example.com');
  });

  it('records an SSO-only account as password_login_disabled', async () => {
    const sso: Account = { ...EXISTING, id: 'u-sso', email: 'sso@example.com', passwordLoginDisabled: true };
    const { controller, securityEvents } = setup([sso]);
    await expect(
      controller.login(request(), { email: 'sso@example.com', password: 'Wrong#Pass1' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(securityEvents.log.mock.calls[0][0].metadata.reason).toBe('password_login_disabled');
  });

  it('starts the count again after a successful sign-in', async () => {
    const { controller } = setup();
    await failLogins(controller, 'taken@example.com', 9);
    await controller.login(request(), { email: 'taken@example.com', password: 'Correct#Horse1' });
    await failLogins(controller, 'taken@example.com', 9);
    await expect(
      controller.login(request(), { email: 'taken@example.com', password: 'Correct#Horse1' }),
    ).resolves.toMatchObject({ accessToken: 'jwt' });
  });

  it('emails the owner once when the account is paused', async () => {
    const { controller, limiterMail } = setup();
    await failLogins(controller, 'taken@example.com', 10);
    await flush();
    expect(limiterMail.sendSignInPausedEmail).toHaveBeenCalledTimes(1);
    expect(limiterMail.sendSignInPausedEmail.mock.calls[0][0]).toBe('taken@example.com');
  });

  it('ends the pause when the password is reset', async () => {
    const { controller, prisma } = setup();
    await failLogins(controller, 'taken@example.com', 10);
    (prisma.passwordResetToken as any).findUnique = jest.fn(async () => ({
      id: 'r1',
      userId: EXISTING.id,
      usedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    }));
    (prisma.passwordResetToken as any).update = jest.fn(async () => undefined);
    (prisma.user as any).update = jest.fn(async () => ({ ...EXISTING, passwordHash: 'hash:New#Horse22' }));
    (controller as any).securityEvents = { log: jest.fn(async () => undefined) };
    await controller.resetPassword(request(), { token: 'reset-token', newPassword: 'New#Horse22' });
    await expect(
      controller.login(request(), { email: 'taken@example.com', password: 'Correct#Horse1' }),
    ).resolves.toMatchObject({ accessToken: 'jwt' });
  });

  it('refuses the password branch of accept-invite while paused, without comparing the password', async () => {
    const { controller, authService, invites, organizationsService } = setup();
    invites.push({
      id: 'inv1',
      token: hashInviteToken('invite-token'),
      email: 'taken@example.com',
      role: 'EDITOR',
      mcpRoleId: null,
      mcpRoleIds: [],
      organizationId: 'org-new',
      expiresAt: new Date(Date.now() + 3600_000),
      usedAt: null,
    });
    for (let i = 0; i < 10; i++) {
      await expect(
        controller.acceptInvite(request(), { token: 'invite-token', password: 'Wrong#Pass9' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
    expect(authService.comparePassword).toHaveBeenCalledTimes(10);
    const err: any = await controller
      .acceptInvite(request(), { token: 'invite-token', password: 'Correct#Horse1' })
      .catch((e) => e);
    expect(err.getStatus()).toBe(429);
    expect(authService.comparePassword).toHaveBeenCalledTimes(10);
    expect(organizationsService.addMember).not.toHaveBeenCalled();

    // An owner who is already signed in is not affected by the pause.
    const res = await controller.acceptInvite(
      { ...request(), headers: { authorization: 'Bearer sess:taken@example.com' } },
      { token: 'invite-token' },
    );
    expect(res.accessToken).toBe('jwt');
  });

  it('sends at most 3 reset emails per address an hour, with the same answer after', async () => {
    const { controller, sent, prisma } = setup();
    for (let i = 0; i < 5; i++) {
      await expect(
        controller.forgotPassword({}, { email: i % 2 ? 'Taken@example.com' : 'taken@example.com' }),
      ).resolves.toEqual(NEUTRAL_PASSWORD_RESET);
    }
    await flush();
    expect(sent).toEqual(['reset taken@example.com', 'reset taken@example.com', 'reset taken@example.com']);
    expect(prisma.passwordResetToken.create).toHaveBeenCalledTimes(3);
  });

  it('still lets a paused address ask for a reset email', async () => {
    const { controller, sent } = setup();
    await failLogins(controller, 'taken@example.com', 10);
    await expect(controller.forgotPassword({}, { email: 'taken@example.com' })).resolves.toEqual(
      NEUTRAL_PASSWORD_RESET,
    );
    await flush();
    expect(sent).toEqual(['reset taken@example.com']);
  });
});

/**
 * Sign-up checks: throwaway inboxes (`DISPOSABLE_EMAIL_CHECK`, on by default
 * for Cloud, off for self-hosted) and breached passwords (PasswordBreachService,
 * which decides on its own whether it is on).
 */
describe('AuthController — sign-up checks', () => {
  const signup = (email: string, password = 'Some#Password1') => ({ email, password, name: 'N', acceptTerms: true }) as any;
  const breached = () => ({
    assertNotBreached: jest.fn(async () => {
      throw new BadRequestException('This password has appeared in a known data breach');
    }),
  });
  const invite = (email: string) => ({
    id: 'inv-x',
    token: 'invite-x',
    email,
    role: 'EDITOR',
    mcpRoleId: null,
    mcpRoleIds: [],
    organizationId: 'org-new',
    expiresAt: new Date(Date.now() + 3600_000),
    usedAt: null,
  });

  it('lets Cloud accept a throwaway address when DISPOSABLE_EMAIL_CHECK=off', async () => {
    const { controller } = makeController({ mode: 'cloud', env: { DISPOSABLE_EMAIL_CHECK: 'off' } });
    await expect(controller.register({}, signup('lala@yopmail.com'))).resolves.toBe(NEUTRAL_REGISTRATION);
  });

  it('lets a self-hosted instance refuse a throwaway address when DISPOSABLE_EMAIL_CHECK=on', async () => {
    const { controller, users } = makeController({ mode: 'self-hosted', env: { DISPOSABLE_EMAIL_CHECK: 'on' } });
    await expect(controller.register({}, signup('lala@yopmail.com'))).rejects.toBeInstanceOf(BadRequestException);
    expect(users).toEqual([]);
  });

  it('refuses a breached password at sign-up before looking the address up', async () => {
    const passwordBreach = breached();
    const { controller, usersService, users } = makeController({ mode: 'cloud', passwordBreach });
    await expect(controller.register({}, signup('new@example.com', 'Password#123'))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(passwordBreach.assertNotBreached).toHaveBeenCalledWith('Password#123');
    expect(usersService.findByEmail).not.toHaveBeenCalled();
    expect(users).toEqual([]);
  });

  it('checks the password of a new account created from an invitation, and refuses a throwaway address on Cloud', async () => {
    const passwordBreach = breached();
    const a = makeController({ mode: 'cloud', passwordBreach });
    a.invites.push(invite('new@example.com'));
    await expect(
      a.controller.acceptInvite({ headers: {} }, { token: 'invite-x', password: 'Password#123', name: 'N' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(passwordBreach.assertNotBreached).toHaveBeenCalledWith('Password#123');

    const b = makeController({ mode: 'cloud' });
    b.invites.push(invite('lala@yopmail.com'));
    await expect(
      b.controller.acceptInvite({ headers: {} }, { token: 'invite-x', password: 'Some#Password1', name: 'N' } as any),
    ).rejects.toThrow('Disposable email addresses are not accepted');
    expect(b.users).toEqual([]);
  });

  it('does not check an existing account joining through an invitation', async () => {
    const passwordBreach = breached();
    const a = makeController({ mode: 'cloud', accounts: [EXISTING], passwordBreach });
    a.invites.push(invite('taken@example.com'));
    await expect(
      a.controller.acceptInvite({ headers: {} }, { token: 'invite-x', password: 'Correct#Horse1' }),
    ).resolves.toMatchObject({ accessToken: 'jwt' });
    expect(passwordBreach.assertNotBreached).not.toHaveBeenCalled();
  });

  it('refuses a breached password at reset without using the link', async () => {
    const passwordBreach = breached();
    const a = makeController({ mode: 'cloud', accounts: [EXISTING], passwordBreach });
    const record = { id: 'r1', token: 'reset-1', userId: 'u-existing', usedAt: null, expiresAt: new Date(Date.now() + 60_000) };
    (a.prisma as any).passwordResetToken.findUnique = jest.fn(async () => record);
    (a.prisma as any).passwordResetToken.update = jest.fn();
    await expect(
      a.controller.resetPassword({ ip: '203.0.113.1' }, { token: 'reset-1', newPassword: 'Password#123' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect((a.prisma as any).passwordResetToken.update).not.toHaveBeenCalled();
  });
});
