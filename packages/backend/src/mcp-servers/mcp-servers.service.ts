import { ConflictException, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { maskApiKey } from '../common/crypto/api-key-hash.util';
import {
  KgSkillService,
  SKILLS_DELIVERY_MODES,
  type SkillsDelivery,
} from '../knowledge-graph/kg-skill.service';
import { KnowledgeFoldersService } from '../knowledge-folders/knowledge-folders.service';
import { connectorInstructions } from '../adapters/instruction-facts';
import { appApprovalAnnounced } from '../adapters/app-approval-watch';
import { McpSessionManager } from './mcp-session.manager';
import {
  connectorWhere,
  serverWhere,
  type VisibilityScope,
} from '../settings/member-visibility.service';

/** What the per-server endpoint may serve as text to one caller. */
export interface VisibleServerContent {
  /** Composed instructions, exactly as served on initialize. */
  instructions: string | undefined;
  /** Visible connectors that have instructions of their own. */
  connectors: Array<{ id: string; name: string; instructions: string }>;
  /** Stored resource rows of visible connectors. */
  resources: Array<{
    connectorId: string;
    uri: string;
    name: string;
    description: string | null;
    mimeType: string;
    fetchConfig: unknown;
  }>;
}

@Injectable()
export class McpServersService {
  private readonly logger = new Logger(McpServersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly kgSkills: KgSkillService,
    private readonly sessionManager: McpSessionManager,
    @Optional() private readonly folders?: KnowledgeFoldersService,
  ) {}

  /** The caller's knowledge-folder access in one workspace (null without the module). */
  private folderAccess(organizationId: string, userId?: string | null) {
    return this.folders ? this.folders.accessFor(organizationId, userId) : Promise.resolve(null);
  }

  async findAllByUser(userId: string) {
    return this.prisma.mcpServerConfig.findMany({
      where: { userId },
      include: {
        _count: { select: { connectors: true, apiKeys: { where: { isSupport: false } } } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Tool calls each server actually served over the last 30 days, and when the
   * last one was. The list used to say "N clients connected" from the API key
   * count, which read 0 on servers used every day over OAuth.
   *
   * count + max(created_at) only, so Postgres answers from the
   * (mcp_server_id, created_at) index without touching the rows: ~130 ms for
   * the busiest server on cloud (260k calls in 30 days).
   */
  async usageByServer(
    serverIds: string[],
  ): Promise<Map<string, { calls30d: number; lastCallAt: Date | null }>> {
    const usage = new Map<string, { calls30d: number; lastCallAt: Date | null }>();
    if (serverIds.length === 0) return usage;
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const rows = await this.prisma.toolInvocation.groupBy({
      by: ['mcpServerId'],
      where: { mcpServerId: { in: serverIds }, createdAt: { gte: since } },
      _count: { _all: true },
      _sum: { repeatCount: true },
      _max: { createdAt: true },
    });
    for (const row of rows) {
      if (!row.mcpServerId) continue;
      usage.set(row.mcpServerId, {
        // A row can stand for repeats of the same failure (repeat_count).
        calls30d: row._sum?.repeatCount ?? row._count._all,
        lastCallAt: row._max.createdAt ?? null,
      });
    }
    return usage;
  }

  /**
   * Calls and failed calls per connector over the last `days` days, with the
   * time of the last call and of the last failure. Counts only: no inputs,
   * outputs or error texts. Grouped on the (connector_id, created_at) index.
   */
  async activityByConnector(
    connectorIds: string[],
    days: number,
  ): Promise<
    Array<{
      connectorId: string;
      calls: number;
      errors: number;
      lastCallAt: Date | null;
      lastErrorAt: Date | null;
    }>
  > {
    const ids = [...new Set(connectorIds)];
    if (ids.length === 0) return [];
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const where = { connectorId: { in: ids }, createdAt: { gte: since } };
    const [all, failed] = await Promise.all([
      this.prisma.toolInvocation.groupBy({
        by: ['connectorId'],
        where,
        _count: { _all: true },
        _sum: { repeatCount: true },
        _max: { createdAt: true },
      }),
      this.prisma.toolInvocation.groupBy({
        by: ['connectorId'],
        where: { ...where, status: { in: ['ERROR', 'TIMEOUT'] } },
        _count: { _all: true },
        _sum: { repeatCount: true },
        _max: { createdAt: true },
      }),
    ]);
    // A row can stand for repeats of the same failure (repeat_count).
    const calls = (r: { _count: { _all: number }; _sum: { repeatCount: number | null } }) =>
      r._sum.repeatCount ?? r._count._all;
    const failedById = new Map(failed.map((r) => [r.connectorId, r]));
    return all
      .filter((r) => r.connectorId)
      .map((r) => {
        const f = failedById.get(r.connectorId);
        return {
          connectorId: r.connectorId as string,
          calls: calls(r),
          errors: f ? calls(f) : 0,
          lastCallAt: r._max.createdAt ?? null,
          lastErrorAt: f?._max.createdAt ?? null,
        };
      });
  }

  async findAllByOrg(
    organizationId: string,
    opts?: { limit?: number; offset?: number },
  ) {
    return this.prisma.mcpServerConfig.findMany({
      where: { organizationId },
      include: {
        _count: { select: { connectors: true, apiKeys: { where: { isSupport: false } } } },
        // Names only, for "exposes …" on the server cards: servers look alike
        // and a client wired to the wrong one is otherwise invisible.
        connectors: {
          select: { connector: { select: { name: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
      ...(opts?.limit !== undefined ? { take: opts.limit } : {}),
      ...(opts?.offset !== undefined ? { skip: opts.offset } : {}),
    });
  }

  /**
   * `findAllByOrg` for a member whose view is narrowed by member visibility:
   * only the servers they own (`serverWhere`), and in each one only the
   * connectors they may see (names and `_count.connectors`). Filtered in the
   * query, so `limit` and `offset` page over visible servers only.
   */
  async findAllVisibleByOrg(
    organizationId: string,
    scope: VisibilityScope,
    opts?: { limit?: number; offset?: number },
  ) {
    const visibleConnector = { connector: connectorWhere(scope) };
    return this.prisma.mcpServerConfig.findMany({
      where: { AND: [{ organizationId }, serverWhere(scope)] },
      include: {
        _count: {
          select: {
            connectors: { where: visibleConnector },
            apiKeys: { where: { isSupport: false } },
          },
        },
        connectors: {
          where: visibleConnector,
          select: { connector: { select: { name: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
      ...(opts?.limit !== undefined ? { take: opts.limit } : {}),
      ...(opts?.offset !== undefined ? { skip: opts.offset } : {}),
    });
  }

  /**
   * `findById` for a member whose view is narrowed by member visibility:
   * null when the server is not in the workspace or not theirs (the caller
   * answers both with the unknown-id 404), otherwise the server with only the
   * connectors they may see.
   */
  async findVisibleById(id: string, organizationId: string, scope: VisibilityScope) {
    const visibleConnector = { connector: connectorWhere(scope) };
    return this.prisma.mcpServerConfig.findFirst({
      where: { AND: [{ id, organizationId }, serverWhere(scope)] },
      include: {
        connectors: {
          where: visibleConnector,
          include: {
            connector: {
              select: { id: true, name: true, type: true, isActive: true },
            },
          },
        },
        _count: {
          select: {
            connectors: { where: visibleConnector },
            apiKeys: { where: { isSupport: false } },
          },
        },
      },
    });
  }

  /** Whether the server is in the workspace and visible to the scope. */
  async isVisibleTo(id: string, organizationId: string, scope: VisibilityScope): Promise<boolean> {
    const row = await this.prisma.mcpServerConfig.findFirst({
      where: { AND: [{ id, organizationId }, serverWhere(scope)] },
      select: { id: true },
    });
    return !!row;
  }

  /**
   * Tenant-isolation primitive: is the user a member of the organization?
   *
   * Authoritative membership check used by the per-server MCP endpoint. Unlike
   * comparing the single `users.organizationId` column, this honours
   * organization_members — so a user who belongs to multiple workspaces can
   * reach servers in any org they're actually a member of, while a non-member
   * is still denied (fail closed).
   */
  async isUserInOrganization(
    userId: string,
    organizationId: string,
  ): Promise<boolean> {
    if (!userId || !organizationId) return false;
    const count = await this.prisma.organizationMember.count({
      where: { userId, organizationId, deactivatedAt: null },
    });
    return count > 0;
  }

  async findById(id: string) {
    return this.prisma.mcpServerConfig.findUnique({
      where: { id },
      include: {
        connectors: {
          include: {
            connector: {
              select: { id: true, name: true, type: true, isActive: true },
            },
          },
        },
        _count: { select: { connectors: true, apiKeys: { where: { isSupport: false } } } },
      },
    });
  }

  /**
   * The caller's own API keys for one server, masked to the last 8 characters.
   * Keys are bearer credentials: never return another member's key, and never
   * a full key after creation (POST /api/mcp-keys shows it once).
   */
  async listOwnKeysForServer(mcpServerId: string, userId: string, organizationId: string) {
    const keys = await this.prisma.mcpApiKey.findMany({
      where: { mcpServerId, userId, organizationId, isSupport: false },
      select: {
        id: true,
        name: true,
        keySuffix: true,
        isActive: true,
        lastUsedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    return keys.map(({ keySuffix, ...k }) => ({ ...k, key: maskApiKey(keySuffix) }));
  }

  async create(userId: string, organizationId: string, data: { name: string; slug?: string; description?: string; instructions?: string }) {
    // A slug derived from the name is ours to choose, so pick a free one
    // ("sales", "sales-2", …). A slug the user typed is theirs: if it is
    // taken, say so instead of renaming it behind their back.
    const slug = data.slug || (await this.freeSlug(organizationId, this.generateSlug(data.name)));
    return this.withSlugConflict(slug, () =>
      this.prisma.mcpServerConfig.create({
        data: {
          userId,
          organizationId,
          name: data.name,
          slug,
          description: data.description,
          instructions: data.instructions,
        },
        include: {
          _count: { select: { connectors: true, apiKeys: { where: { isSupport: false } } } },
        },
      }),
    );
  }

  async update(id: string, data: { name?: string; slug?: string; description?: string; instructions?: string; isActive?: boolean; skillsDelivery?: string; codeMode?: string }) {
    return this.withSlugConflict(data.slug, () =>
      this.prisma.mcpServerConfig.update({
        where: { id },
        data,
        include: {
          _count: { select: { connectors: true, apiKeys: { where: { isSupport: false } } } },
        },
      }),
    );
  }

  /** `base`, or `base-2`, `base-3`, … whichever is not taken in the organization. */
  private async freeSlug(organizationId: string, base: string): Promise<string> {
    const taken = new Set(
      (
        await this.prisma.mcpServerConfig.findMany({
          where: { organizationId, slug: { startsWith: base } },
          select: { slug: true },
        })
      ).map((s) => s.slug),
    );
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base}-${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /**
   * The (organization, slug) unique index is the source of truth. Two servers
   * with the same slug surfaced as a Prisma P2002 and a 500
   * (ANYTHINGMCP-CLOUD-BACKEND-4); it is the user's input, so it is a 409 the
   * dashboard can show.
   */
  private async withSlugConflict<T>(slug: string | undefined, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (err: any) {
      const target = String(err?.meta?.target ?? err?.message ?? '');
      if (err?.code === 'P2002' && /slug/.test(target)) {
        throw new ConflictException(
          `An MCP server with the slug "${slug ?? ''}" already exists in this organization. Choose another slug.`,
        );
      }
      throw err;
    }
  }

  async delete(id: string) {
    // Keys created for this server are switched off with it. The column is
    // cleared on delete (ON DELETE SET NULL), and a key without a server is
    // not limited to one, so left active they would start opening every
    // server of the organization.
    await this.prisma.$transaction([
      this.prisma.mcpApiKey.updateMany({
        where: { mcpServerId: id },
        data: { isActive: false },
      }),
      this.prisma.mcpServerConfig.delete({ where: { id } }),
    ]);
  }

  async assignConnectors(serverId: string, connectorIds: string[]) {
    // Replace all: delete existing, insert new
    await this.prisma.$transaction([
      this.prisma.mcpServerConnector.deleteMany({
        where: { mcpServerId: serverId },
      }),
      ...connectorIds.map((connectorId) =>
        this.prisma.mcpServerConnector.create({
          data: { mcpServerId: serverId, connectorId },
        }),
      ),
    ]);

    // A server's connector assignment changed: live stateful sessions on it
    // must pick up added/removed tools. Fire-and-forget; never fail the assignment.
    this.sessionManager
      .notifyToolsChanged([serverId])
      .catch((e) =>
        this.logger.warn(`MCP session notify failed: ${e.message}`),
      );
  }

  /**
   * Attach one connector to the user's default server, additively.
   *
   * Distinct from {@link assignConnectors}, which replaces the whole set — the
   * caller here is connector creation, and a new connector must never silently
   * detach the ones already on the server.
   *
   * Returns the server it attached to, or null when there is nothing sensible
   * to attach to. Never throws: a connector that exists but is not wired up is
   * recoverable in the UI, a failed creation is not.
   */
  async attachToDefaultServer(
    userId: string,
    organizationId: string,
    connectorId: string,
  ): Promise<{ id: string; name: string } | null> {
    try {
      const server = await this.prisma.mcpServerConfig.findFirst({
        where: { userId, organizationId, isActive: true },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true },
      });
      if (!server) return null;

      await this.prisma.mcpServerConnector.create({
        data: { mcpServerId: server.id, connectorId },
      });

      this.sessionManager
        .notifyToolsChanged([server.id])
        .catch((e) =>
          this.logger.warn(`MCP session notify failed: ${e.message}`),
        );

      return server;
    } catch (e: any) {
      // P2002 = already attached. Creation is retried often enough (import,
      // re-import, catalog resync) that this is expected, not a fault.
      if (e?.code !== 'P2002') {
        this.logger.warn(
          `Could not attach connector ${connectorId} to a default server: ${e?.message}`,
        );
      }
      return null;
    }
  }

  /**
   * The connectors assigned to a server. With `activeOnly`, a deactivated
   * server has none: callers that serve tools use it so that a credential
   * pinned to a deactivated server reaches nothing, as on /mcp/:serverId.
   */
  async getConnectorIds(
    serverId: string,
    opts: { activeOnly?: boolean } = {},
  ): Promise<string[]> {
    const rows = await this.prisma.mcpServerConnector.findMany({
      where: {
        mcpServerId: serverId,
        ...(opts.activeOnly ? { mcpServer: { isActive: true } } : {}),
      },
      select: { connectorId: true },
    });
    return rows.map((r) => r.connectorId);
  }

  /**
   * Compose MCP server instructions from the server's own instructions plus
   * the instructions of the connectors ONE CALLER may see.
   *
   * `visibleConnectorIds` is that caller's connector set as computed from the
   * tool path (see `callerConnectorIds`). It used to be every assigned
   * connector, so initialize handed a role-restricted caller the instructions
   * (and connector-scoped skills) of connectors their role denies. For a
   * caller who sees every assigned connector the result is unchanged.
   */
  async getComposedInstructions(
    serverId: string,
    visibleConnectorIds: string[],
    userId?: string | null,
  ): Promise<string | undefined> {
    const { server, serverConnectors } = await this.loadVisibleConnectors(
      serverId,
      visibleConnectorIds,
    );
    return this.composeInstructions(serverId, server, serverConnectors, userId);
  }

  /**
   * Everything the per-server endpoint serves as text to one caller: the
   * composed instructions (as on initialize) and the sources of its MCP
   * resources, all narrowed to `visibleConnectorIds` AND to the server's own
   * organization. Fails closed: an unknown server yields nothing.
   */
  /**
   * Name of each connector, whether it carries notes for the model, and
   * whether its provider approved the user's app while the watch has not seen
   * the sign-in (read from the row, because the watcher writes that state
   * without reloading the tool registry). For the shared endpoint's tool set;
   * the ids come from the caller's already scoped tools.
   */
  async getConnectorSummaries(
    connectorIds: string[],
  ): Promise<Array<{ id: string; name: string; hasGuide: boolean; appApproved?: boolean }>> {
    const ids = [...new Set(connectorIds)];
    if (ids.length === 0) return [];
    const rows = await this.prisma.connector.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, instructions: true, config: true },
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      hasGuide: !!r.instructions,
      ...(appApprovalAnnounced(r.config) ? { appApproved: true } : {}),
    }));
  }

  /**
   * What the shared endpoint returns as the workspace guide: the instructions
   * of the granted servers (none when the connection covers a whole
   * workspace), of the given connectors, and the applied skills of both.
   * Served as tool output on request, never as initialize instructions, so
   * the shared endpoint's instructions stay the same for every user.
   */
  async getSharedGuide(opts: {
    connectorIds: string[];
    serverIds: string[];
    /** The caller, so skills in folders limited to roles they lack stay out. */
    userId?: string | null;
  }): Promise<string | undefined> {
    const connectorIds = [...new Set(opts.connectorIds)];
    const serverIds = [...new Set(opts.serverIds)];
    if (connectorIds.length === 0) return undefined;

    const [servers, connectors] = await Promise.all([
      serverIds.length
        ? this.prisma.mcpServerConfig.findMany({
            where: { id: { in: serverIds } },
            select: { id: true, name: true, instructions: true, organizationId: true },
            orderBy: { createdAt: 'asc' },
          })
        : Promise.resolve(
            [] as Array<{ id: string; name: string; instructions: string | null; organizationId: string }>,
          ),
      this.prisma.connector.findMany({
        where: { id: { in: connectorIds } },
        select: { id: true, name: true, instructions: true, organizationId: true, envVars: true, config: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    const parts: string[] = [];
    for (const s of servers) {
      if (s.instructions) parts.push(`## ${s.name}\n${s.instructions}`);
    }
    for (const c of connectors) {
      const text = connectorInstructions(c);
      if (text) parts.push(`## ${c.name}\n${text}`);
    }
    // A shared connection can reach several workspaces: read each one's
    // skills with its own organization and only its own server/connector ids.
    const orgIds = [...new Set(connectors.map((c) => c.organizationId))];
    for (const orgId of orgIds) {
      // No skill_get on the shared endpoint: procedures are returned in full.
      const skillsText = await this.kgSkills.activeSkillsText(
        orgId,
        servers.filter((s) => s.organizationId === orgId).map((s) => s.id),
        connectors.filter((c) => c.organizationId === orgId).map((c) => c.id),
        'full',
        await this.folderAccess(orgId, opts.userId),
      );
      if (skillsText) parts.push(skillsText);
    }
    return parts.length > 0 ? parts.join('\n\n') : undefined;
  }

  /** Active servers among `serverIds`, for links handed to the model. */
  async getServerNames(serverIds: string[]): Promise<Array<{ id: string; name: string }>> {
    if (serverIds.length === 0) return [];
    return this.prisma.mcpServerConfig.findMany({
      where: { id: { in: [...new Set(serverIds)] }, isActive: true },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  async getVisibleContent(
    serverId: string,
    visibleConnectorIds: string[],
    userId?: string | null,
  ): Promise<VisibleServerContent> {
    const { server, serverConnectors } = await this.loadVisibleConnectors(
      serverId,
      visibleConnectorIds,
    );
    const instructions = await this.composeInstructions(
      serverId,
      server,
      serverConnectors,
      userId,
    );
    if (!server) return { instructions, connectors: [], resources: [] };

    const connectors = serverConnectors
      .filter((sc) => !!sc.connector.instructions)
      .map((sc) => ({
        id: sc.connector.id,
        name: sc.connector.name,
        instructions: sc.connector.instructions as string,
      }));

    // Stored resources of the same connectors. The organization and the
    // assignment are re-stated in the query rather than trusted from the ids,
    // so a stray id can never pull in another tenant's rows.
    const connectorIds = serverConnectors.map((sc) => sc.connectorId);
    const resources = connectorIds.length
      ? await this.prisma.mcpResource.findMany({
          where: {
            connectorId: { in: connectorIds },
            connector: {
              organizationId: server.organizationId,
              mcpServers: { some: { mcpServerId: serverId } },
            },
          },
          select: {
            connectorId: true,
            uri: true,
            name: true,
            description: true,
            mimeType: true,
            fetchConfig: true,
          },
          orderBy: [{ connectorId: 'asc' }, { uri: 'asc' }],
        })
      : [];

    return { instructions, connectors, resources };
  }

  /**
   * The server and those of its connector assignments that are in
   * `visibleConnectorIds` and belong to the server's organization. An empty
   * visible set short-circuits: no query, no connectors.
   */
  private async loadVisibleConnectors(
    serverId: string,
    visibleConnectorIds: string[],
  ): Promise<{
    server: { instructions: string | null; organizationId: string; skillsDelivery?: string } | null;
    serverConnectors: Array<{
      connectorId: string;
      connector: { id: string; name: string; instructions: string | null };
    }>;
  }> {
    const server = await this.prisma.mcpServerConfig.findUnique({
      where: { id: serverId },
      select: { instructions: true, organizationId: true, skillsDelivery: true },
    });
    const visible = [...new Set(visibleConnectorIds)];
    if (!server || visible.length === 0) return { server, serverConnectors: [] };

    const rows = await this.prisma.mcpServerConnector.findMany({
      where: {
        mcpServerId: serverId,
        connectorId: { in: visible },
        connector: { organizationId: server.organizationId },
      },
      include: {
        connector: {
          select: { id: true, name: true, instructions: true, envVars: true, config: true },
        },
      },
    });
    // The instructions as the model gets them (with the adapter's facts this
    // connector fills in); the variables themselves go no further. A row
    // whose connector was deleted between the two queries Prisma runs for the
    // include comes back with connector null: skip it, it is gone.
    const serverConnectors = rows.filter((sc) => sc.connector).map((sc) => ({
      connectorId: sc.connectorId,
      connector: {
        id: sc.connector.id,
        name: sc.connector.name,
        instructions: connectorInstructions(sc.connector),
      },
    }));
    return { server, serverConnectors };
  }

  private async composeInstructions(
    serverId: string,
    server: { instructions: string | null; organizationId: string; skillsDelivery?: string } | null,
    serverConnectors: Array<{
      connectorId: string;
      connector: { name: string; instructions: string | null };
    }>,
    userId?: string | null,
  ): Promise<string | undefined> {
    const parts: string[] = [];

    if (server?.instructions) {
      parts.push(server.instructions);
    }

    for (const sc of serverConnectors) {
      if (sc.connector.instructions) {
        parts.push(`## ${sc.connector.name}\n${sc.connector.instructions}`);
      }
    }

    // Compose applied skills (server-scoped + the visible connectors'
    // connector-scoped ones) dynamically, so editing/deleting a skill takes
    // effect immediately.
    const skillsText = server
      ? await this.kgSkills.activeSkillsText(
          server.organizationId,
          serverId,
          serverConnectors.map((sc) => sc.connectorId),
          toDelivery(server.skillsDelivery),
          await this.folderAccess(server.organizationId, userId),
        )
      : null;
    if (skillsText) parts.push(skillsText);

    return parts.length > 0 ? parts.join('\n\n') : undefined;
  }

  async createDefaultForUser(userId: string, organizationId: string) {
    // Check if user already has a default server (idempotent)
    const existing = await this.prisma.mcpServerConfig.findFirst({
      where: { userId, slug: { startsWith: 'default' } },
    });
    if (existing) return existing;

    // Generate a unique slug within the org
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
    const userLabel = user?.name || user?.email?.split('@')[0] || userId.slice(-6);
    // `default`, then `default-<name>`, then `default-<name>-2`… Two members
    // with the same display name used to collide on the second one, and the
    // unique (org, slug) index turned their sign-up into a 500.
    const base = `default-${this.generateSlug(userLabel)}`;
    const candidates = ['default', base];
    for (let n = 2; n <= 50; n++) candidates.push(`${base}-${n}`);
    const taken = new Set(
      (
        await this.prisma.mcpServerConfig.findMany({
          where: { organizationId, slug: { in: candidates } },
          select: { slug: true },
        })
      ).map((r) => r.slug),
    );
    const slug =
      candidates.find((c) => !taken.has(c)) ?? `${base}-${userId.slice(-6).toLowerCase()}`;

    return this.prisma.mcpServerConfig.create({
      data: {
        userId,
        organizationId,
        name: `Default (${userLabel})`,
        slug,
      },
    });
  }

  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      || 'server';
  }
}

function toDelivery(value: string | undefined): SkillsDelivery {
  return (SKILLS_DELIVERY_MODES as readonly string[]).includes(value ?? '')
    ? (value as SkillsDelivery)
    : 'auto';
}
