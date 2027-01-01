'use client';

import { PlanFitNotice } from '@/components/plan-fit-notice';
import { useState, useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { license, productEvents, type LicenseWallView, type PlanFits } from '@/lib/api';
import { deviceKind, usePaywallLifecycle, type PaywallAction, type PaywallActionDetail } from '@/lib/paywall-tracking';
import { useTrustStats } from '@/lib/trust-stats';
import { directoryListingsFor } from '@/lib/marketing';
import { useAuth } from '@/lib/auth-context';
import { usePricingUrl } from '@/lib/use-pricing-url';
import { useManagePlan } from '@/lib/use-manage-plan';
import { useCardCheckout } from '@/lib/use-card-checkout';
import {
  DEFAULT_SELECTION,
  fitFor,
  planById,
  readPlanIntent,
  selectionForFit,
  selectionForUsage,
  type PlanSelection,
  type WorkspaceUsage,
} from '@/lib/card-trial';
import { PlanPicker } from '@/components/plan-picker';
import { WallDeleteWorkspace } from '@/components/wall-delete-workspace';
import { PaywallIntl } from '@/components/paywall-intl';
import { WallExport } from '@/components/wall-export';
import { LogoIcon } from '@/components/logo-icon';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

// 'lapsed' is a paid subscription that stopped being active without being
// cancelled — the website marks a licence expired on any non-active status,
// which in practice means a renewal the card did not cover.
// 'payment-failed' is the same with Stripe still retrying the subscription
// (a card trial whose first charge was declined, or a first SEPA debit the
// bank returned, is revoked straight away): a new payment method resumes it,
// a new purchase would bill a second subscription.
// 'payment-processing' is a payment the bank has not confirmed yet: nothing
// failed, so the wall only says to wait.
// 'new-workspace' is the empty one an account got because its earlier one was
// deleted: it has no licence either, but no free trial to start.
type BlockReason = 'no-license' | 'new-workspace' | 'trial-ended' | 'expired' | 'lapsed' | 'payment-failed' | 'payment-processing';

/** The licence wall, in the visitor's language among the website's seven. */
export function LicenseWall() {
  return (
    <PaywallIntl>
      <LicenseWallContent />
    </PaywallIntl>
  );
}

function LicenseWallContent() {
  const { token, user, deploymentMode, orgName, orgs, switchOrg } = useAuth();
  const managePlan = useManagePlan();
  const [reason, setReason] = useState<BlockReason | null>(null);
  // The pricing links name the wall when it is the ended trial's.
  const pricingUrl = usePricingUrl(undefined, reason === 'trial-ended' ? 'trial_ended_wall' : 'app_pricing');
  const [starting, setStarting] = useState(false);
  const [startErr, setStartErr] = useState<string | null>(null);
  const pathname = usePathname();
  const isCloud = deploymentMode === 'cloud';
  const checkout = useCardCheckout();
  const [selection, setSelection] = useState<PlanSelection>(DEFAULT_SELECTION);
  // What the workspace already has, so a plan it has outgrown is not the one
  // preselected (and says so).
  const [usage, setUsage] = useState<WorkspaceUsage | null>(null);
  // What each plan keeps and pauses for this workspace (Cloud), for the
  // "What changes with Starter" block under the plans.
  const [planFit, setPlanFit] = useState<PlanFits | null>(null);
  const planFitRef = useRef<PlanFits | null>(null);
  const tw = useTranslations('licenseWall');
  const trustStats = useTrustStats(isCloud && reason === 'trial-ended' && user?.role === 'ADMIN');
  // Once the admin picks a plan, the usage answer no longer moves it.
  const picked = useRef(false);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  // The ended-trial wall's variant and the workspace's own numbers
  // (GET /api/license/wall). undefined while loading; null when it cannot be
  // read, which shows the new wall without numbers.
  const [wall, setWall] = useState<LicenseWallView | null | undefined>(undefined);
  // Cloud admins whose trial ended pick a plan and pay right here (Stripe
  // Checkout, no trial left). Other roles cannot subscribe the workspace and
  // keep the pricing link.
  const buyInPlace = isCloud && reason === 'trial-ended' && user?.role === 'ADMIN';
  const isAdmin = user?.role === 'ADMIN';
  const [updatingCard, setUpdatingCard] = useState(false);
  const [cardErr, setCardErr] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);

  useEffect(() => {
    if (!buyInPlace || !token) return;
    let done = false;
    // Never hold the plans for long: without an answer in 3 s, the new wall
    // shows without numbers.
    const fallback = setTimeout(() => {
      if (!done) setWall(null);
    }, 3000);
    license
      .wall(token)
      .then((r) => {
        done = true;
        setWall(r.wall ?? null);
      })
      .catch(() => {
        done = true;
        setWall(null);
      })
      .finally(() => clearTimeout(fallback));
    return () => {
      done = true;
      clearTimeout(fallback);
    };
  }, [buyInPlace, token]);

  useEffect(() => {
    if (!buyInPlace || !token) return;
    picked.current = false;
    const intent = readPlanIntent() ?? DEFAULT_SELECTION;
    setSelection(intent);
    let cancelled = false;
    license
      .getUsage(token)
      .then((u) => {
        if (cancelled) return;
        const current = {
          connectors: u.connectors.current,
          mcpServers: u.mcpServers.current,
          users: u.users.current,
        };
        setUsage(current);
        if (!picked.current) setSelection(selectionForFit(selectionForUsage(intent, current), planFitRef.current));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [buyInPlace, token]);

  useEffect(() => {
    if (!buyInPlace || !token) return;
    let cancelled = false;
    license
      .getPlanFit(token)
      .then((r) => {
        const plans = r?.plans && typeof r.plans === 'object' ? r.plans : null;
        if (cancelled || !plans) return;
        planFitRef.current = plans;
        setPlanFit(plans);
        // Inline code or File Search can rule Starter out with few connectors:
        // preselect the plan that fits, unless the admin already picked one.
        if (!picked.current) setSelection((prev) => selectionForFit(prev, plans));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [buyInPlace, token]);

  // Clicks on the ended trial's buy-in-place wall (paywall_action), read
  // beside those of the no-login reactivation page.
  const trackWall = (action: PaywallAction, detail: PaywallActionDetail = {}) => {
    if (!buyInPlace || !token) return;
    const metadata: Record<string, string> = {
      source: 'trial_ended_wall',
      variant: wall?.variant === 'control' ? 'control' : 'trust',
      action,
      device: deviceKind(),
    };
    if (detail.plan) metadata.plan = detail.plan;
    if (detail.period) metadata.period = detail.period;
    productEvents.track('paywall_action', token, metadata);
  };
  const pickPlan = (next: PlanSelection) => {
    picked.current = true;
    if (next.plan !== selection.plan) trackWall('plan_selected', next);
    else if (next.period !== selection.period) trackWall('period_selected', next);
    setSelection(next);
  };

  // A person in several workspaces can leave this one for another (one paid
  // for, say): a licence covers a single workspace, so each one is subscribed
  // on its own.
  const otherOrgs = (Array.isArray(orgs) ? orgs : []).filter((o) => o.id !== user?.organizationId);
  const openWorkspace = async (organizationId: string) => {
    setSwitchingTo(organizationId);
    await switchOrg(organizationId);
    // switchOrg reloads the page on success; on failure it only logs.
    setSwitchingTo(null);
  };

  // Start the trial in place (no navigation) so a failed auto-activation on
  // signup doesn't strand the user on this wall. On success the block clears.
  const startTrial = async () => {
    if (!token) return;
    setStarting(true);
    setStartErr(null);
    try {
      await license.activateTrial(token);
      setReason(null);
    } catch (e: any) {
      setStartErr(e?.message || tw('startTrial.failed'));
    } finally {
      setStarting(false);
    }
  };

  // Stripe's page for adding a payment method (card or bank account): it
  // becomes the subscription's and the open invoice is paid on the spot. It returns here, where the licence is
  // checked again.
  const updateCard = async () => {
    if (!token) return;
    setUpdatingCard(true);
    setCardErr(null);
    try {
      const { url } = await license.billingPortal(token, window.location.href, 'payment_method_update');
      window.location.href = url;
    } catch (e: any) {
      setCardErr(e?.message || tw('payment.openFailed'));
      setUpdatingCard(false);
    }
  };

  const reasonFor = (status: Awaited<ReturnType<typeof license.getStatus>>): BlockReason | null => {
    // A failed payment the subscription can still be saved from. Before the
    // trial rule: a card trial is charged the moment the free trial ends.
    if (status.paymentFailed) return 'payment-failed';
    if (status.paymentProcessing) return 'payment-processing';
    // No license at all means the org is not allowed to use the product.
    if (!status.plan) return status.freeTrial === false ? 'new-workspace' : 'no-license';
    // Block when trial is expired
    if (status.plan === 'trial' && status.trialDaysLeft !== undefined && status.trialDaysLeft <= 0) {
      return 'trial-ended';
    }
    // A paid licence that lapsed is fixed in the billing portal. Sending it
    // to the pricing page, as this used to, starts a second subscription
    // while Stripe keeps retrying the first — double billing the day the
    // old card goes through.
    if (status.status === 'expired' && status.plan !== 'trial') return 'lapsed';
    // Block when any license is expired/revoked
    if (status.status === 'expired' || status.status === 'revoked') return 'expired';
    // Active/valid license — make sure no stale block lingers.
    return null;
  };

  // "I've updated my payment method": verify the licence now (the payment reaches the
  // licence a few seconds after Stripe takes it) and lift the wall if it is back.
  const checkAgain = async () => {
    if (!token) return;
    setChecking(true);
    setCheckNote(null);
    try {
      await license.refresh(token).catch(() => undefined);
      const next = reasonFor(await license.getStatus(token));
      setReason(next);
      if (next === 'payment-failed') {
        setCheckNote(tw('payment.notYet'));
      }
    } catch {
      setCheckNote(tw('payment.checkFailed'));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    // Logged out (or logging out) — clear any stale block so the wall
    // doesn't keep covering the login page. Without this reset the modal
    // stays mounted after Logout because we'd only ever *set* `reason`,
    // never unset it.
    // Self-hosted is never walled: without a valid licence it simply runs
    // Community (see useEdition), including when a key expires or is revoked.
    if (!token || !isCloud) {
      setReason(null);
      return;
    }

    let cancelled = false;
    license
      .getStatus(token)
      .then(async (status) => {
        let next = reasonFor(status);
        // Back from Stripe's payment-method page (or a retry went through since the last
        // daily check): ask for a fresh verification before walling an admin.
        if ((next === 'payment-failed' || next === 'payment-processing') && isAdmin) {
          const { refreshed } = await license.refresh(token).catch(() => ({ refreshed: false }));
          if (refreshed) next = reasonFor(await license.getStatus(token));
        }
        if (!cancelled) setReason(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [token, isCloud, isAdmin]);

  // Routes where the wall must never appear: unauthenticated/auth flows
  // (you can't fix a license problem while logged out), the license
  // settings page itself (so users can enter a key / start a trial), and the
  // profile page, so someone who doesn't want to buy can still delete their
  // account. Tool calls stay blocked by the backend's license check.
  const isExemptRoute =
    !pathname ||
    pathname === '/login' ||
    pathname === '/verify-email' ||
    pathname === '/forgot-password' ||
    pathname === '/reset-password' ||
    pathname.startsWith('/accept-invite') ||
    pathname === '/settings' ||
    // The no-login reactivation page sells the same plans itself.
    pathname.startsWith('/reactivate/') ||
    pathname === '/settings/license' ||
    pathname.startsWith('/settings/license/');

  const wallSubscribed = usePaywallLifecycle(
    buyInPlace && wall !== undefined && !!reason && !isExemptRoute,
    (action) => trackWall(action, selection),
  );

  // Don't block when logged out, when there's no active block, or on an
  // exempt route.
  if (!token || !reason || isExemptRoute) return null;

  // A plan or trial that ran and ended, so there may be connectors to take along.
  const hadPlan =
    reason === 'trial-ended' || reason === 'expired' || reason === 'lapsed' || reason === 'payment-failed';

  // The ended trial of an admin: the new wall (the workspace's own numbers,
  // trust line) unless the workspace is in the control group, which keeps
  // the earlier one. Nothing is shown until the variant is known.
  const wallLoading = buyInPlace && wall === undefined;
  const trustWall = buyInPlace && wall !== undefined && wall?.variant !== 'control';
  // The AI client the workspace used (Claude, ChatGPT), named in the body and
  // the directory line. The wall shows no usage numbers.
  const wallClient = trustWall ? wall?.recap?.client ?? null : null;
  // The directory listing(s) on the trust line: Claude's for a Claude
  // workspace, ChatGPT's for a ChatGPT one, both when the client is unknown.
  const directoryLine = (client: string | null | undefined) => {
    const listings = directoryListingsFor(client);
    if (listings.length === 2) return tw('directoryBoth');
    if (listings[0] === 'chatgpt') return tw('directoryChatgpt');
    if (listings[0] === 'claude') return tw('directory');
    return null;
  };

  // Administrators can delete a workspace whose plan or trial ran and ended.
  const canDeleteWorkspace =
    isAdmin && (reason === 'trial-ended' || reason === 'expired' || reason === 'lapsed' || reason === 'payment-failed');

  const leaveLink = trustWall ? 'underline hover:text-[var(--text-2)]' : 'text-[var(--brand)] hover:underline';

  const title = trustWall
    ? tw('title')
    : reason === 'payment-failed'
      ? tw('reasons.paymentFailed.title')
      : reason === 'payment-processing'
        ? tw('reasons.paymentProcessing.title')
      : reason === 'no-license'
        ? tw('reasons.noLicense.title')
        : reason === 'new-workspace'
          ? tw('reasons.newWorkspace.title')
        : reason === 'trial-ended'
          ? tw('reasons.trialEnded.title')
          : reason === 'lapsed'
            ? tw('reasons.lapsed.title')
            : tw('reasons.expired.title');

  const body = trustWall
    ? tw('body', { client: wallClient ?? tw('yourAi') })
    : reason === 'payment-failed'
      ? tw(isAdmin ? 'reasons.paymentFailed.bodyAdmin' : 'reasons.paymentFailed.bodyMember')
      : reason === 'payment-processing'
        ? tw('reasons.paymentProcessing.body')
      : reason === 'no-license'
        ? tw('reasons.noLicense.body')
        : reason === 'new-workspace'
          ? tw('reasons.newWorkspace.body')
        : reason === 'trial-ended'
          ? tw('reasons.trialEnded.body')
          : reason === 'lapsed'
            ? tw('reasons.lapsed.body')
            : tw('reasons.expired.body');

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div
        className={cn(
          'bg-[var(--surface)] border border-[var(--border)] rounded-[14px] max-w-md w-full mx-4 max-h-[calc(100dvh-2rem)] overflow-y-auto text-center shadow-[var(--shadow)]',
          // Less side padding on a phone: the plan rows need the width.
          trustWall ? 'px-5 py-6 sm:px-8' : 'p-5 sm:p-8',
        )}
      >
        <div className={cn('flex justify-center', trustWall ? 'mb-3' : 'mb-4')}>
          <LogoIcon size={trustWall ? 40 : 48} />
        </div>

        <h1 className={cn('font-bold mb-2 text-[var(--text)]', trustWall ? 'text-[22px] leading-tight' : 'text-2xl')}>{title}</h1>

        {otherOrgs.length > 0 && orgName && (
          <p className="text-xs text-[var(--text-3)] mb-2">
            {tw('workspaceLabel')} <span className="font-medium text-[var(--text-2)]">{orgName}</span>
          </p>
        )}

        {wallLoading ? (
          <p className="text-[var(--text-3)] text-sm mb-6">{tw('loading')}</p>
        ) : (
          <p className={cn('text-[var(--text-2)] text-sm', trustWall ? 'mb-4' : 'mb-6')}>{body}</p>
        )}

        <div className="space-y-3">
          {reason === 'no-license' && isCloud ? (
            <>
              {/* Fresh workspace with no trial yet → starting it is the intended
                  path (and the in-place retry for a failed auto-activation). */}
              <button
                onClick={startTrial}
                disabled={starting}
                className={cn(buttonVariants({ variant: 'primary', size: 'lg' }), 'w-full')}
              >
                {starting ? tw('startTrial.starting') : tw('startTrial.start')}
              </button>
              {startErr && <p className="text-xs text-[var(--danger)]">{startErr}</p>}
              <a
                href={pricingUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(buttonVariants({ variant: 'secondary', size: 'lg' }), 'w-full')}
              >
                {tw('viewPlans')}
              </a>
            </>
          ) : wallLoading ? null : buyInPlace ? (
            <>
              <div className="text-left">
                <PlanPicker
                  value={selection}
                  onChange={pickPlan}
                  compact
                  disabled={checkout.loading}
                  usage={usage}
                />
              </div>
              <button
                onClick={() => {
                  wallSubscribed();
                  trackWall('subscribe_clicked', selection);
                  checkout.start(selection, false, 'trial_ended_wall');
                }}
                disabled={checkout.loading}
                className={cn(buttonVariants({ variant: 'primary', size: 'lg' }), 'w-full')}
              >
                {checkout.loading ? tw('openingCheckout') : tw('subscribeTo', { plan: planById(selection.plan).name })}
              </button>
              {checkout.error && <p role="alert" className="text-xs text-[var(--danger)]">{checkout.error}</p>}
              <PlanFitNotice
                fit={fitFor(planFit, selection.plan)}
                quietFit={selection.plan === 'team'}
                onTrack={(event, plan) => trackWall(event, { plan })}
                onChooseTeam={
                  !checkout.loading && fitFor(planFit, 'team')?.fits ? () => pickPlan({ ...selection, plan: 'team' }) : undefined
                }
              />
              {trustWall && (
                <div data-testid="wall-trust" className="space-y-2 pt-1">
                  <ul className="flex flex-wrap justify-center gap-x-3 gap-y-1 text-xs text-[var(--text-2)]">
                    {[tw('trust.cancel'), tw('trust.stripe'), tw('trust.hosted'), tw('trust.gdpr')].map((item) => (
                      <li key={item} className="inline-flex items-center gap-1">
                        <span aria-hidden className="font-bold text-[var(--success)]">&#10003;</span>
                        {item}
                      </li>
                    ))}
                  </ul>
                  {/* Each claim stays on one line; a narrow wall breaks between them. */}
                  <p className="text-[11px] text-[var(--text-3)]">
                    {[
                      trustStats?.workspaces ? tw('workspaces', { count: trustStats.workspaces }) : null,
                      directoryLine(wallClient),
                    ]
                      .filter((item): item is string => Boolean(item))
                      .map((item, i) => (
                        <span key={item}>
                          {i > 0 && ' · '}
                          <span className="min-[360px]:whitespace-nowrap">{item}</span>
                        </span>
                      ))}
                  </p>
                </div>
              )}
              <a
                href={pricingUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => trackWall('compare_plans_clicked')}
                className="block text-xs text-[var(--brand)] hover:underline"
              >
                {tw('comparePlans')}
              </a>
            </>
          ) : reason === 'payment-failed' ? (
            isAdmin ? (
              <>
                <button
                  onClick={updateCard}
                  disabled={updatingCard}
                  className={cn(buttonVariants({ variant: 'primary', size: 'lg' }), 'w-full')}
                >
                  {updatingCard ? tw('opening') : tw('payment.update')}
                </button>
                {cardErr && <p role="alert" className="text-xs text-[var(--danger)]">{cardErr}</p>}
                <button
                  onClick={checkAgain}
                  disabled={checking}
                  className={cn(buttonVariants({ variant: 'secondary', size: 'lg' }), 'w-full')}
                >
                  {checking ? tw('payment.checking') : tw('payment.updated')}
                </button>
                {checkNote && <p className="text-xs text-[var(--text-2)]">{checkNote}</p>}
              </>
            ) : null
          ) : reason === 'payment-processing' ? null : reason === 'lapsed' ? (
            <a
              href={managePlan.href}
              onClick={managePlan.onClick}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(buttonVariants({ variant: 'primary', size: 'lg' }), 'w-full')}
            >
              {tw('updateBilling')}
            </a>
          ) : (
            <a
              href={pricingUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(buttonVariants({ variant: 'primary', size: 'lg' }), 'w-full')}
            >
              {tw('viewPlans')}
            </a>
          )}

          {otherOrgs.length > 0 && (
            <div className="border-t border-[var(--border)] pt-3 text-left">
              <p className="mb-1.5 text-center text-xs text-[var(--text-3)]">{tw('switchWorkspace')}</p>
              <div className="max-h-40 space-y-1 overflow-y-auto">
                {otherOrgs.map((org) => (
                  <button
                    key={org.id}
                    type="button"
                    onClick={() => {
                      trackWall('switch_workspace_clicked');
                      openWorkspace(org.id);
                    }}
                    disabled={switchingTo !== null}
                    className="flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-1.5 text-left hover:bg-[var(--surface-2)] disabled:opacity-60"
                  >
                    <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-[6px] bg-[var(--avatar-gradient)] text-[10px] font-semibold text-white">
                      {(org.name || '?').slice(0, 2).toUpperCase()}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text)]">{org.name}</span>
                    <span className="text-[11px] text-[var(--text-3)]">
                      {switchingTo === org.id ? tw('opening') : org.role}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {reason !== 'payment-failed' && reason !== 'payment-processing' && (
            <p className="text-xs text-[var(--text-3)]">
              {tw('alreadyPurchased')}{' '}
              <Link
                href="/settings/license"
                onClick={() => trackWall('license_key_clicked')}
                className="text-[var(--brand)] hover:underline"
              >
                {tw('enterKey')}
              </Link>
            </p>
          )}
          {hadPlan && isAdmin && <WallExport token={token} />}
          <p className={cn('text-[var(--text-3)]', trustWall ? 'pt-2 text-[11px]' : 'text-xs')}>
            {tw('notContinuing')}{' '}
            <Link
              href="/settings"
              onClick={() => trackWall('delete_account_clicked')}
              className={leaveLink}
            >
              {tw('deleteAccount')}
            </Link>
            {canDeleteWorkspace && (
              <>
                {' · '}
                <WallDeleteWorkspace token={token} fallbackName={orgName ?? ''} className={leaveLink} />
              </>
            )}
          </p>
        </div>
      </div>
    </div>
  );
}

