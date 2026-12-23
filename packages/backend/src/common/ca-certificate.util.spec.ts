import { X509Certificate } from 'crypto';
import { rootCertificates } from 'tls';
import { caCertificateProblem, MAX_CA_CERTIFICATE_LENGTH, normalizeCaCertificate } from './ca-certificate.util';

// Public root certificates that ship with Node.
const [A, B] = rootCertificates.slice(0, 2).map((pem) => new X509Certificate(pem).toString());
const reason = (text: string) => caCertificateProblem(text)?.reason;

describe('normalizeCaCertificate', () => {
  it('keeps a certificate as it is, and is stable when run again', () => {
    expect(normalizeCaCertificate(A)).toBe(A.trim());
    expect(normalizeCaCertificate(normalizeCaCertificate(A))).toBe(normalizeCaCertificate(A));
  });

  it('keeps every certificate of a bundle and drops its comments', () => {
    expect(normalizeCaCertificate(`# Root A\n${A}\n\nRoot B\n=====\n${B}\n`)).toBe(`${A.trim()}\n${B.trim()}`);
  });

  it.each([
    ['line breaks lost in a one-line field', (pem: string) => pem.replace(/\n/g, '')],
    ['line breaks turned into spaces', (pem: string) => pem.replace(/\n/g, ' ')],
    ['line breaks written as \\n', (pem: string) => pem.replace(/\n/g, '\\n')],
    ['Windows line breaks', (pem: string) => pem.replace(/\n/g, '\r\n')],
  ])('reads a paste with %s', (_name, mangle) => {
    expect(normalizeCaCertificate(mangle(A))).toBe(A.trim());
  });

  it('says what is wrong, without quoting the text', () => {
    expect(reason('hunter2')).toBe('no_certificate');
    expect(reason('')).toBe('no_certificate');
    expect(reason(A.slice(0, 400))).toBe('unreadable');
    expect(reason(A.replace(/\n.{64}\n/, '\n'))).toBe('unreadable');
    expect(reason('-----BEGIN CERTIFICATE-----\nhunter2\n-----END CERTIFICATE-----')).toBe('unreadable');
    expect(reason('x'.repeat(MAX_CA_CERTIFICATE_LENGTH + 1))).toBe('too_large');
    expect(caCertificateProblem('hunter2')?.message).not.toContain('hunter2');
  });

  it.each(['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'])(
    'refuses a text with a %s, next to a certificate too',
    (kind) => {
      expect(reason(`${A}\n-----BEGIN ${kind}-----\nMII\n-----END ${kind}-----`)).toBe('private_key');
    },
  );
});
