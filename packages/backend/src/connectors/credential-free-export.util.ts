import { redactSecretsDeep } from '../common/secret-literals.util';
import { EXPORT_FORMAT_VERSION, toExportEntry } from './connector-export.util';
import { isSecretName } from './connector-secrets.util';

/**
 * The export of a workspace whose plan or trial has ended (Cloud): the same
 * file format as every export, so it can be imported again, but without any
 * stored credential, for administrators too.
 *
 * Other exports without secrets hide the values that look like credentials and
 * show the rest, as the dashboard does. This file leaves the product together
 * with the customer, so it does not rely on names:
 *
 * - every environment variable comes back empty; its name stays, listed in
 *   `maskedEnvVars`, so the reader knows what to fill in again;
 * - so does every header with a fixed value, except the few that say what is
 *   sent (`Accept`, `Content-Type`, …) and references such as
 *   `Bearer {{API_TOKEN}}`;
 * - a stored value typed again into an address, a setting or a tool, a literal
 *   of a known secret shape, and a fixed value under a credential's name are
 *   replaced by `********` there;
 * - the sign-in settings (`authConfig`) are in no export at all.
 */
export const CREDENTIAL_MASK = '********';

const PLAIN_HEADERS = new Set([
  'accept',
  'accept-charset',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'user-agent',
]);

/** `{{VAR}}`, `${VAR}`, `{param}` and `$param` name a value, they do not hold one. */
const REFERENCES = /\{\{[^{}]{1,200}\}\}|\$\{[^{}]{1,200}\}|\{[^{}]{1,200}\}|\$[A-Za-z_][\w.]{0,200}/g;
const AUTH_SCHEME = /^(basic|bearer|token|apikey|api-key|key|oauth|digest)?[\s:=,;"_.-]*$/i;

/** True for `$token` or `Bearer {{API_TOKEN}}`: nothing typed in beside the reference. */
function onlyReferences(text: string): boolean {
  const rest = text.replace(REFERENCES, '');
  return rest !== text && AUTH_SCHEME.test(rest.trim());
}

/** In free text (a body template, a GraphQL document, code) only names that leave no doubt. */
const TEXT_SECRET = /secret|passw|passphrase|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization/i;
const QUOTED_VALUE = /([\w-]{1,80})(["']?\s{0,5}[:=]\s{0,5})(["'`])([^"'`\n]{1,500})\3/g;
const XML_VALUE = /<([\w:.-]{1,80})>([^<>]{1,500})<\//g;

function maskText(text: string): string {
  const hides = (name: string, value: string) =>
    TEXT_SECRET.test(name) && !ABOUT_NAME.test(name) && maskValue(value) !== value;
  return text
    .replace(QUOTED_VALUE, (all, name, between, quote, value) =>
      hides(name, value) ? `${name}${between}${quote}${CREDENTIAL_MASK}${quote}` : all,
    )
    .replace(XML_VALUE, (all, name, value) => (hides(name, value) ? `<${name}>${CREDENTIAL_MASK}</` : all));
}

/** Names that say where to send something, not a credential. */
const ADDRESS_NAME = /(url|uri|endpoint|path)$/i;
/** Names that hold a credential's name, kind or order (`keyType`, `sort_key`, `max_tokens`), not the credential. */
const ABOUT_NAME = /(url|uri|endpoint|path|type|objectname|sort_key|sortkey)$|^(fields|max)/i;
/** Values that switch something; none of them is a credential. */
const PLAIN_VALUE = /^(|true|false|null|none|all|default|\{\}|\[\])$/i;
/** JSON schema keywords that hold a value of the property they describe. */
const SCHEMA_VALUES = new Set(['default', 'example', 'examples', 'const']);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Everything fixed below a credential's name, e.g. in a request body or a header map. */
function maskValue(node: unknown): unknown {
  if (typeof node === 'string') return PLAIN_VALUE.test(node.trim()) || onlyReferences(node) ? node : CREDENTIAL_MASK;
  // A PIN or a password typed as a number, not an id such as 2.
  if (typeof node === 'number') return String(node).length > 3 ? CREDENTIAL_MASK : node;
  if (Array.isArray(node)) return node.map(maskValue);
  if (!isPlainObject(node)) return node;
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, ABOUT_NAME.test(key) && typeof value !== 'object' ? value : maskValue(value)]));
}

const namesCredential = (key: string) => isSecretName(key) && !ABOUT_NAME.test(key);

/** Name/value maps: what a tool sends, the connector's settings. */
function maskByName(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(maskByName);
  if (!isPlainObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, namesCredential(key) ? maskValue(value) : maskByName(value)]),
  );
}

/** A JSON schema: below a credential's name only the keywords that hold a value. */
function maskSchema(node: unknown, credential = false): unknown {
  if (Array.isArray(node)) return node.map((item) => maskSchema(item));
  if (!isPlainObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) =>
      credential && SCHEMA_VALUES.has(key)
        ? [key, maskValue(value)]
        : [key, maskSchema(value, isPlainObject(value) && namesCredential(key))],
    ),
  );
}

/** Of an endpoint mapping, the maps that are sent; the rest says how to call the API. */
const SENT = ['headers', 'queryParams', 'bodyMapping', 'staticBody', 'body'];

function cleanTool(tool: any) {
  const mapping = tool.endpointMapping;
  return {
    ...tool,
    parameters: maskSchema(tool.parameters),
    outputSchema: maskSchema(tool.outputSchema),
    endpointMapping: isPlainObject(mapping)
      ? Object.fromEntries(Object.entries(mapping).map(([k, v]) => [k, SENT.includes(k) ? maskByName(v) : typeof v === 'string' ? maskText(v) : v]))
      : mapping,
  };
}

/** Settings are strings, switches and limits: a number such as `maxTokens` is no credential. */
function cleanConfig(config: unknown): unknown {
  if (!isPlainObject(config)) return config;
  return Object.fromEntries(
    Object.entries(config).map(([k, v]) => [k, typeof v === 'number' ? v : (maskByName({ [k]: v }) as any)[k]]),
  );
}

/** Every string stored as a credential of this connector. */
function storedValues(connector: any): string[] {
  const out: string[] = [];
  const collect = (node: unknown): void => {
    if (typeof node === 'string') out.push(node);
    else if (node && typeof node === 'object') Object.values(node).forEach(collect);
  };
  let auth = connector.authConfig;
  if (typeof auth === 'string') {
    try {
      auth = JSON.parse(auth);
    } catch {
      auth = null; // Encrypted as stored: nothing of it is in the export.
    }
  }
  for (const [name, value] of Object.entries(isPlainObject(auth) ? auth : {})) {
    if (!ADDRESS_NAME.test(name)) collect(value);
  }
  for (const map of [connector.envVars, connector.headers]) {
    for (const [name, value] of Object.entries(isPlainObject(map) ? map : {})) {
      if (isSecretName(name)) collect(value);
    }
  }
  return out.filter((value) => !onlyReferences(value));
}

export function toCredentialFreeEntry(connector: any) {
  const base = toExportEntry(connector, false);
  const maskedEnvVars: string[] = [];
  const envVars = isPlainObject(connector.envVars)
    ? Object.fromEntries(
        Object.entries(connector.envVars).map(([name, value]) => {
          if (value !== null && value !== undefined && value !== '') maskedEnvVars.push(name);
          return [name, ''];
        }),
      )
    : null;
  const maskedHeaders: string[] = [];
  const headers = isPlainObject(connector.headers)
    ? Object.fromEntries(
        Object.entries(connector.headers).map(([name, value]) => {
          const text = value === null || value === undefined ? '' : String(value);
          if (!text || PLAIN_HEADERS.has(name.toLowerCase()) || onlyReferences(text)) return [name, text];
          maskedHeaders.push(name);
          return [name, ''];
        }),
      )
    : null;

  // authConfig is not in the entry, but what it holds may have been typed into a tool as well.
  const hide = <T>(value: T): T => redactSecretsDeep(value, storedValues(connector), { marker: CREDENTIAL_MASK });
  return {
    name: base.name,
    type: base.type,
    baseUrl: hide(base.baseUrl),
    isActive: base.isActive,
    authType: base.authType,
    specUrl: hide(base.specUrl),
    headers: hide(headers),
    config: hide(cleanConfig(base.config)),
    envVars,
    maskedEnvVars,
    maskedHeaders,
    tools: base.tools.map((tool: any) => hide(cleanTool(tool))),
  };
}

export function toCredentialFreeEnvelope(connectors: any[]) {
  return {
    version: EXPORT_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    secretsIncluded: false,
    connectors: connectors.map(toCredentialFreeEntry),
  };
}
