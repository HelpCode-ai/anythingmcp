import axios from 'axios';
import * as adapter from './respond-io.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * respond.io Developer API v2 adapter (workspace access token as Bearer).
 *
 * Static checks always run: the Bearer token on https://api.respond.io/v2,
 * every tool's method and path against the Developer API reference
 * (https://developers.respond.io), the contact identifier format, the contact
 * list body with its filter, the tag list sent as a bare JSON array, the
 * unassign sent as assignee null, the message bodies, and the contact delete,
 * contact merge and tag delete installed switched off.
 *
 * The live check confirms a wrong token is refused; with RESPOND_IO_API_TOKEN
 * it reads the channel and user lists.
 *
 * Live checks run only with RUN_RESPOND_IO_LIVE=1 and never write.
 *
 *   RUN_RESPOND_IO_LIVE=1 [RESPOND_IO_API_TOKEN=...] npx jest src/adapters/intl/respond-io.live.spec.ts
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
    bodyTemplate?: string;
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
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean; help?: string }>;
  verifyHints: Record<string, unknown>;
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
  RESPOND_IO_API_TOKEN: 'example-access-token-0123456789abcdef',
};
const BASE = 'https://api.respond.io/v2';

// name, method, path, required parameters: as the Developer API reference documents them.
const TOOLS: Array<[string, string, string, string]> = [
  ['respond_io_list_contacts', 'POST', '/contact/list', ''],
  ['respond_io_get_contact', 'GET', '/contact/{identifier}', 'identifier'],
  ['respond_io_create_contact', 'POST', '/contact/{identifier}', 'identifier,first_name'],
  ['respond_io_update_contact', 'PUT', '/contact/{identifier}', 'identifier'],
  ['respond_io_upsert_contact', 'POST', '/contact/create_or_update/{identifier}', 'identifier,first_name'],
  ['respond_io_delete_contact', 'DELETE', '/contact/{identifier}', 'identifier'],
  ['respond_io_merge_contacts', 'POST', '/contact/merge', 'contact_ids'],
  ['respond_io_add_contact_tags', 'POST', '/contact/{identifier}/tag', 'identifier,tags'],
  ['respond_io_remove_contact_tags', 'DELETE', '/contact/{identifier}/tag', 'identifier,tags'],
  ['respond_io_list_contact_channels', 'GET', '/contact/{identifier}/channels', 'identifier'],
  ['respond_io_update_contact_lifecycle', 'POST', '/contact/{identifier}/lifecycle/update', 'identifier,name'],
  ['respond_io_assign_conversation', 'POST', '/contact/{identifier}/conversation/assignee', 'identifier,assignee'],
  ['respond_io_unassign_conversation', 'POST', '/contact/{identifier}/conversation/assignee', 'identifier'],
  ['respond_io_set_conversation_status', 'POST', '/contact/{identifier}/conversation/status', 'identifier,status'],
  ['respond_io_add_comment', 'POST', '/contact/{identifier}/comment', 'identifier,text'],
  ['respond_io_send_message', 'POST', '/contact/{identifier}/message', 'identifier,text'],
  ['respond_io_send_attachment', 'POST', '/contact/{identifier}/message', 'identifier,attachment_type,url'],
  ['respond_io_send_whatsapp_template', 'POST', '/contact/{identifier}/message', 'identifier,channel_id,name,language_code'],
  ['respond_io_send_email', 'POST', '/contact/{identifier}/message', 'identifier,channel_id,text'],
  ['respond_io_get_message', 'GET', '/contact/{identifier}/message/{message_id}', 'identifier,message_id'],
  ['respond_io_list_messages', 'GET', '/contact/{identifier}/message/list', 'identifier'],
  ['respond_io_list_users', 'GET', '/space/user', ''],
  ['respond_io_get_user', 'GET', '/space/user/{user_id}', 'user_id'],
  ['respond_io_list_channels', 'GET', '/space/channel', ''],
  ['respond_io_list_message_templates', 'GET', '/space/channel/{channel_id}/template', 'channel_id'],
  ['respond_io_list_custom_fields', 'GET', '/space/custom_field', ''],
  ['respond_io_get_custom_field', 'GET', '/space/custom_field/{field_id}', 'field_id'],
  ['respond_io_create_custom_field', 'POST', '/space/custom_field', 'name,data_type'],
  ['respond_io_list_closing_notes', 'GET', '/space/closing_notes', ''],
  ['respond_io_create_tag', 'POST', '/space/tag', 'name'],
  ['respond_io_update_tag', 'PUT', '/space/tag', 'current_name'],
  ['respond_io_delete_tag', 'DELETE', '/space/tag', 'name'],
];
const SWITCHED_OFF = ['respond_io_delete_contact', 'respond_io_delete_tag', 'respond_io_merge_contacts'];
// The contact list is a POST with a filter body that changes nothing.
const READ_ONLY = new Set([...TOOLS.filter(([, method]) => method === 'GET').map(([name]) => name), 'respond_io_list_contacts']);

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
// The contact identifier keeps its id:, email: or phone: prefix; the colon may be percent-encoded.
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const contactUrl = (rest: string) => new RegExp('^' + escapeRegExp(BASE) + '/contact/id(:|%3A)123' + rest + '$');

describe('respond-io adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('respond-io');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('messaging');
    expect(a.icon).toBe('respond-io');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{RESPOND_IO_API_TOKEN}}' });
    expect(a.requiredEnvVars).toEqual(['RESPOND_IO_API_TOKEN']);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.probe.tool).toBe('respond_io_list_channels');
    for (const key of ['401', '403', '404', '429']) expect(a.verifyHints[key]).toBeTruthy();
    expect(a.envVarMeta.RESPOND_IO_API_TOKEN).toMatchObject({ kind: 'credential', secret: true });
    const pattern = new RegExp(a.envVarMeta.RESPOND_IO_API_TOKEN.pattern!);
    expect(pattern.test(ENV.RESPOND_IO_API_TOKEN)).toBe(true);
    expect(pattern.test('Bearer ' + ENV.RESPOND_IO_API_TOKEN)).toBe(false);
    expect(a.prerequisites.length).toBeGreaterThan(40);
  });

  it('sends the token as a Bearer header', async () => {
    ok({ items: [] });
    await call('respond_io_list_channels', { limit: 1 });
    expect(sent().url).toBe(BASE + '/space/channel');
    expect(sent().headers.Authorization).toBe('Bearer ' + ENV.RESPOND_IO_API_TOKEN);
    expect(sent().params).toMatchObject({ limit: 1 });
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
    expect(a.tools).toHaveLength(32);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^respond_io_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('accepts only prefixed contact identifiers', () => {
    for (const entry of a.tools.filter((t) => t.endpointMapping.path.includes('{identifier}'))) {
      const pattern = new RegExp(entry.parameters.properties!.identifier.pattern!);
      // A new contact has no id yet: create takes only e-mail or phone.
      expect(pattern.test('id:123')).toBe(entry.name !== 'respond_io_create_contact');
      expect(pattern.test('email:jane@example.com')).toBe(true);
      expect(pattern.test('phone:+60121233112')).toBe(true);
      expect(pattern.test('123')).toBe(false);
    }
  });

  it('marks reads read-only and installs deletes and the merge switched off', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    // The send tools of a messaging connector stay on.
    for (const name of ['respond_io_send_message', 'respond_io_send_attachment', 'respond_io_send_whatsapp_template', 'respond_io_send_email']) {
      expect(tool(name).enabled).not.toBe(false);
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

  it('lists contacts with a search body and an empty filter by default', async () => {
    ok({ items: [] });
    await call('respond_io_list_contacts', { search: 'jane', limit: 10 });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe(BASE + '/contact/list');
    expect(sent().params).toMatchObject({ limit: 10 });
    expect(sent().data).toMatchObject({ search: 'jane', filter: { $and: [] } });
  });

  it('sends the tags as a bare array and unassigns with assignee null', async () => {
    ok({ contactId: 123 });
    await call('respond_io_add_contact_tags', { identifier: 'id:123', tags: ['vip', 'lead'] });
    expect(sent().url).toMatch(contactUrl('/tag'));
    const body = typeof sent().data === 'string' ? JSON.parse(sent().data) : sent().data;
    expect(body).toEqual(['vip', 'lead']);

    ok({ contactId: 123 });
    await call('respond_io_unassign_conversation', { identifier: 'id:123' });
    expect(sent().url).toMatch(contactUrl('/conversation/assignee'));
    expect(sent().data).toEqual({ assignee: null });
  });

  it('sends a text message and a WhatsApp template in the documented shape', async () => {
    ok({ messageId: 1 });
    await call('respond_io_send_message', { identifier: 'id:123', text: 'Hello', channel_id: 42 });
    expect(sent().url).toMatch(contactUrl('/message'));
    expect(sent().data).toEqual({ channelId: 42, message: { type: 'text', text: 'Hello' } });

    ok({ messageId: 2 });
    await call('respond_io_send_whatsapp_template', { identifier: 'id:123', channel_id: 42, name: 'order_update', language_code: 'en' });
    expect(sent().data).toEqual({
      channelId: 42,
      message: { type: 'whatsapp_template', template: { name: 'order_update', languageCode: 'en' } },
    });
  });
});

// Opt-in: RUN_RESPOND_IO_LIVE=1. Reads only; nothing is changed.
const live = process.env.RUN_RESPOND_IO_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('respond-io: live', () => {
  it('refuses a wrong token', async () => {
    const response = await liveFetch.get(BASE + '/space/channel', {
      headers: { Authorization: 'Bearer not-a-real-token-0000000000', Accept: 'application/json' },
      params: { limit: 1 },
      validateStatus: () => true,
    });
    expect([401, 403]).toContain(response.status);
  });

  it('reads the channels and users with a real token', async () => {
    const token = process.env.RESPOND_IO_API_TOKEN;
    if (!token) throw new Error('Set RESPOND_IO_API_TOKEN for the live check');
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
    const channels = await liveFetch.get(BASE + '/space/channel', { headers, params: { limit: 1 }, validateStatus: () => true });
    expect(channels.status).toBe(200);
    const users = await liveFetch.get(BASE + '/space/user', { headers, params: { limit: 1 }, validateStatus: () => true });
    expect(users.status).toBe(200);
  });
});
