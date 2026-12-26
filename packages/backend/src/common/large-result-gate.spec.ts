import {
  claimLargeResultSlot,
  DEFAULT_LARGE_RESULT_BYTES,
  largeResultBytes,
  releaseLargeResultSlot,
  withLargeResultLease,
} from './large-result-gate';
import { processGauges } from './process-vitals';

const LARGE = Buffer.alloc(DEFAULT_LARGE_RESULT_BYTES);
const turns = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** A tool call that claims with `body`, then works until `finish()`. */
function call(body: unknown, maxWaitMs?: number) {
  const work = deferred();
  const state = { started: false, finish: work.resolve, done: Promise.resolve() };
  state.done = withLargeResultLease(async () => {
    await claimLargeResultSlot(body, maxWaitMs);
    state.started = true;
    await work.promise;
  });
  return state;
}

describe('large result gate', () => {
  const saved = process.env.TOOL_LARGE_RESULT_BYTES;
  beforeEach(() => delete process.env.TOOL_LARGE_RESULT_BYTES);
  afterEach(async () => {
    if (saved === undefined) delete process.env.TOOL_LARGE_RESULT_BYTES;
    else process.env.TOOL_LARGE_RESULT_BYTES = saved;
    await turns();
    expect(processGauges.get('largeResultsWaiting')).toBe(0);
  });

  it('processes large results one at a time, first come first served', async () => {
    const calls = [call(LARGE), call(LARGE), call(LARGE)];
    await turns();
    expect(calls.map((c) => c.started)).toEqual([true, false, false]);
    expect(processGauges.get('largeResultsWaiting')).toBe(2);

    calls[0].finish();
    await calls[0].done;
    await turns();
    expect(calls.map((c) => c.started)).toEqual([true, true, false]);

    calls[1].finish();
    await calls[1].done;
    await turns();
    expect(calls[2].started).toBe(true);
    calls[2].finish();
    await calls[2].done;
  });

  it('counts claims, waits and the claims that got no slot', async () => {
    const names = ['largeResults', 'largeResultsWaited', 'largeResultsNoSlot'] as const;
    const before = names.map((n) => processGauges.get(n));
    const waitedBefore = processGauges.get('largeResultsWaitMs');
    const first = call(LARGE);
    const second = call(LARGE, 20);
    const small = call(LARGE.subarray(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(names.map((n, i) => processGauges.get(n) - before[i])).toEqual([2, 1, 1]);
    expect(processGauges.get('largeResultsWaitMs') - waitedBefore).toBeGreaterThanOrEqual(15);
    for (const c of [first, second, small]) c.finish();
    await Promise.all([first.done, second.done, small.done]);
  });

  it('never holds a small result', async () => {
    const large = call(LARGE);
    const small = call(LARGE.subarray(1));
    await turns();
    expect(small.started).toBe(true);
    large.finish();
    small.finish();
    await Promise.all([large.done, small.done]);
  });

  it('gives the slot back when the call fails', async () => {
    await expect(
      withLargeResultLease(async () => {
        await claimLargeResultSlot(LARGE);
        throw new Error('mapping failed');
      }),
    ).rejects.toThrow('mapping failed');
    const next = call(LARGE);
    await turns();
    expect(next.started).toBe(true);
    next.finish();
    await next.done;
  });

  it('goes on without the slot after the wait limit, and leaves the line', async () => {
    const first = call(LARGE);
    const second = call(LARGE, 20);
    const third = call(LARGE);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect([second.started, third.started]).toEqual([true, false]);

    // The timed-out call holds nothing, so its end does not let the third in.
    second.finish();
    await second.done;
    await turns();
    expect(third.started).toBe(false);

    first.finish();
    await first.done;
    await turns();
    expect(third.started).toBe(true);
    third.finish();
    await third.done;
  });

  it('gives the slot back while the call makes another request', async () => {
    const work = deferred();
    const paging = withLargeResultLease(async () => {
      await claimLargeResultSlot(LARGE);
      releaseLargeResultSlot();
      await work.promise;
      await claimLargeResultSlot(LARGE);
    });
    const other = call(LARGE);
    await turns();
    expect(other.started).toBe(true);
    work.resolve();
    other.finish();
    await Promise.all([paging, other.done]);
  });

  it('parallel requests of one call share one claim', async () => {
    await withLargeResultLease(async () => {
      await Promise.all([claimLargeResultSlot(LARGE), claimLargeResultSlot(LARGE)]);
      await claimLargeResultSlot(LARGE);
    });
  });

  it('passes the slot on when the waiting call has already ended', async () => {
    const first = call(LARGE);
    await turns();
    let abandoned: Promise<void> | undefined;
    await withLargeResultLease(async () => {
      abandoned = claimLargeResultSlot(LARGE);
    });
    const next = call(LARGE);
    first.finish();
    await first.done;
    await abandoned;
    await turns();
    expect(next.started).toBe(true);
    next.finish();
    await next.done;
  });

  it('does nothing outside a tool call, or in work a call left behind', async () => {
    const holder = call(LARGE);
    await claimLargeResultSlot(LARGE);
    let left: (() => Promise<void>) | undefined;
    await withLargeResultLease(async () => {
      const go = deferred();
      const background = go.promise.then(() => claimLargeResultSlot(LARGE));
      left = () => (go.resolve(), background);
    });
    await left?.();
    holder.finish();
    await holder.done;
  });

  it('is off with 0', async () => {
    process.env.TOOL_LARGE_RESULT_BYTES = '0';
    const calls = [call(LARGE), call(LARGE)];
    await turns();
    expect(calls.every((c) => c.started)).toBe(true);
    calls.forEach((c) => c.finish());
    await Promise.all(calls.map((c) => c.done));
  });

  it.each([
    [undefined, DEFAULT_LARGE_RESULT_BYTES],
    ['', DEFAULT_LARGE_RESULT_BYTES],
    ['1MB', DEFAULT_LARGE_RESULT_BYTES],
    ['0', 0],
    ['500000', 500_000],
  ])('reads TOOL_LARGE_RESULT_BYTES=%s as %d', (value, expected) => {
    expect(largeResultBytes({ TOOL_LARGE_RESULT_BYTES: value })).toBe(expected);
  });
});
