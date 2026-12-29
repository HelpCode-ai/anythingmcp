import { Logger } from '@nestjs/common';
import { DynamicMcpTools } from './dynamic-mcp-tools';
import type { RegisteredTool } from './tool-registry';

const tool: RegisteredTool = {
  id: 'read', name: 'shop_orders', connectorId: 'connector', organizationId: 'org',
  description: 'Orders', parameters: { type: 'object', properties: {} }, connectorType: 'REST',
  connectorConfig: { baseUrl: 'https://example.test', authType: 'NONE' },
  endpointMapping: { method: 'GET', path: '/orders' },
};
const context = { userId: 'user', organizationId: 'org', authMethod: 'jwt', allowedToolIds: ['read'] };

function build(upstream: unknown, responseMapping?: Record<string, unknown>) {
  const registered = { ...tool, responseMapping } as RegisteredTool;
  const engine = { execute: jest.fn().mockResolvedValue(upstream) };
  const executor = new DynamicMcpTools(
    {
      getTool: () => registered,
      getToolForOrg: () => registered,
      getToolsForConnectors: () => [registered],
    } as any,
    { logInvocation: jest.fn().mockResolvedValue(undefined) } as any,
    { isConfigured: false, get: jest.fn().mockResolvedValue(null), set: jest.fn() } as any,
    { checkLicenseActive: jest.fn().mockResolvedValue(undefined) } as any,
    { isCloud: () => false } as any,
    { mcpServerConfig: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) } } as any,
    engine as any, engine as any, engine as any, engine as any, engine as any,
    { scheduleObservationalIngest: jest.fn() } as any, {} as any,
  );
  return { executor, engine };
}

function toolCallLines(): Record<string, unknown>[] {
  return [...jest.mocked(Logger.prototype.log).mock.calls, ...jest.mocked(Logger.prototype.warn).mock.calls]
    .map(([line]) => line as Record<string, unknown>)
    .filter((line) => line?.msg === 'tool_call');
}

describe('result size and shape on the tool_call log line', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => { jest.restoreAllMocks(); });

  const rows = Array.from({ length: 20 }, (_, i) => ({ id: i, sku: `SKU-${i}`, qty: i * 2, paid: i % 2 === 0 }));

  it('logs the sent size, the compact size and the share of tables for a successful call', async () => {
    const { executor } = build({ orders: rows, count: rows.length });
    const result = await executor.executeTool('shop_orders', {}, context);
    expect(result.isError).toBeUndefined();

    const [line] = toolCallLines();
    const sent = result.content[0].text as string;
    const compact = JSON.stringify({ orders: rows, count: rows.length });
    expect(line).toMatchObject({
      status: 'SUCCESS',
      resultBytes: Buffer.byteLength(sent),
      resultChars: sent.length,
      compactChars: compact.length,
    });
    // Indented text is what goes out today, so the compact form is smaller.
    expect(line.compactChars as number).toBeLessThan(line.resultChars as number);
    expect(line.tabularShare as number).toBeGreaterThan(0.9);
    expect(line.tabularShare as number).toBeLessThanOrEqual(1);
  });

  it('counts the workflow hint in the compact size, not in the share of tables', async () => {
    const { executor } = build(rows, { followUp: 'Then call shop_order_get.' });
    const result = await executor.executeTool('shop_orders', {}, context);
    const sent = result.content[0].text as string;
    const hint = sent.slice(sent.indexOf('\n\n---\nWORKFLOW HINT'));
    expect(hint).toContain('shop_order_get');

    const [line] = toolCallLines();
    expect(line.compactChars).toBe(JSON.stringify(rows).length + hint.length);
    expect(line.tabularShare).toBe(1);
  });

  it('reports no tables for a nested record', async () => {
    const { executor } = build({ id: 1, customer: { name: 'A', address: { city: 'B' } }, tags: ['x', 'y'] });
    await executor.executeTool('shop_orders', {}, context);
    expect(toolCallLines()[0]).toMatchObject({ status: 'SUCCESS', tabularShare: 0 });
  });

  it('logs sizes only: no value of the result reaches the log line', async () => {
    const { executor } = build(rows.map((row) => ({ ...row, email: 'secret-person@example.test' })));
    await executor.executeTool('shop_orders', {}, context);
    const text = JSON.stringify(toolCallLines());
    expect(text).not.toContain('secret-person');
    expect(text).not.toContain('SKU-');
  });

  it('leaves the size fields out of a failed call', async () => {
    const { executor, engine } = build({});
    engine.execute.mockRejectedValue(new Error('upstream down'));
    const result = await executor.executeTool('shop_orders', {}, context);
    expect(result.isError).toBe(true);
    const [line] = toolCallLines();
    expect(line).toMatchObject({ status: 'ERROR' });
    expect(line).not.toHaveProperty('resultChars');
    expect(line).not.toHaveProperty('compactChars');
    expect(line).not.toHaveProperty('tabularShare');
  });
});
