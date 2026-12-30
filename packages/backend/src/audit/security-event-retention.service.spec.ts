import { Logger } from '@nestjs/common';
import { SecurityEventRetentionService, securityEventRetention } from './security-event-retention.service';

const NOW = new Date('2028-01-15T12:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

interface Row {
  id: string;
  createdAt: Date;
  detachedAt: Date | null;
}

/** The two calls the service makes, on an array. */
function fakePrisma(rows: Row[]) {
  const state = { rows };
  const securityEvent = {
    findMany: jest.fn(async ({ where, orderBy, take }: any) => {
      const field = Object.keys(where)[0] as 'createdAt' | 'detachedAt';
      expect(orderBy).toEqual({ [field]: 'asc' });
      return state.rows
        .filter((r) => r[field] !== null && r[field] < where[field].lt)
        .sort((a, b) => a[field]!.getTime() - b[field]!.getTime())
        .slice(0, take)
        .map(({ id }) => ({ id }));
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const ids = new Set(where.id.in);
      const before = state.rows.length;
      state.rows = state.rows.filter((r) => !ids.has(r.id));
      return { count: before - state.rows.length };
    }),
  };
  return { prisma: { securityEvent } as any, state, securityEvent };
}

const row = (id: string, createdDaysAgo: number, detachedDaysAgo?: number): Row => ({
  id,
  createdAt: daysAgo(createdDaysAgo),
  detachedAt: detachedDaysAgo === undefined ? null : daysAgo(detachedDaysAgo),
});

describe('SecurityEventRetentionService', () => {
  const OLD_ENV = process.env;
  let log: jest.SpyInstance;

  beforeEach(() => {
    process.env = { ...OLD_ENV };
    delete process.env.SECURITY_EVENT_RETENTION_DAYS;
    delete process.env.SECURITY_EVENT_DETACHED_RETENTION_DAYS;
    delete process.env.AMCP_PROCESS_ROLE;
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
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

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 1, detached: 0 });
    expect(ids()).toEqual(['kept', 'today']);
  });

  it('Cloud: deletes the events of a deleted workspace within 30 days of its deletion', async () => {
    const { service, ids } = build([
      row('deleted-29-days-ago', 200, 29),
      row('deleted-27-days-ago', 200, 27),
      // Never had a workspace (an unknown address): only the 12 months apply.
      row('no-workspace', 200),
    ]);

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 0, detached: 1 });
    expect(ids()).toEqual(['deleted-27-days-ago', 'no-workspace']);
  });

  it('self-hosted: deletes nothing by default and starts no timer', async () => {
    jest.useFakeTimers();
    const { service, ids, securityEvent } = build([row('ancient', 4000), row('detached', 4000, 3900)], false);

    service.onModuleInit();
    expect(jest.getTimerCount()).toBe(0);
    await service.sweep(NOW);

    expect(securityEvent.findMany).not.toHaveBeenCalled();
    expect(ids()).toEqual(['ancient', 'detached']);
  });

  it('self-hosted: each rule applies once its number of days is set', async () => {
    process.env.SECURITY_EVENT_RETENTION_DAYS = '730';
    const { service, ids } = build([row('old', 731), row('detached', 700, 699)], false);

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 1, detached: 0 });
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

    await expect(done).resolves.toEqual({ expired: 2500, detached: 0 });
    expect(securityEvent.deleteMany.mock.calls.map(([arg]) => arg.where.id.in.length)).toEqual([1000, 1000, 500]);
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
      'Security log retention: deleted 1 event(s) of workspaces or accounts deleted more than 28d ago',
      'Security log retention: deleted 1 event(s) older than 365d',
    ]);

    log.mockClear();
    await service.sweep(NOW);
    expect(log).not.toHaveBeenCalled();
  });

  it('a failed sweep does not throw, and the next one runs', async () => {
    const { service, securityEvent, ids } = build([row('old', 400)]);
    securityEvent.findMany.mockRejectedValueOnce(new Error('db down'));

    await expect(service.sweep(NOW)).resolves.toEqual({ expired: 0, detached: 0 });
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
  it('defaults: Cloud 365 and 28 days, self-hosted keeps everything', () => {
    expect(securityEventRetention(true, {})).toEqual({ days: 365, detachedDays: 28 });
    expect(securityEventRetention(false, {})).toEqual({ days: 0, detachedDays: 0 });
  });

  it('takes whole numbers of days, 0 switches a rule off', () => {
    const env = { SECURITY_EVENT_RETENTION_DAYS: '0', SECURITY_EVENT_DETACHED_RETENTION_DAYS: ' 14 ' };
    expect(securityEventRetention(true, env)).toEqual({ days: 0, detachedDays: 14 });
  });

  it.each(['12 months', '-1', '1.5', 'abc'])('reports "%s" and falls back to the default', (value) => {
    const warn = jest.fn();
    const env = { SECURITY_EVENT_RETENTION_DAYS: value };
    expect(securityEventRetention(false, env, warn).days).toBe(0);
    expect(securityEventRetention(true, env, warn).days).toBe(365);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
