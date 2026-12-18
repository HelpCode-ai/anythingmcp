#!/usr/bin/env node
/**
 * Validates every adapter JSON under packages/backend/src/adapters/ against
 * the quality gate that protects the catalog from low-effort connectors.
 *
 * Exits with code 0 if all adapters pass, 1 if any fail.
 *
 * Hard gates (fail CI): required fields, filename/slug agreement, supported
 * connector and authentication types, a non-empty tools array, and GraphQL
 * tools whose variables the engine would drop (rule graphql-variables).
 *
 * Soft warnings (printed with --warn, but do not fail CI): short instructions,
 * unprefixed tool names, short tool descriptions, missing parameter
 * descriptions, and leftover TODO markers from the scaffolder.
 * Environment-reference checks are also informational because
 * some adapters document values supplied as tool parameters.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const DEFAULT_ADAPTERS_DIR = join(REPO_ROOT, 'packages/backend/src/adapters');
export const REGIONS = [
  'de', 'gb', 'intl', 'br', 'in', 'jp', 'ng',
  'it', 'es', 'fr', 'nl', 'be', 'ch', 'se', 'dk',
  'no', 'fi', 'cz', 'pl', 'ro', 'eg',
];
const ALLOWED_CONNECTOR_TYPES = new Set(['REST', 'GRAPHQL', 'SOAP', 'MCP', 'DATABASE', 'ODATA', 'EMAIL', 'LOGIN_TOKEN', 'FILE_SEARCH']);
export const ALLOWED_AUTH_TYPES = new Set(['NONE', 'API_KEY', 'BEARER_TOKEN', 'BASIC', 'BASIC_AUTH', 'OAUTH2', 'OAUTH1', 'LOGIN_TOKEN', 'QUERY_AUTH', 'CONNECTION_STRING', 'HMAC']);
const REQUIRED_TOP_LEVEL = ['slug', 'name', 'description', 'region', 'category', 'icon', 'docsUrl', 'requiredEnvVars', 'connector', 'tools'];
const MIN_INSTRUCTIONS_LEN = 800;
const MIN_TOOL_DESCRIPTION_LEN = 60;

const error = (rule, path, message, fix, docs) => ({ rule, path, message, fix, docs });
const warning = (rule, path, message) => ({ rule, path, message });

export function collectAdapters(root = DEFAULT_ADAPTERS_DIR, stat = statSync) {
  return REGIONS.flatMap((region) => {
    const regionPath = join(root, region);
    let entries;
    try {
      entries = readdirSync(regionPath);
    } catch {
      return [];
    }
    return entries
      .filter((file) => file.endsWith('.json'))
      .map((file) => ({ region, file, fullPath: join(regionPath, file) }))
      .filter(({ fullPath }) => {
        try {
          return stat(fullPath).isFile();
        } catch {
          return true;
        }
      });
  });
}

/** Read and parse one adapter, keeping filesystem and syntax failures distinct. */
export function loadAdapter(file, readFile = readFileSync) {
  let raw;
  try {
    raw = readFile(file, 'utf8');
  } catch (e) {
    return {
      ok: false,
      error: error('json-read', '$', `unable to read adapter file — ${e.message}`, 'Check that the file path exists and that file permissions allow it to be read.', 'adapter-file-errors'),
      errors: [error('json-read', '$', `unable to read adapter file — ${e.message}`, 'Check that the file path exists and that file permissions allow it to be read.', 'adapter-file-errors')],
      warnings: [],
    };
  }
  try {
    return { ok: true, adapter: JSON.parse(raw), errors: [], warnings: [] };
  } catch (e) {
    const parseError = error('json-parse', '$', `invalid JSON — ${e.message}`, 'Fix the JSON syntax and validate it before running the catalog gate.', 'adapter-file-errors');
    return {
      ok: false,
      error: parseError,
      errors: [parseError],
      warnings: [],
    };
  }
}

export function adapterResult(loaded, file, region) {
  if (!loaded.ok) return { region, file, errors: [loaded.error], warnings: loaded.warnings };
  if (!loaded.adapter || typeof loaded.adapter !== 'object' || Array.isArray(loaded.adapter)) {
    return {
      region, file,
      errors: [error('adapter-envelope', '$', 'adapter JSON must be a JSON object', 'Wrap the adapter definition in a JSON object with the required fields.', 'adapter-envelope')],
      warnings: [],
    };
  }
  return { region, file, ...validateAdapter(loaded.adapter, file, region) };
}

/** The variables the user enters: required and optional. */
function declaredVars(adapter) {
  return [...(adapter.requiredEnvVars || []), ...(Array.isArray(adapter.optionalEnvVars) ? adapter.optionalEnvVars : [])];
}

// `{{VAR}}` is resolved into auth/base URL/headers; `${VAR}` inside a tool's
// mapping reads the same connector variable at call time (and leaves an
// endpoint header out when it is empty, which is how an optional key works).
function isPlaceholderReferenced(envVar, adapter) {
  const json = JSON.stringify(adapter);
  if (json.includes(`{{${envVar}}}`) || json.includes(`\${${envVar}}`)) return true;
  // A tool parameter left out takes the variable named in envDefaults.
  if ((adapter.tools || []).some((tool) => Object.values(tool?.endpointMapping?.envDefaults || {}).includes(envVar))) return true;
  // A tool parameter limited to the values the variable lists (envAllowlist).
  if ((adapter.tools || []).some((tool) => Object.values(tool?.endpointMapping?.envAllowlist || {}).some((rule) => (typeof rule === 'string' ? rule : rule?.variable) === envVar))) return true;
  // A list tool cut to the entries the variable lists (envAllowlistResponse).
  if ((adapter.tools || []).some((tool) => responseAllowlistEntries(tool).some((rule) => rule?.variable === envVar))) return true;
  // A bearer-token renewal names its optional variables instead of using
  // placeholders (see bearer-token-renewal.service.ts); configIdVar is the
  // Meta Unified Login configuration the sign-in reads (meta-login.util.ts).
  const renewal = adapter.connector?.authConfig?.tokenRenewal;
  return !!renewal && [renewal.appIdVar, renewal.appSecretVar, renewal.pageIdVar, renewal.configIdVar].includes(envVar);
}

/**
 * LOGIN_TOKEN logins that take HTTP Basic credentials (Wazuh) set
 * loginBasicAuth: true. LoginTokenService builds the header itself and refuses
 * the same combinations, so a bad adapter fails here instead of at sign-in.
 */
export function loginBasicAuthProblems(connector) {
  const cfg = connector?.authConfig;
  if (!cfg || typeof cfg !== 'object' || cfg.loginBasicAuth === undefined) return [];
  if (connector.authType !== 'LOGIN_TOKEN') return ['loginBasicAuth only applies to LOGIN_TOKEN authentication'];
  if (typeof cfg.loginBasicAuth !== 'boolean') return ['loginBasicAuth must be true or false'];
  if (!cfg.loginBasicAuth) return [];
  const problems = [];
  for (const field of ['username', 'password']) {
    if (typeof cfg[field] !== 'string' || !cfg[field].trim()) problems.push(`loginBasicAuth needs authConfig.${field}`);
  }
  if (cfg.signedJwt !== undefined) problems.push('loginBasicAuth cannot be combined with signedJwt');
  if (cfg.passwordHashing && cfg.passwordHashing.scheme !== 'none') problems.push('loginBasicAuth sends the password as is and cannot be combined with passwordHashing');
  const headers = cfg.loginHeaders && typeof cfg.loginHeaders === 'object' ? Object.keys(cfg.loginHeaders) : [];
  if (headers.some((h) => h.toLowerCase() === 'authorization')) problems.push('loginBasicAuth sets the login Authorization header itself; remove Authorization from loginHeaders');
  const outputParam = cfg.passwordHashing?.outputParam || 'passwordHashed';
  const body = JSON.stringify([cfg.loginBody ?? null, cfg.loginBodyTemplate ?? null, cfg.loginHeaders ?? null]);
  for (const name of new Set(['password', 'passwordHashed', outputParam])) {
    if (body.includes(`${'$'}{${name}}`)) problems.push(`loginBasicAuth sends the password in the header only; remove ${'$'}{${name}} from the login body and headers`);
  }
  return problems;
}

/**
 * LOGIN_TOKEN for XML APIs (Fnac Darty): a login sent and answered in XML
 * (`loginBodyFormat`, `loginResponseFormat`), the token placed in the request
 * body as the `loginToken` placeholder instead of a header
 * (`tokenPlacement: "body"`), and a re-login when the body reports a refused
 * token (`refreshOnBody401`). Each is opt-in; this catches a combination the
 * engine would run without doing what the adapter meant.
 */
const LOGIN_TOKEN_PLACEHOLDER = '$' + '{loginToken}';
const LOGIN_AUD_PLACEHOLDER = '$' + '{loginAud}';
const LOGIN_TOKEN_MAPPING = '"$' + 'loginToken"';
const LOGIN_AUD_MAPPING = '"$' + 'loginAud"';

/** True when a tool body template or bodyMapping carries `needle`. */
function bodyCarries(tools, needle) {
  return tools.some((tool) => {
    const mapping = tool?.endpointMapping;
    const template = typeof mapping?.bodyTemplate === 'string' ? mapping.bodyTemplate : '';
    const body = mapping?.bodyMapping === undefined ? '' : JSON.stringify(mapping.bodyMapping);
    return template.includes(needle) || body.includes(needle);
  });
}

export function loginTokenXmlProblems(adapter) {
  const connector = adapter?.connector;
  const cfg = connector?.authConfig;
  const tools = Array.isArray(adapter?.tools) ? adapter.tools : [];
  const usesLoginToken = bodyCarries(tools, LOGIN_TOKEN_PLACEHOLDER) || bodyCarries(tools, LOGIN_TOKEN_MAPPING);
  const usesLoginAud = bodyCarries(tools, LOGIN_AUD_PLACEHOLDER) || bodyCarries(tools, LOGIN_AUD_MAPPING);
  const problems = [];
  const fields = ['loginBodyFormat', 'loginResponseFormat', 'tokenPlacement', 'refreshOnBody401'];
  const set = cfg && typeof cfg === 'object' ? fields.filter((f) => cfg[f] !== undefined) : [];
  if (connector?.authType !== 'LOGIN_TOKEN') {
    for (const f of set) problems.push(`${f} only applies to LOGIN_TOKEN authentication`);
    if (usesLoginToken) problems.push(`${LOGIN_TOKEN_PLACEHOLDER} in a bodyTemplate needs LOGIN_TOKEN authentication with tokenPlacement: "body"`);
    if (usesLoginAud) problems.push(`${LOGIN_AUD_PLACEHOLDER} in a body needs LOGIN_TOKEN authentication with tokenPlacement: "body"`);
    return problems;
  }
  if (!cfg || typeof cfg !== 'object') return problems;
  if (cfg.loginBodyFormat !== undefined) {
    if (cfg.loginBodyFormat !== 'xml') problems.push('loginBodyFormat must be "xml"');
    else if (typeof cfg.loginBody !== 'string') problems.push('loginBodyFormat: "xml" needs loginBody to be the XML document as a string');
  }
  if (cfg.loginResponseFormat !== undefined && cfg.loginResponseFormat !== 'xml') problems.push('loginResponseFormat must be "xml"');
  if (cfg.tokenPlacement !== undefined && !['header', 'body'].includes(cfg.tokenPlacement)) problems.push('tokenPlacement must be "header" or "body"');
  if (cfg.audSecret !== undefined) {
    if (typeof cfg.audSecret !== 'boolean') problems.push('audSecret must be true or false');
    else if (cfg.audSecret && !(typeof cfg.audJsonPath === 'string' && cfg.audJsonPath.trim()) && !(typeof cfg.aud === 'string' && cfg.aud.trim())) {
      problems.push('audSecret: true protects the second login value, so authConfig.audJsonPath or authConfig.aud must name it');
    }
  }
  if (cfg.tokenPlacement === 'body') {
    if (connector.type !== 'REST') problems.push('tokenPlacement: "body" is only supported by REST connectors');
    if (!usesLoginToken) problems.push(`tokenPlacement: "body" sends no token header, so at least one tool's bodyTemplate must contain ${LOGIN_TOKEN_PLACEHOLDER} (or its bodyMapping $loginToken)`);
    if (usesLoginAud && !(typeof cfg.audJsonPath === 'string' && cfg.audJsonPath.trim()) && !(typeof cfg.aud === 'string' && cfg.aud.trim())) {
      problems.push('a body that sends loginAud needs authConfig.audJsonPath or authConfig.aud, the second value from the login');
    }
    for (const f of ['headerName', 'headerTemplate']) {
      if (cfg[f] !== undefined) problems.push(`${f} is not sent with tokenPlacement: "body"; remove it`);
    }
  } else if (usesLoginToken && (cfg.tokenPlacement === undefined || cfg.tokenPlacement === 'header')) {
    problems.push(`${LOGIN_TOKEN_PLACEHOLDER} in a bodyTemplate renders empty without authConfig.tokenPlacement: "body"`);
  }
  if (usesLoginAud && cfg.tokenPlacement !== 'body') {
    problems.push(`${LOGIN_AUD_PLACEHOLDER} in a body renders empty without authConfig.tokenPlacement: "body"`);
  }
  if (cfg.refreshOnBody401 !== undefined) {
    if (typeof cfg.refreshOnBody401 !== 'boolean') problems.push('refreshOnBody401 must be true or false');
    else if (cfg.refreshOnBody401) {
      const rules = connector.config?.errorWhen;
      const list = rules === undefined ? [] : Array.isArray(rules) ? rules : [rules];
      if (!list.some((r) => r && typeof r === 'object' && r.status === 401)) problems.push('refreshOnBody401 needs a connector.config.errorWhen rule with status 401 that recognises the refused token');
    }
  }
  return problems;
}

const LOGIN_TOKEN_SOURCES = ['body', 'cookie', 'header'];

/**
 * LOGIN_TOKEN reads the token from the login answer's body (default), a
 * cookie or, with tokenSource "header", a response header named by
 * tokenHeaderName (Ceneo answers it in `access_token`). LoginTokenService
 * refuses a header source without a name at sign-in, and reads the body for a
 * source it does not know; both fail here instead.
 */
export function loginTokenSourceProblems(connector) {
  const cfg = connector?.authConfig;
  if (!cfg || typeof cfg !== 'object') return [];
  const problems = [];
  const { tokenSource, tokenHeaderName } = cfg;
  if (tokenSource === undefined && tokenHeaderName === undefined) return problems;
  if (connector.authType !== 'LOGIN_TOKEN') {
    for (const field of ['tokenSource', 'tokenHeaderName']) {
      if (cfg[field] !== undefined) problems.push(`${field} only applies to LOGIN_TOKEN authentication`);
    }
    return problems;
  }
  if (tokenSource !== undefined && !LOGIN_TOKEN_SOURCES.includes(tokenSource)) {
    problems.push(`tokenSource must be one of ${LOGIN_TOKEN_SOURCES.join(', ')}`);
  }
  if (tokenSource === 'header') {
    // RFC 9110 field-name characters: what a response header can be called.
    if (typeof tokenHeaderName !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(tokenHeaderName)) {
      problems.push('tokenSource "header" needs authConfig.tokenHeaderName, the name of the response header that carries the token');
    }
  } else if (tokenHeaderName !== undefined) {
    problems.push('tokenHeaderName is only read with tokenSource "header"');
  }
  return problems;
}

const BLOCK_NAME = '[A-Za-z_][A-Za-z0-9_]*';
const OPTIONAL_BLOCK = new RegExp('^' + BLOCK_NAME + '(?:\\|' + BLOCK_NAME + ')*$');
const REPEATED_BLOCK = new RegExp('^' + BLOCK_NAME + '$');
const BLOCK_OPENERS = { optional: '$' + '{?', repeated: '$' + '{*', close: '$' + '{/' };

/**
 * Optional (`?name` … `/name`) and repeated (`#items` … `/items`) blocks of an
 * XML bodyTemplate, written inside the usual dollar-brace placeholder: each
 * opener names its parameter(s) and has its closing tag, and the mapping is an
 * XML body. The engine stops a call whose template breaks these rules
 * (xml-body-template.util.ts); found here, the adapter never ships.
 */
export function xmlTemplateBlockProblems(endpointMapping) {
  const template = endpointMapping?.bodyTemplate;
  if (typeof template !== 'string') return [];
  if (!template.includes(BLOCK_OPENERS.optional) && !template.includes(BLOCK_OPENERS.repeated)) return [];
  if (endpointMapping.bodyEncoding !== 'xml') return ['optional and repeated blocks need bodyEncoding: "xml"'];
  const problems = [];
  let pos = 0;
  for (;;) {
    const optional = template.indexOf(BLOCK_OPENERS.optional, pos);
    const repeated = template.indexOf(BLOCK_OPENERS.repeated, pos);
    const open = optional === -1 ? repeated : repeated === -1 ? optional : Math.min(optional, repeated);
    if (open === -1) break;
    const kind = template[open + 2];
    const tagEnd = template.indexOf('}', open);
    const expr = tagEnd === -1 ? '' : template.slice(open + 3, tagEnd);
    const opener = BLOCK_OPENERS[kind === '?' ? 'optional' : 'repeated'];
    if (!(kind === '?' ? OPTIONAL_BLOCK : REPEATED_BLOCK).test(expr)) {
      problems.push(`a block opener must name a parameter, as in ${opener}name}`);
      break;
    }
    pos = tagEnd + 1;
  }
  // Every opener has its closing tag: as many closers as openers per name,
  // and never a closer before its opener (blocks nest, also under one name).
  const names = new Set([...template.matchAll(/\$\{[?*]([^}]*)\}/g)].map((m) => m[1]));
  for (const expr of problems.length ? [] : names) {
    const tags = [...template.matchAll(/\$\{([?*/])([^}]*)\}/g)].filter((m) => m[2] === expr);
    let depth = 0;
    for (const tag of tags) {
      depth += tag[1] === '/' ? -1 : 1;
      if (depth < 0) break;
    }
    if (depth !== 0) problems.push(`the block ${expr} is not closed once for every time it is opened (${BLOCK_OPENERS.close}${expr}})`);
  }
  return problems;
}

/**
 * OAUTH2 token answers are read at the top level (RFC 6749). An adapter whose
 * provider wraps the token fields names the wrapper in
 * authConfig.tokenResponsePath, a dotted path of keys ("data"); see
 * token-response.util.ts.
 */
export function tokenResponsePathProblems(connector) {
  const cfg = connector?.authConfig;
  if (!cfg || typeof cfg !== 'object' || cfg.tokenResponsePath === undefined) return [];
  if (connector.authType !== 'OAUTH2') return ['tokenResponsePath only applies to OAUTH2 authentication'];
  const path = cfg.tokenResponsePath;
  if (typeof path !== 'string' || !/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/.test(path)) {
    return ['tokenResponsePath must be a dotted path of keys to the object that holds the token fields, such as "data"'];
  }
  return [];
}

const SIGNATURE_MODES = new Set(['hmac', 'digest']);
const SIGNATURE_PLACEMENTS = new Set(['header', 'query', 'body', 'form']);
const SIGNATURE_ENCODINGS = new Set(['hex', 'base64', 'hex-upper', 'hex-base64']);
const HMAC_ALGORITHMS = new Set(['sha256', 'sha1', 'sha512']);

/**
 * `authConfig.signature` of an HMAC connector: the options added for a plain
 * digest in the JSON body (Temu) and for a nonce in the key with a wrapped
 * header value (SHEIN), and for a signature in a form body with a timestamp
 * in the future (Apaczka). The engine (applyHmacSignature in
 * packages/backend/src/connectors/engines/rest.engine.ts) reads these fields
 * leniently, so a typing mistake here would sign differently without failing:
 * the mistakes are refused at this gate instead. A signed-JWT signature
 * (`signature.jwt`) has its own fields and is not checked here.
 */
export function hmacSignatureProblems(connector) {
  const sig = connector?.authConfig?.signature;
  if (connector?.authType !== 'HMAC' || !sig || typeof sig !== 'object' || Array.isArray(sig) || sig.jwt !== undefined) return [];
  const problems = [];
  const mode = sig.mode ?? 'hmac';
  const placement = sig.placement ?? 'header';
  const template = typeof sig.template === 'string' ? sig.template : '';
  const secret = typeof sig.secret === 'string' ? sig.secret : '';
  const headerTemplate = typeof sig.headerTemplate === 'string' ? sig.headerTemplate : '';
  const usesNonce = (text) => text.includes('${nonce}');

  if (!SIGNATURE_MODES.has(mode)) problems.push('signature.mode must be "hmac" or "digest"');
  if (!SIGNATURE_PLACEMENTS.has(placement)) problems.push('signature.placement must be "header", "query", "body" or "form"');
  if (sig.encoding !== undefined && !SIGNATURE_ENCODINGS.has(sig.encoding)) problems.push('signature.encoding must be "hex", "base64", "hex-upper" or "hex-base64"');
  if (sig.algorithm !== undefined && !HMAC_ALGORITHMS.has(sig.algorithm) && !(sig.algorithm === 'md5' && mode === 'digest')) {
    problems.push(sig.algorithm === 'md5'
      ? 'signature.algorithm "md5" is only accepted with signature.mode "digest"'
      : 'signature.algorithm must be "sha256", "sha1" or "sha512" (or "md5" with signature.mode "digest")');
  }
  if (mode === 'digest') {
    if (!template.trim()) problems.push('signature.mode "digest" needs signature.template: a plain hash has no key, so the template must hold the secret where the vendor puts it');
    if (sig.secret !== undefined) problems.push('signature.mode "digest" does not use signature.secret: put the secret in signature.template');
  }
  if (sig.bodyParams !== undefined) {
    const flat = sig.bodyParams && typeof sig.bodyParams === 'object' && !Array.isArray(sig.bodyParams)
      && Object.values(sig.bodyParams).every((v) => ['string', 'number', 'boolean'].includes(typeof v));
    if (!flat) problems.push('signature.bodyParams must map field names to text, numbers or true/false');
    if (placement !== 'body' && placement !== 'form') problems.push('signature.bodyParams only applies to signature.placement "body" or "form"');
  }
  if (placement === 'body' || placement === 'form') {
    const paramName = sig.paramName ?? 'sign';
    if (sig.bodyParams && typeof sig.bodyParams === 'object' && paramName in sig.bodyParams) problems.push(`signature.bodyParams must not set "${paramName}", the field the signature is written to`);
    if (sig.timestampParam !== undefined && sig.timestampParam === paramName) problems.push('signature.timestampParam and signature.paramName must be different fields');
    if (sig.headerName !== undefined || sig.headerTemplate !== undefined) problems.push(`signature.headerName and signature.headerTemplate do not apply to signature.placement "${placement}"`);
    if (sig.queryParams !== undefined) problems.push(`signature.queryParams does not apply to signature.placement "${placement}": use signature.bodyParams`);
  }
  if (/\$\{form\.[^{}]+\}/.test(template) && placement !== 'form') problems.push('${form.NAME} in signature.template needs signature.placement "form"');
  if (sig.timestampOffsetSeconds !== undefined
    && (!Number.isInteger(sig.timestampOffsetSeconds) || sig.timestampOffsetSeconds < -86400 || sig.timestampOffsetSeconds > 86400)) {
    problems.push('signature.timestampOffsetSeconds must be a whole number of seconds from -86400 to 86400');
  }
  if (sig.nonceLength !== undefined) {
    if (!Number.isInteger(sig.nonceLength) || sig.nonceLength < 1 || sig.nonceLength > 64) problems.push('signature.nonceLength must be a whole number from 1 to 64');
    if (!usesNonce(template) && !usesNonce(secret) && !usesNonce(headerTemplate)) problems.push('signature.nonceLength is set, but ${nonce} is used in neither template, secret nor headerTemplate');
  } else if (usesNonce(template) || usesNonce(secret) || usesNonce(headerTemplate)) {
    problems.push('${nonce} needs signature.nonceLength');
  }
  if (mode === 'digest' && usesNonce(secret)) problems.push('${nonce} in signature.secret has no effect with signature.mode "digest"');
  if (sig.headerTemplate !== undefined) {
    if (!headerTemplate.includes('${signature}')) problems.push('signature.headerTemplate must contain ${signature}');
    if (placement === 'query') problems.push('signature.headerTemplate does not apply to signature.placement "query"');
  }
  return problems;
}

/**
 * Tools of a connector whose signature goes into the form body
 * (`signature.placement: "form"`): each must send a form, so it must be a
 * POST, PUT, PATCH or DELETE whose body (when it has one) is a
 * `bodyMapping` with `bodyEncoding: "form-urlencoded"`. The engine refuses
 * anything else at call time; this finds it before install.
 */
export function hmacFormToolProblems(adapter) {
  const connector = adapter?.connector;
  const sig = connector?.authConfig?.signature;
  if (connector?.authType !== 'HMAC' || !sig || typeof sig !== 'object' || sig.placement !== 'form') return [];
  const problems = [];
  (Array.isArray(adapter.tools) ? adapter.tools : []).forEach((tool, i) => {
    const em = tool?.endpointMapping;
    if (!em || typeof em !== 'object') return;
    const method = String(em.method ?? 'GET').toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      problems.push({ path: `tools[${i}].endpointMapping.method`, problem: `signature.placement "form" signs inside a form body, which a ${method} request does not have` });
    }
    if (em.bodyTemplate !== undefined || (em.bodyMapping !== undefined && em.bodyEncoding !== 'form-urlencoded')) {
      problems.push({ path: `tools[${i}].endpointMapping`, problem: 'signature.placement "form" needs a bodyMapping with bodyEncoding "form-urlencoded"' });
    }
  });
  return problems;
}

const IOP_FIELDS = new Set(['appKey', 'authorizeUrl', 'tokenBaseUrl', 'tokenPath', 'refreshPath', 'authorizeParams', 'tokenResponsePath']);
const IOP_FLOW_PARAMS = new Set(['response_type', 'client_id', 'redirect_uri', 'state']);

/**
 * `authConfig.tokenProvider: "iop"` (Alibaba IOP gateways: Lazada, Miravia,
 * AliExpress seller): the engine obtains and renews the seller's access
 * token (iop-token.service.ts) from the `authConfig.iop` block and signs it
 * into every call. Checked: HMAC only; the authorize page and the token
 * base are https URLs; the token operations are paths; static authorize
 * parameters do not replace the flow's own; an app key is given; the
 * signature is the IOP one the token calls reuse (query placement,
 * upper-case hex, milliseconds, sorted parameters) and carries no
 * access_token of its own. No access-token variable is needed.
 */
export function iopTokenProviderProblems(connector) {
  const cfg = connector?.authConfig;
  if (!cfg || typeof cfg !== 'object' || cfg.tokenProvider !== 'iop') return [];
  if (connector.authType !== 'HMAC') return ['tokenProvider "iop" only applies to HMAC authentication'];
  const iop = cfg.iop;
  if (!iop || typeof iop !== 'object' || Array.isArray(iop)) return ['tokenProvider "iop" needs an authConfig.iop object'];
  const problems = [];
  for (const key of Object.keys(iop)) {
    if (!IOP_FIELDS.has(key)) problems.push(`authConfig.iop.${key} is not a known field (${[...IOP_FIELDS].join(', ')})`);
  }
  for (const key of ['authorizeUrl', 'tokenBaseUrl']) {
    const value = iop[key];
    if (typeof value !== 'string' || !/^https:\/\/[^/\s?#]+/.test(value)) problems.push(`authConfig.iop.${key} must be an https URL`);
    else if (/[?#]/.test(value)) problems.push(`authConfig.iop.${key} must not carry a query or fragment: put static parameters in authorizeParams`);
  }
  for (const key of ['tokenPath', 'refreshPath']) {
    const value = iop[key];
    if (typeof value !== 'string' || !/^\/[^\s?#]*$/.test(value) || value.includes('//')) {
      problems.push(`authConfig.iop.${key} must be a path starting with "/", such as "/auth/token/create"`);
    }
  }
  if (iop.authorizeParams !== undefined) {
    const params = iop.authorizeParams;
    if (!params || typeof params !== 'object' || Array.isArray(params) || !Object.values(params).every((v) => typeof v === 'string')) {
      problems.push('authConfig.iop.authorizeParams must map parameter names to text, such as { "force_auth": "true" }');
    } else {
      for (const key of Object.keys(params)) {
        if (IOP_FLOW_PARAMS.has(key)) problems.push(`authConfig.iop.authorizeParams must not set "${key}": the engine sets it`);
      }
    }
  }
  if (iop.tokenResponsePath !== undefined && (typeof iop.tokenResponsePath !== 'string' || !/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/.test(iop.tokenResponsePath))) {
    problems.push('authConfig.iop.tokenResponsePath must be a dotted path of keys, such as "data"');
  }
  const sig = cfg.signature;
  const statics = sig && typeof sig.queryParams === 'object' && sig.queryParams ? sig.queryParams : {};
  if (iop.appKey !== undefined ? typeof iop.appKey !== 'string' || !iop.appKey.trim() : typeof statics.app_key !== 'string' || !statics.app_key.trim()) {
    problems.push('tokenProvider "iop" needs the app key in authConfig.iop.appKey (or signature.queryParams.app_key)');
  }
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) {
    problems.push('tokenProvider "iop" needs authConfig.signature: the token calls are signed with it');
    return problems;
  }
  if (typeof sig.secret !== 'string' || !sig.secret.trim()) problems.push('tokenProvider "iop" needs signature.secret (the app secret)');
  if (sig.placement !== 'query') problems.push('tokenProvider "iop" needs signature.placement "query"');
  if (sig.encoding !== 'hex-upper') problems.push('tokenProvider "iop" needs signature.encoding "hex-upper"');
  if (sig.timestampFormat !== 'ms') problems.push('tokenProvider "iop" needs signature.timestampFormat "ms"');
  if (typeof sig.template !== 'string' || !sig.template.includes('${sortedParams}')) problems.push('tokenProvider "iop" needs a signature.template with ${sortedParams}');
  if (Object.prototype.hasOwnProperty.call(statics, 'access_token')) {
    problems.push('signature.queryParams must not set access_token with tokenProvider "iop": the provider adds the seller\'s token');
  }
  return problems;
}

const SHEIN_FIELDS = new Set(['appId', 'appSecret', 'authorizeUrl', 'tokenBaseUrl', 'tokenPath']);
const SHEIN_KEY_VARS = ['${openKeyId}', '${secretKey}'];

/**
 * `authConfig.tokenProvider: "shein"` (SHEIN Open Platform): the engine gets
 * the shop's openKeyId and secretKey from SHEIN's store authorization
 * (shein-token.service.ts) and fills them into `${openKeyId}` and
 * `${secretKey}` of the signature block before each call. Checked: HMAC
 * only; the authorize page is an https URL (a hash route is fine, a query is
 * not); the token base is an https URL or one variable; the token operation
 * is a path; the App ID and App Secret are given; the signature is SHEIN's
 * (hex-base64, 5-character nonce in the key and in front of the header,
 * milliseconds, `${openKeyId}&${timestamp}&${pathname}`, the openKeyId in
 * `x-lt-openKeyId`). `${openKeyId}` and `${secretKey}` mean nothing without
 * the provider.
 */
export function sheinTokenProviderProblems(connector) {
  const cfg = connector?.authConfig;
  if (!cfg || typeof cfg !== 'object') return [];
  const sig = cfg.signature && typeof cfg.signature === 'object' && !Array.isArray(cfg.signature) ? cfg.signature : undefined;
  const sigTexts = sig
    ? [sig.secret, sig.template, ...Object.values(sig.extraHeaders && typeof sig.extraHeaders === 'object' ? sig.extraHeaders : {})].filter((v) => typeof v === 'string')
    : [];
  if (cfg.tokenProvider !== 'shein') {
    return sigTexts.some((t) => SHEIN_KEY_VARS.some((v) => t.includes(v)))
      ? ['${openKeyId} and ${secretKey} in the signature need tokenProvider "shein"']
      : [];
  }
  if (connector.authType !== 'HMAC') return ['tokenProvider "shein" only applies to HMAC authentication'];
  const shein = cfg.shein;
  if (!shein || typeof shein !== 'object' || Array.isArray(shein)) return ['tokenProvider "shein" needs an authConfig.shein object'];
  const problems = [];
  for (const key of Object.keys(shein)) {
    if (!SHEIN_FIELDS.has(key)) problems.push(`authConfig.shein.${key} is not a known field (${[...SHEIN_FIELDS].join(', ')})`);
  }
  for (const key of ['appId', 'appSecret']) {
    if (typeof shein[key] !== 'string' || !shein[key].trim()) problems.push(`tokenProvider "shein" needs authConfig.shein.${key}`);
  }
  const authorizeUrl = shein.authorizeUrl;
  if (typeof authorizeUrl !== 'string' || !/^https:\/\/[^/\s?#]+/.test(authorizeUrl)) problems.push('authConfig.shein.authorizeUrl must be an https URL');
  else if (authorizeUrl.includes('?')) problems.push('authConfig.shein.authorizeUrl must not carry a query: the engine adds appid, redirectUrl and state');
  const tokenBaseUrl = shein.tokenBaseUrl;
  if (typeof tokenBaseUrl !== 'string' || !(/^https:\/\/[^/\s?#]+[^\s?#]*$/.test(tokenBaseUrl) || /^\{\{[A-Z0-9_]+\}\}$/.test(tokenBaseUrl))) {
    problems.push('authConfig.shein.tokenBaseUrl must be an https URL without a query, or one variable such as "{{SHEIN_API_HOST}}"');
  }
  const tokenPath = shein.tokenPath;
  if (typeof tokenPath !== 'string' || !/^\/[^\s?#]*$/.test(tokenPath) || tokenPath.includes('//')) {
    problems.push('authConfig.shein.tokenPath must be a path starting with "/", such as "/open-api/auth/get-by-token"');
  }
  if (!sig) {
    problems.push('tokenProvider "shein" needs authConfig.signature: every call is signed with the shop\'s keys');
    return problems;
  }
  const text = (v) => (typeof v === 'string' ? v : '');
  if (sig.encoding !== 'hex-base64') problems.push('tokenProvider "shein" needs signature.encoding "hex-base64"');
  if (sig.nonceLength !== 5) problems.push('tokenProvider "shein" needs signature.nonceLength 5');
  if (sig.timestampFormat !== 'ms') problems.push('tokenProvider "shein" needs signature.timestampFormat "ms"');
  if ((sig.placement ?? 'header') !== 'header') problems.push('tokenProvider "shein" needs the signature in a header');
  if (!text(sig.secret).includes('${secretKey}') || !text(sig.secret).includes('${nonce}')) problems.push('tokenProvider "shein" needs signature.secret "${secretKey}${nonce}"');
  if (text(sig.template) !== '${openKeyId}&${timestamp}&${pathname}') problems.push('tokenProvider "shein" needs signature.template "${openKeyId}&${timestamp}&${pathname}"');
  if (text(sig.headerTemplate) !== '${nonce}${signature}') problems.push('tokenProvider "shein" needs signature.headerTemplate "${nonce}${signature}"');
  const extra = sig.extraHeaders && typeof sig.extraHeaders === 'object' ? sig.extraHeaders : {};
  if (extra['x-lt-openKeyId'] !== '${openKeyId}') problems.push('tokenProvider "shein" needs signature.extraHeaders { "x-lt-openKeyId": "${openKeyId}" }');
  if (/\{\{/.test(text(sig.secret)) || /\{\{/.test(text(sig.template))) problems.push('tokenProvider "shein" takes the shop\'s keys from the authorization, not from variables in signature.secret or signature.template');
  return problems;
}

const BODY_INTEGER_PATH = /^[A-Za-z0-9_$-]+(\[\])?(\.[A-Za-z0-9_$-]+(\[\])?)*$/;

/**
 * 64-bit integers (packages/backend/src/connectors/engines/json-integers.util.ts):
 * `connector.config.largeIntegers: "string"` makes the REST engine read
 * integers outside the safe range of a JSON answer as exact strings, and a
 * tool's `endpointMapping.bodyIntegers` lists body paths whose digit strings
 * go out as number literals. Checked: the value "string" on a REST connector;
 * a non-empty list of paths (`a`, `a[]`, `a[].b`) on a tool with a JSON body,
 * each starting at a field the bodyMapping writes.
 */
export function largeIntegerProblems(adapter) {
  const problems = [];
  const connector = adapter?.connector ?? {};
  const value = connector.config?.largeIntegers;
  if (value !== undefined) {
    if (value !== 'string') problems.push('connector.config.largeIntegers must be "string"');
    if (connector.type !== 'REST') problems.push('connector.config.largeIntegers only applies to REST connectors');
  }
  (Array.isArray(adapter?.tools) ? adapter.tools : []).forEach((tool, i) => {
    const mapping = tool?.endpointMapping;
    if (!mapping || mapping.bodyIntegers === undefined) return;
    const at = `tools[${i}].endpointMapping.bodyIntegers`;
    const list = mapping.bodyIntegers;
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`${at} must be a non-empty list of body paths such as "items[].id"`);
      return;
    }
    if (String(mapping.method ?? '').toUpperCase() === 'GET') problems.push(`${at} needs a tool with a JSON body, not a GET`);
    if (mapping.bodyEncoding !== undefined && mapping.bodyEncoding !== 'json') problems.push(`${at} only applies to a JSON body`);
    const body = mapping.bodyMapping && typeof mapping.bodyMapping === 'object' ? mapping.bodyMapping : undefined;
    for (const path of list) {
      if (typeof path !== 'string' || !BODY_INTEGER_PATH.test(path)) {
        problems.push(`${at}: "${path}" is not a body path such as "items[].id"`);
        continue;
      }
      const first = path.split('.')[0].replace(/\[\]$/, '');
      if (!body || !Object.prototype.hasOwnProperty.call(body, first)) problems.push(`${at}: "${path}" starts at "${first}", which the bodyMapping does not write`);
    }
  });
  return problems;
}

// Leftover marker from `scripts/adapter-new.mjs`. Case-sensitive on purpose:
// real adapters mention "to-do" lists, and only the uppercase word is ours.
const TODO_MARKER = /\bTODO\b/;

/** Walk every string in the adapter and warn where a TODO marker is left. */
function collectTodoMarkers(value, path, warnings) {
  if (typeof value === 'string') {
    if (TODO_MARKER.test(value)) warnings.push(warning('todo-marker', path, `leftover TODO marker at ${path} — finish or remove it before submitting`));
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => collectTodoMarkers(item, `${path}[${i}]`, warnings));
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) collectTodoMarkers(item, path === '$' ? key : `${path}.${key}`, warnings);
  }
}

const GRAPHQL_OPERATION_METHODS = new Set(['query', 'mutation', 'subscription']);

/**
 * The variable definitions of a GraphQL operation, e.g. for
 * `query Q($id: ID!, $first: Int = 20) { … }` →
 * [{ name: 'id', required: true }, { name: 'first', required: false }].
 * Returns [] for an anonymous `{ … }` document. Deliberately dependency-free:
 * a variable definition is `$name: Type [= default] [@directive]`, and a
 * default value cannot contain a `$`, so splitting on `$` is exact enough.
 */
export function graphqlVariableDefinitions(document) {
  const head = /^\s*(?:query|mutation|subscription)\b\s*[A-Za-z_]?\w*\s*\(/.exec(document);
  if (!head) return [];
  let depth = 1;
  let end = head[0].length;
  while (end < document.length && depth > 0) {
    if (document[end] === '(') depth++;
    else if (document[end] === ')') depth--;
    end++;
  }
  return document
    .slice(head[0].length, end - 1)
    .split('$')
    .slice(1)
    .map((def) => {
      const m = /^([A-Za-z_]\w*)\s*:\s*([^=@]*?)\s*(=|@|,|$)/.exec(def.trim());
      if (!m) return null;
      return { name: m[1], required: m[2].trim().endsWith('!') && m[3] !== '=' };
    })
    .filter(Boolean);
}

/**
 * `serverFallbackEnvVars`: optional connector variables the server may
 * provide (packages/backend/src/connectors/server-fallback-vars.util.ts). The
 * backend applies the same rules at call time; checked here so an adapter
 * that breaks one fails in CI instead of silently getting no fallback.
 */
function serverFallbackErrors(adapter) {
  const out = [];
  const map = adapter.serverFallbackEnvVars;
  const path = 'serverFallbackEnvVars';
  if (!map || typeof map !== 'object' || Array.isArray(map) || Object.values(map).some((v) => typeof v !== 'string')) {
    out.push(error('server-fallback-shape', path, 'serverFallbackEnvVars must map a connector variable to a server variable name', 'Use { "MY_API_KEY": "MY_SLUG_PLATFORM_API_KEY" }.', 'adapter-fields'));
    return out;
  }
  const prefix = `${String(adapter.slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_PLATFORM_`;
  const optional = Array.isArray(adapter.optionalEnvVars) ? adapter.optionalEnvVars : [];
  const baseUrl = String(adapter.connector?.baseUrl ?? '');
  if (/\{\{/.test(baseUrl)) {
    out.push(error('server-fallback-base-url', path, 'serverFallbackEnvVars needs a fixed connector.baseUrl: the server value is only sent to that host', 'Remove the fallback, or use a base URL without variables.', 'adapter-fields'));
  }
  const headers = adapter.connector?.headers ?? {};
  for (const [envVar, serverVar] of Object.entries(map)) {
    const at = `${path}.${envVar}`;
    if (!optional.includes(envVar)) out.push(error('server-fallback-optional', at, `"${envVar}" must be in optionalEnvVars: empty is how a connector asks for the server's value`, 'Move the variable to optionalEnvVars.', 'adapter-fields'));
    if (!serverVar.startsWith(prefix) || serverVar.length <= prefix.length || !/^[A-Z0-9_]+$/.test(serverVar)) {
      out.push(error('server-fallback-name', at, `"${serverVar}" must start with ${prefix} (upper case, digits and _)`, `Name the server variable ${prefix}…`, 'adapter-fields'));
    }
    const reference = new RegExp(`\\{\\{\\s*${envVar}\\s*\\}\\}`);
    if (!Object.values(headers).some((v) => typeof v === 'string' && reference.test(v))) {
      out.push(error('server-fallback-header', at, `No connector.headers value references {{${envVar}}}: the fallback only fills headers`, 'Reference the variable in a header, or remove the fallback.', 'adapter-fields'));
    }
    if (reference.test(baseUrl) || reference.test(JSON.stringify(adapter.connector?.authConfig ?? {}))) {
      out.push(error('server-fallback-placement', at, `{{${envVar}}} may only appear in connector.headers`, 'Use the variable in a header only.', 'adapter-fields'));
    }
  }
  return out;
}

const MIN_ENV_OPTIONS = 2;
const MAX_ENV_OPTIONS = 20;
// Connector types whose address variables are cleaned up when saved
// (packages/backend/src/common/url.util.ts, HTTP_CONNECTOR_TYPES).
const ADDRESS_NORMALISED_TYPES = new Set(['REST', 'GRAPHQL', 'SOAP', 'MCP', 'ODATA']);

/**
 * `envVarMeta.<VAR>.options`: a fixed list of choices, shown as a select in
 * the setup form and enforced on every path that writes the variable
 * (packages/backend/src/adapters/env-var-checks.ts). A stored value is
 * compared with the option values as written, so each must be exactly what
 * ends up stored.
 */
function envMetaOptionErrors(adapter, envVar, m, path) {
  const errors = [];
  const rule = 'env-meta-options';
  const docs = 'adapter-fields';
  const at = `${path}.options`;
  const example = '[{ "value": "https://api.example.fr", "label": "France" }, { "value": "https://api.example.es", "label": "Spain" }]';
  const options = m.options;
  if (!Array.isArray(options) || options.length < MIN_ENV_OPTIONS || options.length > MAX_ENV_OPTIONS) {
    errors.push(error(rule, at, `options must be an array of ${MIN_ENV_OPTIONS} to ${MAX_ENV_OPTIONS} choices`, `Use ${example}. A single possible value needs no variable; a longer list is a text field with a pattern.`, docs));
    return errors;
  }
  if (m.secret === true) errors.push(error(rule, at, 'a variable with options cannot be "secret": true: the form shows the choices and the one that is stored', 'Remove "secret": true, or remove options and keep a text field.', docs));
  let pattern;
  if (typeof m.pattern === 'string') { try { pattern = new RegExp(m.pattern); } catch { /* reported by env-meta-pattern */ } }
  const baseUrl = ADDRESS_NORMALISED_TYPES.has(adapter.connector?.type) && typeof adapter.connector?.baseUrl === 'string' ? adapter.connector.baseUrl.trim() : '';
  // As in packages/backend/src/common/base-url-variable.util.ts (LEADING_VAR, SUBDOMAIN_SLOT).
  const startsBaseUrl = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/.exec(baseUrl)?.[1] === envVar;
  const firstHostLabel = [...baseUrl.matchAll(/:\/\/\{\{([A-Za-z0-9_]+)\}\}\./g)].some((slot) => slot[1] === envVar);
  const seen = new Set();
  for (const [i, option] of options.entries()) {
    const here = `${at}[${i}]`;
    if (!option || typeof option !== 'object' || Array.isArray(option)) { errors.push(error(rule, here, 'each option must be an object with a value and a label', `Use ${example}.`, docs)); continue; }
    for (const k of Object.keys(option)) if (k !== 'value' && k !== 'label') errors.push(error(rule, `${here}.${k}`, `Unknown option field "${k}"`, 'An option has exactly two fields: value and label.', docs));
    if (typeof option.label !== 'string' || !option.label.trim()) errors.push(error(rule, `${here}.label`, 'option label must be a non-empty string', 'Set label to what the user picks, e.g. "France".', docs));
    if (typeof option.value !== 'string' || !option.value) { errors.push(error(rule, `${here}.value`, 'option value must be a non-empty string', 'Set value to what is stored and sent, e.g. "https://api.example.fr". Leaving the variable empty is not a choice: make the variable optional instead.', docs)); continue; }
    if (option.value !== option.value.trim()) errors.push(error(rule, `${here}.value`, 'option value starts or ends with a space; submitted values are trimmed, so it could never be chosen', 'Remove the surrounding whitespace.', docs));
    if (seen.has(option.value)) errors.push(error(rule, `${here}.value`, `option value "${option.value}" is listed more than once`, 'Keep each value once; two labels for the same value cannot be told apart once stored.', docs));
    seen.add(option.value);
    if (pattern && !pattern.test(option.value)) errors.push(error(rule, `${here}.value`, `option value "${option.value}" does not match the variable's own pattern`, 'Fix the value or the pattern (or drop the pattern: the options already limit the value).', docs));
    if (startsBaseUrl && !/^https?:\/\/\S+$/i.test(option.value)) errors.push(error(rule, `${here}.value`, `option value "${option.value}" is not a whole URL, but {{${envVar}}} starts connector.baseUrl: it is stored with https:// in front and then no longer equals this option`, 'Write the value with its scheme, e.g. "https://api.example.fr".', docs));
    if (firstHostLabel && !/^[a-z0-9_-]+$/.test(option.value)) errors.push(error(rule, `${here}.value`, `option value "${option.value}" is not a lower-case host label, but {{${envVar}}} is the first label of the host in connector.baseUrl: it is stored as one and then no longer equals this option`, 'Use only the label, in lower case, e.g. "eu".', docs));
  }
  return errors;
}

/**
 * `envVarMeta.<VAR>.default`: what an optional variable is stored as when it
 * is left empty (packages/backend/src/adapters/env-var-meta.ts,
 * envVarDefaults). It is stored and used like a typed value, so it must be
 * one the variable's own checks accept, and never a credential.
 */
function envMetaDefaultErrors(adapter, envVar, m, path) {
  const errors = [];
  const rule = 'env-meta-default';
  const docs = 'adapter-fields';
  const at = `${path}.default`;
  const value = m.default;
  if (typeof value !== 'string' || !value.trim()) {
    errors.push(error(rule, at, 'default must be a non-empty string', 'Set it to the value an empty field stands for, e.g. "login.example.com", or remove it.', docs));
    return errors;
  }
  if (value !== value.trim()) errors.push(error(rule, at, 'default starts or ends with a space; stored values are trimmed', 'Remove the surrounding whitespace.', docs));
  if (/\{\{/.test(value)) errors.push(error(rule, at, 'default must be a literal value, not a {{VARIABLE}}', 'Write the value itself.', docs));
  const optional = Array.isArray(adapter.optionalEnvVars) && adapter.optionalEnvVars.includes(envVar);
  if (!optional || (adapter.requiredEnvVars || []).includes(envVar)) errors.push(error(rule, at, `"${envVar}" has a default but is not an optional variable: a required variable is always typed`, `List "${envVar}" in optionalEnvVars (and not in requiredEnvVars), or remove the default.`, docs));
  if (m.secret === true || m.kind === 'credential') errors.push(error(rule, at, 'a secret or credential cannot have a default: it would be shipped in the catalog and stored for every workspace', 'Remove the default; a key is always entered by its owner.', docs));
  if (typeof m.pattern === 'string') {
    let pattern;
    try { pattern = new RegExp(m.pattern); } catch { /* reported by env-meta-pattern */ }
    if (pattern && !pattern.test(value.trim())) errors.push(error(rule, at, `default "${value}" does not match the variable's own pattern`, 'Fix the default or the pattern: the default is checked like a typed value.', docs));
  }
  if (Array.isArray(m.options) && !m.options.some((o) => o && o.value === value)) errors.push(error(rule, at, `default "${value}" is not one of the variable's options`, 'Use the value of one of the options.', docs));
  return errors;
}

/** True when a `$param` reference is nested somewhere inside an object or array. */
function hasNestedParamRef(value) {
  if (typeof value === 'string') return /^\$[A-Za-z_]/.test(value);
  if (Array.isArray(value)) return value.some(hasNestedParamRef);
  if (value && typeof value === 'object') return Object.values(value).some(hasNestedParamRef);
  return false;
}

/**
 * `endpointMapping.envDefaults` fills a parameter the caller left out from a
 * connector variable: `{ "chat_id": "TELEGRAM_DEFAULT_CHAT_ID" }`. The
 * parameter must be one the tool has and does not require (a required one is
 * never left out), the variable one the adapter declares or looks up, and
 * never a secret: its value is sent as a plain argument and shows in the log.
 */
function envDefaultErrors(adapter, tool, base) {
  const defaults = tool.endpointMapping?.envDefaults;
  if (defaults === undefined) return [];
  const rule = 'env-defaults';
  const at = `${base}.endpointMapping.envDefaults`;
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) {
    return [error(rule, at, 'envDefaults must map a tool parameter to a variable name', 'Use { "chat_id": "TELEGRAM_DEFAULT_CHAT_ID" }.', 'tools')];
  }
  const errors = [];
  const params = tool.parameters?.properties ?? {};
  const required = Array.isArray(tool.parameters?.required) ? tool.parameters.required : [];
  const known = new Set([...declaredVars(adapter), ...Object.keys(adapter.derivedEnvVars ?? {})]);
  for (const [param, variable] of Object.entries(defaults)) {
    if (!(param in params)) errors.push(error(rule, `${at}.${param}`, `tool "${tool.name}" has no parameter "${param}"`, 'Name a parameter the tool declares.', 'tools'));
    else if (required.includes(param)) errors.push(error(rule, `${at}.${param}`, `parameter "${param}" of tool "${tool.name}" is required, so its default is never used`, 'Remove it from "required", and say in its description what leaving it out does.', 'tools'));
    const secret = adapter.envVarMeta?.[variable]?.secret === true || adapter.envVarMeta?.[variable]?.kind === 'credential';
    if (typeof variable !== 'string' || !known.has(variable) || secret) errors.push(error(rule, `${at}.${param}`, `"${variable}" is not a non-secret variable of this adapter`, 'Name a setting the adapter declares in requiredEnvVars or optionalEnvVars; a secret is never used as a default.', 'tools'));
  }
  return errors;
}

/**
 * `endpointMapping.envAllowlist` limits a parameter to the values a connector
 * variable lists (comma-separated): `{ "property_id": "GA4_PROPERTY_IDS" }`, or
 * `{ "property_id": { "variable": "GA4_PROPERTY_IDS", "normalize": "digits" } }`.
 * A single value is also the default, so the parameter must be one the tool
 * has and does not require, unless the rule sets `"fill": false` (a write that
 * must always name its target keeps the parameter required); the variable must be one the adapter declares and
 * never a secret, since the allowed values are named in errors and logs
 * (packages/backend/src/common/env-allowlist.util.ts).
 */
const ENV_ALLOWLIST_NORMALIZE = new Set(['digits']);
function envAllowlistErrors(adapter, tool, base) {
  const rules = tool.endpointMapping?.envAllowlist;
  if (rules === undefined) return [];
  const rule = 'env-allowlist';
  const at = `${base}.endpointMapping.envAllowlist`;
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
    return [error(rule, at, 'envAllowlist must map a tool parameter to a variable name', 'Use { "property_id": "GA4_PROPERTY_IDS" }.', 'tools')];
  }
  const errors = [];
  const params = tool.parameters?.properties ?? {};
  const required = Array.isArray(tool.parameters?.required) ? tool.parameters.required : [];
  const known = new Set([...declaredVars(adapter), ...Object.keys(adapter.derivedEnvVars ?? {})]);
  for (const [param, entry] of Object.entries(rules)) {
    const objectForm = entry && typeof entry === 'object' && !Array.isArray(entry);
    const variable = typeof entry === 'string' ? entry : objectForm ? entry.variable : undefined;
    if (!(param in params)) errors.push(error(rule, `${at}.${param}`, `tool "${tool.name}" has no parameter "${param}"`, 'Name a parameter the tool declares.', 'tools'));
    else if (required.includes(param) && !(objectForm && entry.fill === false)) errors.push(error(rule, `${at}.${param}`, `parameter "${param}" of tool "${tool.name}" is required, so a single allowed value can never be its default`, 'Remove it from "required" (the engine asks for it when the list holds no single value), or set "fill": false to keep it required.', 'tools'));
    if (objectForm && entry.fill !== undefined && typeof entry.fill !== 'boolean') {
      errors.push(error(rule, `${at}.${param}.fill`, `fill must be true or false, not ${JSON.stringify(entry.fill)}`, 'Use "fill": false to keep a write from taking the single allowed value as its default.', 'tools'));
    }
    if (objectForm && entry.normalize !== undefined && !ENV_ALLOWLIST_NORMALIZE.has(entry.normalize)) {
      errors.push(error(rule, `${at}.${param}.normalize`, `unknown normalize "${entry.normalize}"`, `Use one of: ${[...ENV_ALLOWLIST_NORMALIZE].join(', ')}, or leave it out to compare exactly.`, 'tools'));
    }
    const secret = adapter.envVarMeta?.[variable]?.secret === true || adapter.envVarMeta?.[variable]?.kind === 'credential';
    if (typeof variable !== 'string' || !known.has(variable) || secret) errors.push(error(rule, `${at}.${param}`, `"${variable}" is not a non-secret variable of this adapter`, 'Name a setting the adapter declares in requiredEnvVars or optionalEnvVars; a secret is never used as an allowlist.', 'tools'));
  }
  return errors;
}

/**
 * `endpointMapping.envAllowlistResponse` cuts a list tool's answer to the
 * entries a connector variable lists: `{ "variable": "GSC_SITE_URLS",
 * "items": "siteEntry", "key": "siteUrl" }`, or a list of such rules. `items`
 * is a dotted path to the array (`a[*].b` walks every element of `a`), `key` a
 * dotted path inside each item (absent: the item itself). The variable must be
 * one the adapter declares and never a secret
 * (packages/backend/src/common/env-allowlist.util.ts).
 */
function responseAllowlistEntries(tool) {
  const raw = tool?.endpointMapping?.envAllowlistResponse;
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [raw];
}
const RESPONSE_ITEMS_PATH = /^[^.[\]]+(\[\*\])?(\.[^.[\]]+(\[\*\])?)*$/;
const RESPONSE_KEY_PATH = /^[^.[\]]+(\.[^.[\]]+)*$/;
function envAllowlistResponseErrors(adapter, tool, base) {
  if (tool.endpointMapping?.envAllowlistResponse === undefined) return [];
  const rule = 'env-allowlist-response';
  const errors = [];
  const known = new Set([...declaredVars(adapter), ...Object.keys(adapter.derivedEnvVars ?? {})]);
  const raw = tool.endpointMapping.envAllowlistResponse;
  responseAllowlistEntries(tool).forEach((entry, i) => {
    const at = `${base}.endpointMapping.envAllowlistResponse${Array.isArray(raw) ? `[${i}]` : ''}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(error(rule, at, 'envAllowlistResponse must be a rule object or a list of them', 'Use { "variable": "GSC_SITE_URLS", "items": "siteEntry", "key": "siteUrl" }.', 'tools'));
      return;
    }
    const { variable, items, key, normalize, dropEmptyParents } = entry;
    const secret = adapter.envVarMeta?.[variable]?.secret === true || adapter.envVarMeta?.[variable]?.kind === 'credential';
    if (typeof variable !== 'string' || !known.has(variable) || secret) errors.push(error(rule, `${at}.variable`, `"${variable}" is not a non-secret variable of this adapter`, 'Name a setting the adapter declares in requiredEnvVars or optionalEnvVars; a secret is never used as an allowlist.', 'tools'));
    if (typeof items !== 'string' || !RESPONSE_ITEMS_PATH.test(items) || items.endsWith('[*]')) errors.push(error(rule, `${at}.items`, `items must be a dotted path to the array to filter, not ${JSON.stringify(items)}`, 'Use "siteEntry", or "accountSummaries[*].propertySummaries" to walk every account.', 'tools'));
    if (key !== undefined && (typeof key !== 'string' || !RESPONSE_KEY_PATH.test(key))) errors.push(error(rule, `${at}.key`, `key must be a dotted path inside each item, not ${JSON.stringify(key)}`, 'Use "siteUrl" or "customerClient.id", or leave it out to compare the item itself.', 'tools'));
    if (normalize !== undefined && !ENV_ALLOWLIST_NORMALIZE.has(normalize)) errors.push(error(rule, `${at}.normalize`, `unknown normalize "${normalize}"`, `Use one of: ${[...ENV_ALLOWLIST_NORMALIZE].join(', ')}, or leave it out to compare exactly.`, 'tools'));
    if (dropEmptyParents !== undefined && typeof dropEmptyParents !== 'boolean') errors.push(error(rule, `${at}.dropEmptyParents`, `dropEmptyParents must be true or false, not ${JSON.stringify(dropEmptyParents)}`, 'Set it to true to remove an element walked with [*] whose list ends up empty.', 'tools'));
  });
  return errors;
}

/**
 * The GraphQL engine (packages/backend/src/connectors/engines/graphql.engine.ts)
 * builds `variables` from exactly two places: `endpointMapping.queryParams`, one
 * flat entry per variable whose value is `"$param"` or a literal, or the whole
 * map from the tool param named by `variablesFromParam`. Anything else is
 * silently dropped — Buffer, Slab, Tidio and Wave put theirs under
 * `bodyMapping.variables` and every call went out with `"variables":{}`.
 */
function graphqlVariableErrors(adapter, tool, base) {
  const errors = [];
  const em = tool.endpointMapping;
  if (!em || typeof em !== 'object' || !GRAPHQL_OPERATION_METHODS.has(em.method)) return errors;
  const at = `${base}.endpointMapping`;
  const docs = 'graphql-variables';
  const rule = 'graphql-variables';

  if (em.bodyMapping !== undefined) {
    errors.push(error(rule, `${at}.bodyMapping`, `tool "${tool.name}" sets bodyMapping, which the GraphQL engine never reads — its variables are sent as {}`, 'Move each variable to endpointMapping.queryParams as "<variableName>": "$<toolParam>" (inline input objects in the operation instead of passing an $input object).', docs));
  }
  const queryParams = em.queryParams && typeof em.queryParams === 'object' ? em.queryParams : {};
  const params = tool.parameters?.properties && typeof tool.parameters.properties === 'object' ? tool.parameters.properties : {};
  const envVars = new Set([...(adapter.requiredEnvVars || []), ...(Array.isArray(adapter.optionalEnvVars) ? adapter.optionalEnvVars : [])]);
  for (const [key, value] of Object.entries(queryParams)) {
    if (value && typeof value === 'object' && hasNestedParamRef(value)) {
      errors.push(error(rule, `${at}.queryParams.${key}`, `tool "${tool.name}" nests $param references inside queryParams.${key}; the engine resolves only top-level "$param" values and would send the text "$…" literally`, `Declare one variable per parameter and build the input object inside the operation, e.g. input: { id: $id }.`, docs));
    } else if (typeof value === 'string' && /^\$[A-Za-z_]\w*$/.test(value)) {
      const name = value.slice(1);
      if (!(name in params) && !envVars.has(name)) {
        errors.push(error(rule, `${at}.queryParams.${key}`, `tool "${tool.name}" maps variable "${key}" from "${value}", which is neither a tool parameter nor an env var — it is always sent empty`, `Add "${name}" to the tool's parameters, or fix the reference.`, docs));
      }
    }
  }

  // A generic tool that takes the whole operation as input declares nothing up front.
  if (typeof em.path !== 'string' || /^\$[A-Za-z_]\w*$/.test(em.path) || em.variablesFromParam) return errors;
  const declared = graphqlVariableDefinitions(em.path);
  const declaredNames = new Set(declared.map((d) => d.name));
  for (const key of Object.keys(queryParams)) {
    if (!declaredNames.has(key)) {
      errors.push(error(rule, `${at}.queryParams.${key}`, `tool "${tool.name}" sends variable "${key}", which the operation does not declare — the server ignores it`, `Declare $${key} in the operation, or rename the queryParams key to the variable it is meant for.`, docs));
    }
  }
  for (const def of declared) {
    if (def.required && !(def.name in queryParams)) {
      errors.push(error(rule, `${at}.path`, `tool "${tool.name}" declares required variable $${def.name} but queryParams never supplies it — every call fails`, `Add "${def.name}": "$<toolParam>" to endpointMapping.queryParams.`, docs));
    }
  }
  return errors;
}

/**
 * Problems with `connector.config.errorWhen`, the rules that turn an error
 * reported inside a 2xx body into a failed call. Mirrors
 * describeErrorWhenProblems in packages/backend/src/connectors/engines/response-error.util.ts.
 */
export function errorWhenProblems(value) {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const known = new Set(['path', 'equals', 'in', 'matches', 'messagePath', 'messageMatches', 'status']);
  const problems = [];
  list.forEach((rule, i) => {
    const at = Array.isArray(value) ? `errorWhen[${i}]` : 'errorWhen';
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) { problems.push(`${at} must be an object`); return; }
    if (typeof rule.path !== 'string' || !rule.path) problems.push(`${at}.path must be a non-empty string`);
    if (rule.in !== undefined && !Array.isArray(rule.in)) problems.push(`${at}.in must be an array`);
    for (const key of ['matches', 'messageMatches']) {
      if (rule[key] === undefined) continue;
      try { new RegExp(String(rule[key]), 'i'); } catch { problems.push(`${at}.${key} is not a valid regular expression`); }
    }
    if (rule.status !== undefined && !(Number.isInteger(rule.status) && rule.status >= 400 && rule.status <= 599)) {
      problems.push(`${at}.status must be an HTTP error status (400-599)`);
    }
    for (const key of Object.keys(rule)) if (!known.has(key)) problems.push(`${at}.${key} is not a known field`);
  });
  return problems;
}

/**
 * Problems with `connector.config.healthcheckOkWhen`, the error answers of
 * the test path that still prove the credentials work. Mirrors
 * describeHealthcheckOkWhenProblems in packages/backend/src/connectors/healthcheck-ok.util.ts.
 */
export function healthcheckOkWhenProblems(connector) {
  const value = connector?.config?.healthcheckOkWhen;
  if (value === undefined) return [];
  const problems = [];
  if (connector.type !== 'REST') problems.push(`healthcheckOkWhen only applies to connectors of type "REST", not "${connector.type}"`);
  const list = Array.isArray(value) ? value : [value];
  const known = new Set(['status', 'path', 'equals', 'in', 'matches', 'note']);
  list.forEach((rule, i) => {
    const at = Array.isArray(value) ? `healthcheckOkWhen[${i}]` : 'healthcheckOkWhen';
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) { problems.push(`${at} must be an object`); return; }
    if (!(Number.isInteger(rule.status) && rule.status >= 400 && rule.status <= 599)) problems.push(`${at}.status must be an HTTP error status (400-599)`);
    if (typeof rule.path !== 'string' || !rule.path) problems.push(`${at}.path must be a non-empty string`);
    if (rule.in !== undefined && !Array.isArray(rule.in)) problems.push(`${at}.in must be an array`);
    if (rule.matches !== undefined) {
      try { new RegExp(String(rule.matches), 'i'); } catch { problems.push(`${at}.matches is not a valid regular expression`); }
    }
    if (rule.note !== undefined && (typeof rule.note !== 'string' || !rule.note.trim())) problems.push(`${at}.note must be a non-empty string`);
    for (const key of Object.keys(rule)) if (!known.has(key)) problems.push(`${at}.${key} is not a known field`);
  });
  return problems;
}

/**
 * Problems with `connector.config.mcpFixedArguments`, the arguments an MCP
 * bridge sends with every tool call (mcp-connector-config.util.ts). Other
 * engines never read it, and anything but an object is ignored at call time,
 * so both mistakes would otherwise go unnoticed until a call fails upstream.
 */
export function mcpFixedArgumentsProblems(connector) {
  const value = connector?.config?.mcpFixedArguments;
  if (value === undefined) return [];
  const problems = [];
  if (connector.type !== 'MCP') problems.push(`mcpFixedArguments only applies to connectors of type "MCP", not "${connector.type}"`);
  if (!value || typeof value !== 'object' || Array.isArray(value)) problems.push('mcpFixedArguments must be an object of argument names and their values');
  return problems;
}

const SETUP_EFFORTS = new Set(['none', 'one_click', 'api_key', 'own_app', 'admin_needed']);
const GUIDE_FIELDS = new Set(['effort', 'minutes', 'examples', 'needs', 'why', 'steps']);
const STEP_FIELDS = new Set(['id', 'title', 'body', 'action', 'values', 'image', 'fields', 'problems', 'confirm', 'saveAndCheck', 'waitForProvider']);
const FRONTEND_PUBLIC = join(REPO_ROOT, 'packages/frontend/public');
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * The step-by-step setup (setup-guide.ts). Every variable the user must enter
 * is asked for in exactly one step, links open the provider over https, and a
 * screenshot is a real file: the guide is the only setup the page shows, so a
 * gap in it is a setup nobody can finish.
 */
export function validateSetupGuide(adapter, publicDir = FRONTEND_PUBLIC) {
  const errors = [];
  const g = adapter.setupGuide;
  const bad = (rule, path, message, fix) => errors.push(error(rule, path, message, fix, 'setup-guide'));
  if (!g || typeof g !== 'object' || Array.isArray(g)) {
    bad('setup-guide-shape', 'setupGuide', 'setupGuide must be an object', 'Use { "effort": "api_key", "minutes": 2, "steps": [...] }.');
    return errors;
  }
  for (const k of Object.keys(g)) if (!GUIDE_FIELDS.has(k)) bad('setup-guide-field', `setupGuide.${k}`, `Unknown setupGuide field "${k}"`, `Use one of: ${[...GUIDE_FIELDS].join(', ')}.`);
  if (!SETUP_EFFORTS.has(g.effort)) bad('setup-guide-effort', 'setupGuide.effort', `effort must be one of ${[...SETUP_EFFORTS].join(', ')}`, 'Pick what the setup asks of the user.');
  if (!Number.isInteger(g.minutes) || g.minutes < 1 || g.minutes > 120) bad('setup-guide-minutes', 'setupGuide.minutes', 'minutes must be a whole number from 1 to 120', 'Say about how long the setup takes.');
  for (const key of ['examples', 'needs']) {
    if (g[key] !== undefined && (!Array.isArray(g[key]) || g[key].length === 0 || !g[key].every(nonEmpty))) {
      bad('setup-guide-list', `setupGuide.${key}`, `${key} must be a non-empty array of strings`, 'List short lines, or remove the field.');
    }
  }
  if (g.why !== undefined && !nonEmpty(g.why)) bad('setup-guide-why', 'setupGuide.why', 'why must be a non-empty string', 'Explain in a few sentences, or remove the field.');
  if (!Array.isArray(g.steps) || g.steps.length === 0) {
    bad('setup-guide-steps', 'setupGuide.steps', 'steps must be a non-empty array', 'Add at least one step.');
    return errors;
  }

  const declared = [...(adapter.requiredEnvVars || []), ...(Array.isArray(adapter.optionalEnvVars) ? adapter.optionalEnvVars : [])];
  const asked = new Map();
  const ids = new Set();
  const titles = new Set();
  g.steps.forEach((step, i) => {
    const at = `setupGuide.steps[${i}]`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) { bad('setup-guide-step', at, 'Each step must be an object', 'Use { "id": "…", "title": "…" }.'); return; }
    for (const k of Object.keys(step)) if (!STEP_FIELDS.has(k)) bad('setup-guide-field', `${at}.${k}`, `Unknown step field "${k}"`, `Use one of: ${[...STEP_FIELDS].join(', ')}.`);
    if (typeof step.id !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(step.id)) bad('setup-guide-step-id', `${at}.id`, 'id must be kebab-case', 'Use a short id like "create-app".');
    else if (ids.has(step.id)) bad('setup-guide-step-id', `${at}.id`, `id "${step.id}" is used twice`, 'Give every step its own id.');
    else ids.add(step.id);
    if (!nonEmpty(step.title)) bad('setup-guide-step-title', `${at}.title`, 'title must be a non-empty string', 'Say what the step does.');
    else if (titles.has(step.title.trim().toLowerCase())) bad('setup-guide-step-title', `${at}.title`, `title "${step.title}" is used twice`, 'Give every step its own title.');
    else titles.add(step.title.trim().toLowerCase());
    if (step.body !== undefined && !nonEmpty(step.body)) bad('setup-guide-step-body', `${at}.body`, 'body must be a non-empty string', 'Write the step, or remove the field.');
    if (step.action !== undefined) {
      // A link into the user's own instance starts with a variable asked for
      // in an earlier step whose pattern makes it an https address.
      const url = String(step.action?.url ?? '');
      const lead = /^\{\{([A-Z0-9_]+)\}\}\/\S*$/.exec(url);
      const leadOk = lead && asked.has(lead[1]) && /^\^https:/.test(String(adapter.envVarMeta?.[lead[1]]?.pattern ?? ''));
      if (!step.action || !nonEmpty(step.action.label) || !(/^https:\/\/\S+$/.test(url) || leadOk) || /\{\{/.test(url.replace(/^\{\{[A-Z0-9_]+\}\}/, ''))) {
        bad('setup-guide-action', `${at}.action`, 'action needs a label and an https url (or one starting with an https address asked for in an earlier step)', 'Link the provider page this step happens on.');
      }
    }
    if (step.values !== undefined) {
      if (!Array.isArray(step.values) || step.values.length === 0) bad('setup-guide-values', `${at}.values`, 'values must be a non-empty array', 'List what to enter on the provider page, or remove the field.');
      else step.values.forEach((v, j) => {
        if (!v || !nonEmpty(v.label) || !nonEmpty(v.value)) bad('setup-guide-values', `${at}.values[${j}]`, 'Each value needs a label and a value', 'Use { "label": "Name", "value": "AnythingMCP" }.');
        else if (/\{\{(?!redirectUri\}\})/.test(v.value)) bad('setup-guide-values', `${at}.values[${j}].value`, 'Only {{redirectUri}} can be filled in', 'Write the value out.');
      });
    }
    if (step.image !== undefined) {
      const img = step.image;
      // Only a file under packages/frontend/public: `//host/x.png` would load
      // from another site.
      if (!img || typeof img.src !== 'string' || !/^\/(?!\/)[\w./-]+$/.test(img.src) || img.src.includes('..') || !nonEmpty(img.alt) || !/^\d{4}-\d{2}-\d{2}$/.test(String(img.capturedAt))) {
        bad('setup-guide-image', `${at}.image`, 'image needs a src under /, an alt text and capturedAt (YYYY-MM-DD)', 'Use { "src": "/setup-guides/etsy/app-form.png", "alt": "…", "capturedAt": "2026-10-22" }.');
      } else if (!existsSync(join(publicDir, img.src))) {
        bad('setup-guide-image', `${at}.image.src`, `${img.src} is not in packages/frontend/public`, 'Add the screenshot, or remove the image.');
      }
    }
    if (step.fields !== undefined) {
      if (!Array.isArray(step.fields) || step.fields.length === 0) bad('setup-guide-fields', `${at}.fields`, 'fields must be a non-empty array of variable names', 'List the variables entered in this step, or remove the field.');
      else for (const f of step.fields) {
        if (!declared.includes(f)) bad('setup-guide-fields', `${at}.fields`, `"${f}" is not in requiredEnvVars or optionalEnvVars`, 'Ask only for variables the adapter declares.');
        else if (asked.has(f)) bad('setup-guide-fields', `${at}.fields`, `"${f}" is already asked for in step ${asked.get(f) + 1}`, 'Ask for each variable in one step.');
        else asked.set(f, i);
      }
    }
    if (step.problems !== undefined && (!Array.isArray(step.problems) || step.problems.length === 0 || step.problems.some((p) => !p || !nonEmpty(p.q) || !nonEmpty(p.a)))) {
      bad('setup-guide-problems', `${at}.problems`, 'problems must be a non-empty array of { q, a }', 'Write the question and its answer, or remove the field.');
    }
    if (step.confirm !== undefined && !nonEmpty(step.confirm)) bad('setup-guide-confirm', `${at}.confirm`, 'confirm must be a non-empty string', 'Say what the user confirms, or remove the field.');
    // Saving the keys mid-guide only helps when the provider can be asked
    // about them; the wait step needs keys saved by the step before it.
    if (step.saveAndCheck !== undefined) {
      if (step.saveAndCheck !== true) bad('setup-guide-save-and-check', `${at}.saveAndCheck`, 'saveAndCheck must be true', 'Remove the field, or set it to true.');
      else if (!Array.isArray(step.fields) || step.fields.length === 0) bad('setup-guide-save-and-check', `${at}.saveAndCheck`, 'A saveAndCheck step needs fields', 'Ask for the keys in this step.');
      else if (!adapter.checkBeforeAuthorization) bad('setup-guide-save-and-check', `${at}.saveAndCheck`, 'saveAndCheck needs the adapter to have checkBeforeAuthorization', 'Add checkBeforeAuthorization, or remove saveAndCheck.');
      else if (i === g.steps.length - 1) bad('setup-guide-save-and-check', `${at}.saveAndCheck`, 'The last step already checks the keys', 'Remove saveAndCheck from the last step.');
    }
    if (step.waitForProvider !== undefined) {
      if (step.waitForProvider !== true) bad('setup-guide-wait', `${at}.waitForProvider`, 'waitForProvider must be true', 'Remove the field, or set it to true.');
      else if (g.steps[i - 1]?.saveAndCheck !== true) bad('setup-guide-wait', `${at}.waitForProvider`, 'A waitForProvider step must follow a saveAndCheck step', 'Put it right after the step that saves the keys.');
      else if (step.fields !== undefined || step.confirm !== undefined) bad('setup-guide-wait', `${at}.waitForProvider`, 'A waitForProvider step cannot have fields or confirm', 'It moves on by itself once the provider accepts the keys.');
      else if (i === g.steps.length - 1) bad('setup-guide-wait', `${at}.waitForProvider`, 'A waitForProvider step cannot be the last step', 'Add the step that follows the approval.');
    }
  });
  // A required variable the guide never asks for blocks the last step.
  // Advanced ones (a token the sign-in fills in) stay out of the steps.
  const meta = adapter.envVarMeta && typeof adapter.envVarMeta === 'object' ? adapter.envVarMeta : {};
  for (const v of adapter.requiredEnvVars || []) {
    if (!asked.has(v) && !meta[v]?.advanced) bad('setup-guide-missing-field', 'setupGuide.steps', `The required variable "${v}" is not asked for in any step`, `Add "${v}" to the fields of the step where the user finds it.`);
  }
  return errors;
}

export function validateAdapter(adapter, file, region) {
  const errors = [];
  const warnings = [];
  const expectedSlug = file.replace(/\.json$/, '');

  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    return { errors: [error('adapter-envelope', '$', 'adapter JSON must be a JSON object', 'Wrap the adapter definition in a JSON object with the required fields.', 'adapter-envelope')], warnings };
  }

  // Required envelope fields must exist before nested validation can proceed.
  for (const key of REQUIRED_TOP_LEVEL) {
    if (adapter[key] === undefined || adapter[key] === null) {
      errors.push(error('required-field', key, `missing required field: ${key}`, `Add the ${key} field to the adapter object.`, 'adapter-fields'));
    }
  }
  if (errors.length) return { errors, warnings };

  if (adapter.slug !== expectedSlug) errors.push(error('slug', 'slug', `"${adapter.slug}" does not match filename "${expectedSlug}"`, `Rename slug to "${expectedSlug}" (or rename the file).`, 'adapter-fields'));
  // A directory can be broader than the declared adapter region, so this is informational.
  if (adapter.region !== region) warnings.push(warning('region-mismatch', 'region', `region "${adapter.region}" does not match directory "${region}"`));
  if (!ALLOWED_CONNECTOR_TYPES.has(adapter.connector?.type)) errors.push(error('connector-type', 'connector.type', `connector.type "${adapter.connector?.type}" is not supported`, `Set connector.type to one of: ${[...ALLOWED_CONNECTOR_TYPES].join(', ')}.`, 'connector'));
  if (!ALLOWED_AUTH_TYPES.has(adapter.connector?.authType)) errors.push(error('auth-type', 'connector.authType', `connector.authType "${adapter.connector?.authType}" is not supported`, 'Set connector.authType to one of the documented authentication types.', 'authentication'));

  for (const [i, envVar] of (adapter.requiredEnvVars || []).entries()) {
    if (!isPlaceholderReferenced(envVar, adapter)) warnings.push(warning('required-env-reference', `requiredEnvVars[${i}]`, `requiredEnvVars contains "${envVar}" but it's not auto-injected via {{${envVar}}} (operator must set it for documentation, agent passes it as a tool param)`));
  }
  if (adapter.optionalEnvVars !== undefined) {
    if (!Array.isArray(adapter.optionalEnvVars) || adapter.optionalEnvVars.some((v) => typeof v !== 'string')) {
      errors.push(error('optional-env-shape', 'optionalEnvVars', 'optionalEnvVars must be an array of strings', 'Use an array containing only environment-variable name strings.', 'adapter-fields'));
    } else {
      for (const [i, envVar] of adapter.optionalEnvVars.entries()) {
        if ((adapter.requiredEnvVars || []).includes(envVar)) errors.push(error('optional-env-overlap', `optionalEnvVars[${i}]`, `"${envVar}" appears in both requiredEnvVars and optionalEnvVars`, 'Keep the variable in exactly one of requiredEnvVars or optionalEnvVars.', 'adapter-fields'));
        if (!isPlaceholderReferenced(envVar, adapter)) warnings.push(warning('optional-env-reference', `optionalEnvVars[${i}]`, `optionalEnvVars contains "${envVar}" but it is not referenced via {{${envVar}}}`));
        // Left empty it would leave a hole in the address every call goes to.
        const inAddress = ADDRESS_NORMALISED_TYPES.has(adapter.connector?.type) && typeof adapter.connector?.baseUrl === 'string' && new RegExp(`\\{\\{\\s*${envVar}\\s*\\}\\}`).test(adapter.connector.baseUrl);
        const fallback = adapter.envVarMeta?.[envVar]?.default;
        if (inAddress && !(typeof fallback === 'string' && fallback.trim())) errors.push(error('optional-env-address', `optionalEnvVars[${i}]`, `"${envVar}" is optional but part of connector.baseUrl, and has no default: left empty, the address is incomplete`, `Give it a default (envVarMeta.${envVar}.default), or list it in requiredEnvVars.`, 'adapter-fields'));
      }
    }
  }

  if (adapter.envVarMeta !== undefined) {
    const meta = adapter.envVarMeta;
    const declared = [...(adapter.requiredEnvVars || []), ...(Array.isArray(adapter.optionalEnvVars) ? adapter.optionalEnvVars : [])];
    const KINDS = new Set(['address', 'credential', 'setting']);
    const FIELDS = new Set(['label', 'kind', 'secret', 'help', 'example', 'pattern', 'patternMessage', 'link', 'advanced', 'options', 'lookedUp', 'default']);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      errors.push(error('env-meta-shape', 'envVarMeta', 'envVarMeta must map a variable name to its description', 'Use { "MY_VAR": { "label": "…", "help": "…" } }.', 'adapter-fields'));
    } else {
      for (const [envVar, m] of Object.entries(meta)) {
        const path = `envVarMeta.${envVar}`;
        if (!declared.includes(envVar)) errors.push(error('env-meta-unknown', path, `envVarMeta describes "${envVar}", which is not in requiredEnvVars or optionalEnvVars`, 'Describe only variables the adapter declares.', 'adapter-fields'));
        if (!m || typeof m !== 'object' || Array.isArray(m)) { errors.push(error('env-meta-shape', path, 'Each envVarMeta entry must be an object', 'Use { "label": "…" }.', 'adapter-fields')); continue; }
        for (const k of Object.keys(m)) if (!FIELDS.has(k)) errors.push(error('env-meta-field', `${path}.${k}`, `Unknown envVarMeta field "${k}"`, `Use one of: ${[...FIELDS].join(', ')}.`, 'adapter-fields'));
        if (m.kind !== undefined && !KINDS.has(m.kind)) errors.push(error('env-meta-kind', `${path}.kind`, `kind must be address, credential or setting, not "${m.kind}"`, 'Pick the kind that matches what the value is.', 'adapter-fields'));
        if (m.pattern !== undefined) { try { new RegExp(m.pattern); } catch { errors.push(error('env-meta-pattern', `${path}.pattern`, 'pattern is not a valid regular expression', 'Fix or remove the pattern.', 'adapter-fields')); } }
        if (m.link !== undefined && !/^https:\/\//.test(String(m.link))) errors.push(error('env-meta-link', `${path}.link`, 'link must be an https URL', 'Use the provider page where the value is created.', 'adapter-fields'));
        if (m.options !== undefined) errors.push(...envMetaOptionErrors(adapter, envVar, m, path));
        if (m.default !== undefined) errors.push(...envMetaDefaultErrors(adapter, envVar, m, path));
        // The backend looks the value up only for these (adapters.service.ts, odooDatabaseForSetup).
        if (m.lookedUp !== undefined && !(m.lookedUp === true && ['odoo:ODOO_DB', 'odoo-jsonrpc:ODOO_DB'].includes(`${adapter.slug}:${envVar}`))) errors.push(error('env-meta-looked-up', `${path}.lookedUp`, 'lookedUp is only for a variable the backend looks up when it is left empty (ODOO_DB of the Odoo adapters)', 'Remove it, or add the lookup to the backend first and list the variable here.', 'adapter-fields'));
      }
    }
  }

  if (adapter.envVarAliases !== undefined) {
    const aliases = adapter.envVarAliases;
    const declared = [...(adapter.requiredEnvVars || []), ...(Array.isArray(adapter.optionalEnvVars) ? adapter.optionalEnvVars : [])];
    if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || Object.values(aliases).some((v) => !Array.isArray(v) || v.some((n) => typeof n !== 'string'))) {
      errors.push(error('env-alias-shape', 'envVarAliases', 'envVarAliases must map a variable name to an array of its previous names', 'Use { "CURRENT_NAME": ["OLD_NAME"] }.', 'adapter-fields'));
    } else {
      for (const [envVar, previous] of Object.entries(aliases)) {
        if (!declared.includes(envVar)) errors.push(error('env-alias-unknown', `envVarAliases.${envVar}`, `envVarAliases names "${envVar}", which is not in requiredEnvVars or optionalEnvVars`, 'Key the alias by the current variable name.', 'adapter-fields'));
        for (const old of previous) {
          if (declared.includes(old)) errors.push(error('env-alias-current', `envVarAliases.${envVar}`, `"${old}" is a current variable and cannot also be a previous name`, 'List only names the adapter no longer uses.', 'adapter-fields'));
        }
      }
    }
  }

  if (adapter.serverFallbackEnvVars !== undefined) errors.push(...serverFallbackErrors(adapter));

  if (adapter.prerequisites !== undefined && (typeof adapter.prerequisites !== 'string' || !adapter.prerequisites.trim())) {
    errors.push(error('prerequisites', 'prerequisites', 'prerequisites must be a non-empty string', 'Say in a sentence or two what the user needs before starting, or remove the field.', 'adapter-fields'));
  }
  if (adapter.appRegistrationUrl !== undefined && !/^https:\/\/\S+$/.test(String(adapter.appRegistrationUrl))) {
    errors.push(error('app-registration-url', 'appRegistrationUrl', 'appRegistrationUrl must be an https URL', 'Link the provider page where the user creates the app, or remove the field.', 'adapter-fields'));
  }
  if (adapter.requiresIpAllowlist !== undefined && typeof adapter.requiresIpAllowlist !== 'boolean') {
    errors.push(error('requires-ip-allowlist', 'requiresIpAllowlist', 'requiresIpAllowlist must be true or false', 'Set it to true when the provider refuses calls from unregistered IP addresses, or remove the field.', 'adapter-fields'));
  }
  if (adapter.setupGuide !== undefined) errors.push(...validateSetupGuide(adapter));
  if (adapter.previousOAuthScopes !== undefined && (!Array.isArray(adapter.previousOAuthScopes) || adapter.previousOAuthScopes.some((v) => typeof v !== 'string' || !v.trim()))) {
    errors.push(error('previous-oauth-scopes', 'previousOAuthScopes', 'previousOAuthScopes must be an array of scope strings', 'List the scope strings earlier versions of this adapter asked for.', 'adapter-fields'));
  }
  if (adapter.aliases !== undefined) {
    // Other names the catalog search matches (a former name, a translation, a
    // short form). Matched like the name, so each must be a short name.
    if (!Array.isArray(adapter.aliases) || adapter.aliases.some((v) => typeof v !== 'string' || !v.trim() || v.trim().length > 40)) {
      errors.push(error('aliases-shape', 'aliases', 'aliases must be an array of names of up to 40 characters', 'List other names people search the app by, e.g. ["lexoffice"], or remove the field.', 'adapter-fields'));
    } else {
      const seen = new Set();
      const own = new Set([adapter.slug, adapter.name].map((v) => String(v).toLowerCase()));
      for (const [i, alias] of adapter.aliases.entries()) {
        const key = alias.trim().toLowerCase();
        if (seen.has(key)) errors.push(error('aliases-duplicate', `aliases[${i}]`, `alias "${alias}" is listed twice`, 'Keep each alias once.', 'adapter-fields'));
        else if (own.has(key)) warnings.push(warning('aliases-redundant', `aliases[${i}]`, `alias "${alias}" repeats the slug or name, which the search matches anyway`));
        seen.add(key);
      }
    }
  }
  if (adapter.verifyHints !== undefined) {
    const hints = adapter.verifyHints;
    if (!hints || typeof hints !== 'object' || Array.isArray(hints)) {
      errors.push(error('verify-hints-shape', 'verifyHints', 'verifyHints must map a status or failure kind to a hint', 'Use { "404": "…" } or { "404": { "hint": "…", "suggest": "other-adapter" } }.', 'adapter-fields'));
    } else {
      for (const [key, h] of Object.entries(hints)) {
        const ok = typeof h === 'string' ? h.trim() : h && typeof h === 'object' && typeof h.hint === 'string' && h.hint.trim() && (h.suggest === undefined || typeof h.suggest === 'string');
        if (!ok) errors.push(error('verify-hints-shape', `verifyHints.${key}`, 'each hint is a string or { hint, suggest? }', 'Write the hint as text; suggest is another adapter slug.', 'adapter-fields'));
        if (!/^(\d{3}|[a-z_]+)$/.test(key)) errors.push(error('verify-hints-key', `verifyHints.${key}`, `"${key}" is neither an HTTP status nor a failure kind`, 'Key by "401", "404", … or by a kind such as "auth_failed".', 'adapter-fields'));
        if (h && typeof h === 'object' && h.field !== undefined && !declaredVars(adapter).includes(h.field)) errors.push(error('verify-hints-field', `verifyHints.${key}.field`, `field "${h.field}" is not a declared variable`, 'Name the variable the hint belongs under.', 'adapter-fields'));
      }
    }
  }

  if (adapter.probe?.failWhen !== undefined) {
    const rules = adapter.probe.failWhen;
    if (!Array.isArray(rules)) {
      errors.push(error('probe-fail-when', 'probe.failWhen', 'probe.failWhen must be a list of rules', 'Use [{ "matches": "…", "hint": "…" }].', 'adapter-fields'));
    } else {
      rules.forEach((r, i) => {
        const at = `probe.failWhen[${i}]`;
        let validRe = false;
        try { new RegExp(r?.matches, 'i'); validRe = typeof r?.matches === 'string' && r.matches.trim() !== ''; } catch { /* reported below */ }
        if (!validRe || typeof r?.hint !== 'string' || !r.hint.trim()) errors.push(error('probe-fail-when', at, 'each rule needs a valid regular expression in matches and a hint', 'Use { "matches": "…", "hint": "…" }.', 'adapter-fields'));
        if (r?.field !== undefined && !declaredVars(adapter).includes(r.field)) errors.push(error('probe-fail-when', `${at}.field`, `field "${r.field}" is not a declared variable`, 'Name the variable the hint belongs under.', 'adapter-fields'));
      });
    }
  }

  if (adapter.probe?.passStatuses !== undefined) {
    const st = adapter.probe.passStatuses;
    if (!Array.isArray(st) || st.length === 0 || !st.every((n) => Number.isInteger(n) && n >= 400 && n <= 499 && n !== 401 && n !== 403)) {
      errors.push(error('probe-pass-statuses', 'probe.passStatuses', 'probe.passStatuses must list 4xx statuses other than 401 and 403', 'Name only the status a working credential gets for the probe call, e.g. [422].', 'adapter-fields'));
    }
  }

  if (adapter.derivedEnvVars !== undefined) {
    const derived = adapter.derivedEnvVars;
    if (!derived || typeof derived !== 'object' || Array.isArray(derived)) {
      errors.push(error('derived-env-vars', 'derivedEnvVars', 'derivedEnvVars must map a variable name to its lookup', 'Use { "X_ID": { "fromHost": "X_SITE", "url": "https://{{X_SITE}}/…", "path": "id", "error": "…" } }.', 'adapter-fields'));
    } else {
      for (const [name, d] of Object.entries(derived)) {
        const at = `derivedEnvVars.${name}`;
        if (declaredVars(adapter).includes(name)) errors.push(error('derived-env-vars', at, `"${name}" is looked up, so it must not be a variable the user enters`, 'Remove it from requiredEnvVars and optionalEnvVars.', 'adapter-fields'));
        const ok = d && typeof d === 'object' && declaredVars(adapter).includes(d.fromHost) && typeof d.url === 'string' && d.url.startsWith(`https://{{${d.fromHost}}}/`) && typeof d.path === 'string' && d.path && typeof d.error === 'string' && d.error.trim();
        if (!ok) errors.push(error('derived-env-vars', at, 'a derived variable needs a declared fromHost, an https url starting with {{fromHost}}, a path and an error', 'See docs/tool-definition.md.', 'adapter-fields'));
      }
    }
  }

  if (adapter.instructionFacts !== undefined) {
    const facts = adapter.instructionFacts;
    const known = new Set([...declaredVars(adapter), ...Object.keys(adapter.derivedEnvVars ?? {})]);
    if (!Array.isArray(facts) || facts.some((f) => typeof f !== 'string' || !f.trim())) {
      errors.push(error('instruction-facts', 'instructionFacts', 'instructionFacts must be a list of sentences', 'Use ["This workspace\'s site is {{X_SITE}}."].', 'adapter-fields'));
    } else {
      facts.forEach((f, i) => {
        for (const [, name] of f.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) {
          const secret = adapter.envVarMeta?.[name]?.secret === true || adapter.envVarMeta?.[name]?.kind === 'credential';
          if (!known.has(name) || secret) errors.push(error('instruction-facts', `instructionFacts[${i}]`, `"${name}" is not a non-secret variable of this adapter`, 'Name only settings the adapter declares or looks up; secrets are never rendered.', 'adapter-fields'));
        }
      });
    }
  }

  for (const problem of loginBasicAuthProblems(adapter.connector)) {
    errors.push(error('login-basic-auth', 'connector.authConfig.loginBasicAuth', problem, 'With loginBasicAuth: true the engine sends Authorization: Basic base64(username:password) on the login request; give username and password, and keep the password out of loginBody and loginHeaders.', 'authentication'));
  }

  for (const problem of loginTokenSourceProblems(adapter.connector)) {
    errors.push(error('login-token-source', 'connector.authConfig.tokenSource', problem, 'Leave tokenSource out to read the token from the body (tokenJsonPath), use "cookie" with cookieName, or "header" with tokenHeaderName, e.g. "tokenSource": "header", "tokenHeaderName": "access_token".', 'authentication'));
  }

  for (const problem of tokenResponsePathProblems(adapter.connector)) {
    errors.push(error('token-response-path', 'connector.authConfig.tokenResponsePath', problem, 'Set it only when the token endpoint wraps access_token, refresh_token and expires_in in another object, e.g. "tokenResponsePath": "data"; leave it out when they are at the top level.', 'authentication'));
  }

  for (const problem of hmacSignatureProblems(adapter.connector)) {
    errors.push(error('hmac-signature', 'connector.authConfig.signature', problem, 'See the tables under "Plain digest and body placement", "Nonce and header template" and "Form placement and expiry time" for the fields and their values.', 'hmac-signed-requests'));
  }

  for (const { path, problem } of hmacFormToolProblems(adapter)) {
    errors.push(error('hmac-signature', path, problem, 'Give every tool "method": "POST", "bodyEncoding": "form-urlencoded" and a bodyMapping (see "Form placement and expiry time").', 'hmac-signed-requests'));
  }

  for (const problem of sheinTokenProviderProblems(adapter.connector)) {
    errors.push(error('shein-token-provider', 'connector.authConfig.shein', problem, 'Give authorizeUrl as an https URL, tokenBaseUrl as an https URL or one variable, tokenPath as a path ("/open-api/auth/get-by-token"), the App ID and App Secret, and SHEIN\'s signature with ${openKeyId} and ${secretKey}.', 'shop-authorization-token-providers'));
  }

  for (const problem of iopTokenProviderProblems(adapter.connector)) {
    errors.push(error('iop-token-provider', 'connector.authConfig.iop', problem, 'Give authorizeUrl and tokenBaseUrl as https URLs, tokenPath and refreshPath as paths ("/auth/token/create", "/auth/token/refresh"), and the IOP signature (placement "query", encoding "hex-upper", timestampFormat "ms", ${sortedParams}).', 'shop-authorization-token-providers'));
  }

  if (adapter.checkBeforeAuthorization !== undefined) {
    const check = adapter.checkBeforeAuthorization;
    const okPath = check && typeof check === 'object' && typeof check.path === 'string' && check.path.trim() && !/^https?:/i.test(check.path);
    const okHeaders = check?.headers === undefined || (check.headers && typeof check.headers === 'object' && Object.values(check.headers).every((v) => typeof v === 'string'));
    if (!okPath || !okHeaders) errors.push(error('check-before-authorization', 'checkBeforeAuthorization', 'checkBeforeAuthorization needs a path relative to the base URL and string headers', 'Use { "path": "/ping", "headers": { "x-api-key": "{{KEY}}" } }.', 'adapter-fields'));
    if (adapter.connector?.authType !== 'OAUTH2') errors.push(error('check-before-authorization', 'checkBeforeAuthorization', 'checkBeforeAuthorization only runs for adapters signed in through the browser (OAUTH2)', 'Remove it, or use probe for other adapters.', 'adapter-fields'));
  }

  for (const problem of loginTokenXmlProblems(adapter)) {
    errors.push(error('login-token-xml', 'connector.authConfig', problem, 'See the "XML logins and a token in the request body" section of docs/connectors/login-token-auth.md: loginBodyFormat and loginResponseFormat take "xml", tokenPlacement takes "header" or "body", refreshOnBody401 takes true or false.', 'authentication'));
  }

  for (const problem of largeIntegerProblems(adapter)) {
    errors.push(error('large-integers', 'connector.config.largeIntegers', problem, 'Set "largeIntegers": "string" on a REST connector, and list bodyIntegers as paths of fields the bodyMapping writes ("orderGoodsId", "infoList[].goodsId", "goodsIdList[]").', 'large-integers-64-bit-ids'));
  }

  for (const problem of errorWhenProblems(adapter.connector?.config?.errorWhen)) {
    errors.push(error('error-when', 'connector.config.errorWhen', problem, 'Each rule needs a path and may set equals, in, matches, messagePath, messageMatches and an error status (400-599).', 'errors-inside-a-200-response'));
  }

  for (const problem of healthcheckOkWhenProblems(adapter.connector)) {
    errors.push(error('healthcheck-ok-when', 'connector.config.healthcheckOkWhen', problem, 'Each rule needs an error status (400-599) and a body path, and may set equals, in, matches and a note. Only REST connectors read it.', 'test-answers-that-prove-the-credentials-work'));
  }

  for (const problem of mcpFixedArgumentsProblems(adapter.connector)) {
    errors.push(error('mcp-fixed-arguments', 'connector.config.mcpFixedArguments', problem, 'Use an object such as { "meta": { "agent": "…" } } on an MCP connector, or remove the field.', 'mcp-adapters-a-vendors-own-mcp-server'));
  }

  const slugUnderscored = adapter.slug.replace(/-/g, '_');
  // File Search entries are set up by the File Search wizard; their tools are
  // the fixed built-ins the catalog adds (catalog.ts withFileSearchBuiltins).
  if (adapter.connector?.type === 'FILE_SEARCH') {
    if (!Array.isArray(adapter.tools)) errors.push(error('tools', 'tools', 'tools must be an array (empty for File Search)', 'Use "tools": [].', 'tools'));
    if (!adapter.connector?.config?.fileSearch?.protocol) errors.push(error('file-search', 'connector.config.fileSearch.protocol', 'File Search adapters name their protocol', 'Set connector.config.fileSearch.protocol (sftp, ftps, webdav, local, s3).', 'adapter-fields'));
    return { errors, warnings };
  }
  if (!Array.isArray(adapter.tools) || adapter.tools.length === 0) {
    errors.push(error('tools', 'tools', 'tools array is empty', 'Add at least one tool definition to the tools array.', 'tools'));
    return { errors, warnings };
  }
  if (!adapter.instructions || adapter.instructions.length < MIN_INSTRUCTIONS_LEN) warnings.push(warning('instructions', 'instructions', `instructions field is ${adapter.instructions?.length || 0} chars (recommend ≥ ${MIN_INSTRUCTIONS_LEN})`));
  for (const [i, tool] of adapter.tools.entries()) {
    const base = `tools[${i}]`;
    if (!tool || typeof tool !== 'object' || Array.isArray(tool) || !tool.name || typeof tool.name !== 'string') {
      errors.push(error('tool-name', `${base}.name`, 'tool has no name', 'Give the tool a string name using the adapter slug prefix.', 'tools'));
      continue;
    }
    if (!tool.name.startsWith(`${slugUnderscored}_`)) warnings.push(warning('tool-prefix', `${base}.name`, `tool "${tool.name}" not prefixed with "${slugUnderscored}_"`));
    if (!tool.description || tool.description.length < MIN_TOOL_DESCRIPTION_LEN) warnings.push(warning('tool-description', `${base}.description`, `tool "${tool.name}" description is ${tool.description?.length || 0} chars (recommend ≥ ${MIN_TOOL_DESCRIPTION_LEN})`));
    const props = tool.parameters?.properties;
    if (props && typeof props === 'object') {
      for (const [pname, pdef] of Object.entries(props)) {
        if (!pdef || typeof pdef !== 'object' || !pdef.description) warnings.push(warning('parameter-description', `${base}.parameters.properties.${pname}`, `tool "${tool.name}" parameter "${pname}" missing description`));
      }
    }
    for (const problem of xmlTemplateBlockProblems(tool.endpointMapping)) {
      errors.push(error('xml-template-blocks', `${base}.endpointMapping.bodyTemplate`, problem, 'Open a block with a parameter name and close it with the same name, on a mapping with bodyEncoding "xml".', 'xml-bodies'));
    }
    errors.push(...envDefaultErrors(adapter, tool, base));
    errors.push(...envAllowlistErrors(adapter, tool, base));
    errors.push(...envAllowlistResponseErrors(adapter, tool, base));
    if (adapter.connector?.type === 'GRAPHQL') errors.push(...graphqlVariableErrors(adapter, tool, base));
  }
  // Last, so existing warnings keep their order.
  collectTodoMarkers(adapter, '$', warnings);
  return { errors, warnings };
}

function detail(region, file, item) {
  const suffix = item.fix ? ` Fix: ${item.fix} See docs/tool-definition.md#${item.docs}.` : '';
  return `${region}/${file} [${item.rule}] path: ${item.path} — ${item.message}${suffix}`;
}

export function warningSummary(counts) {
  return Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule, count]) => `  - ${rule}: ${count}`)
    .join('\n');
}

export function renderReport(results, showWarnings) {
  const details = [];
  const summary = [];
  const counts = {};
  let passed = 0;
  let failed = 0;
  let totalWarnings = 0;

  for (const result of results) {
    const { region, file, errors, warnings } = result;
    warnings.forEach((item) => { counts[item.rule] = (counts[item.rule] || 0) + 1; });
    totalWarnings += warnings.length;
    if (!errors.length) {
      passed++;
      if (showWarnings) warnings.forEach((item) => details.push(`⚠ ${detail(region, file, item)}`));
    } else {
      failed++;
      details.push(`✗ ${region}/${file}:`);
      errors.forEach((item) => details.push(`    - ${detail(region, file, item)}`));
      if (showWarnings) warnings.forEach((item) => details.push(`    - ⚠ ${detail(region, file, item)}`));
    }
  }

  summary.push(`Validated ${results.length} adapters: ${passed} passed, ${failed} failed${showWarnings ? `, ${totalWarnings} total warnings` : ''}.`);
  if (totalWarnings) summary.push(`Warnings by rule:\n${warningSummary(counts)}`);
  if (!showWarnings && totalWarnings) summary.push(`(${totalWarnings} non-blocking warnings hidden — re-run with --warn to see them)`);
  return { stdout: `${summary.join('\n')}\n`, stderr: details.length ? `${details.join('\n')}\n` : '', passed, failed, totalWarnings };
}

export function main() {
  const adapters = collectAdapters();
  if (!adapters.length) {
    console.error('No adapters found.');
    return 1;
  }
  const results = adapters.map(({ region, file, fullPath }) => {
    const loaded = loadAdapter(fullPath);
    return adapterResult(loaded, file, region);
  });
  const report = renderReport(results, process.argv.includes('--warn'));
  process.stdout.write(report.stdout);
  process.stderr.write(report.stderr);
  return report.failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exitCode = main();
