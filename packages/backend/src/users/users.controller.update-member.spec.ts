import 'reflect-metadata';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UsersController } from './users.controller';
import { ROLES_KEY } from '../auth/roles.guard';

function setup(result: any) {
  const organizations = { updateMemberProfile: jest.fn(async () => result) };
  const controller = new UsersController({} as any, {} as any, organizations as any, {} as any);
  const req = { user: { sub: 'admin-1', organizationId: 'org-1' }, ip: '127.0.0.1', headers: { 'user-agent': 'jest' } };
  return { controller, organizations, req };
}

describe('UsersController.updateMember', () => {
  it('is for admins only', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, UsersController.prototype.updateMember);
    expect(roles).toEqual(['ADMIN']);
  });

  it("passes the admin's workspace and the fields through, and returns the result", async () => {
    const { controller, organizations, req } = setup({
      status: 'ok',
      name: 'Ana',
      description: 'Sales',
      changed: ['name', 'description'],
    });
    await expect(controller.updateMember(req, 'u1', { name: 'Ana', description: 'Sales' })).resolves.toEqual({
      id: 'u1',
      name: 'Ana',
      description: 'Sales',
      changed: ['name', 'description'],
    });
    expect(organizations.updateMemberProfile).toHaveBeenCalledWith(
      'u1',
      'org-1',
      { name: 'Ana', description: 'Sales' },
      { actorUserId: 'admin-1', ip: '127.0.0.1', userAgent: 'jest' },
    );
  });

  it('answers 404 for someone outside the workspace', async () => {
    const { controller, req } = setup({ status: 'not_a_member' });
    await expect(controller.updateMember(req, 'u2', { name: 'X' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['name_shared', { status: 'name_shared', otherWorkspaces: 2 }, /change their name in Settings/],
    ['name_scim_managed', { status: 'name_scim_managed' }, /identity provider/],
  ])('answers 409 %s', async (code, result, message) => {
    const { controller, req } = setup(result);
    const call = controller.updateMember(req, 'u1', { name: 'X' });
    await expect(call).rejects.toBeInstanceOf(ConflictException);
    await expect(call).rejects.toThrow(message);
    await call.catch((e: ConflictException) => expect((e.getResponse() as any).code).toBe(code));
  });

  it('caps the lengths in the DTO', async () => {
    const dtoClass: new () => object = Reflect.getMetadata('design:paramtypes', UsersController.prototype, 'updateMember')[2];
    const tooLong: object = plainToInstance(dtoClass, { name: 'a'.repeat(101), description: 'b'.repeat(501) });
    const errors = await validate(tooLong);
    expect(errors.map((e) => e.property).sort()).toEqual(['description', 'name']);
    const ok: object = plainToInstance(dtoClass, { name: 'a'.repeat(100), description: 'b'.repeat(500) });
    expect(await validate(ok)).toHaveLength(0);
  });
});
