import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import * as adapter from './garmin.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Garmin Connect adapter (Garmin Connect Personal API).
 *
 * Static checks always run: the key exchange (POST with `Authorization:
 * ApiKey <key>`, answered with a plain-text token that is valid for 24 hours),
 * every tool's method and path as in Garmin's OpenAPI document, reads only,
 * and the personal, non-commercial use notice.
 * https://developer.garmin.com/gc-developer-program/personal/personal-api/
 * https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
 *
 * Live checks run only with RUN_GARMIN_LIVE=1. Without a key they confirm that
 * the sign-in and the API refuse a wrong key and a wrong token. With
 * GARMIN_API_KEY (your own key) they read the user settings and one week of
 * daily summaries. Reads only.
 *
 *   RUN_GARMIN_LIVE=1 GARMIN_API_KEY=... \
 *     npx jest src/adapters/intl/garmin.live.spec.ts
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
    headers?: Record<string, string>;
  };
  responseMapping?: { transform?: { exclude?: string[] }; binary?: { maxBytes: number } };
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
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean; link?: string }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers?: Record<string, string>;
    healthcheckPath: string;
  };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const used = (entry: Tool) => {
  const m = entry.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/\{(\w+)\}/g)) out.add(p);
  for (const v of Object.values(m.queryParams ?? {})) {
    if (typeof v === 'string' && /^\$\w+$/.test(v)) out.add(v.slice(1));
  }
  return out;
};

const ENV: Record<string, string> = { GARMIN_API_KEY: 'test-garmin-key-0123456789' };
const BASE = 'https://personal.connectapi.garmin.com';
const LOGIN = `${BASE}/personalapitoken-service/personal-api/personal-api-key/token`;
const FAKE_JWT = 'aaaa.bbbb.cccc';
const config = { get: () => 'test-encryption-key-32-chars-ok!' } as unknown as ConfigService;
const stubLogin = {
  getToken: jest.fn().mockResolvedValue({ token: FAKE_JWT, expiresAt: Date.now() + 1e9 }),
  forceRelogin: jest.fn(),
} as unknown as LoginTokenService;

const call = (name: string, params: Record<string, unknown>, env = ENV, login = stubLogin) => {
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
    } as never,
    endpointMapping,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...env },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (data: unknown = {}) => mockedAxios.mockResolvedValueOnce({ status: 200, data, headers: {} });
const header = (req: { headers: Record<string, string> }, name: string) =>
  Object.entries(req.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

// Path of every tool, as in Garmin's OpenAPI document. All are GET.
const ROUTES: Record<string, string> = {
  garmin_get_user_settings: '/userprofile-service/userprofile/settings',
  garmin_get_daily_summary: '/usersummary-service/usersummary/daily',
  garmin_list_daily_summaries: '/usersummary-service/v2/dailysummaries',
  garmin_list_daily_steps: '/usersummary-service/stats/steps/daily/{start_date}/{end_date}',
  garmin_list_daily_stress: '/usersummary-service/stats/stress/daily/{start_date}/{end_date}',
  garmin_list_daily_hydration: '/usersummary-service/stats/hydration/daily/{start_date}/{end_date}',
  garmin_get_daily_sleep: '/sleep-service/sleep/dailySleep',
  garmin_list_sleep_summaries: '/sleep-service/sleep/dailySleepSummariesByDate',
  garmin_list_body_battery_reports: '/wellness-service/wellness/bodyBattery/reports/daily',
  garmin_get_hrv_day: '/hrv-service/hrv/{date}',
  garmin_list_hrv_summaries: '/hrv-service/hrv/daily/{start_date}/{end_date}',
  garmin_get_heart_rate_day: '/wellness-service/wellness/dailyHeartRate',
  garmin_get_pulse_ox_day: '/wellness-service/wellness/daily/spo2acclimation/{date}',
  garmin_list_vo2_max: '/metrics-service/metrics/maxmet/daily/{start_date}/{end_date}',
  garmin_get_fitness_age: '/fitnessage-service/fitnessage/v2/{date}',
  garmin_get_heart_rate_zones: '/biometric-service/heartRateZones/v2',
  garmin_search_activities: '/activitylist-service/activities/search/activities',
  garmin_get_activity: '/activity-service/activity/{activity_id}',
  garmin_get_activity_workouts: '/activity-service/activity/{activity_id}/workouts',
  garmin_download_activity_file: '/download-service/files/activity/{activity_id}',
  garmin_list_activity_types: '/activity-service/activity/activityTypes/simple',
  garmin_list_wellness_activities: '/wellnessactivity-service/activity/summary/range/{start_date}/{end_date}',
  garmin_list_weigh_ins: '/weight-service/weight/all/{start_date}/{end_date}',
  garmin_get_weight_range: '/weight-service/weight/range/{start_date}/{end_date}',
  garmin_get_weight_goals: '/goal-service/goal/user/effective/weightgoal/{start_date}/{end_date}',
  garmin_get_nutrition_log: '/nutrition-service/food/logs/{date}',
  garmin_get_cycle_summary: '/periodichealth-service/menstrualcycle/summary/{date}',
  garmin_get_cycle_day: '/periodichealth-service/menstrualcycle/dayview/{date}',
};

describe('garmin adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('exchanges the personal API key for a bearer token', () => {
    expect(a.slug).toBe('garmin');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('sports');
    expect(a.icon).toBe('garmin');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('LOGIN_TOKEN');
    expect(a.connector.authConfig).toMatchObject({
      loginUrl: LOGIN,
      loginMethod: 'POST',
      loginHeaders: { Authorization: 'ApiKey {{GARMIN_API_KEY}}' },
      tokenTTLSeconds: 86400,
      refreshOn401: true,
      headerName: 'Authorization',
      headerTemplate: 'Bearer ${token}',
    });
    expect(a.connector.authConfig.proactiveRefreshSeconds).toBeLessThan(86400);
    expect(a.requiredEnvVars).toEqual(['GARMIN_API_KEY']);
    expect(a.envVarMeta.GARMIN_API_KEY).toMatchObject({
      secret: true,
      link: 'https://connect.garmin.com/app/settings/personalApiToken',
    });
    const pattern = new RegExp(a.envVarMeta.GARMIN_API_KEY.pattern!);
    expect(pattern.test(ENV.GARMIN_API_KEY)).toBe(true);
    for (const bad of ['', 'ApiKey abc', 'abc ']) expect(pattern.test(bad)).toBe(false);
  });

  it('signs in with the ApiKey header and reads the plain-text token', async () => {
    ok(`${FAKE_JWT}\n`);
    const auth = interpolateDeep(a.connector.authConfig, ENV) as never;
    const bundle = await new LoginTokenService({} as never, config).getToken(auth);
    const login = sent();
    expect(login.method).toBe('POST');
    expect(login.url).toBe(LOGIN);
    expect(header(login, 'Authorization')).toBe(`ApiKey ${ENV.GARMIN_API_KEY}`);
    expect(bundle.token).toBe(FAKE_JWT);
    expect(bundle.expiresAt - Date.now()).toBeLessThanOrEqual(86_400_000);
  });

  it('says plainly that it is for personal, non-commercial use and stays private to its owner', () => {
    for (const text of [a.description, a.prerequisites, a.instructions.slice(0, 1200)]) {
      expect(text).toMatch(/personal, non-commercial use/i);
    }
    for (const text of [a.prerequisites, a.instructions]) expect(text).toMatch(/not for teams, coaching businesses/i);
    expect(a.instructions).toMatch(/keep this connector private to its owner/i);
  });

  it('probes the user settings and explains 401, 403, 404 and rate limits', () => {
    expect(a.probe).toEqual({ tool: 'garmin_get_user_settings', params: {} });
    expect(a.connector.healthcheckPath).toBe(ROUTES.garmin_get_user_settings);
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('maps every tool to its documented path and only reads', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const entry of a.tools) {
      expect([entry.endpointMapping.method, entry.endpointMapping.path]).toEqual(['GET', ROUTES[entry.name]]);
      expect(entry.enabled).toBeUndefined();
      const hints = deriveToolAnnotations({
        name: entry.name,
        connectorType: 'REST',
        endpointMapping: entry.endpointMapping,
        annotations: entry.annotations,
      });
      expect(hints.readOnlyHint).toBe(true);
    }
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^garmin_(get|list|search|download)_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      expect(used(entry)).toEqual(declared);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('names every tool in the instructions, only real ones, and writes no em dashes', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    for (const name of names) expect(a.instructions).toContain(`\`${name}\``);
    for (const text of [a.instructions, ...a.tools.map((entry) => entry.description), ...Object.values(a.verifyHints).map(String)]) {
      for (const [name] of text.matchAll(/\bgarmin_[a-z0-9_]+/g)) expect(names).toContain(name);
      expect(text).not.toMatch(/\u2014/);
    }
  });

  it('sends dates in the path or the query, with the bearer token', async () => {
    ok({ data: [] });
    await call('garmin_list_daily_summaries', { start_date: '2026-11-01', end_date: '2026-11-30' });
    expect(sent().url).toBe(`${BASE}/usersummary-service/v2/dailysummaries`);
    expect(sent().params).toEqual({ startDate: '2026-11-01', endDate: '2026-11-30' });
    expect(header(sent(), 'Authorization')).toBe(`Bearer ${FAKE_JWT}`);

    ok();
    await call('garmin_list_hrv_summaries', { start_date: '2026-11-01', end_date: '2026-11-30' });
    expect(sent().url).toBe(`${BASE}/hrv-service/hrv/daily/2026-11-01/2026-11-30`);

    ok();
    await call('garmin_get_daily_sleep', { date: '2026-11-02' });
    expect(sent().params).toEqual({ date: '2026-11-02' });

    const day = new RegExp(tool('garmin_get_daily_sleep').parameters.properties!.date.pattern!);
    expect(day.test('2026-11-02')).toBe(true);
    for (const bad of ['02.11.2026', 'yesterday', '2026-11-02/../x']) expect(day.test(bad)).toBe(false);
  });

  it('searches activities with small pages and leaves out profile images and likes', async () => {
    ok([]);
    await call('garmin_search_activities', { start_date: '2026-11-01', activity_type: 'running', min_distance: 10000 });
    expect(sent().url).toBe(`${BASE}/activitylist-service/activities/search/activities`);
    expect(sent().params).toEqual({ startDate: '2026-11-01', activityType: 'running', minDistance: 10000, start: 0, limit: 20 });
    const exclude = tool('garmin_search_activities').responseMapping!.transform!.exclude!;
    expect(exclude).toEqual(expect.arrayContaining(['[*].ownerFullName', '[*].activityLikeAuthors']));
    expect(exclude).not.toContain('[*].activityId');
  });

  it('downloads the original file as a binary answer', () => {
    const entry = tool('garmin_download_activity_file');
    expect(entry.responseMapping!.binary).toEqual({ maxBytes: 10485760 });
    expect(entry.endpointMapping.headers!.Accept).toContain('application/zip');
  });
});

// Opt-in: RUN_GARMIN_LIVE=1. The first test needs no account; the reads need
// your own GARMIN_API_KEY. Nothing is written.
const live = process.env.RUN_GARMIN_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('garmin: live', () => {
  const token = async (key: string) =>
    liveFetch.post(LOGIN, {}, { headers: { Authorization: `ApiKey ${key}`, Accept: '*/*' }, validateStatus: () => true });

  it('refuses a wrong key and a wrong token', async () => {
    expect((await token('not-a-key')).status).toBe(401);
    const refused = await liveFetch.get(`${BASE}${ROUTES.garmin_get_user_settings}`, {
      headers: { Authorization: 'Bearer not-a-token' },
      validateStatus: () => true,
    });
    expect(refused.status).toBe(401);
  }, 30000);

  (process.env.GARMIN_API_KEY ? it : it.skip)('reads the user settings and a week of daily summaries', async () => {
    const login = await token(process.env.GARMIN_API_KEY!);
    expect(login.status).toBe(200);
    const headers = { Authorization: `Bearer ${String(login.data).trim()}`, Accept: 'application/json' };
    const settings = await liveFetch.get(`${BASE}${ROUTES.garmin_get_user_settings}`, { headers, validateStatus: () => true });
    expect(settings.status).toBe(200);
    expect(typeof settings.data.displayName).toBe('string');
    const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
    const week = await liveFetch.get(`${BASE}${ROUTES.garmin_list_daily_summaries}`, {
      headers,
      params: { startDate: iso(7), endDate: iso(1) },
      validateStatus: () => true,
    });
    expect(week.status).toBe(200);
    expect(Array.isArray(week.data.data)).toBe(true);
  }, 30000);
});
