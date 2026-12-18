import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { RolesService } from '../roles/roles.service';
import { KgStaticService } from './kg-static.service';
import { memberContributes } from './kg-learning.service';
import { type FolderAccess } from '../knowledge-folders/knowledge-folders.service';
import { KgObservationalService } from './kg-observational.service';
import { KgLlmService } from './kg-llm.service';
import { dbPoolUnderPressure, positiveIntEnv } from './kg-load';
import { skillVisibility } from './kg-skill.service';

/**
 * Graph nodes as a caller whose roles limit tools may read them.
 *
 * A connector is in a caller's scope as soon as their roles allow one of its
 * tools, and its nodes name every tool that reads or writes the entity. Left
 * as they are, kg_how_to_obtain and the knowledge-graph resource told a member
 * which tools exist beyond their role. So each node keeps only the allowed
 * tool names, and a node whose tools are all denied is dropped (with its
 * edges, since both ends of an edge must be in scope): the caller cannot reach
 * that entity. A node no tool names (curated by hand) stays.
 *
 * `allowed` null or undefined means the roles limit nothing: unchanged.
 */
export function narrowToAllowedTools<T extends { toolNames: unknown }>(
  nodes: T[],
  allowed: ReadonlySet<string> | null | undefined,
): T[] {
  if (!allowed) return nodes;
  const out: T[] = [];
  for (const node of nodes) {
    const names = Array.isArray(node.toolNames) ? (node.toolNames as string[]) : [];
    if (names.length === 0) {
      out.push(node);
      continue;
    }
    const kept = names.filter((name) => allowed.has(name));
    if (kept.length > 0) out.push({ ...node, toolNames: kept });
  }
  return out;
}

@Injectable()
export class KgService {
  private readonly logger = new Logger(KgService.name);
  // Per-org cooldown between auto-triggered observational ingests. A burst of
  // tool calls then triggers at most one ingest per window (bounds cost under
  // multi-tenant load). Falls back to an in-memory map when Redis is absent.
  //
  // The ingest runs in the same process as every MCP request and reads tool
  // results back from the database with dozens of sequential queries. At 45 s
  // per org it made about 40 % of all database statements on Cloud (Dec 2026)
  // and held pool connections while the event loop was slow, so user requests
  // queued behind it (pool 30/30 busy, 115 waiting, requests up to 166 s).
  private readonly observeCooldownSec = positiveIntEnv('KG_OBSERVE_COOLDOWN_SEC', 300);
  // Auto-triggered ingests running at once in this process. Each one holds at
  // most one pool connection at a time, so this bounds what the background
  // work can take from requests. The cron calls the ingest directly.
  private readonly observeMaxConcurrent = positiveIntEnv('KG_OBSERVE_MAX_CONCURRENT', 2);
  private observeRunning = 0;
  private readonly localObserveAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly roles: RolesService,
    private readonly staticSvc: KgStaticService,
    private readonly observationalSvc: KgObservationalService,
    private readonly llmSvc: KgLlmService,
  ) {}

  /**
   * Connectors the user is allowed to see in the graph. ADMIN / unrestricted
   * users see all of the org's connectors; a user with a restricted mcpRole
   * sees only connectors that expose at least one tool they're permitted to use.
   * Returns null = no restriction.
   */
  private async visibleConnectorIds(
    organizationId: string,
    userId: string,
  ): Promise<string[] | null> {
    const allowedToolIds = await this.roles.getAllowedToolIds(
      userId,
      organizationId,
    );
    if (allowedToolIds === null) return null;
    if (allowedToolIds.length === 0) return [];
    const tools = await this.prisma.mcpTool.findMany({
      where: { id: { in: allowedToolIds }, connector: { organizationId } },
      select: { connectorId: true },
      distinct: ['connectorId'],
    });
    return tools.map((t) => t.connectorId);
  }

  isEnabled(organizationId: string): Promise<boolean> {
    return this.staticSvc.isEnabled(organizationId);
  }

  async getSettings(organizationId: string) {
    const [enabled, llmEnabled, captureIntent, autoExtend, skillAutoApply, edgeAutoApply] =
      await Promise.all([
        this.staticSvc.isEnabled(organizationId),
        this.staticSvc.getFlag(organizationId, 'kg_llm_enabled', false),
        this.staticSvc.getFlag(organizationId, 'kg_capture_intent', false),
        this.staticSvc.getFlag(organizationId, 'kg_llm_auto', false),
        this.staticSvc.getFlag(organizationId, 'kg_skill_auto_apply', false),
        this.staticSvc.getFlag(organizationId, 'kg_edge_auto_apply', false),
      ]);
    return {
      enabled,
      llmEnabled,
      llmAvailable: this.llmSvc.globallyAvailable(),
      // Whether the scheduled job that reads `autoExtend` runs on this
      // instance (KG_LLM_CRON_ENABLED). Without it the switch does nothing,
      // so the dashboard does not offer it.
      scheduledAvailable: this.llmSvc.scheduledAvailable(),
      captureIntent,
      // Scheduled AI extension of graph + skills from captured intents.
      autoExtend,
      // Auto-apply skills learned from fixed errors once seen often enough.
      // Skills a model generates always wait for review.
      skillAutoApply,
      // Auto-apply high-confidence AI-suggested graph connections (no extra AI cost —
      // it only changes the status of edges the enrichment pass already produced).
      edgeAutoApply,
    };
  }

  async updateSettings(
    organizationId: string,
    body: {
      enabled?: boolean;
      llmEnabled?: boolean;
      captureIntent?: boolean;
      autoExtend?: boolean;
      skillAutoApply?: boolean;
      edgeAutoApply?: boolean;
    },
  ) {
    if (typeof body.enabled === 'boolean') {
      await this.staticSvc.setEnabled(organizationId, body.enabled);
    }
    if (typeof body.llmEnabled === 'boolean') {
      await this.staticSvc.setFlag(organizationId, 'kg_llm_enabled', body.llmEnabled);
    }
    if (typeof body.captureIntent === 'boolean') {
      await this.staticSvc.setFlag(organizationId, 'kg_capture_intent', body.captureIntent);
    }
    if (typeof body.autoExtend === 'boolean') {
      await this.staticSvc.setFlag(organizationId, 'kg_llm_auto', body.autoExtend);
    }
    if (typeof body.skillAutoApply === 'boolean') {
      await this.staticSvc.setFlag(organizationId, 'kg_skill_auto_apply', body.skillAutoApply);
    }
    if (typeof body.edgeAutoApply === 'boolean') {
      await this.staticSvc.setFlag(organizationId, 'kg_edge_auto_apply', body.edgeAutoApply);
    }
    return this.getSettings(organizationId);
  }

  /** Run the optional LLM enrichment pass (under the rebuild lock). */
  async enrich(organizationId: string) {
    const lockKey = `kg_enrich_lock:${organizationId}`;
    const locked = this.redis.isConnected && (await this.redis.incr(lockKey)) > 1;
    if (locked) throw new ConflictException('An AI enrichment is already running.');
    if (this.redis.isConnected) await this.redis.expire(lockKey, 120);
    try {
      return await this.llmSvc.enrich(organizationId, { force: true });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // Model or transport failure (e.g. a reply that is not valid JSON):
      // nothing was written, so tell the user to retry instead of a raw 500.
      this.logger.warn(`KG LLM enrich failed for ${organizationId}: ${(error as Error)?.message?.slice(0, 200)}`);
      throw new BadGatewayException('The AI model did not return a usable answer. Please try again.');
    } finally {
      if (this.redis.isConnected) await this.redis.del(lockKey);
    }
  }

  /**
   * Whether this caller's tool calls capture intent (used by the MCP path):
   * the workspace switch, overridden per member by an admin and by the
   * member's own opt-out. A caller without a member identity never does.
   */
  captureIntentEnabled(organizationId: string, userId?: string | null): Promise<boolean> {
    return memberContributes(this.prisma, this.staticSvc, organizationId, userId);
  }

  /**
   * Opportunistically refresh the observational layer after tool traffic, so
   * the graph grows from real usage without depending on a cron (matters for
   * self-host, and keeps the UI fresh). Debounced per org and fire-and-forget:
   * never blocks or throws into the caller's request path.
   */
  async scheduleObservationalIngest(organizationId?: string): Promise<void> {
    if (!organizationId) return;
    // Background work gives way to requests: with queries already waiting for
    // a connection, or the allowed ingests already running, skip without
    // starting the cooldown. A later tool call (or the cron) picks the rows up
    // from the watermark, so nothing is lost.
    if (dbPoolUnderPressure()) return;
    if (this.observeRunning >= this.observeMaxConcurrent) return;
    // Take the slot before the first await, so concurrent callers see it.
    this.observeRunning++;
    let started = false;
    try {
      // Per-org cooldown. Redis: first caller in the window sets the key (TTL);
      // later callers see count>1 and back off. In-memory fallback otherwise.
      if (this.redis.isConnected) {
        const key = `kg_observe_cooldown:${organizationId}`;
        const count = await this.redis.incr(key);
        if (count === 1) await this.redis.expire(key, this.observeCooldownSec);
        if (count > 1) return;
      } else {
        const now = Date.now();
        const last = this.localObserveAt.get(organizationId) ?? 0;
        if (now - last < this.observeCooldownSec * 1000) return;
        this.localObserveAt.set(organizationId, now);
      }
      // Detached: do not await. ingestOrganization is gated by kg_enabled and
      // is idempotent (per-connector watermark).
      started = true;
      void this.observationalSvc
        .ingestOrganization(organizationId)
        .catch((e) =>
          this.logger.warn(
            `KG observational auto-ingest failed for ${organizationId}: ${e.message}`,
          ),
        )
        .finally(() => {
          this.observeRunning--;
        });
    } catch {
      return; // cooldown bookkeeping must never break the caller
    } finally {
      if (!started) this.observeRunning--;
    }
  }

  /** Full graph for an org, RBAC-filtered, ready for the UI. */
  async getGraph(organizationId: string, userId: string) {
    if (!(await this.staticSvc.isEnabled(organizationId))) {
      return { nodes: [], edges: [], lastBuiltAt: null, enabled: false };
    }
    const visible = await this.visibleConnectorIds(organizationId, userId);

    const nodes = await this.prisma.kgNode.findMany({
      where: {
        organizationId,
        ...(visible ? { connectorId: { in: visible } } : {}),
      },
      select: {
        id: true,
        entity: true,
        label: true,
        description: true,
        connectorId: true,
        fields: true,
        toolNames: true,
        source: true,
        confidence: true,
        observations: true,
        connector: { select: { name: true } },
      },
      orderBy: { entity: 'asc' },
    });

    const nodeIds = nodes.map((n) => n.id);
    const edges = nodeIds.length
      ? await this.prisma.kgEdge.findMany({
          where: {
            organizationId,
            status: { not: 'rejected' },
            sourceNodeId: { in: nodeIds },
            targetNodeId: { in: nodeIds },
          },
          select: {
            id: true,
            sourceNodeId: true,
            targetNodeId: true,
            kind: true,
            matchKey: true,
            note: true,
            source: true,
            confidence: true,
            observations: true,
            isManual: true,
            status: true,
          },
        })
      : [];

    const state = await this.prisma.kgConnectorState.aggregate({
      where: { organizationId },
      _max: { lastStaticAt: true, lastObservedAt: true },
    });

    return {
      nodes: nodes.map((n) => ({
        id: n.id,
        entity: n.entity,
        label: n.label,
        description: n.description,
        connectorId: n.connectorId,
        connectorName: n.connector?.name ?? null,
        fields: n.fields,
        toolNames: n.toolNames,
        source: n.source,
        confidence: n.confidence,
        observations: n.observations,
      })),
      edges,
      lastBuiltAt: state._max.lastStaticAt ?? state._max.lastObservedAt ?? null,
      enabled: true,
    };
  }

  async stats(organizationId: string) {
    const [nodes, edges, suggested] = await Promise.all([
      this.prisma.kgNode.count({ where: { organizationId } }),
      this.prisma.kgEdge.count({ where: { organizationId, status: { not: 'rejected' } } }),
      this.prisma.kgEdge.count({ where: { organizationId, status: 'suggested' } }),
    ]);
    return { nodes, edges, suggested };
  }

  /** Rebuild the whole org graph (static + observational) under a per-org lock. */
  async rebuild(organizationId: string) {
    if (!(await this.staticSvc.isEnabled(organizationId))) {
      throw new ConflictException('The knowledge graph is disabled for this workspace.');
    }
    const lockKey = `kg_rebuild_lock:${organizationId}`;
    const locked =
      this.redis.isConnected && (await this.redis.incr(lockKey)) > 1;
    if (locked) {
      throw new ConflictException('A graph rebuild is already running for this workspace.');
    }
    if (this.redis.isConnected) await this.redis.expire(lockKey, 120);
    try {
      const staticResult = await this.staticSvc.syncOrganization(organizationId, { force: true });
      const obs = await this.observationalSvc.ingestOrganization(organizationId);
      return { ...staticResult, ...obs };
    } finally {
      if (this.redis.isConnected) await this.redis.del(lockKey);
    }
  }

  /**
   * Create a custom entity by hand, attached to a chosen connector (so it stays
   * tenant-scoped, is served to the MCP servers that use that connector, and
   * survives rebuilds — STATIC sweeps never touch MANUAL nodes). Lets a workspace
   * model concepts its tool names don't surface, and link them to real entities.
   */
  async createNode(
    organizationId: string,
    body: { connectorId: string; label: string; entity?: string; description?: string },
  ) {
    if (!body.connectorId) {
      throw new ForbiddenException('A connector is required for a manual entity.');
    }
    const connector = await this.prisma.connector.findUnique({
      where: { id: body.connectorId },
      select: { organizationId: true },
    });
    if (!connector || connector.organizationId !== organizationId) {
      throw new NotFoundException('Connector not found.');
    }
    const label = (body.label || '').trim().slice(0, 200);
    if (!label) throw new ConflictException('A label is required.');
    const entity =
      ((body.entity || label)
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 80)) || 'entity';

    const exists = await this.prisma.kgNode.findUnique({
      where: {
        organizationId_connectorId_entity: {
          organizationId,
          connectorId: body.connectorId,
          entity,
        },
      },
      select: { id: true },
    });
    if (exists) {
      throw new ConflictException('An entity with that name already exists for this connector.');
    }
    return this.prisma.kgNode.create({
      data: {
        organizationId,
        connectorId: body.connectorId,
        entity,
        label,
        description:
          typeof body.description === 'string' ? body.description.slice(0, 2000) : null,
        source: 'MANUAL',
        confidence: 1,
      },
    });
  }

  async createManualEdge(
    organizationId: string,
    body: { sourceNodeId: string; targetNodeId: string; kind?: string; note?: string },
  ) {
    if (!body.sourceNodeId || !body.targetNodeId || body.sourceNodeId === body.targetNodeId) {
      throw new ForbiddenException('Invalid source/target.');
    }
    const count = await this.prisma.kgNode.count({
      where: { organizationId, id: { in: [body.sourceNodeId, body.targetNodeId] } },
    });
    if (count !== 2) throw new NotFoundException('Node not found in this workspace.');

    const note = typeof body.note === 'string' ? body.note.slice(0, 1000) : undefined;
    return this.prisma.kgEdge.upsert({
      where: {
        organizationId_sourceNodeId_targetNodeId_kind: {
          organizationId,
          sourceNodeId: body.sourceNodeId,
          targetNodeId: body.targetNodeId,
          kind: body.kind || 'same_identity',
        },
      },
      create: {
        organizationId,
        sourceNodeId: body.sourceNodeId,
        targetNodeId: body.targetNodeId,
        kind: body.kind || 'same_identity',
        source: 'MANUAL',
        confidence: 1,
        isManual: true,
        status: 'active',
        note,
      },
      update: {
        source: 'MANUAL',
        isManual: true,
        status: 'active',
        confidence: 1,
        ...(note !== undefined ? { note } : {}),
      },
    });
  }

  /**
   * Edit an edge: confirm/reject (status), retype (kind), or add a human
   * description (note) that the MCP-served graph then exposes to AI clients.
   * Editing marks the edge MANUAL so later rebuilds never silently overwrite it.
   */
  async updateEdge(
    organizationId: string,
    edgeId: string,
    body: {
      status?: 'active' | 'rejected' | 'suggested';
      kind?: string;
      note?: string | null;
      matchKey?: string | null;
    },
  ) {
    const edge = await this.prisma.kgEdge.findUnique({
      where: { id: edgeId },
      select: { organizationId: true, kind: true, sourceNodeId: true, targetNodeId: true },
    });
    if (!edge || edge.organizationId !== organizationId) {
      throw new NotFoundException('Edge not found.');
    }

    // Retyping changes the (org, source, target, kind) identity — guard the
    // unique constraint so a clash surfaces as a clear 409 rather than a 500.
    if (body.kind && body.kind !== edge.kind) {
      const clash = await this.prisma.kgEdge.findUnique({
        where: {
          organizationId_sourceNodeId_targetNodeId_kind: {
            organizationId,
            sourceNodeId: edge.sourceNodeId,
            targetNodeId: edge.targetNodeId,
            kind: body.kind,
          },
        },
        select: { id: true },
      });
      if (clash && clash.id !== edgeId) {
        throw new ConflictException('An edge of that kind already exists between these entities.');
      }
    }

    const data: Record<string, unknown> = {};
    if (body.status) data.status = body.status;
    if (body.kind) data.kind = body.kind;
    if (body.note !== undefined) {
      data.note = body.note === null ? null : String(body.note).slice(0, 1000);
      data.isManual = true; // a human curated the rationale
    }
    if (body.matchKey !== undefined) data.matchKey = body.matchKey;
    return this.prisma.kgEdge.update({ where: { id: edgeId }, data });
  }

  /** Backwards-compatible alias used by older callers/tests. */
  setEdgeStatus(organizationId: string, edgeId: string, status: 'active' | 'rejected') {
    return this.updateEdge(organizationId, edgeId, { status });
  }

  /** Edit a node's human-facing label and/or description (served to AI clients). */
  async updateNode(
    organizationId: string,
    nodeId: string,
    body: { label?: string; description?: string | null },
  ) {
    const node = await this.prisma.kgNode.findUnique({
      where: { id: nodeId },
      select: { organizationId: true },
    });
    if (!node || node.organizationId !== organizationId) {
      throw new NotFoundException('Node not found.');
    }
    const data: Record<string, unknown> = {};
    if (typeof body.label === 'string' && body.label.trim()) {
      data.label = body.label.trim().slice(0, 200);
    }
    if (body.description !== undefined) {
      data.description =
        body.description === null ? null : String(body.description).slice(0, 2000);
    }
    return this.prisma.kgNode.update({ where: { id: nodeId }, data });
  }

  /**
   * Delete a node and (via FK cascade) its edges. Note: a STATIC node will be
   * re-created on the next rebuild if its connector still exposes the tools that
   * imply it; deleting is permanent only for OBSERVED/MANUAL noise.
   */
  async deleteNode(organizationId: string, nodeId: string) {
    const node = await this.prisma.kgNode.findUnique({
      where: { id: nodeId },
      select: { organizationId: true },
    });
    if (!node || node.organizationId !== organizationId) {
      throw new NotFoundException('Node not found.');
    }
    await this.prisma.kgNode.delete({ where: { id: nodeId } });
    return { ok: true };
  }

  /**
   * Answer "how do I obtain / what relates to X" — the payload behind the
   * MCP-exposed system tool. X is an entity or a parameter name (e.g.
   * "customer_id", "order").
   *
   * When `opts.connectorIds` is given (the per-server MCP path), the graph is
   * scoped to ONLY those connectors so an AI client sees its own server's
   * entities, never the whole org. Human descriptions on nodes/edges and the
   * org's applied skills are included so the client can act on curated context.
   */
  async lookup(
    organizationId: string,
    query: string,
    opts?: {
      connectorIds?: string[];
      mcpServerId?: string;
      folders?: FolderAccess | null;
      /**
       * Names of the tools the caller's roles allow, when roles limit them
       * (see `narrowToAllowedTools`). null or absent narrows nothing.
       */
      allowedToolNames?: ReadonlySet<string> | null;
    },
  ) {
    const scope = opts?.connectorIds
      ? { connectorId: { in: opts.connectorIds.length ? opts.connectorIds : ['__none__'] } }
      : {};

    const skills = await this.scopedSkills(organizationId, opts);
    const q = (query || '').toLowerCase().trim().replace(/\s+/g, '_');
    if (!q) return { query, entities: [], howToObtain: [], relatedTo: [], skills };

    const nodes = narrowToAllowedTools(
      await this.prisma.kgNode.findMany({
        where: { organizationId, ...scope },
        select: {
          id: true,
          entity: true,
          label: true,
          description: true,
          fields: true,
          toolNames: true,
        },
      }),
      opts?.allowedToolNames,
    );
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const nodeIds = new Set(nodes.map((n) => n.id));
    const label = (id: string) => byId.get(id)?.label ?? '?';
    const tools = (id: string) => (byId.get(id)?.toolNames as string[] | undefined) ?? [];

    // Only edges whose BOTH endpoints are in scope (so cross-server entities
    // never leak through a shared org graph).
    const allEdges = await this.prisma.kgEdge.findMany({
      where: { organizationId, status: 'active' },
      select: { sourceNodeId: true, targetNodeId: true, kind: true, matchKey: true, note: true },
    });
    const edges = allEdges.filter(
      (e) => nodeIds.has(e.sourceNodeId) && nodeIds.has(e.targetNodeId),
    );

    const matchedEntities = nodes
      .filter(
        (n) =>
          n.entity === q ||
          n.entity.includes(q) ||
          (n.fields as Array<{ name: string }>).some((f) => f.name.toLowerCase() === q),
      )
      .map((n) => ({
        entity: n.entity,
        label: n.label,
        ...(n.description ? { description: n.description } : {}),
        tools: tools(n.id),
      }));

    // Tools that PRODUCE the requested key/entity (edges whose match key is q,
    // or that point at the requested entity).
    const howToObtain = edges
      .filter((e) => e.matchKey?.toLowerCase() === q || label(e.targetNodeId).toLowerCase() === q)
      .map((e) => ({
        field: e.matchKey ?? q,
        fromEntity: label(e.sourceNodeId),
        toEntity: label(e.targetNodeId),
        kind: e.kind,
        ...(e.note ? { description: e.note } : {}),
        viaTools: tools(e.sourceNodeId).slice(0, 8),
      }));

    const relatedTo = edges
      .filter((e) => matchedEntities.some((m) => m.label === label(e.sourceNodeId) || m.label === label(e.targetNodeId)))
      .map((e) => ({
        from: label(e.sourceNodeId),
        to: label(e.targetNodeId),
        kind: e.kind,
        matchKey: e.matchKey,
        ...(e.note ? { description: e.note } : {}),
      }));

    return { query, entities: matchedEntities, howToObtain, relatedTo: relatedTo.slice(0, 25), skills };
  }

  /**
   * The graph as a Markdown map, for the per-server MCP resource
   * `anythingmcp://server/<id>/knowledge-graph`.
   *
   * Same scope as lookup(): only entities of the given connectors, only active
   * edges with BOTH ends in scope, and the skills applied to this server or to
   * those connectors. The caller passes the connectors the requesting user may
   * actually use, so a role that denies a connector never sees its entities.
   * Bounded, because a client attaches the whole resource to the model's
   * context; kg_how_to_obtain answers the long tail.
   */
  async describeForResource(
    organizationId: string,
    opts: {
      connectorIds: string[];
      mcpServerId?: string;
      serverName?: string;
      folders?: FolderAccess | null;
      /** As in lookup(): the tool names the caller's roles allow, or null. */
      allowedToolNames?: ReadonlySet<string> | null;
    },
  ): Promise<string> {
    const MAX_ENTITIES = 150;
    const MAX_RELATIONS = 250;
    const MAX_TOOLS = 6;
    const MAX_FIELDS = 8;

    const title = `# Knowledge graph${opts.serverName ? ` for ${opts.serverName}` : ''}`;
    const intro =
      'How the data behind the tools on this MCP server fits together: which entities each ' +
      'connector exposes, which tools read or write them, and which values connect one entity ' +
      'to another. Use it to plan a chain of tool calls. For a single entity or parameter, ' +
      'the kg_how_to_obtain tool gives the same information on demand.';

    const [allNodes, skills] = await Promise.all([
      opts.connectorIds.length
        ? this.prisma.kgNode.findMany({
            where: { organizationId, connectorId: { in: opts.connectorIds } },
            select: {
              id: true,
              entity: true,
              label: true,
              description: true,
              fields: true,
              toolNames: true,
              connector: { select: { name: true } },
            },
            orderBy: [{ observations: 'desc' }, { entity: 'asc' }],
          })
        : Promise.resolve([]),
      this.scopedSkills(organizationId, {
        connectorIds: opts.connectorIds,
        mcpServerId: opts.mcpServerId,
        folders: opts.folders,
      }),
    ]);
    const nodes = narrowToAllowedTools(allNodes, opts.allowedToolNames);

    if (nodes.length === 0) {
      return [
        title,
        '',
        intro,
        '',
        '_The graph has no entities for the connectors you can use on this server yet. ' +
          'It fills in as connectors are synced and used._',
      ].join('\n');
    }

    const nodeIds = nodes.map((n) => n.id);
    const edges = await this.prisma.kgEdge.findMany({
      where: {
        organizationId,
        status: 'active',
        sourceNodeId: { in: nodeIds },
        targetNodeId: { in: nodeIds },
      },
      select: { sourceNodeId: true, targetNodeId: true, kind: true, matchKey: true, note: true },
      orderBy: [{ confidence: 'desc' }, { observations: 'desc' }],
      take: MAX_RELATIONS + 1,
    });

    const byId = new Map(nodes.map((n) => [n.id, n]));
    const name = (id: string) => {
      const n = byId.get(id);
      return n ? `${n.label} (${n.connector?.name ?? 'unknown connector'})` : '?';
    };
    const oneLine = (text: string, max = 160) => {
      const flat = text.replace(/\s+/g, ' ').trim();
      return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    };
    const KIND: Record<string, string> = {
      references: 'refers to',
      produces_consumes: 'feeds',
      same_identity: 'is the same record as',
      related: 'is used together with',
    };

    const shown = nodes.slice(0, MAX_ENTITIES);
    const out: string[] = [title, '', intro, '', `## Entities (${nodes.length})`, ''];
    for (const n of shown) {
      const tools = ((n.toolNames as string[] | null) ?? []).slice(0, MAX_TOOLS);
      const fields = ((n.fields as Array<{ name: string }> | null) ?? [])
        .map((f) => f?.name)
        .filter(Boolean)
        .slice(0, MAX_FIELDS);
      const parts = [`- **${n.label}** (${n.connector?.name ?? 'unknown connector'})`];
      if (n.description) parts.push(`: ${oneLine(n.description)}`);
      out.push(parts.join(''));
      if (tools.length) out.push(`  - tools: ${tools.map((t) => `\`${t}\``).join(', ')}`);
      if (fields.length) out.push(`  - key fields: ${fields.map((f) => `\`${f}\``).join(', ')}`);
    }
    if (nodes.length > shown.length) {
      out.push('', `_${nodes.length - shown.length} more entities not listed; ask kg_how_to_obtain about them._`);
    }

    out.push('', `## How they connect (${Math.min(edges.length, MAX_RELATIONS)}${edges.length > MAX_RELATIONS ? '+' : ''})`, '');
    if (edges.length === 0) {
      out.push('_No confirmed connections between these entities yet._');
    }
    for (const e of edges.slice(0, MAX_RELATIONS)) {
      const via = e.matchKey ? ` via \`${e.matchKey}\`` : '';
      const note = e.note ? `: ${oneLine(e.note, 120)}` : '';
      out.push(`- ${name(e.sourceNodeId)} ${KIND[e.kind] ?? e.kind} ${name(e.targetNodeId)}${via}${note}`);
    }

    if (skills.length) {
      out.push('', `## Workspace skills (${skills.length})`, '');
      for (const sk of skills) {
        out.push(`- **${sk.title}** (\`${sk.id}\`)${sk.whenToUse ? `: ${oneLine(sk.whenToUse)}` : ''}`);
      }
      out.push('', 'Read a skill in full with `skill_get` and its id.');
    }
    return out.join('\n');
  }

  /** Applied skills for the scope (server-wide skills + assigned connectors'). */
  private async scopedSkills(
    organizationId: string,
    opts?: { connectorIds?: string[]; mcpServerId?: string; folders?: FolderAccess | null },
  ) {
    const or: any[] = [];
    if (opts?.mcpServerId) or.push({ mcpServerId: opts.mcpServerId });
    if (opts?.connectorIds?.length) or.push({ connectorId: { in: opts.connectorIds } });
    const rows = await this.prisma.kgSkillSuggestion.findMany({
      where: {
        organizationId,
        status: 'applied',
        ...(or.length ? { OR: or } : {}),
        // Skills in folders limited to roles the caller lacks stay out, and
        // a member's draft is served to that member only (whatever its folder).
        AND: [skillVisibility(opts?.folders)],
      },
      select: { id: true, title: true, whenToUse: true },
      take: 25,
    });
    return rows.map((r) => ({ id: r.id, title: r.title, whenToUse: r.whenToUse }));
  }

  async deleteEdge(organizationId: string, edgeId: string) {
    const edge = await this.prisma.kgEdge.findUnique({
      where: { id: edgeId },
      select: { organizationId: true },
    });
    if (!edge || edge.organizationId !== organizationId) {
      throw new NotFoundException('Edge not found.');
    }
    await this.prisma.kgEdge.delete({ where: { id: edgeId } });
    return { ok: true };
  }
}
