import { createHmac, randomBytes } from 'crypto';
import { isDeepStrictEqual } from 'util';
import type { AdapterDefinition } from '../adapters/catalog';

/**
 * The health check sweep (GET /api/connectors/health-check) and an adapter's
 * declared check call (`probe`).
 *
 * The sweep runs whenever someone opens the dashboard, for every active
 * connector, and nobody chose the calls it makes. So a check call runs there
 * under two conditions a "Test connection" does not need: it can only read,
 * and one that passed is not repeated for a while.
 */

/**
 * How long a check call that passed counts for the next sweeps.
 *
 * Unlike the GET on the base URL it replaces, a check call counts against the
 * provider's limits, and some are tight: Mirakl wants its account call about
 * once a day, Microsoft Clarity allows ten calls a day, Brave bills each one.
 * Half a day keeps it to about two a day and still checks anew each morning.
 */
export const SWEEP_PASS_REUSE_MS = 12 * 60 * 60 * 1000;

/** Connectors remembered at most; the oldest go first. */
export const MAX_REMEMBERED = 10_000;

/**
 * Key of the settings fingerprint below. Random per process, like the cache it
 * serves: the fingerprint covers credentials, so it is keyed (HMAC) and means
 * nothing outside this process.
 */
const SETTINGS_KEY = randomBytes(32);

/** What a token renewal rewrites in authConfig; it changes no credential. */
const RENEWED_AUTH_FIELDS = new Set(['accessToken', 'refreshToken', 'expiresAt', 'expiresIn', 'obtainedAt']);

/**
 * Whether the sweep may run the connector's copy of the adapter's check tool.
 *
 * A GET only reads. A check sent with another verb (SHEIN's is a POST) is
 * known to read only as the catalog wrote it, so the connector's copy must
 * still be that one: an edited copy can do anything.
 */
export function sweepMayRun(
  adapter: Pick<AdapterDefinition, 'tools'>,
  stored: { name: string; endpointMapping: unknown },
): boolean {
  const method = String((stored.endpointMapping as { method?: unknown } | null)?.method ?? '').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return true;
  const catalog = adapter.tools.find((t) => t.name === stored.name);
  return !!catalog && isDeepStrictEqual(asJson(stored.endpointMapping), asJson(catalog.endpointMapping));
}

/** As the database column holds it: plain objects, no `undefined`. */
function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null));
}

/**
 * A handle on everything a user can change that decides whether the check
 * passes. A renewed access token is left out: it would end the wait hourly.
 */
export function checkedSettings(
  connector: { baseUrl: string; authType: string; headers?: unknown; envVars?: unknown; config?: unknown },
  authConfig: Record<string, unknown> | undefined,
  endpointMapping: unknown,
): string {
  const auth = Object.entries(authConfig ?? {}).filter(([name]) => !RENEWED_AUTH_FIELDS.has(name));
  const { baseUrl, authType, headers, envVars, config } = connector;
  return createHmac('sha256', SETTINGS_KEY)
    .update(JSON.stringify([baseUrl, authType, headers, envVars, config, auth, endpointMapping]))
    .digest('hex');
}

/** Check calls that passed, by connector. Per process, so a restart checks anew. */
export class PassedChecks {
  private readonly passed = new Map<string, { settings: string; at: number }>();

  /** When the check of these settings last passed, or null when it is due. */
  passedAt(connectorId: string, settings: string, now = Date.now()): number | null {
    const last = this.passed.get(connectorId);
    return last && last.settings === settings && now - last.at < SWEEP_PASS_REUSE_MS ? last.at : null;
  }

  remember(connectorId: string, settings: string, now = Date.now()): void {
    this.passed.delete(connectorId);
    this.passed.set(connectorId, { settings, at: now });
    if (this.passed.size > MAX_REMEMBERED) this.passed.delete(this.passed.keys().next().value as string);
  }

  forget(connectorId: string): void {
    this.passed.delete(connectorId);
  }
}

/** The sweep's message for a check it did not repeat. */
export function passedEarlierMessage(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / 60_000);
  const age = minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
  return `Connection successful (checked ${age}; Test connection checks again)`;
}
