import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';

/**
 * Tells the other backend processes that a connector changed.
 *
 * A process holds two things in memory that used to be refreshed only by the
 * process that made the change: the tools of a connector (ToolRegistry) and
 * its access token (the token services). With several processes
 * (backend-supervisor.ts), and in the minutes in which a release runs two
 * backends, the others have to hear about it.
 *
 * Messages carry ids, never values: the receiver reads the database again.
 * The exception is `usage`, call counts that exist only in memory. It is sent
 * every second, so a lost one needs no repair.
 * Transport is one Redis channel. Without Redis there is no transport and the
 * bus does nothing, which is right for a single process.
 *
 * Redis pub/sub does not keep messages for a subscriber that is away, so a
 * subscription that comes back raises `gap`: the receivers then read again
 * what they hold rather than trust it.
 */
export type ProcessMessage =
  /** The connector, its tools or its access changed: read it again. */
  | { type: 'connector'; connectorId: string; organizationId?: string }
  /** The credentials cached under this key (a connector, or a connector and user) were replaced. */
  | { type: 'credentials'; key: string }
  /** One entry of a small in-memory cache is out of date. */
  | { type: 'forget'; cache: ForgetCache; key: string }
  /** What the sender's workspaces used of their call limits (workspace-call-limits.ts). */
  | { type: 'usage'; sender: string; workspaces: WorkspaceUsage[] }
  /** Anything may have changed. */
  | { type: 'all' };

/** `minute` and `hour` count the calls of the windows that began at the two starts. */
export interface WorkspaceUsage {
  organizationId: string;
  minuteStart: number;
  minute: number;
  hourStart: number;
  hour: number;
  inflight: number;
}

/** `grant`: what a person allowed an AI client. `visibility`: a workspace's member visibility. */
export type ForgetCache = 'grant' | 'visibility';

export interface BusTransport {
  publish(channel: string, message: string): Promise<unknown>;
}

export const PROCESS_BUS_CHANNEL = 'amcp:process-bus';

export class ProcessBus {
  private readonly logger = new Logger('ProcessBus');
  private readonly origin = randomUUID();
  private readonly listeners = new Set<(message: ProcessMessage) => void>();
  private transport: BusTransport | null = null;
  /** A message could not be sent, so the others may hold something stale. */
  private unsent = false;

  connect(transport: BusTransport | null): void {
    this.transport = transport;
  }

  /** Whether other processes can be told at all. */
  get connected(): boolean {
    return this.transport !== null;
  }

  onMessage(listener: (message: ProcessMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Tell the OTHER processes. The caller has already updated its own state. */
  publish(message: ProcessMessage): void {
    if (!this.transport) return;
    void this.transport
      .publish(PROCESS_BUS_CHANNEL, JSON.stringify({ from: this.origin, message }))
      .catch((err) => {
        if (message.type === 'usage') return;
        this.unsent = true;
        this.logger.warn(`Could not tell the other processes about a change: ${err?.message ?? err}`);
      });
  }

  /** The transport works again: make up for messages that were never sent. */
  recovered(): void {
    if (!this.unsent) return;
    this.unsent = false;
    this.publish({ type: 'all' });
  }

  /** A raw message from the channel. */
  receive(raw: string): void {
    let parsed: { from?: string; message?: ProcessMessage };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed?.message || parsed.from === this.origin) return;
    this.deliver(parsed.message);
  }

  /** The subscription was down: messages may be missing. */
  gap(): void {
    this.deliver({ type: 'all' });
  }

  private deliver(message: ProcessMessage): void {
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch (err) {
        this.logger.warn(`A change message was not handled: ${(err as Error)?.message ?? err}`);
      }
    }
  }
}

export const processBus = new ProcessBus();

/**
 * Wire a token service to the bus: `drop` removes what it holds in memory for
 * one key, `dropAll` everything it may read again from the database.
 */
export function onCredentialsReplaced(drop: (key: string) => void, dropAll: () => void): () => void {
  return processBus.onMessage((m) => {
    if (m.type === 'credentials') drop(m.key);
    else if (m.type === 'all') dropAll();
  });
}

/** The same for a cache whose entries are dropped one by one (see `forget`). */
export function onForget(cache: ForgetCache, drop: (key: string) => void, dropAll: () => void): () => void {
  return processBus.onMessage((m) => {
    if (m.type === 'forget' && m.cache === cache) drop(m.key);
    else if (m.type === 'all') dropAll();
  });
}
