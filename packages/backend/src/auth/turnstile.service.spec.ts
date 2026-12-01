import { BadRequestException, Logger } from '@nestjs/common';
import { TurnstileService, turnstileSiteKey } from './turnstile.service';

/**
 * Turnstile is off unless both keys are set. When on, a missing or rejected
 * token is refused; when siteverify cannot give a verdict the request goes
 * through with a warning.
 */
describe('TurnstileService', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const keys = { TURNSTILE_SITE_KEY: '0x4AAAAsite', TURNSTILE_SECRET_KEY: '0x4AAAAsecret' };
  function build(env: Record<string, string | undefined>, respond?: () => Promise<Response>) {
    const config = { get: (k: string) => env[k] };
    const service = new TurnstileService(config as any);
    const fetchImpl = jest.fn(respond ?? (async () => Response.json({ success: true })));
    service.fetchImpl = fetchImpl as any;
    return { service, fetchImpl, config };
  }

  it('is off, and checks nothing, unless both keys are set', async () => {
    for (const env of [{}, { TURNSTILE_SITE_KEY: 'k' }, { TURNSTILE_SECRET_KEY: 's' }]) {
      const { service, fetchImpl, config } = build(env);
      expect(service.enabled()).toBe(false);
      expect(turnstileSiteKey(config)).toBeNull();
      await expect(service.assertHuman(undefined, '203.0.113.5')).resolves.toBeUndefined();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    expect(turnstileSiteKey(build(keys).config)).toBe('0x4AAAAsite');
  });

  it('refuses a missing token without calling siteverify', async () => {
    const { service, fetchImpl } = build(keys);
    await expect(service.assertHuman(undefined)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.assertHuman('  ')).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts secret, token and the client address to siteverify, and accepts a success', async () => {
    const { service, fetchImpl } = build(keys);
    await expect(service.assertHuman('tok', '203.0.113.5')).resolves.toBeUndefined();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(init.method).toBe('POST');
    const body = init.body as URLSearchParams;
    expect(body.get('secret')).toBe('0x4AAAAsecret');
    expect(body.get('response')).toBe('tok');
    expect(body.get('remoteip')).toBe('203.0.113.5');
  });

  it('leaves remoteip out when the address is unknown', async () => {
    const { service, fetchImpl } = build(keys);
    await service.assertHuman('tok', undefined);
    expect(((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as URLSearchParams).has('remoteip')).toBe(false);
  });

  it('refuses a token siteverify rejects', async () => {
    const { service } = build(keys, async () =>
      Response.json({ success: false, 'error-codes': ['invalid-input-response'] }),
    );
    await expect(service.assertHuman('bad')).rejects.toThrow('verification check');
    const { service: reused } = build(keys, async () =>
      Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] }),
    );
    await expect(reused.assertHuman('used')).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['a network error', async () => { throw new TypeError('fetch failed'); }],
    ['a timeout', async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); }],
    ['a 5xx answer', async () => new Response('down', { status: 502 })],
    ['a secret siteverify does not accept', async () => Response.json({ success: false, 'error-codes': ['invalid-input-secret'] })],
    ['its internal error', async () => Response.json({ success: false, 'error-codes': ['internal-error'] })],
  ])('lets the request through on %s, with a warning', async (_label, respond) => {
    const { service } = build(keys, respond);
    await expect(service.assertHuman('tok', '203.0.113.5')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('0x4AAAAsecret');
  });
});
