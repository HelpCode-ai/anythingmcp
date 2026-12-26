import { AsyncLocalStorage } from 'node:async_hooks';
import { Logger } from '@nestjs/common';
import { processGauges } from './process-vitals';

/**
 * Large API responses are processed one at a time.
 *
 * Parsing a response, redacting it, shaping it and rendering it builds several
 * copies of the same object graph, each many times the size of the body. One
 * multi-megabyte response is fine. Several at once keep all their copies alive
 * together, V8 promotes them to the old generation, and the major collections
 * that follow stop every other request: on 2026-12-24 and 2026-12-25 the Cloud
 * backend stalled minutes after four responses of 1.4 to 3.6 MB arrived within
 * seconds of each other.
 *
 * So a tool call whose upstream body is at least `TOOL_LARGE_RESULT_BYTES`
 * (default 1 MiB, `0` switches this off) waits for the process's one slot
 * before the body is parsed, and gives it back when the call ends or starts
 * another request. The bytes it waits with are a Buffer outside the V8 heap.
 * First come, first served; smaller responses are never held.
 *
 * The vitals line counts, since the start of the process: `largeResults`
 * (claims), `largeResultsWaited` (claims that found the slot taken),
 * `largeResultsWaitMs` (their waits together) and `largeResultsNoSlot` (gave
 * up waiting). Too many waits mean the threshold is too low for this load.
 *
 * Nothing fails because of this: after LARGE_RESULT_MAX_WAIT_MS a call goes on
 * without the slot. Cloud and self-hosted behave the same; the slot belongs to
 * the process.
 */
export const DEFAULT_LARGE_RESULT_BYTES = 1024 * 1024;

/** The longest a call waits for the slot; then it goes on without it. */
export const LARGE_RESULT_MAX_WAIT_MS = 15_000;

/** A wait at least this long is logged. */
const LOG_WAIT_MS = 1_000;

/** `TOOL_LARGE_RESULT_BYTES`: a whole number, `0` = off, anything else = default. */
export function largeResultBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TOOL_LARGE_RESULT_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_LARGE_RESULT_BYTES;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : DEFAULT_LARGE_RESULT_BYTES;
}

/** One tool call's hold on the slot. */
class Lease {
  /** The claim in progress, shared by parallel requests of the same call. */
  claim: Promise<void> | null = null;
  /** Gives the slot back; set only while this call holds it. */
  giveBack: (() => void) | null = null;
  /** The call is over: work it left in the background never claims. */
  closed = false;

  /** `organizationId` is only for the log line of a long wait. */
  constructor(readonly organizationId?: string) {}
}

const logger = new Logger('LargeResultGate');
const leases = new AsyncLocalStorage<Lease>();
const waiting: Array<() => void> = [];
let busy = false;

/** Resolves to the function that gives the slot back, or null after the wait limit. */
function acquire(maxWaitMs: number): Promise<(() => void) | null> {
  const giveBack = () => {
    // On a later turn of the event loop: the finished call answers its client
    // and other requests get their turn before the next large body is parsed.
    setImmediate(() => {
      const next = waiting.shift();
      if (next) next();
      else busy = false;
    });
  };
  processGauges.inc('largeResults');
  if (!busy) {
    busy = true;
    return Promise.resolve(giveBack);
  }
  processGauges.inc('largeResultsWaited');
  return new Promise((resolve) => {
    processGauges.inc('largeResultsWaiting');
    const grant = () => {
      clearTimeout(timer);
      processGauges.dec('largeResultsWaiting');
      resolve(giveBack);
    };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(grant), 1);
      processGauges.dec('largeResultsWaiting');
      processGauges.inc('largeResultsNoSlot');
      resolve(null);
    }, maxWaitMs);
    waiting.push(grant);
  });
}

/** Runs a tool call; whatever slot it claims is given back when it ends. */
export async function withLargeResultLease<T>(
  call: () => Promise<T>,
  organizationId?: string,
): Promise<T> {
  const lease = new Lease(organizationId);
  try {
    return await leases.run(lease, call);
  } finally {
    lease.closed = true;
    release(lease);
  }
}

function release(lease: Lease): void {
  const giveBack = lease.giveBack;
  lease.giveBack = null;
  giveBack?.();
}

/**
 * The current tool call starts another request (the next page, a retry): it
 * must not keep others waiting while it waits for the network.
 */
export function releaseLargeResultSlot(): void {
  const lease = leases.getStore();
  if (lease) release(lease);
}

/** Bytes of a response body that is in memory; 0 for a stream or no body. */
function bodySize(body: unknown): number {
  if (typeof body === 'string') return body.length;
  if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return body.byteLength;
  return 0;
}

/**
 * Waits for the slot when `body` is large. Call it with the raw body, before
 * it is parsed. Outside a tool call it returns at once.
 */
export async function claimLargeResultSlot(
  body: unknown,
  maxWaitMs: number = LARGE_RESULT_MAX_WAIT_MS,
): Promise<void> {
  const lease = leases.getStore();
  if (!lease || lease.closed || lease.giveBack) return;
  const threshold = largeResultBytes();
  const size = bodySize(body);
  if (threshold === 0 || size < threshold) return;

  lease.claim ??= (async () => {
    const startedAt = Date.now();
    const giveBack = await acquire(maxWaitMs);
    const waitedMs = Date.now() - startedAt;
    processGauges.inc('largeResultsWaitMs', waitedMs);
    if (waitedMs >= LOG_WAIT_MS) {
      logger.log({ msg: 'large_result_waited', waitedMs, bytes: size, gotSlot: giveBack !== null, organizationId: lease.organizationId });
    }
    // The call can end while it waits (another request of it failed).
    if (lease.closed) giveBack?.();
    else lease.giveBack = giveBack;
  })().finally(() => {
    lease.claim = null;
  });
  await lease.claim;
}
