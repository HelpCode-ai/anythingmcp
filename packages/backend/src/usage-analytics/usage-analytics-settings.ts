import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { positiveDays } from './usage-period';

export const USAGE_ANALYTICS_SETTINGS_KEY = 'usage_analytics';
/** Days after which the calls of this workspace are deleted, where that is sooner than on the whole server (#1971). */
const WORKSPACE_RETENTION_KEY = 'invocation_retention_days';

/** The two switches of Usage Analytics (#2249), per workspace. */
export interface UsageAnalyticsSettings {
  /** Off: no tool, page, API route or export of the feature returns a figure. */
  enabled: boolean;
  /** Off: no name, e-mail address or other direct identifier is returned. */
  names: boolean;
}

/** Where no administrator has set the switches: reports, without anybody's name. */
export const USAGE_ANALYTICS_DEFAULTS: UsageAnalyticsSettings = { enabled: true, names: false };

/**
 * `null` or `undefined`: nothing is stored, so the defaults apply. In a stored
 * value only `true` counts, so a damaged one reads as off, the reports too: it
 * may have been a "no". Names are never on while the feature is off, so that
 * switching it on again does not show them unasked.
 */
export function parseUsageAnalyticsSettings(value: unknown): UsageAnalyticsSettings {
  if (value === null || value === undefined) return { ...USAGE_ANALYTICS_DEFAULTS };
  const v = (read(value) ?? {}) as { enabled?: unknown; names?: unknown };
  const enabled = v.enabled === true;
  return { enabled, names: enabled && v.names === true };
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

export async function readUsageAnalyticsSettings(
  db: Pick<Prisma.TransactionClient, 'orgSettings'>,
  organizationId: string,
): Promise<UsageAnalyticsSettings> {
  return parseUsageAnalyticsSettings(await readSetting(db, organizationId, USAGE_ANALYTICS_SETTINGS_KEY));
}

async function readSetting(db: Pick<Prisma.TransactionClient, 'orgSettings'>, organizationId: string, key: string) {
  const row = await db.orgSettings.findUnique({ where: { organizationId_key: { organizationId, key } }, select: { value: true } });
  return row?.value ?? null;
}

/** Read on every call, not cached: switching off applies at once in every server process. */
@Injectable()
export class UsageAnalyticsSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  get(organizationId: string): Promise<UsageAnalyticsSettings> {
    return readUsageAnalyticsSettings(this.prisma, organizationId);
  }

  /** `before` is what this call replaced, also when somebody else switches at the same moment. */
  async set(organizationId: string, next: UsageAnalyticsSettings) {
    const after = parseUsageAnalyticsSettings(next);
    const before = await this.prisma.$transaction(async (tx) => {
      await lockUsageAnalytics(tx, organizationId);
      const replaced = await readUsageAnalyticsSettings(tx, organizationId);
      const value = JSON.stringify(after);
      await tx.orgSettings.upsert({
        where: { organizationId_key: { organizationId, key: USAGE_ANALYTICS_SETTINGS_KEY } },
        create: { organizationId, key: USAGE_ANALYTICS_SETTINGS_KEY, value },
        update: { value },
      });
      return replaced;
    });
    return { before, after, changed: before.enabled !== after.enabled || before.names !== after.names };
  }

  /** The shorter log retention of one workspace (#1971), or `null`. */
  async workspaceRetentionDays(organizationId: string): Promise<number | null> {
    return positiveDays(await readSetting(this.prisma, organizationId, WORKSPACE_RETENTION_KEY));
  }
}
