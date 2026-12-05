import axios from 'axios';
import * as adapter from './didox.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * Didox partner API adapter (Uzbekistan e-documents; partner token plus a
 * password sign-in that yields a user token).
 *
 * Static checks always run: the LOGIN_TOKEN flow (POST /v1/auth/TAX_ID/password/ru
 * with the Partner-Authorization header, token read from `token`, sent back in
 * the user-key header), the partner header on every tool call, every tool's
 * method and path against the Didox API reference (https://api-docs.didox.uz),
 * the document filters, the draft bodies, the draft delete installed switched
 * off and no signing, rejecting or cancelling tool at all.
 *
 * The live check confirms the API refuses a call without a valid user token;
 * with DIDOX_PARTNER_TOKEN, DIDOX_TAX_ID and DIDOX_PASSWORD it signs in once and
 * reads the account and the document counters. Didox blocks an account after
 * three wrong passwords in a minute, so run it with the right password only.
 *
 * Live checks run only with RUN_DIDOX_LIVE=1 and never write.
 *
 *   RUN_DIDOX_LIVE=1 [DIDOX_PARTNER_TOKEN=... DIDOX_TAX_ID=... DIDOX_PASSWORD=...] npx jest src/adapters/intl/didox.live.spec.ts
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
  };
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  description: string;
  instructions: string;
  prerequisites: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, string>;
  probe: { tool: string };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers?: Record<string, string>;
    config?: { errorWhen?: unknown; largeIntegers?: string };
  };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error('missing tool ' + name);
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
const plain = (text: string) => text.replace(/`[^`]*`/g, '');

// Placeholders, not credentials.
const ENV: Record<string, string> = {
  DIDOX_PARTNER_TOKEN: 'partner-token-example-123',
  DIDOX_TAX_ID: '123456789',
  DIDOX_PASSWORD: 'example-password-123',
};

// name, method, path, required parameters: as the vendor documents them.
const TOOLS: Array<[string, string, string, string]> = [
  ['didox_search_documents', 'GET', '/v2/documents', ''],
  ['didox_count_documents', 'GET', '/v2/documents/statistics/all', ''],
  ['didox_get_document', 'GET', '/v1/documents/{doc_id}', 'doc_id'],
  ['didox_get_document_privileges', 'GET', '/v1/documents/{doc_id}/privileges/{lang}', 'doc_id'],
  ['didox_get_document_print_view', 'GET', '/v1/documents/view/{doc_id}/html/{lang}', 'doc_id'],
  ['didox_get_contract_details', 'GET', '/v1/documents/contract/{contract_id}/info/{lang}', 'contract_id'],
  ['didox_list_exchange_lot_types', 'GET', '/v1/documents/exchange/types', ''],
  ['didox_get_exchange_lot', 'GET', '/v1/documents/exchange', 'buyer_tin,lot_id'],
  ['didox_create_draft_document', 'POST', '/v1/documents/{doc_type}/create/{lang}', 'doc_type,document'],
  ['didox_update_draft_document', 'POST', '/v1/documents/{doc_id}/update/{doc_type}/{lang}', 'doc_id,doc_type,document'],
  ['didox_delete_draft_document', 'POST', '/v1/documents/{doc_id}/delete/draft', 'doc_id'],
  ['didox_list_contract_templates', 'GET', '/v1/document-template', ''],
  ['didox_get_contract_template', 'GET', '/v1/document-template/{template_id}', 'template_id'],
  ['didox_get_account', 'GET', '/v1/account', ''],
  ['didox_get_profile', 'GET', '/v1/profile', ''],
  ['didox_list_operators', 'GET', '/v1/profile/operators', ''],
  ['didox_list_branches', 'GET', '/v1/profile/branches', 'tin'],
  ['didox_list_warehouses', 'GET', '/v1/profile/warehouses/{tin}', 'tin'],
  ['didox_list_product_codes', 'GET', '/v1/profile/productClassCodes', ''],
  ['didox_lookup_company', 'GET', '/v1/utils/info/{tin}', 'tin'],
  ['didox_check_vat_registration', 'GET', '/v1/profile/vatRegStatus/{tin}', 'tin'],
  ['didox_get_taxpayer_category', 'GET', '/v1/profile/taxpayerType/{tin}/{lang}', 'tin'],
  ['didox_list_bank_accounts', 'GET', '/v1/utils/bank-accounts/{tin}', 'tin'],
  ['didox_list_banks', 'GET', '/v1/banks/all', ''],
  ['didox_list_measures', 'GET', '/v1/measures/all', ''],
  ['didox_list_regions', 'GET', '/v1/regions/all', ''],
  ['didox_list_districts', 'GET', '/v1/districts/all', ''],
];
const SWITCHED_OFF = ['didox_delete_draft_document'];
const READ_ONLY = new Set(TOOLS.filter(([, method]) => method === 'GET').map(([name]) => name));
const DOC = '11F092E3428D10C68F7B1E0008000075';

const call = (name: string, params: Record<string, unknown> = {}) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  const tokens = { getAccessToken: jest.fn().mockResolvedValue('test-token') } as unknown as OAuth2TokenService;
  const bundle = async () => ({ token: 'test-login-token', expiresAt: Date.now() + 900_000 });
  const login = { getToken: bundle, forceRelogin: bundle } as unknown as LoginTokenService;
  return new RestEngine(tokens, login).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, ENV),
      headers: cfg.headers,
      errorWhen: a.connector.config?.errorWhen,
      largeIntegers: a.connector.config?.largeIntegers,
    } as never,
    endpointMapping as never,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (data: unknown = {}, status = 200) => mockedAxios.mockResolvedValueOnce({ status, data, headers: {} });


describe('didox adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('didox');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('accounting');
    expect(a.icon).toBe('didox');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://api-partners.didox.uz');
    expect(a.connector.authType).toBe('LOGIN_TOKEN');
    expect(a.requiredEnvVars).toEqual(['DIDOX_PARTNER_TOKEN', 'DIDOX_TAX_ID', 'DIDOX_PASSWORD']);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.probe.tool).toBe('didox_get_account');
    for (const key of ['auth_failed', '401', '403', '404', '422', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(a.envVarMeta.DIDOX_PARTNER_TOKEN).toMatchObject({ kind: 'credential', secret: true });
    expect(a.envVarMeta.DIDOX_PASSWORD).toMatchObject({ kind: 'credential', secret: true });
    for (const name of a.requiredEnvVars) expect(new RegExp(a.envVarMeta[name].pattern!).test(ENV[name])).toBe(true);
    expect(new RegExp(a.envVarMeta.DIDOX_TAX_ID.pattern!).test('12345678')).toBe(false);
    expect(a.prerequisites.length).toBeGreaterThan(40);
  });

  it('signs in by password with the partner token and sends the user token in user-key', () => {
    expect(a.connector.authConfig).toMatchObject({
      loginUrl: 'https://api-partners.didox.uz/v1/auth/{{DIDOX_TAX_ID}}/password/ru',
      loginMethod: 'POST',
      password: '{{DIDOX_PASSWORD}}',
      loginBody: { password: '${password}' },
      tokenJsonPath: 'token',
      refreshOn401: true,
      headerName: 'user-key',
      headerTemplate: '${token}',
    });
    const login = a.connector.authConfig as { loginHeaders: Record<string, string>; tokenTTLSeconds: number; proactiveRefreshSeconds: number };
    // The connector headers are not sent on the login request: the partner token must be repeated there.
    expect(login.loginHeaders['Partner-Authorization']).toBe('{{DIDOX_PARTNER_TOKEN}}');
    // Tokens live 360 minutes.
    expect(login.tokenTTLSeconds).toBeLessThanOrEqual(21600);
    expect(login.proactiveRefreshSeconds).toBeLessThan(login.tokenTTLSeconds / 4);
    expect(a.connector.headers?.['Partner-Authorization']).toBe('{{DIDOX_PARTNER_TOKEN}}');
    expect(a.connector.headers?.['user-key']).toBeUndefined();
  });

  it('sends the partner token and the user token on a tool call', async () => {
    ok({ mobile: '998900000000', email: 'info@example.uz', notifications: 0, messengers: [] });
    await call('didox_get_account');
    expect(sent().url).toBe('https://api-partners.didox.uz/v1/account');
    expect(sent().headers['Partner-Authorization']).toBe(ENV.DIDOX_PARTNER_TOKEN);
    expect(sent().headers['user-key']).toBe('test-login-token');
    expect(sent().headers.Authorization).toBeUndefined();
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
    expect(a.tools).toHaveLength(27);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^didox_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads read-only, installs the draft delete switched off and signs nothing', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    for (const entry of a.tools) {
      expect(entry.endpointMapping.method).not.toBe('DELETE');
      // Signing, sending, rejecting, cancelling, returning and the profile or account changes stay out.
      expect(entry.endpointMapping.path).not.toMatch(/\/(sign|tosign|reject|give|return|tillreturn|delete)$|signature|\/auth\/|\/update$|company\/users|productClasses$/);
    }
  });

  it('maps the document filters to the documented query names', async () => {
    ok({ data: [], total: 0 });
    await call('didox_search_documents', { owner: 0, status: '0,2', doctype: '002', partner: '302936161', dateFromUpdated: '2025-01-01', docDateFrom: '2025-01-01' });
    expect(sent().url).toBe('https://api-partners.didox.uz/v2/documents');
    expect(sent().params).toEqual({ page: 1, limit: 20, owner: 0, status: '0,2', doctype: '002', partner: '302936161', dateFromUpdated: '2025-01-01', docDateFromCreated: '2025-01-01' });

    ok({ '2': 5 });
    await call('didox_count_documents', { owner: 0 });
    expect(sent().url).toBe('https://api-partners.didox.uz/v2/documents/statistics/all');
    expect(sent().params).toEqual({ owner: 0 });

    ok({ data: {} });
    await call('didox_get_document', { doc_id: DOC, owner: 1 });
    expect(sent().url).toBe('https://api-partners.didox.uz/v1/documents/' + DOC);
    expect(sent().params).toEqual({ owner: 1 });

    ok('<html></html>');
    await call('didox_get_document_print_view', { doc_id: DOC });
    expect(sent().url).toBe('https://api-partners.didox.uz/v1/documents/view/' + DOC + '/html/ru');

    ok({ tin: '302936161' });
    await call('didox_lookup_company', { tin: '302936161', is_seller: true });
    expect(sent().url).toBe('https://api-partners.didox.uz/v1/utils/info/302936161');
    expect(sent().params).toEqual({ isSeller: true });

    ok({ lotId: '1' });
    await call('didox_get_exchange_lot', { buyer_tin: '200349889', lot_id: 'SHAFFOF-24411010077892' });
    expect(sent().params).toEqual({ buyerTin: '200349889', lotId: 'SHAFFOF-24411010077892' });

    ok({ data: [] });
    await call('didox_list_contract_templates');
    expect(sent().params).toEqual({ page: 1, size: 20, docType: '007' });
  });

  it('sends the draft JSON as the body and deletes drafts by POST', async () => {
    const document = { facturadoc: { facturano: 'T-1', facturadate: '2025-09-08' }, sellertin: '310529901', buyertin: '302936161' };
    ok({ _id: DOC.toLowerCase() });
    await call('didox_create_draft_document', { doc_type: '002', document });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe('https://api-partners.didox.uz/v1/documents/002/create/ru');
    expect(sent().data).toEqual(document);

    ok({ data: {} });
    await call('didox_update_draft_document', { doc_id: DOC, doc_type: '002', lang: 'uz', document });
    expect(sent().url).toBe('https://api-partners.didox.uz/v1/documents/' + DOC + '/update/002/uz');
    expect(sent().data).toEqual(document);

    ok({ data: true });
    await call('didox_delete_draft_document', { doc_id: DOC });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe('https://api-partners.didox.uz/v1/documents/' + DOC + '/delete/draft');
  });

  it('names every tool in the instructions and keeps the texts MDX-safe', () => {
    for (const entry of a.tools) {
      expect(a.instructions).toContain(entry.name);
      expect(plain(entry.description)).not.toMatch(/[{}<]/);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(plain(def.description ?? '')).not.toMatch(/[{}<]/);
    }
    expect(plain(a.instructions)).not.toMatch(/[{}<]/);
    expect(plain(a.description)).not.toMatch(/[{}<]/);
    expect(a.instructions).not.toMatch(/—/);
    expect(a.instructions.length).toBeGreaterThanOrEqual(800);
  });
});

// Opt-in: RUN_DIDOX_LIVE=1. Reads only; nothing is changed.
const live = process.env.RUN_DIDOX_LIVE === '1';
const liveFetch = mockedAxios.__actual;
const BASE = 'https://api-partners.didox.uz';
(live ? describe : describe.skip)('didox: live', () => {
  it('refuses a call without a valid user token', async () => {
    const response = await liveFetch.get(BASE + '/v1/account', {
      headers: { 'Partner-Authorization': 'not-a-partner-token', 'user-key': '00000000-0000-0000-0000-000000000000', Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it('signs in once and reads the account and the document counters', async () => {
    const partner = process.env.DIDOX_PARTNER_TOKEN;
    const tin = process.env.DIDOX_TAX_ID;
    const password = process.env.DIDOX_PASSWORD;
    if (!partner || !tin || !password) throw new Error('Set DIDOX_PARTNER_TOKEN, DIDOX_TAX_ID and DIDOX_PASSWORD for the live check');
    const login = await liveFetch.post(BASE + '/v1/auth/' + tin + '/password/ru', { password }, {
      headers: { 'Partner-Authorization': partner, 'Content-Type': 'application/json', Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(login.status).toBe(200);
    expect(typeof login.data.token).toBe('string');
    const headers = { 'Partner-Authorization': partner, 'user-key': login.data.token, Accept: 'application/json' };
    const account = await liveFetch.get(BASE + '/v1/account', { headers, validateStatus: () => true });
    expect(account.status).toBe(200);
    const counts = await liveFetch.get(BASE + '/v2/documents/statistics/all', { headers, params: { owner: 0 }, validateStatus: () => true });
    expect(counts.status).toBe(200);
  });
});
