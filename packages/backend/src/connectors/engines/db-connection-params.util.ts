/**
 * Connection-string query parameters that make a database driver read a path
 * on the server's own disk (or, for `options`, pass startup options to the
 * server). On AnythingMCP Cloud the server's disk belongs to every workspace,
 * so these are removed from a tenant's connection string before the driver
 * sees it. Self-hosted instances keep them: there the operator owns the disk.
 *
 * - pg (`pg-connection-string`): `sslcert`, `sslkey` and `sslrootcert` are
 *   read with `fs.readFileSync`; `options` is sent as server startup options.
 *   Keys are matched as written (the parser is case-sensitive).
 * - mongodb: `tlsCAFile`, `tlsCRLFile` and `tlsCertificateKeyFile` are read
 *   with `fs.promises.readFile`. The driver matches option names without
 *   regard to case, so this list does too.
 *
 * The other drivers need nothing here: mysql2 takes TLS material as strings
 * and refuses LOCAL INFILE without a stream factory (which a URL cannot
 * supply); the mssql, Oracle and SAP HANA configs are built from the host,
 * port, path and a fixed list of parameters only.
 */
export const CLOUD_BLOCKED_POSTGRES_PARAMS = ['sslcert', 'sslkey', 'sslrootcert', 'options'] as const;
export const CLOUD_BLOCKED_MONGODB_PARAMS = ['tlsCAFile', 'tlsCRLFile', 'tlsCertificateKeyFile'] as const;

/**
 * The connection string as the URL parser inside pg, mysql2 and mongodb reads
 * it: without the control characters and spaces around it, and without any
 * tab or line break in it (https://url.spec.whatwg.org/#concept-basic-url-parser).
 * `URLSearchParams` alone keeps those, so a check on the raw string would read
 * other parameter names than the driver does.
 */
export function asUrlParserInput(connectionString: string): string {
  // Loops rather than /[\x00-\x20]+$/, which backtracks on a long run of spaces.
  let start = 0;
  let end = connectionString.length;
  while (start < end && connectionString.charCodeAt(start) <= 0x20) start++;
  while (end > start && connectionString.charCodeAt(end - 1) <= 0x20) end--;
  return withoutTabsAndLineBreaks(connectionString.slice(start, end));
}

function withoutTabsAndLineBreaks(text: string): string {
  return text.replace(/[\t\n\r]/g, '');
}

/**
 * Decode one `key=value` pair's key the way the drivers do: as
 * `URLSearchParams` does once the URL parser has dropped tabs and line breaks,
 * and also after pg-connection-string's pre-encoding step (applied when the
 * string has a space or a malformed `%` escape). A pair is removed when either
 * reading names a blocked key, so a key the driver would decode to a blocked
 * name cannot slip through.
 */
function decodedKeys(pair: string, preEncode: boolean): string[] {
  const rawKey = withoutTabsAndLineBreaks(pair.split('=')[0]);
  const keys = new Set<string>();
  const read = (k: string) => {
    for (const key of new URLSearchParams(`${k}=`).keys()) keys.add(key);
  };
  read(rawKey);
  if (preEncode) {
    try {
      read(encodeURI(rawKey).replace(/%25(\d\d)/g, '%$1'));
    } catch {
      // encodeURI throws on a lone surrogate; the raw reading still applies.
    }
  }
  return [...keys];
}

/**
 * Remove the given query parameters from a connection string, leaving every
 * other character as it was (credentials, hosts, the remaining parameters and
 * their order). Returns the new string and the names that were removed, never
 * their values.
 */
export function stripConnectionParams(
  connectionString: string,
  blocked: readonly string[],
  options: { caseInsensitive?: boolean } = {},
): { connectionString: string; removed: string[] } {
  // The query starts at the first `?` and ends at `#`: a `?` cannot occur
  // unencoded before it (it ends the authority and the path).
  const hashAt = connectionString.indexOf('#');
  const beforeHash = hashAt === -1 ? connectionString : connectionString.slice(0, hashAt);
  const fragment = hashAt === -1 ? '' : connectionString.slice(hashAt);
  const queryAt = beforeHash.indexOf('?');
  if (queryAt === -1) return { connectionString, removed: [] };

  const norm = (k: string) => (options.caseInsensitive ? k.toLowerCase() : k);
  const blockedSet = new Set(blocked.map(norm));
  const preEncode = / |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(connectionString);

  const removed = new Set<string>();
  const kept = beforeHash
    .slice(queryAt + 1)
    .split('&')
    .filter((pair) => {
      const hit = decodedKeys(pair, preEncode).find((k) => blockedSet.has(norm(k)));
      if (hit === undefined) return true;
      removed.add(blocked.find((b) => norm(b) === norm(hit)) ?? hit);
      return false;
    });
  if (removed.size === 0) return { connectionString, removed: [] };

  const query = kept.join('&');
  return {
    connectionString: `${beforeHash.slice(0, queryAt)}${query ? `?${query}` : ''}${fragment}`,
    removed: [...removed],
  };
}

/**
 * Query parameters that make a driver connect somewhere other than the host
 * named in the connection string, or authenticate with what it finds on the
 * server itself. On AnythingMCP Cloud a connection string carrying one of them
 * is refused (see DatabaseEngine.assertCloudConnectionString):
 *
 * - pg: `host` replaces the URL host (it may also name a Unix socket
 *   directory); `hostaddr` is libpq's literal-address override.
 * - mysql2: `socketPath` connects to a Unix socket instead of the host.
 * - mongodb: `proxyHost` sends the connection through a SOCKS5 proxy; it is
 *   checked like a host rather than refused.
 */
export const CLOUD_REFUSED_POSTGRES_PARAMS = ['host', 'hostaddr'] as const;
export const CLOUD_REFUSED_MYSQL_PARAMS = ['socketPath'] as const;

/**
 * The MongoDB authentication mechanisms a connection string may name on
 * AnythingMCP Cloud: those that take their credentials from the connection
 * string. The others take them from the server itself: MONGODB-AWS reads AWS
 * environment variables and the instance metadata service, MONGODB-OIDC can
 * call the cloud provider's metadata endpoint, GSSAPI uses the server's
 * Kerberos tickets.
 *
 * A list of what is allowed, compared in full, because the driver matches the
 * value as a regular expression: `AWS`, `MONGODB.AWS` and `MONGODB` all select
 * MONGODB-AWS.
 */
export const CLOUD_ALLOWED_MONGODB_AUTH_MECHANISMS = [
  'DEFAULT',
  'SCRAM-SHA-1',
  'SCRAM-SHA-256',
  'PLAIN',
  'MONGODB-X509',
] as const;

/**
 * Find the given query parameters in a connection string and return each
 * occurrence with its decoded value. Keys are decoded the same way as in
 * {@link stripConnectionParams}, so a percent-escaped key is found too. The
 * returned `name` is the spelling from `names`.
 */
export function findConnectionParams(
  connectionString: string,
  names: readonly string[],
  options: { caseInsensitive?: boolean } = {},
): Array<{ name: string; value: string }> {
  const hashAt = connectionString.indexOf('#');
  const beforeHash = hashAt === -1 ? connectionString : connectionString.slice(0, hashAt);
  const queryAt = beforeHash.indexOf('?');
  if (queryAt === -1) return [];

  const norm = (k: string) => (options.caseInsensitive ? k.toLowerCase() : k);
  const wanted = new Map(names.map((n) => [norm(n), n] as const));
  const preEncode = / |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(connectionString);

  const found: Array<{ name: string; value: string }> = [];
  for (const pair of beforeHash.slice(queryAt + 1).split('&')) {
    const hit = decodedKeys(pair, preEncode).find((k) => wanted.has(norm(k)));
    if (hit === undefined) continue;
    const eq = pair.indexOf('=');
    let value = '';
    if (eq !== -1) {
      for (const v of new URLSearchParams(`x=${withoutTabsAndLineBreaks(pair.slice(eq + 1))}`).values()) value = v;
    }
    found.push({ name: wanted.get(norm(hit))!, value });
  }
  return found;
}
