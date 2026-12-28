/**
 * What the frontend lets through to Sentry. Shared by the browser, server and
 * edge runtimes.
 *
 * Every URL loses its query string and fragment: this app carries invitation,
 * e-mail verification and password-reset tokens in the query, OAuth codes on
 * /authorize and /callback, and licence keys in the fragment of
 * /settings/license/activate. The page path is enough to find a bug.
 * Request bodies, cookies and every header but user-agent are dropped; so is
 * the user. Console breadcrumbs are dropped too, a log line can quote anything.
 */
import type { Breadcrumb, Event, EventHint, init } from '@sentry/nextjs';

type SentryOptions = NonNullable<Parameters<typeof init>[0]>;

/**
 * SDK v11 collects request bodies, cookies, headers, query strings, the
 * user, MCP and GenAI content unless told not to. Every runtime turns all of
 * it off; the scrubbers below remain the allowlist.
 */
export const DATA_COLLECTION: NonNullable<SentryOptions['dataCollection']> = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: { allow: ['user-agent'] }, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};

const KEPT_HEADERS = new Set(['user-agent']);

/** Removes every `?query` and `#fragment`, in a URL or in free text. */
export function cutQueries(text: string): string {
  return text.replace(/[?#][^\s]*/g, '');
}

const URL_KEYS = ['url', 'from', 'to', 'http.url', 'url.full', 'http.target'];
const QUERY_KEYS = ['http.query', 'url.query', 'http.fragment', 'url.fragment'];

function scrubUrlData(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  for (const k of URL_KEYS) {
    if (typeof data[k] === 'string') data[k] = cutQueries(data[k] as string);
  }
  for (const k of QUERY_KEYS) delete data[k];
}

export function scrubEvent<T extends Event>(event: T): T {
  const req = event.request;
  if (req) {
    delete req.data;
    delete req.cookies;
    delete req.query_string;
    delete req.env;
    if (typeof req.url === 'string') req.url = cutQueries(req.url);
    if (req.headers) {
      const kept: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (KEPT_HEADERS.has(k.toLowerCase())) kept[k] = v;
      }
      req.headers = kept;
    }
  }
  delete event.user;

  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.filter((b) => b.category !== 'console');
    for (const b of event.breadcrumbs) scrubUrlData(b.data);
  }
  for (const span of event.spans ?? []) {
    scrubUrlData(span.data as Record<string, unknown> | undefined);
    if (typeof span.description === 'string') span.description = cutQueries(span.description);
  }
  scrubUrlData(event.contexts?.trace?.data as Record<string, unknown> | undefined);
  if (typeof event.transaction === 'string') event.transaction = cutQueries(event.transaction);
  if (event.tags?.url && typeof event.tags.url === 'string') event.tags.url = cutQueries(event.tags.url);

  // Stack frames of browser errors carry the page URL for inline scripts.
  for (const ex of event.exception?.values ?? []) {
    for (const f of ex.stacktrace?.frames ?? []) {
      if (typeof f.abs_path === 'string') f.abs_path = cutQueries(f.abs_path);
      if (typeof f.filename === 'string') f.filename = cutQueries(f.filename);
    }
  }
  return event;
}

/** The parts of a streamed span (SDK v11 `beforeSendSpan`) the scrubber touches. */
interface StreamedSpanLike {
  name: string;
  attributes?: Record<string, unknown>;
}

// Span attributes that can carry tokens, credentials or business data.
const DROPPED_SPAN_ATTRIBUTES: RegExp[] = [
  /^http\.(request|response)\.(header|body)\./,
  /^(user|client)\./,
  /^mcp\.request\.argument/,
  /^mcp\.(tool|prompt)\.result\.(\d+\.)?(content|description|message_content|uri|resource_uri)$/,
  /^gen_ai\.(input|output|prompt|completion|system_instructions|request\.messages|response\.text)/,
];
const KEPT_HEADER_ATTRIBUTES = new Set(['http.request.header.user-agent', 'http.request.header.user_agent']);

/**
 * The same rules as scrubEvent, for one streamed span. SDK v11 sends spans
 * one by one, so beforeSendTransaction no longer runs.
 */
export function scrubSpan<T extends StreamedSpanLike>(span: T): T {
  const attrs = span.attributes;
  if (attrs) {
    scrubUrlData(attrs);
    for (const k of Object.keys(attrs)) {
      if (KEPT_HEADER_ATTRIBUTES.has(k)) continue;
      if (DROPPED_SPAN_ATTRIBUTES.some((re) => re.test(k))) delete attrs[k];
    }
  }
  if (typeof span.name === 'string') span.name = cutQueries(span.name);
  return span;
}

export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (breadcrumb.category === 'console') return null;
  scrubUrlData(breadcrumb.data);
  if (typeof breadcrumb.message === 'string' && breadcrumb.category === 'navigation') {
    breadcrumb.message = cutQueries(breadcrumb.message);
  }
  return breadcrumb;
}

/** Sample rate from an env string, `fallback` when unset or out of [0, 1]. */
export function sampleRate(raw: string | undefined, fallback: number): number {
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

/**
 * Browser settings, rendered by the root layout from the container's runtime
 * env. The image is the public one self-hosters pull, so nothing about our
 * Sentry project may be baked in at build time.
 */
export interface BrowserSentryConfig {
  dsn: string;
  environment: string;
  release?: string;
  tracesSampleRate: number;
}

export const BROWSER_CONFIG_GLOBAL = '__AMCP_SENTRY__';

/**
 * Browser errors that are not ours. Each entry names where it comes from, so
 * the list can be pruned when that source goes away. Same list as the
 * marketing site, where these were the first issues Sentry recorded.
 */
export const BROWSER_IGNORE_ERRORS: Array<string | RegExp> = [
  // Microsoft Outlook SafeLinks: its scanner opens links from mails (our
  // invitations and verification links included) in an embedded browser that
  // rejects with this string.
  /Object Not Found Matching Id:\d+, MethodName:\w+, ParamCount:\d+/,
  // Wallet extensions injecting into every page.
  /MetaMask/,
  // In-app browsers (Telegram and others on Android) call their own bridge
  // from an injected, anonymous script and throw when the host app lacks the
  // method: "postEvent" at first, "post" since (ANYTHINGMCP-CLOUD-FRONTEND-4).
  /Error invoking \w+: Method not found/,
  // React Server Components stream cut mid-response by the network (seen on
  // mobile connections, ANYTHINGMCP-WEBSITE-A). Next falls back to a full
  // navigation; there is nothing to fix on our side. Production React sends
  // it minified as error #412, and Sentry expands that text only on its
  // server, after this list has run (ANYTHINGMCP-CLOUD-FRONTEND-11, -1D);
  // the plain text is what development builds throw.
  /^Connection closed\.$/,
  /^Minified React error #412;/,
  // A WebExtension (runtime.sendMessage is extension-only API; the site
  // never calls it) messaging a tab that has closed (ANYTHINGMCP-WEBSITE-J on the site).
  /Invalid call to runtime\.sendMessage\(\)\. Tab not found/,
  // Chrome's answer when an extension's content script messages an extension
  // page that is not listening; the app never calls chrome.runtime
  // (ANYTHINGMCP-CLOUD-FRONTEND-13, on /login).
  /^Could not establish connection\. Receiving end does not exist\.$/,
  // Google Tag Manager's own beacons blocked by an ad blocker or dropped by
  // the network; the SDK names the host in the message (ANYTHINGMCP-CLOUD-FRONTEND-D).
  // GA4 sends its beacons to analytics.google.com (ANYTHINGMCP-CLOUD-FRONTEND-N, -P),
  // Google Ads sends /ccm/collect and /rmkt/collect beacons to www.google.com
  // (ANYTHINGMCP-CLOUD-FRONTEND-D); other google.com hosts are kept.
  /^Failed to fetch \((?:[\w-]+\.)*(?:doubleclick\.net|google-analytics\.com|analytics\.google\.com|www\.google\.com|googletagmanager\.com|googleadservices\.com|googlesyndication\.com)\)$/,
];

const SCRIPT_FILE = /\.[cm]?js(?:[?#]|$)/i;

/**
 * True for an error whose stack runs entirely through code that is not a
 * script file: what a browser injects into the page itself. Chrome on iOS
 * runs its translate helpers that way; translating /login into Portuguese
 * overflowed one of them (ANYTHINGMCP-CLOUD-FRONTEND-9, -A: frames at lines
 * 191 and 425 of a 12-line document). None of our /_next/ chunks was on the
 * stack. The site drops the same events (ANYTHINGMCP-WEBSITE-K). Errors
 * without a stack are kept.
 */
export function isInjectedScriptError(event: Event): boolean {
  const frames = (event.exception?.values ?? []).flatMap((v) => v.stacktrace?.frames ?? []);
  if (frames.length === 0) return false;
  return frames.every((f) => !SCRIPT_FILE.test(f.filename ?? f.abs_path ?? ''));
}

// Our own browser code: the Next.js chunks.
const APP_CODE = /\/_next\//;

// The messages browsers give a fetch that failed on the network.
const FETCH_FAILURE = /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource)/;

/**
 * True for an error whose stack has frames but none in our own code
 * (/_next/). Bots and in-app browsers inject inline scripts that GTM's loader
 * then runs, so the stack reads gtm.js -> the page -> `<anonymous>`, and
 * isInjectedScriptError keeps it because gtm.js is a script file
 * (ANYTHINGMCP-CLOUD-FRONTEND-19, -1A, -1B using `Didomi`, `auth_isLoggedIn`
 * or `$`, none of which the app has). The website drops the same events with
 * the same check. The Sentry SDK is bundled into a /_next/ chunk too, and its
 * wrappers sit at the ends of the raw stack beforeSend sees: sentryWrapped
 * calls the injected listener (frames[0]), and the fetch instrumentation calls
 * a third-party SDK's native fetch (the innermost frame of a failed fetch).
 * Neither counts as ours. Errors without a stack are kept.
 */
export function isForeignStackError(event: Event): boolean {
  let frames = (event.exception?.values ?? []).flatMap((v) => v.stacktrace?.frames ?? []);
  if (frames.length === 0) return false;
  const isAppCode = (f: { filename?: string; abs_path?: string }) => APP_CODE.test(f.filename ?? f.abs_path ?? '');
  if (frames.length > 1 && isAppCode(frames[0])) frames = frames.slice(1);
  if (frames.length > 1 && isAppCode(frames[frames.length - 1]) && isFetchFailure(event)) {
    frames = frames.slice(0, -1);
  }
  return !frames.some(isAppCode);
}

function isFetchFailure(event: Event): boolean {
  return (event.exception?.values ?? []).some((v) => v.type === 'TypeError' && FETCH_FAILURE.test(v.value ?? ''));
}

/**
 * True for a promise rejected with a plain object carrying `status: 401`
 * (ANYTHINGMCP-CLOUD-FRONTEND-H: `{status, error: true, body}` on / in Safari,
 * no stack). None of our code rejects like that: the API client throws
 * ApiError, an Error, and signs the session out on a 401. The shape comes from
 * a script wrapping `window.fetch` (an extension) whose own promise nobody
 * awaits, so there is nothing of ours to fix and the expired session is
 * already handled.
 */
export function isForeignAuthRejection(hint?: EventHint): boolean {
  const reason = hint?.originalException;
  return (
    typeof reason === 'object' &&
    reason !== null &&
    !(reason instanceof Error) &&
    (reason as { status?: unknown }).status === 401
  );
}

/** The browser's beforeSend: drop injected-script noise, scrub the rest. */
export function beforeSendBrowser<T extends Event>(event: T, hint?: EventHint): T | null {
  return isInjectedScriptError(event) || isForeignStackError(event) || isForeignAuthRejection(hint)
    ? null
    : scrubEvent(event);
}

/** Errors raised by scripts browser extensions inject into the page. */
export const BROWSER_DENY_URLS: RegExp[] = [
  /^(chrome|moz|safari(-web)?|ms-browser)-extension:\/\//i,
  // MetaMask's content script, as it appears once frames are normalised.
  /\/scripts\/inpage\.js$/i,
];

/**
 * Hosts the browser adds `sentry-trace` / `baggage` headers to: none.
 *
 * By default the SDK adds them to same-origin requests, so every sampled
 * page view made the backend continue the trace and send its own spans
 * (http.server, middleware, handler) even with SENTRY_TRACES_SAMPLE_RATE=0:
 * an incoming sampled trace is kept without a sampler. On Cloud that was
 * about 116k backend spans a day in December 2026, after backend tracing had
 * been switched off for its CPU cost, and it pushed the span budget over.
 * Page loads are still traced in the browser at
 * SENTRY_BROWSER_TRACES_SAMPLE_RATE.
 */
export const BROWSER_TRACE_PROPAGATION_TARGETS: Array<string | RegExp> = [];
