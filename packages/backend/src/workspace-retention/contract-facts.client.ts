import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { DeploymentService } from '../common/deployment.service';
import { LICENSE_API_URL, licenseServiceHeaders } from '../license/license.service';
import type { ContractFacts } from './workspace-retention.rule';

/** Limits of the licence site's route. */
export const MAX_WORKSPACES = 100;
const MAX_KEYS = 50;
const MAX_EMAILS = 500;

export interface ContractFactsQuery {
  organizationId: string;
  licenceKeys: string[];
  emails: string[];
}

/**
 * Asks the licence site (POST /api/license/contract-facts, service token) for
 * the payments and the contract end of workspaces: Stripe is only known there.
 *
 * A workspace missing from the answer has no answer. Null when the site could
 * not be asked at all. Nothing is ever read as "no payment" by default.
 */
@Injectable()
export class ContractFactsClient {
  private readonly logger = new Logger(ContractFactsClient.name);

  constructor(private readonly deployment: DeploymentService) {}

  async facts(workspaces: ContractFactsQuery[]): Promise<Map<string, ContractFacts> | null> {
    if (!this.deployment.isCloud()) return null;
    const headers = licenseServiceHeaders();
    if (!headers['x-amcp-service-token']) {
      this.logger.error('Cannot ask the licence site for contracts: LICENSE_SERVICE_TOKEN is not set.');
      return null;
    }
    // More than the site takes would fail the whole request; such a workspace is left without an answer.
    const asked = workspaces.filter((w) => w.licenceKeys.length <= MAX_KEYS && w.emails.length <= MAX_EMAILS);
    if (asked.length === 0) return new Map();
    try {
      const { data } = await axios.post(
        `${LICENSE_API_URL}/api/license/contract-facts`,
        { workspaces: asked },
        // The first request reads every subscription from Stripe.
        { timeout: 120_000, headers },
      );
      const wanted = new Set(asked.map((w) => w.organizationId));
      const answers = new Map<string, ContractFacts>();
      for (const raw of Array.isArray(data?.workspaces) ? data.workspaces : []) {
        const facts = parseContractFacts(raw);
        if (facts && wanted.has(facts.organizationId)) answers.set(facts.organizationId, facts);
      }
      return answers;
    } catch (err: any) {
      this.logger.warn(`Contract facts unavailable (${err?.response?.status ?? 'no response'}).`);
      return null;
    }
  }
}

/** Null unless every field is there and of the right kind. */
export function parseContractFacts(raw: any): ContractFacts | null {
  if (!raw || typeof raw !== 'object' || typeof raw.organizationId !== 'string') return null;
  if (![null, 'own', 'same_address', 'unclear'].includes(raw.payment)) return null;
  if ([raw.paid, raw.dpaAccepted, raw.manualLicence].some((v) => typeof v !== 'boolean')) return null;
  const date = (value: unknown): Date | null | undefined => {
    if (value === null) return null;
    const parsed = typeof value === 'string' ? new Date(value) : undefined;
    return parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined;
  };
  const contractEndedAt = date(raw.contractEndedAt);
  const licenceExpiresAt = date(raw.licenceExpiresAt);
  if (contractEndedAt === undefined || licenceExpiresAt === undefined) return null;
  return {
    organizationId: raw.organizationId,
    payment: raw.payment,
    paid: raw.paid,
    dpaAccepted: raw.dpaAccepted,
    contractEndedAt,
    licenceExpiresAt,
    manualLicence: raw.manualLicence,
  };
}
