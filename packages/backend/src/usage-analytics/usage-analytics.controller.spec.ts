import { ForbiddenException, Logger } from '@nestjs/common';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { UsageAnalyticsController } from './usage-analytics.controller';
import { USAGE_REPORTS_CLOUD_START, UsageAnalyticsSettingsService, parseUsageAnalyticsSettings, splitIn, splitRefusal, usageReportsDefault } from './usage-analytics-settings';
import { USAGE_ANALYTICS_METHODS, buildUsageAnalyticsTools, isUsageAnalyticsConnector } from './usage-analytics-builtins';

const req = (role: string) => ({ user: { sub: 'u1', role, organizationId: 'org' } });

describe('UsageAnalyticsController', () => {
  const service = {
    find: jest.fn().mockResolvedValue(null),
    ensure: jest.fn().mockResolvedValue({ connector: { id: 'c' }, change: null, previousOwnerId: null }),
    followSwitch: jest.fn().mockResolvedValue(undefined),
  };
  let stored: string | null;
  let storedSplits: string | null;
  const orgSettings = {
    findUnique: jest.fn(async (q: { where: { organizationId_key: { key: string } } }) => {
      const value = q.where.organizationId_key.key === 'usage_analytics' ? stored : storedSplits;
      return value === null ? null : { value };
    }),
    upsert: jest.fn(async (q: { create: { key: string; value: string } }) => {
      if (q.create.key === 'usage_analytics') stored = q.create.value;
      else storedSplits = q.create.value;
    }),
  };
  let createdAt: Date | null;
  const organization = { findUnique: jest.fn(async () => createdAt && { createdAt }) };
  const prisma = { orgSettings, organization, $executeRaw: jest.fn(), $transaction: (work: (tx: unknown) => unknown) => work(prisma) };
  const events = { log: jest.fn().mockResolvedValue(undefined) };
  const controller = new UsageAnalyticsController(
    service as never,
    new UsageAnalyticsSettingsService(prisma as never),
    events as never,
  );
  beforeEach(() => {
    jest.clearAllMocks();
    stored = null;
    storedSplits = null;
    createdAt = new Date('2020-01-01T00:00:00Z');
  });
  const env = { ...process.env };
  beforeEach(() => {
    delete process.env.DEPLOYMENT_MODE;
    delete process.env.USAGE_REPORTS_DEFAULT;
  });
  afterAll(() => {
    process.env = env;
  });

  it.each(['EDITOR', 'VIEWER'])('refuses a workspace %s', async (role) => {
    await expect(controller.get(req(role))).rejects.toThrow(ForbiddenException);
    await expect(controller.ensure(req(role))).rejects.toThrow(ForbiddenException);
    await expect(controller.getSettings(req(role))).rejects.toThrow(ForbiddenException);
    await expect(controller.setSettings(req(role), { enabled: true, names: true })).rejects.toThrow(ForbiddenException);
    expect(orgSettings.upsert).not.toHaveBeenCalled();
    expect(service.find).not.toHaveBeenCalled();
    expect(service.ensure).not.toHaveBeenCalled();
  });

  describe('without a choice of an administrator', () => {
    const enabled = async () => {
      const { enabled, names } = await controller.getSettings(req('ADMIN'));
      expect(names).toBe(false);
      return enabled;
    };

    it('starts on Cloud on 1 January 2027 in Berlin', () => {
      expect(USAGE_REPORTS_CLOUD_START.toISOString()).toBe('2026-12-31T23:00:00.000Z');
    });

    it.each([
      ['2026-12-31T22:59:59.999Z', false],
      ['2026-12-31T23:00:00.000Z', true],
      ['2027-06-01T00:00:00.000Z', true],
    ])('on Cloud, a workspace created at %s: %s', async (at, expected) => {
      process.env.DEPLOYMENT_MODE = 'cloud';
      createdAt = new Date(at);
      expect(await enabled()).toBe(expected);
      // The variable can only switch off, never an older workspace on.
      process.env.USAGE_REPORTS_DEFAULT = 'on';
      expect(await enabled()).toBe(expected);
      process.env.USAGE_REPORTS_DEFAULT = 'off';
      expect(await enabled()).toBe(false);
    });

    it('is off on Cloud when the workspace is not found', async () => {
      process.env.DEPLOYMENT_MODE = 'cloud';
      createdAt = null;
      expect(await enabled()).toBe(false);
    });

    it.each([[undefined, true], ['', true], [' ON ', true], ['off', false], ['OFF', false], ['false', false], ['0', false], ['of', false]])(
      'self-hosted with USAGE_REPORTS_DEFAULT=%j: %s',
      async (value, expected) => {
        if (value !== undefined) process.env.USAGE_REPORTS_DEFAULT = value;
        expect(usageReportsDefault()).toBe(expected ? 'builtin' : 'off');
        expect(await enabled()).toBe(expected);
      },
    );

    it('a choice always wins over it', async () => {
      process.env.DEPLOYMENT_MODE = 'cloud';
      process.env.USAGE_REPORTS_DEFAULT = 'off';
      await controller.setSettings(req('ADMIN'), { enabled: true, names: false });
      expect(await enabled()).toBe(true);
      expect(events.log).toHaveBeenCalledWith(expect.objectContaining({ metadata: { from: { enabled: false, names: false, split: 'role' }, to: { enabled: true, names: false, split: 'role' } } }));
      expect(service.followSwitch).toHaveBeenLastCalledWith('org', true);
      delete process.env.USAGE_REPORTS_DEFAULT;
      createdAt = new Date('2028-01-01T00:00:00Z');
      stored = '{"enabled":false,"names":false}';
      expect(await enabled()).toBe(false);
      stored = '{"enabled":';
      expect(await enabled()).toBe(false);
    });
  });

  it('is on, without names, until an administrator changes it', async () => {
    expect(await controller.getSettings(req('ADMIN'))).toEqual({ enabled: true, names: false, split: 'role', splits: [] });
    // On, but nothing is added by that.
    expect(service.ensure).not.toHaveBeenCalled();
  });

  it('records every change in the security log, and pauses or resumes the connector', async () => {
    stored = '{"enabled":false,"names":false}';
    expect(await controller.setSettings(req('ADMIN'), { enabled: true, names: false })).toEqual({ enabled: true, names: false, split: 'role', splits: [] });
    expect(events.log).toHaveBeenCalledWith(expect.objectContaining({
      event: 'USAGE_ANALYTICS_SETTINGS_CHANGED', organizationId: 'org', actorUserId: 'u1',
      metadata: { from: { enabled: false, names: false, split: 'role' }, to: { enabled: true, names: false, split: 'role' } },
    }));
    expect(service.followSwitch).toHaveBeenLastCalledWith('org', true);

    await controller.setSettings(req('ADMIN'), { enabled: true, names: true });
    expect(events.log).toHaveBeenCalledTimes(2);
    // Changing the names only does not resume a connector an administrator paused.
    expect(service.followSwitch).toHaveBeenLastCalledWith('org', false);
    await controller.setSettings(req('ADMIN'), { enabled: true, names: true });
    expect(events.log).toHaveBeenCalledTimes(2);

    // Off takes the names with it, also when the request asks to keep them.
    expect(await controller.setSettings(req('ADMIN'), { enabled: false, names: true })).toEqual({ enabled: false, names: false, split: 'role', splits: [] });
    expect(service.followSwitch).toHaveBeenCalledTimes(4);
    expect(service.followSwitch).toHaveBeenLastCalledWith('org', false);
    expect(await controller.setSettings(req('ADMIN'), { enabled: true, names: false })).toEqual({ enabled: true, names: false, split: 'role', splits: [] });
  });

  it.each([null, undefined, 'null', '', 'on', '{"enabled":', {}, { enabled: 'true', names: true }, { enabled: 1 }, { names: true }])('reads a damaged value %j as off', (value) => {
    expect(parseUsageAnalyticsSettings(value)).toEqual({ enabled: false, names: false });
  });

  it('keeps the split unless the request names one, also while reports are off, and records a change of it', async () => {
    const on = { enabled: true, names: false };
    const splits = [{ from: new Date().toISOString().slice(0, 7), split: 'group' }];
    expect(await controller.setSettings(req('ADMIN'), { ...on, split: 'group' })).toEqual({ ...on, split: 'group', splits });
    expect(events.log).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: { from: { ...on, split: 'role' }, to: { ...on, split: 'group' } } }));
    expect(await controller.setSettings(req('ADMIN'), { enabled: false, names: false })).toMatchObject({ split: 'group', splits });
    expect(await controller.setSettings(req('ADMIN'), on)).toEqual({ ...on, split: 'group', splits });
    // Back in the same month: that month was never reported by group.
    expect(await controller.setSettings(req('ADMIN'), { ...on, split: 'role' })).toEqual({ ...on, split: 'role', splits: [] });
  });

  it('a choice counts from its month on, and an earlier month keeps the one it had', async () => {
    const month = new Date().toISOString().slice(0, 7);
    const before = [{ from: '2026-03', split: 'group' }, { from: '2026-08', split: 'role' }];
    storedSplits = JSON.stringify(before);
    const { splits } = await controller.setSettings(req('ADMIN'), { enabled: true, names: false, split: 'group' });
    expect(splits).toEqual([...before, { from: month, split: 'group' }]);
    expect(['2026-02', '2026-03', '2026-07', '2026-08', month].map((m) => splitIn(splits, m))).toEqual(['role', 'group', 'group', 'role', 'group']);
    expect(splitRefusal(splits, 'group', ['2026-06', '2026-07'])).toBeNull();
    expect(splitRefusal(splits, 'group', ['2026-07', '2026-08'])).toEqual({
      other: 'role',
      message: `Without figures per person, this workspace reports 2026-08 by role, not by group. It reports by group from ${month} on, and a month can be reported once it is over.`,
    });
    expect(splitRefusal(splits, 'role', ['2026-07'])!.message).toMatch(/reports 2026-07 by group, not by role\. An administrator can change this/);
  });

  it('a switch saved by a version without groups leaves the history of the choice alone', async () => {
    storedSplits = '[{"from":"2026-06","split":"group"}]';
    stored = '{"enabled":true,"names":false}';
    expect(await controller.getSettings(req('ADMIN'))).toEqual({ enabled: true, names: false, split: 'group', splits: [{ from: '2026-06', split: 'group' }] });
    stored = '{"enabled":';
    await controller.setSettings(req('ADMIN'), { enabled: true, names: false });
    expect(await controller.getSettings(req('ADMIN'))).toMatchObject({ enabled: true, splits: [{ from: '2026-06', split: 'group' }] });
  });

  it.each([
    '', '[', 'null', '{}', '"role"', '[null]', '[{"from":"2026-06","split":"both"}]', '[{"from":"2026-06","split":"group"},{"from":"2026-13","split":"role"}]',
    '[{"from":"2026-08","split":"role"},{"from":"2026-06","split":"group"}]', '[{"from":"2026-06","split":"role"},{"from":"2026-06","split":"group"}]',
  ])('a damaged history %j gives neither report until an administrator chooses again', async (damaged) => {
    storedSplits = damaged;
    const month = new Date().toISOString().slice(0, 7);
    const { split, splits } = await controller.getSettings(req('ADMIN'));
    expect(split).toBeNull();
    for (const wanted of ['role', 'group'] as const) {
      expect(splitRefusal(splits, wanted, ['2026-06'])).toEqual({ other: null, message: expect.stringMatching(/no report on 2026-06 by role or by group.*An administrator can change this/) });
    }
    // Another switch is no choice.
    expect(await controller.setSettings(req('ADMIN'), { enabled: true, names: true })).toMatchObject({ split: null });
    expect(storedSplits).toBe(damaged);
    const after = await controller.setSettings(req('ADMIN'), { enabled: true, names: false, split: 'role' });
    expect(after).toEqual({ enabled: true, names: false, split: 'role', splits: [{ from: '2000-01', split: 'none' }, { from: month, split: 'role' }] });
    expect(await controller.getSettings(req('ADMIN'))).toEqual(after);
    expect(splitRefusal(after.splits, 'role', ['2026-06'])!.message).toMatch(new RegExp(`It reports by role from ${month} on`));
    expect(splitRefusal(after.splits, 'role', [month])).toBeNull();
  });

  it('serves an administrator, for their own workspace', async () => {
    stored = '{"enabled":true,"names":false}';
    expect(await controller.get(req('ADMIN'))).toEqual({ connector: null });
    expect(service.find).toHaveBeenCalledWith('org');
    expect(await controller.ensure(req('ADMIN'))).toEqual({ id: 'c' });
    expect(events.log).not.toHaveBeenCalled();
  });

  it.each([
    ['added', null, 'USAGE_ANALYTICS_CONNECTOR_ADDED', { connectorId: 'c' }],
    ['taken_over', 'u0', 'USAGE_ANALYTICS_CONNECTOR_TAKEN_OVER', { connectorId: 'c', previousOwnerId: 'u0' }],
  ])('records in the security log that the connector was %s', async (change, previousOwnerId, event, metadata) => {
    stored = '{"enabled":true,"names":false}';
    service.ensure.mockResolvedValueOnce({ connector: { id: 'c' }, change, previousOwnerId });
    // The answer does not carry the previous owner.
    expect(await controller.ensure(req('ADMIN'))).toEqual({ id: 'c' });
    expect(events.log).toHaveBeenCalledTimes(1);
    expect(events.log).toHaveBeenCalledWith(expect.objectContaining({ event, organizationId: 'org', actorUserId: 'u1', metadata }));
  });
});

describe('at server start', () => {
  afterEach(() => jest.restoreAllMocks());

  it('a workspace that fails does not keep the connectors of the others visible, or the server from starting', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const findMany = jest.fn().mockResolvedValueOnce([{ organizationId: 'broken' }, { organizationId: 'org' }]).mockResolvedValue([]);
    const service = new UsageAnalyticsConnectorService({ connector: { findMany } } as never, {} as never, {} as never);
    const follow = jest.spyOn(service, 'followSwitch').mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(undefined);
    await service.onApplicationBootstrap();
    expect(follow.mock.calls).toEqual([['broken', false], ['org', false]]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/workspace broken: timeout/));
    findMany.mockRejectedValueOnce(new Error('no database'));
    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});

describe('built-in tools', () => {
  it('ships one tool per method, named like it', () => {
    const tools = buildUsageAnalyticsTools();
    expect(tools.map((t) => t.name)).toEqual([...USAGE_ANALYTICS_METHODS]);
    for (const t of tools) expect(t.endpointMapping).toEqual({ method: t.name, path: '' });
  });

  it('recognizes only its own connector', () => {
    expect(isUsageAnalyticsConnector({ type: 'WEBHOOK', baseUrl: 'usage-analytics:' })).toBe(true);
    expect(isUsageAnalyticsConnector({ type: 'WEBHOOK', baseUrl: 'https://example.com' })).toBe(false);
    expect(isUsageAnalyticsConnector({ type: 'REST', baseUrl: 'usage-analytics:' })).toBe(false);
    expect(isUsageAnalyticsConnector(null)).toBe(false);
  });
});
