const FORMULA = '[=+\\-@\\uFF1D\\uFF0B\\uFF0D\\uFF20]';
const AT_START = new RegExp(`^(?=\\s*${FORMULA}|\\t)`);
const AFTER_SEPARATOR = new RegExp(`([,;\\t](?:[^\\S\\t]|")*)(?=${FORMULA})`, 'g');

/**
 * CSV for a spreadsheet. Names of people and connectors are typed by users, so
 * a text that a spreadsheet would run as a formula gets an apostrophe before
 * it. Also inside a text: opened with another separator than it was written
 * with, the file is split there. A line break would start a row, so it becomes
 * a space.
 */
export function toCsv(header: string[], rows: Array<Array<string | number | null>>, separator: ',' | ';'): string {
  const cell = (value: string | number | null): string => {
    if (value === null) return '';
    if (typeof value === 'number') return String(value);
    const text = value.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ').replace(AFTER_SEPARATOR, "$1'").replace(AT_START, "'");
    return /[",;\t]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  // The byte order mark makes Excel read the file as UTF-8.
  return `\uFEFF${[header, ...rows].map((r) => r.map(cell).join(separator)).join('\r\n')}\r\n`;
}
