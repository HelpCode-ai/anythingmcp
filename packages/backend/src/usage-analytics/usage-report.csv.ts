/**
 * CSV for a spreadsheet. A text that a spreadsheet would run as a formula gets
 * a leading apostrophe: names of people and connectors are typed by users.
 */
export function toCsv(header: string[], rows: Array<Array<string | number | null>>, separator: ',' | ';'): string {
  const cell = (value: string | number | null): string => {
    if (value === null) return '';
    if (typeof value === 'number') return String(value);
    const text = /^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/.test(value) ? `'${value}` : value;
    return /[",;\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  // The byte order mark makes Excel read the file as UTF-8.
  return `\uFEFF${[header, ...rows].map((r) => r.map(cell).join(separator)).join('\r\n')}\r\n`;
}
