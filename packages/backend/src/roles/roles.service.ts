import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { USAGE_ANALYTICS_BASE_URL, USAGE_ANALYTICS_CONNECTOR_TYPE } from '../usage-analytics/usage-analytics-builtins';

/** The built-in Usage Analytics connector, whose tools always need a role. */
const USAGE_ANALYTICS_CONNECTOR = { type: USAGE_ANALYTICS_CONNECTOR_TYPE, baseUrl: USAGE_ANALYTICS_BASE_URL } as const;

export interface ToolRateLimits {
  callsPerMinute: number | null;
  callsPerHour: number | null;
}

interface LimitPresence {
  expiresAt: number;
  value: Promise<boolean>;
}

/** One MCP role assignment as the dashboard shows it. */
export interface MemberRoleAssignment {
  roleId: string;
  roleName: string;
  /** 'manual' = set by an admin; anything else comes from an IdP group sync. */
  source: string;
  /** True for a grant with no organization: it applies in every workspace. */
  global: boolean;
}

export interface MemberRoleSummary {
  id: string;
  email: string;
  name: string | null;
  /** Workspace role (ADMIN, EDITOR, VIEWER). */
  role: string;
  active: boolean;
  roles: MemberRoleAssignment[];
  /** Connectors the roles reach; null when roles do not limit the member. */
  connectors: Array<{ id: string; name: string }> | null;
}

const LIMIT_PRESENCE_TTL_MS = 5_000;
const MAX_LIMIT_PRESENCE_ENTRIES = 1_000;

@Injectable()
export class RolesService {
  private readonly logger = new Logger(RolesService.name);
  private readonly limitPresence = new Map<string, LimitPresence>();

  constructor(private readonly prisma: PrismaService) {}

  async findAll(organizationId?: string) {
    const roles = await this.prisma.role.findMany({
      where: organizationId
        ? { OR: [{ organizationId }, { isSystem: true }] }
        : undefined,
      include: {
        _count: { select: { toolAccess: true } },
      },
      orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
    });

    // `_count.users` cannot come from the relation: `user_roles` is unique on
    // (user, role, SOURCE), so one person holding a role both manually and via
    // an IdP sync counts twice. Count DISTINCT users instead. Roles per org are
    // few, so one query and a Set is cheaper than a raw aggregate.
    const assignments = await this.prisma.userRoleAssignment.findMany({
      where: { roleId: { in: roles.map((r) => r.id) } },
      select: { roleId: true, userId: true },
    });
    const usersByRole = new Map<string, Set<string>>();
    for (const a of assignments) {
      const set = usersByRole.get(a.roleId) ?? new Set<string>();
      set.add(a.userId);
      usersByRole.set(a.roleId, set);
    }

    return roles.map((r) => ({
      ...r,
      _count: {
        ...r._count,
        users: usersByRole.get(r.id)?.size ?? 0,
      },
    }));
  }

  async findById(id: string) {
    return this.prisma.role.findUnique({
      where: { id },
      include: {
        toolAccess: {
          include: { tool: { select: { id: true, name: true, connector: { select: { name: true } } } } },
        },
        _count: { select: { toolAccess: true } },
      },
    });
  }

  /**
   * Like findById, but only returns the role if it belongs to the given
   * organization (or is a system role visible to all). Use this from any
   * controller that resolves a role from a user-supplied id.
   */
  async findByIdForOrg(id: string, organizationId: string) {
    return this.prisma.role.findFirst({
      where: {
        id,
        OR: [{ organizationId }, { isSystem: true }],
      },
      include: {
        toolAccess: {
          include: { tool: { select: { id: true, name: true, connector: { select: { name: true } } } } },
        },
        _count: { select: { toolAccess: true } },
      },
    });
  }

  async create(data: { name: string; description?: string; organizationId?: string }) {
    return this.prisma.role
      .create({
        data: { name: data.name, description: data.description, organizationId: data.organizationId },
      })
      .catch((err) => rethrowDuplicateName(err, data.name));
  }

  async update(id: string, organizationId: string, data: { name?: string; description?: string }) {
    const result = await this.prisma.role
      .updateMany({
        where: { id, organizationId },
        data,
      })
      .catch((err) => rethrowDuplicateName(err, data.name));
    if (result.count === 0) return null;
    return this.prisma.role.findUnique({ where: { id } });
  }

  async delete(id: string, organizationId: string) {
    // Only delete the role if it belongs to the given organization
    const role = await this.prisma.role.findFirst({
      where: { id, organizationId },
      select: { id: true },
    });
    if (!role) return false;
    // Unassign users first
    await this.prisma.user.updateMany({
      where: { mcpRoleId: id },
      data: { mcpRoleId: null },
    });
    await this.prisma.role.delete({ where: { id } });
    this.limitPresence.delete(organizationId);
    return true;
  }

  // ── Tool access management ────────────────────────────────────────────────

  async getToolAccess(roleId: string) {
    return this.prisma.toolRoleAccess.findMany({
      where: { roleId },
      include: { tool: { select: { id: true, name: true, description: true, connector: { select: { id: true, name: true } } } } },
    });
  }

  async setToolAccess(roleId: string, toolIds: string[], organizationId: string) {
    const uniqueIds = [...new Set(toolIds)];
    await this.prisma.$transaction(async (tx) => {
      const role = await tx.role.findFirst({
        where: { id: roleId, OR: [{ organizationId }, { isSystem: true }] },
        select: { isSystem: true },
      });
      if (!role) throw new NotFoundException('Role not found');
      if (role.isSystem) throw new ForbiddenException('Cannot modify tool access on a system role');

      if (uniqueIds.length > 0) {
        const validCount = await tx.mcpTool.count({
          where: { id: { in: uniqueIds }, connector: { organizationId } },
        });
        if (validCount !== uniqueIds.length) {
          throw new BadRequestException('One or more toolIds are not in this organization');
        }
      }

      const existing = await tx.toolRoleAccess.findMany({
        where: { roleId, role: { organizationId } },
        select: { toolId: true },
      });
      const retained = new Set(existing.map((grant) => grant.toolId));
      await tx.toolRoleAccess.deleteMany({
        where: { roleId, role: { organizationId }, toolId: { notIn: uniqueIds } },
      });
      const added = uniqueIds.filter((id) => !retained.has(id));
      if (added.length > 0) {
        await tx.toolRoleAccess.createMany({
          data: added.map((toolId) => ({ roleId, toolId })),
          skipDuplicates: true,
        });
      }
    });
    this.limitPresence.delete(organizationId);
  }

  async setToolRateLimits(
    roleId: string,
    toolId: string,
    organizationId: string,
    limits: Partial<ToolRateLimits>,
  ) {
    const result = await this.prisma.toolRoleAccess.updateMany({
      where: {
        roleId,
        toolId,
        role: { organizationId, isSystem: false },
        tool: { connector: { organizationId } },
      },
      data: limits,
    });
    if (result.count === 0) throw new NotFoundException('Tool grant not found');
    this.limitPresence.delete(organizationId);
    return { message: 'Tool rate limits updated' };
  }

  /**
   * Most workspaces have no limits. Cache one cheap, tenant-scoped existence
   * probe so cached absence skips membership and per-tool policy queries.
   * Cache the pending promise too, to coalesce simultaneous first calls.
   * Local edits invalidate immediately; other replicas refresh within 5s.
   */
  private hasToolRateLimits(organizationId: string): Promise<boolean> {
    const cached = this.limitPresence.get(organizationId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if (this.limitPresence.size >= MAX_LIMIT_PRESENCE_ENTRIES) {
      const oldest = this.limitPresence.keys().next().value;
      if (oldest !== undefined) this.limitPresence.delete(oldest);
    }
    const entry: LimitPresence = {
      expiresAt: Date.now() + LIMIT_PRESENCE_TTL_MS,
      value: this.prisma.toolRoleAccess.findFirst({
        where: {
          tool: { connector: { organizationId } },
          role: { OR: [{ organizationId }, { isSystem: true }] },
          OR: [{ callsPerMinute: { not: null } }, { callsPerHour: { not: null } }],
        },
        select: { id: true },
      }).then((row) => row !== null).catch((error: unknown) => {
        if (this.limitPresence.get(organizationId) === entry) this.limitPresence.delete(organizationId);
        throw error;
      }),
    };
    // A late response cannot repopulate this entry after an edit invalidates it.
    this.limitPresence.set(organizationId, entry);
    return entry.value;
  }

  /**
   * Policy only; authorization remains with getAllowedToolIds and the caller.
   * Resolve EACH window independently: max wins, null is unlimited. For example
   * (100/min, 200/h) + (10/min, 10,000/h) becomes (100/min, 10,000/h).
   */
  async getToolRateLimits(
    userId: string,
    organizationId: string,
    toolId: string,
  ): Promise<ToolRateLimits | null> {
    if (!(await this.hasToolRateLimits(organizationId))) return null;
    const membership = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { role: true, deactivatedAt: true },
    });
    // In particular, org ADMINs are unrestricted, even if they hold MCP roles.
    if (!membership || membership.deactivatedAt || membership.role === 'ADMIN') return null;

    const grants = await this.prisma.toolRoleAccess.findMany({
      where: {
        toolId,
        tool: { connector: { organizationId } },
        role: {
          OR: [{ organizationId }, { isSystem: true }],
          assignments: {
            some: { userId, OR: [{ organizationId }, { organizationId: null }] },
          },
        },
      },
      select: { callsPerMinute: true, callsPerHour: true },
    });
    // Includes legacy unrestricted members with no roles. Do not invent a
    // per-tool budget for callers who get no policy from a granting role.
    if (grants.length === 0) return null;
    const resolve = (field: keyof ToolRateLimits): number | null =>
      grants.some((grant) => grant[field] === null)
        ? null
        : Math.max(...grants.map((grant) => grant[field]!));
    return { callsPerMinute: resolve('callsPerMinute'), callsPerHour: resolve('callsPerHour') };
  }

  async addToolAccess(roleId: string, toolId: string) {
    return this.prisma.toolRoleAccess.upsert({
      where: { roleId_toolId: { roleId, toolId } },
      create: { roleId, toolId },
      update: {},
    });
  }

  async removeToolAccess(roleId: string, toolId: string) {
    await this.prisma.toolRoleAccess.deleteMany({
      where: { roleId, toolId },
    });
    // This legacy helper has no workspace argument; a cold presence probe is
    // preferable to retaining a stale flag after revoking the last limit.
    this.limitPresence.clear();
  }

  // ── Tool access query for MCP filtering ───────────────────────────────────

  /**
   * Tool IDs a user may use in the given organization.
   *
   *   null = unrestricted (ADMIN of that org, or no role assigned in an
   *          organization that does not use tool whitelists at all; with the
   *          Usage Analytics connector there, every tool but its own)
   *   []   = the assigned role(s) grant nothing, the caller is unknown / not a
   *          member, or the caller has no role in an organization that DOES
   *          use tool whitelists — always fail closed, never `null`
   *
   * With many-to-many roles the result is the UNION of every assigned role's
   * whitelist.
   *
   * The "no role" case is decided per organization (see the branch below):
   * a workspace that has never created a whitelist keeps the legacy
   * everything-allowed behaviour, while one that governs access with roles
   * treats a user nobody has granted anything as having nothing.
   */
  async getAllowedToolIds(
    userId: string,
    organizationId?: string,
  ): Promise<string[] | null> {
    // SECURITY: `userId` is the `users.id` cuid on every auth path — app JWTs
    // carry it in `sub`, and so do MCP OAuth tokens (LocalOAuthProvider maps
    // the profile `username` to the cuid). There is deliberately NO fallback
    // to `where: { email: userId }`: that turned a mutable, IdP-supplied email
    // into a lookup key for tool authorization, so a token bearing a victim's
    // email would inherit the victim's tool grants.
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, organizationId: true },
    });

    // Unknown principal — fail closed (no tools), never `null`/unrestricted.
    if (!user) return [];

    // SECURITY: `users.role` is only a CACHE of the role in the user's active
    // organization (OrganizationsService refreshes it on switchOrg). Reading it
    // here granted unrestricted tool access across org boundaries: in cloud
    // every self-registered user is ADMIN of their own workspace, so anyone who
    // had ever signed up carried ADMIN in the cache and, when calling a
    // corporate org's /mcp/:serverId where they are merely a VIEWER, matched
    // the `=== 'ADMIN'` bypass below and received EVERY tool — straight past
    // that org's ToolRoleAccess whitelist.
    //
    // The authoritative per-org role lives in organization_members, so resolve
    // against the organization actually being acted on.
    const orgId = organizationId ?? user.organizationId ?? null;
    // An identified principal with no organization context gets no tools. The
    // old fallback to the `users.role` cache is exactly what a deactivated
    // user is left with once their active org is cleared, and it read ADMIN
    // as "everything".
    if (!orgId) return [];

    const membership = await this.prisma.organizationMember.findUnique({
      where: {
        userId_organizationId: { userId, organizationId: orgId },
      },
      select: { role: true, deactivatedAt: true },
    });
    // Not a member, or deactivated — fail closed. The endpoint-level tenant
    // check denies the first case first; this is defense in depth, not the
    // only gate. Deactivation is caught HERE for every MCP path at once.
    if (!membership || membership.deactivatedAt) return [];
    const effectiveRole: string = membership.role;

    // ADMIN of THIS organization always has full access
    if (effectiveRole === 'ADMIN') return null;

    // Every role assigned to the user IN THIS ORG, plus grants with no org,
    // which apply everywhere (that is how an `isSystem` role behaves).
    const assignments = await this.prisma.userRoleAssignment.findMany({
      where: {
        userId,
        ...(orgId
          ? { OR: [{ organizationId: orgId }, { organizationId: null }] }
          : {}),
      },
      select: { roleId: true },
    });

    // Deduplicated in JS rather than with Prisma's `distinct`, which for a
    // non-unique column is emulated client-side anyway — a Set is clearer.
    const roleIds = [...new Set(assignments.map((a) => a.roleId))];

    // No role assigned. Historically this meant "unrestricted", which fails
    // OPEN: a user nobody has granted anything received EVERY tool, and it
    // went unnoticed because `null` also legitimately means "ADMIN". Observed
    // in production on a self-hosted instance.
    //
    // The rule is now decided per organization, with no configuration:
    //   - the org has at least one tool whitelist → it governs access with
    //     roles, so "no role" means "no tools" (fail closed);
    //   - the org has never created a whitelist → nothing to enforce, keep
    //     returning `null` so workspaces that do not use RBAC are untouched.
    // The probe lives INSIDE this branch so anyone holding a role pays nothing.
    if (roleIds.length === 0) {
      if (!(await this.organizationUsesToolWhitelists(orgId))) return this.toolIdsWithoutUsageAnalytics(orgId);
      this.logger.warn(
        `User ${userId} has no role in organization ${orgId}, which uses tool whitelists — ` +
          'denying every tool. Assign them a role, or make them an ADMIN of the organization.',
      );
      return [];
    }

    // UNION of the assigned roles' whitelists: being in more groups can only
    // ever widen access, never narrow it.
    const access = await this.prisma.toolRoleAccess.findMany({
      where: { roleId: { in: roleIds } },
      select: { toolId: true },
    });

    return [...new Set(access.map((a) => a.toolId))];
  }

  /**
   * The capability flags a user has in an organization: the union of their
   * roles' `capabilities` JSON, with any `true` winning. An ADMIN of the org
   * holds every capability (consistent with getAllowedToolIds returning `null`
   * for an admin). Resolves the authoritative per-org role from
   * organization_members, never the JWT cache, and fails closed (no
   * capabilities) for an unknown, non-member or deactivated principal.
   */
  async getCapabilities(
    userId: string,
    organizationId?: string,
  ): Promise<Record<string, boolean>> {
    if (!userId) return {};
    const orgId = organizationId;
    if (!orgId) return {};

    const membership = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId: orgId } },
      select: { role: true, deactivatedAt: true },
    });
    if (!membership || membership.deactivatedAt) return {};
    // Admins hold every current capability.
    if (membership.role === 'ADMIN') return { inlineCode: true };

    const assignments = await this.prisma.userRoleAssignment.findMany({
      where: { userId, OR: [{ organizationId: orgId }, { organizationId: null }] },
      select: { roleId: true },
    });
    const roleIds = [...new Set(assignments.map((a) => a.roleId))];
    if (roleIds.length === 0) return {};

    const roles = await this.prisma.role.findMany({
      where: { id: { in: roleIds } },
      select: { capabilities: true },
    });
    const caps: Record<string, boolean> = {};
    for (const role of roles) {
      const c = role.capabilities as Record<string, unknown> | null;
      if (c && typeof c === 'object') {
        for (const [key, value] of Object.entries(c)) {
          if (value === true) caps[key] = true;
        }
      }
    }
    return caps;
  }

  /**
   * Whether any role OWNED BY this organization has a tool whitelist row.
   *
   * Deliberately scoped to the org's own roles and NOT widened to `isSystem`
   * roles: a single whitelist row on a global role would flip every
   * organization on the instance to fail-closed at once. Both sides are
   * index-covered (`roles` by organizationId, `tool_role_access` by roleId).
   *
   * Rows for the Usage Analytics connector do not count: its tools need a role
   * in every workspace, and giving one person the usage report must not take
   * all tools from every member who has no role.
   */
  private async organizationUsesToolWhitelists(
    organizationId: string,
  ): Promise<boolean> {
    const row = await this.prisma.toolRoleAccess.findFirst({
      where: { role: { organizationId }, tool: { connector: { NOT: USAGE_ANALYTICS_CONNECTOR } } },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * For a member without a role in a workspace without tool whitelists:
   * `null` (every tool), or every tool except those of the Usage Analytics
   * connector (#2249), which only administrators and roles that list them get.
   */
  private async toolIdsWithoutUsageAnalytics(organizationId: string): Promise<string[] | null> {
    const connector = await this.prisma.connector.findFirst({
      where: { organizationId, ...USAGE_ANALYTICS_CONNECTOR },
      select: { id: true },
    });
    if (!connector) return null;
    const tools = await this.prisma.mcpTool.findMany({
      where: { connector: { organizationId, NOT: USAGE_ANALYTICS_CONNECTOR } },
      select: { id: true },
    });
    return tools.map((t) => t.id);
  }

  // ── User role assignment ──────────────────────────────────────────────────

  /**
   * Replaces the user's MANUAL role assignments in one organization.
   *
   * Grants with `source` other than 'manual' — an IdP sync, for instance — are
   * left alone, so an admin editing roles by hand never silently undoes what a
   * group mapping granted, and vice versa.
   *
   * Returns null when the user is not in the org or a role is not visible to
   * it, which the controller turns into a 404.
   */
  async setUserRoles(
    userId: string,
    roleIds: string[],
    organizationId: string,
  ): Promise<{ userId: string; roleIds: string[] } | null> {
    // Membership check against organization_members, not `users.organizationId`
    // — the latter is only the ACTIVE org, so a multi-org user would be
    // editable or not depending on which workspace they happen to be viewing.
    const membership = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { userId: true },
    });
    if (!membership) return null;

    const unique = [...new Set(roleIds)];
    if (unique.length > 0) {
      // Every role must be org-owned or a system role, so an admin cannot
      // attach a role belonging to a different organization.
      const valid = await this.prisma.role.count({
        where: {
          id: { in: unique },
          OR: [{ organizationId }, { isSystem: true }],
        },
      });
      if (valid !== unique.length) return null;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.userRoleAssignment.deleteMany({
        where: { userId, organizationId, source: 'manual' },
      });
      if (unique.length > 0) {
        await tx.userRoleAssignment.createMany({
          data: unique.map((roleId) => ({
            userId,
            roleId,
            organizationId,
            source: 'manual',
          })),
          skipDuplicates: true,
        });
      }
      // Keep the deprecated scalar in step so a rollback to the previous
      // release still sees a sensible value. Lossy by definition — one of N.
      await tx.user.update({
        where: { id: userId },
        data: { mcpRoleId: unique[0] ?? null },
      });
    });

    await this.warnOnEmptyRoles(unique, userId);

    return { userId, roleIds: unique };
  }

  /**
   * @deprecated Single-role adapter kept for the previous API shape. A browser
   * tab holding a stale frontend bundle is the real caller here, since frontend
   * and backend ship in the same container.
   */
  async assignRoleToUser(
    userId: string,
    roleId: string | null,
    organizationId: string,
  ) {
    return this.setUserRoles(userId, roleId ? [roleId] : [], organizationId);
  }

  /**
   * Role ids assigned to a user in an organization, with their provenance.
   * Null when the user is not a member, so an admin cannot read the
   * workspace-independent grants of someone outside their organization.
   */
  async getUserRoles(userId: string, organizationId: string) {
    const membership = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { userId: true },
    });
    if (!membership) return null;
    return this.prisma.userRoleAssignment.findMany({
      where: {
        userId,
        OR: [{ organizationId }, { organizationId: null }],
      },
      select: {
        roleId: true,
        source: true,
        role: { select: { id: true, name: true } },
      },
    });
  }

  /**
   * Every member of an organization with EVERY MCP role they hold there, for
   * the dashboard's role assignment table.
   *
   * Effective tool access is the union of all assignments (see
   * getAllowedToolIds), so showing one of them — the deprecated scalar
   * `users.mcpRoleId` — let an admin believe a member was limited to one role
   * while an IdP-synced or workspace-independent role widened it unseen.
   *
   * `connectors` lists the connectors whose tools the member's roles grant.
   * It is null when roles do not limit the member: an ADMIN of the
   * organization, or a member with no role in an organization that has never
   * created a tool whitelist. A member with no role in an organization that
   * does use whitelists reaches nothing (`[]`), matching getAllowedToolIds.
   */
  async getMemberAssignments(organizationId: string): Promise<MemberRoleSummary[]> {
    const memberships = await this.prisma.organizationMember.findMany({
      where: { organizationId },
      select: {
        role: true,
        deactivatedAt: true,
        user: { select: { id: true, email: true, name: true } },
      },
      orderBy: { joinedAt: 'asc' },
    });
    if (memberships.length === 0) return [];
    const userIds = memberships.map((m) => m.user.id);

    // Same scope as getAllowedToolIds: grants in this organization plus
    // grants with no organization, which apply everywhere.
    const assignments = await this.prisma.userRoleAssignment.findMany({
      where: {
        userId: { in: userIds },
        OR: [{ organizationId }, { organizationId: null }],
      },
      select: {
        userId: true,
        roleId: true,
        source: true,
        organizationId: true,
        role: { select: { name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Tool grants of the assigned roles, limited to this organization's
    // connectors: a tool of another workspace is never reachable from here.
    const roleIds = [...new Set(assignments.map((a) => a.roleId))];
    const grants = roleIds.length
      ? await this.prisma.toolRoleAccess.findMany({
          where: {
            roleId: { in: roleIds },
            tool: { connector: { organizationId } },
          },
          select: {
            roleId: true,
            tool: { select: { connector: { select: { id: true, name: true } } } },
          },
        })
      : [];
    const connectorsByRole = new Map<string, Map<string, string>>();
    for (const g of grants) {
      const map = connectorsByRole.get(g.roleId) ?? new Map<string, string>();
      map.set(g.tool.connector.id, g.tool.connector.name);
      connectorsByRole.set(g.roleId, map);
    }

    const byUser = new Map<string, typeof assignments>();
    for (const a of assignments) {
      const list = byUser.get(a.userId) ?? [];
      list.push(a);
      byUser.set(a.userId, list);
    }

    // Only needed for a non-admin member with no role at all.
    let usesWhitelists: boolean | undefined;

    const result: MemberRoleSummary[] = [];
    for (const m of memberships) {
      const own = byUser.get(m.user.id) ?? [];
      let connectors: Array<{ id: string; name: string }> | null;
      if (m.role === 'ADMIN') {
        connectors = null;
      } else if (own.length === 0) {
        usesWhitelists ??= await this.organizationUsesToolWhitelists(organizationId);
        connectors = usesWhitelists ? [] : null;
      } else {
        const reach = new Map<string, string>();
        for (const a of own) {
          for (const [id, name] of connectorsByRole.get(a.roleId) ?? []) reach.set(id, name);
        }
        connectors = [...reach]
          .map(([id, name]) => ({ id, name }))
          .sort((x, y) => x.name.localeCompare(y.name));
      }
      result.push({
        id: m.user.id,
        email: m.user.email,
        name: m.user.name,
        role: m.role,
        active: m.deactivatedAt === null,
        roles: own.map((a) => ({
          roleId: a.roleId,
          roleName: a.role.name,
          source: a.source,
          global: a.organizationId === null,
        })),
        connectors,
      });
    }
    return result;
  }

  // ── Seed system roles ─────────────────────────────────────────────────────

  // `ensureSystemRoles()` used to live here, seeding a system role named
  // "Full Access" with NO tool access rows. That is the exact inverse of its
  // name: a role with an empty whitelist grants ZERO tools, so assigning it
  // locked the user out of everything.
  //
  // It was never called outside its own spec, which is the only reason it never
  // bit. Removed rather than repaired because the product already has a "full
  // access" state: being an ADMIN of the organization, or — in an organization
  // that has never created a tool whitelist — simply having no role. Once an
  // organization uses whitelists, `getAllowedToolIds` fails closed for a user
  // with no role, so "full access" there is the ADMIN membership, not a role.
  //
  // The lockout shape itself still exists for any hand-made empty role, which
  // is why `setUserRoles` warns about it — see `warnOnEmptyRoles`.

  /**
   * Logs when a user is given a role that grants no tools at all.
   *
   * Not blocked: an admin may legitimately create a role and populate it
   * afterwards. But an empty role denies EVERYTHING, which reads backwards to
   * most people, so it should not happen silently. Note that removing the
   * assignment does not necessarily help either: in an organization that uses
   * tool whitelists a user with no role is denied everything as well (see
   * `getAllowedToolIds`), so the remedy is to add tools to the role.
   */
  private async warnOnEmptyRoles(roleIds: string[], userId: string) {
    if (roleIds.length === 0) return;
    const withTools = await this.prisma.toolRoleAccess.findMany({
      where: { roleId: { in: roleIds } },
      select: { roleId: true },
      distinct: ['roleId'],
    });
    const granting = new Set(withTools.map((t) => t.roleId));
    const empty = roleIds.filter((id) => !granting.has(id));
    if (empty.length > 0) {
      this.logger.warn(
        `User ${userId} assigned role(s) with an empty tool whitelist (${empty.join(', ')}) — ` +
          'an empty role grants NO tools. Add tools to it, or assign a role that has some.',
      );
    }
  }
}

/**
 * Role names are unique per organization (`@@unique([organizationId, name])`).
 * Turn the Prisma unique violation into a 409 instead of a 500.
 */
function rethrowDuplicateName(err: unknown, name: string | undefined): never {
  if ((err as { code?: string } | null)?.code === 'P2002') {
    throw new ConflictException(`A role named "${name ?? ''}" already exists in this organization`);
  }
  throw err;
}
