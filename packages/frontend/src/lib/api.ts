import type { ClickIds, SignupAttribution } from './attribution';
import type { CheckoutSource } from './checkout-source';

// Use relative paths so requests go to the same origin.
// In production (Docker / Railway) Next.js rewrites proxy /api/* to the backend.
const API_BASE = process.env.NEXT_PUBLIC_API_URL || '';

interface RequestOptions {
  method?: string;
  body?: unknown;
  token?: string;
  skipAutoLogout?: boolean;
  headers?: Record<string, string>;
}

// Emitted when any authenticated request gets a 401 — auth-context listens for this.
export const AUTH_EXPIRED_EVENT = 'amcp:auth-expired';

export class ApiError extends Error {
  status: number;
  body: any;
  constructor(message: string, status: number, body: any) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * A fetch that rejects with a plain object instead of resolving with the
 * response, e.g. `{ status: 401, error: true, body: { message } }`: what a
 * browser extension wrapping `window.fetch` does (ANYTHINGMCP-CLOUD-FRONTEND-H,
 * Safari). Callers tell a refused session from a network failure with
 * `instanceof ApiError`, so such an object becomes one, with a stack.
 * Anything else (a TypeError from the network, an AbortError) is returned
 * as it is.
 */
export function asApiError(reason: unknown): unknown {
  if (reason instanceof Error || typeof reason !== 'object' || reason === null) return reason;
  const { status, body, message } = reason as { status?: unknown; body?: unknown; message?: unknown };
  if (typeof status !== 'number') return reason;
  const said = (body as { message?: unknown } | null | undefined)?.message;
  const text =
    typeof said === 'string' && said ? said : typeof message === 'string' && message ? message : `API error: ${status}`;
  return new ApiError(text, status, body ?? null);
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, token } = options;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers ?? {}),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Auto-logout on 401 for authenticated requests, except when explicitly opting out
  // (self-delete intentionally returns 401 for wrong password — let the caller handle it)
  const signOutOn401 = (status: number) => {
    if (status === 401 && token && !options.skipAutoLogout) {
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    }
  };

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    const error = asApiError(err);
    if (error instanceof ApiError) signOutOn401(error.status);
    throw error;
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ message: response.statusText }));
    signOutOn401(response.status);
    const message = errorBody.message || errorBody.error || `API error: ${response.status}`;
    throw new ApiError(message, response.status, errorBody);
  }

  return response.json();
}

/**
 * Fetch an export file as text, with the file name the server suggests.
 * `secretsIncluded` comes from the X-Secrets-Included response header.
 */
async function downloadExport(
  path: string,
  token: string,
): Promise<{ text: string; filename: string; contentType: string; secretsIncluded: boolean }> {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({ message: response.statusText }));
    if (response.status === 401) window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    throw new ApiError(errorBody.message || `API error: ${response.status}`, response.status, errorBody);
  }
  const text = await response.text();
  const disposition = response.headers.get('Content-Disposition') || '';
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] || 'connector.anythingmcp.json';
  return {
    text,
    filename,
    contentType: response.headers.get('Content-Type') || 'application/octet-stream',
    secretsIncluded: response.headers.get('X-Secrets-Included') === 'true',
  };
}

// Auth
export const auth = {
  /** Ends this session on the server; never throws (the browser forgets it either way). */
  logout: (token: string) =>
    request<{ message: string }>('/api/auth/logout', { method: 'POST', token, skipAutoLogout: true }).then(
      () => undefined,
      () => undefined,
    ),
  /** Ends every dashboard session and AI app sign-in of the account; API keys keep working. */
  logoutAll: (token: string) =>
    request<{ message: string }>('/api/auth/logout-all', { method: 'POST', token, skipAutoLogout: true }),
  // `turnstileToken`: only when the server has Turnstile on (see useTurnstile).
  login: (email: string, password: string, turnstileToken?: string) =>
    request<{ accessToken: string; user: any; needsLicenseSetup?: boolean }>('/api/auth/login', {
      method: 'POST',
      body: { email, password, ...(turnstileToken && { turnstileToken }) },
    }),
  register: (
    email: string,
    password: string,
    name: string,
    acceptTerms: boolean,
    attribution?: SignupAttribution,
    turnstileToken?: string,
  ) =>
    // Self-hosted answers with a session. Cloud answers `verificationRequired`
    // whether or not the address already has an account; sign in to continue.
    // `attribution` (cloud only) says where the visitor came from; see lib/attribution.ts.
    request<{
      accessToken?: string;
      user?: any;
      isFirstUser?: boolean;
      verificationRequired?: boolean;
      message?: string;
    }>('/api/auth/register', {
      method: 'POST',
      body: {
        email,
        password,
        name,
        acceptTerms,
        ...(attribution && { attribution }),
        ...(turnstileToken && { turnstileToken }),
      },
    }),
  // Cloud only: the signed-in user's own sign-up click id, if they granted ad
  // consent; `{}` otherwise and on self-hosted. Never logs out on a 401.
  attributionClickIds: (token: string) =>
    request<ClickIds & { ad_consent?: 'granted'; captured_at?: string }>('/api/auth/attribution/click-ids', {
      token,
      skipAutoLogout: true,
    }),
  forgotPassword: (email: string, turnstileToken?: string) =>
    request<{ message: string }>('/api/auth/forgot-password', {
      method: 'POST',
      body: { email, ...(turnstileToken && { turnstileToken }) },
    }),
  resetPassword: (token: string, newPassword: string) =>
    request<{ message: string }>('/api/auth/reset-password', {
      method: 'POST',
      body: { token, newPassword },
    }),
  inviteUser: (data: { email: string; role: string; mcpRoleId?: string }, token: string) =>
    request<{ message: string; inviteUrl: string; emailSent: boolean; emailError?: string }>('/api/auth/invite', {
      method: 'POST',
      body: data,
      token,
    }),
  verifyInvite: (token: string) =>
    request<{ email: string; role: string; valid: boolean; exists?: boolean; ssoOnly?: boolean }>(
      `/api/auth/invite/verify?token=${token}`,
    ),
  acceptInvite: (data: { token: string; password?: string; name?: string }, token?: string) =>
    // Cloud: a new account answers `user.emailVerified: false` and
    // `verificationRequired: true`; it then enters the code sent to it.
    request<{ accessToken: string; user: any; verificationRequired?: boolean }>('/api/auth/accept-invite', {
      method: 'POST',
      body: data,
      // When the invitee is already signed in (accepting an invite to another
      // of their addresses), send the session so the server can skip the
      // password challenge.
      token,
    }),
  verifyEmail: (code: string, token: string) =>
    request<{ message: string; emailVerified: boolean }>('/api/auth/verify-email', {
      method: 'POST',
      body: { code },
      token,
    }),
  resendVerification: (token: string) =>
    request<{ message: string }>('/api/auth/resend-verification', {
      method: 'POST',
      token,
    }),
};

// Users
export interface OnboardingState {
  id: string;
  emailVerified: boolean;
  createdAt: string;
  onboardingCompletedAt: string | null;
  onboardingLastReminderAt: string | null;
  onboardingReminderCount: number;
  emailMarketingOptOut: boolean;
}

export const users = {
  me: (token: string) =>
    request<any>('/api/users/me', { token }),
  onboardingState: (token: string) =>
    request<OnboardingState>('/api/users/me/onboarding-state', { token }),
  updateOnboardingState: (
    data: { completed?: boolean; emailMarketingOptOut?: boolean },
    token: string,
  ) =>
    request<OnboardingState>('/api/users/me/onboarding-state', {
      method: 'PATCH',
      body: data,
      token,
    }),
  updateProfile: (data: { name?: string; email?: string }, token: string) =>
    request('/api/users/me', { method: 'PUT', body: data, token }),
  changePassword: (data: { currentPassword: string; newPassword: string }, token: string) =>
    request<{ message?: string; error?: string }>('/api/users/me/password', { method: 'PUT', body: data, token }),
  // Admin
  list: (token: string) =>
    request<any[]>('/api/users', { token }),
  updateRole: (id: string, role: string, token: string) =>
    request(`/api/users/${id}/role`, { method: 'PUT', body: { role }, token }),
  /**
   * Admin: change a member's name and/or the admin-only description. A field
   * left out is not changed; an empty description clears it. 409 with
   * `code` `name_shared` (Cloud, other workspaces) or `name_scim_managed`.
   */
  updateMember: (id: string, data: { name?: string; description?: string }, token: string) =>
    request<{ id: string; name: string | null; description: string | null; changed: string[] }>(
      `/api/users/${id}`,
      { method: 'PATCH', body: data, token },
    ),
  delete: (id: string, token: string) =>
    request(`/api/users/${id}`, { method: 'DELETE', token }),
  /** Ends sessions, revokes MCP keys and removes access to this workspace. Reversible. */
  deactivate: (id: string, token: string) =>
    request<{ message: string; keysDeactivated?: number }>(`/api/users/${id}/deactivate`, { method: 'POST', token }),
  /** Restores the membership only — revoked keys stay revoked. */
  reactivate: (id: string, token: string) =>
    request<{ message: string }>(`/api/users/${id}/reactivate`, { method: 'POST', token }),
  /**
   * Forces one member to sign in again on every client: dashboard sessions
   * and AI-client connections, including ones holding a refresh token. MCP
   * API keys are NOT sessions and are untouched unless `revokeApiKeys` is set.
   */
  revokeSessions: (id: string, data: { revokeApiKeys?: boolean }, token: string) =>
    request<{ message: string; self: boolean; apiKeysRevoked: number; crossOrgMemberships: number }>(
      `/api/users/${id}/revoke-sessions`,
      { method: 'POST', body: data, token },
    ),
  deleteSelf: (data: { password?: string; confirm: 'DELETE' }, token: string) =>
    request<{ message: string }>('/api/users/me', {
      method: 'DELETE',
      body: data,
      token,
      skipAutoLogout: true,
    }),
  invitations: (token: string) =>
    request<any[]>('/api/users/invitations', { token }),
  deleteInvitation: (id: string, token: string) =>
    request(`/api/users/invitations/${id}`, { method: 'DELETE', token }),
};

// Organizations
export const organizations = {
  getCurrent: (token: string) =>
    request<{ id: string; name: string; createdAt: string }>('/api/organizations/current', { token }),
  updateCurrent: (data: { name?: string }, token: string) =>
    request<{ id: string; name: string }>('/api/organizations/current', { method: 'PUT', body: data, token }),
  listMine: (token: string) =>
    request<Array<{ id: string; name: string; role: string; joinedAt: string }>>('/api/organizations/mine', { token }),
  switchOrg: (organizationId: string, token: string) =>
    request<{ accessToken: string; user: any; organization: any }>('/api/organizations/switch', {
      method: 'POST', body: { organizationId }, token,
    }),
  create: (name: string, token: string) =>
    request<{ id: string; name: string }>('/api/organizations', { method: 'POST', body: { name }, token }),
  deleteCurrent: (data: { confirmName: string }, token: string) =>
    request<{
      message: string;
      accessToken: string;
      user: { id: string; email: string; name: string | null; role: string; organizationId: string };
      organization: { id: string; name: string };
      autoCreated: boolean;
    }>('/api/organizations/current', { method: 'DELETE', body: data, token }),
  /**
   * Forces every member to sign in again. Includes the caller unless
   * `excludeSelf` is set, so pass `skipAutoLogout` semantics from the page:
   * the response itself succeeds, the NEXT request is what gets a 401.
   */
  revokeSessions: (
    data: { confirmName: string; excludeSelf?: boolean; revokeApiKeys?: boolean },
    token: string,
  ) =>
    request<{
      message: string;
      selfIncluded: boolean;
      membersAffected: number;
      crossOrgMembersAffected: number;
      apiKeysRevoked: number;
    }>('/api/organizations/current/revoke-sessions', { method: 'POST', body: data, token }),
};

/**
 * The AI clients connected to the shared `/mcp` endpoint, and what each may
 * reach. Lives here rather than in the client itself because a client cannot be
 * relied on to ask again — Claude holds a refresh token for 30 days and reuses
 * cached credentials, so "disconnect and reconnect" does not reliably re-open
 * the choice. Changes here take effect on the connection's next request.
 */
export const mcpConnections = {
  list: (token: string) =>
    request<
      {
        clientId: string;
        clientName: string;
        revoked: boolean;
        servers: { id: string; name: string }[];
        wholeWorkspace: { id: string; name: string } | null;
        connectedAt: string;
        updatedAt: string;
      }[]
    >('/api/mcp-connections', { token }),
  targets: (token: string) =>
    request<
      {
        organizationId: string;
        organizationName: string;
        servers: { id: string; name: string; connectorCount: number }[];
      }[]
    >('/api/mcp-connections/targets', { token }),
  update: (
    clientId: string,
    body: { organizationId?: string; serverIds?: string[] },
    token: string,
  ) =>
    request<{ ok: boolean; reason?: string }>(
      `/api/mcp-connections/${clientId}`,
      { method: 'PUT', body, token },
    ),
  revoke: (clientId: string, token: string) =>
    request<{ ok: boolean }>(`/api/mcp-connections/${clientId}`, {
      method: 'DELETE',
      token,
    }),
};

// Connectors

/**
 * How an OAuth2 connector gets its access token. `authorization_code` signs in
 * at the provider ("Authorize with Provider"); `client_credentials` and
 * `password` ask the token endpoint with stored credentials, again whenever
 * the token expires.
 */
/** Whose credential a connector's calls carry: the connector's own, or each user's. */
/** An Instagram professional account a Meta sign-in reaches (meta-auth.controller.ts). */
export interface MetaInstagramAccount {
  id: string;
  username?: string;
  /** The Facebook Page it is linked to (Facebook Login only). */
  pageName?: string;
}

export type CredentialScope = 'SHARED' | 'USER';

export interface MyConnectorCredential {
  connected: boolean;
  /** Whether the workspace may use per-user sign-in at all (Enterprise). */
  available?: boolean;
  /** Whether this server offers per-user values for API key, token or login connectors. */
  variablesEnabled?: boolean;
  /** How users connect: a provider sign-in, or their own values of some variables. */
  mode?: 'oauth' | 'variables';
  /** `variables`: what to enter. Labels only; no value is ever returned. */
  variables?: UserVariableField[];
  /** `variables`: the ones the user has not entered yet. */
  missingVariables?: string[];
  /** `variables`: callers without their own values use the connector's (an admin's explicit choice). */
  sharedFallback?: boolean;
  authorizedAt?: string;
  authStatus?: string | null;
  authStatusMessage?: string | null;
}

/** One per-user variable as a form asks for it. */
export interface UserVariableField {
  name: string;
  label: string;
  /** A password field; never shown back. */
  secret: boolean;
  help?: string;
  example?: string;
}

/** A member who connected their own account, as an owner or admin sees it: never a token or value. */
export interface ConnectedUser {
  userId: string;
  email: string;
  name: string | null;
  connectedAt: string;
  updatedAt: string;
  complete: boolean;
  authStatus: string | null;
}

export type OAuthGrant = 'authorization_code' | 'client_credentials' | 'password';

/** GET :id/webhook/events' shape — metadata only; the controller leaves `payload` out. */
export interface RecentWebhookEvent {
  id: string;
  provider: string;
  eventType: string | null;
  externalId: string | null;
  receivedAt: string;
}

/** True for the grants that need no sign-in at the provider. */
export function isMachineGrant(grant: string | undefined): boolean {
  return grant === 'client_credentials' || grant === 'password';
}

export interface CatalogBaseUrlChange {
  from: string;
  to: string;
  /**
   * catalog-moved — the connector still holds what the catalog gave it.
   * user-edited   — the operator changed it; do not overwrite silently.
   * unknown       — installed before baselines were recorded.
   */
  provenance: 'catalog-moved' | 'user-edited' | 'unknown';
}

export interface CatalogDiff {
  catalogManaged: boolean;
  slug?: string;
  catalogVersion?: string;
  connectorVersion?: string | null;
  updated?: Array<{ name: string; kind: 'safe' | 'structural' }>;
  added?: string[];
  removed?: string[];
  /** The user's own tools on this connector: never changed by an update. */
  custom?: string[];
  instructionsRefreshable?: boolean;
  baseUrl?: CatalogBaseUrlChange | null;
  isUpToDate?: boolean;
  isSafeClass?: boolean;
}

/**
 * Added by the server to a connector, tool or import answer when a secret
 * typed into a URL, header or tool was moved into an encrypted variable
 * (and referenced as {{VAR}}). Never carries the secret itself.
 */
export interface SecretMoveSummary {
  secretsMoved?: Array<{ variable: string; field: string; kind: string; pattern: string }>;
  renamedTools?: string[];
  secretsNotice?: string;
}

/** `message`, followed by the server's note about moved secrets, if any. */
export function withSecretsNotice(message: string, res: unknown): string {
  const summary = (res ?? {}) as SecretMoveSummary;
  const parts = [message];
  if (summary.secretsNotice) parts.push(summary.secretsNotice);
  if (summary.renamedTools?.length) {
    parts.push(
      `Renamed ${summary.renamedTools.length === 1 ? 'a tool whose name contained it' : 'tools whose names contained it'}: ${summary.renamedTools.join(', ')}.`,
    );
  }
  return parts.filter(Boolean).join(' ');
}

/** Part of an import answer: tools that could not take the name the source gives them. */
export interface ImportNameSummary {
  /** Matched tools that kept their name because another tool already uses the new one. */
  renameConflicts?: Array<{ toolId: string; kept: string; wanted: string }>;
  /** Parsed tools not created because their name is already in use. */
  skipped?: string[];
}

/**
 * `withSecretsNotice`, plus a warning about tool names the import could not
 * apply. The import itself succeeded; this only tells the admin why a tool
 * kept its old name or was left out.
 */
export function withImportNotice(message: string, res: unknown): string {
  const summary = (res ?? {}) as ImportNameSummary;
  const parts = [withSecretsNotice(message, res)];
  const conflicts = summary.renameConflicts ?? [];
  if (conflicts.length) {
    const list = conflicts.map((c) => `${c.kept} (wanted ${c.wanted})`).join(', ');
    parts.push(
      `Warning: ${conflicts.length === 1 ? 'one tool kept its name' : `${conflicts.length} tools kept their names`} because another tool already uses the new one: ${list}. Rename or delete the other tool and import again to apply it.`,
    );
  }
  if (summary.skipped?.length) {
    parts.push(
      `Warning: not imported, the name is used twice: ${summary.skipped.join(', ')}.`,
    );
  }
  return parts.join(' ');
}

export interface Connector {
  id: string;
  name: string;
  type: string;
  slug?: string;
  baseUrl?: string;
  isActive?: boolean;
  authType?: string;
  icon?: string | null;
  setupStatus?: string;
  missingVariables?: string[];
  /** 'iop': the seller authorizes at an Alibaba IOP gateway (Lazada, Miravia, AliExpress seller); 'shein': SHEIN's store authorization. */
  tokenProvider?: string;
  /** Credential health: 'needs_reauth' (calls fail until fixed) or 'expiring'. */
  authStatus?: string | null;
  authStatusCode?: string | null;
  authStatusMessage?: string | null;
  authStatusAt?: string | null;
  tokenExpiresAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  webhookEnabled?: boolean;
  webhookProvider?: string | null;
  /** DATABASE: whether a CA certificate is stored. The certificate itself is never sent. */
  hasCaCertificate?: boolean;
  [key: string]: unknown;
}

export const connectors = {
  list: (token: string) =>
    request<Connector[]>('/api/connectors', { token }),
  proxyAvailability: (token: string) =>
    request<{ available: boolean; egressIps?: string[] }>('/api/connectors/proxy-availability', { token }),
  /**
   * `attachedToServer` is the MCP server the backend put the connector on, or
   * null when the workspace has none yet. Attaching used to be a separate step
   * the caller had to remember.
   */
  create: (data: unknown, token: string) =>
    request<any & { attachedToServer: { id: string; name: string } | null } & SecretMoveSummary>(
      '/api/connectors',
      { method: 'POST', body: data, token },
    ),
  get: (id: string, token: string) =>
    request<any>(`/api/connectors/${id}`, { token }),
  /**
   * What the catalog has changed since this connector was installed. Tool
   * descriptions, parameters and endpoints — and, separately, the base URL,
   * which is reported but never applied by `resyncCatalog` unless asked:
   * a different host takes every tool down at once, and the operator may have
   * pointed it at their own region or sandbox on purpose.
   */
  catalogDiff: (id: string, token: string) =>
    request<CatalogDiff>(`/api/connectors/${id}/catalog-diff`, { token }),
  resyncCatalog: (id: string, token: string, opts?: { applyBaseUrl?: boolean }) =>
    request<CatalogDiff & { applied: boolean }>(
      `/api/connectors/${id}/resync-catalog${opts?.applyBaseUrl ? '?applyBaseUrl=true' : ''}`,
      { method: 'POST', token },
    ),
  update: (id: string, data: unknown, token: string) =>
    request<SecretMoveSummary>(`/api/connectors/${id}`, { method: 'PUT', body: data, token }),
  /** Non-secret OAuth2 settings, for pre-filling the edit form. */
  getOAuthConfig: (id: string, token: string) =>
    request<{
      clientId: string;
      /** How tokens are obtained: a sign-in at the provider, or a machine grant. */
      grant: OAuthGrant;
      authorizationUrl: string;
      tokenUrl: string;
      scopes: string;
      tokenAuthMethod: string;
      /** Whether "Authorize with Provider" sends PKCE (on unless turned off). */
      pkce: boolean;
      /** Pushed authorization request endpoint (RFC 9126); '' = not used. */
      parUrl?: string;
      /** Extra static parameters of the authorization request, as stored. */
      authorizationParams?: Record<string, string>;
      hasClientSecret: boolean;
      hasUsername: boolean;
      hasPassword: boolean;
      hasAccessToken: boolean;
      hasRefreshToken: boolean;
    }>(`/api/connectors/${id}/oauth-config`, { token }),
  /**
   * Partial update of the OAuth2 settings. Merges server-side, so editing one
   * field keeps the stored tokens and the rest of the configuration intact.
   */
  updateOAuthConfig: (
    id: string,
    data: {
      clientId?: string;
      clientSecret?: string;
      grant?: OAuthGrant;
      username?: string;
      password?: string;
      authorizationUrl?: string;
      tokenUrl?: string;
      scopes?: string;
      tokenAuthMethod?: string;
      pkce?: boolean;
      parUrl?: string;
      /** Replaces the stored set; {} removes it. */
      authorizationParams?: Record<string, string>;
    },
    token: string,
  ) =>
    request<{ message: string }>(`/api/connectors/${id}/oauth-config`, {
      method: 'PATCH',
      body: data,
      token,
    }),
  /**
   * The Login → Token settings, without the secrets: username and password
   * only as `hasUsername` / `hasPassword`, a login header holding a stored
   * secret empty and named in `maskedLoginHeaders`, a login body with a
   * literal secret left out (`loginBodyHidden`). '' = whole-body token.
   */
  getLoginTokenConfig: (id: string, token: string) =>
    request<{
      loginUrl: string;
      loginMethod: string;
      loginBody?: unknown;
      loginBodyHidden: boolean;
      hasLoginBodyTemplate: boolean;
      hasUsername: boolean;
      hasPassword: boolean;
      tokenJsonPath: string | string[];
      tokenSource: 'body' | 'cookie' | 'header';
      tokenTTLSeconds?: number;
      refreshOn401: boolean;
      loginHeaders: Record<string, string>;
      maskedLoginHeaders: string[];
    }>(`/api/connectors/${id}/login-token-config`, { token }),
  /**
   * Partial update of the Login → Token settings. Merges server-side, so the
   * settings the form does not show (header name, extra headers, token
   * source …) and fields left out keep their stored value.
   */
  updateLoginTokenConfig: (
    id: string,
    data: {
      loginUrl?: string;
      loginMethod?: string;
      loginBody?: unknown;
      username?: string | null;
      password?: string | null;
      tokenJsonPath?: string | string[];
      tokenTTLSeconds?: number | null;
      refreshOn401?: boolean;
      loginHeaders?: Record<string, string> | null;
    },
    token: string,
  ) =>
    request<{ message: string }>(`/api/connectors/${id}/login-token-config`, {
      method: 'PATCH',
      body: data,
      token,
    }),
  /**
   * Partial update of OAuth 1.0a credentials. Only the fields sent change; the
   * stored values are never returned to the browser.
   */
  updateOAuth1Config: (
    id: string,
    data: {
      consumerKey?: string;
      consumerSecret?: string;
      token?: string;
      tokenSecret?: string;
    },
    token: string,
  ) =>
    request<{ message: string }>(`/api/connectors/${id}/oauth1-config`, {
      method: 'PATCH',
      body: data,
      token,
    }),
  delete: (id: string, token: string) =>
    request(`/api/connectors/${id}`, { method: 'DELETE', token }),
  test: (id: string, token: string) =>
    request<{
      ok: boolean;
      message: string;
      kind?:
        | 'ok'
        | 'auth_failed'
        | 'not_found'
        | 'unreachable'
        | 'unsupported'
        | 'error';
      httpStatus?: number;
      /** The provider's own error code, when its answer names one. */
      code?: string;
      /** Set when the credentials are not what the provider refused. */
      reason?: RefusalReason;
      suggestedFix?: { action: string; hostname?: string; url?: string };
    }>(`/api/connectors/${id}/test`, { method: 'POST', token }),
  importSpec: (id: string, token: string) =>
    request<{ message: string; tools: any[] } & SecretMoveSummary & ImportNameSummary>(`/api/connectors/${id}/import-spec`, { method: 'POST', token }),
  importTools: (id: string, data: { source: string; content?: string; url?: string }, token: string) =>
    request<{ message: string; tools: any[] } & SecretMoveSummary & ImportNameSummary>(`/api/connectors/${id}/import`, { method: 'POST', body: data, token }),
  // Secrets come back from the server empty and named in `maskedEnvVars`;
  // sending one back empty keeps its stored value.
  updateEnvVars: (id: string, envVars: Record<string, string>, token: string) =>
    request<{ warnings?: string[]; maskedEnvVars?: string[] }>(`/api/connectors/${id}/env-vars`, { method: 'PUT', body: { envVars }, token }),
  exportAll: (token: string) =>
    request<{ version: string; exportedAt: string; secretsIncluded?: boolean; connectors: any[] }>('/api/connectors/export-all', { token }),
  importAll: (data: { connectors: any[] }, token: string) =>
    request<{ message: string; created: number; skipped: number; tools: number; errors?: string[] } & SecretMoveSummary>('/api/connectors/import-all', { method: 'POST', body: data, token }),
  // Takes the text of an export file, JSON or YAML; the server parses it.
  importFile: (content: string, token: string) =>
    request<{ message: string; created: number; skipped: number; tools: number; errors?: string[] } & SecretMoveSummary>('/api/connectors/import', { method: 'POST', body: { content }, token }),
  exportConnector: (id: string, format: 'json' | 'yaml', token: string) =>
    downloadExport(`/api/connectors/${encodeURIComponent(id)}/export?format=${format}`, token),
  healthCheck: (token: string) =>
    request<{ total: number; healthy: number; unhealthy: number; connectors: any[] }>('/api/connectors/health-check', { token }),
  oauthAuthorize: (id: string, token: string, returnTo?: string) =>
    request<{ authorizationUrl?: string; error?: string }>(
      `/api/connectors/${id}/oauth/authorize`,
      { method: 'POST', token, body: returnTo ? { returnTo } : undefined },
    ),
  /**
   * Shared credential or per-user sign-in (Enterprise, OAuth2 connectors).
   * USER removes the connector's own tokens; SHARED removes every user's.
   */
  setCredentialScope: (
    id: string,
    credentialScope: CredentialScope,
    token: string,
    /** Per-user values (API key, token or login connectors): which variables, and the shared fallback. */
    variables?: { userVariables: string[]; sharedFallback?: boolean },
  ) =>
    request<{ credentialScope: CredentialScope; userVariables?: string[]; sharedFallback?: boolean }>(
      `/api/connectors/${encodeURIComponent(id)}/credential-scope`,
      {
        method: 'PATCH',
        token,
        body: variables
          ? {
              credentialScope,
              userVariables: variables.userVariables,
              ...(variables.sharedFallback !== undefined ? { sharedFallback: variables.sharedFallback } : {}),
            }
          : { credentialScope },
      },
    ),
  /** Enter your own values of a connector's per-user variables. Stored only when the connection test passes. */
  setMyCredential: (id: string, variables: Record<string, string>, token: string) =>
    request<MyConnectorCredential>(`/api/connectors/${encodeURIComponent(id)}/my-credential`, {
      method: 'PUT',
      token,
      body: { variables },
    }),
  /** Who connected their own account (owner or admin). No token or value is returned. */
  listUserCredentials: (id: string, token: string) =>
    request<{ users: ConnectedUser[] }>(`/api/connectors/${encodeURIComponent(id)}/user-credentials`, { token }),
  /** The signed-in user's own sign-in to a per-user connector. No token is returned. */
  getMyCredential: (id: string, token: string) =>
    request<MyConnectorCredential>(`/api/connectors/${encodeURIComponent(id)}/my-credential`, { token }),
  disconnectMyCredential: (id: string, token: string) =>
    request<{ removed: boolean }>(`/api/connectors/${encodeURIComponent(id)}/my-credential`, {
      method: 'DELETE',
      token,
    }),
  /** Second half of "Authorize with Provider": exchange the code the provider sent back. */
  oauthComplete: (state: string, code: string, token: string) =>
    request<{ connectorId: string; toolsImported: number; returnTo?: string }>(
      '/api/mcp-oauth/complete',
      { method: 'POST', token, body: { state, code } },
    ),
  /** "Authorize with Provider" for a Shopee shop: the signed shop authorization link. */
  shopeeAuthorize: (id: string, token: string, returnTo?: string) =>
    request<{ authorizationUrl?: string; error?: string }>(
      `/api/shopee/connectors/${id}/authorize`,
      { method: 'POST', token, body: returnTo ? { returnTo } : undefined },
    ),
  /** Second half of a Shopee shop authorization: exchange the code Shopee sent back. */
  shopeeComplete: (state: string, code: string, shopId: string, token: string) =>
    request<{ connectorId: string; toolsImported: number; returnTo?: string }>(
      '/api/shopee/complete',
      { method: 'POST', token, body: { state, code, shopId } },
    ),
  /** "Authorize with Provider" for a TikTok shop: the seller authorization link. */
  tiktokShopAuthorize: (id: string, token: string, returnTo?: string) =>
    request<{ authorizationUrl?: string; redirectUrl?: string; error?: string }>(
      `/api/tiktok-shop/connectors/${id}/authorize`,
      { method: 'POST', token, body: returnTo ? { returnTo } : undefined },
    ),
  /** Second half of a TikTok Shop authorization: exchange the code TikTok sent back. */
  tiktokShopComplete: (state: string, code: string, token: string) =>
    request<{ connectorId: string; toolsImported: number; returnTo?: string }>(
      '/api/tiktok-shop/complete',
      { method: 'POST', token, body: { state, code } },
    ),
  /** "Authorize with Provider" for a seller at an IOP gateway (Lazada, Miravia, AliExpress seller). */
  iopAuthorize: (id: string, token: string, returnTo?: string) =>
    request<{ authorizationUrl?: string; redirectUrl?: string; error?: string }>(
      `/api/iop-auth/connectors/${id}/authorize`,
      { method: 'POST', token, body: returnTo ? { returnTo } : undefined },
    ),
  /** Second half of an IOP seller authorization: exchange the code the gateway sent back. */
  iopComplete: (state: string, code: string, token: string) =>
    request<{ connectorId: string; toolsImported: number; returnTo?: string }>(
      '/api/iop-auth/complete',
      { method: 'POST', token, body: { state, code } },
    ),
  /** The callback URL to register on a Lazada, Miravia or AliExpress seller app. */
  iopRedirectUri: (token: string) => request<{ redirectUri: string }>('/api/iop-auth/redirect-uri', { token }),
  /** "Authorize with Provider" for a SHEIN shop (SHEIN's store authorization). */
  sheinAuthorize: (id: string, token: string, returnTo?: string) =>
    request<{ authorizationUrl?: string; redirectUrl?: string; error?: string }>(
      `/api/shein-auth/connectors/${id}/authorize`,
      { method: 'POST', token, body: returnTo ? { returnTo } : undefined },
    ),
  /** Second half of a SHEIN store authorization: exchange the tempToken SHEIN sent back. */
  sheinComplete: (state: string, tempToken: string, token: string) =>
    request<{ connectorId: string; toolsImported: number; returnTo?: string }>(
      '/api/shein-auth/complete',
      { method: 'POST', token, body: { state, tempToken } },
    ),
  /** The redirect URL of a SHEIN store authorization. */
  sheinRedirectUri: (token: string) => request<{ redirectUri: string }>('/api/shein-auth/redirect-uri', { token }),
  /** Whether this server has its own TikTok Shop app, and the Redirect URL for a seller's own app. */
  tiktokShopPlatform: (token: string) =>
    request<{ available: boolean; redirectUrl: string }>('/api/tiktok-shop/platform', { token }),
  /** A TikTok Shop App Store install: add (or reuse) the connector and authorize it with the server's app. */
  tiktokShopInstall: (state: string, token: string) =>
    request<{ connectorId: string; toolsImported: number; created: boolean; returnTo?: string }>(
      '/api/tiktok-shop/install',
      { method: 'POST', token, body: { state } },
    ),
  /** Whether this server offers the WooCommerce one-click key (WOOCOMMERCE_ONE_CLICK and a public https server). */
  woocommerceOneClick: (token: string) =>
    request<{ available: boolean }>('/api/woocommerce/one-click', { token }),
  /** The shop's authorize link for a WooCommerce one-click key on a connector whose shop address is saved. */
  woocommerceAuthorize: (id: string, scope: 'read' | 'read_write', token: string, from?: string) =>
    request<{ authorizationUrl: string }>(`/api/woocommerce/connectors/${id}/authorize`, {
      method: 'POST',
      token,
      body: { scope, ...(from ? { from } : {}) },
    }),
  /** How a WooCommerce one-click key ended; `state` is the `user_id` WooCommerce adds to the return address. */
  woocommerceOneClickStatus: (id: string, state: string, token: string) =>
    request<{ status: 'pending' | 'working' | 'ready' | 'failed' | 'unknown'; message?: string }>(
      `/api/woocommerce/connectors/${id}/one-click-status?state=${encodeURIComponent(state)}`,
      { token },
    ),
  /** "Authorize with Facebook / Instagram" for an Instagram connector: the Meta login dialog. */
  metaAuthorize: (id: string, token: string, returnTo?: string) =>
    request<{ authorizationUrl?: string; redirectUrl?: string; error?: string }>(
      `/api/meta/connectors/${id}/authorize`,
      { method: 'POST', token, body: returnTo ? { returnTo } : undefined },
    ),
  /** Second half of a Meta sign-in; `accounts` when the user has to pick an Instagram account. */
  metaComplete: (state: string, code: string, token: string) =>
    request<{
      connectorId: string;
      toolsImported: number;
      returnTo?: string;
      account?: MetaInstagramAccount;
      accounts?: MetaInstagramAccount[];
      noAccount?: boolean;
      reason?: 'no_assets';
    }>('/api/meta/complete', { method: 'POST', token, body: { state, code } }),
  /** Store the Instagram account a Facebook sign-in should use. */
  /** The Instagram accounts an Instagram connector's Meta sign-in reaches, and the one in use. */
  metaAccounts: (id: string, token: string) =>
    request<{ connectorId: string; current?: string; accounts: MetaInstagramAccount[] }>(
      `/api/meta/connectors/${id}/accounts`,
      { token },
    ),
  metaChooseAccount: (id: string, accountId: string, token: string) =>
    request<{ connectorId: string; account: MetaInstagramAccount }>(`/api/meta/connectors/${id}/account`, {
      method: 'POST',
      token,
      body: { accountId },
    }),
  /** Whether this server has its own Meta apps, and the redirect URI for an app of your own. */
  metaPlatform: (token: string) =>
    request<{ facebook: boolean; unified?: boolean; instagram: boolean; redirectUrl: string }>('/api/meta/platform', {
      token,
    }),
  oauthRedirectUri: (token: string) =>
    request<{ redirectUri: string }>('/api/connectors/oauth/redirect-uri', { token }),
  discoverTools: (id: string, token: string) =>
    request<{ message: string; tools: any[]; error?: string } & SecretMoveSummary & ImportNameSummary>(
      `/api/connectors/${id}/discover-tools`,
      { method: 'POST', token },
    ),
  /** The URL to paste into the provider's webhook settings; built server-side from SERVER_URL. */
  webhookUrl: (id: string, token: string) =>
    request<{ url: string }>(`/api/connectors/${encodeURIComponent(id)}/webhook/url`, { token }),
  webhookEvents: (id: string, token: string, opts?: { limit?: number; since?: string }) => {
    const query = new URLSearchParams();
    if (opts?.limit) query.set('limit', String(opts.limit));
    if (opts?.since) query.set('since', opts.since);
    const qs = query.toString();
    return request<{ events: RecentWebhookEvent[] }>(
      `/api/connectors/${encodeURIComponent(id)}/webhook/events${qs ? `?${qs}` : ''}`,
      { token },
    );
  },
};

/** One-time links an AI client hands out to finish a connector's setup. */
/** A dashboard session handed back with a setup link, for the link's workspace. */
export interface SetupLinkSession {
  accessToken: string;
  user: { id: string; email: string; name: string | null; role: string; organizationId: string | null };
}

/**
 * Sent on the requests that turn the recent sign-in cookie into a session:
 * another origin cannot add it without a CORS preflight it does not pass.
 */
const DASHBOARD_HEADER = { 'X-AMCP-Dashboard': '1' };

/**
 * The account this browser signed in with on the authorization page a short
 * while ago (connecting Claude, ChatGPT, …): the sign-in page offers
 * "Continue as …" instead of asking for the password again.
 */
export const recentSignIn = {
  who: async (): Promise<{ email: string; name: string | null } | null> => {
    try {
      const response = await fetch(`${API_BASE}/api/auth/recent-sign-in`);
      if (response.status !== 200) return null;
      const body = await response.json();
      return typeof body?.email === 'string' ? body : null;
    } catch {
      return null;
    }
  },
  continue: () =>
    request<SetupLinkSession>('/api/auth/recent-sign-in', { method: 'POST', headers: DASHBOARD_HEADER }),
  /** On sign-out: the next sign-in page offers nothing. */
  forget: () => fetch(`${API_BASE}/api/auth/recent-sign-in`, { method: 'DELETE' }).then(() => undefined, () => undefined),
};

export const setupLinks = {
  /** Signed in: `session` is set when the link's connector is in another workspace. */
  resolve: (token: string, authToken: string, from?: string) =>
    request<{ redirect: string; session?: SetupLinkSession }>('/api/setup-links/resolve', {
      method: 'POST',
      token: authToken,
      body: { token, ...(from ? { from } : {}) },
    }),
  /**
   * Not signed in to the dashboard, right after signing in to connect an AI
   * client: the backend checks the sign-in cookie that browser received.
   */
  open: (token: string, from?: string) =>
    request<{ redirect: string; session: SetupLinkSession }>('/api/setup-links/open', {
      method: 'POST',
      headers: DASHBOARD_HEADER,
      body: { token, ...(from ? { from } : {}) },
    }),
};

/**
 * The File Search plugin's folder setup, opened from its authorization page
 * (login.controller.ts): the backend checks the sign-in just made there and
 * returns a dashboard session on the granted workspace plus the wizard path.
 */
export const fileSearchSetup = {
  openFromAuthorize: (csrf: string, option: string) =>
    request<{ ok: true; redirect: string; session: SetupLinkSession }>('/auth/file-search/session', {
      method: 'POST',
      headers: DASHBOARD_HEADER,
      body: { csrf, option },
    }),
};

// Adapters (built-in connector recipes)
export type SetupKind = 'none' | 'credentials' | 'oauth_browser';

/** One choice of a variable that takes one of a fixed list of values. */
export interface EnvVarOption {
  /** What is stored and sent. */
  value: string;
  /** What the user picks. */
  label: string;
}

export interface EnvVarDescriptor {
  name: string;
  required: boolean;
  label: string;
  kind: 'address' | 'credential' | 'setting';
  secret: boolean;
  help?: string;
  example?: string;
  pattern?: string;
  /** Shown when the value does not match `pattern`. */
  patternMessage?: string;
  link?: string;
  advanced?: boolean;
  /** A fixed list of choices: the form shows a select, and only these values are accepted. */
  options?: EnvVarOption[];
  /** Required, but found by the setup check when left empty (an Odoo database name). */
  lookedUp?: boolean;
  /** Another variable that never holds the same value (Etsy: the Keystring and the Shared Secret). */
  differsFrom?: string;
  /** PEM certificates: the form shows a text area and checks the text. */
  format?: 'pem-certificate';
}

export interface AdapterSetupInfo {
  slug: string;
  name: string;
  description: string;
  instructions?: string;
  icon: string;
  docsUrl?: string;
  connector: {
    name: string;
    type: string;
    baseUrl: string;
    authType: string;
    /** The adapter's template (no secrets): `tokenProvider` says how a shop is authorized. */
    authConfig?: { tokenProvider?: string };
  };
  envVars: EnvVarDescriptor[];
  setupKind: SetupKind;
  /** What is needed before starting (Markdown), shown above the form. */
  prerequisites?: string;
  /** A step-by-step setup, shown instead of the form (see backend setup-guide.ts). */
  setupGuide?: SetupGuide;
  /** The provider refuses calls from addresses not registered with it. */
  requiresIpAllowlist?: boolean;
  /** The addresses this instance calls APIs from (EGRESS_IPS); empty when not configured. */
  egressIps?: string[];
}

export type SetupEffortKind = 'none' | 'one_click' | 'api_key' | 'own_app' | 'admin_needed';

export interface SetupEffort {
  effort: SetupEffortKind;
  minutes: number;
}

export interface SetupGuideStep {
  id: string;
  title: string;
  body?: string;
  /** Opened in a new tab. May start with {{VAR}}, a value entered in an earlier step. */
  action?: { label: string; url: string };
  /** What to type or pick on the provider's page; `value` may hold {{redirectUri}}. */
  values?: Array<{ label: string; value: string; note?: string; pick?: boolean }>;
  image?: { src: string; alt: string; capturedAt: string };
  fields?: string[];
  problems?: Array<{ q: string; a: string }>;
  confirm?: string;
  /** Continue saves the values on the connector and asks the provider whether it accepts the keys. */
  saveAndCheck?: boolean;
  /** Shown while the provider refuses the saved keys (an Etsy app awaiting approval); skipped once it accepts them. */
  waitForProvider?: boolean;
  /** The user registers AnythingMCP's outbound IP address in this step: the page shows it here. */
  showEgressIps?: boolean;
}

export interface SetupGuide extends SetupEffort {
  examples?: string[];
  needs?: string[];
  why?: string;
  steps: SetupGuideStep[];
}

/** The provider does not accept calls from this server's address, or the app or user lacks a permission. */
export type RefusalReason = 'ip_not_allowed' | 'permission';

export type VerifyResult =
  | {
      ok: true;
      toolName: string;
      durationMs: number;
      sample: string;
      /**
       * Values the check changed to get through (an Odoo database name the
       * address names itself): filled into the form and saved.
       */
      corrected?: Record<string, string>;
      /** What was changed, in a sentence. */
      note?: string;
    }
  | {
      ok: false;
      kind: string;
      message: string;
      /** As on success: values to fill in although the check still failed (then a refused key). */
      corrected?: Record<string, string>;
      missing?: string[];
      fields?: Record<string, string>;
      /** Those of `fields` refused for holding the same value as another field (`differsFrom`). */
      sameValue?: string[];
      status?: number | null;
      suggest?: string;
      suggestName?: string;
      /**
       * The same suggestion, ready to act on: the setup of `slug`, started
       * with `prefill` (addresses and settings entered here, never a secret).
       * An Odoo below 19 offers the JSON-RPC connector this way.
       */
      switchTo?: { slug: string; name: string; prefill: Record<string, string> };
      /**
       * The provider refused the app keys in a way that may be an app awaiting
       * its approval (Etsy: Pending) or a wrong secret of an active app (Etsy
       * answers both with the same 403): the page keeps the keys, and the owner
       * is emailed once they are accepted.
       */
      appPending?: boolean;
      /** The provider's own error code, when its answer names one. */
      code?: string;
      /** Set when the credentials are not what the provider refused. */
      reason?: RefusalReason;
    }
  | { ok: null; skipped: 'authorization' | 'no_probe' };

export type ConnectorSetupStatus = 'ready' | 'needs_input' | 'needs_authorization';

/** A catalog connector serving the API at a URL the user typed. */
export interface CatalogUrlMatch {
  slug: string;
  name: string;
  icon: string;
  description: string;
  toolCount: number;
}

export const adapters = {
  list: (token: string) =>
    request<any[]>('/api/adapters', { token }),
  get: (slug: string, token: string) =>
    request<any>(`/api/adapters/${slug}`, { token }),
  import: (slug: string, token: string, credentials?: Record<string, string>) =>
    request<{
      message: string;
      connectorId: string;
      toolsCreated: number;
      attachedToServer?: { id: string; name: string } | null;
      probe?: ImportProbeResult | null;
    }>(
      `/api/adapters/${slug}/import`,
      { method: 'POST', token, body: credentials ? { credentials } : undefined },
    ),
  /** Full adapter with each variable described, for the guided setup. */
  describe: (slug: string, token: string) =>
    request<AdapterSetupInfo>(`/api/adapters/${slug}`, { token }),
  /** Try credentials before saving: nothing is stored. */
  /** `source`: where the setup was opened from (setup page `?source=`), kept on a failed check's event. */
  verify: (slug: string, token: string, credentials: Record<string, string>, connectorId?: string, source?: string) =>
    request<VerifyResult>(`/api/adapters/${slug}/verify`, {
      method: 'POST',
      token,
      body: { credentials, ...(connectorId ? { connectorId } : {}), ...(source ? { source } : {}) },
    }),
  /** Catalog connectors for the API at a base URL, best first. */
  matchUrl: (url: string, token: string) =>
    request<{ matches: CatalogUrlMatch[] }>(
      `/api/adapters/match-url?url=${encodeURIComponent(url)}`,
      { token },
    ),
  popularConnectors: (token: string) =>
    request<{ items: PopularConnectorItem[] }>('/api/adapters/popular-connectors', { token }),
  starterPack: (token: string) =>
    request<StarterPackResponse>('/api/adapters/starter-pack', { token }),
  installStarterPack: (slugs: string[], token: string) =>
    request<{
      results: StarterPackInstallResult[];
      server: { id: string; name: string } | null;
    }>('/api/adapters/starter-pack/install', { method: 'POST', token, body: { slugs } }),
};

/** Invoices by email for the workspace's subscription (Cloud). */
export interface InvoiceEmailSettings {
  /** False when there is no subscription to send invoices for. */
  available: boolean;
  enabled: boolean;
  /** The Stripe customer's email: where invoices go unless another address is set. */
  billingContact: string | null;
  recipient: { kind: 'billing' | 'custom'; address: string | null };
  /** The last invoice emailed; `to` is masked. */
  lastSent: { number: string; at: string; to: string } | null;
}

/** A paid Cloud licence's Stripe subscription, as the server last saw it. */
export interface LicenseBilling {
  status: string;
  /** Set to end at the period end instead of renewing. */
  cancelling: boolean;
  endsAt: string | null;
  currentPeriodEnd: string | null;
  /** End of a card trial, while trialing. */
  trialEnd: string | null;
  /** Price per period in the currency's smallest unit. */
  amount: number | null;
  currency: string | null;
  interval: 'day' | 'week' | 'month' | 'year' | null;
  /** past_due, but the bank is still processing the payment: nothing failed. */
  paymentProcessing?: boolean;
}

/** An app new workspaces connect and get working (see /welcome). */
export interface PopularConnectorItem {
  slug: string;
  name: string;
  icon: string;
  category: string;
  setupKind: 'none' | 'credentials' | 'oauth_browser';
  /** Labels of the values the setup asks for, e.g. ["Keystring", "Shared secret"]. */
  needs: string[];
  installed: boolean;
}

/** A keyless connector offered to a new workspace (see /welcome). */
export interface StarterPackItem {
  slug: string;
  name: string;
  pitch: string;
  icon: string;
  category: string;
  toolCount: number;
  preselected: boolean;
  installed: boolean;
}

export interface StarterPackResponse {
  items: StarterPackItem[];
  /** The plan's connector allowance; `max`/`remaining` are null when uncapped. */
  connectors: { current: number; max: number | null; remaining: number | null };
}

export interface StarterPackInstallResult {
  slug: string;
  status: 'installed' | 'already_installed' | 'failed';
  connectorId?: string;
  toolsCreated?: number;
  probeOk?: boolean | null;
  error?: string;
}

/** Outcome of the read-only call the backend makes right after an import. */
export type ImportProbeResult =
  | { ok: true; toolName: string; durationMs: number; sample: string }
  | { ok: false; toolName: string; durationMs: number; status: number | null; message: string };

// Product-usage events (activation funnel). Fire-and-forget: a lost event
// must never surface to the user, so nothing here throws. `keepalive` lets a
// beacon sent from a pagehide handler outlive the page.
export const productEvents = {
  track: (event: string, token: string, metadata?: Record<string, string | number | boolean>) => {
    try {
      void fetch(`${API_BASE}/api/product-events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ event, metadata }),
        keepalive: true,
      }).catch(() => {});
    } catch {}
  },
};

// Tools
/**
 * MCP tool annotations — advisory hints an agent reads before calling a tool.
 * Normally derived from the connector; an override corrects cases the
 * derivation cannot know (classically a read-only search exposed over POST).
 */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * Optional per-tool shaping of the API response before it reaches the MCP
 * client. Absent means the raw upstream response is returned unchanged.
 */
export interface ResponseTransform {
  mode?: 'select' | 'jmespath' | 'off';
  /** Keep only these paths, preserving the document shape. */
  include?: string[];
  /** Drop these paths. Applied before include/select. */
  exclude?: string[];
  /** Output template — leaves are paths (`$.a.b`), `= literal`, or `{ $from, $select }`. */
  select?: Record<string, unknown>;
  /** JMESPath expression, for computed values. */
  expression?: string;
  /** On error, return the raw response instead of failing. Default true. */
  fallbackToRaw?: boolean;
  /** Hard cap on the serialized output. 0 = off. */
  maxBytes?: number;
}

/** Size accounting returned by the test and preview endpoints. */
export interface MappingSummary {
  mapped?: unknown;
  mappingApplied?: boolean;
  mappingError?: string;
  mappingTruncated?: boolean;
  rawBytes?: number;
  mappedBytes?: number;
  bytesSavedPct?: number;
}

export interface MappingPreview extends MappingSummary {
  ok: boolean;
  sampleSource: 'body' | 'last-invocation' | 'none';
  sampleCapturedAt?: string | null;
  raw?: unknown;
  error?: string;
}

export interface ToolTestResult extends MappingSummary {
  ok: boolean;
  durationMs: number;
  result?: unknown;
  error?: string;
  note?: string;
  hint?: string;
  kind?: string;
}

export const tools = {
  list: (connectorId: string, token: string) =>
    request<any[]>(`/api/connectors/${connectorId}/tools`, { token }),
  create: (connectorId: string, data: unknown, token: string) =>
    request<SecretMoveSummary>(`/api/connectors/${connectorId}/tools`, { method: 'POST', body: data, token }),
  bulkCreate: (connectorId: string, toolDefs: unknown[], token: string) =>
    request<{ message: string; tools: any[]; skipped: string[] } & SecretMoveSummary>(
      `/api/connectors/${connectorId}/tools/bulk`,
      { method: 'POST', body: { tools: toolDefs }, token },
    ),
  update: (connectorId: string, toolId: string, data: unknown, token: string) =>
    request<SecretMoveSummary>(`/api/connectors/${connectorId}/tools/${toolId}`, { method: 'PUT', body: data, token }),
  setProxy: (connectorId: string, toolId: string, useProxy: boolean, token: string) =>
    request<any>(`/api/connectors/${connectorId}/tools/${toolId}/proxy`, {
      method: 'PATCH',
      body: { useProxy },
      token,
    }),
  getAnnotations: (connectorId: string, toolId: string, token: string) =>
    request<{
      derived: ToolAnnotations;
      override: ToolAnnotations | null;
      effective: ToolAnnotations;
      supportedKeys: string[];
    }>(`/api/connectors/${connectorId}/tools/${toolId}/annotations`, { token }),
  setAnnotations: (
    connectorId: string,
    toolId: string,
    annotations: ToolAnnotations | null,
    token: string,
  ) =>
    request<{ override: ToolAnnotations | null; effective: ToolAnnotations }>(
      `/api/connectors/${connectorId}/tools/${toolId}/annotations`,
      { method: 'PATCH', body: { annotations }, token },
    ),
  getResponseMapping: (connectorId: string, toolId: string, token: string) =>
    request<{
      transform: ResponseTransform | null;
      active: boolean;
      sampleAvailable: boolean;
      sampleCapturedAt: string | null;
    }>(`/api/connectors/${connectorId}/tools/${toolId}/response-mapping`, { token }),
  setResponseMapping: (
    connectorId: string,
    toolId: string,
    transform: ResponseTransform | null,
    token: string,
  ) =>
    request<{ transform: ResponseTransform | null; active: boolean }>(
      `/api/connectors/${connectorId}/tools/${toolId}/response-mapping`,
      { method: 'PATCH', body: { transform }, token },
    ),
  /** Dry-run a mapping against a sample (or the last real response). No API call. */
  previewMapping: (
    connectorId: string,
    toolId: string,
    body: { transform?: ResponseTransform | null; sample?: unknown },
    token: string,
  ) =>
    request<MappingPreview>(
      `/api/connectors/${connectorId}/tools/${toolId}/preview-mapping`,
      { method: 'POST', body, token },
    ),
  delete: (connectorId: string, toolId: string, token: string) =>
    request(`/api/connectors/${connectorId}/tools/${toolId}`, { method: 'DELETE', token }),
  test: (
    connectorId: string,
    toolId: string,
    params: Record<string, unknown>,
    token: string,
    transform?: ResponseTransform | null,
  ) =>
    request<ToolTestResult>(`/api/connectors/${connectorId}/tools/${toolId}/test`, {
      method: 'POST',
      // MCP-standard field name; `params` is still sent for older backends.
      body: { arguments: params, params, ...(transform ? { transform } : {}) },
      token,
    }),
};

// Audit
export const audit = {
  invocations: (token: string, params?: { limit?: number; offset?: number; toolId?: string; status?: string; search?: string; connectorId?: string; mcpServerId?: string }) => {
    const query = new URLSearchParams();
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.offset) query.set('offset', String(params.offset));
    if (params?.toolId) query.set('toolId', params.toolId);
    if (params?.status) query.set('status', params.status);
    if (params?.search) query.set('search', params.search);
    if (params?.connectorId) query.set('connectorId', params.connectorId);
    if (params?.mcpServerId) query.set('mcpServerId', params.mcpServerId);
    const qs = query.toString();
    return request<any[]>(`/api/audit/invocations${qs ? `?${qs}` : ''}`, { token });
  },
  stats: (token: string) =>
    request<{ invocations24h: number; errors24h: number; invocations7d: number; totalInvocations: number }>('/api/audit/stats', { token }),
  analytics: (token: string, days = 7) =>
    request<{
      daily: Array<{ date: string; success: number; error: number; timeout: number; avgDuration: number }>;
      topTools: Array<{ name: string; count: number; errors: number; avgDuration: number }>;
      totalInvocations: number;
      successRate: number;
      avgDuration: number;
    }>(`/api/audit/analytics?days=${days}`, { token }),
  breakdowns: (token: string, days = 30) =>
    request<AuditBreakdowns>(`/api/audit/breakdowns?days=${days}`, { token }),
  toolPerformance: (token: string, params: ToolPerformanceQuery = {}) => {
    const query = new URLSearchParams({
      hours: String(params.hours ?? 24),
      limit: String(params.limit ?? 25),
      offset: String(params.offset ?? 0),
    });
    if (params.connectorId) query.set('connectorId', params.connectorId);
    if (params.mcpServerId) query.set('mcpServerId', params.mcpServerId);
    return request<{ items: ToolPerformance[]; hasMore: boolean }>(
      `/api/audit/tool-performance?${query}`, { token },
    );
  },
};

export interface ToolPerformanceQuery {
  hours?: number;
  limit?: number;
  offset?: number;
  connectorId?: string;
  mcpServerId?: string;
}

export interface ToolPerformance {
  toolId: string;
  toolName: string;
  connectorId: string;
  connectorName: string;
  mcpServerId: string | null;
  mcpServerName: string | null;
  calls: number;
  errors: number;
  errorRate: number;
  latencySampleCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface BreakdownRow {
  id: string | null;
  label: string;
  count: number;
  errors: number;
}

export interface AuditBreakdowns {
  days: number;
  total: number;
  errors: number;
  proxyCalls: number;
  estCostMicros: number;
  rates: { callMicros: number; proxyCallMicros: number };
  byConnector: BreakdownRow[];
  byServer: BreakdownRow[];
  byUser: BreakdownRow[];
}

// Knowledge Graph
export interface KgNode {
  id: string;
  entity: string;
  label: string;
  description?: string | null;
  connectorId: string;
  connectorName: string | null;
  fields: Array<{ name: string; type: string }>;
  toolNames: string[];
  source: string;
  confidence: number;
  observations: number;
}

export interface KgEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  kind: string;
  matchKey: string | null;
  note?: string | null;
  source: string;
  confidence: number;
  observations: number;
  isManual: boolean;
  status: string;
}

export interface KgSettings {
  enabled: boolean;
  llmEnabled: boolean;
  llmAvailable: boolean;
  /** The scheduled job behind `autoExtend` runs on this instance. */
  scheduledAvailable?: boolean;
  captureIntent: boolean;
  autoExtend: boolean;
  skillAutoApply: boolean;
  edgeAutoApply: boolean;
}

export type LearningMode = 'inherit' | 'on' | 'off';

export interface MemberLearning {
  /** The workspace switch ("Capture user intent"). */
  workspaceDefault: boolean;
  mode: LearningMode;
  optOut: boolean;
  /** Whether this member's requests are used for skill learning right now. */
  effective: boolean;
}

export interface KgSkillList {
  items: KgSkill[];
  total: number;
  counts: { pending: number; applied: number; dismissed: number };
  take: number;
  skip: number;
}

export const knowledgeGraph = {
  get: (token: string) =>
    request<{ nodes: KgNode[]; edges: KgEdge[]; lastBuiltAt: string | null; enabled: boolean }>(
      '/api/knowledge-graph',
      { token },
    ),
  getSettings: (token: string) =>
    request<KgSettings>('/api/knowledge-graph/settings', { token }),
  learning: {
    me: (token: string) =>
      request<MemberLearning>('/api/knowledge-graph/learning/me', { token }),
    setMine: (token: string, body: { optOut: boolean; clearIntents?: boolean }) =>
      request<MemberLearning & { intentsCleared: number }>('/api/knowledge-graph/learning/me', {
        token,
        method: 'PUT',
        body,
      }),
    setMembers: (
      token: string,
      body: { userIds: string[]; mode: LearningMode; clearIntents?: boolean },
    ) =>
      request<{ updated: number; notFound: string[]; intentsCleared: number }>(
        '/api/knowledge-graph/learning/members',
        { token, method: 'PUT', body },
      ),
  },
  updateSettings: (
    token: string,
    body: {
      enabled?: boolean;
      llmEnabled?: boolean;
      captureIntent?: boolean;
      autoExtend?: boolean;
      skillAutoApply?: boolean;
      edgeAutoApply?: boolean;
    },
  ) =>
    request<KgSettings>('/api/knowledge-graph/settings', { token, method: 'PUT', body }),
  enrich: (token: string) =>
    request<{ suggested: number; skipped?: boolean; model?: string }>(
      '/api/knowledge-graph/enrich',
      { token, method: 'POST' },
    ),
  stats: (token: string) =>
    request<{ nodes: number; edges: number; suggested: number }>(
      '/api/knowledge-graph/stats',
      { token },
    ),
  rebuild: (token: string) =>
    request<{ connectors: number; nodes: number; edges: number; invocations: number }>(
      '/api/knowledge-graph/rebuild',
      { token, method: 'POST' },
    ),
  setEdgeStatus: (token: string, id: string, status: 'active' | 'rejected') =>
    request<KgEdge>(`/api/knowledge-graph/edges/${id}`, {
      token,
      method: 'PATCH',
      body: { status },
    }),
  createEdge: (
    token: string,
    body: { sourceNodeId: string; targetNodeId: string; kind?: string; note?: string },
  ) =>
    request<KgEdge>('/api/knowledge-graph/edges', { token, method: 'POST', body }),
  updateEdge: (
    token: string,
    id: string,
    body: {
      status?: 'active' | 'rejected' | 'suggested';
      kind?: string;
      note?: string | null;
      matchKey?: string | null;
    },
  ) => request<KgEdge>(`/api/knowledge-graph/edges/${id}`, { token, method: 'PATCH', body }),
  updateNode: (
    token: string,
    id: string,
    body: { label?: string; description?: string | null },
  ) => request<KgNode>(`/api/knowledge-graph/nodes/${id}`, { token, method: 'PATCH', body }),
  deleteEdge: (token: string, id: string) =>
    request<{ ok: boolean }>(`/api/knowledge-graph/edges/${id}`, {
      token,
      method: 'DELETE',
    }),
  createNode: (
    token: string,
    body: { connectorId: string; label: string; entity?: string; description?: string },
  ) => request<KgNode>('/api/knowledge-graph/nodes', { token, method: 'POST', body }),
  deleteNode: (token: string, id: string) =>
    request<{ ok: boolean }>(`/api/knowledge-graph/nodes/${id}`, { token, method: 'DELETE' }),
  skills: {
    list: (
      token: string,
      params?: { status?: string; q?: string; take?: number; skip?: number; folderId?: string },
    ) => {
      const qs = new URLSearchParams();
      if (params?.folderId) qs.set('folderId', params.folderId);
      if (params?.status) qs.set('status', params.status);
      if (params?.q) qs.set('q', params.q);
      if (params?.take != null) qs.set('take', String(params.take));
      if (params?.skip != null) qs.set('skip', String(params.skip));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request<KgSkillList>(`/api/knowledge-graph/skills${suffix}`, { token });
    },
    proposeFromErrors: (token: string) =>
      request<{ created: number; patterns: number }>('/api/knowledge-graph/skills/propose-from-errors', {
        token,
        method: 'POST',
      }),
    consolidate: (token: string, mcpServerId?: string) =>
      request<{ before: number; after: number; proposed?: number; replaced?: number; model?: string }>(
        '/api/knowledge-graph/skills/consolidate',
        { token, method: 'POST', body: mcpServerId ? { mcpServerId } : {} },
      ),
    create: (
      token: string,
      body: {
        title: string;
        whenToUse?: string;
        instruction: string;
        connectorId?: string | null;
        mcpServerId?: string | null;
        status?: string;
        body?: string | null;
        folderId?: string | null;
      },
    ) => request<KgSkill>('/api/knowledge-graph/skills', { token, method: 'POST', body }),
    generate: (token: string, mcpServerId?: string) =>
      request<{ created: number; model?: string }>('/api/knowledge-graph/skills/generate', {
        token,
        method: 'POST',
        body: mcpServerId ? { mcpServerId } : {},
      }),
    apply: (token: string, id: string) =>
      request<KgSkill>(`/api/knowledge-graph/skills/${id}/apply`, { token, method: 'POST' }),
    dismiss: (token: string, id: string) =>
      request<KgSkill>(`/api/knowledge-graph/skills/${id}/dismiss`, { token, method: 'POST' }),
    update: (
      token: string,
      id: string,
      patch: {
        title?: string;
        whenToUse?: string;
        instruction?: string;
        body?: string | null;
        status?: string;
        folderId?: string | null;
      },
    ) => request<KgSkill>(`/api/knowledge-graph/skills/${id}`, { token, method: 'PATCH', body: patch }),
    versions: (token: string, id: string) =>
      request<KgSkillVersion[]>(`/api/knowledge-graph/skills/${id}/versions`, { token }),
    remove: (token: string, id: string) =>
      request<{ ok: boolean }>(`/api/knowledge-graph/skills/${id}`, { token, method: 'DELETE' }),
  },
};

export interface KgCodeProposalPayload {
  connectorId: string;
  name: string;
  description: string;
  parameters: unknown;
  endpointMapping: {
    method: 'code';
    path?: string;
    code: string;
    uses: Array<{ connectorId: string; tools?: string[] }>;
    runAs: 'invoker' | 'definer';
    allowWrites: boolean;
  };
}

export interface KgSkill {
  id: string;
  connectorId: string | null;
  connector?: { name: string } | null;
  mcpServerId: string | null;
  mcpServer?: { name: string } | null;
  title: string;
  whenToUse: string;
  instruction: string;
  confidence: number;
  evidenceCount: number;
  status: string;
  /** skill (default) | code (a candidate code tool awaiting admin approval). */
  kind?: string;
  /** For a `code` proposal: the candidate code tool an admin approves. */
  payload?: KgCodeProposalPayload | null;
  /** manual | llm | finder | agent | learning */
  source?: string;
  /** Optional full procedure (markdown), served on demand by skill_get. */
  body?: string | null;
  version?: number;
  useCount?: number;
  lastUsedAt?: string | null;
  folderId?: string | null;
  /** For a merge proposal: the active skills applying it deactivates. */
  replaces?: string[];
  /** Free labels; a learned skill carries `learned` and its project's labels. */
  tags?: string[];
  /** Set on a learning project's draft: only this member's AI is served it. */
  audienceUserId?: string | null;
  learningProjectId?: string | null;
}

// ── Learning projects (#1695) ──────────────────────────────────────────────

export type LearningProjectStatus = 'draft' | 'active' | 'paused' | 'ended';
export type LearningLessonStatus = 'draft' | 'confirmed' | 'rejected' | 'superseded';

/** What the workspace's plan includes, and how many projects are open. */
export interface LearningAllowance {
  /** null = no limit; 0 = not in this plan. */
  max: number | null;
  /** The Enterprise parts are included. */
  full: boolean;
  plan: string;
  used: number;
}

export interface LearningLessonCounts {
  draft: number;
  confirmed: number;
  rejected: number;
}

export interface LearningProject {
  id: string;
  name: string;
  status: LearningProjectStatus;
  /** Open, but past the number the plan includes: nothing is captured. */
  overPlan: boolean;
  publishMode: 'manual' | 'confirmed';
  tags: string[];
  showExpertName: boolean;
  /** Null for viewers who may not see who the project learns from. */
  expert: { id: string; name: string | null; email?: string } | null;
  mcpServer: { id: string; name: string } | null;
  folder: { id: string; name: string } | null;
  startsAt: string | null;
  endsAt: string | null;
  consentAt: string | null;
  createdAt: string;
  topics: number;
  lessons: LearningLessonCounts;
}

export interface LearningTopic {
  id: string;
  title: string;
  whenToUse: string;
  /** Where the topic's skills are filed; null: the project's folder. */
  folder: { id: string; name: string } | null;
  draftSkillId: string | null;
  publishedSkillId: string | null;
  publishedAt: string | null;
  lessons: LearningLessonCounts;
  /** Confirmed lessons changed since the last publication. */
  unpublished: boolean;
}

export type LearningProjectDetail = Omit<LearningProject, 'topics'> & { topics: LearningTopic[] };

export interface LearningLesson {
  id: string;
  projectId: string;
  topicId: string;
  kind: 'rule' | 'fact' | 'correction' | 'example';
  text: string;
  detail: { before?: string; after?: string; reason?: string; tool?: string; needsReason?: boolean } | null;
  status: LearningLessonStatus;
  source: 'model' | 'diff' | 'interview' | 'manual';
  seenCount: number;
  confirmedAt: string | null;
  createdAt: string;
  topic?: { title: string };
}

/** One of the caller's own learning projects (profile page). */
export interface MyLearningProject {
  id: string;
  name: string;
  status: LearningProjectStatus;
  mcpServer: { id: string; name: string } | null;
  consentAt: string | null;
  endsAt: string | null;
  showExpertName: boolean;
}

/** A topic an admin sets on a project. */
export interface LearningTopicInput {
  title: string;
  whenToUse?: string;
  folderId?: string | null;
}

export interface LearningProjectInput {
  name: string;
  userId: string;
  mcpServerId: string;
  folderId?: string | null;
  endsAt?: string | null;
  tags?: string[];
  publishMode?: 'manual' | 'confirmed';
  showExpertName?: boolean;
  topics?: LearningTopicInput[];
}

export const learning = {
  allowance: (token: string) => request<LearningAllowance>('/api/learning/allowance', { token }),
  list: (token: string) =>
    request<{ allowance: LearningAllowance; projects: LearningProject[] }>('/api/learning/projects', { token }),
  get: (token: string, id: string) => request<LearningProjectDetail>(`/api/learning/projects/${id}`, { token }),
  create: (token: string, body: LearningProjectInput) =>
    request<{ id: string }>('/api/learning/projects', { token, method: 'POST', body }),
  update: (token: string, id: string, body: Partial<Omit<LearningProjectInput, 'userId' | 'mcpServerId'>>) =>
    request<{ id: string }>(`/api/learning/projects/${id}`, { token, method: 'PATCH', body }),
  setStatus: (token: string, id: string, action: 'pause' | 'resume' | 'end') =>
    request<{ id: string; status: LearningProjectStatus }>(`/api/learning/projects/${id}/${action}`, {
      token,
      method: 'POST',
    }),
  remove: (token: string, id: string) =>
    request<{ ok: boolean; lessons: number }>(`/api/learning/projects/${id}`, { token, method: 'DELETE' }),
  lessons: (
    token: string,
    id: string,
    params: { status?: LearningLessonStatus; topicId?: string; take?: number; skip?: number } = {},
  ) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.topicId) qs.set('topicId', params.topicId);
    if (params.take != null) qs.set('take', String(params.take));
    if (params.skip != null) qs.set('skip', String(params.skip));
    return request<{ items: LearningLesson[]; total: number; take: number; skip: number }>(
      `/api/learning/projects/${id}/lessons?${qs.toString()}`,
      { token },
    );
  },
  setLesson: (token: string, lessonId: string, body: { status?: 'draft' | 'confirmed' | 'rejected'; text?: string }) =>
    request<LearningLesson>(`/api/learning/lessons/${lessonId}`, { token, method: 'PATCH', body }),
  addTopic: (token: string, projectId: string, body: LearningTopicInput) =>
    request<{ id: string }>(`/api/learning/projects/${projectId}/topics`, { token, method: 'POST', body }),
  updateTopic: (token: string, topicId: string, body: Partial<LearningTopicInput>) =>
    request<{ id: string }>(`/api/learning/topics/${topicId}`, { token, method: 'PATCH', body }),
  preview: (token: string, topicId: string) =>
    request<{ topic: { id: string; title: string }; instruction: string; body: string | null; included: number; dropped: number }>(
      `/api/learning/topics/${topicId}/preview`,
      { token },
    ),
  publish: (token: string, topicId: string) =>
    request<{ skillId: string; lessons: number; dropped: number }>(`/api/learning/topics/${topicId}/publish`, {
      token,
      method: 'POST',
    }),
  mine: (token: string) => request<MyLearningProject[]>('/api/learning/me', { token }),
  consent: (token: string, id: string, notice: string) =>
    request<{ id: string }>(`/api/learning/projects/${id}/consent`, { token, method: 'POST', body: { notice } }),
  withdraw: (token: string, id: string, erase: boolean) =>
    request<{ ok: boolean; erased: number }>(`/api/learning/projects/${id}/withdraw`, {
      token,
      method: 'POST',
      body: { erase },
    }),
};

export interface KnowledgeFolder {
  id: string;
  parentId: string | null;
  name: string;
  description: string | null;
  /** Custom roles the folder (and its subtree) is limited to; empty = everyone. */
  roleIds: string[];
  /** "Sales / Quotes" */
  path: string;
  depth: number;
  skillCount: number;
  memoryCount: number;
}

export const knowledgeFolders = {
  list: (token: string) =>
    request<{ folders: KnowledgeFolder[]; restrictionsAvailable: boolean }>('/api/knowledge-folders', { token }),
  create: (token: string, body: { name: string; parentId?: string | null; description?: string | null }) =>
    request<KnowledgeFolder>('/api/knowledge-folders', { token, method: 'POST', body }),
  update: (
    token: string,
    id: string,
    body: { name?: string; parentId?: string | null; description?: string | null },
  ) => request<KnowledgeFolder>(`/api/knowledge-folders/${id}`, { token, method: 'PATCH', body }),
  remove: (token: string, id: string) =>
    request<{ ok: boolean; movedTo: string | null }>(`/api/knowledge-folders/${id}`, { token, method: 'DELETE' }),
  setRoles: (token: string, id: string, roleIds: string[]) =>
    request<KnowledgeFolder>(`/api/knowledge-folders/${id}/roles`, { token, method: 'PUT', body: { roleIds } }),
  move: (token: string, kind: 'skill' | 'memory', ids: string[], folderId: string | null) =>
    request<{ moved: number }>('/api/knowledge-folders/move', {
      token,
      method: 'POST',
      body: { kind, ids, folderId },
    }),
};

export type MemoryAccessLevel = 'none' | 'read' | 'personal' | 'contribute';
export type MemoryAccessSetting = 'inherit' | MemoryAccessLevel;
export type MemoryScope = 'personal' | 'organization';

export interface MemoryItem {
  id: string;
  scope: MemoryScope;
  kind: 'fact' | 'preference' | 'note';
  content: string;
  tags: string[];
  status: 'active' | 'pending' | 'rejected';
  source: { via?: 'mcp' | 'ui'; mcpServerId?: string; client?: string };
  ownerUserId: string | null;
  folderId?: string | null;
  /** Knowledge-graph entity the item is about, e.g. "customer". */
  about?: string | null;
  createdByUserId: string | null;
  approvedByUserId: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryStatus {
  licensed: boolean;
  access: MemoryAccessLevel;
  settings: { defaultAccess: MemoryAccessLevel; writeMode: 'approval' | 'auto' };
  isCurator: boolean;
}

export const memory = {
  status: (token: string) => request<MemoryStatus>('/api/memory/status', { token }),
  list: (
    token: string,
    params: {
      scope: MemoryScope;
      status?: string;
      q?: string;
      take?: number;
      skip?: number;
      folderId?: string;
    },
  ) => {
    const qs = new URLSearchParams({ scope: params.scope });
    if (params.folderId) qs.set('folderId', params.folderId);
    if (params.status) qs.set('status', params.status);
    if (params.q) qs.set('q', params.q);
    if (params.take != null) qs.set('take', String(params.take));
    if (params.skip != null) qs.set('skip', String(params.skip));
    return request<{ items: MemoryItem[]; total: number; pending: number; take: number; skip: number }>(
      `/api/memory/items?${qs.toString()}`,
      { token },
    );
  },
  create: (
    token: string,
    body: {
      content: string;
      kind?: string;
      scope?: MemoryScope;
      tags?: string[];
      folderId?: string | null;
      about?: string | null;
    },
  ) => request<MemoryItem>('/api/memory/items', { token, method: 'POST', body }),
  update: (
    token: string,
    id: string,
    body: { content?: string; kind?: string; tags?: string[]; about?: string | null },
  ) =>
    request<MemoryItem>(`/api/memory/items/${id}`, { token, method: 'PATCH', body }),
  remove: (token: string, id: string) =>
    request<{ ok: boolean }>(`/api/memory/items/${id}`, { token, method: 'DELETE' }),
  approve: (token: string, id: string) =>
    request<MemoryItem>(`/api/memory/items/${id}/approve`, { token, method: 'POST' }),
  reject: (token: string, id: string) =>
    request<MemoryItem>(`/api/memory/items/${id}/reject`, { token, method: 'POST' }),
  updateSettings: (
    token: string,
    body: { defaultAccess?: MemoryAccessLevel; writeMode?: 'approval' | 'auto' },
  ) => request<MemoryStatus['settings']>('/api/memory/settings', { token, method: 'PUT', body }),
  setAccess: (token: string, userIds: string[], access: MemoryAccessSetting) =>
    request<{ updated: number; notFound: string[] }>('/api/memory/members/access', {
      token,
      method: 'PUT',
      body: { userIds, access },
    }),
  erasePersonal: (token: string, userId: string) =>
    request<{ erased: number }>(`/api/memory/members/${userId}/personal`, { token, method: 'DELETE' }),
};

export interface KgSkillVersion {
  version: number;
  title: string;
  whenToUse: string;
  instruction: string;
  body: string | null;
  editedByUserId: string | null;
  createdAt: string;
}

// Server settings (public)
export const server = {
  info: () =>
    request<{
      mcpAuthMode: string;
      serverUrl: string;
      mcpEndpoint: string;
      deploymentMode: string;
      /** Cloudflare Turnstile site key for the sign-in, sign-up and forgot-password forms; null when off. */
      turnstileSiteKey?: string | null;
      hasUsers: boolean;
      registrationEnabled: boolean;
      /** Empty in cloud: listing providers publicly would enumerate workspaces. */
      ssoProviders: SsoProviderButton[];
      /** Cloud social sign-in (Google, Microsoft, GitHub). Empty on self-hosted. */
      socialProviders?: SocialProviderButton[];
      oauthEndpoints: { wellKnown: string; authorize: string; token: string; register: string } | null;
    }>('/health/server-info'),
};

// Public aggregate numbers (GitHub stars, downloads, workspaces, tool calls)
export interface PublicStats {
  githubStars: number | null;
  dockerPulls: number | null;
  workspaces: number | null;
  toolCalls30d: number | null;
  updatedAt: string | null;
}

/**
 * The no-login reactivation page (/reactivate/<token>): the link an AI client
 * shows when a tool call is refused because the workspace's trial ended. The
 * token is the credential; no session is sent.
 */
export interface ReactivationView {
  state: 'trial-ended' | 'active' | 'payment-failed' | 'no-license';
  workspaceName: string;
  trialEndedAt: string | null;
  /** The AI client whose chat showed the link (else the first one connected). */
  client: 'Claude' | 'ChatGPT' | 'Cursor' | 'Copilot' | null;
  usage: { connectors: number; mcpServers: number; users: number };
  /**
   * What the workspace keeps and loses on each plan, with no connector or
   * server names (ids like `pause-0`, empty names): the page opens without a
   * sign-in, so it gives counts only. Null or missing when it could not be read.
   */
  planFit?: Record<FitPlanId, PlanFit> | null;
  /** The Telegram price test's arm, for a Telegram-only workspace that can buy; else null. */
  offerArm?: 'personal' | 'list' | null;
  /** The 'personal' arm's discounted Starter monthly price; null otherwise. */
  offer?: { plan: 'starter'; billingPeriod: 'monthly'; monthlyEur: number; months: number } | null;
}

export const reactivation = {
  get: (linkToken: string) =>
    request<ReactivationView>(`/api/license/reactivate/${encodeURIComponent(linkToken)}`),
  checkout: (linkToken: string, body: { plan: 'starter' | 'team'; billingPeriod: 'monthly' | 'yearly' }) =>
    request<{ url: string }>(`/api/license/reactivate/${encodeURIComponent(linkToken)}/checkout`, {
      method: 'POST',
      body,
    }),
  /**
   * Back from Stripe: binds the licence just bought to the workspace and
   * answers its state. Safe to repeat; the backend asks the licence site at
   * most once every few seconds.
   */
  claim: (linkToken: string) =>
    request<{ state: ReactivationView['state'] }>(`/api/license/reactivate/${encodeURIComponent(linkToken)}/claim`, {
      method: 'POST',
    }),
  /** A click on the page (paywall_action). Fire and forget; survives the page closing. */
  track: (
    linkToken: string,
    body: {
      action: string;
      plan?: 'starter' | 'team';
      period?: 'monthly' | 'yearly';
      device?: 'mobile' | 'desktop';
      offer?: 'personal' | 'list';
    },
  ) => {
    try {
      void fetch(`${API_BASE}/api/license/reactivate/${encodeURIComponent(linkToken)}/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => {});
    } catch {}
  },
};

export const publicStats = {
  get: () => request<PublicStats>('/api/public/stats'),
};

// Site Settings
export const siteSettings = {
  footerLinks: () =>
    request<Array<{ label: string; url: string }>>('/api/site-settings/footer-links'),
  /** The signed-in member's workspace links (instance-wide ones as fallback). */
  workspaceFooterLinks: (token: string) =>
    request<Array<{ label: string; url: string }>>('/api/settings/footer-links', { token }),
};

export type MemberVisibilityMode = 'open' | 'restricted';

/**
 * What members who are not admins see in the dashboard. `restrictedForMe` is
 * true when the mode is `restricted` and the caller is not an admin.
 */
export interface MemberVisibilityState {
  mode: MemberVisibilityMode;
  restrictedForMe: boolean;
}

export const memberVisibility = {
  /** Any member: the workspace's mode and whether it narrows the caller's view. */
  get: (token: string) =>
    request<MemberVisibilityState>('/api/settings/member-visibility', { token }),
  /** Admin only. */
  set: (mode: MemberVisibilityMode, token: string) =>
    request<MemberVisibilityState>('/api/admin/settings/member-visibility', { method: 'PUT', body: { mode }, token }),
};

export const versionApi = {
  get: (token: string) =>
    request<{ version: string; commit: string; buildDate: string | null; deploymentMode: string }>('/api/version', { token, skipAutoLogout: true }),
};

/** Fired after an admin saves the footer links, so the footer reloads them. */
export const FOOTER_LINKS_CHANGED = 'amcp:footer-links-changed';

// Admin Settings
export const adminSettings = {
  getSmtp: (token: string) =>
    request<{ configured: boolean; host?: string; port?: number; user?: string; from?: string; secure?: boolean }>('/api/admin/settings/smtp', { token }),
  updateSmtp: (data: { host: string; port: number; user: string; pass?: string; from?: string; secure?: boolean }, token: string) =>
    request<{ message: string }>('/api/admin/settings/smtp', { method: 'PUT', body: data, token }),
  deleteSmtp: (token: string) =>
    request<{ message: string }>('/api/admin/settings/smtp', { method: 'DELETE', token }),
  testSmtp: (token: string) =>
    request<{ ok: boolean; message: string }>('/api/admin/settings/smtp/test', { method: 'POST', token }),
  getFooterLinks: (token: string) =>
    request<Array<{ label: string; url: string }>>('/api/admin/settings/footer-links', { token }),
  updateFooterLinks: (links: Array<{ label: string; url: string }>, token: string) =>
    request<{ message: string }>('/api/admin/settings/footer-links', { method: 'PUT', body: { links }, token }),
  getSsrfAllowedHosts: (token: string) =>
    request<{ hosts: string[]; envHosts: string[] }>('/api/admin/settings/ssrf-allowed-hosts', { token }),
  setSsrfAllowedHosts: (hosts: string[], token: string) =>
    request<{ hosts: string[] }>('/api/admin/settings/ssrf-allowed-hosts', { method: 'PUT', body: { hosts }, token }),
  // Connector-failure alert webhook. GET returns `{ configured: false }` when
  // unset, or the config fields directly (no wrapper) when set — callers
  // check for `url` rather than a `configured` flag that isn't always there.
  getAlertWebhook: (token: string) =>
    request<AlertWebhookConfig | { configured: false }>('/api/admin/settings/alert-webhook', { token }),
  updateAlertWebhook: (data: AlertWebhookInput, token: string) =>
    request<{ message: string; secret?: string }>('/api/admin/settings/alert-webhook', { method: 'PUT', body: data, token }),
  deleteAlertWebhook: (token: string) =>
    request<{ message: string }>('/api/admin/settings/alert-webhook', { method: 'DELETE', token }),
  testAlertWebhook: (token: string) =>
    request<{ success: boolean; status?: number; message?: string }>('/api/admin/settings/alert-webhook/test', { method: 'POST', token }),
};

export interface AlertWebhookConfig {
  url: string;
  type: 'json' | 'slack';
  enabled: boolean;
  threshold: number;
  windowMinutes: number;
  cooldownMinutes: number;
}

export interface AlertWebhookInput {
  url: string;
  type: 'json' | 'slack';
  enabled?: boolean;
  threshold?: number;
  windowMinutes?: number;
  cooldownMinutes?: number;
  rotateSecret?: boolean;
}

// Roles (Admin)
export interface IdentityProvider {
  id: string;
  type: 'ENTRA' | 'GOOGLE' | 'OKTA' | 'AUTH0' | 'GITHUB' | 'OIDC';
  name: string;
  isActive: boolean;
  issuer: string;
  clientId: string;
  clientSecretExpiresAt: string | null;
  initiateId: string;
  jitProvisioning: boolean;
  jitDefaultRole: string;
  roleSyncEnabled: boolean;
  roleSyncSource: 'APP_ROLES' | 'GROUPS';
  roleSyncFallback: 'DENY_ALL' | 'KEEP_EXISTING' | 'DEFAULT_ROLE';
  roleSyncDefaultRoleIds: string[];
  scimEnabled: boolean;
  scimTokenIssuedAt: string | null;
  scimLastRequestAt: string | null;
  enforceSso: boolean;
  lastSuccessfulLoginAt: string | null;
  config: Record<string, string>;
  _count?: { roleMappings: number };
}

export interface IdentityProviderInput {
  type: string;
  name: string;
  clientId: string;
  /**
   * Omit (or send empty) on update to keep the stored secret — the API never
   * returns it, so there is nothing to round-trip. Same contract as the SMTP
   * password in `adminSettings.updateSmtp`.
   */
  clientSecret?: string;
  clientSecretExpiresAt?: string | null;
  issuer?: string;
  config?: Record<string, string>;
  isActive?: boolean;
  jitProvisioning?: boolean;
  roleSyncEnabled?: boolean;
  roleSyncSource?: string;
  roleSyncFallback?: string;
  roleSyncDefaultRoleIds?: string[];
}

export interface ScimStatus {
  enabled: boolean;
  /** False for provider types we have no SCIM client for. */
  supported: boolean;
  issuedAt: string | null;
  lastRequestAt: string | null;
  tenantUrl: string;
  userCount: number;
  groupCount: number;
  /** Members with no identity at this provider: Entra will 409 on them. */
  unlinkedMemberCount: number;
}

/**
 * One directory group (or application role) projected onto AnythingMCP roles.
 *
 * `externalId` is the group's OBJECT ID, not its name — Entra does not make
 * group names unique. `label` exists only so the admin table is readable.
 */
export interface RoleMapping {
  id?: string | null;
  externalId: string;
  label: string | null;
  userRole: 'VIEWER' | 'EDITOR' | 'ADMIN' | null;
  mcpRoleIds: string[];
  /** True when the directory pushed this group over SCIM. */
  scimManaged?: boolean;
  scimDisplayName?: string | null;
  scimMemberCount?: number | null;
}

export interface ResyncSummary {
  providerId: string;
  trigger: string;
  total: number;
  applied: number;
  unchanged: number;
  failed: number;
  lastAdminProtected: number;
  durationMs: number;
}

export interface SsoProviderButton {
  name: string;
  type: IdentityProvider['type'];
  startUrl: string;
}

export interface LinkableProvider {
  id: string;
  name: string;
  type: string;
  linked: boolean;
  linkedAt: string | null;
  lastLoginAt: string | null;
}

export const sso = {
  /** Trades the one-time code from the sign-in redirect for a session. */
  exchange: (code: string) =>
    request<{ accessToken: string; user: any; error?: string }>(
      '/api/auth/sso/exchange',
      { method: 'POST', body: { code } },
    ),

  /** Providers the signed-in user may connect, and whether they already have. */
  myProviders: (token: string) =>
    request<LinkableProvider[]>('/api/auth/sso/providers', { token }),

  /**
   * Begins a link. Returns the provider URL for the caller to navigate to —
   * the browser has to arrive there as a top-level navigation, so this
   * deliberately does not redirect.
   */
  startLink: (providerId: string, redirect: string | undefined, token: string) =>
    request<{ authorizationUrl: string }>(
      `/api/auth/sso/link/${providerId}`,
      { method: 'POST', body: { redirect }, token },
    ),

  unlink: (providerId: string, token: string) =>
    request<{ message: string }>(`/api/auth/sso/link/${providerId}`, {
      method: 'DELETE',
      token,
    }),
};

export interface SocialProviderButton {
  /** 'google' | 'microsoft' | 'github' */
  id: string;
  name: string;
}

export interface SocialConnection extends SocialProviderButton {
  connected: boolean;
  email: string | null;
  connectedAt: string | null;
  lastLoginAt: string | null;
}

/** Cloud social sign-in. */
export const social = {
  /**
   * Begins a sign-in or sign-up. Returns the provider URL for the caller to
   * navigate to; the response also sets the cookie that binds the round trip
   * to this browser.
   */
  start: (provider: string, redirect?: string, attribution?: unknown) =>
    request<{ authorizationUrl: string }>('/api/auth/social/start', {
      method: 'POST',
      body: { provider, ...(redirect && redirect !== '/' ? { redirect } : {}), ...(attribution ? { attribution } : {}) },
    }),

  /** Trades the one-time code from the sign-in redirect for a session. */
  exchange: (code: string) =>
    request<{ accessToken: string; user: any; needsLicenseSetup?: boolean; isNewUser: boolean }>(
      '/api/auth/social/exchange',
      { method: 'POST', body: { code }, skipAutoLogout: true },
    ),

  identities: (token: string) =>
    request<{ hasPassword: boolean; providers: SocialConnection[] }>('/api/auth/social/identities', { token }),

  startLink: (provider: string, redirect: string | undefined, token: string) =>
    request<{ authorizationUrl: string }>(`/api/auth/social/link/${provider}`, {
      method: 'POST',
      body: { redirect },
      token,
    }),

  unlink: (provider: string, token: string) =>
    request<{ unlinked: boolean }>(`/api/auth/social/link/${provider}`, { method: 'DELETE', token }),
};

export interface RecoveryCodeStatus {
  total: number;
  unused: number;
  generatedAt: string | null;
}

export const recoveryCodes = {
  status: (token: string) =>
    request<RecoveryCodeStatus>('/api/auth/recovery-codes', { token }),

  /** Returns the codes in plaintext ONCE. Any previous set stops working. */
  generate: (token: string) =>
    request<{ codes: string[] }>('/api/auth/recovery-codes', {
      method: 'POST',
      token,
    }),

  /** Break-glass sign-in for when the identity provider is unreachable. */
  login: (email: string, code: string) =>
    request<{ accessToken: string; user: any; recoveryCodesRemaining: number }>(
      '/api/auth/login/recovery',
      { method: 'POST', body: { email, code } },
    ),
};

export const identityProviders = {
  list: (token: string) =>
    request<IdentityProvider[]>('/api/identity-providers', { token }),
  create: (data: IdentityProviderInput, token: string) =>
    request<IdentityProvider>('/api/identity-providers', { method: 'POST', body: data, token }),
  update: (id: string, data: IdentityProviderInput, token: string) =>
    request<IdentityProvider>(`/api/identity-providers/${id}`, { method: 'PUT', body: data, token }),
  delete: (id: string, token: string) =>
    request<{ message: string }>(`/api/identity-providers/${id}`, { method: 'DELETE', token }),
  test: (id: string, token: string) =>
    request<{ ok: boolean; message: string; details?: Record<string, string> }>(
      `/api/identity-providers/${id}/test`,
      { method: 'POST', token },
    ),

  /**
   * Enabling requires a completed sign-in through this provider and unused
   * recovery codes on the calling account; the API rejects it otherwise.
   */
  setEnforceSso: (id: string, enforce: boolean, token: string) =>
    request<IdentityProvider>(`/api/identity-providers/${id}/enforce-sso`, {
      method: 'PUT',
      body: { enforce },
      token,
    }),

  scimStatus: (id: string, token: string) =>
    request<ScimStatus>(`/api/identity-providers/${id}/scim`, { token }),
  /** First enable returns `bearerToken` once; later calls do not. */
  setScim: (id: string, enabled: boolean, token: string) =>
    request<ScimStatus & { bearerToken?: string }>(`/api/identity-providers/${id}/scim`, {
      method: 'PUT',
      body: { enabled },
      token,
    }),
  rotateScimToken: (id: string, token: string) =>
    request<ScimStatus & { bearerToken: string }>(`/api/identity-providers/${id}/scim/rotate`, {
      method: 'POST',
      token,
    }),
  disableScim: (id: string, token: string) =>
    request<{ message: string }>(`/api/identity-providers/${id}/scim`, { method: 'DELETE', token }),
  /** Re-derives every SCIM-managed member's roles from stored group membership. */
  resyncRoles: (id: string, token: string) =>
    request<ResyncSummary>(`/api/identity-providers/${id}/resync-roles`, { method: 'POST', token }),

  roleMappings: (id: string, token: string) =>
    request<RoleMapping[]>(`/api/identity-providers/${id}/role-mappings`, { token }),

  /** Replaces the whole set — the API has no per-row endpoint on purpose. */
  saveRoleMappings: (id: string, mappings: RoleMapping[], token: string) =>
    request<RoleMapping[]>(`/api/identity-providers/${id}/role-mappings`, {
      method: 'PUT',
      body: { mappings },
      token,
    }),
};

export const roles = {
  list: (token: string) =>
    request<any[]>('/api/roles', { token }),
  get: (id: string, token: string) =>
    request<any>(`/api/roles/${id}`, { token }),
  create: (data: { name: string; description?: string }, token: string) =>
    request<any>('/api/roles', { method: 'POST', body: data, token }),
  update: (id: string, data: { name?: string; description?: string }, token: string) =>
    request<any>(`/api/roles/${id}`, { method: 'PUT', body: data, token }),
  delete: (id: string, token: string) =>
    request(`/api/roles/${id}`, { method: 'DELETE', token }),
  getToolAccess: (id: string, token: string) =>
    request<any[]>(`/api/roles/${id}/tools`, { token }),
  setToolAccess: (id: string, toolIds: string[], token: string) =>
    request(`/api/roles/${id}/tools`, { method: 'PUT', body: { toolIds }, token }),
  /** Per-tool limits on an existing grant; null clears a window (unlimited). */
  setToolRateLimits: (
    id: string,
    toolId: string,
    limits: { callsPerMinute: number | null; callsPerHour: number | null },
    token: string,
  ) => request(`/api/roles/${id}/tools/${toolId}/rate-limit`, { method: 'PUT', body: limits, token }),
  /** Every member with every MCP role they hold in this workspace. */
  members: (token: string) =>
    request<MemberRoles[]>('/api/roles/members', { token }),
  /** Replaces the member's MANUAL roles; roles from single sign-on groups stay. */
  setUserRoles: (userId: string, roleIds: string[], token: string) =>
    request<{ message: string; roleIds: string[] }>(`/api/roles/assignments/${userId}`, {
      method: 'PUT',
      body: { roleIds },
      token,
    }),
};

/** One MCP role assignment of a member (`GET /api/roles/members`). */
export interface MemberRoleAssignment {
  roleId: string;
  roleName: string;
  /** 'manual' = set by an admin; anything else comes from a single sign-on group sync. */
  source: string;
  /** A grant with no workspace: it applies in every workspace. */
  global: boolean;
}

export interface MemberRoles {
  id: string;
  email: string;
  name: string | null;
  /** Workspace role (ADMIN, EDITOR, VIEWER). */
  role: string;
  active: boolean;
  roles: MemberRoleAssignment[];
  /** Connectors the member's roles reach; null when roles do not limit the member. */
  connectors: Array<{ id: string; name: string }> | null;
}

// MCP API Keys
/**
 * Key scope. `MCP` keys call MCP tools on `/mcp` only (the default, and what
 * the per-server key UI mints). `MANAGEMENT_READ` / `MANAGEMENT_ADMIN` keys
 * drive the management API (`/api/*`) for the `amcp` CLI, read-only or full,
 * always still capped by the owner's role (see jwt-or-management-key.guard).
 */
export type McpApiKeyScope = 'MCP' | 'MANAGEMENT_READ' | 'MANAGEMENT_ADMIN';

export interface McpApiKeyInfo {
  id: string;
  name: string;
  scope: McpApiKeyScope;
  isActive: boolean;
  mcpServerId?: string | null;
  mcpServer?: { id: string; name: string } | null;
  lastUsedAt?: string | null;
  createdAt?: string;
}

export const mcpKeys = {
  list: (token: string) =>
    request<McpApiKeyInfo[]>('/api/mcp-keys', { token }),
  generate: (name: string, token: string, mcpServerId?: string, scope?: McpApiKeyScope) =>
    request<{ id: string; key: string; name: string; mcpServerId?: string; scope: McpApiKeyScope }>('/api/mcp-keys', {
      method: 'POST',
      body: { name, ...(mcpServerId ? { mcpServerId } : {}), ...(scope && scope !== 'MCP' ? { scope } : {}) },
      token,
    }),
  revoke: (id: string, token: string) =>
    request(`/api/mcp-keys/${id}/revoke`, { method: 'POST', token }),
  delete: (id: string, token: string) =>
    request(`/api/mcp-keys/${id}`, { method: 'DELETE', token }),
};

/** GET /api/license/edition — see packages/backend/src/ee/licensing/edition.service.ts. */
export interface EditionState {
  edition: 'cloud' | 'community' | 'starter' | 'team' | 'business' | 'enterprise';
  business: boolean;
  source: 'license' | 'trial' | 'transition' | null;
  plan: string | null;
  seatLimit: number | null;
  seatsUsed: number;
  communitySeatLimit: number;
  trialEndsAt: string | null;
  trialAvailable: boolean;
  trialDays: number;
  transitionUntil: string | null;
}

/** Error codes the backend attaches to edition refusals. */
export const EDITION_REQUIRED = 'edition_required';
export const SEAT_LIMIT = 'seat_limit';

export function editionErrorCode(err: unknown): string | null {
  const code = err instanceof ApiError ? err.body?.code : null;
  return code === EDITION_REQUIRED || code === SEAT_LIMIT ? code : null;
}

// Support chat (only on instances we operate; 404 elsewhere)
export const support = {
  widget: (token: string) =>
    request<{ baseUrl: string; inboxId: string; userJwt: string }>('/api/support/widget', {
      token,
      skipAutoLogout: true,
    }),
};

// ── Plan fit (Cloud) ───────────────────────────────────────────────────────
// Mirrors packages/backend/src/license/plan-fit.ts.

export type FitPlanId = 'starter' | 'team';

export interface FitAxis {
  current: number;
  /** null = unlimited on that plan. */
  max: number | null;
  over: boolean;
}

export interface FitItem {
  id: string;
  name: string;
  calls30d: number;
}

export interface FitRanked extends FitAxis {
  /** Stay active on that plan, most used first. */
  keep: FitItem[];
  /** Would be paused (never deleted), least used last. */
  pause: FitItem[];
}

/** What this workspace, as it is today, keeps and loses on a plan. */
export interface PlanFit {
  plan: FitPlanId;
  /** Everything the workspace uses today fits the plan. */
  fits: boolean;
  connectors: FitRanked;
  mcpServers: FitRanked;
  users: FitAxis;
  fileSearch: {
    connectors: FitRanked;
    files: FitAxis;
    bytes: FitAxis;
    fileShare: boolean;
  };
  code: {
    tools: FitAxis;
    inlineInUse: boolean;
    inlineIncluded: boolean;
    runsThisMonth: FitAxis;
  };
}

export type PlanFits = Partial<Record<FitPlanId, PlanFit>>;

/**
 * A refusal because a plan limit is used up (HTTP 403, `code: 'PLAN_LIMIT'`):
 * active connectors, MCP servers or File Search folders (activating or
 * creating one more needs one paused first, or a bigger plan), or users (an
 * invitation beyond the plan).
 */
export type PlanLimitAxis = 'connectors' | 'mcpServers' | 'users' | 'fileSearchConnectors';
const PLAN_LIMIT_AXES: readonly string[] = ['connectors', 'mcpServers', 'users', 'fileSearchConnectors'];

export interface PlanLimitError {
  code: 'PLAN_LIMIT';
  axis: PlanLimitAxis;
  max: number;
  current: number;
  message: string;
}

/** The PLAN_LIMIT details of a refused request, or null for any other error. */
export function planLimitOf(err: unknown): PlanLimitError | null {
  if (!(err instanceof ApiError) || err.status !== 403) return null;
  const b = err.body as Partial<PlanLimitError> | null | undefined;
  if (!b || b.code !== 'PLAN_LIMIT') return null;
  if (typeof b.axis !== 'string' || !PLAN_LIMIT_AXES.includes(b.axis)) return null;
  return {
    code: 'PLAN_LIMIT',
    axis: b.axis as PlanLimitAxis,
    max: typeof b.max === 'number' ? b.max : 0,
    current: typeof b.current === 'number' ? b.current : 0,
    message: typeof b.message === 'string' && b.message ? b.message : err.message,
  };
}

export function isPlanLimitError(err: unknown): boolean {
  return planLimitOf(err) !== null;
}

/** GET /api/license/usage. */
export interface LicenseUsage {
  plan: string | null;
  connectors: { current: number; max: number | null; isOver: boolean };
  mcpServers: { current: number; max: number | null; isOver: boolean };
  users: { current: number; max: number | null; isOver: boolean };
  isOverAny: boolean;
  /**
   * Cloud: the connectors (File Search folders included) and MCP servers the
   * last automatic downgrade paused, still paused. Missing on servers that do
   * not pause by plan.
   */
  pausedByPlan?: { connectors: string[]; mcpServers: string[] };
}

// License
export const license = {
  getEdition: (token: string) =>
    request<EditionState>('/api/license/edition', { token }),
  startBusinessTrial: (token: string) =>
    request<EditionState>('/api/license/business-trial', { method: 'POST', token }),
  getStatus: (token?: string) =>
    request<{
      plan: string | null;
      status: string;
      features: any;
      expiresAt: string | null;
      lastVerifiedAt: string | null;
      instanceId: string | null;
      trialDaysLeft?: number;
      /** Cloud: false for a workspace that gets no free trial (an account whose earlier workspace was deleted). */
      freeTrial?: boolean;
      /** Cloud, paid licences: the Stripe subscription's state. */
      billing?: LicenseBilling;
      /**
       * Cloud: the paid licence stopped because a card was declined, and
       * Stripe is still retrying the subscription. Fixed with a new card.
       */
      paymentFailed?: boolean;
      /** The same, but the bank is still processing the payment: nothing to do. */
      paymentProcessing?: boolean;
    }>('/api/license/status', { token }),
  /** Re-verify now (cloud, admin); at most once a minute per workspace. */
  refresh: (token: string) =>
    request<{ refreshed: boolean }>('/api/license/refresh', { method: 'POST', token }),
  activateTrial: (token: string) =>
    request<{ message: string; trialStarted: boolean; licenseKey: string; plan: string; expiresAt: string; trialDaysLeft: number }>('/api/license/activate-trial', {
      method: 'POST',
      token,
    }),
  setKey: (licenseKey: string, token: string) =>
    request<{ message: string; license: any }>('/api/license/key', {
      method: 'PUT',
      body: { licenseKey },
      token,
    }),
  verify: (token: string) =>
    request<{ valid: boolean; plan?: string; features?: any; expiresAt?: string; error?: string }>('/api/license/verify', {
      method: 'POST',
      token,
    }),
  registerCommunity: (token: string) =>
    request<{ message: string; email: string }>('/api/license/register-community', {
      method: 'POST',
      token,
    }),
  /** Cloud only (ADMIN, paid plans): a one-hour link to accept the DPA on the licence site. */
  dpaLink: (token: string, locale?: string) =>
    request<{ url: string }>('/api/license/dpa-link', {
      method: 'POST',
      body: { ...(locale && { locale }) },
      token,
    }),
  /** Cloud only (ADMIN): whether each paid invoice is emailed as a PDF, and to which address. */
  invoiceEmail: (token: string) => request<InvoiceEmailSettings>('/api/license/invoice-email', { token }),
  /**
   * Cloud only (ADMIN): switch invoices by email on or off. `to`: an address,
   * null for the billing contact, or leave it out to keep the current one.
   */
  setInvoiceEmail: (token: string, change: { enabled: boolean; to?: string | null }) =>
    request<InvoiceEmailSettings>('/api/license/invoice-email', { method: 'PUT', body: change, token }),
  /** 'cancel' opens Stripe's cancellation page, 'payment_method_update' the page to add a card. */
  billingPortal: (token: string, returnUrl?: string, flow?: 'cancel' | 'payment_method_update') =>
    request<{ url: string }>('/api/license/billing-portal', {
      method: 'POST',
      body: { returnUrl, ...(flow && { flow }) },
      token,
    }),
  /**
   * Cloud only (ADMIN): a one-time Stripe Checkout URL for a plan. `trial`
   * asks for a card trial ending with the free trial; after the trial it is
   * a plain purchase. The buyer and workspace come from the session.
   */
  checkoutLink: (
    token: string,
    body: {
      plan: 'starter' | 'team';
      billingPeriod: 'monthly' | 'yearly';
      trial: boolean;
      promo?: string;
      /** Where in the app the checkout started; reaches Stripe as metadata.checkout_source. */
      source?: CheckoutSource;
    },
  ) =>
    /** `trial`: whether the licence site granted the card trial asked for. */
    request<{ url: string; trial?: boolean }>('/api/license/checkout-link', {
      method: 'POST',
      body,
      token,
    }),
  /**
   * Cloud: the signed-in user's address token for pricing links (`#t=`), so
   * the pricing page knows who is buying. Null when the server has none.
   */
  pricingLinkToken: (token: string) =>
    request<{ token: string | null }>('/api/license/pricing-link-token', { token, skipAutoLogout: true }),
  /**
   * Cloud (ADMIN): can this address start a card trial? 'pay' = it had a
   * subscription before, so a plan starts and is billed today.
   */
  cardTrialEligibility: (token: string) =>
    request<{ kind: 'trial' | 'pay' | 'none'; trialEndsAt: string | null }>(
      '/api/license/card-trial-eligibility',
      { token },
    ),
  /**
   * Cloud: the card-trial offer after the workspace's first successful tool
   * call. Null unless the caller is an admin of an eligible workspace with a
   * card trial still possible (48 hours of free trial left).
   */
  cardTrialOffer: (token: string) =>
    request<{ offer: { connectorName: string | null; trialEndsAt: string } | null }>(
      '/api/license/card-trial-offer',
      { token },
    ),
  /**
   * Cloud: the ended-trial wall of an admin: its variant ('trust', or the
   * earlier 'control' wall for about 10% of workspaces) and the workspace's
   * own numbers, null when it never made a successful call. `wall` is null
   * for everyone else.
   */
  wall: (token: string) =>
    request<{ wall: LicenseWallView | null }>('/api/license/wall', { token }),
  getInstanceId: () =>
    request<{ instanceId: string }>('/api/license/instance-id'),
  getUsage: (token?: string) =>
    request<LicenseUsage>('/api/license/usage', { token }),
  /**
   * Cloud: what this workspace keeps and loses on Starter and Team (or on
   * `plan` only). 404 on self-hosted, where these limits do not apply.
   */
  getPlanFit: (token: string, plan?: FitPlanId) =>
    request<{ plans?: PlanFits }>(`/api/license/plan-fit${plan ? `?plan=${plan}` : ''}`, { token }),
};

export interface McpServer {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  instructions?: string;
  isActive?: boolean;
  createdAt?: string;
  updatedAt?: string;
  usage?: { calls30d: number; lastCallAt: string | null };
  _count?: { connectors: number; apiKeys: number };
  connectors?: Array<{ connector: { name: string } }>;
  [key: string]: unknown;
}

// MCP Servers
export const mcpServers = {
  list: (token: string) =>
    request<McpServer[]>('/api/mcp-servers', { token }),
  get: (id: string, token: string) =>
    request<any>(`/api/mcp-servers/${id}`, { token }),
  /** Calls in the last 30 days and the last one's time (the connect page's live check). */
  activity: (id: string, token: string) =>
    request<{ calls30d: number; lastCallAt: string | null }>(`/api/mcp-servers/${id}/activity`, { token }),
  create: (data: { name: string; slug?: string; description?: string; instructions?: string }, token: string) =>
    request<any>('/api/mcp-servers', { method: 'POST', body: data, token }),
  update: (id: string, data: { name?: string; slug?: string; description?: string; instructions?: string; isActive?: boolean; skillsDelivery?: 'auto' | 'inline' | 'index'; codeMode?: 'off' | 'tools' | 'inline' }, token: string) =>
    request<any>(`/api/mcp-servers/${id}`, { method: 'PUT', body: data, token }),
  delete: (id: string, token: string) =>
    request(`/api/mcp-servers/${id}`, { method: 'DELETE', token }),
  assignConnectors: (id: string, connectorIds: string[], token: string) =>
    request(`/api/mcp-servers/${id}/connectors`, { method: 'PUT', body: { connectorIds }, token }),
};

// ── File Search and File Share (#1379) ─────────────────────────────────────

export type FileSearchProtocol = 'sftp' | 'ftp' | 'ftps' | 'ftps-implicit' | 'webdav' | 'local' | 's3';

export interface FileShareQuota {
  maxTtlHours: number | null;
  maxStoredBytes: number | null;
  maxFileBytes: number;
  maxLinksPerDay: number | null;
  publicLinks: boolean;
  internalWithoutExpiry: boolean;
}

export interface FileSearchQuota {
  plan: string;
  maxConnectors: number | null;
  maxFiles: number | null;
  maxSourceBytes: number | null;
  maxTextChars: number | null;
  maxFileBytes: number;
  minIntervalMinutes: number;
  manualSyncsPerDay: number | null;
  share: FileShareQuota | null;
  ocr: boolean;
  folderRules: boolean;
  policy: boolean;
}

export type FileSearchAccess =
  | { allowed: true; plan: string; quota: FileSearchQuota; trialEndsAt?: string | null; next?: { plan: string; quota: FileSearchQuota } | null }
  | {
      allowed: false;
      reason: 'no_licence' | 'expired' | 'community' | 'plan_without_feature';
      message: string;
      trialAvailable: boolean;
      /** Self-hosted: File Search waits for a registered licence key (the free Community key counts). */
      keyRequired?: 'to_start' | 'during_trial' | null;
    };

export interface FileSearchPolicy {
  publicLinks: boolean;
  maxTtlHours: number | null;
  aiDrafting: boolean;
  allowPlainFtp: boolean;
}

export interface FileSearchCapabilities {
  cloud: boolean;
  worker: { ok: boolean; extractor: boolean; ocr: boolean; error?: string };
  access: FileSearchAccess;
  protocols: FileSearchProtocol[];
  localRoots: string[];
  ai: { available: boolean; allowedByPolicy: boolean; provider: string | null; model: string | null };
  policy: FileSearchPolicy;
  intervals: number[];
  usage: { connectors: number; files: number; bytes: number; textChars: number };
}

export interface FileSourceTestStep {
  key: 'resolve' | 'connect' | 'handshake' | 'fingerprint' | 'login' | 'folder';
  ok: boolean;
  detail?: string;
}

export interface FileSourceTestResult {
  ok: boolean;
  steps: FileSourceTestStep[];
  fingerprint?: { kind: 'ssh-host-key' | 'tls-certificate'; sha256: string };
  rootEntries?: number;
  sample?: string[];
  errorKind?: string;
  message?: string;
}

export interface FileTreeNode {
  name: string;
  path: string;
  files: number;
  bytes: number;
  archive?: boolean;
  children: FileTreeNode[];
}

export interface FileSearchBudget {
  files: number;
  bytes: number;
  textFiles: number;
  nameOnly: number;
  tooLarge: number;
  maxFiles: number | null;
  maxBytes: number | null;
  maxFileBytes: number;
  usedByOtherConnectors: { files: number; bytes: number };
  fits: boolean;
  over: Array<{ limit: 'files' | 'bytes'; used: number; max: number }>;
  plan: string;
  next: { plan: string; quota: FileSearchQuota } | null;
}

export interface FileSearchSelection {
  excludeFolders: string[];
  extensions?: string[];
  maxAgeYears?: number;
}

export interface FileSearchDescription {
  source: 'ai' | 'rules';
  summary: string;
  instructions: string;
  examplePrompts: string[];
  terms: string[];
  language: string | null;
  model?: string;
}

export interface FileSearchScan {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'describing' | 'describing_running';
  progress: { phase?: string; files?: number; dirs?: number; useAi?: boolean } | null;
  error: string | null;
  truncated: boolean;
  tree: FileTreeNode | null;
  types: Record<string, { files: number; bytes: number }> | null;
  totals: { files: number; dirs: number; bytes: number; oldest: string | null; newest: string | null; nameOnly: number; textFiles: number } | null;
  suggestions: { excludeFolders: Array<{ path: string; files: number; reason: string }>; toolPrefix: string } | null;
  description: FileSearchDescription | null;
  samples: string[];
  selection: FileSearchSelection;
  budget: FileSearchBudget | null;
}

export interface FileSearchRun {
  id: string;
  trigger: string;
  status: string;
  counters: Record<string, number>;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface FileSearchOverview {
  connector: { id: string; name: string; isActive: boolean; instructions: string | null; address: string };
  config: Record<string, any> & { protocol: FileSearchProtocol; toolPrefix: string };
  hasSecrets: boolean;
  status: {
    state: string;
    pausedReason: string | null;
    pausedAt: string | null;
    summary: string | null;
    lastSuccessAt: string | null;
    nextSyncAt: string | null;
    syncIntervalMinutes: number | null;
    files: number;
    bytes: number;
    textChars: number;
    byStatus: Record<string, number>;
    runs: FileSearchRun[];
  };
  instructionsDraft: string | null;
  manualSyncsToday: number;
  lastScan: { id: string; status: string; createdAt: string } | null;
  access: FileSearchAccess;
  usage: { connectors: number; files: number; bytes: number; textChars: number };
}

export interface FileShareLink {
  id: string;
  filename: string;
  bytes: number;
  access: 'internal' | 'public';
  source: 'upload' | 'connector';
  entryPath: string | null;
  createdAt: string;
  expiresAt: string | null;
  downloadCount: number;
  state: 'active' | 'expired' | 'revoked' | 'exhausted';
  createdBy: string | null;
}

export interface FileShareLimits {
  plan: string;
  maxTtlHours: number | null;
  maxStoredBytes: number | null;
  maxFileBytes: number;
  maxLinksPerDay: number | null;
  publicLinks: boolean;
  internalWithoutExpiry: boolean;
  cloud: boolean;
}

export const fileSearch = {
  capabilities: (token: string) => request<FileSearchCapabilities>('/api/file-search/capabilities', { token }),
  test: (body: { config: Record<string, unknown>; secrets?: Record<string, string>; connectorId?: string }, token: string) =>
    request<FileSourceTestResult>('/api/file-search/test', { method: 'POST', body, token }),
  createDraft: (body: { name: string; config: Record<string, unknown>; secrets?: Record<string, string> }, token: string) =>
    request<{ id: string; name: string; config: Record<string, unknown> }>('/api/file-search/connectors', { method: 'POST', body, token }),
  updateSource: (id: string, body: { name?: string; config?: Record<string, unknown>; secrets?: Record<string, string> }, token: string) =>
    request<{ id: string }>(`/api/file-search/connectors/${id}/source`, { method: 'PUT', body, token }),
  overview: (id: string, token: string) => request<FileSearchOverview>(`/api/file-search/connectors/${id}`, { token }),
  startScan: (id: string, useAi: boolean, token: string) =>
    request<{ id: string; status: string }>(`/api/file-search/connectors/${id}/scans`, { method: 'POST', body: { useAi }, token }),
  scan: (id: string, scanId: string, token: string) => request<FileSearchScan>(`/api/file-search/connectors/${id}/scans/${scanId}`, { token }),
  cancelScan: (id: string, scanId: string, token: string) =>
    request(`/api/file-search/connectors/${id}/scans/${scanId}`, { method: 'DELETE', token }),
  redescribe: (id: string, scanId: string, useAi: boolean, token: string) =>
    request(`/api/file-search/connectors/${id}/scans/${scanId}/describe`, { method: 'POST', body: { useAi }, token }),
  setSelection: (id: string, body: FileSearchSelection & { scanId?: string }, token: string) =>
    request<{ selection: FileSearchSelection; budget: FileSearchBudget | null }>(`/api/file-search/connectors/${id}/selection`, { method: 'PUT', body, token }),
  activate: (
    id: string,
    body: { instructions?: string; summary?: string; toolPrefix?: string; syncIntervalMinutes?: number; mcpServerIds?: string[] },
    token: string,
  ) => request<{ id: string; state: string; syncIntervalMinutes: number }>(`/api/file-search/connectors/${id}/activate`, { method: 'POST', body, token }),
  tree: (id: string, token: string) => request<FileTreeNode>(`/api/file-search/connectors/${id}/tree`, { token }),
  problems: (id: string, token: string, page = 1, pageSize = 20) =>
    request<{
      items: Array<{ path: string; status: string; lastError: string | null; size: number; attempts: number; updatedAt: string }>;
      total: number;
      page: number;
      pageSize: number;
    }>(`/api/file-search/connectors/${id}/problems?page=${page}&pageSize=${pageSize}`, { token }),
  runs: (id: string, token: string) => request<FileSearchRun[]>(`/api/file-search/connectors/${id}/runs`, { token }),
  syncNow: (id: string, token: string) => request<{ ok: boolean; state: string }>(`/api/file-search/connectors/${id}/sync`, { method: 'POST', token }),
  pause: (id: string, token: string) => request(`/api/file-search/connectors/${id}/pause`, { method: 'POST', token }),
  resume: (id: string, token: string) => request(`/api/file-search/connectors/${id}/resume`, { method: 'POST', token }),
  setSchedule: (id: string, syncIntervalMinutes: number, token: string) =>
    request<{ syncIntervalMinutes: number }>(`/api/file-search/connectors/${id}/schedule`, { method: 'PUT', body: { syncIntervalMinutes }, token }),
  setDescription: (id: string, body: { instructions?: string; summary?: string }, token: string) =>
    request(`/api/file-search/connectors/${id}/description`, { method: 'PUT', body, token }),
  policy: (token: string) => request<{ policy: FileSearchPolicy; editable: boolean }>('/api/file-search/policy', { token }),
  setPolicy: (body: Partial<FileSearchPolicy>, token: string) =>
    request<{ policy: FileSearchPolicy }>('/api/file-search/policy', { method: 'PUT', body, token }),
  accessRules: (id: string, token: string) =>
    request<{ editable: boolean; roles: Array<{ id: string; name: string }>; rules: Array<{ id: string; roleId: string; pattern: string; effect: 'allow' | 'deny' }> }>(
      `/api/file-search/connectors/${id}/access-rules`,
      { token },
    ),
  setAccessRules: (id: string, rules: Array<{ roleId: string; pattern: string; effect: 'allow' | 'deny' }>, token: string) =>
    request(`/api/file-search/connectors/${id}/access-rules`, { method: 'PUT', body: { rules }, token }),
};

/** One-time upload links an AI client hands to the user (file_upload_link). The token is the credential. */
export const fileUploads = {
  status: (uploadToken: string) =>
    request<{ filename: string; max_bytes: number; state: 'waiting' | 'uploading' | 'uploaded' | 'expired'; link_expires_at: string; bytes: number | null }>(
      `/api/uploads/u/${encodeURIComponent(uploadToken)}`,
    ),
  /** PUT with progress; resolves with the stored size. */
  upload: (uploadToken: string, file: File, onProgress?: (pct: number) => void) =>
    new Promise<{ bytes: number }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `${API_BASE}/api/uploads/u/${encodeURIComponent(uploadToken)}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) onProgress(Math.round((100 * ev.loaded) / ev.total));
      };
      xhr.onload = () => {
        let body: any = null;
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          /* not JSON */
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve({ bytes: body?.bytes ?? file.size });
        else reject(new ApiError(body?.message || `Upload failed (${xhr.status})`, xhr.status, body));
      };
      xhr.onerror = () => reject(new ApiError('network', 0, null));
      xhr.send(file);
    }),
};

/** The built-in connector that reports this workspace's usage over MCP (#2249). */
export interface UsageAnalyticsConnector {
  id: string;
  name: string;
  isActive: boolean;
  /** Its owner is no longer an administrator, so its tools refuse to run. */
  needsOwner: boolean;
}

/** The report for people who get no figures per person: only one of the two. */
export type UsageSplit = 'role' | 'group';

/** `names` is always off while `enabled` is. */
export interface UsageAnalyticsSettings {
  enabled: boolean;
  names: boolean;
  /** The choice today; `null` when it could not be read and has to be made again. */
  split: UsageSplit | null;
  /** Every choice with its first month (YYYY-MM), oldest first. Before the first one: by role. `none`: neither report. */
  splits: Array<{ from: string; split: UsageSplit | 'none' }>;
}

/** A label for usage reports, for example a department. It gives no access. */
export interface UsageGroup {
  id: string;
  name: string;
}

export interface UsageGroupImport {
  applied: boolean;
  /** The first line of the file, when it was skipped as the names of the columns. */
  header: string | null;
  newGroups: string[];
  changes: Array<{ email: string; from: string | null; to: string | null }>;
  unchanged: number;
  /** Addresses of nobody in this workspace, skipped. */
  unknown: string[];
}

export type UsageReportView = 'person' | 'connector' | 'group' | 'detail';

export interface UsageReportFilter {
  from: string;
  to: string;
  view: UsageReportView;
  /** User ids and connector ids; empty means all. */
  people: string[];
  connectors: string[];
  /** Group ids; `none` for people without one. */
  groups: string[];
}

export interface UsageReportRow {
  day?: string;
  /** `null`: calls made without a user. A rank such as "Person 1" while user names are off. */
  person?: { id?: string; name: string; email?: string } | null;
  connector?: { id: string | null; name: string };
  /** By group: the id, `none`, `no-user`, or `null` for the small groups together. By person: `null` without a group. */
  group?: { id: string | null; name: string } | null;
  calls: number;
  errors: number;
  /** By group: added up over its people. */
  activeDays?: number;
  activeUsers?: number;
  people?: number;
}

export interface UsageReport {
  period: { from: string; to: string; days: number };
  names: boolean;
  split: UsageSplit | null;
  splits: UsageAnalyticsSettings['splits'];
  view: UsageReportView;
  /** `activeUsers` is `null` for several connectors while user names are off. */
  totals: { calls: number; errors: number; activeUsers: number | null };
  daily: Array<{ day: string; calls: number; errors: number; activeUsers: number | null }>;
  rows: UsageReportRow[];
  totalRows: number;
  callsStoredSince: string | null;
}

export interface UsageReportOptions {
  names: boolean;
  split: UsageSplit | null;
  splits: UsageAnalyticsSettings['splits'];
  groups: UsageGroup[];
  connectors: Array<{ id: string; name: string }>;
  people: Array<{ id: string; name: string; email: string }>;
}

function usageReportQuery(filter: UsageReportFilter, more: Record<string, string>): URLSearchParams {
  const qs = new URLSearchParams({ from: filter.from, to: filter.to, view: filter.view, ...more });
  if (filter.people.length) qs.set('people', filter.people.join(','));
  if (filter.connectors.length) qs.set('connectors', filter.connectors.join(','));
  if (filter.groups.length) qs.set('groups', filter.groups.join(','));
  return qs;
}

export const usageAnalytics = {
  settings: (token: string) => request<UsageAnalyticsSettings>('/api/usage-analytics/settings', { token }),
  /** Without `split` it stays as it is. */
  saveSettings: (token: string, settings: { enabled: boolean; names: boolean; split?: UsageSplit }) =>
    request<UsageAnalyticsSettings>('/api/usage-analytics/settings', { method: 'PUT', token, body: settings }),
  report: (token: string, filter: UsageReportFilter, page: { limit: number; offset: number }) =>
    request<UsageReport>(`/api/usage-analytics/report?${usageReportQuery(filter, { limit: String(page.limit), offset: String(page.offset) })}`, { token }),
  reportOptions: (token: string, period: { from: string; to: string }) =>
    request<UsageReportOptions>(`/api/usage-analytics/report/options?${new URLSearchParams(period)}`, { token }),
  exportReport: (token: string, filter: UsageReportFilter, separator: 'comma' | 'semicolon') =>
    downloadExport(`/api/usage-analytics/report/export?${usageReportQuery(filter, { separator })}`, token),
  connector: (token: string) =>
    request<{ connector: UsageAnalyticsConnector | null }>('/api/usage-analytics/connector', { token }),
  addConnector: (token: string) =>
    request<UsageAnalyticsConnector>('/api/usage-analytics/connector', { method: 'POST', token }),
  /** The groups in use, and the group of each member who is in one. */
  groups: (token: string) =>
    request<{ groups: UsageGroup[]; members: Array<{ userId: string; groupId: string }> }>('/api/usage-analytics/groups', { token }),
  createGroup: (token: string, name: string) =>
    request<UsageGroup>('/api/usage-analytics/groups', { method: 'POST', token, body: { name } }),
  renameGroup: (token: string, id: string, name: string) =>
    request<UsageGroup>(`/api/usage-analytics/groups/${id}`, { method: 'PATCH', token, body: { name } }),
  deleteGroup: (token: string, id: string) =>
    request<{ people: number }>(`/api/usage-analytics/groups/${id}`, { method: 'DELETE', token }),
  assignGroup: (token: string, change: { userIds: string[]; groupId: string | null; earlierMonths: boolean }) =>
    request<{ people: number }>('/api/usage-analytics/groups/members', { method: 'PUT', token, body: change }),
  importGroups: (token: string, change: { csv: string; apply: boolean; earlierMonths: boolean }) =>
    request<UsageGroupImport>('/api/usage-analytics/groups/import', { method: 'POST', token, body: change }),
};

/** The same rule as the backend's isUsageAnalyticsConnector. */
export function isUsageAnalyticsConnector(connector: { type: string; baseUrl?: string } | null | undefined): boolean {
  return connector?.type === 'WEBHOOK' && connector.baseUrl === 'usage-analytics:';
}

export const fileShare = {
  list: (token: string, opts: { page?: number; pageSize?: number; q?: string; access?: 'public' | 'internal'; mine?: boolean } = {}) => {
    const qs = new URLSearchParams();
    if (opts.page) qs.set('page', String(opts.page));
    if (opts.pageSize) qs.set('pageSize', String(opts.pageSize));
    if (opts.q?.trim()) qs.set('q', opts.q.trim());
    if (opts.access) qs.set('access', opts.access);
    if (opts.mine) qs.set('mine', '1');
    const query = qs.toString();
    return request<{
      links: FileShareLink[];
      total: number;
      page: number;
      pageSize: number;
      limits: FileShareLimits | null;
      usage: { storedBytes: number; activeLinks: number; linksToday: number };
      connector: { id: string; name: string } | null;
    }>(`/api/file-share${query ? `?${query}` : ''}`, { token });
  },
  revoke: (id: string, token: string) => request(`/api/file-share/${id}`, { method: 'DELETE', token }),
  addConnector: (token: string) => request<{ id: string; name: string }>('/api/file-share/connector', { method: 'POST', token }),
  describe: (shareToken: string) =>
    request<{ filename: string; bytes: number; mimeType: string; access: 'internal' | 'public'; workspace: string; expiresAt: string | null; state: string }>(
      `/api/file-share/s/${encodeURIComponent(shareToken)}`,
    ),
  download: (shareToken: string, authToken?: string | null) =>
    request<{ url: string; expiresInSeconds: number }>(
      `/api/file-share/s/${encodeURIComponent(shareToken)}/${authToken ? 'download-internal' : 'download'}`,
      { method: 'POST', token: authToken ?? undefined, skipAutoLogout: true },
    ),
};

/** GET /api/license/wall (see the backend's license-wall.service.ts). */
export interface LicenseWallView {
  variant: 'trust' | 'control';
  recap: {
    successfulCalls: number;
    connectors: string[];
    client: string | null;
    blockedSinceEnd: boolean;
  } | null;
}
