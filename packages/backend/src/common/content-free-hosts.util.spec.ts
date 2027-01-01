describe('configured content-free hosts', () => {
  const original = process.env.CONTENT_FREE_HOSTS;

  afterEach(() => {
    if (original === undefined) delete process.env.CONTENT_FREE_HOSTS;
    else process.env.CONTENT_FREE_HOSTS = original;
  });

  function withHosts(value: string | undefined, check: (policy: typeof import('./content-free-hosts.util')) => void) {
    if (value === undefined) delete process.env.CONTENT_FREE_HOSTS;
    else process.env.CONTENT_FREE_HOSTS = value;
    jest.isolateModules(() => check(require('./content-free-hosts.util')));
  }

  it.each([undefined, '', ' , '])('keeps the mandatory policy when unset or empty (%s)', (value) => {
    withHosts(value, (policy) => {
      expect(policy.isContentFreeAddress('https://api.ebay.com/')).toBe(true);
      expect(policy.isContentFreeAddress('https://private.example.org/')).toBe(false);
    });
  });

  it('adds normalized hosts and their subdomains, without replacing eBay', () => {
    withHosts(' PRIVATE.EXAMPLE.ORG. , api.example.net, private.example.org ', (policy) => {
      for (const address of ['https://private.example.org/mcp', 'https://SUB.PRIVATE.EXAMPLE.ORG.:443/mcp',
        'api.example.net/mcp', 'https://user:p@private.example.org/x', 'https://api.ebay.com/x']) {
        expect(policy.isContentFreeAddress(address)).toBe(true);
      }
      for (const address of ['https://notprivate.example.org', 'https://private.example.org.evil.net',
        'https://example.net/private.example.org', 'https://private.example.org@evil.net', 'https://example.org']) {
        expect(policy.isContentFreeAddress(address)).toBe(false);
      }
    });
  });

  it.each(['https://private.example.org', 'private.example.org/mcp', 'private.example.org:443',
    '*.example.org', '.', '..', '-bad.example.org', 'bad..example.org', 'a_b.example.org', 'example.org@evil.net'])(
    'rejects malformed host configuration (%s)', (value) => {
      expect(() => withHosts(value, () => {})).toThrow('CONTENT_FREE_HOSTS must contain');
    },
  );
});
