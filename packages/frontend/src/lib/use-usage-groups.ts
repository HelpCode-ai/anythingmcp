'use client';

import { useCallback, useEffect, useState } from 'react';
import { usageAnalytics, type UsageGroup } from '@/lib/api';

export interface UsageGroups {
  groups: UsageGroup[];
  /** User id to group id, for members who are in one. */
  groupOf: Map<string, string>;
  /** User names are on in usage reports: only then can earlier months change. */
  names: boolean;
  /** Usage reports are on. While they are off, nothing is added: groups can be renamed and deleted, and people moved or taken out. */
  enabled: boolean;
  /** Usage reports are on, or groups are left from when they were. */
  relevant: boolean;
}

/** The groups for usage reports. `null` until they are known; `failed` when they could not be loaded. */
export function useUsageGroups(token: string | null | undefined) {
  const [data, setData] = useState<UsageGroups | null>(null);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    if (!token) return;
    try {
      const [settings, { groups, members }] = await Promise.all([usageAnalytics.settings(token), usageAnalytics.groups(token)]);
      setData({
        groups,
        groupOf: new Map(members.map((m) => [m.userId, m.groupId])),
        names: settings.names,
        enabled: settings.enabled,
        relevant: settings.enabled || groups.length > 0,
      });
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [token]);

  useEffect(() => { void reload(); }, [reload]);

  return { data, failed, reload };
}
