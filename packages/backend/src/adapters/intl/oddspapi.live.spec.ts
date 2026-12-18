import axios from 'axios';
import * as adapter from './oddspapi.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * OddsPapi v4 adapter, read-only, API key in the apiKey query parameter.
 *
 * Static checks always run: QUERY_AUTH with apiKey on https://api.oddspapi.io/v4,
 * and every tool's method, path and query names against the v4 reference
 * (https://oddspapi.io/en/docs: get-account, get-sports, get-bookmakers,
 * get-markets, get-tournaments, get-participants, get-fixtures, get-fixture,
 * get-odds, get-odds-by-tournaments, get-historical-odds, get-scores,
 * get-settlements). Every tool is a GET: nothing places a bet.
 *
 * Live checks run only with RUN_ODDSPAPI_LIVE=1. Without a key they confirm a
 * wrong key is refused with 401. With ODDSPAPI_API_KEY they read the account
 * (free, outside the quota) and the sports list (one request).
 *
 *   RUN_ODDSPAPI_LIVE=1 ODDSPAPI_API_KEY=... npx jest src/adapters/intl/oddspapi.live.spec.ts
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
  parameters: { properties?: Record<string, { description?: string; pattern?: string; enum?: unknown[] }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    headers?: Record<string, string>;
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
    healthcheckPath?: string;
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

const BASE = 'https://api.oddspapi.io/v4';
// Built at runtime so no literal looks like a real credential.
const FAKE_KEY = ['op', 'test', 'a'.repeat(12), '0'.repeat(8)].join('-');
const ENV: Record<string, string> = { ODDSPAPI_API_KEY: FAKE_KEY };

const call = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  return new RestEngine({} as OAuth2TokenService, {} as LoginTokenService).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, ENV),
      headers: cfg.headers,
    } as never,
    endpointMapping as never,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (data: unknown = {}) => mockedAxios.mockResolvedValueOnce({ status: 200, data, headers: {} });

// Method and path of every tool, as in the v4 reference.
const ROUTES: Record<string, [string, string]> = {
  oddspapi_get_account: ['GET', '/account'],
  oddspapi_list_sports: ['GET', '/sports'],
  oddspapi_list_bookmakers: ['GET', '/bookmakers'],
  oddspapi_list_markets: ['GET', '/markets'],
  oddspapi_list_languages: ['GET', '/languages'],
  oddspapi_list_tournaments: ['GET', '/tournaments'],
  oddspapi_list_participants: ['GET', '/participants'],
  oddspapi_list_fixtures: ['GET', '/fixtures'],
  oddspapi_get_fixture: ['GET', '/fixture'],
  oddspapi_get_odds: ['GET', '/odds'],
  oddspapi_get_odds_by_tournaments: ['GET', '/odds-by-tournaments'],
  oddspapi_get_historical_odds: ['GET', '/historical-odds'],
  oddspapi_get_scores: ['GET', '/scores'],
  oddspapi_get_settlements: ['GET', '/settlements'],
};

describe('oddspapi adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('sends the key as the apiKey query parameter on the v4 host', () => {
    expect(a.slug).toBe('oddspapi');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('sports');
    expect(a.icon).toBe('oddspapi');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('QUERY_AUTH');
    expect(a.connector.authConfig).toEqual({ apiKey: '{{ODDSPAPI_API_KEY}}' });
    expect(a.connector.healthcheckPath).toBe('/account');
    expect(a.requiredEnvVars).toEqual(['ODDSPAPI_API_KEY']);
    expect(a.envVarMeta.ODDSPAPI_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    const key = new RegExp(a.envVarMeta.ODDSPAPI_API_KEY.pattern!);
    expect(key.test(FAKE_KEY)).toBe(true);
    expect(key.test(`apiKey=${FAKE_KEY}`)).toBe(false);
    expect(key.test('has space in it 1234')).toBe(false);
  });

  it('probes the free account endpoint and explains 401, 403 and rate limits', () => {
    expect(a.probe).toEqual({ tool: 'oddspapi_get_account' });
    for (const key of ['401', '403', '429', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('maps every tool to a documented GET path and places no bets', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const entry of a.tools) {
      const [method, path] = ROUTES[entry.name];
      expect([entry.name, entry.endpointMapping.method, entry.endpointMapping.path]).toEqual([entry.name, method, path]);
      expect(annotationsOf(entry).readOnlyHint).toBe(true);
      expect(entry.enabled).not.toBe(false);
      expect(entry.endpointMapping.bodyMapping).toBeUndefined();
    }
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^oddspapi_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const reserved of ['fixtures', 'historical_odds', 'sports', 'tournaments']) expect(mine.has(reserved)).toBe(false);
    for (const entry of a.tools) {
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/—/);
    expect(a.instructions.length).toBeGreaterThanOrEqual(800);
  });

  it('reads historical odds of one fixture for up to three bookmakers', async () => {
    ok({});
    await call('oddspapi_get_historical_odds', { fixture_id: 'id1000001761301153', bookmakers: 'pinnacle,bet365' });
    const req = sent();
    expect(req.url).toBe(`${BASE}/historical-odds`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(req.params).toEqual({ fixtureId: 'id1000001761301153', bookmakers: 'pinnacle,bet365', apiKey: FAKE_KEY });
    const books = new RegExp(tool('oddspapi_get_historical_odds').parameters.properties!.bookmakers.pattern!);
    expect(books.test('pinnacle,bet365,1xbet')).toBe(true);
    expect(books.test('a,b,c,d')).toBe(false);
  });

  it('lists fixtures with the documented camelCase filters', async () => {
    ok([]);
    await call('oddspapi_list_fixtures', {
      sport_id: 10,
      tournament_id: 17,
      from: '2026-12-18T00:00:00Z',
      to: '2026-12-25T00:00:00Z',
      status_id: 0,
      has_odds: true,
    });
    const req = sent();
    expect(req.url).toBe(`${BASE}/fixtures`);
    expect(req.params).toMatchObject({
      sportId: 10,
      tournamentId: 17,
      from: '2026-12-18T00:00:00Z',
      to: '2026-12-25T00:00:00Z',
      statusId: 0,
      apiKey: FAKE_KEY,
    });
    expect(String(req.params.hasOdds)).toBe('true');
  });

  it('reads sports, tournaments and participants by sport id', async () => {
    ok([]);
    await call('oddspapi_list_sports', {});
    expect(sent().url).toBe(`${BASE}/sports`);
    expect(sent().params).toEqual({ apiKey: FAKE_KEY });

    ok([]);
    await call('oddspapi_list_tournaments', { sport_id: 10, language: 'en' });
    expect(sent().params).toEqual({ sportId: 10, language: 'en', apiKey: FAKE_KEY });

    ok([]);
    await call('oddspapi_list_participants', { sport_id: 10 });
    expect(sent().params).toEqual({ sportId: 10, apiKey: FAKE_KEY });
  });

  it('reads odds of a fixture and of whole tournaments', async () => {
    ok({});
    await call('oddspapi_get_odds', { fixture_id: 'id1000001761301153', bookmakers: 'pinnacle', odds_format: 'american' });
    expect(sent().url).toBe(`${BASE}/odds`);
    expect(sent().params).toEqual({ fixtureId: 'id1000001761301153', bookmakers: 'pinnacle', oddsFormat: 'american', apiKey: FAKE_KEY });

    ok([]);
    await call('oddspapi_get_odds_by_tournaments', { tournament_ids: '17,8', bookmakers: 'pinnacle' });
    expect(sent().url).toBe(`${BASE}/odds-by-tournaments`);
    // The reference names the filter both bookmaker and bookmakers; the tool sends both.
    expect(sent().params).toEqual({ tournamentIds: '17,8', bookmakers: 'pinnacle', bookmaker: 'pinnacle', apiKey: FAKE_KEY });
  });

  it('reads scores, settlements and one fixture by fixtureId', async () => {
    ok({});
    await call('oddspapi_get_scores', { fixture_id: 'id65236323277832' });
    expect(sent().params).toEqual({ fixtureId: 'id65236323277832', apiKey: FAKE_KEY });

    ok({});
    await call('oddspapi_get_settlements', { fixture_id: 'id65236323277832', player_id: 0 });
    expect(sent().url).toBe(`${BASE}/settlements`);
    expect(sent().params).toEqual({ fixtureId: 'id65236323277832', playerId: 0, apiKey: FAKE_KEY });

    ok({});
    await call('oddspapi_get_fixture', { fixture_id: 'id1000001761301153', language: 'de' });
    expect(sent().url).toBe(`${BASE}/fixture`);
    expect(sent().params).toEqual({ fixtureId: 'id1000001761301153', language: 'de', apiKey: FAKE_KEY });
  });
});

// Opt-in: RUN_ODDSPAPI_LIVE=1. The refusal check needs no account; the reads
// need ODDSPAPI_API_KEY and spend one request of the quota (sports).
const live = process.env.RUN_ODDSPAPI_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('OddsPapi: live', () => {
  it('refuses a wrong key', async () => {
    const response = await liveFetch.get(`${BASE}/account`, {
      params: { apiKey: 'not-a-real-oddspapi-key' },
      headers: { Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it('reads the account and the sports list', async () => {
    const key = process.env.ODDSPAPI_API_KEY;
    if (!key) throw new Error('Set ODDSPAPI_API_KEY for the live check');
    const account = await liveFetch.get(`${BASE}/account`, { params: { apiKey: key }, validateStatus: () => true });
    expect(account.status).toBe(200);
    const sports = await liveFetch.get(`${BASE}/sports`, { params: { apiKey: key }, validateStatus: () => true });
    expect(sports.status).toBe(200);
    expect(Array.isArray(sports.data)).toBe(true);
  });
});
