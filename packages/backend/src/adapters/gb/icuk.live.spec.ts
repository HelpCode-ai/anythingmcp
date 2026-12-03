import axios from 'axios';
import * as adapter from './icuk.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * ICUK reseller API adapter (API user exchanged for an OAuth token).
 *
 * Static checks always run: the LOGIN_TOKEN flow (HTTP Basic with the API user
 * on /oauth/token, client credentials, ApiPlatform LIVE, access_token with
 * expires_in), the token and ApiPlatform header on the tool calls, every tool's
 * method and path against ICUK's published API client
 * (https://github.com/ICUK-Net/icuk-api-php-v2, generated from the ICUK API
 * specification), the passwords removed from the broadband user answers, and
 * the session kill installed switched off.
 *
 * The live check confirms the token endpoint refuses wrong credentials; with
 * ICUK_API_USERNAME and ICUK_API_PASSWORD it logs in and calls /echo and the
 * online status list.
 *
 * Live checks run only with RUN_ICUK_LIVE=1 and never write.
 *
 *   RUN_ICUK_LIVE=1 [ICUK_API_USERNAME=... ICUK_API_PASSWORD=...] npx jest src/adapters/gb/icuk.live.spec.ts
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
  ICUK_API_USERNAME: 'api-user-example',
  ICUK_API_PASSWORD: 'example-password-123',
};

// name, method, path, required parameters: as the vendor documents them.
const TOOLS: Array<[string, string, string, string]> = [
  ['icuk_echo', 'GET', '/echo', ''],
  ['icuk_list_broadband_users', 'GET', '/broadband/user', ''],
  ['icuk_get_broadband_user', 'GET', '/broadband/user/{username}', 'username'],
  ['icuk_get_broadband_user_contact', 'GET', '/broadband/user/contact/{username}', 'username'],
  ['icuk_list_online_statuses', 'GET', '/broadband/online_status', ''],
  ['icuk_get_online_status', 'GET', '/broadband/online_status/{username}', 'username'],
  ['icuk_get_session_history', 'GET', '/broadband/session_history/{username}', 'username'],
  ['icuk_get_authentication_logs', 'GET', '/broadband/authentication_logs/{username}', 'username'],
  ['icuk_get_ban_status', 'GET', '/broadband/ban/status/{username}', 'username'],
  ['icuk_get_ip_details', 'GET', '/broadband/ip/{username}', 'username'],
  ['icuk_get_reverse_dns', 'GET', '/broadband/ip/rdns/{username}', 'username'],
  ['icuk_get_daily_usage', 'GET', '/broadband/data_transfer/daily/{username}', 'username'],
  ['icuk_get_hourly_usage', 'GET', '/broadband/data_transfer/hourly/{username}', 'username'],
  ['icuk_get_monthly_usage', 'GET', '/broadband/data_transfer/monthly', ''],
  ['icuk_get_sync_profile', 'GET', '/broadband/sync_profile/{username}', 'username'],
  ['icuk_get_speedtests', 'GET', '/broadband/speedtest/{username}', 'username'],
  ['icuk_get_line_stability', 'GET', '/broadband/stability/current/{username}', 'username'],
  ['icuk_get_snr_logs', 'GET', '/broadband/snr/logs/{username}', 'username'],
  ['icuk_get_interleaving', 'GET', '/broadband/interleaving/current/{username}', 'username'],
  ['icuk_get_speed_limit', 'GET', '/broadband/products/speed/current/{username}', 'username'],
  ['icuk_get_quota_action', 'GET', '/broadband/products/quota/current/{username}', 'username'],
  ['icuk_get_care_level', 'GET', '/broadband/products/care/current/{username}', 'username'],
  ['icuk_get_kbd_results', 'GET', '/broadband/kbd/result/{username}', 'username'],
  ['icuk_list_user_notifications', 'GET', '/broadband/notifications/{username}/{all}', 'username'],
  ['icuk_list_network_notifications', 'GET', '/broadband/notifications/get', ''],
  ['icuk_check_availability', 'GET', '/broadband/availability/{input}', 'input'],
  ['icuk_search_addresses', 'GET', '/broadband/address/{postcode}', 'postcode'],
  ['icuk_list_broadband_orders', 'GET', '/broadband/order', ''],
  ['icuk_list_orders_by_status', 'GET', '/broadband/order/{order_type}/{order_status}', 'order_type,order_status'],
  ['icuk_get_broadband_order', 'GET', '/broadband/order/{order_id}', 'order_id'],
  ['icuk_list_broadband_products', 'GET', '/broadband/products', ''],
  ['icuk_get_session_kill_results', 'GET', '/broadband/session_kill/results/{username}', 'username'],
  ['icuk_kill_broadband_session', 'PUT', '/broadband/session_kill', 'username'],
];
const SWITCHED_OFF = ['icuk_kill_broadband_session'];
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


describe('icuk adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('icuk');
    expect(a.region).toBe('gb');
    expect(a.category).toBe('infrastructure');
    expect(a.icon).toBe('icuk');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://api.interdns.co.uk');
    expect(a.connector.authType).toBe('LOGIN_TOKEN');
    expect(a.requiredEnvVars).toEqual(['ICUK_API_USERNAME', 'ICUK_API_PASSWORD']);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.probe.tool).toBe('icuk_echo');
    for (const key of ['auth_failed', '401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(a.envVarMeta.ICUK_API_PASSWORD).toMatchObject({ kind: 'credential', secret: true });
    for (const name of a.requiredEnvVars) expect(new RegExp(a.envVarMeta[name].pattern!).test(ENV[name])).toBe(true);
    expect(a.prerequisites.length).toBeGreaterThan(40);
  });

  it('logs in with HTTP Basic on /oauth/token and reads access_token with expires_in', () => {
    expect(a.connector.authConfig).toMatchObject({
      loginUrl: 'https://api.interdns.co.uk/oauth/token?grant_type=client_credentials',
      loginMethod: 'POST',
      loginBasicAuth: true,
      username: '{{ICUK_API_USERNAME}}',
      password: '{{ICUK_API_PASSWORD}}',
      loginBody: 'grant_type=client_credentials',
      tokenJsonPath: 'access_token',
      expiryJsonPath: 'expires_in',
      expiryFormat: 'ttl_seconds',
      refreshOn401: true,
    });
    const login = a.connector.authConfig as { loginHeaders: Record<string, string>; proactiveRefreshSeconds: number; headerName?: string };
    expect(login.loginHeaders).toMatchObject({ ApiPlatform: 'LIVE', 'Content-Type': 'application/x-www-form-urlencoded' });
    // A token lives for about an hour: the default 24 h refresh margin would log in on every call.
    expect(login.proactiveRefreshSeconds).toBeLessThan(600);
    expect(login.headerName).toBeUndefined();
  });

  it('sends the token as a Bearer header next to ApiPlatform LIVE', async () => {
    ok({ message: 'ok' });
    await call('icuk_echo');
    expect(sent().url).toBe('https://api.interdns.co.uk/echo');
    expect(sent().headers.Authorization).toBe('Bearer test-login-token');
    expect(sent().headers.ApiPlatform).toBe('LIVE');
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
    expect(a.tools).toHaveLength(33);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^icuk_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads read-only, installs the session kill switched off and orders nothing', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    for (const entry of a.tools) {
      expect(entry.endpointMapping.method).not.toBe('DELETE');
      // Orders, ceases, tariffs and the SNR reset (a GET that changes the line) stay out.
      expect(entry.endpointMapping.path).not.toMatch(/provide|migrate|cease|tariff|password|\/snr\/\{|\/diagnostics\/|port\/(reset|rebuild|flex)$|dlm\/reset$/);
    }
  });

  it('removes broadband user passwords from the answers', () => {
    const rm = (name: string) => (tool(name) as unknown as { responseMapping: { transform: { exclude: string[] } } }).responseMapping.transform.exclude;
    expect(rm('icuk_list_broadband_users')).toEqual(['broadband_users[*].password']);
    expect(rm('icuk_get_broadband_user')).toEqual(['password']);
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

  it('puts the user@realm name and the flags into the path', async () => {
    ok({ session_history: [] });
    await call('icuk_get_session_history', { username: 'jsmith@example-isp.co.uk' });
    expect(sent().url).toBe('https://api.interdns.co.uk/broadband/session_history/jsmith@example-isp.co.uk');

    ok([]);
    await call('icuk_list_user_notifications', { username: 'jsmith@example-isp.co.uk' });
    expect(sent().url).toBe('https://api.interdns.co.uk/broadband/notifications/jsmith@example-isp.co.uk/false');

    ok({ products: [] });
    await call('icuk_check_availability', { input: 'SW1A1AA' });
    expect(sent().url).toBe('https://api.interdns.co.uk/broadband/availability/SW1A1AA');

    ok({ self_service_id: 'abc' });
    await call('icuk_kill_broadband_session', { username: 'jsmith@example-isp.co.uk' });
    expect(String(sent().method).toUpperCase()).toBe('PUT');
    expect(sent().url).toBe('https://api.interdns.co.uk/broadband/session_kill');
    expect(sent().data).toEqual({ username: 'jsmith@example-isp.co.uk' });
  });
});

// Opt-in: RUN_ICUK_LIVE=1. Reads only; nothing is changed.
const live = process.env.RUN_ICUK_LIVE === '1';
const liveFetch = mockedAxios.__actual;
const TOKEN_URL = 'https://api.interdns.co.uk/oauth/token?grant_type=client_credentials';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', ApiPlatform: 'LIVE' };
(live ? describe : describe.skip)('icuk: live', () => {
  it('refuses wrong credentials at the token endpoint', async () => {
    const response = await liveFetch.post(TOKEN_URL, 'grant_type=client_credentials', {
      auth: { username: 'not-a-user', password: 'not-a-password' },
      headers: FORM,
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it('logs in and reads /echo and the online statuses', async () => {
    const username = process.env.ICUK_API_USERNAME;
    const password = process.env.ICUK_API_PASSWORD;
    if (!username || !password) throw new Error('Set ICUK_API_USERNAME and ICUK_API_PASSWORD for the live check');
    const login = await liveFetch.post(TOKEN_URL, 'grant_type=client_credentials', { auth: { username, password }, headers: FORM, validateStatus: () => true });
    expect(login.status).toBe(200);
    expect(typeof login.data.access_token).toBe('string');
    const headers = { Authorization: 'Bearer ' + login.data.access_token, ApiPlatform: 'LIVE' };
    const echo = await liveFetch.get('https://api.interdns.co.uk/echo', { headers, validateStatus: () => true });
    expect(echo.status).toBe(200);
    const statuses = await liveFetch.get('https://api.interdns.co.uk/broadband/online_status', { headers, validateStatus: () => true });
    expect([200, 403]).toContain(statuses.status);
  });
});
