import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { runsBackgroundJobs } from '../common/process-role';

/** Cloud: every event is deleted after 12 months. */
const CLOUD_RETENTION_DAYS = 365;

/**
 * Cloud: how long the events of a deleted workspace stay, to look into abuse
 * and into a workspace deleted from a hijacked account. The promise is 30 days;
 * two days less, so that a sweep that fails or a server that is down for a day
 * does not break it.
 */
const CLOUD_DETACHED_RETENTION_DAYS = 28;

const FIRST_SWEEP_MS = 10 * 60 * 1000;
const SWEEP_MS = 6 * 60 * 60 * 1000;

const BATCH_SIZE = 1000;
/** Between batches, so that a large first run leaves the database free for requests. */
const BATCH_PAUSE_MS = 200;
/** Per rule and run; the next run continues where this one stopped. */
const MAX_BATCHES = 500;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SecurityEventRetention {
  /** Days after which every event is deleted. 0 = never. */
  days: number;
  /** Days after which the events of a deleted workspace are deleted. 0 = no separate rule. */
  detachedDays: number;
}

/**
 * The deployment's default, or the whole number of days set in the environment
 * (0 = off). Anything else is not a number of days ("12 months" would be read as
 * 12), so it is reported and the default applies.
 */
export function securityEventRetention(
  isCloud: boolean,
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = () => undefined,
): SecurityEventRetention {
  const days = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    if (/^\d{1,5}$/.test(raw)) return Number(raw);
    warn(`${name} is not a whole number of days; using ${fallback === 0 ? '0 (keep everything)' : fallback}.`);
    return fallback;
  };
  return {
    days: days('SECURITY_EVENT_RETENTION_DAYS', isCloud ? CLOUD_RETENTION_DAYS : 0),
    detachedDays: days('SECURITY_EVENT_DETACHED_RETENTION_DAYS', isCloud ? CLOUD_DETACHED_RETENTION_DAYS : 0),
  };
}

/**
 * Deletes old rows of the security log (`security_events`): every event after
 * SECURITY_EVENT_RETENTION_DAYS, and the events of a deleted workspace
 * SECURITY_EVENT_DETACHED_RETENTION_DAYS after its deletion (`detachedAt`).
 *
 * On by default on Cloud only. Self-hosted keeps everything until the operator
 * sets a number of days: an update must not delete someone's audit trail. See
 * docs/operations/security-log.md.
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
    if (this.retention.days === 0 && this.retention.detachedDays === 0) return;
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

  /** Never throws: a failed sweep is logged and the next one tries again. */
  async sweep(now: Date = new Date()): Promise<{ expired: number; detached: number }> {
    const deleted = { expired: 0, detached: 0 };
    if (this.running) return deleted;
    this.running = true;
    const { days, detachedDays } = this.retention;
    try {
      if (detachedDays > 0) {
        await this.deleteBefore('detachedAt', daysBefore(now, detachedDays), (n) => (deleted.detached += n));
      }
      if (days > 0) {
        await this.deleteBefore('createdAt', daysBefore(now, days), (n) => (deleted.expired += n));
      }
    } catch (err) {
      this.logger.error(`Security log retention failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
    // Counts only: what the rows said must not live on in the server's log.
    if (deleted.detached > 0) {
      this.logger.log(
        `Security log retention: deleted ${deleted.detached} event(s) of workspaces or accounts deleted more than ${detachedDays}d ago`,
      );
    }
    if (deleted.expired > 0) {
      this.logger.log(`Security log retention: deleted ${deleted.expired} event(s) older than ${days}d`);
    }
    return deleted;
  }

  private async deleteBefore(
    field: 'createdAt' | 'detachedAt',
    cutoff: Date,
    onDeleted: (count: number) => void,
  ): Promise<void> {
    for (let batch = 0; batch < MAX_BATCHES && !this.stopped; batch++) {
      const rows = await this.prisma.securityEvent.findMany({
        where: { [field]: { lt: cutoff } },
        orderBy: { [field]: 'asc' },
        take: BATCH_SIZE,
        select: { id: true },
      });
      if (rows.length === 0) return;
      const { count } = await this.prisma.securityEvent.deleteMany({
        where: { id: { in: rows.map((row) => row.id) } },
      });
      onDeleted(count);
      if (rows.length < BATCH_SIZE) return;
      await new Promise((resolve) => setTimeout(resolve, BATCH_PAUSE_MS));
    }
  }
}

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}
