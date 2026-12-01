import { BadRequestException } from '@nestjs/common';
import { AuthController } from './auth.controller';

/**
 * Password sign-in, sign-up and forgot-password run the Turnstile check first,
 * with the form's token and the client address, before any account is looked
 * up. TurnstileService decides whether the check is on (spec of its own).
 */
describe('AuthController — Turnstile', () => {
  function build(refuse: boolean) {
    const usersService = { findByEmail: jest.fn(async () => null), count: jest.fn(async () => 1) };
    const turnstile = {
      assertHuman: jest.fn(async () => {
        if (refuse) throw new BadRequestException('Please complete the verification check and try again.');
      }),
    };
    const controller = new AuthController(
      { hashPassword: jest.fn(async () => 'h'), comparePassword: jest.fn(async () => false) } as any,
      usersService as any,
      {} as any, // mcpServersService
      {} as any, // prisma
      {} as any, // emailService
      { get: () => undefined } as any, // configService: self-hosted, closed registration
      {} as any, // siteSettings
      {} as any, // organizationsService
      {} as any, // licenseService
      { log: jest.fn(async () => undefined) } as any, // securityEvents
      {} as any, // rolesService
      {} as any, // recoveryCodes
      {} as any, // ssoEnforcement
      {} as any, // productEvents
      {} as any, // edition
      undefined, // adsSignup
      undefined, // licenseGuard
      undefined, // redis
      undefined, // signInLimiter
      undefined, // passwordBreach
      turnstile as any,
    );
    return { controller, usersService, turnstile };
  }
  const req = { ip: '203.0.113.7', headers: {} };

  it('refuses sign-in, sign-up and forgot-password before looking anything up', async () => {
    const { controller, usersService, turnstile } = build(true);
    await expect(
      controller.login(req, { email: 'a@example.com', password: 'Some#Password1', turnstileToken: 'bad' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.register(req, { email: 'a@example.com', password: 'Some#Password1', name: 'A', acceptTerms: true } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(controller.forgotPassword(req, { email: 'a@example.com' } as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(usersService.findByEmail).not.toHaveBeenCalled();
    expect(usersService.count).not.toHaveBeenCalled();
    expect(turnstile.assertHuman).toHaveBeenNthCalledWith(1, 'bad', '203.0.113.7');
    expect(turnstile.assertHuman).toHaveBeenNthCalledWith(2, undefined, '203.0.113.7');
  });

  it('goes on to the usual checks once the token is accepted', async () => {
    const { controller, usersService } = build(false);
    // Closed registration on a self-hosted instance with users: refused after the check.
    await expect(
      controller.register(req, { email: 'a@example.com', password: 'Some#Password1', name: 'A', acceptTerms: true, turnstileToken: 't' } as any),
    ).rejects.toThrow('Registration is disabled');
    expect(usersService.count).toHaveBeenCalled();
  });
});
