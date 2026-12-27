import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
import { processBus, type ProcessBus, type WorkspaceUsage } from '../common/process-bus';
import { processGauges } from '../common/process-vitals';
import { LicenseGuardService } from '../license/license-guard.service';

/**
 * Per-workspace limits on tool calls (Cloud).
 *
 * The existing limits do not stop one workspace from loading the shared
 * backend for hours: McpPrincipalRateLimitGuard allows 1,000 MCP requests a
 * minute per caller, and per-tool limits exist only where an admin set them on
 * a role. On 2026-12-05 one trial workspace made 25,000 calls in a day, more
 * than 4,000 in some hours, and the backend was slowest in exactly those hours.
 *
 * Three limits per workspace, by plan (workspaceCallLimitsForPlan):
 *   - calls per minute: bursts (agents in a loop);
 *   - calls per hour: sustained polling;
 *   - calls running at the same time: one workspace holding many slow calls.
 *
 * Modes (MCP_WORKSPACE_LIMITS):
 *   - `off`: nothing is counted.
 *   - `dry-run`: counted and logged ("[workspace limits dry-run] ..."), never
 *     refused. The default on Cloud, so the limits can be checked against real
 *     traffic before anyone is refused.
 *   - `on`: a call over the per-minute or per-hour limit is refused with a
 *     tool error that says when to retry. A call over the concurrency limit
 *     waits for a free slot instead (see below). A refused call uses no quota.
 * Self-hosted defaults to `off`: it has no plans, and one tenant.
 *
 * Waiting for a slot (`on` only). Refusing every call over the concurrency
 * limit punishes ordinary use: in the week to 2026-12-14 most Starter
 * workspaces went over their 15 for a few seconds at a time (an agent firing a
 * batch of parallel calls), which would have failed thousands of calls. What
 * the limit protects is the number of calls *running*, so a call over it waits
 * in line, first come first served, and runs when one of the workspace's
 * calls ends:
 *   - at most QUEUE_WAIT_MS; then it is refused;
 *   - at most QUEUE_FACTOR x the concurrency limit wait at once; a call that
 *     finds the line full is refused at once, so a runaway script cannot pile
 *     up open requests without bound;
 *   - a call made from inside a code run never waits (`wait: false`): the code
 *     run that made it holds a slot itself, so a workspace whose slots are all
 *     held by code runs would wait on itself until the time limit.
 * A waiting call costs an open request and a timer, no work on the main
 * thread. The client cannot cancel the wait: a call whose client went away
 * still runs when its turn comes, as it would have without the limit.
 *
 * Several processes (backend-supervisor.ts, and the two backends of a release)
 * share one budget. Each counts its own calls in memory, so no network round
 * trip is added to a tool call, and tells the others its counts every
 * SHARE_INTERVAL_MS over the process bus. What follows from that:
 *   - counts of the others are up to a second old, so a burst that reaches
 *     several processes at once can go over a limit for that long;
 *   - a process always lets one call per workspace run, whatever the others
 *     run: they hand a freed slot to their own waiting calls first, and a call
 *     here could otherwise wait until it is refused;
 *   - a process that stops reporting holds no slots after SHARE_EXPIRY_MS;
 *   - without Redis each process has the whole budget.
 * Anything unexpected (no plan, an error) lets the call through.
 */

export type WorkspaceLimitsMode = 'off' | 'dry-run' | 'on';

export function workspaceLimitsMode(
  env: NodeJS.ProcessEnv = process.env,
  isCloud = false,
): WorkspaceLimitsMode {
  const raw = (env.MCP_WORKSPACE_LIMITS ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'dry-run' || raw === 'on') return raw;
  return isCloud ? 'dry-run' : 'off';
}

export interface WorkspaceCallLimits {
  perMinute: number;
  perHour: number;
  concurrent: number;
}

/**
 * Limits by the plan LicenseGuardService.codeRunPlanForOrg returns: `trial` is
 * a trial without a card, a card trial counts as `team`. Set from the peaks of
 * 2026-11-28 to 12-05: per minute only a few trial bursts went over, per hour a
 * handful of workspaces (most of them the polling this is for). Enterprise,
 * `community` (no licence) and unknown plans have no limit.
 */
const LIMITS: Record<string, WorkspaceCallLimits> = {
  trial: { perMinute: 120, perHour: 1_000, concurrent: 10 },
  starter: { perMinute: 240, perHour: 2_000, concurrent: 15 },
  team: { perMinute: 480, perHour: 5_000, concurrent: 30 },
  business: { perMinute: 1_000, perHour: 15_000, concurrent: 60 },
};

export function workspaceCallLimitsForPlan(plan: string | null | undefined): WorkspaceCallLimits | null {
  if (!plan) return null;
  return LIMITS[plan] ?? null;
}

export interface WorkspaceAdmission {
  allowed: boolean;
  /** Set when refused (mode `on` only): the tool error body. */
  refusal?: { error: string; retryAfter: number };
  /** Call when the tool call ends. Safe to call more than once. */
  release: () => void;
}

export interface WorkspaceAdmitOptions {
  /**
   * Whether a call over the concurrency limit may wait for a free slot
   * (default true). False for calls made from inside a code run.
   */
  wait?: boolean;
}

interface Waiter {
  /** Hand the freed slot to this call. */
  grant: () => void;
}

type LimitKind = 'minute' | 'hour' | 'concurrent';

interface WorkspaceState {
  /** Calls the plan lets run at once, in all processes together. */
  concurrent: number;
  minuteStart: number;
  minute: number;
  hourStart: number;
  hour: number;
  inflight: number;
  /** Calls that would have been refused in the current window (dry-run). */
  overMinute: number;
  overHour: number;
  overConcurrent: number;
  /** Calls waiting for a free slot, oldest first (mode `on`). */
  queue: Waiter[];
  /** Calls that joined the line in the current minute (first one is logged). */
  queued: number;
  /** Waits that ended in the current minute, and the longest of them. */
  waited: number;
  waitedMaxMs: number;
  plan: string;
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const PLAN_TTL_MS = 60_000;
const MAX_WORKSPACES = 20_000;
const REPEAT_WINDOW_MS = 10_000;
const MAX_REPEAT_KEYS = 50_000;
const MAX_REPEAT_ARGS_CHARS = 20_000;
/** Longest a call waits for a free slot before it is refused. */
export const QUEUE_WAIT_MS = 30_000;
/** Calls that may wait at once, as a multiple of the concurrency limit. */
export const QUEUE_FACTOR = 3;
/** Retry hint for a call that found the line full or waited in vain. */
const QUEUE_RETRY_AFTER_S = 10;
const NOOP = () => {};
/** How often a process tells the others what its workspaces used. */
export const SHARE_INTERVAL_MS = 1_000;
/** Running calls of a process that has not reported for this long are over. */
export const SHARE_EXPIRY_MS = 5_000;

/** What another process reported last. */
interface PeerUsage {
  at: number;
  workspaces: Map<string, WorkspaceUsage>;
}

/** Test hook: a bus of its own for each limiter. The app never provides it. */
export const USAGE_BUS = Symbol('USAGE_BUS');

@Injectable()
export class WorkspaceCallLimiter implements OnModuleDestroy {
  private readonly logger = new Logger(WorkspaceCallLimiter.name);
  readonly mode: WorkspaceLimitsMode;
  private readonly plans = new Map<string, { plan: Promise<string | null>; expiresAt: number }>();
  private readonly states = new Map<string, WorkspaceState>();
  /** This process, as the others know it. */
  private readonly sender = randomUUID();
  private readonly peers = new Map<string, PeerUsage>();
  /** Workspaces whose counts the others do not have yet, or that run calls. */
  private readonly unshared = new Set<string>();

  // Identical calls (same workspace, tool and arguments) within 10 s: logged
  // once an hour, to size a default response cache for repeated reads.
  private readonly lastSeen = new Map<string, number>();
  private repeatHourStart = 0;
  private repeatCalls = 0;
  private repeatHits = 0;
  private readonly repeatByTool = new Map<string, number>();

  constructor(
    private readonly licenseGuard: LicenseGuardService,
    @Optional() deployment?: DeploymentService,
    @Optional() @Inject(USAGE_BUS) private readonly bus: ProcessBus = processBus,
  ) {
    this.mode = workspaceLimitsMode(process.env, deployment?.isCloud() ?? false);
    if (this.mode !== 'off') {
      this.logger.log(`Workspace tool-call limits: ${this.mode}`);
      // Close finished windows even when a workspace makes no further call,
      // so its "refused N calls" line is still written.
      this.flushTimer = setInterval(() => this.flushWindows(), MINUTE);
      this.flushTimer.unref?.();
      this.shareTimer = setInterval(() => this.shareUsage(), SHARE_INTERVAL_MS);
      this.shareTimer.unref?.();
      this.stopListening = this.bus.onMessage((m) => {
        if (m.type === 'usage') this.receiveUsage(m.sender, m.workspaces);
      });
    }
  }

  private flushTimer?: ReturnType<typeof setInterval>;
  private shareTimer?: ReturnType<typeof setInterval>;
  private stopListening?: () => void;

  onModuleDestroy(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
    if (this.shareTimer) clearInterval(this.shareTimer);
    this.shareTimer = undefined;
    this.stopListening?.();
  }

  /**
   * Tell the other processes the counts that changed since the last time, and
   * every workspace that runs calls: a report replaces all running calls of
   * the one before it.
   */
  shareUsage(): void {
    this.expirePeers(Date.now());
    if (this.unshared.size === 0) return;
    const workspaces: WorkspaceUsage[] = [];
    for (const organizationId of this.unshared) {
      const st = this.states.get(organizationId);
      if (st) {
        const { minuteStart, minute, hourStart, hour, inflight } = st;
        workspaces.push({ organizationId, minuteStart, minute, hourStart, hour, inflight });
      }
      if (!st || st.inflight === 0) this.unshared.delete(organizationId);
    }
    this.bus.publish({ type: 'usage', sender: this.sender, workspaces });
  }

  private receiveUsage(sender: string, workspaces: WorkspaceUsage[]): void {
    let peer = this.peers.get(sender);
    if (!peer) this.peers.set(sender, (peer = { at: 0, workspaces: new Map() }));
    peer.at = Date.now();
    for (const usage of peer.workspaces.values()) usage.inflight = 0;
    for (const usage of workspaces) peer.workspaces.set(usage.organizationId, { ...usage });
    this.grantFreeSlots();
  }

  /** Forget the running calls of silent processes, and counts of past hours. */
  private expirePeers(now: number): void {
    const hourStart = now - (now % HOUR);
    let freed = false;
    for (const [sender, peer] of this.peers) {
      const silent = now - peer.at > SHARE_EXPIRY_MS;
      for (const [organizationId, usage] of peer.workspaces) {
        if (silent && usage.inflight > 0) {
          usage.inflight = 0;
          freed = true;
        }
        if (usage.inflight === 0 && usage.hourStart < hourStart) peer.workspaces.delete(organizationId);
      }
      if (silent && peer.workspaces.size === 0) this.peers.delete(sender);
    }
    if (freed) this.grantFreeSlots();
  }

  /** The others may have freed slots that calls here wait for. */
  private grantFreeSlots(): void {
    for (const [organizationId, st] of this.states) {
      if (st.queue.length > 0) this.grantWaiting(organizationId, st);
    }
  }

  /** What the other processes counted for a workspace in its current windows. */
  private usedElsewhere(organizationId: string, st: WorkspaceState) {
    const used = { minute: 0, hour: 0, inflight: 0 };
    for (const peer of this.peers.values()) {
      const usage = peer.workspaces.get(organizationId);
      if (!usage) continue;
      if (usage.minuteStart === st.minuteStart) used.minute += usage.minute;
      if (usage.hourStart === st.hourStart) used.hour += usage.hour;
      used.inflight += usage.inflight;
    }
    return used;
  }

  /** Whether one more call of the workspace may run in this process now. */
  private hasFreeSlot(organizationId: string, st: WorkspaceState): boolean {
    if (st.inflight === 0) return true;
    return st.inflight + this.usedElsewhere(organizationId, st).inflight < st.concurrent;
  }

  /** Report and reset the minute and hour windows that ended before `now`. */
  flushWindows(now = Date.now()): void {
    for (const [organizationId, st] of this.states) this.roll(organizationId, st, now);
  }

  /**
   * Admit one tool call for a workspace. Never throws. With mode `on` it may
   * take up to QUEUE_WAIT_MS to answer: a call over the concurrency limit
   * waits for a slot unless `opts.wait` is false.
   */
  async admit(
    organizationId: string | undefined,
    now = Date.now(),
    opts: WorkspaceAdmitOptions = {},
  ): Promise<WorkspaceAdmission> {
    if (this.mode === 'off' || !organizationId) return { allowed: true, release: NOOP };
    let plan: string | null;
    try {
      plan = await this.planFor(organizationId, now);
    } catch (e) {
      this.logger.warn(`workspace limits: plan lookup failed: ${(e as Error)?.message ?? e}`);
      return { allowed: true, release: NOOP };
    }
    const limits = workspaceCallLimitsForPlan(plan);
    if (!plan || !limits) return { allowed: true, release: NOOP };
    const planName = plan;

    const st = this.stateFor(organizationId, planName, limits, now);
    const noteOver = (kind: LimitKind) => {
      if (this.countOver(st, kind) === 1) this.warnOver(organizationId, planName, kind, limits);
    };
    const refuse = (kind: LimitKind, at: number, retryAfter?: number): WorkspaceAdmission => {
      noteOver(kind);
      return { allowed: false, refusal: this.refusal(kind, limits, st, at, retryAfter), release: NOOP };
    };

    const overWindow = this.windowOver(organizationId, st, limits);
    const busy = !this.hasFreeSlot(organizationId, st);
    if (this.mode === 'dry-run') {
      // Counted as before this limit could make a call wait (concurrency
      // first), so the dry-run numbers stay comparable from day to day.
      const over: LimitKind | null = busy ? 'concurrent' : overWindow;
      if (over) noteOver(over);
    } else if (overWindow) {
      // Over its minute or hour budget: refused whether or not a slot is
      // free, because waiting for one would not help it.
      return refuse(overWindow, now);
    } else if (busy) {
      if (opts.wait === false) return refuse('concurrent', now);
      if (st.queue.length >= limits.concurrent * QUEUE_FACTOR) {
        return refuse('concurrent', now, QUEUE_RETRY_AFTER_S);
      }
      if (++st.queued === 1) this.warnWaiting(organizationId, planName, limits);
      const waitStart = Date.now();
      const granted = await this.waitForSlot(st);
      const waitedMs = Date.now() - waitStart;
      // The wait may have crossed a minute or an hour: move the windows on
      // before counting it, so it is reported with the minute it ended in.
      const at = now + waitedMs;
      this.roll(organizationId, st, at);
      st.waited += 1;
      st.waitedMaxMs = Math.max(st.waitedMaxMs, waitedMs);
      if (!granted) return refuse('concurrent', at, QUEUE_RETRY_AFTER_S);
      // The slot is this call's now (grantWaiting() counted it). The budgets
      // may have run out while it waited.
      const overNow = this.windowOver(organizationId, st, limits);
      if (overNow) {
        this.freeSlot(organizationId, st);
        return refuse(overNow, at);
      }
      st.minute += 1;
      st.hour += 1;
      this.unshared.add(organizationId);
      return { allowed: true, release: this.releaseOnce(organizationId, st) };
    }

    st.minute += 1;
    st.hour += 1;
    st.inflight += 1;
    this.unshared.add(organizationId);
    return { allowed: true, release: this.releaseOnce(organizationId, st) };
  }

  /** Count an identical call within 10 s (statistics only). Never throws. */
  noteRepeat(organizationId: string | undefined, toolName: string, params: unknown, now = Date.now()): void {
    if (this.mode === 'off' || !organizationId) return;
    try {
      this.rollRepeatHour(now);
      this.repeatCalls += 1;
      const args = JSON.stringify(params ?? null);
      // Large arguments (file contents) are never repeated reads worth caching.
      if (args.length > MAX_REPEAT_ARGS_CHARS) return;
      const hash = createHash('sha1').update(args).digest('base64url');
      const key = `${organizationId}\u0000${toolName}\u0000${hash}`;
      const last = this.lastSeen.get(key);
      if (last !== undefined && now - last <= REPEAT_WINDOW_MS) {
        this.repeatHits += 1;
        this.repeatByTool.set(toolName, (this.repeatByTool.get(toolName) ?? 0) + 1);
      }
      if (this.lastSeen.size >= MAX_REPEAT_KEYS) this.lastSeen.clear();
      this.lastSeen.set(key, now);
    } catch {
      // Statistics must never affect a call.
    }
  }

  /** Test hook: the state of one workspace. */
  stateOf(organizationId: string): Readonly<WorkspaceState> | undefined {
    return this.states.get(organizationId);
  }

  private planFor(organizationId: string, now: number): Promise<string | null> {
    const cached = this.plans.get(organizationId);
    if (cached && cached.expiresAt > now) return cached.plan;
    if (this.plans.size >= MAX_WORKSPACES) this.plans.clear();
    const plan = this.licenseGuard.codeRunPlanForOrg(organizationId).catch((e) => {
      // Do not cache a failure: drop it so the next call asks again.
      this.plans.delete(organizationId);
      throw e;
    });
    this.plans.set(organizationId, { plan, expiresAt: now + PLAN_TTL_MS });
    return plan;
  }

  private windowOver(
    organizationId: string,
    st: WorkspaceState,
    limits: WorkspaceCallLimits,
  ): 'minute' | 'hour' | null {
    const elsewhere = this.usedElsewhere(organizationId, st);
    if (st.minute + elsewhere.minute >= limits.perMinute) return 'minute';
    if (st.hour + elsewhere.hour >= limits.perHour) return 'hour';
    return null;
  }

  /**
   * Wait in line for a slot of this workspace. Resolves true when
   * grantWaiting() gives it one, false after QUEUE_WAIT_MS (the call has left the line).
   */
  private waitForSlot(st: WorkspaceState): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const done = (granted: boolean) => {
        processGauges.dec('toolCallsWaiting');
        resolve(granted);
      };
      const waiter: Waiter = {
        grant: () => {
          clearTimeout(timer);
          done(true);
        },
      };
      const timer = setTimeout(() => {
        const i = st.queue.indexOf(waiter);
        if (i >= 0) st.queue.splice(i, 1);
        done(false);
      }, QUEUE_WAIT_MS);
      // A waiting call must not keep a stopping process alive.
      timer.unref?.();
      st.queue.push(waiter);
      processGauges.inc('toolCallsWaiting');
    });
  }

  /** A call ended: its slot goes to the longest-waiting call, if any. */
  private freeSlot(organizationId: string, st: WorkspaceState): void {
    st.inflight = Math.max(0, st.inflight - 1);
    this.unshared.add(organizationId);
    this.grantWaiting(organizationId, st);
  }

  /** Give free slots to waiting calls, the longest-waiting first. */
  private grantWaiting(organizationId: string, st: WorkspaceState): void {
    while (st.queue.length > 0 && this.hasFreeSlot(organizationId, st)) {
      st.inflight += 1;
      this.unshared.add(organizationId);
      st.queue.shift()?.grant();
    }
  }

  private releaseOnce(organizationId: string, st: WorkspaceState): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.freeSlot(organizationId, st);
    };
  }

  private stateFor(
    organizationId: string,
    plan: string,
    limits: WorkspaceCallLimits,
    now: number,
  ): WorkspaceState {
    let st = this.states.get(organizationId);
    if (!st) {
      const minuteStart = now - (now % MINUTE);
      const hourStart = now - (now % HOUR);
      if (this.states.size >= MAX_WORKSPACES) this.prune(hourStart);
      st = {
        minuteStart, minute: 0, hourStart, hour: 0, inflight: 0,
        overMinute: 0, overHour: 0, overConcurrent: 0,
        queue: [], queued: 0, waited: 0, waitedMaxMs: 0, plan, concurrent: limits.concurrent,
      };
      this.states.set(organizationId, st);
      return st;
    }
    st.plan = plan;
    st.concurrent = limits.concurrent;
    this.roll(organizationId, st, now);
    return st;
  }

  /** Start a new minute or hour window when `now` is past the current one. */
  private roll(organizationId: string, st: WorkspaceState, now: number): void {
    const minuteStart = now - (now % MINUTE);
    const hourStart = now - (now % HOUR);
    if (st.minuteStart !== minuteStart) {
      this.reportWindow(organizationId, st, 'minute');
      st.minuteStart = minuteStart;
      st.minute = 0;
      st.overMinute = 0;
      // Concurrency refusals and waits are reported per minute too.
      this.reportWindow(organizationId, st, 'concurrent');
      st.overConcurrent = 0;
      this.reportWaits(organizationId, st);
      st.queued = 0;
      st.waited = 0;
      st.waitedMaxMs = 0;
    }
    if (st.hourStart !== hourStart) {
      this.reportWindow(organizationId, st, 'hour');
      st.hourStart = hourStart;
      st.hour = 0;
      st.overHour = 0;
    }
  }

  /** Drop idle workspaces from earlier hours; keep any with calls running. */
  private prune(hourStart: number): void {
    for (const [org, st] of this.states) {
      if (st.inflight === 0 && st.hourStart < hourStart) this.states.delete(org);
    }
  }

  private countOver(st: WorkspaceState, kind: LimitKind): number {
    if (kind === 'minute') return ++st.overMinute;
    if (kind === 'hour') return ++st.overHour;
    return ++st.overConcurrent;
  }

  private label(organizationId: string): string {
    return `org …${organizationId.slice(-6)}`;
  }

  private describe(kind: LimitKind, limits: WorkspaceCallLimits): string {
    if (kind === 'minute') return `more than ${limits.perMinute} tool calls in a minute`;
    if (kind === 'hour') return `more than ${limits.perHour} tool calls in an hour`;
    return `more than ${limits.concurrent} tool calls running at once`;
  }

  private warnOver(organizationId: string, plan: string, kind: LimitKind, limits: WorkspaceCallLimits): void {
    const prefix = this.mode === 'on' ? '[workspace limits]' : '[workspace limits dry-run]';
    this.logger.warn(`${prefix} ${this.label(organizationId)} (${plan}): ${this.describe(kind, limits)}`);
  }

  private warnWaiting(organizationId: string, plan: string, limits: WorkspaceCallLimits): void {
    this.logger.warn(
      `[workspace limits] ${this.label(organizationId)} (${plan}): ${this.describe('concurrent', limits)}, ` +
        'further calls wait for a free slot',
    );
  }

  /** When a minute closes, say how many calls had to wait for a slot. */
  private reportWaits(organizationId: string, st: WorkspaceState): void {
    if (st.waited === 0) return;
    this.logger.warn(
      `[workspace limits] ${this.label(organizationId)} (${st.plan}): ${st.waited} calls waited for a free slot ` +
        `in the minute that just ended (longest ${(st.waitedMaxMs / 1000).toFixed(1)} s)`,
    );
  }

  /** When a window closes, say how many calls went over its limit. */
  private reportWindow(organizationId: string, st: WorkspaceState, kind: LimitKind): void {
    const n = kind === 'minute' ? st.overMinute : kind === 'hour' ? st.overHour : st.overConcurrent;
    if (n === 0) return;
    // With `on`, most calls over the concurrency limit wait instead of failing.
    const verb =
      this.mode === 'on' ? 'refused'
        : kind === 'concurrent' ? 'would have made wait or refused'
          : 'would have refused';
    const window = kind === 'hour' ? 'hour' : 'minute';
    const what = kind === 'concurrent' ? 'calls over the concurrency limit' : `calls over the per-${window} limit`;
    this.logger.warn(
      `[workspace limits${this.mode === 'on' ? '' : ' dry-run'}] ${this.label(organizationId)} (${st.plan}): ` +
        `${verb} ${n} ${what} in the ${window} that just ended`,
    );
  }

  private refusal(
    kind: LimitKind,
    limits: WorkspaceCallLimits,
    st: WorkspaceState,
    now: number,
    concurrentRetryAfter = 2,
  ) {
    const retryAfter =
      kind === 'minute' ? Math.max(1, Math.ceil((st.minuteStart + MINUTE - now) / 1000))
        : kind === 'hour' ? Math.max(1, Math.ceil((st.hourStart + HOUR - now) / 1000))
          : concurrentRetryAfter;
    const hint =
      kind === 'concurrent'
        ? 'Run fewer tool calls at the same time.'
        : 'If you read the same data repeatedly, reuse the earlier result instead of calling again.';
    return {
      error:
        `Too many tool calls from this workspace: ${this.describe(kind, limits)} on the ${st.plan} plan. ` +
        `Retry in ${retryAfter} s. ${hint}`,
      retryAfter,
    };
  }

  private rollRepeatHour(now: number): void {
    const hourStart = now - (now % HOUR);
    if (hourStart === this.repeatHourStart) return;
    if (this.repeatCalls > 0) {
      const top = [...this.repeatByTool.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([t, n]) => `${t}=${n}`)
        .join(', ');
      this.logger.log(
        `[workspace limits] repeats in the last hour: ${this.repeatHits} of ${this.repeatCalls} tool calls ` +
          `repeated the same tool and arguments within ${REPEAT_WINDOW_MS / 1000} s` + (top ? ` (top: ${top})` : ''),
      );
    }
    this.repeatHourStart = hourStart;
    this.repeatCalls = 0;
    this.repeatHits = 0;
    this.repeatByTool.clear();
  }
}
