import { Logger } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { ContractFactsClient } from './contract-facts.client';
import { Decision } from './workspace-retention.rule';
import { describeCount, isUnusual, summarize, WorkspaceRetentionService } from './workspace-retention.service';

const NOW = new Date('2027-03-01T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

const decision = (over: Partial<Decision> = {}): Decision => ({
  organizationId: 'org1',
  kind: 'trial',
  endedAt: daysAgo(70),
  dueAt: daysAgo(10),
  due: true,
  holds: [],
  hasConnectors: false,
  ...over,
});

describe('the numbers', () => {
  it('counts due, held back and would-be-deleted per kind', () => {
    const result = summarize(
      [
        decision({ organizationId: 't1', hasConnectors: true }),
        decision({ organizationId: 't2', holds: ['keep_list', 'internal'] }),
        decision({ organizationId: 't3', due: false }),
        decision({ organizationId: 'c1', kind: 'contract', dueAt: daysAgo(0.5) }),
        decision({ organizationId: 'c2', kind: 'contract', dueAt: daysAgo(3) }),
        decision({ organizationId: 'u1', kind: 'unknown', holds: ['site_unavailable'] }),
      ],
      NOW,
    );
    expect(result.trial).toEqual({ due: 2, held: 1, wouldDelete: 1, withConnectors: 1 });
    expect(result.contract).toEqual({ due: 2, held: 0, wouldDelete: 2, withConnectors: 0 });
    expect(result.unanswered).toBe(1);
    expect(result.holds).toEqual({ keep_list: 1, internal: 1 });
    expect(result.newlyDue).toBe(1);
    expect(result.usualPerDay).toBeCloseTo(1 / 7);
    expect(result.wouldDelete.map((d) => d.organizationId)).toEqual(['c2', 'c1', 't1']);
  });

  it('reports numbers only', () => {
    const lines = describeCount({ ...summarize([decision({ organizationId: 'secret-id' })], NOW), keepListEndingSoon: 2 });
    expect(lines.join('\n')).not.toContain('secret-id');
    expect(lines[1]).toContain('would be deleted 1 (0 with connectors)');
  });

  it('a day is unusual when it is large and far above the week before', () => {
    expect(isUnusual({ newlyDue: 640, usualPerDay: 600 })).toBe(false);
    expect(isUnusual({ newlyDue: 2000, usualPerDay: 600 })).toBe(true);
    expect(isUnusual({ newlyDue: 99, usualPerDay: 0 })).toBe(false);
  });
});

describe('when it runs', () => {
  const env = { ...process.env };
  const service = (cloud: boolean) =>
    new WorkspaceRetentionService({} as PrismaService, { isCloud: () => cloud } as DeploymentService, {} as ContractFactsClient);

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });
  afterEach(() => {
    process.env = { ...env };
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['Cloud, switched on', true, { WORKSPACE_RETENTION_COUNT: 'on' }, true],
    ['Cloud by default', true, {}, false],
    ['any other value', true, { WORKSPACE_RETENTION_COUNT: 'delete' }, false],
    ['self-hosted', false, { WORKSPACE_RETENTION_COUNT: 'on' }, false],
    ['an MCP worker', true, { WORKSPACE_RETENTION_COUNT: 'on', AMCP_PROCESS_ROLE: 'mcp' }, false],
  ])('%s', (_name, cloud, vars, runs) => {
    delete process.env.WORKSPACE_RETENTION_COUNT;
    Object.assign(process.env, vars);
    const job = service(cloud);
    const run = jest.spyOn(job, 'run').mockResolvedValue();
    job.onModuleInit();
    jest.advanceTimersByTime(25 * 60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(runs ? 2 : 0);
    job.onModuleDestroy();
    jest.advanceTimersByTime(48 * 60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(runs ? 2 : 0);
  });

  it('a failed count is logged and does not throw', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const job = service(true);
    jest.spyOn(job, 'count').mockRejectedValue(new Error('database down'));
    await job.run(NOW);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('database down'));
  });
});
