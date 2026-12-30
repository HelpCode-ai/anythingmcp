import { ConflictException } from '@nestjs/common';
import { RolesService } from './roles.service';

describe('RolesService', () => {
  let service: RolesService;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      role: {
        count: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
        upsert: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        update: jest.fn(),
      },
      toolRoleAccess: {
        findMany: jest.fn().mockResolvedValue([]),
        // The "does this org use whitelists" probe. `null` keeps every
        // existing case on the legacy path (no role = unrestricted).
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        createMany: jest.fn(),
        updateMany: jest.fn(),
        deleteMany: jest.fn(),
        upsert: jest.fn(),
      },
      mcpTool: {
        count: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      connector: { findFirst: jest.fn().mockResolvedValue(null) },
      organizationMember: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      userRoleAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      // setUserRoles uses the callback form; run it against the same mock.
      $transaction: jest.fn((arg: any) =>
        typeof arg === 'function' ? arg(mockPrisma) : Promise.all(arg),
      ),
    };
    service = new RolesService(mockPrisma);
  });

  describe('findAll', () => {
    it('counts DISTINCT users per role, not assignment rows', async () => {
      // user_roles is unique on (user, role, SOURCE), so one person holding a
      // role both manually and through an IdP sync would otherwise count twice.
      mockPrisma.role.findMany.mockResolvedValue([
        { id: 'r1', name: 'Full Access', _count: { toolAccess: 5 } },
        { id: 'r2', name: 'Viewer', _count: { toolAccess: 1 } },
      ]);
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([
        { roleId: 'r1', userId: 'u1' },
        { roleId: 'r1', userId: 'u1' }, // same person, second source
        { roleId: 'r1', userId: 'u2' },
      ]);

      const result = await service.findAll();

      expect(result[0]._count.users).toBe(2);
      expect(result[0]._count.toolAccess).toBe(5);
      expect(result[1]._count.users).toBe(0);
    });
  });

  describe('findById', () => {
    it('should return role with tool access and user count', async () => {
      const role = { id: 'r1', name: 'Editor', toolAccess: [], _count: { users: 1 } };
      mockPrisma.role.findUnique.mockResolvedValue(role);
      const result = await service.findById('r1');
      expect(result).toBe(role);
      expect(mockPrisma.role.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'r1' } }),
      );
    });
  });

  describe('duplicate names', () => {
    const unique = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

    it('answers 409 when creating a role whose name exists', async () => {
      mockPrisma.role.create.mockRejectedValue(unique);
      await expect(service.create({ name: 'Sales', organizationId: 'org1' })).rejects.toThrow(
        ConflictException,
      );
    });

    it('answers 409 when renaming a role to an existing name', async () => {
      mockPrisma.role.updateMany.mockRejectedValue(unique);
      await expect(service.update('r1', 'org1', { name: 'Sales' })).rejects.toThrow(
        ConflictException,
      );
    });

    it('rethrows any other database error', async () => {
      mockPrisma.role.create.mockRejectedValue(new Error('connection lost'));
      await expect(service.create({ name: 'Sales', organizationId: 'org1' })).rejects.toThrow(
        'connection lost',
      );
    });
  });

  describe('create', () => {
    it('should create role with name and description', async () => {
      const created = { id: 'r2', name: 'Viewer', description: 'Read only' };
      mockPrisma.role.create.mockResolvedValue(created);
      const result = await service.create({ name: 'Viewer', description: 'Read only' });
      expect(result).toBe(created);
      expect(mockPrisma.role.create).toHaveBeenCalledWith({
        data: { name: 'Viewer', description: 'Read only' },
      });
    });
  });

  describe('update', () => {
    it('should update role fields scoped to organization', async () => {
      mockPrisma.role.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const updated = { id: 'r1', name: 'New Name' };
      mockPrisma.role.findUnique.mockResolvedValue(updated);
      const result = await service.update('r1', 'org-1', { name: 'New Name' });
      expect(result).toBe(updated);
      expect(mockPrisma.role.updateMany).toHaveBeenCalledWith({
        where: { id: 'r1', organizationId: 'org-1' },
        data: { name: 'New Name' },
      });
    });

    it('returns null when role does not belong to organization', async () => {
      mockPrisma.role.updateMany = jest.fn().mockResolvedValue({ count: 0 });
      const result = await service.update('r1', 'org-2', { name: 'X' });
      expect(result).toBeNull();
    });
  });

  describe('delete', () => {
    it('should unassign users then delete role when org matches', async () => {
      mockPrisma.role.findFirst.mockResolvedValue({ id: 'r1' });
      mockPrisma.user.updateMany.mockResolvedValue({ count: 2 });
      mockPrisma.role.delete.mockResolvedValue({});
      const ok = await service.delete('r1', 'org-1');
      expect(ok).toBe(true);
      expect(mockPrisma.role.findFirst).toHaveBeenCalledWith({
        where: { id: 'r1', organizationId: 'org-1' },
        select: { id: true },
      });
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: { mcpRoleId: 'r1' },
        data: { mcpRoleId: null },
      });
      expect(mockPrisma.role.delete).toHaveBeenCalledWith({ where: { id: 'r1' } });
    });

    it('returns false when role is not in the organization', async () => {
      mockPrisma.role.findFirst.mockResolvedValue(null);
      const ok = await service.delete('r1', 'org-2');
      expect(ok).toBe(false);
      expect(mockPrisma.role.delete).not.toHaveBeenCalled();
    });
  });

  describe('getToolAccess', () => {
    it('should return tool access for a role', async () => {
      const access = [{ roleId: 'r1', toolId: 't1', tool: { id: 't1', name: 'tool1' } }];
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue(access);
      const result = await service.getToolAccess('r1');
      expect(result).toBe(access);
    });
  });

  describe('setToolAccess', () => {
    beforeEach(() => {
      mockPrisma.role.findFirst.mockResolvedValue({ isSystem: false });
      mockPrisma.toolRoleAccess.createMany = jest.fn();
    });

    it('preserves retained rows and changes only removed/added grants in one transaction', async () => {
      mockPrisma.mcpTool = { count: jest.fn().mockResolvedValue(2) } as any;
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([
        { toolId: 't1', callsPerMinute: 5, callsPerHour: 30 },
        { toolId: 'removed' },
      ]);

      await service.setToolAccess('r1', ['t1', 't2'], 'org-1');

      expect(mockPrisma.mcpTool.count).toHaveBeenCalledWith({
        where: {
          id: { in: ['t1', 't2'] },
          connector: { organizationId: 'org-1' },
        },
      });
      expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
      expect(mockPrisma.toolRoleAccess.deleteMany).toHaveBeenCalledWith({
        where: { roleId: 'r1', role: { organizationId: 'org-1' }, toolId: { notIn: ['t1', 't2'] } },
      });
      expect(mockPrisma.toolRoleAccess.createMany).toHaveBeenCalledWith({
        data: [{ roleId: 'r1', toolId: 't2' }], skipDuplicates: true,
      });
      expect(mockPrisma.toolRoleAccess.create).not.toHaveBeenCalled();
    });

    it('deduplicates input and can remove every grant', async () => {
      mockPrisma.mcpTool.count.mockResolvedValue(1);
      await service.setToolAccess('r1', ['t1', 't1'], 'org-1');
      expect(mockPrisma.toolRoleAccess.createMany).toHaveBeenCalledWith({
        data: [{ roleId: 'r1', toolId: 't1' }], skipDuplicates: true,
      });
      mockPrisma.toolRoleAccess.createMany.mockClear();
      await service.setToolAccess('r1', [], 'org-1');
      expect(mockPrisma.toolRoleAccess.deleteMany).toHaveBeenLastCalledWith({
        where: { roleId: 'r1', role: { organizationId: 'org-1' }, toolId: { notIn: [] } },
      });
      expect(mockPrisma.toolRoleAccess.createMany).not.toHaveBeenCalled();
    });

    it('rejects a role owned by another organization before writing', async () => {
      mockPrisma.role.findFirst.mockResolvedValue(null);
      await expect(service.setToolAccess('other-role', [], 'org-1')).rejects.toThrow('Role not found');
      expect(mockPrisma.toolRoleAccess.deleteMany).not.toHaveBeenCalled();
    });

    it('rejects when toolIds contain ids from another organization', async () => {
      mockPrisma.mcpTool = { count: jest.fn().mockResolvedValue(1) } as any;
      await expect(
        service.setToolAccess('r1', ['t1', 't2'], 'org-1'),
      ).rejects.toThrow('not in this organization');
    });
  });

  describe('addToolAccess', () => {
    it('should upsert tool access with compound key', async () => {
      const access = { roleId: 'r1', toolId: 't1' };
      mockPrisma.toolRoleAccess.upsert.mockResolvedValue(access);
      const result = await service.addToolAccess('r1', 't1');
      expect(result).toBe(access);
      expect(mockPrisma.toolRoleAccess.upsert).toHaveBeenCalledWith({
        where: { roleId_toolId: { roleId: 'r1', toolId: 't1' } },
        create: { roleId: 'r1', toolId: 't1' },
        update: {},
      });
    });
  });

  describe('removeToolAccess', () => {
    it('should delete matching tool access', async () => {
      mockPrisma.toolRoleAccess.deleteMany.mockResolvedValue({ count: 1 });
      await service.removeToolAccess('r1', 't1');
      expect(mockPrisma.toolRoleAccess.deleteMany).toHaveBeenCalledWith({
        where: { roleId: 'r1', toolId: 't1' },
      });
    });
  });

  describe('getAllowedToolIds', () => {
    it('returns null (unrestricted) for an ADMIN of the organization', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', organizationId: 'org-1' });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'ADMIN', deactivatedAt: null });
      expect(await service.getAllowedToolIds('user-1')).toBeNull();
    });

    // The old `users.role` fallback is exactly what a deactivated user is left
    // with once their active org is cleared — and it read ADMIN as everything.
    it('returns [] for an identified principal with no organization', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', organizationId: null });
      expect(await service.getAllowedToolIds('user-1')).toEqual([]);
      expect(mockPrisma.organizationMember.findUnique).not.toHaveBeenCalled();
    });

    it('returns [] for a DEACTIVATED membership, even an admin one', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', organizationId: 'org-1' });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'ADMIN', deactivatedAt: new Date() });
      expect(await service.getAllowedToolIds('user-1', 'org-1')).toEqual([]);
    });

    it('returns the UNION of every assigned role, deduplicated', async () => {
      // The core new behaviour: being in more groups can only widen access.
      mockPrisma.user.findUnique.mockResolvedValue({
        role: 'EDITOR',
        organizationId: 'org-1',
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'EDITOR', deactivatedAt: null });
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([
        { roleId: 'sales' },
        { roleId: 'support' },
        { roleId: 'sales' }, // duplicate source rows collapse
      ]);
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([
        { toolId: 't1' },
        { toolId: 't2' },
        { toolId: 't1' }, // overlapping whitelists collapse
      ]);

      const result = await service.getAllowedToolIds('user-1', 'org-1');

      expect(mockPrisma.toolRoleAccess.findMany).toHaveBeenCalledWith({
        where: { roleId: { in: ['sales', 'support'] } },
        select: { toolId: true },
      });
      expect(result).toEqual(['t1', 't2']);
    });

    it('a role granting nothing does not shrink the union', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        role: 'EDITOR',
        organizationId: 'org-1',
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'EDITOR', deactivatedAt: null });
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([
        { roleId: 'empty' },
        { roleId: 'sales' },
      ]);
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([{ toolId: 't1' }]);

      expect(await service.getAllowedToolIds('user-1', 'org-1')).toEqual(['t1']);
    });

    it('applies grants with no organization in every org', async () => {
      // That is how a grant of an isSystem role behaves.
      mockPrisma.user.findUnique.mockResolvedValue({
        role: 'EDITOR',
        organizationId: 'org-1',
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'EDITOR', deactivatedAt: null });
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([{ roleId: 'sys' }]);
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([{ toolId: 't9' }]);

      await service.getAllowedToolIds('user-1', 'org-1');

      expect(mockPrisma.userRoleAssignment.findMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-1',
          OR: [{ organizationId: 'org-1' }, { organizationId: null }],
        },
        select: { roleId: true },
      });
    });


    it('reads the role from the membership of the org being acted on, not the cache', async () => {
      // V3 regression guard. `users.role` is the cache of the ACTIVE org's
      // role. In cloud every self-registered user is ADMIN of their own
      // workspace, so reading the cache handed them the ADMIN bypass — and
      // therefore EVERY tool — inside any other org they could reach.
      mockPrisma.user.findUnique.mockResolvedValue({
        role: 'ADMIN', // cached: ADMIN of their personal workspace
        organizationId: 'org-personal',
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        role: 'VIEWER', // authoritative: only a VIEWER in the corporate org
      });
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([
        { roleId: 'restricted-role' },
      ]);
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([{ toolId: 't1' }]);

      const result = await service.getAllowedToolIds('user-1', 'org-corporate');

      expect(mockPrisma.organizationMember.findUnique).toHaveBeenCalledWith({
        where: {
          userId_organizationId: {
            userId: 'user-1',
            organizationId: 'org-corporate',
          },
        },
        select: { role: true, deactivatedAt: true },
      });
      // Restricted to the role's whitelist — NOT null/unrestricted.
      expect(result).toEqual(['t1']);
    });

    it('grants the ADMIN bypass only to an ADMIN of that same org', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        role: 'VIEWER',
        organizationId: 'org-a',
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        role: 'ADMIN',
      });

      expect(await service.getAllowedToolIds('user-1', 'org-a')).toBeNull();
    });

    it('fails closed when the user is not a member of the org', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        role: 'ADMIN',
        organizationId: 'org-personal',
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);

      // Not null (unrestricted) and not the ADMIN bypass — no tools at all.
      expect(await service.getAllowedToolIds('user-1', 'org-other')).toEqual([]);
    });

    it('fails closed when no org can be resolved (the cache fallback is gone)', async () => {
      // Previously the `users.role` cache decided here, and ADMIN meant
      // everything. A deactivated user whose active org was cleared lands
      // exactly in this state, so it must yield nothing.
      mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', organizationId: null });
      expect(await service.getAllowedToolIds('user-1')).toEqual([]);
      expect(mockPrisma.organizationMember.findUnique).not.toHaveBeenCalled();
    });

    it('never falls back to an email lookup', async () => {
      // SECURITY regression guard. The old implementation retried
      // `findUnique({ where: { email: userId } })` when the id lookup missed,
      // which made a mutable, IdP-supplied email a key for TOOL authorization:
      // a token bearing a victim's address inherited the victim's grants.
      // An email-shaped principal must now simply fail closed.
      mockPrisma.user.findUnique.mockResolvedValue(null);

      const result = await service.getAllowedToolIds('victim@example.com');

      expect(result).toEqual([]);
      expect(mockPrisma.user.findUnique).toHaveBeenCalledTimes(1);
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'victim@example.com' },
        select: { role: true, organizationId: true },
      });
    });

    it('should return empty array when user not found', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      const result = await service.getAllowedToolIds('ghost');
      expect(result).toEqual([]);
    });

    describe('a member with no role', () => {
      // The fail-open fix. A user nobody has granted anything used to receive
      // EVERY tool, because `null` is also what an ADMIN gets. Now the org
      // decides: whitelists in use → nothing; no whitelists → legacy null.
      const memberWithNoRole = () => {
        mockPrisma.user.findUnique.mockResolvedValue({ role: 'VIEWER', organizationId: 'org-1' });
        mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'VIEWER', deactivatedAt: null });
        mockPrisma.userRoleAssignment.findMany.mockResolvedValue([]);
      };

      it('is denied every tool when the organization uses tool whitelists', async () => {
        memberWithNoRole();
        mockPrisma.toolRoleAccess.findFirst.mockResolvedValue({ id: 'tra-1' });

        expect(await service.getAllowedToolIds('user-1', 'org-1')).toEqual([]);
        expect(mockPrisma.toolRoleAccess.findMany).not.toHaveBeenCalled();
      });

      it('stays unrestricted when the organization has no tool whitelist at all', async () => {
        memberWithNoRole();
        mockPrisma.toolRoleAccess.findFirst.mockResolvedValue(null);

        expect(await service.getAllowedToolIds('user-1', 'org-1')).toBeNull();
      });

      it('probes only whitelists on roles OWNED by that organization', async () => {
        // Never widened to `isSystem` roles: one whitelist row on a global role
        // would flip every organization on the instance to fail-closed at once.
        memberWithNoRole();
        mockPrisma.toolRoleAccess.findFirst.mockResolvedValue(null);

        await service.getAllowedToolIds('user-1', 'org-1');

        expect(mockPrisma.toolRoleAccess.findFirst).toHaveBeenCalledTimes(1);
        expect(mockPrisma.toolRoleAccess.findFirst).toHaveBeenCalledWith({
          where: {
            role: { organizationId: 'org-1' },
            // Granting only the usage report must not take every other tool
            // from the members without a role (#2249).
            tool: { connector: { NOT: { type: 'WEBHOOK', baseUrl: 'usage-analytics:' } } },
          },
          select: { id: true },
        });
      });

      it('is not limited by a Usage Analytics connector: the engine and the listing keep its tools away', async () => {
        memberWithNoRole();
        mockPrisma.toolRoleAccess.findFirst.mockResolvedValue(null);

        expect(await service.getAllowedToolIds('user-1', 'org-1')).toBeNull();
        expect(await service.isWorkspaceAdmin('user-1', 'org-1')).toBe(false);
      });

      it.each([
        [{ role: 'ADMIN', deactivatedAt: null }, true],
        [{ role: 'ADMIN', deactivatedAt: new Date() }, false],
        [{ role: 'EDITOR', deactivatedAt: null }, false],
        [null, false],
      ])('isWorkspaceAdmin reads the membership %j', async (membership, expected) => {
        mockPrisma.organizationMember.findUnique.mockResolvedValue(membership);
        expect(await service.isWorkspaceAdmin('user-1', 'org-1')).toBe(expected);
        expect(mockPrisma.organizationMember.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({ where: { userId_organizationId: { userId: 'user-1', organizationId: 'org-1' } } }),
        );
      });

      it('does not probe when the user holds a role', async () => {
        mockPrisma.user.findUnique.mockResolvedValue({ role: 'VIEWER', organizationId: 'org-1' });
        mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'VIEWER', deactivatedAt: null });
        mockPrisma.userRoleAssignment.findMany.mockResolvedValue([{ roleId: 'r1' }]);
        mockPrisma.toolRoleAccess.findMany.mockResolvedValue([{ toolId: 't1' }]);

        expect(await service.getAllowedToolIds('user-1', 'org-1')).toEqual(['t1']);
        expect(mockPrisma.toolRoleAccess.findFirst).not.toHaveBeenCalled();
      });

      it('does not probe for an ADMIN of the organization', async () => {
        mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', organizationId: 'org-1' });
        mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'ADMIN', deactivatedAt: null });

        expect(await service.getAllowedToolIds('user-1', 'org-1')).toBeNull();
        expect(mockPrisma.toolRoleAccess.findFirst).not.toHaveBeenCalled();
      });

      it('does not probe when the caller already failed closed', async () => {
        mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', organizationId: 'org-personal' });
        mockPrisma.organizationMember.findUnique.mockResolvedValue(null);

        expect(await service.getAllowedToolIds('user-1', 'org-other')).toEqual([]);
        expect(mockPrisma.toolRoleAccess.findFirst).not.toHaveBeenCalled();
      });
    });
  });

  describe('setUserRoles', () => {
    const memberOf = (org = 'org-1') =>
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ userId: 'user-1' });

    it('replaces the manual grants and leaves IdP-derived ones alone', async () => {
      // An admin editing roles by hand must never silently undo what a group
      // mapping granted — and vice versa. Hence the source-scoped delete.
      memberOf();
      mockPrisma.role.count.mockResolvedValue(2);

      const result = await service.setUserRoles('user-1', ['r1', 'r2'], 'org-1');

      expect(mockPrisma.userRoleAssignment.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', organizationId: 'org-1', source: 'manual' },
      });
      expect(mockPrisma.userRoleAssignment.createMany).toHaveBeenCalledWith({
        data: [
          { userId: 'user-1', roleId: 'r1', organizationId: 'org-1', source: 'manual' },
          { userId: 'user-1', roleId: 'r2', organizationId: 'org-1', source: 'manual' },
        ],
        skipDuplicates: true,
      });
      expect(result).toEqual({ userId: 'user-1', roleIds: ['r1', 'r2'] });
    });

    it('deduplicates the requested ids', async () => {
      memberOf();
      mockPrisma.role.count.mockResolvedValue(1);

      const result = await service.setUserRoles('user-1', ['r1', 'r1'], 'org-1');

      expect(result).toEqual({ userId: 'user-1', roleIds: ['r1'] });
      expect(mockPrisma.role.count).toHaveBeenCalledWith({
        where: { id: { in: ['r1'] }, OR: [{ organizationId: 'org-1' }, { isSystem: true }] },
      });
    });

    it('clears the manual grants on an empty array without touching roles', async () => {
      memberOf();

      const result = await service.setUserRoles('user-1', [], 'org-1');

      expect(mockPrisma.role.count).not.toHaveBeenCalled();
      expect(mockPrisma.userRoleAssignment.createMany).not.toHaveBeenCalled();
      expect(result).toEqual({ userId: 'user-1', roleIds: [] });
    });

    it('keeps the deprecated scalar in step for rollback safety', async () => {
      memberOf();
      mockPrisma.role.count.mockResolvedValue(2);

      await service.setUserRoles('user-1', ['r1', 'r2'], 'org-1');

      // Lossy by definition — one of N — but a rollback to the previous
      // release must still see a sensible value.
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { mcpRoleId: 'r1' },
      });
    });

    it('checks membership, not the cached active org', async () => {
      // users.organizationId is only the ACTIVE org, so using it would make a
      // multi-org user editable or not depending on what they are looking at.
      memberOf();
      mockPrisma.role.count.mockResolvedValue(1);

      await service.setUserRoles('user-1', ['r1'], 'org-1');

      expect(mockPrisma.organizationMember.findUnique).toHaveBeenCalledWith({
        where: { userId_organizationId: { userId: 'user-1', organizationId: 'org-1' } },
        select: { userId: true },
      });
      expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
    });

    it('returns null when the user is not a member of the org', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);

      expect(await service.setUserRoles('user-1', ['r1'], 'org-2')).toBeNull();
      expect(mockPrisma.userRoleAssignment.deleteMany).not.toHaveBeenCalled();
    });

    it('returns null when any role is not visible to the org', async () => {
      memberOf();
      mockPrisma.role.count.mockResolvedValue(1); // asked for 2, only 1 valid

      expect(await service.setUserRoles('user-1', ['r1', 'foreign'], 'org-1')).toBeNull();
      expect(mockPrisma.userRoleAssignment.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('assignRoleToUser (deprecated adapter)', () => {
    it('delegates a single role to setUserRoles', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ userId: 'user-1' });
      mockPrisma.role.count.mockResolvedValue(1);

      const result = await service.assignRoleToUser('user-1', 'r1', 'org-1');

      expect(result).toEqual({ userId: 'user-1', roleIds: ['r1'] });
    });

    it('maps a null roleId to an empty set', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ userId: 'user-1' });

      const result = await service.assignRoleToUser('user-1', null, 'org-1');

      expect(result).toEqual({ userId: 'user-1', roleIds: [] });
      expect(mockPrisma.role.count).not.toHaveBeenCalled();
    });

    it('returns null when the user is not in the org', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      expect(await service.assignRoleToUser('user-1', 'r1', 'org-2')).toBeNull();
    });
  });

  describe('empty-role safety', () => {
    it('warns when a user is given a role that grants no tools', async () => {
      // An empty whitelist denies EVERYTHING rather than allowing everything,
      // which reads backwards — so it must not happen silently.
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ userId: 'user-1' });
      mockPrisma.role.count.mockResolvedValue(2);
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([{ roleId: 'has-tools' }]);

      await service.setUserRoles('user-1', ['has-tools', 'empty'], 'org-1');

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('empty'));
      warn.mockRestore();
    });

    it('stays quiet when every assigned role grants something', async () => {
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ userId: 'user-1' });
      mockPrisma.role.count.mockResolvedValue(1);
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([{ roleId: 'r1' }]);

      await service.setUserRoles('user-1', ['r1'], 'org-1');

      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe('setToolAccess on system roles', () => {
    it('refuses, matching updateRole and deleteRole', async () => {
      // System roles are global and visible to every org; without this any org
      // admin could rewrite a whitelist every other organization shares.
      mockPrisma.role.findFirst.mockResolvedValue({ isSystem: true });

      await expect(service.setToolAccess('sys', ['t1'], 'org-1')).rejects.toThrow(
        'system role',
      );
    });
  });

  describe('getUserRoles', () => {
    it('returns null for a user outside the organization', async () => {
      // Grants with no organization apply everywhere; without the membership
      // check an admin could read them for anyone on the instance.
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      expect(await service.getUserRoles('u1', 'org-1')).toBeNull();
      expect(mockPrisma.userRoleAssignment.findMany).not.toHaveBeenCalled();
    });

    it('lists the org and workspace-independent grants of a member', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ userId: 'u1' });
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([{ roleId: 'r1', source: 'manual', role: { id: 'r1', name: 'Sales' } }]);
      expect(await service.getUserRoles('u1', 'org-1')).toHaveLength(1);
      expect(mockPrisma.userRoleAssignment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'u1', OR: [{ organizationId: 'org-1' }, { organizationId: null }] },
        }),
      );
    });
  });

  describe('getMemberAssignments', () => {
    const member = (id: string, role: string, deactivatedAt: Date | null = null) => ({
      role,
      deactivatedAt,
      user: { id, email: `${id}@example.com`, name: null },
    });

    it('returns every assignment of a member, not just one', async () => {
      // The bug this guards: the roles page showed the deprecated single
      // `users.mcpRoleId`, so an IdP-synced role widening access was invisible.
      mockPrisma.organizationMember.findMany.mockResolvedValue([member('u1', 'VIEWER')]);
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([
        { userId: 'u1', roleId: 'r1', source: 'manual', organizationId: 'org-1', role: { name: 'Support' } },
        { userId: 'u1', roleId: 'r2', source: 'entra', organizationId: 'org-1', role: { name: 'Finance' } },
        { userId: 'u1', roleId: 'sys', source: 'manual', organizationId: null, role: { name: 'Global' } },
      ]);
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([
        { roleId: 'r1', tool: { connector: { id: 'c1', name: 'Helpdesk' } } },
        { roleId: 'r2', tool: { connector: { id: 'c2', name: 'ERP' } } },
        { roleId: 'r2', tool: { connector: { id: 'c3', name: 'CRM' } } },
        // Same connector through a second role and a second tool: counted once.
        { roleId: 'r1', tool: { connector: { id: 'c3', name: 'CRM' } } },
      ]);

      const [row] = await service.getMemberAssignments('org-1');

      expect(row.roles).toEqual([
        { roleId: 'r1', roleName: 'Support', source: 'manual', global: false },
        { roleId: 'r2', roleName: 'Finance', source: 'entra', global: false },
        { roleId: 'sys', roleName: 'Global', source: 'manual', global: true },
      ]);
      expect(row.connectors).toEqual([
        { id: 'c3', name: 'CRM' },
        { id: 'c2', name: 'ERP' },
        { id: 'c1', name: 'Helpdesk' },
      ]);
      expect(row.active).toBe(true);
    });

    it('keeps every query inside the organization', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([member('u1', 'EDITOR'), member('u2', 'VIEWER')]);
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([
        { userId: 'u1', roleId: 'r1', source: 'manual', organizationId: 'org-1', role: { name: 'Support' } },
      ]);

      await service.getMemberAssignments('org-1');

      expect(mockPrisma.organizationMember.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: 'org-1' } }),
      );
      expect(mockPrisma.userRoleAssignment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: { in: ['u1', 'u2'] }, OR: [{ organizationId: 'org-1' }, { organizationId: null }] },
        }),
      );
      expect(mockPrisma.toolRoleAccess.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { roleId: { in: ['r1'] }, tool: { connector: { organizationId: 'org-1' } } },
        }),
      );
    });

    it('reports admins as not limited by roles, even when they hold some', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([member('a1', 'ADMIN')]);
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([
        { userId: 'a1', roleId: 'r1', source: 'entra', organizationId: 'org-1', role: { name: 'Support' } },
      ]);

      const [row] = await service.getMemberAssignments('org-1');

      expect(row.connectors).toBeNull();
      expect(row.roles).toHaveLength(1);
    });

    it('a member with no role is unrestricted while the org has no whitelist', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([member('u1', 'EDITOR'), member('u2', 'VIEWER')]);
      mockPrisma.toolRoleAccess.findFirst.mockResolvedValue(null);

      const rows = await service.getMemberAssignments('org-1');

      expect(rows.map((r) => r.connectors)).toEqual([null, null]);
      expect(mockPrisma.toolRoleAccess.findMany).not.toHaveBeenCalled();
      // The probe runs once for the whole list, not per member.
      expect(mockPrisma.toolRoleAccess.findFirst).toHaveBeenCalledTimes(1);
    });

    it('a member with no role reaches nothing once the org uses whitelists', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([member('u1', 'EDITOR')]);
      mockPrisma.toolRoleAccess.findFirst.mockResolvedValue({ id: 'g1' });

      const [row] = await service.getMemberAssignments('org-1');

      expect(row.connectors).toEqual([]);
      expect(row.roles).toEqual([]);
    });

    it('a role with an empty whitelist reaches no connector', async () => {
      mockPrisma.organizationMember.findMany.mockResolvedValue([member('u1', 'VIEWER', new Date())]);
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([
        { userId: 'u1', roleId: 'empty', source: 'manual', organizationId: 'org-1', role: { name: 'Empty' } },
      ]);
      mockPrisma.toolRoleAccess.findMany.mockResolvedValue([]);

      const [row] = await service.getMemberAssignments('org-1');

      expect(row.connectors).toEqual([]);
      expect(row.active).toBe(false);
    });

    it('returns [] for an organization without members', async () => {
      expect(await service.getMemberAssignments('org-1')).toEqual([]);
      expect(mockPrisma.userRoleAssignment.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getCapabilities', () => {
    it('returns {} for a non-member', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      expect(await service.getCapabilities('u1', 'org1')).toEqual({});
    });

    it('returns {} for a deactivated member', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'EDITOR', deactivatedAt: new Date() });
      expect(await service.getCapabilities('u1', 'org1')).toEqual({});
    });

    it('grants every capability to an org ADMIN', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'ADMIN', deactivatedAt: null });
      expect(await service.getCapabilities('u1', 'org1')).toEqual({ inlineCode: true });
    });

    it('unions capabilities of the assigned roles, only true wins', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'EDITOR', deactivatedAt: null });
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([{ roleId: 'r1' }, { roleId: 'r2' }]);
      mockPrisma.role.findMany.mockResolvedValue([
        { capabilities: { inlineCode: true, other: false } },
        { capabilities: null },
      ]);
      expect(await service.getCapabilities('u1', 'org1')).toEqual({ inlineCode: true });
    });

    it('returns {} for a member with no assigned roles', async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'EDITOR', deactivatedAt: null });
      mockPrisma.userRoleAssignment.findMany.mockResolvedValue([]);
      expect(await service.getCapabilities('u1', 'org1')).toEqual({});
    });

    it('returns {} without an organization', async () => {
      expect(await service.getCapabilities('u1', undefined)).toEqual({});
    });
  });
});
