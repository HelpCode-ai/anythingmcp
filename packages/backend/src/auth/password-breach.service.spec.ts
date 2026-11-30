import { Logger } from '@nestjs/common';
import { PasswordBreachService } from './password-breach.service';

/**
 * The breached-password check sends only the first 5 hex characters of the
 * SHA-1 (k-anonymity) with padding, compares the suffixes locally, and fails
 * open on any error. On by default for Cloud, off for self-hosted.
 */
describe('PasswordBreachService', () => {
  const PASSWORD = 'Password#123';
  // SHA-1 of PASSWORD, the format of the range API (precomputed).
  const SHA1 = 'BF90A250ED868F4D3C13551DD51023F53362BCA3';
  const PREFIX = SHA1.slice(0, 5);
  const SUFFIX = SHA1.slice(5);

  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  function build(opts: { cloud?: boolean; flag?: string; respond?: () => Promise<Response> } = {}) {
    const config = { get: jest.fn((k: string) => (k === 'PWNED_PASSWORD_CHECK' ? opts.flag : undefined)) };
    const deployment = { isCloud: () => opts.cloud ?? true };
    const service = new PasswordBreachService(config as any, deployment as any);
    const fetchImpl = jest.fn(opts.respond ?? (async () => new Response('', { status: 200 })));
    service.fetchImpl = fetchImpl as any;
    return { service, fetchImpl };
  }
  const body = (...lines: string[]) => async () => new Response(lines.join('\r\n'), { status: 200 });

  it('sends only the 5-character prefix, with padding, and refuses a breached password', async () => {
    const { service, fetchImpl } = build({ respond: body('0000000000000000000000000000000000A:3', `${SUFFIX}:42`) });
    await expect(service.isBreached(PASSWORD)).resolves.toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.pwnedpasswords.com/range/${PREFIX}`);
    expect((init.headers as Record<string, string>)['Add-Padding']).toBe('true');
    expect(url).not.toContain(SUFFIX);
    expect(JSON.stringify(init)).not.toContain(PASSWORD);
    await expect(service.assertNotBreached(PASSWORD)).rejects.toThrow('known data breach');
  });

  it('accepts a password whose suffix is absent or only a padding row (count 0)', async () => {
    await expect(build({ respond: body('0000000000000000000000000000000000A:3') }).service.isBreached(PASSWORD)).resolves.toBe(false);
    await expect(build({ respond: body(`${SUFFIX}:0`) }).service.isBreached(PASSWORD)).resolves.toBe(false);
  });

  it.each([
    ['a network error', async () => { throw new TypeError('fetch failed'); }],
    ['a timeout', async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }],
    ['an error status', async () => new Response('busy', { status: 503 })],
  ])('fails open on %s, logging neither the password nor its hash', async (_label, respond) => {
    const { service } = build({ respond });
    await expect(service.isBreached(PASSWORD)).resolves.toBe(false);
    await expect(service.assertNotBreached(PASSWORD)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(PREFIX);
    expect(logged).not.toContain(SUFFIX);
  });

  it('gives up after a short timeout', async () => {
    const { service, fetchImpl } = build({ respond: body() });
    await service.isBreached(PASSWORD);
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('is on by default for Cloud and off for self-hosted; PWNED_PASSWORD_CHECK overrides both', async () => {
    expect(build({ cloud: true }).service.enabled()).toBe(true);
    expect(build({ cloud: false }).service.enabled()).toBe(false);
    expect(build({ cloud: true, flag: 'off' }).service.enabled()).toBe(false);
    expect(build({ cloud: false, flag: 'on' }).service.enabled()).toBe(true);

    const off = build({ cloud: false, respond: body(`${SUFFIX}:42`) });
    await expect(off.service.isBreached(PASSWORD)).resolves.toBe(false);
    expect(off.fetchImpl).not.toHaveBeenCalled();
  });
});
