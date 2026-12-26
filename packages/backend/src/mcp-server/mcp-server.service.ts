import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { z } from 'zod';
import { McpStrategy, MCP_STRATEGY } from '@rekog/mcp-nest';
import type { Connector, McpTool } from '../generated/prisma/client';
import { PrismaService } from '../common/prisma.service';
import { decrypt } from '../common/crypto/encryption.util';
import { getRequiredSecret } from '../common/secrets.util';
import { RegisteredTool, ToolRegistry } from './tool-registry';
import { toolRegistryMode } from './tool-registry-mode';
import { processBus, ProcessMessage } from '../common/process-bus';
import { DynamicMcpTools } from './dynamic-mcp-tools';
import { stripEnvVarParams, toolSchemaProperties } from './tool-schema.util';
import { RolesService } from '../roles/roles.service';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { McpSessionManager } from '../mcp-servers/mcp-session.manager';
import { KgStaticService } from '../knowledge-graph/kg-static.service';
import {
  ToolAnnotations,
  deriveToolAnnotations,
} from './tool-annotations';
import { computeSetupState } from '../connectors/connector-setup-status.util';

/**
 * The synthetic role that makes one tool visible in the GLOBAL `/mcp`
 * `tools/list`. Prefixed so it can never collide with a real role name.
 */
export function toolVisibilityRole(toolName: string): string {
  return `tool:${toolName}`;
}

/** The shape an MCP tool handler returns when it declines to run. */
type ToolCallRefusal = {
  content: { type: 'text'; text: string }[];
  isError: true;
};

function refuse(error: string): ToolCallRefusal {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error }) }],
    isError: true,
  };
}

/**
 * What a `tools/call` on the global `/mcp` may use: the connectors the executor
 * may resolve the tool in (`undefined` = no filter), the workspace the call
 * belongs to, and the caller's tool allow-list there (`null` = unrestricted).
 */
interface CallScope {
  connectorIds?: string[];
  organizationId?: string;
  allowedToolIds?: string[] | null;
}

@Injectable()
export class McpServerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(McpServerService.name);
  private mcpRegistry!: McpStrategy;
  private readonly encryptionKey: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly toolRegistry: ToolRegistry,
    private readonly toolExecutor: DynamicMcpTools,
    private readonly moduleRef: ModuleRef,
    private readonly configService: ConfigService,
    private readonly rolesService: RolesService,
    private readonly mcpServersService: McpServersService,
    private readonly kgStatic: KgStaticService,
    private readonly sessionManager: McpSessionManager,
  ) {
    this.encryptionKey = getRequiredSecret(
      'ENCRYPTION_KEY',
      this.configService.get<string>('ENCRYPTION_KEY'),
    );
  }

  async onModuleInit() {
    // Resolve the MCP strategy from the global app context. In mcp-nest v2
    // the strategy IS the registry: `McpRegistryService` no longer exists, and
    // the strategy instance provided under MCP_STRATEGY owns tool
    // registration. `registerTool` and `removeTool` kept the same shape, so
    // only the lookup changed.
    this.mcpRegistry = this.moduleRef.get<McpStrategy>(MCP_STRATEGY, {
      strict: false,
    });

    // Changes made by another backend process (several processes, or the two
    // backends of a release).
    this.stopListening = processBus.onMessage((message) => {
      this.applyRemoteChange(message).catch((err) =>
        this.logger.warn(`A change made in another process was not applied: ${err?.message ?? err}`),
      );
    });

    if (toolRegistryMode() === 'on-demand') {
      this.toolRegistry.serveOnDemand({
        readOrganization: (id) => this.readOrganizationTools(id),
        organizationsOf: (ids) => this.organizationsOf(ids),
      });
      this.logger.log('MCP server ready: the tools of a workspace are loaded when it is used');
      return;
    }

    this.logger.log('Initializing dynamic MCP server...');
    await this.loadAllTools();
    this.logger.log(
      `MCP server ready with ${this.toolRegistry.getToolCount()} tools`,
    );
  }

  private stopListening?: () => void;

  onModuleDestroy() {
    this.stopListening?.();
  }

  /**
   * What ToolRegistry holds for one organization in on-demand mode. In pages,
   * so that a workspace with thousands of tools does not keep every other
   * request waiting while its rows are turned into objects. A change between
   * two pages announces itself and is read after this.
   */
  private async readOrganizationTools(
    organizationId: string,
  ): Promise<{ connectorIds: string[]; tools: RegisteredTool[] }> {
    const connectorIds: string[] = [];
    const tools: RegisteredTool[] = [];
    let last = '';
    for (;;) {
      const page = await this.prisma.connector.findMany({
        where: { organizationId, id: { gt: last } },
        include: { tools: { where: { isEnabled: true, connector: { isActive: true } } } },
        orderBy: { id: 'asc' },
        take: McpServerService.LOAD_PAGE_SIZE,
      });
      for (const connector of page) {
        // Inactive ones too: they are known, and have no tools.
        connectorIds.push(connector.id);
        if (connector.isActive) tools.push(...this.connectorToolDefs(connector));
      }
      if (page.length < McpServerService.LOAD_PAGE_SIZE) return { connectorIds, tools };
      last = page[page.length - 1].id;
    }
  }

  private async organizationsOf(connectorIds: string[]): Promise<Map<string, string>> {
    const rows = await this.prisma.connector.findMany({
      where: { id: { in: connectorIds } },
      select: { id: true, organizationId: true },
    });
    return new Map(rows.map((r) => [r.id, r.organizationId]));
  }

  private async applyRemoteChange(message: ProcessMessage): Promise<void> {
    if (message.type === 'all') {
      if (this.toolRegistry.onDemand) this.toolRegistry.expireAll();
      else if (this.toolsLoadedFrom) await this.catchUpRegistry();
      return;
    }
    if (message.type !== 'connector') return;
    if (this.toolRegistry.onDemand && !this.sessionManager.hasSessions()) {
      // Without a query: the start-up jobs of a release announce thousands of
      // connectors, most of workspaces nobody is using.
      const organizationId = message.organizationId ?? this.toolRegistry.organizationOf(message.connectorId);
      if (organizationId) await this.toolRegistry.organizationChanged(organizationId);
      return;
    }
    await this.reloadConnectorTools(message.connectorId, {
      syncKg: false,
      announce: false,
      organizationId: message.organizationId,
    });
  }

  /**
   * How many connectors to pull from the database at a time in
   * {@link loadAllTools}. Small enough that the raw Prisma rows for a page are
   * garbage in between pages; large enough that a full boot is a few dozen
   * round trips, not hundreds.
   */
  private static readonly LOAD_PAGE_SIZE = 25;

  /**
   * Register every enabled tool of every active connector, across all tenants.
   *
   * Read in pages rather than as one `findMany`. The registry itself is
   * unavoidably large — on the cloud instance it holds ~22k tools, ~118 MB of
   * raw JSON before V8 object overhead — but loading every connector in a
   * single query ALSO materialised the whole result set at once, so peak heap
   * at boot was roughly twice the steady state. That is what pushed the
   * process past --max-old-space-size and crash-looped it nine times on
   * 10 Sep. Paging keeps the transient half bounded to one page.
   */
  async loadAllTools(): Promise<void> {
    // Taken before the first page is read: anything written after this
    // instant may be missing from what we load. See catchUpRegistry().
    this.toolsLoadedFrom = new Date();
    let cursor: string | undefined;

    for (;;) {
      const page = await this.prisma.connector.findMany({
        where: { isActive: true },
        include: { tools: { where: { isEnabled: true } } },
        orderBy: { id: 'asc' },
        take: McpServerService.LOAD_PAGE_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });

      if (page.length === 0) break;

      for (const connector of page) {
        this.registerConnectorTools(connector);
      }

      cursor = page[page.length - 1].id;
      if (page.length < McpServerService.LOAD_PAGE_SIZE) break;
    }
  }

  /**
   * Register one connector's enabled tools in both registries. Shared by the
   * boot-time load and by {@link reloadConnectorTools} so the two can't drift.
   */
  private registerConnectorTools(
    connector: Connector & { tools: McpTool[] },
  ): void {
    for (const toolDef of this.connectorToolDefs(connector)) {
      // Register in our internal registry (for execution lookup)
      this.toolRegistry.registerTool(toolDef);

      // Strip params covered by env vars so the AI doesn't need to provide them
      const envVars = connector.envVars as Record<string, string> | undefined;
      const effectiveSchema = this.stripEnvVarParams(toolDef.parameters, envVars);

      // Register as a native MCP tool so it appears directly in tools/list,
      // but only the first time we see this name. The upstream library's
      // McpRegistryService is single-tenant (one tool per name); our
      // ToolRegistry resolves cross-org collisions at handler-dispatch
      // time via getToolForOrg/getTool, so the second+ registration with
      // the same name would just overwrite and emit a warning.
      if (this.toolRegistry.countByName(toolDef.name) === 1) {
        this.registerMcpTool(
          toolDef.name,
          toolDef.description,
          effectiveSchema,
          deriveToolAnnotations(toolDef),
        );
      }
    }
  }

  /** One connector's enabled tools as the registry holds them. */
  private connectorToolDefs(connector: Connector & { tools: McpTool[] }): RegisteredTool[] {
    const authConfig = this.decryptAuthConfig(connector.authConfig);
    // Computed once per connector: a connector that cannot serve calls yet is
    // registered (calls by name still get a precise error) but not listed.
    const setupStatus = computeSetupState({
      authType: connector.authType,
      authConfig,
      baseUrl: connector.baseUrl,
      headers: connector.headers,
      envVars: connector.envVars,
      config: connector.config,
      credentialScope: connector.credentialScope,
      toolMappings: connector.tools.map((t) => t.endpointMapping),
    }).status;
    return connector.tools.map((tool) => {
      const toolDef = {
        id: tool.id,
        connectorId: connector.id,
        organizationId: connector.organizationId,
        connectorName: connector.name,
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as Record<string, unknown>,
        connectorType: connector.type,
        useProxy: tool.useProxy,
        connectorConfig: {
          baseUrl: connector.baseUrl,
          authType: connector.authType,
          authConfig,
          headers: connector.headers as Record<string, string> | undefined,
          envVars: connector.envVars as Record<string, string> | undefined,
          specUrl: connector.specUrl ?? undefined,
          config: connector.config as Record<string, unknown> | undefined,
          credentialScope: connector.credentialScope,
        },
        setupStatus,
        endpointMapping: tool.endpointMapping as any,
        responseMapping: tool.responseMapping as
          | Record<string, unknown>
          | undefined,
        outputSchema: tool.outputSchema as unknown,
        annotations: tool.annotations as unknown,
      };
      return toolDef;
    });
  }

  /**
   * When {@link loadAllTools} last started reading the database. Undefined
   * until the boot-time load has begun.
   */
  private toolsLoadedFrom?: Date;

  /**
   * Bring this process's in-memory registry up to date with the database,
   * for changes it did not make itself.
   *
   * The registry is loaded once at boot and then kept current by the request
   * handlers of THIS process, each calling {@link reloadConnectorTools} after
   * a write. That was complete while there was one backend. A zero-downtime
   * cloud release (deploy/cloud/release.sh) starts the new backend next to
   * the old one: the new one loads the registry, then waits — for its health
   * check, for the site checks, for the switch — while the old one keeps
   * serving and keeps accepting writes. A connector installed in that window
   * reaches the database and the old process's registry, never the new one's,
   * and its tools would be missing from MCP until the next restart. The
   * release script calls this, through the loopback-only
   * `POST /internal/registry/catch-up`, once the old backend has stopped.
   *
   * Reloads every connector that could differ from what was loaded:
   *  - its row or any of its tools was written since the load began (with a
   *    minute of margin: the timestamps come from another process's clock);
   *  - it is registered here but no longer active, or gone (deleted);
   *  - its number of enabled tools differs from what is registered (a tool
   *    deleted, disabled or enabled leaves no timestamp behind).
   *
   * Reloading a connector that was already current is harmless, so the
   * selection errs wide. Also usable by an operator after changing connector
   * rows by hand, instead of `docker restart` (see scripts/ops).
   */
  async catchUpRegistry(): Promise<{
    since: string | null;
    reloaded: number;
    toolCount: number;
  }> {
    if (this.toolRegistry.onDemand) {
      // Nothing to compare: what is held, here and in the other processes, is
      // read again on its next use.
      const expired = this.toolRegistry.expireAll();
      processBus.publish({ type: 'all' });
      this.logger.log(`Registry catch-up: the tools of ${expired} workspace(s) will be read again`);
      return { since: null, reloaded: expired, toolCount: this.toolRegistry.getToolCount() };
    }
    const startedAt = new Date();
    const since = this.toolsLoadedFrom
      ? new Date(this.toolsLoadedFrom.getTime() - 60_000)
      : new Date(0);

    const [changedConnectors, changedTools, active, enabledCounts] =
      await Promise.all([
        this.prisma.connector.findMany({
          where: { updatedAt: { gte: since } },
          select: { id: true },
        }),
        this.prisma.mcpTool.findMany({
          where: { updatedAt: { gte: since } },
          select: { connectorId: true },
          distinct: ['connectorId'],
        }),
        this.prisma.connector.findMany({
          where: { isActive: true },
          select: { id: true },
        }),
        this.prisma.mcpTool.groupBy({
          by: ['connectorId'],
          where: { isEnabled: true, connector: { isActive: true } },
          _count: { _all: true },
        }),
      ]);

    const toReload = new Set<string>();
    for (const c of changedConnectors) toReload.add(c.id);
    for (const t of changedTools) toReload.add(t.connectorId);

    const registered = this.toolRegistry.countByConnector();
    const activeIds = new Set(active.map((c) => c.id));
    for (const connectorId of registered.keys()) {
      if (!activeIds.has(connectorId)) toReload.add(connectorId);
    }
    for (const row of enabledCounts) {
      if ((registered.get(row.connectorId) ?? 0) !== row._count._all) {
        toReload.add(row.connectorId);
      }
    }

    // One at a time: each reload rebuilds the registry's name index, and a
    // release that changed many adapters can select a few hundred here.
    // Without the knowledge-graph sync: the KG lives in the database and the
    // process that made the change already synced it. Sessions are told once,
    // at the end, rather than once per connector.
    for (const connectorId of toReload) {
      await this.reloadConnectorTools(connectorId, {
        syncKg: false,
        notifySessions: false,
        announce: false,
      });
    }
    if (toReload.size > 0) {
      this.sessionManager
        .notifyToolsChanged()
        .catch((e) =>
          this.logger.warn(`MCP session notify failed: ${e.message}`),
        );
    }

    const sinceIso = this.toolsLoadedFrom ? since.toISOString() : null;
    // The next catch-up need only look at what was written after this one
    // began reading.
    this.toolsLoadedFrom = startedAt;

    this.logger.log(
      `Registry catch-up: reloaded ${toReload.size} connector(s) changed since ` +
        `${since.toISOString()}. Total tools: ${this.toolRegistry.getToolCount()}`,
    );
    return {
      since: sinceIso,
      reloaded: toReload.size,
      toolCount: this.toolRegistry.getToolCount(),
    };
  }

  /**
   * A connector, its tools or its access changed: make this process, and
   * every other one, serve it as it is now. `announce: false` is for a change
   * this process heard about from another one. `organizationId` is needed only
   * for a connector that no longer exists.
   */
  async reloadConnectorTools(
    connectorId: string,
    opts: { syncKg?: boolean; notifySessions?: boolean; announce?: boolean; organizationId?: string } = {},
  ): Promise<void> {
    const { syncKg = true, notifySessions = true, announce = true } = opts;

    let connector: { organizationId: string } | null;
    if (this.toolRegistry.onDemand) {
      connector = await this.prisma.connector.findUnique({
        where: { id: connectorId },
        select: { organizationId: true },
      });
      const organizationId =
        connector?.organizationId ?? opts.organizationId ?? this.toolRegistry.organizationOf(connectorId);
      if (announce) processBus.publish({ type: 'connector', connectorId, organizationId });
      if (organizationId) await this.toolRegistry.organizationChanged(organizationId);
    } else {
      connector = await this.reloadEagerly(connectorId);
      if (announce) {
        processBus.publish({ type: 'connector', connectorId, organizationId: connector?.organizationId });
      }
    }

    // Keep the knowledge-graph static layer in sync with this connector's tool
    // surface. Fire-and-forget: it must never block or fail the tool reload.
    if (syncKg && connector?.organizationId) {
      this.kgStatic
        .syncConnector(connectorId)
        .catch((e) =>
          this.logger.warn(`KG static sync failed for ${connectorId}: ${e.message}`),
        );
    }

    // Push tools/list_changed to any live stateful MCP sessions whose surface
    // this affects. Fire-and-forget: must never block or fail a tool reload.
    if (notifySessions) {
      this.notifySessionsOfConnector(connectorId, !!connector).catch((e) =>
        this.logger.warn(`MCP session notify failed: ${e.message}`),
      );
    }
  }

  private async reloadEagerly(connectorId: string): Promise<{ organizationId: string } | null> {
    // Remove old tools from both registries
    const oldTools = this.toolRegistry.getToolsForConnectors([connectorId]);
    this.toolRegistry.unregisterConnectorTools(connectorId);
    for (const tool of oldTools) {
      // Only drop from the upstream MCP registry if no other connector
      // (in any org) still exposes this tool name — otherwise we'd
      // tear down a name that another tenant still needs.
      if (this.toolRegistry.countByName(tool.name) === 0) {
        this.mcpRegistry.removeTool(tool.name);
      }
    }

    // Load and register new tools
    const connector = await this.prisma.connector.findUnique({
      where: { id: connectorId },
      include: { tools: { where: { isEnabled: true } } },
    });

    if (connector && connector.isActive) {
      this.registerConnectorTools(connector);
    }

    this.logger.log(
      `Reloaded tools for connector ${connectorId}. Total tools: ${this.toolRegistry.getToolCount()}`,
    );
    return connector;
  }

  /**
   * Only sessions on servers that carry the connector can see its tools, so
   * only those rebuild (each rebuild runs several queries; telling every
   * session in every workspace made one connector save an N+1). A deleted
   * connector has no server rows left, so every session is told.
   */
  private async notifySessionsOfConnector(connectorId: string, exists: boolean): Promise<void> {
    if (!this.sessionManager.hasSessions()) return;
    if (!exists) return this.sessionManager.notifyToolsChanged();
    const rows = await this.prisma.mcpServerConnector.findMany({
      where: { connectorId },
      select: { mcpServerId: true },
    });
    await this.sessionManager.notifyToolsChanged(rows.map((r) => r.mcpServerId));
  }

  /**
   * Register a tool directly with the MCP library's registry so it
   * appears as a native tool in tools/list (not behind invoke_tool).
   *
   * The handler checks role-based access: if the requesting user has a
   * custom MCP role, only tools assigned to that role are executable.
   * ADMIN users have unrestricted access. Users without a custom role have it
   * only while the workspace has no tool whitelist (see RolesService.getAllowedToolIds).
   */
  private registerMcpTool(
    name: string,
    description: string,
    jsonSchema: Record<string, unknown>,
    annotations?: ToolAnnotations,
  ): void {
    const zodParams = this.jsonSchemaToZod(jsonSchema);

    this.mcpRegistry.registerTool({
      name,
      description,
      parameters: zodParams,
      // Gate this entry on a synthetic "role" naming the tool itself, matched
      // with 'any'. The transport's `tools/list` handler is SYNCHRONOUS, so it
      // cannot ask the database who the caller is — but it does compare
      // `user.roles` against this list. The global endpoint therefore resolves
      // the caller's visible tools asynchronously BEFORE delegating and plants
      // the answer on `req.user.roles`. See `visibleToolRoles` in
      // mcp-endpoint.controller.ts.
      //
      // Keyed on NAME, not tool id: this registry holds one entry per name
      // across every organization, so the id belongs to whichever tenant
      // registered it first. Name is also what the call handler resolves by
      // (`getToolForOrg(name, org)`), so the two stay consistent.
      requiredRoles: [toolVisibilityRole(name)],
      requiredRolesMatch: 'any',
      ...(annotations ? { annotations } : {}),
      handler: async (args: Record<string, unknown>, _context: any, request: any) => {
        // Role check, kept as the SECOND layer. The transport now refuses a
        // disallowed call before the handler runs, because `requiredRoles`
        // above gates `tools/call` as well as `tools/list`. This stays so that
        // a tool registered without a visibility role — a future code path, a
        // merge that drops the option — is still not freely callable. Defence
        // in depth, not the only gate.
        const user = request?.user;

        // Which connectors this call may reach, or a refusal. Everything that
        // decides scope lives in one place so the branches cannot drift.
        const scope = await this.resolveCallScope(user, name);
        if ('error' in scope) return scope.error;
        const serverConnectorIds = scope.connectorIds;

        // OAuth JWTs store email inside user_data, app JWTs have it top-level
        const invocationContext = {
          userId: user?.sub,
          userEmail: user?.email || user?.user_data?.email,
          // The workspace that owns the tool, when the scope resolved one. Under
          // a grant it can differ from the caller's active workspace, and the
          // licence, limits, quota and call log belong to the workspace whose
          // connector runs (the fixed tool set and /mcp/:serverId do the same).
          organizationId: scope.organizationId ?? user?.organizationId,
          authMethod: user?.authMethod || 'none',
          apiKeyName: user?.apiKeyName,
          supportKeyId: user?.supportKeyId,
          // The OAuth client the access token was issued to (`azp` on access
          // tokens, `client_id` on refresh ones), for the blocked-trial event.
          oauthClientId:
            typeof (user?.azp ?? user?.client_id) === 'string' ? (user.azp ?? user.client_id) : undefined,
          mcpServerId: user?.mcpServerId,
          connectorIds: serverConnectorIds,
          // The caller's tool allow-list in that workspace (null = unrestricted),
          // so a code tool run in `invoker` mode gets the caller's own rights.
          ...(scope.allowedToolIds !== undefined ? { allowedToolIds: scope.allowedToolIds } : {}),
        };

        return this.toolExecutor.executeTool(name, args, invocationContext);
      },
    });
  }

  /**
   * The connector scope a `tools/call` on the GLOBAL `/mcp` may use, or the
   * refusal to send back instead.
   *
   * Three mutually exclusive cases, narrowest first. None of them widens when
   * its own scope has no match — the whole point is that a miss is a refusal,
   * not a reason to look somewhere bigger.
   *
   *  1. A CONNECTION GRANT. The user chose what this client may reach while
   *     authorizing it; `attachVisibleTools` resolved it for this request,
   *     re-checking organization membership. Narrower than the caller's active
   *     organization — and possibly in a DIFFERENT one, when they belong to
   *     several — so roles are read from the organization that owns the tool,
   *     not from whichever org happens to be active.
   *  2. A CREDENTIAL PINNED TO ONE SERVER (`user.mcpServerId`).
   *  3. NO GRANT — every token issued before grants existed. Unchanged
   *     behaviour: the caller's active organization.
   *
   * `undefined` connectorIds means "no connector filter", which the executor
   * only honours for an instance-level static credential on a single-tenant
   * box. An identified user always ends up with either a filter or a refusal.
   */
  private async resolveCallScope(
    user: any,
    name: string,
  ): Promise<CallScope | { error: ToolCallRefusal }> {
    if (!user?.sub) return {};

    const granted: string[] | undefined = user.grantedConnectorIds;
    if (granted) {
      const tool = this.toolRegistry.getTool(name, granted);
      if (!tool) {
        return { error: refuse(`Tool '${name}' is not available on this connection.`) };
      }
      const allowedToolIds = await this.rolesService.getAllowedToolIds(
        user.sub,
        tool.organizationId,
      );
      if (allowedToolIds !== null && !allowedToolIds.includes(tool.id)) {
        return { error: refuse(`Access denied: you do not have permission to use '${name}'.`) };
      }
      // Pinned to the connector that was just checked: the executor then runs
      // exactly this tool, in its own workspace, and not a same-named tool of
      // another granted connector.
      return {
        connectorIds: [tool.connectorId],
        organizationId: tool.organizationId,
        allowedToolIds,
      };
    }

    // Role check, kept as a SECOND layer. The transport refuses a disallowed
    // call before the handler runs, because `requiredRoles` gates `tools/call`
    // as well as `tools/list`. This stays so that a tool registered without a
    // visibility role — a future code path, a merge that drops the option — is
    // still not freely callable. Defence in depth, not the only gate.
    const allowedToolIds = await this.rolesService.getAllowedToolIds(
      user.sub,
      user.organizationId,
    );
    if (allowedToolIds !== null) {
      // Resolve by org first so we don't read the wrong org's tool when two
      // orgs registered the same tool name.
      const tool = user.organizationId
        ? this.toolRegistry.getToolForOrg(name, user.organizationId)
        : this.toolRegistry.getTool(name);
      if (tool && !allowedToolIds.includes(tool.id)) {
        return { error: refuse(`Access denied: you do not have permission to use '${name}'.`) };
      }
    }

    // The refusal used to sit inside `if (tool)`, so a name that matched NO
    // connector on this server fell straight through the guard and was then
    // resolved in a wider scope by the executor. Refuse on the absence, which
    // is the case that mattered.
    if (user.mcpServerId) {
      // A deactivated server serves nothing, here as on /mcp/:serverId.
      const serverConnectorIds = await this.mcpServersService.getConnectorIds(
        user.mcpServerId,
        { activeOnly: true },
      );
      const tool = this.toolRegistry.getTool(name, serverConnectorIds);
      if (!tool) {
        return { error: refuse(`Tool '${name}' is not available on this MCP server.`) };
      }
      return {
        connectorIds: [tool.connectorId],
        organizationId: tool.organizationId,
        allowedToolIds,
      };
    }

    if (user.organizationId) {
      // The global endpoint must refuse a same-named tool from a different
      // organization; an unscoped lookup would otherwise silently fall back to
      // whichever org registered the name first.
      const tool = this.toolRegistry.getToolForOrg(name, user.organizationId);
      if (!tool) {
        return { error: refuse(`Tool '${name}' is not available for your organization.`) };
      }
      return { connectorIds: [tool.connectorId], organizationId: user.organizationId, allowedToolIds };
    }

    return {};
  }

  /**
   * Decrypt authConfig from the database (encrypted with AES-256-GCM)
   * back to a JSON string that can be parsed later by the tool executor.
   */
  private decryptAuthConfig(
    encryptedAuthConfig: string | null,
  ): string | undefined {
    if (!encryptedAuthConfig) return undefined;
    try {
      return decrypt(encryptedAuthConfig, this.encryptionKey);
    } catch (error: any) {
      this.logger.error(`Failed to decrypt authConfig: ${error.message}`);
      return undefined;
    }
  }

  /**
   * Remove parameters from the JSON Schema that are covered by connector
   * env vars. This hides them from the AI so it doesn't need to provide them.
   */
  private stripEnvVarParams(
    schema: Record<string, unknown>,
    envVars?: Record<string, string>,
  ): Record<string, unknown> {
    return stripEnvVarParams(schema, envVars);
  }

  /**
   * Convert a JSON Schema object to a Zod schema for the MCP library.
   *
   * Numeric / boolean / date fields use `z.coerce.*` rather than `z.number()`
   * etc. Several MCP clients (and AI tool-call layers in general) serialize
   * every argument as a string before transport, so a tool with a numeric
   * parameter would otherwise reject perfectly valid calls like
   * `{ "top_k": "5" }` with "expected number, received string". Coercion
   * still rejects non-numeric strings (e.g. `"abc"`), so we keep the
   * validation signal where it matters.
   */
  private jsonSchemaToZod(schema: Record<string, unknown>): any {
    const { properties, required } = toolSchemaProperties(schema);
    if (!properties) return z.object({});

    const shape: Record<string, z.ZodType> = {};

    for (const [key, prop] of Object.entries(properties)) {
      let zodType: z.ZodType;

      switch (prop.type) {
        case 'string':
          if (prop.enum) {
            zodType = z.enum(prop.enum as [string, ...string[]]);
          } else {
            // A date stays a STRING. This used to be `z.coerce.date()`, which
            // produces a ZodDate — and the global /mcp advertises its tools by
            // serialising these zod schemas back to JSON Schema, where a Date
            // has no representation. The serialiser threw, so `tools/list`
            // failed for the WHOLE workspace with
            // `-32603 Date cannot be represented in JSON Schema`, not just for
            // the offending tool: 91 tools across 9 workspaces on the cloud
            // instance, which could not use the shared endpoint at all.
            //
            // Nothing is lost. The value is on its way into a query string or a
            // request body, so it has to end up as text regardless, and
            // `format` is documentation for the caller either way. The
            // per-server endpoint has always mapped strings this way
            // (`jsonSchemaToZodShape`); the two paths now agree.
            zodType = z.string();
          }
          break;
        case 'integer':
          // .int() rejects floats; coerce handles string→number first.
          zodType = z.coerce.number().int();
          break;
        case 'number':
          zodType = z.coerce.number();
          break;
        case 'boolean':
          zodType = z.coerce.boolean();
          break;
        case 'array':
          zodType = z.array(z.any());
          break;
        case 'object':
          zodType = z.record(z.string(), z.any());
          break;
        default:
          zodType = z.any();
      }

      if (prop.description) {
        zodType = zodType.describe(prop.description);
      }

      if (prop.default !== undefined) {
        zodType = zodType.default(prop.default);
      }

      if (!required.includes(key)) {
        zodType = zodType.optional();
      }

      shape[key] = zodType;
    }

    return z.object(shape);
  }
}
