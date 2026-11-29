/**
 * What went wrong in a JSON.parse of a string the caller must not see, without
 * any of its content.
 *
 * V8's messages quote the input: `Unexpected token 's', "sk_live_ab"... is not
 * valid JSON`. When the string was rendered from a template that holds
 * connector env vars or a login password, that quote can carry part of a
 * credential, and the message ends up in tool results, logs and the database.
 * Only the kind of error is kept, so the caller still sees that the JSON was
 * malformed, truncated or empty.
 */
export function jsonParseErrorKind(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/unexpected end of json input/i.test(message)) return 'it ends too early';
  if (/unexpected non-whitespace character after json/i.test(message)) {
    return 'there is text after the JSON value';
  }
  if (/expected (double-quoted )?property name/i.test(message)) {
    return 'a property name is missing or not in double quotes';
  }
  if (/unterminated string/i.test(message)) return 'a string is not closed';
  if (/expected ',' or/i.test(message)) return 'a comma or closing bracket is missing';
  if (/expected ':'/i.test(message)) return 'a colon after a property name is missing';
  if (/bad control character/i.test(message)) {
    return 'a string holds an unescaped control character';
  }
  return 'it is not valid JSON';
}
