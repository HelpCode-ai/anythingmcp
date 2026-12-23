import { X509Certificate } from 'crypto';

/**
 * The CA certificate a user pastes so a connector can verify a server whose
 * certificate is not signed by a public authority (a private CA, Supabase's
 * connection pooler). PEM text, one certificate or a bundle.
 */

/** The field's name in the dashboard, as error texts quote it. */
export const CA_CERTIFICATE_FIELD = '"CA certificate" field';

/** AWS's global RDS bundle, the largest one people use, is about 165 KB. */
export const MAX_CA_CERTIFICATE_LENGTH = 512 * 1024;

const BEGIN = '-----BEGIN CERTIFICATE-----';
const END = '-----END CERTIFICATE-----';

export type CaCertificateProblem = 'private_key' | 'no_certificate' | 'unreadable' | 'too_large';

const MESSAGES: Record<CaCertificateProblem, string> = {
  private_key:
    'CA certificate: this contains a private key. Paste only the certificate, from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----, and keep the key to yourself.',
  no_certificate:
    'CA certificate: this is not a PEM certificate. Paste the whole file as text, including the -----BEGIN CERTIFICATE----- and -----END CERTIFICATE----- lines.',
  unreadable:
    'CA certificate: a certificate in this text cannot be read. It may be cut off or changed; copy the whole file again.',
  too_large: 'CA certificate: this text is too long. Paste only the CA certificate your server needs.',
};

/** Never quotes the pasted text: only says what is wrong with it. */
export class CaCertificateError extends Error {
  constructor(readonly reason: CaCertificateProblem) {
    super(MESSAGES[reason]);
    this.name = 'CaCertificateError';
  }
}

/**
 * The certificates of a pasted PEM text, checked and written out cleanly.
 *
 * Line breaks do not matter: a text pasted into a one-line field, or copied
 * with literal `\n` sequences, reads the same. Anything outside the
 * certificate blocks (the comments of a bundle) is dropped. Throws
 * {@link CaCertificateError} on anything else.
 */
export function normalizeCaCertificate(text: string): string {
  if (text.length > MAX_CA_CERTIFICATE_LENGTH) throw new CaCertificateError('too_large');
  if (/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/.test(text)) throw new CaCertificateError('private_key');

  const blocks: string[] = [];
  let at = 0;
  for (;;) {
    const begin = text.indexOf(BEGIN, at);
    if (begin === -1) break;
    const end = text.indexOf(END, begin);
    if (end === -1) throw new CaCertificateError('unreadable');
    const body = text.slice(begin + BEGIN.length, end).replace(/\\[rn]|\s/g, '');
    const pem = `${BEGIN}\n${(body.match(/.{1,64}/g) ?? []).join('\n')}\n${END}`;
    try {
      new X509Certificate(pem);
    } catch {
      throw new CaCertificateError('unreadable');
    }
    blocks.push(pem);
    at = end + END.length;
  }
  if (blocks.length === 0) throw new CaCertificateError('no_certificate');
  // No trailing line break: values are trimmed on their way into the store.
  return blocks.join('\n');
}

/** Why this text is refused, or undefined when it holds readable certificates. */
export function caCertificateProblem(text: string): CaCertificateError | undefined {
  try {
    normalizeCaCertificate(text);
    return undefined;
  } catch (err) {
    if (err instanceof CaCertificateError) return err;
    throw err;
  }
}
