import { runsBackgroundJobs } from '../common/process-role';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import axios from 'axios';
import * as crypto from 'crypto';
import { isWithoutTrial, workspacesWithoutTrial } from './workspace-without-trial';
import { PrismaService } from '../common/prisma.service';
import { normalizeEmail } from '../common/email.util';
import { DeploymentService } from '../common/deployment.service';
import { SiteSettingsService } from '../settings/site-settings.service';
import { CheckoutIntentPayload, CheckoutUnavailableError } from './license-checkout';
import { earliestDate, membersFirstSuccessAt, storedFirstSuccessAt } from '../audit/first-success-markers';
import {
  formatSkipReasons,
  isSettled,
  parseUnclaimedLicences,
  UNCLAIMED_SWEEP_MS,
  WORKSPACE_CLAIM_MIN_INTERVAL_MS,
  type UnclaimedLicence,
  type UnclaimedSkipReason,
} from './license-unclaimed';
import { Prisma } from '../generated/prisma/client';
import { maskEmail } from '../auth/mcp-email-verification';
import { collectUsageReport, usageReportEnabled, type UsageReport } from './usage-report';

// Production always talks to anythingmcp.com. The licence site decides
// which plan an installation runs; a URL taken from the environment would let
// any self-hosted operator point verification at a server of their own and
// unlock paid features. LICENSE_API_URL applies outside production only (local
// end-to-end runs against a local licence site).

/** A Cloud workspace's current plan changed (null = no active licence). */
export interface PlanChange {
  organizationId: string;
  from: string | null;
  to: string | null;
}
export type PlanChangeListener = (change: PlanChange) => Promise<void> | void;

export const LICENSE_API_URL =
  process.env.NODE_ENV === 'production'
    ? 'https://anythingmcp.com'
    : process.env.LICENSE_API_URL?.replace(/\/+$/, '') || 'http://localhost:3100';

/**
 * Headers that mark a call to the licence site as coming from this server
 * (LICENSE_SERVICE_TOKEN). Empty when the token is unset.
 */
export function licenseServiceHeaders(): Record<string, string> {
  const token = process.env.LICENSE_SERVICE_TOKEN;
  return token ? { 'x-amcp-service-token': token } : {};
}

/** What a Cloud workspace is told when it enters a self-hosted licence key. */
export const SELF_HOSTED_LICENCE_MESSAGE = 'This licence is for self-hosted installations';

/**
 * Plans issued for self-hosted installations: the free community licence and
 * the trial a self-hosted instance requests. Cloud workspaces get their trial
 * from requestTrialLicense and pay through Cloud plans.
 */
export function isSelfHostedPlan(plan: string | null | undefined): boolean {
  return plan === 'community' || plan === 'trial';
}

/**
 * How hard we chase a trial licence before giving up. The licence API is a
 * different machine behind its own rate limits, and a trial lost to one bad
 * second is a customer who lands on the licence wall instead of onboarding —
 * so a transient failure is retried rather than logged.
 */
const TRIAL_RETRY_ATTEMPTS = 3;
/**
 * A sign-up does not wait for three attempts. Each one may take the full
 * 10 seconds when the licence site is busy (14 Nov 2026: a new user sat 33 s
 * in the Google sign-in callback and came out with no trial). It makes one
 * attempt while the user waits, and these further ones in the background,
 * this long after the previous one failed.
 */
const SIGNUP_TRIAL_RETRY_DELAYS_MS = [30_000, 120_000, 300_000];
/** Read at call time so a test (or an operator) can shrink the wait. */
const trialRetryBaseMs = () => Number(process.env.TRIAL_RETRY_BASE_MS ?? 600);
/** A checkout link is asked for by someone waiting on a spinner: one retry, no more. */
const CHECKOUT_RETRY_ATTEMPTS = 2;
/** Most addresses the licence site's subscription-history route takes per call. */
const SUBSCRIPTION_HISTORY_BATCH = 20;

/**
 * A paid Cloud licence's Stripe subscription as the licence site reports it
 * (GET /api/license/verify?billing=1 with the service token). Dates are ISO
 * strings, amount is in the currency's smallest unit.
 */
export interface LicenseBilling {
  status: string;
  /** Set to end at the period end (or a cancel_at date) instead of renewing. */
  cancelling: boolean;
  endsAt: string | null;
  currentPeriodEnd: string | null;
  /** End of a card trial, while trialing. */
  trialEnd: string | null;
  amount: number | null;
  currency: string | null;
  interval: 'day' | 'week' | 'month' | 'year' | null;
  /**
   * The open payment has not failed: the bank is still processing it (a SEPA
   * debit takes days), although Stripe says past_due. Only set when true; a
   * licence site that does not know the field never sends it.
   */
  paymentProcessing?: true;
}

export interface LicenseInfo {
  licenseKey: string;
  plan: string;
  status: string;
  features: Record<string, any> | null;
  expiresAt: Date | null;
  lastVerifiedAt: Date | null;
  instanceId: string | null;
  billing?: LicenseBilling | null;
}

/** Shape check on what the licence site sent, so a bad payload stores nothing. */
export function parseLicenseBilling(raw: unknown): LicenseBilling | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.length <= 64 ? v : null);
  const date = (v: unknown) => {
    const s = str(v);
    return s && Number.isFinite(Date.parse(s)) ? s : null;
  };
  const status = str(b.status);
  if (!status) return null;
  const interval = ['day', 'week', 'month', 'year'].includes(b.interval as string)
    ? (b.interval as LicenseBilling['interval'])
    : null;
  return {
    status,
    cancelling: b.cancelling === true,
    endsAt: date(b.endsAt),
    currentPeriodEnd: date(b.currentPeriodEnd),
    trialEnd: date(b.trialEnd),
    amount: typeof b.amount === 'number' && Number.isFinite(b.amount) ? b.amount : null,
    currency: str(b.currency),
    interval,
    ...(b.paymentProcessing === true && { paymentProcessing: true as const }),
  };
}

/**
 * Stripe still holds the subscription with a payment open (past_due, unpaid):
 * declined, or still processing at the bank. Either way a new checkout would
 * bill a second subscription beside it.
 */
export function isPaymentOpenBilling(billing: LicenseBilling | null | undefined): boolean {
  return !!billing && !billing.cancelling && (billing.status === 'past_due' || billing.status === 'unpaid');
}

/**
 * A paid licence that stopped because a payment was declined while Stripe
 * still holds the subscription (past_due, unpaid). Fixed by updating the card,
 * not by buying again: a new checkout would bill a second subscription beside
 * the one Stripe keeps retrying. Not while the bank is still processing the
 * payment: nothing was declined and there is nothing to update.
 */
export function isPaymentFailedBilling(billing: LicenseBilling | null | undefined): boolean {
  return isPaymentOpenBilling(billing) && !billing?.paymentProcessing;
}

/** Stripe subscription states in which Stripe may still collect a payment. */
const LIVE_SUBSCRIPTION_STATUSES = ['past_due', 'unpaid', 'trialing', 'active'] as const;

/** A period end is re-checked once it is at least this old, so Stripe has acted on it. */
const BOUNDARY_SETTLE_MS = 15 * 60 * 1000;
/**
 * Re-checked until a verification this long after the period end: Stripe
 * charges the invoice of a trial end or renewal about an hour after it
 * creates it, so a check at +15 minutes can still see the old state.
 */
const BOUNDARY_RECHECK_MS = 2 * 60 * 60 * 1000;
/** Period ends older than this are left to the daily re-verification. */
const BOUNDARY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an active paid licence is due a re-verification because its card
 * trial or billing period ended (or its subscription was set to end) a little
 * while ago, and it has not been verified since the outcome is known.
 *
 * The daily re-verification alone left a card trial that was cancelled, or
 * whose first charge was declined, working for 6 to 18 hours after the site
 * had revoked it (22 Oct 2026). Only the timing changes: whether the licence
 * stays (a failed renewal keeps its 7-day grace) is still the licence site's
 * answer.
 */
export function periodEndCheckDue(
  billing: unknown,
  lastVerifiedAt: Date | null,
  now: Date = new Date(),
): boolean {
  const b = parseLicenseBilling(billing);
  if (!b) return false;
  return [b.trialEnd, b.currentPeriodEnd, b.endsAt].some((iso) => {
    if (!iso) return false;
    const end = Date.parse(iso);
    const age = now.getTime() - end;
    if (age < BOUNDARY_SETTLE_MS || age > BOUNDARY_WINDOW_MS) return false;
    return !lastVerifiedAt || lastVerifiedAt.getTime() < end + BOUNDARY_RECHECK_MS;
  });
}

/**
 * A workspace licence that means the workspace pays, or is about to: a paid
 * licence (not a trial or community licence) that is active (a card trial included: it is a 'starter' or 'team'
 * licence while Stripe says trialing), or one stopped on a declined card
 * while Stripe still retries its subscription, or on a payment the bank is
 * still processing (isPaymentOpenBilling).
 *
 * The billing of any other stopped licence is a snapshot taken before it
 * stopped (until 15 Oct 2026 the site sent none for invalid licences), so a
 * revoked licence whose snapshot still says trialing does not count.
 */
export function isLivePaidLicence(
  licence: { plan: string; status: string; expiresAt: Date | null; billing?: unknown },
  now: Date = new Date(),
): boolean {
  // Neither is paid; a community licence is not a Cloud plan at all.
  if (licence.plan === 'trial' || licence.plan === 'community') return false;
  if (licence.status === 'active') return !licence.expiresAt || licence.expiresAt.getTime() > now.getTime();
  return isPaymentOpenBilling(parseLicenseBilling(licence.billing));
}

/** Answer of LicenseService.workspacesWithPaidPlan. */
export interface PaidPlanCheck {
  /** Workspaces that pay or are about to (see workspacesWithPaidPlan). */
  paid: Set<string>;
  /** Workspaces the licence site could not answer for: decide nothing yet. */
  unknown: Set<string>;
}

/** Billing-portal flows the app can open directly. */
export type BillingPortalFlow = 'cancel' | 'payment_method_update';

export interface RemoteVerifyResponse {
  valid: boolean;
  plan?: string;
  features?: Record<string, any>;
  expiresAt?: string;
  error?: string;
  /** Set while a paid licence's renewal payment is failing. */
  paymentIssue?: boolean;
  /** End of the payment grace period (also returned as expiresAt). */
  graceUntil?: string;
  /**
   * The subscription's state (Cloud, service token, licences with a
   * subscription). Also sent for an invalid licence, so a declined card can be
   * told apart from a cancelled subscription.
   */
  billing?: unknown;
}

/**
 * The licence site grants one trial per address. Asked again for an address
 * whose trial has already ended, it hands that old trial back, expired.
 */
/** The workspace was made for a returning account: no free trial (workspace-without-trial.ts). */
export class NoFreeTrialError extends Error {
  constructor() {
    super('This workspace has no free trial. Choose a plan to use it.');
    this.name = 'NoFreeTrialError';
  }
}

export class TrialAlreadyEndedError extends Error {
  constructor() {
    super('The free trial for this email has already ended. Choose a plan to continue.');
    this.name = 'TrialAlreadyEndedError';
  }
}

@Injectable()
export class LicenseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LicenseService.name);
  private readonly apiBase = LICENSE_API_URL;
  private reverifyTimer: NodeJS.Timeout | null = null;
  private unclaimedTimer: NodeJS.Timeout | null = null;
  /** A binding run is in progress: the minute sweep and the hourly cron never overlap. */
  private bindingUnclaimed = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly siteSettings: SiteSettingsService,
    private readonly deployment: DeploymentService,
  ) {}

  async onModuleInit() {
    await this.ensureInstanceId();
    if (!runsBackgroundJobs()) return;
    await this.verifyOnStartup();
    // A self-hosted instance can run for months without a restart; without
    // this, a cancelled or renewed licence would only be noticed at the next
    // one. verifyOnStartup skips keys verified in the last 24 hours.
    if (!this.deployment.isCloud()) {
      this.reverifyTimer = setInterval(() => void this.verifyOnStartup(), 6 * 60 * 60 * 1000);
      this.reverifyTimer.unref();
    }
    // Cloud: a paid licence whose buyer's browser did not come back to the
    // activation page is bound within a couple of minutes, not at the next
    // hourly cron (license-unclaimed.ts).
    if (this.deployment.isCloud()) {
      this.unclaimedTimer = setInterval(
        () => void this.bindUnclaimedPaidLicences(new Date(), { quiet: true }).catch(() => undefined),
        UNCLAIMED_SWEEP_MS,
      );
      this.unclaimedTimer.unref();
    }
  }

  onModuleDestroy() {
    if (this.reverifyTimer) clearInterval(this.reverifyTimer);
    if (this.unclaimedTimer) clearInterval(this.unclaimedTimer);
    for (const timer of this.signupTrialRetries.values()) clearTimeout(timer);
    this.signupTrialRetries.clear();
  }

  // ── Instance ID ────────────────────────────────────────────────────────────

  async ensureInstanceId(): Promise<string> {
    let instanceId = await this.siteSettings.get('instance_id');
    if (!instanceId) {
      instanceId = crypto.randomUUID();
      await this.siteSettings.set('instance_id', instanceId);
      this.logger.log(`Generated instance ID: ${instanceId}`);
    }
    return instanceId;
  }

  async getInstanceId(): Promise<string> {
    return (await this.siteSettings.get('instance_id')) || (await this.ensureInstanceId());
  }

  // ── Stripe Billing Portal ──────────────────────────────────────────────────

  /**
   * Create a Stripe Billing Portal session for the org's active license so the
   * user can manage payment method, invoices, or cancel their subscription.
   * We hold only the license key locally; the licensing site (which owns the
   * Stripe customer/subscription mapping) mints the actual portal URL.
   *
   * A workspace whose paid licence stopped on a declined card has no active
   * paid licence, only the subscription Stripe keeps retrying: the portal
   * opens for that one, so the card can be updated.
   */
  async createBillingPortalSession(
    organizationId: string,
    returnUrl?: string,
    /**
     * 'cancel' opens Stripe's cancellation page directly;
     * 'payment_method_update' the page to add a card.
     */
    flow?: BillingPortalFlow,
  ): Promise<{ url: string }> {
    const current = await this.getCurrentLicense(organizationId);
    const license =
      current && current.plan !== 'trial'
        ? current
        : ((await this.getPaymentFailedLicense(organizationId)) ?? current);
    if (!license?.licenseKey) {
      throw new Error('No active license for this organization.');
    }
    try {
      // The licence API opens a portal only for this server, by its service
      // token: a licence key alone is not a billing credential. What makes it
      // safe to hand back a URL here is that the key is the one bound to the
      // signed-in admin's own workspace.
      // Cancelling: whether the workspace ever made a successful tool call,
      // so the licence site can pick the retention offer (a discount means
      // little to a card trial that never got a call through).
      const usage = flow === 'cancel' ? await this.cancellationUsage(organizationId) : null;
      const { data } = await axios.post(
        `${this.apiBase}/api/billing/portal`,
        { licenseKey: license.licenseKey, returnUrl, ...(flow && { flow }), ...(usage && { usage }) },
        { timeout: 15000, headers: this.serviceHeaders() },
      );
      if (!data?.url) throw new Error('No portal URL returned.');
      // The licence page re-verifies when the admin comes back from the
      // portal, at most once a minute (refreshLicense). An admin who opened
      // the page, upgraded and came back inside that minute had the refresh
      // skipped and kept the old plan until the next daily check. Opening the
      // portal starts the window over, so the return visit always refreshes.
      this.lastRefresh.delete(organizationId);
      return { url: data.url as string };
    } catch (err: any) {
      const msg =
        err?.response?.data?.error ||
        err?.message ||
        'Failed to open the billing portal.';
      this.logger.warn(`Billing portal request failed: ${msg}`);
      throw new Error(msg);
    }
  }

  // ── Data Processing Agreement (Cloud) ──────────────────────────────────────

  /**
   * A one-hour link to the self-service DPA on the licence site (Cloud only;
   * the controller checks the deployment mode). Everything about the
   * agreement — the text, the acceptance record, the PDF, the email — lives
   * on the licence site; this server only vouches, with its service token,
   * that the signed-in admin belongs to the workspace the key is bound to.
   * Paid plans only: a trial gets no DPA.
   */
  async createDpaLink(organizationId: string, userId: string, locale?: string): Promise<{ url: string }> {
    const license = await this.getCurrentLicense(organizationId);
    if (!license?.licenseKey || license.plan === 'trial' || license.plan === 'community') {
      throw new Error('The Data Processing Agreement comes with paid plans.');
    }
    const [org, admin] = await Promise.all([
      this.prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true } }),
    ]);
    if (!admin?.email) throw new Error('No user for this session.');
    try {
      const { data } = await axios.post(
        `${this.apiBase}/api/dpa/session`,
        {
          licenseKey: license.licenseKey,
          organizationId,
          workspaceName: org?.name ?? undefined,
          email: admin.email,
          name: admin.name ?? undefined,
          ...(locale && { locale }),
        },
        { timeout: 15000, headers: this.serviceHeaders() },
      );
      if (!data?.url) throw new Error('No DPA link returned.');
      return { url: data.url as string };
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || 'Failed to open the DPA page.';
      this.logger.warn(`DPA link request failed: ${msg}`);
      throw new Error(msg);
    }
  }

  // ── Stripe Checkout (Cloud) ────────────────────────────────────────────────

  /**
   * Ask the licence site for a one-time Stripe Checkout URL (Cloud only; the
   * caller checks the deployment mode). The licence site owns Stripe; it
   * accepts this call only with our service token, so the email and workspace
   * in the payload are the ones this server vouches for.
   *
   * A user is waiting on the other end, so the retry is short: one more try
   * on throttling, an upstream fault or no answer at all. A duplicate intent
   * is harmless (it simply expires unused). Every failure comes out as a
   * CheckoutUnavailableError; the upstream detail stays in our log.
   */
  /**
   * Cloud: when the workspace made its first successful tool call (null if
   * never), read from OrgSettings or, for a workspace whose first success was
   * not recorded there, the earlier of its members' first-success stamps and
   * its oldest SUCCESS row. The rows alone are not enough: Cloud deletes them
   * after INVOCATION_RETENTION_DAYS, and a paying workspace would look
   * never used (first-success-markers.ts). Null as a whole on self-hosted or
   * when the lookup fails, so the licence site treats the use as unknown and
   * cancelling never waits on it.
   */
  private async cancellationUsage(
    organizationId: string,
  ): Promise<{ firstSuccessfulCallAt: string | null } | null> {
    if (!this.deployment.isCloud()) return null;
    try {
      const stored = await storedFirstSuccessAt(this.prisma, organizationId);
      if (stored) return { firstSuccessfulCallAt: stored.toISOString() };
      const [members, first] = await Promise.all([
        membersFirstSuccessAt(this.prisma, organizationId),
        this.prisma.toolInvocation.findFirst({
          where: { organizationId, status: 'SUCCESS' },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
      ]);
      const earliest = earliestDate(members, first?.createdAt);
      return { firstSuccessfulCallAt: earliest?.toISOString() ?? null };
    } catch (err: any) {
      this.logger.warn(`Usage lookup for the cancellation of org ${organizationId} failed: ${err?.message ?? err}`);
      return null;
    }
  }

  async createCheckoutIntent(payload: CheckoutIntentPayload): Promise<{ url: string; trial: boolean }> {
    const headers = this.serviceHeaders();
    if (!headers['x-amcp-service-token']) {
      this.logger.error('Checkout link requested but LICENSE_SERVICE_TOKEN is not set.');
      throw new CheckoutUnavailableError('Licence service token is not configured');
    }

    let lastErr: any;
    for (let attempt = 1; attempt <= CHECKOUT_RETRY_ATTEMPTS; attempt++) {
      try {
        const { data } = await axios.post(`${this.apiBase}/api/stripe/checkout-intent`, payload, {
          timeout: 10000,
          headers,
        });
        const url = typeof data?.url === 'string' ? data.url : '';
        if (!/^https?:\/\//i.test(url)) {
          throw new CheckoutUnavailableError('Checkout intent answered without a URL');
        }
        // The site says whether it granted the card trial: an address that had
        // a subscription before is charged today even when a trial was asked.
        return { url, trial: !!payload.trialEnd && data?.trial === true };
      } catch (err: any) {
        lastErr = err;
        if (
          err instanceof CheckoutUnavailableError ||
          attempt === CHECKOUT_RETRY_ATTEMPTS ||
          !this.isRetriableLicenseError(err)
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, trialRetryBaseMs()));
      }
    }

    if (lastErr instanceof CheckoutUnavailableError) {
      this.logger.warn(`Checkout intent failed: ${lastErr.message}`);
      throw lastErr;
    }
    const status: number | undefined = lastErr?.response?.status;
    const detail = lastErr?.response?.data?.error || lastErr?.message || 'no response';
    this.logger.warn(
      `Checkout intent failed (${status ?? lastErr?.code ?? 'no response'}) for org ${payload.organizationId}: ${detail}`,
    );
    throw new CheckoutUnavailableError(`Checkout intent failed: ${detail}`, status);
  }

  // ── Community License Request (sends key via email) ───────────────────────

  async requestCommunityLicense(
    email: string,
    name: string,
  ): Promise<{ success: boolean; message: string }> {
    const instanceId = await this.getInstanceId();

    try {
      // Normalised: the licence site keys one licence per address, and
      // `Name@Example.com` is the same inbox as `name@example.com`.
      await axios.post(
        `${this.apiBase}/api/license/register`,
        { email: normalizeEmail(email), name, instanceId },
        { timeout: 10000 },
      );

      return {
        success: true,
        message: `License key sent to ${email}`,
      };
    } catch (err: any) {
      if (err.response?.status === 409) {
        throw new Error('A community license already exists for this email. Check your inbox.');
      }
      if (err.response?.status === 429) {
        throw new Error('Too many requests. Please try again later.');
      }
      this.logger.warn(`Remote license registration failed: ${err.message}`);
      throw new Error('Failed to register license. Please try again later.');
    }
  }

  // ── Cloud Trial License ──────────────────────────────────────────────────

  /**
   * Headers that mark a call as coming from this server rather than from a
   * browser. The licence API rate-limits anonymous callers per IP, and every
   * cloud trial request leaves from the same IP, so without this header the
   * whole cloud shares one small bucket and signups silently lose their trial.
   * Unset in self-hosted installs, where the public limit is the right one.
   */
  private serviceHeaders(): Record<string, string> {
    return licenseServiceHeaders();
  }

  /** Retry only what can succeed on a second try: throttling, upstream faults, no answer at all. */
  private isRetriableLicenseError(err: any): boolean {
    const status = err?.response?.status;
    if (status === undefined) return true; // timeout, DNS, connection reset
    return status === 429 || status >= 500;
  }

  private async postTrialWithRetry(
    payload: { email: string; name: string; instanceId: string },
    attempts = TRIAL_RETRY_ATTEMPTS,
  ): Promise<any> {
    let lastErr: any;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const { data } = await axios.post(`${this.apiBase}/api/license/trial`, payload, {
          timeout: 10000,
          headers: this.serviceHeaders(),
        });
        if (attempt > 1) {
          this.logger.log(`Trial licence obtained for ${maskEmail(payload.email)} on attempt ${attempt}.`);
        }
        return data;
      } catch (err: any) {
        lastErr = err;
        if (attempt === attempts || !this.isRetriableLicenseError(err)) break;
        // Exponential with jitter: several verifications can land together and
        // retrying them in lockstep just rebuilds the burst that failed.
        const base = trialRetryBaseMs();
        const delay = base * 2 ** (attempt - 1) + Math.floor(Math.random() * (base / 2));
        this.logger.warn(
          `Trial licence attempt ${attempt} for ${maskEmail(payload.email)} failed (${err?.response?.status ?? err.code ?? 'no response'}), retrying in ${delay}ms.`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastErr;
  }

  async requestTrialLicense(
    email: string,
    name: string,
    organizationId?: string,
    /** `attempts`: how many times to ask the licence site before giving up (default 3). */
    opts: { attempts?: number } = {},
  ): Promise<{ licenseKey: string; plan: string; expiresAt: string; trialDaysLeft: number }> {
    if (organizationId && this.deployment.isCloud() && (await isWithoutTrial(this.prisma, organizationId))) {
      throw new NoFreeTrialError();
    }
    const instanceId = await this.getInstanceId();

    try {
      // Normalised: the licence site grants one trial per address, and an
      // account stored with capitals must not count as a different one.
      const data = await this.postTrialWithRetry(
        { email: normalizeEmail(email), name, instanceId },
        opts.attempts,
      );
      if (!data?.licenseKey) {
        // The licence API hands the key back only to this server, by its
        // service token; anyone else is told it went by email. Without a key
        // there is nothing to activate here.
        this.logger.error(
          'Trial request answered without a licence key: LICENSE_SERVICE_TOKEN is missing or not accepted by the licence API.',
        );
        throw new Error('Trial licence API did not return a key');
      }

      // An address that already had a trial gets that trial back, and it may
      // have ended. Store it as expired, not active: the workspace then shows
      // "trial ended" with the plans, and the repair cron does not ask again.
      const expiresAt = new Date(data.expiresAt);
      const ended = expiresAt.getTime() <= Date.now();
      const status = ended ? 'expired' : 'active';

      // Auto-activate the trial key locally
      await this.prisma.license.upsert({
        where: { licenseKey: data.licenseKey },
        update: {
          plan: 'trial',
          status,
          features: data.features || undefined,
          expiresAt,
          lastVerifiedAt: new Date(),
          instanceId,
          organizationId: organizationId || undefined,
        },
        create: {
          licenseKey: data.licenseKey,
          plan: 'trial',
          status,
          features: data.features || undefined,
          expiresAt,
          lastVerifiedAt: new Date(),
          instanceId,
          organizationId: organizationId || undefined,
        },
      });

      if (ended) {
        this.logger.log(`Trial for ${maskEmail(email)} had already ended; stored as expired.`);
        throw new TrialAlreadyEndedError();
      }

      // Self-hosted = single tenant, the instance-wide pointer is meaningful.
      // Cloud = multi tenant, a global pointer would let one org's verify
      // resolve to another org's key, so we skip the write.
      if (!this.deployment.isCloud()) {
        await this.siteSettings.set('license_key', data.licenseKey);
      }

      return {
        licenseKey: data.licenseKey,
        plan: data.plan,
        expiresAt: data.expiresAt,
        trialDaysLeft: data.trialDaysLeft,
      };
    } catch (err: any) {
      if (err instanceof TrialAlreadyEndedError) throw err;
      if (err.response?.status === 409) {
        throw new Error('A trial license already exists for this email.');
      }
      if (err.response?.status === 429) {
        throw new Error('Too many requests. Please try again later.');
      }
      this.logger.warn(`Trial license request failed: ${err.message}`);
      throw new Error('Failed to start trial. Please try again later.');
    }
  }

  // ── Trial at sign-up (Cloud) ──────────────────────────────────────────────

  /** Workspaces whose trial is being asked for again in the background. */
  private readonly signupTrialRetries = new Map<string, NodeJS.Timeout>();

  /**
   * The trial of a new Cloud workspace, asked for while its user waits at
   * sign-up (email verification, social sign-up).
   *
   * One attempt, so the wait is 10 seconds at most. When it fails, the same
   * error is thrown as from requestTrialLicense, and the trial is asked for
   * again in the background (SIGNUP_TRIAL_RETRY_DELAYS_MS), so the workspace
   * usually has it within a minute instead of at the next hourly
   * repairMissingTrials run. The retries live in memory: a restart drops
   * them, and the hourly run still covers that workspace.
   */
  async requestTrialAtSignup(
    email: string,
    name: string,
    organizationId: string,
  ): Promise<{ licenseKey: string; plan: string; expiresAt: string; trialDaysLeft: number }> {
    try {
      return await this.requestTrialLicense(email, name, organizationId, { attempts: 1 });
    } catch (err) {
      // A trial that has already ended is stored as expired, and a workspace
      // without a free trial never gets one: nothing to retry.
      if (!(err instanceof TrialAlreadyEndedError) && !(err instanceof NoFreeTrialError)) {
        this.retrySignupTrialLater({ email, name, organizationId }, 0);
      }
      throw err;
    }
  }

  private retrySignupTrialLater(
    user: { email: string; name: string; organizationId: string },
    attempt: number,
  ): void {
    if (!this.deployment.isCloud()) return;
    // One chain of retries per workspace, however often sign-up is repeated.
    if (attempt === 0 && this.signupTrialRetries.has(user.organizationId)) return;
    const delay = SIGNUP_TRIAL_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
      this.signupTrialRetries.delete(user.organizationId);
      this.logger.warn(
        `Trial for org ${user.organizationId} (${maskEmail(user.email)}) still missing after ${attempt} background retries; left to the hourly repair.`,
      );
      return;
    }
    const timer = setTimeout(() => void this.runSignupTrialRetry(user, attempt), delay);
    // Never keep the process alive for a retry.
    timer.unref();
    this.signupTrialRetries.set(user.organizationId, timer);
  }

  private async runSignupTrialRetry(
    user: { email: string; name: string; organizationId: string },
    attempt: number,
  ): Promise<void> {
    try {
      // The workspace may have been deleted, or have got a licence another
      // way in the meantime (the wall's "Start trial", a checkout, the repair).
      const workspace = await this.prisma.organization.findUnique({
        where: { id: user.organizationId },
        select: { id: true, licenses: { select: { id: true }, take: 1 } },
      });
      if (!workspace || workspace.licenses.length > 0) {
        this.signupTrialRetries.delete(user.organizationId);
        return;
      }
      await this.requestTrialLicense(user.email, user.name, user.organizationId, { attempts: 1 });
      this.signupTrialRetries.delete(user.organizationId);
      this.logger.log(
        `Trial for org ${user.organizationId} (${maskEmail(user.email)}) obtained by background retry ${attempt + 1}.`,
      );
    } catch (err: any) {
      if (err instanceof TrialAlreadyEndedError || err instanceof NoFreeTrialError) {
        this.signupTrialRetries.delete(user.organizationId);
        return;
      }
      this.retrySignupTrialLater(user, attempt + 1);
    }
  }

  /**
   * Cloud self-heal: hand a trial to every verified user whose workspace ended
   * up with no licence at all.
   *
   * Activation on email verification is best-effort by design (verification
   * must succeed even if the licence API is down), and the licence wall's
   * "Start trial" button only helps a user who notices it. Between the two,
   * 131 verified users had been left with no licence by 2026-09-16, most of
   * them because the licence API rate-limited the whole cloud to three trials
   * an hour. This pass closes that gap for good: whatever the reason a trial
   * went missing, the next cron run picks it up.
   *
   * Bounded per run and paced, because it talks to a remote API and a
   * thundering herd is what created the backlog in the first place.
   */
  async repairMissingTrials(
    limit = 25,
  ): Promise<{ examined: number; repaired: number; failed: number }> {
    const out = { examined: 0, repaired: 0, failed: 0 };
    if (!this.deployment.isCloud()) return out;

    // Left out of the query, not skipped in the loop: they stay without a
    // licence for good and would fill the batch.
    const withoutTrial = await workspacesWithoutTrial(this.prisma);
    const candidates = await this.prisma.user.findMany({
      where: {
        emailVerified: true,
        organizationId: { not: null, ...(withoutTrial.length > 0 && { notIn: withoutTrial }) },
        organization: { licenses: { none: {} } },
      },
      select: { id: true, email: true, name: true, organizationId: true },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    for (const user of candidates) {
      out.examined++;
      try {
        await this.requestTrialLicense(
          user.email,
          user.name || user.email,
          user.organizationId ?? undefined,
        );
        out.repaired++;
        this.logger.log(`Repaired missing trial for org ${user.organizationId} (${maskEmail(user.email)}).`);
      } catch (err: any) {
        out.failed++;
        this.logger.warn(`Trial repair failed for ${maskEmail(user.email)}: ${err.message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (out.examined > 0) {
      this.logger.log(
        `Trial repair: examined=${out.examined} repaired=${out.repaired} failed=${out.failed}`,
      );
    }
    return out;
  }

  /**
   * Re-verify the cloud's paid licences against the licence server.
   *
   * Until now a paid licence was verified once, when it was activated, and
   * never again: a subscription that was cancelled or stopped being paid on
   * Stripe stayed `active` here for good. Runs from the onboarding cron
   * (hourly on the Cloud host) and picks the licences not verified in the
   * last 20 hours, so each one is checked about once a day, plus the active
   * ones whose trial or billing period ended in the last day
   * (periodEndCheckDue), so those are checked within about an hour of it.
   *
   * verifyLicense writes the outcome: a revoked or expired licence stops being
   * `active`; one whose renewal is failing stays active with expiresAt set to
   * the end of its grace period, which the licence guard enforces. A licence
   * server that cannot be reached changes nothing, and the licence is retried
   * on the next run.
   */
  async reverifyPaidLicenses(
    limit = 50,
  ): Promise<{ checked: number; deactivated: number; inGrace: number; unreachable: number }> {
    const out = { checked: 0, deactivated: 0, inGrace: 0, unreachable: 0 };
    if (!this.deployment.isCloud()) return out;

    const due = await this.prisma.license.findMany({
      where: {
        plan: { not: 'trial' },
        AND: [
          {
            OR: [
              { status: 'active' },
              // Stopped while its subscription was still live (a declined
              // card): Stripe keeps retrying, and the licence comes back when
              // a retry goes through. Checked until the site reports the
              // subscription ended. Snapshots taken before the site reported
              // billing for invalid licences still say trialing or active.
              ...LIVE_SUBSCRIPTION_STATUSES.map((status) => ({
                status: { in: ['revoked', 'expired'] },
                billing: { path: ['status'], equals: status },
              })),
            ],
          },
          {
            OR: [
              { lastVerifiedAt: null },
              { lastVerifiedAt: { lt: new Date(Date.now() - 20 * 60 * 60 * 1000) } },
            ],
          },
        ],
      },
      select: { licenseKey: true, organizationId: true, status: true },
      orderBy: { lastVerifiedAt: { sort: 'asc', nulls: 'first' } },
      take: limit,
    });

    // Active paid licences whose trial or billing period has just ended go
    // first, whatever their last verification: the cron runs hourly, so a
    // cancelled or declined card trial stops within about an hour instead of
    // at the next daily check. Few licences have a period end in any given
    // day, so the boundary test runs here rather than as a JSON query.
    const now = new Date();
    const active = await this.prisma.license.findMany({
      where: {
        plan: { not: 'trial' },
        status: 'active',
        billing: { not: Prisma.DbNull },
      },
      select: { licenseKey: true, organizationId: true, status: true, billing: true, lastVerifiedAt: true },
    });
    const atPeriodEnd = (active ?? [])
      .filter((l) => periodEndCheckDue(l.billing, l.lastVerifiedAt, now))
      .map(({ licenseKey, organizationId, status }) => ({ licenseKey, organizationId, status }));
    const queued = new Set<string>();
    const batch = [...atPeriodEnd, ...due].filter((l) => {
      if (queued.has(l.licenseKey)) return false;
      queued.add(l.licenseKey);
      return true;
    }).slice(0, limit);

    for (const { licenseKey, organizationId, status } of batch) {
      out.checked++;
      const result = await this.verifyLicense(licenseKey, organizationId ?? undefined);
      if (status !== 'active') {
        // A payment-failed licence: still blocked, or back after a retry.
        if (result.valid) {
          this.logger.log(`Licence ${licenseKey.slice(0, 9)}… (org ${organizationId}) is active again.`);
        } else if (result.error === 'Verification service unreachable') {
          out.unreachable++;
        }
      } else if (result.valid) {
        if (result.paymentIssue) {
          out.inGrace++;
          this.logger.warn(
            `Licence ${licenseKey.slice(0, 9)}… (org ${organizationId}) has a failing payment; allowed until ${result.graceUntil}.`,
          );
        }
      } else if (result.error === 'Verification service unreachable') {
        out.unreachable++;
      } else {
        out.deactivated++;
        this.logger.warn(
          `Licence ${licenseKey.slice(0, 9)}… (org ${organizationId}) deactivated: ${result.error}.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (out.checked > 0) {
      this.logger.log(
        `Licence re-verification: checked=${out.checked} deactivated=${out.deactivated} ` +
          `inGrace=${out.inGrace} unreachable=${out.unreachable}`,
      );
    }
    return out;
  }

  /**
   * Bind paid Cloud licences that never reached a workspace (see
   * license-unclaimed.ts). Runs every minute on the Cloud (quiet: only a run
   * that binds or fails a licence is logged) and from the onboarding cron
   * (hourly, the full summary). One run at a time: a call while another is in
   * progress returns at once with nothing done.
   *
   * The licence site lists them; each one is bound like a key the
   * customer pasted (setLicenseKey) to:
   *   - the workspace the checkout named, if it still exists; otherwise
   *   - the workspace of the verified account with the licence's address, if
   *     that account is the workspace's administrator.
   *
   * A workspace that already holds a live paid licence is left alone: that is
   * a second subscription, which the licence site already reports to us, and
   * a person decides which one to keep. A key bound here to the same workspace
   * whose activation never reached the site is activated again.
   */
  async bindUnclaimedPaidLicences(
    now: Date = new Date(),
    opts: { quiet?: boolean } = {},
  ): Promise<{ listed: number; bound: number; skipped: number; failed: number }> {
    const out = { listed: 0, bound: 0, skipped: 0, failed: 0 };
    if (!this.deployment.isCloud()) return out;
    const headers = this.serviceHeaders();
    if (!headers['x-amcp-service-token']) return out;
    if (this.bindingUnclaimed) return out;
    this.bindingUnclaimed = true;
    try {
      return await this.bindUnclaimedOnce(now, headers, !!opts.quiet, out);
    } finally {
      this.bindingUnclaimed = false;
    }
  }

  private async bindUnclaimedOnce(
    now: Date,
    headers: Record<string, string>,
    quiet: boolean,
    out: { listed: number; bound: number; skipped: number; failed: number },
  ): Promise<{ listed: number; bound: number; skipped: number; failed: number }> {
    // The minute sweep keeps its warnings for the hourly run: the same
    // site outage or the same second subscription would otherwise be logged
    // sixty times an hour.
    const warn = (msg: string) => (quiet ? this.logger.debug(msg) : this.logger.warn(msg));

    let licences: UnclaimedLicence[] | null;
    try {
      const { data } = await axios.post(`${this.apiBase}/api/license/unclaimed`, {}, { timeout: 15000, headers });
      licences = parseUnclaimedLicences(data);
    } catch (err: any) {
      warn(`Unclaimed licence check failed (${err?.response?.status ?? 'no response'}): ${err?.message ?? err}`);
      return out;
    }
    if (!licences) {
      warn('Unclaimed licence check: the licence site sent no list.');
      return out;
    }

    // Skips per reason, for the summary line: the per-licence lines are debug
    // for the reasons that only wait for the customer, so without this the
    // hourly line says how many were skipped but not why.
    const skipReasons = new Map<UnclaimedSkipReason, number>();
    for (const licence of licences) {
      // Too fresh: the buyer's browser may still be on its way back.
      if (!isSettled(licence, now)) continue;
      out.listed++;
      const result = await this.bindListedLicence(licence, now, warn);
      if (result === 'bound') out.bound++;
      else if (result === 'failed') out.failed++;
      else {
        out.skipped++;
        skipReasons.set(result.skip, (skipReasons.get(result.skip) ?? 0) + 1);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (out.listed > 0 && (!quiet || out.bound > 0 || out.failed > 0)) {
      this.logger.log(
        `Unclaimed licences: listed=${out.listed} bound=${out.bound} skipped=${out.skipped}` +
          formatSkipReasons(skipReasons) +
          ` failed=${out.failed}`,
      );
    }
    return out;
  }

  /** Binds one listed licence to its workspace; says why when it is left alone. */
  private async bindListedLicence(
    licence: UnclaimedLicence,
    now: Date,
    warn: (msg: string) => void,
  ): Promise<'bound' | 'failed' | { skip: UnclaimedSkipReason }> {
    const tail = licence.key.slice(-4);
    try {
      const target = await this.unclaimedLicenceTarget(licence, now);
      if ('skip' in target) {
        const log = `Unclaimed licence …${tail} (${maskEmail(licence.email)}) left unbound: ${target.skip}.`;
        if (target.skip === 'already_paid' || target.skip === 'bound_elsewhere') warn(log);
        else this.logger.debug(log);
        return { skip: target.skip };
      }
      if (target.retryActivation) {
        if (!(await this.activateLicense(licence.key, target.organizationId))) return 'failed';
      } else {
        await this.setLicenseKey(licence.key, target.organizationId);
      }
      this.logger.log(
        `Bound paid licence …${tail} (${licence.plan}, ${maskEmail(licence.email)}) to workspace ${target.organizationId}.`,
      );
      return 'bound';
    } catch (err: any) {
      this.logger.warn(`Could not bind unclaimed licence …${tail}: ${err?.message ?? err}`);
      return 'failed';
    }
  }

  /** When each workspace last asked the licence site for its own purchase. */
  private readonly workspaceClaims = new Map<string, number>();

  /**
   * Binds the paid licence a workspace just bought, without the two-minute
   * wait of the sweep (bindUnclaimedPaidLicences).
   *
   * That wait gives the buyer's browser time to come back signed in and bind
   * the licence itself. A checkout opened from the no-login reactivation page
   * never does: its buyer comes back to that page, which calls this. Until
   * 17 Nov 2026 they waited for the sweep, a median of 145 seconds and never
   * under two minutes, while a purchase from the app's wall was active in 6:
   * a buyer who went straight back to the chat was refused again.
   *
   * The licence site is asked for this workspace's unactivated licences only,
   * and only those that name it are bound: an older site, which ignores the
   * workspace and answers with its settled list, changes nothing here. One
   * request per workspace every WORKSPACE_CLAIM_MIN_INTERVAL_MS, whatever the
   * page does.
   */
  async claimPaidLicenceFor(organizationId: string, now: Date = new Date()): Promise<boolean> {
    if (!this.deployment.isCloud()) return false;
    const headers = this.serviceHeaders();
    if (!headers['x-amcp-service-token']) return false;

    const last = this.workspaceClaims.get(organizationId);
    if (last !== undefined && now.getTime() - last < WORKSPACE_CLAIM_MIN_INTERVAL_MS) return false;
    for (const [org, at] of this.workspaceClaims) {
      if (now.getTime() - at >= WORKSPACE_CLAIM_MIN_INTERVAL_MS) this.workspaceClaims.delete(org);
    }
    this.workspaceClaims.set(organizationId, now.getTime());

    let licences: UnclaimedLicence[] | null;
    try {
      const { data } = await axios.post(
        `${this.apiBase}/api/license/unclaimed`,
        { organizationId },
        { timeout: 10000, headers },
      );
      licences = parseUnclaimedLicences(data);
    } catch (err: any) {
      this.logger.debug(`Licence claim for workspace ${organizationId} failed: ${err?.message ?? err}`);
      return false;
    }
    let bound = false;
    for (const licence of licences ?? []) {
      if (licence.organizationId !== organizationId) continue;
      const result = await this.bindListedLicence(licence, now, (msg) => this.logger.warn(msg));
      if (result === 'bound') bound = true;
    }
    return bound;
  }

  /** Where an unclaimed licence goes, or why it stays where it is. */
  private async unclaimedLicenceTarget(
    licence: UnclaimedLicence,
    now: Date,
  ): Promise<{ organizationId: string; retryActivation: boolean } | { skip: UnclaimedSkipReason }> {
    let organizationId: string | null = null;
    if (licence.organizationId) {
      const org = await this.prisma.organization.findUnique({
        where: { id: licence.organizationId },
        select: { id: true },
      });
      if (!org) return { skip: 'no_workspace' };
      organizationId = org.id;
    } else {
      const user = await this.prisma.user.findFirst({
        where: {
          email: { equals: licence.email, mode: 'insensitive' },
          emailVerified: true,
          organizationId: { not: null },
        },
        select: { role: true, organizationId: true },
      });
      if (!user?.organizationId) return { skip: 'no_account' };
      if (user.role !== 'ADMIN') return { skip: 'not_admin' };
      organizationId = user.organizationId;
    }

    const local = await this.prisma.license.findUnique({
      where: { licenseKey: licence.key },
      select: { organizationId: true },
    });
    if (local?.organizationId && local.organizationId !== organizationId) return { skip: 'bound_elsewhere' };
    if (local?.organizationId === organizationId) return { organizationId, retryActivation: true };

    const paid = await this.prisma.license.findMany({
      where: { organizationId, plan: { not: 'trial' } },
      select: { plan: true, status: true, expiresAt: true, billing: true },
    });
    if (paid.some((l) => isLivePaidLicence(l, now))) return { skip: 'already_paid' };
    return { organizationId, retryActivation: false };
  }

  // ── License Activation ─────────────────────────────────────────────────────

  async activateLicense(licenseKey: string, organizationId?: string): Promise<boolean> {
    const instanceId = await this.getInstanceId();

    try {
      // On Cloud the licence API is told which workspace the key now belongs
      // to, so it can report the binding and refuse the key elsewhere. It
      // records that only from this server (service token). Self-hosted sends
      // no workspace: there, one admin owns every workspace.
      const cloudOrg = this.deployment.isCloud() ? organizationId : undefined;
      await axios.post(
        `${this.apiBase}/api/license/activate`,
        { licenseKey, instanceId, ...(cloudOrg && { organizationId: cloudOrg }) },
        { timeout: 10000, headers: this.serviceHeaders() },
      );

      await this.prisma.license.update({
        where: { licenseKey },
        data: { activatedAt: new Date(), instanceId },
      });

      return true;
    } catch (err: any) {
      this.logger.warn(`License activation failed: ${err.message}`);
      return false;
    }
  }

  // ── License Verification ───────────────────────────────────────────────────

  async verifyLicense(
    key?: string,
    organizationId?: string,
  ): Promise<RemoteVerifyResponse> {
    let licenseKey = key;

    if (!licenseKey) {
      if (this.deployment.isCloud()) {
        // Multi-tenant: only verify the key that actually belongs to the
        // requesting organization. No fallback to a global pointer.
        if (organizationId) {
          const existing = await this.prisma.license.findFirst({
            where: { organizationId },
            orderBy: { createdAt: 'desc' },
          });
          licenseKey = existing?.licenseKey;
        }
      } else {
        licenseKey = await this.siteSettings.get('license_key') || undefined;
      }
    }

    if (!licenseKey) {
      return { valid: false, error: 'No license key configured' };
    }

    // Self-hosted adds its usage counts (see usage-report.ts); Cloud never.
    const usage = await this.usageReport();
    const planBefore = await this.cloudPlanOf(organizationId);

    try {
      const { data } = await axios.get<RemoteVerifyResponse>(
        `${this.apiBase}/api/license/verify`,
        {
          // Cloud also asks for the subscription's state (trial end, set to
          // cancel, renewal date) so the app can tell the customer, and names
          // the workspace: the site refuses a self-hosted licence on a Cloud
          // workspace it is not bound to. Self-hosted never sends it.
          params: {
            key: licenseKey,
            ...(this.deployment.isCloud() && { billing: '1' }),
            ...(this.deployment.isCloud() && organizationId && { organizationId }),
            ...usage,
          },
          timeout: 10000,
          headers: this.serviceHeaders(),
        },
      );

      // Update local record
      const updateData: any = {
        lastVerifiedAt: new Date(),
      };

      if (data.valid) {
        updateData.plan = data.plan;
        updateData.features = data.features || undefined;
        updateData.expiresAt = data.expiresAt
          ? new Date(data.expiresAt)
          : null;
        updateData.status = 'active';
        const billing = parseLicenseBilling(data.billing);
        updateData.billing = billing ?? Prisma.DbNull;
      } else {
        updateData.status = data.error?.includes('revoked')
          ? 'revoked'
          : data.error?.includes('expired')
            ? 'expired'
            : 'invalid';
        // Whether the subscription behind it is still being retried (a
        // declined card) or has ended. Without an answer the last snapshot
        // stays, as before.
        const billing = parseLicenseBilling(data.billing);
        if (billing) updateData.billing = billing;
      }

      await this.prisma.license
        .update({ where: { licenseKey }, data: updateData })
        .catch(() => {
          // License may not exist locally yet
        });
      await this.announcePlanChange(organizationId, planBefore);

      return data;
    } catch (err: any) {
      this.logger.warn(`License verification failed: ${err.message}`);
      return { valid: false, error: 'Verification service unreachable' };
    }
  }

  /**
   * Usage counts for the verify call: self-hosted only, unless the operator
   * set LICENSE_USAGE_REPORT=false. A failing count never fails the
   * verification; the call then goes out without them.
   */
  private async usageReport(): Promise<UsageReport | Record<string, never>> {
    if (this.deployment.isCloud() || !usageReportEnabled()) return {};
    try {
      return await collectUsageReport(this.prisma);
    } catch (err: any) {
      this.logger.warn(`Usage counts for licence verification unavailable: ${err?.message ?? err}`);
      return {};
    }
  }

  async verifyOnStartup(): Promise<void> {
    // In cloud mode "the" instance-wide license key is meaningless — each
    // org has its own. Per-org background verification (if needed) belongs
    // elsewhere; here we only handle the self-hosted single-tenant case.
    if (this.deployment.isCloud()) return;

    try {
      const licenseKey = await this.siteSettings.get('license_key');
      if (!licenseKey) return;

      const license = await this.prisma.license.findUnique({
        where: { licenseKey },
      });

      if (!license) return;

      // Only verify if last check was >24h ago
      const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      if (license.lastVerifiedAt && license.lastVerifiedAt > dayAgo) {
        return;
      }

      await this.verifyLicense(licenseKey);
      this.logger.log('Startup license verification completed');
    } catch (err: any) {
      this.logger.warn(
        `Startup license verification failed: ${err.message}`,
      );
    }
  }

  // ── Admin: Set License Key ─────────────────────────────────────────────────

  async setLicenseKey(licenseKey: string, organizationId?: string): Promise<LicenseInfo> {
    // A key already bound to one workspace is not moved to another. The upsert
    // below is keyed on the licence key and used to overwrite organizationId,
    // so pasting a paying customer's key into any free workspace took their
    // licence away from them — the licence wall locked them out — and gave the
    // new workspace their plan, and with it their billing portal. Holding a
    // key proves nothing: keys travel in URLs, emails and screenshots.
    // Self-hosted is one tenant, where the admin owns every workspace.
    if (this.deployment.isCloud() && organizationId) {
      const bound = await this.prisma.license.findUnique({
        where: { licenseKey },
        select: { organizationId: true },
      });
      if (bound?.organizationId && bound.organizationId !== organizationId) {
        this.logger.warn(
          `Refused to move licence …${licenseKey.slice(-4)} from workspace ${bound.organizationId} to ${organizationId}`,
        );
        // The licence site alerts us and emails the licence's owner.
        this.reportRebindAttempt(licenseKey, organizationId, bound.organizationId).catch(() => {});
        throw new Error(
          'This license key is already active in another workspace. If it is yours, contact support@anythingmcp.com to move it.',
        );
      }
    }

    const planBefore = await this.cloudPlanOf(organizationId);

    // Verify remotely first. On Cloud the workspace goes along, so the site
    // can refuse a self-hosted licence and say why.
    const verification = await this.verifyLicense(licenseKey, organizationId);

    if (!verification.valid) {
      throw new Error(verification.error || 'Invalid license key');
    }

    // Cloud: community and trial keys belong to self-hosted installations.
    // A Cloud workspace's own trial is stored by requestTrialLicense, never
    // through here. `community` is also what an answer without a plan would
    // be stored as below.
    if (this.deployment.isCloud() && organizationId && isSelfHostedPlan(verification.plan || 'community')) {
      this.logger.warn(
        `Refused licence …${licenseKey.slice(-4)} (plan ${verification.plan || 'none'}) for workspace ${organizationId}: self-hosted plan`,
      );
      throw new Error(SELF_HOSTED_LICENCE_MESSAGE);
    }

    const instanceId = await this.getInstanceId();

    // verifyLicense() stores the billing snapshot only on an existing row, so a
    // key bound for the first time (checkout handoff, unclaimed-licence
    // binder) got its billing only at the next re-verification, up to a day
    // later. Keep the snapshot from this same answer.
    const billing = parseLicenseBilling(verification.billing);
    const billingData = billing ? { billing: billing as unknown as Prisma.InputJsonValue } : {};

    // Upsert local license
    const license = await this.prisma.license.upsert({
      where: { licenseKey },
      update: {
        plan: verification.plan || 'community',
        status: 'active',
        features: verification.features || undefined,
        expiresAt: verification.expiresAt
          ? new Date(verification.expiresAt)
          : null,
        lastVerifiedAt: new Date(),
        instanceId,
        organizationId: organizationId || undefined,
        ...billingData,
      },
      create: {
        licenseKey,
        plan: verification.plan || 'community',
        status: 'active',
        features: verification.features || undefined,
        expiresAt: verification.expiresAt
          ? new Date(verification.expiresAt)
          : null,
        lastVerifiedAt: new Date(),
        instanceId,
        organizationId: organizationId || undefined,
        ...billingData,
      },
    });

    // Self-hosted: this is "the" instance license, so we point site_settings
    // at it. In cloud the same write would leak the key across tenants on the
    // next unscoped lookup.
    if (!this.deployment.isCloud()) {
      await this.siteSettings.set('license_key', licenseKey);
    }

    await this.announcePlanChange(organizationId, planBefore);

    // Activate in background
    this.activateLicense(licenseKey, organizationId).catch((err) =>
      this.logger.warn(`License activation failed: ${err.message}`),
    );

    return this.toLicenseInfo(license);
  }

  /**
   * Tell the licence site that a key bound to one workspace was just entered
   * in another and refused. It holds the owner's address and our alert
   * channel; the binding itself stays here. Best effort: the refusal stands
   * whether or not the report arrives.
   */
  async reportRebindAttempt(
    licenseKey: string,
    organizationId: string,
    boundOrganizationId: string,
  ): Promise<void> {
    const headers = this.serviceHeaders();
    if (!headers['x-amcp-service-token']) return;
    try {
      await axios.post(
        `${this.apiBase}/api/license/rebind-attempt`,
        { licenseKey, organizationId, boundOrganizationId },
        { timeout: 10000, headers },
      );
    } catch (err: any) {
      this.logger.warn(
        `Could not report the refused move of licence …${licenseKey.slice(-4)}: ${err?.response?.status ?? err?.message}`,
      );
    }
  }

  /**
   * Whether each address ever had an AnythingMCP Stripe subscription, in any
   * state (card trials and cancelled ones included). The licence site holds the
   * Stripe customers; the Cloud trial win-back asks it so a discount never goes
   * to a current or former customer.
   *
   * Returns the answer per lower-cased address, or null when the site cannot
   * give a complete one (no service token, network or HTTP error, an address
   * missing from the reply, a value that is not a boolean). The caller must
   * then send nothing. Addresses go out in batches of 20, the site's limit;
   * none of them is ever logged.
   */
  async subscriptionHistory(emails: string[]): Promise<Map<string, boolean> | null> {
    const unique = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
    const out = new Map<string, boolean>();
    if (unique.length === 0) return out;

    const headers = this.serviceHeaders();
    if (!headers['x-amcp-service-token']) {
      this.logger.warn('Cannot check subscription history: LICENSE_SERVICE_TOKEN is not set.');
      return null;
    }

    for (let i = 0; i < unique.length; i += SUBSCRIPTION_HISTORY_BATCH) {
      const batch = unique.slice(i, i + SUBSCRIPTION_HISTORY_BATCH);
      try {
        const { data } = await axios.post(
          `${this.apiBase}/api/license/subscription-history`,
          { emails: batch },
          { timeout: 10000, headers },
        );
        const results: unknown = data?.results;
        if (!results || typeof results !== 'object' || Array.isArray(results)) {
          this.logger.warn('Subscription history check: the licence site sent no results.');
          return null;
        }
        for (const email of batch) {
          const had = Object.prototype.hasOwnProperty.call(results, email)
            ? (results as Record<string, unknown>)[email]
            : undefined;
          if (typeof had !== 'boolean') {
            this.logger.warn('Subscription history check: the licence site left an address unanswered.');
            return null;
          }
          out.set(email, had);
        }
      } catch (err: any) {
        this.logger.warn(
          `Subscription history check failed (${err?.response?.status ?? 'no response'}): ${err?.message ?? err}`,
        );
        return null;
      }
    }
    return out;
  }

  /**
   * Which of these workspaces already pay, or are about to, so that nothing
   * invites them to buy again. Cloud's free-trial emails ("your trial ends
   * tomorrow", "your trial has ended", the win-back) link to the pricing
   * page: on 14 Oct 2026 three admins holding a Cloud Starter card trial
   * bought Cloud Starter a second time within 15 to 100 minutes of one.
   *
   * A workspace counts as paying when
   *   - it holds a live paid licence (isLivePaidLicence): a paid plan, a card
   *     trial, or a declined card Stripe is still retrying; or
   *   - one of its admins' addresses has held an AnythingMCP subscription, per
   *     the licence site (subscriptionHistory). That catches a card trial or a
   *     purchase that never reached this server: its licence was not activated
   *     here, or was activated in another workspace. The site answers "has
   *     had", not "has": an admin whose card trial was cancelled counts too.
   *
   * The licence site is asked only about workspaces the local licences do not
   * settle, in one batched lookup. When it cannot answer, those workspaces are
   * returned as unknown and the caller sends nothing to them yet.
   */
  async workspacesWithPaidPlan(
    workspaces: Array<{ organizationId: string; adminEmails: string[] }>,
    now: Date = new Date(),
  ): Promise<PaidPlanCheck> {
    const out: PaidPlanCheck = { paid: new Set(), unknown: new Set() };
    const ids = [...new Set(workspaces.map((w) => w.organizationId))];
    if (ids.length === 0) return out;

    const licences = await this.prisma.license.findMany({
      where: { organizationId: { in: ids }, plan: { not: 'trial' } },
      select: { organizationId: true, plan: true, status: true, expiresAt: true, billing: true },
    });
    for (const l of licences) {
      if (l.organizationId && isLivePaidLicence(l, now)) out.paid.add(l.organizationId);
    }

    const rest = workspaces.filter((w) => !out.paid.has(w.organizationId));
    const emails = rest.flatMap((w) => w.adminEmails);
    if (emails.length === 0) return out;
    const history = await this.subscriptionHistory(emails).catch(() => null);
    for (const w of rest) {
      if (!history) {
        if (w.adminEmails.length > 0) out.unknown.add(w.organizationId);
        continue;
      }
      if (w.adminEmails.some((e) => history.get(e.trim().toLowerCase()) === true)) out.paid.add(w.organizationId);
    }
    return out;
  }

  // ── Get Current License ────────────────────────────────────────────────────

  /** Cloud: the workspace was made for a returning account and gets no free trial. */
  async hasNoFreeTrial(organizationId: string): Promise<boolean> {
    return this.deployment.isCloud() && (await isWithoutTrial(this.prisma, organizationId));
  }

  /**
   * The workspace's most recent licence that is no longer active (expired,
   * revoked, invalid), for status reporting only — never for gating. Null
   * when the workspace has none.
   */
  async getLatestInactiveLicense(
    organizationId: string,
  ): Promise<{ plan: string; status: string; expiresAt: Date | null } | null> {
    const license = await this.prisma.license.findFirst({
      where: { organizationId, status: { not: 'active' } },
      orderBy: { createdAt: 'desc' },
      select: { plan: true, status: true, expiresAt: true },
    });
    return license ?? null;
  }

  /**
   * The workspace's paid licence that stopped on a declined payment while its
   * subscription is still being retried, or on one the bank is still
   * processing (`billing.paymentProcessing`; see isPaymentOpenBilling), unless
   * a paid licence is active. Null otherwise. Cloud only.
   */
  async getPaymentFailedLicense(organizationId: string): Promise<LicenseInfo | null> {
    if (!this.deployment.isCloud()) return null;
    const latest = await this.prisma.license.findFirst({
      where: { organizationId, plan: { not: 'trial' } },
      orderBy: { createdAt: 'desc' },
    });
    if (!latest || latest.status === 'active') return null;
    const info = this.toLicenseInfo(latest);
    return isPaymentOpenBilling(info.billing) ? info : null;
  }

  // ── Plan changes (Cloud) ──────────────────────────────────────────────────

  private readonly planChangeListeners: PlanChangeListener[] = [];

  /**
   * Called when a Cloud workspace's current plan changes (checkout, a
   * card-trial conversion, a change in the billing portal reported by the
   * licence site, a key entered by hand). PlanCapsService listens to pause or
   * restore connectors; LicenseService itself knows nothing about them.
   */
  onPlanChange(listener: PlanChangeListener): void {
    this.planChangeListeners.push(listener);
  }

  /** The plan of the workspace's current licence (Cloud only; undefined elsewhere). */
  private async cloudPlanOf(organizationId?: string): Promise<string | null | undefined> {
    if (!this.deployment.isCloud() || !organizationId || this.planChangeListeners.length === 0) return undefined;
    return (await this.getCurrentLicense(organizationId).catch(() => null))?.plan ?? null;
  }

  /** Tell the listeners when the current plan is not the one read before a write. */
  private async announcePlanChange(organizationId: string | undefined, before: string | null | undefined): Promise<void> {
    if (before === undefined || !organizationId || this.planChangeListeners.length === 0) return;
    const after = await this.cloudPlanOf(organizationId);
    if (after === undefined || after === before) return;
    for (const listener of this.planChangeListeners) {
      // Never let a listener fail or slow down the licence write.
      Promise.resolve()
        .then(() => listener({ organizationId, from: before, to: after }))
        .catch((err) => this.logger.warn(`Plan change listener failed for ${organizationId}: ${err?.message ?? err}`));
    }
  }

  async getCurrentLicense(organizationId?: string): Promise<LicenseInfo | null> {
    // 1. Per-org: find license directly assigned to this organization
    if (organizationId) {
      const license = await this.prisma.license.findFirst({
        where: { organizationId, status: 'active' },
        orderBy: { createdAt: 'desc' },
      });
      if (license) return this.toLicenseInfo(license);
    }

    // Cloud: stop here. Falling back to a global key or to any unassigned
    // license would let one org see another org's entitlement (or auto-bind
    // someone else's license to the calling org).
    if (this.deployment.isCloud()) {
      return null;
    }

    // 2. Self-hosted fallback: global license via site_settings key
    const licenseKey = await this.siteSettings.get('license_key');
    if (licenseKey) {
      const license = await this.prisma.license.findUnique({
        where: { licenseKey },
      });
      if (license) {
        // Auto-assign unassigned license to the requesting org
        if (organizationId && !license.organizationId) {
          await this.prisma.license.update({
            where: { id: license.id },
            data: { organizationId },
          }).catch(() => {});
        }
        return this.toLicenseInfo(license);
      }
    }

    // 3. Self-hosted fallback: any active license without an org (migrated but unassigned)
    const unassigned = await this.prisma.license.findFirst({
      where: { status: 'active', organizationId: null },
      orderBy: { createdAt: 'desc' },
    });
    if (unassigned) {
      if (organizationId) {
        await this.prisma.license.update({
          where: { id: unassigned.id },
          data: { organizationId },
        }).catch(() => {});
      }
      return this.toLicenseInfo(unassigned);
    }

    return null;
  }

  // ── Commercial Use Flag ────────────────────────────────────────────────────

  async setCommercialUse(isCommercial: boolean): Promise<void> {
    await this.siteSettings.set(
      'commercial_use',
      isCommercial ? 'true' : 'false',
    );
  }

  async isCommercialUse(): Promise<boolean | null> {
    const value = await this.siteSettings.get('commercial_use');
    if (value === null) return null;
    return value === 'true';
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private toLicenseInfo(license: any): LicenseInfo {
    return {
      licenseKey: license.licenseKey,
      plan: license.plan,
      status: license.status,
      features: license.features as Record<string, any> | null,
      expiresAt: license.expiresAt,
      lastVerifiedAt: license.lastVerifiedAt,
      instanceId: license.instanceId,
      billing: parseLicenseBilling(license.billing),
    };
  }

  /** Last refresh per workspace, so the licence page cannot hammer the site. */
  private readonly lastRefresh = new Map<string, number>();

  /**
   * Re-verify a workspace's licence now (Cloud, from the licence page), so a
   * plan change, cancellation or card trial made in Stripe shows up right away
   * instead of at the next daily re-verification. At most once a minute per
   * workspace; a call inside that window does nothing.
   */
  async refreshLicense(organizationId: string): Promise<boolean> {
    if (!this.deployment.isCloud()) return false;
    const last = this.lastRefresh.get(organizationId) ?? 0;
    if (Date.now() - last < 60_000) return false;
    this.lastRefresh.set(organizationId, Date.now());
    if (this.lastRefresh.size > 5000) {
      // Bounded: drop the oldest half rather than grow forever.
      for (const k of [...this.lastRefresh.keys()].slice(0, 2500)) this.lastRefresh.delete(k);
    }
    // The active paid licence, or one stopped on a declined card: after the
    // card is updated, this is what lifts the wall.
    const license =
      (await this.prisma.license.findFirst({
        where: { organizationId, status: 'active', plan: { not: 'trial' } },
        orderBy: { createdAt: 'desc' },
        select: { licenseKey: true },
      })) ?? (await this.getPaymentFailedLicense(organizationId));
    if (!license) return false;
    await this.verifyLicense(license.licenseKey, organizationId);
    return true;
  }

  /** Syncs in progress per licence key, so a burst of Stripe events verifies once. */
  private readonly syncing = new Map<string, Promise<boolean>>();

  /**
   * The licence site reports that a licence changed in Stripe (plan change in
   * the billing portal, cancellation, renewal paid or failed): re-verify it
   * now. Before this, a change made outside a checkout reached the workspace
   * only at the next daily re-verification or when an admin happened to
   * reload the licence page, so a customer who upgraded paid for limits they
   * could not use for up to a day.
   *
   * The call carries no licence data: the outcome is whatever the licence
   * site answers to our own verification, so a forged call can at worst cause
   * one extra check. Only a key bound to a workspace here is verified.
   * Returns whether a verification ran.
   */
  async syncFromSite(licenseKey: string): Promise<boolean> {
    if (!this.deployment.isCloud()) return false;
    const pending = this.syncing.get(licenseKey);
    if (pending) return pending;
    const run = (async () => {
      const license = await this.prisma.license.findUnique({
        where: { licenseKey },
        select: { licenseKey: true, organizationId: true },
      });
      if (!license?.organizationId) return false;
      await this.verifyLicense(license.licenseKey, license.organizationId);
      return true;
    })().finally(() => this.syncing.delete(licenseKey));
    this.syncing.set(licenseKey, run);
    return run;
  }
}
