import { DynamicMcpTools } from './dynamic-mcp-tools';

// executeTool is a thin wrapper: admit the call against the workspace limits,
// run it, release the slot. The tool logic itself is covered by the other
// dynamic-mcp-tools specs, so it is stubbed here.
function makeTools(admission: any) {
  const tools: any = Object.create(DynamicMcpTools.prototype);
  tools.workspaceLimits = {
    admit: jest.fn().mockResolvedValue(admission),
    noteRepeat: jest.fn(),
  };
  tools.executeToolUnlimited = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
  tools.resolveTool = jest.fn().mockReturnValue({ id: 't1', name: 'x_tool' });
  tools.logRateLimited = jest.fn().mockResolvedValue(undefined);
  return tools as any;
}

describe('DynamicMcpTools.executeTool workspace limits', () => {
  it('runs an admitted call and releases its slot', async () => {
    const release = jest.fn();
    const tools = makeTools({ allowed: true, release });
    const res = await tools.executeTool('x_tool', { a: 1 }, { organizationId: 'org1' });
    expect(res.content[0]).toEqual({ type: 'text', text: '{"ok":true}' });
    expect(tools.workspaceLimits.admit).toHaveBeenCalledWith('org1', undefined, { wait: true });
    expect(tools.workspaceLimits.noteRepeat).toHaveBeenCalledWith('org1', 'x_tool', { a: 1 });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases the slot when the call throws', async () => {
    const release = jest.fn();
    const tools = makeTools({ allowed: true, release });
    tools.executeToolUnlimited.mockRejectedValue(new Error('boom'));
    await expect(tools.executeTool('x_tool', {}, { organizationId: 'org1' })).rejects.toThrow('boom');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('refuses a call over the limit without running it, and logs it', async () => {
    const refusal = { error: 'Too many tool calls from this workspace', retryAfter: 30 };
    const tools = makeTools({ allowed: false, refusal, release: jest.fn() });
    const res = await tools.executeTool('x_tool', {}, { organizationId: 'org1' });
    expect(res.isError).toBe(true);
    expect(JSON.parse((res.content[0] as any).text)).toEqual(refusal);
    expect(tools.executeToolUnlimited).not.toHaveBeenCalled();
    expect(tools.logRateLimited).toHaveBeenCalledWith(
      { id: 't1', name: 'x_tool' }, {}, { organizationId: 'org1' }, refusal.error, res,
    );
  });

  it('does not let a call made from inside a code run wait for a slot', async () => {
    const tools = makeTools({ allowed: true, release: jest.fn() });
    await tools.executeTool('x_tool', {}, { organizationId: 'org1', inCodeRun: true });
    expect(tools.workspaceLimits.admit).toHaveBeenCalledWith('org1', undefined, { wait: false });
  });

  it('works without the limiter (older fixtures)', async () => {
    const tools = makeTools({ allowed: true, release: jest.fn() });
    tools.workspaceLimits = undefined;
    const res = await tools.executeTool('x_tool', {}, {});
    expect(res.isError).toBeUndefined();
  });
});
