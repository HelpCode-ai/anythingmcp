import axios from 'axios';
import * as adapter from './placetel.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * Placetel REST API v2 adapter (API key as Bearer token).
 *
 * Static checks always run: the key as a Bearer token, every tool's method and
 * path against Placetel's published specification
 * (https://api.placetel.de/v2/swagger_doc.json), the filter[...] query names,
 * the contact and profile bodies, the SIP passwords removed from the answers,
 * and which tools install switched off: starting a call, sending an SMS and
 * sending a fax are all charged.
 *
 * Without a key the live check confirms the API refuses the call with 401;
 * with PLACETEL_API_KEY it reads the key owner and today's incoming calls.
 *
 * Live checks run only with RUN_PLACETEL_LIVE=1 and never write.
 *
 *   RUN_PLACETEL_LIVE=1 [PLACETEL_API_KEY=...] npx jest src/adapters/de/placetel.live.spec.ts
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

// Placeholder, not a credential.
const ENV: Record<string, string> = {
  PLACETEL_API_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
};

// name, method, path, required parameters: as the vendor documents them.
const TOOLS: Array<[string, string, string, string]> = [
  ['placetel_get_me', 'GET', '/me', ''],
  ['placetel_list_calls', 'GET', '/calls', ''],
  ['placetel_get_call', 'GET', '/calls/{call_id}', 'call_id'],
  ['placetel_list_call_detail_records', 'GET', '/call_detail_records', 'date'],
  ['placetel_list_numbers', 'GET', '/numbers', ''],
  ['placetel_get_number', 'GET', '/numbers/{number_id}', 'number_id'],
  ['placetel_list_number_profiles', 'GET', '/numbers/{number_id}/profiles', 'number_id'],
  ['placetel_activate_number_profile', 'PUT', '/numbers/{number_id}/profiles', 'number_id,profile_id'],
  ['placetel_list_routings', 'GET', '/routings', ''],
  ['placetel_get_routing', 'GET', '/routings/{number_or_id}', 'number_or_id'],
  ['placetel_list_routing_plans', 'GET', '/routing_plans', ''],
  ['placetel_get_routing_plan', 'GET', '/routing_plans/{plan_id}', 'plan_id'],
  ['placetel_list_sip_users', 'GET', '/sip_users', ''],
  ['placetel_get_sip_user', 'GET', '/sip_users/{sip_user_id}', 'sip_user_id'],
  ['placetel_list_users', 'GET', '/users', ''],
  ['placetel_get_user', 'GET', '/users/{user_id}', 'user_id'],
  ['placetel_list_groups', 'GET', '/groups', ''],
  ['placetel_get_group', 'GET', '/groups/{group_id}', 'group_id'],
  ['placetel_list_call_center_queues', 'GET', '/call_center_queues', ''],
  ['placetel_list_call_center_agents', 'GET', '/call_center_agents', ''],
  ['placetel_list_call_center_calls', 'GET', '/call_center_calls', 'date'],
  ['placetel_list_contacts', 'GET', '/contacts', ''],
  ['placetel_get_contact', 'GET', '/contacts/{contact_id}', 'contact_id'],
  ['placetel_create_contact', 'POST', '/contacts', ''],
  ['placetel_update_contact', 'PUT', '/contacts/{contact_id}', 'contact_id'],
  ['placetel_list_faxes', 'GET', '/faxes', ''],
  ['placetel_get_fax', 'GET', '/faxes/{fax_id}', 'fax_id'],
  ['placetel_list_recordings', 'GET', '/recordings', ''],
  ['placetel_get_recording', 'GET', '/recordings/{recording_id}', 'recording_id'],
  ['placetel_start_call', 'POST', '/calls', 'sipuid,target'],
  ['placetel_send_sms', 'POST', '/sms', 'recipient,message'],
  ['placetel_send_fax', 'POST', '/faxes', 'from_number,to_number,file'],
];
const SWITCHED_OFF = ['placetel_send_fax', 'placetel_send_sms', 'placetel_start_call'];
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


describe('placetel adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('placetel');
    expect(a.region).toBe('de');
    expect(a.category).toBe('messaging');
    expect(a.icon).toBe('placetel');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://api.placetel.de/v2');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.requiredEnvVars).toEqual(['PLACETEL_API_KEY']);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.probe.tool).toBe('placetel_get_me');
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(a.envVarMeta.PLACETEL_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    expect(new RegExp(a.envVarMeta.PLACETEL_API_KEY.pattern!).test(ENV.PLACETEL_API_KEY)).toBe(true);
    expect(a.prerequisites.length).toBeGreaterThan(40);
  });

  it('sends the API key as a Bearer token', async () => {
    expect(a.connector.authConfig).toEqual({ token: '{{PLACETEL_API_KEY}}' });
    ok({ id: 1, name: 'Example GmbH' });
    await call('placetel_get_me');
    expect(sent().url).toBe('https://api.placetel.de/v2/me');
    expect(sent().headers.Authorization).toBe('Bearer ' + ENV.PLACETEL_API_KEY);
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
    expect(a.tools).toHaveLength(32);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^placetel_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads read-only and installs the charged tools switched off', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    for (const entry of a.tools) {
      expect(entry.endpointMapping.method).not.toBe('DELETE');
      expect(entry.endpointMapping.path).not.toMatch(/cti|activation|password|two_factor|webex|microsoft_teams|subscriptions/);
    }
  });

  it('removes SIP passwords and hotdesk PINs from the SIP user answers', () => {
    const rm = (name: string) => (tool(name) as unknown as { responseMapping: { transform: { exclude: string[] } } }).responseMapping.transform.exclude;
    expect(rm('placetel_list_sip_users')).toEqual(['[*].password', '[*].hotdesk_pin']);
    expect(rm('placetel_get_sip_user')).toEqual(['password', 'hotdesk_pin']);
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

  it('filters lists with the filter[...] query names and pages from 1', async () => {
    ok([]);
    await call('placetel_list_calls', { date: '2026-12-01', type: 'missed' });
    expect(sent().url).toBe('https://api.placetel.de/v2/calls');
    expect(sent().params).toEqual({ 'filter[date]': '2026-12-01', 'filter[type]': 'missed', order: 'desc', page: 1, per_page: 25 });

    ok([]);
    await call('placetel_list_contacts', { number: '+4922112345678' });
    expect(sent().url).toBe('https://api.placetel.de/v2/contacts');
    expect(sent().params).toEqual({ 'search[number]': '+4922112345678', page: 1, per_page: 25 });

    ok([]);
    await call('placetel_list_recordings', { direction: ['in', 'queue'], per_page: 100 });
    expect(sent().params).toEqual({ 'filter[direction][]': ['in', 'queue'], order: 'desc', page: 1, per_page: 100 });

    ok([]);
    await call('placetel_list_call_detail_records', { date: '2026-12-01' });
    expect(sent().url).toBe('https://api.placetel.de/v2/call_detail_records');
    expect(sent().params).toEqual({ date: '2026-12-01', page: 1, per_page: 25 });
  });

  it('builds the profile, contact, call and SMS bodies as Placetel documents them', async () => {
    ok({ id: 7, active: true });
    await call('placetel_activate_number_profile', { number_id: 123, profile_id: 7 });
    expect(String(sent().method).toUpperCase()).toBe('PUT');
    expect(sent().url).toBe('https://api.placetel.de/v2/numbers/123/profiles');
    expect(sent().data).toEqual({ id: 7 });

    ok({ id: 55 }, 201);
    await call('placetel_create_contact', { first_name: 'Ada', last_name: 'Lovelace', phone_work: '+4922112345678' });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe('https://api.placetel.de/v2/contacts');
    expect(sent().data).toEqual({ first_name: 'Ada', last_name: 'Lovelace', phone_work: '+4922112345678' });

    ok({ id: 55 });
    await call('placetel_update_contact', { contact_id: 55, blocked: true });
    expect(sent().url).toBe('https://api.placetel.de/v2/contacts/55');
    expect(sent().data).toEqual({ blocked: true });

    ok({});
    await call('placetel_start_call', { sipuid: '7771234567@fpbx.de', target: '+4922112345678' });
    expect(sent().url).toBe('https://api.placetel.de/v2/calls');
    expect(sent().data).toEqual({ sipuid: '7771234567@fpbx.de', target: '+4922112345678' });

    ok({});
    await call('placetel_send_sms', { recipient: '+4915112345678', message: 'Hello' });
    expect(sent().url).toBe('https://api.placetel.de/v2/sms');
    expect(sent().data).toEqual({ recipient: '+4915112345678', message: 'Hello' });
  });
});

// Opt-in: RUN_PLACETEL_LIVE=1. Reads only; nothing is sent or changed.
const live = process.env.RUN_PLACETEL_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('placetel: live', () => {
  it('refuses a call without a valid key', async () => {
    const response = await liveFetch.get('https://api.placetel.de/v2/me', {
      headers: { Authorization: 'Bearer not-a-valid-key-0000000000' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it("reads the key owner and today's incoming calls", async () => {
    const key = process.env.PLACETEL_API_KEY;
    if (!key) throw new Error('Set PLACETEL_API_KEY for the live check');
    const headers = { Authorization: 'Bearer ' + key };
    const me = await liveFetch.get('https://api.placetel.de/v2/me', { headers, validateStatus: () => true });
    expect(me.status).toBe(200);
    expect(me.data.id).toBeTruthy();
    const calls = await liveFetch.get('https://api.placetel.de/v2/calls', { headers, params: { per_page: 5 }, validateStatus: () => true });
    expect(calls.status).toBe(200);
    expect(Array.isArray(calls.data)).toBe(true);
  });
});
