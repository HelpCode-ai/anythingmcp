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

/**
 * `endpointMapping.envAllowlistResponse`: the list tools that name the ids a
 * connector can reach (`ga4_get_account_summaries`, `gsc_list_sites`, …)
 * return only the entries the same connector variable allows, so the model
 * only ever picks from the configured selection (#1963):
 *
 *   { "variable": "GSC_SITE_URLS", "items": "siteEntry", "key": "siteUrl" }
 *
 *  - `items`: dotted path of the array to filter; `[*]` walks every element
 *    of an array on the way (`accountSummaries[*].propertySummaries`).
 *  - `key`: dotted path of the compared value inside each item; absent, the
 *    item itself (`resourceNames: ["customers/1234567890"]`).
 *  - `normalize`: as for `envAllowlist` (`digits` turns
 *    `properties/385356434` into `385356434`).
 *  - `dropEmptyParents`: an element walked with `[*]` whose array ends up
 *    empty is removed too (a GA4 account with no allowed property), so the
 *    names of other clients' accounts don't reach the model either.
 *
 * Empty or unset variable: the response is returned as it is. A response
 * without the `items` path, or with an item that has no `key`, is left as it
 * is and a warning is logged (see applyEnvAllowlistResponse). A list of rules
 * is applied in order.
 * The response is never mutated; only the objects on the filtered path are
 * copied.
 */
export interface ResponseAllowlistRule {
  variable: string;
  items: string;
  key?: string;
  normalize?: AllowlistNormalize;
  dropEmptyParents?: boolean;
}

interface PathStep {
  key: string;
  each: boolean;
}

const STEP = /^([^.[\]]+)(\[\*\])?$/;

/** `a.b[*].c` as steps, or undefined when it is not a usable path. */
export function parseItemsPath(path: unknown): PathStep[] | undefined {
  if (typeof path !== 'string' || !path.trim()) return undefined;
  const steps: PathStep[] = [];
  for (const part of path.trim().split('.')) {
    const match = STEP.exec(part);
    if (!match) return undefined;
    steps.push({ key: match[1], each: match[2] !== undefined });
  }
  // The last step names the array that is filtered, not one that is walked.
  if (steps[steps.length - 1].each) return undefined;
  return steps;
}

/** `a.b` as keys, or undefined when it is not a plain dotted path. */
function parseKeyPath(path: unknown): string[] | undefined {
  if (typeof path !== 'string' || !path.trim()) return undefined;
  const keys = path.trim().split('.');
  return keys.every((k) => k !== '' && !/[[\]]/.test(k)) ? keys : undefined;
}

/** The rule, or undefined when the entry is malformed. */
export function readResponseAllowlistRule(raw: unknown): ResponseAllowlistRule | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { variable, items, key, normalize, dropEmptyParents } = raw as Record<string, unknown>;
  if (typeof variable !== 'string' || !variable.trim()) return undefined;
  if (!parseItemsPath(items)) return undefined;
  if (key !== undefined && !parseKeyPath(key)) return undefined;
  if (dropEmptyParents !== undefined && typeof dropEmptyParents !== 'boolean') return undefined;
  const rule: ResponseAllowlistRule = { variable, items: items as string };
  if (key !== undefined) rule.key = key as string;
  if (normalize !== undefined) {
    if (typeof normalize !== 'string' || !Object.prototype.hasOwnProperty.call(NORMALIZERS, normalize)) return undefined;
    rule.normalize = normalize as AllowlistNormalize;
  }
  if (dropEmptyParents) rule.dropEmptyParents = true;
  return rule;
}

/** The rules of an endpoint mapping: one object or a list of them. */
function responseRules(endpointMapping: unknown): ResponseAllowlistRule[] {
  const raw = (endpointMapping as { envAllowlistResponse?: unknown } | null | undefined)?.envAllowlistResponse;
  if (!raw) return [];
  const entries = Array.isArray(raw) ? raw : [raw];
  return entries.map(readResponseAllowlistRule).filter((r): r is ResponseAllowlistRule => r !== undefined);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

interface Filtered {
  value: unknown;
  /** The filtered array (or every one under it) ended up empty or was missing. */
  empty: boolean;
}

/**
 * The response does not have the shape a rule expects (the API changed): the
 * rule is skipped and the response is left as it is, so the tool keeps
 * working, and a warning names what was missing.
 */
class ResponseShapeMismatch extends Error {}

/**
 * Walks `steps` and filters the array at the end. Outside a `[*]` walk a
 * missing step throws ResponseShapeMismatch. Inside one, an element without
 * the rest of the path counts as an empty list (a GA4 account with no
 * properties has no propertySummaries at all).
 */
function filterAt(
  node: unknown,
  steps: PathStep[],
  keep: (item: unknown) => boolean,
  dropEmpty: boolean,
  insideWalk: boolean,
): Filtered {
  const missing = (what: string): Filtered => {
    if (insideWalk) return { value: node, empty: true };
    throw new ResponseShapeMismatch(what);
  };
  if (steps.length === 0) {
    if (!Array.isArray(node)) return missing('the items path is not a list');
    const kept = node.filter(keep);
    return { value: kept, empty: kept.length === 0 };
  }
  const [step, ...rest] = steps;
  if (!isPlainObject(node) || !Object.prototype.hasOwnProperty.call(node, step.key)) {
    return missing(`"${step.key}" is missing`);
  }
  const child = node[step.key];

  if (!step.each) {
    const inner = filterAt(child, rest, keep, dropEmpty, insideWalk);
    if (inner.value === child) return { value: node, empty: inner.empty };
    return { value: { ...node, [step.key]: inner.value }, empty: inner.empty };
  }

  if (!Array.isArray(child)) return missing(`"${step.key}" is not a list`);
  const walked: unknown[] = [];
  for (const element of child) {
    const inner = filterAt(element, rest, keep, dropEmpty, true);
    if (dropEmpty && inner.empty) continue;
    walked.push(inner.value);
  }
  return { value: { ...node, [step.key]: walked }, empty: walked.length === 0 };
}

function valueAt(item: unknown, keys: string[] | undefined): unknown {
  let current = item;
  for (const key of keys ?? []) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * `body` with every list an `envAllowlistResponse` rule names cut to the
 * entries its variable allows. Returns `body` itself when nothing applies.
 *
 * When the response lacks the rule's `items` path, or an item lacks its `key`
 * (or it is not a string or number), that rule leaves the response as it is
 * and `warn` is called, so an API change does not break the tool.
 */
export function applyEnvAllowlistResponse(
  endpointMapping: unknown,
  body: unknown,
  envVars: Record<string, unknown> | null | undefined,
  warn?: (message: string) => void,
): unknown {
  let result = body;
  for (const rule of responseRules(endpointMapping)) {
    const setting =
      envVars && Object.prototype.hasOwnProperty.call(envVars, rule.variable) ? envVars[rule.variable] : undefined;
    const allowed = allowedValues(setting, rule.normalize);
    if (allowed.length === 0) continue;
    const keys = rule.key === undefined ? undefined : parseKeyPath(rule.key);
    const keep = (item: unknown) => {
      const value = valueAt(item, keys);
      if (typeof value !== 'string' && typeof value !== 'number') {
        throw new ResponseShapeMismatch(
          rule.key === undefined ? 'an item is not a string or number' : `an item has no "${rule.key}"`,
        );
      }
      return allowed.includes(normalise(String(value), rule.normalize));
    };
    try {
      result = filterAt(result, parseItemsPath(rule.items)!, keep, rule.dropEmptyParents === true, false).value;
    } catch (e) {
      if (!(e instanceof ResponseShapeMismatch)) throw e;
      warn?.(
        `envAllowlistResponse (${rule.variable}) not applied: ${e.message} in "${rule.items}"; the response was left unfiltered`,
      );
    }
  }
  return result;
}
