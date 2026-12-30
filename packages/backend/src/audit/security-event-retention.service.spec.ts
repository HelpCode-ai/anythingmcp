import { Logger } from '@nestjs/common';
import { SecurityEventRetentionService, securityEventRetention } from './security-event-retention.service';

const NOW = new Date('2028-01-15T12:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

interface Row {
  id: string;
  organizationId: string | null;
  createdAt: Date;
  detachedAt: Date | null;
}

/** Whether a row matches the filters the service builds, with SQL's rule that null is never "less than". */
function matches(row: Row, where: any): boolean {
  return Object.entries(where).every(([key, value]: [string, any]) => {
    if (key === 'OR') return value.some((part: any) => matches(row, part));
    if (key === 'AND') return value.every((part: any) => matches(row, part));
    const actual = row[key as keyof Row];
    if (value === null) return actual === null;
    if ('in' in value) return value.in.includes(actual);
    return actual !== null && (actual as Date) < value.lt;
  });
}

/** The three calls the service makes, on an array. */
function fakePrisma(rows: Row[]) {
  const state = { rows };
  const securityEvent = {
    count: jest.fn(async ({ where }: any) => state.rows.filter((r) => matches(r, where)).length),
    findMany: jest.fn(async ({ where, take }: any) =>
      state.rows
        .filter((r) => matches(r, where))
        .slice(0, take)
        .map(({ id }) => ({ id })),
    ),
    deleteMany: jest.fn(async ({ where }: any) => {
      const before = state.rows.length;
      state.rows = state.rows.filter((r) => !matches(r, where));
      return { count: before - state.rows.length };
    }),
  };
  return { prisma: { securityEvent } as any, state, securityEvent };
}

const row = (id: string, createdDaysAgo: number, detachedDaysAgo?: number, organizationId: string | null = null): Row => ({
  id,
  organizationId,
  createdAt: daysAgo(createdDaysAgo),
  detachedAt: detachedDaysAgo === undefined ? null : daysAgo(detachedDaysAgo),
});

describe('SecurityEventRetentionService', () => {
  const OLD_ENV = process.env;
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    process.env = { ...OLD_ENV };
    delete process.env.SECURITY_EVENT_RETENTION_DAYS;
    delete process.env.SECURITY_EVENT_DETACHED_RETENTION_DAYS;
    delete process.env.SECURITY_EVENT_RETENTION_MAX_ROWS;
    delete process.env.AMCP_PROCESS_ROLE;
    process.env.SECURITY_EVENT_RETENTION_MODE = 'delete';
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = OLD_ENV;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const build = (rows: Row[], isCloud = true) => {
    const fake = fakePrisma(rows);
    const service = new SecurityEventRetentionService(fake.prisma, { isCloud: () => isCloud } as any);
    return { ...fake, service, ids: () => fake.state.rows.map((r) => r.id) };
  };

  it('Cloud: deletes every event after 12 months, with or without a workspace', async () => {
    const { service, ids } = build([row('old', 366), row('kept', 364), row('today', 0)]);

    expect((await service.sweep(NOW)).deleted).toEqual({ expired: 1, detached: 0 });
    expect(ids()).toEqual(['kept', 'today']);
  });

  it('Cloud: deletes the events of a deleted workspace within 30 days of its deletion', async () => {
    const { service, ids } = build([
      row('deleted-29-days-ago', 200, 29),
      row('deleted-27-days-ago', 200, 27),
      // Never had a workspace (an unknown address): only the 12 months apply.
      row('no-workspace', 200),
    ]);

    expect((await service.sweep(NOW)).deleted).toEqual({ expired: 0, detached: 1 });
    expect(ids()).toEqual(['deleted-27-days-ago', 'no-workspace']);
  });

  it('Cloud: never deletes an event of a living workspace before 12 months', async () => {
    const { service, ids } = build([
      row('ws-364', 364, undefined, 'org-1'),
      row('ws-100', 100, undefined, 'org-1'),
      // A mark on the row of a living workspace is a mistake, not a reason.
      row('ws-marked', 200, 199, 'org-1'),
      row('ws-366', 366, undefined, 'org-1'),
    ]);

    expect((await service.sweep(NOW)).deleted).toEqual({ expired: 1, detached: 0 });
    expect(ids()).toEqual(['ws-364', 'ws-100', 'ws-marked']);
  });

  it('Cloud: keeps an event of unclear origin (no workspace, no mark) for the 12 months', async () => {
    const { service, ids } = build([row('unclear', 364), row('unclear-old', 366)]);

    expect((await service.sweep(NOW)).deleted).toEqual({ expired: 1, detached: 0 });
    expect(ids()).toEqual(['unclear']);
  });

  describe('counting only', () => {
    const rows = () => [row('old', 400), row('detached', 100, 40), row('both', 400, 390), row('kept', 10)];

    it.each([undefined, '', 'count', 'DELETE', 'true', 'delet'])('mode %p deletes nothing', async (mode) => {
      if (mode === undefined) delete process.env.SECURITY_EVENT_RETENTION_MODE;
      else process.env.SECURITY_EVENT_RETENTION_MODE = mode;
      const { service, ids, securityEvent } = build(rows());

      await expect(service.sweep(NOW)).resolves.toEqual({
        due: { detached: 2, expired: 1 },
        deleted: { detached: 0, expired: 0 },
      });
      expect(ids()).toEqual(['old', 'detached', 'both', 'kept']);
      expect(securityEvent.deleteMany).not.toHaveBeenCalled();
    });

    it('logs what each rule would delete, also when that is nothing', async () => {
      process.env.SECURITY_EVENT_RETENTION_MODE = 'count';
      await build(rows()).service.sweep(NOW);
      await build([row('kept', 10)]).service.sweep(NOW);

      expect(log.mock.calls.map(([line]) => line)).toEqual([
        'Security log retention, counting only: would delete 2 event(s) of workspaces or accounts deleted more than 28d ago, 1 other event(s) older than 365d',
        'Security log retention, counting only: would delete 0 event(s) of workspaces or accounts deleted more than 28d ago, 0 other event(s) older than 365d',
      ]);
    });

    it('counts exactly what deleting then deletes', async () => {
      process.env.SECURITY_EVENT_RETENTION_MODE = 'count';
      const counted = await build(rows()).service.sweep(NOW);
      process.env.SECURITY_EVENT_RETENTION_MODE = 'delete';
      const { service, ids } = build(rows());

      expect((await service.sweep(NOW)).deleted).toEqual(counted.due);
      expect(ids()).toEqual(['kept']);
    });

    it('says when a real run would be refused', async () => {
      process.env.SECURITY_EVENT_RETENTION_MODE = 'count';
      process.env.SECURITY_EVENT_RETENTION_MAX_ROWS = '2';
      await build(rows()).service.sweep(NOW);

      expect(log.mock.calls[0][0]).toContain('more than the 2 allowed per run, so it would delete nothing');
    });
  });

  describe('the limit per run', () => {
    it('more rows due than the limit: deletes nothing and logs an error', async () => {
      process.env.SECURITY_EVENT_RETENTION_MAX_ROWS = '2';
      // Each rule alone stays within the limit: the sum counts.
      const { service, ids, securityEvent } = build([row('a', 400), row('b', 100, 40), row('c', 100, 41)]);

      expect((await service.sweep(NOW)).deleted).toEqual({ detached: 0, expired: 0 });
      expect(ids()).toEqual(['a', 'b', 'c']);
      expect(securityEvent.deleteMany).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toContain('nothing deleted: 3 events are due, more than the 2 allowed per run');
    });

    it('exactly the limit is deleted, and the default is 10,000', async () => {
      const many = (n: number) => Array.from({ length: n }, (_, i) => row(`r${i}`, 400));
      const over = build(many(10_001));
      await over.service.sweep(NOW);
      expect(over.ids()).toHaveLength(10_001);

      process.env.SECURITY_EVENT_RETENTION_MAX_ROWS = '3';
      const { service, ids } = build(many(3));
      await service.sweep(NOW);
      expect(ids()).toEqual([]);
    });

    it('never deletes more rows than were counted', async () => {
      const { service, ids, securityEvent } = build([row('a', 400), row('b', 400), row('c', 400)]);
      // Two rows at the time of the count, three when deleting starts.
      securityEvent.count.mockResolvedValueOnce(2);

      expect((await service.sweep(NOW)).deleted.expired).toBe(2);
      expect(ids()).toEqual(['c']);
    });
  });

  it('self-hosted: deletes nothing by default and starts no timer', async () => {
    jest.useFakeTimers();
    const { service, ids, securityEvent } = build([row('ancient', 4000), row('detached', 4000, 3900)], false);

    service.onModuleInit();
    expect(jest.getTimerCount()).toBe(0);
    await service.sweep(NOW);

    expect(securityEvent.count).not.toHaveBeenCalled();
    expect(securityEvent.deleteMany).not.toHaveBeenCalled();
    expect(ids()).toEqual(['ancient', 'detached']);
  });

  it('self-hosted: each rule applies once its number of days is set', async () => {
    process.env.SECURITY_EVENT_RETENTION_DAYS = '730';
    const { service, ids } = build([row('old', 731), row('detached', 700, 699)], false);

    expect((await service.sweep(NOW)).deleted).toEqual({ expired: 1, detached: 0 });
    expect(ids()).toEqual(['detached']);
  });

  it('deletes in batches with a pause between them', async () => {
    jest.useFakeTimers();
    const rows = Array.from({ length: 2500 }, (_, i) => row(`r${i}`, 400 + i / 1000));
    const { service, securityEvent, ids } = build(rows);

    const done = service.sweep(NOW);
    await jest.advanceTimersByTimeAsync(0);
    expect(ids()).toHaveLength(1500);
    await jest.advanceTimersByTimeAsync(1000);

    expect((await done).deleted).toEqual({ expired: 2500, detached: 0 });
    expect(securityEvent.deleteMany.mock.calls.map(([arg]) => arg.where.AND[1].id.in.length)).toEqual([1000, 1000, 500]);
  });

  it('stops after the current batch when the server shuts down', async () => {
    jest.useFakeTimers();
    const { service, ids } = build(Array.from({ length: 2500 }, (_, i) => row(`r${i}`, 400)));

    const done = service.sweep(NOW);
    await jest.advanceTimersByTimeAsync(0);
    service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(1000);
    await done;

    expect(ids()).toHaveLength(1500);
  });

  it('logs counts only, and nothing when nothing was deleted', async () => {
    const { service } = build([row('event-id-1', 400), row('event-id-2', 100, 40)]);

    await service.sweep(NOW);
    const lines = log.mock.calls.map(([line]) => line);
    expect(lines).toEqual([
      'Security log retention: deleted 1 event(s) of workspaces or accounts deleted more than 28d ago, 1 other event(s) older than 365d',
    ]);

    log.mockClear();
    await service.sweep(NOW);
    expect(log).not.toHaveBeenCalled();
  });

  it('a failed sweep does not throw, and the next one runs', async () => {
    const { service, securityEvent, ids } = build([row('old', 400)]);
    securityEvent.count.mockRejectedValueOnce(new Error('db down'));

    expect((await service.sweep(NOW)).deleted).toEqual({ expired: 0, detached: 0 });
    await service.sweep(NOW);
    expect(ids()).toEqual([]);
  });

  it('runs on a timer, but never in an MCP worker process', () => {
    jest.useFakeTimers();
    const web = build([]);
    web.service.onModuleInit();
    expect(jest.getTimerCount()).toBe(2);
    web.service.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);

    process.env.AMCP_PROCESS_ROLE = 'mcp';
    build([]).service.onModuleInit();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('securityEventRetention', () => {
  it('defaults: count only; Cloud 365 and 28 days, self-hosted keeps everything', () => {
    expect(securityEventRetention(true, {})).toEqual({ mode: 'count', days: 365, detachedDays: 28, maxRows: 10_000 });
    expect(securityEventRetention(false, {})).toEqual({ mode: 'count', days: 0, detachedDays: 0, maxRows: 10_000 });
  });

  it('takes whole numbers of days, 0 switches a rule off', () => {
    const env = { SECURITY_EVENT_RETENTION_DAYS: '0', SECURITY_EVENT_DETACHED_RETENTION_DAYS: ' 14 ' };
    expect(securityEventRetention(true, env)).toMatchObject({ days: 0, detachedDays: 14 });
  });

  it.each(['12 months', '-1', '1.5', 'abc'])('reports "%s" and falls back to the default', (value) => {
    const warn = jest.fn();
    const env = { SECURITY_EVENT_RETENTION_DAYS: value, SECURITY_EVENT_RETENTION_MAX_ROWS: value };
    expect(securityEventRetention(false, env, warn)).toMatchObject({ days: 0, maxRows: 10_000 });
    expect(securityEventRetention(true, env, warn)).toMatchObject({ days: 365, maxRows: 10_000 });
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('deletes only with the exact word, and reports anything else', () => {
    const warn = jest.fn();
    const mode = (value: string) => securityEventRetention(true, { SECURITY_EVENT_RETENTION_MODE: value }, warn).mode;
    expect(mode(' delete ')).toBe('delete');
    expect(mode('count')).toBe('count');
    expect(warn).not.toHaveBeenCalled();
    expect(mode('Delete')).toBe('count');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
