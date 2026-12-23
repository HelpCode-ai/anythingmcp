import { BadRequestException } from '@nestjs/common';
import { getAdapter } from '../adapters/catalog';
import { interpolateString } from '../common/env-interpolation.util';
import { CaCertificateError, normalizeCaCertificate } from '../common/ca-certificate.util';

/**
 * The CA certificate of a PostgreSQL connector (`authConfig.caCertificate`):
 * stored with the credentials, so encrypted and never returned. Clients send
 * it as `caCertificate` next to authConfig, which they cannot read back and so
 * could only replace whole.
 */

/** A `{{VAR}}` reference: its value is checked when the connection is made. */
const VAR_REF = /\{\{[^{}]+\}\}/;

function refuse(reason: string, message: string): never {
  throw new BadRequestException({
    statusCode: 400,
    code: 'invalid_values',
    reason,
    fields: { caCertificate: message },
    message,
  });
}

/**
 * The certificate as it is stored: checked, written out cleanly, '' for none.
 * Throws a 400 that names the field (`fields.caCertificate`) otherwise.
 */
export function storableCaCertificate(value: unknown, baseUrl: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') refuse('no_certificate', 'CA certificate: this must be PEM text.');
  const text = value.trim();
  if (!text) return '';
  // Another driver would ignore it in silence. An address that is still a
  // {{VARIABLE}} is not known yet.
  if (!/^\s*(postgres(ql)?:|\{\{)/i.test(baseUrl)) {
    refuse('not_postgres', 'CA certificate: only PostgreSQL connectors use one.');
  }
  if (VAR_REF.test(text)) return text;
  try {
    return normalizeCaCertificate(text);
  } catch (err) {
    if (err instanceof CaCertificateError) refuse(err.reason, err.message);
    throw err;
  }
}

/**
 * The authConfig to store for a DATABASE connector, with the certificate this
 * save sets, removes (empty) or leaves alone (left out). undefined when this
 * save has nothing to do with one.
 *
 * A save that replaces authConfig without naming the certificate (a retyped
 * password) keeps the stored one: dropping it in silence would stop
 * verifying the server on a connection string with `sslmode=no-verify`.
 */
export function authConfigWithCaCertificate(input: {
  type: string;
  baseUrl: string;
  authConfig?: Record<string, unknown>;
  caCertificate?: string | null;
  stored: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  const { type, baseUrl, authConfig, stored } = input;
  if (type !== 'DATABASE') {
    if (input.caCertificate) refuse('not_postgres', 'CA certificate: only PostgreSQL connectors use one.');
    return undefined;
  }
  if (input.caCertificate !== undefined) {
    const { caCertificate: _replaced, ...rest } = authConfig ?? stored;
    const caCertificate = storableCaCertificate(input.caCertificate, baseUrl);
    if (!caCertificate && authConfig === undefined && !stored.caCertificate) return undefined;
    return caCertificate ? { ...rest, caCertificate } : rest;
  }
  if (!authConfig) return undefined;
  if (authConfig.caCertificate !== undefined) {
    // Unchanged: an edit of something else is not the moment to refuse it.
    if (authConfig.caCertificate === stored.caCertificate) return undefined;
    return { ...authConfig, caCertificate: storableCaCertificate(authConfig.caCertificate, baseUrl) };
  }
  return stored.caCertificate ? { ...authConfig, caCertificate: stored.caCertificate } : undefined;
}

/** Whether a decrypted authConfig holds a certificate, or refers to a variable that does. */
export function hasCaCertificate(authConfig: unknown, envVars: unknown): boolean {
  const value = (authConfig as { caCertificate?: unknown } | null | undefined)?.caCertificate;
  if (typeof value !== 'string') return false;
  const resolved = interpolateString(value, (envVars ?? {}) as Record<string, string>).trim();
  return resolved !== '' && !VAR_REF.test(resolved);
}

/**
 * The variable a catalog connector keeps its certificate in
 * (`POSTGRES_CA_CERT`), so an edit reaches both copies: the variables editor
 * would otherwise show, and one day write back, the old one.
 */
export function caCertificateVariable(config: unknown): string | undefined {
  const slug = (config as { adapterSlug?: unknown } | null | undefined)?.adapterSlug;
  const template = typeof slug === 'string' ? getAdapter(slug)?.connector.authConfig?.caCertificate : undefined;
  return typeof template === 'string' ? /^\{\{([^{}]+)\}\}$/.exec(template)?.[1].trim() : undefined;
}
