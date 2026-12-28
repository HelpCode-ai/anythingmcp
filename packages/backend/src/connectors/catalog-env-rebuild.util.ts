import { interpolateString } from '../common/env-interpolation.util';
import { CALLER_CONTEXT_PREFIX } from '../common/caller-context.util';
import { isSecretName } from './connector-secrets.util';
import { envVarDefaults } from '../adapters/env-var-meta';
import { resolveScopeList } from './oauth-authorize-settings';

/**
 * Re-resolve a catalog connector's credentials after its environment variables
 * were edited — without destroying credentials that still work.
 *
 * A catalog install resolves the adapter's `{{VAR}}` templates once and stores
 * the result (authConfig encrypted, base URL and headers in the clear). Editing
 * the variables has to reach those copies, or the form shows a new key while
 * every call still signs with the old one. Rebuilding them wholesale from the
 * template, as this used to do, had three side effects:
 *
 *   - a credential corrected in the auth editor (e.g. an OAuth 1.0a consumer
 *     key fixed with PATCH :id/oauth1-config) was replaced by whatever the
 *     variable held, even when the user had only edited an unrelated variable;
 *   - anything stored next to the template's fields (tokens issued by an OAuth
 *     authorization, a custom header, a base URL pointed at a sandbox) was
 *     dropped;
 *   - an install whose variable names predate the current template (IS24
 *     installs from before #712 hold IS24_CLIENT_ID, the template now wants
 *     IS24_CONSUMER_KEY) got the literal `{{IS24_CONSUMER_KEY}}` as its key.
 *
 * So each templated field is only rebuilt when one of the variables it
 * references actually changed, or when the stored value is missing or still
 * holds a placeholder. A field that would come out with an unresolved
 * placeholder keeps its stored value, and the variable is reported. Variables
 * the adapter declares as renamed (`envVarAliases`) are read under their old
 * name when the new one is not set.
 *
 * An optional variable with a default (`envVarMeta.default`: the host of a
 * white-label instance) stands for that default while it is not stored or
 * empty, before and after the edit. A connector installed before the
 * variable existed, saved with the field left empty or not sent, has
 * therefore not changed it: its address is neither reported as incomplete
 * nor, when pointed elsewhere by hand, reset.
 *
 * Any other optional variable that was never saved stands for empty in an
 * auth field that holds nothing yet, as an install stores it: a field the
 * adapter gained later (PostgreSQL's CA certificate) must not put a literal
 * `{{VAR}}` into the credentials of a connector that works, which would
 * report it as "Still empty" and take its tools off MCP. The tokens of an
 * OAuth connector are left out: their placeholder means "not authorized yet".
 * Its scope list is not: the sign-in leaves an unset optional scope out
 * (resolveScopeList), and with two of them (eBay's Finances and listing
 * scopes) the one never saved must not keep the other from being switched on
 * or off.
 */

const VAR_PATTERN = /\{\{([^{}]+)\}\}/g;

export interface CatalogTemplate {
  connector: {
    baseUrl: string;
    authType: string;
    type?: string;
    authConfig?: Record<string, unknown>;
    headers?: Record<string, string>;
  };
  /** New variable name → names it had in earlier versions of the adapter. */
  envVarAliases?: Record<string, string[]>;
  envVarMeta?: Record<string, { secret?: boolean; kind?: string; default?: string }>;
  requiredEnvVars?: readonly string[];
  optionalEnvVars?: readonly string[];
}

/**
 * Secret variables in a catalog base URL (`https://api.telegram.org/bot{{TELEGRAM_BOT_TOKEN}}`,
 * `{{BITRIX24_WEBHOOK_URL}}`). The stored base URL keeps them as `{{VAR}}`:
 * resolved, the bot token sat in the connectors table in plain text and was
 * returned with the connector to every member of the workspace. Calls resolve
 * the variable each time, as they do for every other field.
 *
 * A DATABASE connection string is resolved as before: its engine reads the
 * stored value directly.
 */
export function secretBaseUrlVariables(template: CatalogTemplate): Set<string> {
  const out = new Set<string>();
  if (template.connector.type === 'DATABASE') return out;
  for (const name of placeholders(template.connector.baseUrl ?? '')) {
    const meta = template.envVarMeta?.[name];
    if (meta?.secret ?? isSecretName(name)) out.add(name);
  }
  return out;
}

/** The base URL to store: every variable resolved except the secret ones. */
export function storableBaseUrl(
  template: CatalogTemplate,
  values: Record<string, string> | undefined,
): string {
  const keep = secretBaseUrlVariables(template);
  const safe = Object.fromEntries(
    Object.entries(values ?? {}).filter(([name]) => !keep.has(name)),
  );
  return interpolateString(template.connector.baseUrl, safe);
}

export interface RebuildInput {
  adapter: CatalogTemplate;
  connectorAuthType: string;
  storedAuthConfig: Record<string, unknown> | null;
  storedBaseUrl: string;
  storedHeaders: Record<string, string> | null;
  previousEnvVars: Record<string, string>;
  nextEnvVars: Record<string, string>;
  /**
   * Variables every user enters for themselves (a connector with per-user
   * variables, user-credential.util). Every field keeps them as `{{VAR}}`,
   * with or without a value on the connector: resolved into the stored copy,
   * one account's key would be sent for every user.
   */
  referenceVariables?: readonly string[];
}

export interface MissingVariable {
  variable: string;
  /** The field that references it, e.g. `authConfig.consumerKey`. */
  field: string;
  /** Whether a stored value was kept (false: nothing was stored to keep). */
  kept: boolean;
}

export interface RebuildResult {
  /** Only set when something changed. */
  authConfig?: Record<string, unknown>;
  baseUrl?: string;
  headers?: Record<string, string>;
  missing: MissingVariable[];
  /** Variables read under a previous name, e.g. IS24_CONSUMER_KEY ← IS24_CLIENT_ID. */
  aliasesUsed: Array<{ variable: string; from: string }>;
  /** Authconfig field → variables its template references. */
  authFieldVariables: Record<string, string[]>;
}

function placeholders(value: string): string[] {
  const names = new Set<string>();
  for (const match of value.matchAll(VAR_PATTERN)) {
    const name = match[1].trim();
    // Resolved per call from the MCP session, never from env vars.
    if (!name.startsWith(CALLER_CONTEXT_PREFIX)) names.add(name);
  }
  return [...names];
}

/** The variables with renamed ones filled in under their current name. */
export function withAliases(
  envVars: Record<string, string>,
  aliases: Record<string, string[]> | undefined,
  used?: Array<{ variable: string; from: string }>,
): Record<string, string> {
  const out = { ...envVars };
  for (const [variable, previousNames] of Object.entries(aliases ?? {})) {
    if (out[variable]) continue;
    const from = previousNames.find((name) => envVars[name]);
    if (from) {
      out[variable] = envVars[from];
      used?.push({ variable, from });
    }
  }
  return out;
}

export function rebuildCatalogCredentials(input: RebuildInput): RebuildResult {
  const aliasesUsed: Array<{ variable: string; from: string }> = [];
  // A per-user variable never has a value on the connector, default or not.
  const perUserNames = new Set(input.referenceVariables ?? []);
  const defaults = Object.entries(envVarDefaults(input.adapter)).filter(([name]) => !perUserNames.has(name));
  const withDefaults = (envVars: Record<string, string>): Record<string, string> => {
    const out = { ...envVars };
    for (const [name, value] of defaults) {
      if (typeof out[name] !== 'string' || out[name].trim() === '') out[name] = value;
    }
    return out;
  };
  const previous = withAliases(withDefaults(input.previousEnvVars), input.adapter.envVarAliases);
  const next = withAliases(withDefaults(input.nextEnvVars), input.adapter.envVarAliases, aliasesUsed);
  const changed = (name: string) => (previous[name] ?? '') !== (next[name] ?? '');
  const missing: MissingVariable[] = [];
  const authFieldVariables: Record<string, string[]> = {};

  const unsavedOptional = (input.adapter.optionalEnvVars ?? []).filter(
    (name) => next[name] === undefined && !perUserNames.has(name),
  );
  const neverSaved = input.adapter.connector.authType === 'OAUTH2' ? [] : unsavedOptional;

  /** Decide one templated string field. */
  const resolveField = (
    template: string,
    stored: unknown,
    field: string,
    /** Variables left as `{{VAR}}` (secrets in a base URL), when set under their own name. */
    keepAsReference: Set<string> = new Set(),
  ): unknown => {
    const vars = placeholders(template);
    if (vars.length === 0) return stored !== undefined ? stored : template;
    // A stored `{{VAR}}` that the variables can resolve works at call time
    // (which knows nothing of aliases); one they cannot is what an earlier
    // wholesale rebuild left behind.
    const perUser = new Set(input.referenceVariables ?? []);
    const storedIsBroken =
      typeof stored === 'string' &&
      placeholders(stored).some((name) => !perUser.has(name) && !input.nextEnvVars[name]);
    // Call time resolves only the variable's own name, not an alias, and
    // knows no default: both checks read the variables as they are stored.
    const keep = new Set([...keepAsReference].filter((name) => !!input.nextEnvVars[name]));
    for (const name of input.referenceVariables ?? []) keep.add(name);
    const values = Object.fromEntries(Object.entries(next).filter(([name]) => !keep.has(name)));
    if (field.startsWith('authConfig.') && (!stored || stored === template)) {
      for (const name of neverSaved) values[name] = '';
    }
    const isScopeList = field === 'authConfig.scopes';
    if (isScopeList) {
      for (const name of unsavedOptional) values[name] = '';
    }
    const interpolated = interpolateString(template, values);
    // The gap an empty scope variable leaves is closed, as in the sign-in.
    const resolved =
      isScopeList && placeholders(interpolated).length === 0
        ? (resolveScopeList(interpolated, {}) ?? interpolated)
        : interpolated;
    // A secret resolved into the stored value by an older install: the
    // reference form sends the same request, so it replaces it. A value that
    // differs (a base URL pointed elsewhere by hand) is left alone.
    const storedHoldsSecret =
      keep.size > 0 &&
      typeof stored === 'string' &&
      stored !== resolved &&
      stored === interpolateString(template, next);
    const needsRebuild =
      stored === undefined || storedIsBroken || vars.some(changed) || storedHoldsSecret;

    const unresolved = placeholders(resolved).filter((name) => !keep.has(name));
    // Reported even when the field is left alone: someone editing
    // IS24_CLIENT_ID on an old install should learn that the connector reads
    // IS24_CONSUMER_KEY, not see the save succeed and nothing change.
    for (const variable of unresolved) {
      missing.push({ variable, field, kept: stored !== undefined });
    }
    // A field built from a per-user variable is always stored as the
    // template says, never as a value someone resolved into it: whatever is
    // stored there (a key from before the switch, a value "kept because it
    // works") would be sent for every user.
    if (vars.some((name) => perUser.has(name))) return resolved;
    if (!needsRebuild) return stored;
    if (unresolved.length === 0) return resolved;
    // Keep what works. With nothing stored, the placeholder stays, and the
    // call-time check names the variable to set.
    return stored !== undefined ? stored : resolved;
  };

  /** Walk a template object against its stored copy, field by field. */
  const resolveObject = (
    template: Record<string, unknown>,
    stored: Record<string, unknown>,
    path: string,
    onString?: (field: string, template: string) => void,
  ): Record<string, unknown> => {
    // Start from the stored copy: fields the template does not know about
    // (issued tokens, a token added by hand) are kept as they are.
    const out: Record<string, unknown> = { ...stored };
    for (const [key, tmpl] of Object.entries(template)) {
      const field = `${path}.${key}`;
      const current = Object.prototype.hasOwnProperty.call(stored, key)
        ? stored[key]
        : undefined;
      if (typeof tmpl === 'string') {
        onString?.(field, tmpl);
        out[key] = resolveField(tmpl, current, field);
      } else if (tmpl && typeof tmpl === 'object' && !Array.isArray(tmpl)) {
        const nested =
          current && typeof current === 'object' && !Array.isArray(current)
            ? (current as Record<string, unknown>)
            : {};
        out[key] = resolveObject(
          tmpl as Record<string, unknown>,
          nested,
          field,
          onString,
        );
      } else if (current === undefined) {
        out[key] = tmpl;
      }
    }
    return out;
  };

  const result: RebuildResult = { missing, aliasesUsed, authFieldVariables };

  // A connector switched to another auth type in the editor no longer matches
  // the template; its credentials are the editor's business.
  const template = input.adapter.connector;
  if (template.authConfig && input.connectorAuthType === template.authType) {
    const stored = input.storedAuthConfig ?? {};
    const rebuilt = resolveObject(
      template.authConfig,
      stored,
      'authConfig',
      (field, tmpl) => {
        authFieldVariables[field.slice('authConfig.'.length)] = placeholders(tmpl);
      },
    );
    if (JSON.stringify(rebuilt) !== JSON.stringify(stored)) {
      result.authConfig = rebuilt;
    }
  }

  const baseUrl = resolveField(
    template.baseUrl,
    input.storedBaseUrl,
    'baseUrl',
    secretBaseUrlVariables(input.adapter),
  );
  if (typeof baseUrl === 'string' && baseUrl !== input.storedBaseUrl) {
    result.baseUrl = baseUrl;
  }

  if (template.headers) {
    const stored = input.storedHeaders ?? {};
    const rebuilt = resolveObject(template.headers, stored, 'headers') as Record<
      string,
      string
    >;
    if (JSON.stringify(rebuilt) !== JSON.stringify(stored)) {
      result.headers = rebuilt;
    }
  }

  return result;
}

/**
 * The catalog variables that auth fields stand for, with the values the fields
 * now hold.
 *
 * The auth editors (PATCH :id/oauth-config, :id/oauth1-config) write straight
 * into authConfig. On a catalog connector the same variable often feeds other
 * fields too: Etsy sends `x-api-key: {{ETSY_CLIENT_ID}}:{{ETSY_CLIENT_SECRET}}`
 * next to the OAuth client. A secret corrected in the editor reached the
 * client and never the header, so every call kept the old key. Only fields
 * whose template is exactly one variable are mapped; the value must be a
 * literal, not a placeholder.
 */
export function variablesForAuthFields(
  template: Record<string, unknown> | undefined,
  values: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, value] of Object.entries(values)) {
    const tmpl = template?.[field];
    if (typeof tmpl !== 'string' || typeof value !== 'string') continue;
    if (!value || placeholders(value).length > 0) continue;
    const match = /^\{\{([^{}]+)\}\}$/.exec(tmpl.trim());
    if (!match) continue;
    const name = match[1].trim();
    if (!name.startsWith(CALLER_CONTEXT_PREFIX)) out[name] = value;
  }
  return out;
}

/** One sentence per variable, for the editor. */
export function describeMissing(missing: MissingVariable[]): string[] {
  const byVariable = new Map<string, { kept: string[]; unset: string[] }>();
  for (const { variable, field, kept } of missing) {
    const entry = byVariable.get(variable) ?? { kept: [], unset: [] };
    const list = kept ? entry.kept : entry.unset;
    if (!list.includes(field)) list.push(field);
    byVariable.set(variable, entry);
  }
  return [...byVariable.entries()].map(([variable, { kept, unset }]) => {
    const parts: string[] = [];
    if (kept.length) parts.push(`${kept.join(' and ')} kept its stored value`);
    if (unset.length) parts.push(`${unset.join(' and ')} has no value yet`);
    return `${variable} is not set, so ${parts.join('; ')}. Add ${variable} to change it.`;
  });
}
