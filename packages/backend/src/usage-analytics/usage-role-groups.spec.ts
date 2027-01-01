import { anonymousRoleGroups, type AnonymousRoleGroup, type RolePerson } from './usage-role-groups';
import type { UserConnectorMonthUsageRow } from './usage-analytics.queries';

const person = (id: string, roles: string[], over: Partial<RolePerson> = {}): RolePerson => ({ id, roles, status: 'active', isAdmin: false, ...over });
const team = (role: string, n: number) => Array.from({ length: n }, (_, i) => person(`${role}${i}`, [role]));
const row = (user_id: string | null, calls: number, month = '2026-11', connector_id = 'crm'): UserConnectorMonthUsageRow =>
  ({ user_id, connector_id, connector_name: connector_id, month, calls, errors: 0 }) as UserConnectorMonthUsageRow;
const show = (groups: AnonymousRoleGroup[]) =>
  Object.fromEntries(groups.map((g) => [g.name ?? 'together', { people: g.members.size, active: new Set(g.rows.map((r) => r.user_id)).size, calls: g.rows.reduce((n, r) => n + r.calls, 0) }]));
const NOV = ['2026-11'];

describe('role groups without figures per person', () => {
  it('rows and total never add up to a person with two roles', () => {
    // Counted in both, the two roles would show 48 + 51 of 62 calls: the difference is one person's.
    const people = [...team('Sales', 6), ...team('Service', 6), person('both', ['Sales', 'Service'])];
    const rows = [...people.slice(0, 6).map((p) => row(p.id, 2)), ...people.slice(6, 12).map((p) => row(p.id, 3)), row('both', 32)];
    const groups = anonymousRoleGroups(people, rows, NOV);
    expect(groups.reduce((n, g) => n + g.members.size, 0)).toBe(people.length);
    expect(groups.reduce((n, g) => n + g.rows.reduce((m, r) => m + r.calls, 0), 0)).toBe(62);
    const all = groups.flatMap((g) => [...g.members]);
    expect(new Set(all).size).toBe(all.length);
  });

  it('a big role with one active person is not shown alone', () => {
    const people = [...team('Sales', 20), ...team('Service', 8)];
    const rows = [row('Sales0', 40), ...people.slice(20).map((p) => row(p.id, 1))];
    // Service would be the whole rest, so it goes in as well.
    expect(show(anonymousRoleGroups(people, rows, NOV))).toEqual({ together: { people: 28, active: 9, calls: 48 } });
  });

  it('puts small groups together until at least 5 active people are in them', () => {
    const people = [...team('A', 2), ...team('B', 3), ...team('C', 7), ...team('D', 9)];
    const rows = people.map((p) => row(p.id, 1));
    expect(show(anonymousRoleGroups(people, rows, NOV))).toEqual({
      together: { people: 5, active: 5, calls: 5 }, C: { people: 7, active: 7, calls: 7 }, D: { people: 9, active: 9, calls: 9 },
    });
    // With one of them away, the next smallest role joins.
    const fewer = rows.filter((r) => r.user_id !== 'A0');
    expect(show(anonymousRoleGroups(people, fewer, NOV))).toEqual({
      together: { people: 12, active: 11, calls: 11 }, D: { people: 9, active: 9, calls: 9 },
    });
  });

  it('never shows that the one person of a role was not active', () => {
    const people = [...team('Boss', 1), ...team('Sales', 5), ...team('Service', 6)];
    const rows = people.slice(1).map((p) => row(p.id, 1));
    expect(show(anonymousRoleGroups(people, rows, NOV))).toEqual({
      together: { people: 6, active: 5, calls: 5 }, Service: { people: 6, active: 6, calls: 6 },
    });
  });

  it('people who left, administrators and members without a role are groups like the others', () => {
    const people = [...team('Sales', 6), person('boss', [], { isAdmin: true }), person('new', []), person('old', ['Sales'], { status: 'deactivated' })];
    const rows = [...people.map((p) => row(p.id, 1)), row('gone', 1), row(null, 5)];
    expect(show(anonymousRoleGroups(people, rows, NOV))).toEqual({ together: { people: 10, active: 10, calls: 10 } });
  });

  it('no two periods can be subtracted down to a smaller group', () => {
    const months = ['2026-09', '2026-10', '2026-11'];
    const people = [...team('A', 6), ...team('B', 6), ...team('C', 8), ...team('D', 8)];
    // In October only one person of A is active.
    const rows = months.flatMap((m) => people.filter((p) => m !== '2026-10' || !/^A[1-5]$/.test(p.id)).map((p) => row(p.id, 1, m)));
    const names = (ms: string[]) =>
      anonymousRoleGroups(people, rows.filter((r) => ms.includes(r.month)), ms).filter((g) => g.name !== null).map((g) => g.name as string);
    expect(names(['2026-09'])).toEqual(['A', 'B', 'C', 'D']);
    expect(names(['2026-10'])).not.toContain('A');
    // Every role a longer period shows alone is alone in each of its months, so the
    // difference between two answers is a figure one of those months shows by itself.
    for (const span of [['2026-09', '2026-10'], ['2026-10', '2026-11'], months]) {
      for (const role of names(span)) for (const m of span) expect(names([m])).toContain(role);
    }
  });

  it('names a connector of a role only when 5 people used it in every month with a call', () => {
    const people = team('Sales', 8);
    const crm = people.map((p) => row(p.id, 1));
    const ids = (rows: UserConnectorMonthUsageRow[], ms = NOV) =>
      [...anonymousRoleGroups([...people, ...team('Other', 5)], [...rows, ...ms.flatMap((m) => team('Other', 5).map((p) => row(p.id, 1, m)))], ms)
        .find((g) => g.name === 'Sales')!.connectorIds];
    expect(ids([...crm, row('Sales0', 9, '2026-11', 'payroll')])).toEqual(['crm']);
    const october = people.map((p) => row(p.id, 1, '2026-10'));
    expect(ids([...crm, ...october, ...people.slice(0, 4).map((p) => row(p.id, 1, '2026-10', 'shop')), ...people.map((p) => row(p.id, 1, '2026-11', 'shop'))], ['2026-10', '2026-11'])).toEqual(['crm']);
  });
});
