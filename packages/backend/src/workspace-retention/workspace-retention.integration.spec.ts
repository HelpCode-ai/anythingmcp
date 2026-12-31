import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { PrismaClient } from '../generated/prisma/client';
import { ContractFactsClient, ContractFactsQuery } from './contract-facts.client';
import { runWorkspaceRetentionCli } from './workspace-retention.cli';
import { ContractFacts } from './workspace-retention.rule';
import { WorkspaceRetentionService } from './workspace-retention.service';

/**
 * The count and the keep list against the migrated schema. Needs a migrated
 * PostgreSQL in AUDIT_TEST_DATABASE_URL (as in CI). Rows of other specs may be
 * there: only this spec's workspaces are looked at. It deletes what it created.
 */
const url = process.env.AUDIT_TEST_DATABASE_URL;
const NOW = new Date('2027-03-01T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

(url ? describe : describe.skip)('workspace retention count (PostgreSQL)', () => {
  jest.setTimeout(30_000);
  const run = `ret-${randomUUID().slice(0, 8)}`;
  const id = (name: string) => `${run}-${name}`;
  let prisma: PrismaClient;
  let facts: Record<string, Partial<ContractFacts>>;
  let asked: ContractFactsQuery[];
  let siteUp: boolean;
  let service: WorkspaceRetentionService;

  const workspace = async (
    name: string,
    licences: Array<{ plan?: string; status?: string; expiresAt?: Date | null }>,
    emails: string[] = [`${name}@example.com`],
  ) => {
    await prisma.organization.create({ data: { id: id(name), name } });
    for (const [i, licence] of licences.entries()) {
      await prisma.license.create({
        data: {
          licenseKey: `${id(name)}-${i}`,
          organizationId: id(name),
          plan: licence.plan ?? 'trial',
          status: licence.status ?? 'expired',
          expiresAt: licence.expiresAt === undefined ? daysAgo(70) : licence.expiresAt,
        },
      });
    }
    for (const email of emails) {
      const address = `${run}-${email}`;
      const user = await prisma.user.upsert({
        where: { email: address },
        create: { email: address, passwordHash: 'x' },
        update: {},
      });
      await prisma.organizationMember.create({ data: { userId: user.id, organizationId: id(name) } });
    }
  };

  /** This spec's workspaces the rule would hit, by their short name. */
  const hit = async () =>
    (await service.count(NOW, 0)).wouldDelete
      .filter((d) => d.organizationId.startsWith(run))
      .map((d) => d.organizationId.slice(run.length + 1))
      .sort();

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    await workspace('ended', [{}]);
    await workspace('fresh', [{ expiresAt: daysAgo(59) }]);
    await workspace('extended', [{ expiresAt: daysAgo(90) }, { expiresAt: daysAgo(30) }]);
    await workspace('active', [{}, { plan: 'starter', status: 'active', expiresAt: null }], ['shared@example.com']);
    await workspace('stale-active', [{ status: 'active', expiresAt: daysAgo(80) }]);
    await workspace('no-licence', []);
    await workspace('contract', [{ plan: 'team', status: 'revoked', expiresAt: null }]);
    await workspace('contract-recent', [{ plan: 'team', status: 'revoked', expiresAt: null }]);
    await workspace('past-due', [{ plan: 'starter', status: 'expired', expiresAt: null }]);
    await workspace('colleague', [{}], ['shared@example.com', 'other@example.com']);
    await workspace('trial-friend', [{}], ['ended@example.com']);
    await workspace('partner', [{}]);
  });

  beforeEach(() => {
    asked = [];
    siteUp = true;
    facts = {
      contract: { paid: true, contractEndedAt: daysAgo(29) },
      'contract-recent': { paid: true, contractEndedAt: daysAgo(20) },
      'past-due': { payment: 'own' },
    };
    const client = {
      facts: async (queries: ContractFactsQuery[]) => {
        asked.push(...queries);
        if (!siteUp) return null;
        return new Map(
          queries.map(({ organizationId }) => [
            organizationId,
            {
              organizationId,
              payment: null,
              paid: false,
              dpaAccepted: false,
              contractEndedAt: null,
              licenceExpiresAt: null,
              manualLicence: false,
              ...facts[organizationId.slice(run.length + 1)],
            },
          ]),
        );
      },
    };
    service = new WorkspaceRetentionService(
      prisma as unknown as PrismaService,
      { isCloud: () => true } as DeploymentService,
      client as ContractFactsClient,
    );
  });

  afterAll(async () => {
    await prisma.license.deleteMany({ where: { licenseKey: { startsWith: run } } });
    await prisma.organization.deleteMany({ where: { id: { startsWith: run } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: run } } });
    await prisma.$disconnect();
  });

  it('finds the ended workspaces and nobody else', async () => {
    expect(await hit()).toEqual(['contract', 'ended', 'partner', 'stale-active', 'trial-friend']);
    const names = asked.map((q) => q.organizationId).filter((o) => o.startsWith(run));
    expect(names).not.toContain(id('active'));
    expect(names).not.toContain(id('no-licence'));
    expect(names).not.toContain(id('fresh'));
    expect(names).not.toContain(id('extended'));
    const colleague = asked.find((q) => q.organizationId === id('colleague'))!;
    expect(colleague.licenceKeys).toEqual([`${id('colleague')}-0`]);
    expect(colleague.emails.sort()).toEqual([`${run}-other@example.com`, `${run}-shared@example.com`]);
  });

  it('hits nothing while the licence site does not answer', async () => {
    siteUp = false;
    expect(await hit()).toEqual([]);
    expect((await service.count(NOW, 0)).unanswered).toBeGreaterThanOrEqual(8);
  });

  it('the keep list: set, listed, extended, ended, refused', async () => {
    const lines: string[] = [];
    const cli = (...argv: string[]) => {
      lines.length = 0;
      return runWorkspaceRetentionCli(argv, prisma as unknown as PrismaService, service, (l) => lines.push(l), NOW);
    };
    const keep = (until: string, workspaceId = id('partner')) =>
      cli('keep', workspaceId, '--until', until, '--reason', 'partner', '--operator', 'test');

    await expect(keep('2027-02-30')).rejects.toThrow('YYYY-MM-DD');
    await expect(keep('2037-01-01')).rejects.toThrow('two years');
    await expect(keep('2027-06-30', id('nobody'))).rejects.toThrow('No workspace');
    await expect(cli('keep', id('partner'), '--until', '2027-06-30', '--reason', 'x')).rejects.toThrow('--operator');

    expect(await keep('2027-03-01')).toBe(0);
    expect(await hit()).not.toContain('partner');
    expect(await keep('2027-06-30')).toBe(0);
    expect(await prisma.workspaceKeepListEntry.count({ where: { organizationId: id('partner') } })).toBe(1);
    await cli('list');
    expect(lines.find((l) => l.startsWith(id('partner')))).toContain('until 2027-06-30  kept');

    expect(await keep('2027-02-28')).toBe(0);
    expect(lines[0]).toContain('ended');
    expect(await hit()).toContain('partner');
  });

  it('the command names the workspaces only when asked, and deletes nothing', async () => {
    const count = async () => [
      await prisma.organization.count({ where: { id: { startsWith: run } } }),
      await prisma.license.count({ where: { organizationId: { startsWith: run } } }),
      await prisma.user.count({ where: { email: { startsWith: run } } }),
    ];
    const before = await count();
    const lines: string[] = [];
    const cli = (...argv: string[]) =>
      runWorkspaceRetentionCli(argv, prisma as unknown as PrismaService, service, (l) => lines.push(l), NOW);
    await cli('count');
    expect(lines.join('\n')).not.toContain(run);
    await cli('count', '--ids');
    expect(lines.join('\n')).toContain(`${id('contract')}  contract  ended 2027-01-31  due 2027-02-28`);
    expect(lines.at(-1)).toBe('Nothing was deleted.');
    expect(await count()).toEqual(before);
  });
});
