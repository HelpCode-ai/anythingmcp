import { UsersController } from './users.controller';

/**
 * Changing a password refuses a new password known from data breaches (when
 * the breached-password check is on) and only then revokes other sessions.
 */
describe('UsersController.changePassword — breached passwords', () => {
  function build(isBreached: boolean | undefined) {
    const usersService = {
      findById: jest.fn(async () => ({ id: 'u1', passwordHash: 'hash:Old#Pass1', passwordLoginDisabled: false })),
      update: jest.fn(async () => undefined),
    };
    const authService = {
      comparePassword: jest.fn(async (p: string, h: string) => h === `hash:${p}`),
      hashPassword: jest.fn(async (p: string) => `hash:${p}`),
    };
    const breach = isBreached === undefined ? undefined : { isBreached: jest.fn(async () => isBreached) };
    const controller = new UsersController(usersService as any, authService as any, {} as any, {} as any, breach as any);
    return { controller, usersService, breach };
  }
  const req = { user: { sub: 'u1' } };
  const dto = { currentPassword: 'Old#Pass1', newPassword: 'Password#123' };

  it('refuses a breached new password and changes nothing', async () => {
    const { controller, usersService, breach } = build(true);
    await expect(controller.changePassword(req, dto as any)).resolves.toEqual({
      error: expect.stringContaining('known data breach'),
    });
    expect(breach!.isBreached).toHaveBeenCalledWith('Password#123');
    expect(usersService.update).not.toHaveBeenCalled();
  });

  it('changes a password that is not known to be breached', async () => {
    const { controller, usersService } = build(false);
    await expect(controller.changePassword(req, dto as any)).resolves.toEqual({
      message: expect.stringContaining('Password changed'),
    });
    expect(usersService.update).toHaveBeenCalledWith('u1', expect.objectContaining({ passwordHash: 'hash:Password#123' }));
  });

  it('does not check the new password before the current one is verified', async () => {
    const { controller, breach } = build(true);
    await expect(controller.changePassword(req, { ...dto, currentPassword: 'wrong' } as any)).resolves.toEqual({
      error: 'Current password is incorrect',
    });
    expect(breach!.isBreached).not.toHaveBeenCalled();
  });
});
