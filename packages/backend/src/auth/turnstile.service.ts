import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const TURNSTILE_FAILED_MESSAGE = 'Please complete the verification check and try again.';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5000;

/**
 * Error codes of siteverify that say the check could not be done, rather than
 * that the visitor failed it: a missing or wrong secret (a configuration
 * mistake must not lock every user out) and Cloudflare's own internal error.
 */
const NOT_A_VERDICT = new Set(['missing-input-secret', 'invalid-input-secret', 'internal-error']);

/**
 * The Turnstile site key the sign-in, sign-up and forgot-password forms
 * render, or null when Turnstile is off. Off unless both keys are set: a
 * widget whose token the backend does not check would only slow people down.
 */
export function turnstileSiteKey(config: Pick<ConfigService, 'get'>): string | null {
  const siteKey = config.get<string>('TURNSTILE_SITE_KEY')?.trim();
  const secret = config.get<string>('TURNSTILE_SECRET_KEY')?.trim();
  return siteKey && secret ? siteKey : null;
}

/**
 * Cloudflare Turnstile on password sign-in, sign-up and forgot-password
 * (`POST /api/auth/login`, `/register`, `/forgot-password`).
 *
 * Off unless `TURNSTILE_SECRET_KEY` and `TURNSTILE_SITE_KEY` are set, on
 * Cloud and self-hosted alike. When on, a request without a token, or with
 * one siteverify rejects, is refused (400). When siteverify cannot be reached
 * or cannot give a verdict (timeout, network error, non-2xx answer, a secret
 * it does not accept, its internal error), the request goes through and a
 * warning is logged: an outage at Cloudflare must not stop every sign-in.
 *
 * The MCP authorization pages (/auth/*) have their own forms and are not
 * affected.
 */
@Injectable()
export class TurnstileService {
  private readonly logger = new Logger(TurnstileService.name);
  /** Replaced in specs; the global fetch otherwise. */
  fetchImpl: typeof fetch = (...args) => fetch(...args);

  constructor(private readonly config: ConfigService) {}

  enabled(): boolean {
    return turnstileSiteKey(this.config) !== null;
  }

  async assertHuman(token: unknown, remoteIp?: string | null): Promise<void> {
    if (!this.enabled()) return;
    if (typeof token !== 'string' || !token.trim() || token.length > 2048) {
      throw new BadRequestException(TURNSTILE_FAILED_MESSAGE);
    }
    const body = new URLSearchParams({
      secret: this.config.get<string>('TURNSTILE_SECRET_KEY')!.trim(),
      response: token,
    });
    if (remoteIp) body.set('remoteip', remoteIp);

    let verdict: { success?: unknown; 'error-codes'?: unknown };
    try {
      const res = await this.fetchImpl(SITEVERIFY_URL, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn(`Turnstile check skipped: siteverify answered ${res.status}`);
        return;
      }
      verdict = (await res.json()) as typeof verdict;
    } catch (err) {
      const name = (err as Error)?.name;
      this.logger.warn(
        `Turnstile check skipped: siteverify ${name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'could not be reached'}`,
      );
      return;
    }

    if (verdict?.success === true) return;
    const codes = Array.isArray(verdict?.['error-codes']) ? (verdict['error-codes'] as unknown[]).map(String) : [];
    if (codes.some((c) => NOT_A_VERDICT.has(c))) {
      this.logger.warn(`Turnstile check skipped: siteverify could not verify (${codes.join(', ')})`);
      return;
    }
    throw new BadRequestException(TURNSTILE_FAILED_MESSAGE);
  }
}
