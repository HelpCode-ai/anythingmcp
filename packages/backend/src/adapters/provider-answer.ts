import { egressAddressNote, ipRefusalHint, looksLikeIpRefusal, namesIpRefusal } from '../connectors/egress';
import { codeHint, providerErrorCode } from '../mcp-server/error-hints';
import type { RefusalReason, VerifyHint } from './catalog';
import { describeHtmlAnswer, looksLikeHtml } from './html-excerpt';

/**
 * What a provider's refusal says and what the user can do about it, shared by
 * the setup check (AdaptersService) and the connection test of a stored
 * connector (ConnectorsService), so both give the same advice for one answer.
 */

/**
 * The HTTP status of a failed call: axios puts it on `response.status`, the
 * MCP SDK on `data.status` (an SdkHttpError whose message is only the body,
 * e.g. `{"error":"invalid_token"}`), and an error explained on top of either
 * keeps the original as its `cause`.
 */
export function errorStatus(err: unknown, depth = 0): number | undefined {
  const e = err as
    | { status?: unknown; response?: { status?: unknown }; data?: { status?: unknown }; cause?: unknown }
    | null
    | undefined;
  if (!e || typeof e !== 'object') return undefined;
  for (const value of [e.status, e.response?.status, e.data?.status]) {
    if (typeof value === 'number' && value >= 100 && value <= 599) return value;
  }
  return depth < 3 && e.cause !== undefined && e.cause !== err ? errorStatus(e.cause, depth + 1) : undefined;
}

/**
 * The raw response body of a failed call, as text (empty when there is none):
 * of an HTTP error, or of a 200 the connector's errorWhen rules read as one.
 */
export function rawResponseText(err: any): string {
  const data = err?.response?.data ?? err?.responseBody;
  if (data === undefined || data === null) return '';
  try {
    return (typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 4000);
  } catch {
    return '';
  }
}

/**
 * `text` without its trailing dots and whitespace: what `/[.\s]+$/` removes,
 * in one pass from the end. The regex retries every run of spaces in the
 * middle of a long message, which is quadratic in its length.
 */
export function trimTrailingDotsAndSpace(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch !== '.' && !/\s/.test(ch)) break;
    end--;
  }
  return text.slice(0, end);
}

/**
 * The error with the start of the provider's answer appended, when the
 * message does not carry it already. A bare "Request failed with status code
 * 500" told one ShipStation user on 10 Oct 2026 nothing; the body holds the
 * provider's own reason and the request id its support asks for.
 */
export function withResponseExcerpt(message: string, err: any, max = 200): string {
  const data = err?.response?.data;
  if (data === undefined || data === null || message.includes('body=')) return message;
  let body: string;
  try {
    body = typeof data === 'string' ? data : JSON.stringify(data);
  } catch {
    return message;
  }
  // A web page instead of API data: its readable words, never its markup.
  if (looksLikeHtml(body)) return `${trimTrailingDotsAndSpace(message)}: ${describeHtmlAnswer(body, max)}`;
  body = body.replace(/\s+/g, ' ').trim();
  if (!body || body === '{}' || body === '""' || message.includes(body)) return message;
  return `${trimTrailingDotsAndSpace(message)}: ${body.length > max ? `${body.slice(0, max)}…` : body}`;
}

export interface FailureAdvice {
  /** What the user can do, or undefined when only the shared classifier has something to say. */
  hint?: string;
  /** The adapter's own hint it came from, with its `suggest` and `field`. */
  own?: Exclude<VerifyHint, string>;
  /** That hint was filed under the provider's error code, not under a status or a kind. */
  byCode: boolean;
  /** The provider's error code, when the answer names one. */
  code?: string;
  /** Set when the credentials are not what the provider refused. */
  reason?: RefusalReason;
}

/**
 * The advice for a failed check call. The adapter knows its own failures
 * better than the shared classifier: an Odoo 404 means "older than 19", not
 * "check the tool path". A provider that answers every refusal with the same
 * status says which one in its body (Shopify's token request: 400 with
 * `app_not_installed`; SHEIN's `openapi00002`), so a hint filed under that
 * code comes first, then the status, then the failure kind.
 */
export function failureAdvice(input: {
  verifyHints?: Record<string, VerifyHint>;
  status?: number;
  kind: string;
  /** The error message and the raw body. */
  text: string;
  ips: string[];
  cloud: boolean;
  usedProxy?: boolean;
}): FailureAdvice {
  const { verifyHints, status, text, ips, cloud } = input;
  const code = providerErrorCode(text, verifyHints);
  const named = codeHint(verifyHints, code);
  const found = named ?? verifyHints?.[String(status)] ?? verifyHints?.[input.kind];
  const own = typeof found === 'string' ? { hint: found } : found;
  if (own) {
    // The adapter says where to register the address, but cannot know it.
    const reason = own.reason ?? (!named && namesIpRefusal(text) ? 'ip_not_allowed' : undefined);
    return {
      own,
      byCode: !!named,
      hint: reason === 'ip_not_allowed' ? `${own.hint} ${egressAddressNote({ ips, cloud })}` : own.hint,
      ...(code ? { code } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  // A server that only accepts approved addresses answers with a page or a
  // refusal that says nothing about the keys: name the address to allow.
  if (looksLikeIpRefusal({ status, text })) {
    return {
      byCode: false,
      hint: ipRefusalHint({ ips, cloud, usedProxy: input.usedProxy }),
      reason: 'ip_not_allowed',
      ...(code ? { code } : {}),
    };
  }
  return { byCode: false, ...(code ? { code } : {}) };
}
