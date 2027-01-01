import { UsageGroupsCleanupService } from './usage-groups-cleanup.service';

/** What it deletes is in usage-analytics.integration.spec.ts, against PostgreSQL. */
describe('UsageGroupsCleanupService', () => {
  const prisma = { organization: { findMany: jest.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }]) } };
  const service = () => new UsageGroupsCleanupService(prisma as never, {} as never, {} as never);
  const role = process.env.AMCP_PROCESS_ROLE;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    if (role === undefined) delete process.env.AMCP_PROCESS_ROLE;
    else process.env.AMCP_PROCESS_ROLE = role;
  });

  it('runs once a day in the process for background jobs, and not after it stopped', () => {
    delete process.env.AMCP_PROCESS_ROLE;
    const s = service();
    const run = jest.spyOn(s, 'run').mockResolvedValue();
    s.onModuleInit();
    expect(run).not.toHaveBeenCalled();
    jest.advanceTimersByTime(60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(48 * 60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(3);
    s.onModuleDestroy();
    jest.advanceTimersByTime(48 * 60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('never runs in a process that only answers MCP', () => {
    process.env.AMCP_PROCESS_ROLE = 'mcp';
    service().onModuleInit();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('goes on with the next workspace when one fails', async () => {
    const s = service();
    const error = jest.spyOn((s as any).logger, 'error').mockImplementation();
    const clean = jest.spyOn(s, 'clean').mockRejectedValueOnce(new Error('no')).mockResolvedValueOnce();
    await s.run();
    expect(clean.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
