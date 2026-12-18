import { isIP } from 'net';
import { encrypt, decrypt } from '../common/crypto/encryption.util';
import {
  SsrfBlockedError,
  assertSafeOutboundHost,
  resolveSafeOutboundHost,
} from '../common/ssrf.util';

/**
 * Helpers for the SMTP server a workspace admin configures under
 * Settings → Email (org_settings key `smtp_config`).
 *
 * On Cloud that host is typed by a workspace admin, and every sign-up is the
 * admin of its own workspace. So there it goes through the outbound guard:
 * private, loopback and link-local addresses are refused (unless the operator
 * ignoring the operator allowlist) and the connection is pinned to
 * the address that was checked. Self-hosted, the workspace admin is the
 * operator and an internal relay is the normal setup, so the host is used as
 * entered, as before (same reasoning as the instance-wide SSRF allowlist,
 * which only a self-hosted admin may edit). On both, errors shown to the
 * admin never carry the remote server's reply or an internal address.
 */

const SEALED_PREFIX = 'enc:v1:';

function aadFor(organizationId: string): string {
  return `smtp_config:${organizationId}`;
}

/**
 * Encrypt the SMTP password for storage, bound to its workspace. Without an
 * ENCRYPTION_KEY (some local setups) it is stored as before.
 */
export function sealSmtpPass(
  pass: string,
  organizationId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = env.ENCRYPTION_KEY;
  if (!pass || !key || pass.startsWith(SEALED_PREFIX)) return pass;
  return SEALED_PREFIX + encrypt(pass, key, aadFor(organizationId));
}

/**
 * The stored password in clear. Values saved before encryption existed are
 * plain text and returned as they are; they are encrypted on the next save.
 */
export function openSmtpPass(
  stored: string | undefined | null,
  organizationId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!stored) return '';
  if (!stored.startsWith(SEALED_PREFIX)) return stored;
  const key = env.ENCRYPTION_KEY;
  if (!key) throw new Error('ENCRYPTION_KEY is not set: the workspace SMTP password cannot be read');
  return decrypt(stored.slice(SEALED_PREFIX.length), key, aadFor(organizationId));
}

/**
 * The operator allowlist (SSRF_ALLOWED_HOSTS) lets connectors reach chosen
 * internal services, e.g. the bundled MOTIS timetable on Cloud. It is not a
 * reason to let a tenant's mail client connect there, so it is ignored here.
 */
const CLOUD_VET = { skipAllowlists: true } as const;

export const SMTP_HOST_BLOCKED_MESSAGE =
  'This SMTP host is not allowed: private, loopback and link-local addresses are blocked. ' +
  'Use your mail provider\'s public SMTP host.';

/**
 * Refuse a host the outbound guard blocks (only when `enforce`, i.e. on
 * Cloud). Used when the admin saves the settings, so a blocked host is
 * reported right away.
 */
export async function assertSmtpHostAllowed(host: string, enforce: boolean): Promise<void> {
  if (!enforce) return;
  await assertSafeOutboundHost(host, process.env, CLOUD_VET);
}

/**
 * The address to connect to. With `enforce` (Cloud): the guard first, then
 * the checked IP with the name kept for TLS (no second DNS answer in
 * between), with the allowlists ignored. Without it (self-hosted),
 * the host as entered.
 */
export async function pinSmtpHost(
  host: string,
  enforce: boolean,
): Promise<{ host: string; servername?: string }> {
  if (!enforce) return { host };
  if (isIP(host)) {
    await assertSafeOutboundHost(host, process.env, CLOUD_VET);
    return { host };
  }
  const addresses = await resolveSafeOutboundHost(host, process.env, CLOUD_VET);
  const pick = addresses?.find((a) => a.family === 4) ?? addresses?.[0];
  return pick ? { host: pick.address, servername: host } : { host };
}

export type SmtpErrorKind =
  | 'blocked'
  | 'auth'
  | 'timeout'
  | 'refused'
  | 'dns'
  | 'tls'
  | 'protocol'
  | 'rejected'
  | 'other';

export function smtpErrorKind(err: any): SmtpErrorKind {
  if (err instanceof SsrfBlockedError || err?.name === 'SsrfBlockedError') return 'blocked';
  const codes = [err?.code, err?.originalCode, err?.errno].filter(Boolean).map(String);
  const has = (...c: string[]) => codes.some((x) => c.includes(x));
  if (has('EAUTH', 'ENOAUTH')) return 'auth';
  if (err?.timeoutType || has('ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET_TIMEOUT')) return 'timeout';
  if (has('ECONNREFUSED')) return 'refused';
  if (has('EDNS', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL')) return 'dns';
  if (has('ETLS') || /\b(tls|ssl|certificate|wrong version number)\b/i.test(String(err?.message || ''))) {
    return 'tls';
  }
  if (has('EPROTOCOL')) return 'protocol';
  if (has('EENVELOPE', 'EMESSAGE')) return 'rejected';
  return 'other';
}

const MESSAGES: Record<SmtpErrorKind, string> = {
  blocked: SMTP_HOST_BLOCKED_MESSAGE,
  auth: 'Authentication failed: check the SMTP user and password',
  timeout: 'Connection timed out',
  refused: 'Connection refused',
  dns: 'SMTP host not found',
  tls: 'TLS handshake failed: check the port and the TLS setting',
  protocol: 'The server did not answer as an SMTP server',
  rejected: 'The SMTP server rejected the message',
  other: 'Connection failed',
};

/**
 * A message for the admin that names what went wrong without echoing the
 * remote server's reply or an internal address (the raw text is logged
 * server-side only).
 */
export function describeSmtpError(err: any): string {
  return MESSAGES[smtpErrorKind(err)];
}
