import axios from 'axios';
import * as adapter from './wialon.json';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../common/prisma.service';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Wialon Remote API adapter (Gurtam).
 *
 * Every method is a form-urlencoded POST to https://<host>/wialon/ajax.html
 * with svc (the method), params (its arguments as JSON text) and sid (the
 * session). token/login turns the access token into the session (eid); a
 * session ends after 5 minutes without requests and the API then answers
 * HTTP 200 with {"error":1}.
 * https://help.wialon.com/en/api/user-guide/api-reference
 *
 * Static checks always run: the method and arguments every tool sends, which
 * tools install switched off, and requests through the real RestEngine and
 * LoginTokenService with a mocked transport (login, one session for
 * concurrent calls, the silent sign-in after an expired session, the error
 * codes).
 *
 * Live checks run only with RUN_WIALON_LIVE=1. Without a token they confirm
 * the two refusals inside an HTTP 200; with WIALON_TOKEN they read units
 * through the engine, end the session and read again. Reads only.
 *
 *   RUN_WIALON_LIVE=1 WIALON_TOKEN=... npx jest src/adapters/intl/wialon.live.spec.ts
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
jest.mock('../../common/ssrf.util', () => ({
  ...jest.requireActual('../../common/ssrf.util'),
  assertSafeOutboundUrl: jest.fn().mockResolvedValue(undefined),
}));
const mockedAxios = axios as unknown as jest.Mock & { __actual: typeof axios };

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string; default?: unknown }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    bodyEncoding?: string;
    bodyMapping: Record<string, unknown>;
    timeoutMs?: number;
  };
  annotations?: Record<string, unknown>;
};
type Rule = { path: string; in?: number[]; messagePath: string; status: number };
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  instructions: string;
  requiredEnvVars: string[];
  optionalEnvVars: string[];
  envVarMeta: Record<string, { pattern: string; kind: string; secret?: boolean; default?: string }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params: Record<string, unknown> };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers: Record<string, string>;
    config: { errorWhen: Rule[] };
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
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === 'string' && /^\$\w+$/.test(v)) out.add(v.slice(1));
    else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(entry.endpointMapping.bodyMapping);
  out.delete('loginToken');
  out.delete('loginAud');
  return out;
};

const ENV: Record<string, string> = {
  WIALON_HOST: 'hst-api.wialon.com',
  WIALON_TOKEN: 'AB12'.repeat(18),
};
const URL_AJAX = 'https://hst-api.wialon.com/wialon/ajax.html';
const SID = '0a1b2c3d4e5f60718293a4b5c6d7e8f9';
const NEW_SID = 'f9e8d7c6b5a493827160f5e4d3c2b1a0';
const GIS_SID = 'gis-0a1b2c3d';

const realLogin = () =>
  new LoginTokenService(
    { connectorAuthCache: { findUnique: async () => null, upsert: async () => ({}) } } as unknown as PrismaService,
    { get: () => 'test-encryption-key-32-chars-ok!' } as unknown as ConfigService,
  );
const call = (name: string, params: Record<string, unknown>, login: LoginTokenService = realLogin(), env = ENV) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    env,
  );
  return new RestEngine({} as OAuth2TokenService, login).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, env),
      headers: cfg.headers,
      errorWhen: a.connector.config.errorWhen,
      connectorId: 'conn-wialon',
    } as never,
    endpointMapping,
    applySchemaDefaults(tool(name).parameters as never, params),
  );
};
const answer = (data: unknown) => ({ status: 200, data, headers: { 'content-type': 'application/json' } });
const session = (eid = SID) => answer({ eid, gis_sid: GIS_SID, host: '192.0.2.1' });
const requestAt = (index: number) => mockedAxios.mock.calls[index][0];
const formAt = (index: number) => {
  const data = requestAt(index).data;
  return typeof data === 'string' ? Object.fromEntries(new URLSearchParams(data)) : (data as Record<string, string>);
};
/** Signs in, answers the call with `data`, and returns the form it sent. */
const sentBy = async (name: string, params: Record<string, unknown>, data: unknown = {}) => {
  mockedAxios.mockReset();
  mockedAxios.mockResolvedValueOnce(session()).mockResolvedValueOnce(answer(data));
  await call(name, params);
  const form = formAt(1);
  return { url: requestAt(1).url as string, form, params: form.params === undefined ? undefined : JSON.parse(form.params) };
};

/** Tool -> the Remote API method it calls (for core/batch, the methods in order). */
const EXPECTED: Record<string, string> = {
  wialon_list_units: 'core/search_items',
  wialon_get_unit: 'core/search_item',
  wialon_search_items: 'core/search_items',
  wialon_get_sensor_values: 'core/search_item+unit/calc_last_message',
  wialon_get_maintenance_intervals: 'core/search_item',
  wialon_get_last_messages: 'messages/load_last',
  wialon_get_messages: 'messages/load_interval',
  wialon_get_trips: 'messages/load_interval+unit/get_trips+messages/unload',
  wialon_list_geofences: 'resource/get_zone_data',
  wialon_find_geofences_at_point: 'resource/get_zones_by_point',
  wialon_find_units_in_geofences: 'resource/get_zones_by_unit',
  wialon_list_drivers: 'core/search_items',
  wialon_get_unit_drivers: 'resource/get_unit_drivers',
  wialon_get_driver_bindings: 'resource/get_driver_bindings',
  wialon_list_notifications: 'resource/get_notification_data',
  wialon_list_report_templates: 'core/search_items',
  wialon_get_report_template: 'report/get_report_data',
  wialon_run_report: 'report/exec_report+report/select_result_rows',
  wialon_start_report: 'report/exec_report',
  wialon_get_report_status: 'report/get_report_status',
  wialon_get_report_result: 'report/apply_report_result+report/select_result_rows',
  wialon_get_report_rows: 'report/select_result_rows',
  wialon_get_address: 'gis_geocode',
  wialon_list_commands: 'core/search_item',
  wialon_send_command: 'unit/exec_cmd',
  wialon_send_command_with_parameters: 'unit/exec_cmd',
};
const WRITES = ['wialon_send_command', 'wialon_send_command_with_parameters'];

describe('wialon adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('signs in with token/login and carries the session in the form body', () => {
    expect(a.slug).toBe('wialon');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('logistics');
    expect(a.icon).toBe('wialon');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://{{WIALON_HOST}}/wialon');
    expect(a.connector.authType).toBe('LOGIN_TOKEN');
    expect(a.connector.authConfig).toMatchObject({
      loginUrl: 'https://{{WIALON_HOST}}/wialon/ajax.html',
      loginMethod: 'POST',
      loginBody: { svc: 'token/login', params: '{"token":"${password}","fl":1}' },
      password: '{{WIALON_TOKEN}}',
      tokenJsonPath: 'eid',
      audJsonPath: 'gis_sid',
      audSecret: true,
      tokenPlacement: 'body',
      refreshOnBody401: true,
    });
    // The session has no fixed end, only 5 idle minutes. A short TTL would
    // replace a session in use and lose the report result it holds.
    expect(a.connector.authConfig.tokenTTLSeconds).toBe(86400);
  });

  it('asks for the token and only optionally for the host', () => {
    expect(a.requiredEnvVars).toEqual(['WIALON_TOKEN']);
    expect(a.optionalEnvVars).toEqual(['WIALON_HOST']);
    expect(a.envVarMeta.WIALON_TOKEN).toMatchObject({ kind: 'credential', secret: true });
    expect(a.envVarMeta.WIALON_HOST).toMatchObject({ kind: 'address', default: 'hst-api.wialon.com' });
    const token = new RegExp(a.envVarMeta.WIALON_TOKEN.pattern);
    expect(token.test(ENV.WIALON_TOKEN)).toBe(true);
    for (const bad of ['', 'AB12', `${ENV.WIALON_TOKEN}0`]) expect([bad, token.test(bad)]).toEqual([bad, false]);
    const host = new RegExp(a.envVarMeta.WIALON_HOST.pattern);
    for (const good of ['hst-api.wialon.com', 'hst-api.wialon.eu', 'gps.example.com:8443']) expect([good, host.test(good)]).toEqual([good, true]);
    for (const bad of ['', 'https://hst-api.wialon.com', 'hst-api.wialon.com/wialon', 'localhost']) expect([bad, host.test(bad)]).toEqual([bad, false]);
  });

  it('maps every tool to its documented method', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const entry of a.tools) {
      const m = entry.endpointMapping;
      expect([entry.name, m.method, m.bodyEncoding]).toEqual([entry.name, 'POST', 'form-urlencoded']);
      if (entry.name === 'wialon_get_address') {
        expect(m.path).toBe('https://geocode-maps.wialon.com/{{WIALON_HOST}}/gis_geocode');
        expect(m.bodyMapping.gis_sid).toBe('$loginAud');
        continue;
      }
      expect([entry.name, m.path, m.bodyMapping.sid]).toEqual([entry.name, '/ajax.html', '$loginToken']);
      const inner = (m.bodyMapping.params as { __json: { params?: Array<{ svc: string }> } }).__json;
      const method = m.bodyMapping.svc === 'core/batch' ? inner.params!.map((part) => part.svc).join('+') : m.bodyMapping.svc;
      expect([entry.name, method]).toEqual([entry.name, EXPECTED[entry.name]]);
    }
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^wialon_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = Object.keys(entry.parameters.properties ?? {}).sort();
      expect([entry.name, [...used(entry)].sort()]).toEqual([entry.name, declared]);
      for (const req of entry.parameters.required ?? []) expect(declared).toContain(req);
      for (const param of Object.values(entry.parameters.properties ?? {})) expect(param.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThan(60);
    }
  });

  it('marks every read read-only and installs the two command tools switched off', () => {
    for (const entry of a.tools) {
      expect([entry.name, annotationsOf(entry).readOnlyHint]).toEqual([entry.name, !WRITES.includes(entry.name)]);
    }
    for (const name of WRITES) {
      expect(annotationsOf(tool(name)).destructiveHint).toBe(true);
      expect(tool(name).description).toMatch(/immobilise/);
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name)).toEqual(WRITES);
  });

  it('names every tool in the instructions and keeps texts MDX-safe', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(`\`${entry.name}\``);
    const outsideTicks = (s: string) => s.replace(/`[^`]*`/g, '');
    const texts = [
      a.instructions,
      ...a.tools.flatMap((entry) => [entry.description, ...Object.values(entry.parameters.properties ?? {}).map((p) => p.description ?? '')]),
    ];
    for (const text of texts) {
      expect(text).not.toMatch(/—/);
      expect(outsideTicks(text)).not.toMatch(/[{}<]/);
    }
  });

  it('declares a cheap probe and explains 401, 403, 404 and limits', () => {
    expect(a.probe).toEqual({ tool: 'wialon_list_units', params: { flags: 1, to_index: 1 } });
    for (const key of ['401', '403', '404', 'rate_limited', 'unreachable']) expect(a.verifyHints[key]).toBeTruthy();
  });
});

describe('wialon adapter: requests through the engine', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('logs in once with the token, then sends svc, params as JSON text and sid', async () => {
    mockedAxios.mockResolvedValueOnce(session()).mockResolvedValueOnce(answer({ items: [] }));
    await call('wialon_list_units', { name_mask: '*truck*' });
    expect(requestAt(0).url).toBe(URL_AJAX);
    expect(requestAt(0).headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(formAt(0).svc).toBe('token/login');
    expect(JSON.parse(formAt(0).params)).toEqual({ token: ENV.WIALON_TOKEN, fl: 1 });
    expect(requestAt(1).url).toBe(URL_AJAX);
    expect(typeof requestAt(1).data).toBe('string');
    expect(requestAt(1).headers.Authorization).toBeUndefined();
    expect(Object.keys(formAt(1)).sort()).toEqual(['params', 'sid', 'svc']);
    expect(formAt(1)).toMatchObject({ svc: 'core/search_items', sid: SID });
    expect(JSON.parse(formAt(1).params)).toEqual({
      spec: { itemsType: 'avl_unit', propName: 'sys_name', propValueMask: '*truck*', sortType: 'sys_name' },
      force: 1,
      flags: 1025,
      from: 0,
      to: 49,
    });
  });

  it('shares one session between concurrent calls of a connector', async () => {
    mockedAxios.mockImplementation(async (req: { data: unknown }) => (JSON.stringify(req.data).includes('login') ? session() : answer({ item: {} })));
    const login = realLogin();
    await Promise.all([1, 2, 3].map((unit_id) => call('wialon_get_unit', { unit_id }, login)));
    const forms = mockedAxios.mock.calls.map((_, index) => formAt(index));
    expect(forms.filter((form) => form.svc === 'token/login')).toHaveLength(1);
    expect(forms.filter((form) => form.sid === SID)).toHaveLength(3);
  });

  it('signs in again and repeats the call when an idle session has ended', async () => {
    mockedAxios
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(answer({ error: 1 }))
      .mockResolvedValueOnce(session(NEW_SID))
      .mockResolvedValueOnce(answer({ item: { id: 7 } }));
    await expect(call('wialon_get_unit', { unit_id: 7 })).resolves.toEqual({ item: { id: 7 } });
    expect(formAt(3)).toEqual({ ...formAt(1), sid: NEW_SID });
  });

  it('reports the documented error codes as failed calls, also inside a batch', async () => {
    const statusOf = (code: number, path: string) =>
      a.connector.config.errorWhen.find((rule) => rule.path === path && (!rule.in || rule.in.includes(code)))!.status;
    const codes: Array<[number, number]> = [[1, 401], [2, 404], [4, 400], [5, 400], [6, 502], [7, 403], [8, 401], [9, 502], [1001, 404], [1003, 429], [1004, 429], [1005, 400], [1011, 401]];
    for (const [code, status] of codes) {
      expect([code, statusOf(code, 'error'), statusOf(code, '[0].error')]).toEqual([code, status, status]);
    }
    mockedAxios.mockResolvedValueOnce(session()).mockResolvedValueOnce(answer({ error: 4, reason: 'VALIDATE_PARAMS_ERROR: {itemId: long}' }));
    await expect(call('wialon_get_last_messages', { unit_id: 1, until: 1 })).rejects.toThrow(/VALIDATE_PARAMS_ERROR/);
    mockedAxios.mockResolvedValueOnce(session()).mockResolvedValueOnce(answer([{ error: 7 }, { error: 7 }, {}]));
    await expect(call('wialon_get_trips', { unit_id: 1, time_from: 1, time_to: 2 })).rejects.toThrow();
    // A missing table must not hide the report summary next to it.
    mockedAxios.mockResolvedValueOnce(session()).mockResolvedValueOnce(answer([{ reportResult: { tables: [] } }, { error: 5 }]));
    await expect(call('wialon_run_report', { resource_id: 1, template_id: 1, object_id: 2, time_from: 1, time_to: 2 })).resolves.toEqual([{ reportResult: { tables: [] } }, { error: 5 }]);
  });

  it('sends nested arguments, objects and defaults inside params', async () => {
    const zones = await sentBy('wialon_find_geofences_at_point', { geofences: { '717351': [] }, latitude: 54.69, longitude: 25.28 });
    expect(zones.params).toEqual({ spec: { zoneId: { '717351': [] }, lat: 54.69, lon: 25.28 } });
    const inside = await sentBy('wialon_find_units_in_geofences', { geofences: { '717351': [1, 2] }, unit_ids: [734455] });
    expect(inside.params).toEqual({ spec: { zoneId: { '717351': [1, 2] }, units: [734455], time: 0 } });
    const messages = await sentBy('wialon_get_messages', { unit_id: 5, time_from: 10, time_to: 20 });
    expect(messages.params).toEqual({ itemId: 5, timeFrom: 10, timeTo: 20, flags: 0, flagsMask: 65280, loadCount: 200 });
    const last = await sentBy('wialon_get_last_messages', { unit_id: 5, until: 20, count: 3 });
    expect(last.params).toEqual({ itemId: 5, lastTime: 20, lastCount: 3, flags: 0, flagsMask: 65280, loadCount: 3 });
    const search = await sentBy('wialon_search_items', { items_type: 'avl_resource', prop_name: 'zones_library', prop_type: 'propitemname', flags: 4097 });
    expect(search.params.spec).toEqual({ itemsType: 'avl_resource', propName: 'zones_library', propValueMask: '*', sortType: 'sys_name', propType: 'propitemname' });
  });

  it('loads the messages, reads the trips and frees them in one request', async () => {
    const { form, params } = await sentBy('wialon_get_trips', { unit_id: 5, time_from: 10, time_to: 20 }, [{ count: 3 }, [], {}]);
    expect(form.svc).toBe('core/batch');
    expect(params).toEqual({
      params: [
        { svc: 'messages/load_interval', params: { itemId: 5, timeFrom: 10, timeTo: 20, flags: 0, flagsMask: 65280, loadCount: 0 } },
        { svc: 'unit/get_trips', params: { itemId: 5, msgsSource: '1', timeFrom: 10, timeTo: 20 } },
        { svc: 'messages/unload', params: {} },
      ],
      flags: 0,
    });
  });

  it('runs a report and reads its rows in one request, or in the background', async () => {
    const args = { resource_id: 1, template_id: 2, object_id: 3, time_from: 10, time_to: 20 };
    const exec = { reportResourceId: 1, reportTemplateId: 2, reportObjectId: 3, reportObjectSecId: 0, interval: { from: 10, to: 20, flags: 0 } };
    const rows = (tableIndex: number) => ({ tableIndex, config: { type: 'range', data: { from: 0, to: 99, level: 0, rawValues: 0 } } });
    const run = await sentBy('wialon_run_report', { ...args, table_index: 1 }, [{ reportResult: {} }, []]);
    expect(run.params.params).toEqual([
      { svc: 'report/exec_report', params: exec },
      { svc: 'report/select_result_rows', params: rows(1) },
    ]);
    expect((await sentBy('wialon_start_report', args)).params).toEqual({ ...exec, remoteExec: 1 });
    expect((await sentBy('wialon_get_report_status', {})).params).toEqual({});
    const result = await sentBy('wialon_get_report_result', {}, [{ reportResult: {} }, []]);
    expect(result.params.params).toEqual([
      { svc: 'report/apply_report_result', params: {} },
      { svc: 'report/select_result_rows', params: rows(0) },
    ]);
    expect((await sentBy('wialon_get_report_rows', { table_index: -1 }, [])).params).toEqual(rows(-1));
  });

  it('sends coordinates with gis_sid to the geocoder of the same host', async () => {
    const { url, form } = await sentBy('wialon_get_address', { points: [{ lat: 54.69, lon: 25.28 }] }, ['Vilnius']);
    expect(url).toBe('https://geocode-maps.wialon.com/hst-api.wialon.com/gis_geocode');
    expect(form).toEqual({ coords: '[{"lat":54.69,"lon":25.28}]', flags: '1255211008', gis_sid: GIS_SID });
  });

  it('sends a command over the named channel, with an empty param when it has none', async () => {
    const plain = await sentBy('wialon_send_command', { unit_id: 5, command_name: 'Locate', channel: 'tcp' });
    expect(plain.params).toEqual({ itemId: 5, commandName: 'Locate', linkType: 'tcp', param: '', timeout: 60, flags: 0 });
    const text = await sentBy('wialon_send_command_with_parameters', { unit_id: 5, command_name: 'Text', channel: 'tcp', parameters: 'hello' });
    expect(text.params.param).toBe('hello');
  });
});

// Opt-in: RUN_WIALON_LIVE=1. The refusals need no account; the reads need
// WIALON_TOKEN (and WIALON_HOST for another data centre). Nothing is written.
const live = process.env.RUN_WIALON_LIVE === '1';
(live ? describe : describe.skip)('wialon: live', () => {
  const host = process.env.WIALON_HOST || 'hst-api.wialon.com';
  const post = async (svc: string, params: unknown, sid?: string) => {
    const form = new URLSearchParams({ svc, params: JSON.stringify(params), ...(sid ? { sid } : {}) }).toString();
    return mockedAxios.__actual.post(`https://${host}/wialon/ajax.html`, form, { validateStatus: () => true });
  };

  it('refuses a wrong session and a wrong token inside an HTTP 200', async () => {
    const badSession = await post('core/search_item', { id: 1, flags: 1 }, '0'.repeat(32));
    expect([badSession.status, badSession.data.error]).toEqual([200, 1]);
    const badToken = await post('token/login', { token: '0'.repeat(72) });
    expect([badToken.status, badToken.data.error]).toEqual([200, 8]);
  });

  it('reads units, and reads them again after the session has ended', async () => {
    const token = process.env.WIALON_TOKEN;
    if (!token) throw new Error('Set WIALON_TOKEN for the live check');
    const sids: string[] = [];
    mockedAxios.mockReset();
    mockedAxios.mockImplementation(async (req: Record<string, unknown>) => {
      const sid = new URLSearchParams(String(req.data)).get('sid');
      if (sid) sids.push(sid);
      return mockedAxios.__actual(req);
    });
    const login = realLogin();
    const env = { WIALON_HOST: host, WIALON_TOKEN: token };
    const first = (await call('wialon_list_units', { to_index: 1 }, login, env)) as { totalItemsCount: number };
    expect(typeof first.totalItemsCount).toBe('number');
    expect((await post('core/logout', {}, sids[0])).data.error).toBe(0);
    await expect(call('wialon_list_units', { to_index: 1 }, login, env)).resolves.toMatchObject({ totalItemsCount: first.totalItemsCount });
    expect(new Set(sids).size).toBe(2);
  }, 60000);
});
