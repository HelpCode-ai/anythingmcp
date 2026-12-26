import type { SetupStatus } from '../connectors/connector-setup-status.util';
import { processGauges } from '../common/process-vitals';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';

/**
 * ToolRegistry — runtime registry of dynamic MCP tools.
 *
 * Each registered tool maps to a connector + endpoint. When an MCP client
 * calls a tool, the registry routes the call to the correct connector engine.
 *
 * This is the bridge between MCP protocol and the Connector Engine.
 */

export interface RegisteredTool {
  id: string;
  connectorId: string;
  // organizationId of the connector that owns this tool. Used to scope
  // by-name lookups so cross-tenant collisions on the global /mcp endpoint
  // can't leak tools across organizations.
  organizationId: string;
  // The connector's name, for messages that tell the user which one to open.
  connectorName?: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  connectorType: string;
  // Per-tool preference to route the outbound request through the
  // proxy / web-unblocker. Mirrors mcp_tools.use_proxy. The actual
  // decision (env present, license, rate-limit) is made at call time.
  useProxy?: boolean;
  connectorConfig: {
    baseUrl: string;
    authType: string;
    authConfig?: string; // decrypted JSON string
    headers?: Record<string, string>;
    envVars?: Record<string, string>; // runtime environment variables
    config?: Record<string, unknown>; // connector-specific settings (e.g. readOnly for DATABASE)
    // USER: each call carries the caller's own sign-in (UserCredentialsService),
    // never the tokens in authConfig. Undefined counts as SHARED.
    credentialScope?: 'SHARED' | 'USER';
  };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    headers?: Record<string, string>;
    // Response headers the tool wants back with the body (REST only). The
    // usual reason is `["link"]`: cursor pagination lives in that header,
    // and without it every list tool is exactly one page long.
    exposeHeaders?: string[];
  };
  responseMapping?: Record<string, unknown>;
  // JSON Schema of the response, served to clients as the tool's outputSchema.
  outputSchema?: unknown;
  // Explicit MCP tool annotations: an admin override, or the annotations
  // reported by an upstream MCP server. Layered over the derived ones.
  annotations?: unknown;
  // Whether the owning connector can serve calls yet (see
  // connector-setup-status.util). Undefined counts as ready: tools registered
  // outside McpServerService (tests, previews) keep being listed.
  setupStatus?: SetupStatus;
}

/** True when a tool's connector is fully set up, so the tool may be listed. */
export function isListable(tool: RegisteredTool): boolean {
  return tool.setupStatus === undefined || tool.setupStatus === 'ready';
}

/** Reads the tools of whole organizations from the database (McpServerService). */
export interface ToolRegistryLoader {
  /** Every connector of the organization and its enabled tools, as they are now. */
  readOrganization(organizationId: string): Promise<{ connectorIds: string[]; tools: RegisteredTool[] }>;
  /** The organization of each connector that exists; unknown ids are left out. */
  organizationsOf(connectorIds: string[]): Promise<Map<string, string>>;
}

export interface OnDemandOptions {
  /** Drop an organization nobody used for this long. */
  idleMs?: number;
  /** Read an organization again in the background once it is this old. */
  maxAgeMs?: number;
  /** Above this many tools the least recently used organizations go first. */
  maxTools?: number;
  /** Never dropped for size while used this recently: a call may be running. */
  keepMs?: number;
}

interface ResidentOrganization {
  id: string;
  /** False until a read has been applied, and again after {@link ToolRegistry.expireAll}. */
  loaded: boolean;
  loadedAt: number;
  usedAt: number;
  /** The read in progress, and the one waiting for it to end. Never more. */
  running: Promise<void> | null;
  queued: Promise<void> | null;
  connectorIds: string[];
}

/**
 * Holds the tools of every organization (the default), or, after
 * {@link serveOnDemand}, only of the organizations in use.
 *
 * On demand exists for AnythingMCP Cloud: in December 2026 the registry held
 * 742k tools of 49,600 workspaces, of which about 1,250 were used in a day.
 * Those objects were most of a 2.7 GB heap, every old-space collection had to
 * walk them (1-3 s with the event loop stopped, on one core that also served
 * every request), and a start took four minutes.
 *
 * The reads below stay synchronous. In on-demand mode a caller first awaits
 * {@link ensureOrganization} or {@link ensureConnectors}; in the default mode
 * both return at once, because everything is already here.
 */
@Injectable()
export class ToolRegistry implements OnModuleDestroy {
  private readonly logger = new Logger(ToolRegistry.name);
  // Keyed by tool.id (globally unique) to prevent cross-org name collisions
  private readonly toolsById = new Map<string, RegisteredTool>();
  // Secondary index by name for backward-compatible lookups (within a filtered
  // set). A Map per name, like the other indexes, so dropping one tool from a
  // name shared by thousands of installs of a catalog adapter costs O(1).
  private readonly toolsByName = new Map<string, Map<string, RegisteredTool>>();
  // Per-organization and per-connector indexes, so a request reads its own
  // tools instead of copying and filtering the whole registry (134k tools on
  // Cloud in Nov 2026, once per /mcp request). Each keeps the registry's
  // insertion order; `order` lets a multi-connector read restore it.
  private readonly toolsByOrg = new Map<string, Map<string, RegisteredTool>>();
  private readonly toolsByConnector = new Map<string, Map<string, RegisteredTool>>();
  private readonly order = new Map<string, number>();
  private nextOrder = 0;

  private loader: ToolRegistryLoader | null = null;
  private limits: Required<OnDemandOptions> = {
    idleMs: 30 * 60_000,
    maxAgeMs: 15 * 60_000,
    maxTools: 150_000,
    keepMs: 5 * 60_000,
  };
  private readonly resident = new Map<string, ResidentOrganization>();
  /** Connector → organization, for the resident organizations. */
  private readonly orgOfConnector = new Map<string, string>();
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor() {
    // The registry is the largest long-lived structure in the process (it
    // outgrew a 2 GB heap on 10 Sep). Its size belongs in every vitals line.
    processGauges.register('registeredTools', () => this.toolsById.size);
    processGauges.register('residentOrganizations', () => (this.loader ? this.resident.size : this.toolsByOrg.size));
  }

  // ── On demand ─────────────────────────────────────────────────────────────

  serveOnDemand(loader: ToolRegistryLoader, options: OnDemandOptions = {}): void {
    this.loader = loader;
    this.limits = { ...this.limits, ...options };
    this.sweepTimer = setInterval(() => this.evict(), 60_000);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  get onDemand(): boolean {
    return this.loader !== null;
  }

  /** The organization a resident connector belongs to. */
  organizationOf(connectorId: string): string | undefined {
    return this.orgOfConnector.get(connectorId);
  }

  /** Wait until this organization's tools can be read. */
  async ensureOrganization(organizationId: string | null | undefined): Promise<void> {
    if (!this.loader || !organizationId) return;
    const now = Date.now();
    let entry = this.resident.get(organizationId);
    if (!entry) {
      entry = {
        id: organizationId,
        loaded: false,
        loadedAt: 0,
        usedAt: now,
        running: null,
        queued: null,
        connectorIds: [],
      };
      this.resident.set(organizationId, entry);
    }
    entry.usedAt = now;
    if (!entry.loaded) return entry.running ?? this.read(entry);
    // A safety net under the change messages: what is old is read again in
    // the background, while this caller goes on with what is here.
    if (now - entry.loadedAt > this.limits.maxAgeMs && !entry.running) {
      const refreshed = entry;
      void this.read(entry).catch((err) => {
        refreshed.loadedAt = now - this.limits.maxAgeMs + 60_000; // ask again in a minute
        this.logger.warn(`Tools of organization ${organizationId} could not be read again: ${err?.message ?? err}`);
      });
    }
  }

  /** Wait until the tools of these connectors can be read. */
  async ensureConnectors(connectorIds: Iterable<string>): Promise<void> {
    if (!this.loader) return;
    const organizations = new Set<string>();
    const unknown: string[] = [];
    for (const id of new Set(connectorIds)) {
      const organizationId = this.orgOfConnector.get(id);
      if (organizationId) organizations.add(organizationId);
      else unknown.push(id);
    }
    if (unknown.length > 0) {
      const missing = new Set((await this.loader.organizationsOf(unknown)).values());
      // An organization that is here but does not know its own connector
      // missed a change: read it again before answering.
      await Promise.all([...missing].map((id) => this.organizationChanged(id)));
      for (const organizationId of missing) organizations.add(organizationId);
    }
    await Promise.all([...organizations].map((id) => this.ensureOrganization(id)));
  }

  /**
   * Something in this organization changed: resolves when a read that began
   * after this call has been applied. Nothing to do when it is not held here.
   * Changes arriving during a read share the one read that follows it.
   */
  async organizationChanged(organizationId: string): Promise<void> {
    const entry = this.resident.get(organizationId);
    if (!this.loader || !entry) return;
    if (!entry.running) return this.read(entry);
    entry.queued ??= entry.running
      .catch(() => undefined)
      .then(() => {
        entry.queued = null;
        return this.read(entry);
      });
    return entry.queued;
  }

  /**
   * Anything may have changed: every organization is read again on its next
   * use. Until that read is applied its tools stay readable, so a call that
   * is already running keeps them. One that is being read right now is read
   * once more after that.
   */
  expireAll(): number {
    for (const entry of this.resident.values()) {
      if (entry.running) void this.organizationChanged(entry.id).catch(() => undefined);
      else entry.loaded = false;
    }
    return this.resident.size;
  }

  private read(entry: ResidentOrganization): Promise<void> {
    const startedAt = Date.now();
    const run = this.loader!.readOrganization(entry.id).then(
      ({ connectorIds, tools }) => {
        // In one synchronous step, so no caller sees a half-replaced set.
        this.removeOrganizationTools(entry);
        entry.connectorIds = connectorIds;
        for (const id of connectorIds) this.orgOfConnector.set(id, entry.id);
        for (const tool of tools) this.registerTool(tool);
        entry.loaded = true;
        entry.loadedAt = startedAt;
        entry.running = null;
      },
      (err) => {
        entry.running = null;
        // Nothing current to serve: forget it, so the next request tries again.
        if (!entry.loaded && !entry.queued) this.dropOrganization(entry);
        throw err;
      },
    );
    entry.running = run;
    return run;
  }

  /** Drop what is idle, then the least recently used above the limit. */
  evict(now = Date.now()): void {
    const settled = [...this.resident.values()].filter((e) => !e.running);
    const kept: ResidentOrganization[] = [];
    for (const entry of settled) {
      if (now - entry.usedAt > this.limits.idleMs) this.dropOrganization(entry);
      else kept.push(entry);
    }
    kept.sort((a, b) => a.usedAt - b.usedAt);
    for (const entry of kept) {
      if (this.toolsById.size <= this.limits.maxTools || now - entry.usedAt < this.limits.keepMs) return;
      this.dropOrganization(entry);
    }
  }

  private dropOrganization(entry: ResidentOrganization): void {
    this.resident.delete(entry.id);
    this.removeOrganizationTools(entry);
  }

  private removeOrganizationTools(entry: ResidentOrganization): void {
    for (const id of entry.connectorIds) {
      this.unregisterConnectorTools(id);
      this.orgOfConnector.delete(id);
    }
    entry.connectorIds = [];
  }

  // ── Registration ──────────────────────────────────────────────────────────

  /**
   * Register a tool in the runtime registry.
   */
  registerTool(tool: RegisteredTool): void {
    const previous = this.toolsById.get(tool.id);
    if (previous) {
      if (previous.organizationId !== tool.organizationId) {
        this.removeFromIndex(this.toolsByOrg, previous.organizationId, tool.id);
      }
      if (previous.connectorId !== tool.connectorId) {
        this.removeFromIndex(this.toolsByConnector, previous.connectorId, tool.id);
      }
    } else {
      this.order.set(tool.id, this.nextOrder++);
    }
    this.toolsById.set(tool.id, tool);
    this.addToIndex(this.toolsByOrg, tool.organizationId, tool);
    this.addToIndex(this.toolsByConnector, tool.connectorId, tool);
    // Name index (multiple tools can share a name across orgs). A tool
    // registered again under the same id replaces its old entry in place, so
    // the name keeps one entry per tool and its first-registered order.
    if (previous && previous.name !== tool.name) {
      this.removeFromIndex(this.toolsByName, previous.name, tool.id);
    }
    this.addToIndex(this.toolsByName, tool.name, tool);
    this.logger.debug(`Registered MCP tool: ${tool.name} (${tool.id})`);
  }

  /**
   * Unregister all tools belonging to a connector.
   *
   * Reads only that connector's tools through the per-connector index. It
   * used to walk the whole registry and then rebuild the name index from
   * scratch: two passes over every tool of every organization (316k on Cloud
   * in Nov 2026) for each reload, and a dashboard tool toggle reloads its
   * connector. A burst of toggles, or a registry catch-up after a busy day,
   * then held the event loop long enough to slow every /mcp request.
   */
  unregisterConnectorTools(connectorId: string): void {
    const tools = this.toolsByConnector.get(connectorId);
    if (!tools) return;
    for (const [id, tool] of tools) {
      this.toolsById.delete(id);
      this.order.delete(id);
      this.removeFromIndex(this.toolsByOrg, tool.organizationId, id);
      this.removeFromIndex(this.toolsByName, tool.name, id);
      this.logger.debug(`Unregistered MCP tool: ${tool.name} (${id})`);
    }
    this.toolsByConnector.delete(connectorId);
  }

  /**
   * Get a tool definition by name, optionally scoped to connector IDs.
   * When connectorIds is provided, only returns a tool from those connectors.
   */
  getTool(name: string, connectorIds?: string[]): RegisteredTool | undefined {
    const candidates = this.toolsByName.get(name);
    if (!candidates) return undefined;
    for (const t of candidates.values()) {
      if (!connectorIds || connectorIds.includes(t.connectorId)) return t;
    }
    return undefined;
  }

  /**
   * Get a tool definition by name, scoped to a single organization. Used by
   * the global /mcp endpoint when an authenticated user invokes a tool by
   * name — without this, two organizations that happen to define a tool
   * called `weclapp_list_articles` would resolve to whichever was registered
   * first (cross-tenant leak).
   */
  getToolForOrg(
    name: string,
    organizationId: string,
  ): RegisteredTool | undefined {
    const candidates = this.toolsByName.get(name);
    if (!candidates) return undefined;
    for (const t of candidates.values()) {
      if (t.organizationId === organizationId) return t;
    }
    return undefined;
  }

  /**
   * Get all registered tools.
   */
  getAllTools(): RegisteredTool[] {
    return Array.from(this.toolsById.values());
  }

  /** The tools of one organization, in registration order. */
  getToolsForOrganization(organizationId: string): RegisteredTool[] {
    const tools = this.toolsByOrg.get(organizationId);
    return tools ? Array.from(tools.values()) : [];
  }

  /**
   * The tools of the given connectors, in registration order: the same list
   * as `getAllTools().filter((t) => ids.includes(t.connectorId))`, without
   * reading the rest of the registry.
   */
  getToolsForConnectors(connectorIds: Iterable<string>): RegisteredTool[] {
    const out: RegisteredTool[] = [];
    for (const id of new Set(connectorIds)) {
      const tools = this.toolsByConnector.get(id);
      if (tools) out.push(...tools.values());
    }
    return out.sort((a, b) => (this.order.get(a.id) ?? 0) - (this.order.get(b.id) ?? 0));
  }

  private addToIndex(
    index: Map<string, Map<string, RegisteredTool>>,
    key: string,
    tool: RegisteredTool,
  ): void {
    let bucket = index.get(key);
    if (!bucket) index.set(key, (bucket = new Map()));
    bucket.set(tool.id, tool);
  }

  private removeFromIndex(
    index: Map<string, Map<string, RegisteredTool>>,
    key: string,
    id: string,
  ): void {
    const bucket = index.get(key);
    if (!bucket) return;
    bucket.delete(id);
    if (bucket.size === 0) index.delete(key);
  }

  /**
   * Tools whose connector is fully set up: what tools/list and the shared
   * endpoint may show. A connector still missing a credential or an OAuth
   * authorization stays registered (a call by name gets the precise error)
   * but is not offered to the model.
   */
  getListableTools(): RegisteredTool[] {
    return this.getAllTools().filter(isListable);
  }

  /**
   * Count how many tools share a given name across all orgs/connectors.
   * Used by McpServerService to decide whether a tool name is already
   * exposed in the upstream MCP library's (single-tenant) registry.
   */
  countByName(name: string): number {
    return this.toolsByName.get(name)?.size ?? 0;
  }

  /**
   * How many tools each connector has in the registry. Compared against the
   * database by McpServerService.catchUpRegistry to find connectors whose
   * tool set changed without this process hearing about it.
   */
  countByConnector(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const [connectorId, tools] of this.toolsByConnector) {
      counts.set(connectorId, tools.size);
    }
    return counts;
  }

  /**
   * Get the count of registered tools.
   */
  getToolCount(): number {
    return this.toolsById.size;
  }
}
