import { DynamicMcpTools } from './dynamic-mcp-tools';
import type { RegisteredTool } from './tool-registry';
import type { CodeRunInput, CodeRunResult } from './code-executor.service';

/**
 * Integration of the code-tool branch in executeTool: the real bridge wiring
 * (resolveTool / runTool / allowedToolIds / inCodeRun guard) against a fake
 * code-runner and static inner tools (which need no engine or network). Sandbox
 * containment is covered by deploy/code-runner; the bridge's access rules by
 * code-tool.util.spec; this proves they are wired together correctly.
 */

const codeTool = (over: Record<string, unknown> = {}): RegisteredTool => ({
  id: 'code-1',
  connectorId: 'c-home',
  organizationId: 'org1',
  name: 'summary',
  description: 'A code tool',
  parameters: { type: 'object', properties: {} },
  connectorType: 'REST',
  connectorConfig: { baseUrl: 'https://x', authType: 'NONE' },
  endpointMapping: {
    method: 'code',
    code: 'return 1;',
    uses: [{ connectorId: 'c1' }],
    runAs: 'invoker',
    allowWrites: false,
    ...over,
  } as any,
});

const innerRead: RegisteredTool = {
  id: 'read-1',
  connectorId: 'c1',
  organizationId: 'org1',
  name: 'inner_read',
  description: 'reads',
  parameters: { type: 'object', properties: {} },
  connectorType: 'REST',
  connectorConfig: { baseUrl: 'https://x', authType: 'NONE' },
  endpointMapping: { method: 'static', path: '', staticResponse: 'READVALUE' } as any,
};

const innerWrite: RegisteredTool = {
  id: 'write-1',
  connectorId: 'c1',
  organizationId: 'org1',
  name: 'inner_write',
  description: 'writes',
  parameters: { type: 'object', properties: {} },
  connectorType: 'REST',
  connectorConfig: { baseUrl: 'https://x', authType: 'NONE' },
  endpointMapping: { method: 'POST', path: '/write' } as any,
};

/** A fake runner that runs a provided program against the real bridge. */
function fakeRunner(program: (bridge: any) => Promise<unknown>, configured = true) {
  return {
    isConfigured: () => configured,
    run: async (input: CodeRunInput): Promise<CodeRunResult> => {
      const calls: { fn: string; tool?: string }[] = [];
      const wrapped = {
        search: (q: string, o: any) => (calls.push({ fn: 'search' }), input.bridge.search(q, o)),
        describe: (t: string) => (calls.push({ fn: 'describe', tool: t }), input.bridge.describe(t)),
        run: (t: string, a: any) => (calls.push({ fn: 'run', tool: t }), input.bridge.run(t, a)),
      };
      try {
        const value = await program(wrapped);
        return { ok: true, value, logs: [], calls, durationMs: 1 };
      } catch (e: any) {
        return { ok: false, error: { name: e?.name ?? 'Error', message: String(e?.message ?? e) }, logs: [], calls, durationMs: 1 };
      }
    },
  };
}

function build(
  tools: RegisteredTool[],
  program: (bridge: any) => Promise<unknown>,
  opts: {
    configured?: boolean;
    cloud?: boolean;
    plan?: string;
    codeRunCount?: number;
    redisConnected?: boolean;
    inflight?: number;
  } = {},
) {
  const byId = new Map(tools.map((t) => [t.id, t]));
  const registry = {
    getTool: (name: string, connectorIds?: string[]) => {
      const matches = tools.filter((t) => t.name === name);
      if (!connectorIds) return matches[0];
      return matches.find((t) => connectorIds.includes(t.connectorId));
    },
    getToolForOrg: (name: string, org: string) => tools.find((t) => t.name === name && t.organizationId === org),
    getAllTools: () => tools,
    getToolsForConnectors: (ids: string[]) => tools.filter((t) => ids.includes(t.connectorId)),
  };
  const audit = { logInvocation: jest.fn().mockResolvedValue(undefined) };
  const redisClient = { decr: jest.fn().mockResolvedValue(0), del: jest.fn().mockResolvedValue(1) };
  const redis = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn(),
    incr: jest.fn().mockResolvedValue(opts.inflight ?? 1),
    expire: jest.fn(),
    ttl: jest.fn(),
    isConnected: opts.redisConnected ?? false,
    getClient: () => redisClient,
  };
  const license = {
    checkLicenseActive: jest.fn().mockResolvedValue(undefined),
    codeModePlanForOrg: jest.fn().mockResolvedValue(opts.plan ?? 'team'),
    codeRunPlanForOrg: jest.fn().mockResolvedValue(opts.plan ?? 'team'),
  };
  const kg = { scheduleObservationalIngest: jest.fn() };
  const reject = { execute: jest.fn().mockRejectedValue(new Error('unexpected engine call')) };
  const codeExecutor = fakeRunner(program, opts.configured ?? true);
  const prisma = {
    codeRun: {
      create: jest.fn().mockResolvedValue({ id: 'cr1' }),
      count: jest.fn().mockResolvedValue(opts.codeRunCount ?? 0),
    },
    mcpServerConfig: {
      findUnique: jest.fn().mockResolvedValue({ codeMode: 'tools' }),
      findFirst: jest.fn().mockResolvedValue({ id: 'srv1' }),
    },
  };
  const executor = new DynamicMcpTools(
    registry as any,
    audit as any,
    redis as any,
    license as any,
    { isCloud: () => opts.cloud ?? false } as any,
    prisma as any,
    reject as any, // rest
    reject as any, // graphql
    reject as any, // soap
    reject as any, // mcpClient
    reject as any, // database
    kg as any,
    { recentEvents: jest.fn().mockResolvedValue([]) } as any, // webhookEvents
    reject as any, // odata
    undefined, // userCredentials
    undefined, // emailEngine
    codeExecutor as any,
  );
  void byId;
  return { executor, audit, codeExecutor, prisma, redis, redisClient, license };
}

describe('DynamicMcpTools — code tools', () => {
  it('runs a code tool and reaches an allowed read tool through the bridge', async () => {
    const { executor, audit, prisma } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}));
    const res = await executor.executeTool('summary', {}, {
      userId: 'u1',
      organizationId: 'org1',
      allowedToolIds: ['code-1', 'read-1'],
    });
    expect(res.isError).toBeUndefined();
    expect(res.structured).toEqual({ text: 'READVALUE' });
    // one audit row for the code tool itself, flagged as a code run
    const codeRow = audit.logInvocation.mock.calls.map((c: any[]) => c[0]).find((r: any) => r.toolId === 'code-1');
    expect(codeRow).toBeTruthy();
    expect(JSON.parse(codeRow.clientInfo).codeRun).toBe(true);
    // one code_runs row for the run itself
    expect(prisma.codeRun.create).toHaveBeenCalledTimes(1);
    const runRow = prisma.codeRun.create.mock.calls[0][0].data;
    expect(runRow).toMatchObject({ organizationId: 'org1', toolId: 'code-1', source: 'tool', status: 'SUCCESS', toolCallCount: 1 });
  });

  it('refuses when the server has code mode turned off', async () => {
    const { executor, prisma } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}));
    prisma.mcpServerConfig.findUnique.mockResolvedValueOnce({ codeMode: 'off' });
    const res = await executor.executeTool('summary', {}, {
      userId: 'u1',
      organizationId: 'org1',
      mcpServerId: 'srv1',
      allowedToolIds: ['code-1', 'read-1'],
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('turned off');
    expect(prisma.codeRun.create).not.toHaveBeenCalled();
  });

  it('refuses on the shared endpoint when no active server of the tool has code mode on', async () => {
    const { executor, prisma } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}));
    prisma.mcpServerConfig.findFirst.mockResolvedValueOnce(null);
    const res = await executor.executeTool('summary', {}, {
      userId: 'u1',
      organizationId: 'org1',
      allowedToolIds: ['code-1', 'read-1'],
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('turned off');
    expect(prisma.mcpServerConfig.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ isActive: true, codeMode: { not: 'off' } }),
      }),
    );
    expect(prisma.codeRun.create).not.toHaveBeenCalled();
  });

  it('invoker mode denies an inner tool the caller role does not allow', async () => {
    const { executor } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}));
    const res = await executor.executeTool('summary', {}, {
      userId: 'u1',
      organizationId: 'org1',
      allowedToolIds: ['code-1'], // read-1 NOT allowed
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Access denied');
  });

  it('fails closed for an identified caller when allowedToolIds is unknown', async () => {
    const { executor } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}));
    const res = await executor.executeTool('summary', {}, { userId: 'u1', organizationId: 'org1' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Access denied');
  });

  it('allows an operator (no userId) with no allowedToolIds', async () => {
    const { executor } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}));
    const res = await executor.executeTool('summary', {});
    expect(res.isError).toBeUndefined();
    expect(res.structured).toEqual({ text: 'READVALUE' });
  });

  it('refuses a write tool from a read-only code tool', async () => {
    const { executor } = build([codeTool(), innerWrite], (b) => b.run('inner_write', {}));
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('read-only');
  });

  it('allows a write tool when the code tool is allowWrites (and reaches the engine)', async () => {
    // innerWrite is POST; with allowWrites the bridge permits it. The engine is
    // the rejecting stub, so a reached call throws "unexpected engine call" —
    // proof the bridge let it through rather than refusing on policy.
    const { executor } = build([codeTool({ allowWrites: true }), innerWrite], (b) => b.run('inner_write', {}));
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('unexpected engine call');
    expect(res.content[0].text).not.toContain('read-only');
  });

  it('refuses a code tool called from within another code run (no recursion)', async () => {
    const { executor } = build([codeTool()], (b) => b.run('x', {}));
    const res = await executor.executeTool('summary', {}, { inCodeRun: true });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('within a code run');
  });

  it('refuses when no runner is configured', async () => {
    const { executor } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}), { configured: false });
    const res = await executor.executeTool('summary', {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('not available');
  });

  it('refuses reaching a connector not in uses', async () => {
    const other: RegisteredTool = { ...innerRead, id: 'o-1', name: 'other_read', connectorId: 'c-other' };
    const { executor } = build([codeTool(), other], (b) => b.run('other_read', {}));
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not a tool this code tool can use|uses/);
  });
});

describe('DynamicMcpTools — code tools stay in their own organization', () => {
  // A connector of another organization, holding a tool with its own name and
  // one with the same name as a tool of the code tool's organization.
  const foreignRead: RegisteredTool = {
    ...innerRead,
    id: 'f-read',
    connectorId: 'c-foreign',
    organizationId: 'org2',
    name: 'foreign_read',
    endpointMapping: { method: 'static', path: '', staticResponse: 'FOREIGNVALUE' } as any,
  };
  const foreignTwin: RegisteredTool = { ...foreignRead, id: 'f-twin', name: 'inner_read' };
  const usesForeign = { uses: [{ connectorId: 'c-foreign' }], runAs: 'definer' };
  const usesBoth = { uses: [{ connectorId: 'c-foreign' }, { connectorId: 'c1' }], runAs: 'definer' };

  const call = (executor: DynamicMcpTools) =>
    executor.executeTool('summary', {}, { userId: 'u1', organizationId: 'org1', allowedToolIds: null });

  it('cannot run a tool of a connector of another organization named in uses', async () => {
    const { executor } = build([codeTool(usesForeign), foreignRead], (b) => b.run('foreign_read', {}));
    const res = await call(executor);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('not a tool this code tool can use');
    expect(res.content[0].text).not.toContain('FOREIGNVALUE');
  });

  it('cannot describe it or find it by search', async () => {
    const { executor } = build([codeTool(usesForeign), foreignRead], async (b) => ({
      found: await b.search('', {}),
      described: await b.describe('foreign_read').catch((e: Error) => e.message),
    }));
    const res = await call(executor);
    expect(res.isError).toBeUndefined();
    expect(res.structured).toEqual({
      found: [],
      described: "'foreign_read' is not a tool this code tool can use.",
    });
  });

  it('resolves a shared tool name to its own organization only', async () => {
    const { executor } = build([codeTool(usesBoth), foreignTwin, innerRead], async (b) => ({
      ran: await b.run('inner_read', {}),
      found: await b.search('', {}),
    }));
    const res = await call(executor);
    expect(res.isError).toBeUndefined();
    expect(res.structured).toEqual({
      ran: { text: 'READVALUE' },
      found: [{ tool: 'inner_read', description: 'reads', readOnly: true }],
    });
  });

  it('applies to the dashboard test run of a saved code tool as well', async () => {
    const { executor } = build([foreignRead], (b) => b.run('foreign_read', {}));
    const stored = codeTool(usesForeign);
    const res = await executor.runSavedCodeTool(
      {
        id: stored.id,
        name: stored.name,
        connectorId: stored.connectorId,
        organizationId: 'org1',
        endpointMapping: stored.endpointMapping,
      },
      {},
      { userId: 'u1', organizationId: 'org1', allowedToolIds: null },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('not a tool this code tool can use');
  });

  it('inline code with an organization reaches only that organization', async () => {
    const { executor } = build([foreignRead, innerRead], (b) => b.run('foreign_read', {}));
    const res = await executor.executeInlineCode(
      'return 1;',
      { userId: 'u1', organizationId: 'org1' },
      { connectorIds: ['c-foreign', 'c1'], allowedToolIds: null },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('not a tool this code tool can use');
  });

  it('leaves same-organization code tools unchanged', async () => {
    const { executor } = build([codeTool({ runAs: 'definer' }), innerRead], (b) => b.run('inner_read', {}));
    const res = await call(executor);
    expect(res.isError).toBeUndefined();
    expect(res.structured).toEqual({ text: 'READVALUE' });
  });
});

describe('DynamicMcpTools — inline code', () => {
  it('runs inline code over the given connectors and writes an inline code_runs row', async () => {
    const { executor, prisma } = build([innerRead], (b) => b.run('inner_read', {}));
    const res = await executor.executeInlineCode(
      'return await amcp.run("inner_read", {});',
      { userId: 'u1', organizationId: 'org1' },
      { connectorIds: ['c1'], allowedToolIds: ['read-1'] },
    );
    expect(res.isError).toBeUndefined();
    expect(res.structured).toEqual({ text: 'READVALUE' });
    expect(prisma.codeRun.create).toHaveBeenCalledTimes(1);
    expect(prisma.codeRun.create.mock.calls[0][0].data).toMatchObject({
      organizationId: 'org1',
      toolId: null,
      source: 'inline',
      status: 'SUCCESS',
    });
  });

  it('inline code is read-only: a write tool is refused', async () => {
    const { executor } = build([innerWrite], (b) => b.run('inner_write', {}));
    const res = await executor.executeInlineCode(
      'return await amcp.run("inner_write", {});',
      { userId: 'u1', organizationId: 'org1' },
      { connectorIds: ['c1'], allowedToolIds: ['write-1'] },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('read-only');
  });

  it('inline code re-checks the caller role (invoker rights)', async () => {
    const { executor } = build([innerRead], (b) => b.run('inner_read', {}));
    const res = await executor.executeInlineCode(
      'return await amcp.run("inner_read", {});',
      { userId: 'u1', organizationId: 'org1' },
      { connectorIds: ['c1'], allowedToolIds: [] }, // caller may use nothing
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Access denied');
  });

  /**
   * `amcp.search` listed every tool of the connectors in reach. A connector is
   * in reach with one allowed tool, so a member read the names and
   * descriptions of the tools their role does not grant on it. `run` and
   * `describe` already refused them.
   */
  describe('search follows the caller\'s role', () => {
    const names = (res: any) => (res.structured as Array<{ tool: string }>).map((t) => t.tool).sort();

    it('inline code: only the tools the role allows', async () => {
      const { executor } = build([innerRead, innerWrite], (b) => b.search('inner'));
      const res = await executor.executeInlineCode(
        'return await amcp.search("inner");',
        { userId: 'u1', organizationId: 'org1' },
        { connectorIds: ['c1'], allowedToolIds: ['read-1'] },
      );
      expect(res.isError).toBeUndefined();
      expect(names(res)).toEqual(['inner_read']);
      expect(JSON.stringify(res.structured)).not.toContain('inner_write');
    });

    it('inline code: every tool in reach for a caller whose roles limit nothing', async () => {
      const { executor } = build([innerRead, innerWrite], (b) => b.search(''));
      const res = await executor.executeInlineCode(
        'return await amcp.search("");',
        { userId: 'u-admin', organizationId: 'org1' },
        { connectorIds: ['c1'], allowedToolIds: null },
      );
      expect(names(res)).toEqual(['inner_read', 'inner_write']);
    });

    it('a saved code tool with invoker rights: only the tools the role allows', async () => {
      const { executor } = build([codeTool(), innerRead, innerWrite], (b) => b.search(''));
      const res = await executor.executeTool('summary', {}, {
        userId: 'u1',
        organizationId: 'org1',
        allowedToolIds: ['code-1', 'read-1'],
      });
      expect(names(res)).toEqual(['inner_read']);
    });

    it('a saved code tool with definer rights keeps the tools its author declared', async () => {
      const { executor } = build([codeTool({ runAs: 'definer' }), innerRead, innerWrite], (b) => b.search(''));
      const res = await executor.executeTool('summary', {}, {
        userId: 'u1',
        organizationId: 'org1',
        allowedToolIds: ['code-1'],
      });
      expect(names(res)).toEqual(['inner_read', 'inner_write']);
    });
  });

  it('refuses inline code when no runner is configured', async () => {
    const { executor } = build([innerRead], (b) => b.run('inner_read', {}), { configured: false });
    const res = await executor.executeInlineCode('return 1;', { organizationId: 'org1' }, { connectorIds: ['c1'], allowedToolIds: null });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('not available');
  });

  it('reports codeModeAvailable from the runner', () => {
    const { executor } = build([innerRead], (b) => b.run('x', {}));
    expect(executor.codeModeAvailable()).toBe(true);
    const off = build([innerRead], (b) => b.run('x', {}), { configured: false });
    expect(off.executor.codeModeAvailable()).toBe(false);
  });
});

describe('DynamicMcpTools — Cloud run quotas', () => {
  it('refuses a code tool when the monthly run cap is reached', async () => {
    const { executor, prisma } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}), {
      cloud: true,
      plan: 'team',
      codeRunCount: 5000, // at the Team monthly cap
    });
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1', allowedToolIds: ['code-1', 'read-1'] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Monthly code run limit reached');
    expect(res.content[0].text).toContain('team');
    // The run never happened, so no code_runs row was written.
    expect(prisma.codeRun.create).not.toHaveBeenCalled();
    // It counted this month's runs, scoped to the org.
    expect(prisma.codeRun.count).toHaveBeenCalledTimes(1);
    const where = prisma.codeRun.count.mock.calls[0][0].where;
    expect(where.organizationId).toBe('org1');
    expect(where.createdAt.gte).toBeInstanceOf(Date);
  });

  it('tells a trial without a card how to raise its run budget', async () => {
    const { executor, prisma } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}), {
      cloud: true,
      plan: 'trial',
      codeRunCount: 500, // at the trial monthly cap
    });
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1', allowedToolIds: ['code-1', 'read-1'] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('500 runs during a trial without a card');
    expect(res.content[0].text).toContain('Add a payment card');
    expect(prisma.codeRun.create).not.toHaveBeenCalled();
  });

  it('runs and records when under the monthly cap', async () => {
    const { executor, prisma } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}), {
      cloud: true,
      plan: 'team',
      codeRunCount: 10,
    });
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1', allowedToolIds: ['code-1', 'read-1'] });
    expect(res.isError).toBeUndefined();
    expect(prisma.codeRun.create).toHaveBeenCalledTimes(1);
  });

  it('refuses when the per-org concurrency cap is exceeded, and undoes the counter', async () => {
    const { executor, prisma, redisClient } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}), {
      cloud: true,
      plan: 'team', // concurrency cap 3
      redisConnected: true,
      inflight: 4, // incr returns 4 > 3
    });
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1', allowedToolIds: ['code-1', 'read-1'] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Too many code runs at once');
    expect(prisma.codeRun.create).not.toHaveBeenCalled();
    // The failed admission decremented the in-flight counter it had bumped.
    expect(redisClient.decr).toHaveBeenCalledTimes(1);
  });

  it('releases the concurrency counter after a successful run', async () => {
    const { executor, redisClient } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}), {
      cloud: true,
      plan: 'team',
      redisConnected: true,
      inflight: 1,
    });
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1', allowedToolIds: ['code-1', 'read-1'] });
    expect(res.isError).toBeUndefined();
    expect(redisClient.decr).toHaveBeenCalledTimes(1);
  });

  it('refuses inline code when the monthly run cap is reached', async () => {
    const { executor, prisma } = build([innerRead], (b) => b.run('inner_read', {}), {
      cloud: true,
      plan: 'starter',
      codeRunCount: 500, // at the Starter monthly cap
    });
    const res = await executor.executeInlineCode(
      'return await amcp.run("inner_read", {});',
      { userId: 'u1', organizationId: 'org1' },
      { connectorIds: ['c1'], allowedToolIds: ['read-1'] },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Monthly code run limit reached');
    expect(prisma.codeRun.create).not.toHaveBeenCalled();
  });

  it('does not enforce quotas on self-hosted (no isCloud)', async () => {
    const { executor, prisma } = build([codeTool(), innerRead], (b) => b.run('inner_read', {}), {
      cloud: false,
      codeRunCount: 999999,
    });
    const res = await executor.executeTool('summary', {}, { organizationId: 'org1', allowedToolIds: ['code-1', 'read-1'] });
    expect(res.isError).toBeUndefined();
    expect(prisma.codeRun.count).not.toHaveBeenCalled();
  });
});
