import { trimTrailingSlashes } from './address-fix';
import { isOdooAdapter } from './odoo-database-hint';
import { isOdooModelName } from './odoo-field-suggestions';

/**
 * File content left out of Odoo tool results above a size limit.
 *
 * Odoo returns binary fields (an attachment's `datas` or `raw`, image fields
 * such as `image_1920`) inline as base64, so `odoo_read`, `odoo_search_read`
 * and `odoo_call_method` on `ir.attachment` or on records with pictures can
 * send several MB per record. A model cannot read a 9 MB base64 string, and a
 * series of such calls loads the backend for nothing (one series sent about
 * 360 MB in 11 minutes).
 *
 * Every string value of the result of a tool of the Odoo catalog adapters
 * (`odoo`, `odoo-jsonrpc`) that is base64 text longer than
 * {@link ODOO_BINARY_INLINE_LIMIT} characters is therefore replaced by a short
 * note: the file's size and, when the record's model and id are known, a link
 * that opens it in Odoo (`/web/content/<id>` for an attachment,
 * `/web/content/<model>/<id>/<field>` for any other record). The limit is on
 * the base64 text as Odoo sends it, which is what the result would carry; a
 * 2 MB base64 string holds a file of about 1.5 MB. Smaller values stay inline,
 * unchanged.
 *
 * The rule is keyed on the adapter slug in code, not on the catalog's
 * response mapping, so it applies to connectors installed before it. Cloud and
 * self-hosted instances behave the same. Other connectors are not scanned.
 */

/** The longest base64 string, in characters, an Odoo tool result keeps inline. */
export const ODOO_BINARY_INLINE_LIMIT = 2 * 1024 * 1024;

/** How deep the result is walked; Odoo results are a few levels deep. */
const MAX_DEPTH = 32;

/** Characters looked at in each of three places to tell base64 from text. */
const SAMPLE = 4096;

const BASE64_BODY = /^[A-Za-z0-9+/\r\n]+$/;
const BASE64_END = /^[A-Za-z0-9+/\r\n]*={0,2}$/;

/** Attachment fields whose content `/web/content/<id>` serves. */
const ATTACHMENT_CONTENT_FIELDS = new Set(['datas', 'raw', 'db_datas']);

export interface OdooBinaryCapContext {
  /** The connector's Odoo address (ODOO_URL, or its base URL). */
  odooUrl?: string;
  /** The model the tool read (its `model` argument, or the model in its path). */
  model?: string;
}

/**
 * The model a call of an Odoo tool reads: its `model` argument, else the model
 * a JSON-2 tool names in its path (`/res.partner/search_read`).
 */
export function odooModelOfCall(params: Record<string, unknown> | undefined, path: unknown): string | undefined {
  const fromArgs = params?.model;
  if (isOdooModelName(fromArgs)) return fromArgs;
  const match = typeof path === 'string' ? /^\/([^/{}]+)\/[^/]+$/.exec(path) : null;
  return match && isOdooModelName(match[1]) ? match[1] : undefined;
}

/**
 * `value` with large base64 strings replaced by a note, for a tool of the
 * Odoo catalog adapters; any other adapter's result is returned as it is.
 *
 * The parsed body is changed in place and returned: each string's length is
 * read where it lies, nothing is copied or serialised to measure it, and a
 * replaced value is dropped before anything downstream (redaction, cache,
 * call log, rendering) walks or serialises it. The engine's body belongs to
 * this one call, so nothing else sees the change.
 */
export function capOdooBinaries<T>(value: T, adapterSlug: string | undefined, context: OdooBinaryCapContext = {}): T {
  if (!adapterSlug || !isOdooAdapter(adapterSlug)) return value;
  const base = odooBaseUrl(context.odooUrl);
  const model = isOdooModelName(context.model) ? context.model : undefined;
  if (typeof value === 'string') return capString(value, undefined) as T;
  return walk(value, model, base, 0) as T;
}

function walk(value: unknown, model: string | undefined, base: string | undefined, depth: number): unknown {
  if (value === null || typeof value !== 'object' || depth > MAX_DEPTH) return value;

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item === 'string') {
        if (item.length > ODOO_BINARY_INLINE_LIMIT) value[i] = capString(item, undefined);
      } else if (item !== null && typeof item === 'object') {
        walk(item, model, base, depth + 1);
      }
    }
    return value;
  }

  const obj = value as Record<string, unknown>;
  // A record has a positive integer id. A JSON-RPC envelope has one too (the
  // request id), and so it is not a record; nor is a wrapper such as
  // `{ length, records }`, whose records still belong to the model read.
  const id = obj.id;
  const recordId =
    typeof obj.jsonrpc !== 'string' && typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined;
  // A record's related records (nested objects) are of other models.
  const childModel = recordId === undefined ? model : undefined;
  for (const key of Object.keys(obj)) {
    const item = obj[key];
    if (typeof item === 'string') {
      if (item.length > ODOO_BINARY_INLINE_LIMIT) {
        obj[key] = capString(
          item,
          recordId !== undefined && model && base ? contentUrl(base, model, recordId, key) : undefined,
        );
      }
    } else if (item !== null && typeof item === 'object') {
      walk(item, childModel, base, depth + 1);
    }
  }
  return obj;
}

function capString(value: string, url: string | undefined): string {
  if (value.length <= ODOO_BINARY_INLINE_LIMIT || !looksLikeBase64(value)) return value;
  const where = url
    ? `Open or download it in Odoo: ${url}`
    : 'Open the record in Odoo to open or download it.';
  return (
    `[File content not returned: ${megabytes(decodedBytes(value))} ` +
    `(${megabytes(value.length)} as base64), over the ${megabytes(ODOO_BINARY_INLINE_LIMIT)} limit ` +
    `for file content in a tool result. ${where}]`
  );
}

/**
 * Base64 at the start, the middle and the end. Looking at three samples, not
 * the whole string, keeps this cheap on a 10 MB value; a large text field
 * (HTML, a log) has spaces or punctuation in its first few KB.
 */
function looksLikeBase64(value: string): boolean {
  const n = value.length;
  const middle = Math.floor(n / 2);
  return (
    BASE64_BODY.test(value.slice(0, SAMPLE)) &&
    BASE64_BODY.test(value.slice(middle - SAMPLE / 2, middle + SAMPLE / 2)) &&
    BASE64_END.test(value.slice(n - SAMPLE))
  );
}

/** The size of the file a base64 string holds, without decoding it. */
function decodedBytes(value: string): number {
  let padding = 0;
  if (value.endsWith('==')) padding = 2;
  else if (value.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The Odoo address a link starts with: ODOO_URL as entered, or the JSON-2
 * adapter's base URL without its `/json/2`. Anything but http(s) gives none.
 */
function odooBaseUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const base = trimTrailingSlashes(raw.trim()).replace(/\/json\/2$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(base)) return undefined;
  // A user name or password in the address never goes into a link.
  try {
    const url = new URL(base);
    if (!url.username && !url.password) return base;
    url.username = '';
    url.password = '';
    return trimTrailingSlashes(url.toString());
  } catch {
    return undefined;
  }
}

function contentUrl(base: string, model: string, id: number, field: string): string {
  if (model === 'ir.attachment' && ATTACHMENT_CONTENT_FIELDS.has(field)) return `${base}/web/content/${id}`;
  return `${base}/web/content/${model}/${id}/${encodeURIComponent(field)}`;
}
