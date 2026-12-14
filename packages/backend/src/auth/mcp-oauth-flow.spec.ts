import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { Module, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { McpAuthModule } from '@rekog/mcp-nest-auth';
import cookieParser from 'cookie-parser';
const signature = require('cookie-signature') as { sign(value: string, secret: string): string };
import { LocalOAuthProvider } from './local-oauth.provider';
import { LOGIN_BIND_COOKIE, LOGIN_USER_COOKIE } from './login-user-cookie';

// Runs the real authorization-code flow of @rekog/mcp-nest-auth with our
// LocalOAuthProvider: register, /authorize, sign-in (the cookies our login
// pages set), /callback, /token. A library upgrade that changes how /callback
// is checked (2.2 started to require its own `state` value) fails here,
// although every unit spec stays green.

const COOKIE_SECRET = 'test-cookie-secret-test-cookie-secret';
const REDIRECT_URI = 'http://127.0.0.1:9/cb';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

function setCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const i = pair.indexOf('=');
    out[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
  }
  return out;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

const signed = (value: string) => `s:${signature.sign(value, COOKIE_SECRET)}`;

describe('MCP OAuth authorization-code flow (library + LocalOAuthProvider)', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;

    @Module({
      imports: [
        McpAuthModule.forRoot({
          provider: LocalOAuthProvider,
          clientId: 'local',
          clientSecret: 'local',
          jwtSecret: 'j'.repeat(48),
          serverUrl: base,
          resource: `${base}/mcp`,
          storeConfiguration: { type: 'memory' },
          skipCookieParserCheck: true,
        }),
      ],
    })
    class FlowModule {}

    const moduleRef = await Test.createTestingModule({ imports: [FlowModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.use(cookieParser(COOKIE_SECRET));
    await app.listen(port, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  async function startAuthorization() {
    const reg = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'flow-spec',
        redirect_uris: [REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(reg.status).toBeLessThan(300);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };

    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const url = new URL(`${base}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'client-state-123',
    }).toString();
    const auth = await fetch(url, { redirect: 'manual' });
    expect(auth.status).toBe(302);
    expect(auth.headers.get('location')).toMatch(/\/auth\/login$/);
    const cookies = setCookies(auth);
    expect(cookies.oauth_session).toBeTruthy();
    return { clientId, verifier, oauthSession: cookies.oauth_session };
  }

  function signInCookies(oauthSession: string, bindTo = oauthSession) {
    const profile = Buffer.from(
      JSON.stringify({ id: 'cuser000000000000000000001', email: 'user@example.com', name: 'User' }),
    ).toString('base64url');
    return {
      oauth_session: oauthSession,
      [LOGIN_USER_COOKIE]: signed(profile),
      [LOGIN_BIND_COOKIE]: signed(bindTo),
    };
  }

  it('issues a code on /callback without a library state value, and the code buys tokens', async () => {
    const { clientId, verifier, oauthSession } = await startAuthorization();

    // Our login pages redirect to plain /callback, with no query string.
    const cb = await fetch(`${base}/callback`, {
      redirect: 'manual',
      headers: { cookie: cookieHeader(signInCookies(oauthSession)) },
    });
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get('location')!);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT_URI);
    expect(back.searchParams.get('state')).toBe('client-state-123');
    const code = back.searchParams.get('code');
    expect(code).toBeTruthy();

    const token = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
      }).toString(),
    });
    expect(token.status).toBe(200);
    const body = (await token.json()) as { access_token?: string; refresh_token?: string };
    expect(body.access_token).toBeTruthy();
    expect(body.refresh_token).toBeTruthy();
  });

  it('issues no code when the sign-in belongs to another authorization', async () => {
    const first = await startAuthorization();
    const second = await startAuthorization();

    // Signed in for the first authorization, but this browser now carries the second one.
    const cb = await fetch(`${base}/callback`, {
      redirect: 'manual',
      headers: { cookie: cookieHeader(signInCookies(second.oauthSession, first.oauthSession)) },
    });
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toMatch(/\/auth\/login$/);
    expect(cb.headers.get('location')).not.toContain('code=');
  });

  it('issues no code from an unsigned login cookie', async () => {
    const { oauthSession } = await startAuthorization();
    const cookies = signInCookies(oauthSession);
    cookies[LOGIN_USER_COOKIE] = cookies[LOGIN_USER_COOKIE].replace(/^s:/, '').split('.')[0];

    const cb = await fetch(`${base}/callback`, {
      redirect: 'manual',
      headers: { cookie: cookieHeader(cookies) },
    });
    expect(cb.headers.get('location') ?? '').not.toContain('code=');
  });
});
