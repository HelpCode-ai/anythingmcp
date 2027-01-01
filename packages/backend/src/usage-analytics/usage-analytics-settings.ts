import { Injectable, Logger } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { FIRST_MONTH, currentMonth } from './usage-groups';
import { UsageAnalyticsUnavailableError, positiveDays } from './usage-period';

export const USAGE_ANALYTICS_SETTINGS_KEY = 'usage_analytics';
/** A key of its own: a version without groups writes the switches anew, and must not lose the history of the choice. */
export const USAGE_SPLITS_KEY = 'usage_analytics_splits';
/** Days after which the calls of this workspace are deleted, where that is sooner than on the whole server (#1971). */
const WORKSPACE_RETENTION_KEY = 'invocation_retention_days';

/**
 * The report a caller without figures per person gets. Only one of them: with
 * both, a role and a group that differ in one person show that person's figures.
 */
export const USAGE_SPLITS = ['role', 'group'] as const;
export type UsageSplit = (typeof USAGE_SPLITS)[number];

/**
 * A choice and the month it counts from (YYYY-MM), until the next one. A month
 * keeps its choice: otherwise an administrator could switch, and read both
 * reports on the same month. `none`: it is not known which report there was,
 * so there is neither.
 */
export interface UsageSplitChange {
  from: string;
  split: UsageSplit | 'none';
}

/** The stored history could not be read. */
const UNKNOWN_SPLITS: UsageSplitChange[] = [{ from: FIRST_MONTH, split: 'none' }];

/** The switches of Usage Analytics (#2249), per workspace. */
export interface UsageAnalyticsSettings {
  /** Off: no tool, page, API route or export of the feature returns a figure. */
  enabled: boolean;
  /** Off: no name, e-mail address or other direct identifier is returned. */
  names: boolean;
  /** The choice today. `null`: it could not be read, and an administrator has to choose again. */
  split: UsageSplit | null;
  /** Every choice, oldest first. Before the first one: by role. */
  splits: UsageSplitChange[];
}

/** The report of one month. */
export const splitIn = (splits: UsageSplitChange[], month: string): UsageSplitChange['split'] => splits.filter((s) => s.from <= month).at(-1)?.split ?? 'role';

/** The choice counts from this month on. Another one in the same month takes its place. */
function chooseSplit(splits: UsageSplitChange[], split: UsageSplit, month = currentMonth()): UsageSplitChange[] {
  const kept = splits.filter((s) => s.from < month);
  return splitIn(kept, month) === split ? kept : [...kept, { from: month, split }];
}

/** Why somebody without figures per person does not get this report for these months, or `null` when they do. */
export function splitRefusal(splits: UsageSplitChange[], wanted: UsageSplit, months: string[]): { other: UsageSplit | null; message: string } | null {
  const month = months.find((m) => splitIn(splits, m) !== wanted);
  if (!month) return null;
  const other = splitIn(splits, month);
  const now = splits.at(-1);
  return {
    other: other === 'none' ? null : other,
    message:
      (other === 'none'
        ? `Without figures per person, there is no report on ${month} by role or by group: the choice of that month could not be read. `
        : `Without figures per person, this workspace reports ${month} by ${other}, not by ${wanted}. `) +
      (now?.split === wanted
        ? `It reports by ${wanted} from ${now.from} on, and a month can be reported once it is over.`
        : 'An administrator can change this on the Analytics page, for the current month and later ones.'),
  };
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
export function parseUsageAnalyticsSettings(value: unknown): Pick<UsageAnalyticsSettings, 'enabled' | 'names'> {
  const v = (read(value) ?? {}) as { enabled?: unknown; names?: unknown };
  const enabled = v.enabled === true;
  return { enabled, names: enabled && v.names === true };
}

/**
 * The stored history of the choice; `null` where there is none. When any part
 * of it is not valid, no month has a report by role or by group until an
 * administrator chooses again: a month could open a second time otherwise.
 */
export function parseUsageSplits(value: unknown): UsageSplitChange[] {
  if (value === null) return [];
  const list = read(value);
  const valid =
    Array.isArray(list) &&
    list.every(
      (s: Partial<UsageSplitChange> | null, i) =>
        /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s?.from)) && ['role', 'group', 'none'].includes(String(s?.split)) && (i === 0 || String(list[i - 1].from) < String(s!.from)),
    );
  return valid ? list.map(({ from, split }: UsageSplitChange) => ({ from, split })) : UNKNOWN_SPLITS;
}

/** The choice of the last entry. */
function latest(splits: UsageSplitChange[]): UsageSplit | null {
  const { split } = splits.at(-1) ?? { split: 'role' as const };
  return split === 'none' ? null : split;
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

const lockName = (organizationId: string) => `usage-analytics-connector:${organizationId}`;

/** Switching, following the switch, adding the connector and changing groups wait for each other, in every server process. */
export async function lockUsageAnalytics(tx: Prisma.TransactionClient, organizationId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockName(organizationId)}, 0))`;
}

/** The same lock without waiting: `false` when somebody else has it. */
export async function tryLockUsageAnalytics(tx: Prisma.TransactionClient, organizationId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${lockName(organizationId)}, 0)) AS locked`;
  return row.locked;
}

type SettingsReader = Pick<Prisma.TransactionClient, 'orgSettings' | 'organization'>;

/** What an administrator chose; without a choice the default, always without names. */
export async function readUsageAnalyticsSettings(db: SettingsReader, organizationId: string): Promise<UsageAnalyticsSettings> {
  const stored = await readSetting(db, organizationId, USAGE_ANALYTICS_SETTINGS_KEY);
  const switches = stored !== null ? parseUsageAnalyticsSettings(stored) : { enabled: await onByDefault(db, organizationId), names: false };
  const splits = parseUsageSplits(await readSetting(db, organizationId, USAGE_SPLITS_KEY));
  return { ...switches, split: latest(splits), splits };
}

async function readSetting(db: Pick<Prisma.TransactionClient, 'orgSettings'>, organizationId: string, key: string) {
  const row = await db.orgSettings.findUnique({ where: { organizationId_key: { organizationId, key } }, select: { value: true } });
  return row?.value ?? null;
}

async function writeSetting(tx: Prisma.TransactionClient, organizationId: string, key: string, content: unknown): Promise<void> {
  const value = JSON.stringify(content);
  await tx.orgSettings.upsert({ where: { organizationId_key: { organizationId, key } }, create: { organizationId, key, value }, update: { value } });
}

/** Read on every call, not cached: switching off applies at once in every server process. */
@Injectable()
export class UsageAnalyticsSettingsService {
  private readonly logger = new Logger(UsageAnalyticsSettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async get(organizationId: string): Promise<UsageAnalyticsSettings> {
    const settings = await readUsageAnalyticsSettings(this.prisma, organizationId);
    if (settings.split === null) {
      this.logger.warn(`${USAGE_SPLITS_KEY} of workspace ${organizationId} is not valid. Reports by role and by group without figures per person are refused until an administrator chooses one again.`);
    }
    return settings;
  }

  /** `before` is what this call replaced, also when somebody else switches at the same moment. Without `split` it stays as it is. */
  async set(organizationId: string, next: Pick<UsageAnalyticsSettings, 'enabled' | 'names'> & { split?: UsageSplit }) {
    const { before, after } = await this.prisma.$transaction(async (tx) => {
      await lockUsageAnalytics(tx, organizationId);
      const replaced = await readUsageAnalyticsSettings(tx, organizationId);
      const switches = parseUsageAnalyticsSettings({ enabled: next.enabled, names: next.names });
      await writeSetting(tx, organizationId, USAGE_ANALYTICS_SETTINGS_KEY, switches);
      if (!next.split || next.split === replaced.split) return { before: replaced, after: { ...replaced, ...switches } };
      const splits = chooseSplit(replaced.splits, next.split);
      await writeSetting(tx, organizationId, USAGE_SPLITS_KEY, splits);
      return { before: replaced, after: { ...switches, split: next.split, splits } };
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
