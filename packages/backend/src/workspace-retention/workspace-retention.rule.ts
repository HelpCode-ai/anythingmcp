/**
 * How long AnythingMCP Cloud keeps a workspace after its contract or trial
 * ended, and what exempts it (docs/operations/workspace-retention.md).
 *
 * Pure: facts in, decision out. Nothing here, and nothing that uses it so far,
 * deletes a workspace.
 */

/** Paid contracts: two days before the 30 days of the data processing agreement. */
export const CONTRACT_DAYS = 28;
export const TRIAL_DAYS = 60;

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Plans nobody pays for. */
export const FREE_PLANS = ['trial', 'community'];

/** What the licence site says about a workspace (its lib/contract-facts.ts). */
export interface ContractFacts {
  organizationId: string;
  /** A live, past-due or processing payment. 'unclear' = the site cannot rule one out. */
  payment: 'own' | 'same_address' | 'unclear' | null;
  /** Ever paid an invoice above zero. */
  paid: boolean;
  dpaAccepted: boolean;
  contractEndedAt: Date | null;
  licenceExpiresAt: Date | null;
  /** A paid plan issued by hand, without a subscription. */
  manualLicence: boolean;
}

/** What this database says about a workspace without an active licence. */
export interface EndedWorkspace {
  organizationId: string;
  licenceKeys: string[];
  /** The latest expiry date of its licences, after any extension. */
  licenceEnd: Date | null;
  emails: string[];
  /** One of its people also belongs to a workspace that pays. */
  memberOfPayingWorkspace: boolean;
  /** Last day of its keep list entry. */
  keepUntil: Date | null;
  hasConnectors: boolean;
}

/** Why a workspace that is past its period is kept all the same. */
export type HoldReason =
  | 'site_unavailable'
  | 'payment'
  | 'payment_same_address'
  | 'payment_unclear'
  | 'manual_licence'
  | 'no_end_date'
  | 'member_of_paying_workspace'
  | 'internal'
  | 'keep_list';

export interface Decision {
  organizationId: string;
  /** 'unknown' when the licence site did not answer. */
  kind: 'contract' | 'trial' | 'unknown';
  endedAt: Date | null;
  /** The day the period is over. Null without an end date. */
  dueAt: Date | null;
  /**
   * The period is over, or its end cannot be told and somebody has to look.
   * Never for a workspace that still pays and has no end date: nothing ended.
   */
  due: boolean;
  /** Every reason that holds it back; empty = the rule would hit it. */
  holds: HoldReason[];
  hasConnectors: boolean;
}

export function decide(
  workspace: EndedWorkspace,
  facts: ContractFacts | null,
  now: Date,
  internalDomains: readonly string[],
): Decision {
  const base = { organizationId: workspace.organizationId, hasConnectors: workspace.hasConnectors };
  if (!facts) {
    return { ...base, kind: 'unknown', endedAt: null, dueAt: null, due: true, holds: ['site_unavailable'] };
  }

  const contract = facts.paid || facts.dpaAccepted;
  // A contract ends when Stripe ended the subscription. Everything else counts
  // from the latest date anyone has, so an extension is never missed.
  const endedAt = contract
    ? facts.contractEndedAt
    : latest([workspace.licenceEnd, facts.licenceExpiresAt, facts.contractEndedAt]);
  const dueAt = endedAt && new Date(endedAt.getTime() + (contract ? CONTRACT_DAYS : TRIAL_DAYS) * DAY_MS);

  const holds: HoldReason[] = [];
  if (facts.payment === 'own') holds.push('payment');
  if (facts.payment === 'same_address') holds.push('payment_same_address');
  if (facts.payment === 'unclear') holds.push('payment_unclear');
  if (facts.manualLicence) holds.push('manual_licence');
  if (!endedAt && facts.payment !== 'own') holds.push('no_end_date');
  if (workspace.memberOfPayingWorkspace) holds.push('member_of_paying_workspace');
  if (workspace.emails.some((email) => internalDomains.includes(domainOf(email)))) holds.push('internal');
  if (workspace.keepUntil && isKept(workspace.keepUntil, now)) holds.push('keep_list');

  return {
    ...base,
    kind: contract ? 'contract' : 'trial',
    endedAt,
    dueAt,
    due: dueAt ? dueAt.getTime() <= now.getTime() : facts.payment !== 'own',
    holds,
  };
}

/** `keepUntil` is a day: the workspace is exempt until that day is over (UTC). */
export function isKept(keepUntil: Date, now: Date): boolean {
  return keepUntil.getTime() + DAY_MS > now.getTime();
}

const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase();

function latest(dates: Array<Date | null>): Date | null {
  const times = dates.filter((date) => date !== null).map((date) => date.getTime());
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}
