import { ChildProcess, spawn } from 'node:child_process';

/**
 * Runs the backend as several processes in one container.
 *
 * One Node process has one event loop, so one long garbage collection or one
 * burst of large answers stops everybody it serves. On AnythingMCP Cloud that
 * was every workspace (2026-12-25, 13:26 and 17:00 UTC). With this, MCP
 * traffic is spread over N worker processes and the dashboard, API and OAuth
 * have a process of their own: a stall reaches its own share of the clients
 * and nobody else.
 *
 *   web     PORT (4000)          everything but /mcp, start-up jobs, sweeps
 *   mcp-1…N PORT+1 … PORT+N      /mcp and /mcp/*
 *
 * The proxy in front decides which worker a client talks to (by its
 * Authorization header, deploy/cloud/Caddyfile), so the supervisor carries no
 * traffic and cannot become the next bottleneck.
 *
 * It starts the processes, starts one again when it ends, ends one that has
 * stopped responding, and passes SIGTERM on. On when BACKEND_MCP_WORKERS is
 * above 0 (start.sh); a self-hosted server runs one process as before.
 */

export interface ChildSpec {
  name: string;
  args: string[];
  env: Record<string, string>;
}

const number = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return value !== undefined && value.trim() !== '' && Number.isInteger(n) && n >= 0 ? n : fallback;
};

export function childSpecs(env: NodeJS.ProcessEnv, script: string): ChildSpec[] {
  const workers = number(env.BACKEND_MCP_WORKERS, 0);
  const port = number(env.PORT, 4000);
  const metricsPort = number(env.METRICS_PORT, 9464);
  const flags = (env.BACKEND_NODE_FLAGS ?? '').split(/\s+/).filter(Boolean);
  const child = (name: string, offset: number, heapMb: number, own: Record<string, string>): ChildSpec => ({
    name,
    args: [`--max-old-space-size=${heapMb}`, ...flags, script],
    env: {
      AMCP_PROCESS_NAME: name,
      PORT: String(port + offset),
      METRICS_PORT: String(metricsPort + offset),
      // Native buffers and the young generation come on top of the heap.
      PROCESS_RSS_LIMIT_MB: String(Math.round(heapMb * 1.25) + 512),
      ...own,
    },
  });
  return [
    child('web', 0, number(env.WEB_MAX_OLD_SPACE_MB, 2048), {
      AMCP_PROCESS_ROLE: 'web',
      DATABASE_POOL_MAX: String(number(env.WEB_DATABASE_POOL_MAX, 12)),
    }),
    ...Array.from({ length: workers }, (_, i) =>
      child(`mcp-${i + 1}`, i + 1, number(env.MCP_WORKER_MAX_OLD_SPACE_MB, 1536), {
        AMCP_PROCESS_ROLE: 'mcp',
        DATABASE_POOL_MAX: String(number(env.MCP_WORKER_DATABASE_POOL_MAX, 8)),
        // Per process; the workers together do more than the one process did.
        KG_OBSERVE_MAX_CONCURRENT: '1',
      }),
    ),
  ];
}

/** What a child tells the supervisor: once when it serves, then every few seconds. */
export const HEARTBEAT = 'amcp:alive';
export const HEARTBEAT_INTERVAL_MS = 5_000;

export interface SupervisorOptions {
  spawn?: (spec: ChildSpec) => ChildProcess;
  exit?: (code: number) => void;
  log?: (message: string) => void;
  now?: () => number;
  /** A child that served before and is silent for this long is ended; 0 = never. */
  hangMs?: number;
  /** How long children get after SIGTERM. Below `docker stop -t 30`. */
  stopMs?: number;
  /** Failed starts in a row, without ever serving, before giving up. */
  maxFailedStarts?: number;
}

interface Running {
  spec: ChildSpec;
  child?: ChildProcess;
  startedAt: number;
  /** 0 until the first heartbeat. */
  aliveAt: number;
  failedStarts: number;
  restarts: number;
  retry?: NodeJS.Timeout;
}

const STABLE_MS = 60_000;
const MAX_RESTART_DELAY_MS = 30_000;

export class BackendSupervisor {
  private readonly children: Running[];
  private readonly options: Required<SupervisorOptions>;
  private stopping = false;
  private exitCode = 0;
  private exited = false;
  private watch?: NodeJS.Timeout;

  constructor(specs: ChildSpec[], options: SupervisorOptions = {}) {
    this.options = {
      spawn: (spec) =>
        spawn(process.execPath, spec.args, {
          env: { ...process.env, ...spec.env },
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        }),
      exit: (code) => process.exit(code),
      log: (message) => console.log(`==> [supervisor] ${message}`),
      now: () => Date.now(),
      hangMs: 60_000,
      stopMs: 25_000,
      maxFailedStarts: 3,
      ...options,
    };
    this.children = specs.map((spec) => ({ spec, startedAt: 0, aliveAt: 0, failedStarts: 0, restarts: 0 }));
  }

  start(): void {
    this.options.log(`starting ${this.children.map((c) => c.spec.name).join(', ')}`);
    for (const running of this.children) this.launch(running);
    this.watch = setInterval(() => this.checkHeartbeats(), HEARTBEAT_INTERVAL_MS);
  }

  private launch(running: Running): void {
    running.retry = undefined;
    running.startedAt = this.options.now();
    running.aliveAt = 0;
    const child = this.options.spawn(running.spec);
    running.child = child;
    child.on('message', (message) => {
      if (message !== HEARTBEAT) return;
      if (running.aliveAt === 0) {
        running.failedStarts = 0;
        this.options.log(`${running.spec.name} serves (pid ${child.pid})`);
      }
      running.aliveAt = this.options.now();
    });
    let ended = false;
    const onEnd = (reason: string) => {
      if (ended) return;
      ended = true;
      running.child = undefined;
      this.onEnded(running, reason);
    };
    child.on('error', (err) => onEnd(`could not run: ${err.message}`));
    child.on('exit', (code, signal) => onEnd(signal ? `signal ${signal}` : `code ${code}`));
  }

  private onEnded(running: Running, reason: string): void {
    if (this.stopping) {
      this.finishIfDone();
      return;
    }
    const { name } = running.spec;
    if (running.aliveAt === 0) {
      running.failedStarts += 1;
      if (running.failedStarts >= this.options.maxFailedStarts) {
        // It cannot start at all (configuration, database): end the container,
        // so Docker and a release in progress see it.
        this.options.log(`${name} ended before serving ${running.failedStarts} times (${reason}); giving up`);
        this.stop(1);
        return;
      }
    }
    if (this.options.now() - running.startedAt > STABLE_MS) running.restarts = 0;
    const delay = Math.min(1_000 * 2 ** running.restarts, MAX_RESTART_DELAY_MS);
    running.restarts += 1;
    this.options.log(`${name} ended (${reason}); starting it again in ${delay} ms`);
    running.retry = setTimeout(() => this.launch(running), delay);
  }

  checkHeartbeats(): void {
    if (this.stopping || this.options.hangMs === 0) return;
    const now = this.options.now();
    for (const running of this.children) {
      if (!running.child || running.aliveAt === 0 || now - running.aliveAt <= this.options.hangMs) continue;
      this.options.log(
        `${running.spec.name} has not responded for ${Math.round((now - running.aliveAt) / 1000)} s; ending it`,
      );
      running.aliveAt = now; // one signal, not one per check
      running.child.kill('SIGKILL');
    }
  }

  /** SIGTERM to every child; exits when they are gone, or after `stopMs`. */
  stop(code = 0): void {
    if (this.stopping) return;
    this.stopping = true;
    this.exitCode = code;
    if (this.watch) clearInterval(this.watch);
    for (const running of this.children) {
      if (running.retry) clearTimeout(running.retry);
      running.child?.kill('SIGTERM');
    }
    setTimeout(() => {
      for (const running of this.children) running.child?.kill('SIGKILL');
      this.finish();
    }, this.options.stopMs).unref();
    this.finishIfDone();
  }

  private finishIfDone(): void {
    if (this.children.every((c) => !c.child)) this.finish();
  }

  private finish(): void {
    if (this.exited) return;
    this.exited = true;
    this.options.exit(this.exitCode);
  }
}

/** In a child: report that it serves. Does nothing without a supervisor. */
export function reportAlive(): void {
  if (!process.send) return;
  const send = () => {
    if (process.connected) process.send!(HEARTBEAT, undefined, undefined, () => undefined);
  };
  send();
  setInterval(send, HEARTBEAT_INTERVAL_MS).unref();
  // The supervisor is gone: do not live on without one.
  process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));
}
