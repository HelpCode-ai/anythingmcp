import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { getAdapter } from '../adapters/catalog';
import { interpolateString } from '../common/env-interpolation.util';

/**
 * Server-provided fallbacks for connector variables (`serverFallbackEnvVars`).
 *
 * Some providers identify the integration, not the customer, with one of the
 * credentials: Billbee asks integrations to use one application key
 * (X-Billbee-Api-Key) for all their users, who still sign in with their own
 * login and API password. A catalog adapter maps such a connector variable to
 * a server variable:
 *
 *   "serverFallbackEnvVars": { "BILLBEE_API_KEY": "BILLBEE_PLATFORM_API_KEY" }
 *
 * When the connector's own value is empty (or an unfilled `{{VAR}}`) and the
 * server sets the variable, the server's value is filled into the connector
 * headers that reference the variable, in memory, for that request only. It
 * is never written to the connector, never put into its variables (so no
 * tool argument, response, listing or log can carry it) and is masked like
 * the connector's own secrets. A connector with a value of its own always
 * sends that one.
 *
 * Read from the process environment, the same on Cloud and self-hosted. Kept
 * narrow on purpose:
 *   - only the catalog adapter named by the connector's `adapterSlug` decides
 *     the mapping, and only for variables it declares as optional;
 *   - the server variable must be `<SLUG>_PLATFORM_...` of that adapter
 *     (`billbee` → `BILLBEE_PLATFORM_`), so no adapter can read another
 *     server setting;
 *   - only headers of the adapter's template are filled, and only when the
 *     connector still calls the adapter's own host: a connector pointed
 *     elsewhere never receives the server's value.
 */

/** Empty, or a `{{VARIABLE}}` nobody filled in. */
export function isBlankValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  const text = String(value).trim();
  return !text || /\{\{/.test(text);
}

/** `billbee` → `BILLBEE_PLATFORM_`, `tiktok-shop` → `TIKTOK_SHOP_PLATFORM_`. */
export function platformVarPrefix(slug: string): string {
  return `${slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_PLATFORM_`;
}

/** Whether `serverVar` is a name an adapter with this slug may read. */
export function isAllowedServerVar(slug: string, serverVar: string): boolean {
  const prefix = platformVarPrefix(slug);
  return serverVar.startsWith(prefix) && /^[A-Z0-9_]+$/.test(serverVar) && serverVar.length > prefix.length;
}

type Env = Record<string, string | undefined>;

interface FallbackAdapter {
  slug: string;
  optionalEnvVars?: string[];
  connector: { baseUrl: string; headers?: Record<string, string> };
  serverFallbackEnvVars?: Record<string, string>;
}

function adapterSlugOf(connectorConfig: unknown): string | undefined {
  const slug = (connectorConfig as { adapterSlug?: unknown } | null | undefined)?.adapterSlug;
  return typeof slug === 'string' && slug ? slug : undefined;
}

/** The adapter's mappings that pass the rules above, connector variable → server variable. */
export function serverFallbackMappings(adapter: FallbackAdapter | null | undefined): Array<[string, string]> {
  const raw = adapter?.serverFallbackEnvVars;
  if (!adapter || !raw || typeof raw !== 'object') return [];
  const optional = new Set(adapter.optionalEnvVars ?? []);
  return Object.entries(raw).filter(
    ([connectorVar, serverVar]) =>
      typeof serverVar === 'string' && optional.has(connectorVar) && isAllowedServerVar(adapter.slug, serverVar),
  );
}

function serverValue(env: Env, serverVar: string): string | undefined {
  const value = String(env[serverVar] ?? '').trim();
  return value || undefined;
}

/**
 * The adapter's connector variables the server provides right now (their
 * server variable is set). Only names, never values: the setup page shows
 * such a field as optional and needs no value for it.
 */
export function serverProvidedVars(
  adapter: FallbackAdapter | null | undefined,
  env: Env = process.env,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [connectorVar, serverVar] of serverFallbackMappings(adapter)) {
    if (serverValue(env, serverVar)) out.set(connectorVar, serverVar);
  }
  return out;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export interface ServerFallbackResult {
  headers: Record<string, string> | undefined;
  /** Server variables whose value went into the headers. Names only. */
  usedServerVars: string[];
  /** The values filled in, to mask in logs, errors and results. Never store or return them. */
  secretValues: string[];
}

/**
 * The resolved headers of an outgoing request with the server's fallback
 * values filled in where the connector has none of its own (see above).
 * `headers` and `baseUrl` are the connector's, already resolved from its
 * variables. Returns the same headers object when nothing applies.
 */
export function withServerFallbackHeaders(
  input: {
    headers: Record<string, string> | undefined;
    baseUrl: string | undefined;
    connectorConfig: unknown;
    envVars: Record<string, unknown> | null | undefined;
  },
  env: Env = process.env,
  adapterLookup: (slug: string) => FallbackAdapter | null = getAdapter,
): ServerFallbackResult {
  const unchanged: ServerFallbackResult = { headers: input.headers, usedServerVars: [], secretValues: [] };
  const slug = adapterSlugOf(input.connectorConfig);
  if (!slug) return unchanged;
  const adapter = adapterLookup(slug);
  const mappings = serverFallbackMappings(adapter);
  if (!adapter || mappings.length === 0) return unchanged;
  // Only towards the adapter's own (fixed) host.
  const template = adapter.connector.baseUrl;
  if (!input.baseUrl || /\{\{/.test(template) || !sameOrigin(input.baseUrl, template)) return unchanged;
  const templateHeaders = adapter.connector.headers ?? {};
  const envVars = input.envVars ?? {};

  let headers = input.headers;
  const used: string[] = [];
  const secrets: string[] = [];
  for (const [connectorVar, serverVar] of mappings) {
    // A value of the connector's own always wins.
    if (!isBlankValue(envVars[connectorVar])) continue;
    const value = serverValue(env, serverVar);
    if (!value) continue;
    const reference = new RegExp(`\\{\\{\\s*${connectorVar}\\s*\\}\\}`);
    for (const [name, tmpl] of Object.entries(templateHeaders)) {
      if (typeof tmpl !== 'string' || !reference.test(tmpl)) continue;
      const existing = Object.keys(headers ?? {}).find((h) => h.toLowerCase() === name.toLowerCase());
      // A header the connector fills itself (a key stored before the variable was cleared).
      if (existing !== undefined && !isBlankValue(headers?.[existing])) continue;
      const filled = interpolateString(tmpl, { [connectorVar]: value });
      if (/\{\{/.test(filled)) continue;
      const next = { ...(headers ?? {}) };
      if (existing !== undefined) delete next[existing];
      next[existing ?? name] = filled;
      headers = next;
      if (!used.includes(serverVar)) used.push(serverVar);
      if (!secrets.includes(value)) secrets.push(value);
    }
  }
  return used.length === 0 ? unchanged : { headers, usedServerVars: used, secretValues: secrets };
}

/**
 * Connector variables still to fill before the connector can work: those the
 * adapter lets the server provide, left empty on the connector, on a server
 * that does not set them. For the setup status and the setup check, since
 * the variables are optional in the catalog (empty is how a connector asks
 * for the server's value).
 */
export function serverFallbackMissingVars(
  connectorConfig: unknown,
  envVars: Record<string, unknown> | null | undefined,
  env: Env = process.env,
  adapterLookup: (slug: string) => FallbackAdapter | null = getAdapter,
): string[] {
  const slug = adapterSlugOf(connectorConfig);
  if (!slug) return [];
  const values = envVars ?? {};
  return serverFallbackMappings(adapterLookup(slug))
    .filter(([connectorVar, serverVar]) => isBlankValue(values[connectorVar]) && !serverValue(env, serverVar))
    .map(([connectorVar]) => connectorVar);
}

/**
 * The connector variables the server covers for this connector (empty on the
 * connector, set on the server): an unresolved `{{VAR}}` of theirs is no
 * missing value.
 */
export function serverFallbackCoveredVars(
  connectorConfig: unknown,
  envVars: Record<string, unknown> | null | undefined,
  env: Env = process.env,
  adapterLookup: (slug: string) => FallbackAdapter | null = getAdapter,
): string[] {
  const slug = adapterSlugOf(connectorConfig);
  if (!slug) return [];
  const values = envVars ?? {};
  return serverFallbackMappings(adapterLookup(slug))
    .filter(([connectorVar, serverVar]) => isBlankValue(values[connectorVar]) && !!serverValue(env, serverVar))
    .map(([connectorVar]) => connectorVar);
}

/**
 * What the setup check says when such a variable is empty and the server does
 * not provide it.
 */
export function serverFallbackMissingMessage(label: string, serverVar: string): string {
  return `${label} is required: enter it here, or set ${serverVar} in the server's environment.`;
}

/** One alert per process in this window, however many calls are refused. */
export const PLATFORM_REFUSAL_ALERT_WINDOW_MS = 60 * 60 * 1000;
/**
 * Distinct connectors refused with the server's value within the window
 * before the alert: one customer's wrong login or password also answers 401,
 * a revoked server value fails every connector that uses it.
 */
export const PLATFORM_REFUSAL_MIN_CONNECTORS = 2;

/**
 * The aggregated signal for a provider refusing a server-provided value
 * (HTTP 401 on a call that used it): one Logger error with a fixed message
 * and one Sentry message with a fixed fingerprint per server variable, at
 * most once per window per process, and only once calls of several
 * connectors were refused. The connectors themselves are not marked and
 * their owners are not emailed: the fix is the operator's.
 */
export class PlatformCredentialRefusalAlert {
  private readonly logger = new Logger('PlatformCredentialRefusal');
  /** Server variable → connector id → time of its last refusal. */
  private readonly refusals = new Map<string, Map<string, number>>();
  /** Server variable → time of its last alert. */
  private readonly alerted = new Map<string, number>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly capture: (message: string, serverVar: string, connectors: number) => void = (
      message,
      serverVar,
      connectors,
    ) => {
      if (!Sentry.isInitialized()) return;
      Sentry.captureMessage(message, {
        level: 'error',
        fingerprint: ['platform-credential-refused', serverVar],
        tags: { platformVar: serverVar },
        extra: { connectorsRefused: connectors },
      });
    },
  ) {}

  /** A 401 on a call that sent the server's value of `serverVar`. Returns true when it alerted. */
  refused(serverVar: string, connectorId: string, adapterSlug?: string): boolean {
    const now = this.now();
    const window = PLATFORM_REFUSAL_ALERT_WINDOW_MS;
    const seen = this.refusals.get(serverVar) ?? new Map<string, number>();
    seen.set(connectorId || 'unsaved', now);
    for (const [id, at] of seen) if (now - at > window) seen.delete(id);
    this.refusals.set(serverVar, seen);
    if (seen.size < PLATFORM_REFUSAL_MIN_CONNECTORS) return false;
    const last = this.alerted.get(serverVar);
    if (last !== undefined && now - last < window) return false;
    this.alerted.set(serverVar, now);
    const message =
      `The provider refused the server's ${serverVar} (HTTP 401 for several connectors): ` +
      'it may have been revoked or changed. Check the value in the server environment.';
    this.logger.error(`${message} adapter=${adapterSlug ?? 'unknown'} connectors=${seen.size}`);
    try {
      this.capture(message, serverVar, seen.size);
    } catch {
      // Monitoring must never fail a tool call.
    }
    return true;
  }
}
