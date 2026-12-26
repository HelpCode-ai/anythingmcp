import { runsBackgroundJobs } from '../common/process-role';
import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PrismaService } from '../common/prisma.service';
import {
  API_KEY_PREFIX,
  apiKeyLookupWhere,
  apiKeyPlaceholder,
  apiKeySuffix,
  hashApiKey,
} from '../common/crypto/api-key-hash.util';
import { isKeyExpired } from './support-keys';
import type { McpApiKeyScope } from '../generated/prisma/client';

@Injectable()
export class McpApiKeysService implements OnApplicationBootstrap {
  private readonly logger = new Logger(McpApiKeysService.name);

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() {
    if (!runsBackgroundJobs()) return;
    // Fire-and-forget so a slow table never blocks boot. Idempotent, so two
    // containers running it during a blue/green release do no harm.
    void this.backfillKeyHashes().catch((err) =>
      this.logger.error(`API key hash backfill failed: ${err?.message ?? err}`),
    );
  }

  /**
   * Hash the keys created before `key_hash` existed. Returns how many rows
   * were updated. Never logs a key.
   */
  async backfillKeyHashes(batchSize = 500): Promise<number> {
    let updated = 0;
    for (;;) {
      const rows = await this.prisma.mcpApiKey.findMany({
        where: { keyHash: null },
        select: { id: true, key: true },
        take: batchSize,
      });
      if (rows.length === 0) break;
      let progressed = 0;
      for (const row of rows) {
        const res = await this.prisma.mcpApiKey.updateMany({
          where: { id: row.id, keyHash: null },
          data: { keyHash: hashApiKey(row.key), keySuffix: apiKeySuffix(row.key) },
        });
        progressed += res.count;
      }
      updated += progressed;
      // A short batch is the last one; a batch that changed nothing would be
      // read again forever (e.g. writes refused), so stop there too.
      if (rows.length < batchSize || progressed === 0) break;
    }
    if (updated > 0) this.logger.log(`Hashed ${updated} API key(s) created before key_hash existed`);
    return updated;
  }

  /**
   * Generate a new MCP API key for a user.
   * Key format: mcp_<64 hex chars> (32 random bytes, 256 bits).
   */
  async generate(
    userId: string,
    organizationId: string,
    name: string,
    mcpServerId?: string,
    scope: McpApiKeyScope = 'MCP',
    options: { keyOrganizationId?: string } = {},
  ) {
    // A key for a server is limited to that server, so the server must be one
    // the user can reach: an existing server of an organization they are an
    // active member of. Same answer whether it does not exist or is not
    // theirs. A key without a server (API only) is not affected.
    if (mcpServerId) {
      const server = await this.prisma.mcpServerConfig.findUnique({
        where: { id: mcpServerId },
        select: { organizationId: true },
      });
      const membership = server
        ? await this.prisma.organizationMember.findUnique({
            where: { userId_organizationId: { userId, organizationId: server.organizationId } },
            select: { deactivatedAt: true },
          })
        : null;
      if (!membership || membership.deactivatedAt) {
        throw new NotFoundException('MCP server not found');
      }
      // Requested with an API key: the key acts in one workspace, so it may
      // only create keys for servers of that workspace.
      if (options.keyOrganizationId && server!.organizationId !== options.keyOrganizationId) {
        throw new ForbiddenException(
          "This API key can only create keys for MCP servers of its own workspace",
        );
      }
      // A server's key belongs to the server's workspace (resolveUserByKey
      // scopes a key to its organization), whichever workspace the owner
      // happened to be in when creating it.
      organizationId = server!.organizationId;
    }

    const key = `${API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;

    const row = await this.prisma.mcpApiKey.create({
      data: {
        userId,
        organizationId,
        // The legacy column gets a non-secret placeholder, never the key:
        // lookups match the hash.
        key: apiKeyPlaceholder(),
        keyHash: hashApiKey(key),
        keySuffix: apiKeySuffix(key),
        name,
        mcpServerId: mcpServerId || null,
        scope,
      },
      select: { id: true, name: true, isActive: true, mcpServerId: true, scope: true, createdAt: true },
    });
    // The clear key exists only in this response.
    return { ...row, key };
  }

  /**
   * For member visibility: each of `serverIds` that exists, with its workspace,
   * its owner and the caller's role in that workspace (null when the caller is
   * not an active member there).
   */
  async serverFacts(
    userId: string,
    serverIds: string[],
  ): Promise<Array<{ id: string; organizationId: string; ownerId: string; role: string | null }>> {
    const ids = [...new Set(serverIds.filter(Boolean))];
    if (ids.length === 0) return [];
    const servers = await this.prisma.mcpServerConfig.findMany({
      where: { id: { in: ids } },
      select: { id: true, organizationId: true, userId: true },
    });
    if (servers.length === 0) return [];
    const memberships = await this.prisma.organizationMember.findMany({
      where: { userId, organizationId: { in: [...new Set(servers.map((s) => s.organizationId))] }, deactivatedAt: null },
      select: { organizationId: true, role: true },
    });
    const roleIn = new Map(memberships.map((m) => [m.organizationId, m.role as string]));
    return servers.map((s) => ({
      id: s.id,
      organizationId: s.organizationId,
      ownerId: s.userId,
      role: roleIn.get(s.organizationId) ?? null,
    }));
  }

  /**
   * The user's own keys. `organizationId` limits the list to keys of that
   * workspace (a request made with a management API key sees only its own
   * workspace's keys).
   */
  async listByUser(userId: string, organizationId?: string) {
    return this.prisma.mcpApiKey.findMany({
      // Support keys are an operator's, not the user's (see support-keys.ts).
      where: { userId, isSupport: false, ...(organizationId ? { organizationId } : {}) },
      select: {
        id: true,
        name: true,
        isActive: true,
        lastUsedAt: true,
        createdAt: true,
        keySuffix: true,
        scope: true,
        mcpServerId: true,
        mcpServer: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Deactivate one of the user's keys; `organizationId` as in listByUser. */
  async revoke(id: string, userId: string, organizationId?: string) {
    return this.prisma.mcpApiKey.updateMany({
      where: { id, userId, isSupport: false, ...(organizationId ? { organizationId } : {}) },
      data: { isActive: false },
    });
  }

  /** Delete one of the user's keys; `organizationId` as in listByUser. */
  async deleteKey(id: string, userId: string, organizationId?: string) {
    return this.prisma.mcpApiKey.deleteMany({
      // A support key row is the audit record: never deleted from here.
      where: { id, userId, isSupport: false, ...(organizationId ? { organizationId } : {}) },
    });
  }

  /**
   * Resolve a user from an MCP API key.
   * Returns the user with their role info, or null if key is invalid/inactive.
   */
  async resolveUserByKey(apiKey: string) {
    const record = await this.prisma.mcpApiKey.findFirst({
      where: apiKeyLookupWhere(apiKey),
      include: {
        user: {
          select: {
            id: true,
            email: true,
            role: true,
            organizationId: true,
            mcpRoleId: true,
          },
        },
      },
    });

    if (!record || !record.isActive || isKeyExpired(record.expiresAt)) return null;
    // Only MCP-scoped keys call tools. MANAGEMENT_READ / MANAGEMENT_ADMIN keys
    // are for the management API (JwtOrManagementKeyGuard); every caller of
    // this method serves /mcp. Support keys carry a scope too and follow the
    // same rule. Same answer as an unknown key.
    if (record.scope !== 'MCP') return null;

    // Defence in depth: a key is bound to one organization, and it must not
    // authenticate a user who has been deactivated there — even if the key row
    // itself somehow escaped deactivation.
    const membership = await this.prisma.organizationMember.findUnique({
      where: {
        userId_organizationId: { userId: record.userId, organizationId: record.organizationId },
      },
      select: { deactivatedAt: true, role: true },
    });
    if (!membership || membership.deactivatedAt) return null;

    // Update last used timestamp; hash a key that an older container created
    // after the boot backfill ran.
    await this.prisma.mcpApiKey.update({
      where: { id: record.id },
      data: {
        lastUsedAt: new Date(),
        ...(record.keyHash ? {} : { keyHash: hashApiKey(apiKey), keySuffix: apiKeySuffix(apiKey) }),
      },
    }).catch(() => {});

    // A key acts in the workspace it was created in, with the owner's role
    // THERE. `users.organization_id` / `users.role` describe the workspace the
    // owner last switched to in the dashboard, which can be another one: taking
    // them would let a key created for workspace A reach workspace B.
    const scoped = { ...record.user, organizationId: record.organizationId, role: membership.role };
    if (record.isSupport) {
      // No key name for a support key: it would reach the workspace's logs
      // and, through {{amcp.api_key_name}}, its connectors' target systems.
      return { ...scoped, mcpServerId: record.mcpServerId, apiKeyName: undefined, supportKeyId: record.id };
    }
    return { ...scoped, mcpServerId: record.mcpServerId, apiKeyName: record.name, supportKeyId: undefined };
  }
}
