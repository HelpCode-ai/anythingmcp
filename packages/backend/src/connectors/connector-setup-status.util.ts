import { getAdapter } from '../adapters/catalog';
import { isMachineGrant } from './oauth-grant.util';
import { userVariableNames } from './user-credential.util';
import { shopeeNeedsAuthorization } from './engines/shopee-token.service';
import { tiktokShopMissingAppVars, tiktokShopNeedsAuthorization } from './engines/tiktok-shop-token.service';
import { iopNeedsAuthorization } from './engines/iop-token.service';
import { sheinNeedsAuthorization } from './engines/shein-token.service';
import { interpolateDeep, interpolateString } from '../common/env-interpolation.util';
import { serverFallbackCoveredVars, serverFallbackMissingVars } from './server-fallback-vars.util';
import { CALLER_CONTEXT_PREFIX } from '../common/caller-context.util';
import {
  findUnresolvedPlaceholders,
  findUnresolvedVariables,
} from '../common/unresolved-placeholders.util';

/**
 * Whether a connector can serve calls yet.
 *
 * - `ready`: every variable it references has a value, and an OAuth connector
 *   that needs a browser authorization has one.
 * - `needs_input`: a variable is still empty (a credential, a tenant, an
 *   address). Every call would fail before reaching the API.
 * - `needs_authorization`: the client settings are there but nobody has
 *   completed "Authorize with Provider" yet.
 *
 * Connectors that are not ready are not listed on MCP: a model that sees their
 * tools calls them and gets an error the user cannot fix from the chat.
 */
export type SetupStatus = 'ready' | 'needs_input' | 'needs_authorization';

export interface SetupState {
  status: SetupStatus;
  /** Variables without a value, when status is needs_input. */
  missing: string[];
}

export interface SetupStatusInput {
  authType: string;
  /** Decrypted auth config: object, or the JSON string the registry keeps. */
  authConfig?: unknown;
  baseUrl?: string | null;
  headers?: unknown;
  envVars?: unknown;
  config?: unknown;
  /**
   * USER: every user authorizes on their own (user-credential.util), so the
   * connector itself is never "authorized" and that is not a reason to hold
   * it back. Each call checks the caller's own sign-in instead.
   */
  credentialScope?: string;
  /**
   * The endpoint mappings of the connector's tools. Some adapters use a
   * variable only there: Odoo's JSON-RPC adapter sends ODOO_API_KEY in the
   * request body, so without the tools a connector with no key looked ready,
   * a chat install said "its tools are available now" without asking for the
   * key, and every call came back "Access Denied".
   */
  toolMappings?: unknown[];
}

/** Auth config fields that an authorization fills in, not the user. */
const TOKEN_FIELDS = new Set(['accessToken', 'refreshToken', 'expiresAt', 'expiresIn']);

function parseAuthConfig(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  // Own properties only: a "__proto__" key stays a plain entry.
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
      .map(([k, v]) => [k, String(v)]),
  );
}

function hasRealValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  const text = String(value).trim();
  return text !== '' && findUnresolvedPlaceholders(text).length === 0;
}

/** The authorization URL a browser OAuth flow would use, row first, then the catalog. */
function browserAuthorizationUrl(
  authConfig: Record<string, unknown>,
  config: unknown,
): string | undefined {
  if (authConfig.authorizationUrl) return String(authConfig.authorizationUrl);
  const slug = (config as { adapterSlug?: unknown } | null)?.adapterSlug;
  if (typeof slug !== 'string') return undefined;
  const catalog = getAdapter(slug)?.connector.authConfig as
    | Record<string, unknown>
    | undefined;
  return catalog?.authorizationUrl ? String(catalog.authorizationUrl) : undefined;
}

/**
 * Installed from a catalog adapter that bridges a vendor's MCP server. With
 * OAUTH2 such a connector gets its endpoints from the server's metadata when
 * the user authorizes, so there is no authorization URL to look for; until
 * then it has no token and every call would fail. (A user-created MCP
 * connector is left as it was: it may carry a token typed in by hand.)
 */
function isCatalogMcpBridge(config: unknown): boolean {
  const slug = (config as { adapterSlug?: unknown } | null)?.adapterSlug;
  return typeof slug === 'string' && getAdapter(slug)?.connector.type === 'MCP';
}

/**
 * The variables to resolve placeholders with. An empty value counts as unset,
 * except for an optional variable of the connector's catalog adapter saved
 * empty on purpose: it resolves to '' when the connector runs, and that is
 * its meaning (Microsoft SQL Server: no MSSQL_DOMAIN means a SQL login, not
 * Windows authentication). Dropping it reported the connector as "Still
 * empty: MSSQL_DOMAIN" and kept it off MCP. An optional variable that was
 * never saved still counts as unset: it would stay a literal placeholder.
 */
function resolvableEnvVars(input: SetupStatusInput): Record<string, string> {
  const values = asStringMap(input.envVars);
  const raw = input.envVars;
  const slug = (input.config as { adapterSlug?: unknown } | null)?.adapterSlug;
  const optional = typeof slug === 'string' ? getAdapter(slug)?.optionalEnvVars : undefined;
  if (optional?.length && raw && typeof raw === 'object') {
    for (const name of optional) {
      if (!(name in values) && (raw as Record<string, unknown>)[name] === '') values[name] = '';
    }
  }
  // A variable every user enters for themselves (config.userVariables) is
  // empty on the connector on purpose: each call checks the caller's own
  // value instead. It must not hold the connector back as "still empty", or
  // its tools would never be listed and nobody could be told to connect.
  if (input.credentialScope === undefined || input.credentialScope === 'USER') {
    for (const name of userVariableNames(input.config)) values[name] = PER_USER_VALUE;
  }
  return values;
}

/** Stands in for a per-user variable when only the connector's readiness is computed. Never sent. */
const PER_USER_VALUE = 'per-user';

export function computeSetupState(input: SetupStatusInput): SetupState {
  const envVars = resolvableEnvVars(input);
  const options = { reservedPrefix: CALLER_CONTEXT_PREFIX };
  const authConfig = interpolateDeep(parseAuthConfig(input.authConfig), envVars, options);
  const isBrowserOAuth =
    input.authType === 'OAUTH2' &&
    !isMachineGrant(authConfig.grant) &&
    (!!browserAuthorizationUrl(authConfig, input.config) || isCatalogMcpBridge(input.config));

  // Tokens of a browser OAuth connector are written by the authorization; a
  // placeholder there means "not authorized yet", not "fill in this field".
  const checkedAuth = isBrowserOAuth
    ? Object.fromEntries(Object.entries(authConfig).filter(([k]) => !TOKEN_FIELDS.has(k)))
    : authConfig;

  const serverCovered = new Set(serverFallbackCoveredVars(input.config, envVars));
  const missing = [
    ...new Set([
      ...findUnresolvedPlaceholders({
        baseUrl: input.baseUrl ? interpolateString(input.baseUrl, envVars, options) : undefined,
        headers: input.headers ? interpolateDeep(input.headers, envVars, options) : undefined,
        authConfig: checkedAuth,
      }),
      ...missingToolVariables(input, envVars),
      // A TikTok Shop connector leaves its app variables empty to use the
      // server's app; on a server without one they are still to fill in.
      ...tiktokShopMissingAppVars(input.authType, authConfig),
      // Same for a variable the adapter lets the server provide
      // (serverFallbackEnvVars, Billbee's application key).
      ...serverFallbackMissingVars(input.config, envVars),
    ]),
  ]
    .filter((name) => !name.startsWith(CALLER_CONTEXT_PREFIX))
    // An unresolved {{VAR}} the server fills in at call time is no gap.
    .filter((name) => !serverCovered.has(name))
    .sort();
  if (missing.length > 0) return { status: 'needs_input', missing };

  if (
    isBrowserOAuth &&
    input.credentialScope !== 'USER' &&
    !hasRealValue(authConfig.refreshToken) &&
    !hasRealValue(authConfig.accessToken)
  ) {
    return { status: 'needs_authorization', missing: [] };
  }
  // A Shopee shop (HMAC with tokenProvider "shopee") is authorized from the
  // connector page too. False for every other connector.
  if (shopeeNeedsAuthorization(input.authType, authConfig)) {
    return { status: 'needs_authorization', missing: [] };
  }
  // Same for a TikTok Shop shop (HMAC with tokenProvider "tiktok-shop").
  if (tiktokShopNeedsAuthorization(input.authType, authConfig)) {
    return { status: 'needs_authorization', missing: [] };
  }
  // And for a seller at an IOP gateway (HMAC with tokenProvider "iop":
  // Lazada, Miravia, AliExpress seller).
  if (iopNeedsAuthorization(input.authType, authConfig)) {
    return { status: 'needs_authorization', missing: [] };
  }
  // And for a SHEIN shop (HMAC with tokenProvider "shein"): no stored
  // openKeyId and secretKey yet.
  if (sheinNeedsAuthorization(input.authType, authConfig)) {
    return { status: 'needs_authorization', missing: [] };
  }
  return { status: 'ready', missing: [] };
}

/**
 * Variables the tools use that have no value. Only names shaped like a
 * connector variable count (a body may carry the upstream's own `{{name}}`
 * templates). For a catalog connector only the variables its adapter requires
 * count, so a tool-level option (Statsig's console key) does not hold the
 * whole connector back; the call itself still refuses to send the placeholder.
 */
function missingToolVariables(input: SetupStatusInput, envVars: Record<string, string>): string[] {
  if (!input.toolMappings?.length) return [];
  const unresolved = findUnresolvedVariables(input.toolMappings).filter((name) => !envVars[name]);
  if (unresolved.length === 0) return [];
  const slug = (input.config as { adapterSlug?: unknown } | null)?.adapterSlug;
  const adapter = typeof slug === 'string' ? getAdapter(slug) : undefined;
  if (!adapter) return unresolved;
  const required = new Set(adapter.requiredEnvVars ?? []);
  return unresolved.filter((name) => required.has(name));
}
