import axios from 'axios';
import * as adapter from './alpaca.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Alpaca Trading API (paper or live host) plus Market Data API, with the key
 * ID and secret in the APCA-API-KEY-ID and APCA-API-SECRET-KEY headers.
 *
 * Static checks always run: auth headers, paper host as the default, every
 * tool's method and path against the published OpenAPI files
 * (docs.alpaca.markets/openapi/trading-api.json and market-data-api.json),
 * market data on the absolute https://data.alpaca.markets host, and the six
 * tools that place, change or cancel orders or close positions installed
 * switched off.
 *
 * Live checks run only with RUN_ALPACA_LIVE=1. Without keys they confirm a
 * wrong key pair is refused with 401 on the paper account and on market data.
 * With ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (paper keys, unless
 * ALPACA_API_URL names the live host) they read the account and the clock.
 * Nothing is ordered.
 *
 *   RUN_ALPACA_LIVE=1 ALPACA_API_KEY_ID=... ALPACA_API_SECRET_KEY=... npx jest src/adapters/intl/alpaca.live.spec.ts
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
  envVarMeta: Record<
    string,
    { pattern?: string; kind?: string; secret?: boolean; default?: string; options?: { value: string; label: string }[] }
  >;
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

const PAPER = 'https://paper-api.alpaca.markets';
const LIVE = 'https://api.alpaca.markets';
const DATA = 'https://data.alpaca.markets';
// Built at runtime so no literal looks like a real credential.
const FAKE_ID = ['PK', 'TEST', '0'.repeat(14)].join('');
const FAKE_SECRET = ['test', 'secret', 'x'.repeat(24)].join('-');
const ENV: Record<string, string> = {
  ALPACA_API_URL: PAPER,
  ALPACA_API_KEY_ID: FAKE_ID,
  ALPACA_API_SECRET_KEY: FAKE_SECRET,
};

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
const body = () => {
  const data = sent().data;
  return typeof data === 'string' ? JSON.parse(data) : data;
};
const ok = (data: unknown = {}) => mockedAxios.mockResolvedValueOnce({ status: 200, data, headers: {} });

// Method and path of every tool, as in the OpenAPI files.
const ROUTES: Record<string, [string, string]> = {
  alpaca_get_account: ['GET', '/v2/account'],
  alpaca_list_positions: ['GET', '/v2/positions'],
  alpaca_get_position: ['GET', '/v2/positions/{symbol_or_asset_id}'],
  alpaca_list_orders: ['GET', '/v2/orders'],
  alpaca_get_order: ['GET', '/v2/orders/{order_id}'],
  alpaca_get_order_by_client_id: ['GET', '/v2/orders:by_client_order_id'],
  alpaca_list_account_activities: ['GET', '/v2/account/activities'],
  alpaca_get_portfolio_history: ['GET', '/v2/account/portfolio/history'],
  alpaca_list_assets: ['GET', '/v2/assets'],
  alpaca_get_asset: ['GET', '/v2/assets/{symbol_or_asset_id}'],
  alpaca_list_option_contracts: ['GET', '/v2/options/contracts'],
  alpaca_list_watchlists: ['GET', '/v2/watchlists'],
  alpaca_get_watchlist: ['GET', '/v2/watchlists/{watchlist_id}'],
  alpaca_get_clock: ['GET', '/v2/clock'],
  alpaca_get_calendar: ['GET', '/v2/calendar'],
  alpaca_get_latest_stock_quotes: ['GET', `${DATA}/v2/stocks/quotes/latest`],
  alpaca_get_latest_stock_trades: ['GET', `${DATA}/v2/stocks/trades/latest`],
  alpaca_get_latest_stock_bars: ['GET', `${DATA}/v2/stocks/bars/latest`],
  alpaca_get_stock_snapshots: ['GET', `${DATA}/v2/stocks/snapshots`],
  alpaca_get_stock_bars: ['GET', `${DATA}/v2/stocks/bars`],
  alpaca_get_latest_crypto_quotes: ['GET', `${DATA}/v1beta3/crypto/us/latest/quotes`],
  alpaca_get_crypto_snapshots: ['GET', `${DATA}/v1beta3/crypto/us/snapshots`],
  alpaca_get_crypto_bars: ['GET', `${DATA}/v1beta3/crypto/us/bars`],
  alpaca_get_news: ['GET', `${DATA}/v1beta1/news`],
  alpaca_get_most_actives: ['GET', `${DATA}/v1beta1/screener/stocks/most-actives`],
  alpaca_get_market_movers: ['GET', `${DATA}/v1beta1/screener/{market_type}/movers`],
  alpaca_place_order: ['POST', '/v2/orders'],
  alpaca_replace_order: ['PATCH', '/v2/orders/{order_id}'],
  alpaca_cancel_order: ['DELETE', '/v2/orders/{order_id}'],
  alpaca_cancel_all_orders: ['DELETE', '/v2/orders'],
  alpaca_close_position: ['DELETE', '/v2/positions/{symbol_or_asset_id}'],
  alpaca_close_all_positions: ['DELETE', '/v2/positions'],
};
const SWITCHED_OFF = [
  'alpaca_place_order',
  'alpaca_replace_order',
  'alpaca_cancel_order',
  'alpaca_cancel_all_orders',
  'alpaca_close_position',
  'alpaca_close_all_positions',
];

describe('alpaca adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('sends the key pair as headers and starts on the paper host', () => {
    expect(a.slug).toBe('alpaca');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('finance');
    expect(a.icon).toBe('alpaca');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('{{ALPACA_API_URL}}');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({
      headerName: 'APCA-API-KEY-ID',
      apiKey: '{{ALPACA_API_KEY_ID}}',
      extraHeaders: { 'APCA-API-SECRET-KEY': '{{ALPACA_API_SECRET_KEY}}' },
    });
    expect(a.connector.healthcheckPath).toBe('/v2/account');
    expect(a.requiredEnvVars).toEqual(['ALPACA_API_URL', 'ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY']);
    expect(a.envVarMeta.ALPACA_API_URL.default).toBeUndefined();
    expect(a.envVarMeta.ALPACA_API_URL.options!.map((o) => o.value)).toEqual([PAPER, LIVE]);
    const host = new RegExp(a.envVarMeta.ALPACA_API_URL.pattern!);
    expect(host.test(PAPER)).toBe(true);
    expect(host.test(LIVE)).toBe(true);
    for (const bad of [DATA, `${PAPER}/`, 'http://paper-api.alpaca.markets', 'https://broker-api.alpaca.markets']) expect(host.test(bad)).toBe(false);
    expect(a.envVarMeta.ALPACA_API_SECRET_KEY).toMatchObject({ kind: 'credential', secret: true });
    const id = new RegExp(a.envVarMeta.ALPACA_API_KEY_ID.pattern!);
    expect(id.test(FAKE_ID)).toBe(true);
    expect(id.test('pk lower case')).toBe(false);
    const secret = new RegExp(a.envVarMeta.ALPACA_API_SECRET_KEY.pattern!);
    expect(secret.test(FAKE_SECRET)).toBe(true);
    expect(secret.test('has a space in the secret key')).toBe(false);
  });

  it('probes the account and explains 401, 403, 404, 422 and rate limits', () => {
    expect(a.probe.tool).toBe('alpaca_get_account');
    for (const key of ['401', '403', '404', '422', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('maps every tool to a documented path and installs every order and position change switched off', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const entry of a.tools) {
      const [method, path] = ROUTES[entry.name];
      expect([entry.name, entry.endpointMapping.method, entry.endpointMapping.path]).toEqual([entry.name, method, path]);
      if (method === 'GET') {
        expect(annotationsOf(entry).readOnlyHint).toBe(true);
        expect(entry.enabled).not.toBe(false);
      } else {
        expect(annotationsOf(entry).readOnlyHint).not.toBe(true);
      }
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual([...SWITCHED_OFF].sort());
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^alpaca_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('names every tool in the instructions and asks for a yes before any trade', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/—/);
    expect(a.instructions).toMatch(/paper/i);
    expect(a.instructions).toMatch(/real trades on a live account/);
    expect(a.instructions).toMatch(/explicit yes/);
  });

  it('reads the account on the paper host with both key headers', async () => {
    ok({});
    await call('alpaca_get_account', {});
    const req = sent();
    expect(req.url).toBe(`${PAPER}/v2/account`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(req.headers['APCA-API-KEY-ID']).toBe(FAKE_ID);
    expect(req.headers['APCA-API-SECRET-KEY']).toBe(FAKE_SECRET);
  });

  it('reads latest quotes on the market data host with the same headers', async () => {
    ok({ quotes: {} });
    await call('alpaca_get_latest_stock_quotes', { symbols: 'AAPL,MSFT', feed: 'iex' });
    const req = sent();
    expect(req.url).toBe(`${DATA}/v2/stocks/quotes/latest`);
    expect(req.params).toEqual({ symbols: 'AAPL,MSFT', feed: 'iex' });
    expect(req.headers['APCA-API-KEY-ID']).toBe(FAKE_ID);
    expect(req.headers['APCA-API-SECRET-KEY']).toBe(FAKE_SECRET);
  });

  it('reads crypto bars and a crypto position with the slash kept in the pair', async () => {
    ok({ bars: {} });
    await call('alpaca_get_crypto_bars', { symbols: 'BTC/USD', timeframe: '1Hour', limit: 24 });
    expect(sent().url).toBe(`${DATA}/v1beta3/crypto/us/bars`);
    expect(sent().params).toMatchObject({ symbols: 'BTC/USD', timeframe: '1Hour', limit: 24 });

    ok({});
    await call('alpaca_get_position', { symbol_or_asset_id: 'AAPL' });
    expect(sent().url).toBe(`${PAPER}/v2/positions/AAPL`);
  });

  it('filters orders and reads the portfolio history with the documented query names', async () => {
    ok([]);
    await call('alpaca_list_orders', { status: 'open', limit: 50, direction: 'desc', symbols: 'AAPL' });
    expect(sent().url).toBe(`${PAPER}/v2/orders`);
    expect(sent().params).toMatchObject({ status: 'open', limit: 50, direction: 'desc', symbols: 'AAPL' });

    ok({});
    await call('alpaca_get_portfolio_history', { period: '1M', timeframe: '1D' });
    expect(sent().url).toBe(`${PAPER}/v2/account/portfolio/history`);
    expect(sent().params).toMatchObject({ period: '1M', timeframe: '1D' });

    ok([]);
    await call('alpaca_get_calendar', { start: '2026-12-01', end: '2026-12-31' });
    expect(sent().params).toMatchObject({ start: '2026-12-01', end: '2026-12-31' });
  });

  it('builds the order body with only the fields given', async () => {
    ok({ id: 'order-1' });
    await call('alpaca_place_order', { symbol: 'AAPL', side: 'buy', type: 'limit', time_in_force: 'day', qty: '1', limit_price: '150' });
    const req = sent();
    expect(req.url).toBe(`${PAPER}/v2/orders`);
    expect(String(req.method).toUpperCase()).toBe('POST');
    expect(body()).toEqual({ symbol: 'AAPL', side: 'buy', type: 'limit', time_in_force: 'day', qty: '1', limit_price: '150' });
  });

  it('closes part of a position with a DELETE and a percentage', async () => {
    ok({});
    await call('alpaca_close_position', { symbol_or_asset_id: 'AAPL', percentage: '50' });
    expect(sent().url).toBe(`${PAPER}/v2/positions/AAPL`);
    expect(String(sent().method).toUpperCase()).toBe('DELETE');
    expect(sent().params).toEqual({ percentage: '50' });
  });
});

// Opt-in: RUN_ALPACA_LIVE=1. The refusal checks need no account; the reads
// need ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY. No order is placed.
const live = process.env.RUN_ALPACA_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('Alpaca: live', () => {
  const wrong = { 'APCA-API-KEY-ID': 'PKNOTAREALKEY0000000', 'APCA-API-SECRET-KEY': 'not-a-real-alpaca-secret-key' };

  it('refuses a wrong key pair on the paper account and on market data', async () => {
    const account = await liveFetch.get(`${PAPER}/v2/account`, { headers: { ...wrong, Accept: 'application/json' }, validateStatus: () => true });
    expect(account.status).toBe(401);
    const quotes = await liveFetch.get(`${DATA}/v2/stocks/quotes/latest`, {
      params: { symbols: 'AAPL' },
      headers: { ...wrong, Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(quotes.status).toBe(401);
  });

  it('reads the account and the market clock', async () => {
    const id = process.env.ALPACA_API_KEY_ID;
    const secret = process.env.ALPACA_API_SECRET_KEY;
    const base = process.env.ALPACA_API_URL || PAPER;
    if (!id || !secret) throw new Error('Set ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY for the live check');
    const headers = { 'APCA-API-KEY-ID': id, 'APCA-API-SECRET-KEY': secret, Accept: 'application/json' };
    const account = await liveFetch.get(`${base}/v2/account`, { headers, validateStatus: () => true });
    expect(account.status).toBe(200);
    expect(typeof account.data.status).toBe('string');
    const clock = await liveFetch.get(`${base}/v2/clock`, { headers, validateStatus: () => true });
    expect(clock.status).toBe(200);
    expect(typeof clock.data.is_open).toBe('boolean');
  });
});
