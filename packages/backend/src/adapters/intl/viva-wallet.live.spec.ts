import axios from 'axios';
import * as adapter from './viva-wallet.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Viva (Viva Wallet) Payment API adapter, read-only, Basic Auth.
 *
 * Static checks always run: Merchant ID and API key as Basic Auth on the
 * live or demo host picked from a fixed list, every tool's method and path
 * against Viva's Payment API reference
 * (https://developer.viva.com/downloads/payment-api.yaml), and that every
 * tool is a GET: the connector never creates orders, charges, refunds,
 * cancellations or transfers.
 * https://developer.viva.com/apis-for-payments/payment-api/
 *
 * Live checks run only with RUN_VIVA_WALLET_LIVE=1. Without credentials they
 * confirm the demo host refuses a wrong key; with VIVA_WALLET_MERCHANT_ID and
 * VIVA_WALLET_API_KEY (and VIVA_WALLET_API_URL, default demo) they read one
 * day of transactions and the wallets. Reads only.
 *
 *   RUN_VIVA_WALLET_LIVE=1 VIVA_WALLET_MERCHANT_ID=... VIVA_WALLET_API_KEY=... \
 *     npx jest src/adapters/intl/viva-wallet.live.spec.ts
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
  parameters: { properties?: Record<string, { description?: string; pattern?: string }>; required?: string[] };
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
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean; options?: { value: string; label: string }[] }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers?: Record<string, string>;
    config?: { largeIntegers?: string; errorWhen?: unknown };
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

const LIVE = 'https://www.vivapayments.com';
const DEMO = 'https://demo.vivapayments.com';
const ENV: Record<string, string> = {
  VIVA_WALLET_API_URL: DEMO,
  VIVA_WALLET_MERCHANT_ID: '1a2b3c4d-1111-2222-3333-444455556666',
  VIVA_WALLET_API_KEY: 'Ab3-x+Yz',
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
    endpointMapping,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = () => mockedAxios.mockResolvedValueOnce({ status: 200, data: {}, headers: {} });

// Method and path of every tool, as in the Payment API reference.
const ROUTES: Record<string, [string, string]> = {
  viva_wallet_list_transactions_by_date: ['GET', '/api/transactions/'],
  viva_wallet_list_transactions_by_clearance_date: ['GET', '/api/transactions/'],
  viva_wallet_list_order_transactions: ['GET', '/api/transactions/'],
  viva_wallet_get_transaction: ['GET', '/api/transactions/{transaction_id}'],
  viva_wallet_get_order: ['GET', '/api/orders/{order_code}'],
  viva_wallet_list_wallets: ['GET', '/api/wallets'],
  viva_wallet_list_bank_accounts: ['GET', '/api/bankaccounts'],
  viva_wallet_get_bank_account: ['GET', '/api/bankaccounts/{bank_account_id}'],
};

describe('viva-wallet adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('uses Merchant ID and API key as Basic Auth on the live or demo host', () => {
    expect(a.slug).toBe('viva-wallet');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('payments');
    expect(a.icon).toBe('viva-wallet');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('{{VIVA_WALLET_API_URL}}');
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig).toEqual({ username: '{{VIVA_WALLET_MERCHANT_ID}}', password: '{{VIVA_WALLET_API_KEY}}' });
    expect(a.connector.config?.largeIntegers).toBe('string');
    expect(a.requiredEnvVars).toEqual(['VIVA_WALLET_API_URL', 'VIVA_WALLET_MERCHANT_ID', 'VIVA_WALLET_API_KEY']);
    expect(a.envVarMeta.VIVA_WALLET_API_URL.options!.map((o) => o.value)).toEqual([LIVE, DEMO]);
    expect(a.envVarMeta.VIVA_WALLET_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    const mid = new RegExp(a.envVarMeta.VIVA_WALLET_MERCHANT_ID.pattern!);
    expect(mid.test(ENV.VIVA_WALLET_MERCHANT_ID)).toBe(true);
    for (const bad of ['', '12345', '1a2b3c4d11112222333344445555666']) expect(mid.test(bad)).toBe(false);
    const key = new RegExp(a.envVarMeta.VIVA_WALLET_API_KEY.pattern!);
    expect(key.test(ENV.VIVA_WALLET_API_KEY)).toBe(true);
    expect(key.test('has space')).toBe(false);
  });

  it('probes one day of transactions and explains 401, 403, 404 and rate limits', () => {
    expect(a.probe).toEqual({ tool: 'viva_wallet_list_transactions_by_date', params: { date: '2026-01-02' } });
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('maps every tool to the documented GET path and moves no money', () => {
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
    for (const name of mine) expect(name).toMatch(/^viva_wallet_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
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

  it('lists a day of transactions with Basic Auth on the chosen host', async () => {
    ok();
    await call('viva_wallet_list_transactions_by_date', { date: '2026-12-01', source_code: '1234' });
    const req = sent();
    expect(req.url).toBe(`${DEMO}/api/transactions/`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(req.auth).toEqual({ username: ENV.VIVA_WALLET_MERCHANT_ID, password: ENV.VIVA_WALLET_API_KEY });
    expect(req.params).toEqual({ date: '2026-12-01', sourceCode: '1234' });
  });

  it('filters by clearance date and order code with the documented query names', async () => {
    ok();
    await call('viva_wallet_list_transactions_by_clearance_date', { clearance_date: '2026-12-02' });
    expect(sent().params).toEqual({ clearancedate: '2026-12-02' });

    ok();
    await call('viva_wallet_list_order_transactions', { order_code: '8736775275262658' });
    expect(sent().params).toEqual({ ordercode: '8736775275262658' });
  });

  it('reads one transaction, order and bank account by id', async () => {
    ok();
    await call('viva_wallet_get_transaction', { transaction_id: 'b1a3067c-321b-4ec6-bc9d-1778aef2a19d' });
    expect(sent().url).toBe(`${DEMO}/api/transactions/b1a3067c-321b-4ec6-bc9d-1778aef2a19d`);

    ok();
    await call('viva_wallet_get_order', { order_code: '8736775275262658' });
    expect(sent().url).toBe(`${DEMO}/api/orders/8736775275262658`);

    ok();
    await call('viva_wallet_list_wallets', {});
    expect(sent().url).toBe(`${DEMO}/api/wallets`);

    ok();
    await call('viva_wallet_get_bank_account', { bank_account_id: '176d131e-7271-4961-babe-cf6d0461a5ed' });
    expect(sent().url).toBe(`${DEMO}/api/bankaccounts/176d131e-7271-4961-babe-cf6d0461a5ed`);
  });

  it('keeps order codes and GUIDs to their documented shapes', () => {
    const order = new RegExp(tool('viva_wallet_get_order').parameters.properties!.order_code.pattern!);
    expect(order.test('8736775275262658')).toBe(true);
    expect(order.test('87367752752626a8')).toBe(false);
    const guid = new RegExp(tool('viva_wallet_get_transaction').parameters.properties!.transaction_id.pattern!);
    expect(guid.test('b1a3067c-321b-4ec6-bc9d-1778aef2a19d')).toBe(true);
    expect(guid.test('b1a3067c')).toBe(false);
  });
});

// Opt-in: RUN_VIVA_WALLET_LIVE=1. The refusal check needs no account; the
// reads need VIVA_WALLET_MERCHANT_ID and VIVA_WALLET_API_KEY. Nothing is written.
const live = process.env.RUN_VIVA_WALLET_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('Viva Wallet: live', () => {
  it('refuses wrong credentials on the demo host', async () => {
    const response = await liveFetch.get(`${DEMO}/api/transactions/`, {
      params: { date: '2026-01-02' },
      auth: { username: 'not-a-merchant', password: 'not-a-key' },
      headers: { Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it('reads one day of transactions and the wallets', async () => {
    const username = process.env.VIVA_WALLET_MERCHANT_ID;
    const password = process.env.VIVA_WALLET_API_KEY;
    const base = process.env.VIVA_WALLET_API_URL || DEMO;
    if (!username || !password) throw new Error('Set VIVA_WALLET_MERCHANT_ID and VIVA_WALLET_API_KEY for the live check');
    const transactions = await liveFetch.get(`${base}/api/transactions/`, {
      params: { date: new Date().toISOString().slice(0, 10) },
      auth: { username, password },
      headers: { Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(transactions.status).toBe(200);
    expect(transactions.data.ErrorCode).toBe(0);
    const wallets = await liveFetch.get(`${base}/api/wallets`, {
      auth: { username, password },
      headers: { Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(wallets.status).toBe(200);
  });
});
