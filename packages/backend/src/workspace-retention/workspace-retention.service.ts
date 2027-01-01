import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { runsBackgroundJobs } from '../common/process-role';
import { Prisma } from '../generated/prisma/client';
import { ContractFactsClient, MAX_WORKSPACES } from './contract-facts.client';
import {
  CONTRACT_DAYS,
  DAY_MS,
  decide,
  Decision,
  EndedWorkspace,
  FREE_PLANS,
  HoldReason,
  TRIAL_DAYS,
} from './workspace-retention.rule';

const FIRST_RUN_MS = 20 * 60 * 1000;
const RUN_EVERY_MS = DAY_MS;
/** Between two batches: the database and the licence site stay free for customers. */
const BATCH_PAUSE_MS = 600;
/** After this many batches in a row without an answer the site is down: the rest is not asked. */
const MAX_FAILED_BATCHES = 3;

/** A day with fewer new workspaces than this is never reported as unusual. */
const UNUSUAL_MIN = 100;
const UNUSUAL_FACTOR = 3;
/** Keep list entries that end within this many days are reported. */
const KEEP_LIST_NOTICE_DAYS = 14;

const DEFAULT_INTERNAL_DOMAINS = 'anythingmcp.com,helpcode.ai';

export interface KindCount {
  /** Past the period. */
  due: number;
  /** Of these, held back by the safety check. */
  held: number;
  /** due - held: what the rule would hit. */
  wouldDelete: number;
  /** Of wouldDelete, the ones with a connector. */
  withConnectors: number;
}

export interface RetentionCount {
  contract: KindCount;
  trial: KindCount;
  /** No answer from the licence site: neither due nor not due. */
  unanswered: number;
  /** How often each reason held a workspace back; one can have several. */
  holds: Partial<Record<HoldReason, number>>;
  /** Workspaces whose period ended in the last 24 hours, and the daily average of the seven days before. */
  newlyDue: number;
  usualPerDay: number;
  keepListEndingSoon: number;
  /** The workspaces the rule would hit, contracts first, the longest overdue first. */
  wouldDelete: Decision[];
}

/**
 * Counts, once a day, the Cloud workspaces whose contract or trial ended so
 * long ago that they would be removed, and those the safety check holds back.
 *
 * It only counts. There is no setting that makes it delete, and it sends
 * nothing to customers. Off unless WORKSPACE_RETENTION_COUNT=on, and never on
 * a self-hosted server. See docs/operations/workspace-retention.md.
 */
@Injectable()
export class WorkspaceRetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkspaceRetentionService.name);
  private firstRun?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly deployment: DeploymentService,
    private readonly client: ContractFactsClient,
  ) {}

  onModuleInit(): void {
    if (!this.deployment.isCloud() || !runsBackgroundJobs()) return;
    if (process.env.WORKSPACE_RETENTION_COUNT?.trim() !== 'on') return;
    this.logger.log(
      `Workspace retention counts daily: contracts ${CONTRACT_DAYS}d, trials ${TRIAL_DAYS}d after their end. Nothing is deleted.`,
    );
    const run = () => void this.run();
    this.firstRun = setTimeout(run, FIRST_RUN_MS);
    this.firstRun.unref?.();
    this.timer = setInterval(run, RUN_EVERY_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
  }

  /** The daily run: counts and logs numbers, no names, addresses or keys. Never throws. */
  async run(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.count(now);
      if (this.stopped) return;
      for (const line of describeCount(result)) this.logger.log(line);
      if (isUnusual(result)) {
        this.logger.error(
          `Workspace retention: ${result.newlyDue} workspaces became due in the last 24 hours, usually ${Math.round(result.usualPerDay)} a day. Check before anything is built on these numbers.`,
        );
      }
    } catch (err) {
      this.logger.error(`Workspace retention count failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async count(now: Date = new Date(), pauseMs = BATCH_PAUSE_MS): Promise<RetentionCount> {
    const internalDomains = (process.env.WORKSPACE_RETENTION_INTERNAL_DOMAINS ?? DEFAULT_INTERNAL_DOMAINS)
      .split(',')
      .map((domain) => domain.trim().toLowerCase())
      .filter(Boolean);

    const decisions: Decision[] = [];
    let after = '';
    let failed = 0;
    while (!this.stopped) {
      const workspaces = await this.endedWorkspaces(after, now);
      if (workspaces.length === 0) break;
      after = workspaces[workspaces.length - 1].organizationId;
      const facts =
        failed < MAX_FAILED_BATCHES
          ? await this.client.facts(
              workspaces.map(({ organizationId, licenceKeys, emails }) => ({ organizationId, licenceKeys, emails })),
            )
          : null;
      failed = facts ? 0 : failed + 1;
      for (const workspace of workspaces) {
        decisions.push(decide(workspace, facts?.get(workspace.organizationId) ?? null, now, internalDomains));
      }
      if (workspaces.length < MAX_WORKSPACES) break;
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }

    const today = startOfDay(now);
    const keepListEndingSoon = await this.prisma.workspaceKeepListEntry.count({
      where: { keepUntil: { gte: today, lte: new Date(today.getTime() + KEEP_LIST_NOTICE_DAYS * DAY_MS) } },
    });
    return { ...summarize(decisions, now), keepListEndingSoon };
  }

  /**
   * The next batch, by id, of workspaces that have a licence but no active
   * one. Trials only once their own date is past the trial period; whoever
   * ever had a paid plan always, because only the licence site knows when that
   * contract ended. A workspace that never had a licence is not looked at.
   */
  private async endedWorkspaces(after: string, now: Date): Promise<EndedWorkspace[]> {
    const free = Prisma.join(FREE_PLANS);
    const trialCutoff = new Date(now.getTime() - TRIAL_DAYS * DAY_MS);
    const rows = await this.prisma.$queryRaw<
      Array<{ organizationId: string; licenceKeys: string[]; licenceEnd: Date | null }>
    >`
      SELECT l.organization_id AS "organizationId",
             array_agg(l.license_key) AS "licenceKeys",
             max(l.expires_at) AS "licenceEnd"
      FROM licenses l
      WHERE l.organization_id > ${after}
      GROUP BY l.organization_id
      HAVING NOT bool_or(l.status = 'active' AND (l.expires_at IS NULL OR l.expires_at > ${now}))
         AND (bool_or(l.plan NOT IN (${free})) OR max(l.expires_at) IS NULL OR max(l.expires_at) <= ${trialCutoff})
      ORDER BY l.organization_id
      LIMIT ${MAX_WORKSPACES}`;
    if (rows.length === 0) return [];

    const ids = rows.map((row) => row.organizationId);
    const [people, kept, connectors] = await Promise.all([
      this.prisma.$queryRaw<Array<{ organizationId: string; email: string; paysElsewhere: boolean }>>`
        SELECT m.organization_id AS "organizationId", u.email,
               EXISTS (
                 SELECT 1 FROM organization_members other
                 JOIN licenses l ON l.organization_id = other.organization_id
                 WHERE other.user_id = u.id
                   AND other.organization_id <> m.organization_id
                   AND l.status = 'active'
                   AND (l.expires_at IS NULL OR l.expires_at > ${now})
                   AND l.plan NOT IN (${free})
               ) AS "paysElsewhere"
        FROM organization_members m
        JOIN users u ON u.id = m.user_id
        WHERE m.organization_id IN (${Prisma.join(ids)})`,
      this.prisma.workspaceKeepListEntry.findMany({
        where: { organizationId: { in: ids } },
        select: { organizationId: true, keepUntil: true },
      }),
      this.prisma.connector.groupBy({ by: ['organizationId'], where: { organizationId: { in: ids } } }),
    ]);
    const keepUntil = new Map(kept.map((entry) => [entry.organizationId, entry.keepUntil]));
    const withConnectors = new Set(connectors.map((row) => row.organizationId));
    return rows.map((row) => {
      const own = people.filter((person) => person.organizationId === row.organizationId);
      return {
        ...row,
        emails: own.map((person) => person.email),
        memberOfPayingWorkspace: own.some((person) => person.paysElsewhere),
        keepUntil: keepUntil.get(row.organizationId) ?? null,
        hasConnectors: withConnectors.has(row.organizationId),
      };
    });
  }
}

export function startOfDay(date: Date): Date {
  return new Date(Math.floor(date.getTime() / DAY_MS) * DAY_MS);
}

export function summarize(decisions: Decision[], now: Date): Omit<RetentionCount, 'keepListEndingSoon'> {
  const kind = (): KindCount => ({ due: 0, held: 0, wouldDelete: 0, withConnectors: 0 });
  const result: Omit<RetentionCount, 'keepListEndingSoon'> = {
    contract: kind(),
    trial: kind(),
    unanswered: 0,
    holds: {},
    newlyDue: 0,
    usualPerDay: 0,
    wouldDelete: [],
  };
  let weekBefore = 0;
  for (const decision of decisions) {
    if (decision.kind === 'unknown') {
      result.unanswered++;
      continue;
    }
    if (!decision.due) continue;
    const count = result[decision.kind];
    count.due++;
    if (decision.holds.length > 0) {
      count.held++;
      for (const reason of decision.holds) result.holds[reason] = (result.holds[reason] ?? 0) + 1;
      continue;
    }
    count.wouldDelete++;
    if (decision.hasConnectors) count.withConnectors++;
    result.wouldDelete.push(decision);
    const daysAgo = (now.getTime() - decision.dueAt!.getTime()) / DAY_MS;
    if (daysAgo < 1) result.newlyDue++;
    else if (daysAgo < 8) weekBefore++;
  }
  result.usualPerDay = weekBefore / 7;
  result.wouldDelete.sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.dueAt!.getTime() - b.dueAt!.getTime(),
  );
  return result;
}

export function isUnusual({ newlyDue, usualPerDay }: Pick<RetentionCount, 'newlyDue' | 'usualPerDay'>): boolean {
  return newlyDue >= UNUSUAL_MIN && newlyDue > UNUSUAL_FACTOR * usualPerDay;
}

/** The result in numbers only, for the log and the command line. */
export function describeCount(result: RetentionCount): string[] {
  const line = (name: string, days: number, { due, held, wouldDelete, withConnectors }: KindCount) =>
    `Workspace retention, counting only: ${name} ended more than ${days}d ago: ${due}, held back ${held}, would be deleted ${wouldDelete} (${withConnectors} with connectors)`;
  const holds = Object.entries(result.holds)
    .sort(([, a], [, b]) => b - a)
    .map(([reason, count]) => `${reason} ${count}`);
  return [
    line('contracts', CONTRACT_DAYS, result.contract),
    line('trials', TRIAL_DAYS, result.trial),
    `Workspace retention: held back by ${holds.join(', ') || 'nothing'}; without an answer from the licence site ${result.unanswered}; newly due in 24h ${result.newlyDue}; keep list entries ending within ${KEEP_LIST_NOTICE_DAYS}d ${result.keepListEndingSoon}`,
  ];
}
