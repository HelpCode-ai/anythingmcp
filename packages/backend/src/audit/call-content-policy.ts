import { STATUS_CODES } from 'node:http';
import { isContentFreeAddress } from '../common/content-free-hosts.util';
import { USAGE_ANALYTICS_BASE_URL } from '../usage-analytics/usage-analytics-builtins';
import { interpolateString } from '../common/env-interpolation.util';
import { ebayErrorMeaning } from './ebay-error-meanings';

/**
 * Which calls are recorded without their content, and what is recorded then.
 *
 * A call to eBay leaves a row with the tool, the time, the status, the
 * duration, the HTTP status and eBay's error number or code with our own
 * explanation of it (ebay-error-meanings.ts), so usage counts, limits, error
 * rates and alerts work as for any other call. Its arguments,
 * the response, the error text and the user's request are not written
 * anywhere: not to the call log, the code run log, the response cache or the
 * knowledge graph.
 *
 * The same holds for the built-in Usage Analytics connector (#2249): its
 * answers name people, and the call log is open to more members than its tools.
 *
 * The rule is applied when a call is made, including to existing connectors.
 * The built-in rules are mandatory; deployments can add hosts with
 * CONTENT_FREE_HOSTS. A connector setting cannot turn the rule off.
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
  // No other connector can have this address: nothing can be sent to it.
  if (connector.baseUrl === USAGE_ANALYTICS_BASE_URL) return true;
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
  UsageAnalyticsError: 'The caller or the tool was refused',
  UsageAnalyticsInputError: 'An argument was refused',
  UsageAnalyticsUnavailableError: 'The report could not be computed',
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
/**
 * Which eBay API refused (`"domain"`) and whose mistake eBay says it is
 * (`"category"`). Both are taken from these lists only.
 */
const EBAY_DOMAIN =
  /"domain"\s*:\s*"(ACCESS|OAuth|API_(?:ACCOUNT|ANALYTICS|BROWSE|CATALOG|COMPLIANCE|FINANCES|FULFILLMENT|IDENTITY|INVENTORY|LOGISTICS|MARKETING|METADATA|NEGOTIATION|RECOMMENDATION|TAXONOMY))"/g;
const EBAY_CATEGORY = /"category"\s*:\s*"(REQUEST|APPLICATION|BUSINESS)"/g;
/**
 * The standard codes and classifications GraphQL servers give instead of a
 * number, for a query, a variable or a scope they refuse. Without them such an
 * answer of the Listing API was stored as a bare "400 Bad Request".
 */
const GRAPHQL_STANDARD_CODE =
  /"(?:code|classification|errorType)"\s*:\s*"(GRAPHQL_PARSE_FAILED|GRAPHQL_VALIDATION_FAILED|GRAPHQL_UNKNOWN_OPERATION_NAME|OPERATION_RESOLUTION_FAILURE|PERSISTED_QUERY_NOT_FOUND|PERSISTED_QUERY_NOT_SUPPORTED|VALIDATION_INVALID_TYPE_VARIABLE|PARSING_ERROR|BAD_USER_INPUT|BAD_REQUEST|UNAUTHENTICATED|UNAUTHORIZED|UNAUTHORIZED_FIELD_OR_TYPE|AUTH_ERROR|PERMISSION_DENIED|FORBIDDEN|NOT_FOUND|FAILED_PRECONDITION|UNAVAILABLE|INTERNAL|INTERNAL_ERROR|INTERNAL_SERVER_ERROR|DOWNSTREAM_SERVICE_ERROR|SUBREQUEST_HTTP_ERROR|InvalidSyntax|ValidationError|NullValueInNonNullableField|DataFetchingException|OperationNotSupported|ExecutionAborted)"/g;
const MAX_ERROR_NUMBERS = 5;
const MAX_SCANNED_CHARS = 256 * 1024;

/**
 * The error stored for a call recorded without content: the HTTP status,
 * eBay's error numbers and codes with our explanation, the API and category
 * eBay names, and known OAuth and GraphQL codes. Nothing else is taken from the
 * error, because messages and bodies quote the request and the response.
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
  const domains = firstGroups(text, EBAY_DOMAIN);
  if (numbers.length > 0) {
    const explained = numbers.map((number) => {
      const meaning = ebayErrorMeaning(number, domains);
      return meaning ? `${number} (${meaning})` : number;
    });
    facts.push(`eBay error ${explained.join(', ')}`);
  }
  const source = [...domains, ...firstGroups(text, EBAY_CATEGORY)];
  if (source.length > 0) facts.push(`eBay names ${source.join(', ')}`);
  const graphql = firstGroups(text, GRAPHQL_STANDARD_CODE);
  if (graphql.length > 0) facts.push(`GraphQL ${graphql.join(', ')}`);

  const oauth = OAUTH_ERROR.exec(text)?.[1];
  if (oauth) facts.push(oauth);
  if (typeof detail.code === 'string' && NETWORK_CODE.test(detail.code)) facts.push(detail.code);

  const own = OWN_ERRORS[(cause as { constructor?: { name?: string } } | undefined)?.constructor?.name ?? ''];
  if (own) facts.push(own);
  else if (NOT_AUTHORIZED.test(message)) facts.push('The connector has not been authorized yet, no request was sent');

  return `${facts.length > 0 ? facts.join(': ') : 'The call failed'}. Details are not stored for this connector.`;
}

/** The distinct first groups of a closed-list pattern, a few at most. */
function firstGroups(text: string, pattern: RegExp): string[] {
  return [...new Set([...text.matchAll(pattern)].map((m) => m[1]))].slice(0, MAX_ERROR_NUMBERS);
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
