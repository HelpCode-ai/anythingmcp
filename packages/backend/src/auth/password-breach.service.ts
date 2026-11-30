import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { DeploymentService } from '../common/deployment.service';
import { envFlag } from '../common/env-flag.util';

export const BREACHED_PASSWORD_MESSAGE =
  'This password has appeared in a known data breach, so it is easy to guess. Please choose a different password.';

/** The Have I Been Pwned "Pwned Passwords" range API (k-anonymity). */
const RANGE_URL = 'https://api.pwnedpasswords.com/range/';
const TIMEOUT_MS = 1500;

/**
 * Refuses a new password that appears in the Have I Been Pwned "Pwned
 * Passwords" corpus. Used at sign-up, password change and password reset.
 *
 * Only the first 5 hex characters of the password's SHA-1 leave the server
 * (k-anonymity range query), with `Add-Padding: true` so the size of the
 * answer says nothing either. The comparison with the returned suffixes
 * happens here. Neither the password nor its hash is ever logged.
 *
 * Fails open: a timeout (1.5 s), a network error or an unexpected answer lets
 * the password through, with a warning in the log, so the check can never
 * stop people from signing up or resetting a password.
 *
 * `PWNED_PASSWORD_CHECK=on|off` decides; unset, it is on for AnythingMCP
 * Cloud and off for self-hosted instances (which may have no outbound
 * internet access).
 */
@Injectable()
export class PasswordBreachService {
  private readonly logger = new Logger(PasswordBreachService.name);
  /** Replaced in specs; the global fetch otherwise. */
  fetchImpl: typeof fetch = (...args) => fetch(...args);

  constructor(
    private readonly config: ConfigService,
    private readonly deployment: DeploymentService,
  ) {}

  enabled(): boolean {
    return envFlag(this.config.get<string>('PWNED_PASSWORD_CHECK'), this.deployment.isCloud());
  }

  /** True when the check is on and the password is known to be breached (false when unsure). */
  async isBreached(password: string): Promise<boolean> {
    if (!this.enabled() || !password) return false;
    const count = await this.breachCount(password);
    return count !== null && count >= 1;
  }

  /** Throws 400 with BREACHED_PASSWORD_MESSAGE when the password is known to be breached. */
  async assertNotBreached(password: string): Promise<void> {
    if (await this.isBreached(password)) throw new BadRequestException(BREACHED_PASSWORD_MESSAGE);
  }

  /** How often the password appears in the corpus; null when that could not be found out. */
  async breachCount(password: string): Promise<number | null> {
    // SHA-1 is the range API's lookup format (k-anonymity), not a stored
    // password hash: nothing derived from the password is kept or logged.
    const sha1 = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
    const prefix = sha1.slice(0, 5);
    const suffix = sha1.slice(5);
    try {
      const res = await this.fetchImpl(RANGE_URL + prefix, {
        headers: { 'Add-Padding': 'true', 'User-Agent': 'AnythingMCP-password-check' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn(`Breached-password check skipped: the range API answered ${res.status}`);
        return null;
      }
      const body = await res.text();
      for (const line of body.split('\n')) {
        const [candidate, count] = line.trim().split(':');
        if (candidate?.toUpperCase() === suffix) {
          const n = Number.parseInt(count ?? '', 10);
          // Padding rows carry a count of 0.
          return Number.isFinite(n) ? n : null;
        }
      }
      return 0;
    } catch (err) {
      const name = (err as Error)?.name;
      this.logger.warn(
        `Breached-password check skipped: ${name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'request failed'}`,
      );
      return null;
    }
  }
}
