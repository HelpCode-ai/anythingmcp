import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { readUsageAnalyticsSettings, tryLockUsageAnalytics } from './usage-analytics-settings';
import {
  FIRST_MONTH,
  MAX_GROUPS,
  currentMonth,
  groupName,
  parseGroupImport,
  readGroupHistory,
  sameName,
  type GroupHistory,
} from './usage-groups';
import { UsageAnalyticsInputError } from './usage-period';

type Tx = Prisma.TransactionClient;

export interface GroupImportResult {
  applied: boolean;
  /** The first line of the file, when it was skipped as the names of the columns. */
  header: string | null;
  newGroups: string[];
  changes: Array<{ email: string; from: string | null; to: string | null }>;
  unchanged: number;
  /** Addresses of nobody in this workspace. Skipped: an import creates no account. */
  unknown: string[];
}

/**
 * The groups of a workspace and who is in them (#2249). One change at a time
 * per workspace. A change counts from the current calendar month, so that a
 * report on complete months stays as it is. Only while user names are on can a
 * change also apply to earlier months. Without names, two reports on the same
 * month could be subtracted down to the person who moved.
 *
 * While usage reports are off nothing is added: groups can be renamed and
 * deleted, and people who are in one can be moved or taken out.
 */
@Injectable()
export class UsageGroupsService {
  constructor(private readonly prisma: PrismaService) {}

  /** The groups in use, and the group of each member today. */
  async list(organizationId: string) {
    const groups = await this.prisma.memberGroup.findMany({
      where: { organizationId, deletedFrom: null },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    const history = await readGroupHistory(this.prisma, organizationId);
    const members = await this.prisma.organizationMember.findMany({ where: { organizationId }, select: { userId: true } });
    const month = currentMonth();
    return {
      groups,
      members: members.flatMap(({ userId }) => {
        const groupId = history.at(userId, month);
        return groupId === null ? [] : [{ userId, groupId }];
      }),
    };
  }

  create(organizationId: string, name: string) {
    return this.change(organizationId, async (tx) => {
      await this.assertOn(tx, organizationId);
      const { id, created } = await this.findOrCreate(tx, organizationId, groupName(name));
      if (!created) throw new ConflictException('There is a group with this name already.');
      return tx.memberGroup.findUniqueOrThrow({ where: { id }, select: { id: true, name: true } });
    });
  }

  /** Applies to every report, also on earlier months. */
  rename(organizationId: string, id: string, name: string) {
    return this.change(organizationId, async (tx) => {
      const group = await this.inUse(tx, organizationId, id);
      const wanted = groupName(name);
      const same = (await tx.memberGroup.findMany({ where: { organizationId, id: { not: id } }, select: { name: true, deletedFrom: true } })).find(
        (g) => sameName(g.name) === sameName(wanted),
      );
      if (same) {
        throw new ConflictException(
          same.deletedFrom ? 'A deleted group had this name, and reports on earlier months still show it.' : 'There is a group with this name already.',
        );
      }
      const renamed = await tx.memberGroup.update({ where: { id }, data: { name: wanted }, select: { id: true, name: true } });
      return { ...renamed, before: group.name };
    });
  }

  /** Nobody is in the group from this month on. Earlier months keep it. */
  remove(organizationId: string, id: string) {
    return this.change(organizationId, async (tx) => {
      const { name } = await this.inUse(tx, organizationId, id);
      const history = await readGroupHistory(tx, organizationId);
      const month = currentMonth();
      const assigned = await tx.memberGroupAssignment.findMany({ where: { organizationId, groupId: id }, select: { userId: true }, distinct: ['userId'] });
      const people = assigned.map((a) => a.userId).filter((userId) => history.at(userId, month) === id);
      await this.put(tx, organizationId, history, new Map(people.map((userId) => [userId, null])), false);
      const shownEarlier = await tx.memberGroupAssignment.count({ where: { organizationId, groupId: id } });
      if (shownEarlier) await tx.memberGroup.update({ where: { id }, data: { deletedFrom: month } });
      else await tx.memberGroup.delete({ where: { id } });
      return { name, people: people.length };
    });
  }

  assign(organizationId: string, change: { userIds: string[]; groupId: string | null; earlierMonths: boolean }) {
    return this.change(organizationId, async (tx) => {
      if (change.groupId !== null) await this.inUse(tx, organizationId, change.groupId);
      const userIds = [...new Set(change.userIds)];
      const members = await tx.organizationMember.count({ where: { organizationId, userId: { in: userIds } } });
      if (members !== userIds.length) throw new NotFoundException('One of these people is not a member of this workspace.');
      if (change.earlierMonths) await this.assertNames(tx, organizationId);
      const history = await readGroupHistory(tx, organizationId);
      const month = currentMonth();
      if (change.groupId !== null && userIds.some((userId) => history.at(userId, month) === null)) await this.assertOn(tx, organizationId);
      const people = await this.put(tx, organizationId, history, new Map(userIds.map((u) => [u, change.groupId])), change.earlierMonths);
      return { people };
    });
  }

  /** Without `apply` it only says what it would do. People who are not in the file keep their group. */
  async import(organizationId: string, change: { csv: string; apply: boolean; earlierMonths: boolean }): Promise<GroupImportResult> {
    const { header, rows } = parseGroupImport(change.csv);
    return this.change(organizationId, async (tx) => {
      await this.assertOn(tx, organizationId);
      if (change.earlierMonths) await this.assertNames(tx, organizationId);
      const members = await tx.organizationMember.findMany({
        where: { organizationId },
        select: { userId: true, user: { select: { email: true } } },
      });
      const byEmail = new Map(members.map((m) => [m.user.email.toLowerCase(), m.userId]));
      const history = await readGroupHistory(tx, organizationId);
      const inUse = await tx.memberGroup.findMany({ where: { organizationId, deletedFrom: null }, select: { id: true, name: true } });
      const groups = new Map(inUse.map((g) => [sameName(g.name), g]));
      const month = currentMonth();

      const result: GroupImportResult = { applied: change.apply, header, newGroups: [], changes: [], unchanged: 0, unknown: [] };
      const wanted: Array<{ userId: string; group: string | null }> = [];
      for (const { email, group } of rows) {
        const userId = byEmail.get(email);
        if (!userId) {
          result.unknown.push(email);
          continue;
        }
        const known = group === null ? null : groups.get(sameName(group));
        const before = history.at(userId, month);
        if (known !== undefined && before === (known?.id ?? null) && (!change.earlierMonths || history.isAlways(userId, before))) {
          result.unchanged++;
          continue;
        }
        if (known === undefined && !result.newGroups.includes(group!)) result.newGroups.push(group!);
        result.changes.push({ email, from: history.name(before), to: known ? known.name : group });
        wanted.push({ userId, group });
      }
      if (groups.size + result.newGroups.length > MAX_GROUPS) throw tooMany();
      if (!change.apply) return result;

      for (const name of result.newGroups) {
        const { id } = await this.findOrCreate(tx, organizationId, name);
        groups.set(sameName(name), { id, name });
      }
      const target = new Map(wanted.map((w) => [w.userId, w.group === null ? null : groups.get(sameName(w.group))!.id]));
      await this.put(tx, organizationId, history, target, change.earlierMonths);
      return result;
    });
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** One change of groups or settings at a time per workspace, in every server process. The second one is refused, so that no request holds a connection while it waits. */
  private async change<T>(organizationId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        if (!(await tryLockUsageAnalytics(tx, organizationId))) {
          throw new ConflictException('Another change is being saved at this moment. Try again.');
        }
        return work(tx);
      },
      { timeout: 20_000 },
    );
  }

  private async inUse(tx: Tx, organizationId: string, id: string) {
    const group = await tx.memberGroup.findFirst({ where: { id, organizationId, deletedFrom: null }, select: { id: true, name: true } });
    if (!group) throw new NotFoundException('This group does not exist.');
    return group;
  }

  private async assertOn(tx: Tx, organizationId: string): Promise<void> {
    const { enabled } = await readUsageAnalyticsSettings(tx, organizationId);
    if (!enabled) {
      throw new ConflictException('Usage reports are switched off in this workspace. Until they are on, groups can only be renamed, corrected and deleted.');
    }
  }

  private async assertNames(tx: Tx, organizationId: string): Promise<void> {
    const { names } = await readUsageAnalyticsSettings(tx, organizationId);
    if (!names) {
      throw new ConflictException('Earlier months can be changed only while user names are switched on: two reports on one month would show the figures of the person who moved.');
    }
  }

  /** `created` also for a deleted group of this name, which is brought back: reports on earlier months show one group, not two. */
  private async findOrCreate(tx: Tx, organizationId: string, name: string): Promise<{ id: string; created: boolean }> {
    const all = await tx.memberGroup.findMany({ where: { organizationId }, select: { id: true, name: true, deletedFrom: true } });
    const found = all.find((g) => sameName(g.name) === sameName(name));
    if (found && found.deletedFrom === null) return { id: found.id, created: false };
    if (all.filter((g) => g.deletedFrom === null).length >= MAX_GROUPS) throw tooMany();
    const row = found
      ? await tx.memberGroup.update({ where: { id: found.id }, data: { deletedFrom: null, name } })
      : await tx.memberGroup.create({ data: { organizationId, name } });
    return { id: row.id, created: true };
  }

  /** Puts people into groups, from this month on or in every month, and says how many that changed. */
  private async put(tx: Tx, organizationId: string, history: GroupHistory, target: Map<string, string | null>, earlierMonths: boolean): Promise<number> {
    const month = currentMonth();
    const changed = [...target].filter(([userId, groupId]) =>
      earlierMonths ? !history.isAlways(userId, groupId) : history.at(userId, month) !== groupId,
    );
    const from = earlierMonths ? FIRST_MONTH : month;
    await tx.memberGroupAssignment.deleteMany({
      where: { organizationId, userId: { in: changed.map(([userId]) => userId) }, startMonth: { gte: from } },
    });
    // The month before decides whether a row is needed: back to the old group within a month leaves none.
    const before = (userId: string) => (earlierMonths ? null : history.at(userId, previousMonth(month)));
    await tx.memberGroupAssignment.createMany({
      data: changed
        .filter(([userId, groupId]) => before(userId) !== groupId)
        .map(([userId, groupId]) => ({ organizationId, userId, groupId, startMonth: from })),
    });
    return changed.length;
  }
}

function previousMonth(month: string): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return currentMonth(d);
}

const tooMany = () => new UsageAnalyticsInputError(`A workspace has at most ${MAX_GROUPS} groups.`);
