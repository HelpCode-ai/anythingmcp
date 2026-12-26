import { redactTraceAttributes, redactTraceQuery, redactTraceText, redactTraceUrl } from './tracing-redaction';

const OPAQUE = 'Abcd1234'.repeat(3);
const TELEGRAM = '123456789:AA_demo-token_1234567890';
// Shapes the length rule does not see: dots split them into short runs.
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.c2lnbmF0dXJlLW5vdC1yZWFs';

describe('trace URL redaction (without the SDK)', () => {
  it.each([
    ['https://example.test:8443/api?api_key=secret&q=hello#secret', 'https://example.test:8443/api?api_key=REDACTED&q=REDACTED'],
    ['https://user:secret@example.test/path', 'https://example.test/path'],
    ['/oauth/callback?code=secret&state=secret', '/oauth/callback?code=REDACTED&state=REDACTED'],
    ['/path?x=one&x=two&flag&empty=', '/path?x=REDACTED&x=REDACTED&flag=REDACTED&empty=REDACTED'],
    ['//user:secret@example.test/path?q=hello', '//example.test/path?q=REDACTED'],
    ['//example.test:80/path?q=hello', '//example.test:80/path?q=REDACTED'],
    ['*?token=secret', '*?token=REDACTED'],
    ['/path#secret?not-a-query=secret', '/path'],
    ['/path?', '/path'],
    ['/normal/%E2%82%AC', '/normal/%E2%82%AC'],
  ])('sanitizes %s', (input, expected) => {
    expect(redactTraceUrl(input)).toBe(expected);
  });

  it.each([
    `/bot${TELEGRAM}/sendMessage`,
    `/${TELEGRAM}/sendMessage`,
    `/bot${TELEGRAM.replace(':', '%3A')}/sendMessage`,
    `/bot${TELEGRAM.replace(':', '%253A')}/sendMessage`,
    `/bot${TELEGRAM.replace(':', '%3A')}%2FsendMessage`,
    `/bot${TELEGRAM}%3Fother=value/sendMessage`,
    `/${OPAQUE}/document`,
    `/${OPAQUE.replace('A', '%41')}/document`,
    '/11111111-aaaa-2222-bbbb-333333333333/document',
  ])('redacts token-like path segments in %s', input => {
    const safe = redactTraceUrl(input);
    expect(safe).toContain('/REDACTED');
    expect(safe).not.toContain(TELEGRAM);
    expect(safe).not.toContain(OPAQUE);
  });

  it('keeps normal path segments and enforces the 24-character mixed-token threshold', () => {
    const short = OPAQUE.slice(0, 23);
    const path = `/v1/${short}/${'a'.repeat(24)}/${'1'.repeat(24)}/list_items`;
    expect(redactTraceUrl(path)).toBe(path);
    expect(redactTraceUrl(`/${OPAQUE}`)).toBe('/REDACTED');
    expect(redactTraceUrl(`/Abc_def-123${'z'.repeat(20)}`)).toBe('/REDACTED');
  });

  it('redacts invalid or deeply encoded segments rather than exporting undecidable token data', () => {
    expect(redactTraceUrl('/bad%ZZ/path')).toBe('/REDACTED/path');
    expect(redactTraceUrl('/%E0%A4/path')).toBe('/REDACTED/path');
    expect(redactTraceUrl(`/bot${TELEGRAM.replace(':', '%2525253A')}`)).toBe('/REDACTED');
  });

  it.each([undefined, 123, ['https://example.test/?key=secret'], 'not a URL secret', 'data:text/plain,secret', 'https://[invalid'])('omits an unreadable URL: %s', input => {
    expect(redactTraceUrl(input)).toBeUndefined();
  });

  it('redacts every query value, retaining encoded names, duplicates and order', () => {
    expect(redactTraceQuery('?a%20b=one&x=two&x=three&empty=&flag')).toBe('a+b=REDACTED&x=REDACTED&x=REDACTED&empty=REDACTED&flag=REDACTED');
    expect(redactTraceQuery('')).toBe('');
    expect(redactTraceQuery(undefined)).toBeUndefined();
  });

  it('handles all requested attributes and only rewrites a route when it contains a raw query', () => {
    const original = Object.freeze({
      'url.full': `https://example.test/${OPAQUE}?secret_name=secret`,
      'url.query': 'code=secret&state=secret',
      'url.path': `/bot${TELEGRAM}/sendMessage`,
      'http.url': 'https://example.test/path?token=secret',
      'http.target': '/path?token=secret',
      'http.route': '/path/:id',
      method: 'POST',
    });
    expect(redactTraceAttributes(original)).toEqual({
      'url.full': 'https://example.test/REDACTED?secret_name=REDACTED',
      'url.query': 'code=REDACTED&state=REDACTED',
      'url.path': '/REDACTED/sendMessage',
      'http.url': 'https://example.test/path?token=REDACTED',
      'http.target': '/path?token=REDACTED',
      'http.route': '/path/:id',
      method: 'POST',
    });
    expect(redactTraceAttributes({ 'http.route': '/path/:id?code=secret' })).toEqual({ 'http.route': '/path/:id?code=REDACTED' });
    for (const route of ['/users/:id?', '/users/:id?/edit']) {
      expect(redactTraceAttributes({ 'http.route': route })).toEqual({ 'http.route': route });
    }
    expect(original['url.full']).toContain('secret_name=secret');
  });

  it('redacts a JWT in a path, a token in a matrix parameter and a webhook path the host identifies', () => {
    expect(redactTraceUrl(`/verify/${JWT}/done`)).toBe('/verify/REDACTED/done');
    expect(redactTraceUrl(`https://example.test/verify/${JWT}`)).toBe('https://example.test/verify/REDACTED');
    expect(redactTraceUrl(`/app;jsessionid=${OPAQUE}/list`)).toBe('/REDACTED/list');
    const safe = redactTraceUrl(`https://hooks.slack.com/services/T00000000/B00000000/${OPAQUE}`);
    expect(safe).not.toContain(OPAQUE);
  });

  it('does not keep a credential that stands where a parameter name would', () => {
    // The whole query is the key, or the key is a valueless parameter.
    expect(redactTraceUrl(`/hook?${OPAQUE}`)).toBe('/hook?REDACTED=REDACTED');
    expect(redactTraceUrl('/hook?k3y12345')).toBe('/hook?REDACTED=REDACTED');
    expect(redactTraceQuery(`a=1&${TELEGRAM}`)).toBe('a=REDACTED&REDACTED=REDACTED');
    expect(redactTraceQuery(`${OPAQUE}=1&${'n'.repeat(65)}=2`)).toBe('REDACTED=REDACTED&REDACTED=REDACTED');
    // A word without a value is a flag, and an empty value still has a name.
    expect(redactTraceQuery('pretty&v2=&filter[status]=open')).toBe('pretty=REDACTED&v2=REDACTED&filter%5Bstatus%5D=REDACTED');
  });

  it('redacts URLs quoted in free text and keeps the text around them', () => {
    expect(redactTraceText(`Request to https://user:pw-secret@example.test/v1?api_key=secret&q=hello failed (status 401)`))
      .toBe('Request to https://example.test/v1?api_key=REDACTED&q=REDACTED failed (status 401)');
    expect(redactTraceText(`proxy https://proxy.test/https://user:pw-secret@example.test/${OPAQUE}, retrying`))
      .toBe('proxy https://proxy.test/https://REDACTED@example.test/REDACTED retrying');
    expect(redactTraceText(`GET /oauth/callback?code=secret&state=secret`)).toBe('GET /oauth/callback?code=REDACTED&state=REDACTED');
    expect(redactTraceText(`Error: bad token ${JWT}\n    at run (/app/dist/main.js:1:1)`))
      .toBe('Error: bad token REDACTED\n    at run (/app/dist/main.js:1:1)');
    for (const plain of ['connect ECONNREFUSED 127.0.0.1:443', 'tools/call list_items', 'SELECT * FROM t WHERE a = ? AND b = ?']) {
      expect(redactTraceText(plain)).toBe(plain);
    }
    expect(redactTraceText(`${'x'.repeat(9000)}?key=secret`)).toHaveLength(8192);
    expect(redactTraceText(123)).toBeUndefined();
  });

  it('sanitizes exception text, URLs under other attribute names and drops the fragment', () => {
    expect(redactTraceAttributes({
      'exception.type': 'Error',
      'exception.message': 'GET https://example.test/v1?key=secret failed',
      'exception.stacktrace': 'Error: GET https://example.test/v1?key=secret failed\n    at run (/app/main.js:1:1)',
      'url.original': '/path?token=secret',
      'url.fragment': 'access_token=secret',
      'db.connection_string': 'postgresql://app:secret@db.example.test:5432/app?sslmode=require',
      'custom.endpoint': `https://example.test/${OPAQUE}?key=secret`,
      'code.filepath': 'file:///app/dist/main.js',
      'server.address': 'example.test',
      'db.statement': 'SELECT 1',
    })).toEqual({
      'exception.type': 'Error',
      'exception.message': 'GET https://example.test/v1?key=REDACTED failed',
      'exception.stacktrace': 'Error: GET https://example.test/v1?key=REDACTED failed\n    at run (/app/main.js:1:1)',
      'url.original': '/path?token=REDACTED',
      'db.connection_string': 'postgresql://db.example.test:5432/app?sslmode=REDACTED',
      'custom.endpoint': 'https://example.test/REDACTED?key=REDACTED',
      'code.filepath': 'file:///app/dist/main.js',
      'server.address': 'example.test',
      'db.statement': 'SELECT 1',
    });
  });
});

describe('requests to eBay', () => {
  const id = '12-34567-89012';
  const url = `https://api.ebay.com/sell/fulfillment/v1/order/${id}?fieldGroups=TAX`;

  it('exports the host and no path or query', () => {
    expect(redactTraceUrl(url)).toBe('https://api.ebay.com');
    expect(redactTraceUrl(`//api.ebay.com/order/${id}`)).toBe('//api.ebay.com');
    expect(redactTraceText(`GET ${url} failed`)).toBe('GET https://api.ebay.com failed');
  });

  it('drops the path attributes of such a request and keeps the rest', () => {
    const attributes = {
      'url.full': url, 'server.address': 'api.ebay.com', 'url.path': `/order/${id}`, 'http.target': `/order/${id}?a=b`,
      'url.query': 'fieldGroups=TAX', 'http.request.method': 'GET', 'http.response.status_code': 404,
    };
    expect(redactTraceAttributes<string | number>(attributes)).toEqual({
      'url.full': 'https://api.ebay.com', 'server.address': 'api.ebay.com', 'http.request.method': 'GET', 'http.response.status_code': 404,
    });
    expect(redactTraceAttributes({ 'server.address': 'api.example.com', 'url.path': '/order/12' })).toEqual({
      'server.address': 'api.example.com', 'url.path': '/order/12',
    });
  });
});
