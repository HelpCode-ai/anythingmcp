import type { PrismaService } from '../common/prisma.service';
import { emailLookupWhere, sameEmail } from '../common/email.util';
import { CASCADE_DELETE_TRANSACTION } from '../common/cascade-delete-transaction';
import type { LicenseReleaseService } from '../license/license-release.service';
import { optOutToKeep } from './erased-opt-out';

/**
 * Deleting an account, for every caller that does it: the person in the
 * settings (UsersService.deleteSelf), an administrator who removes a member
 * without another workspace (UsersService.deleteInOrg), and an operator on
 * request (delete-account.cli.ts).
 *
 * `prisma.user.delete` belongs here and nowhere else (account-deletion.spec.ts
 * checks it): the row alone leaves the person's name and address in the
 * records nothing cascades to.
 */

type AccountRow = { id: string; email: string };
type WorkspaceRef = { id: string; name: string };

export interface AccountDeletionPlan {
  /** Workspaces only this person is a member of: they go with the account. */
  soleWorkspaces: WorkspaceRef[];
  /** Workspaces with other members and no other active admin: the account cannot go. */
  blocking: WorkspaceRef[];
}

export async function planAccountDeletion(prisma: PrismaService, userId: string): Promise<AccountDeletionPlan> {
  const adminMemberships = await prisma.organizationMember.findMany({
    where: { userId, role: 'ADMIN', deactivatedAt: null },
    include: {
      organization: {
        select: { id: true, name: true, _count: { select: { members: true } } },
      },
    },
  });

  const plan: AccountDeletionPlan = { soleWorkspaces: [], blocking: [] };
  for (const { organizationId, organization } of adminMemberships) {
    const workspace = { id: organizationId, name: organization.name };
    if (organization._count.members <= 1) {
      plan.soleWorkspaces.push(workspace);
      continue;
    }
    const otherAdmins = await prisma.organizationMember.count({
      where: { organizationId, role: 'ADMIN', deactivatedAt: null, userId: { not: userId } },
    });
    if (otherAdmins === 0) plan.blocking.push(workspace);
  }
  return plan;
}

/**
 * Deletes the account, the given workspaces and what the person left in the
 * records without a relation to `users`, in one transaction. On Cloud the same
 * transaction stores the request for the licence site
 * (LicenseReleaseService.accountErasureRequest), so it exists exactly when the
 * account is gone, and keeps an unsubscribe as a hash (erased-opt-out.ts). The
 * caller has that request sent afterwards: a failure there keeps the request
 * for the next try and never brings the account back.
 */
export async function deleteAccount(
  prisma: PrismaService,
  licenseRelease: LicenseReleaseService,
  user: AccountRow,
  organizationIds: string[] = [],
): Promise<void> {
  const signInProfileIds = await signInProfilesOf(prisma, user);
  const invitationIds = await spentInvitationsOf(prisma, user);
  const erasure = licenseRelease.accountErasureRequest(user.email);
  const optOut = await optOutToKeep(prisma, user);

  await prisma.$transaction([
    ...organizationIds.map((id) => prisma.organization.delete({ where: { id } })),
    prisma.oAuthAuthorizationCode.deleteMany({ where: { userId: user.id } }),
    prisma.oAuthUserProfile.deleteMany({ where: { id: { in: signInProfileIds } } }),
    prisma.invitationToken.deleteMany({ where: { id: { in: invitationIds } } }),
    prisma.user.delete({ where: { id: user.id } }),
    ...(erasure ? [prisma.siteSettings.create({ data: erasure })] : []),
    ...optOut,
  ], CASCADE_DELETE_TRANSACTION);
}

/**
 * The oauth_user_profiles rows (name, email) an MCP sign-in left for this
 * person. The table has no relation to users, so nothing cascades to it.
 * Rows are found by the account id, and by the address for an earlier
 * account of the same person; never one that belongs to another account.
 */
async function signInProfilesOf(prisma: PrismaService, user: AccountRow): Promise<string[]> {
  const rows = await prisma.oAuthUserProfile.findMany({
    where: { OR: [{ externalId: user.id }, ...emailLookupWhere(user.email).OR] },
    select: { id: true, externalId: true, email: true },
  });
  const byAddress = rows.filter((r) => r.externalId !== user.id && sameEmail(r.email, user.email));
  const others = byAddress.length
    ? await prisma.user.findMany({
        where: { id: { in: byAddress.map((r) => r.externalId) } },
        select: { id: true },
      })
    : [];
  const taken = new Set(others.map((o) => o.id));
  return rows
    .filter((r) => r.externalId === user.id || (sameEmail(r.email, user.email) && !taken.has(r.externalId)))
    .map((r) => r.id);
}

/**
 * Invitations to this address that were used or have expired: they do nothing
 * any more and still name the person in a workspace that goes on. One that is
 * still valid stays, it is another workspace's open invitation.
 */
async function spentInvitationsOf(prisma: PrismaService, user: AccountRow): Promise<string[]> {
  const rows = await prisma.invitationToken.findMany({
    where: {
      AND: [emailLookupWhere(user.email), { OR: [{ usedAt: { not: null } }, { expiresAt: { lt: new Date() } }] }],
    },
    select: { id: true, email: true },
  });
  return rows.filter((r) => sameEmail(r.email, user.email)).map((r) => r.id);
}
