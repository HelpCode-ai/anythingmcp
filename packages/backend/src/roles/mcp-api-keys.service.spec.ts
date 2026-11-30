import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { McpApiKeysService } from './mcp-api-keys.service';
import { hashApiKey, isApiKeyPlaceholder } from '../common/crypto/api-key-hash.util';

process.env.ENCRYPTION_KEY ??= 'unit-test-encryption-key-0123456789abcdef';

describe('McpApiKeysService', () => {
  let service: McpApiKeysService;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      mcpApiKey: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        deleteMany: jest.fn(),
        update: jest.fn(),
      },
      organizationMember: {
        findUnique: jest.fn().mockResolvedValue({ deactivatedAt: null }),
      },
      mcpServerConfig: {
        findUnique: jest.fn().mockResolvedValue({ organizationId: 'org-1' }),
      },
    };
    service = new McpApiKeysService(mockPrisma);
  });

  describe('generate', () => {
    it('should create key with mcp_ prefix and 64 hex chars', async () => {
      mockPrisma.mcpApiKey.create.mockImplementation((args: any) => {
        return Promise.resolve({
          id: 'key-1',
          key: args.data.key,
          name: args.data.name,
          isActive: true, scope: 'MCP',
          mcpServerId: args.data.mcpServerId,
          createdAt: new Date(),
        });
      });

      const result = await service.generate('user-1', 'org-1', 'My Key');
      expect(result.key).toMatch(/^mcp_[0-9a-f]{64}$/);
      expect(result.name).toBe('My Key');
    });

    it('should pass mcpServerId as null when not provided', async () => {
      mockPrisma.mcpApiKey.create.mockImplementation((args: any) =>
        Promise.resolve({ id: 'key-1', key: args.data.key, mcpServerId: args.data.mcpServerId }),
      );

      const result = await service.generate('user-1', 'org-1', 'Key');
      expect(result.mcpServerId).toBeNull();
    });

    it('should pass mcpServerId when provided', async () => {
      mockPrisma.mcpApiKey.create.mockImplementation((args: any) =>
        Promise.resolve({ id: 'key-1', key: args.data.key, mcpServerId: args.data.mcpServerId }),
      );

      const result = await service.generate('user-1', 'org-1', 'Key', 'server-1');
      expect(result.mcpServerId).toBe('server-1');
      expect(mockPrisma.organizationMember.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId_organizationId: { userId: 'user-1', organizationId: 'org-1' } },
        }),
      );
    });

    it('refuses a server that does not exist, or whose organization the user is not an active member of', async () => {
      mockPrisma.mcpServerConfig.findUnique.mockResolvedValueOnce(null);
      await expect(service.generate('user-1', 'org-1', 'Key', 'missing')).rejects.toThrow('MCP server not found');

      mockPrisma.mcpServerConfig.findUnique.mockResolvedValueOnce({ organizationId: 'org-other' });
      mockPrisma.organizationMember.findUnique.mockResolvedValueOnce(null);
      await expect(service.generate('user-1', 'org-1', 'Key', 'foreign')).rejects.toThrow('MCP server not found');

      mockPrisma.organizationMember.findUnique.mockResolvedValueOnce({ deactivatedAt: new Date() });
      await expect(service.generate('user-1', 'org-1', 'Key', 'server-1')).rejects.toThrow('MCP server not found');

      expect(mockPrisma.mcpApiKey.create).not.toHaveBeenCalled();
    });
  });

  describe('listByUser', () => {
    it('should return keys for user ordered by createdAt desc', async () => {
      const keys = [{ id: 'k1', name: 'Key 1' }];
      mockPrisma.mcpApiKey.findMany.mockResolvedValue(keys);
      const result = await service.listByUser('user-1');
      expect(result).toBe(keys);
      expect(mockPrisma.mcpApiKey.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1', isSupport: false },
          orderBy: { createdAt: 'desc' },
        }),
      );
    });
  });

  describe('workspace filter', () => {
    it('limits list, revoke and delete to one workspace when given', async () => {
      mockPrisma.mcpApiKey.findMany.mockResolvedValue([]);
      mockPrisma.mcpApiKey.updateMany.mockResolvedValue({ count: 0 });
      mockPrisma.mcpApiKey.deleteMany.mockResolvedValue({ count: 0 });
      await service.listByUser('user-1', 'org-1');
      expect(mockPrisma.mcpApiKey.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1', isSupport: false, organizationId: 'org-1' } }),
      );
      await service.revoke('key-1', 'user-1', 'org-1');
      expect(mockPrisma.mcpApiKey.updateMany).toHaveBeenCalledWith({
        where: { id: 'key-1', userId: 'user-1', isSupport: false, organizationId: 'org-1' },
        data: { isActive: false },
      });
      await service.deleteKey('key-1', 'user-1', 'org-1');
      expect(mockPrisma.mcpApiKey.deleteMany).toHaveBeenCalledWith({
        where: { id: 'key-1', userId: 'user-1', isSupport: false, organizationId: 'org-1' },
      });
    });
  });

  describe('revoke', () => {
    it('should set isActive to false for matching id and userId', async () => {
      mockPrisma.mcpApiKey.updateMany.mockResolvedValue({ count: 1 });
      await service.revoke('key-1', 'user-1');
      expect(mockPrisma.mcpApiKey.updateMany).toHaveBeenCalledWith({
        where: { id: 'key-1', userId: 'user-1', isSupport: false },
        data: { isActive: false },
      });
    });
  });

  describe('deleteKey', () => {
    it('should delete key matching id and userId', async () => {
      mockPrisma.mcpApiKey.deleteMany.mockResolvedValue({ count: 1 });
      await service.deleteKey('key-1', 'user-1');
      expect(mockPrisma.mcpApiKey.deleteMany).toHaveBeenCalledWith({
        where: { id: 'key-1', userId: 'user-1', isSupport: false },
      });
    });
  });

  describe('resolveUserByKey', () => {
    it('should return user data with mcpServerId when key is active', async () => {
      const record = {
        id: 'key-1',
        isActive: true, scope: 'MCP',
        organizationId: 'org-1',
        mcpServerId: 'srv-1',
        name: 'My Key',
        user: { id: 'u1', email: 'a@b.com', role: 'USER', organizationId: 'org-1', mcpRoleId: 'r1' },
      };
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue(record);
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ deactivatedAt: null, role: 'EDITOR' });

      const result = await service.resolveUserByKey('mcp_abc');
      expect(result).toEqual({
        id: 'u1',
        email: 'a@b.com',
        role: 'EDITOR',
        organizationId: 'org-1',
        mcpRoleId: 'r1',
        mcpServerId: 'srv-1',
        apiKeyName: 'My Key',
      });
    });

    it('should return null when key is inactive', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({
        id: 'key-1',
        isActive: false,
        user: { id: 'u1' },
      });
      const result = await service.resolveUserByKey('mcp_abc');
      expect(result).toBeNull();
    });

    it('should return null when key not found', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue(null);
      const result = await service.resolveUserByKey('mcp_invalid');
      expect(result).toBeNull();
    });

    it('should not throw if lastUsedAt update fails', async () => {
      const record = {
        id: 'key-1',
        isActive: true, scope: 'MCP',
        mcpServerId: null,
        name: 'Key',
        user: { id: 'u1', email: 'a@b.com', role: 'USER', mcpRoleId: null },
      };
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue(record);
      mockPrisma.mcpApiKey.update.mockRejectedValue(new Error('DB error'));

      const result = await service.resolveUserByKey('mcp_abc');
      expect(result).toBeDefined();
      expect(result!.id).toBe('u1');
    });
  });

  describe('resolveUserByKey — membership guard', () => {
    const record = {
      id: 'k1', key: 'mcp_x', isActive: true, scope: 'MCP', userId: 'u1', organizationId: 'org-1', name: 'n', mcpServerId: null,
      user: { id: 'u1', email: 'a@x', role: 'VIEWER', organizationId: 'org-1', mcpRoleId: null },
    };

    it('resolves a key whose owner is an active member', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue(record);
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      expect(await service.resolveUserByKey('mcp_x')).toMatchObject({ id: 'u1' });
      expect(mockPrisma.organizationMember.findUnique).toHaveBeenCalledWith({
        where: { userId_organizationId: { userId: 'u1', organizationId: 'org-1' } },
        select: { deactivatedAt: true, role: true },
      });
    });

    // users.organization_id / users.role follow the workspace the owner last
    // switched to in the dashboard. A key keeps acting in ITS workspace, with
    // the owner's role there, whichever workspace is active.
    it('scopes the key to its own workspace and the role there, not the active one', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({
        ...record,
        organizationId: 'org-A',
        user: { id: 'u1', email: 'a@x', role: 'ADMIN', organizationId: 'org-B', mcpRoleId: null },
      });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ deactivatedAt: null, role: 'VIEWER' });
      const result = await service.resolveUserByKey('mcp_x');
      expect(result).toMatchObject({ id: 'u1', organizationId: 'org-A', role: 'VIEWER' });
      expect(mockPrisma.organizationMember.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId_organizationId: { userId: 'u1', organizationId: 'org-A' } } }),
      );
    });

    it('scopes a support key the same way', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({
        ...record,
        isSupport: true,
        organizationId: 'org-A',
        user: { id: 'u1', email: 'a@x', role: 'ADMIN', organizationId: 'org-B', mcpRoleId: null },
      });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ deactivatedAt: null, role: 'EDITOR' });
      expect(await service.resolveUserByKey('mcp_x')).toMatchObject({
        organizationId: 'org-A',
        role: 'EDITOR',
        supportKeyId: 'k1',
        apiKeyName: undefined,
      });
    });

    // Defence in depth: even a key row that escaped deactivation must not
    // authenticate a member who was deactivated in the key's organization.
    it('refuses a key whose owner is deactivated in that organization', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue(record);
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ deactivatedAt: new Date() });
      expect(await service.resolveUserByKey('mcp_x')).toBeNull();
    });

    it('refuses a key whose owner is no longer a member', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue(record);
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      expect(await service.resolveUserByKey('mcp_x')).toBeNull();
    });
  });

  describe('generate — workspace of a server key', () => {
    it("files a server's key under the server's workspace, not the active one", async () => {
      mockPrisma.mcpServerConfig.findUnique.mockResolvedValue({ organizationId: 'org-A' });
      mockPrisma.mcpApiKey.create.mockImplementation((args: any) => Promise.resolve({ id: 'k', key: args.data.key }));
      await service.generate('user-1', 'org-B', 'Key', 'srv-A');
      expect(mockPrisma.mcpApiKey.create.mock.calls[0][0].data).toMatchObject({ organizationId: 'org-A', mcpServerId: 'srv-A' });
    });

    it('keeps the given workspace for a key without a server', async () => {
      mockPrisma.mcpApiKey.create.mockImplementation((args: any) => Promise.resolve({ id: 'k', key: args.data.key }));
      await service.generate('user-1', 'org-B', 'Key');
      expect(mockPrisma.mcpApiKey.create.mock.calls[0][0].data).toMatchObject({ organizationId: 'org-B', mcpServerId: null });
    });
  });

  describe('hashing at rest', () => {
    it('stores the key hash and suffix with a new key', async () => {
      mockPrisma.mcpApiKey.create.mockImplementation((args: any) =>
        Promise.resolve({ id: 'key-1', key: args.data.key }),
      );
      const result = await service.generate('user-1', 'org-1', 'Key');
      const data = mockPrisma.mcpApiKey.create.mock.calls[0][0].data;
      expect(data.keyHash).toBe(hashApiKey(result.key));
      expect(data.keyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(data.keyHash).not.toContain(result.key.slice(4));
      expect(data.keySuffix).toBe(result.key.slice(-8));
    });

    it('stores a placeholder instead of the key and returns the key once', async () => {
      mockPrisma.mcpApiKey.create.mockImplementation((args: any) =>
        Promise.resolve({ id: 'key-1', name: args.data.name }),
      );
      const result = await service.generate('user-1', 'org-1', 'Key');
      const args = mockPrisma.mcpApiKey.create.mock.calls[0][0];
      expect(result.key).toMatch(/^mcp_[0-9a-f]{64}$/);
      expect(args.data.key).toMatch(/^hashed_[0-9a-f]{48}$/);
      expect(isApiKeyPlaceholder(args.data.key)).toBe(true);
      expect(args.data.key).not.toContain(result.key.slice(4));
      expect(args.select.key).toBeUndefined();
    });

    it('gives each new key its own placeholder', async () => {
      mockPrisma.mcpApiKey.create.mockResolvedValue({ id: 'k' });
      await service.generate('user-1', 'org-1', 'A');
      await service.generate('user-1', 'org-1', 'B');
      const [a, b] = mockPrisma.mcpApiKey.create.mock.calls.map((c: any[]) => c[0].data.key);
      expect(a).not.toBe(b);
    });

    it('lists keys with the stored suffix, not the key column', async () => {
      mockPrisma.mcpApiKey.findMany.mockResolvedValue([]);
      await service.listByUser('user-1');
      const select = mockPrisma.mcpApiKey.findMany.mock.calls[0][0].select;
      expect(select.key).toBeUndefined();
      expect(select.keySuffix).toBe(true);
    });

    it('never compares a placeholder against the plaintext column', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue(null);
      const placeholder = `hashed_${'a'.repeat(48)}`;
      await expect(service.resolveUserByKey(placeholder)).resolves.toBeNull();
      expect(mockPrisma.mcpApiKey.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { keyHash: hashApiKey(placeholder) } }),
      );
    });

    it('looks a key up by hash, falling back to the plaintext column', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue(null);
      await service.resolveUserByKey('mcp_abc');
      expect(mockPrisma.mcpApiKey.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { OR: [{ keyHash: hashApiKey('mcp_abc') }, { key: 'mcp_abc' }] },
        }),
      );
    });

    it('hashes a row found through the plaintext fallback', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({
        id: 'k1', isActive: true, scope: 'MCP', userId: 'u1', organizationId: 'org-1', keyHash: null,
        name: 'n', mcpServerId: null, user: { id: 'u1' },
      });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      await service.resolveUserByKey('mcp_abcdef0123456789');
      expect(mockPrisma.mcpApiKey.update).toHaveBeenCalledWith({
        where: { id: 'k1' },
        data: {
          lastUsedAt: expect.any(Date),
          keyHash: hashApiKey('mcp_abcdef0123456789'),
          keySuffix: '23456789',
        },
      });
    });

    it('only stamps lastUsedAt for a row that is already hashed', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({
        id: 'k1', isActive: true, scope: 'MCP', userId: 'u1', organizationId: 'org-1', keyHash: 'h',
        name: 'n', mcpServerId: null, user: { id: 'u1' },
      });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      await service.resolveUserByKey('mcp_abc');
      expect(mockPrisma.mcpApiKey.update).toHaveBeenCalledWith({
        where: { id: 'k1' },
        data: { lastUsedAt: expect.any(Date) },
      });
    });

    it('backfills unhashed rows in batches and only where still unhashed', async () => {
      mockPrisma.mcpApiKey.findMany
        .mockResolvedValueOnce([
          { id: 'a', key: 'mcp_aaaaaaaaaaaa' },
          { id: 'b', key: 'mcp_bbbbbbbbbbbb' },
        ])
        .mockResolvedValueOnce([{ id: 'c', key: 'mcp_cccccccccccc' }]);
      mockPrisma.mcpApiKey.updateMany.mockResolvedValue({ count: 1 });

      expect(await service.backfillKeyHashes(2)).toBe(3);
      expect(mockPrisma.mcpApiKey.findMany).toHaveBeenCalledTimes(2);
      expect(mockPrisma.mcpApiKey.findMany).toHaveBeenCalledWith({
        where: { keyHash: null },
        select: { id: true, key: true },
        take: 2,
      });
      expect(mockPrisma.mcpApiKey.updateMany).toHaveBeenCalledWith({
        where: { id: 'c', keyHash: null },
        data: { keyHash: hashApiKey('mcp_cccccccccccc'), keySuffix: 'cccccccc' },
      });
    });

    it('stops when a full batch changes nothing instead of looping', async () => {
      mockPrisma.mcpApiKey.findMany.mockResolvedValue([
        { id: 'a', key: 'mcp_aaaaaaaaaaaa' },
        { id: 'b', key: 'mcp_bbbbbbbbbbbb' },
      ]);
      mockPrisma.mcpApiKey.updateMany.mockResolvedValue({ count: 0 });
      expect(await service.backfillKeyHashes(2)).toBe(0);
      expect(mockPrisma.mcpApiKey.findMany).toHaveBeenCalledTimes(1);
    });

    it('does nothing when every row is hashed', async () => {
      mockPrisma.mcpApiKey.findMany.mockResolvedValue([]);
      expect(await service.backfillKeyHashes()).toBe(0);
      expect(mockPrisma.mcpApiKey.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('support keys and expiry', () => {
    const base = {
      id: 'k1', isActive: true, scope: 'MCP', userId: 'u1', organizationId: 'org-1', keyHash: 'h',
      name: 'support:matteo:2026-11-06T12:00Z', mcpServerId: 'srv-1',
      user: { id: 'u1', email: 'a@x', role: 'EDITOR', organizationId: 'org-1', mcpRoleId: null },
    };

    it('refuses an expired key', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({ ...base, isSupport: false, expiresAt: new Date(Date.now() - 1000) });
      expect(await service.resolveUserByKey('mcp_x')).toBeNull();
      expect(mockPrisma.mcpApiKey.update).not.toHaveBeenCalled();
    });

    it('accepts a key whose expiry is still ahead', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({ ...base, isSupport: true, expiresAt: new Date(Date.now() + 60_000) });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      expect(await service.resolveUserByKey('mcp_x')).toMatchObject({ id: 'u1' });
    });

    it('marks a support key and hides its name', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({ ...base, isSupport: true, expiresAt: new Date(Date.now() + 60_000) });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      const user = await service.resolveUserByKey('mcp_x');
      expect(user).toMatchObject({ id: 'u1', mcpServerId: 'srv-1', supportKeyId: 'k1' });
      expect(user!.apiKeyName).toBeUndefined();
    });

    it('does not mark a user key', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({ ...base, name: 'Claude Desktop', isSupport: false, expiresAt: null });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      const user = await service.resolveUserByKey('mcp_x');
      expect(user!.supportKeyId).toBeUndefined();
      expect(user!.apiKeyName).toBe('Claude Desktop');
    });

    it('never lists, revokes or deletes a support key on the user side', async () => {
      mockPrisma.mcpApiKey.findMany.mockResolvedValue([]);
      await service.listByUser('u1');
      expect(mockPrisma.mcpApiKey.findMany.mock.calls[0][0].where).toEqual({ userId: 'u1', isSupport: false });
      mockPrisma.mcpApiKey.updateMany.mockResolvedValue({ count: 0 });
      await service.revoke('k1', 'u1');
      expect(mockPrisma.mcpApiKey.updateMany).toHaveBeenCalledWith({ where: { id: 'k1', userId: 'u1', isSupport: false }, data: { isActive: false } });
      mockPrisma.mcpApiKey.deleteMany.mockResolvedValue({ count: 0 });
      await service.deleteKey('k1', 'u1');
      expect(mockPrisma.mcpApiKey.deleteMany).toHaveBeenCalledWith({ where: { id: 'k1', userId: 'u1', isSupport: false } });
    });
  });

  describe('resolveUserByKey — key scope', () => {
    const record = {
      id: 'k1', isActive: true, userId: 'u1', organizationId: 'org-1', keyHash: 'h', name: 'n', mcpServerId: null,
      user: { id: 'u1', email: 'a@x', role: 'EDITOR', organizationId: 'org-1', mcpRoleId: null },
    };

    it('accepts an MCP-scoped key on /mcp', async () => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({ ...record, scope: 'MCP' });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      expect(await service.resolveUserByKey('mcp_x')).toMatchObject({ id: 'u1', organizationId: 'org-1' });
    });

    it.each(['MANAGEMENT_READ', 'MANAGEMENT_ADMIN'])('refuses a %s key, as it would an unknown key', async (scope) => {
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({ ...record, scope });
      expect(await service.resolveUserByKey('mcp_x')).toBeNull();
      expect(mockPrisma.mcpApiKey.update).not.toHaveBeenCalled();
    });

    it('applies the same rule to support keys', async () => {
      const support = { ...record, isSupport: true, expiresAt: new Date(Date.now() + 60_000) };
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({ ...support, scope: 'MANAGEMENT_READ' });
      expect(await service.resolveUserByKey('mcp_x')).toBeNull();
      mockPrisma.mcpApiKey.findFirst.mockResolvedValue({ ...support, scope: 'MCP' });
      mockPrisma.mcpApiKey.update.mockResolvedValue({});
      expect(await service.resolveUserByKey('mcp_x')).toMatchObject({ supportKeyId: 'k1' });
    });
  });

  describe('generate — requested with an API key', () => {
    beforeEach(() => {
      mockPrisma.mcpApiKey.create.mockImplementation((args: any) => Promise.resolve({ id: 'k', key: args.data.key }));
    });

    it("refuses a server outside the key's workspace and creates nothing", async () => {
      mockPrisma.mcpServerConfig.findUnique.mockResolvedValue({ organizationId: 'org-B' });
      await expect(
        service.generate('user-1', 'org-A', 'Key', 'srv-B', 'MCP', { keyOrganizationId: 'org-A' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.mcpApiKey.create).not.toHaveBeenCalled();
    });

    it("creates a key for a server of the key's own workspace", async () => {
      mockPrisma.mcpServerConfig.findUnique.mockResolvedValue({ organizationId: 'org-A' });
      await service.generate('user-1', 'org-A', 'Key', 'srv-A', 'MCP', { keyOrganizationId: 'org-A' });
      expect(mockPrisma.mcpApiKey.create.mock.calls[0][0].data).toMatchObject({ organizationId: 'org-A', mcpServerId: 'srv-A' });
    });

    it('keeps answering 404 for a server of a workspace the owner is not in', async () => {
      mockPrisma.mcpServerConfig.findUnique.mockResolvedValue({ organizationId: 'org-B' });
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      await expect(
        service.generate('user-1', 'org-A', 'Key', 'srv-B', 'MCP', { keyOrganizationId: 'org-A' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
