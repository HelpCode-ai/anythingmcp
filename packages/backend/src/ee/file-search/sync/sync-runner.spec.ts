// Licensed under the AnythingMCP Commercial License, see packages/backend/src/ee/LICENSE.
import { SyncRunner, toChunks } from './sync-runner';

describe('toChunks', () => {
  it('keeps pages as chunks and splits long ones on line breaks', () => {
    const long = Array.from({ length: 400 }, (_, i) => `Sheet "Preise" row ${i}: Artikel=NO-${i} · Preis=${i}`).join('\n');
    const chunks = toChunks([{ page: 1, text: 'short page' }, { page: 2, text: long }, { page: 3, text: '   ' }]);
    expect(chunks[0]).toEqual({ page: 1, content: 'short page' });
    const p2 = chunks.filter((c) => c.page === 2);
    expect(p2.length).toBeGreaterThan(1);
    expect(p2.every((c) => c.content.length <= 8000)).toBe(true);
    expect(p2.every((c) => c.content.startsWith('Sheet'))).toBe(true);
    expect(chunks.some((c) => c.page === 3)).toBe(false);
  });

  it('removes NUL characters Postgres cannot store', () => {
    expect(toChunks([{ page: null, text: 'a\u0000b' }])[0].content).toBe('ab');
  });
});

describe('SyncRunner pauses', () => {
  const T0 = new Date('2026-11-01T08:00:00Z');
  const DAY = 24 * 3600_000;

  /** A source in memory; `allowed` is the workspace's File Search access at the time of the run. */
  function make(initial: { setupState: string; pausedAt?: Date | null }) {
    const row: Record<string, any> = { connectorId: 'c1', pausedAt: null, pausedReason: null, pauseNotifiedAt: null, stats: {}, ...initial };
    const access = { allowed: false };
    const tx = {
      fileSource: {
        findUnique: jest.fn(async () => ({ ...row })),
        update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
      },
      // Reached only once the licence check has passed: ends the run there.
      fileEntry: { count: jest.fn(async () => Promise.reject(new Error('past the licence check'))) },
    };
    const accessService = {
      invalidate: jest.fn(),
      resolve: jest.fn(async () => (access.allowed ? { allowed: true, plan: 'team', quota: {} } : { allowed: false, message: 'File Search needs an active plan.' })),
    };
    const runner = new SyncRunner(
      { connector: { findUnique: jest.fn(async () => ({ id: 'c1', organizationId: 'org-a', isActive: true, name: 'Archive' })) } } as any,
      { withTenant: jest.fn(async (_org: string, fn: any) => fn(tx)) } as any,
      accessService as any,
      {} as any,
      { notify: jest.fn(async () => false) } as any,
      async () => undefined,
      'w1',
    );
    return { row, access, accessService, runner };
  }

  beforeEach(() => jest.useFakeTimers({ now: T0 }));
  afterEach(() => jest.useRealTimers());

  it('keeps the first pause date through the daily rechecks, so 30 days can pass', async () => {
    const { row, runner } = make({ setupState: 'active' });
    for (let day = 0; day <= 31; day++) {
      jest.setSystemTime(new Date(T0.getTime() + day * DAY));
      expect(await runner.run('c1', 'schedule')).toEqual({ status: 'paused', more: false });
    }
    expect(row.setupState).toBe('paused_licence');
    expect(row.pausedAt).toEqual(T0);
    expect(row.nextSyncAt).toEqual(new Date(T0.getTime() + 32 * DAY));
  });

  it('starts a new period when the licence ended again after a paid time', async () => {
    const { row, access, runner } = make({ setupState: 'paused_licence', pausedAt: new Date(T0.getTime() - 20 * DAY) });
    access.allowed = true;
    await expect(runner.run('c1', 'schedule')).rejects.toThrow('past the licence check');
    expect(row).toMatchObject({ setupState: 'active', pausedAt: null });
    access.allowed = false;
    await runner.run('c1', 'schedule');
    expect(row).toMatchObject({ setupState: 'paused_licence', pausedAt: T0 });
  });

  it('counts a licence pause from its own start, not from an earlier pause over the plan limits', async () => {
    const { row, runner } = make({ setupState: 'paused_quota', pausedAt: new Date(T0.getTime() - 60 * DAY) });
    await runner.run('c1', 'schedule');
    expect(row).toMatchObject({ setupState: 'paused_licence', pausedAt: T0 });
  });

  it('gives a paused source without a date one', async () => {
    const { row, runner } = make({ setupState: 'paused_licence', pausedAt: null });
    await runner.run('c1', 'schedule');
    expect(row.pausedAt).toEqual(T0);
  });

  it('isLocked reads the licence again instead of the cached answer', async () => {
    const { access, accessService, runner } = make({ setupState: 'paused_licence' });
    expect(await runner.isLocked('org-a')).toBe(true);
    access.allowed = true;
    expect(await runner.isLocked('org-a')).toBe(false);
    expect(accessService.invalidate).toHaveBeenCalledTimes(2);
  });
});
