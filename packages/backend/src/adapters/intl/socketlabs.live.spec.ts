import axios from 'axios';
import * as adapter from './socketlabs.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * SocketLabs API v2 adapter (API key as Bearer, one server per connector).
 *
 * Static checks always run: the Bearer key on https://api.socketlabs.com/v2,
 * the server id taken from SOCKETLABS_SERVER_ID into every path, every tool's
 * method and path against SocketLabs' API v2 reference
 * (https://docs.socketlabs.com/), the report date range and paging query
 * names, 64-bit message ids kept as text, no send or injection tool, and the
 * suppression removal installed switched off.
 *
 * The live check confirms a wrong key is refused; with SOCKETLABS_API_KEY and
 * SOCKETLABS_SERVER_ID it reads the queue status and the delivered overview.
 *
 * Live checks run only with RUN_SOCKETLABS_LIVE=1 and never write.
 *
 *   RUN_SOCKETLABS_LIVE=1 [SOCKETLABS_API_KEY=... SOCKETLABS_SERVER_ID=...] npx jest src/adapters/intl/socketlabs.live.spec.ts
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
  SOCKETLABS_API_KEY: 'example-socketlabs-key-0123456789',
  SOCKETLABS_SERVER_ID: '12345',
};
const BASE = 'https://api.socketlabs.com/v2';
const S = '/servers/{{SOCKETLABS_SERVER_ID}}';

// name, method, path, required parameters: as the API v2 reference documents them.
const TOOLS: Array<[string, string, string, string]> = [
  ['socketlabs_get_delivered_overview', 'GET', S + '/reports/messages/delivered/overview', 'start_date,end_date'],
  ['socketlabs_get_delivered_aggregates', 'GET', S + '/reports/messages/delivered/aggregate', 'start_date,end_date'],
  ['socketlabs_list_delivered_messages', 'GET', S + '/reports/messages/delivered/detail', 'start_date,end_date'],
  ['socketlabs_get_failures_overview', 'GET', S + '/reports/messages/failures/overview', 'start_date,end_date'],
  ['socketlabs_get_failures_aggregates', 'GET', S + '/reports/messages/failures/aggregate', 'start_date,end_date'],
  ['socketlabs_list_failed_messages', 'GET', S + '/reports/messages/failures/detail', 'start_date,end_date'],
  ['socketlabs_get_complaints_overview', 'GET', S + '/reports/messages/complaints/overview', 'start_date,end_date'],
  ['socketlabs_get_complaints_aggregates', 'GET', S + '/reports/messages/complaints/aggregate', 'start_date,end_date'],
  ['socketlabs_list_complaint_messages', 'GET', S + '/reports/messages/complaints/detail', 'start_date,end_date'],
  ['socketlabs_get_tracking_overview', 'GET', S + '/reports/messages/tracking/overview', 'start_date,end_date'],
  ['socketlabs_get_tracking_aggregates', 'GET', S + '/reports/messages/tracking/aggregate', 'start_date,end_date'],
  ['socketlabs_list_tracking_messages', 'GET', S + '/reports/messages/tracking/detail', 'start_date,end_date'],
  ['socketlabs_get_inbound_overview', 'GET', S + '/reports/messages/inbound/overview', 'start_date,end_date'],
  ['socketlabs_list_inbound_messages', 'GET', S + '/reports/messages/inbound/detail', 'start_date,end_date'],
  ['socketlabs_search_recipient_messages', 'GET', S + '/reports/recipient-search', 'to_email_address,start_date,end_date'],
  ['socketlabs_get_message_timeline', 'GET', S + '/reports/recipient-search/{system_message_id}', 'system_message_id,to_email_address'],
  ['socketlabs_get_streamscore', 'GET', S + '/streamscore', 'request_date'],
  ['socketlabs_get_domain_streamscores', 'GET', S + '/streamscore/domains', 'request_date'],
  ['socketlabs_get_sending_domain_streamscore', 'GET', S + '/streamscore/sendingdomain', 'sending_domain,request_date'],
  ['socketlabs_list_suppressions', 'GET', S + '/suppressions/search', ''],
  ['socketlabs_check_suppression', 'GET', S + '/suppressions', 'email_address'],
  ['socketlabs_add_suppression', 'POST', S + '/suppressions', 'email_address'],
  ['socketlabs_remove_suppression', 'DELETE', S + '/suppressions/remove', 'email_address'],
  ['socketlabs_list_sending_domains', 'GET', S + '/sending-domains', ''],
  ['socketlabs_get_sending_domain', 'GET', S + '/sending-domains/{domain}', 'domain'],
  ['socketlabs_get_queue_status', 'GET', S + '/sender/queued/status', ''],
  ['socketlabs_get_queue_count', 'GET', S + '/sender/queued/count', ''],
  ['socketlabs_list_queued_domains', 'GET', S + '/sender/queued', ''],
  ['socketlabs_get_usage_summary', 'GET', S + '/subscription/usage-summary', ''],
];
const SWITCHED_OFF = ['socketlabs_remove_suppression'];
const READ_ONLY = new Set(TOOLS.filter(([, method]) => method === 'GET').map(([name]) => name));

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

describe('socketlabs adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('socketlabs');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('email');
    expect(a.icon).toBe('socketlabs');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{SOCKETLABS_API_KEY}}' });
    expect(a.connector.config?.largeIntegers).toBe('string');
    expect(a.requiredEnvVars).toEqual(['SOCKETLABS_API_KEY', 'SOCKETLABS_SERVER_ID']);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.probe.tool).toBe('socketlabs_get_queue_status');
    for (const key of ['401', '403', '404', '429']) expect(a.verifyHints[key]).toBeTruthy();
    expect(a.envVarMeta.SOCKETLABS_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    for (const name of a.requiredEnvVars) {
      expect(a.envVarMeta[name].help).toBeTruthy();
      expect(new RegExp(a.envVarMeta[name].pattern!).test(ENV[name])).toBe(true);
    }
    const serverId = new RegExp(a.envVarMeta.SOCKETLABS_SERVER_ID.pattern!);
    expect(serverId.test('12345/../other')).toBe(false);
    expect(serverId.test('abc')).toBe(false);
    expect(a.prerequisites.length).toBeGreaterThan(40);
  });

  it('sends the key as Bearer and the server id in the path', async () => {
    ok({ data: 'QueueAvailable' });
    await call('socketlabs_get_queue_status');
    expect(sent().url).toBe(BASE + '/servers/12345/sender/queued/status');
    expect(sent().headers.Authorization).toBe('Bearer ' + ENV.SOCKETLABS_API_KEY);
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
    expect(a.tools).toHaveLength(29);
    for (const entry of a.tools) expect(entry.endpointMapping.path.startsWith(S + '/')).toBe(true);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^socketlabs_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads read-only, installs the suppression removal switched off and sends nothing', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    for (const entry of a.tools) {
      // No injection, bulk suppression, queue pause or purge, and no domain or key management.
      expect(entry.endpointMapping.path).not.toMatch(/inject|\/bulk|pause|resume|purge|download|api-keys/);
      if (entry.endpointMapping.method !== 'GET') expect(entry.endpointMapping.path).toMatch(/\/suppressions/);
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

  it('sends the report date range, filter and paging with the documented names', async () => {
    ok({ data: [], total: 0 });
    await call('socketlabs_list_failed_messages', { start_date: '2026-12-01', end_date: '2026-12-07', filters: 'toDomain=eq:gmail.com' });
    expect(sent().url).toBe(BASE + '/servers/12345/reports/messages/failures/detail');
    expect(sent().params).toEqual({
      startDate: '2026-12-01',
      endDate: '2026-12-07',
      filters: 'toDomain=eq:gmail.com',
      pageSize: 50,
      pageNumber: 0,
      sortField: 'to',
      sortDirection: 'dsc',
    });

    ok({ data: [], total: 0 });
    await call('socketlabs_get_delivered_aggregates', { start_date: '2026-12-01', end_date: '2026-12-07' });
    expect(sent().params).toMatchObject({ startDate: '2026-12-01', endDate: '2026-12-07', type: 'FromDomain' });
  });

  it('looks up one recipient and the timeline of one message', async () => {
    ok({ data: [], total: 0 });
    await call('socketlabs_search_recipient_messages', { to_email_address: 'jane@example.com', start_date: '2026-12-01', end_date: '2026-12-07' });
    expect(sent().url).toBe(BASE + '/servers/12345/reports/recipient-search');
    expect(sent().params).toMatchObject({ toEmailAddress: 'jane@example.com', startDate: '2026-12-01', endDate: '2026-12-07' });

    ok({ data: [] });
    await call('socketlabs_get_message_timeline', { system_message_id: '8DACE94E9D6EF24', to_email_address: 'jane@example.com' });
    expect(sent().url).toBe(BASE + '/servers/12345/reports/recipient-search/8DACE94E9D6EF24');
    expect(sent().params).toEqual({ toEmailAddress: 'jane@example.com' });
  });

  it('adds a suppression with the documented body', async () => {
    ok({ data: { emailAddress: 'jane@example.com' } });
    await call('socketlabs_add_suppression', { email_address: 'jane@example.com', notes: 'Asked to unsubscribe' });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe(BASE + '/servers/12345/suppressions');
    expect(sent().data).toEqual({ emailAddress: 'jane@example.com', notes: 'Asked to unsubscribe' });
  });
});

// Opt-in: RUN_SOCKETLABS_LIVE=1. Reads only; nothing is changed.
const live = process.env.RUN_SOCKETLABS_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('socketlabs: live', () => {
  it('refuses a wrong key', async () => {
    const response = await liveFetch.get(BASE + '/servers/1/sender/queued/status', {
      headers: { Authorization: 'Bearer not-a-real-key-0000000000', Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect([401, 403]).toContain(response.status);
  });

  it('reads the queue status and the delivered overview with a real key', async () => {
    const key = process.env.SOCKETLABS_API_KEY;
    const serverId = process.env.SOCKETLABS_SERVER_ID;
    if (!key || !serverId) throw new Error('Set SOCKETLABS_API_KEY and SOCKETLABS_SERVER_ID for the live check');
    const headers = { Authorization: 'Bearer ' + key, Accept: 'application/json' };
    const status = await liveFetch.get(`${BASE}/servers/${serverId}/sender/queued/status`, { headers, validateStatus: () => true });
    expect(status.status).toBe(200);
    const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const overview = await liveFetch.get(`${BASE}/servers/${serverId}/reports/messages/delivered/overview`, {
      headers,
      params: { startDate: day, endDate: day },
      validateStatus: () => true,
    });
    expect(overview.status).toBe(200);
  });
});
