import { isContentFreeAddress, isContentFreeHost } from './common/content-free-hosts.util';
import { maskUrlUserinfo } from './common/log-safe-url.util';
import { redactSecretLiterals } from './common/secret-literals.util';

const REDACTED = 'REDACTED';
const URL_ATTRIBUTES = new Set([
  'url.full', 'url.path', 'url.original', 'http.url', 'http.target', 'http.request.uri',
]);
// Free text that can quote a request URL: an upstream or validation error
// often repeats the address it failed on.
const TEXT_ATTRIBUTES = new Set(['exception.message', 'exception.stacktrace']);
// Attributes that name the host of the request, and those that hold its path
// or query without it.
const HOST_ATTRIBUTES = ['server.address', 'net.peer.name', 'http.host', 'url.full', 'http.url'];
const PATH_ATTRIBUTES = new Set(['url.path', 'url.query', 'url.original', 'http.target', 'http.route', 'http.request.uri']);
// A value that is one absolute URL, under whatever attribute name.
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]{0,30}:\/\/\S+$/i;
/** Free text is cut here: the secret-literal scan reads no further. */
const MAX_TEXT_LENGTH = 8192;

function looksLikeToken(segment: string): boolean {
  return /^(?:bot)?\d+:[A-Za-z0-9_-]+/i.test(segment) || (
    /^[A-Za-z0-9_-]{24,}$/.test(segment) && /[A-Za-z]/.test(segment) && /\d/.test(segment)
  );
}

function redactSegment(segment: string): string {
  if (/%(?![\da-f]{2})/i.test(segment)) return REDACTED;
  let decoded = segment;
  try {
    // Inspect encoded tokens too, including encoded ':' and '/' characters.
    // Bound repeated decoding; an undecidable segment is safer to omit.
    for (let depth = 0; depth < 3 && /%[\da-f]{2}/i.test(decoded); depth++) {
      decoded = decodeURIComponent(decoded);
    }
    if (/%[\da-f]{2}/i.test(decoded)) return REDACTED;
  } catch {
    return REDACTED;
  }
  // Also the parts of a matrix parameter (`;jsessionid=…`) or a list.
  return decoded.split(/[\\/;=,&!$@]/).some(looksLikeToken) ? REDACTED : segment;
}

function redactPath(path: string): string {
  // The shapes the length rule misses: a JWT or a vendor key with dots.
  return redactSecretLiterals(path.split('/').map(redactSegment).join('/'), [], { marker: REDACTED });
}

/**
 * A parameter name is kept unless it looks like a value itself. A name
 * without `=` may be the whole credential (`/hook?<token>`), so it is kept
 * only when it reads like a word.
 */
function redactQueryName(name: string, hasValue: boolean): string {
  if (name.length > 64 || looksLikeToken(name)) return REDACTED;
  if (redactSecretLiterals(name, [], { marker: REDACTED }) !== name) return REDACTED;
  if (!hasValue && !/^[A-Za-z][A-Za-z_.-]{0,31}$/.test(name)) return REDACTED;
  return name;
}

/** Preserve parameter names and order, including duplicates and empty values. */
export function redactTraceQuery(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const query = value.replace(/^\?/, '').split('#', 1)[0];
  const safe = new URLSearchParams();
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const equals = pair.indexOf('=');
    // URLSearchParams decodes the name exactly as it would in the whole query.
    const [name] = [...new URLSearchParams(`${equals < 0 ? pair : pair.slice(0, equals)}=`).keys()];
    safe.append(redactQueryName(name ?? '', equals >= 0), REDACTED);
  }
  return safe.toString();
}

/** Sanitize absolute URLs and HTTP request targets without changing requests. */
export function redactTraceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const withoutFragment = value.split('#', 1)[0];
  if ((withoutFragment.startsWith('/') && !withoutFragment.startsWith('//')) ||
      withoutFragment === '*' || withoutFragment.startsWith('*?')) {
    const question = withoutFragment.indexOf('?');
    const path = redactPath(question < 0 ? withoutFragment : withoutFragment.slice(0, question));
    const query = question < 0 ? '' : redactTraceQuery(withoutFragment.slice(question + 1));
    return query ? `${path}?${query}` : path;
  }
  try {
    const relativeAuthority = withoutFragment.startsWith('//');
    // A neutral scheme preserves an explicitly supplied port on //host URLs.
    const relativeScheme = 'trace-redaction:';
    const url = new URL(relativeAuthority ? `${relativeScheme}${withoutFragment}` : withoutFragment);
    if (!url.host) return undefined;
    // Recorded without content (eBay): the path names orders, items and SKUs.
    if (isContentFreeHost(url.hostname)) return relativeAuthority ? `//${url.host}` : `${url.protocol}//${url.host}`;
    url.username = '';
    url.password = '';
    url.pathname = redactPath(url.pathname);
    url.search = redactTraceQuery(url.search) || '';
    url.hash = '';
    const safe = relativeAuthority ? url.toString().slice(relativeScheme.length) : url.toString();
    // With the host in view: webhook URLs whose path is the credential.
    return redactSecretLiterals(safe, [], { marker: REDACTED });
  } catch {
    // Never fall back to exporting the original, potentially secret value.
    return undefined;
  }
}

/**
 * Free text that may quote a URL (an exception message, a stack trace, a
 * status message, a span name): query values, user-info and secret-shaped
 * literals are replaced, the rest of the text is kept.
 */
export function redactTraceText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.length > MAX_TEXT_LENGTH ? value.slice(0, MAX_TEXT_LENGTH) : value;
  // Each absolute URL in the text, by the same rules as a URL attribute. One
  // the parser refuses (or `file:` paths in a stack trace) stays as text for
  // the passes below.
  const withoutUrls = text.replace(
    /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>`)\]}]{1,2048}/gi,
    url => redactTraceUrl(url) ?? url,
  );
  const withoutUserinfo = maskUrlUserinfo(withoutUrls).replace(/\*\*\*@/g, `${REDACTED}@`);
  // `?name=value` and `&name=value`, wherever they stand. Bounded runs of one
  // character class each, so the scan stays linear on any input.
  const withoutQueryValues = withoutUserinfo.replace(
    /([?&;][^\s=&#?;"'<>]{1,64})=[^\s&#;"'<>)\]}]{0,2048}/g,
    `$1=${REDACTED}`,
  );
  return redactSecretLiterals(withoutQueryValues, [], { marker: REDACTED });
}

/** Pure attribute transformation; independent of instrumentation and the SDK. */
export function redactTraceAttributes<T>(attributes: Record<string, T>): Record<string, T | string> {
  const redacted: Record<string, T | string> = { ...attributes };
  const contentFree = HOST_ATTRIBUTES.some((key) => isContentFreeAddress(attributes[key]));
  for (const [key, value] of Object.entries(attributes)) {
    let safe: string | undefined;
    if (contentFree && PATH_ATTRIBUTES.has(key) && !isContentFreeAddress(value)) {
      safe = undefined;
    } else if (key === 'url.query') {
      safe = redactTraceQuery(value);
    } else if (key === 'url.fragment') {
      safe = undefined;
    } else if (URL_ATTRIBUTES.has(key) || (key === 'http.route' && hasRouteQuery(value))) {
      safe = redactTraceUrl(value);
    } else if (TEXT_ATTRIBUTES.has(key)) {
      safe = redactTraceText(value);
    } else if (typeof value === 'string' && ABSOLUTE_URL.test(value)) {
      // A URL under a name this module does not know (`db.connection_string`,
      // a later semantic convention). Not a URL after all: treat it as text.
      safe = redactTraceUrl(value) ?? redactTraceText(value);
    } else {
      continue;
    }
    if (safe === undefined) delete redacted[key];
    else redacted[key] = safe;
  }
  return redacted;
}

function hasRouteQuery(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const head = value.split('#', 1)[0];
  const question = head.indexOf('?');
  // Optional route parameters (:id? and :id?/edit) are templates. A value
  // assignment distinguishes the raw query whose values need redaction.
  return question >= 0 && head.indexOf('=', question + 1) >= 0;
}
