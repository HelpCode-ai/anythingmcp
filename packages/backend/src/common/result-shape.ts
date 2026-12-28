/**
 * How table-like a tool result is, as one number for the `tool_call` log line.
 *
 * A result that is mostly rows with the same flat fields (a SQL query, a list
 * endpoint cut to a few columns) could be written as a table at a fraction of
 * the tokens its JSON costs; a nested one cannot. Whether that is worth
 * building depends on how much of the real traffic is the first kind, and
 * only the running server can say. This measures it without keeping anything
 * of the result: the answer is the share of the compact JSON text that sits
 * in such lists. No field name and no value leaves this file.
 */

/** A list shorter than this is not counted: a table header saves nothing on it. */
export const TABLE_MIN_ROWS = 5;

/**
 * Results over this many characters of compact JSON are not measured. The walk
 * is linear in the result, so the limit is what bounds its time on the event
 * loop (about a millisecond at this size).
 */
export const TABULAR_SHARE_MAX_CHARS = 1_000_000;

/** Lists nested deeper than this are not looked at. Also bounds the recursion. */
const MAX_DEPTH = 6;

/** A value JSON leaves out of an object. */
function isAbsent(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/** A value JSON writes as one scalar. A Date becomes a string. */
function isScalar(value: unknown): boolean {
  return value === null || typeof value !== 'object' || value instanceof Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/** The fields JSON writes for a row of scalars, or null when a field holds a list or an object. */
function flatFields(row: unknown): string[] | null {
  if (!isRecord(row)) return null;
  const fields: string[] = [];
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (isAbsent(value)) continue;
    if (!isScalar(value)) return null;
    fields.push(key);
  }
  return fields;
}

/** Enough rows, every row with the same fields, every field a scalar. */
export function isTable(list: unknown[]): boolean {
  if (list.length < TABLE_MIN_ROWS) return false;
  const first = flatFields(list[0]);
  if (!first || first.length === 0) return false;
  for (let i = 1; i < list.length; i++) {
    const fields = flatFields(list[i]);
    if (!fields || fields.length !== first.length) return false;
    const row = list[i] as Record<string, unknown>;
    for (const key of first) {
      if (!Object.prototype.hasOwnProperty.call(row, key) || isAbsent(row[key])) return false;
    }
  }
  return true;
}

function tabularChars(value: unknown, depth: number): number {
  if (Array.isArray(value)) {
    // A table holds scalars only, so tables never nest and each one is
    // serialized once.
    if (isTable(value)) return (JSON.stringify(value) ?? '').length;
    if (depth >= MAX_DEPTH) return 0;
    let chars = 0;
    for (const item of value) chars += tabularChars(item, depth + 1);
    return chars;
  }
  if (isRecord(value)) {
    if (depth >= MAX_DEPTH) return 0;
    let chars = 0;
    for (const key of Object.keys(value)) chars += tabularChars(value[key], depth + 1);
    return chars;
  }
  return 0;
}

/**
 * The share (0 to 1, two decimals) of a result's compact JSON that is tables.
 * `compactChars` is the length of `JSON.stringify(value)`, which the caller
 * already has. Undefined when the result is too large to measure or cannot be
 * measured: a number that might be wrong is worse than none in the log.
 */
export function tabularShare(value: unknown, compactChars: number): number | undefined {
  if (!(compactChars > 0) || compactChars > TABULAR_SHARE_MAX_CHARS) return undefined;
  if (value === null || typeof value !== 'object') return 0;
  try {
    const share = tabularChars(value, 0) / compactChars;
    return Math.min(1, Math.round(share * 100) / 100);
  } catch {
    // A value JSON cannot write (a BigInt in a row): measuring must never fail a call.
    return undefined;
  }
}
