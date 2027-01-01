import { Injectable, ForbiddenException, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Prisma, UserRole } from '../generated/prisma/client';
import { SecurityEventService, SecurityEvents } from '../audit/security-event.service';
import { LastAdminConflictException } from './last-admin.exception';
import { LicenseReleaseService } from '../license/license-release.service';
import { isWithoutTrial, markWithoutTrial } from '../license/workspace-without-trial';
import { CASCADE_DELETE_TRANSACTION } from '../common/cascade-delete-transaction';
import { DeploymentService } from '../common/deployment.service';

/** Ordered least- to most-privileged; used to tell a demotion from a promotion. */
const ORG_ROLE_RANK: Record<UserRole, number> = { VIEWER: 1, EDITOR: 2, ADMIN: 3 };

export interface MemberActionContext {
  actorUserId: string;
  ip?: string | null;
  userAgent?: string | null;
}

/** What an admin may change about a member. `undefined` leaves a field as it is. */
export interface MemberProfileChanges {
  /** The account's display name. Must not be empty once trimmed. */
  name?: string;
  /** Admin-only note for this workspace. Empty clears it. */
  description?: string;
}

export type UpdateMemberProfileResult =
  | { status: 'not_a_member' }
  /** Cloud: the name is shown in other workspaces the person belongs to. */
  | { status: 'name_shared'; otherWorkspaces: number }
  /** The workspace's directory (SCIM) owns the name and would overwrite it. */
  | { status: 'name_scim_managed' }
  | { status: 'ok'; name: string | null; description: string | null; changed: ('name' | 'description')[] };

export interface RevokeSessionsOptions {
  /**
   * Also deactivate the target's MCP API keys in this workspace. Off by
   * default: `mcp_…` keys carry no `iat`, so the watermark alone never touches
   * them — the UI says so, and this is the explicit remedy.
   */
  revokeApiKeys?: boolean;
}

export interface RevokeWorkspaceSessionsOptions extends RevokeSessionsOptions {
  /**
   * Leave the acting admin's own sessions alone. Off by default: if the
   * compromised session is theirs, excluding it defeats the point. Routine
   * offboarding can turn it on.
   */
  excludeSelf?: boolean;
}

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly securityEvents: SecurityEventService,
    private readonly licenseRelease: LicenseReleaseService,
    // Absent in specs that build the service by hand: self-hosted rules then.
    @Optional() private readonly deployment?: DeploymentService,
  ) {}

  async create(name: string) {
    return this.prisma.organization.create({
      data: { name },
    });
  }

  async findById(id: string) {
    return this.prisma.organization.findUnique({ where: { id } });
  }

  async update(id: string, data: { name?: string }) {
    return this.prisma.organization.update({ where: { id }, data });
  }

  async listUserOrgs(userId: string) {
    // Deactivated memberships are not offered as switch targets: the switch
    // would be refused anyway, and listing them would advertise a workspace
    // the user can no longer enter.
    const memberships = await this.prisma.organizationMember.findMany({
      where: { userId, deactivatedAt: null },
      include: {
        organization: { select: { id: true, name: true, createdAt: true } },
      },
      orderBy: { joinedAt: 'asc' },
    });
    return memberships.map((m) => ({
      id: m.organization.id,
      name: m.organization.name,
      role: m.role,
      joinedAt: m.joinedAt,
      createdAt: m.organization.createdAt,
    }));
  }

  async getMembership(userId: string, organizationId: string) {
    return this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
    });
  }

  async switchOrg(userId: string, organizationId: string) {
    const membership = await this.getMembership(userId, organizationId);
    if (!membership || membership.deactivatedAt) {
      throw new ForbiddenException('Not a member of this organization');
    }

    // Update the cached active org and role on the User record
    return this.prisma.user.update({
      where: { id: userId },
      data: { organizationId, role: membership.role },
    });
  }

  async addMember(userId: string, organizationId: string, role: UserRole = 'EDITOR' as UserRole) {
    return this.prisma.organizationMember.create({
      data: { userId, organizationId, role },
    });
  }

  /**
   * Removes ONE membership. Refuses to remove the last active admin.
   *
   * Callers wanting "the user loses access" should prefer
   * `UserLifecycleService.deactivateInOrganization`, which also revokes
   * sessions and MCP keys; this is the destructive follow-up.
   */
  async removeMember(userId: string, organizationId: string) {
    await this.assertNotLastAdmin(organizationId, userId);
    await this.prisma.organizationMember.delete({
      where: { userId_organizationId: { userId, organizationId } },
    });
    // Personal memory belongs to the membership: it leaves with it.
    await this.prisma.memoryItem.deleteMany({
      where: { organizationId, scope: 'personal', ownerUserId: userId },
    });

    // If this was the user's active org, point the cache at another ACTIVE
    // membership — or at nothing. Leaving it at the removed org would keep a
    // fully working dashboard session for a workspace the user is no longer in,
    // because the JWT strategy reads the active org from this column.
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (user?.organizationId === organizationId) {
      const remaining = await this.prisma.organizationMember.findFirst({
        where: { userId, deactivatedAt: null },
        orderBy: { joinedAt: 'asc' },
      });
      await this.prisma.user.update({
        where: { id: userId },
        data: remaining
          ? { organizationId: remaining.organizationId, role: remaining.role }
          : { organizationId: null },
      });
    }
  }

  /**
   * Throws `LastAdminConflictException` if `userId` is currently an ACTIVE
   * admin of the organization and no other active admin exists. A no-op for
   * anyone who is not an active admin. Accepts a transaction client so callers
   * can hold the row inside their own transaction.
   *
   * Deactivated admins do not count: a workspace whose only other admin has
   * been deactivated has, for every practical purpose, no other admin.
   */
  async assertNotLastAdmin(
    organizationId: string,
    userId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const target = await db.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { role: true, deactivatedAt: true },
    });
    if (!target || target.role !== 'ADMIN' || target.deactivatedAt) return;

    const others = await db.organizationMember.count({
      where: { organizationId, role: 'ADMIN', deactivatedAt: null, userId: { not: userId } },
    });
    if (others === 0) throw new LastAdminConflictException(organizationId);
  }

  /**
   * Changes a member's role in ONE organization.
   *
   * Writes the membership row — the authoritative role — and refreshes the
   * `users.role` cache only when this is the user's active organization. The
   * previous implementation of the admin endpoint wrote the cache alone, which
   * left a demoted admin with membership.role = ADMIN and therefore with
   * unrestricted MCP tool access: `getAllowedToolIds` reads the membership.
   *
   * A DEMOTION also revokes every existing session (`sessionsValidFrom`): a
   * token minted while the user was an admin must not keep admin power until
   * it expires. A promotion only widens, so it revokes nothing.
   *
   * Returns null when the user is not a member (the controller's 404).
   */
  async updateMemberRole(
    userId: string,
    organizationId: string,
    role: UserRole,
    ctx: MemberActionContext,
  ): Promise<{ from: UserRole; to: UserRole; sessionsRevoked: boolean } | null> {
    const membership = await this.getMembership(userId, organizationId);
    if (!membership) return null;
    const from = membership.role;
    if (from === role) return { from, to: role, sessionsRevoked: false };

    const demotion = ORG_ROLE_RANK[from] > ORG_ROLE_RANK[role];

    await this.prisma.$transaction(async (tx) => {
      if (from === 'ADMIN' && demotion) {
        await this.assertNotLastAdmin(organizationId, userId, tx);
      }
      await tx.organizationMember.update({
        where: { userId_organizationId: { userId, organizationId } },
        data: { role },
      });
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { organizationId: true },
      });
      await tx.user.update({
        where: { id: userId },
        data: {
          ...(user?.organizationId === organizationId ? { role } : {}),
          ...(demotion ? { sessionsValidFrom: new Date() } : {}),
        },
      });
    });

    await this.securityEvents.log({
      event: SecurityEvents.ROLE_CHANGED,
      actorType: 'USER',
      organizationId,
      actorUserId: ctx.actorUserId,
      targetUserId: userId,
      metadata: { from, to: role, via: 'admin' },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    if (demotion) {
      await this.securityEvents.log({
        event: SecurityEvents.SESSIONS_REVOKED,
        actorType: 'USER',
        organizationId,
        actorUserId: ctx.actorUserId,
        targetUserId: userId,
        metadata: { reason: 'role_demotion', organizationId },
        ip: ctx.ip,
        userAgent: ctx.userAgent,
      });
    }

    return { from, to: role, sessionsRevoked: demotion };
  }

  /**
   * An admin changes a member's name and/or the admin-only description of
   * the member in this workspace.
   *
   * The name lives on the account, not on the membership, so it is the name
   * every workspace of that person shows. On Cloud, where one account can
   * belong to workspaces of unrelated companies, an admin may therefore only
   * rename a member who belongs to no other workspace. A member whose
   * identity is managed by this workspace's directory (SCIM) is refused too:
   * the next sync would overwrite the name. The description is per
   * membership and has neither restriction.
   */
  async updateMemberProfile(
    userId: string,
    organizationId: string,
    changes: MemberProfileChanges,
    ctx: MemberActionContext,
  ): Promise<UpdateMemberProfileResult> {
    const membership = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { description: true, user: { select: { name: true } } },
    });
    if (!membership) return { status: 'not_a_member' };

    const name = changes.name === undefined ? undefined : changes.name.trim();
    if (name !== undefined && name.length === 0) {
      throw new BadRequestException('The name cannot be empty.');
    }
    const description =
      changes.description === undefined ? undefined : changes.description.trim() || null;

    const renames = name !== undefined && name !== membership.user.name;
    const redescribes = description !== undefined && description !== membership.description;

    if (renames) {
      if (this.deployment?.isCloud()) {
        // Deactivated memberships count too: that workspace's admins still
        // see the person, under this name, in their member list.
        const otherWorkspaces = await this.prisma.organizationMember.count({
          where: { userId, organizationId: { not: organizationId } },
        });
        if (otherWorkspaces > 0) return { status: 'name_shared', otherWorkspaces };
      }
      const scimManaged = await this.prisma.userIdentity.count({
        where: { userId, scimManagedAt: { not: null }, provider: { organizationId } },
      });
      if (scimManaged > 0) return { status: 'name_scim_managed' };
    }

    const changed: ('name' | 'description')[] = [];
    if (renames) changed.push('name');
    if (redescribes) changed.push('description');
    if (changed.length === 0) {
      return { status: 'ok', name: membership.user.name, description: membership.description, changed };
    }

    await this.prisma.$transaction(async (tx) => {
      if (renames) {
        await tx.user.update({ where: { id: userId }, data: { name } });
      }
      if (redescribes) {
        await tx.organizationMember.update({
          where: { userId_organizationId: { userId, organizationId } },
          data: { description },
        });
      }
    });

    await this.securityEvents.log({
      event: SecurityEvents.MEMBER_PROFILE_CHANGED,
      actorType: 'USER',
      organizationId,
      actorUserId: ctx.actorUserId,
      targetUserId: userId,
      // Which fields changed, not their text: the description is an internal
      // note and does not belong in a log other admins can export.
      metadata: { fields: changed, via: 'admin' },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });

    return {
      status: 'ok',
      name: renames ? name! : membership.user.name,
      description: redescribes ? description! : membership.description,
      changed,
    };
  }

  // ── Force re-authentication ───────────────────────────────────────────────
  //
  // Both methods only move the `sessionsValidFrom` watermark. Since the
  // refresh grant honours it (RefreshTokenRevocationMiddleware), that is
  // sufficient: there is no fourth way to obtain a user token —
  // `authorization_code` needs an interactive login and `client_credentials`
  // is refused for every client (ClientCredentialsMiddleware). What the
  // watermark does NOT cover is per-user MCP API keys, hence `revokeApiKeys`.
  //
  // Acting on yourself is allowed: it is not a lockout, you sign in again.
  // The self-protection on `updateMemberRole`/delete exists because those are
  // irreversible from the target's side; this one is not.

  /**
   * Signs one member out of every client by raising their watermark.
   *
   * Resolved through the membership so an admin can only act on members of
   * their own workspace. The watermark is global (see
   * `UserLifecycleService.deactivateInOrganization`), so a multi-workspace
   * member is signed out of their other workspaces too — the caller is told
   * via `crossOrgMemberships`.
   *
   * Returns null when the user is not a member (the controller's 404).
   */
  async revokeMemberSessions(
    userId: string,
    organizationId: string,
    options: RevokeSessionsOptions,
    ctx: MemberActionContext,
  ): Promise<{ apiKeysRevoked: number; crossOrgMemberships: number } | null> {
    const membership = await this.getMembership(userId, organizationId);
    if (!membership) return null;

    const now = new Date();
    const { apiKeysRevoked, crossOrgMemberships } = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { sessionsValidFrom: now },
      });
      const crossOrgMemberships = await tx.organizationMember.count({
        where: { userId, organizationId: { not: organizationId }, deactivatedAt: null },
      });
      let apiKeysRevoked = 0;
      if (options.revokeApiKeys) {
        // Keys are org-scoped, like on deactivation: a multi-workspace user
        // keeps the keys they use elsewhere.
        const res = await tx.mcpApiKey.updateMany({
          where: { userId, organizationId, isActive: true },
          data: { isActive: false },
        });
        apiKeysRevoked = res.count;
      }
      return { apiKeysRevoked, crossOrgMemberships };
    });

    await this.securityEvents.log({
      event: SecurityEvents.SESSIONS_REVOKED,
      actorType: 'USER',
      organizationId,
      actorUserId: ctx.actorUserId,
      targetUserId: userId,
      // `keysDeactivated`, not `apiKeys…`: the audit writer redacts any key
      // matching /api[-_]?key/, and a count is not a secret.
      metadata: {
        reason: 'admin_force_reauth',
        organizationId,
        self: ctx.actorUserId === userId,
        keysDeactivated: apiKeysRevoked,
        crossOrgMemberships,
      },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });

    return { apiKeysRevoked, crossOrgMemberships };
  }

  /**
   * Signs every active member of the workspace out of every client.
   *
   * One `updateMany` over the memberships and ONE summary audit row: the
   * per-member detail is in its metadata. `crossOrgMembersAffected` counts
   * the members who also belong to another workspace, because the watermark
   * is global and they get signed out there as well.
   */
  async revokeWorkspaceSessions(
    organizationId: string,
    options: RevokeWorkspaceSessionsOptions,
    ctx: MemberActionContext,
  ): Promise<{ membersAffected: number; crossOrgMembersAffected: number; apiKeysRevoked: number }> {
    const now = new Date();
    const memberFilter: Prisma.OrganizationMemberWhereInput = {
      organizationId,
      deactivatedAt: null,
      ...(options.excludeSelf ? { userId: { not: ctx.actorUserId } } : {}),
    };

    const result = await this.prisma.$transaction(async (tx) => {
      const { count: membersAffected } = await tx.user.updateMany({
        where: { memberships: { some: memberFilter } },
        data: { sessionsValidFrom: now },
      });

      const crossOrg = await tx.organizationMember.findMany({
        where: {
          organizationId: { not: organizationId },
          deactivatedAt: null,
          user: { memberships: { some: memberFilter } },
        },
        select: { userId: true },
        distinct: ['userId'],
      });

      let apiKeysRevoked = 0;
      if (options.revokeApiKeys) {
        const res = await tx.mcpApiKey.updateMany({
          where: {
            organizationId,
            isActive: true,
            ...(options.excludeSelf ? { userId: { not: ctx.actorUserId } } : {}),
          },
          data: { isActive: false },
        });
        apiKeysRevoked = res.count;
      }

      return { membersAffected, crossOrgMembersAffected: crossOrg.length, apiKeysRevoked };
    });

    await this.securityEvents.log({
      event: SecurityEvents.WORKSPACE_SESSIONS_REVOKED,
      actorType: 'USER',
      organizationId,
      actorUserId: ctx.actorUserId,
      // See revokeMemberSessions for why the key count is not named `apiKeys…`.
      metadata: {
        reason: 'admin_force_reauth',
        organizationId,
        excludeSelf: Boolean(options.excludeSelf),
        membersAffected: result.membersAffected,
        crossOrgMembersAffected: result.crossOrgMembersAffected,
        keysDeactivated: result.apiKeysRevoked,
      },
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });

    return result;
  }

  async deleteOrganization(
    userId: string,
    organizationId: string,
    confirmName: string,
  ): Promise<{
    activeUser: { id: string; email: string; name: string | null; role: UserRole; organizationId: string; mcpRoleId: string | null };
    activeOrganization: { id: string; name: string };
    autoCreated: boolean;
  }> {
    const org = await this.prisma.organization.findUnique({ where: { id: organizationId } });
    if (!org) throw new NotFoundException('Organization not found');

    if (org.name.trim() !== confirmName.trim()) {
      throw new BadRequestException('Confirmation name does not match');
    }

    const membership = await this.getMembership(userId, organizationId);
    if (!membership || membership.role !== 'ADMIN' || membership.deactivatedAt) {
      throw new ForbiddenException('Only org admins can delete the organization');
    }

    // A subscription is cancelled in Stripe, not by deleting the workspace.
    await this.licenseRelease.assertNoLiveSubscription([organizationId]);

    // Snapshot users (other than the deleter) whose CACHED active org is this one
    const orphans = await this.prisma.user.findMany({
      where: { organizationId, id: { not: userId } },
      select: { id: true },
    });

    type Next = { organizationId: string; role: UserRole } | null;
    const nextByOrphan = new Map<string, Next>();
    for (const o of orphans) {
      const m = await this.prisma.organizationMember.findFirst({
        where: { userId: o.id, organizationId: { not: organizationId }, deactivatedAt: null },
        orderBy: { joinedAt: 'asc' },
      });
      nextByOrphan.set(o.id, m ? { organizationId: m.organizationId, role: m.role } : null);
    }

    const selfNext = await this.prisma.organizationMember.findFirst({
      where: { userId, organizationId: { not: organizationId }, deactivatedAt: null },
      orderBy: { joinedAt: 'asc' },
    });

    let autoCreated = false;
    const finalUserId = userId;
    const newWorkspaceGetsTrial = selfNext !== null || (await this.trialGoesOn(organizationId));

    const result = await this.prisma.$transaction(async (tx) => {
      // Migrate orphans pre-cascade
      for (const [uid, next] of nextByOrphan.entries()) {
        if (next) {
          await tx.user.update({
            where: { id: uid },
            data: { organizationId: next.organizationId, role: next.role },
          });
        } else {
          await tx.user.update({
            where: { id: uid },
            data: { organizationId: null },
          });
        }
      }

      // Migrate the deleter
      if (selfNext) {
        await tx.user.update({
          where: { id: userId },
          data: { organizationId: selfNext.organizationId, role: selfNext.role },
        });
      } else {
        const user = await tx.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
        const wsName = user?.name
          ? `${user.name}'s Workspace`
          : `${(user?.email ?? 'My').split('@')[0]}'s Workspace`;
        const newOrg = await tx.organization.create({ data: { name: wsName } });
        if (!newWorkspaceGetsTrial) await markWithoutTrial(tx, newOrg.id);
        await tx.organizationMember.create({
          data: { userId, organizationId: newOrg.id, role: 'ADMIN' as UserRole },
        });
        await tx.user.update({
          where: { id: userId },
          data: { organizationId: newOrg.id, role: 'ADMIN' as UserRole },
        });
        autoCreated = true;
      }

      // Delete the organization — cascades clean up everything else
      await tx.organization.delete({ where: { id: organizationId } });

      const updatedUser = await tx.user.findUnique({ where: { id: finalUserId } });
      if (!updatedUser || !updatedUser.organizationId) {
        throw new Error('User active org missing after migration');
      }
      const activeOrg = await tx.organization.findUnique({
        where: { id: updatedUser.organizationId },
        select: { id: true, name: true },
      });
      if (!activeOrg) {
        throw new Error('Active organization missing after migration');
      }
      return {
        activeUser: {
          id: updatedUser.id,
          email: updatedUser.email,
          name: updatedUser.name,
          role: updatedUser.role,
          organizationId: updatedUser.organizationId,
          mcpRoleId: updatedUser.mcpRoleId,
        },
        activeOrganization: activeOrg,
      };
    }, CASCADE_DELETE_TRANSACTION);

    // The workspace's licence is left without one; end it on the licence site.
    this.licenseRelease.releaseInBackground();

    return { ...result, autoCreated };
  }

  /**
   * Whether the workspace that replaces this one may ask for a free trial:
   * while the trial of this one still runs (the licence site hands the rest of
   * it over), or when it never had a licence at all. Not after a trial or a
   * plan has ended. Only Cloud gives a trial per workspace.
   */
  private async trialGoesOn(organizationId: string): Promise<boolean> {
    if (!this.deployment?.isCloud()) return true;
    if (await isWithoutTrial(this.prisma, organizationId)) return false;
    const licences = await this.prisma.license.findMany({
      where: { organizationId },
      select: { plan: true, status: true, expiresAt: true },
    });
    if (licences.length === 0) return true;
    return licences.every(
      (l) => l.plan === 'trial' && l.status === 'active' && !!l.expiresAt && l.expiresAt.getTime() > Date.now(),
    );
  }

  async getMembers(organizationId: string) {
    const memberships = await this.prisma.organizationMember.findMany({
      where: { organizationId },
      include: {
        user: { select: { id: true, email: true, name: true, mcpRoleId: true } },
      },
      orderBy: { joinedAt: 'asc' },
    });
    return memberships.map((m) => ({
      id: m.user.id,
      email: m.user.email,
      name: m.user.name,
      role: m.role,
      mcpRoleId: m.user.mcpRoleId,
      joinedAt: m.joinedAt,
    }));
  }
}
