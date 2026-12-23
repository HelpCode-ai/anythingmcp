/**
 * The pasted CA certificate of a PostgreSQL connector, checked before it is
 * sent, so the message is next to the field and in the user's language. The
 * backend checks it again (ca-certificate.util.ts) and names the same reasons.
 */
export const CA_CERTIFICATE_PROBLEMS = [
  'private_key',
  'no_certificate',
  'unreadable',
  'too_large',
  'not_postgres',
] as const;
export type CaCertificateProblem = (typeof CA_CERTIFICATE_PROBLEMS)[number];

const BEGIN = '-----BEGIN CERTIFICATE-----';
const END = '-----END CERTIFICATE-----';

/** Whether base64 text is one complete DER sequence: a cut-off copy is shorter than it says. */
function isWholeDer(base64: string): boolean {
  let bytes: string;
  try {
    bytes = atob(base64);
  } catch {
    return false;
  }
  if (bytes.charCodeAt(0) !== 0x30) return false;
  const first = bytes.charCodeAt(1);
  if (first < 0x80) return bytes.length === 2 + first;
  const size = first & 0x7f;
  let length = 0;
  for (let i = 0; i < size; i++) length = length * 256 + bytes.charCodeAt(2 + i);
  return bytes.length === 2 + size + length;
}

/** What is wrong with a pasted text; null when it is empty or looks right. */
export function caCertificateProblem(text: string): CaCertificateProblem | null {
  if (!text.trim()) return null;
  if (/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/.test(text)) return 'private_key';
  let at = text.indexOf(BEGIN);
  if (at === -1) return 'no_certificate';
  while (at !== -1) {
    const end = text.indexOf(END, at);
    if (end === -1) return 'unreadable';
    // Line breaks do not matter, nor does a text copied with literal `\n`.
    if (!isWholeDer(text.slice(at + BEGIN.length, end).replace(/\\[rn]|\s/g, ''))) return 'unreadable';
    at = text.indexOf(BEGIN, end);
  }
  return null;
}

/** The reason the backend refused a certificate for, from an error's body; null for any other error. */
export function refusedCaCertificate(err: unknown): CaCertificateProblem | null {
  const body = (err as { body?: { fields?: { caCertificate?: unknown }; reason?: unknown } } | null)?.body;
  if (!body?.fields?.caCertificate) return null;
  return CA_CERTIFICATE_PROBLEMS.find((p) => p === body.reason) ?? 'unreadable';
}

/** Whether a connection string is PostgreSQL's, the only driver that uses the field. */
export function isPostgresUrl(url: string | null | undefined): boolean {
  return /^\s*postgres(ql)?:/i.test(url ?? '');
}

/** Bring the field and its message into view: the save button of the edit page is far below it. */
export function showCaCertificateField(): void {
  const field = document.getElementById('caCertificate');
  field?.scrollIntoView({ block: 'center' });
  field?.focus({ preventScroll: true });
}
