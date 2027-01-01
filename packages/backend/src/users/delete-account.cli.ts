/**
 * Operator command that deletes an account on request, for a person who
 * cannot or does not want to do it in the settings (an account that signs in
 * through SSO only has no button there). It deletes the same as the settings
 * do and refuses in the same cases (see account-deletion.ts).
 * Runs inside the backend container, with its environment:
 *
 *   node dist/src/users/delete-account.cli.js --user <email|account id> --operator <name> [--yes]
 *
 * Shows what would go and asks for confirmation unless --yes (run with
 * `docker exec -it` to answer). It cannot be undone.
 * docs/operations/account-deletion.md is the runbook.
 */
import { SecurityEvents, SecurityEventService } from '../audit/security-event.service';
import { findUsersByEmail } from '../common/email.util';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { LicenseReleaseService } from '../license/license-release.service';
import { parseArgs, terminalIo, type CliIo } from '../roles/support-keys.cli';
import { parseOperator } from '../roles/support-keys';
import { SiteSettingsService } from '../settings/site-settings.service';
import { deleteAccount, planAccountDeletion } from './account-deletion';

const USAGE = 'Usage: --user <email|account id> --operator <name> [--yes]';

export interface DeleteAccountDeps {
  prisma: PrismaService;
  licenseRelease: LicenseReleaseService;
  securityEvents: SecurityEventService;
}

type Account = { id: string; email: string; createdAt: Date; updatedAt: Date };

async function findAccount(prisma: PrismaService, wanted: string): Promise<Account> {
  if (!wanted.includes('@')) {
    const byId = await prisma.user.findUnique({ where: { id: wanted } });
    if (!byId) throw new Error('No account with this id.');
    return byId;
  }
  const rows = await findUsersByEmail<Account>(prisma, wanted);
  if (rows.length === 0) throw new Error('No account with this address.');
  if (rows.length > 1) {
    throw new Error(
      `${rows.length} accounts share this address in different case. Pass the id of the one to delete: ` +
        rows.map((r) => `${r.id} (created ${r.createdAt.toISOString().slice(0, 10)})`).join(', '),
    );
  }
  return rows[0];
}

const listed = (workspaces: { id: string; name: string }[]) => workspaces.map((w) => `${w.name} (${w.id})`).join(', ');

/** Runs the command; returns the process exit code. */
export async function runDeleteAccountCli(argv: string[], deps: DeleteAccountDeps, io: CliIo): Promise<number> {
  const { prisma, licenseRelease, securityEvents } = deps;
  // parseArgs takes the first word as the command; this one has none.
  const { flags } = parseArgs(['delete', ...argv]);
  if (typeof flags.user !== 'string') {
    io.out(USAGE);
    return 2;
  }
  const operator = parseOperator(typeof flags.operator === 'string' ? flags.operator : undefined);
  const user = await findAccount(prisma, flags.user.trim());

  const { soleWorkspaces, blocking } = await planAccountDeletion(prisma, user.id);
  if (blocking.length > 0) {
    throw new Error(
      `The only admin of ${listed(blocking)}, which has other members. ` +
        'Another member must become admin first, or the workspace must be deleted.',
    );
  }
  const soleIds = soleWorkspaces.map((w) => w.id);
  await licenseRelease.assertNoLiveSubscription(soleIds);
  const shared = await prisma.organizationMember.findMany({
    where: { userId: user.id, organizationId: { notIn: soleIds } },
    select: { organization: { select: { id: true, name: true } } },
  });

  io.out('Account to delete:');
  io.out(`  account            ${user.email} (${user.id})`);
  io.out(`  created            ${user.createdAt.toISOString().slice(0, 10)}`);
  io.out(`  workspaces deleted ${listed(soleWorkspaces) || '(none)'}`);
  io.out(`  workspaces left    ${listed(shared.map((m) => m.organization)) || '(none)'}`);
  io.out(`  operator           ${operator}`);
  if (flags.yes !== true && !(await io.confirm('Delete this account for good? [y/N] '))) {
    io.out('Nothing deleted.');
    return 1;
  }

  await deleteAccount(prisma, licenseRelease, user, soleIds);
  io.out(`Deleted account ${user.id}.`);
  await securityEvents.log({
    event: SecurityEvents.ACCOUNT_DELETED_BY_OPERATOR,
    actorType: 'SYSTEM',
    metadata: { operator, workspacesDeleted: soleIds.length },
  });

  // The server's own pass would send this too. Sending it here tells the
  // operator whether the licence site has answered.
  await licenseRelease.releaseOrphanedLicenses().catch(() => undefined);
  const waiting = await licenseRelease.pendingAccountErasures();
  io.out(
    waiting === 0
      ? 'No clean-up request is waiting for the licence site.'
      : `${waiting} clean-up request(s) still wait for the licence site. The server sends them again by itself.`,
  );
  return 0;
}

async function main(): Promise<void> {
  const prisma = new PrismaService();
  const deps: DeleteAccountDeps = {
    prisma,
    licenseRelease: new LicenseReleaseService(prisma, new DeploymentService(), new SiteSettingsService(prisma)),
    securityEvents: new SecurityEventService(prisma),
  };
  try {
    await prisma.$connect();
    process.exitCode = await runDeleteAccountCli(process.argv.slice(2), deps, terminalIo());
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) void main();
