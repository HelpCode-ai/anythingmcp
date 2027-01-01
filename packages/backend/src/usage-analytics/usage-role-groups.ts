import { USAGE_MIN_GROUP } from './usage-analytics-builtins';
import type { UserConnectorMonthUsageRow } from './usage-analytics.queries';

export interface RolePerson {
  id: string;
  status: 'active' | 'deactivated' | 'former';
  isAdmin: boolean;
  roles: string[];
}

export interface AnonymousGroup {
  /** The key the caller gave the group; `null`: the groups shown together. */
  name: string | null;
  members: Set<string>;
  rows: UserConnectorMonthUsageRow[];
  /** Connectors at least USAGE_MIN_GROUP people of the group used, in every month that has a call; none for the merged group. */
  connectorIds: Set<string>;
}

export const FORMER_GROUP = '(former or deactivated members)';
export const ADMIN_GROUP = '(administrators without a role)';
export const NO_ROLE_GROUP = '(members without a role)';

/**
 * The role report for a caller who may not see figures per person.
 *
 * Each person is in exactly one group, the smallest of their roles: with a
 * person in two rows, the rows and the total could be subtracted down to them.
 */
export function anonymousRoleGroups(
  people: Iterable<RolePerson>,
  rows: UserConnectorMonthUsageRow[],
  months: string[],
): AnonymousGroup[] {
  const all = [...people];
  const headcount = new Map<string, number>();
  for (const p of all) if (p.status === 'active') for (const r of p.roles) headcount.set(r, (headcount.get(r) ?? 0) + 1);
  const smaller = (a: string, b: string) => (headcount.get(a) ?? 0) - (headcount.get(b) ?? 0) || (a < b ? -1 : 1);
  const groupOf = (p: RolePerson) =>
    p.status !== 'active' ? FORMER_GROUP : p.roles.length ? [...p.roles].sort(smaller)[0] : p.isAdmin ? ADMIN_GROUP : NO_ROLE_GROUP;

  const members = new Map<string, Set<string>>();
  const groupById = new Map<string, string>();
  for (const p of all) {
    const g = groupOf(p);
    groupById.set(p.id, g);
    members.set(g, (members.get(g) ?? new Set()).add(p.id));
  }
  const byGroup = new Map<string, UserConnectorMonthUsageRow[]>([...members.keys()].map((g) => [g, []]));
  for (const r of rows) {
    // An account that no longer exists is no one in particular, like the people who left.
    if (r.user_id === null) continue;
    const g = groupById.get(r.user_id) ?? FORMER_GROUP;
    if (!byGroup.has(g)) byGroup.set(g, []);
    if (!members.has(g)) members.set(g, new Set());
    members.get(g)!.add(r.user_id);
    byGroup.get(g)!.push(r);
  }
  return anonymousGroups(members, byGroup, months);
}

/**
 * Puts together what a caller who may not see figures per person must not see
 * alone. In each month a person is in exactly one group.
 *
 * What is shown alone is decided month by month. In each month, the groups with
 * fewer than USAGE_MIN_GROUP active people are put together, with the next
 * smallest one while they are still too few. A longer period puts together
 * every group that is in any of its months. So the answer for a period says
 * nothing about a month that the answer for that month alone would not say, and
 * subtracting two periods leads to no smaller group.
 */
export function anonymousGroups(
  members: Map<string, Set<string>>,
  byGroup: Map<string, UserConnectorMonthUsageRow[]>,
  months: string[],
): AnonymousGroup[] {
  const merged = new Set<string>();
  for (const month of months) {
    const active = [...byGroup].map(([name, own]) => ({ name, users: users(own.filter((r) => r.month === month)) }));
    active.sort((a, b) => a.users.size - b.users.size || (a.name < b.name ? -1 : 1));
    let count = 0;
    let together = 0;
    for (const { name, users: u } of active) {
      // Also when only roles nobody used are together so far: "1 person, 0 active" is about one person.
      if (u.size >= USAGE_MIN_GROUP && (count === 0 || together >= USAGE_MIN_GROUP)) break;
      merged.add(name);
      count++;
      together += u.size;
    }
  }

  const alone = [...byGroup.keys()].filter((g) => !merged.has(g));
  const result: AnonymousGroup[] = alone.map((name) => {
    const own = byGroup.get(name)!;
    return { name, members: members.get(name)!, rows: own, connectorIds: commonConnectors(own, months) };
  });
  if (merged.size) {
    result.push({
      name: null,
      members: new Set([...merged].flatMap((g) => [...members.get(g)!])),
      rows: [...merged].flatMap((g) => byGroup.get(g)!),
      connectorIds: new Set(),
    });
  }
  return result;
}

function commonConnectors(rows: UserConnectorMonthUsageRow[], months: string[]): Set<string> {
  const byConnector = new Map<string, UserConnectorMonthUsageRow[]>();
  for (const r of rows) if (r.connector_id) byConnector.set(r.connector_id, [...(byConnector.get(r.connector_id) ?? []), r]);
  return new Set(
    [...byConnector]
      .filter(([, own]) =>
        months.every((m) => {
          const n = users(own.filter((r) => r.month === m)).size;
          return n === 0 || n >= USAGE_MIN_GROUP;
        }),
      )
      .map(([id]) => id),
  );
}

function users(rows: UserConnectorMonthUsageRow[]): Set<string> {
  return new Set(rows.map((r) => r.user_id as string));
}
