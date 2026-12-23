import { readFileSync } from 'fs';
import type { ConnectionOptions } from 'tls';
import { CA_CERTIFICATE_FIELD, normalizeCaCertificate } from '../../common/ca-certificate.util';
import { findConnectionParams, stripConnectionParams } from './db-connection-params.util';

/**
 * Verifying a PostgreSQL server with the connector's own CA certificate
 * (`authConfig.caCertificate`).
 *
 * Without one, pg decides alone from the connection string, and pg 8 treats
 * `sslmode=prefer`, `require` and `verify-ca` like `verify-full`: a server
 * whose certificate comes from a private CA is refused, and only
 * `sslmode=no-verify` connects, unverified.
 */

/** Everything in a connection string that pg turns into its `ssl` option. */
const TLS_PARAMS = [
  'ssl',
  'sslmode',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'sslnegotiation',
  'uselibpqcompat',
] as const;

export interface PostgresConnection {
  connectionString: string;
  ssl?: ConnectionOptions;
  sslnegotiation?: 'postgres' | 'direct';
}

/**
 * The connection with `caCertificate` as the only trusted authority: always
 * encrypted, always verified, whatever `sslmode` says. The TLS parameters
 * leave the connection string, because pg lets what it parses from there
 * replace the `ssl` option: `?sslmode=require` would drop the certificate.
 *
 * What the other parameters mean is kept: a client certificate (`sslcert`,
 * `sslkey`: removed on AnythingMCP Cloud before this, see
 * db-connection-params.util), `sslnegotiation`, and libpq's rule that
 * `require` and `verify-ca` do not check the host name, for those who ask for
 * it with `uselibpqcompat=true`.
 */
export function withCaCertificate(connectionString: string, caCertificate: string): PostgresConnection {
  // As the parser does, the last occurrence of a parameter counts.
  const params = new Map(findConnectionParams(connectionString, TLS_PARAMS).map((p) => [p.name, p.value]));
  const cert = params.get('sslcert');
  const key = params.get('sslkey');
  const anyHost =
    params.get('uselibpqcompat') === 'true' && ['require', 'verify-ca'].includes(params.get('sslmode') ?? '');
  // pg refuses any other value itself, naming the two it takes.
  const sslnegotiation = params.get('sslnegotiation') as PostgresConnection['sslnegotiation'];
  return {
    connectionString: stripConnectionParams(connectionString, TLS_PARAMS).connectionString,
    ssl: {
      ca: normalizeCaCertificate(caCertificate),
      rejectUnauthorized: true,
      ...(cert ? { cert: readFileSync(cert, 'utf8') } : {}),
      ...(key ? { key: readFileSync(key, 'utf8') } : {}),
      ...(anyHost ? { checkServerIdentity: () => undefined } : {}),
    },
    ...(sslnegotiation ? { sslnegotiation } : {}),
  };
}

/** OpenSSL's codes for "this certificate leads to no authority I trust". */
const UNTRUSTED_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
]);

/**
 * The same error, saying which field of the connector fixes it when the
 * server's certificate leads to no trusted authority. Any other error (an
 * expired certificate, one for another host name) comes back as it is.
 */
export function explainCertificateError(err: unknown, hasCaCertificate: boolean): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || !UNTRUSTED_CODES.has(code)) return err;
  const fix = hasCaCertificate
    ? `It is not signed by the certificate in the ${CA_CERTIFICATE_FIELD} of this connector: paste the current CA certificate of your database there.`
    : 'It is signed by an authority this server does not know, as with a private CA or Supabase\'s connection pooler. ' +
      `Paste the CA certificate of your database (PEM) in the ${CA_CERTIFICATE_FIELD} of this connector.`;
  return Object.assign(
    new Error(`The PostgreSQL server's certificate could not be verified (${code}). ${fix}`, { cause: err }),
    { code },
  );
}
