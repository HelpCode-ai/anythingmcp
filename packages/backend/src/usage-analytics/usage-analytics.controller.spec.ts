import { ForbiddenException } from '@nestjs/common';
import { UsageAnalyticsController } from './usage-analytics.controller';
import { UsageAnalyticsSettingsService, parseUsageAnalyticsSettings } from './usage-analytics-settings';
import { USAGE_ANALYTICS_METHODS, buildUsageAnalyticsTools, isUsageAnalyticsConnector } from './usage-analytics-builtins';

const req = (role: string) => ({ user: { sub: 'u1', role, organizationId: 'org' } });

describe('UsageAnalyticsController', () => {
  const service = {
    find: jest.fn().mockResolvedValue(null),
    ensure: jest.fn().mockResolvedValue({ connector: { id: 'c' }, change: null, previousOwnerId: null }),
    followSwitch: jest.fn().mockResolvedValue(undefined),
  };
  let stored: string | null;
  const orgSettings = {
    findUnique: jest.fn(async () => (stored === null ? null : { value: stored })),
    upsert: jest.fn(async (q: { update: { value: string } }) => { stored = q.update.value; }),
  };
  const prisma = { orgSettings, $executeRaw: jest.fn(), $transaction: (work: (tx: unknown) => unknown) => work(prisma) };
  const events = { log: jest.fn().mockResolvedValue(undefined) };
  const controller = new UsageAnalyticsController(
    service as never,
    new UsageAnalyticsSettingsService(prisma as never),
    events as never,
  );
  beforeEach(() => {
    jest.clearAllMocks();
    stored = null;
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

  it('is on, without names, until an administrator changes it', async () => {
    expect(await controller.getSettings(req('ADMIN'))).toEqual({ enabled: true, names: false });
    // On, but nothing is added by that.
    expect(service.ensure).not.toHaveBeenCalled();
  });

  it('records every change in the security log, and pauses or resumes the connector', async () => {
    stored = '{"enabled":false,"names":false}';
    expect(await controller.setSettings(req('ADMIN'), { enabled: true, names: false })).toEqual({ enabled: true, names: false });
    expect(events.log).toHaveBeenCalledWith(expect.objectContaining({
      event: 'USAGE_ANALYTICS_SETTINGS_CHANGED', organizationId: 'org', actorUserId: 'u1',
      metadata: { from: { enabled: false, names: false }, to: { enabled: true, names: false } },
    }));
    expect(service.followSwitch).toHaveBeenLastCalledWith('org', true);

    await controller.setSettings(req('ADMIN'), { enabled: true, names: true });
    expect(events.log).toHaveBeenCalledTimes(2);
    // Changing the names only does not resume a connector an administrator paused.
    expect(service.followSwitch).toHaveBeenLastCalledWith('org', false);
    await controller.setSettings(req('ADMIN'), { enabled: true, names: true });
    expect(events.log).toHaveBeenCalledTimes(2);

    // Off takes the names with it, also when the request asks to keep them.
    expect(await controller.setSettings(req('ADMIN'), { enabled: false, names: true })).toEqual({ enabled: false, names: false });
    expect(service.followSwitch).toHaveBeenCalledTimes(4);
    expect(service.followSwitch).toHaveBeenLastCalledWith('org', false);
    expect(await controller.setSettings(req('ADMIN'), { enabled: true, names: false })).toEqual({ enabled: true, names: false });
  });

  it.each([null, undefined])('reads %j, nothing stored, as reports on and names off', (value) => {
    expect(parseUsageAnalyticsSettings(value)).toEqual({ enabled: true, names: false });
  });

  it.each(['null', '', 'on', '{"enabled":', {}, { enabled: 'true', names: true }, { enabled: 1 }, { names: true }])('reads a damaged value %j as off', (value) => {
    expect(parseUsageAnalyticsSettings(value)).toEqual({ enabled: false, names: false });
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
