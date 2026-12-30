import { Injectable } from '@nestjs/common';
import { OrgSettingsService } from '../settings/org-settings.service';

export const USAGE_ANALYTICS_SETTINGS_KEY = 'usage_analytics';

/** The two switches of Usage Analytics (#2249), per workspace. */
export interface UsageAnalyticsSettings {
  /** Off: no tool, page, API route or export of the feature returns a figure. */
  enabled: boolean;
  /** Off: no name, e-mail address or other direct identifier is returned. */
  names: boolean;
}

/**
 * Both switches are off until an administrator turns them on: the reports are
 * employee data. Only a stored `true` counts, so a missing or damaged value
 * reads as off. Names are never on while the feature is off, so that switching
 * it on again does not show them unasked.
 */
export function parseUsageAnalyticsSettings(value: unknown): UsageAnalyticsSettings {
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

/** Read on every call, not cached: switching off applies at once in every server process. */
@Injectable()
export class UsageAnalyticsSettingsService {
  constructor(private readonly orgSettings: OrgSettingsService) {}

  async get(organizationId: string): Promise<UsageAnalyticsSettings> {
    return parseUsageAnalyticsSettings(await this.orgSettings.getJson(organizationId, USAGE_ANALYTICS_SETTINGS_KEY));
  }

  async set(organizationId: string, next: UsageAnalyticsSettings) {
    const before = await this.get(organizationId);
    const after = parseUsageAnalyticsSettings(next);
    await this.orgSettings.setJson(organizationId, USAGE_ANALYTICS_SETTINGS_KEY, after);
    return { before, after, changed: before.enabled !== after.enabled || before.names !== after.names };
  }
}
