import {
  WorkspaceCallLimiter,
  workspaceCallLimitsForPlan,
  workspaceLimitsMode,
} from './workspace-call-limits';

function makeLimiter(mode: string | undefined, plan: string | null = 'trial', isCloud = true) {
  const prev = process.env.MCP_WORKSPACE_LIMITS;
  if (mode === undefined) delete process.env.MCP_WORKSPACE_LIMITS;
  else process.env.MCP_WORKSPACE_LIMITS = mode;
  const licenseGuard = { codeRunPlanForOrg: jest.fn().mockResolvedValue(plan) };
  const deployment = { isCloud: () => isCloud };
  const limiter = new WorkspaceCallLimiter(licenseGuard as any, deployment as any);
  if (prev === undefined) delete process.env.MCP_WORKSPACE_LIMITS;
  else process.env.MCP_WORKSPACE_LIMITS = prev;
  return { limiter, licenseGuard };
}

// 12:00:00.000 UTC on a fixed day: minute and hour windows start here.
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0, 0);

describe('workspaceLimitsMode', () => {
  it('defaults to dry-run on Cloud and off on self-hosted', () => {
    expect(workspaceLimitsMode({}, true)).toBe('dry-run');
    expect(workspaceLimitsMode({}, false)).toBe('off');
  });

  it('accepts off, dry-run and on, and ignores anything else', () => {
    expect(workspaceLimitsMode({ MCP_WORKSPACE_LIMITS: 'on' }, false)).toBe('on');
    expect(workspaceLimitsMode({ MCP_WORKSPACE_LIMITS: ' OFF ' }, true)).toBe('off');
    expect(workspaceLimitsMode({ MCP_WORKSPACE_LIMITS: 'dry-run' }, false)).toBe('dry-run');
    expect(workspaceLimitsMode({ MCP_WORKSPACE_LIMITS: 'yes' }, true)).toBe('dry-run');
  });
});

describe('workspaceCallLimitsForPlan', () => {
  it('limits trial, starter, team and business; not enterprise or no licence', () => {
    expect(workspaceCallLimitsForPlan('trial')).toEqual({ perMinute: 120, perHour: 1000, concurrent: 10 });
    expect(workspaceCallLimitsForPlan('team')?.perHour).toBe(5000);
    expect(workspaceCallLimitsForPlan('enterprise')).toBeNull();
    expect(workspaceCallLimitsForPlan('community')).toBeNull();
    expect(workspaceCallLimitsForPlan(null)).toBeNull();
  });
});

describe('WorkspaceCallLimiter', () => {
  it('counts nothing when off', async () => {
    const { limiter, licenseGuard } = makeLimiter('off');
    const a = await limiter.admit('org1', T0);
    expect(a.allowed).toBe(true);
    expect(licenseGuard.codeRunPlanForOrg).not.toHaveBeenCalled();
    expect(limiter.stateOf('org1')).toBeUndefined();
  });

  it('lets calls without a workspace through', async () => {
    const { limiter } = makeLimiter('on');
    expect((await limiter.admit(undefined, T0)).allowed).toBe(true);
  });

  it('never refuses in dry-run, but counts and logs once per window', async () => {
    const { limiter } = makeLimiter('dry-run');
    const warn = jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 130; i++) {
      const a = await limiter.admit('org1', T0 + i);
      expect(a.allowed).toBe(true);
      a.release();
    }
    expect(limiter.stateOf('org1')?.minute).toBe(130);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('[workspace limits dry-run] org …org1 (trial): more than 120 tool calls in a minute');

    // The next minute reports how many would have been refused.
    await limiter.admit('org1', T0 + 60_000);
    expect(warn.mock.calls[1][0]).toContain('would have refused 10 calls over the per-minute limit');
  });

  it('refuses over the per-minute limit when on, without using quota, and resets next minute', async () => {
    const { limiter } = makeLimiter('on');
    jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 120; i++) (await limiter.admit('org1', T0 + i)).release();
    const refused = await limiter.admit('org1', T0 + 30_000);
    expect(refused.allowed).toBe(false);
    expect(refused.refusal?.retryAfter).toBe(30);
    expect(refused.refusal?.error).toContain('more than 120 tool calls in a minute on the trial plan');
    expect(limiter.stateOf('org1')?.minute).toBe(120);

    expect((await limiter.admit('org1', T0 + 60_000)).allowed).toBe(true);
  });

  it('refuses over the per-hour limit when on', async () => {
    const { limiter } = makeLimiter('on');
    jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
    // 100 calls a minute stays under the minute limit; 10 minutes reach 1,000.
    for (let m = 0; m < 10; m++) {
      for (let i = 0; i < 100; i++) (await limiter.admit('org1', T0 + m * 60_000 + i)).release();
    }
    const refused = await limiter.admit('org1', T0 + 10 * 60_000);
    expect(refused.allowed).toBe(false);
    expect(refused.refusal?.retryAfter).toBe(50 * 60);
    expect((await limiter.admit('org1', T0 + 3_600_000)).allowed).toBe(true);
  });

  it('limits calls running at once and frees a slot on release, once', async () => {
    const { limiter } = makeLimiter('on');
    jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
    const running = [];
    for (let i = 0; i < 10; i++) running.push(await limiter.admit('org1', T0 + i));
    const refused = await limiter.admit('org1', T0 + 20);
    expect(refused.allowed).toBe(false);
    expect(refused.refusal?.error).toContain('more than 10 tool calls running at once');

    running[0].release();
    running[0].release();
    expect(limiter.stateOf('org1')?.inflight).toBe(9);
    expect((await limiter.admit('org1', T0 + 30)).allowed).toBe(true);
  });

  it('keeps workspaces apart', async () => {
    const { limiter } = makeLimiter('on');
    jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 120; i++) (await limiter.admit('org1', T0 + i)).release();
    expect((await limiter.admit('org1', T0 + 200)).allowed).toBe(false);
    expect((await limiter.admit('org2', T0 + 200)).allowed).toBe(true);
  });

  it('does not limit enterprise or workspaces without a licence', async () => {
    for (const plan of ['enterprise', 'community', null]) {
      const { limiter } = makeLimiter('on', plan);
      for (let i = 0; i < 200; i++) expect((await limiter.admit('org1', T0 + i)).allowed).toBe(true);
    }
  });

  it('lets the call through when the plan lookup fails, and asks again next time', async () => {
    const { limiter, licenseGuard } = makeLimiter('on');
    jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
    licenseGuard.codeRunPlanForOrg.mockRejectedValueOnce(new Error('db down'));
    expect((await limiter.admit('org1', T0)).allowed).toBe(true);
    expect((await limiter.admit('org1', T0 + 1)).allowed).toBe(true);
    expect(licenseGuard.codeRunPlanForOrg).toHaveBeenCalledTimes(2);
  });

  it('caches the plan for a minute', async () => {
    const { limiter, licenseGuard } = makeLimiter('dry-run');
    await limiter.admit('org1', T0);
    await limiter.admit('org1', T0 + 59_000);
    expect(licenseGuard.codeRunPlanForOrg).toHaveBeenCalledTimes(1);
    await limiter.admit('org1', T0 + 61_000);
    expect(licenseGuard.codeRunPlanForOrg).toHaveBeenCalledTimes(2);
  });

  it('logs identical calls within 10 s once an hour', () => {
    const { limiter } = makeLimiter('dry-run');
    const log = jest.spyOn((limiter as any).logger, 'log').mockImplementation(() => undefined);
    limiter.noteRepeat('org1', 'deribit_ticker', { instrument: 'BTC' }, T0);
    limiter.noteRepeat('org1', 'deribit_ticker', { instrument: 'BTC' }, T0 + 5_000);
    limiter.noteRepeat('org1', 'deribit_ticker', { instrument: 'ETH' }, T0 + 6_000);
    limiter.noteRepeat('org2', 'deribit_ticker', { instrument: 'BTC' }, T0 + 7_000);
    limiter.noteRepeat('org1', 'deribit_ticker', { instrument: 'BTC' }, T0 + 30_000);
    expect(log).not.toHaveBeenCalled();
    // Large arguments count as calls but are not compared.
    limiter.noteRepeat('org1', 'upload', { file: 'x'.repeat(30_000) }, T0 + 40_000);
    limiter.noteRepeat('org1', 'upload', { file: 'x'.repeat(30_000) }, T0 + 41_000);
    limiter.noteRepeat('org1', 'x', {}, T0 + 3_600_000);
    expect(log).toHaveBeenCalledWith(
      '[workspace limits] repeats in the last hour: 1 of 7 tool calls repeated the same tool and arguments within 10 s (top: deribit_ticker=1)',
    );
  });
});
