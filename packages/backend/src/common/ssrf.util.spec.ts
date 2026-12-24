import * as dns from 'dns';
import { Agent } from 'undici';
import {
  assertOutboundUrlBeforeConnect,
  CONNECT_ATTEMPT_TIMEOUT_MS,
  createSsrfGuardedAgents,
  createSsrfGuardedDispatcher,
  extractSsrfBlockedHostname,
} from './ssrf.util';

const ENV_ON = { SSRF_GUARD: 'enabled' } as NodeJS.ProcessEnv;

describe('extractSsrfBlockedHostname', () => {
  // The allowlist is checked before the IP / loopback / DNS checks, so every
  // one of these is genuinely fixable by allowlisting the host.
  it.each([
    ["SSRF guard: address '192.168.1.50' is not a public IP", '192.168.1.50'],
    ["SSRF guard: hostname 'localhost' is loopback / local", 'localhost'],
    [
      "SSRF guard: hostname 'internal.example' resolves to non-public address '10.0.0.5'",
      'internal.example',
    ],
    [
      "SSRF guard: cannot resolve 'other-mcp-server': getaddrinfo ENOTFOUND other-mcp-server",
      'other-mcp-server',
    ],
    [
      "Host not found: 'nina.api.proxy.bund.dev' could not be resolved (ENOTFOUND). Check the address in the connector settings.",
      'nina.api.proxy.bund.dev',
    ],
  ])('extracts the host from %s', (message, expected) => {
    expect(extractSsrfBlockedHostname(message)).toBe(expected);
  });

  it.each([
    "SSRF guard: invalid URL 'not a url'",
    "SSRF guard: protocol 'file:' is not allowed",
    'SSRF guard: empty hostname',
    'ECONNREFUSED 127.0.0.1:3000',
    '',
  ])('returns undefined for %s (allowlisting would not help)', (message) => {
    expect(extractSsrfBlockedHostname(message)).toBeUndefined();
  });
});

describe('assertSafeOutboundHost on a name that does not resolve', () => {
  it('says the host was not found instead of reporting a policy block', async () => {
    const { assertSafeOutboundHost } = await import('./ssrf.util');
    await expect(
      assertSafeOutboundHost('no-such-host.invalid', { SSRF_GUARD: 'enabled' } as NodeJS.ProcessEnv),
    ).rejects.toThrow(/^Host not found: 'no-such-host\.invalid' could not be resolved \(ENOTFOUND\)/);
  });
});

describe('the public-address rule', () => {
  const env = { SSRF_GUARD: 'enabled' } as NodeJS.ProcessEnv;

  it.each([
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.1.2.3/',
    'http://[::1]/',
    'http://[::]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[0:0:0:0:0:ffff:a00:1]/',
    'http://[::a9fe:a9fe]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[2002:a9fe:a9fe::1]/',
    'http://[fe80::1]/',
    'http://[febf::1]/',
    'http://[fd00::1]/',
    'http://[ff02::1]/',
    'http://192.0.0.192/',
    'http://192.0.0.1/',
    'http://168.63.129.16/',
    'http://100.100.100.200/',
    'http://192.88.99.1/',
    'http://[64:ff9b:1::7f00:1]/',
    'http://[64:ff9b:1::a9fe:a9fe]/',
    'http://[64:ff9b:1:a00:0:100::]/',
    'http://[::ffff:0:7f00:1]/',
    'http://[::ffff:0:a9fe:a9fe]/',
    // Teredo: a private client (127.0.0.1), then a private server (10.0.0.1)
    'http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/',
    'http://[2001:0:a00:1:8000:63bf:f7f7:f7f7]/',
    'http://[fec0::1]/',
    'http://[feff::1]/',
  ])('blocks %s', async (url) => {
    const { assertSafeOutboundUrl, SsrfBlockedError } = await import('./ssrf.util');
    await expect(assertSafeOutboundUrl(url, env)).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(assertSafeOutboundUrl(url, env)).rejects.toThrow(/is not a public IP/);
  });

  it.each([
    'http://93.184.216.34/',
    'http://[2606:2800:220:1:248:1893:25c8:1946]/',
    // Neighbours of the blocked ranges
    'http://192.0.1.1/',
    'http://192.88.98.1/',
    'http://192.88.100.1/',
    'http://198.17.255.255/',
    'http://198.20.0.1/',
    'http://168.63.129.17/',
    'http://100.63.255.255/',
    'http://100.128.0.1/',
    'http://[2001:4860:4860::8888]/',
    'http://[2001:1::1]/',
    // IPv6 forms of a public IPv4 address (8.8.8.8)
    'http://[64:ff9b::808:808]/',
    'http://[64:ff9b:1::808:808]/',
    'http://[::ffff:0:808:808]/',
    'http://[2002:808:808::1]/',
  ])(
    'allows %s',
    async (url) => {
      const { assertSafeOutboundUrl } = await import('./ssrf.util');
      await expect(assertSafeOutboundUrl(url, env)).resolves.toBeUndefined();
    },
  );

  describe('with SSRF_ALLOW_PRIVATE=true', () => {
    const privateEnv = { ...env, SSRF_ALLOW_PRIVATE: 'true' };

    it.each([
      'http://169.254.169.254/',
      'http://100.100.100.200/',
      'http://192.0.0.192/',
      'http://168.63.129.16/',
      'http://[::ffff:100.100.100.200]/',
      'http://[fd00:ec2::254]/',
      'http://[fd20:ce::254]/',
      'http://[fd00:c1::a9fe:a9fe]/',
    ])('still blocks the metadata address %s', async (url) => {
      const { assertSafeOutboundUrl } = await import('./ssrf.util');
      await expect(assertSafeOutboundUrl(url, privateEnv)).rejects.toThrow(/is not a public IP/);
    });

    it.each([
      'http://10.1.2.3/',
      'http://172.18.0.2/',
      'http://192.168.1.50/',
      'http://100.64.0.1/',
      'http://100.100.100.100/',
      'http://198.18.0.1/',
      'http://[fd00::1]/',
      'http://[fd20:ce::1]/',
      'http://[fec0::1]/',
    ])('allows the private address %s', async (url) => {
      const { assertSafeOutboundUrl } = await import('./ssrf.util');
      await expect(assertSafeOutboundUrl(url, privateEnv)).resolves.toBeUndefined();
      await expect(
        assertSafeOutboundUrl(url, { ...privateEnv, DEPLOYMENT_MODE: 'cloud' }),
      ).resolves.toBeUndefined();
    });
  });

  // Proxies in "fake IP" mode resolve every public name to this range.
  it.each(['http://198.18.0.1/', 'http://198.19.255.254/'])(
    'blocks the benchmarking address %s on Cloud only',
    async (url) => {
      const { assertSafeOutboundUrl } = await import('./ssrf.util');
      await expect(assertSafeOutboundUrl(url, { ...env, DEPLOYMENT_MODE: 'cloud' })).rejects.toThrow(
        /is not a public IP/,
      );
      await expect(assertSafeOutboundUrl(url, env)).resolves.toBeUndefined();
      await expect(
        assertSafeOutboundUrl(url, { ...env, DEPLOYMENT_MODE: 'self-hosted' }),
      ).resolves.toBeUndefined();
    },
  );

  it('lets an allowlisted metadata address through', async () => {
    const { assertSafeOutboundUrl } = await import('./ssrf.util');
    await expect(
      assertSafeOutboundUrl('http://168.63.129.16/', { ...env, SSRF_ALLOWED_HOSTS: '168.63.129.16' }),
    ).resolves.toBeUndefined();
  });

  it('lets the allowlist through for an IPv6 literal', async () => {
    const { assertSafeOutboundUrl } = await import('./ssrf.util');
    await expect(
      assertSafeOutboundUrl('http://[fd00::1]/', { ...env, SSRF_ALLOWED_HOSTS: 'fd00::1' }),
    ).resolves.toBeUndefined();
  });
});

describe('createSsrfGuardedAgents', () => {
  it('gives each address of a dual-stack host time for two SYN retransmissions', () => {
    const { httpAgent, httpsAgent } = createSsrfGuardedAgents({});
    for (const agent of [httpAgent, httpsAgent]) {
      const options = (agent as unknown as { options: Record<string, unknown> }).options;
      expect(options.autoSelectFamilyAttemptTimeout).toBe(CONNECT_ATTEMPT_TIMEOUT_MS);
      expect(options.timeout).toBe(5000);
    }
    expect(CONNECT_ATTEMPT_TIMEOUT_MS).toBeGreaterThan(3000);
    expect(CONNECT_ATTEMPT_TIMEOUT_MS).toBeLessThan(5000);
  });
});

describe('assertOutboundUrlBeforeConnect', () => {
  const ENV = { SSRF_GUARD: 'enabled' } as NodeJS.ProcessEnv;

  afterEach(() => jest.restoreAllMocks());

  it('checks scheme, literal IPs and local names without a DNS lookup', async () => {
    const spy = jest.spyOn(dns.promises, 'lookup');
    await expect(assertOutboundUrlBeforeConnect('http://127.0.0.1/', ENV)).rejects.toThrow(/not a public IP/);
    await expect(assertOutboundUrlBeforeConnect('http://[fe80::1]/', ENV)).rejects.toThrow(/not a public IP/);
    await expect(assertOutboundUrlBeforeConnect('http://169.254.169.254/', ENV)).rejects.toThrow(/not a public IP/);
    await expect(assertOutboundUrlBeforeConnect('http://localhost/', ENV)).rejects.toThrow(/loopback/);
    await expect(assertOutboundUrlBeforeConnect('ftp://example.com/', ENV)).rejects.toThrow(/protocol/);
    await expect(assertOutboundUrlBeforeConnect('not a url', ENV)).rejects.toThrow(/invalid URL/);
    await expect(assertOutboundUrlBeforeConnect('https://mcp.example.com/mcp', ENV)).resolves.toBeUndefined();
    await expect(assertOutboundUrlBeforeConnect('https://8.8.8.8/', ENV)).resolves.toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('follows the allowlist, unless skipAllowlists is set', async () => {
    const env = { ...ENV, SSRF_ALLOWED_HOSTS: '10.0.0.5' } as NodeJS.ProcessEnv;
    await expect(assertOutboundUrlBeforeConnect('http://10.0.0.5/', env)).resolves.toBeUndefined();
    await expect(
      assertOutboundUrlBeforeConnect('http://10.0.0.5/', env, { skipAllowlists: true }),
    ).rejects.toThrow(/not a public IP/);
  });

  it('does nothing when the guard is off', async () => {
    await expect(
      assertOutboundUrlBeforeConnect('http://127.0.0.1/', { SSRF_GUARD: 'disabled' } as NodeJS.ProcessEnv),
    ).resolves.toBeUndefined();
  });
});

describe('createSsrfGuardedDispatcher', () => {
  it('builds an undici dispatcher', async () => {
    const dispatcher = createSsrfGuardedDispatcher(ENV_ON);
    expect(dispatcher).toBeInstanceOf(Agent);
    await dispatcher.close();
  });
});
