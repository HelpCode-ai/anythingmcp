import { createHash } from 'node:crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { DeploymentService } from '../common/deployment.service';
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
 *   - `on`: a call over a limit is refused with a tool error that says when to
 *     retry. A refused call uses no quota.
 * Self-hosted defaults to `off`: it has no plans, and one tenant.
 *
 * Counters live in this process, not in Redis: no network round trip is added
 * to every tool call, and Cloud runs one backend process (blue/green overlaps
 * for a few minutes per release, which can let a workspace briefly use the
 * budget twice). If the backend is ever scaled out, move them to Redis.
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

type LimitKind = 'minute' | 'hour' | 'concurrent';

interface WorkspaceState {
  minuteStart: number;
  minute: number;
  hourStart: number;
  hour: number;
  inflight: number;
  /** Calls that would have been refused in the current window (dry-run). */
  overMinute: number;
  overHour: number;
  overConcurrent: number;
  plan: string;
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const PLAN_TTL_MS = 60_000;
const MAX_WORKSPACES = 20_000;
const REPEAT_WINDOW_MS = 10_000;
const MAX_REPEAT_KEYS = 50_000;
const MAX_REPEAT_ARGS_CHARS = 20_000;
const NOOP = () => {};

@Injectable()
export class WorkspaceCallLimiter {
  private readonly logger = new Logger(WorkspaceCallLimiter.name);
  readonly mode: WorkspaceLimitsMode;
  private readonly plans = new Map<string, { plan: Promise<string | null>; expiresAt: number }>();
  private readonly states = new Map<string, WorkspaceState>();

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
  ) {
    this.mode = workspaceLimitsMode(process.env, deployment?.isCloud() ?? false);
    if (this.mode !== 'off') this.logger.log(`Workspace tool-call limits: ${this.mode}`);
  }

  /** Admit one tool call for a workspace. Never throws. */
  async admit(organizationId: string | undefined, now = Date.now()): Promise<WorkspaceAdmission> {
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

    const st = this.stateFor(organizationId, plan, now);
    const over: LimitKind | null =
      st.inflight >= limits.concurrent ? 'concurrent'
        : st.minute >= limits.perMinute ? 'minute'
          : st.hour >= limits.perHour ? 'hour'
            : null;

    if (over) {
      const first = this.countOver(st, over) === 1;
      if (first) this.warnOver(organizationId, plan, over, limits);
      if (this.mode === 'on') {
        return { allowed: false, refusal: this.refusal(over, limits, st, now), release: NOOP };
      }
    }

    st.minute += 1;
    st.hour += 1;
    st.inflight += 1;
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        st.inflight = Math.max(0, st.inflight - 1);
      },
    };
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

  private stateFor(organizationId: string, plan: string, now: number): WorkspaceState {
    const minuteStart = now - (now % MINUTE);
    const hourStart = now - (now % HOUR);
    let st = this.states.get(organizationId);
    if (!st) {
      if (this.states.size >= MAX_WORKSPACES) this.prune(hourStart);
      st = {
        minuteStart, minute: 0, hourStart, hour: 0, inflight: 0,
        overMinute: 0, overHour: 0, overConcurrent: 0, plan,
      };
      this.states.set(organizationId, st);
      return st;
    }
    st.plan = plan;
    if (st.minuteStart !== minuteStart) {
      this.reportWindow(organizationId, st, 'minute');
      st.minuteStart = minuteStart;
      st.minute = 0;
      st.overMinute = 0;
      // Concurrency refusals are reported per minute too.
      this.reportWindow(organizationId, st, 'concurrent');
      st.overConcurrent = 0;
    }
    if (st.hourStart !== hourStart) {
      this.reportWindow(organizationId, st, 'hour');
      st.hourStart = hourStart;
      st.hour = 0;
      st.overHour = 0;
    }
    return st;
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

  /** When a window closes, say how many calls went over its limit. */
  private reportWindow(organizationId: string, st: WorkspaceState, kind: LimitKind): void {
    const n = kind === 'minute' ? st.overMinute : kind === 'hour' ? st.overHour : st.overConcurrent;
    if (n === 0) return;
    const verb = this.mode === 'on' ? 'refused' : 'would have refused';
    const window = kind === 'hour' ? 'hour' : 'minute';
    const what = kind === 'concurrent' ? 'calls over the concurrency limit' : `calls over the per-${window} limit`;
    this.logger.warn(
      `[workspace limits${this.mode === 'on' ? '' : ' dry-run'}] ${this.label(organizationId)} (${st.plan}): ` +
        `${verb} ${n} ${what} in the ${window} that just ended`,
    );
  }

  private refusal(kind: LimitKind, limits: WorkspaceCallLimits, st: WorkspaceState, now: number) {
    const retryAfter =
      kind === 'minute' ? Math.max(1, Math.ceil((st.minuteStart + MINUTE - now) / 1000))
        : kind === 'hour' ? Math.max(1, Math.ceil((st.hourStart + HOUR - now) / 1000))
          : 2;
    return {
      error:
        `Too many tool calls from this workspace: ${this.describe(kind, limits)} on the ${st.plan} plan. ` +
        `Retry in ${retryAfter} s. If you read the same data repeatedly, reuse the earlier result instead of calling again.`,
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
