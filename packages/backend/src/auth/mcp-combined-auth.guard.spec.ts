import { McpCombinedAuthGuard } from './mcp-combined-auth.guard';

describe('McpCombinedAuthGuard', () => {
  let guard: McpCombinedAuthGuard;
  let mockConfig: any;
  let mockAuth: any;
  let mockApiKeys: any;
  let mockPrisma: any;

  const mockContext = (headers: Record<string, string> = {}) => {
    const request = { headers, user: undefined as any };
    const response = {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    return {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    } as any;
  };

  beforeEach(() => {
    mockConfig = { get: jest.fn() };
    mockAuth = { verifyToken: jest.fn() };
    mockApiKeys = { resolveUserByKey: jest.fn() };
    mockPrisma = {
      user: { findUnique: jest.fn(), findFirst: jest.fn() },
      oAuthUserProfile: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    guard = new McpCombinedAuthGuard(
      mockConfig,
      mockAuth,
      mockApiKeys,
      mockPrisma,
    );
  });

  describe('which JWTs are bearer credentials', () => {
    const user = { id: 'u1', organizationId: 'org-A', email: 'a@b.com', role: 'ADMIN', sessionsValidFrom: null };
    const oauthOnly = (k: string) => (k === 'MCP_AUTH_MODE' ? 'oauth2' : undefined);

    it.each([
      ['an MCP refresh token', { sub: 'u1', type: 'refresh', client_id: 'c', resource: 'r', jti: 'refresh_x' }],
      ['an MCP profile token', { sub: 'u1', type: 'user', user_profile_id: 'p' }],
      ['a JWT that is neither (no type, no dashboard marker)', { sub: 'u1', organizationId: 'org-A' }],
    ])('refuses %s', async (_label, payload) => {
      mockConfig.get.mockImplementation(oauthOnly);
      mockAuth.verifyToken.mockReturnValue(payload);
      mockPrisma.user.findUnique.mockResolvedValue(user);
      const ctx = mockContext({ authorization: 'Bearer some-jwt' });
      expect(await guard.canActivate(ctx)).toBe(false);
      expect(ctx.switchToHttp().getResponse().status).toHaveBeenCalledWith(401);
      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('accepts an MCP access token and a dashboard token', async () => {
      mockConfig.get.mockImplementation(oauthOnly);
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockAuth.verifyToken.mockReturnValue({ sub: 'u1', type: 'access', iss: 'http://localhost:4000', aud: 'http://localhost:4000/mcp', azp: 'c' });
      expect(await guard.canActivate(mockContext({ authorization: 'Bearer a' }))).toBe(true);
      mockAuth.verifyToken.mockReturnValue({ sub: 'u1', organizationId: 'org-A', tokenUse: 'dashboard', jti: 'j-1' });
      expect(await guard.canActivate(mockContext({ authorization: 'Bearer d' }))).toBe(true);
      expect(mockPrisma.user.findUnique).toHaveBeenLastCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            revokedDashboardTokens: { where: { jti: 'j-1' }, select: { jti: true }, take: 1 },
          }),
        }),
      );
    });

    it('refuses an MCP access token issued by another instance or for another resource', async () => {
      mockConfig.get.mockImplementation(oauthOnly);
      mockPrisma.user.findUnique.mockResolvedValue(user);
      for (const claims of [
        { iss: 'https://cloud.example', aud: 'https://cloud.example/mcp' },
        { iss: 'http://localhost:4000', aud: 'https://cloud.example/mcp' },
        {},
      ]) {
        mockAuth.verifyToken.mockReturnValue({ sub: 'u1', type: 'access', azp: 'c', ...claims });
        const ctx = mockContext({ authorization: 'Bearer foreign' });
        expect(await guard.canActivate(ctx)).toBe(false);
        expect(ctx.switchToHttp().getResponse().status).toHaveBeenCalledWith(401);
      }
    });

    it('requires authentication when MCP_AUTH_MODE is unset', async () => {
      mockConfig.get.mockImplementation(() => undefined);
      const ctx = mockContext({});
      expect(await guard.canActivate(ctx)).toBe(false);
      expect(ctx.switchToHttp().getResponse().status).toHaveBeenCalledWith(401);
    });

    it('refuses a dashboard token that was signed out on its own', async () => {
      mockConfig.get.mockImplementation(oauthOnly);
      mockPrisma.user.findUnique.mockResolvedValue({ ...user, revokedDashboardTokens: [{ jti: 'j-1' }] });
      mockAuth.verifyToken.mockReturnValue({ sub: 'u1', organizationId: 'org-A', tokenUse: 'dashboard', jti: 'j-1' });
      expect(await guard.canActivate(mockContext({ authorization: 'Bearer d' }))).toBe(false);
    });
  });

  describe('organization resolution for JWT/OAuth tokens', () => {
    it('keeps organizationId from an app JWT, and still loads the user for revocation', async () => {
      // The old zero-query fast path was given up deliberately: revocation
      // needs `sessionsValidFrom`, and skipping the lookup here would leave a
      // dashboard JWT presented to /mcp unrevocable, since JwtStrategy (which
      // does check) never runs on this route.
      mockConfig.get.mockReturnValue(undefined);
      mockAuth.verifyToken.mockReturnValue({
        sub: 'u1',
        email: 'a@b.com',
        role: 'ADMIN',
        organizationId: 'org-A',
        tokenUse: 'dashboard',
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        organizationId: 'org-A',
        email: 'a@b.com',
        role: 'ADMIN',
        sessionsValidFrom: null,
      });

      const ctx = mockContext({ authorization: 'Bearer app-jwt' });
      const result = await guard.canActivate(ctx);

      expect(result).toBe(true);
      // The claim still wins for the org — the lookup is only for revocation.
      expect(ctx.switchToHttp().getRequest().user.organizationId).toBe('org-A');
    });

    it('rejects a token issued before the user revocation cutover', async () => {
      mockConfig.get.mockReturnValue(undefined);
      mockAuth.verifyToken.mockReturnValue({
        sub: 'u1',
        email: 'a@b.com',
        role: 'ADMIN',
        organizationId: 'org-A',
        tokenUse: 'dashboard',
        iat: Math.floor(new Date('2026-01-01T00:00:00Z').getTime() / 1000),
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        organizationId: 'org-A',
        email: 'a@b.com',
        role: 'ADMIN',
        // Password changed after the token was minted.
        sessionsValidFrom: new Date('2026-06-01T00:00:00Z'),
      });

      const ctx = mockContext({ authorization: 'Bearer stale-jwt' });
      expect(await guard.canActivate(ctx)).toBe(false);
    });

    it('accepts a token issued after the revocation cutover', async () => {
      mockConfig.get.mockReturnValue(undefined);
      mockAuth.verifyToken.mockReturnValue({
        sub: 'u1',
        email: 'a@b.com',
        role: 'ADMIN',
        organizationId: 'org-A',
        tokenUse: 'dashboard',
        iat: Math.floor(new Date('2026-06-02T00:00:00Z').getTime() / 1000),
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        organizationId: 'org-A',
        email: 'a@b.com',
        role: 'ADMIN',
        sessionsValidFrom: new Date('2026-06-01T00:00:00Z'),
      });

      const ctx = mockContext({ authorization: 'Bearer fresh-jwt' });
      expect(await guard.canActivate(ctx)).toBe(true);
    });

    it('resolves organizationId from the user record for an OAuth token whose sub is a cuid', async () => {
      mockConfig.get.mockReturnValue(undefined);
      // OAuth access token shape: sub + user_data, NO organizationId claim.
      mockAuth.verifyToken.mockReturnValue({
        sub: 'u-finance',
        type: 'access', iss: 'http://localhost:4000', aud: 'http://localhost:4000/mcp',
        user_data: { id: 'u-finance', email: 'finance@helpcode.ai' },
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'u-finance',
        organizationId: 'org-B',
        email: 'finance@helpcode.ai',
        role: 'ADMIN',
      });

      const ctx = mockContext({ authorization: 'Bearer oauth-token' });
      const result = await guard.canActivate(ctx);

      expect(result).toBe(true);
      // Resolved by primary key only — the user_data.email is NOT a candidate.
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'u-finance' },
        select: {
          id: true,
          organizationId: true,
          email: true,
          role: true,
          sessionsValidFrom: true,
          revokedDashboardTokens: false,
        },
      });
      expect(ctx.switchToHttp().getRequest().user.organizationId).toBe('org-B');
    });

    it('resolves a LEGACY token whose sub is an email via its stored profile', async () => {
      // Tokens minted before `sub` became the cuid carry the email there, but
      // they also carry `user_profile_id`, and oauth_user_profiles.external_id
      // has always held the cuid. Resolving through that keeps already-issued
      // sessions working WITHOUT an email-keyed lookup — no forced re-auth.
      mockConfig.get.mockReturnValue(undefined);
      mockAuth.verifyToken.mockReturnValue({
        sub: 'owner@example.com',
        type: 'access', iss: 'http://localhost:4000', aud: 'http://localhost:4000/mcp',
        user_profile_id: 'local:cmpzj8mm9007j1ymn5mo2y3eq',
        user_data: { email: 'owner@example.com' },
      });
      mockPrisma.oAuthUserProfile.findUnique.mockResolvedValue({
        externalId: 'cmpzj8mm9007j1ymn5mo2y3eq',
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'cmpzj8mm9007j1ymn5mo2y3eq',
        organizationId: 'org-legacy',
        email: 'owner@example.com',
        role: 'ADMIN',
      });

      const ctx = mockContext({ authorization: 'Bearer legacy-token' });
      expect(await guard.canActivate(ctx)).toBe(true);

      expect(mockPrisma.oAuthUserProfile.findUnique).toHaveBeenCalledWith({
        where: { profileId: 'local:cmpzj8mm9007j1ymn5mo2y3eq' },
        select: { externalId: true },
      });
      const u = ctx.switchToHttp().getRequest().user;
      expect(u.organizationId).toBe('org-legacy');
      expect(u.sub).toBe('cmpzj8mm9007j1ymn5mo2y3eq');
    });

    it('does NOT resolve a user from the token email claim', async () => {
      // SECURITY regression guard. `user_data` is the stored OAuth profile
      // copied verbatim into the signed token. If the guard matched its email
      // against users.email, anyone able to influence that profile — an
      // external IdP, once SSO lands — could mint a token bearing a victim's
      // address and inherit the victim's organization. With no recoverable
      // profile, an email-shaped `sub` must fail closed rather than fall back.
      mockConfig.get.mockReturnValue(undefined);
      mockAuth.verifyToken.mockReturnValue({
        sub: 'victim@example.com',
        type: 'access', iss: 'http://localhost:4000', aud: 'http://localhost:4000/mcp',
        user_data: { email: 'victim@example.com' },
      });
      mockPrisma.oAuthUserProfile.findUnique.mockResolvedValue(null);

      const ctx = mockContext({ authorization: 'Bearer forged-token' });
      await guard.canActivate(ctx);

      // The users table is never queried by email — in fact not at all here.
      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
      // No org inherited → the per-server tenant check downstream fails closed.
      expect(
        ctx.switchToHttp().getRequest().user.organizationId,
      ).toBeUndefined();
    });

    it('never queries users by email', async () => {
      mockConfig.get.mockReturnValue(undefined);
      mockAuth.verifyToken.mockReturnValue({
        sub: 'u-1',
        type: 'access', iss: 'http://localhost:4000', aud: 'http://localhost:4000/mcp',
        email: 'someone@example.com',
        user_data: { email: 'other@example.com' },
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'u-1',
        organizationId: 'org-A',
        email: 'u1@example.com',
        role: 'EDITOR',
      });

      await guard.canActivate(mockContext({ authorization: 'Bearer t' }));

      expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
      for (const call of mockPrisma.user.findUnique.mock.calls) {
        expect(JSON.stringify(call[0].where)).not.toContain('email');
      }
    });

    it('answers 401 invalid_token for a token whose user no longer exists, so the client signs in again', async () => {
      mockConfig.get.mockReturnValue(undefined);
      mockAuth.verifyToken.mockReturnValue({ sub: 'ghost', type: 'access', iss: 'http://localhost:4000', aud: 'http://localhost:4000/mcp', user_data: {} });
      mockPrisma.user.findUnique.mockResolvedValue(null);

      const ctx = mockContext({ authorization: 'Bearer oauth-token' });
      const result = await guard.canActivate(ctx);

      expect(result).toBe(false);
      const res = ctx.switchToHttp().getResponse();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.setHeader).toHaveBeenCalledWith('WWW-Authenticate', expect.stringContaining('error="invalid_token"'));
      expect(ctx.switchToHttp().getRequest().user).toBeUndefined();
    });
  });

  describe('legacy mode with no credentials (fail closed)', () => {
    const legacyNoCreds = (allowAnon?: string) =>
      mockConfig.get.mockImplementation((key: string) => {
        if (key === 'MCP_AUTH_MODE') return 'legacy';
        if (key === 'MCP_ALLOW_ANONYMOUS') return allowAnon;
        return undefined; // MCP_API_KEY / MCP_BEARER_TOKEN unset
      });

    it('refuses anonymous access by default', async () => {
      legacyNoCreds(undefined);
      const ctx = mockContext({});
      const result = await guard.canActivate(ctx);
      expect(result).toBe(false);
      expect(ctx.switchToHttp().getResponse().status).toHaveBeenCalledWith(401);
    });

    it('allows anonymous access only when MCP_ALLOW_ANONYMOUS=true', async () => {
      legacyNoCreds('true');
      const ctx = mockContext({});
      const result = await guard.canActivate(ctx);
      expect(result).toBe(true);
      expect(ctx.switchToHttp().getRequest().user.authMethod).toBe('none');
    });
  });

  describe('public demo endpoint exemption (/mcp/demo)', () => {
    const ctxWithPath = (path: string) => {
      const request = { headers: {}, path, user: undefined as any };
      const response = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      return {
        switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      } as any;
    };

    // Strictest fail-closed config: legacy mode, no creds, anon NOT allowed.
    const strict = () =>
      mockConfig.get.mockImplementation((key: string) =>
        key === 'MCP_AUTH_MODE' ? 'legacy' : undefined,
      );

    it('allows anonymous access to the EXACT /mcp/demo path, with no DB lookup', async () => {
      strict();
      const ctx = ctxWithPath('/mcp/demo');
      const result = await guard.canActivate(ctx);
      expect(result).toBe(true);
      expect(ctx.switchToHttp().getRequest().user.authMethod).toBe('none');
      expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('ignores trailing slash and query string but stays exact', async () => {
      strict();
      const ok = await guard.canActivate(ctxWithPath('/mcp/demo/'));
      expect(ok).toBe(true);
    });

    it('does NOT exempt a real server id — /mcp/:serverId stays fail-closed', async () => {
      strict();
      const ctx = ctxWithPath('/mcp/cmpzj8mm9007j1ymn5mo2y3eq');
      const result = await guard.canActivate(ctx);
      expect(result).toBe(false);
      expect(ctx.switchToHttp().getResponse().status).toHaveBeenCalledWith(401);
    });

    it('does NOT exempt a look-alike path containing demo', async () => {
      strict();
      const result = await guard.canActivate(ctxWithPath('/mcp/demo-evil'));
      expect(result).toBe(false);
    });
  });

  describe('401 WWW-Authenticate (RFC 6750 / RFC 9728)', () => {
    const ctxFor = (path: string, headers: Record<string, string> = {}) => {
      const request = {
        headers: { host: 'cloud.test', 'x-forwarded-proto': 'https', ...headers },
        path,
        user: undefined as any,
      };
      const response = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      return {
        switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      } as any;
    };
    const strict = () =>
      mockConfig.get.mockImplementation((key: string) =>
        key === 'MCP_AUTH_MODE' ? 'legacy' : undefined,
      );
    const header = (ctx: any) =>
      ctx.switchToHttp().getResponse().setHeader.mock.calls.find(
        ([name]: [string]) => name === 'WWW-Authenticate',
      )?.[1] as string;

    it('points the shared /mcp endpoint at its own metadata document', async () => {
      strict();
      const ctx = ctxFor('/mcp');
      await guard.canActivate(ctx);
      expect(header(ctx)).toContain(
        'resource_metadata="https://cloud.test/.well-known/oauth-protected-resource/mcp"',
      );
    });

    it('points a per-server endpoint at its own metadata document', async () => {
      strict();
      const ctx = ctxFor('/mcp/srv1');
      await guard.canActivate(ctx);
      expect(header(ctx)).toContain(
        'resource_metadata="https://cloud.test/.well-known/oauth-protected-resource/mcp/srv1"',
      );
    });

    it('omits error= when no token was presented', async () => {
      strict();
      const ctx = ctxFor('/mcp');
      await guard.canActivate(ctx);
      expect(header(ctx)).not.toContain('error=');
    });

    it('says invalid_token when a bearer token was presented and rejected', async () => {
      strict();
      mockAuth.verifyToken.mockImplementation(() => {
        throw new Error('expired');
      });
      const ctx = ctxFor('/mcp', { authorization: 'Bearer stale' });
      const result = await guard.canActivate(ctx);
      expect(result).toBe(false);
      expect(header(ctx)).toContain('error="invalid_token"');
    });
  });

  describe('per-user MCP API key as Authorization: Bearer', () => {
    const keyUser = {
      id: 'u1',
      email: 'a@b.com',
      role: 'EDITOR',
      organizationId: 'org-A',
      mcpRoleId: null,
      mcpServerId: 'srv-1',
      apiKeyName: 'agent',
    };

    it('authenticates a valid mcp_ key sent as a bearer token, exactly like X-API-Key', async () => {
      mockConfig.get.mockImplementation((k: string) => (k === 'MCP_AUTH_MODE' ? 'oauth2' : undefined));
      mockApiKeys.resolveUserByKey.mockResolvedValue(keyUser);

      const viaBearer = mockContext({ authorization: 'Bearer mcp_valid' });
      const viaHeader = mockContext({ 'x-api-key': 'mcp_valid' });
      expect(await guard.canActivate(viaBearer)).toBe(true);
      expect(await guard.canActivate(viaHeader)).toBe(true);

      expect(mockApiKeys.resolveUserByKey).toHaveBeenCalledWith('mcp_valid');
      const a = viaBearer.switchToHttp().getRequest().user;
      const b = viaHeader.switchToHttp().getRequest().user;
      expect(a).toEqual(b);
      expect(a).toMatchObject({ authMethod: 'mcp_api_key', organizationId: 'org-A', mcpServerId: 'srv-1' });
      expect(mockAuth.verifyToken).not.toHaveBeenCalled();
    });

    it('refuses an unknown or revoked mcp_ key sent as a bearer token', async () => {
      mockConfig.get.mockImplementation((k: string) => (k === 'MCP_AUTH_MODE' ? 'oauth2' : undefined));
      mockApiKeys.resolveUserByKey.mockResolvedValue(null);
      mockAuth.verifyToken.mockImplementation(() => {
        throw new Error('not a JWT');
      });

      const ctx = mockContext({ authorization: 'Bearer mcp_revoked' });
      expect(await guard.canActivate(ctx)).toBe(false);
      expect(ctx.switchToHttp().getResponse().status).toHaveBeenCalledWith(401);
    });

    it('still treats a JWT bearer token as OAuth and never as an API key', async () => {
      mockConfig.get.mockImplementation((k: string) => (k === 'MCP_AUTH_MODE' ? 'oauth2' : undefined));
      mockAuth.verifyToken.mockReturnValue({ sub: 'u1', organizationId: 'org-A', tokenUse: 'dashboard' });
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        organizationId: 'org-A',
        email: 'a@b.com',
        role: 'ADMIN',
        sessionsValidFrom: null,
      });

      const ctx = mockContext({ authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig' });
      expect(await guard.canActivate(ctx)).toBe(true);
      expect(mockApiKeys.resolveUserByKey).not.toHaveBeenCalled();
      expect(ctx.switchToHttp().getRequest().user.authMethod).toBe('jwt');
    });

    it("keeps a static MCP_BEARER_TOKEN that starts with mcp_ on the static path", async () => {
      mockConfig.get.mockImplementation((k: string) =>
        k === 'MCP_AUTH_MODE' ? 'legacy' : k === 'MCP_BEARER_TOKEN' ? 'mcp_static_operator' : undefined,
      );

      const ctx = mockContext({ authorization: 'Bearer mcp_static_operator' });
      expect(await guard.canActivate(ctx)).toBe(true);
      expect(mockApiKeys.resolveUserByKey).not.toHaveBeenCalled();
      expect(ctx.switchToHttp().getRequest().user).toEqual({ authMethod: 'static_bearer' });
    });
  });
});
