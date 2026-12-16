import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  AxiosRequestConfig,
  AxiosResponse,
  AxiosError,
  Method,
} from 'axios';
import { createHash, createHmac, randomInt } from 'node:crypto';
import { setTimeout as abortableDelay } from 'node:timers/promises';
import FormData from 'form-data';
import { createUnblockerProxyAgent } from './unblocker-proxy-agent';
import { decodeResponseBody, isBinaryBody, readBinaryConfig } from '../binary-response.util';
import { renderOneNotePage } from '../onenote-page-renderer';
import { stringifyWithIntegerLiterals } from './json-integers.util';
import { buildOAuth1Header } from './oauth1-signer';
import { hmacJwtHeader, isHmacJwtSignature } from './hmac-jwt.util';
import { OAuth2TokenService } from './oauth2-token.service';
import { BearerTokenRenewalService } from './bearer-token-renewal.service';
import { ShopeeTokenService, isShopeeAccessTokenRejected, isShopeeAuth } from './shopee-token.service';
import {
  TikTokShopTokenService,
  isTikTokShopAccessTokenRejected,
  isTikTokShopAuth,
  resolveTikTokShopAuthConfig,
  shopCipherApplies,
} from './tiktok-shop-token.service';
import { IopTokenService, isIopAccessTokenRejected, isIopAuth } from './iop-token.service';
import { SheinTokenService, isSheinAuth } from './shein-token.service';
import { canRenewToken } from '../oauth-grant.util';
import {
  LoginTokenService,
  LoginTokenAuthConfig,
  loginTokenHeaderInterpolator,
} from './login-token.service';
import { assertSafeOutboundUrl } from '../../common/ssrf.util';
import { assertSameOrigin, isAbsoluteHttpUrl, substitutePathParams } from './path-params.util';
import { followDownload, type DownloadFollowConfig } from './download-follow.util';
import { fetchOutbound } from '../../common/outbound-fetch.util';
import { assertNoUnresolvedPlaceholders } from '../../common/unresolved-placeholders.util';
import { describeInvalidHeaderNames, isValidHeaderName } from '../../common/http-header-name.util';
import { isXmlContentType, xmlParser } from './xml-parse.util';
import { hasXmlTemplateBlocks, renderXmlTemplateBlocks } from './xml-body-template.util';
import { pickExposedHeaders } from './response-headers.util';
import { outboundRequest, OutboundRequestOptions } from '../../common/outbound-http';
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  toolResponseLimitBytes,
  toolTimeoutMs,
} from './request-limits.util';
import { assertNoResponseBodyError, ResponseBodyError } from './response-error.util';
import { escapeXmlValue } from '../../common/xml-escape.util';
import { containsMimeMarker, expandMimeMarkers } from './mime-message.util';
import { engineLogSecrets, urlForLog } from '../../common/log-safe-url.util';
import { FileUploadService } from '../../file-uploads/file-upload.service';
import { isFileRef } from '../../file-uploads/file-upload-params';
import { jsonParseErrorKind } from '../../common/json-parse-error.util';

/**
 * RestEngine — executes HTTP calls to REST APIs.
 * Handles path parameter interpolation, query params, body mapping, and auth injection.
 * Supports OAuth2 token refresh: if a request returns 401 and a refreshToken + tokenUrl
 * are available, it will attempt to refresh the access token and retry the request once.
 */
/** Longest Retry-After we honour inside a tool call; beyond it we give up. */
const MAX_RETRY_AFTER_MS = 3000;

/**
 * Methods we never send twice unless the API provably did not run the first
 * one: each send of a POST or PATCH can create or charge again (a Replicate
 * prediction, a Perplexity agent run). DELETE is idempotent by RFC 9110, but
 * plenty of APIs attach side effects to it (cancel and refund, pop a queue),
 * and a resent DELETE that had worked answers 404, which reads as a failure.
 */
const NON_IDEMPOTENT_METHODS = new Set(['POST', 'PATCH', 'DELETE']);

/**
 * Connection-level codes that mean no HTTP request was written: a temporary
 * DNS failure, a refused TCP connection (an API that is restarting), or a TLS
 * handshake the other side rejected. Retrying these is safe for every method.
 * ENOTFOUND is left out: a name that does not exist will not exist in 3 s.
 */
const NOT_SENT_CODES = ['EAI_AGAIN', 'ECONNREFUSED', 'EPROTO'];

/**
 * Codes that can come after the request was sent. axios raises ECONNABORTED
 * (ETIMEDOUT with clarifyTimeoutError) for a slow connect and a slow response
 * alike, with nothing in the error to tell them apart, and a reset can cut the
 * exchange after the API received it. The API may have run the request.
 */
const MAYBE_SENT_CODES = ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED'];

/** The codes axios raises when the request ran past its timeout. */
const TIMEOUT_CODES = ['ETIMEDOUT', 'ECONNABORTED'];

/**
 * The request deadline ran out: axios and outbound-http both raise
 * ECONNABORTED with "timeout of <n>ms exceeded". Other ECONNABORTED errors
 * (a socket aborted early) are not this.
 */
function isDeadlineError(error: AxiosError): boolean {
  return error.code === 'ECONNABORTED' && /^timeout of \d+ms exceeded/.test(error.message);
}

/**
 * Retry-After as milliseconds: delay-seconds or an HTTP date (RFC 9110
 * 10.2.3). Null when absent or unreadable.
 */
export function parseRetryAfterMs(value: unknown, now = Date.now()): number | null {
  if (value === undefined || value === null) return null;
  const text = String(Array.isArray(value) ? value[0] : value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/**
 * Whether a 429 body says a daily or monthly quota is used up (Etsy
 * "Exceeded daily rate limit", Twelve Data "You have run out of API credits
 * for the day"). Retrying such a call a second later fails the same way and
 * costs the customer one more request against the empty quota. Per-second and
 * per-minute limits are left to the normal retry.
 */
export function isExhaustedQuotaBody(data: unknown): boolean {
  let text: string;
  if (typeof data === 'string') text = data;
  else if (Buffer.isBuffer(data)) text = data.toString('utf8', 0, Math.min(data.length, 4000));
  else if (data instanceof ArrayBuffer) text = Buffer.from(data, 0, Math.min(data.byteLength, 4000)).toString('utf8');
  else if (data && typeof data === 'object') {
    try {
      text = JSON.stringify(data);
    } catch {
      return false;
    }
  } else return false;
  text = text.slice(0, 4000);
  if (/\b(per[ -]?(second|minute)|current minute|this minute)\b/i.test(text)) return false;
  return (
    /\bexceeded (your |the )?(daily|monthly) (rate |request |api )?(limit|quota)/i.test(text) ||
    /\brun out of (api )?credits for the (day|month)\b/i.test(text) ||
    /\b(daily|monthly) (rate |request |api )?(limit|quota|credits?) (has been |was |is )?(reached|exceeded|exhausted|used up)\b/i.test(text)
  );
}

/**
 * Methods whose `bodyMapping` / `bodyTemplate` the engine turns into a
 * request body. DELETE is one of them: plenty of APIs take the ids of a bulk
 * delete in the body (Coda's `rowIds`, Klaviyo's JSON:API `data`), and a
 * DELETE used to drop its mapping silently, so the call went out without the
 * ids and the vendor answered with an error naming a field the model had in
 * fact supplied. GET stays out: a GET body is not something servers agree to
 * read. The catalog spec checks adapters against this same list.
 */
export const REQUEST_BODY_METHODS: ReadonlySet<string> = new Set([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

/**
 * A body with nothing in it. A DELETE whose mapped fields are all optional and
 * all unset goes out without a body rather than with `{}`: some servers refuse
 * a DELETE that carries one, and an empty one says nothing.
 */
function isEmptyBody(data: unknown): boolean {
  if (data === undefined || data === null || data === '') return true;
  return (
    typeof data === 'object' &&
    !Array.isArray(data) &&
    !(data instanceof FormData) &&
    Object.getPrototypeOf(data) === Object.prototype &&
    Object.keys(data).length === 0
  );
}

@Injectable()
export class RestEngine {
  private readonly logger = new Logger(RestEngine.name);
  // Connectors already warned about a connector header that the Login → Token
  // token header replaces (one warning per connector and header per process).
  private readonly loginHeaderCollisionsWarned = new Set<string>();

  constructor(
    private readonly oauth2TokenService: OAuth2TokenService,
    private readonly loginTokenService: LoginTokenService,
    @Optional() private readonly bearerTokens?: BearerTokenRenewalService,
    @Optional() private readonly shopeeTokens?: ShopeeTokenService,
    @Optional() private readonly tiktokShopTokens?: TikTokShopTokenService,
    @Optional() private readonly iopTokens?: IopTokenService,
    @Optional() private readonly sheinTokens?: SheinTokenService,
    @Optional() private readonly fileUploads?: FileUploadService,
  ) {}

  /**
   * The body alone. What every caller wanted until list endpoints that
   * paginate through headers came along; see `executeWithMeta`.
   */
  async execute(
    config: Parameters<RestEngine['executeWithMeta']>[0],
    endpointMapping: Parameters<RestEngine['executeWithMeta']>[1],
    params: Record<string, unknown>,
    responseMapping?: { render?: unknown },
  ): Promise<unknown> {
    return (await this.executeWithMeta(config, endpointMapping, params, responseMapping)).body;
  }

  /** The file behind an `amcp-file:` reference, for a multipart part. */
  private async resolveUploadedFile(ref: string, organizationId: string | undefined): Promise<FetchedFile> {
    if (!this.fileUploads) {
      throw new Error('File references (amcp-file:) are not available on this server. Pass a public URL to the file instead.');
    }
    const file = await this.fileUploads.resolveForEngine(ref, organizationId);
    return { buffer: file.buffer, filename: sanitizeFilename(file.filename), contentType: file.contentType };
  }

  /**
   * The body plus the response headers the mapping asked to see
   * (`exposeHeaders`, matched case-insensitively, lower-cased on the way out).
   * `headers` is empty unless the tool opted in, so nothing leaks by default
   * and the audit log never sees them.
   */
  async executeWithMeta(
    config: {
      baseUrl: string;
      authType: string;
      authConfig?: Record<string, unknown>;
      headers?: Record<string, string>;
      connectorId?: string;
      // The workspace that owns the connector. Lets a `__file` parameter take
      // an uploaded file's reference (`amcp-file:<id>`), which only resolves
      // inside the workspace that uploaded it.
      organizationId?: string;
      // When set, route this request through the proxy / web-unblocker.
      // The caller (DynamicMcpTools) decides whether a proxy applies
      // (env present, tool opted in, license + rate-limit ok) and passes
      // the URL here, or omits it for a direct request.
      proxyUrl?: string;
      // The connector's `errorWhen` rules: how this API reports an error in
      // a 2xx body. Absent for almost every connector, which then behaves as
      // it always has. See response-error.util.ts.
      errorWhen?: unknown;
      // The connector's `config.largeIntegers`: "string" parses a JSON answer
      // with integers outside ±(2^53 - 1) as strings of their exact digits
      // (SHEIN's 64-bit goodsId). Absent for every other connector, which
      // parses exactly as before. See json-integers.util.ts.
      largeIntegers?: unknown;
      // The connector's secret variable values, as substituted into the URL
      // and headers. Never sent anywhere: log lines mask them.
      logSecrets?: readonly string[];
    },
    endpointMapping: {
      method: string;
      // Optional, because the stored mapping genuinely may not have one: a
      // tool saved as `method: "static"` carries only its staticResponse.
      // Declaring it required is what let an undefined path reach `.replace`.
      path?: string;
      // Percent-encode every value substituted into `{param}`. Off by
      // default: existing tools rely on a value landing verbatim, slashes
      // and all. Needed when an identifier is itself a URL (Search Console
      // properties, sitemap paths), which would otherwise split the path.
      encodePathParams?: boolean;
      queryParams?: Record<string, unknown>;
      bodyMapping?: Record<string, unknown>;
      bodyTemplate?: string;
      bodyEncoding?: string;
      headers?: Record<string, string>;
      // Response headers to hand back alongside the body, e.g. ["link"] for
      // cursor pagination. Opt-in per tool; see response-headers.util.ts.
      exposeHeaders?: string[];
      // How a space in a query value goes on the wire: `+` (the default,
      // what every connector has always sent) or `%20`. Set only by the
      // OData engine for a connector with `config.odata.querySpaces: "%20"`
      // (1C:Enterprise answers 400 to `+` inside $filter).
      querySpaces?: '%20';
      // Hand back an XML body as the text it arrived as instead of parsing
      // it into an object. The OData engine needs `$metadata` verbatim.
      rawBody?: boolean;
      // Per-tool limits for slow or large calls (image generation): the
      // timeout in ms (1 s to 180 s, default 30 s) and the upstream body
      // limit in bytes (at most 50 MB, default TOOL_MAX_RESPONSE_BYTES).
      // Clamped, never off; see request-limits.util.ts.
      timeoutMs?: unknown;
      maxResponseBytes?: unknown;
      // The API answers with a link to the data (Amazon report documents):
      // fetch it on the server, decompress and page it. Or, with
      // `source: "body"`, the answer is the file (eBay ad reports): decompress
      // and page that. See download-follow.util.ts.
      download?: unknown;
      // JSON body fields, by path (`infoList[].goodsId`), whose digit-string
      // values go out as number literals with exactly those digits: for an
      // API that wants a JSON number for a 64-bit id the tool takes as a
      // string. Opt-in per tool; see json-integers.util.ts.
      bodyIntegers?: string[];
    },
    params: Record<string, unknown>,
    responseMapping?: { render?: unknown },
    requestPolicy?: Pick<OutboundRequestOptions, 'maxRedirects'> & { signal?: AbortSignal },
  ): Promise<{ body: unknown; headers: Record<string, string> }> {
    if (responseMapping?.render !== undefined && responseMapping.render !== null) {
      if (responseMapping.render !== 'onenote-page') throw new Error('render must be onenote-page');
      return this.renderOneNoteCall(config, endpointMapping, params, responseMapping);
    }
    if (endpointMapping.download) {
      const { download, ...apiCall } = endpointMapping;
      const res = await this.executeWithMeta(config, apiCall, params);
      return {
        body: await followDownload(res.body, download as DownloadFollowConfig, params),
        headers: res.headers,
      };
    }
    const withMeta = (response: AxiosResponse) => {
      const body = endpointMapping.rawBody ? response.data : parseXmlBody(response);
      assertNotJsonRpcError(body);
      assertNoResponseBodyError(body, config.errorWhen);
      return {
        body,
        headers: pickExposedHeaders(
          response.headers as Record<string, unknown>,
          endpointMapping.exposeHeaders,
        ),
      };
    };
    // Interpolate path parameters: /users/{id} → /users/123
    //
    // `path` is optional on the stored mapping — tools saved as `method:
    // "static"` carry no path at all — so read it defensively. It used to be
    // dereferenced straight away, and any mapping that reached here without
    // one failed with "Cannot read properties of undefined (reading
    // 'replace')": an error that points at this line rather than at the tool
    // whose configuration is wrong.
    let path = endpointMapping.path ?? '';
    if (typeof path !== 'string') {
      throw new Error(
        `This tool's path is ${typeof path}, not a string. Check the tool's ` +
          'endpoint mapping — it should be a path like /users/{id}.',
      );
    }
    // Logs name the endpoint by its template (`/users/{id}`), never by the
    // values substituted into it: a `{param}` can be filled from a connector
    // variable, and the caller's arguments are not ours to log either.
    const pathTemplate = path;

    // Callers resolve {{VAR}} and check for leftovers themselves, with the
    // tool's name in the message. This is the backstop for any that do not:
    // a leftover in the base URL otherwise reaches the SSRF guard below and
    // comes back as "SSRF guard: invalid URL '{{VAR}}/...'", which reads like
    // a blocked request rather than a variable nobody set. Checked on the
    // mapping, before `{param}` substitution, so a caller's own argument that
    // happens to contain braces is never mistaken for a missing variable.
    assertNoUnresolvedPlaceholders({
      baseUrl: config.baseUrl,
      path,
      queryParams: endpointMapping.queryParams,
    });
    // Values are checked so that they stay in their place in the path (see
    // path-params.util.ts), and substituted in one pass.
    path = substitutePathParams(path, params, !!endpointMapping.encodePathParams);

    // Allow per-tool absolute URLs to escape the connector's baseUrl. Useful
    // when a vendor publishes multiple distinct API hosts under one product
    // (e.g. Statsig: api.statsig.com for SDK + statsigapi.net for Console),
    // so a single adapter can cover both without two connector records.
    // Decided on the template, before substitution: a parameter value never
    // makes a relative path absolute, and a relative path stays on the base
    // URL's origin.
    let url: string;
    if (isAbsoluteHttpUrl(pathTemplate)) {
      url = path;
    } else {
      url = joinBaseAndPath(config.baseUrl, path);
      assertSameOrigin(url, config.baseUrl);
    }
    await assertSafeOutboundUrl(url);

    // Resolve dynamic headers from endpoint mapping ($param references)
    const resolvedEndpointHeaders: Record<string, string> = {};
    // `${...}` templates usually carry a connector variable such as a key.
    const templatedHeaders: string[] = [];
    if (endpointMapping.headers) {
      for (const [key, value] of Object.entries(endpointMapping.headers)) {
        if (typeof value === 'string' && value.includes('${')) {
          // `Bearer ${API_KEY}`: interpolated like a query parameter, and the
          // header is left out when any part is empty. An optional key then
          // means "send it when set", not `Authorization: Bearer ` with
          // nothing after it, which most APIs answer with 401.
          const interpolated = this.resolveValue(value, params);
          if (interpolated !== undefined) {
            resolvedEndpointHeaders[key] = String(interpolated);
            templatedHeaders.push(key);
          }
        } else if (typeof value === 'string' && value.startsWith('$')) {
          const paramVal = params[value.substring(1)];
          if (paramVal !== undefined) {
            resolvedEndpointHeaders[key] = String(paramVal);
          }
        } else {
          resolvedEndpointHeaders[key] = value;
        }
      }
    }

    // Build request config
    const axiosConfig: AxiosRequestConfig = {
      ...(requestPolicy?.signal ? { signal: requestPolicy.signal } : {}),
      method: endpointMapping.method as Method,
      url,
      headers: {
        ...config.headers,
        ...resolvedEndpointHeaders,
      },
      timeout: toolTimeoutMs(endpointMapping.timeoutMs),
      // The bytes as they arrived: a text body is decoded and parsed as axios
      // always did, a file (image, PDF, …) becomes a BinaryBody instead of a
      // string of replacement characters. See binary-response.util.ts.
      responseType: 'arraybuffer',
      // A connector with `config.largeIntegers: "string"` keeps integers
      // outside ±(2^53 - 1) as exact strings; every other one parses as before.
      transformResponse: [
        config.largeIntegers === 'string'
          ? (data: unknown, headers?: unknown) => decodeResponseBody(data, headers, { largeIntegers: 'string' })
          : (data: unknown, headers?: unknown) => decodeResponseBody(data, headers),
      ],
      // Stop reading a body over the tool response limit instead of parsing
      // tens of MB on the event loop. See response-size-limit.ts. A tool may
      // raise it for a body whose bulk responseMapping.images takes out.
      maxContentLength: toolResponseLimitBytes(endpointMapping.maxResponseBytes),
    };
    // A form-data body is a one-shot stream: every send (a retry, a redirect
    // that keeps the body) needs a fresh one, built by this.
    let buildBody: (() => FormData) | undefined;

    // Inject authentication
    const headersBeforeAuth = headerNames(axiosConfig.headers);
    // A connector or tool header with the name of the Login → Token header:
    // the token replaces it (warned once in injectAuth), and a refused call
    // says so in its hint.
    const loginHeaderCollision =
      config.authType === 'LOGIN_TOKEN'
        ? loginTokenHeaderCollision(axiosConfig.headers, config.authConfig as unknown as LoginTokenAuthConfig)
        : undefined;
    // Set only for LOGIN_TOKEN with `tokenPlacement: "body"`: the token is
    // then `${loginToken}` in the tool's bodyTemplate (or `$loginToken` in
    // bodyMapping) instead of a header. `aud` is `${loginAud}` / `$loginAud`,
    // for a login that returns a second value the later calls also send.
    const loginBodyAuth = await this.injectAuth(axiosConfig, config);
    // Renders the body again with a new token, for the retry after a re-login.
    let renderTokenBody: ((token: string, aud?: string) => unknown) | undefined;
    // Headers that carry the connector's credentials stay behind when a
    // redirect leaves the origin: whatever auth added, plus the connector's
    // own headers and templated ones, which often hold a key.
    const credentialHeaders = new Set([
      ...Object.keys(config.headers ?? {}),
      ...templatedHeaders,
      ...headerNames(axiosConfig.headers).filter((h) => !headersBeforeAuth.includes(h)),
    ]);

    // Query parameters (merged on top of any params already set by auth injection)
    if (endpointMapping.queryParams) {
      const mappedQuery = this.mapParams(endpointMapping.queryParams, params);
      // `__rawquery` escape hatch (mirrors `__raw` for bodies): some APIs use
      // dynamic query-param KEYS rather than a fixed `filter=` param — e.g.
      // weclapp's `?articleNumber-eq=A5101&productionArticle-eq=true`, where the
      // property+operator IS the param name. A tool maps such input to the
      // `__rawquery` key; its string value is parsed as a query-string fragment
      // and each pair is merged verbatim into the request params.
      if (typeof mappedQuery['__rawquery'] === 'string') {
        const raw = String(mappedQuery['__rawquery']);
        delete mappedQuery['__rawquery'];
        // fromEntries creates own data properties, so a key can never reach
        // the prototype; the unsafe names are dropped as well.
        Object.assign(mappedQuery, safeEntries(new URLSearchParams(raw)));
      }
      // OData `$skip=0` skips nothing, so leaving it out never changes the
      // result. Microsoft Graph refuses any `$skip` next to `$search`
      // ("SearchWithSkip"), and clients that always send `skip: 0` made every
      // keyword search fail.
      if (mappedQuery['$skip'] === 0 || mappedQuery['$skip'] === '0') {
        delete mappedQuery['$skip'];
      }
      axiosConfig.params = {
        ...(axiosConfig.params as Record<string, unknown> | undefined),
        ...mappedQuery,
      };
      // axios serializes an array value as `k[]=a&k[]=b`. OpenAPI's default
      // for an array query parameter is `style: form, explode: true`, i.e.
      // the repeated `k=a&k=b` form — which is what Checkmk's `columns` and
      // most standards-following APIs actually parse. The bracketed form is
      // silently ignored by them, so the request succeeds and quietly
      // returns the wrong columns. Serialize the standard way instead.
      axiosConfig.paramsSerializer =
        endpointMapping.querySpaces === '%20'
          ? serializeRepeatedParamsSpaces20
          : serializeRepeatedParams;
    }

    // Request body
    const httpMethod = endpointMapping.method.toUpperCase();
    // An XML body: values substituted into the markup are XML-escaped. Opt-in,
    // because an adapter written before this may already escape by hand.
    const xmlBody = endpointMapping.bodyEncoding === 'xml';
    if (REQUEST_BODY_METHODS.has(httpMethod)) {
      if (endpointMapping.bodyTemplate && xmlBody) {
        const template = endpointMapping.bodyTemplate;
        if (loginBodyAuth === undefined) {
          axiosConfig.data = renderXmlBodyTemplate(template, params);
        } else {
          renderTokenBody = (token, aud) =>
            renderXmlBodyTemplate(template, params, { loginToken: token, loginAud: aud ?? '' });
          axiosConfig.data = renderTokenBody(loginBodyAuth.token, loginBodyAuth.aud);
        }
      } else if (endpointMapping.bodyTemplate) {
        const template = endpointMapping.bodyTemplate;
        const renderJson = (templateParams: Record<string, unknown>): unknown => {
          const rendered = renderBodyTemplate(template, templateParams);
          let parsed: unknown;
          try {
            parsed = JSON.parse(rendered);
          } catch (e: any) {
            // The parser's message is about a string the caller cannot see,
            // and we must not show it: env vars are interpolated into the
            // template too, so the rendered body can carry a credential, and
            // V8 quotes the first characters of the input ("sk_live_ab"... is
            // not valid JSON). Keep only the error kind, and name the
            // placeholders that had nothing to substitute: that is the usual
            // cause and the only part that is safe to repeat.
            const missing = missingTemplateParams(template, templateParams);
            const settings = unresolvedSettings(template);
            const hint =
              (missing.length
                ? ` No value was supplied for ${missing.map((m) => `\`\${${m}}\``).join(', ')}, which is the usual cause.`
                : '') +
              (settings.length
                ? ` The connector setting${settings.length > 1 ? 's' : ''} ${settings.map((s) => `\`${s}\``).join(', ')} ${settings.length > 1 ? 'have' : 'has'} no value: fill ${settings.length > 1 ? 'them' : 'it'} in on the connector page.`
                : '') +
              // A markup body sent without the XML encoding is parsed as
              // JSON and fails on its first character. Only the shape of the
              // template is checked; nothing from it is repeated.
              (template.trimStart().startsWith('<')
                ? ' The body template looks like XML: set the tool\'s bodyEncoding to "xml" to send it as XML.'
                : '');
            throw new Error(
              `bodyTemplate produced invalid JSON after interpolation (${jsonParseErrorKind(e)}).${hint}`,
            );
          }
          assertNoPrototypePollution(parsed);
          return parsed;
        };
        if (loginBodyAuth === undefined) {
          axiosConfig.data = renderJson(params);
        } else {
          renderTokenBody = (token, aud) =>
            renderJson({ ...params, loginToken: token, loginAud: aud ?? '' });
          axiosConfig.data = renderTokenBody(loginBodyAuth.token, loginBodyAuth.aud);
        }
      } else if (endpointMapping.bodyMapping) {
        let bodyMapping = endpointMapping.bodyMapping;
        let bodyParams = params;
        // `{ "__mime": { to, subject, text, … } }`: build an RFC 5322 message
        // from those fields and send it, encoded, where the marker stands
        // (Gmail's `raw`). Opt-in: a mapping without the marker skips this
        // and keeps its own object and params. See mime-message.util.ts.
        if (containsMimeMarker(bodyMapping)) {
          const expanded = expandMimeMarkers(bodyMapping, (v) => this.resolveValue(v, params));
          bodyMapping = expanded.template;
          bodyParams = { ...params, ...expanded.values };
        }
        // `$loginToken` / `$loginAud` in a bodyMapping. The engine's values
        // win over anything the caller passed under those names. Every
        // encoding (JSON, __raw, form-urlencoded, form-data) rebuilds the
        // body with them after a re-login, and that body is marked as
        // carrying credentials so a cross-origin redirect is refused.
        const paramsBeforeToken = bodyParams;
        const withLoginToken = (token: string, aud?: string): Record<string, unknown> => ({
          ...paramsBeforeToken,
          loginToken: token,
          loginAud: aud ?? '',
        });
        if (loginBodyAuth) {
          bodyParams = withLoginToken(loginBodyAuth.token, loginBodyAuth.aud);
        }
        // Handle __raw body mapping (non-JSON body, e.g. XML/SOAP)
        if ('__raw' in bodyMapping) {
          // Resolved on its own rather than through mapParams so an XML body
          // can escape what `${param}` puts into it. A whole-value `$param`
          // is the caller's own body and goes out as given.
          const raw = bodyMapping['__raw'];
          const escape = xmlBody ? escapeXmlValue : undefined;
          axiosConfig.data = this.resolveValue(raw, bodyParams, escape);
          if (loginBodyAuth) {
            renderTokenBody = (token, aud) => this.resolveValue(raw, withLoginToken(token, aud), escape);
          }
        } else {
          const mapped = this.mapParams(bodyMapping, bodyParams);
          // `{ "__json": … }`: the field goes out as the JSON text of its
          // resolved value (Baselinker's `parameters` form field).
          stringifyJsonMarkers(mapped, bodyMapping);
          const encoding = endpointMapping.bodyEncoding || 'json';
          // Only fields whose marker is written in the tool's own bodyMapping
          // may fetch a file. A `$param` resolves to whatever the caller sent,
          // objects included, so without this a model could make any
          // form-data tool download a URL of its choosing.
          const fileKeys = configuredFileKeys(bodyMapping);
          // `{ "__jsonFile": <template>, "__filename"?: "feed.json" }`: the
          // field goes out as a file part holding the JSON text of its
          // resolved value (Walmart's feed upload). Only markers written in
          // the tool's own bodyMapping count, and only multipart carries it.
          const jsonFileKeys = configuredJsonFileKeys(bodyMapping);
          if (jsonFileKeys.size > 0 && encoding !== 'form-data') {
            throw new Error(
              `bodyMapping.${[...jsonFileKeys][0]} uses the __jsonFile marker, ` +
                `but this tool's encoding is '${encoding}'. A file part needs ` +
                `bodyEncoding 'form-data'.`,
            );
          }

          const encodeUrlForm = (mappedBody: Record<string, unknown>): string => {
            const urlParams = new URLSearchParams();
            for (const [k, v] of spreadFormEntries(mappedBody)) {
              if (isFileMarker(v)) {
                throw new Error(
                  `bodyMapping.${k} uses the __file marker, but this tool's ` +
                    `encoding is 'form-urlencoded'. A file part needs ` +
                    `'multipart/form-data' — form-urlencoded cannot carry a file.`,
                );
              }
              appendFormParam((key, val) => urlParams.append(key, val), k, v);
            }
            return urlParams.toString();
          };
          if (encoding === 'form-urlencoded') {
            axiosConfig.data = encodeUrlForm(mapped);
            if (loginBodyAuth) {
              const mapping = bodyMapping;
              renderTokenBody = (token, aud) => {
                const remapped = this.mapParams(mapping, withLoginToken(token, aud));
                stringifyJsonMarkers(remapped, mapping);
                return encodeUrlForm(remapped);
              };
            }
            // URLSearchParams percent-encodes UTF-8 bytes, but the charset of a
            // form body is not implied by the media type: a server that assumes
            // latin-1 reads "Bev%C3%B6lkerung" as mojibake and, in the Destatis
            // GENESIS case, answers "success" with an empty result set. So an
            // adapter must be able to state its own Content-Type (typically
            // "...; charset=UTF-8"); only fill in the default when it has not.
            if (!hasHeader(axiosConfig.headers, 'content-type')) {
              axiosConfig.headers = {
                ...axiosConfig.headers,
                'Content-Type': 'application/x-www-form-urlencoded',
              };
            }
          } else if (encoding === 'form-data') {
            let plainEntries: Array<[string, unknown]> = [];
            const fileEntries: Array<{ key: string; file: FetchedFile }> = [];
            for (const [k, v] of spreadFormEntries(mapped)) {
              if (isFileMarker(v)) {
                if (!fileKeys.has(k)) {
                  throw new Error(
                    `bodyMapping.${k} received a __file marker from the call's ` +
                      `arguments. Files can only be fetched for fields the tool ` +
                      `itself declares with { "__file": "$param" }.`,
                  );
                }
                // An optional file the caller did not pass: leave the part out.
                if (v.__file === undefined || v.__file === null || v.__file === '') continue;
                const source = String(v.__file).trim();
                fileEntries.push({
                  key: k,
                  // An `amcp-file:<id>` reference comes from our own storage
                  // (file_upload_link), checked against the connector's
                  // workspace; anything else is a URL to download.
                  file: isFileRef(source)
                    ? await this.resolveUploadedFile(source, config.organizationId)
                    : await fetchFileForUpload(source),
                });
              } else if (jsonFileKeys.has(k)) {
                // A marker whose value the caller left out resolves without
                // `__jsonFile`: leave the part out rather than send its name.
                if (isJsonFileMarker(v)) fileEntries.push({ key: k, file: jsonFilePart(v) });
              } else {
                plainEntries.push([k, v]);
              }
            }
            // A FormData's underlying stream can only be read once. Rebuilding
            // it from these already-resolved entries — instead of reusing the
            // same instance — is what lets a retry (transient failure, OAuth2
            // refresh, LOGIN_TOKEN relogin) or a 307/308 redirect resend a
            // complete body instead of an empty one. Files are fetched once,
            // above, whatever the number of sends.
            const buildForm = (): FormData => {
              const form = new FormData();
              for (const [k, v] of plainEntries) {
                appendFormParam((key, val) => form.append(key, val), k, v);
              }
              for (const { key, file } of fileEntries) {
                form.append(key, file.buffer, {
                  filename: file.filename,
                  contentType: file.contentType,
                  knownLength: file.buffer.length,
                });
              }
              return form;
            };
            const form = buildForm();
            axiosConfig.data = form;
            axiosConfig.headers = withFormDataHeaders(axiosConfig.headers, form);
            buildBody = buildForm;
            if (loginBodyAuth) {
              const mapping = bodyMapping;
              // The retry after a re-login calls this, then rebuildBody, which
              // reads buildBody. Updating the entries the builder closes over
              // is what puts the new token on that second stream. Files stay
              // as fetched on the first build.
              renderTokenBody = (token, aud) => {
                const remapped = this.mapParams(mapping, withLoginToken(token, aud));
                stringifyJsonMarkers(remapped, mapping);
                const nextPlain: Array<[string, unknown]> = [];
                for (const [k, v] of spreadFormEntries(remapped)) {
                  if (isFileMarker(v)) continue;
                  nextPlain.push([k, v]);
                }
                plainEntries = nextPlain;
                return buildForm();
              };
            }
          } else if (encoding === 'binary') {
            // `bodyEncoding: 'binary'`: the body is the bytes of one file and
            // nothing else, for APIs that take neither multipart nor JSON
            // (weclapp's document upload). The mapping holds exactly one
            // `{ "__file": "$param" }` marker; the file is resolved like a
            // multipart part (an `amcp-file:` reference or a URL).
            const keys = Object.keys(bodyMapping);
            if (fileKeys.size !== 1 || keys.length !== 1) {
              throw new Error(
                `bodyEncoding 'binary' needs a bodyMapping with exactly one ` +
                  `{ "__file": "$param" } field and nothing else.`,
              );
            }
            const value = mapped[keys[0]];
            const source = isFileMarker(value) ? value.__file : undefined;
            if (source === undefined || source === null || String(source).trim() === '') {
              throw new Error(
                `This tool sends a file: pass its link or an "amcp-file:" reference ` +
                  `in ${String((bodyMapping[keys[0]] as { __file: unknown }).__file).replace(/^\$/, '')}.`,
              );
            }
            const ref = String(source).trim();
            const file = isFileRef(ref)
              ? await this.resolveUploadedFile(ref, config.organizationId)
              : await fetchFileForUpload(ref);
            axiosConfig.data = file.buffer;
            axiosConfig.headers = withBinaryBodyHeaders(
              axiosConfig.headers,
              endpointMapping.headers,
              file.contentType,
            );
          } else {
            axiosConfig.data = mapped;
            if (loginBodyAuth) {
              const mapping = bodyMapping;
              renderTokenBody = (token, aud) => {
                const remapped = this.mapParams(mapping, withLoginToken(token, aud));
                stringifyJsonMarkers(remapped, mapping);
                return remapped;
              };
            }
          }
        }
      }
      if (httpMethod === 'DELETE' && isEmptyBody(axiosConfig.data)) {
        delete axiosConfig.data;
      }
      // Opt-in (endpointMapping.bodyIntegers): 64-bit ids the tool takes as
      // digit strings go out as JSON number literals with the same digits,
      // so nothing on the way converts them to a double. The body becomes
      // its JSON text here, which is also what gets signed.
      const bodyIntegers = endpointMapping.bodyIntegers;
      if (
        Array.isArray(bodyIntegers) &&
        bodyIntegers.length > 0 &&
        axiosConfig.data !== null &&
        typeof axiosConfig.data === 'object' &&
        (Array.isArray(axiosConfig.data) || Object.getPrototypeOf(axiosConfig.data) === Object.prototype)
      ) {
        axiosConfig.data = stringifyWithIntegerLiterals(axiosConfig.data, bodyIntegers);
        if (!hasHeader(axiosConfig.headers, 'content-type')) {
          axiosConfig.headers = { ...axiosConfig.headers, 'Content-Type': 'application/json' };
        }
      }
      if (xmlBody && typeof axiosConfig.data === 'string' && !hasHeader(axiosConfig.headers, 'content-type')) {
        axiosConfig.headers = {
          ...axiosConfig.headers,
          'Content-Type': 'application/xml; charset=utf-8',
        };
      }
    }

    const headersBeforeSigning = headerNames(axiosConfig.headers);
    // OAuth 1.0a signing must happen here — AFTER query params and the body are
    // built, because the signature base string folds in the request's query and
    // form-urlencoded body params (unlike Bearer/API-key auth, which is set in
    // injectAuth before those exist).
    this.applyOAuth1Signature(axiosConfig, config);

    // HMAC signing is here for the same reason: the canonical string most
    // of these APIs sign folds in the request body, which does not exist
    // until the block above has run. A Shopee connector also signs the
    // shop's access token and id, a TikTok Shop connector its shop cipher
    // (its access token goes in a header, unsigned), an IOP connector
    // (Lazada, Miravia, AliExpress seller) the seller's access token;
    // undefined for every other connector.
    const tiktokShop = isTikTokShopAuth(config.authType, config.authConfig);
    const iop = isIopAuth(config.authType, config.authConfig);
    // A SHEIN connector signs with the shop's openKeyId and secretKey, which
    // the provider fills into the signature block in memory, for this call
    // only. Every other connector signs with its config as it is.
    const shein = isSheinAuth(config.authType, config.authConfig);
    // A TikTok Shop connector without an App key of its own signs, renews and
    // reads its shops with the server's app: filled in here, in memory, for
    // this call (and its retry) only.
    const tiktokShopConfig = tiktokShop
      ? { ...config, authConfig: resolveTikTokShopAuthConfig(config.authType, config.authConfig) }
      : config;
    const hmacCredentials = isShopeeAuth(config.authType, config.authConfig)
      ? await this.shopeeShopParams(config)
      : tiktokShop
        ? await this.tiktokShopCredentials(tiktokShopConfig, axiosConfig)
        : iop
          ? await this.iopCredentialParams(config)
          : undefined;
    const signingConfig = shein ? this.sheinSigningConfig(config) : tiktokShopConfig;
    this.applyHmacSignature(axiosConfig, signingConfig, hmacCredentials);
    for (const h of headerNames(axiosConfig.headers)) {
      if (!headersBeforeSigning.includes(h)) credentialHeaders.add(h);
    }
    const outbound: OutboundRequestOptions = {
      ...(requestPolicy?.maxRedirects !== undefined ? { maxRedirects: requestPolicy.maxRedirects } : {}),
      data: buildBody,
      credentialHeaders: [...credentialHeaders],
      // A body that carries the login token is not resent to another origin.
      ...(renderTokenBody ? { credentialsInBody: true } : {}),
    };

    // Origin, path template and query parameter names only, with the
    // connector's credentials masked: see log-safe-url.util.ts.
    const logUrl = urlForLog(
      /^https?:\/\//i.test(pathTemplate) ? pathTemplate : joinBaseAndPath(config.baseUrl, pathTemplate),
      { secrets: engineLogSecrets(config), params: axiosConfig.params },
    );

    // Route through the proxy / web-unblocker when the caller asked for it.
    // The unblocker agent disables upstream TLS verification (Zyte and friends
    // MITM the connection) — see createUnblockerProxyAgent. Equivalent to
    // curl's --proxy-insecure. We disable axios' native proxy handling so the
    // agent owns the tunnel.
    if (config.proxyUrl) {
      const agent = createUnblockerProxyAgent(config.proxyUrl);
      axiosConfig.httpsAgent = agent;
      axiosConfig.httpAgent = agent;
      axiosConfig.proxy = false;
      this.logger.debug(`REST call via proxy: ${axiosConfig.method} ${logUrl}`);
    } else {
      this.logger.debug(`REST call: ${axiosConfig.method} ${logUrl}`);
    }

    const sentAt = Date.now();
    try {
      const response = await this.requestWithRetry(axiosConfig, outbound, logUrl);
      return withMeta(response);
    } catch (error) {
      // OAuth2 auto-refresh: retry once on 401 (a refresh token, or a grant
      // that asks for a new token by itself, such as Datto's password grant)
      if (
        error instanceof AxiosError &&
        error.response?.status === 401 &&
        config.authType === 'OAUTH2' &&
        canRenewToken(config.authConfig)
      ) {
        this.logger.debug('OAuth2: access token expired, attempting refresh...');
        const newToken = await this.oauth2TokenService.renewAfterRejection(
          config.authConfig,
          config.connectorId,
          sentAt,
        );
        if (newToken) {
          axiosConfig.headers = {
            ...axiosConfig.headers,
            ...buildOauth2TokenHeader(config.authConfig, newToken),
          };
          rebuildBody(axiosConfig, buildBody);
          const retryResponse = await outboundRequest(axiosConfig, outbound);
          return withMeta(retryResponse);
        }
        const renewalFailed = this.oauth2TokenService.renewalFailedError(
          config.authConfig,
          config.connectorId,
        );
        if (renewalFailed) throw renewalFailed;
      }
      // LOGIN_TOKEN auto-relogin: retry once on 401 when refreshOn401 is enabled.
      // With `refreshOnBody401: true` also when the API says so in the body:
      // an `errorWhen` rule with status 401 matches a 2xx answer, or the body
      // of an HTTP error answer (see bodyReports401).
      if (
        config.authType === 'LOGIN_TOKEN' &&
        ((error instanceof AxiosError &&
          error.response?.status === 401 &&
          (config.authConfig as Record<string, unknown> | undefined)?.refreshOn401 !== false) ||
          ((config.authConfig as Record<string, unknown> | undefined)?.refreshOnBody401 === true &&
            bodyReports401(error, config.errorWhen)))
      ) {
        this.logger.debug('LOGIN_TOKEN: 401 received, re-issuing token...');
        const authConfig = config.authConfig as unknown as LoginTokenAuthConfig;
        const bundle = await this.loginTokenService.forceRelogin(
          authConfig,
          config.connectorId,
          { proxyUrl: config.proxyUrl, connectorHeaders: Object.keys(config.headers ?? {}) },
        );
        injectLoginTokenHeaders(axiosConfig, authConfig, bundle.token, bundle.aud);
        if (renderTokenBody) axiosConfig.data = renderTokenBody(bundle.token, bundle.aud);
        rebuildBody(axiosConfig, buildBody);
        const retryResponse = await outboundRequest(axiosConfig, outbound);
        return withMeta(retryResponse);
      }
      // Shopee refused the shop's access token (expired early, or replaced
      // by another process's renewal): renew once, sign again, resend.
      if (!tiktokShop && !iop && hmacCredentials && this.shopeeTokens && isShopeeAccessTokenRejected(error)) {
        const renewed = await this.shopeeTokens.renewAfterRejection(config, sentAt);
        if (renewed) {
          this.applyHmacSignature(axiosConfig, config, renewed);
          rebuildBody(axiosConfig, buildBody);
          return withMeta(await outboundRequest(axiosConfig, outbound));
        }
      }
      // TikTok Shop refused the access token (105002 expired, or the header
      // named invalid): renew once, sign again with a new timestamp, resend.
      if (tiktokShop && this.tiktokShopTokens && isTikTokShopAccessTokenRejected(error)) {
        const renewed = await this.tiktokShopTokens.renewAfterRejection(tiktokShopConfig, sentAt);
        if (renewed) {
          const params = this.applyTikTokShopCredentials(axiosConfig, renewed);
          this.applyHmacSignature(axiosConfig, tiktokShopConfig, params);
          rebuildBody(axiosConfig, buildBody);
          return withMeta(await outboundRequest(axiosConfig, outbound));
        }
      }
      // An IOP gateway refused the seller's access token (an errorWhen rule
      // with status 401, e.g. IllegalAccessToken, or HTTP 401): renew once,
      // sign again with a new timestamp, resend once.
      if (iop && this.iopTokens && isIopAccessTokenRejected(error)) {
        const renewed = await this.iopTokens.renewAfterRejection(config, sentAt);
        if (renewed) {
          this.applyHmacSignature(axiosConfig, config, renewed);
          rebuildBody(axiosConfig, buildBody);
          return withMeta(await outboundRequest(axiosConfig, outbound));
        }
      }
      // SHEIN no longer accepts the shop's key (openapi00004), or refused
      // the signature: there is nothing to renew. Mark the connector when
      // the key has ended and say what to do next to SHEIN's own error.
      if (shein && this.sheinTokens) {
        const hint = await this.sheinTokens.onRejected(config, error);
        if (hint) (error as Error & { hint?: string }).hint = hint;
      }
      // A pasted token the provider ended for good (Meta 190 logged out,
      // expired, password changed): mark the connector, stop sending it,
      // and say what to do next to the vendor's own error.
      if (
        error instanceof AxiosError &&
        error.response &&
        config.authType === 'BEARER_TOKEN' &&
        this.bearerTokens &&
        config.authConfig?.tokenRenewal
      ) {
        const hint = await this.bearerTokens.onRejected(config.authConfig, config.connectorId, error);
        if (hint) (error as AxiosError & { hint?: string }).hint = hint;
      }
      throw restateProxyError(
        withNoRefreshTokenHint(
          withLoginHeaderCollisionHint(error, loginHeaderCollision),
          config.authType,
          config.authConfig as Record<string, unknown> | undefined,
        ),
      );
    }
  }

  private async renderOneNoteCall(
    config: Parameters<RestEngine['executeWithMeta']>[0],
    endpoint: Parameters<RestEngine['executeWithMeta']>[1],
    params: Record<string, unknown>,
    responseMapping: { render?: unknown },
  ): Promise<{ body: unknown; headers: Record<string, string> }> {
    const timeout = toolTimeoutMs(endpoint.timeoutMs);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.renderOneNoteWithinDeadline(config, endpoint, params, responseMapping, Date.now() + timeout, controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('OneNote page rendering timed out'));
          }, timeout);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async renderOneNoteWithinDeadline(
    config: Parameters<RestEngine['executeWithMeta']>[0],
    endpoint: Parameters<RestEngine['executeWithMeta']>[1],
    params: Record<string, unknown>,
    responseMapping: { render?: unknown },
    deadline: number,
    signal: AbortSignal,
  ): Promise<{ body: unknown; headers: Record<string, string> }> {
    // Rendering is not a general authenticated URL fetcher. Both the page
    // and every image stay under the same OneNote owner on public Graph.
    if (config.baseUrl.replace(/\/$/, '') !== 'https://graph.microsoft.com/v1.0'
      || endpoint.method.toUpperCase() !== 'GET' || endpoint.download) {
      throw new Error('OneNote rendering requires a Graph v1.0 page-content GET');
    }
    // Exclude opening braces too: an unmatched nested opening must not
    // rescan the rest of the template at every subsequent opening brace.
    const path = (endpoint.path ?? '').replace(/\{([^{}]+)\}/g, (_match, key: string) => {
      const value = params[key];
      if (typeof value !== 'string' || !value || value === '.' || value === '..') throw new Error('OneNote rendering needs a valid page and owner id');
      return encodeURIComponent(value);
    });
    const match = /^(\/(?:me|users\/[^/?#]+|sites\/[^/?#]+|groups\/[^/?#]+))\/onenote\/pages\/[^/?#]+\/content$/.exec(path);
    if (path.includes('{') || path.includes('}') || !match || new URL(`https://graph.microsoft.com/v1.0${path}`).pathname !== `/v1.0${path}`) {
      throw new Error('OneNote rendering requires a page-content path');
    }
    const fetchBody = async (mapping: Parameters<RestEngine['executeWithMeta']>[1], callParams: Record<string, unknown> = {}) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('OneNote page rendering timed out');
      const response = await this.executeWithMeta(config, {
        ...mapping,
        rawBody: true,
        exposeHeaders: ['content-type'],
        timeoutMs: remaining,
      }, callParams, undefined, { maxRedirects: 0, signal });
      const body = isBinaryBody(response.body)
        ? Buffer.from(response.body.base64, 'base64')
        : typeof response.body === 'string' ? Buffer.from(response.body, 'utf8') : undefined;
      if (!body) throw new Error('OneNote page returned an unsupported body');
      return { body, contentType: response.headers['content-type'] ?? (isBinaryBody(response.body) ? response.body.contentType : '') };
    };
    const document = () => fetchBody({
      ...endpoint,
      path,
      queryParams: { ...endpoint.queryParams, includeInkML: true },
      maxResponseBytes: Math.min(toolResponseLimitBytes(endpoint.maxResponseBytes), 10 * 1024 * 1024),
    }, params);
    const body = await renderOneNotePage(document, match[1], (resourcePath, _remaining, maxBytes) => fetchBody({
      method: 'GET', path: resourcePath, maxResponseBytes: maxBytes,
    }), deadline, { maxTileBytes: readBinaryConfig(responseMapping).maxBytes, signal });
    return { body, headers: {} };
  }

  /**
   * Whether an error is a transient failure worth retrying. A 500 is never
   * retried. For GET, PUT and the other idempotent methods we also retry
   * 502/503/504 and every connection-level failure in NOT_SENT_CODES and
   * MAYBE_SENT_CODES.
   *
   * POST, PATCH and DELETE are only retried on signals that the API did NOT
   * run the request: 421, 429, 529, a 503 with Retry-After, or a code in
   * NOT_SENT_CODES. A timeout, a reset or a 502/504 from a gateway can come
   * after the API ran it, and retrying a 30 s timeout used to run (and bill)
   * a paid image or LLM call up to four times.
   *
   * 529 is not in the HTTP registry, but TypeSafe (and Anthropic) answer it
   * when they are overloaded and turned the request away, and document it as
   * "retry after a short delay".
   *
   * 421 (Misdirected Request) means the request reached a server that could not
   * produce a response for the target — RFC 9110 explicitly allows retrying it
   * on a different connection. Our web-unblocker proxy returns it when its own
   * upstream TLS handshake to the origin fails, so the origin never saw the
   * request.
   *
   * EPROTO is a TLS-level failure while writing (e.g. the origin or an
   * intermediary aborts the handshake with an alert). The request never
   * reached the application, so a retry is safe for every method.
   */
  private isTransientError(error: unknown, method: string): boolean {
    if (!(error instanceof AxiosError)) return false;
    const resendable = !NON_IDEMPOTENT_METHODS.has(method);
    const status = error.response?.status;
    if (status) {
      if ([421, 429, 529].includes(status)) return true;
      if (status === 503 && parseRetryAfterMs(error.response?.headers?.['retry-after']) !== null) {
        return true;
      }
      return resendable && [502, 503, 504].includes(status);
    }
    const code = error.code ?? '';
    return NOT_SENT_CODES.includes(code) || (resendable && MAYBE_SENT_CODES.includes(code));
  }

  /**
   * How long to wait before the next attempt, or null to give up.
   *
   * A rate limit is not an outage: retrying a 429 three times in 3.7 s sent
   * four requests to an API that had just asked for fewer, and a customer
   * whose backend hit its own Supabase limit saw ~54k rejections become ~216k
   * requests in two days. So a 429, and a 503 that says when to come back,
   * get at most one more attempt: after the API's Retry-After when it is
   * short, after about a second when it gives none, and none at all when it
   * asks for longer than we can wait inside a tool call or when the body says
   * a daily or monthly quota is used up. The model still sees
   * the status and the Retry-After header in the error.
   */
  private retryDelayMs(
    error: unknown,
    attempt: number,
    delaysMs: number[],
  ): number | null {
    const response = (error as AxiosError).response;
    const status = response?.status;
    const retryAfter = parseRetryAfterMs(response?.headers?.['retry-after']);
    if (status === 429 || (status === 503 && retryAfter !== null)) {
      if (attempt > 0) return null;
      if (retryAfter === null) {
        // A used-up daily or monthly quota does not come back in a second.
        if (status === 429 && isExhaustedQuotaBody(response?.data)) return null;
        return 1000 + Math.floor(Math.random() * 250);
      }
      return retryAfter <= MAX_RETRY_AFTER_MS ? retryAfter : null;
    }
    return attempt < delaysMs.length ? delaysMs[attempt] : null;
  }

  /**
   * Human-readable replacements for connection-level failures. Without these
   * the caller — and the model reading the tool result — gets the raw OpenSSL
   * dump, e.g.
   *   write EPROTO 40032A705A780000:error:0A000438:SSL routines:
   *   ssl3_read_bytes:tlsv1 alert internal error:../deps/openssl/...
   * which says nothing about whose fault it is or whether trying again helps.
   */
  private static readonly CONNECTION_ERROR_HINTS: Record<string, string> = {
    EPROTO:
      'the TLS handshake was rejected by the API (or something in front of it). This is usually temporary and not a credentials problem',
    ECONNRESET: 'the API closed the connection before responding',
    ETIMEDOUT: 'the API did not respond in time',
    ECONNABORTED: 'the request was aborted before the API responded',
    EAI_AGAIN: 'the API hostname could not be resolved (temporary DNS failure)',
    ECONNREFUSED: 'the API refused the connection',
    ENOTFOUND: 'the API hostname does not resolve — check the base URL',
  };

  /**
   * Restate a connection-level failure in terms the caller can act on, keeping
   * the original as `cause` and the code in the text for support. Only touches
   * errors that never reached the application (no HTTP response), so nothing
   * that carries a status — and therefore an API-level meaning — is reworded.
   * A write that may have arrived says so, so the model checks before it sends
   * the call again itself.
   */
  private describeConnectionError(error: unknown, attempts: number, method: string): unknown {
    if (!(error instanceof AxiosError)) return error;
    if (error.response) return RestEngine.describeCutOffAnswer(error, method);
    const hint = RestEngine.CONNECTION_ERROR_HINTS[error.code ?? ''];
    if (!hint) return error;

    const tried =
      attempts > 1 ? ` after ${attempts} attempts` : '';
    const mayHaveRun =
      NON_IDEMPOTENT_METHODS.has(method) && MAYBE_SENT_CODES.includes(error.code ?? '')
        ? ` The API may still have run this ${method}: check its result before sending it again.`
        : '';
    const wrapped = new Error(
      `Could not reach the API${tried}: ${hint} (${error.code}).${mayHaveRun}`,
      { cause: error },
    );
    (wrapped as { code?: string }).code = error.code;
    return wrapped;
  }

  /**
   * An API that sends its status line and then drops the connection mid-body
   * reaches us as an AxiosError with a 2xx/3xx response and the bare Node
   * message "aborted" (or axios's "stream has been aborted"). Stored and shown
   * as "200 OK: aborted", it reads like a success that somehow failed. Say what
   * happened instead; anything else with a response is left as it is.
   */
  private static describeCutOffAnswer(error: AxiosError, method: string): unknown {
    const status = error.response?.status ?? 0;
    const cutOff = error.message === 'aborted' || error.message === 'stream has been aborted';
    if (!cutOff || status >= 400) return error;
    const mayHaveRun = NON_IDEMPOTENT_METHODS.has(method)
      ? ` The API may still have run this ${method}: check its result before sending it again.`
      : ' Try again, or ask for less data at once.';
    const wrapped = new Error(
      `The API started its answer (HTTP ${status}) but closed the connection before it was complete.${mayHaveRun}`,
      { cause: error },
    );
    if (error.code) (wrapped as { code?: string }).code = error.code;
    return wrapped;
  }

  /** Execute the request with a small bounded backoff on transient errors. */
  private async requestWithRetry(
    axiosConfig: AxiosRequestConfig,
    outbound: OutboundRequestOptions,
    // What the logs call this request: never `axiosConfig.url`, which can
    // carry a credential (Telegram's `/bot<token>/…`).
    logUrl: string,
  ): Promise<AxiosResponse> {
    // Three delays rather than two: origins that reject a handshake tend to do
    // so for a few seconds, and the old 1.2 s total often gave up just short of
    // recovery. 3.7 s worst case still sits well inside any MCP client timeout.
    const delaysMs = [300, 900, 2500];
    const badHeaders = Object.keys(axiosConfig.headers ?? {}).filter((n) => !isValidHeaderName(n));
    if (badHeaders.length > 0) throw new Error(describeInvalidHeaderNames(badHeaders));
    const method = String(axiosConfig.method ?? 'GET').toUpperCase();
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt > 0) rebuildBody(axiosConfig, outbound.data);
        return await outboundRequest(axiosConfig, outbound);
      } catch (error) {
        // A tool that raised its timeout (endpointMapping.timeoutMs) is slow
        // on purpose. Running it again after a timeout would wait that long
        // up to four times, so even an idempotent one is not retried then.
        // The same holds for any call that used up its whole deadline: a GET
        // cut at the default 30 s took 124 s over four attempts in prod.
        const slowTimeout =
          error instanceof AxiosError &&
          !error.response &&
          (((axiosConfig.timeout ?? 0) > DEFAULT_TOOL_TIMEOUT_MS &&
            TIMEOUT_CODES.includes(error.code ?? '')) ||
            isDeadlineError(error));
        const transient = !slowTimeout && this.isTransientError(error, method);
        const delay = transient ? this.retryDelayMs(error, attempt, delaysMs) : null;
        if (delay === null) {
          // Warn, not debug: production runs at info, so a call that burned
          // every retry used to look identical to one that failed outright —
          // there was no way to tell a flaky upstream from a broken connector.
          if (transient) {
            // Intuit's per-request correlation id (not a secret): its support
            // asks for it to trace a failed call.
            const tid = (error as AxiosError).response?.headers?.['intuit_tid'];
            this.logger.warn(
              // The status first: axios also sets a code on HTTP errors
              // (ERR_BAD_REQUEST for a 429), which hid the status here.
              `Gave up after ${attempt + 1} attempts on a transient upstream failure: ${
                (error as AxiosError).response?.status ??
                (error as AxiosError).code
              } ${method} ${logUrl}${tid ? ` intuit_tid=${String(tid)}` : ''}`,
            );
          }
          throw this.describeConnectionError(error, attempt + 1, method);
        }
        this.logger.debug(
          `Transient error (attempt ${attempt + 1}), retrying in ${delay}ms`,
        );
        if (axiosConfig.signal instanceof AbortSignal) {
          await abortableDelay(delay, undefined, { signal: axiosConfig.signal });
        } else {
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
  }

  /**
   * Log once per connector and header that the Login → Token header replaces
   * a header of the same name set on the connector (or the tool). The token
   * wins, as it always did; the warning makes the replacement visible.
   */
  private warnLoginHeaderCollision(connectorId: string | undefined, header: string): void {
    const key = `${connectorId ?? '(none)'}|${header.toLowerCase()}`;
    if (this.loginHeaderCollisionsWarned.has(key)) return;
    this.loginHeaderCollisionsWarned.add(key);
    this.logger.warn(
      `LOGIN_TOKEN: connector ${connectorId ?? '(none)'} sets a "${header}" header, which the login token header replaces on every call (authConfig.headerName). Remove the connector header, or send the token in another header.`,
    );
  }

  private async injectAuth(
    axiosConfig: AxiosRequestConfig,
    config: {
      authType: string;
      authConfig?: Record<string, unknown>;
      connectorId?: string;
      proxyUrl?: string;
      headers?: Record<string, string>;
    },
  ): Promise<{ token: string; aud?: string } | undefined> {
    if (!config.authConfig) return undefined;

    switch (config.authType) {
      case 'API_KEY': {
        axiosConfig.headers = {
          ...axiosConfig.headers,
          [String(config.authConfig.headerName || 'X-API-Key')]: String(
            config.authConfig.apiKey,
          ),
        };
        // Some vendors require additional fixed headers alongside the key
        // (e.g. Copper sends X-PW-AccessToken + X-PW-Application + X-PW-UserEmail).
        const extra = config.authConfig.extraHeaders as
          | Record<string, string>
          | undefined;
        if (extra && typeof extra === 'object') {
          for (const [k, v] of Object.entries(extra)) {
            axiosConfig.headers[k] = String(v);
          }
        }
        break;
      }
      case 'BEARER_TOKEN': {
        // A token the adapter can renew (authConfig.tokenRenewal, see
        // bearer-token-renewal.service.ts) may be swapped for a long-lived one.
        const token =
          this.bearerTokens && config.authConfig.tokenRenewal
            ? await this.bearerTokens.getToken(config.authConfig, config.connectorId)
            : config.authConfig.token;
        axiosConfig.headers = {
          ...axiosConfig.headers,
          Authorization: `Bearer ${token}`,
        };
        break;
      }
      case 'BASIC_AUTH':
        // An empty password is a real configuration, not a missing one:
        // Companies House (and other key-as-username APIs) want exactly
        // `Basic base64("<key>:")`, which axios produces from password "".
        // An absent password must mean the same thing; String(undefined)
        // would send `<key>:undefined`, which those APIs reject as a
        // malformed header rather than as a wrong key.
        axiosConfig.auth = {
          username: String(config.authConfig.username ?? ''),
          password: String(config.authConfig.password ?? ''),
        };
        break;
      case 'OAUTH2': {
        const accessToken = await this.oauth2TokenService.getAccessToken(
          config.authConfig,
          config.connectorId,
        );
        axiosConfig.headers = {
          ...axiosConfig.headers,
          ...buildOauth2TokenHeader(config.authConfig, accessToken),
        };
        // Some vendors require additional static headers alongside the
        // Bearer token (e.g. Etsy v3 requires both `Authorization: Bearer
        // <oauth-token>` AND `x-api-key: <app-key>`). Opt-in via
        // authConfig.extraHeaders — same shape as API_KEY auth.
        const extraOAuth = config.authConfig?.extraHeaders as
          | Record<string, string>
          | undefined;
        if (extraOAuth && typeof extraOAuth === 'object') {
          for (const [k, v] of Object.entries(extraOAuth)) {
            axiosConfig.headers[k] = String(v);
          }
        }
        break;
      }
      case 'QUERY_AUTH':
        // Inject authConfig values as query parameters (for APIs that auth via query string)
        axiosConfig.params = {
          ...(axiosConfig.params as Record<string, unknown> | undefined),
          ...config.authConfig,
        };
        break;
      case 'LOGIN_TOKEN': {
        const bundle = await this.loginTokenService.getToken(
          config.authConfig as unknown as LoginTokenAuthConfig,
          config.connectorId,
          { proxyUrl: config.proxyUrl, connectorHeaders: Object.keys(config.headers ?? {}) },
        );
        const replaced = injectLoginTokenHeaders(
          axiosConfig,
          config.authConfig as unknown as LoginTokenAuthConfig,
          bundle.token,
          bundle.aud,
        );
        if (replaced) this.warnLoginHeaderCollision(config.connectorId, replaced);
        // `tokenPlacement: "body"`: the caller renders the token into the
        // tool's body as `${loginToken}` / `$loginToken`, and `aud` as
        // `${loginAud}` / `$loginAud`.
        if (config.authConfig.tokenPlacement === 'body') {
          return { token: bundle.token, aud: bundle.aud };
        }
        break;
      }
      case 'OAUTH1':
        // Deferred: OAuth 1.0a signs over the query/body params, which aren't
        // built yet. Handled by applyOAuth1Signature() after they are.
        break;
    }
    return undefined;
  }

  /**
   * Apply an OAuth 1.0a (HMAC-SHA1) `Authorization` header. Called after query
   * params and the body have been built, since the signature covers them.
   *
   * authConfig fields:
   * - `consumerKey`, `consumerSecret` — required (two-legged/app-only).
   * - `token`, `tokenSecret` — optional (three-legged/user context).
   * - `realm` — optional Authorization-header realm (not signed).
   */
  /**
   * Sign the request with an HMAC over a canonical string the adapter
   * describes, for the APIs that authenticate that way rather than with a
   * static header. Kaufland's Marketplace API is the shipped example; the
   * pattern (secret + a template naming method, path, body and a timestamp)
   * is common enough to be worth expressing in the adapter rather than in
   * per-vendor code.
   *
   * authConfig:
   *   signature.template   `${method}`, `${url}`, `${path}`, `${body}`,
   *                        `${timestamp}` — whatever the vendor's canonical
   *                        string needs, in their order. `\n` is honoured.
   *                        `${url}` and `${path}` include the query string.
   *   signature.secret     the shared secret (an env placeholder at rest)
   *   signature.algorithm  sha256 (default) | sha1 | sha512
   *   signature.encoding   hex (default) | base64
   *   signature.headerName where the digest goes
   *   signature.timestampHeader  optional; receives the same timestamp that
   *                        went into the string, so the server can recompute it
   *   signature.extraHeaders     static headers sent alongside (e.g. a client key)
   *
   * Query signing, opt-in (Shopee Open Platform). None of these fields is set
   * on an adapter written before them, and without them the code below runs
   * exactly as it always has (rest.engine.hmac-pin.spec.ts pins it):
   *   signature.placement       'header' (default) | 'query': the digest goes
   *                             into the query parameter `paramName` instead
   *   signature.paramName       default 'sign'
   *   signature.timestampParam  sends the timestamp as this query parameter
   *   signature.queryParams     static query parameters added to every call
   *                             (a partner id), signed like the others
   *   template variables        `${pathname}` (path without the query) and
   *                             `${query.NAME}` (the value of a query
   *                             parameter as sent, '' when absent)
   * `credentialParams` are query parameters a token provider adds (Shopee's
   * access_token and shop_id, an IOP gateway's access_token); they win over
   * a tool's own parameters.
   *
   * Sorted-parameter signing, opt-in (the Alibaba IOP gateways: AliExpress,
   * Alibaba.com, Lazada). Also on the query-signing path only:
   *   template variables        `${sortedParams}`: every parameter sent, as
   *                             key + value with no separators, sorted by
   *                             key. The query as sent (statics, credential
   *                             parameters and the timestamp included) and,
   *                             for an application/x-www-form-urlencoded body,
   *                             its fields. Arrays and objects contribute the
   *                             pairs the serializer sends for them; the
   *                             signature parameter itself and empty values
   *                             are left out (the IOP SDKs skip them too).
   *                             `${apiPath}`: the request path below the
   *                             connector's baseUrl, without the query
   *                             (`/auth/token/create` under `.../rest`).
   *   signature.encoding        'hex-upper': hex in capitals
   *   signature.timestampFormat 's' (default, Unix seconds) | 'ms'
   *                             (milliseconds) | 'iso' (ISO 8601 in UTC,
   *                             `2026-11-06T07:00:00+00:00`; Falabella)
   *                             (milliseconds), for `${timestamp}`,
   *                             timestampParam and timestampHeader alike
   *
   * TikTok Shop (`authConfig.tokenProvider: "tiktok-shop"`) uses the same
   * query signing: its shop cipher arrives as a credential parameter, and
   *   signature.excludeMultipartBody  true: `${body}` is empty for a
   *                             multipart/form-data body (image uploads),
   *                             as TikTok signs those
   *
   * Plain digest and body placement, opt-in (Temu's Partner API: every call
   * is a JSON body that carries its own signature):
   *   signature.mode            'hmac' (default) | 'digest': a plain hash of
   *                             the rendered template, with no key. The
   *                             secret is then part of the template, where
   *                             the vendor puts it (Temu: before and after
   *                             the parameters). `secret` is not used.
   *   signature.algorithm       also 'md5', which the validator accepts in
   *                             digest mode only
   *   signature.placement       'body': the digest goes into the JSON body
   *                             as the field `paramName`
   *   signature.bodyParams      static fields written into the JSON body of
   *                             every call (an app key, the access token),
   *                             signed like the tool's own; they win over a
   *                             tool's field of the same name
   *   signature.timestampParam  with placement 'body': the timestamp is
   *                             written into the body, as a JSON number for
   *                             the 's' and 'ms' formats and as text for
   *                             'iso'
   *   template variables        `${sortedParams}` with placement 'body': the
   *                             top-level fields of the JSON body as sent
   *                             (the query is not part of it), sorted by
   *                             name and written as name + value with no
   *                             separators. A string contributes its text as
   *                             it is; every other value (number, boolean,
   *                             null, array, object) its JSON text, exactly
   *                             the text the body carries for it. The
   *                             signature field itself is left out; empty
   *                             strings are kept, since they are sent. See
   *                             sortedBodyParamsString.
   *
   * Random key suffix and wrapped header value, opt-in (SHEIN Open Platform):
   *   signature.nonceLength     a random string of that many characters
   *                             (A-Z a-z 0-9), new for every signature, as
   *                             `${nonce}` in `template`, in `secret` (an
   *                             HMAC key of secret + nonce) and in
   *                             `headerTemplate`
   *   signature.headerTemplate  the header value around the digest, e.g.
   *                             `${nonce}${signature}`; default the digest.
   *                             It must name `${signature}`.
   *   signature.encoding        'hex-base64': Base64 of the lower-case hex
   *                             text of the digest
   *
   * Form placement and a timestamp in the future, opt-in (Apaczka.pl API v2:
   * every call is a form-urlencoded POST of app_id, request, expires and a
   * signature over `app_id:route:request:expires`):
   *   signature.placement       'form': the digest goes into the
   *                             application/x-www-form-urlencoded body as
   *                             the field `paramName`
   *   signature.bodyParams      with placement 'form': static form fields of
   *                             every call (an app id); they win over a
   *                             tool's field of the same name
   *   signature.timestampParam  with placement 'form': the timestamp is
   *                             written into the form as this field
   *   signature.timestampOffsetSeconds  a whole number of seconds added to
   *                             the current time for `${timestamp}`,
   *                             timestampParam and timestampHeader (an
   *                             expiry time instead of the signing time)
   *   template variables        `${form.NAME}` with placement 'form': the
   *                             value of a form field as sent (decoded), ''
   *                             when absent; `${apiPathNoSlash}`: `${apiPath}`
   *                             without its leading slash (`order_send/`)
   */
  private applyHmacSignature(
    axiosConfig: AxiosRequestConfig,
    config: { authType: string; authConfig?: Record<string, unknown>; baseUrl?: string },
    credentialParams?: Record<string, string>,
  ): void {
    if (config.authType !== 'HMAC' || !config.authConfig) return;
    const sig = config.authConfig.signature as Record<string, unknown> | undefined;
    if (!sig) return;
    // A JWT signed with the shared secret instead of a digest over the
    // request (Ghost Admin API): see hmac-jwt.util.ts. Signed per request,
    // so a retry gets a fresh token too.
    if (isHmacJwtSignature(sig)) {
      const { name, value } = hmacJwtHeader(sig);
      const extra = (sig.extraHeaders as Record<string, string> | undefined) ?? {};
      axiosConfig.headers = { ...axiosConfig.headers, ...extra, [name]: value };
      return;
    }

    const algorithm = String(sig.algorithm ?? 'sha256');
    const encoding = String(sig.encoding ?? 'hex') === 'base64' ? 'base64' : 'hex';
    const secret = String(sig.secret ?? '');
    const headerName = String(sig.headerName ?? 'Signature');

    const extended = usesExtendedHmac(sig, credentialParams);
    const timestamp = extended
      ? hmacTimestamp(
          sig.timestampFormat,
          sig.timestampOffsetSeconds === undefined
            ? undefined
            : Date.now() + timestampOffsetMs(sig.timestampOffsetSeconds),
        )
      : String(Math.floor(Date.now() / 1000));
    // Opt-in (see the comment above): the signature lives in the JSON body or
    // in the form body, a plain digest replaces the HMAC, a random nonce joins
    // the key. All are false or undefined for a signature written before them.
    const bodyPlacement = extended && String(sig.placement ?? 'header') === 'body';
    const formPlacement = extended && String(sig.placement ?? 'header') === 'form';
    const digestMode = extended && sig.mode !== undefined && signatureMode(sig.mode) === 'digest';
    const nonce = extended && sig.nonceLength !== undefined ? signatureNonce(sig.nonceLength) : undefined;
    if (extended) {
      // Static and credential parameters first, so the query below (and the
      // signature over it) includes them. A tool's own parameter of the same
      // name cannot replace a credential.
      const added: Record<string, unknown> = {};
      const statics = sig.queryParams;
      if (statics && typeof statics === 'object' && !Array.isArray(statics)) {
        for (const [k, v] of Object.entries(statics as Record<string, unknown>)) {
          if (v !== undefined && v !== null) added[k] = String(v);
        }
      }
      Object.assign(added, credentialParams ?? {});
      if (sig.timestampParam && !bodyPlacement && !formPlacement) added[String(sig.timestampParam)] = timestamp;
      // A retry signs again: the previous signature is not part of the query.
      const previous = { ...((axiosConfig.params as Record<string, unknown>) ?? {}) };
      if (String(sig.placement ?? 'header') === 'query') delete previous[String(sig.paramName ?? 'sign')];
      axiosConfig.params = { ...previous, ...added };
    }
    // Body placement: the static fields and the timestamp join the tool's own
    // fields before anything is signed, so the string below covers the body
    // that goes out.
    if (bodyPlacement) {
      axiosConfig.data = signedBodyFields(
        axiosConfig.data,
        sig,
        timestamp,
        String(axiosConfig.method ?? 'GET').toUpperCase(),
      );
    }
    // Form placement: the same for a form-urlencoded body. The fields signed
    // below (`${form.NAME}`, `${body}`) are the ones that go out.
    let formFields: URLSearchParams | undefined;
    if (formPlacement) {
      formFields = signedFormFields(
        axiosConfig,
        sig,
        timestamp,
        String(axiosConfig.method ?? 'GET').toUpperCase(),
      );
      axiosConfig.data = formFields.toString();
      if (!hasHeader(axiosConfig.headers, 'content-type')) {
        axiosConfig.headers = { ...axiosConfig.headers, 'Content-Type': 'application/x-www-form-urlencoded' };
      }
    }

    // The body as it will actually go out. An object body is serialized the
    // way axios will serialize it, so the bytes signed are the bytes sent —
    // signing a different rendering is the classic way an HMAC integration
    // fails with a message about the key.
    // A multipart body is left out of the string when the signature says so
    // (TikTok Shop signs uploads without their body): its bytes, with their
    // boundary, are not known here, and JSON of a FormData is never right.
    const data = axiosConfig.data;
    const body =
      data === undefined || data === null
        ? ''
        : extended && sig.excludeMultipartBody === true && data instanceof FormData
          ? ''
          : typeof data === 'string'
            ? data
            : JSON.stringify(data);

    // Query params are set separately on axiosConfig and appended later, so
    // fold them in here or they are absent from a signature that covers them.
    // Kaufland signs the full URL with its query: without it every call that
    // takes a filter fails as "signature corrupted". Pin the serializer so
    // the query axios sends is byte for byte the one signed here.
    const params = (axiosConfig.params as Record<string, unknown>) ?? {};
    const query = serializeRepeatedParams(params);
    if (query) axiosConfig.paramsSerializer = serializeRepeatedParams;
    const base = String(axiosConfig.url ?? '');
    const url = query ? `${base}${base.includes('?') ? '&' : '?'}${query}` : base;
    let path = url;
    try {
      const parsed = new URL(url);
      path = parsed.pathname + parsed.search;
    } catch {
      /* relative URL — sign it as given */
    }

    // Kaufland's documented string: the four parts joined by newlines, with
    // no newline after the timestamp.
    const signParam = String(sig.paramName ?? 'sign');
    const canonical = extended
      ? renderExtendedHmacTemplate(String(sig.template ?? '${method}\n${url}\n${body}\n${timestamp}'), {
          method: String(axiosConfig.method ?? 'GET').toUpperCase(),
          url,
          path,
          pathname: pathnameOf(url),
          apiPath: apiPathOf(url, config.baseUrl),
          body,
          timestamp,
          nonce,
          query: params,
          form: formFields,
          sortedParams: () =>
            bodyPlacement
              ? sortedBodyParamsString(axiosConfig.data as Record<string, unknown>, signParam)
              : sortedParamsString(
                  params,
                  formBodyOf(axiosConfig),
                  String(sig.placement ?? 'header') === 'query' || formPlacement ? signParam : undefined,
                ),
          sortedQuery: () =>
            sortedQueryString(params, String(sig.placement ?? 'header') === 'query' ? signParam : undefined),
        })
      : String(sig.template ?? '${method}\n${url}\n${body}\n${timestamp}')
          .replace(/\\n/g, '\n')
          .replace(/\$\{method\}/g, String(axiosConfig.method ?? 'GET').toUpperCase())
          .replace(/\$\{url\}/g, url)
          .replace(/\$\{path\}/g, path)
          .replace(/\$\{body\}/g, body)
          .replace(/\$\{timestamp\}/g, timestamp);

    const rawDigest = digestMode
      ? createHash(algorithm)
          .update(canonical, 'utf8')
          .digest(encoding as 'hex' | 'base64')
      : createHmac(algorithm, nonce === undefined ? secret : secret.replace(/\$\{nonce\}/g, () => nonce))
          .update(canonical, 'utf8')
          .digest(encoding as 'hex' | 'base64');
    const digest =
      extended && String(sig.encoding) === 'hex-upper'
        ? rawDigest.toUpperCase()
        : extended && String(sig.encoding) === 'hex-base64'
          ? Buffer.from(rawDigest, 'utf8').toString('base64')
          : rawDigest;

    const extra = (sig.extraHeaders as Record<string, string> | undefined) ?? {};
    const headerTemplate = signatureHeaderTemplate(sig);
    if (bodyPlacement) {
      axiosConfig.data = { ...(axiosConfig.data as Record<string, unknown>), [signParam]: digest };
      axiosConfig.headers = { ...axiosConfig.headers, ...extra };
      if (sig.timestampHeader) {
        (axiosConfig.headers as Record<string, string>)[String(sig.timestampHeader)] = timestamp;
      }
      return;
    }
    if (formPlacement && formFields) {
      formFields.append(signParam, digest);
      axiosConfig.data = formFields.toString();
      axiosConfig.headers = { ...axiosConfig.headers, ...extra };
      if (sig.timestampHeader) {
        (axiosConfig.headers as Record<string, string>)[String(sig.timestampHeader)] = timestamp;
      }
      return;
    }
    if (extended && String(sig.placement ?? 'header') === 'query') {
      axiosConfig.params = { ...params, [signParam]: digest };
      axiosConfig.paramsSerializer = serializeRepeatedParams;
      axiosConfig.headers = { ...axiosConfig.headers, ...extra };
      if (sig.timestampHeader) {
        (axiosConfig.headers as Record<string, string>)[String(sig.timestampHeader)] = timestamp;
      }
      return;
    }
    axiosConfig.headers = {
      ...axiosConfig.headers,
      ...extra,
      [headerName]: extended && headerTemplate !== undefined ? renderSignatureHeader(headerTemplate, digest, nonce) : digest,
    };
    if (sig.timestampHeader) {
      (axiosConfig.headers as Record<string, string>)[
        String(sig.timestampHeader)
      ] = timestamp;
    }
  }

  /**
   * The shop parameters a Shopee call signs and sends (`access_token`,
   * `shop_id`), renewed first when the token is about to expire. Undefined
   * for every connector that is not `authType: HMAC` with
   * `authConfig.tokenProvider: "shopee"`.
   */
  private async shopeeShopParams(config: {
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, unknown>;
    connectorId?: string;
  }): Promise<Record<string, string> | undefined> {
    if (!isShopeeAuth(config.authType, config.authConfig)) return undefined;
    if (!this.shopeeTokens) {
      throw new Error('Shopee connectors need the Shopee token service, which is not available here.');
    }
    return this.shopeeTokens.getShopParams(config);
  }

  /**
   * The seller's access token an IOP call signs and sends (`access_token`),
   * renewed first when it is about to expire. Only for `authType: HMAC`
   * with `authConfig.tokenProvider: "iop"`; see iop-token.service.ts.
   */
  private async iopCredentialParams(config: {
    baseUrl: string;
    authConfig?: Record<string, unknown>;
    connectorId?: string;
  }): Promise<Record<string, string>> {
    if (!this.iopTokens) {
      throw new Error('IOP connectors (Lazada, Miravia, AliExpress seller) need the IOP token service, which is not available here.');
    }
    return this.iopTokens.getCredentialParams(config);
  }

  /**
   * The config a SHEIN call signs with: the shop's openKeyId and secretKey
   * filled into `${openKeyId}` / `${secretKey}` of the signature block. Only
   * for `authType: HMAC` with `authConfig.tokenProvider: "shein"`; see
   * shein-token.service.ts.
   */
  private sheinSigningConfig<T extends { authType: string; authConfig?: Record<string, unknown>; connectorId?: string }>(
    config: T,
  ): T {
    if (!this.sheinTokens) {
      throw new Error('SHEIN connectors need the SHEIN token service, which is not available here.');
    }
    return this.sheinTokens.signingConfig(config);
  }

  /**
   * A TikTok Shop call's credentials, renewed first when the token is about
   * to expire: the access token goes into the `x-tts-access-token` header
   * (TikTok does not sign it), and the shop cipher is returned as the
   * credential query parameter the signature covers, except on the paths
   * where TikTok refuses one. Only for `authType: HMAC` with
   * `authConfig.tokenProvider: "tiktok-shop"`.
   */
  private async tiktokShopCredentials(
    config: { baseUrl: string; authType: string; authConfig?: Record<string, unknown>; connectorId?: string },
    axiosConfig: AxiosRequestConfig,
  ): Promise<Record<string, string>> {
    if (!this.tiktokShopTokens) {
      throw new Error('TikTok Shop connectors need the TikTok Shop token service, which is not available here.');
    }
    return this.applyTikTokShopCredentials(axiosConfig, await this.tiktokShopTokens.getShopCredentials(config));
  }

  /** Sets the access token header; returns the credential query parameters for this path. */
  private applyTikTokShopCredentials(
    axiosConfig: AxiosRequestConfig,
    creds: { accessToken: string; shopCipher?: string },
  ): Record<string, string> {
    axiosConfig.headers = { ...axiosConfig.headers, 'x-tts-access-token': creds.accessToken };
    const pathname = pathnameOf(String(axiosConfig.url ?? ''));
    return creds.shopCipher && shopCipherApplies(pathname, String(axiosConfig.method ?? 'GET'))
      ? { shop_cipher: creds.shopCipher }
      : {};
  }

  private applyOAuth1Signature(
    axiosConfig: AxiosRequestConfig,
    config: { authType: string; authConfig?: Record<string, unknown> },
  ): void {
    if (config.authType !== 'OAUTH1' || !config.authConfig) return;
    const ac = config.authConfig;

    // Only fold a form-urlencoded body into the signature; JSON bodies are not
    // part of the OAuth 1.0a base string.
    let bodyParams: Record<string, unknown> | undefined;
    const contentType = String(
      (axiosConfig.headers as Record<string, unknown> | undefined)?.[
        'Content-Type'
      ] ?? '',
    );
    if (
      contentType.includes('application/x-www-form-urlencoded') &&
      typeof axiosConfig.data === 'string'
    ) {
      bodyParams = safeEntries(new URLSearchParams(axiosConfig.data));
    }

    const header = buildOAuth1Header({
      method: String(axiosConfig.method || 'GET'),
      url: String(axiosConfig.url),
      consumerKey: String(ac.consumerKey),
      consumerSecret: String(ac.consumerSecret),
      token: ac.token ? String(ac.token) : undefined,
      tokenSecret: ac.tokenSecret ? String(ac.tokenSecret) : undefined,
      realm: ac.realm ? String(ac.realm) : undefined,
      queryParams: axiosConfig.params as Record<string, unknown> | undefined,
      bodyParams,
    });

    axiosConfig.headers = {
      ...axiosConfig.headers,
      Authorization: header,
    };
  }

  private mapParams(
    mapping: Record<string, unknown>,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    // A bodyMapping may legitimately BE an array — plenty of APIs take a
    // top-level JSON array (bexio's /search takes a list of criteria, OTTO's
    // price and quantity updates take a list of SKUs). Building a fresh `{}`
    // and copying entries into it turned `[{…}]` into `{"0": {…}}`, which is
    // valid JSON, is accepted by axios, and is rejected by the upstream with
    // a validation error that names a field the adapter never mentioned.
    // resolveValue already recurses arrays correctly; defer to it.
    if (Array.isArray(mapping)) {
      return this.resolveValue(mapping, params) as unknown as Record<
        string,
        unknown
      >;
    }
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(mapping)) {
      if (key === '__merge') continue;
      const resolved = this.resolveValue(value, params);
      if (resolved !== undefined) {
        result[key] = resolved;
      }
    }
    // `__merge`: an object argument whose keys become top-level keys of the
    // body. Some APIs take a method's arguments as the body itself (Odoo's
    // JSON-2 `/json/2/<model>/<method>` binds every top-level key to a
    // parameter of the method), so a generic "call a method" tool cannot know
    // the keys in advance. Keys mapped explicitly win over merged ones.
    if ('__merge' in mapping) {
      const extra = this.resolveValue(mapping['__merge'], params);
      if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
        assertNoPrototypePollution(extra);
        // fromEntries creates own data properties only, as in safeEntries.
        const merged = Object.fromEntries(
          Object.entries(extra as Record<string, unknown>).filter(
            ([key]) => !isUnsafeKey(key) && !Object.hasOwn(result, key),
          ),
        );
        return { ...merged, ...result };
      }
    }
    return result;
  }

  /**
   * Recursively resolve a value against params.
   * - String "$paramName" (whole string) → params.paramName — returns undefined if missing/empty so the key is dropped
   * - String "...${paramName}..." (embedded) → interpolated; if any placeholder is missing the whole value is dropped
   * - Arrays/objects → recurse
   * - Anything else → returned as-is
   */
  private resolveValue(
    value: unknown,
    params: Record<string, unknown>,
    // Applied to what `${param}` inserts into a longer string (an XML body).
    escape?: (text: string) => string,
  ): unknown {
    if (typeof value === 'string') {
      if (value.startsWith('$') && !value.includes('${')) {
        const paramName = value.substring(1);
        const paramValue = params[paramName];
        return paramValue !== undefined && paramValue !== ''
          ? paramValue
          : undefined;
      }
      if (value.includes('${')) {
        let missing = false;
        const interpolated = value.replace(/\$\{([\w$]+)\}/g, (_, name) => {
          const pv = params[name];
          if (pv === undefined || pv === '') {
            missing = true;
            return '';
          }
          return escape ? escape(String(pv)) : String(pv);
        });
        return missing ? undefined : interpolated;
      }
      return value;
    }
    if (Array.isArray(value)) {
      return value
        .map((v) => this.resolveValue(v, params, escape))
        .filter((v) => v !== undefined);
    }
    if (value && typeof value === 'object') {
      const nested: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const resolved = this.resolveValue(v, params, escape);
        if (resolved !== undefined) {
          nested[k] = resolved;
        }
      }
      return nested;
    }
    return value;
  }
}

/**
 * Keys that would reach an object's prototype chain instead of naming a
 * parameter. The query and form strings parsed here come from tool arguments,
 * so from the model; no API names a parameter like this.
 */
function isUnsafeKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

/** Parsed pairs as a plain object, built from own data properties only. */
function safeEntries(params: URLSearchParams): Record<string, string> {
  return Object.fromEntries([...params].filter(([key]) => !isUnsafeKey(key)));
}

/**
 * axios's own percent-encoding for a query component, reproduced so that
 * swapping in a custom serializer changes ONLY the array shape and nothing
 * else. It leaves `: $ ,` unescaped and writes a space as `+`, which is what
 * 254 adapters' URLs have always looked like. Verified character by character
 * against real axios in rest.engine.spec — brackets ARE escaped, and guessing
 * otherwise was wrong.
 *
 * URLSearchParams is not a substitute: it percent-encodes the colon, turning
 * every ISO 8601 filter value (`date ge 2026-09-01T00:00:00Z`, eBay's
 * `creationdate:[…]`) into a differently-spelled string. 150 adapters send a
 * date, time or filter query parameter, and an API that string-matches its
 * own filter grammar is entitled to reject the re-spelled form.
 */
function encodeQueryComponent(value: string, spaces: '+' | '%20' = '+'): string {
  const encoded = encodeURIComponent(value)
    .replace(/%3A/gi, ':')
    .replace(/%24/g, '$')
    .replace(/%2C/gi, ',');
  // `%20` is opt-in (see `querySpaces`); a literal `+` in a value is still
  // `%2B` either way.
  return spaces === '%20' ? encoded : encoded.replace(/%20/g, '+');
}

/**
 * Whether an HMAC signature uses the query-signing options (see
 * applyHmacSignature). False for every adapter written before them, which
 * keeps them on the original code path.
 */
export function usesExtendedHmac(
  sig: Record<string, unknown>,
  credentialParams?: Record<string, string>,
): boolean {
  return (
    sig.placement !== undefined ||
    sig.paramName !== undefined ||
    sig.timestampParam !== undefined ||
    sig.queryParams !== undefined ||
    sig.timestampFormat !== undefined ||
    sig.encoding === 'hex-upper' ||
    /\$\{(sortedParams|sortedQuery|apiPath)\}/.test(String(sig.template ?? '')) ||
    credentialParams !== undefined ||
    // Plain digest, body placement, nonce and header template (Temu, SHEIN).
    sig.mode !== undefined ||
    sig.bodyParams !== undefined ||
    sig.nonceLength !== undefined ||
    signatureHeaderTemplate(sig) !== undefined ||
    sig.encoding === 'hex-base64' ||
    // Form placement, timestamp offset, route without the slash (Apaczka).
    sig.timestampOffsetSeconds !== undefined ||
    /\$\{(apiPathNoSlash|form\.[^{}]+)\}/.test(String(sig.template ?? ''))
  );
}

/**
 * `signature.timestampOffsetSeconds` in milliseconds: a whole number of
 * seconds from -86400 to 86400; anything else is a configuration error.
 */
export function timestampOffsetMs(seconds: unknown): number {
  const n = Number(seconds);
  if (typeof seconds !== 'number' || !Number.isInteger(n) || n < -86400 || n > 86400) {
    throw new Error('This connector\'s signature.timestampOffsetSeconds must be a whole number from -86400 to 86400.');
  }
  return n * 1000;
}

/**
 * The form fields of a call signed with `placement: "form"`, before the
 * signature is added: the tool's own fields (an
 * application/x-www-form-urlencoded body, or none), then
 * `signature.bodyParams`, then the timestamp under `timestampParam`. A
 * static field or the timestamp replaces a tool's field of the same name,
 * and the signature of an earlier attempt is dropped, so a retry signs the
 * same fields again.
 */
export function signedFormFields(
  axiosConfig: AxiosRequestConfig,
  sig: Record<string, unknown>,
  timestamp: string,
  method: string,
): URLSearchParams {
  if (!REQUEST_BODY_METHODS.has(method)) {
    throw new Error(
      `This connector signs inside the form body (signature.placement "form"), which a ${method} request does not have. Use POST for this tool.`,
    );
  }
  const data = axiosConfig.data;
  let fields: URLSearchParams;
  if (data === undefined || data === null || data === '') {
    fields = new URLSearchParams();
  } else if (data instanceof URLSearchParams) {
    fields = new URLSearchParams(data);
  } else if (typeof data === 'string' && isFormContentType(axiosConfig)) {
    fields = new URLSearchParams(data);
  } else {
    throw new Error(
      'This connector signs inside the form body (signature.placement "form"), so the tool must send an application/x-www-form-urlencoded body (bodyEncoding "form-urlencoded"): not JSON, XML or a file upload.',
    );
  }
  const replace = (name: string, value: string) => {
    fields.delete(name);
    fields.append(name, value);
  };
  fields.delete(String(sig.paramName ?? 'sign'));
  const statics = sig.bodyParams;
  if (statics && typeof statics === 'object' && !Array.isArray(statics)) {
    for (const [k, v] of Object.entries(statics as Record<string, unknown>)) {
      if (v !== undefined && v !== null) replace(k, String(v));
    }
  }
  if (sig.timestampParam) replace(String(sig.timestampParam), timestamp);
  return fields;
}

/** Whether the request's Content-Type is application/x-www-form-urlencoded. */
function isFormContentType(axiosConfig: AxiosRequestConfig): boolean {
  const headers = (axiosConfig.headers ?? {}) as Record<string, unknown>;
  const contentType = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
  return String(contentType ?? '').toLowerCase().includes('application/x-www-form-urlencoded');
}

/**
 * `signature.headerTemplate` of a digest signature: counted only when it
 * names `${signature}`. (A signed-JWT signature has a `headerTemplate` of its
 * own, with `${jwt}`, and never reaches the digest code.)
 */
function signatureHeaderTemplate(sig: Record<string, unknown>): string | undefined {
  const template = sig.headerTemplate;
  return typeof template === 'string' && template.includes('${signature}') ? template : undefined;
}

/** `signature.mode`: 'hmac' or 'digest'; anything else is a configuration error. */
function signatureMode(mode: unknown): 'hmac' | 'digest' {
  if (mode === 'hmac' || mode === 'digest') return mode;
  throw new Error('This connector\'s signature.mode must be "hmac" or "digest".');
}

const NONCE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/**
 * `${nonce}`: a random string of `length` characters (A-Z a-z 0-9), drawn
 * anew for every signature. 1 to 64 characters.
 */
export function signatureNonce(length: unknown): string {
  const n = Number(length);
  if (!Number.isInteger(n) || n < 1 || n > 64) {
    throw new Error('This connector\'s signature.nonceLength must be a whole number from 1 to 64.');
  }
  let out = '';
  for (let i = 0; i < n; i++) out += NONCE_ALPHABET[randomInt(NONCE_ALPHABET.length)];
  return out;
}

/**
 * The header value of `signature.headerTemplate`: `${signature}` is the
 * digest, `${nonce}` the random string of this signature ('' without
 * `nonceLength`). One pass, so neither value is read again as a variable.
 */
export function renderSignatureHeader(template: string, signature: string, nonce: string | undefined): string {
  return template.replace(/\$\{(signature|nonce)\}/g, (_m, name: string) =>
    name === 'signature' ? signature : (nonce ?? ''),
  );
}

/**
 * The JSON body of a call signed with `placement: "body"`, before the
 * signature is added: the tool's own fields, then `signature.bodyParams`,
 * then the timestamp under `timestampParam` (a JSON number for Unix seconds
 * and milliseconds, text for ISO 8601). The signature of an earlier attempt
 * is dropped, so a retry signs the same fields again.
 */
export function signedBodyFields(
  data: unknown,
  sig: Record<string, unknown>,
  timestamp: string,
  method: string,
): Record<string, unknown> {
  if (!REQUEST_BODY_METHODS.has(method)) {
    throw new Error(
      `This connector signs inside the JSON body (signature.placement "body"), which a ${method} request does not have. Use POST for this tool.`,
    );
  }
  const plain =
    data !== null &&
    typeof data === 'object' &&
    (Object.getPrototypeOf(data) === Object.prototype || Object.getPrototypeOf(data) === null);
  if (data !== undefined && data !== null && !plain) {
    throw new Error(
      'This connector signs inside the JSON body (signature.placement "body"), so the tool must send a JSON object: not text, a list, a form or a file upload.',
    );
  }
  const body: Record<string, unknown> = { ...((data as Record<string, unknown> | null | undefined) ?? {}) };
  delete body[String(sig.paramName ?? 'sign')];
  const statics = sig.bodyParams;
  if (statics && typeof statics === 'object' && !Array.isArray(statics)) {
    for (const [k, v] of Object.entries(statics as Record<string, unknown>)) {
      if (v !== undefined && v !== null) body[k] = v;
    }
  }
  if (sig.timestampParam) {
    body[String(sig.timestampParam)] = String(sig.timestampFormat ?? 's') === 'iso' ? timestamp : Number(timestamp);
  }
  return body;
}

/**
 * `${sortedParams}` for `placement: "body"`: the top-level fields of the JSON
 * body, sorted by name (code unit order) and concatenated as name + value
 * with no separators. A string contributes its text as it is; any other value
 * its JSON text as `JSON.stringify` writes it, which is the text the body
 * itself carries for that value: no spaces, object keys in the order sent,
 * numbers in their shortest form (`1`, `19.9`), `true`, `false`, `null`. The
 * signature field is left out, and so is a field JSON would not send
 * (`undefined`); an empty string is sent, so its name is signed.
 *
 * This is Temu's Partner API signature string (their Python sample:
 * `json.dumps(v, ensure_ascii=False, separators=(',', ':'))` with the outer
 * quotes of a string removed).
 */
export function sortedBodyParamsString(body: Record<string, unknown>, excludeKey?: string): string {
  return Object.entries(body ?? {})
    .filter(([k]) => k !== excludeKey)
    .map(([k, v]): [string, string | undefined] => [k, typeof v === 'string' ? v : JSON.stringify(v)])
    .filter((pair): pair is [string, string] => pair[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}${v}`)
    .join('');
}

/**
 * The request path below the connector's base URL, without the query:
 * `/auth/token/create` for `https://api-sg.aliexpress.com/rest/auth/token/create`
 * under the base URL `https://api-sg.aliexpress.com/rest`. The whole path
 * when the URL is not below the base URL.
 */
function apiPathOf(url: string, baseUrl: string | undefined): string {
  const pathname = pathnameOf(url);
  if (!baseUrl) return pathname;
  const basePath = pathnameOf(baseUrl).replace(/\/+$/, '');
  if (!basePath) return pathname;
  if (pathname === basePath) return '';
  return pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length) : pathname;
}

/**
 * The fields of an application/x-www-form-urlencoded body, in the order
 * sent; empty for any other body.
 */
function formBodyOf(axiosConfig: AxiosRequestConfig): Array<[string, string]> {
  const headers = (axiosConfig.headers ?? {}) as Record<string, unknown>;
  const contentType = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
  if (!String(contentType ?? '').toLowerCase().includes('application/x-www-form-urlencoded')) return [];
  const data = axiosConfig.data;
  if (typeof data === 'string') return [...new URLSearchParams(data).entries()];
  if (data instanceof URLSearchParams) return [...data.entries()];
  return [];
}

/**
 * `${sortedParams}`: every query parameter and form field as sent, sorted by
 * key (code unit order, i.e. ASCII order for ASCII names) and concatenated as
 * key + value with no separators. The signature parameter and empty values
 * are left out, as the Alibaba IOP SDKs do. Keys that repeat keep the order
 * they are sent in.
 */
export function sortedParamsString(
  query: Record<string, unknown>,
  formFields: Array<[string, string]> = [],
  excludeKey?: string,
): string {
  return [...flattenParams(query), ...formFields]
    .filter(([k, v]) => k !== excludeKey && v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}${v}`)
    .join('');
}

/**
 * `${sortedQuery}`: the query parameters as sent, sorted by name (code unit
 * order) and written as `name=value` pairs joined with `&`, each name and
 * value percent-encoded per RFC 3986 (only `A-Z a-z 0-9 - . _ ~` stay as they
 * are). The signature parameter is left out; empty values are kept, since
 * they are sent. No body is included. This is the Rocket SellerCenter
 * signature string (Falabella Seller Center: PHP `rawurlencode`, `ksort`,
 * `implode('&')`). An array or object contributes the pairs the query
 * serializer sends for it.
 */
export function sortedQueryString(query: Record<string, unknown>, excludeKey?: string): string {
  return flattenParams(query)
    .filter(([k]) => k !== excludeKey)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`)
    .join('&');
}

/** RFC 3986 percent-encoding: encodeURIComponent plus `! ' ( ) *`. */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The timestamp an extended HMAC signature uses: Unix seconds (default),
 * milliseconds (`ms`) or ISO 8601 in UTC without fractions (`iso`,
 * `2026-11-06T07:00:00+00:00`).
 */
export function hmacTimestamp(format: unknown, now: number = Date.now()): string {
  const f = String(format ?? 's');
  if (f === 'ms') return String(now);
  if (f === 'iso') return new Date(now).toISOString().replace(/\.\d{3}Z$/, '+00:00');
  return String(Math.floor(now / 1000));
}

/** The path of a URL without its query; the input as given when it is relative. */
function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    const q = url.indexOf('?');
    return q === -1 ? url : url.slice(0, q);
  }
}

/**
 * The canonical string of an extended HMAC template, in one pass: a value
 * substituted for one variable is never read again as another (an access
 * token cannot smuggle in `${body}`).
 */
export function renderExtendedHmacTemplate(
  template: string,
  vars: {
    method: string;
    url: string;
    path: string;
    pathname: string;
    apiPath?: string;
    body: string;
    timestamp: string;
    /** The random string of this signature; undefined without `nonceLength`. */
    nonce?: string;
    query: Record<string, unknown>;
    /** Computed only when the template asks for it. */
    sortedParams?: () => string;
    /** Computed only when the template asks for it. */
    sortedQuery?: () => string;
    /**
     * The form fields of a signature with `placement: "form"`, for
     * `${form.NAME}`; undefined for every other placement.
     */
    form?: URLSearchParams;
  },
): string {
  return template
    .replace(/\\n/g, '\n')
    .replace(
      /\$\{(method|url|path|pathname|apiPathNoSlash|apiPath|body|timestamp|sortedParams|sortedQuery|nonce|query\.([^{}]+)|form\.([^{}]+))\}/g,
      (match: string, name: string, q?: string, f?: string) => {
        // `${nonce}` is a variable only for a signature with `nonceLength`;
        // without it the text stays as written, as it always has.
        if (name === 'nonce') return vars.nonce === undefined ? match : vars.nonce;
        // `${form.NAME}` likewise only for placement "form".
        if (f !== undefined) return vars.form === undefined ? match : (vars.form.get(f) ?? '');
        if (name === 'apiPathNoSlash') return (vars.apiPath ?? vars.pathname).replace(/^\/+/, '');
        if (q !== undefined) {
          const v = vars.query[q];
          if (v === undefined || v === null) return '';
          return Array.isArray(v) ? v.map(String).join(',') : String(v);
        }
        if (name === 'sortedParams') return vars.sortedParams ? vars.sortedParams() : '';
        if (name === 'sortedQuery') return vars.sortedQuery ? vars.sortedQuery() : '';
        if (name === 'apiPath') return vars.apiPath ?? vars.pathname;
        return String(vars[name as 'method' | 'url' | 'path' | 'pathname' | 'body' | 'timestamp']);
      },
    );
}

/**
 * Serialize query params with the repeated-key form for arrays
 * (`columns=a&columns=b`), which is OpenAPI's `explode: true` default, rather
 * than axios's bracketed `columns[]=a`. Scalars are encoded exactly as axios
 * would encode them; null and undefined are dropped rather than sent as the
 * strings "null"/"undefined".
 *
 * An object, or an object inside an array, is written in the PHP bracket form
 * that OpenAPI calls `style: deepObject`: `page: { number: 1 }` becomes
 * `page[number]=1`, and `filter: [{ key: 'status', op: 'in', value: ['a',
 * 'b'] }]` becomes `filter[0][key]=status&filter[0][op]=in&
 * filter[0][value][0]=a&filter[0][value][1]=b`. Xentral (and most PHP and
 * Laravel APIs) take filters and pages only in that shape and answer anything
 * else with "filter must be an array". Before this an object went out as the
 * text "[object Object]", so no working request depends on the old output.
 * Byte for byte what axios itself sends for such a value: brackets are
 * percent-encoded like the rest of a key, and PHP decodes the name before it
 * reads the brackets.
 */
export function serializeRepeatedParams(
  params: Record<string, unknown>,
): string {
  return serializeParams(params, '+');
}

/**
 * serializeRepeatedParams with a space written as `%20` instead of `+`. Only
 * used for a request that asks for it (`querySpaces: '%20'`).
 */
export function serializeRepeatedParamsSpaces20(
  params: Record<string, unknown>,
): string {
  return serializeParams(params, '%20');
}

function serializeParams(
  params: Record<string, unknown>,
  spaces: '+' | '%20',
): string {
  return flattenParams(params)
    .map(([k, v]) => `${encodeQueryComponent(k, spaces)}=${encodeQueryComponent(v, spaces)}`)
    .join('&');
}

/**
 * The key/value pairs serializeParams writes, in order and before
 * percent-encoding (see serializeRepeatedParams for the shapes).
 */
function flattenParams(params: Record<string, unknown>): Array<[string, string]> {
  const parts: Array<[string, string]> = [];
  const push = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    parts.push([key, String(value)]);
  };
  // Every level below the top one is indexed: `k[0]`, `k[name]`.
  const pushNested = (key: string, value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach((v, i) => pushNested(`${key}[${i}]`, v));
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        pushNested(`${key}[${k}]`, v);
      }
    } else {
      push(key, value);
    }
  };
  const isNested = (v: unknown) => v !== null && typeof v === 'object';
  for (const [key, value] of Object.entries(params ?? {})) {
    if (Array.isArray(value)) {
      // A list of scalars keeps the repeated form (`k=a&k=b`); a member that
      // is itself an object or list is written with its index.
      value.forEach((v, i) => (isNested(v) ? pushNested(`${key}[${i}]`, v) : push(key, v)));
    } else if (isNested(value)) {
      pushNested(key, value);
    } else {
      push(key, value);
    }
  }
  return parts;
}

/**
 * Case-insensitive presence check for an HTTP header. Header names are
 * case-insensitive per RFC 9110, so an adapter writing "content-type" must
 * count as having set "Content-Type".
 */
function hasHeader(
  headers: Record<string, unknown> | undefined,
  name: string,
): boolean {
  if (!headers) return false;
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === wanted);
}

/**
 * Join a connector baseUrl and an (already path-interpolated) endpoint path
 * with exactly one slash at the seam. A baseUrl saved with a trailing slash
 * (e.g. "https://api.example.com/v3.1/") combined with a leading-slash path
 * ("/Users/me") previously produced a double slash ("…/v3.1//Users/me"),
 * which several APIs answer with 404 or 500 even on otherwise-valid requests.
 * An empty path leaves the baseUrl untouched.
 */
function joinBaseAndPath(baseUrl: string, path: string): string {
  if (!path) return baseUrl;
  return `${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/**
 * Emit a mapped body value as flat key/value pairs using PHP-style bracket
 * notation for nested objects and arrays, e.g.
 *   fields: { TITLE: 'x', TAGS: ['a', 'b'] }
 *     → fields[TITLE]=x, fields[TAGS][0]=a, fields[TAGS][1]=b
 *
 * The form encoders (application/x-www-form-urlencoded and multipart/form-data)
 * cannot carry a nested object directly; the previous `String(value)` coercion
 * turned objects into the literal string "[object Object]", which APIs that
 * expect bracketed params — Bitrix24 and most PHP backends — reject with a
 * "value does not match parameter" error. Primitives are emitted as-is;
 * null/undefined are skipped so absent optional fields don't send empty keys.
 */
/**
 * Yield top-level (key, value) entries for a form body, expanding a special
 * `__spread` key: its object value's own entries are hoisted to the top level
 * instead of being nested under the literal `__spread` key.
 *
 * This lets a generic, method-agnostic tool (e.g. Bitrix24's `bitrix24_call`)
 * forward an arbitrary caller-supplied params object as the request body's
 * top-level fields — `{filter:{...}, taskId:1}` becomes `filter[...]=` and
 * `taskId=1`, NOT `params[filter][...]` / `params[taskId]` which the previous
 * `{params:$params}` mapping produced and the upstream API rejected
 * ("Could not find value for parameter {fields}", "Param #0 (taskId)").
 */
function* spreadFormEntries(
  mapped: Record<string, unknown>,
): Generator<[string, unknown]> {
  for (const [k, v] of Object.entries(mapped)) {
    if (
      k === '__spread' &&
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v)
    ) {
      yield* Object.entries(v as Record<string, unknown>);
    } else {
      yield [k, v];
    }
  }
}

function appendFormParam(
  sink: (key: string, value: string) => void,
  key: string,
  value: unknown,
): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => appendFormParam(sink, `${key}[${i}]`, item));
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      appendFormParam(sink, `${key}[${k}]`, v);
    }
    return;
  }
  sink(key, String(value));
}

/**
 * A `{ __file: "<url>" }` wrapper in a form-data bodyMapping entry — the
 * signal that this field must be fetched and attached as a real file part
 * instead of stringified, mirroring the existing __raw/__spread convention.
 */
function isFileMarker(value: unknown): value is { __file: unknown } {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    '__file' in (value as Record<string, unknown>)
  );
}

/** Top-level bodyMapping keys whose template is a `{ __file: ... }` marker. */
function configuredFileKeys(bodyMapping: Record<string, unknown>): Set<string> {
  return new Set(
    Object.entries(bodyMapping)
      .filter(([, template]) => isFileMarker(template))
      .map(([key]) => key),
  );
}

/** A `{ __jsonFile: <template>, __filename?: string }` wrapper in a bodyMapping entry. */
function isJsonFileMarker(
  value: unknown,
): value is { __jsonFile?: unknown; __filename?: unknown } {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    '__jsonFile' in (value as Record<string, unknown>)
  );
}

/** Top-level bodyMapping keys whose template is a `{ __jsonFile: ... }` marker. */
function configuredJsonFileKeys(bodyMapping: Record<string, unknown>): Set<string> {
  if (Array.isArray(bodyMapping)) return new Set();
  return new Set(
    Object.entries(bodyMapping)
      .filter(([, template]) => isJsonFileMarker(template))
      .map(([key]) => key),
  );
}

/**
 * The multipart part for a resolved `__jsonFile` marker: the JSON text of its
 * value (a string is taken as JSON text already), sent as application/json
 * under the marker's `__filename` (default `file.json`). Some APIs only read
 * a document uploaded as a file part, not the same JSON as the request body:
 * Walmart's POST /v3/feeds then reports itemsReceived 0.
 */
function jsonFilePart(marker: { __jsonFile?: unknown; __filename?: unknown }): FetchedFile {
  const value = marker.__jsonFile;
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? {});
  const filename =
    typeof marker.__filename === 'string' && marker.__filename.trim()
      ? sanitizeFilename(marker.__filename)
      : 'file.json';
  return { buffer: Buffer.from(text, 'utf8'), filename, contentType: 'application/json' };
}

/** A `{ __json: <template> }` wrapper in a bodyMapping entry. */
function isJsonMarker(value: unknown): value is { __json?: unknown } {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    '__json' in (value as Record<string, unknown>)
  );
}

/**
 * Replace every top-level field the tool's own bodyMapping wraps in
 * `{ "__json": … }` with the JSON text of its resolved value. Some APIs take
 * a method's arguments as one JSON-encoded form field (Baselinker's
 * `method=getOrders&parameters={"order_id":1}`), which the form encoders
 * would otherwise spell as `parameters[order_id]=1`. Optional arguments the
 * caller left out are dropped before encoding, and a marker whose value
 * resolved to nothing sends `{}`. Only markers written in the mapping count:
 * a caller-supplied `{ "__json": … }` argument stays an ordinary object.
 */
function stringifyJsonMarkers(
  mapped: Record<string, unknown>,
  bodyMapping: Record<string, unknown>,
): void {
  if (Array.isArray(bodyMapping) || Array.isArray(mapped)) return;
  for (const [key, template] of Object.entries(bodyMapping)) {
    if (!isJsonMarker(template)) continue;
    const resolved = mapped[key];
    const inner = isJsonMarker(resolved) ? resolved.__json : undefined;
    mapped[key] = JSON.stringify(inner ?? {});
  }
}

interface FetchedFile {
  buffer: Buffer;
  filename: string;
  contentType: string;
}

/** Lower-cased names of the headers set on a request config. */
function headerNames(headers: AxiosRequestConfig['headers']): string[] {
  return Object.keys(headers ?? {}).map((h) => h.toLowerCase());
}

/**
 * Put a fresh form-data body (and its boundary) on the config before it is
 * sent again: the previous one was drained by the first send.
 */
function rebuildBody(axiosConfig: AxiosRequestConfig, build: (() => unknown) | undefined): void {
  if (!build) return;
  const body = build();
  axiosConfig.data = body;
  if (body instanceof FormData) {
    axiosConfig.headers = withFormDataHeaders(axiosConfig.headers, body);
  }
}

/**
 * The headers of a multipart request: the form's own Content-Type (with its
 * boundary) replaces any other spelling of that header. A connector-wide
 * `Content-Type: application/json` (Walmart's) would otherwise sit next to
 * the form's lower-case `content-type`, and which one goes out is up to the
 * HTTP client.
 */
function withFormDataHeaders(
  headers: AxiosRequestConfig['headers'],
  form: FormData,
): AxiosRequestConfig['headers'] {
  const kept = Object.fromEntries(
    Object.entries((headers ?? {}) as Record<string, unknown>).filter(
      ([name]) => name.toLowerCase() !== 'content-type',
    ),
  );
  return { ...kept, ...form.getHeaders() } as AxiosRequestConfig['headers'];
}

/**
 * The headers of a raw file body: the file's own media type, unless the tool
 * itself declares a Content-Type (already resolved into `headers`). A
 * connector-wide `Content-Type: application/json` would otherwise describe
 * PDF bytes as JSON.
 */
function withBinaryBodyHeaders(
  headers: AxiosRequestConfig['headers'],
  toolHeaders: Record<string, string> | undefined,
  fileContentType: string,
): AxiosRequestConfig['headers'] {
  const all = (headers ?? {}) as Record<string, unknown>;
  if (Object.keys(toolHeaders ?? {}).some((name) => name.toLowerCase() === 'content-type') && hasHeader(all, 'content-type')) {
    return headers;
  }
  const kept = Object.fromEntries(Object.entries(all).filter(([name]) => name.toLowerCase() !== 'content-type'));
  return { ...kept, 'Content-Type': fileContentType || 'application/octet-stream' } as AxiosRequestConfig['headers'];
}

const DEFAULT_MAX_FILE_UPLOAD_BYTES = 10 * 1024 * 1024;

function getMaxFileUploadBytes(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.MAX_FILE_UPLOAD_BYTES);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MAX_FILE_UPLOAD_BYTES;
}

/**
 * Fetch a `__file` URL and return it as a ready-to-attach multipart part.
 *
 * The download itself — SSRF checks on the URL and every redirect, no
 * connector credentials, the size cap, the timeout, non-2xx as an error —
 * is entirely fetchOutbound's job; this only resolves the filename and
 * content-type once the bytes are back.
 */
async function fetchFileForUpload(url: string): Promise<FetchedFile> {
  const result = await fetchOutbound(url, {
    maxBytes: getMaxFileUploadBytes(),
    timeoutMs: 30000,
  });

  const contentType = String(
    result.headers['content-type'] ?? 'application/octet-stream',
  );
  // finalUrl, not the original url: a short link redirecting to
  // /files/report.pdf should name the part after the real file.
  const filename = resolveUploadFilename(result.finalUrl, result.headers);

  return { buffer: result.body, filename, contentType };
}

/**
 * Filename for the attached part: the response's own Content-Disposition
 * wins when present, otherwise the URL's last path segment. Both go through
 * the same sanitizing so neither can inject a path separator or an unsafe
 * character into the multipart part.
 */
function resolveUploadFilename(
  url: string,
  headers: Record<string, unknown>,
): string {
  const fromDisposition = filenameFromContentDisposition(
    String(headers['content-disposition'] ?? ''),
  );
  return fromDisposition ?? filenameFromUrl(url);
}

function sanitizeFilename(name: string): string {
  const cleaned = name.trim().replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned || 'file';
}

function filenameFromUrl(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return 'file';
  }
  const last = pathname.split('/').filter(Boolean).pop() ?? '';
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    /* not validly percent-encoded — sanitize the raw segment instead */
  }
  return sanitizeFilename(decoded);
}

function filenameFromContentDisposition(value: string): string | undefined {
  const match = /filename\*?=(?:"([^"]+)"|([^;]+))/i.exec(value);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return undefined;
  const stripped = raw.replace(/^UTF-8''/i, '');
  let decoded = stripped;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    /* not validly percent-encoded — sanitize the raw value instead */
  }
  return sanitizeFilename(decoded);
}

/**
 * Param names that, if interpolated into a JSON body, can poison the
 * Object.prototype chain after JSON.parse and let an attacker forge
 * application-level booleans (isAdmin, role, etc.).
 */
const FORBIDDEN_PARAM_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Render a JSON body template by substituting ${name} placeholders with
 * properly-encoded values:
 *   - Inside a JSON string ("...${name}..."): the value is coerced to a
 *     string and JSON-string-escaped so it cannot terminate the surrounding
 *     quotes or inject syntax.
 *   - In a free position ({"x": ${name}}): the value is JSON-encoded as a
 *     full JSON value (number/object/array/null/string).
 *
 * Forbidden param names that can pollute Object.prototype are rejected.
 */
/**
 * Placeholders the template references that the call did not provide.
 *
 * Only the names are returned, never a value: the rendered body may contain a
 * credential, because connector env vars are interpolated into the template
 * before the parameters are.
 */
function missingTemplateParams(
  template: string,
  params: Record<string, unknown>,
): string[] {
  const referenced = new Set<string>();
  for (const match of template.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    referenced.add(match[1]);
  }
  return [...referenced].filter((name) => params[name] === undefined);
}

/**
 * Connector settings (`{{NAME}}`) still in a bodyTemplate after the env vars
 * were applied: interpolation keeps the placeholder of a setting that is
 * missing, or empty in a bare JSON slot. Names only, never values.
 */
function unresolvedSettings(template: string): string[] {
  const names = new Set<string>();
  for (const m of template.matchAll(/\{\{\s*([A-Za-z_][\w.]*)\s*\}\}/g)) names.add(m[1]);
  return [...names];
}

/**
 * Render an XML body template (`bodyEncoding: "xml"`): every `${name}` becomes
 * the parameter's value, XML-escaped; a missing one becomes empty. No quoting
 * rules apply, unlike the JSON renderer: the template is markup and the value
 * lands in element text or an attribute either way.
 *
 * A template that uses optional or repeated blocks (`${?name}…${/name}`,
 * `${*items}…${/items}`) is rendered by xml-body-template.util.ts; one that
 * does not is rendered here, as before. `locked` holds values the engine
 * supplies itself (`loginToken`), which win over the call's parameters.
 */
export function renderXmlBodyTemplate(
  template: string,
  params: Record<string, unknown>,
  locked?: Record<string, unknown>,
): string {
  if (hasXmlTemplateBlocks(template)) return renderXmlTemplateBlocks(template, params, locked);
  if (locked) params = { ...params, ...locked };
  return template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return '';
    const value = params[name];
    if (value === undefined || value === null) return '';
    return escapeXmlValue(typeof value === 'object' ? JSON.stringify(value) : String(value));
  });
}

function renderBodyTemplate(
  template: string,
  params: Record<string, unknown>,
): string {
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_PARAM_KEYS.has(key)) {
      throw new Error(
        `bodyTemplate param '${key}' is not allowed (prototype pollution)`,
      );
    }
  }

  return template.replace(
    /(")?\$\{([A-Za-z_][A-Za-z0-9_]*)\}(")?/g,
    (_match, leftQuote: string | undefined, name: string, rightQuote: string | undefined) => {
      const value = params[name];
      const insideString = leftQuote && rightQuote;
      if (insideString) {
        const asString =
          value === undefined || value === null ? '' : String(value);
        const escaped = JSON.stringify(asString).slice(1, -1);
        return `${leftQuote}${escaped}${rightQuote}`;
      }
      if (value === undefined) return 'null';
      return JSON.stringify(value);
    },
  );
}

/**
 * Build the header that carries an OAuth2 access token.
 *
 * Default: `Authorization: <tokenPrefix|Bearer> <token>`. Vendors that expect
 * the token in a custom header (e.g. Amazon SP-API's `x-amz-access-token`)
 * set authConfig.headerName — the raw token is sent there without a prefix,
 * unless tokenPrefix is explicitly configured too.
 */
export function buildOauth2TokenHeader(
  authConfig: Record<string, unknown> | undefined,
  accessToken: string,
): Record<string, string> {
  const headerName = String(authConfig?.headerName ?? 'Authorization');
  // Some vendors use a non-standard prefix (e.g. Zoho: "Zoho-oauthtoken").
  const explicitPrefix = authConfig?.tokenPrefix;
  if (headerName === 'Authorization') {
    return { Authorization: `${String(explicitPrefix ?? 'Bearer')} ${accessToken}` };
  }
  return {
    [headerName]: explicitPrefix
      ? `${String(explicitPrefix)} ${accessToken}`
      : accessToken,
  };
}

/**
 * Inject the bearer header (and any extraHeaders) for a LOGIN_TOKEN connector.
 * Both the main header and extraHeaders support `${token}` / `${aud}` placeholders,
 * and `${uuid}`: a new random UUID for every request (Walmart wants a fresh
 * WM_QOS.CORRELATION_ID on each call).
 *
 * With `tokenPlacement: "body"` the token travels in the request body (Fnac
 * Darty: an attribute of every XML request), so the token header is not
 * sent. extraHeaders, which the adapter wrote out itself, still are.
 */
export function injectLoginTokenHeaders(
  axiosConfig: AxiosRequestConfig,
  authConfig: LoginTokenAuthConfig,
  token: string,
  aud?: string,
): string | undefined {
  const headerName = authConfig.headerName || 'Authorization';
  const headerTemplate = authConfig.headerTemplate || 'Bearer ${token}';
  const interpolate = loginTokenHeaderInterpolator(token, aud);
  const replaced = loginTokenHeaderCollision(axiosConfig.headers, authConfig);

  const current = (axiosConfig.headers ?? {}) as Record<string, unknown>;
  // The token header wins over a connector header of the same name, in any
  // spelling (axios would otherwise keep whichever came last).
  const others = Object.fromEntries(
    Object.entries(current).filter(([name]) => name.toLowerCase() !== headerName.toLowerCase()),
  );
  // Built with Object.fromEntries (own properties only): header names come
  // from the connector's configuration and must never reach the prototype.
  // Later entries win, as before: the token header over a connector header,
  // extraHeaders over both.
  const base: [string, unknown][] =
    authConfig.tokenPlacement === 'body'
      ? Object.entries(current)
      : [...Object.entries(others), [headerName, interpolate(headerTemplate)]];
  const extra = Object.entries(authConfig.extraHeaders || {}).map(
    ([k, v]): [string, unknown] => [k, interpolate(String(v))],
  );
  axiosConfig.headers = Object.fromEntries([
    ...base,
    ...extra,
  ]) as AxiosRequestConfig['headers'];
  return replaced;
}

/**
 * The name of a header already on the request (set on the connector or the
 * tool) that the Login → Token header would replace, matched without regard
 * to case. Undefined with `tokenPlacement: "body"` (no token header) or when
 * nothing collides.
 */
export function loginTokenHeaderCollision(
  headers: AxiosRequestConfig['headers'] | Record<string, unknown> | undefined,
  authConfig: LoginTokenAuthConfig | undefined,
): string | undefined {
  if (!headers || typeof headers !== 'object' || authConfig?.tokenPlacement === 'body') return undefined;
  const wanted = (authConfig?.headerName || 'Authorization').toLowerCase();
  return Object.keys(headers).find((name) => name.toLowerCase() === wanted);
}

/**
 * Add a hint to a refused call (HTTP 401/403, or an errorWhen rule that gave
 * one) of a Login → Token connector whose token header replaced a connector
 * header of the same name: the API may have needed that header. A hint the
 * error already carries (a failed login's own) is kept, with this one added.
 */
export function withLoginHeaderCollisionHint(error: unknown, collision: string | undefined): unknown {
  if (!collision || !error || typeof error !== 'object') return error;
  const e = error as { response?: { status?: unknown }; status?: unknown; hint?: unknown };
  const status = error instanceof ResponseBodyError ? error.status : e.response?.status;
  if (status !== 401 && status !== 403) return error;
  const note =
    `The connector sets a "${collision}" header, and the Login → Token header (authConfig.headerName, default Authorization) replaces it on every call. ` +
    'If the API needs that header as well, send the token in another header (headerName / headerTemplate), or move the value to the headers for the login request when only the login needs it.';
  e.hint = typeof e.hint === 'string' && e.hint ? `${e.hint} ${note}` : note;
  return error;
}

/**
 * Add a hint to a 401 of an OAuth 2 connector that was authorized in the
 * browser (authorization code) but holds no refresh token: the provider did
 * not issue one, so the access token cannot be renewed and the call fails as
 * soon as it expires, with only the provider's bare "token expired". Many
 * providers issue a refresh token only for a scope such as `offline_access`.
 */
export function withNoRefreshTokenHint(
  error: unknown,
  authType: string | undefined,
  authConfig: Record<string, unknown> | undefined,
): unknown {
  if (authType !== 'OAUTH2' || !authConfig || !error || typeof error !== 'object') return error;
  if (!authConfig.authorizationUrl || !authConfig.tokenUrl || canRenewToken(authConfig)) return error;
  const e = error as { response?: { status?: unknown }; hint?: unknown };
  const status = error instanceof ResponseBodyError ? error.status : e.response?.status;
  if (status !== 401) return error;
  const note =
    'The provider issued no refresh token when this connector was authorized, so its access token cannot be renewed ' +
    'and calls fail once it expires. Authorize the connector again (Authorize with Provider on its page in AnythingMCP). ' +
    "To stay signed in, add the scope the provider needs for refresh tokens (often offline_access) to the connector's scopes before authorizing.";
  e.hint = typeof e.hint === 'string' && e.hint ? `${e.hint} ${note}` : note;
  return error;
}

/**
 * Whether a failed call says, in its body, that the token was refused: an
 * `errorWhen` rule with status 401 matched a 2xx answer (the error is then a
 * ResponseBodyError), or matches the body of an HTTP error answer. Fnac Darty
 * answers an expired token with an XML `<error code="ERR_098">` and no 401.
 * Used only when the connector sets `authConfig.refreshOnBody401`.
 */
export function bodyReports401(error: unknown, errorWhen: unknown): boolean {
  if (error instanceof ResponseBodyError) return error.status === 401;
  if (!(error instanceof AxiosError) || !error.response) return false;
  try {
    assertNoResponseBodyError(
      parseXmlBody(error.response as { data: unknown; headers?: Record<string, unknown> }),
      errorWhen,
    );
  } catch (matched) {
    return matched instanceof ResponseBodyError && matched.status === 401;
  }
  return false;
}

/**
 * Walk a parsed JSON value and reject any explicit __proto__ / constructor /
 * prototype keys. Catches injections that survived interpolation (e.g. a
 * pre-baked malicious template).
 */
function assertNoPrototypePollution(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoPrototypePollution(item);
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PARAM_KEYS.has(key)) {
      throw new Error(
        `bodyTemplate produced forbidden key '${key}' (prototype pollution)`,
      );
    }
    assertNoPrototypePollution((value as Record<string, unknown>)[key]);
  }
}

/**
 * When a request goes through the web-unblocker, a failure can come from the
 * target or from the unblocker itself, and the two need different responses:
 * one is the customer's credentials or the vendor being down, the other is
 * ours.
 *
 * Proxy mode says which, but only in headers — the body is always the same
 * sentence, "There is a downloading problem which might be temporary. Retry in
 * N seconds from 'Retry-After' header." We were discarding the headers, so
 * every proxy-side failure reached the operator as an unattributed 520.
 *
 * That cost real time: deutsche-bahn and etsy both showed up as "520 Server
 * Error" for weeks. The headers said `/download/website-ban` all along, and
 * calling /v1/extract directly with the same key added the part that actually
 * mattered — residential IPs need the account to pass KYC.
 *
 * zyte-request-id is included because it is the first thing Zyte support asks
 * for, and it is not recoverable after the fact.
 */
/**
 * JSON-RPC servers (Odoo's /jsonrpc, Zabbix's api_jsonrpc.php) answer an
 * error with HTTP 200 and an `error` member instead of `result`. Passed on as
 * a body, such a call was logged as a success and the model had to notice the
 * error itself; a connector test passed with a wrong key. Raise it instead,
 * with the server's own message (Odoo puts the useful part in
 * error.data.message, Zabbix in error.data) and without the traceback.
 */
export class JsonRpcError extends Error {
  constructor(
    message: string,
    readonly code: unknown,
  ) {
    super(message);
    this.name = 'JsonRpcError';
  }
}

export function assertNotJsonRpcError(body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const envelope = body as { jsonrpc?: unknown; error?: unknown; result?: unknown };
  if (typeof envelope.jsonrpc !== 'string') return;
  if (!envelope.error || typeof envelope.error !== 'object') return;
  if (envelope.result !== undefined) return;
  const error = envelope.error as { code?: unknown; message?: unknown; data?: unknown };
  const data = error.data as { message?: unknown; name?: unknown } | string | undefined;
  const detail =
    typeof data === 'string'
      ? data
      : data && typeof data === 'object' && typeof data.message === 'string'
        ? data.message
        : undefined;
  const head = typeof error.message === 'string' && error.message ? error.message : 'JSON-RPC error';
  const text = detail && detail !== head ? `${head}: ${detail}` : head;
  throw new JsonRpcError(
    `JSON-RPC error${error.code !== undefined ? ` ${String(error.code)}` : ''}: ${text.slice(0, 1000)}`,
    error.code,
  );
}

export function restateProxyError(error: unknown): unknown {
  if (!(error instanceof AxiosError) || !error.response) return error;
  const headers = error.response.headers as Record<string, unknown> | undefined;
  const get = (name: string): string | undefined => {
    const v = headers?.[name] ?? headers?.[name.toLowerCase()];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };
  const type = get('zyte-error-type');
  if (!type) return error;

  const title = get('zyte-error-title') ?? 'Proxy error';
  const requestId = get('zyte-request-id');
  const hint = PROXY_ERROR_HINTS[type];

  error.message =
    `Web-unblocker: ${title} (${type})` +
    (hint ? ` — ${hint}` : '') +
    (requestId ? ` [zyte-request-id ${requestId}]` : '');
  return error;
}

/**
 * Only the types we have actually seen in production, each said in terms of
 * what to do about it. An unknown type still gets its name and request id,
 * which is enough to look up.
 */
const PROXY_ERROR_HINTS: Record<string, string> = {
  '/download/website-ban':
    'the unblocker could not get past the site from a datacenter IP. This is the unblocker, not your credentials',
  '/download/temporary-error':
    'the unblocker could not fetch the page. It reports this as temporary, so check whether it persists before treating it as a block',
  '/auth/account-suspended':
    'the web-unblocker account is suspended — this is an operator problem, not a connector one',
  '/limits/over-user-limit':
    'the web-unblocker account is over its limit',
};

/**
 * Turn an XML response body into a plain object so response mapping and the
 * MCP client get structured data rather than a string of markup.
 *
 * Deutsche Bahn's official Timetables API answers only in XML, and it is not
 * alone among German public-sector APIs. Attributes are hoisted next to child
 * elements without a prefix (`<s id="1"><tl c="ICE"/></s>` → `{ s: { id: "1",
 * tl: { c: "ICE" } } }`), which is what a JMESPath mapping wants to address.
 * Anything that is not declared as XML, or fails to parse, is returned as
 * axios delivered it — a JSON API is never touched.
 */
export function parseXmlBody(response: {
  data: unknown;
  headers?: Record<string, unknown>;
}): unknown {
  const { data } = response;
  if (typeof data !== 'string') return data;
  if (!isXmlContentType(response.headers?.['content-type'])) return data;
  try {
    const parsed = xmlParser.parse(data);
    // fast-xml-parser hands back an empty object for non-XML text; keep the
    // original so a mislabelled body is still visible to the caller.
    return parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0
      ? parsed
      : data;
  } catch {
    return data;
  }
}
