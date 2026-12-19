import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import helmet from 'helmet';
import { isOAuthPopupPath, oauthPopupOpenerPolicy } from './security-headers';

/**
 * Regression for #1885: popup OAuth flows (Microsoft 365 Copilot) need
 * Cross-Origin-Opener-Policy: unsafe-none on the redirect chain, while every
 * other helmet header stays on those routes and the rest of the app keeps
 * same-origin. Runs real requests through helmet and the middleware; main.ts
 * mounts the same middleware right after its own helmet configuration.
 */
describe('oauthPopupOpenerPolicy', () => {
  let server: Server;
  let baseUrl: string;

  // A bare Node server running the same middleware chain as main.ts
  // (helmet, then the opener policy). Express adds `req.path`; set it here.
  const start = () =>
    new Promise<void>((resolve) => {
      const helmetMiddleware = helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } });
      server = createServer((req, res) => {
        const withPath = Object.assign(req, { path: new URL(req.url ?? '/', 'http://localhost').pathname });
        helmetMiddleware(withPath, res, () => {
          oauthPopupOpenerPolicy(withPath as unknown as Request, res as unknown as Response, () => {
            res.end('ok');
          });
        });
      });
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });

  afterEach(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  const headersOf = async (path: string, method = 'GET') => {
    const res = await fetch(baseUrl + path, { method, redirect: 'manual' });
    return res.headers;
  };

  const expectHelmetBasics = (headers: Headers) => {
    expect(headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('referrer-policy')).toBe('no-referrer');
    expect(headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(headers.get('x-powered-by')).toBeNull();
  };

  it.each([
    ['GET', '/authorize?client_id=x&redirect_uri=y'],
    ['GET', '/callback'],
    ['GET', '/auth/login'],
    ['POST', '/auth/login'],
    ['GET', '/auth/connect/abc'],
  ])('sends COOP unsafe-none and keeps the other headers on %s %s', async (method, path) => {
    await start();
    const headers = await headersOf(path, method);
    expect(headers.get('cross-origin-opener-policy')).toBe('unsafe-none');
    expectHelmetBasics(headers);
    expect(headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
  });

  it.each(['/api/connectors', '/mcp', '/token', '/authorized', '/auth', '/authx/login', '/api/auth/login'])(
    'keeps COOP same-origin on %s',
    async (path) => {
      await start();
      const headers = await headersOf(path);
      expect(headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expectHelmetBasics(headers);
    },
  );
});

describe('main.ts mounts the opener policy after helmet', () => {
  const source = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');

  it('calls app.use(oauthPopupOpenerPolicy) after app.use(helmet(...))', () => {
    const helmetAt = source.search(/^\s{2}app\.use\(\s*helmet\(/m);
    const policyAt = source.search(/^\s{2}app\.use\(oauthPopupOpenerPolicy\);/m);
    expect(helmetAt).toBeGreaterThan(-1);
    expect(policyAt).toBeGreaterThan(helmetAt);
  });
});

describe('isOAuthPopupPath', () => {
  it.each([
    ['/authorize', true],
    ['/authorize/', true],
    ['/Authorize', true],
    ['/callback', true],
    ['/auth/login', true],
    ['/auth/sso/callback', true],
    ['/auth', false],
    ['/authorized', false],
    ['/callbacks', false],
    ['/api/mcp-oauth/callback', false],
    ['/', false],
    [undefined, false],
  ])('%s → %s', (path, expected) => {
    expect(isOAuthPopupPath(path)).toBe(expected);
  });

  it('handles a path of many slashes in linear time', () => {
    const path = '/a' + '/'.repeat(50_000) + 'b';
    const started = Date.now();
    expect(isOAuthPopupPath(path)).toBe(false);
    expect(isOAuthPopupPath('/authorize' + '/'.repeat(50_000))).toBe(true);
    // The old /\/+$/ took seconds here; the loop takes well under a millisecond.
    expect(Date.now() - started).toBeLessThan(500);
  });
});
