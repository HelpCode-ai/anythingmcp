import { EventEmitter } from 'node:events';
import { BackendSupervisor, childSpecs, HEARTBEAT, SupervisorOptions } from './backend-supervisor';

class FakeChild extends EventEmitter {
  pid = 1;
  kill = jest.fn();
}

function setup(names: string[], options: SupervisorOptions = {}) {
  const started: Array<{ name: string; child: FakeChild }> = [];
  const exit = jest.fn();
  const supervisor = new BackendSupervisor(
    names.map((name) => ({ name, args: [], env: {} })),
    {
      spawn: (spec) => {
        const child = new FakeChild();
        started.push({ name: spec.name, child });
        return child as never;
      },
      exit,
      log: () => undefined,
      ...options,
    },
  );
  supervisor.start();
  const last = (name: string) => started.filter((s) => s.name === name).at(-1)!.child;
  const starts = (name: string) => started.filter((s) => s.name === name).length;
  return { supervisor, exit, last, starts };
}

describe('childSpecs', () => {
  it('one web process on PORT and a worker on each port after it', () => {
    const specs = childSpecs({ BACKEND_MCP_WORKERS: '2', PORT: '4000', BACKEND_NODE_FLAGS: '--a  --b' }, 'main.js');
    expect(specs.map((s) => [s.name, s.env.PORT, s.env.AMCP_PROCESS_ROLE, s.env.METRICS_PORT])).toEqual([
      ['web', '4000', 'web', '9464'],
      ['mcp-1', '4001', 'mcp', '9465'],
      ['mcp-2', '4002', 'mcp', '9466'],
    ]);
    expect(specs[1].args).toEqual(['--max-old-space-size=1536', '--a', '--b', 'main.js']);
  });

  it('heap, pool and memory limit are per process; a wrong value falls back', () => {
    const [web, worker] = childSpecs(
      {
        BACKEND_MCP_WORKERS: '1',
        WEB_MAX_OLD_SPACE_MB: 'lots',
        MCP_WORKER_MAX_OLD_SPACE_MB: '1000',
        MCP_WORKER_DATABASE_POOL_MAX: '5',
        DATABASE_POOL_MAX: '30',
      },
      'main.js',
    );
    expect(web.args[0]).toBe('--max-old-space-size=2048');
    expect(web.env.DATABASE_POOL_MAX).toBe('12');
    expect(worker.env).toMatchObject({ DATABASE_POOL_MAX: '5', PROCESS_RSS_LIMIT_MB: '1762' });
  });
});

describe('BackendSupervisor', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('starts a process again when it ends, and leaves the others alone', () => {
    const { last, starts, exit } = setup(['web', 'mcp-1']);
    last('mcp-1').emit('message', HEARTBEAT);
    last('mcp-1').emit('exit', null, 'SIGABRT');
    jest.advanceTimersByTime(1_000);
    expect(starts('mcp-1')).toBe(2);
    expect(starts('web')).toBe(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it('waits longer after each quick end, and forgets that after a stable minute', () => {
    const { last, starts } = setup(['mcp-1']);
    const crash = () => {
      last('mcp-1').emit('message', HEARTBEAT);
      last('mcp-1').emit('exit', 1, null);
    };
    crash();
    jest.advanceTimersByTime(1_000);
    crash();
    jest.advanceTimersByTime(1_999);
    expect(starts('mcp-1')).toBe(2);
    jest.advanceTimersByTime(1);
    expect(starts('mcp-1')).toBe(3);
    last('mcp-1').emit('message', HEARTBEAT);
    for (let i = 0; i < 14; i++) {
      jest.advanceTimersByTime(5_000);
      last('mcp-1').emit('message', HEARTBEAT);
    }
    crash();
    jest.advanceTimersByTime(1_000);
    expect(starts('mcp-1')).toBe(4);
  });

  it('a process that cannot start three times in a row ends the container with an error', () => {
    const { last, starts, exit } = setup(['web', 'mcp-1']);
    for (const wait of [1_000, 2_000, 0]) {
      last('mcp-1').emit('exit', 1, null);
      jest.advanceTimersByTime(wait);
    }
    expect(starts('mcp-1')).toBe(3);
    expect(last('web').kill).toHaveBeenCalledWith('SIGTERM');
    last('web').emit('exit', 0, null);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('ends a process that served and then fell silent; one still starting gets its time', () => {
    const { last } = setup(['web', 'mcp-1'], { hangMs: 60_000 });
    last('web').emit('message', HEARTBEAT);
    jest.advanceTimersByTime(60_000);
    expect(last('web').kill).not.toHaveBeenCalled();
    jest.advanceTimersByTime(5_000);
    expect(last('web').kill).toHaveBeenCalledWith('SIGKILL');
    expect(last('mcp-1').kill).not.toHaveBeenCalled();
  });

  it('SIGTERM reaches every process; it exits when they are gone', () => {
    const { supervisor, last, starts, exit } = setup(['web', 'mcp-1']);
    supervisor.stop();
    expect(last('web').kill).toHaveBeenCalledWith('SIGTERM');
    last('web').emit('exit', 0, null);
    expect(exit).not.toHaveBeenCalled();
    last('mcp-1').emit('exit', 0, null);
    expect(exit).toHaveBeenCalledWith(0);
    jest.advanceTimersByTime(60_000);
    expect([starts('web'), starts('mcp-1')]).toEqual([1, 1]);
  });

  it('does not wait forever for a process that ignores SIGTERM', () => {
    const { supervisor, last, exit } = setup(['mcp-1'], { stopMs: 25_000 });
    supervisor.stop();
    jest.advanceTimersByTime(25_000);
    expect(last('mcp-1').kill).toHaveBeenLastCalledWith('SIGKILL');
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('a process waiting for its restart is not started after SIGTERM', () => {
    const { supervisor, last, starts, exit } = setup(['mcp-1']);
    last('mcp-1').emit('message', HEARTBEAT);
    last('mcp-1').emit('exit', 1, null);
    supervisor.stop();
    jest.advanceTimersByTime(60_000);
    expect(starts('mcp-1')).toBe(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
