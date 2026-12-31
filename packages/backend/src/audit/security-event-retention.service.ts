import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { runsBackgroundJobs } from '../common/process-role';
import type { Prisma } from '../generated/prisma/client';

/** Cloud: every event is deleted after 12 months. */
const CLOUD_RETENTION_DAYS = 365;

/**
 * Cloud: how long the events of a deleted workspace stay, to look into abuse
 * and into a workspace deleted from a hijacked account. The promise is 30 days;
 * two days less, so that a sweep that fails or a server that is down for a day
 * does not break it.
 */
const CLOUD_DETACHED_RETENTION_DAYS = 28;

/**
 * More rows than this due in one run means that something is wrong (a clock, a
 * setting, a mark on the wrong rows), and the run deletes nothing. A run every
 * six hours normally has a few hundred.
 */
const DEFAULT_MAX_ROWS = 10_000;

const FIRST_SWEEP_MS = 10 * 60 * 1000;
const SWEEP_MS = 6 * 60 * 60 * 1000;

const BATCH_SIZE = 1000;
/** Between batches, so that a large run leaves the database free for requests. */
const BATCH_PAUSE_MS = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SecurityEventRetention {
  /** 'count' only logs what 'delete' would delete. */
  mode: 'count' | 'delete';
  /** Days after which every event is deleted. 0 = never. */
  days: number;
  /** Days after which the events of a deleted workspace are deleted. 0 = no separate rule. */
  detachedDays: number;
  /** A run with more rows due than this deletes nothing. */
  maxRows: number;
}

/** Rows per rule; a row that both rules cover counts as detached. */
export interface SecurityEventCounts {
  detached: number;
  expired: number;
}

/**
 * The settings of the environment, or their defaults. Deleting needs the exact
 * word 'delete': a missing or misspelled mode only counts. A number that is not
 * a whole number ("12 months" would be read as 12) is reported and the default
 * applies.
 */
export function securityEventRetention(
  isCloud: boolean,
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = () => undefined,
): SecurityEventRetention {
  const whole = (name: string, pattern: RegExp, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    if (pattern.test(raw)) return Number(raw);
    warn(`${name} is not a whole number in range; using ${fallback}.`);
    return fallback;
  };
  const mode = env.SECURITY_EVENT_RETENTION_MODE?.trim() || 'count';
  if (mode !== 'count' && mode !== 'delete') {
    warn("SECURITY_EVENT_RETENTION_MODE is neither 'count' nor 'delete'; only counting.");
  }
  return {
    mode: mode === 'delete' ? 'delete' : 'count',
    days: whole('SECURITY_EVENT_RETENTION_DAYS', /^\d{1,5}$/, isCloud ? CLOUD_RETENTION_DAYS : 0),
    detachedDays: whole(
      'SECURITY_EVENT_DETACHED_RETENTION_DAYS',
      /^\d{1,5}$/,
      isCloud ? CLOUD_DETACHED_RETENTION_DAYS : 0,
    ),
    maxRows: whole('SECURITY_EVENT_RETENTION_MAX_ROWS', /^\d{1,9}$/, DEFAULT_MAX_ROWS),
  };
}

/**
 * Deletes old rows of the security log (`security_events`): every event after
 * SECURITY_EVENT_RETENTION_DAYS, and the events of a deleted workspace
 * SECURITY_EVENT_DETACHED_RETENTION_DAYS after its deletion (`detachedAt`).
 *
 * Nothing is deleted anywhere until SECURITY_EVENT_RETENTION_MODE=delete is set:
 * until then a run logs how many rows each rule would delete. The periods are
 * set by default on Cloud only: an update must not delete someone's audit trail.
 * See docs/operations/security-log.md.
 */
@Injectable()
export class SecurityEventRetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SecurityEventRetentionService.name);
  private readonly retention: SecurityEventRetention;
  private firstSweep?: ReturnType<typeof setTimeout>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;

  constructor(
    private readonly prisma: PrismaService,
    deployment: DeploymentService,
  ) {
    this.retention = securityEventRetention(deployment.isCloud(), process.env, (m) => this.logger.warn(m));
  }

  onModuleInit(): void {
    if (!runsBackgroundJobs()) return;
    const { mode, days, detachedDays, maxRows } = this.retention;
    if (days === 0 && detachedDays === 0) return;
    this.logger.log(
      `Security log retention: mode ${mode}, ${days}d for every event, ${detachedDays}d after a workspace or account was deleted (0 = off), at most ${maxRows} per run`,
    );
    const sweep = () => void this.sweep();
    this.firstSweep = setTimeout(sweep, FIRST_SWEEP_MS);
    this.firstSweep.unref?.();
    this.sweepTimer = setInterval(sweep, SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.firstSweep) clearTimeout(this.firstSweep);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  /**
   * What was due and what was deleted. Never throws: a failed sweep is logged
   * and the next one tries again. The log gets counts only: what the rows said
   * must not live on there.
   */
  async sweep(now: Date = new Date()): Promise<{ due: SecurityEventCounts; deleted: SecurityEventCounts }> {
    const result = { due: { detached: 0, expired: 0 }, deleted: { detached: 0, expired: 0 } };
    if (this.running) return result;
    this.running = true;
    const { mode, days, detachedDays, maxRows } = this.retention;
    const text = ({ detached, expired }: SecurityEventCounts) =>
      `${detached} event(s) of workspaces or accounts deleted more than ${detachedDays}d ago, ${expired} other event(s) older than ${days}d`;
    // Without a workspace, always: a mark on the row of a living one is a mistake.
    const detached: Prisma.SecurityEventWhereInput | null =
      detachedDays > 0 ? { organizationId: null, detachedAt: { lt: daysBefore(now, detachedDays) } } : null;
    const expired: Prisma.SecurityEventWhereInput | null =
      days > 0 ? { createdAt: { lt: daysBefore(now, days) } } : null;
    try {
      const { securityEvent } = this.prisma;
      const rules = [detached, expired].filter((rule) => rule !== null);
      if (rules.length === 0) return result;
      const total = await securityEvent.count({ where: { OR: rules } });
      result.due.detached = detached ? await securityEvent.count({ where: detached }) : 0;
      result.due.expired = total - result.due.detached;

      if (mode === 'count') {
        const refused = total > maxRows ? `; more than the ${maxRows} allowed per run, so it would delete nothing` : '';
        this.logger.log(`Security log retention, counting only: would delete ${text(result.due)}${refused}`);
        return result;
      }
      if (total > maxRows) {
        this.logger.error(
          `Security log retention stopped, nothing deleted: ${total} events are due, more than the ${maxRows} allowed per run (SECURITY_EVENT_RETENTION_MAX_ROWS): ${text(result.due)}`,
        );
        return result;
      }
      if (detached) {
        await this.deleteWhere(detached, result.due.detached, (n) => (result.deleted.detached += n));
      }
      if (expired) {
        await this.deleteWhere(expired, result.due.expired, (n) => (result.deleted.expired += n));
      }
    } catch (err) {
      this.logger.error(`Security log retention failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
    if (result.deleted.detached + result.deleted.expired > 0) {
      this.logger.log(`Security log retention: deleted ${text(result.deleted)}`);
    }
    return result;
  }

  /** At most the `due` rows that were counted, whatever the table holds by now. */
  private async deleteWhere(
    where: Prisma.SecurityEventWhereInput,
    due: number,
    onDeleted: (count: number) => void,
  ): Promise<void> {
    let left = due;
    while (left > 0 && !this.stopped) {
      const rows = await this.prisma.securityEvent.findMany({
        where,
        take: Math.min(BATCH_SIZE, left),
        select: { id: true },
      });
      if (rows.length === 0) return;
      const { count } = await this.prisma.securityEvent.deleteMany({
        where: { AND: [where, { id: { in: rows.map((row) => row.id) } }] },
      });
      onDeleted(count);
      left -= rows.length;
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, BATCH_PAUSE_MS));
    }
  }
}

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}
