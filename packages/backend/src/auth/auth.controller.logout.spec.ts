import { AuthController } from './auth.controller';

/**
 * Server-side sign-out. `POST /api/auth/logout` ends the calling dashboard
 * token by its `jti`; `POST /api/auth/logout-all` moves the user's revocation
 * watermark, which ends every dashboard session and every MCP sign-in, and
 * also ends the calling token by its id (the watermark compares seconds).
 */
describe('AuthController sign-out', () => {
  const EXP = Math.floor(Date.UTC(2026, 11, 1) / 1000);

  function build(payload: Record<string, unknown> | null) {
    const prisma = {
      user: { update: jest.fn(async () => undefined) },
      revokedDashboardToken: {
        upsert: jest.fn(async () => undefined),
        deleteMany: jest.fn(async () => ({ count: 0 })),
      },
    };
    const authService = {
      verifyToken: jest.fn(() => {
        if (!payload) throw new Error('invalid');
        return payload;
      }),
    };
    const securityEvents = { log: jest.fn(async () => undefined) };
    const controller = new AuthController(
      authService as any,
      {} as any, // usersService
      {} as any, // mcpServersService
      prisma as any,
      {} as any, // emailService
      { get: () => undefined } as any, // configService
      {} as any, // siteSettings
      {} as any, // organizationsService
      {} as any, // licenseService
      securityEvents as any,
      {} as any, // rolesService
      {} as any, // recoveryCodes
      {} as any, // ssoEnforcement
      {} as any, // productEvents
      {} as any, // edition
    );
    return { controller, prisma, securityEvents };
  }

  const req = (token = 'Bearer t') => ({
    user: { sub: 'u1', organizationId: 'org-1' },
    headers: { authorization: token, 'user-agent': 'jest' },
    ip: '203.0.113.9',
  });

  describe('logout', () => {
    it("records the calling token's jti until it expires and removes expired rows", async () => {
      const { controller, prisma } = build({ sub: 'u1', tokenUse: 'dashboard', jti: 'j-1', exp: EXP });
      await expect(controller.logout(req())).resolves.toEqual({ message: 'Signed out' });
      expect(prisma.revokedDashboardToken.upsert).toHaveBeenCalledWith({
        where: { jti: 'j-1' },
        create: { jti: 'j-1', userId: 'u1', expiresAt: new Date(EXP * 1000) },
        update: {},
      });
      expect(prisma.revokedDashboardToken.deleteMany).toHaveBeenCalledWith({
        where: { expiresAt: { lt: expect.any(Date) } },
      });
      // Other sessions and AI connections stay: the watermark does not move.
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('answers the same for a token issued before tokens carried an id, and stores nothing', async () => {
      const { controller, prisma } = build({ sub: 'u1', tokenUse: 'dashboard', exp: EXP });
      await expect(controller.logout(req())).resolves.toEqual({ message: 'Signed out' });
      expect(prisma.revokedDashboardToken.upsert).not.toHaveBeenCalled();
    });
  });

  describe('logout-all', () => {
    it('moves the revocation watermark, ends the calling token and logs the event', async () => {
      const { controller, prisma, securityEvents } = build({ sub: 'u1', tokenUse: 'dashboard', jti: 'j-1', exp: EXP });
      const before = Date.now();
      await expect(controller.logoutAll(req())).resolves.toEqual({ message: 'Signed out of all devices' });

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: { sessionsValidFrom: expect.any(Date) },
      });
      const at = (prisma.user.update.mock.calls[0] as any)[0].data.sessionsValidFrom as Date;
      expect(at.getTime()).toBeGreaterThanOrEqual(before);
      expect(prisma.revokedDashboardToken.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { jti: 'j-1' } }),
      );
      expect(securityEvents.log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'SESSIONS_REVOKED',
          actorUserId: 'u1',
          targetUserId: 'u1',
          metadata: { reason: 'sign_out_everywhere' },
        }),
      );
    });
  });
});
