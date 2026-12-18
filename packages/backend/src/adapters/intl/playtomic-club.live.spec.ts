import axios from 'axios';
import * as adapter from './playtomic-club.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applyEnvDefaults, applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Playtomic Club API adapter (the official Third Party API for clubs),
 * read-only, LOGIN_TOKEN.
 *
 * Static checks always run: the token exchange (POST /api/v1/oauth/token with
 * a JSON body of client_id and secret, answer token + expires_in in seconds,
 * then Authorization: Bearer), and every tool's method, path and query names
 * against the reference at https://third-party.playtomic.io/ (Getting started,
 * Conventions, Authentication, Bookings, Payments, Players). Every tool is a
 * GET: the API cannot create, change or delete anything. The club ID comes
 * from PLAYTOMIC_CLUB_VENUE_ID unless a call names another one.
 *
 * Live checks run only with RUN_PLAYTOMIC_CLUB_LIVE=1. Without credentials
 * they confirm the token endpoint refuses wrong ones with 401
 * INVALID_CREDENTIALS. With PLAYTOMIC_CLUB_CLIENT_ID, PLAYTOMIC_CLUB_SECRET and
 * PLAYTOMIC_CLUB_VENUE_ID they fetch a token and read one player. The API
 * allows about one call per minute, so the live run makes as few calls as
 * possible. Reads only:
 *
 *   RUN_PLAYTOMIC_CLUB_LIVE=1 PLAYTOMIC_CLUB_CLIENT_ID=... PLAYTOMIC_CLUB_SECRET=... \
 *     PLAYTOMIC_CLUB_VENUE_ID=... npx jest src/adapters/intl/playtomic-club.live.spec.ts
 */

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const mocked = jest.fn();
  return {
    __esModule: true,
    default: Object.assign(mocked, actual.default, { __actual: actual.default }),
    AxiosError: actual.AxiosError,
    AxiosHeaders: actual.AxiosHeaders,
  };
});
const mockedAxios = axios as unknown as jest.Mock & { __actual: typeof axios };

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string; pattern?: string; enum?: unknown[]; maximum?: number }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    headers?: Record<string, string>;
    envDefaults?: Record<string, string>;
  };
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  instructions: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers?: Record<string, string>;
  };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const annotationsOf = (entry: Tool) =>
  deriveToolAnnotations({ name: entry.name, connectorType: 'REST', endpointMapping: entry.endpointMapping, annotations: entry.annotations });
const used = (entry: Tool) => {
  const m = entry.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)) out.add(p);
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (/^\$\w+$/.test(v)) out.add(v.slice(1));
      for (const [, p] of v.matchAll(/\$\{(\w+)\}/g)) out.add(p);
    } else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  walk(m.headers ?? {});
  return out;
};

const BASE = 'https://thirdparty.playtomic.io/api/v1';
const VENUE = 'a1b2c3d4-0000-4000-8000-000000000001';
const ENV: Record<string, string> = {
  PLAYTOMIC_CLUB_CLIENT_ID: 'club-client-id-123',
  PLAYTOMIC_CLUB_SECRET: ['s3', 'cr3t', '-value-x'].join(''),
  PLAYTOMIC_CLUB_VENUE_ID: VENUE,
};

// Mirrors DynamicMcpTools: {{VAR}} interpolated, envDefaults and schema
// defaults applied, the token supplied by a stub of the login service.
const call = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  const bundle = async () => ({ token: 'test-login-token', expiresAt: Date.now() + 3_600_000 });
  const login = { getToken: bundle, forceRelogin: bundle } as unknown as LoginTokenService;
  const withDefaults = applySchemaDefaults(tool(name).parameters as never, applyEnvDefaults(tool(name).endpointMapping, params, ENV));
  return new RestEngine({} as OAuth2TokenService, login).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, ENV),
      headers: cfg.headers,
    } as never,
    endpointMapping as never,
    { ...withDefaults, ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (data: unknown = {}, status = 200) => mockedAxios.mockResolvedValueOnce({ status, data, headers: {} });

// Method and path of every tool, as in the Third Party API reference.
const ROUTES: Record<string, [string, string]> = {
  playtomic_club_list_bookings: ['GET', '/bookings'],
  playtomic_club_list_payments: ['GET', '/payments'],
  playtomic_club_list_venue_players: ['GET', '/venues/{venue_id}/players'],
  playtomic_club_get_venue_player: ['GET', '/venues/{venue_id}/players/{player_id}'],
};

describe('playtomic-club adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('exchanges Client ID and secret for a bearer token at the documented endpoint', () => {
    expect(a.slug).toBe('playtomic-club');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('sports');
    expect(a.icon).toBe('playtomic');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('LOGIN_TOKEN');
    expect(a.connector.authConfig).toMatchObject({
      loginUrl: `${BASE}/oauth/token`,
      loginMethod: 'POST',
      loginBody: { client_id: '${username}', secret: '${password}' },
      username: '{{PLAYTOMIC_CLUB_CLIENT_ID}}',
      password: '{{PLAYTOMIC_CLUB_SECRET}}',
      tokenJsonPath: 'token',
      expiryJsonPath: 'expires_in',
      expiryFormat: 'ttl_seconds',
      headerTemplate: 'Bearer ${token}',
    });
    expect((a.connector.authConfig.loginHeaders as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(a.requiredEnvVars).toEqual(['PLAYTOMIC_CLUB_CLIENT_ID', 'PLAYTOMIC_CLUB_SECRET', 'PLAYTOMIC_CLUB_VENUE_ID']);
    expect(a.envVarMeta.PLAYTOMIC_CLUB_SECRET).toMatchObject({ kind: 'credential', secret: true });
    expect(a.envVarMeta.PLAYTOMIC_CLUB_VENUE_ID.secret).toBeUndefined();
    const venue = new RegExp(a.envVarMeta.PLAYTOMIC_CLUB_VENUE_ID.pattern!);
    expect(venue.test(VENUE)).toBe(true);
    expect(venue.test('https://playtomic.io/club')).toBe(false);
  });

  it('probes one player and explains 401, 403, 404 and the rate limit', () => {
    expect(a.probe).toEqual({ tool: 'playtomic_club_list_venue_players', params: { limit: 1 } });
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(a.instructions).toMatch(/one call per minute/);
  });

  it('maps every tool to a documented GET path and changes nothing', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const entry of a.tools) {
      const [method, path] = ROUTES[entry.name];
      expect([entry.name, entry.endpointMapping.method, entry.endpointMapping.path]).toEqual([entry.name, method, path]);
      expect(annotationsOf(entry).readOnlyHint).toBe(true);
      expect(entry.enabled).not.toBe(false);
      expect(entry.endpointMapping.bodyMapping).toBeUndefined();
      expect(entry.endpointMapping.envDefaults).toEqual({ venue_id: 'PLAYTOMIC_CLUB_VENUE_ID' });
      expect(entry.parameters.required ?? []).not.toContain('venue_id');
    }
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^playtomic_club_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const reserved of ['get_player', 'list_bookings', 'list_payments', 'list_players']) expect(mine.has(reserved)).toBe(false);
    const envNames = new Set([...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]);
    for (const entry of a.tools) {
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg) || envNames.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/—/);
    expect(a.instructions.length).toBeGreaterThanOrEqual(800);
  });

  it('lists bookings of the configured club with the bearer token and the documented query names', async () => {
    ok([]);
    await call('playtomic_club_list_bookings', {
      start_booking_date: '2026-12-01T00:00:00',
      end_booking_date: '2026-12-31T23:59:59',
      sport_id: 'PADEL',
      size: 200,
      page: 0,
    });
    const req = sent();
    expect(req.url).toBe(`${BASE}/bookings`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(req.headers.Authorization).toBe('Bearer test-login-token');
    expect(req.params).toEqual({
      tenant_id: VENUE,
      start_booking_date: '2026-12-01T00:00:00',
      end_booking_date: '2026-12-31T23:59:59',
      sport_id: 'PADEL',
      size: 200,
      page: 0,
    });
  });

  it('lets a chain name another club per call', async () => {
    ok([]);
    await call('playtomic_club_list_bookings', { venue_id: 'other-club-7', booking_id: 'b-1,b-2' });
    expect(sent().params).toEqual({ tenant_id: 'other-club-7', booking_id: 'b-1,b-2' });
  });

  it('pages payments by cursor on one date axis', async () => {
    ok({ has_more: false, next_cursor_id: null, data: [] });
    await call('playtomic_club_list_payments', {
      start_payment_date: '2026-05-01T00:00:00Z',
      end_payment_date: '2026-05-31T23:59:59Z',
      limit: 100,
      cursor_id: 'eyJzZXJ2aWNl',
    });
    const req = sent();
    expect(req.url).toBe(`${BASE}/payments`);
    expect(req.params).toEqual({
      tenant_id: VENUE,
      start_payment_date: '2026-05-01T00:00:00Z',
      end_payment_date: '2026-05-31T23:59:59Z',
      limit: 100,
      cursor_id: 'eyJzZXJ2aWNl',
    });
  });

  it('reads players of the club by venue id in the path', async () => {
    ok({ has_more: false, data: [] });
    await call('playtomic_club_list_venue_players', { limit: 100, include: 'BENEFITS,WALLETS' });
    expect(sent().url).toBe(`${BASE}/venues/${VENUE}/players`);
    expect(sent().params).toEqual({ limit: 100, include: 'BENEFITS,WALLETS' });

    ok({});
    await call('playtomic_club_get_venue_player', { player_id: '456', include: 'SPORTS' });
    expect(sent().url).toBe(`${BASE}/venues/${VENUE}/players/456`);
    expect(sent().params).toEqual({ include: 'SPORTS' });
  });

  it('keeps dates and include values to their documented shapes', () => {
    const bookingDate = new RegExp(tool('playtomic_club_list_bookings').parameters.properties!.start_booking_date.pattern!);
    expect(bookingDate.test('2025-08-01T00:16')).toBe(true);
    expect(bookingDate.test('2025-08-01T00:16:00')).toBe(true);
    expect(bookingDate.test('2025-08-01')).toBe(false);
    const paymentDate = new RegExp(tool('playtomic_club_list_payments').parameters.properties!.start_payment_date.pattern!);
    expect(paymentDate.test('2026-05-01T00:00:00Z')).toBe(true);
    expect(paymentDate.test('2026-05-01T00:00:00')).toBe(false);
    const include = new RegExp(tool('playtomic_club_list_venue_players').parameters.properties!.include.pattern!);
    expect(include.test('BENEFITS,WALLETS,SPORTS')).toBe(true);
    expect(include.test('benefits')).toBe(false);
    expect(tool('playtomic_club_list_bookings').parameters.properties!.size.maximum).toBe(200);
    expect(tool('playtomic_club_list_payments').parameters.properties!.limit.maximum).toBe(100);
  });
});

// Opt-in: RUN_PLAYTOMIC_CLUB_LIVE=1. The refusal check needs no account; the
// read needs a club's credentials. Nothing is written. Mind the rate limit.
const live = process.env.RUN_PLAYTOMIC_CLUB_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('Playtomic Club API: live', () => {
  it('refuses wrong credentials at the token endpoint', async () => {
    const response = await liveFetch.post(
      `${BASE}/oauth/token`,
      { client_id: 'not-a-client', secret: 'not-a-secret' },
      { headers: { 'Content-Type': 'application/json' }, validateStatus: () => true },
    );
    expect(response.status).toBe(401);
  });

  it('gets a token and reads one player of the club', async () => {
    const clientId = process.env.PLAYTOMIC_CLUB_CLIENT_ID;
    const secret = process.env.PLAYTOMIC_CLUB_SECRET;
    const venue = process.env.PLAYTOMIC_CLUB_VENUE_ID;
    if (!clientId || !secret || !venue) throw new Error('Set PLAYTOMIC_CLUB_CLIENT_ID, PLAYTOMIC_CLUB_SECRET and PLAYTOMIC_CLUB_VENUE_ID for the live check');
    const login = await liveFetch.post(
      `${BASE}/oauth/token`,
      { client_id: clientId, secret },
      { headers: { 'Content-Type': 'application/json' }, validateStatus: () => true },
    );
    expect(login.status).toBe(200);
    expect(typeof login.data.token).toBe('string');
    const players = await liveFetch.get(`${BASE}/venues/${encodeURIComponent(venue)}/players`, {
      params: { limit: 1 },
      headers: { Authorization: `Bearer ${login.data.token}`, Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(players.status).toBe(200);
    expect(Array.isArray(players.data.data)).toBe(true);
  });
});
