import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { isOAuthPopupPath, securityHeaders } from './security-headers';

/**
 * Regression for #1885: popup OAuth flows (Microsoft 365 Copilot) need
 * Cross-Origin-Opener-Policy: unsafe-none on the redirect chain, while every
 * other helmet header stays on those routes and the rest of the app keeps
 * same-origin. Runs real requests through an Express app.
 */
describe('securityHeaders', () => {
  let server: Server;
  let baseUrl: string;

  const start = (isProduction: boolean) =>
    new Promise<void>((resolve) => {
      const app = express();
      app.use(securityHeaders(isProduction));
      app.all('/{*path}', (_req, res) => {
        res.status(200).send('ok');
      });
      server = app.listen(0, '127.0.0.1', () => {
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
    await start(true);
    const headers = await headersOf(path, method);
    expect(headers.get('cross-origin-opener-policy')).toBe('unsafe-none');
    expectHelmetBasics(headers);
    expect(headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
  });

  it.each(['/api/connectors', '/mcp', '/token', '/authorized', '/auth', '/authx/login', '/api/auth/login'])(
    'keeps COOP same-origin on %s',
    async (path) => {
      await start(true);
      const headers = await headersOf(path);
      expect(headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expectHelmetBasics(headers);
    },
  );

  it('sends no HSTS outside production', async () => {
    await start(false);
    const headers = await headersOf('/auth/login');
    expect(headers.get('strict-transport-security')).toBeNull();
    expect(headers.get('cross-origin-opener-policy')).toBe('unsafe-none');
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
});
