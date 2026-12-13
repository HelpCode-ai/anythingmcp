import axios from 'axios';
import * as adapter from './tecart.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { applyResponseTransform } from '../../connectors/response-transform.util';

/**
 * TecArt CRM REST API v2 adapter, HTTP basic authentication with a TecArt
 * user, base URL built from the instance address.
 *
 * Static checks always run: the base URL and basic auth, every tool's method
 * and path against TecArt's published Swagger documents for version 5.4.295
 * (https://crm.tecart-system.de/anon/index.php?op=api), the query names, the
 * `data` wrapper of write bodies, that no delete is exposed, and that stored
 * contact passwords and raw mail sources are cut from the answers.
 *
 * Live checks run only with RUN_TECART_LIVE=1 and never write. Without
 * credentials they confirm an instance refuses an anonymous call; with
 * TECART_URL, TECART_USERNAME and TECART_PASSWORD they read one company and
 * the user list.
 *
 *   RUN_TECART_LIVE=1 TECART_URL=https://crm.example.de [TECART_USERNAME=... TECART_PASSWORD=...] \
 *     npx jest src/adapters/de/tecart.live.spec.ts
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
  responseMapping?: Record<string, unknown>;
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
  probe: { tool: string; params?: Record<string, unknown> };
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
    if (typeof v === 'string' && /^\$\w+$/.test(v)) out.add(v.slice(1));
    else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  return out;
};
const plain = (text: string) => text.replace(/`[^`]*`/g, '');

// Placeholders, not credentials.
const ENV: Record<string, string> = {
  TECART_URL: 'https://crm.example.de',
  TECART_USERNAME: 'api.user',
  TECART_PASSWORD: 'placeholder-password',
};
const BASE = 'https://crm.example.de/rest_v2/index.php/5.4.295';

// name, method, path, required parameters: as TecArt documents them for 5.4.295.
const TOOLS: Array<[string, string, string, string]> = [
  ['tecart_list_companies', 'GET', '/contacts/', ''],
  ['tecart_get_company', 'GET', '/contact/{contact_id}/', 'contact_id'],
  ['tecart_find_by_phone', 'GET', '/contacts/by_phone_number/', 'phone_number'],
  ['tecart_list_company_activities', 'GET', '/contact/{contact_id}/activities/', 'contact_id'],
  ['tecart_list_company_relations', 'GET', '/contact/{contact_id}/relations/', 'contact_id'],
  ['tecart_create_company', 'POST', '/contact/', 'company'],
  ['tecart_update_company', 'PUT', '/contact/{contact_id}/', 'contact_id'],
  ['tecart_list_persons', 'GET', '/persons/', ''],
  ['tecart_get_person', 'GET', '/person/{person_id}/', 'person_id'],
  ['tecart_create_person', 'POST', '/person/', 'last_name'],
  ['tecart_update_person', 'PUT', '/person/{person_id}/', 'person_id'],
  ['tecart_list_appointments', 'GET', '/appointments/', ''],
  ['tecart_get_appointment', 'GET', '/appointment/{appointment_id}/', 'appointment_id'],
  ['tecart_create_appointment', 'POST', '/appointment/', 'subject,start,stop'],
  ['tecart_update_appointment', 'PUT', '/appointment/{appointment_id}/', 'appointment_id,subject,start,stop'],
  ['tecart_list_tasks', 'GET', '/tasks/', ''],
  ['tecart_get_task', 'GET', '/task/{task_id}/', 'task_id'],
  ['tecart_create_task', 'POST', '/task/', 'subject,user_id'],
  ['tecart_update_task', 'PUT', '/task/{task_id}/', 'task_id,subject,user_id'],
  ['tecart_add_task_comment', 'POST', '/task/{task_id}/usercomment/', 'task_id,comment'],
  ['tecart_list_notes', 'GET', '/notes/', ''],
  ['tecart_get_note', 'GET', '/note/{note_id}/', 'note_id'],
  ['tecart_create_note', 'POST', '/note/', 'subject'],
  ['tecart_get_mail_folder', 'GET', '/email_tree/folder_user/', ''],
  ['tecart_list_mail_folders', 'GET', '/email_tree/{folder_id}/', 'folder_id'],
  ['tecart_list_emails', 'GET', '/emails/', 'tree_id'],
  ['tecart_get_email', 'GET', '/email/{email_id}/', 'email_id'],
  ['tecart_list_documents', 'GET', '/documents/', ''],
  ['tecart_get_document_info', 'GET', '/document/', 'path'],
  ['tecart_list_document_folder', 'GET', '/document/tree/', 'path,module'],
  ['tecart_list_users', 'GET', '/users/', ''],
];
const READ_ONLY = new Set(TOOLS.filter(([, method]) => method === 'GET').map(([name]) => name));

const call = (name: string, params: Record<string, unknown> = {}) => {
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
      errorWhen: a.connector.config?.errorWhen,
      largeIntegers: a.connector.config?.largeIntegers,
    } as never,
    endpointMapping as never,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (data: unknown = { status_code: 200, status_message: 'OK', data: [] }, status = 200) =>
  mockedAxios.mockResolvedValueOnce({ status, data, headers: {} });

describe('tecart adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('tecart');
    expect(a.region).toBe('de');
    expect(a.category).toBe('crm');
    expect(a.icon).toBe('tecart');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('{{TECART_URL}}/rest_v2/index.php/5.4.295');
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig).toEqual({ username: '{{TECART_USERNAME}}', password: '{{TECART_PASSWORD}}' });
    expect(a.requiredEnvVars).toEqual(['TECART_URL', 'TECART_USERNAME', 'TECART_PASSWORD']);
    expect(a.envVarMeta.TECART_PASSWORD).toMatchObject({ kind: 'credential', secret: true });
    expect(a.envVarMeta.TECART_URL.kind).toBe('address');
    const url = new RegExp(a.envVarMeta.TECART_URL.pattern!);
    for (const good of ['https://crm.example.de', 'https://example.de/tecart']) expect(url.test(good)).toBe(true);
    for (const bad of ['http://crm.example.de', 'https://crm.example.de/', 'crm.example.de']) expect(url.test(bad)).toBe(false);
    expect(a.probe.tool).toBe('tecart_list_companies');
    expect(a.tools.map((t) => t.name)).toContain(a.probe.tool);
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('builds the instance URL and signs in with basic auth', async () => {
    ok();
    await call('tecart_list_users');
    expect(sent().url).toBe(BASE + '/users/');
    expect(sent().auth).toEqual({ username: 'api.user', password: 'placeholder-password' });
    expect(sent().params).toEqual({ only_active: true, include_hidden: false, count: 200, offset: 0 });
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^tecart_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads read-only and exposes no delete', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
      expect(entry.endpointMapping.method).not.toBe('DELETE');
      expect(entry.enabled).not.toBe(false);
    }
    // No mail sending, moving or document upload.
    for (const entry of a.tools) expect(entry.endpointMapping.path).not.toMatch(/send|move|copy|upload|spam|trash/);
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
  });

  it('sends TQL, paging and the field filter on lists', async () => {
    ok();
    await call('tecart_list_companies', { tql_condition: 'company LIKE %GmbH%', fields: 'id,company' });
    expect(sent().url).toBe(BASE + '/contacts/');
    expect(sent().params).toEqual({ tql_condition: 'company LIKE %GmbH%', count: 50, offset: 0, response_field_filter: 'id,company' });

    ok();
    await call('tecart_list_appointments', { last_change: 1767225600, include_series: true });
    expect(sent().url).toBe(BASE + '/appointments/');
    expect(sent().params).toEqual({ last_change: 1767225600, return_series_elements: true, count: 50, offset: 0 });

    ok();
    await call('tecart_list_emails', { tree_id: 12 });
    expect(sent().url).toBe(BASE + '/emails/');
    expect(sent().params).toEqual({ tree_id: 12, count: 25, offset: 0 });

    ok({ status_code: 200, data: {} });
    await call('tecart_get_email', { email_id: 4711 });
    expect(sent().url).toBe(BASE + '/email/4711/');
    expect(sent().params).toEqual({ only_attachment_metadata: true });

    ok();
    await call('tecart_get_mail_folder');
    expect(sent().url).toBe(BASE + '/email_tree/folder_user/');
    expect(sent().params).toEqual({ email_foldertype: 1 });

    ok();
    await call('tecart_list_document_folder', { path: '/Vertrieb' });
    expect(sent().url).toBe(BASE + '/document/tree/');
    expect(sent().params).toEqual({ module: 'common', path: '/Vertrieb' });
  });

  it('wraps write bodies in data, as TecArt expects', async () => {
    ok({ status_code: 201, data: 99 }, 201);
    await call('tecart_create_company', { company: 'Muster GmbH', city: 'Erfurt', category: ['Kunde'] });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe(BASE + '/contact/');
    expect(sent().data).toEqual({ data: { company: 'Muster GmbH', city: 'Erfurt', category: ['Kunde'] } });

    ok({ status_code: 201, data: 5 }, 201);
    await call('tecart_create_appointment', { subject: 'Kickoff', start: 1767258000, stop: 1767261600, user_id: [1, 5], contacts: ['35:1'] });
    expect(sent().url).toBe(BASE + '/appointment/');
    expect(sent().data).toEqual({ data: { subject: 'Kickoff', start: 1767258000, stop: 1767261600, user_id: [1, 5], contacts: ['35:1'] } });

    ok({ status_code: 200 });
    await call('tecart_update_task', { task_id: 7, subject: 'Angebot senden', user_id: [1], status: 3, done: 100 });
    expect(String(sent().method).toUpperCase()).toBe('PUT');
    expect(sent().url).toBe(BASE + '/task/7/');
    expect(sent().data).toEqual({ data: { subject: 'Angebot senden', user_id: [1], status: 3, done: 100 } });

    ok({ status_code: 201 }, 201);
    await call('tecart_add_task_comment', { task_id: 7, comment: 'Angebot ist raus.' });
    expect(sent().url).toBe(BASE + '/task/7/usercomment/');
    expect(sent().data).toEqual({ data: { comment: 'Angebot ist raus.' } });
  });

  it('cuts stored passwords and raw mail sources from the answers', () => {
    const list = applyResponseTransform(
      { status_code: 200, data: [{ id: 1, company: 'Muster GmbH', password: 'x', password_secure: 'y' }] },
      tool('tecart_list_companies').responseMapping,
    );
    expect(list.value).toEqual({ status_code: 200, data: [{ id: 1, company: 'Muster GmbH' }] });

    const one = applyResponseTransform(
      { status_code: 200, data: { id: 1, company: 'Muster GmbH', password: 'x', password_secure: 'y' } },
      tool('tecart_get_company').responseMapping,
    );
    expect(one.value).toEqual({ status_code: 200, data: { id: 1, company: 'Muster GmbH' } });

    const mails = applyResponseTransform(
      { data: [{ id: 3, subject: 'Hallo', source: 'raw', html: 'PGI+', text: 'SGFsbG8=', attachments: [{ content: 'abc' }] }] },
      tool('tecart_list_emails').responseMapping,
    );
    expect(mails.value).toEqual({ data: [{ id: 3, subject: 'Hallo' }] });

    const mail = applyResponseTransform({ data: { id: 3, text: 'SGFsbG8=', source: 'raw' } }, tool('tecart_get_email').responseMapping);
    expect(mail.value).toEqual({ data: { id: 3, text: 'SGFsbG8=' } });
  });
});

// Opt-in: RUN_TECART_LIVE=1 with TECART_URL. Reads only; nothing is created or changed.
const live = process.env.RUN_TECART_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('tecart: live', () => {
  const base = () => {
    const url = process.env.TECART_URL;
    if (!url) throw new Error('Set TECART_URL for the live check');
    return url.replace(/\/+$/, '') + '/rest_v2/index.php/5.4.295';
  };

  it('refuses an anonymous call', async () => {
    const response = await liveFetch.get(base() + '/users/', { params: { count: 1 }, validateStatus: () => true });
    expect([401, 403]).toContain(response.status);
  });

  it('reads one company and the users with valid credentials', async () => {
    const username = process.env.TECART_USERNAME;
    const password = process.env.TECART_PASSWORD;
    if (!username || !password) throw new Error('Set TECART_USERNAME and TECART_PASSWORD for the live check');
    const auth = { username, password };
    const companies = await liveFetch.get(base() + '/contacts/', { auth, params: { count: 1, response_field_filter: 'id' }, validateStatus: () => true });
    expect(companies.status).toBe(200);
    expect(Array.isArray(companies.data.data)).toBe(true);
    const users = await liveFetch.get(base() + '/users/', { auth, params: { count: 5 }, validateStatus: () => true });
    expect(users.status).toBe(200);
    expect(Array.isArray(users.data.data)).toBe(true);
  });
});
