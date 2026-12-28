import axios from 'axios';
import * as adapter from './opendart.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applyEnvDefaults, applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * OpenDART adapter: the open API of the disclosure system of Korea's
 * Financial Supervisory Service.
 *
 * Static checks always run: the key in the crtfc_key query parameter, the
 * Korean and the English host, the endpoint of every tool, and the errors that
 * OpenDART reports with HTTP 200 and a status code. All tools only read.
 * https://opendart.fss.or.kr/guide/main.do
 * https://engopendart.fss.or.kr/intro/main.do
 *
 * Live checks run only with RUN_OPENDART_LIVE=1. Without a key they confirm
 * that OpenDART refuses a wrong one with status 010; with OPENDART_API_KEY
 * they read one company overview (OPENDART_BASE_URL selects the site).
 *
 *   RUN_OPENDART_LIVE=1 OPENDART_API_KEY=... \
 *     npx jest src/adapters/intl/opendart.live.spec.ts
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
    headers?: Record<string, string>;
    envDefaults?: Record<string, string>;
  };
  responseMapping?: { transform?: Record<string, unknown> };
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
  verifyHints: Record<string, string>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: {
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers?: Record<string, string>;
    config?: { errorWhen?: unknown };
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

const ENV: Record<string, string> = {
  OPENDART_API_KEY: '0123456789abcdef0123456789abcdef01234567',
  OPENDART_BASE_URL: 'https://opendart.fss.or.kr/api',
};

const call = (name: string, params: Record<string, unknown> = {}, env: Record<string, string> = ENV) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    env,
  );
  return new RestEngine({} as OAuth2TokenService, {} as LoginTokenService).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, env),
      headers: cfg.headers,
      errorWhen: a.connector.config?.errorWhen,
    } as never,
    endpointMapping,
    { ...applySchemaDefaults(tool(name).parameters as never, applyEnvDefaults(tool(name).endpointMapping, params, env)), ...env },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const method = () => String(sent().method).toUpperCase();
const ok = (data: unknown = {}, status = 200) => mockedAxios.mockResolvedValueOnce({ status, data, headers: {} });
const header = (name: string) =>
  Object.entries(sent().headers as Record<string, string>).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

const OFF: string[] = [];

describe('opendart adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('shares no tool name with another adapter and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^opendart_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = Object.keys(entry.parameters.properties ?? {});
      expect([...used(entry)].sort()).toEqual([...declared].sort());
      for (const req of entry.parameters.required ?? []) expect(declared).toContain(req);
      for (const prop of Object.values(entry.parameters.properties ?? {})) expect(prop.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain('`' + entry.name + '`');
    expect(JSON.stringify(a.tools) + a.instructions).not.toMatch(/[\u2013\u2014]/);
  });

  it('sends the key as crtfc_key to the chosen site', async () => {
    expect(a.slug).toBe('opendart');
    expect(a.region).toBe('intl');
    expect(a.icon).toBe('opendart');
    expect(a.connector.authType).toBe('QUERY_AUTH');
    expect(a.requiredEnvVars).toEqual(['OPENDART_API_KEY']);
    expect(a.optionalEnvVars).toEqual(['OPENDART_BASE_URL']);
    const key = new RegExp(a.envVarMeta.OPENDART_API_KEY.pattern!);
    expect(key.test(ENV.OPENDART_API_KEY)).toBe(true);
    expect(key.test('crtfc_key=' + ENV.OPENDART_API_KEY)).toBe(false);
    ok({ status: '000' });
    await call('opendart_get_company', { corp_code: '00126380' });
    expect(method()).toBe('GET');
    expect(sent().url).toBe('https://opendart.fss.or.kr/api/company.json');
    expect(sent().params).toEqual({ crtfc_key: ENV.OPENDART_API_KEY, corp_code: '00126380' });
    ok({ status: '000' });
    await call('opendart_get_company', { corp_code: '00126380' }, { ...ENV, OPENDART_BASE_URL: 'https://engopendart.fss.or.kr/engapi' });
    expect(sent().url).toBe('https://engopendart.fss.or.kr/engapi/company.json');
  });

  it('accepts only the two OpenDART sites', () => {
    const base = new RegExp(a.envVarMeta.OPENDART_BASE_URL.pattern!);
    for (const good of ['https://opendart.fss.or.kr/api', 'https://engopendart.fss.or.kr/engapi']) expect(base.test(good)).toBe(true);
    for (const bad of ['https://example.com/api', 'http://opendart.fss.or.kr/api', 'https://opendart.fss.or.kr/engapi']) expect(base.test(bad)).toBe(false);
  });

  it('only reads, and every tool is switched on', () => {
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name)).toEqual(OFF);
    for (const entry of a.tools) {
      expect(entry.endpointMapping.method).toBe('GET');
      expect(annotationsOf(entry).readOnlyHint).toBe(true);
    }
  });

  it('calls the documented endpoint for every tool', () => {
    expect(Object.fromEntries(a.tools.map((entry) => [entry.name.replace('opendart_', ''), entry.endpointMapping.path]))).toEqual({
      search_disclosures: '/list.json',
      get_company: '/company.json',
      get_main_accounts: '/fnlttSinglAcnt.json',
      compare_main_accounts: '/fnlttMultiAcnt.json',
      get_full_statements: '/fnlttSinglAcntAll.json',
      get_financial_ratios: '/fnlttSinglIndx.json',
      compare_financial_ratios: '/fnlttCmpnyIndx.json',
      list_major_holdings: '/majorstock.json',
      list_insider_holdings: '/elestock.json',
      get_largest_shareholders: '/hyslrSttus.json',
      list_shareholder_changes: '/hyslrChgSttus.json',
      get_minority_shareholders: '/mrhlSttus.json',
      get_share_count: '/stockTotqySttus.json',
      get_dividends: '/alotMatter.json',
      list_capital_changes: '/irdsSttus.json',
      get_treasury_shares: '/tesstkAcqsDspsSttus.json',
      list_executives: '/exctvSttus.json',
      get_employees: '/empSttus.json',
      get_audit_opinion: '/accnutAdtorNmNdAdtOpinion.json',
      get_audit_contracts: '/adtServcCnclsSttus.json',
      list_investments: '/otrCprInvstmntSttus.json',
      list_capital_increases: '/piicDecsn.json',
      list_bonus_issues: '/fricDecsn.json',
      list_capital_reductions: '/crDecsn.json',
      list_convertible_bonds: '/cvbdIsDecsn.json',
      list_warrant_bonds: '/bdwtIsDecsn.json',
      list_exchangeable_bonds: '/exbdIsDecsn.json',
      list_treasury_purchases: '/tsstkAqDecsn.json',
      list_treasury_disposals: '/tsstkDpDecsn.json',
      list_mergers: '/cmpMgDecsn.json',
      list_company_splits: '/cmpDvDecsn.json',
      list_lawsuits: '/lwstLg.json',
      list_defaults: '/dfOcr.json',
    });
  });

  it('turns the status codes of a 200 answer into errors, but not 000 and 013', async () => {
    for (const status of ['010', '011', '012', '014', '020', '021', '100', '101', '800', '900', '901']) {
      ok({ status, message: 'refused by OpenDART' });
      await expect(call('opendart_get_company', { corp_code: '00126380' })).rejects.toThrow();
    }
    for (const status of ['000', '013']) {
      ok({ status, message: 'fine' });
      await expect(call('opendart_get_company', { corp_code: '00126380' })).resolves.toMatchObject({ status });
    }
  });

  it('probes a company overview and explains key, address and limit problems', () => {
    expect(a.probe).toEqual({ tool: 'opendart_get_company', params: { corp_code: '00126380' } });
    for (const key of ['401', '403', '429']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('searches disclosures and reads statements with the documented parameters', async () => {
    ok({ status: '000', list: [] });
    await call('opendart_search_disclosures', { corp_code: '00126380', filed_from: '20260101', filed_to: '20260331' });
    expect(sent().url).toBe('https://opendart.fss.or.kr/api/list.json');
    expect(sent().params).toEqual({
      crtfc_key: ENV.OPENDART_API_KEY,
      corp_code: '00126380',
      bgn_de: '20260101',
      end_de: '20260331',
      last_reprt_at: 'N',
      sort: 'date',
      sort_mth: 'desc',
      page_no: 1,
      page_count: 20,
    });
    ok({ status: '000', list: [] });
    await call('opendart_get_full_statements', { corp_code: '00126380', fiscal_year: '2025' });
    expect(sent().params).toEqual({
      crtfc_key: ENV.OPENDART_API_KEY,
      corp_code: '00126380',
      bsns_year: '2025',
      reprt_code: '11011',
      fs_div: 'CFS',
    });
  });
});

// Opt-in. The refusal check needs no account; the read needs a key.
const live = process.env.RUN_OPENDART_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('OpenDART: live', () => {
  const base = process.env.OPENDART_BASE_URL || 'https://opendart.fss.or.kr/api';
  const key = process.env.OPENDART_API_KEY;
  const company = (crtfc_key: string) =>
    liveFetch.get(`${base}/company.json`, { params: { crtfc_key, corp_code: '00126380' }, validateStatus: () => true });

  it('answers a wrong key with HTTP 200 and status 010', async () => {
    const response = await company('0'.repeat(40));
    expect(response.status).toBe(200);
    expect(response.data.status).toBe('010');
  });

  (key ? it : it.skip)('reads a company overview', async () => {
    const response = await company(key!);
    expect(response.data).toMatchObject({ status: '000', corp_code: '00126380' });
  });
});
