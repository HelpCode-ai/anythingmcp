import { UsageAnalyticsUnavailableError } from './usage-period';

/** Usage queries of one workspace running at the same time. */
const PER_WORKSPACE = 1;
/** Usage queries of all workspaces together in this process: a small part of its database connections (20 by default). */
const PER_PROCESS = 2;
/** A query waits this long for its turn, then the report is refused. */
export const USAGE_QUEUE_WAIT_MS = 10_000;
const QUEUE_PER_WORKSPACE = 20;

interface Waiting {
  key: string;
  start: () => void;
}

/**
 * Keeps usage reports from taking the database connections other work needs.
 * One gate per server process; between processes the engine takes a lock per
 * workspace in PostgreSQL.
 */
export class UsageQueryGate {
  private readonly running = new Map<string, number>();
  private total = 0;
  private readonly queue: Waiting[] = [];

  constructor(private readonly waitMs = USAGE_QUEUE_WAIT_MS) {}

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    await this.enter(key);
    try {
      return await work();
    } finally {
      this.leave(key);
    }
  }

  private free(key: string): boolean {
    return this.total < PER_PROCESS && (this.running.get(key) ?? 0) < PER_WORKSPACE;
  }

  private take(key: string): void {
    this.total++;
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
  }

  private enter(key: string): Promise<void> {
    if (this.free(key) && !this.queue.some((w) => w.key === key)) {
      this.take(key);
      return Promise.resolve();
    }
    const busy = () => new UsageAnalyticsUnavailableError('Too many usage reports are being computed. Try again in a moment.');
    if (this.queue.filter((w) => w.key === key).length >= QUEUE_PER_WORKSPACE) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      const waiting: Waiting = { key, start: () => { clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => {
        this.queue.splice(this.queue.indexOf(waiting), 1);
        reject(busy());
      }, this.waitMs);
      this.queue.push(waiting);
    });
  }

  private leave(key: string): void {
    this.total--;
    const left = (this.running.get(key) ?? 1) - 1;
    if (left) this.running.set(key, left);
    else this.running.delete(key);
    // The first in the queue whose workspace is free: one workspace with many
    // waiting queries does not hold up the others.
    for (let i = 0; i < this.queue.length && this.total < PER_PROCESS; ) {
      if (!this.free(this.queue[i].key)) { i++; continue; }
      const [next] = this.queue.splice(i, 1);
      this.take(next.key);
      next.start();
    }
  }
}
