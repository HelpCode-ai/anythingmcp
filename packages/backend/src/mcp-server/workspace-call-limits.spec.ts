import { Logger } from '@nestjs/common';
import { ProcessBus } from '../common/process-bus';
import { processGauges } from '../common/process-vitals';
import {
  QUEUE_FACTOR,
  QUEUE_WAIT_MS,
  SHARE_EXPIRY_MS,
  SHARE_INTERVAL_MS,
  WorkspaceAdmission,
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
    // A call that may not wait (made from inside a code run) is refused at once.
    const refused = await limiter.admit('org1', T0 + 20, { wait: false });
    expect(refused.allowed).toBe(false);
    expect(refused.refusal?.retryAfter).toBe(2);
    expect(refused.refusal?.error).toContain('more than 10 tool calls running at once');
    expect(refused.refusal?.error).toContain('Run fewer tool calls at the same time.');

    running[0].release();
    running[0].release();
    expect(limiter.stateOf('org1')?.inflight).toBe(9);
    expect((await limiter.admit('org1', T0 + 30)).allowed).toBe(true);
  });

  describe('waiting for a free slot (on)', () => {
    // Lets the awaits inside admit() run; fake timers do not touch promises.
    const settle = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    const fill = async (limiter: WorkspaceCallLimiter, n = 10) => {
      const running: WorkspaceAdmission[] = [];
      for (let i = 0; i < n; i++) running.push(await limiter.admit('org1', T0 + i));
      return running;
    };
    // Starts a call that has to wait; `result` is set once it is answered.
    const start = (limiter: WorkspaceCallLimiter, now = T0 + 100) => {
      const call: { result?: WorkspaceAdmission } = {};
      void limiter.admit('org1', now).then((r) => (call.result = r));
      return call;
    };

    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(T0);
      processGauges.reset();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('makes a call over the limit wait and runs it when a call ends', async () => {
      const { limiter } = makeLimiter('on');
      const warn = jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
      const running = await fill(limiter);
      const call = start(limiter);
      await settle();
      expect(call.result).toBeUndefined();
      expect(limiter.stateOf('org1')?.queue).toHaveLength(1);
      expect(processGauges.get('toolCallsWaiting')).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toBe(
        '[workspace limits] org …org1 (trial): more than 10 tool calls running at once, further calls wait for a free slot',
      );

      jest.advanceTimersByTime(4_000);
      running[3].release();
      await settle();
      expect(call.result?.allowed).toBe(true);
      // The slot was handed over, not freed: still 10 running, 11 counted.
      expect(limiter.stateOf('org1')).toMatchObject({ inflight: 10, minute: 11, hour: 11, overConcurrent: 0 });
      expect(limiter.stateOf('org1')?.queue).toHaveLength(0);
      expect(processGauges.get('toolCallsWaiting')).toBe(0);

      call.result?.release();
      call.result?.release();
      expect(limiter.stateOf('org1')?.inflight).toBe(9);

      // The next minute reports the wait.
      await limiter.admit('org1', T0 + 60_000);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1][0]).toBe(
        '[workspace limits] org …org1 (trial): 1 calls waited for a free slot in the minute that just ended (longest 4.0 s)',
      );
    });

    it('serves waiting calls in the order they arrived', async () => {
      const { limiter } = makeLimiter('on');
      jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
      const running = await fill(limiter);
      const first = start(limiter, T0 + 100);
      await settle();
      const second = start(limiter, T0 + 101);
      await settle();

      running[0].release();
      await settle();
      expect(first.result?.allowed).toBe(true);
      expect(second.result).toBeUndefined();

      running[1].release();
      await settle();
      expect(second.result?.allowed).toBe(true);
      expect(limiter.stateOf('org1')?.inflight).toBe(10);
    });

    it('refuses a call that found no slot within the time limit', async () => {
      const { limiter } = makeLimiter('on');
      jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
      const running = await fill(limiter);
      const call = start(limiter);
      await settle();

      jest.advanceTimersByTime(QUEUE_WAIT_MS - 1);
      await settle();
      expect(call.result).toBeUndefined();
      jest.advanceTimersByTime(1);
      await settle();
      expect(call.result?.allowed).toBe(false);
      expect(call.result?.refusal?.retryAfter).toBe(10);
      expect(call.result?.refusal?.error).toContain('more than 10 tool calls running at once on the trial plan');
      expect(limiter.stateOf('org1')).toMatchObject({ inflight: 10, minute: 10, overConcurrent: 1 });
      expect(limiter.stateOf('org1')?.queue).toHaveLength(0);
      expect(processGauges.get('toolCallsWaiting')).toBe(0);

      // It left the line: the next call to end frees its slot.
      running[0].release();
      expect(limiter.stateOf('org1')?.inflight).toBe(9);
    });

    it('refuses at once when the line is full', async () => {
      const { limiter } = makeLimiter('on');
      jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
      await fill(limiter);
      const waiting = [];
      for (let i = 0; i < 10 * QUEUE_FACTOR; i++) {
        waiting.push(start(limiter));
        await settle();
      }
      expect(limiter.stateOf('org1')?.queue).toHaveLength(30);

      const refused = await limiter.admit('org1', T0 + 200);
      expect(refused.allowed).toBe(false);
      expect(refused.refusal?.retryAfter).toBe(10);
      expect(limiter.stateOf('org1')?.queue).toHaveLength(30);
      expect(waiting.every((w) => w.result === undefined)).toBe(true);
    });

    it('refuses a call over the minute budget without making it wait', async () => {
      const { limiter } = makeLimiter('on');
      jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
      // 110 calls that ended and 10 still running: the budget of 120 is used
      // up while every slot is taken.
      for (let i = 0; i < 110; i++) (await limiter.admit('org1', T0 + i)).release();
      const running = await fill(limiter, 10);
      expect(limiter.stateOf('org1')).toMatchObject({ inflight: 10, minute: 120 });
      const overMinute = await limiter.admit('org1', T0 + 500);
      expect(overMinute.allowed).toBe(false);
      expect(overMinute.refusal?.error).toContain('more than 120 tool calls in a minute');
      expect(limiter.stateOf('org1')?.queue).toHaveLength(0);
      running.forEach((r) => r.release());
      expect(limiter.stateOf('org1')?.inflight).toBe(0);
    });

    it('re-checks the budgets when the slot arrives', async () => {
      const { limiter } = makeLimiter('on');
      jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
      for (let i = 0; i < 108; i++) (await limiter.admit('org1', T0 + i)).release();
      const running = await fill(limiter, 10);
      // 118 counted, 10 running: three calls wait, only two fit in the minute.
      const a = start(limiter);
      await settle();
      const b = start(limiter);
      await settle();
      const c = start(limiter);
      await settle();
      running[0].release();
      running[1].release();
      running[2].release();
      await settle();
      expect(a.result?.allowed).toBe(true);
      expect(b.result?.allowed).toBe(true);
      expect(c.result?.allowed).toBe(false);
      expect(c.result?.refusal?.error).toContain('more than 120 tool calls in a minute');
      // The refused call gave its slot back.
      expect(limiter.stateOf('org1')).toMatchObject({ inflight: 9, minute: 120, overMinute: 1 });
    });

    it('counts a wait that crossed into the next minute in that minute', async () => {
      const { limiter } = makeLimiter('on');
      jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
      const running = await fill(limiter);
      const call = start(limiter, T0 + 50_000);
      await settle();
      jest.advanceTimersByTime(15_000);
      running[0].release();
      await settle();
      expect(call.result?.allowed).toBe(true);
      expect(limiter.stateOf('org1')).toMatchObject({
        minuteStart: T0 + 60_000, minute: 1, hour: 11, inflight: 10, waited: 1, waitedMaxMs: 15_000,
      });
    });

    it('never makes a call wait in dry-run', async () => {
      const { limiter } = makeLimiter('dry-run');
      const warn = jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
      await fill(limiter);
      for (let i = 0; i < 5; i++) expect((await limiter.admit('org1', T0 + 100 + i)).allowed).toBe(true);
      expect(limiter.stateOf('org1')).toMatchObject({ inflight: 15, overConcurrent: 5 });
      expect(limiter.stateOf('org1')?.queue).toHaveLength(0);
      await limiter.admit('org1', T0 + 60_000);
      expect(warn.mock.calls[1][0]).toContain(
        'would have made wait or refused 5 calls over the concurrency limit in the minute that just ended',
      );
    });
  });

  it('reports refusals when the minute ends, also if the workspace makes no further call', async () => {
    const { limiter } = makeLimiter('on');
    const warn = jest.spyOn((limiter as any).logger, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 120; i++) (await limiter.admit('org1', T0 + i)).release();
    expect((await limiter.admit('org1', T0 + 500)).allowed).toBe(false);
    expect((await limiter.admit('org1', T0 + 501)).allowed).toBe(false);

    limiter.flushWindows(T0 + 59_000);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('in the minute that just ended'))).toBe(false);

    limiter.flushWindows(T0 + 60_000);
    expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringContaining('refused 2 calls over the per-minute limit in the minute that just ended'),
    );
    // Reported once: the next call in the new minute logs nothing more about it.
    const before = warn.mock.calls.length;
    (await limiter.admit('org1', T0 + 61_000)).release();
    expect(warn.mock.calls.length).toBe(before);
    limiter.onModuleDestroy();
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

describe('several processes share one budget', () => {
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  /** Limiters of separate processes, joined by one Redis channel. */
  function processes(n: number, mode = 'on', plan = 'trial') {
    process.env.MCP_WORKSPACE_LIMITS = mode;
    const buses = Array.from({ length: n }, () => new ProcessBus());
    const publish = jest.fn(async (_channel: string, raw: string) => {
      for (const bus of buses) bus.receive(raw);
    });
    const limiters = buses.map((bus) => {
      bus.connect({ publish });
      return new WorkspaceCallLimiter(
        { codeRunPlanForOrg: jest.fn(async () => plan) } as any,
        { isCloud: () => true } as any,
        bus,
      );
    });
    return { limiters, publish };
  }

  let limiters: WorkspaceCallLimiter[] = [];

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    for (const limiter of limiters) limiter.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.MCP_WORKSPACE_LIMITS;
  });

  it('counts the minute and hour budgets over all processes', async () => {
    ({ limiters } = processes(2));
    const [a, b] = limiters;
    for (let i = 0; i < 70; i++) (await a.admit('org1', Date.now())).release();
    for (let i = 0; i < 49; i++) (await b.admit('org1', Date.now())).release();
    await jest.advanceTimersByTimeAsync(SHARE_INTERVAL_MS);

    (await b.admit('org1', Date.now())).release();
    const refused = await b.admit('org1', Date.now());
    expect(refused.allowed).toBe(false);
    expect(refused.refusal?.error).toContain('120 tool calls in a minute');
    expect((await b.admit('org2', Date.now())).allowed).toBe(true);
    // The next minute starts empty in both.
    jest.setSystemTime(T0 + 60_000);
    expect((await b.admit('org1', Date.now())).allowed).toBe(true);
  });

  it('counts calls running in the other processes, and runs a waiting call when one ends there', async () => {
    ({ limiters } = processes(2));
    const [a, b] = limiters;
    const running: WorkspaceAdmission[] = [];
    for (let i = 0; i < 9; i++) running.push(await a.admit('org1', Date.now()));
    await b.admit('org1', Date.now());
    await jest.advanceTimersByTimeAsync(SHARE_INTERVAL_MS);

    let result: WorkspaceAdmission | undefined;
    void b.admit('org1', Date.now()).then((r) => (result = r));
    await settle();
    expect(result).toBeUndefined();

    running[0].release();
    await jest.advanceTimersByTimeAsync(SHARE_INTERVAL_MS);
    expect(result?.allowed).toBe(true);
    expect(b.stateOf('org1')?.inflight).toBe(2);
  });

  it('keeps a long call counted, and gives its slot back when its process stops reporting', async () => {
    ({ limiters } = processes(2));
    const [a, b] = limiters;
    for (let i = 0; i < 10; i++) await a.admit('org1', Date.now());
    await b.admit('org1', Date.now());
    // Long after the calls began: still reported, still counted.
    await jest.advanceTimersByTimeAsync(20_000);
    expect((await b.admit('org1', Date.now(), { wait: false })).allowed).toBe(false);

    a.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(SHARE_EXPIRY_MS + 2 * SHARE_INTERVAL_MS);
    expect((await b.admit('org1', Date.now(), { wait: false })).allowed).toBe(true);
  });

  it('always lets one call run in a process, so its calls do not starve', async () => {
    ({ limiters } = processes(2));
    const [a, b] = limiters;
    for (let i = 0; i < 10; i++) await a.admit('org1', Date.now());
    await jest.advanceTimersByTimeAsync(SHARE_INTERVAL_MS);

    const first = await b.admit('org1', Date.now(), { wait: false });
    expect(first.allowed).toBe(true);
    expect((await b.admit('org1', Date.now(), { wait: false })).allowed).toBe(false);
    first.release();
    expect((await b.admit('org1', Date.now(), { wait: false })).allowed).toBe(true);
  });

  it('does not hand a freed slot on while the workspace is over its limit', async () => {
    ({ limiters } = processes(2));
    const [a, b] = limiters;
    // Both fill up within the same second, before either hears of the other.
    const running: WorkspaceAdmission[] = [];
    for (let i = 0; i < 10; i++) running.push(await a.admit('org1', Date.now()));
    for (let i = 0; i < 10; i++) await b.admit('org1', Date.now());
    await jest.advanceTimersByTimeAsync(SHARE_INTERVAL_MS);
    let result: WorkspaceAdmission | undefined;
    void a.admit('org1', Date.now()).then((r) => (result = r));
    await settle();

    running[0].release();
    await settle();
    expect(result).toBeUndefined();
    expect(a.stateOf('org1')?.inflight).toBe(9);
  });

  it('sends nothing while nothing happens', async () => {
    let publish!: jest.Mock;
    ({ limiters, publish } = processes(2));
    (await limiters[0].admit('org1', Date.now())).release();
    await jest.advanceTimersByTimeAsync(5 * SHARE_INTERVAL_MS);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('works alone, with the whole budget, when Redis is away', async () => {
    let publish!: jest.Mock;
    ({ limiters, publish } = processes(2));
    publish.mockRejectedValue(new Error('redis down'));
    for (let i = 0; i < 10; i++) await limiters[0].admit('org1', Date.now());
    await jest.advanceTimersByTimeAsync(3 * SHARE_INTERVAL_MS);
    for (let i = 0; i < 10; i++) {
      expect((await limiters[1].admit('org1', Date.now(), { wait: false })).allowed).toBe(true);
    }
    expect(Logger.prototype.warn).not.toHaveBeenCalledWith(expect.stringContaining('Could not tell'));
  });
});
