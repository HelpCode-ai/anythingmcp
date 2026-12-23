import { X509Certificate } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { rootCertificates } from 'tls';
import { explainCertificateError, withCaCertificate } from './postgres-tls.util';

const CA = new X509Certificate(rootCertificates[0]).toString();
const URL = 'postgresql://app:p%40ss@db.example.com:5432/shop';

describe('withCaCertificate', () => {
  it.each(['', '?sslmode=require', '?sslmode=no-verify', '?sslmode=disable', '?ssl=true', '?sslmode=verify-full&sslrootcert=/x'])(
    'verifies against the certificate with %s, which pg would let win over the ssl option',
    (query) => {
      const out = withCaCertificate(URL + query, CA);
      expect(out.connectionString).toBe(URL);
      expect(out.ssl).toEqual({ ca: CA.trim(), rejectUnauthorized: true });
    },
  );

  it('keeps every other parameter', () => {
    expect(withCaCertificate(`${URL}?application_name=x&sslmode=require&connect_timeout=5`, CA).connectionString).toBe(
      `${URL}?application_name=x&connect_timeout=5`,
    );
  });

  it('keeps sslnegotiation as an option of its own', () => {
    expect(withCaCertificate(`${URL}?sslnegotiation=direct`, CA)).toMatchObject({
      connectionString: URL,
      sslnegotiation: 'direct',
    });
  });

  it('keeps a client certificate named in the string', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-tls-'));
    try {
      writeFileSync(join(dir, 'c'), 'client-cert');
      writeFileSync(join(dir, 'k'), 'client-key');
      const out = withCaCertificate(`${URL}?sslcert=${join(dir, 'c')}&sslkey=${join(dir, 'k')}`, CA);
      expect(out.ssl).toMatchObject({ cert: 'client-cert', key: 'client-key', rejectUnauthorized: true });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('skips the host name only where uselibpqcompat asks for libpq semantics', () => {
    const skips = (query: string) => !!withCaCertificate(URL + query, CA).ssl?.checkServerIdentity;
    expect(skips('?uselibpqcompat=true&sslmode=require')).toBe(true);
    expect(skips('?uselibpqcompat=true&sslmode=verify-ca')).toBe(true);
    expect(skips('?uselibpqcompat=true&sslmode=verify-full')).toBe(false);
    expect(skips('?sslmode=verify-ca')).toBe(false);
  });
});

describe('explainCertificateError', () => {
  const tlsError = (code: string) => Object.assign(new Error('self-signed certificate in certificate chain'), { code });

  it('names the field, and keeps the code and the cause', () => {
    const err = tlsError('SELF_SIGNED_CERT_IN_CHAIN');
    const out = explainCertificateError(err, false) as Error & { code: string };
    expect(out.message).toContain('"CA certificate" field');
    expect(out.message).toContain('SELF_SIGNED_CERT_IN_CHAIN');
    expect(out.code).toBe('SELF_SIGNED_CERT_IN_CHAIN');
    expect(out.cause).toBe(err);
  });

  it('says that the stored certificate does not fit when there is one', () => {
    const out = explainCertificateError(tlsError('UNABLE_TO_GET_ISSUER_CERT_LOCALLY'), true) as Error;
    expect(out.message).toMatch(/not signed by the certificate in the "CA certificate" field/);
  });

  it.each(['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ECONNREFUSED', '28P01'])('leaves %s as it is', (code) => {
    const err = tlsError(code);
    expect(explainCertificateError(err, false)).toBe(err);
  });
});
