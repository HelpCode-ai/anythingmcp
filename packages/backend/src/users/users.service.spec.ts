import { CASCADE_DELETE_TRANSACTION } from '../common/cascade-delete-transaction';
import { UsersService } from './users.service';

describe('UsersService', () => {
  let service: UsersService;
  let mockPrisma: any;
  let organizations: any;
  let lifecycle: any;
  let securityEvents: any;
  let licenseRelease: any;

  const mockUser = {
    id: 'user-1',
    email: 'test@example.com',
    name: 'Test User',
    passwordHash: 'hashed',
    role: 'USER',
    mcpRoleId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    mockPrisma = {
      user: {
        findUnique: jest.fn(),
        create: jest.fn(),
        count: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      organizationMember: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        count: jest.fn(),
        delete: jest.fn(),
      },
      organization: { delete: jest.fn() },
      oAuthAuthorizationCode: { deleteMany: jest.fn() },
      oAuthUserProfile: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn() },
      siteSettings: { create: jest.fn() },
      invitationToken: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn() },
      userRoleAssignment: { deleteMany: jest.fn() },
      mcpApiKey: { deleteMany: jest.fn() },
      memoryItem: { deleteMany: jest.fn() },
      $transaction: jest.fn(async (ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(mockPrisma))),
    };
    organizations = { assertNotLastAdmin: jest.fn() };
    lifecycle = { deactivateInOrganization: jest.fn(async () => ({ status: 'deactivated' })) };
    securityEvents = { log: jest.fn() };
    licenseRelease = {
      releaseInBackground: jest.fn(),
      assertNoLiveSubscription: jest.fn(),
      accountErasureRequest: jest.fn(() => null),
    };
    service = new UsersService(mockPrisma, organizations, lifecycle, securityEvents, licenseRelease);
  });

  describe('findByEmail', () => {
    it('looks the address up in any case', async () => {
      mockPrisma.user.findMany.mockResolvedValue([mockUser]);
      const result = await service.findByEmail('Test@Example.com');
      expect(result).toBe(mockUser);
      expect(mockPrisma.user.findMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { email: { in: ['Test@Example.com', 'test@example.com'] } },
            { email: { equals: 'test@example.com', mode: 'insensitive' } },
          ],
        },
      });
    });

    it('finds a row stored with capitals from the lower-case address', async () => {
      const upper = { ...mockUser, email: 'TEST@EXAMPLE.COM' };
      mockPrisma.user.findMany.mockResolvedValue([upper]);
      expect(await service.findByEmail('test@example.com')).toBe(upper);
    });

    it('prefers the exact spelling when legacy duplicates exist', async () => {
      const upper = { ...mockUser, id: 'upper', email: 'TEST@example.com', updatedAt: new Date('2026-01-01') };
      const lower = { ...mockUser, id: 'lower', email: 'test@example.com', updatedAt: new Date('2026-02-01') };
      mockPrisma.user.findMany.mockResolvedValue([upper, lower]);
      expect((await service.findByEmail('TEST@example.com'))?.id).toBe('upper');
      expect((await service.findByEmail('test@example.com'))?.id).toBe('lower');
    });

    it('should return null when not found', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      const result = await service.findByEmail('nobody@example.com');
      expect(result).toBeNull();
    });
  });

  describe('findById', () => {
    it('should call findUnique with id', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      const result = await service.findById('user-1');
      expect(result).toBe(mockUser);
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-1' },
      });
    });
  });

  describe('create', () => {
    it('should call create with provided data, the address normalised', async () => {
      const data = {
        email: ' New@Example.com',
        passwordHash: 'hash',
        name: 'New User',
        organizationId: 'org-1',
      };
      mockPrisma.user.create.mockResolvedValue({ ...mockUser, ...data });
      const result = await service.create(data);
      expect(mockPrisma.user.create).toHaveBeenCalledWith({ data: { ...data, email: 'new@example.com' } });
      expect(result.email).toBe(' New@Example.com');
    });
  });

  describe('count', () => {
    it('should return user count', async () => {
      mockPrisma.user.count.mockResolvedValue(5);
      const result = await service.count();
      expect(result).toBe(5);
    });
  });

  describe('findAll', () => {
    // The member list is the MEMBERSHIP table, not the users.organization_id
    // cache: a multi-workspace user must be visible to every workspace's
    // admins, and the role shown must be the one authorization uses.
    it('lists memberships of the organization with the membership role', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([
        {
          role: 'VIEWER',
          joinedAt: new Date('2026-01-01'),
          deactivatedAt: null,
          user: { id: 'u1', email: 'a@x', name: 'A', mcpRoleId: null, mcpRole: null, createdAt: new Date(), updatedAt: new Date(), roleAssignments: [] },
        },
        {
          role: 'ADMIN',
          joinedAt: new Date('2026-01-02'),
          deactivatedAt: new Date('2026-02-01'),
          user: { id: 'u2', email: 'b@x', name: 'B', mcpRoleId: null, mcpRole: null, createdAt: new Date(), updatedAt: new Date(), roleAssignments: [] },
        },
      ]);
      const rows = await service.findAll('org-1');
      expect(mockPrisma.organizationMember.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: 'org-1' } }),
      );
      expect(rows.map((r) => [r.id, r.role, r.active, r.organizationId])).toEqual([
        ['u1', 'VIEWER', true, 'org-1'],
        ['u2', 'ADMIN', false, 'org-1'],
      ]);
      expect(rows[1].deactivatedAt).toEqual(new Date('2026-02-01'));
    });

    it('returns every MCP role of a member, not only the deprecated single one', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([
        {
          role: 'VIEWER',
          joinedAt: new Date('2026-01-01'),
          deactivatedAt: null,
          user: {
            id: 'u1', email: 'a@x', name: 'A', mcpRoleId: 'r1', mcpRole: { id: 'r1', name: 'Support' },
            createdAt: new Date(), updatedAt: new Date(),
            roleAssignments: [
              { roleId: 'r1', source: 'manual', organizationId: 'org-1', role: { name: 'Support' } },
              { roleId: 'r2', source: 'entra', organizationId: 'org-1', role: { name: 'Finance' } },
              { roleId: 'sys', source: 'manual', organizationId: null, role: { name: 'Global' } },
            ],
          },
        },
      ]);
      const [row] = await service.findAll('org-1');
      expect(row.mcpRoles).toEqual([
        { roleId: 'r1', roleName: 'Support', source: 'manual', global: false },
        { roleId: 'r2', roleName: 'Finance', source: 'entra', global: false },
        { roleId: 'sys', roleName: 'Global', source: 'manual', global: true },
      ]);
      // Grants of another workspace stay out: only this one or none.
      const args = mockPrisma.organizationMember.findMany.mock.calls[0][0];
      expect(args.include.user.select.roleAssignments.where).toEqual({
        OR: [{ organizationId: 'org-1' }, { organizationId: null }],
      });
    });
  });

  describe('deleteInOrg', () => {
    const ctx = { reason: 'admin' as const, actor: { type: 'USER' as const, userId: 'admin' } };

    it('returns false for a non-member and touches nothing', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      expect(await service.deleteInOrg('u1', 'org-1', ctx)).toBe(false);
      expect(mockPrisma.user.delete).not.toHaveBeenCalled();
    });

    it('refuses to remove the last active admin', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ id: 'm1' });
      organizations.assertNotLastAdmin.mockRejectedValue(new Error('LAST_ADMIN'));
      await expect(service.deleteInOrg('u1', 'org-1', ctx)).rejects.toThrow('LAST_ADMIN');
      expect(mockPrisma.user.delete).not.toHaveBeenCalled();
    });

    it('deletes the account only when this was the sole workspace', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ id: 'm1' });
      mockPrisma.organizationMember.count.mockResolvedValue(0);
      mockPrisma.user.findUnique.mockResolvedValue({ ...mockUser, id: 'u1' });
      expect(await service.deleteInOrg('u1', 'org-1', ctx)).toBe(true);
      expect(mockPrisma.user.delete).toHaveBeenCalledWith({ where: { id: 'u1' } });
      expect(lifecycle.deactivateInOrganization).not.toHaveBeenCalled();
      // The workspace belongs to the others.
      expect(mockPrisma.organization.delete).not.toHaveBeenCalled();
    });

    it('cleans up after an account it deletes, as a self-deletion does', async () => {
      const request = { key: 'account_erasure:1', value: 'sealed' };
      licenseRelease.accountErasureRequest.mockReturnValue(request);
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ id: 'm1' });
      mockPrisma.organizationMember.count.mockResolvedValue(0);
      mockPrisma.user.findUnique.mockResolvedValue({ ...mockUser, id: 'u1' });
      mockPrisma.oAuthUserProfile.findMany.mockResolvedValue([{ id: 'p1', externalId: 'u1', email: mockUser.email }]);

      await service.deleteInOrg('u1', 'org-1', ctx);

      expect(licenseRelease.accountErasureRequest).toHaveBeenCalledWith(mockUser.email);
      expect(mockPrisma.oAuthUserProfile.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['p1'] } } });
      expect(mockPrisma.oAuthAuthorizationCode.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
      expect(mockPrisma.siteSettings.create).toHaveBeenCalledWith({ data: request });
      // One transaction: the request exists exactly when the account is gone.
      expect(mockPrisma.$transaction.mock.calls[0][0]).toHaveLength(5);
      expect(licenseRelease.releaseInBackground).toHaveBeenCalledTimes(1);
    });

    // The admin of one workspace must not be able to destroy a person's access
    // to every other workspace they belong to.
    it('removes only this membership when the user belongs to other workspaces', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ id: 'm1' });
      mockPrisma.organizationMember.count.mockResolvedValue(2);
      expect(await service.deleteInOrg('u1', 'org-1', ctx)).toBe(true);
      expect(mockPrisma.user.delete).not.toHaveBeenCalled();
      expect(licenseRelease.accountErasureRequest).not.toHaveBeenCalled();
      expect(mockPrisma.oAuthUserProfile.deleteMany).not.toHaveBeenCalled();
      expect(lifecycle.deactivateInOrganization).toHaveBeenCalledWith('u1', 'org-1', ctx);
      expect(mockPrisma.organizationMember.delete).toHaveBeenCalledWith({
        where: { userId_organizationId: { userId: 'u1', organizationId: 'org-1' } },
      });
      expect(mockPrisma.mcpApiKey.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', organizationId: 'org-1' } });
      expect(mockPrisma.memoryItem.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', scope: 'personal', ownerUserId: 'u1' },
      });
      expect(securityEvents.log).toHaveBeenCalledWith(expect.objectContaining({ event: 'MEMBERSHIP_REMOVED' }));
    });
  });

  describe('update', () => {
    it('should call update with userId and data', async () => {
      const data = { name: 'Updated' };
      mockPrisma.user.update.mockResolvedValue({ ...mockUser, ...data });
      const result = await service.update('user-1', data);
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data,
      });
      expect(result.name).toBe('Updated');
    });
  });

  describe('deleteSelf', () => {
    beforeEach(() => {
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
    });

    it('ends the licence of a workspace deleted with the account', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([
        {
          organizationId: 'org-1',
          organization: { id: 'org-1', name: 'Solo', _count: { members: 1 } },
        },
      ]);

      await service.deleteSelf('user-1');

      expect(mockPrisma.organization.delete).toHaveBeenCalledWith({ where: { id: 'org-1' } });
      expect(licenseRelease.releaseInBackground).toHaveBeenCalledTimes(1);
    });

    it('gives the cascading delete more than the default 5 s transaction timeout', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([
        {
          organizationId: 'org-1',
          organization: { id: 'org-1', name: 'Solo', _count: { members: 1 } },
        },
      ]);

      await service.deleteSelf('user-1');

      expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Array), CASCADE_DELETE_TRANSACTION);
      expect(CASCADE_DELETE_TRANSACTION.timeout).toBeGreaterThan(5_000);
    });

    it('deletes the sign-in profiles of the person, and nobody else\'s', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([]);
      const address = mockUser.email;
      mockPrisma.oAuthUserProfile.findMany.mockResolvedValue([
        { id: 'own', externalId: 'user-1', email: address },
        { id: 'own-old-address', externalId: 'user-1', email: 'former@example.com' },
        { id: 'earlier-account', externalId: 'user-gone', email: address.toUpperCase() },
        { id: 'other-account-same-address', externalId: 'user-2', email: address },
        { id: 'pattern-match-only', externalId: 'user-gone-too', email: `x${address}` },
      ]);
      mockPrisma.user.findMany.mockResolvedValue([{ id: 'user-2' }]);

      await service.deleteSelf('user-1');

      expect(mockPrisma.oAuthUserProfile.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['own', 'own-old-address', 'earlier-account'] } },
      });
    });

    it('asks the licence site to forget the person in the same transaction, with or without an own workspace', async () => {
      const request = { key: 'account_erasure:1', value: 'sealed' };
      licenseRelease.accountErasureRequest.mockReturnValue(request);
      mockPrisma.organizationMember.findMany.mockResolvedValue([]);

      await service.deleteSelf('user-1');

      expect(mockPrisma.organization.delete).not.toHaveBeenCalled();
      expect(licenseRelease.accountErasureRequest).toHaveBeenCalledWith(mockUser.email);
      expect(mockPrisma.siteSettings.create).toHaveBeenCalledWith({ data: request });
      const [ops] = mockPrisma.$transaction.mock.calls[0];
      expect(ops).toHaveLength(5);
      expect(licenseRelease.releaseInBackground).toHaveBeenCalledTimes(1);
    });

    it('writes no request on a self-hosted install', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([]);
      await service.deleteSelf('user-1');
      expect(mockPrisma.siteSettings.create).not.toHaveBeenCalled();
    });

    it('deletes nothing while a workspace going with the account has a live subscription', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([
        {
          organizationId: 'org-1',
          organization: { id: 'org-1', name: 'Solo', _count: { members: 1 } },
        },
      ]);
      licenseRelease.assertNoLiveSubscription.mockRejectedValue(new Error('active subscription'));

      await expect(service.deleteSelf('user-1')).rejects.toThrow('active subscription');

      expect(licenseRelease.assertNoLiveSubscription).toHaveBeenCalledWith(['org-1']);
      expect(mockPrisma.organization.delete).not.toHaveBeenCalled();
      expect(mockPrisma.oAuthUserProfile.deleteMany).not.toHaveBeenCalled();
      expect(mockPrisma.siteSettings.create).not.toHaveBeenCalled();
      expect(mockPrisma.user.delete).not.toHaveBeenCalled();
    });
  });

  describe('findAllInvitations', () => {
    it('lists the invitations of the workspace without their token', async () => {
      mockPrisma.invitationToken = {
        findMany: jest.fn().mockResolvedValue([
          { id: 'inv1', email: 'a@example.com', token: 'sha256:abc', role: 'EDITOR', organizationId: 'org-1' },
        ]),
      };
      const rows = await service.findAllInvitations('org-1');
      expect(mockPrisma.invitationToken.findMany.mock.calls[0][0].where).toEqual({ usedAt: null, organizationId: 'org-1' });
      expect(rows).toEqual([{ id: 'inv1', email: 'a@example.com', role: 'EDITOR', organizationId: 'org-1' }]);
      expect(rows[0]).not.toHaveProperty('token');
    });
  });
});
