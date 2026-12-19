import axios from 'axios';
import * as adapter from './vtiger.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * vtiger CRM adapter (vtiger Cloud REST API, /restapi/v1/vtiger/default).
 *
 * Static checks always run: HTTP Basic authentication with the user name and
 * the access key from My Preferences, the `success: false` error envelope,
 * every tool's method and path as the REST API manual lists them, the
 * switched-off set (delete, full update, unlink), the VTQL guards (a query
 * must be a SELECT ending in a semicolon, search text carries no quotes) and
 * the form bodies of create and comment.
 * https://help.vtiger.com/article/147111249-Rest-API-Manual
 *
 * Live checks run only with RUN_VTIGER_LIVE=1 and need VTIGER_URL,
 * VTIGER_USERNAME and VTIGER_ACCESS_KEY of any user. They read the user and
 * the module list. Reads only.
 *
 *   RUN_VTIGER_LIVE=1 VTIGER_URL=https://yourcompany.od2.vtiger.com VTIGER_USERNAME=... VTIGER_ACCESS_KEY=... \
 *     npx jest src/adapters/intl/vtiger.live.spec.ts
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
  parameters: { properties?: Record<string, { description?: string; default?: unknown; pattern?: string }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    bodyEncoding?: string;
    headers?: Record<string, string>;
  };
  responseMapping?: Record<string, unknown>;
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
    healthcheckPath: string;
    config?: Record<string, unknown>;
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
  VTIGER_URL: 'https://acme.od2.vtiger.com',
  VTIGER_USERNAME: 'anna@example.org',
  VTIGER_ACCESS_KEY: 'Ab12Cd34Ef56Gh78',
};
const BASE = 'https://acme.od2.vtiger.com/restapi/v1/vtiger/default';

const engine = () =>
  new RestEngine({} as OAuth2TokenService, {} as LoginTokenService);
const call = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  return engine().execute(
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
const ok = () => mockedAxios.mockResolvedValueOnce({ status: 200, data: { success: true, result: {} }, headers: {} });
const form = (req: { data: unknown }) => new URLSearchParams(String(req.data));

// Method and path of every tool, as in the vtiger REST API manual.
const ROUTES: Record<string, [string, string]> = {
  vtiger_get_me: ['GET', '/me'],
  vtiger_list_modules: ['GET', '/listtypes'],
  vtiger_describe_module: ['GET', '/describe'],
  vtiger_query: ['GET', '/query'],
  vtiger_list_records: ['GET', '/query'],
  vtiger_search_records: ['GET', '/query'],
  vtiger_retrieve_record: ['GET', '/retrieve'],
  vtiger_create_record: ['POST', '/create'],
  vtiger_revise_record: ['POST', '/revise'],
  vtiger_update_record: ['POST', '/update'],
  vtiger_delete_record: ['POST', '/delete'],
  vtiger_list_related_modules: ['GET', '/relatedtypes'],
  vtiger_retrieve_related: ['GET', '/retrieve_related'],
  vtiger_query_related: ['GET', '/query_related'],
  vtiger_add_related: ['POST', '/add_related'],
  vtiger_delete_related: ['POST', '/delete_related'],
  vtiger_sync_changes: ['GET', '/sync'],
  vtiger_lookup: ['GET', '/lookup'],
  vtiger_convert_lead: ['POST', '/convertlead'],
  vtiger_add_comment: ['POST', '/create'],
  vtiger_get_tags: ['GET', '/tags_retrieve'],
  vtiger_add_tags: ['POST', '/tags_add'],
  vtiger_get_account_hierarchy: ['GET', '/get_account_hierarchy'],
  vtiger_get_picklist_dependency: ['GET', '/picklist_dependency'],
  vtiger_retrieve_file: ['GET', '/files_retrieve'],
  vtiger_reopen_record: ['POST', '/reopen'],
};

const SWITCHED_OFF = ['vtiger_delete_record', 'vtiger_delete_related', 'vtiger_update_record'];

describe('vtiger adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('signs in with HTTP Basic: user name and access key', () => {
    expect(a.slug).toBe('vtiger');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('crm');
    expect(a.icon).toBe('vtiger');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('{{VTIGER_URL}}/restapi/v1/vtiger/default');
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig).toEqual({ username: '{{VTIGER_USERNAME}}', password: '{{VTIGER_ACCESS_KEY}}' });
    expect(a.connector.healthcheckPath).toBe('/me');
    expect(a.requiredEnvVars).toEqual(['VTIGER_URL', 'VTIGER_USERNAME', 'VTIGER_ACCESS_KEY']);
    expect(a.envVarMeta.VTIGER_ACCESS_KEY).toMatchObject({ kind: 'credential', secret: true });
    for (const name of a.requiredEnvVars) expect(new RegExp(a.envVarMeta[name].pattern!).test(ENV[name])).toBe(true);
    const url = new RegExp(a.envVarMeta.VTIGER_URL.pattern!);
    for (const good of ['https://acme.od2.vtiger.com', 'https://crm-test.od1.vtiger.com']) expect(url.test(good)).toBe(true);
    for (const bad of ['acme.od2.vtiger.com', 'https://acme.od2.vtiger.com/', 'https://acme.od2.vtiger.com/restapi/v1/vtiger/default']) {
      expect(url.test(bad)).toBe(false);
    }
  });

  it('turns a success: false body into an error', () => {
    const rules = (a.connector.config as { errorWhen: Array<Record<string, unknown>> }).errorWhen;
    expect(rules).toHaveLength(2);
    for (const rule of rules) expect(rule).toMatchObject({ path: 'success', equals: false, messagePath: 'error.message' });
    expect(rules[0].status).toBe(401);
    expect(new RegExp(String(rules[0].messageMatches)).test('Invalid authentication information')).toBe(true);
    expect(rules[1].status).toBe(400);
  });

  it('probes the signed-in user and explains 401, 403, 404 and rate limits', () => {
    expect(a.probe).toEqual({ tool: 'vtiger_get_me', params: {} });
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('maps every tool to its documented method and path', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const entry of a.tools) {
      expect([entry.endpointMapping.method, entry.endpointMapping.path]).toEqual(ROUTES[entry.name]);
      if (entry.endpointMapping.method === 'POST') expect(entry.endpointMapping.bodyEncoding).toBe('form-urlencoded');
    }
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^vtiger_[a-z0-9_]+$/);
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

  it('installs delete, full update and unlink switched off and marks GETs read-only', () => {
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    for (const entry of a.tools) {
      expect(annotationsOf(entry).readOnlyHint).toBe(entry.endpointMapping.method === 'GET');
    }
  });

  it('accepts only SELECT statements ending in a semicolon and quote-free search text', () => {
    const query = new RegExp(tool('vtiger_query').parameters.properties!.query.pattern!);
    expect(query.test('SELECT * FROM Contacts LIMIT 0, 10;')).toBe(true);
    expect(query.test("select count(*) from Leads where leadstatus = 'Hot';")).toBe(true);
    expect(query.test('SELECT * FROM Contacts')).toBe(false);
    expect(query.test('DELETE FROM Contacts;')).toBe(false);
    const text = new RegExp(tool('vtiger_search_records').parameters.properties!.text.pattern!);
    expect(text.test('Müller GmbH')).toBe(true);
    for (const bad of ["O'Brien", 'a"b', 'a;b', 'a\\b']) expect(text.test(bad)).toBe(false);
    const id = new RegExp(tool('vtiger_retrieve_record').parameters.properties!.id.pattern!);
    expect(id.test('4x2063')).toBe(true);
    expect(id.test('2063')).toBe(false);
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/\u2014/);
  });

  it('sends Basic credentials and builds the VTQL of list and search', async () => {
    ok();
    await call('vtiger_list_records', { module: 'Contacts' });
    let req = sent();
    expect(req.url).toBe(`${BASE}/query`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(req.auth).toEqual({ username: 'anna@example.org', password: 'Ab12Cd34Ef56Gh78' });
    expect(req.params).toEqual({ query: 'SELECT * FROM Contacts ORDER BY modifiedtime DESC LIMIT 0, 50;' });

    ok();
    await call('vtiger_search_records', { module: 'Accounts', field: 'accountname', text: 'Müller' });
    req = sent();
    expect(req.params).toEqual({ query: "SELECT * FROM Accounts WHERE accountname LIKE '%Müller%' LIMIT 25;" });

    ok();
    await call('vtiger_list_modules', {});
    expect(sent().url).toBe(`${BASE}/listtypes`);
    expect(sent().params).toEqual({ fieldTypeList: 'null' });
  });

  it('creates records and comments as form fields with element as JSON text', async () => {
    ok();
    await call('vtiger_create_record', { module: 'Contacts', element: { lastname: 'Muster', assigned_user_id: '19x1' } });
    let req = sent();
    expect(String(req.method).toUpperCase()).toBe('POST');
    expect(req.url).toBe(`${BASE}/create`);
    let body = form(req);
    expect(body.get('elementType')).toBe('Contacts');
    expect(JSON.parse(body.get('element')!)).toEqual({ lastname: 'Muster', assigned_user_id: '19x1' });

    ok();
    await call('vtiger_add_comment', { record_id: '9x311', text: 'Called back', assigned_user_id: '19x1' });
    req = sent();
    expect(req.url).toBe(`${BASE}/create`);
    body = form(req);
    expect(body.get('elementType')).toBe('ModComments');
    expect(JSON.parse(body.get('element')!)).toEqual({ commentcontent: 'Called back', related_to: '9x311', assigned_user_id: '19x1' });
  });
});

// Opt-in: RUN_VTIGER_LIVE=1 with VTIGER_URL, VTIGER_USERNAME and
// VTIGER_ACCESS_KEY. Nothing is written.
const live = process.env.RUN_VTIGER_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('vtiger: live', () => {
  it('reads the signed-in user and the module list', async () => {
    const base = process.env.VTIGER_URL;
    const username = process.env.VTIGER_USERNAME;
    const password = process.env.VTIGER_ACCESS_KEY;
    if (!base || !username || !password) throw new Error('Set VTIGER_URL, VTIGER_USERNAME and VTIGER_ACCESS_KEY for the live reads');
    const auth = { username, password };
    const me = await liveFetch.get(`${base}/restapi/v1/vtiger/default/me`, { auth, validateStatus: () => true });
    expect(me.status).toBe(200);
    expect(me.data.success).toBe(true);
    expect(String(me.data.result.id)).toMatch(/^[0-9]+x[0-9]+$/);
    const types = await liveFetch.get(`${base}/restapi/v1/vtiger/default/listtypes`, {
      auth,
      params: { fieldTypeList: 'null' },
      validateStatus: () => true,
    });
    expect(types.status).toBe(200);
    expect(types.data.success).toBe(true);
    expect(JSON.stringify(types.data.result)).toContain('Contacts');
  });
});
