import axios from 'axios';
import * as adapter from './sleekflow.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * SleekFlow Platform API adapter (API key in X-Sleekflow-Api-Key).
 *
 * Static checks always run: the regional base address picked from SleekFlow's
 * documented server list, the key header, every tool's method and path against
 * the Platform API reference (https://apidoc.sleekflow.io/docs/platform-api),
 * the array bodies of the contact upsert and field search, the WhatsApp reply
 * window check marked read-only, the store access tokens removed from the
 * channel list, and the contact delete installed switched off.
 *
 * The live check confirms a wrong key is refused; with SLEEKFLOW_API_KEY (and
 * SLEEKFLOW_API_URL for accounts outside Hong Kong) it reads the staff list and
 * the connected channels.
 *
 * Live checks run only with RUN_SLEEKFLOW_LIVE=1 and never write.
 *
 *   RUN_SLEEKFLOW_LIVE=1 [SLEEKFLOW_API_KEY=... SLEEKFLOW_API_URL=...] npx jest src/adapters/intl/sleekflow.live.spec.ts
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
    bodyTemplate?: string;
    headers?: Record<string, string>;
  };
  responseMapping?: { transform?: { exclude?: string[]; select?: Record<string, string> } };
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
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean; options?: Array<{ value: string; label: string }>; help?: string }>;
  verifyHints: Record<string, unknown>;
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
  walk(m.bodyTemplate ?? '');
  walk(m.headers ?? {});
  return out;
};
const plain = (text: string) => text.replace(/`[^`]*`/g, '');

// Placeholders, not credentials.
const ENV: Record<string, string> = {
  SLEEKFLOW_API_URL: 'https://sleekflow-core-app-weu-production.azurewebsites.net',
  SLEEKFLOW_API_KEY: 'example-platform-api-key-0123456789',
};

// name, method, path, required parameters: as the Platform API reference documents them.
const TOOLS: Array<[string, string, string, string]> = [
  ['sleekflow_get_connected_channels', 'GET', '/api/conversation/channel', ''],
  ['sleekflow_list_cloud_api_templates', 'GET', '/api/cloudapi/template', 'channel_number'],
  ['sleekflow_list_360dialog_templates', 'GET', '/api/360dialog/template', 'channel_number'],
  ['sleekflow_list_inbox_conversations', 'GET', '/api/conversation/all', ''],
  ['sleekflow_get_conversation_details', 'GET', '/api/conversation/{conversation_id}', 'conversation_id'],
  ['sleekflow_list_conversation_messages', 'GET', '/api/conversation/message/{conversation_id}', 'conversation_id'],
  ['sleekflow_search_conversation_messages', 'GET', '/api/conversation/message/search', ''],
  ['sleekflow_get_reply_window_status', 'POST', '/api/whatsapp/reply-window-status', ''],
  ['sleekflow_send_channel_message', 'POST', '/api/message/send/json', 'channel,message_type'],
  ['sleekflow_send_internal_note', 'POST', '/api/message/send/note', 'conversation_id,message_content'],
  ['sleekflow_update_conversation_assignee', 'POST', '/api/conversation/{conversation_id}/assignee', 'conversation_id,staff_id'],
  ['sleekflow_update_conversation_collaborators', 'POST', '/api/conversation/{conversation_id}/collaborators', 'conversation_id,staff_user_ids'],
  ['sleekflow_list_contacts', 'GET', '/api/contact', ''],
  ['sleekflow_get_contact_details', 'GET', '/api/contact/{user_profile_id}', 'user_profile_id'],
  ['sleekflow_search_contacts_by_field', 'POST', '/api/contact/search', 'field_name,values'],
  ['sleekflow_upsert_contact', 'POST', '/api/contact/addOrUpdate', ''],
  ['sleekflow_update_contact', 'POST', '/api/contact/update/{user_profile_id}', 'user_profile_id,first_name,last_name'],
  ['sleekflow_delete_contact', 'DELETE', '/api/contact/{user_profile_id}', 'user_profile_id'],
  ['sleekflow_get_contact_lists', 'GET', '/api/contact/list', ''],
  ['sleekflow_get_contact_list', 'GET', '/api/contact/list/{contact_list_id}', 'contact_list_id'],
  ['sleekflow_create_list', 'POST', '/api/contact/list', 'name'],
  ['sleekflow_add_to_contact_list', 'POST', '/api/contact/list/{contact_list_id}/add', 'contact_list_id,user_profile_ids'],
  ['sleekflow_remove_from_contact_list', 'POST', '/api/contact/list/{contact_list_id}/remove', 'contact_list_id,user_profile_ids'],
  ['sleekflow_get_labels', 'GET', '/api/labels', ''],
  ['sleekflow_add_label', 'POST', '/api/labels', 'name'],
  ['sleekflow_list_staff_members', 'GET', '/api/staffs', ''],
  ['sleekflow_get_teams', 'GET', '/api/teams', ''],
  ['sleekflow_get_staff_conversation_summary', 'GET', '/api/staffs/{staff_user_id}/conversations/summary', 'staff_user_id'],
  ['sleekflow_list_broadcasts', 'GET', '/api/broadcasts', ''],
  ['sleekflow_get_broadcast', 'GET', '/api/broadcasts/{broadcast_id}', 'broadcast_id'],
  ['sleekflow_list_saved_replies', 'GET', '/api/quick-replies', ''],
  ['sleekflow_get_conversation_analytics', 'GET', '/api/analytic', 'start_date,end_date'],
];
const SWITCHED_OFF = ['sleekflow_delete_contact'];
// POST reads: the reply window check and the field search change nothing.
const READ_ONLY = new Set([
  ...TOOLS.filter(([, method]) => method === 'GET').map(([name]) => name),
  'sleekflow_get_reply_window_status',
  'sleekflow_search_contacts_by_field',
]);

const call = (name: string, params: Record<string, unknown> = {}) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  const tokens = { getAccessToken: jest.fn().mockResolvedValue('test-token') } as unknown as OAuth2TokenService;
  const bundle = async () => ({ token: 'unused', expiresAt: Date.now() + 900_000 });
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

describe('sleekflow adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('sleekflow');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('messaging');
    expect(a.icon).toBe('sleekflow');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('{{SLEEKFLOW_API_URL}}');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'X-Sleekflow-Api-Key', apiKey: '{{SLEEKFLOW_API_KEY}}' });
    expect(a.requiredEnvVars).toEqual(['SLEEKFLOW_API_URL', 'SLEEKFLOW_API_KEY']);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.probe.tool).toBe('sleekflow_list_staff_members');
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(a.envVarMeta.SLEEKFLOW_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    for (const name of a.requiredEnvVars) {
      expect(a.envVarMeta[name].help).toBeTruthy();
      expect(new RegExp(a.envVarMeta[name].pattern!).test(ENV[name])).toBe(true);
    }
    expect(a.prerequisites.length).toBeGreaterThan(40);
  });

  it('offers only the regional servers SleekFlow documents, each matching the pattern', () => {
    const region = a.envVarMeta.SLEEKFLOW_API_URL;
    const values = region.options!.map((option) => option.value);
    expect(values).toEqual([
      'https://api.sleekflow.io',
      'https://sleekflow-core-app-eus-production.azurewebsites.net',
      'https://sleekflow-core-app-seas-production.azurewebsites.net',
      'https://sleekflow-core-app-weu-production.azurewebsites.net',
      'https://sleekflow-core-app-uaen-production.azurewebsites.net',
    ]);
    for (const value of values) expect(new RegExp(region.pattern!).test(value)).toBe(true);
    expect(new RegExp(region.pattern!).test('https://evil.example.com')).toBe(false);
    expect(new RegExp(region.pattern!).test('https://api.sleekflow.io/')).toBe(false);
  });

  it('sends the key in X-Sleekflow-Api-Key to the chosen region', async () => {
    ok([]);
    await call('sleekflow_list_staff_members');
    expect(sent().url).toBe('https://sleekflow-core-app-weu-production.azurewebsites.net/api/staffs');
    expect(sent().headers['X-Sleekflow-Api-Key']).toBe(ENV.SLEEKFLOW_API_KEY);
    expect(sent().headers.Authorization).toBeUndefined();
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
    expect(a.tools).toHaveLength(32);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^sleekflow_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads read-only and installs the contact delete switched off', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    // The send tool of a messaging connector stays on.
    expect(tool('sleekflow_send_channel_message').enabled).not.toBe(false);
    for (const entry of a.tools.filter((t) => t.endpointMapping.method === 'DELETE')) expect(entry.enabled).toBe(false);
  });

  it('removes the store access tokens from the channel list', () => {
    expect(tool('sleekflow_get_connected_channels').responseMapping!.transform!.exclude).toEqual([
      'shopifyConfigs[*].accessToken',
      'shoplineConfigs[*].accessToken',
    ]);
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

  it('sends a WhatsApp text with the documented field names', async () => {
    ok({ id: 1 });
    await call('sleekflow_send_channel_message', {
      channel: 'whatsappcloudapi',
      from: '85212345678',
      to: '85298765432',
      message_content: 'Your order has shipped.',
    });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe(ENV.SLEEKFLOW_API_URL + '/api/message/send/json');
    expect(sent().data).toEqual({
      channel: 'whatsappcloudapi',
      messageType: 'text',
      from: '85212345678',
      to: '85298765432',
      messageContent: 'Your order has shipped.',
    });
  });

  it('wraps the contact upsert and the field search in arrays', async () => {
    ok([]);
    await call('sleekflow_upsert_contact', { phone_number: '85298765432', first_name: 'Alex' });
    expect(sent().url).toBe(ENV.SLEEKFLOW_API_URL + '/api/contact/addOrUpdate');
    expect(sent().data).toEqual([{ phoneNumber: '85298765432', firstName: 'Alex' }]);

    ok([]);
    await call('sleekflow_search_contacts_by_field', { field_name: 'Email', values: ['alex@example.com'] });
    expect(sent().url).toBe(ENV.SLEEKFLOW_API_URL + '/api/contact/search');
    expect(Array.isArray(sent().data)).toBe(true);
    expect(sent().data[0]).toMatchObject({ fieldName: 'Email', values: ['alex@example.com'] });
  });

  it('asks the reply window status for a list of conversations', async () => {
    ok([]);
    await call('sleekflow_get_reply_window_status', { conversation_ids: ['c1', 'c2'] });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().data).toEqual({ conversationIds: ['c1', 'c2'] });
  });
});

// Opt-in: RUN_SLEEKFLOW_LIVE=1. Reads only; nothing is changed.
const live = process.env.RUN_SLEEKFLOW_LIVE === '1';
const liveFetch = mockedAxios.__actual;
const BASE = process.env.SLEEKFLOW_API_URL || 'https://api.sleekflow.io';
(live ? describe : describe.skip)('sleekflow: live', () => {
  it('refuses a wrong key', async () => {
    const response = await liveFetch.get(BASE + '/api/staffs', {
      headers: { 'X-Sleekflow-Api-Key': 'not-a-real-key-0000000000', Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect([401, 403]).toContain(response.status);
  });

  it('reads the staff list and the connected channels with a real key', async () => {
    const key = process.env.SLEEKFLOW_API_KEY;
    if (!key) throw new Error('Set SLEEKFLOW_API_KEY (and SLEEKFLOW_API_URL outside Hong Kong) for the live check');
    const headers = { 'X-Sleekflow-Api-Key': key, Accept: 'application/json' };
    const staff = await liveFetch.get(BASE + '/api/staffs', { headers, validateStatus: () => true });
    expect(staff.status).toBe(200);
    const channels = await liveFetch.get(BASE + '/api/conversation/channel', { headers, validateStatus: () => true });
    expect(channels.status).toBe(200);
  });
});
