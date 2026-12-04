/**
 * Limit a tool parameter to the values a connector variable lists, as a
 * tool's `endpointMapping.envAllowlist` asks:
 * `{ "property_id": "GA4_PROPERTY_IDS" }`, or with a normalisation,
 * `{ "property_id": { "variable": "GA4_PROPERTY_IDS", "normalize": "digits" } }`.
 * `"fill": false` keeps a single allowed value from becoming the default, for
 * a write that must always name its target (a Search Console sitemap submit
 * never goes to a site just because it is the only one configured).
 *
 * WHY. One Google login often reaches many GA4 properties (an agency with
 * many clients). A sentence in the instructions ("always use property X") is
 * only a request to the model; this check holds whatever the model does,
 * because it runs before any request is sent (#1963).
 *
 * The variable holds a comma-separated list:
 *  - empty or not set: nothing changes, every value is accepted;
 *  - one value: it is the default when the call leaves the parameter out,
 *    and any other value is refused;
 *  - several values: the call must pass one of them.
 *
 * A parameter named here is an id the request needs, so when it is left out
 * and the list holds no single default, the call is refused with a clear
 * error instead of going out with an empty id. Values are compared whole,
 * after trimming and the rule's normalisation (`digits` keeps only the
 * digits, so `properties/385356434` and `385-356-434` match `385356434`), and
 * the normalised value is what is sent. The mapping is the catalog's, never
 * the caller's, and only the named variable is read.
 */

/** How a value is normalised before it is compared and sent. */
export type AllowlistNormalize = 'digits';

const NORMALIZERS: Record<AllowlistNormalize, (value: string) => string> = {
  digits: (value) => value.replace(/\D/g, ''),
};

interface AllowlistRule {
  variable: string;
  normalize?: AllowlistNormalize;
  /** false: a left-out value is never filled from a single allowed value. */
  fill?: false;
}

/** Raised before any request is sent; `code` reaches the client with the message. */
export class EnvAllowlistError extends Error {
  readonly code: 'ARGUMENT_NOT_ALLOWED' | 'MISSING_ARGUMENT';
  readonly param: string;
  constructor(code: 'ARGUMENT_NOT_ALLOWED' | 'MISSING_ARGUMENT', param: string, message: string) {
    super(message);
    this.name = 'EnvAllowlistError';
    this.code = code;
    this.param = param;
  }
}

/** The rule for one parameter, or undefined when the entry is malformed. */
export function readAllowlistRule(raw: unknown): AllowlistRule | undefined {
  if (typeof raw === 'string') return raw.trim() ? { variable: raw } : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { variable, normalize, fill } = raw as { variable?: unknown; normalize?: unknown; fill?: unknown };
  if (typeof variable !== 'string' || !variable.trim()) return undefined;
  if (fill !== undefined && fill !== true && fill !== false) return undefined;
  const rule: AllowlistRule = { variable };
  if (normalize !== undefined) {
    if (typeof normalize !== 'string' || !Object.prototype.hasOwnProperty.call(NORMALIZERS, normalize)) return undefined;
    rule.normalize = normalize as AllowlistNormalize;
  }
  if (fill === false) rule.fill = false;
  return rule;
}

function normalise(value: string, how: AllowlistNormalize | undefined): string {
  const trimmed = value.trim();
  return how ? NORMALIZERS[how](trimmed) : trimmed;
}

/** The allowed values a variable holds: split on commas, normalised, no empties or repeats. */
export function allowedValues(raw: unknown, how?: AllowlistNormalize): string[] {
  if (typeof raw !== 'string') return [];
  const values = raw.split(',').map((v) => normalise(v, how)).filter((v) => v !== '');
  return [...new Set(values)];
}

const isLeftOut = (value: unknown) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/**
 * `params` with each allowlisted parameter filled or normalised; throws
 * EnvAllowlistError for a value outside the list, or for a left-out value
 * that the list cannot fill. Does not mutate `params`.
 */
export function applyEnvAllowlist(
  endpointMapping: unknown,
  params: Record<string, unknown>,
  envVars: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const rules = (endpointMapping as { envAllowlist?: unknown } | null | undefined)?.envAllowlist;
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return params;

  const result = { ...params };
  for (const [param, raw] of Object.entries(rules as Record<string, unknown>)) {
    const rule = readAllowlistRule(raw);
    if (!rule) continue;
    const setting =
      envVars && Object.prototype.hasOwnProperty.call(envVars, rule.variable) ? envVars[rule.variable] : undefined;
    const allowed = allowedValues(setting, rule.normalize);
    const given = result[param];

    if (isLeftOut(given)) {
      if (allowed.length === 1 && rule.fill !== false) {
        result[param] = allowed[0];
        continue;
      }
      throw new EnvAllowlistError(
        'MISSING_ARGUMENT',
        param,
        allowed.length === 0 || rule.fill === false
          ? `"${param}" is required: pass it in the call (or set one default in the connector setting ${rule.variable}). No request was sent.`
          : `"${param}" is required: this connector is limited to ${allowed.join(', ')} (connector setting ${rule.variable}). Pass one of them. No request was sent.`,
      );
    }

    if (allowed.length === 0) continue;
    const value = typeof given === 'string' || typeof given === 'number' ? normalise(String(given), rule.normalize) : '';
    if (!allowed.includes(value)) {
      throw new EnvAllowlistError(
        'ARGUMENT_NOT_ALLOWED',
        param,
        `"${param}" ${JSON.stringify(given)} is not allowed on this connector. Allowed: ${allowed.join(', ')} (connector setting ${rule.variable}). No request was sent.`,
      );
    }
    result[param] = value;
  }
  return result;
}
