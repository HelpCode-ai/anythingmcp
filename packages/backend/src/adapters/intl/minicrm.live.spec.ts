import axios from 'axios';
import * as adapter from './minicrm.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * MiniCRM REST API (R3) adapter (System ID and REST API key).
 *
 * Static checks always run: System ID and key as HTTP Basic credentials, every
 * tool's method and path against MiniCRM's integration manual
 * (https://www.minicrm.io/help/api/, "MiniCRM Integrations Manual"), the custom
 * field filters and bodies merged into the query and the JSON body, the fixed
 * Type of the company and person writes, and which tools install switched off.
 *
 * Without credentials the live check confirms the API refuses the call with
 * 401; with MINICRM_SYSTEM_ID and MINICRM_API_KEY it lists the modules and one
 * page of cards.
 *
 * Live checks run only with RUN_MINICRM_LIVE=1 and never write.
 *
 *   RUN_MINICRM_LIVE=1 [MINICRM_SYSTEM_ID=... MINICRM_API_KEY=...] \
 *     npx jest src/adapters/intl/minicrm.live.spec.ts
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
  MINICRM_SYSTEM_ID: '51546',
  MINICRM_API_KEY: 'AbCdEf0123456789AbCdEf0123456789',
};

// name, method, path, required parameters: as the vendor documents them.
const TOOLS: Array<[string, string, string, string]> = [
  ['minicrm_list_modules', 'GET', '/R3/Category', ''],
  ['minicrm_get_card_fields', 'GET', '/R3/Schema/Project/{category_id}', 'category_id'],
  ['minicrm_get_contact_fields', 'GET', '/R3/Schema/{contact_type}', 'contact_type'],
  ['minicrm_find_cards', 'GET', '/R3/Project', ''],
  ['minicrm_get_card', 'GET', '/R3/Project/{card_id}', 'card_id'],
  ['minicrm_create_card', 'PUT', '/R3/Project', 'category_id,contact_id'],
  ['minicrm_edit_card', 'PUT', '/R3/Project/{card_id}', 'card_id'],
  ['minicrm_trash_card', 'PUT', '/R3/Project/{card_id}', 'card_id'],
  ['minicrm_get_card_status_history', 'GET', '/R3/ProjectHistory/{card_id}', 'card_id'],
  ['minicrm_list_card_emails', 'GET', '/R3/EmailList/{card_id}', 'card_id'],
  ['minicrm_list_card_connections', 'GET', '/R3/ListProjectConnection', 'card_id'],
  ['minicrm_connect_cards', 'PUT', '/R3/CreateProjectConnection', 'from_card_id,to_card_id'],
  ['minicrm_list_card_todos', 'GET', '/R3/ToDoList/{card_id}', 'card_id'],
  ['minicrm_get_todo_details', 'GET', '/R3/ToDo/{todo_id}', 'todo_id'],
  ['minicrm_add_todo', 'PUT', '/R3/ToDo/', 'card_id,comment'],
  ['minicrm_edit_todo', 'PUT', '/R3/ToDo/{todo_id}', 'todo_id'],
  ['minicrm_find_contacts', 'GET', '/R3/Contact', ''],
  ['minicrm_get_contact_details', 'GET', '/R3/Contact/{contact_id}', 'contact_id'],
  ['minicrm_add_company', 'PUT', '/R3/Contact', 'name'],
  ['minicrm_add_person', 'PUT', '/R3/Contact', 'first_name'],
  ['minicrm_edit_contact', 'PUT', '/R3/Contact/{contact_id}', 'contact_id,fields'],
  ['minicrm_list_addresses', 'GET', '/R3/AddressList/{contact_id}', 'contact_id'],
  ['minicrm_get_address', 'GET', '/R3/Address/{address_id}', 'address_id'],
  ['minicrm_add_address', 'PUT', '/R3/Address', 'contact_id,address'],
  ['minicrm_edit_address', 'PUT', '/R3/Address/{address_id}', 'address_id'],
  ['minicrm_list_templates', 'GET', '/R3/TemplateList/{category_id}', 'category_id'],
  ['minicrm_get_template', 'GET', '/R3/Template/{template_id}', 'template_id'],
  ['minicrm_list_issued_invoices', 'GET', '/Invoice/List', ''],
  ['minicrm_get_invoice', 'GET', '/Invoice/{invoice_id}', 'invoice_id'],
  ['minicrm_list_issued_offers', 'GET', '/Offer/List', ''],
  ['minicrm_get_order', 'GET', '/Order/{order_id}', 'order_id'],
];
const SWITCHED_OFF = ['minicrm_trash_card'];
const READ_ONLY = new Set(TOOLS.filter(([, method]) => method === 'GET').map(([name]) => name));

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

describe('minicrm adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('minicrm');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('crm');
    expect(a.icon).toBe('minicrm');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://r3.minicrm.hu/Api');
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.requiredEnvVars).toEqual(['MINICRM_SYSTEM_ID', 'MINICRM_API_KEY']);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.probe.tool).toBe('minicrm_list_modules');
    for (const key of ['401', '400', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    for (const name of a.requiredEnvVars) expect(a.envVarMeta[name]).toBeTruthy();
    expect(a.prerequisites.length).toBeGreaterThan(40);
  });

  it('sends System ID and API key as HTTP Basic credentials', async () => {
    expect(a.connector.authConfig).toEqual({ username: '{{MINICRM_SYSTEM_ID}}', password: '{{MINICRM_API_KEY}}' });
    expect(a.envVarMeta.MINICRM_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    expect(new RegExp(a.envVarMeta.MINICRM_SYSTEM_ID.pattern!).test(ENV.MINICRM_SYSTEM_ID)).toBe(true);
    expect(new RegExp(a.envVarMeta.MINICRM_SYSTEM_ID.pattern!).test(ENV.MINICRM_API_KEY)).toBe(false);
    expect(new RegExp(a.envVarMeta.MINICRM_API_KEY.pattern!).test(ENV.MINICRM_API_KEY)).toBe(true);

    ok({ '1': 'Sales', '3': 'Helpdesk' });
    await call('minicrm_list_modules');
    const req = sent();
    expect(req.url).toBe('https://r3.minicrm.hu/Api/R3/Category');
    expect(req.auth).toEqual({ username: ENV.MINICRM_SYSTEM_ID, password: ENV.MINICRM_API_KEY });
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
    expect(a.tools).toHaveLength(31);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^minicrm_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads read-only and installs the trash tool switched off', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    expect(tool('minicrm_trash_card').endpointMapping.bodyMapping).toEqual({ Deleted: 1 });
    for (const entry of a.tools) {
      expect(entry.endpointMapping.method).not.toBe('DELETE');
      expect(entry.endpointMapping.path).not.toMatch(/PurgePerson|Storno|Paid|Finalize/);
    }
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

  it('searches cards with fixed filters, custom field filters and a page counted from 0', async () => {
    ok({ Count: 0, Results: {} });
    await call('minicrm_find_cards', { category_id: 3, status_group: 'Open', field_filters: { Enum1221: 'Facebook' } });
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/Project');
    expect(sent().params).toEqual({ CategoryId: 3, StatusGroup: 'Open', Page: 0, Enum1221: 'Facebook' });

    ok({ Count: 0, Results: {} });
    await call('minicrm_find_contacts', { email: 'john.doe@example.com', page: 2 });
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/Contact');
    expect(sent().params).toEqual({ Email: 'john.doe@example.com', Page: 2 });

    ok({ Count: 0, Results: {} });
    await call('minicrm_get_card_status_history', { card_id: 160 });
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/ProjectHistory/160');
    expect(sent().params).toEqual({ Type: 'StatusHistory' });
  });

  it('builds the card, contact and to-do bodies as MiniCRM documents them', async () => {
    ok({ Id: 256 });
    await call('minicrm_create_card', { category_id: 20, contact_id: 155, name: 'New deal', status_id: 'Qualified', fields: { AutoSalesV3_Qualification: 'VIP' } });
    expect(String(sent().method).toUpperCase()).toBe('PUT');
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/Project');
    expect(sent().data).toEqual({ AutoSalesV3_Qualification: 'VIP', CategoryId: 20, ContactId: 155, Name: 'New deal', StatusId: 'Qualified' });

    ok({ Id: 256 });
    await call('minicrm_add_company', { name: 'MiniCRM Ltd.' });
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/Contact');
    expect(sent().data).toEqual({ Type: 'Business', Name: 'MiniCRM Ltd.' });

    ok({ Id: 257 });
    await call('minicrm_add_person', { first_name: 'John', last_name: 'Doe', business_id: 256 });
    expect(sent().data).toEqual({ Type: 'Person', FirstName: 'John', LastName: 'Doe', BusinessId: 256 });

    ok({ Id: 37147 });
    await call('minicrm_edit_contact', { contact_id: 37147, fields: { Email: 'support@example.com' } });
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/Contact/37147');
    expect(sent().data).toEqual({ Email: 'support@example.com' });

    ok({ Id: 1111 });
    await call('minicrm_add_todo', { card_id: 1331, comment: 'Call back', deadline: '2026-12-10 10:00:00' });
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/ToDo/');
    expect(sent().data).toEqual({ ProjectId: 1331, Comment: 'Call back', Deadline: '2026-12-10 10:00:00', Status: 'Open' });

    ok({ Id: 1111 });
    await call('minicrm_edit_todo', { todo_id: 1111, status: 'Closed' });
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/ToDo/1111');
    expect(sent().data).toEqual({ Status: 'Closed' });

    ok({ Id: 160 });
    await call('minicrm_trash_card', { card_id: 160 });
    expect(sent().url).toBe('https://r3.minicrm.hu/Api/R3/Project/160');
    expect(sent().data).toEqual({ Deleted: 1 });
  });
});

// Opt-in: RUN_MINICRM_LIVE=1. Reads only; nothing is changed.
const live = process.env.RUN_MINICRM_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('minicrm: live', () => {
  it('refuses a call with a wrong key', async () => {
    const response = await liveFetch.get('https://r3.minicrm.hu/Api/R3/Category', {
      auth: { username: '12345', password: 'not-a-key' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it('lists the modules and one page of cards', async () => {
    const id = process.env.MINICRM_SYSTEM_ID;
    const key = process.env.MINICRM_API_KEY;
    if (!id || !key) throw new Error('Set MINICRM_SYSTEM_ID and MINICRM_API_KEY for the live check');
    const auth = { username: id, password: key };
    const modules = await liveFetch.get('https://r3.minicrm.hu/Api/R3/Category', { auth, validateStatus: () => true });
    expect(modules.status).toBe(200);
    const first = Object.keys(modules.data)[0];
    const cards = await liveFetch.get('https://r3.minicrm.hu/Api/R3/Project', { auth, params: { CategoryId: first }, validateStatus: () => true });
    expect(cards.status).toBe(200);
    expect(typeof cards.data.Count).not.toBe('undefined');
  });
});
