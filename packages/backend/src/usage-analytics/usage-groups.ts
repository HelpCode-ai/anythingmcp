import { Prisma } from '../generated/prisma/client';
import { UsageAnalyticsInputError, type UsagePeriod } from './usage-period';

/**
 * Groups of people in usage reports (#2249), for example departments: a label,
 * never access. A person is in one group in a month, the one they have at its
 * end, so an old report stays the same when somebody moves.
 */

/** Stands for people without a group, in filters and rows. No id looks like it. */
export const NO_GROUP = 'none';
/** The start of an assignment that covers every month there is. */
export const FIRST_MONTH = '2000-01';
export const MAX_GROUPS = 500;
export const MAX_GROUP_NAME = 80;
export const MAX_IMPORT_ROWS = 5_000;
/** Of the CSV text of one import. */
export const MAX_IMPORT_CHARS = 1_000_000;

export interface GroupAssignment {
  userId: string;
  groupId: string | null;
  /** YYYY-MM */
  startMonth: string;
}

/** Which calls a report takes when it is limited to groups: the spans of all people, and the chosen groups. */
export interface GroupFilter {
  chosen: string[];
  spans: { users: string[]; from: string[]; until: string[]; groups: string[] };
}

export const currentMonth = (now = new Date()): string => now.toISOString().slice(0, 7);

export class GroupHistory {
  private readonly byUser = new Map<string, GroupAssignment[]>();
  private readonly names: Map<string, string>;

  constructor(
    readonly groups: Array<{ id: string; name: string }>,
    assignments: GroupAssignment[],
  ) {
    this.names = new Map(groups.map((g) => [g.id, g.name]));
    for (const a of [...assignments].sort((x, y) => (x.startMonth < y.startMonth ? -1 : 1))) {
      this.byUser.set(a.userId, [...(this.byUser.get(a.userId) ?? []), a]);
    }
  }

  /** The group of a person in a month, or `null`. */
  at(userId: string, month: string): string | null {
    let found: string | null = null;
    for (const a of this.byUser.get(userId) ?? []) if (a.startMonth <= month) found = a.groupId;
    return found;
  }

  name(groupId: string | null): string | null {
    return groupId === null ? null : (this.names.get(groupId) ?? null);
  }

  /** The person is in this group in every month, past ones too. */
  isAlways(userId: string, groupId: string | null): boolean {
    const own = this.byUser.get(userId) ?? [];
    return groupId === null ? own.every((a) => a.groupId === null) : own[0]?.startMonth === FIRST_MONTH && own.every((a) => a.groupId === groupId);
  }

  filter(chosen: string[]): GroupFilter {
    const spans: GroupFilter['spans'] = { users: [], from: [], until: [], groups: [] };
    for (const [userId, own] of this.byUser) {
      own.forEach((a, i) => {
        if (a.groupId === null) return;
        spans.users.push(userId);
        spans.from.push(`${a.startMonth}-01`);
        spans.until.push(own[i + 1] ? `${own[i + 1].startMonth}-01` : 'infinity');
        spans.groups.push(a.groupId);
      });
    }
    return { chosen, spans };
  }
}

export async function readGroupHistory(
  db: Pick<Prisma.TransactionClient, 'memberGroup' | 'memberGroupAssignment'>,
  organizationId: string,
): Promise<GroupHistory> {
  const groups = await db.memberGroup.findMany({ where: { organizationId }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
  const assignments = await db.memberGroupAssignment.findMany({
    where: { organizationId },
    select: { userId: true, groupId: true, startMonth: true },
  });
  return new GroupHistory(groups, assignments);
}

/** The months a period touches, each with the days of it that are in the period. */
export function monthsOf(period: Pick<UsagePeriod, 'from' | 'to'>): Array<{ month: string; from: Date; until: Date }> {
  const start = new Date(`${period.from}T00:00:00Z`);
  const end = new Date(Date.parse(`${period.to}T00:00:00Z`) + 86_400_000);
  const months: Array<{ month: string; from: Date; until: Date }> = [];
  for (let first = new Date(`${period.from.slice(0, 7)}-01T00:00:00Z`); first < end; ) {
    const next = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1));
    months.push({ month: first.toISOString().slice(0, 7), from: first < start ? start : first, until: next > end ? end : next });
    first = next;
  }
  return months;
}

/** One line, without spaces at the ends. */
export function groupName(value: string): string {
  const name = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!name) throw new UsageAnalyticsInputError('A group needs a name.');
  if (name.length > MAX_GROUP_NAME) throw new UsageAnalyticsInputError(`A group name has at most ${MAX_GROUP_NAME} characters.`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) throw new UsageAnalyticsInputError('A group name must not contain control characters.');
  return name;
}

/** "Sales" and "sales" are one group. */
export const sameName = (name: string): string => name.toLowerCase();

export interface GroupImportRow {
  email: string;
  /** null: in no group. */
  group: string | null;
}

export interface GroupImportFile {
  /** The first line, when it has no e-mail address: skipped as the names of the columns. */
  header: string | null;
  rows: GroupImportRow[];
}

/**
 * Two columns, e-mail address and group, separated by commas or semicolons. A
 * first row without an e-mail address is the header. Anything unclear refuses
 * the whole file and names the line, so that nothing is applied by halves.
 */
export function parseGroupImport(csv: string): GroupImportFile {
  // The DTO checks this too; here it bounds the loop over the text whoever calls.
  if (typeof csv !== 'string' || csv.length > MAX_IMPORT_CHARS) {
    throw new UsageAnalyticsInputError(`The file must be text of at most ${MAX_IMPORT_CHARS} characters.`);
  }
  const lines = splitCsv(csv.replace(/^\uFEFF/, ''));
  const first = lines.length && !lines[0].cells[0].includes('@') ? lines.shift()! : null;
  const header = first && first.cells.map((c) => c.trim()).join(', ').slice(0, 200);
  if (!lines.length) throw new UsageAnalyticsInputError('The file has no rows. It needs two columns: e-mail address and group.');
  if (lines.length > MAX_IMPORT_ROWS) {
    throw new UsageAnalyticsInputError(`The file has ${lines.length} rows; an import takes at most ${MAX_IMPORT_ROWS}.`);
  }
  const seen = new Map<string, { line: number; group: string | null }>();
  const spelling = new Map<string, string>();
  for (const { line, cells } of lines) {
    const at = (message: string) => new UsageAnalyticsInputError(`Line ${line}: ${message}`);
    if (cells.length < 2) throw at('two columns are needed, e-mail address and group.');
    const email = cells[0].trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw at('the first column is not an e-mail address.');
    let group: string | null = null;
    if (cells[1].trim()) {
      try {
        group = groupName(cells[1]);
      } catch (e) {
        throw at((e as Error).message);
      }
      // The first spelling in the file counts.
      const key = sameName(group);
      if (!spelling.has(key)) spelling.set(key, group);
      group = spelling.get(key)!;
    }
    const before = seen.get(email);
    if (before && before.group !== group) throw at(`this address is in line ${before.line} with another group.`);
    if (!before) seen.set(email, { line, group });
  }
  return { header, rows: [...seen].map(([email, { group }]) => ({ email, group })) };
}

function splitCsv(text: string): Array<{ line: number; cells: string[] }> {
  const firstLine = text.split(/\r\n|\r|\n/, 1)[0];
  const separator = firstLine.includes(';') ? ';' : ',';
  const rows: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let startedAt = 1;
  const endRow = () => {
    cells.push(cell);
    if (cells.some((c) => c.trim())) rows.push({ line: startedAt, cells });
    cells = [];
    cell = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') cell += text[++i];
      else if (c === '"') quoted = false;
      else {
        if (c === '\n') line++;
        cell += c;
      }
    } else if (c === '"' && !cell.trim()) {
      quoted = true;
      cell = '';
    } else if (c === separator) {
      cells.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
      startedAt = ++line;
    } else cell += c;
  }
  if (quoted) throw new UsageAnalyticsInputError(`Line ${startedAt}: a quotation mark is not closed.`);
  endRow();
  return rows;
}
