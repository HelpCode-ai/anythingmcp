import { interpolateDeep, interpolateString } from '../common/env-interpolation.util';
import { findUnresolvedPlaceholders } from '../common/unresolved-placeholders.util';
import {
  clientAssertionSettingsFrom,
  isPrivateKeyJwt,
  type ClientAssertionSettings,
} from './engines/client-assertion.util';

/**
 * What the "Authorize with Provider" flow of a REST/GraphQL connector needs,
 * worked out from the connector's stored authConfig.
 *
 * Two things the stored config alone does not give:
 *
 * 1. Placeholders. A connector installed before its credentials were typed
 *    keeps `{{ETSY_CLIENT_ID}}` in authConfig and the value in envVars; the
 *    tool path resolves them at call time, and this flow has to as well, or
 *    the provider is sent `client_id={{ETSY_CLIENT_ID}}`.
 *
 * 2. Endpoints the catalog added later. authConfig is copied into the row at
 *    install and the catalog re-sync never touches it, so a connector
 *    installed before its adapter gained an `authorizationUrl` has none and
 *    the button could only answer "No authorization URL configured". When the
 *    row has none, the catalog adapter it was installed from supplies the
 *    authorization URL (and the scopes / token URL / token auth method /
 *    pushed authorization request URL, each only if the row lacks it). Nothing is written at this point: the stored
 *    config is untouched unless and until the user completes the flow.
 *
 * Values that the row already has always win over the catalog's.
 */
export interface RestAuthorizeSettings {
  clientId: string;
  clientSecret?: string;
  authorizationUrl: string;
  tokenUrl: string;
  scope?: string;
  tokenAuthMethod?: string;
  /** private_key_jwt only: how to sign the client assertion (resolved). */
  clientAssertion?: ClientAssertionSettings;
  /**
   * Whether the flow uses PKCE (RFC 7636). True unless `pkce: false` is set,
   * see resolvePkce.
   */
  pkce: boolean;
  /**
   * The `redirect_uri` value to send to the provider in place of this
   * server's callback URL, resolved; undefined sends the callback URL as
   * always. See resolveProviderRedirectUri.
   */
  providerRedirectUri?: string;
  /**
   * The provider's pushed authorization request endpoint (RFC 9126),
   * resolved. When set, the authorization request is pushed there first and
   * the browser is sent to the authorization URL with `client_id` and
   * `request_uri` only. Unset: the parameters go in the authorization URL,
   * as always.
   */
  parUrl?: string;
  /**
   * Settings taken from the catalog because the row lacked them, to be
   * written to the row's authConfig once the authorization succeeds, so the
   * OAuth settings form shows what was used and a later re-authorization
   * does not depend on the catalog.
   */
  adopted: Record<string, string>;
  /** `{{VAR}}` names in the client id/secret that no env var fills. */
  missingVars: string[];
}

const ADOPTABLE = [
  'authorizationUrl',
  'scopes',
  'tokenUrl',
  'tokenAuthMethod',
  'parUrl',
] as const;

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v : undefined;

/** `pkce` as stored: a boolean, or its string form; anything else is unset. */
function pkceFlag(v: unknown): boolean | undefined {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return undefined;
}

/**
 * Whether the authorization-code flow sends PKCE (`code_challenge` on
 * authorize, `code_verifier` on the code exchange).
 *
 * On by default: Etsy and X require it, and most other providers ignore
 * it. `authConfig.pkce: false` turns it off for providers that refuse it:
 * LinkedIn's standard web flow answers 401 invalid_client to a token request
 * that carries a code_verifier (LinkedIn reserves PKCE for its native-app
 * flow).
 *
 * The row's own value wins. A row without one takes the catalog adapter's,
 * because authConfig is copied once at install and neither the catalog
 * re-sync nor export/import carries it: a connector installed before its
 * adapter set `pkce: false` would otherwise keep failing.
 */
export function resolvePkce(
  storedAuthConfig: Record<string, unknown> | null | undefined,
  catalogAuthConfig?: Record<string, unknown> | null,
): boolean {
  return (
    pkceFlag(storedAuthConfig?.pkce) ??
    pkceFlag(catalogAuthConfig?.pkce) ??
    true
  );
}

/**
 * `authConfig.providerRedirectUri`: what the authorization request and the
 * code exchange send as `redirect_uri`, when the provider wants something
 * other than the callback URL there.
 *
 * eBay does: its `redirect_uri` is the app's RuName, a name eBay assigns
 * (`Jane_Doe-JaneDoe-MyApp-abcdef`). The RuName's "auth accepted URL", set
 * in eBay's developer portal, is what sends the browser back to this
 * server's callback; the callback route and the state check are the same
 * as for every other provider.
 *
 * Usually a placeholder (`{{EBAY_RUNAME}}`), resolved from the connector's
 * env vars. The row's own value wins; a row without one takes the catalog
 * adapter's, like `pkce`, because a connector installed before its adapter
 * set it would otherwise send the callback URL and be refused.
 */
export function resolveProviderRedirectUri(
  storedAuthConfig: Record<string, unknown> | null | undefined,
  catalogAuthConfig: Record<string, unknown> | null | undefined,
  envVars: Record<string, string> | null | undefined,
): {
  /** As written in the config, placeholders included. */
  raw?: string;
  /** Resolved; absent while a variable it uses has no value. */
  value?: string;
  fromCatalog: boolean;
} {
  const own = str(storedAuthConfig?.providerRedirectUri);
  const raw = own ?? str(catalogAuthConfig?.providerRedirectUri);
  if (!raw) return { fromCatalog: false };
  const value = interpolateString(raw, envVars ?? {}).trim();
  const resolved = value !== '' && findUnresolvedPlaceholders(value).length === 0;
  return { raw, ...(resolved ? { value } : {}), fromCatalog: !own };
}

export function resolveRestAuthorizeSettings(
  storedAuthConfig: Record<string, unknown>,
  envVars: Record<string, string> | null | undefined,
  catalogAuthConfig?: Record<string, unknown> | null,
  /** The adapter's `previousOAuthScopes`: scope sets it asked for before. */
  previousScopes?: readonly string[],
): RestAuthorizeSettings {
  const cfg = interpolateDeep(storedAuthConfig, envVars ?? {});

  const adopted: Record<string, string> = {};
  // Only when the row has no authorization URL of its own: a row that has
  // one was configured by someone (install or the OAuth settings form), and
  // mixing its endpoints with the catalog's would be a guess.
  if (!str(cfg.authorizationUrl) && catalogAuthConfig) {
    for (const key of ADOPTABLE) {
      // Scopes may name an optional variable (eBay's EBAY_FINANCES_SCOPE):
      // resolved here, an unset one left out (resolveScopeList).
      const fromCatalog =
        key === 'scopes'
          ? str(resolveScopeList(catalogAuthConfig[key], envVars))
          : str(catalogAuthConfig[key]);
      // A catalog value with a placeholder (a tenant in the host, say) would
      // need the install-time credentials to resolve; leave those alone.
      if (
        fromCatalog &&
        !str(cfg[key]) &&
        findUnresolvedPlaceholders(fromCatalog).length === 0
      ) {
        adopted[key] = fromCatalog;
      }
    }
  }

  // 3. Scopes the catalog added later. A catalog connector keeps the scopes it
  //    was installed with, and the re-sync never touches authConfig, so when
  //    an adapter gains write tools (Etsy's listings_w, Oct 2026) the
  //    connector's token can never be granted them: re-authorizing asks for
  //    the old list again. An adapter that widens its scopes lists the sets it
  //    used to ask for (`previousOAuthScopes`); a row holding exactly one of
  //    them was never narrowed by hand, so it asks for the current set. Any
  //    other row, a hand-picked subset included, is left as it is.
  //
  //    The current set may also be none at all: an adapter that stopped
  //    sending `scope` (Mercado Libre, whose newer apps get a token narrowed
  //    to whatever `scope` names) clears the old set, adopted as an empty
  //    string, so the request carries no scope parameter and the row stores
  //    the empty value once the authorization succeeds.
  const updated = updatedScopes(str(cfg.scopes), catalogAuthConfig, previousScopes, envVars);
  if (updated !== undefined && adopted.scopes === undefined) adopted.scopes = updated;

  // 4. A redirect value the provider wants instead of the callback URL
  //    (eBay's RuName). Kept as written (placeholder included) when adopted,
  //    so an edit of the env var later still reaches it.
  const redirect = resolveProviderRedirectUri(storedAuthConfig, catalogAuthConfig, envVars);
  if (redirect.fromCatalog && redirect.raw) adopted.providerRedirectUri = redirect.raw;

  const merged = { ...cfg, ...adopted };
  const clientId = str(merged.clientId) ?? '';
  const clientSecret = str(merged.clientSecret);
  const tokenUrl = str(merged.tokenUrl) ?? '';
  const tokenAuthMethod = str(merged.tokenAuthMethod);
  const parUrl = str(merged.parUrl)?.trim();

  // private_key_jwt signs with a key instead of sending a secret, so the key
  // and the claims (Revolut's `iss` is the redirect domain) are what has to
  // be set before the provider can be asked for consent.
  const clientAssertion = isPrivateKeyJwt(tokenAuthMethod)
    ? clientAssertionSettingsFrom(merged, tokenUrl)
    : undefined;

  return {
    clientId,
    clientSecret,
    authorizationUrl: str(merged.authorizationUrl) ?? '',
    tokenUrl,
    // An install that left an optional scope variable empty stored
    // "… sell.marketing " (trailing space); one without the variable at all
    // still holds its placeholder. Neither reaches the provider as such.
    scope: str(resolveScopeList(merged.scopes, envVars)),
    tokenAuthMethod,
    clientAssertion,
    pkce: resolvePkce(cfg, catalogAuthConfig),
    ...(redirect.value ? { providerRedirectUri: redirect.value } : {}),
    ...(parUrl ? { parUrl } : {}),
    adopted,
    missingVars: findUnresolvedPlaceholders(
      [
        ...(clientAssertion
          ? [clientId, clientAssertion.privateKey, clientAssertion.claims ?? {}]
          : [clientId, clientSecret ?? '']),
        // An empty RuName would send eBay `redirect_uri=` and an error page:
        // until it resolves, its variables count as missing.
        ...(redirect.raw && !redirect.value ? [redirect.raw] : []),
        // A PAR URL with a tenant placeholder no env var fills would be
        // pushed to a broken address.
        ...(parUrl ? [parUrl] : []),
      ],
    ),
  };
}

/**
 * The catalog's current scopes when the row holds exactly one of the sets the
 * adapter used to ask for (order and separators aside), otherwise undefined.
 * An empty string when the catalog adapter now declares no scopes: the old
 * set is dropped and no scope is sent.
 */
function updatedScopes(
  row: string | undefined,
  catalogAuthConfig: Record<string, unknown> | null | undefined,
  previous: readonly string[] | undefined,
  envVars: Record<string, string> | null | undefined,
): string | undefined {
  if (!row || !catalogAuthConfig || !previous?.length) return undefined;
  // The catalog's list as this connector would ask for it: an optional scope
  // variable resolved from its env vars, or left out while unset.
  const catalog = resolveScopeList(catalogAuthConfig.scopes, envVars) ?? '';
  if (findUnresolvedPlaceholders(catalog).length > 0) return undefined;
  const key = (v: string) => v.split(/[\s,]+/).filter(Boolean).sort().join(' ');
  if (key(row) === key(catalog)) return undefined;
  return previous.some((p) => key(p) === key(row)) ? catalog : undefined;
}

const PLACEHOLDER = /\{\{[^{}]+\}\}/g;

/**
 * A scope list as the provider is sent it.
 *
 * An adapter may add a scope that only some connectors can be granted through
 * an optional variable. eBay grants `sell.finances` per keyset, and a keyset
 * without it fails the whole sign-in (invalid_scope), so the eBay adapter's
 * `authConfig.scopes` ends in `{{EBAY_FINANCES_SCOPE}}` and only a connector
 * that sets that variable asks for it.
 *
 * Placeholders are resolved from the env vars; one whose variable is unset is
 * left out (no provider has a scope called `{{EBAY_FINANCES_SCOPE}}`), and the
 * gap an unset or empty variable leaves is closed: the provider gets "a b c",
 * never "a b c " or "a  b", and "x,y", never "x,y,". A list that needs none of
 * this comes back unchanged. Undefined for anything that is not a string.
 */
export function resolveScopeList(
  raw: unknown,
  envVars: Record<string, string> | null | undefined,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const collapsed = interpolateString(raw, envVars ?? {})
    .replace(PLACEHOLDER, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed.includes(',')) return collapsed;
  const entries = collapsed.split(',');
  if (entries.every((e) => e.trim() !== '')) return collapsed;
  return entries
    .map((e) => e.trim())
    .filter(Boolean)
    .join(',');
}
