import { Injectable, Logger } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { UsageAnalyticsUnavailableError, positiveDays } from './usage-period';

export const USAGE_ANALYTICS_SETTINGS_KEY = 'usage_analytics';
/** Days after which the calls of this workspace are deleted, where that is sooner than on the whole server (#1971). */
const WORKSPACE_RETENTION_KEY = 'invocation_retention_days';

/**
 * The report a caller without figures per person gets. Only one of them: with
 * both, a role and a group that differ in one person show that person's figures.
 */
export const USAGE_SPLITS = ['role', 'group'] as const;
export type UsageSplit = (typeof USAGE_SPLITS)[number];

/** The switches of Usage Analytics (#2249), per workspace. */
export interface UsageAnalyticsSettings {
  /** Off: no tool, page, API route or export of the feature returns a figure. */
  enabled: boolean;
  /** Off: no name, e-mail address or other direct identifier is returned. */
  names: boolean;
  split: UsageSplit;
}

/**
 * On Cloud, only workspaces created from this moment on start with usage
 * reports on. The published legal texts name the same day: move both together.
 */
export const USAGE_REPORTS_CLOUD_START = new Date('2027-01-01T00:00:00+01:00');

/** `builtin`: the variable is not set, or `on`, which changes nothing. Any other value counts as `off`. */
export function usageReportsDefault(value = process.env.USAGE_REPORTS_DEFAULT): 'builtin' | 'off' {
  return ['', 'on'].includes((value ?? '').trim().toLowerCase()) ? 'builtin' : 'off';
}

/**
 * Whether usage reports are on in a workspace whose administrators have not
 * chosen. No setting switches them on for a Cloud workspace from before the
 * start: that takes one of its administrators.
 */
async function onByDefault(db: SettingsReader, organizationId: string): Promise<boolean> {
  if (usageReportsDefault() === 'off') return false;
  if (!new DeploymentService().isCloud()) return true;
  const org = await db.organization.findUnique({ where: { id: organizationId }, select: { createdAt: true } });
  return !!org && org.createdAt >= USAGE_REPORTS_CLOUD_START;
}

/**
 * The stored switches. Only `true` counts, so a damaged value reads as off, the
 * reports too: it may have been a "no". Names are never on while the feature is
 * off, so that switching it on again does not show them unasked.
 */
export function parseUsageAnalyticsSettings(value: unknown): UsageAnalyticsSettings {
  const v = (read(value) ?? {}) as { enabled?: unknown; names?: unknown; split?: unknown };
  const enabled = v.enabled === true;
  return { enabled, names: enabled && v.names === true, split: v.split === 'group' ? 'group' : 'role' };
}

/** Also takes the value as the settings table stores it, as JSON text. */
function read(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Switching, following the switch and adding the connector wait for each other, in every server process. */
export async function lockUsageAnalytics(tx: Prisma.TransactionClient, organizationId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`usage-analytics-connector:${organizationId}`}, 0))`;
}

type SettingsReader = Pick<Prisma.TransactionClient, 'orgSettings' | 'organization'>;

/** What an administrator chose; without a choice the default, always without names. */
export async function readUsageAnalyticsSettings(db: SettingsReader, organizationId: string): Promise<UsageAnalyticsSettings> {
  const stored = await readSetting(db, organizationId, USAGE_ANALYTICS_SETTINGS_KEY);
  if (stored !== null) return parseUsageAnalyticsSettings(stored);
  return { enabled: await onByDefault(db, organizationId), names: false, split: 'role' };
}

async function readSetting(db: Pick<Prisma.TransactionClient, 'orgSettings'>, organizationId: string, key: string) {
  const row = await db.orgSettings.findUnique({ where: { organizationId_key: { organizationId, key } }, select: { value: true } });
  return row?.value ?? null;
}

/** Read on every call, not cached: switching off applies at once in every server process. */
@Injectable()
export class UsageAnalyticsSettingsService {
  private readonly logger = new Logger(UsageAnalyticsSettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  get(organizationId: string): Promise<UsageAnalyticsSettings> {
    return readUsageAnalyticsSettings(this.prisma, organizationId);
  }

  /** `before` is what this call replaced, also when somebody else switches at the same moment. Without `split` it stays as it is. */
  async set(organizationId: string, next: Omit<UsageAnalyticsSettings, 'split'> & { split?: UsageSplit }) {
    const { before, after } = await this.prisma.$transaction(async (tx) => {
      await lockUsageAnalytics(tx, organizationId);
      const replaced = await readUsageAnalyticsSettings(tx, organizationId);
      const stored = parseUsageAnalyticsSettings({ enabled: next.enabled, names: next.names, split: next.split ?? replaced.split });
      const value = JSON.stringify(stored);
      await tx.orgSettings.upsert({
        where: { organizationId_key: { organizationId, key: USAGE_ANALYTICS_SETTINGS_KEY } },
        create: { organizationId, key: USAGE_ANALYTICS_SETTINGS_KEY, value },
        update: { value },
      });
      return { before: replaced, after: stored };
    });
    const changed = before.enabled !== after.enabled || before.names !== after.names || before.split !== after.split;
    return { before, after, changed };
  }

  /**
   * The shorter log retention of one workspace (#1971), or `null` where none is
   * stored. A value that is no number of days is refused: calls may be deleted
   * that a report would take for complete.
   */
  async workspaceRetentionDays(organizationId: string): Promise<number | null> {
    const stored = await readSetting(this.prisma, organizationId, WORKSPACE_RETENTION_KEY);
    if (stored === null) return null;
    const days = positiveDays(stored);
    if (days === null) {
      this.logger.warn(`${WORKSPACE_RETENTION_KEY} of workspace ${organizationId} is not a positive number of days. Reports on complete months are refused.`);
      throw new UsageAnalyticsUnavailableError(
        'It is not known which months are complete: the number of days this workspace keeps its calls is stored wrongly. Whoever runs this server can correct it.',
      );
    }
    return days;
  }
}
