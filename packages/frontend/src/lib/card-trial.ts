import type { PlanFit, PlanFits } from './api';
import { storage } from './storage';
import { startTrialPath } from './checkout-source';

/**
 * The card trial on AnythingMCP Cloud: right after sign-up an admin is offered
 * Stripe Checkout with a 7-day trial (card required, nothing charged today),
 * ending when their free trial would have. Everything here is Cloud only;
 * self-hosted builds never call it.
 *
 * Pure helpers live here so they can be tested without a browser; the pieces
 * that touch storage go through `storage`, which never throws.
 */

export type CloudPlanId = 'starter' | 'team';
export type BillingPeriod = 'monthly' | 'yearly';

export interface PlanSelection {
  plan: CloudPlanId;
  period: BillingPeriod;
}

export interface CloudPlan {
  id: CloudPlanId;
  name: string;
  /** EUR incl. VAT per month, on monthly billing. */
  monthly: number;
  /** EUR incl. VAT per year, on yearly billing. */
  yearly: number;
  /** What the plan includes (the licence's maxConnectors / maxMcpServers / maxUsers). */
  limits: PlanLimits;
  popular?: boolean;
}

export interface PlanLimits {
  connectors: number;
  mcpServers: number;
  users: number;
}

/**
 * Mirrors anythingmcp.com/pricing and the live Stripe prices (Cloud plans,
 * EUR incl. VAT). Keep in step with the marketing site when a price changes:
 * the checkout charges what Stripe says, this only describes it. Business was
 * retired on 8 Oct 2026; beyond Team, Enterprise is quoted, not checked out.
 */
export const CLOUD_PLANS: readonly CloudPlan[] = [
  {
    id: 'starter',
    name: 'Starter',
    monthly: 19,
    yearly: 190,
    limits: { connectors: 5, mcpServers: 3, users: 1 },
    popular: true,
  },
  {
    id: 'team',
    name: 'Team',
    monthly: 49,
    yearly: 490,
    limits: { connectors: 15, mcpServers: 10, users: 3 },
  },
];

/**
 * Preselected when the pricing page left no intent. Starter, not Team: with
 * Team preselected, 77 of 80 card-trial checkouts (1-6 Oct 2026) were left
 * unfinished, against 51 of 113 for Starter. Starter is also the featured plan
 * on the pricing page, so it carries the "Most popular" badge.
 */
export const DEFAULT_SELECTION: PlanSelection = { plan: 'starter', period: 'monthly' };

/** What a workspace already uses (GET /api/license/usage, current counts). */
export type WorkspaceUsage = PlanLimits;

/** The limits of `plan` that `usage` goes past, in the order connectors, MCP servers, users. */
export function limitsExceeded(plan: CloudPlan, usage: WorkspaceUsage): (keyof PlanLimits)[] {
  return (['connectors', 'mcpServers', 'users'] as const).filter((k) => usage[k] > plan.limits[k]);
}

/**
 * The smallest plan the workspace fits in as set up today, or null when it
 * goes past Team too (Enterprise is quoted, not checked out).
 */
export function smallestFittingPlan(usage: WorkspaceUsage): CloudPlanId | null {
  return CLOUD_PLANS.find((p) => limitsExceeded(p, usage).length === 0)?.id ?? null;
}

/**
 * The plan to preselect for a workspace: the one picked on the pricing page,
 * unless the workspace has outgrown it (then the smallest that fits, Team when
 * nothing does), keeping the picked billing period.
 */
export function selectionForUsage(picked: PlanSelection, usage: WorkspaceUsage | null): PlanSelection {
  if (!usage || limitsExceeded(planById(picked.plan), usage).length === 0) return picked;
  return { ...picked, plan: smallestFittingPlan(usage) ?? 'team' };
}

// ── What changes on a plan (GET /api/license/plan-fit) ──────────────────────

/**
 * One line of the "What changes with Starter" block: a message key under
 * `planFit.lines` and its values. The words live in the messages (dashboard)
 * or in the reactivation page's copy, so the same lines read in every UI
 * language; numbers stay numbers so each language formats them itself.
 */
export type PlanFitLine =
  | { key: 'connectors'; values: { paused: number; total: number; max: number } }
  | { key: 'mcpServers' | 'mcpServersChoose'; values: { paused: number; total: number; max: number } }
  | { key: 'users'; values: { plan: string; max: number; current: number } }
  | {
      key: 'fileSearch';
      values: { maxFolders: number; maxFiles: number; folders: number; files: number };
    }
  | { key: 'fileSearchStorage'; values: { maxSize: string; size: string } }
  | { key: 'codeTools'; values: { max: number; current: number } }
  | { key: 'inline'; values: Record<string, never> };

/**
 * What `fit` changes for this workspace, most important first: connectors
 * and MCP servers that would be paused, users above the plan, File Search
 * above its limits, saved code tools, inline code. Empty when the workspace
 * fits the plan. The "you choose which ones" hint is said once, on the first
 * line that pauses something.
 */
export function planFitLines(fit: PlanFit | null | undefined): PlanFitLine[] {
  if (!fit) return [];
  const lines: PlanFitLine[] = [];
  const { connectors, mcpServers, users, fileSearch, code } = fit;
  if (connectors.over && connectors.max != null) {
    lines.push({
      key: 'connectors',
      values: { paused: connectors.pause.length || connectors.current - connectors.max, total: connectors.current, max: connectors.max },
    });
  }
  if (mcpServers.over && mcpServers.max != null) {
    lines.push({
      key: connectors.over ? 'mcpServers' : 'mcpServersChoose',
      values: { paused: mcpServers.pause.length || mcpServers.current - mcpServers.max, total: mcpServers.current, max: mcpServers.max },
    });
  }
  if (users.over && users.max != null) {
    lines.push({ key: 'users', values: { plan: planById(fit.plan).name, max: users.max, current: users.current } });
  }
  const fs = fileSearch;
  if ((fs.connectors.over || fs.files.over) && fs.connectors.max != null && fs.files.max != null) {
    lines.push({
      key: 'fileSearch',
      values: { maxFolders: fs.connectors.max, maxFiles: fs.files.max, folders: fs.connectors.current, files: fs.files.current },
    });
  } else if (fs.bytes.over && fs.bytes.max != null) {
    lines.push({ key: 'fileSearchStorage', values: { maxSize: formatStorage(fs.bytes.max), size: formatStorage(fs.bytes.current) } });
  }
  if (code.tools.over && code.tools.max != null) {
    lines.push({ key: 'codeTools', values: { max: code.tools.max, current: code.tools.current } });
  }
  if (code.inlineInUse && !code.inlineIncluded) lines.push({ key: 'inline', values: {} });
  return lines;
}

/** The plan-fit answer for one plan, or null when the server gave none. */
export function fitFor(fits: PlanFits | null | undefined, plan: CloudPlanId): PlanFit | null {
  const fit = fits?.[plan];
  return fit && typeof fit === 'object' && typeof fit.fits === 'boolean' ? fit : null;
}

/**
 * The plan to preselect once the plan fit is known: the picked plan when
 * everything fits it, otherwise Team when the workspace fits Team (inline
 * code or File Search can rule Starter out even with few connectors).
 * Without an answer for the picked plan, nothing changes.
 */
export function selectionForFit(picked: PlanSelection, fits: PlanFits | null | undefined): PlanSelection {
  const fit = fitFor(fits, picked.plan);
  if (!fit || fit.fits || picked.plan === 'team') return picked;
  const team = fitFor(fits, 'team');
  return team?.fits ? { ...picked, plan: 'team' } : picked;
}

/** Storage as the plans state it (binary units): "500 MB", "2 GB", "1.2 GB". */
export function formatStorage(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Math.max(0, bytes);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const rounded = v >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${text} ${units[i]}`;
}

export function planById(id: CloudPlanId): CloudPlan {
  return CLOUD_PLANS.find((p) => p.id === id) ?? CLOUD_PLANS[1];
}

/** UI languages that write decimals with a comma. Chinese and Japanese use a point, like English. */
const COMMA_DECIMALS = new Set(['de', 'it', 'es', 'ru']);

/**
 * "19 €", "15.83 €" (non-breaking space, as on the invoice). With a UI
 * language that writes decimals with a comma: "15,83 €".
 */
export function formatEur(amount: number, locale?: string): string {
  const text = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
  const comma = COMMA_DECIMALS.has((locale ?? '').toLowerCase().split('-')[0]);
  return `${comma ? text.replace('.', ',') : text} €`;
}

/** The monthly equivalent of a yearly price, rounded to the cent: 190 → 15.83. */
export function yearlyPerMonth(plan: CloudPlan): number {
  return Math.round((plan.yearly / 12) * 100) / 100;
}

/** What yearly billing saves over twelve months of monthly billing. */
export function yearlySaving(plan: CloudPlan): number {
  return plan.monthly * 12 - plan.yearly;
}

// ── Plan intent from the pricing page ───────────────────────────────────────

/**
 * The pricing page opens sign-up as `?mode=register&plan=cloud_team&period=yearly`.
 * Accepts `cloud_<tier>` or the bare tier; anything else is no intent at all,
 * including the retired `cloud_business` an old link may still carry.
 * A missing or unknown period falls back to monthly.
 */
export function parsePlanIntent(
  plan: string | null | undefined,
  period: string | null | undefined,
): PlanSelection | null {
  if (!plan) return null;
  const tier = plan.trim().toLowerCase().replace(/^cloud_/, '');
  if (tier !== 'starter' && tier !== 'team') return null;
  const p = (period ?? '').trim().toLowerCase();
  return { plan: tier, period: p === 'yearly' || p === 'annual' ? 'yearly' : 'monthly' };
}

const INTENT_KEY = 'amcp_plan_intent';
/**
 * Long enough to survive email verification, which may happen days later and
 * in another tab (hence localStorage, not sessionStorage).
 */
export const INTENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function encodePlanIntent(sel: PlanSelection, now: number = Date.now()): string {
  return JSON.stringify({ plan: sel.plan, period: sel.period, savedAt: now });
}

/** A stored intent, or null when missing, malformed or older than the TTL. */
export function decodePlanIntent(raw: string | null, now: number = Date.now()): PlanSelection | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return null;
    const savedAt = Number(data.savedAt);
    if (!Number.isFinite(savedAt) || savedAt > now || now - savedAt > INTENT_TTL_MS) return null;
    return parsePlanIntent(String(data.plan ?? ''), String(data.period ?? ''));
  } catch {
    return null;
  }
}

export function savePlanIntent(sel: PlanSelection): void {
  storage.set(INTENT_KEY, encodePlanIntent(sel));
}

export function readPlanIntent(): PlanSelection | null {
  const raw = storage.get(INTENT_KEY);
  const sel = decodePlanIntent(raw);
  if (raw && !sel) storage.remove(INTENT_KEY);
  return sel;
}

// ── Promotion code from the pricing page ────────────────────────────────────

const PROMO_KEY = 'amcp_promo_code';
/**
 * Longer than the plan intent: a visitor who comes with a code and first takes
 * the free trial without a card buys when that ends, after the intent is gone.
 */
export const PROMO_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** A Stripe promotion code as the site passes it (`&promo=START30`), or null. */
export function parsePromoCode(raw: string | null | undefined): string | null {
  const code = (raw ?? '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code.toUpperCase() : null;
}

/**
 * Kept beside the plan intent, but longer (PROMO_TTL_MS), so a visitor who came
 * through the promo bar still gets the discount on the card trial they start
 * after verifying their email, or on the plan they buy after the free trial.
 */
export function savePromoCode(code: string): void {
  storage.set(PROMO_KEY, JSON.stringify({ code, savedAt: Date.now() }));
}

export function readPromoCode(now: number = Date.now()): string | null {
  const raw = storage.get(PROMO_KEY);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    const savedAt = Number(data?.savedAt);
    const code = parsePromoCode(data?.code);
    if (code && Number.isFinite(savedAt) && savedAt <= now && now - savedAt <= PROMO_TTL_MS) return code;
  } catch {
    /* fall through */
  }
  storage.remove(PROMO_KEY);
  return null;
}

// ── Eligibility and the one-time prompt ─────────────────────────────────────

export interface TrialStatusLike {
  plan: string | null;
  status: string;
  expiresAt?: string | null;
  trialDaysLeft?: number;
}

/**
 * Whether the card trial is on offer: Cloud, an admin, and a free trial that
 * is still running. Other roles cannot start a subscription, and after the
 * trial there is nothing left to trial (the licence wall sells the plan).
 */
export function cardTrialEligible(input: {
  isCloud: boolean;
  role: string | null | undefined;
  license: TrialStatusLike | null | undefined;
  now?: number;
}): boolean {
  const { isCloud, role, license } = input;
  if (!isCloud || role !== 'ADMIN' || !license) return false;
  if (license.plan !== 'trial' || license.status !== 'active') return false;
  // Stripe needs the trial end at least 48 hours out. With less left, the
  // trial is not stretched to fit: the regular upgrade (pay now) applies.
  if (license.expiresAt) {
    const end = new Date(license.expiresAt).getTime();
    return Number.isFinite(end) && end >= (input.now ?? Date.now()) + MIN_CARD_TRIAL_MS;
  }
  return typeof license.trialDaysLeft === 'number' && license.trialDaysLeft > 2;
}

/**
 * Whether the licence is a free trial that has not ended yet, however little
 * of it is left.
 */
export function trialRunning(license: TrialStatusLike | null | undefined, now: number = Date.now()): boolean {
  if (!license || license.plan !== 'trial' || license.status !== 'active') return false;
  if (!license.expiresAt) return (license.trialDaysLeft ?? 0) > 0;
  const end = new Date(license.expiresAt).getTime();
  return Number.isFinite(end) && end > now;
}

/**
 * Where a plan button on the public pricing page takes someone who already
 * has a workspace. The site cannot tell who is signed in to the Cloud, so the
 * button always opens sign-up (`/login?mode=register&plan=…`); the Cloud can,
 * and treats the click as the purchase it is:
 * - an admin on a running trial: /start-trial, with the plan preselected (a
 *   card trial with 48 hours or more left, otherwise the plan billed today);
 * - an admin with a paid plan: Settings → License, to change it rather than
 *   buy a second one;
 * - an ended trial or licence: the dashboard, where the licence wall sells the
 *   plan in place;
 * - anyone else (only an admin can subscribe): the dashboard.
 */
export function purchaseDestination(input: {
  role: string | null | undefined;
  license: TrialStatusLike | null | undefined;
  now?: number;
}): string {
  const { role, license } = input;
  if (role !== 'ADMIN' || !license) return '/';
  if (trialRunning(license, input.now)) return startTrialPath('pricing_signed_in');
  if (license.status === 'active' && license.plan && license.plan !== 'trial' && license.plan !== 'community') {
    return '/settings/license';
  }
  return '/';
}

/** 'shown': sent to /start-trial once; 'skipped' / 'checkout': chose. */
export type CardTrialPrompt = 'shown' | 'skipped' | 'checkout';

export function cardTrialPromptKey(userId: string): string {
  return `amcp_card_trial_prompt:${userId}`;
}

export function readCardTrialPrompt(userId: string): CardTrialPrompt | null {
  const v = storage.get(cardTrialPromptKey(userId));
  return v === 'shown' || v === 'skipped' || v === 'checkout' ? v : null;
}

export function writeCardTrialPrompt(userId: string, value: CardTrialPrompt): void {
  storage.set(cardTrialPromptKey(userId), value);
}

/**
 * Stripe wants a trial to end at least 48 hours out. The card trial ends when
 * the free trial does, and is only offered while that is at least this far
 * away (the licence site sells without a trial otherwise, rather than
 * lengthening it). Mirrors the licence site's rule.
 */
export const MIN_CARD_TRIAL_MS = 48 * 60 * 60 * 1000;

/** The date the card trial would end (the free trial's end), or null if none is possible. */
export function cardTrialDisplayEnd(
  expiresAt: string | null | undefined,
  now: number = Date.now(),
): string | null {
  if (!expiresAt) return null;
  const end = new Date(expiresAt).getTime();
  if (!Number.isFinite(end) || end < now + MIN_CARD_TRIAL_MS) return null;
  return new Date(end).toISOString();
}

/**
 * The trial end as shown to the user: "7 October 2026" (long) or "7 Oct"
 * (short), in their own time zone. British English unless a page that is
 * already translated passes its UI language (`de` gives "7. Oktober 2026").
 */
export function formatTrialEnd(
  iso: string | null | undefined,
  style: 'long' | 'short' = 'long',
  timeZone?: string,
  locale: string = 'en-GB',
): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const text = d.toLocaleDateString(locale, {
    day: 'numeric',
    month: style === 'long' ? 'long' : 'short',
    ...(style === 'long' && { year: 'numeric' }),
    ...(timeZone && { timeZone }),
  });
  // Russian ends a full date with "г." (год): dropped, the date sits before a full stop.
  return text.replace(/\s*г\.$/, '');
}

// ── Back to an AI client's authorization ────────────────────────────────────

/**
 * Someone who signs up from "Connect" in Claude is offered the card trial
 * before approving the connection. The authorization waits for them (the
 * backend keeps it 30 minutes), so the way back is remembered across the
 * detour: skipping, a cancelled checkout (Stripe returns to /start-trial) and
 * a completed one (the licence site returns to /settings/license/activate)
 * all end on the same consent page.
 *
 * localStorage, not sessionStorage: Stripe can open in another tab on some
 * mobile browsers. Only the backend's own /auth/ pages and /callback qualify.
 *
 * Since 22 Nov 2026 the offer is also reachable after approving, from the
 * "One more step" page (`/start-trial?return=/callback`): never before
 * Approve again (#842 halved the connections, #843).
 */
const AUTH_RETURN_KEY = 'amcp_card_trial_return';
export const AUTH_RETURN_TTL_MS = 30 * 60 * 1000;

/**
 * The only places the card-trial detour may return to: the consent page and,
 * after approving, `/callback`, which finishes an authorization paused on the
 * backend's "One more step" page (its sign-in cookie lasts as long as the
 * authorization). A fixed list: the value followed is always one of these
 * constants, never the string that came in.
 */
export const AUTHORIZATION_RETURN_PATHS = ['/auth/login', '/callback'] as const;
export type AuthorizationReturnPath = (typeof AUTHORIZATION_RETURN_PATHS)[number];

/** The fixed return path `path` names, or null. */
export function authorizationReturnPath(path: string | null | undefined): AuthorizationReturnPath | null {
  return AUTHORIZATION_RETURN_PATHS.find((p) => p === path) ?? null;
}

export function isAuthorizationPath(path: string | null | undefined): path is AuthorizationReturnPath {
  return authorizationReturnPath(path) !== null;
}

/** A backend page (not a Next route): needs a full navigation. */
export function isBackendAuthorizationPath(path: string): boolean {
  return isAuthorizationPath(path);
}

export function saveAuthorizationReturn(path: string, now: number = Date.now()): void {
  const fixed = authorizationReturnPath(path);
  if (!fixed) return;
  storage.set(AUTH_RETURN_KEY, JSON.stringify({ path: fixed, savedAt: now }));
}

/** The consent page to go back to, or null when none is waiting (or it expired). */
export function readAuthorizationReturn(now: number = Date.now()): string | null {
  const raw = storage.get(AUTH_RETURN_KEY);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    const savedAt = Number(data?.savedAt);
    const fixed = authorizationReturnPath(data?.path);
    if (fixed && Number.isFinite(savedAt) && savedAt <= now && now - savedAt <= AUTH_RETURN_TTL_MS) {
      return fixed;
    }
  } catch {
    /* fall through */
  }
  storage.remove(AUTH_RETURN_KEY);
  return null;
}

export function clearAuthorizationReturn(): void {
  storage.remove(AUTH_RETURN_KEY);
}

/**
 * Where to go after the card-trial offer: the waiting authorization if there
 * is one (spent here, so it is followed once), otherwise `fallback`.
 */
export function takeAuthorizationReturn(fallback: string): string {
  const path = readAuthorizationReturn();
  clearAuthorizationReturn();
  return path ?? fallback;
}
