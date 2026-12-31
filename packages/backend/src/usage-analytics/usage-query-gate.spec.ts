import { UsageAnalyticsUnavailableError } from './usage-period';
import { UsageQueryGate } from './usage-query-gate';

/** Work that ends when told to, and what is running at the moment. */
function jobs(gate: UsageQueryGate) {
  const running: string[] = [];
  let most = 0;
  const finish = new Map<string, () => void>();
  const start = (id: string, key: string) =>
    gate.run(key, async () => {
      running.push(id);
      most = Math.max(most, running.length);
      await new Promise<void>((r) => finish.set(id, r));
      running.splice(running.indexOf(id), 1);
      return id;
    });
  const end = async (id: string) => { finish.get(id)!(); await tick(); };
  return { running, start, end, most: () => most };
}
const tick = () => new Promise((r) => setImmediate(r));

describe('UsageQueryGate', () => {
  it('runs one query per workspace and two in all', async () => {
    const j = jobs(new UsageQueryGate());
    const all = [j.start('a1', 'a'), j.start('a2', 'a'), j.start('b1', 'b'), j.start('c1', 'c')];
    await tick();
    expect(j.running).toEqual(['a1', 'b1']);
    // a2 is first in the queue, but its workspace is busy: c1 does not wait for it.
    await j.end('b1');
    expect(j.running).toEqual(['a1', 'c1']);
    await j.end('a1');
    expect(j.running).toEqual(['c1', 'a2']);
    await j.end('c1');
    await j.end('a2');
    expect(await Promise.all(all)).toEqual(['a1', 'a2', 'b1', 'c1']);
    expect(j.most()).toBe(2);
  });

  it('gives the place back after a failure', async () => {
    const gate = new UsageQueryGate();
    await expect(gate.run('a', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await gate.run('a', async () => 1)).toBe(1);
  });

  it('refuses what waits too long, and then goes on', async () => {
    const gate = new UsageQueryGate(20);
    const j = jobs(gate);
    const first = j.start('a1', 'a');
    await expect(j.start('a2', 'a')).rejects.toThrow(UsageAnalyticsUnavailableError);
    await j.end('a1');
    expect(await first).toBe('a1');
    expect(await gate.run('a', async () => 'next')).toBe('next');
  });

  it('refuses a workspace with too many waiting, not the others', async () => {
    // The usual wait, far longer than this test: nobody is refused for waiting.
    const j = jobs(new UsageQueryGate());
    const waiting = Array.from({ length: 22 }, (_, i) => j.start(`a${i}`, 'a').catch((e: Error) => e.name));
    expect(await waiting[21]).toBe('UsageAnalyticsUnavailableError');
    const other = j.start('b', 'b');
    await tick();
    expect(j.running).toEqual(['a0', 'b']);
    await j.end('b');
    expect(await other).toBe('b');
    for (let i = 0; i <= 20; i++) await j.end(`a${i}`);
    expect(await Promise.all(waiting.slice(0, 21))).toEqual(Array.from({ length: 21 }, (_, i) => `a${i}`));
  });
});
