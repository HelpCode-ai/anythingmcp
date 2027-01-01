import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { runsBackgroundJobs } from '../common/process-role';
import { Prisma } from '../generated/prisma/client';
import { UsageAnalyticsSettingsService, tryLockUsageAnalytics } from './usage-analytics-settings';
import { currentMonth } from './usage-groups';
import { UsageAnalyticsUnavailableError, callRetentionDays } from './usage-period';

const DAY_MS = 24 * 60 * 60 * 1000;
/** After a start: other start-up work first, and a server that restarts every day still gets here. */
const FIRST_RUN_MS = 15 * 60 * 1000;
/** People, or groups, per transaction. */
const BATCH = 500;

type Tx = Prisma.TransactionClient;

/**
 * Deletes once a day what no report needs any more of the groups for usage
 * reports (#2249), and nothing else:
 *
 * - earlier groups of a person, once no call of the months they applied to is
 *   stored, or can still be.
 * - all groups of somebody who is no member and has no stored call here. Not at
 *   the moment they leave: reports on their months still count their calls.
 * - deleted groups nobody was in during a month that is left.
 *
 * Touches member_groups and member_group_assignments only.
 */
@Injectable()
export class UsageGroupsCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UsageGroupsCleanupService.name);
  private first?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: UsageAnalyticsSettingsService,
    private readonly deployment: DeploymentService,
  ) {}

  onModuleInit(): void {
    if (!runsBackgroundJobs()) return;
    const run = () => void this.run().catch((e) => this.logger.error(`Could not clean up the groups for usage reports: ${(e as Error)?.message ?? e}`));
    this.first = setTimeout(run, FIRST_RUN_MS);
    this.first.unref?.();
    this.timer = setInterval(run, DAY_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    clearTimeout(this.first);
    clearInterval(this.timer);
  }

  /** Every workspace that has groups. One that fails does not keep the others from their turn. */
  async run(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const workspaces = await this.prisma.organization.findMany({
        where: { OR: [{ memberGroups: { some: {} } }, { memberGroupAssignments: { some: {} } }] },
        select: { id: true },
      });
      for (const { id } of workspaces) {
        try {
          await this.clean(id, now);
        } catch (e) {
          this.logger.error(`Could not clean up the groups for usage reports of workspace ${id}: ${(e as Error)?.message ?? e}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  async clean(organizationId: string, now = new Date()): Promise<void> {
    const former = await this.inBatches(organizationId, (tx) => deleteFormer(tx, organizationId));
    const month = await this.firstMonthNeeded(organizationId, now);
    const earlier = month === null ? 0 : await this.inBatches(organizationId, (tx) => deleteEarlier(tx, organizationId, month));
    const unused = await this.inBatches(organizationId, (tx) => deleteUnusedGroups(tx, organizationId));
    if (former || earlier || unused) {
      this.logger.log(`Workspace ${organizationId}: deleted ${former + earlier} group assignments and ${unused} groups no usage report needs any more.`);
    }
  }

  /**
   * The first month a report can need: the one of the oldest stored call, or
   * the first one the number of days for calls still covers, if that is
   * earlier. An operator can delete calls with their own job and not say after
   * how many days, or keep them longer than that. `null`: no such number and no
   * call, so nothing says what is old.
   */
  private async firstMonthNeeded(organizationId: string, now: Date): Promise<string | null> {
    const oldest = await this.prisma.toolInvocation.findFirst({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    const days = await this.retentionDays(organizationId);
    const months = [
      ...(oldest ? [currentMonth(oldest.createdAt)] : []),
      ...(days === null ? [] : [currentMonth(new Date(now.getTime() - days * DAY_MS))]),
    ];
    return months.sort()[0] ?? null;
  }

  /** `null` also where the number of the workspace is stored wrongly, which the settings service logs. */
  private async retentionDays(organizationId: string): Promise<number | null> {
    try {
      return callRetentionDays(this.deployment.isCloud(), await this.settings.workspaceRetentionDays(organizationId));
    } catch (e) {
      if (e instanceof UsageAnalyticsUnavailableError) return null;
      throw e;
    }
  }

  /**
   * One short transaction per batch, each under the lock of the changes an
   * administrator makes. When one of those is running, the rest waits for the
   * next day.
   */
  private async inBatches(organizationId: string, work: (tx: Tx) => Promise<{ taken: number; deleted: number }>): Promise<number> {
    let total = 0;
    for (;;) {
      const done = await this.prisma.$transaction(async (tx) => ((await tryLockUsageAnalytics(tx, organizationId)) ? work(tx) : null));
      total += done?.deleted ?? 0;
      if (!done || done.taken < BATCH) return total;
    }
  }
}

/** All rows of people without a membership and without a stored call in this workspace. */
async function deleteFormer(tx: Tx, organizationId: string) {
  const people = await tx.$queryRaw<Array<{ user_id: string }>>`
    SELECT DISTINCT a.user_id
    FROM member_group_assignments a
    WHERE a.organization_id = ${organizationId}
      AND NOT EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id = a.organization_id AND m.user_id = a.user_id)
      AND NOT EXISTS (SELECT 1 FROM tool_invocations ti WHERE ti.organization_id = a.organization_id AND ti.user_id = a.user_id)
    LIMIT ${BATCH}`;
  const { count } = await tx.memberGroupAssignment.deleteMany({ where: { organizationId, userId: { in: people.map((p) => p.user_id) } } });
  return { taken: people.length, deleted: count };
}

/**
 * The rows of a person that ended before `month`. What applies in `month` stays,
 * unless it says "in no group": without an earlier row that is what no row says.
 * All rows of a person go together, so that none of them counts again.
 */
async function deleteEarlier(tx: Tx, organizationId: string, month: string) {
  const old = Prisma.sql`
    a.organization_id = ${organizationId} AND a.start_month <= ${month}
    AND (a.group_id IS NULL OR EXISTS (
      SELECT 1 FROM member_group_assignments later
      WHERE later.organization_id = a.organization_id AND later.user_id = a.user_id
        AND later.start_month > a.start_month AND later.start_month <= ${month}))`;
  const people = await tx.$queryRaw<Array<{ user_id: string }>>`
    SELECT DISTINCT a.user_id FROM member_group_assignments a WHERE ${old} LIMIT ${BATCH}`;
  if (!people.length) return { taken: 0, deleted: 0 };
  const deleted = await tx.$executeRaw`
    DELETE FROM member_group_assignments a WHERE ${old} AND a.user_id IN (${Prisma.join(people.map((p) => p.user_id))})`;
  return { taken: people.length, deleted };
}

/** Deleted groups that no row refers to. */
async function deleteUnusedGroups(tx: Tx, organizationId: string) {
  const unused = await tx.memberGroup.findMany({
    where: { organizationId, deletedFrom: { not: null }, assignments: { none: {} } },
    select: { id: true },
    take: BATCH,
  });
  const { count } = await tx.memberGroup.deleteMany({ where: { organizationId, id: { in: unused.map((g) => g.id) } } });
  return { taken: unused.length, deleted: count };
}
