import { STATUS_CODES } from 'node:http';
import { isContentFreeAddress } from '../common/content-free-hosts.util';
import { interpolateString } from '../common/env-interpolation.util';

/**
 * Which calls are recorded without their content, and what is recorded then.
 *
 * A call to eBay leaves a row with the tool, the time, the status, the
 * duration, the HTTP status and eBay's error number or code, so usage counts,
 * limits, error rates and alerts work as for any other call. Its arguments,
 * the response, the error text and the user's request are not written
 * anywhere: not to the call log, the code run log, the response cache or the
 * knowledge graph.
 *
 * The rule is code, not a connector setting, and it is applied when a call is
 * made: it holds for connectors installed before it existed, and nobody can
 * turn it off for one connector.
 */

/** Catalog adapters it applies to, wherever their base URL points. */
const CONTENT_FREE_ADAPTERS = new Set(['ebay-sell', 'ebay-browse']);

/** What the input column holds instead of the arguments (the column is NOT NULL). */
export const CONTENT_NOT_STORED_MARKER = '_amcp_not_stored';

export function contentNotStoredInput(): Record<string, unknown> {
  return { [CONTENT_NOT_STORED_MARKER]: true };
}

export function isContentNotStored(input: unknown): boolean {
  return !!input && typeof input === 'object' && !Array.isArray(input) && CONTENT_NOT_STORED_MARKER in input;
}

/** The part of a connector that says where its calls go. */
export interface ConnectorTarget {
  baseUrl?: string | null;
  config?: unknown;
  envVars?: unknown;
}

/** Whether the calls of a whole connector are recorded without content. */
export function connectorKeepsNoContent(connector: ConnectorTarget | null | undefined): boolean {
  if (!connector) return false;
  const slug = (connector.config as { adapterSlug?: unknown } | null | undefined)?.adapterSlug;
  if (typeof slug === 'string' && CONTENT_FREE_ADAPTERS.has(slug)) return true;
  return isContentFreeAddress(resolved(connector.baseUrl, connector.envVars));
}

/**
 * The same for one tool: also when only this tool leaves the connector's base
 * URL for an absolute address on eBay. `params` fills a `{param}` in the host.
 */
export function toolKeepsNoContent(
  tool: { connectorConfig?: ConnectorTarget | null; endpointMapping?: unknown },
  params?: Record<string, unknown>,
): boolean {
  if (connectorKeepsNoContent(tool.connectorConfig)) return true;
  const path = (tool.endpointMapping as { path?: unknown } | null | undefined)?.path;
  if (typeof path !== 'string') return false;
  const template = resolved(path, tool.connectorConfig?.envVars);
  if (!template || !/^\s*https?:\/\//i.test(template)) return false;
  const address = template.replace(/\{([^{}]+)\}/g, (match, name: string) => {
    const value = params?.[name];
    return value === undefined || value === null ? match : String(value);
  });
  return isContentFreeAddress(address);
}

function resolved(template: string | null | undefined, envVars: unknown): string | undefined {
  if (typeof template !== 'string') return undefined;
  return interpolateString(template, (envVars ?? {}) as Record<string, string>);
}

/** Our own refusals and limits, in words that quote nothing from the call. */
const OWN_ERRORS: Record<string, string> = {
  ArgumentPatternError: 'An argument was refused before the request was sent',
  EnvAllowlistError: 'An argument was refused before the request was sent',
  MissingDefaultArgumentError: 'A required argument was missing, no request was sent',
  PathParameterError: 'An argument was refused before the request was sent',
  ResponseTooLargeError: 'The response is over the size limit',
  SsrfBlockedError: 'The address is not allowed, no request was sent',
  UserCredentialError: 'This user has no sign-in for the connector, no request was sent',
};
const NOT_AUTHORIZED = /^OAuth2: this connector has not been authorized yet/;
const OAUTH_ERROR =
  /\b(invalid_grant|invalid_scope|invalid_client|invalid_request|invalid_token|unauthorized_client|unsupported_grant_type|insufficient_scope|access_denied)\b/;
/** Node, axios and undici codes: ECONNREFUSED, ERR_BAD_RESPONSE, UND_ERR_SOCKET. */
const NETWORK_CODE = /^(E[A-Z]{3,20}|(ERR|UND_ERR|CERT)_[A-Z_]{3,40})$/;
/** `"errorId": 25002`, `"errorId": ["11002"]`, `<ErrorCode>21916711</ErrorCode>`. */
const EBAY_ERROR_NUMBER = /(?:"errorId"\s*:\s*(?:\[\s*)?"?|<(?:ErrorCode|errorId)>\s*)(\d{1,9})(?!\d)/g;
/**
 * What the Listing API (GraphQL) answers instead, with HTTP 200:
 * `"extensions": { "code": 1003 }` and `"violationCode": "LSTNG_SKU_IN_USE"`.
 * Only eBay's own LSTNG_ identifiers, because a free text could be anything.
 */
const EBAY_GRAPHQL_CODE = /"extensions"\s*:\s*\{[^{}]{0,500}?"code"\s*:\s*"?(\d{1,9})(?!\d)|"(?:error|violation)Code"\s*:\s*"(LSTNG_[A-Z_]{1,80})"/g;
const MAX_ERROR_NUMBERS = 5;
const MAX_SCANNED_CHARS = 256 * 1024;

/**
 * The error stored for a call recorded without content: the HTTP status,
 * eBay's error numbers and codes, and known OAuth errors. Nothing else is
 * taken from the error, because messages and bodies quote the request and the
 * response.
 *
 * `detail` is what DynamicMcpTools.extractErrorDetail returned, or for a code
 * run the message of the program's error.
 */
export function errorWithoutContent(detail: Record<string, unknown>, cause?: unknown): string {
  const facts: string[] = [];
  const status = Number(detail.status);
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    facts.push(`${status} ${STATUS_CODES[status] ?? ''}`.trim());
  }

  const message = typeof detail.error === 'string' ? detail.error : '';
  const text = `${message}\n${asText(detail.responseBody)}`.slice(0, MAX_SCANNED_CHARS);
  const found = [...text.matchAll(EBAY_ERROR_NUMBER), ...text.matchAll(EBAY_GRAPHQL_CODE)];
  const numbers = [...new Set(found.map((m) => m[1] ?? m[2]))].slice(0, MAX_ERROR_NUMBERS);
  if (numbers.length > 0) facts.push(`eBay error ${numbers.join(', ')}`);

  const oauth = OAUTH_ERROR.exec(text)?.[1];
  if (oauth) facts.push(oauth);
  if (typeof detail.code === 'string' && NETWORK_CODE.test(detail.code)) facts.push(detail.code);

  const own = OWN_ERRORS[(cause as { constructor?: { name?: string } } | undefined)?.constructor?.name ?? ''];
  if (own) facts.push(own);
  else if (NOT_AUTHORIZED.test(message)) facts.push('The connector has not been authorized yet, no request was sent');

  return `${facts.length > 0 ? facts.join(': ') : 'The call failed'}. Details are not stored for this connector.`;
}

function asText(body: unknown): string {
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  try {
    return JSON.stringify(body) ?? '';
  } catch {
    return '';
  }
}
