import { ForbiddenException } from '@nestjs/common';
import { UsageAnalyticsController } from './usage-analytics.controller';
import { USAGE_ANALYTICS_METHODS, buildUsageAnalyticsTools, isUsageAnalyticsConnector } from './usage-analytics-builtins';

const req = (role: string) => ({ user: { sub: 'u1', role, organizationId: 'org' } });

describe('UsageAnalyticsController', () => {
  const service = { find: jest.fn().mockResolvedValue(null), ensure: jest.fn().mockResolvedValue({ id: 'c' }) };
  const controller = new UsageAnalyticsController(service as never);
  beforeEach(() => jest.clearAllMocks());

  it.each(['EDITOR', 'VIEWER'])('refuses a workspace %s', async (role) => {
    await expect(controller.get(req(role))).rejects.toThrow(ForbiddenException);
    expect(() => controller.ensure(req(role))).toThrow(ForbiddenException);
    expect(service.find).not.toHaveBeenCalled();
    expect(service.ensure).not.toHaveBeenCalled();
  });

  it('serves an administrator, for their own workspace', async () => {
    expect(await controller.get(req('ADMIN'))).toEqual({ connector: null });
    expect(service.find).toHaveBeenCalledWith('org');
    expect(await controller.ensure(req('ADMIN'))).toEqual({ id: 'c' });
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
