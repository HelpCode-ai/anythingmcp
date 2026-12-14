import { getAdapter } from '../adapters/catalog';
import { bodyMatchesRule } from './engines/response-error.util';

/**
 * Error answers of the test path that still prove the credentials work.
 *
 * "Test connection" of a REST connector sends one GET to the connector's
 * healthcheckPath and reads 401 and 403 as refused credentials. Some APIs
 * check the credentials first and then refuse the test path itself to
 * accounts without one extra permission. Odoo 19 is the case this was built
 * for: its only GET route with bearer authentication is the technical
 * documentation (`/doc-bearer/<model>.json`), which a valid API key of a user
 * outside the "Technical Documentation" group gets as HTTP 403
 * `{"name": "odoo.exceptions.AccessError", ...}`, while a wrong or expired
 * key gets HTTP 401. Read as refused credentials, that 403 kept every Odoo
 * user who is not an administrator from saving a key of their own.
 *
 * An adapter lists such answers in `connector.config.healthcheckOkWhen`. A
 * rule matches on the HTTP status and one field of the JSON body, never on
 * the status alone, so an API's ordinary 403 for a bad key cannot pass.
 */
export interface HealthcheckOkWhenRule {
  /** The HTTP status of the answer (400-599). */
  status: number;
  /** Dotted path into the parsed body, as in `errorWhen`. */
  path: string;
  /** The value at `path` equals this one (scalars compare as text). */
  equals?: string | number | boolean | null;
  /** The value at `path` is one of these. */
  in?: Array<string | number | boolean | null>;
  /** The value at `path`, as text, matches this case-insensitive regex. */
  matches?: string;
  /** One sentence for the test result, saying what the answer means. */
  note?: string;
}

const KNOWN_FIELDS = new Set(['status', 'path', 'equals', 'in', 'matches', 'note']);

/**
 * The `healthcheckOkWhen` rules that apply to a connector. The connector's
 * own `config.healthcheckOkWhen` wins, an empty list included. A catalog
 * connector without one follows its adapter, like `errorWhen`: the rules
 * describe the vendor's API, and connectors installed before the adapter
 * gained them get them too.
 */
export function connectorHealthcheckOkWhen(config: unknown): unknown {
  if (!config || typeof config !== 'object') return undefined;
  const cfg = config as { healthcheckOkWhen?: unknown; adapterSlug?: unknown };
  if (cfg.healthcheckOkWhen !== undefined) return cfg.healthcheckOkWhen;
  if (typeof cfg.adapterSlug !== 'string' || !cfg.adapterSlug) return undefined;
  const catalogConfig = getAdapter(cfg.adapterSlug)?.connector.config as
    | { healthcheckOkWhen?: unknown }
    | undefined;
  return catalogConfig?.healthcheckOkWhen;
}

/** The usable rules of a `healthcheckOkWhen` value, as a list. */
export function healthcheckOkWhenRules(value: unknown): HealthcheckOkWhenRule[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter(
    (r): r is HealthcheckOkWhenRule =>
      !!r &&
      typeof r === 'object' &&
      !Array.isArray(r) &&
      isErrorStatus((r as HealthcheckOkWhenRule).status) &&
      typeof (r as HealthcheckOkWhenRule).path === 'string' &&
      !!(r as HealthcheckOkWhenRule).path,
  );
}

/**
 * Problems with a rule list, for the adapter validator and the catalog spec.
 * Empty when the rules are usable.
 */
export function describeHealthcheckOkWhenProblems(value: unknown): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const problems: string[] = [];
  list.forEach((rule, i) => {
    const at = Array.isArray(value) ? `healthcheckOkWhen[${i}]` : 'healthcheckOkWhen';
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      problems.push(`${at} must be an object`);
      return;
    }
    const r = rule as Record<string, unknown>;
    if (!isErrorStatus(r.status)) problems.push(`${at}.status must be an HTTP error status (400-599)`);
    if (typeof r.path !== 'string' || !r.path) problems.push(`${at}.path must be a non-empty string`);
    if (r.in !== undefined && !Array.isArray(r.in)) problems.push(`${at}.in must be an array`);
    if (r.matches !== undefined) {
      try {
        new RegExp(String(r.matches), 'i');
      } catch {
        problems.push(`${at}.matches is not a valid regular expression`);
      }
    }
    if (r.note !== undefined && (typeof r.note !== 'string' || !r.note.trim())) {
      problems.push(`${at}.note must be a non-empty string`);
    }
    for (const key of Object.keys(r)) {
      if (!KNOWN_FIELDS.has(key)) problems.push(`${at}.${key} is not a known field`);
    }
  });
  return problems;
}

/**
 * The rule that a failed test request satisfies, or null. `error` is what
 * the REST engine threw: an HTTP error carries `response.status` and
 * `response.data` (parsed JSON, or its text).
 */
export function acceptedTestAnswer(error: unknown, rules: unknown): HealthcheckOkWhenRule | null {
  const list = healthcheckOkWhenRules(rules);
  if (list.length === 0) return null;
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null | undefined)?.response;
  const status = response?.status;
  if (typeof status !== 'number') return null;
  let body = response?.data;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  return list.find((rule) => rule.status === status && bodyMatchesRule(body, rule)) ?? null;
}

function isErrorStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599;
}
