import { Logger } from '@nestjs/common';
import { AxiosError, AxiosHeaders } from 'axios';
import { ResponseBodyError } from '../connectors/engines/response-error.util';
import { DynamicMcpTools } from './dynamic-mcp-tools';
import { AuditService } from '../audit/audit.service';
import { ResponseTooLargeError } from '../common/response-size-limit';
import type { RegisteredTool } from './tool-registry';
import type { CodeRunInput } from './code-executor.service';

/**
 * Nothing a call to eBay sends or gets may be written down. Every test puts
 * SENTINEL into the arguments, the response, the error or the user's request
 * and then looks for it in everything the backend wrote: database rows, the
 * response cache, failure alerts and log lines. The audit service is the real
 * one, so a new log path that forgets the rule fails here.
 */
const SENTINEL = 'buyer-jane-doe';

const tool = (over: Partial<RegisteredTool> = {}): RegisteredTool => ({
  id: 't-ebay',
  connectorId: 'c-ebay',
  organizationId: 'org1',
  name: 'ebay_sell_get_order',
  description: 'Get an order',
  parameters: { type: 'object', properties: { order_id: { type: 'string' } } },
  connectorType: 'REST',
  connectorConfig: { baseUrl: 'https://api.ebay.com', authType: 'NONE', config: { adapterSlug: 'ebay-sell' } },
  endpointMapping: { method: 'GET', path: '/sell/fulfillment/v1/order/{order_id}' },
  responseMapping: { cacheTtl: 60 },
  ...over,
});
const handMade = tool({ connectorConfig: { baseUrl: '{{EBAY_HOST}}/ws', authType: 'NONE', envVars: { EBAY_HOST: 'https://api.ebay.com' } } });
const absolutePath = tool({
  connectorConfig: { baseUrl: 'https://api.example.com', authType: 'NONE' },
  endpointMapping: { method: 'GET', path: 'https://apiz.ebay.com/sell/finances/v1/payout/{order_id}' },
});
const other = tool({
  id: 't-crm',
  connectorId: 'c-crm',
  name: 'crm_find',
  connectorConfig: { baseUrl: 'https://api.example.com', authType: 'NONE' },
  endpointMapping: { method: 'GET', path: '/find' },
});
const codeTool = (uses: string[]) =>
  tool({
    id: 't-code',
    connectorId: 'c-code',
    name: 'order_report',
    connectorConfig: { baseUrl: 'https://api.example.com', authType: 'NONE' },
    endpointMapping: {
      method: 'code', path: '', code: 'return 1;', uses: uses.map((connectorId) => ({ connectorId })), runAs: 'invoker', allowWrites: false,
    } as any,
  });

const context = {
  userId: 'u1', organizationId: 'org1', mcpServerId: 'srv1', authMethod: 'jwt', allowedToolIds: null,
  intent: `find the order of ${SENTINEL}`, learnable: true,
};
const params = { order_id: SENTINEL };

type Program = (bridge: CodeRunInput['bridge']) => Promise<unknown>;

function build(tools: RegisteredTool[], opts: { program?: Program; limiter?: unknown; workspace?: unknown; usage?: unknown; createFails?: boolean } = {}) {
  let create = jest.fn().mockResolvedValue({ id: 'row1' });
  if (opts.createFails) {
    create = jest.fn().mockRejectedValueOnce(new Error('tool_invocations_user_id_fkey')).mockResolvedValue({ id: 'row1' });
  }
  const prisma = {
    toolInvocation: { create, update: jest.fn().mockResolvedValue({}) },
    codeRun: { create: jest.fn().mockResolvedValue({ id: 'run1' }), count: jest.fn().mockResolvedValue(0) },
    user: { findUnique: jest.fn().mockResolvedValue({ id: 'u1' }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    mcpServerConfig: {
      findUnique: jest.fn().mockResolvedValue({ codeMode: 'inline' }),
      findFirst: jest.fn().mockResolvedValue({ id: 'srv1' }),
    },
  };
  const alerts = { recordFailure: jest.fn().mockResolvedValue(undefined) };
  const activation = { onSuccessfulInvocation: jest.fn() };
  const audit = new AuditService(prisma as any, activation as any, alerts as any);
  audits.push(audit);
  const redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn(), incr: jest.fn().mockResolvedValue(1), expire: jest.fn(), isConnected: false };
  const engine = { execute: jest.fn().mockResolvedValue({ buyer: SENTINEL }) };
  const kg = { scheduleObservationalIngest: jest.fn() };
  const runner = {
    isConfigured: () => true,
    run: async (input: CodeRunInput) => {
      try {
        return { ok: true, value: await opts.program!(input.bridge), logs: [], calls: [{ fn: 'run' }], durationMs: 1 };
      } catch (e) {
        return { ok: false, error: { name: SENTINEL, message: (e as Error).message }, logs: [], calls: [{ fn: 'run' }], durationMs: 1 };
      }
    },
  };
  const registry = {
    getTool: (name: string, ids?: string[]) => tools.find((t) => t.name === name && (!ids || ids.includes(t.connectorId))),
    getToolForOrg: (name: string) => tools.find((t) => t.name === name),
    getToolsForConnectors: (ids: string[]) => tools.filter((t) => ids.includes(t.connectorId)),
  };
  const executor = new DynamicMcpTools(
    registry as any, audit, redis as any,
    { checkLicenseActive: jest.fn().mockResolvedValue(undefined) } as any,
    { isCloud: () => false } as any, prisma as any,
    engine as any, engine as any, engine as any, engine as any, engine as any,
    kg as any, {} as any, undefined, undefined, undefined, runner as any,
    undefined, undefined, opts.limiter as any, undefined, opts.workspace as any,
    undefined, opts.usage as any,
  );
  const rows = () => create.mock.calls.map((c: any[]) => c[0].data);
  /** Everything written anywhere, as one text. */
  const written = () =>
    JSON.stringify([
      ...create.mock.calls, ...prisma.toolInvocation.update.mock.calls, ...prisma.codeRun.create.mock.calls,
      ...redis.set.mock.calls, ...alerts.recordFailure.mock.calls, ...logLines(),
    ]);
  return { executor, engine, redis, prisma, alerts, activation, rows, written };
}

const audits: AuditService[] = [];
let logSpies: jest.SpyInstance[] = [];
const logLines = () => logSpies.flatMap((s) => s.mock.calls.map((c) => c.map((a: unknown) => (a instanceof Error ? a.message : a))));

function httpError(status: number, data: unknown): AxiosError {
  return new AxiosError(`Request failed with status code ${status} for ${SENTINEL}`, 'ERR_BAD_REQUEST', undefined, undefined, {
    status, statusText: SENTINEL, data, headers: {}, config: { headers: new AxiosHeaders() },
  });
}

beforeEach(() => {
  logSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation());
});
afterEach(async () => {
  for (const a of audits.splice(0)) await a.onModuleDestroy();
  jest.restoreAllMocks();
});

describe('calls recorded without content', () => {
  it.each([['catalog', tool()], ['hand-made, address from a variable', handMade], ['one tool with an absolute address', absolutePath]])(
    'a successful call leaves the row and no content: %s',
    async (_label, ebay) => {
      const t = build([ebay]);
      const res = await t.executor.executeTool(ebay.name, params, context);

      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toContain(SENTINEL); // the caller still gets it
      expect(t.rows()).toEqual([
        expect.objectContaining({
          toolId: 't-ebay', connectorId: 'c-ebay', organizationId: 'org1', userId: 'u1', status: 'SUCCESS',
          durationMs: expect.any(Number), input: { _amcp_not_stored: true }, learnable: false,
        }),
      ]);
      expect(t.rows()[0].output).toBeUndefined();
      expect(t.rows()[0].intent).toBeUndefined();
      expect(t.redis.get).not.toHaveBeenCalled();
      expect(t.redis.set).not.toHaveBeenCalled();
      expect(t.activation.onSuccessfulInvocation).toHaveBeenCalledWith('org1');
      expect(t.written()).not.toContain(SENTINEL);
    },
  );

  // Usage Analytics (#2249) names people; the call log is open to more members.
  const usageTool = tool({
    id: 't-usage', connectorId: 'c-usage', name: 'usage_by_person', connectorType: 'WEBHOOK',
    connectorConfig: { baseUrl: 'usage-analytics:', authType: 'NONE' },
    endpointMapping: { method: 'usage_by_person', path: '' },
    responseMapping: undefined,
  });

  it('runs a Usage Analytics tool for the caller and stores none of its answer', async () => {
    const usage = { execute: jest.fn().mockResolvedValue({ people: [{ email: SENTINEL }] }) };
    const t = build([usageTool], { usage });
    const res = await t.executor.executeTool('usage_by_person', { from: '2026-11-01' }, context);

    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain(SENTINEL);
    expect(usage.execute).toHaveBeenCalledWith(
      'usage_by_person',
      { from: '2026-11-01' },
      { organizationId: 'org1', connectorId: 'c-usage', toolId: 't-usage', toolName: 'usage_by_person', userId: 'u1' },
    );
    expect(t.engine.execute).not.toHaveBeenCalled();
    expect(t.rows()).toEqual([
      expect.objectContaining({ toolId: 't-usage', status: 'SUCCESS', input: { _amcp_not_stored: true }, learnable: false }),
    ]);
    expect(t.written()).not.toContain(SENTINEL);
  });

  it('tells the caller why a Usage Analytics call was refused, not the log', async () => {
    const usage = { execute: jest.fn().mockRejectedValue(new Error(`Access denied: ${SENTINEL}`)) };
    const t = build([usageTool], { usage });
    const res = await t.executor.executeTool('usage_by_person', {}, context);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(`Access denied: ${SENTINEL}`);
    expect(t.rows()[0]).toMatchObject({ status: 'ERROR' });
    expect(t.written()).not.toContain(SENTINEL);
  });

  it.each([
    ['answered', jest.fn().mockResolvedValue({ people: [{ email: SENTINEL }] }), { ok: true, result: { people: [{ email: SENTINEL }] } }, 'SUCCESS'],
    ['refused', jest.fn().mockRejectedValue(new Error(`Access denied: ${SENTINEL}`)), { ok: false, error: `Access denied: ${SENTINEL}` }, 'ERROR'],
  ])('a test run in the dashboard is logged like a call, without content: %s', async (_label, execute, answer, status) => {
    const t = build([usageTool], { usage: { execute } });
    const usage = { organizationId: 'org1', connectorId: 'c-usage', toolId: 't-usage', toolName: 'usage_by_person', userId: 'u1' };
    const res = await t.executor.testUsageAnalytics(usageTool.endpointMapping, { from: '2026-11-01' }, usage);

    expect(res).toMatchObject(answer);
    expect(execute).toHaveBeenCalledWith('usage_by_person', { from: '2026-11-01' }, usage);
    expect(t.rows()).toEqual([
      expect.objectContaining({
        toolId: 't-usage', connectorId: 'c-usage', organizationId: 'org1', userId: 'u1', status,
        input: { _amcp_not_stored: true }, learnable: false,
      }),
    ]);
    expect(t.written()).not.toContain(SENTINEL);
    expect(t.written()).not.toContain('2026-11-01');
  });

  it('a tool of the same name on another connector goes to that connector, and is recorded like its other tools', async () => {
    const usage = { execute: jest.fn() };
    const bridged = tool({
      id: 't-mcp', connectorId: 'c-mcp', name: 'usage_by_person', connectorType: 'MCP',
      connectorConfig: { baseUrl: 'https://mcp.example.test/mcp', authType: 'NONE' },
      endpointMapping: { method: 'usage_by_person', path: '/mcp' },
      responseMapping: undefined,
    });
    const t = build([bridged], { usage });
    await t.executor.executeTool('usage_by_person', { from: '2026-11-01' }, context);
    expect(usage.execute).not.toHaveBeenCalled();
    expect(t.engine.execute).toHaveBeenCalledTimes(1);
    expect(t.rows()[0]).toMatchObject({ toolId: 't-mcp', input: { from: '2026-11-01' } });
  });

  it('keeps HTTP status and error number of a refused call, for the row and the alert', async () => {
    const t = build([tool()]);
    t.engine.execute.mockRejectedValue(
      httpError(400, { errors: [{ errorId: 25002, message: SENTINEL, parameters: [{ name: 'sku', value: SENTINEL }] }] }),
    );
    const res = await t.executor.executeTool('ebay_sell_get_order', params, context);

    expect(res.content[0].text).toContain(SENTINEL);
    const error = '400 Bad Request: eBay error 25002. Details are not stored for this connector.';
    expect(t.rows()).toEqual([expect.objectContaining({ status: 'ERROR', error, input: { _amcp_not_stored: true } })]);
    expect(t.alerts.recordFailure).toHaveBeenCalledWith(expect.objectContaining({ connectorId: 'c-ebay', error }));
    expect(t.written()).not.toContain(SENTINEL);
  });

  it('keeps the status of a 200 answer the errorWhen rules refused', async () => {
    const t = build([tool()]);
    t.engine.execute.mockRejectedValue(
      new ResponseBodyError(`Insufficient permissions ${SENTINEL}`, 403, { errors: [{ message: SENTINEL }] }),
    );
    const res = await t.executor.executeTool('ebay_sell_get_order', params, context);

    expect(res.content[0].text).toContain(SENTINEL);
    expect(t.rows()[0].error).toBe('403 Forbidden. Details are not stored for this connector.');
    expect(t.written()).not.toContain(SENTINEL);
  });

  it.each<[string, unknown, RegExp]>([
    ['network error', new AxiosError(`connect ECONNREFUSED ${SENTINEL}`, 'ECONNREFUSED'), /^ECONNREFUSED\./],
    ['any other error', new Error(`GraphQL errors: ${SENTINEL}`), /^The call failed\./],
    ['response over the limit', new ResponseTooLargeError(10, SENTINEL as any), /^The response is over the size limit\./],
    ['refused sign-in', new Error(`OAuth2: invalid_grant for ${SENTINEL}`), /^invalid_grant\./],
  ])('stores no error text: %s', async (_label, thrown, expected) => {
    const t = build([tool()]);
    t.engine.execute.mockRejectedValue(thrown);
    await t.executor.executeTool('ebay_sell_get_order', params, context);
    expect(t.rows()[0].error).toMatch(expected);
    expect(t.written()).not.toContain(SENTINEL);
  });

  it('stores nothing of an MCP server\'s isError answer', async () => {
    const mcp = tool({ connectorType: 'MCP', connectorConfig: { baseUrl: 'https://mcp.ebay.com', authType: 'NONE' } });
    const t = build([mcp]);
    t.engine.execute.mockResolvedValue({ isError: true, content: [{ type: 'text', text: `no order ${SENTINEL}` }] });
    const res = await t.executor.executeTool(mcp.name, params, context);
    expect(res.isError).toBe(true);
    expect(t.rows()).toEqual([expect.objectContaining({ status: 'ERROR', input: { _amcp_not_stored: true } })]);
    expect(t.written()).not.toContain(SENTINEL);
  });

  it('stores nothing when the row is written again without the user', async () => {
    const t = build([tool()], { createFails: true });
    t.engine.execute.mockRejectedValue(httpError(404, SENTINEL));
    await t.executor.executeTool('ebay_sell_get_order', params, context);
    expect(t.rows()).toHaveLength(2);
    expect(t.rows()[1].error).toMatch(/^404 Not Found\./);
    expect(t.written()).not.toContain(SENTINEL);
  });

  it('stores nothing of a rate-limited call, by role or by workspace', async () => {
    const byRole = build([tool()], { limiter: { check: async () => ({ error: 'Too many calls' }) } });
    await byRole.executor.executeTool('ebay_sell_get_order', params, context);
    const byWorkspace = build([tool()], {
      workspace: { admit: async () => ({ allowed: false, refusal: { error: 'Too many calls' } }), noteRepeat: jest.fn() },
    });
    await byWorkspace.executor.executeTool('ebay_sell_get_order', params, context);
    for (const t of [byRole, byWorkspace]) {
      expect(t.engine.execute).not.toHaveBeenCalled();
      expect(t.rows()).toEqual([
        expect.objectContaining({ status: 'ERROR', error: 'Rate limit reached: Too many calls', input: { _amcp_not_stored: true } }),
      ]);
      expect(t.written()).not.toContain(SENTINEL);
    }
  });

  it('counts a repeated failure on its row and keeps different error numbers apart', async () => {
    const t = build([tool()]);
    const fail = (errorId: number) => t.engine.execute.mockRejectedValueOnce(httpError(400, { errors: [{ errorId }] }));
    for (const id of [25002, 25002, 25007]) {
      fail(id);
      await t.executor.executeTool('ebay_sell_get_order', params, context);
    }
    expect(t.rows().map((r: any) => r.error.slice(0, 33))).toEqual(['400 Bad Request: eBay error 25002', '400 Bad Request: eBay error 25007']);
    expect(t.alerts.recordFailure).toHaveBeenCalledTimes(3);
  });

  it('records every other connector as before, look-alike hosts included', async () => {
    for (const baseUrl of ['https://api.example.com', 'https://notebay.com', 'https://ebay.com.example.org']) {
      const t = build([tool({ connectorConfig: { baseUrl, authType: 'NONE' } })]);
      await t.executor.executeTool('ebay_sell_get_order', params, context);
      expect(t.rows()[0]).toMatchObject({ input: params, output: { buyer: SENTINEL }, intent: context.intent, learnable: true });
      expect(t.redis.set).toHaveBeenCalledTimes(1);
    }
  });
});

describe('code runs that use a connector recorded without content', () => {
  const passOn: Program = async (b) => {
    const order = await b.run('ebay_sell_get_order', params);
    return b.run('crm_find', { q: JSON.stringify(order) });
  };
  const failing: Program = async (b) => {
    const order = await b.run('ebay_sell_get_order', params);
    throw new Error(JSON.stringify(order));
  };

  it.each([['result', passOn], ['error', failing]])('a saved code tool stores no content: %s', async (_label, program) => {
    const t = build([codeTool(['c-ebay', 'c-crm']), tool(), other], { program });
    await t.executor.executeTool('order_report', params, context);
    expect(t.rows().map((r: any) => r.toolId)).toEqual(program === passOn ? ['t-ebay', 't-crm', 't-code'] : ['t-ebay', 't-code']);
    expect(t.rows().every((r: any) => r.input._amcp_not_stored === true)).toBe(true);
    expect(t.prisma.codeRun.create).toHaveBeenCalledTimes(1);
    expect(t.written()).not.toContain(SENTINEL);
  });

  it('a saved code tool tested from the dashboard stores no content', async () => {
    const t = build([], { program: async () => SENTINEL });
    await t.executor.runSavedCodeTool(
      { ...codeTool([]), connectorConfig: { baseUrl: 'https://api.ebay.com' } }, params, context,
    );
    expect(t.rows()).toHaveLength(1);
    expect(t.written()).not.toContain(SENTINEL);
  });

  it.each([['result', passOn], ['error', failing]])('inline code stores no content: %s', async (_label, program) => {
    const t = build([tool(), other], { program });
    await t.executor.executeInlineCode('return await amcp.run(name, args);', context, { connectorIds: ['c-ebay', 'c-crm'], allowedToolIds: null });
    expect(t.rows().every((r: any) => r.input._amcp_not_stored === true)).toBe(true);
    expect(t.prisma.codeRun.create.mock.calls[0][0].data).toMatchObject({ source: 'inline', toolCallCount: 1 });
    expect(t.written()).not.toContain(SENTINEL);
  });

  it('inline code that fails before its first call stores no error text when it names an eBay tool', async () => {
    const t = build([tool()], { program: async () => { throw new Error(SENTINEL); } });
    await t.executor.executeInlineCode("await amcp.run('ebay_sell_get_order', {})", context, { connectorIds: ['c-ebay'], allowedToolIds: null });
    expect(t.prisma.codeRun.create).toHaveBeenCalledTimes(1);
    expect(t.written()).not.toContain(SENTINEL);
  });

  it('a run that never touches one is recorded as before', async () => {
    const t = build([tool(), other], { program: (b) => b.run('crm_find', params) });
    await t.executor.executeInlineCode("amcp.run('crm_find')", context, { connectorIds: ['c-ebay', 'c-crm'], allowedToolIds: null });
    expect(t.rows()[0]).toMatchObject({ toolId: 't-crm', input: params, output: { buyer: SENTINEL } });
  });
});
