import { Injectable, Logger } from '@nestjs/common';
import type { User } from '../../generated/prisma/client';
import { PrismaService } from '../../common/prisma.service';
import { DeploymentService } from '../../common/deployment.service';
import { normalizeEmail } from '../../common/email.util';
import { OrganizationsService } from '../../organizations/organizations.service';
import { McpServersService } from '../../mcp-servers/mcp-servers.service';
import { LicenseService } from '../../license/license.service';
import { markWithoutTrial } from '../../license/workspace-without-trial';
import { AuthService } from '../auth.service';
import { rememberedOptOut } from '../../users/erased-opt-out';

/** The shape `POST /api/auth/login` answers with, so the dashboard treats both the same. */
export interface LoginResponse {
  accessToken: string;
  user: {
    id: string;
    email: string;
    name: string | null;
    role: string;
    organizationId: string | null;
    emailVerified: boolean;
  };
  needsLicenseSetup?: true;
}

/**
 * Account creation and session issuing for Cloud sign-ups that do not go
 * through `POST /api/auth/register`.
 *
 * Mirrors what the cloud email sign-up does (`AuthController.createAccount`,
 * `ensureCloudTrial` and the licence part of `login`): a new workspace with
 * the user as its admin, the default MCP server, and the same login response.
 * Kept separate so the social sign-in does not have to reach into the
 * controller; folding the controller onto this service is a follow-up.
 */
@Injectable()
export class CloudAccountService {
  private readonly logger = new Logger(CloudAccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly organizations: OrganizationsService,
    private readonly mcpServers: McpServersService,
    private readonly licenses: LicenseService,
    private readonly auth: AuthService,
    private readonly deployment: DeploymentService,
  ) {}

  /**
   * A new workspace whose only member is this user, as ADMIN, with no password.
   * Throws Prisma's P2002 when the address was taken meanwhile; the caller
   * decides what that means.
   */
  async createPasswordlessAccount(input: {
    email: string;
    name: string | null;
    emailVerified: boolean;
  }): Promise<User> {
    const email = normalizeEmail(input.email);
    const name = input.name?.trim() || null;
    const org = await this.organizations.create(`${name || email.split('@')[0]}'s Workspace`);
    try {
      const user = await this.prisma.user.create({
        data: {
          email,
          name,
          passwordHash: null,
          role: 'ADMIN',
          emailVerified: input.emailVerified,
          organizationId: org.id,
          ...(await rememberedOptOut(this.prisma, email)),
        },
      });
      await this.organizations.addMember(user.id, org.id, 'ADMIN' as any);
      await this.mcpServers.createDefaultForUser(user.id, org.id);
      return user;
    } catch (err) {
      // Lost a race for the address: do not leave an empty workspace behind.
      await this.prisma.organization.delete({ where: { id: org.id } }).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Cloud: a new, empty workspace for an account that belongs to none, because
   * its last one was deleted. Called once the person has proven who they are,
   * by every way to sign in; without it the account could neither be used nor
   * deleted in the settings.
   *
   * Returns the updated account, or null when nothing was created: the account
   * belongs to a workspace, or an administrator deactivated its membership in
   * one (that decision stands), or this is a self-hosted instance, where a
   * workspace administrator is the operator and sign-in must not make one.
   *
   * No free trial, and no licence at all (workspace-without-trial.ts).
   */
  async ensureWorkspace(userId: string): Promise<User | null> {
    if (!this.deployment.isCloud()) return null;
    if ((await this.prisma.organizationMember.count({ where: { userId } })) > 0) return null;

    const user = await this.prisma.$transaction(async (tx) => {
      // Two sign-ins at once: the second waits here and then finds the first one's workspace.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const account = await tx.user.findUnique({
        where: { id: userId },
        include: { _count: { select: { memberships: true } } },
      });
      if (!account || account._count.memberships > 0) return null;
      const name = `${account.name?.trim() || account.email.split('@')[0]}'s Workspace`;
      const org = await tx.organization.create({ data: { name } });
      await tx.organizationMember.create({ data: { userId, organizationId: org.id, role: 'ADMIN' } });
      await markWithoutTrial(tx, org.id);
      return tx.user.update({ where: { id: userId }, data: { organizationId: org.id, role: 'ADMIN' } });
    });
    // The other sign-in was faster: its workspace is the account's now.
    if (!user) return this.prisma.user.findUnique({ where: { id: userId } });

    try {
      await this.mcpServers.createDefaultForUser(user.id, user.organizationId!);
    } catch (err: any) {
      this.logger.warn(`No default MCP server for org ${user.organizationId}: ${err?.message ?? err}`);
    }
    this.logger.log(`New workspace ${user.organizationId} for user ${userId}, who belonged to none.`);
    return user;
  }

  /**
   * Cloud only: give the user's workspace a trial if it has no licence yet.
   * Idempotent, best-effort, never throws. Same as the email verification
   * path, which is the moment a social sign-up corresponds to.
   */
  async ensureCloudTrial(userId: string): Promise<void> {
    if (!this.deployment.isCloud()) return;
    try {
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user?.organizationId) return;
      const existing = await this.prisma.license.findFirst({
        where: { organizationId: user.organizationId },
      });
      if (existing) return;
      // One attempt while the user waits in the sign-in callback; the licence
      // service asks again in the background when it fails.
      await this.licenses.requestTrialAtSignup(user.email, user.name || user.email, user.organizationId);
      this.logger.log(`Cloud trial activated for org ${user.organizationId} on social sign-up.`);
    } catch (err: any) {
      this.logger.warn(`Cloud trial activation failed for user ${userId}: ${err?.message ?? err}`);
    }
  }

  /** The dashboard session for a user, exactly as a password login returns it. */
  async loginResponse(user: User): Promise<LoginResponse> {
    const accessToken = this.auth.generateToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      mcpRoleId: user.mcpRoleId,
    });

    // Only a workspace with no licence at all, current or ended, needs the
    // licence step (see AuthController.login).
    let needsLicenseSetup = false;
    if (user.role === 'ADMIN' && this.deployment.isCloud() && user.organizationId) {
      const current = await this.licenses.getCurrentLicense(user.organizationId);
      const ended = current ? null : await this.licenses.getLatestInactiveLicense(user.organizationId);
      // A workspace without a free trial has nothing to start: the licence wall offers the plans.
      needsLicenseSetup = !current && !ended && !(await this.licenses.hasNoFreeTrial(user.organizationId));
    }

    return {
      accessToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        organizationId: user.organizationId,
        emailVerified: user.emailVerified,
      },
      ...(needsLicenseSetup && { needsLicenseSetup: true as const }),
    };
  }
}
