import axios from 'axios';
import * as adapter from './float-financial.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Float Financial (floatfinancial.com) API: corporate cards, bills and
 * reimbursements. Not Float (float.com), the resource planning tool.
 *
 * Paths, filters and bodies follow the vendor's OpenAPI document
 * (https://api.floatfinancial.com/v1/openapi). The one exception is the
 * receipt file route /api/v1/receipts/download/, which is not in that
 * document: the live part checks that the route exists and wants a token and
 * a receipt_id.
 *
 * Live part (reads only; the two route checks need no token):
 *   RUN_FLOAT_FINANCIAL_LIVE=1 FLOAT_FINANCIAL_API_TOKEN=... \
 *     npx jest src/adapters/intl/float-financial.live.spec.ts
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
  parameters: { properties?: Record<string, { description?: string; default?: unknown }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    bodyEncoding?: string;
    headers?: Record<string, string>;
  };
  responseMapping?: { transform?: { exclude?: string[] } };
  annotations?: { readOnlyHint?: boolean };
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  description: string;
  instructions: string;
  aliases: string[];
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, string>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers?: Record<string, string> };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const used = (entry: Tool) => {
  const m = entry.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/\{(\w+)\}/g)) out.add(p);
  for (const v of [...Object.values(m.queryParams ?? {}), ...Object.values(m.bodyMapping ?? {})]) {
    if (typeof v === 'string' && v.startsWith('$')) out.add(v.slice(1));
  }
  return out;
};

const ENV: Record<string, string> = { FLOAT_FINANCIAL_API_TOKEN: 'test-token-0123456789abcdef' };
const OFF = ['float_financial_update_card_transaction', 'float_financial_assign_receipt', 'float_financial_lock_card'];

const call = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  const tokens = { getAccessToken: jest.fn().mockResolvedValue('test-token') } as unknown as OAuth2TokenService;
  return new RestEngine(tokens, {} as LoginTokenService).execute(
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
const ok = (status = 200) => mockedAxios.mockResolvedValueOnce({ status, data: {}, headers: {} });
const method = () => String(sent().method).toUpperCase();
const header = (name: string) =>
  Object.entries(sent().headers as Record<string, string>).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

describe('float-financial adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('sends the API token as a bearer token to api.floatfinancial.com', () => {
    expect(a.slug).toBe('float-financial');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('banking');
    expect(a.icon).toBe('float-financial');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://api.floatfinancial.com');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{FLOAT_FINANCIAL_API_TOKEN}}' });
    expect(a.requiredEnvVars).toEqual(['FLOAT_FINANCIAL_API_TOKEN']);
    const meta = a.envVarMeta.FLOAT_FINANCIAL_API_TOKEN;
    expect(meta).toMatchObject({ kind: 'credential', secret: true });
    expect(new RegExp(meta.pattern!).test(ENV.FLOAT_FINANCIAL_API_TOKEN)).toBe(true);
    for (const bad of ['', 'Bearer abcdef0123456789abcdef', 'short']) expect(new RegExp(meta.pattern!).test(bad)).toBe(false);
    expect(a.probe).toEqual({ tool: 'float_financial_list_accounts', params: { page_size: 1 } });
  });

  it('says it is not the resource planning tool and takes no bare Float alias', () => {
    expect(a.description).toContain('not Float, the resource planning tool');
    expect(a.instructions).toContain('float.com');
    expect(a.aliases.map((alias) => alias.toLowerCase())).not.toContain('float');
  });

  it('prefixes every tool, shares no tool name with another adapter, and maps every argument it declares', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^float_financial_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = Object.keys(entry.parameters.properties ?? {}).sort();
      expect(`${entry.name}:${[...used(entry)].sort().join(',')}`).toBe(`${entry.name}:${declared.join(',')}`);
      for (const req of entry.parameters.required ?? []) expect(declared).toContain(req);
      for (const prop of Object.values(entry.parameters.properties ?? {})) expect(prop.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('names every tool in the instructions and explains 401, 403, 404 and rate limits', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(`\`${entry.name}\``);
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(JSON.stringify(adapter)).not.toMatch(/\u2014/);
  });

  it('reads by default, switches the three writes off and cannot move money or change limits', () => {
    for (const entry of a.tools) expect(entry.annotations?.readOnlyHint).toBe(entry.endpointMapping.method === 'GET');
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual([...OFF].sort());
    const writes = a.tools.filter((entry) => entry.endpointMapping.method !== 'GET');
    expect(writes.map((entry) => `${entry.endpointMapping.method} ${entry.endpointMapping.path}`).sort()).toEqual([
      'PATCH /v1/card-transactions/{transaction_id}',
      'PATCH /v1/receipts/{receipt_id}',
      'POST /v1/cards/{card_id}/lock',
    ]);
    for (const entry of a.tools) expect(entry.endpointMapping.path).not.toMatch(/unlock|widget_token|submit|invite|webhooks/);
  });

  it('lists card transactions with the documented filter names and a small page', async () => {
    ok();
    await call('float_financial_list_card_transactions', {
      transacted_from: '2026-11-01',
      transacted_to: '2026-11-30',
      receipt_status: 'RECEIPT_NOT_MATCHED',
      user_id: 'u1,u2',
      merchant_contains: 'air',
      amount_min: 10000,
    });
    expect(method()).toBe('GET');
    expect(sent().url).toBe('https://api.floatfinancial.com/v1/card-transactions');
    expect(header('Authorization')).toBe(`Bearer ${ENV.FLOAT_FINANCIAL_API_TOKEN}`);
    expect(sent().params).toEqual({
      transacted_at__gte: '2026-11-01',
      transacted_at__lte: '2026-11-30',
      receipt_status: 'RECEIPT_NOT_MATCHED',
      user: 'u1,u2',
      merchant_name__icontains: 'air',
      amount__gte: 10000,
      page: 1,
      page_size: 50,
    });
  });

  it('reads a receipt and downloads its file with the token and id of the image link', async () => {
    ok();
    await call('float_financial_get_receipt', { receipt_id: 'r-1' });
    expect(sent().url).toBe('https://api.floatfinancial.com/v1/receipts/r-1');
    ok();
    await call('float_financial_download_receipt', { receipt_id: 'r-1', token: 'signed-value' });
    expect(sent().url).toBe('https://api.floatfinancial.com/api/v1/receipts/download/');
    expect(sent().params).toEqual({ token: 'signed-value', receipt_id: 'r-1' });
  });

  it('builds bill, attachment and write requests as documented', async () => {
    ok();
    await call('float_financial_list_bills', { status: 'PENDING_PAYMENT', due_to: '2026-12-31', order_by: 'due_date' });
    expect(sent().url).toBe('https://api.floatfinancial.com/v1/bills');
    expect(sent().params).toEqual({ status: 'PENDING_PAYMENT', due_date__lte: '2026-12-31', order_by: 'due_date', page: 1, page_size: 50 });
    ok();
    await call('float_financial_list_bill_attachments', { bill_id: 'b-1' });
    expect(sent().url).toBe('https://api.floatfinancial.com/v1/bills/b-1/attachments');
    ok();
    await call('float_financial_update_card_transaction', { transaction_id: 't-1', accounting_stage: 'READY_TO_EXPORT' });
    expect(method()).toBe('PATCH');
    expect(sent().url).toBe('https://api.floatfinancial.com/v1/card-transactions/t-1');
    expect(sent().data).toEqual({ accounting_stage: 'READY_TO_EXPORT' });
    ok();
    await call('float_financial_assign_receipt', { receipt_id: 'r-1', transaction_id: 't-1' });
    expect(method()).toBe('PATCH');
    expect(sent().data).toEqual({ transaction_id: 't-1' });
  });
});

const live = process.env.RUN_FLOAT_FINANCIAL_LIVE === '1';
const http = mockedAxios.__actual;
(live ? describe : describe.skip)('Float Financial: live', () => {
  const get = (path: string, params: Record<string, unknown> = {}, token?: string) =>
    http.get(`https://api.floatfinancial.com${path}`, {
      params,
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      validateStatus: () => true,
    });

  it('lists every documented path of the adapter in the published OpenAPI', async () => {
    const spec = (await get('/v1/openapi')).data as { paths: Record<string, Record<string, unknown>> };
    const shape = (path: string) => path.replace(/\{\w+\}/g, '{}');
    const known = new Map(Object.entries(spec.paths).map(([path, ops]) => [shape(path), Object.keys(ops)]));
    for (const entry of a.tools.filter((x) => x.endpointMapping.path.startsWith('/v1/'))) {
      expect(`${entry.name}:${known.get(shape(entry.endpointMapping.path))?.includes(entry.endpointMapping.method.toLowerCase())}`).toBe(`${entry.name}:true`);
    }
  }, 60_000);

  it('refuses a call without a token and knows the receipt download route', async () => {
    expect((await get('/v1/accounts')).status).toBe(401);
    const missing = await get('/api/v1/receipts/download/');
    expect(missing.status).toBe(422);
    expect(JSON.stringify(missing.data)).toContain('receipt_id');
  }, 60_000);

  const token = process.env.FLOAT_FINANCIAL_API_TOKEN;
  (token ? it : it.skip)('reads accounts, card transactions and receipts', async () => {
    for (const path of ['/v1/accounts', '/v1/card-transactions', '/v1/receipts']) {
      const res = await get(path, { page_size: 1 }, token);
      expect(`${path}:${res.status}`).toBe(`${path}:200`);
      expect(Array.isArray(res.data.items)).toBe(true);
    }
  }, 60_000);
});
