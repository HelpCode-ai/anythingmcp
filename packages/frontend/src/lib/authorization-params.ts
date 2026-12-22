/**
 * The "Extra authorization parameters" field of the OAuth settings form:
 * one `name=value` per line, stored as `authConfig.authorizationParams`.
 * The server checks the names and values; this only turns lines into pairs.
 */

/** The stored parameters as the field shows them. */
export function formatAuthorizationParams(
  params: Record<string, string> | undefined | null,
): string {
  if (!params) return '';
  return Object.entries(params)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n');
}

/**
 * The field's text as parameters. Blank lines are skipped; the first `=`
 * separates name and value, so a value may hold `=` itself. A line without a
 * name or a value comes back as `badLine`, for the form to show.
 */
export function parseAuthorizationParams(
  text: string,
): { params: Record<string, string> } | { badLine: string } {
  const params: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf('=');
    const name = at > 0 ? line.slice(0, at).trim() : '';
    const value = at > 0 ? line.slice(at + 1).trim() : '';
    if (!name || !value) return { badLine: line };
    params[name] = value;
  }
  return { params };
}
