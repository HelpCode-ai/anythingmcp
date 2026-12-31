/**
 * Operator command for the retention of ended workspaces on AnythingMCP Cloud
 * (docs/operations/workspace-retention.md). Runs inside the backend container:
 *
 *   node dist/src/workspace-retention/workspace-retention.cli.js count [--ids]
 *   node dist/src/workspace-retention/workspace-retention.cli.js keep <workspace id>
 *        --until YYYY-MM-DD --reason <text> --operator <name>
 *   node dist/src/workspace-retention/workspace-retention.cli.js list
 *
 * `count` runs the daily count now, whether or not the job is switched on.
 * Nothing here deletes a workspace or a keep list entry: an exemption is ended
 * by setting `--until` to a day in the past.
 */
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { parseArgs } from '../roles/support-keys.cli';
import { ContractFactsClient } from './contract-facts.client';
import { DAY_MS, isKept } from './workspace-retention.rule';
import { describeCount, WorkspaceRetentionService } from './workspace-retention.service';

/** An exemption is looked at again at the latest after this time. */
const MAX_KEEP_DAYS = 2 * 366;

const USAGE = [
  'Usage:',
  '  count [--ids]',
  '  keep <workspace id> --until YYYY-MM-DD --reason <text> --operator <name>',
  '  list',
].join('\n');

const day = (date: Date) => date.toISOString().slice(0, 10);

export function parseDay(value: unknown, now: Date): Date {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  // The second check catches 2027-02-30, which Date moves to March.
  if (!date || Number.isNaN(date.getTime()) || day(date) !== value) throw new Error('--until needs a date: YYYY-MM-DD.');
  if (date.getTime() > now.getTime() + MAX_KEEP_DAYS * DAY_MS) {
    throw new Error('--until is more than two years ahead. Choose an earlier day and extend it then.');
  }
  return date;
}

/** Runs one command; returns the process exit code. */
export async function runWorkspaceRetentionCli(
  argv: string[],
  prisma: Pick<PrismaService, 'organization' | 'workspaceKeepListEntry'>,
  retention: Pick<WorkspaceRetentionService, 'count'>,
  out: (line: string) => void,
  now: Date = new Date(),
): Promise<number> {
  const { command, positional, flags } = parseArgs(argv);

  if (command === 'count') {
    const result = await retention.count(now);
    for (const line of describeCount(result)) out(line);
    if (flags.ids === true) {
      for (const { organizationId, kind, endedAt, dueAt, hasConnectors } of result.wouldDelete) {
        out([organizationId, kind, `ended ${day(endedAt!)}`, `due ${day(dueAt!)}`, hasConnectors ? 'connectors' : '-'].join('  '));
      }
    }
    out('Nothing was deleted.');
    return result.unanswered > 0 ? 1 : 0;
  }

  if (command === 'keep') {
    const organizationId = positional[0];
    if (!organizationId || positional.length > 1) throw new Error('keep needs one workspace id (quote a reason with spaces).');
    const keepUntil = parseDay(flags.until, now);
    const text = (name: string, max: number): string => {
      const value = flags[name];
      if (typeof value !== 'string' || !value.trim() || value.length > max) {
        throw new Error(`--${name} is required, at most ${max} characters.`);
      }
      return value.trim();
    };
    const reason = text('reason', 300);
    const createdBy = text('operator', 60);
    const workspace = await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
    if (!workspace) throw new Error('No workspace has this id.');
    await prisma.workspaceKeepListEntry.upsert({
      where: { organizationId },
      create: { organizationId, keepUntil, reason, createdBy },
      update: { keepUntil, reason, createdBy },
    });
    out(
      isKept(keepUntil, now)
        ? `${organizationId} is kept until ${day(keepUntil)}.`
        : `${organizationId}: the exemption ended on ${day(keepUntil)}.`,
    );
    return 0;
  }

  if (command === 'list') {
    const entries = await prisma.workspaceKeepListEntry.findMany({ orderBy: { keepUntil: 'asc' } });
    if (entries.length === 0) out('The keep list is empty.');
    for (const entry of entries) {
      out(
        [
          entry.organizationId,
          `until ${day(entry.keepUntil)}`,
          isKept(entry.keepUntil, now) ? 'kept' : 'ENDED',
          `by ${entry.createdBy}`,
          entry.reason,
        ].join('  '),
      );
    }
    return 0;
  }

  out(USAGE);
  return 2;
}

async function main(): Promise<void> {
  const prisma = new PrismaService();
  const deployment = new DeploymentService();
  try {
    if (!deployment.isCloud()) throw new Error('This command is for AnythingMCP Cloud (DEPLOYMENT_MODE=cloud).');
    await prisma.$connect();
    const retention = new WorkspaceRetentionService(prisma, deployment, new ContractFactsClient(deployment));
    process.exitCode = await runWorkspaceRetentionCli(process.argv.slice(2), prisma, retention, (line) =>
      process.stdout.write(`${line}\n`),
    );
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) void main();
