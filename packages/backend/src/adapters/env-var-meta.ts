import { isSecretName } from '../connectors/connector-secrets.util';
import { isMachineGrant } from '../connectors/oauth-grant.util';
import type { AdapterDefinition } from './catalog';
import { serverFallbackMappings, serverProvidedVars } from '../connectors/server-fallback-vars.util';

/**
 * How a connector's variables are presented when someone sets it up: in the
 * guided install, and to a model setting it up through MCP.
 *
 * The catalog only lists variable names (requiredEnvVars / optionalEnvVars).
 * An adapter may add `envVarMeta` to describe them; whatever it leaves out is
 * derived here, so all 265 adapters get a usable form without hand edits.
 */
export type EnvVarKind = 'address' | 'credential' | 'setting';

/** One choice of a variable that takes one of a fixed list of values. */
export interface EnvVarOption {
  /** What is stored and sent. */
  value: string;
  /** What the user picks. */
  label: string;
}

export interface EnvVarMeta {
  label?: string;
  kind?: EnvVarKind;
  /** Never shown back, never accepted through a chat. */
  secret?: boolean;
  /** Where to find the value, in a sentence. */
  help?: string;
  example?: string;
  /** Regular expression the value must match (validated in the form and in the chat). */
  pattern?: string;
  /** What to tell the user when the value does not match `pattern`. */
  patternMessage?: string;
  /** Page of the provider where the value is created or shown. */
  link?: string;
  /** Rarely needed: shown collapsed (e.g. a refresh token the authorization fills in). */
  advanced?: boolean;
  /**
   * A fixed list of choices (one API host per country): the form shows a
   * select, and every path that writes the variable refuses another value.
   */
  options?: EnvVarOption[];
  /**
   * Required, but the setup check finds it when the form leaves it empty
   * (an Odoo database name, from the address): the form does not insist.
   * Only for a variable the backend knows how to look up.
   */
  lookedUp?: boolean;
  /**
   * What an optional variable is stored as when it is left empty, for a
   * setting nearly everyone leaves alone but the connector cannot do without
   * (the host of a white-label instance inside `connector.baseUrl`). See
   * {@link envVarDefaults}.
   */
  default?: string;
}

export interface EnvVarDescriptor extends Required<Pick<EnvVarMeta, 'label' | 'kind' | 'secret'>> {
  name: string;
  required: boolean;
  help?: string;
  example?: string;
  pattern?: string;
  patternMessage?: string;
  link?: string;
  advanced?: boolean;
  options?: EnvVarOption[];
  lookedUp?: boolean;
  /**
   * This server provides the value when the field is left empty
   * (serverFallbackEnvVars: Billbee's application key on Cloud). Only that
   * fact, never the value. Such a field is optional and shown collapsed.
   */
  serverProvided?: boolean;
  default?: string;
}

/**
 * The values optional variables stand for when left empty
 * (`envVarMeta.<VAR>.default`), by name. A required or secret variable never
 * has one (the validator refuses it in the catalog, and it is ignored here):
 * a key is typed by its owner, never assumed.
 */
export function envVarDefaults(
  adapter:
    | {
        requiredEnvVars?: readonly string[];
        optionalEnvVars?: readonly string[];
        envVarMeta?: Record<string, { secret?: boolean; kind?: string; default?: string }>;
      }
    | null
    | undefined,
): Record<string, string> {
  const required = new Set(adapter?.requiredEnvVars ?? []);
  const out: Record<string, string> = {};
  for (const name of adapter?.optionalEnvVars ?? []) {
    const meta = adapter?.envVarMeta?.[name];
    if (required.has(name) || !meta || meta.secret === true || meta.kind === 'credential') continue;
    if (typeof meta.default === 'string' && meta.default.trim()) out[name] = meta.default.trim();
  }
  return out;
}

/**
 * `values` with every optional variable that has a default and was sent
 * empty set to it. A variable that is not in `values` is left out: what was
 * not sent is not stored.
 */
export function withEnvVarDefaults<T extends Record<string, unknown>>(
  adapter: Parameters<typeof envVarDefaults>[0],
  values: T,
): T {
  let out = values;
  for (const [name, value] of Object.entries(envVarDefaults(adapter))) {
    if (!Object.prototype.hasOwnProperty.call(values, name)) continue;
    const current = values[name];
    if (typeof current === 'string' && current.trim() === '') out = { ...out, [name]: value };
  }
  return out;
}

/**
 * The choices of a variable that takes one of a fixed list, or undefined when
 * it takes any value. Entries that are not a `{ value, label }` pair of
 * non-empty strings are left out (the validator refuses them in the catalog).
 */
export function envVarOptions(meta: { options?: unknown } | null | undefined): EnvVarOption[] | undefined {
  const raw = meta?.options;
  if (!Array.isArray(raw)) return undefined;
  const out: EnvVarOption[] = [];
  for (const o of raw as Array<Partial<EnvVarOption> | null | undefined>) {
    if (!o || typeof o.value !== 'string' || !o.value || typeof o.label !== 'string' || !o.label.trim()) continue;
    if (out.some((x) => x.value === o.value)) continue;
    out.push({ value: o.value, label: o.label });
  }
  return out.length > 0 ? out : undefined;
}

/** `France (https://fr.example.com), Spain (https://es.example.com)`: the choices in a sentence. */
export function describeEnvVarOptions(options: EnvVarOption[]): string {
  return options.map((o) => (o.label === o.value ? o.value : `${o.label} (${o.value})`)).join(', ');
}

/**
 * What setting the connector up involves:
 * - `none`: nothing to enter;
 * - `credentials`: values to type or paste;
 * - `oauth_browser`: an app's client settings, then a sign-in at the provider.
 */
export type SetupKind = 'none' | 'credentials' | 'oauth_browser';

const UPPER_WORDS = new Set(['ID', 'URL', 'API', 'DB', 'IP', 'SSL', 'TLS', 'WABA', 'SAP', 'HANA', 'JWT', 'OAUTH']);

/** `ETSY_CLIENT_ID` → "Client ID" (the adapter's own prefix is dropped). */
export function labelFromName(name: string, slug?: string): string {
  let words = name.split(/[_\s]+/).filter(Boolean);
  const prefix = (slug ?? '').toUpperCase().split(/[-_]/)[0];
  if (words.length > 1 && prefix && words[0] === prefix) words = words.slice(1);
  return words
    .map((w) => (UPPER_WORDS.has(w) ? w : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(' ');
}

/** True when the adapter needs a sign-in at the provider (authorization code flow). */
export function needsBrowserAuthorization(adapter: Pick<AdapterDefinition, 'connector'>): boolean {
  const auth = (adapter.connector.authConfig ?? {}) as Record<string, unknown>;
  return (
    adapter.connector.authType === 'OAUTH2' &&
    // An MCP bridge has no authorization URL of its own: the server's OAuth
    // metadata names it when the user clicks "Authorize with Provider".
    (!!auth.authorizationUrl || adapter.connector.type === 'MCP') &&
    !isMachineGrant(auth.grant)
  );
}

export function setupKind(adapter: Pick<AdapterDefinition, 'connector' | 'requiredEnvVars'>): SetupKind {
  if (needsBrowserAuthorization(adapter)) return 'oauth_browser';
  // A marketplace shop (HMAC with a token provider: Shopee, TikTok Shop) is
  // authorized on the setup page even when nothing has to be typed (TikTok
  // Shop on a server with its own app), so it never "works right away".
  const auth = (adapter.connector.authConfig ?? {}) as Record<string, unknown>;
  const shopAuthorization = adapter.connector.authType === 'HMAC' && typeof auth.tokenProvider === 'string';
  return adapter.requiredEnvVars.length === 0 && !shopAuthorization ? 'none' : 'credentials';
}

/** Names an authorization fills in: `{{VAR}}` used as the OAuth refresh/access token. */
function tokenVariables(adapter: Pick<AdapterDefinition, 'connector'>): Set<string> {
  const auth = (adapter.connector.authConfig ?? {}) as Record<string, unknown>;
  const out = new Set<string>();
  for (const key of ['refreshToken', 'accessToken']) {
    const m = /^\{\{\s*([^{}\s]+)\s*\}\}$/.exec(String(auth[key] ?? ''));
    if (m) out.add(m[1]);
  }
  return out;
}

export function describeAdapterEnvVars(
  adapter: Pick<
    AdapterDefinition,
    'slug' | 'connector' | 'requiredEnvVars' | 'optionalEnvVars'
  > & { envVarMeta?: Record<string, EnvVarMeta>; serverFallbackEnvVars?: Record<string, string> },
  env: Record<string, string | undefined> = process.env,
): EnvVarDescriptor[] {
  const browser = needsBrowserAuthorization(adapter);
  // Variables the server may provide: optional when it does (and shown
  // collapsed), required when it does not, since nothing else fills them.
  const fallbacks = new Set(serverFallbackMappings(adapter).map(([name]) => name));
  const provided = serverProvidedVars(adapter, env);
  const tokens = tokenVariables(adapter);
  const baseUrl = adapter.connector.baseUrl ?? '';
  const names: Array<[string, boolean]> = [
    ...adapter.requiredEnvVars.map((n): [string, boolean] => [n, true]),
    ...(adapter.optionalEnvVars ?? [])
      .filter((n) => !adapter.requiredEnvVars.includes(n))
      .map((n): [string, boolean] => [n, false]),
  ];
  return names.map(([name, required]) => {
    const inAddress = new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(baseUrl);
    const secret = isSecretName(name);
    const derived: EnvVarDescriptor = {
      name,
      required,
      label: labelFromName(name, adapter.slug),
      kind: inAddress ? 'address' : secret ? 'credential' : 'setting',
      secret,
      // With a browser sign-in, the token variables are filled by the
      // authorization; asking for them up front only confuses.
      ...(browser && tokens.has(name) ? { advanced: true } : {}),
    };
    const own = adapter.envVarMeta?.[name] ?? {};
    const described = { ...derived, ...own, name, required } as EnvVarDescriptor;
    if (fallbacks.has(name)) {
      if (provided.has(name)) {
        described.serverProvided = true;
        described.advanced = true;
        described.required = false;
      } else {
        described.required = true;
      }
    }
    if (described.options !== undefined) {
      // Only well-formed choices reach the form, the chat and the checks.
      const options = envVarOptions(own);
      if (options) described.options = options;
      else delete described.options;
    }
    return described;
  });
}

type DescribedAdapter = Parameters<typeof describeAdapterEnvVars>[0];

/**
 * The values already entered for `from` that setting up `to` instead can
 * start with: those `to` declares under the same name (`ODOO_URL`,
 * `ODOO_DB`), when neither adapter treats them as a secret or a credential.
 * They go into a link (`prefill.<NAME>`), so a key or password never does.
 */
export function carriedSetupValues(
  from: DescribedAdapter,
  to: DescribedAdapter,
  values: Record<string, unknown> | null | undefined,
): Record<string, string> {
  if (!values) return {};
  const plain = (d: EnvVarDescriptor) => !d.secret && d.kind !== 'credential';
  const source = new Map(describeAdapterEnvVars(from).map((d) => [d.name, d]));
  const out: Record<string, string> = {};
  for (const d of describeAdapterEnvVars(to)) {
    const own = source.get(d.name);
    const value = values[d.name];
    if (!own || !plain(own) || !plain(d) || typeof value !== 'string') continue;
    const text = value.trim();
    // A value still a {{VARIABLE}} was never entered.
    if (text && !/\{\{/.test(text)) out[d.name] = text;
  }
  return out;
}
