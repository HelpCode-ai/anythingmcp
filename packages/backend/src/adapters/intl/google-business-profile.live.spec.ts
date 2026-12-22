import axios from 'axios';
import * as adapter from './google-business-profile.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Google Business Profile adapter (Account Management v1, Business Information
 * v1, Verifications v1, Business Profile Performance v1, and the v4 API for
 * reviews, posts and media).
 *
 * Static checks always run: Google OAuth 2.0 with the user's own client and
 * the business.manage scope, every tool's method and URL as in Google's
 * reference, the set of tools installed switched off, the public-reply notice,
 * and the hint for a Cloud project Google has not approved yet (quota 0).
 * https://developers.google.com/my-business/reference/rest
 * https://developers.google.com/my-business/content/prereqs
 *
 * Live checks run only with RUN_GOOGLE_BUSINESS_PROFILE_LIVE=1. Without a
 * token they confirm that every API host refuses an unauthenticated call.
 * With GOOGLE_BUSINESS_PROFILE_ACCESS_TOKEN (an OAuth access token with the
 * business.manage scope, from an approved Cloud project) they list the
 * accounts and the locations of the first one. Reads only.
 *
 *   RUN_GOOGLE_BUSINESS_PROFILE_LIVE=1 GOOGLE_BUSINESS_PROFILE_ACCESS_TOKEN=ya29... \
 *     npx jest src/adapters/intl/google-business-profile.live.spec.ts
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
  };
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  aliases: string[];
  instructions: string;
  prerequisites: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, string>;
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
const P = 'google_business_profile_';
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === P + name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const annotationsOf = (entry: Tool) =>
  deriveToolAnnotations({ name: entry.name, connectorType: 'REST', endpointMapping: entry.endpointMapping, annotations: entry.annotations });
const used = (entry: Tool) => {
  const m = entry.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/\{(\w+)\}/g)) out.add(p);
  for (const v of [...Object.values(m.queryParams ?? {}), ...Object.values(m.bodyMapping ?? {})]) {
    if (typeof v === 'string' && /^\$\w+$/.test(v)) out.add(v.slice(1));
  }
  return out;
};

const ENV: Record<string, string> = {
  GOOGLE_CLIENT_ID: '1234567890-abcdefghij.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'GOCSPX-test-secret-0123456789',
};
const ACCOUNTS = 'https://mybusinessaccountmanagement.googleapis.com';
const INFO = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const V4 = 'https://mybusiness.googleapis.com/v4';
const PERFORMANCE = 'https://businessprofileperformance.googleapis.com/v1';
const VERIFICATIONS = 'https://mybusinessverifications.googleapis.com/v1';

const call = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  const engine = new RestEngine(
    { getAccessToken: jest.fn().mockResolvedValue('test-token') } as unknown as OAuth2TokenService,
    {} as LoginTokenService,
  );
  return engine.execute(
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
const ok = () => mockedAxios.mockResolvedValueOnce({ status: 200, data: {}, headers: {} });
const header = (req: { headers: Record<string, string> }, name: string) =>
  Object.entries(req.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

// Method and URL of every tool, as in Google's reference.
const L = '/accounts/{account_id}/locations/{location_id}';
const ROUTES: Record<string, [string, string]> = {
  list_accounts: ['GET', '/v1/accounts'],
  get_account: ['GET', '/v1/accounts/{account_id}'],
  list_location_admins: ['GET', '/v1/locations/{location_id}/admins'],
  list_locations: ['GET', `${INFO}/accounts/{account_id}/locations`],
  get_location: ['GET', `${INFO}/locations/{location_id}`],
  get_location_google_updates: ['GET', `${INFO}/locations/{location_id}:getGoogleUpdated`],
  get_location_attributes: ['GET', `${INFO}/locations/{location_id}/attributes`],
  search_categories: ['GET', `${INFO}/categories`],
  update_location: ['PATCH', `${INFO}/locations/{location_id}`],
  get_verification_state: ['GET', `${VERIFICATIONS}/locations/{location_id}/VoiceOfMerchantState`],
  list_reviews: ['GET', `${V4}${L}/reviews`],
  get_review: ['GET', `${V4}${L}/reviews/{review_id}`],
  batch_get_reviews: ['POST', `${V4}/accounts/{account_id}/locations:batchGetReviews`],
  reply_to_review: ['PUT', `${V4}${L}/reviews/{review_id}/reply`],
  delete_review_reply: ['DELETE', `${V4}${L}/reviews/{review_id}/reply`],
  get_daily_metrics: ['GET', `${PERFORMANCE}/locations/{location_id}:fetchMultiDailyMetricsTimeSeries`],
  list_search_keywords: ['GET', `${PERFORMANCE}/locations/{location_id}/searchkeywords/impressions/monthly`],
  list_posts: ['GET', `${V4}${L}/localPosts`],
  get_post: ['GET', `${V4}${L}/localPosts/{post_id}`],
  create_post: ['POST', `${V4}${L}/localPosts`],
  update_post: ['PATCH', `${V4}${L}/localPosts/{post_id}`],
  delete_post: ['DELETE', `${V4}${L}/localPosts/{post_id}`],
  list_media: ['GET', `${V4}${L}/media`],
  list_customer_media: ['GET', `${V4}${L}/media/customers`],
};
const SWITCHED_OFF = ['create_post', 'delete_post', 'delete_review_reply', 'update_location', 'update_post'];
const IDS = { account_id: '111', location_id: '222' };

describe('google-business-profile adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it("signs in with the user's own Google OAuth client", () => {
    expect(a.slug).toBe('google-business-profile');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('analytics');
    expect(a.icon).toBe('google-business-profile');
    expect(a.aliases).toEqual(expect.arrayContaining(['Google My Business', 'GMB', 'Google Reviews']));
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(ACCOUNTS);
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      clientId: '{{GOOGLE_CLIENT_ID}}',
      clientSecret: '{{GOOGLE_CLIENT_SECRET}}',
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&prompt=consent',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: 'https://www.googleapis.com/auth/business.manage',
    });
    expect(a.requiredEnvVars).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']);
    expect(a.envVarMeta.GOOGLE_CLIENT_SECRET).toMatchObject({ secret: true });
    for (const name of a.requiredEnvVars) expect(new RegExp(a.envVarMeta[name].pattern!).test(ENV[name])).toBe(true);
  });

  it('explains the project approval in the setup and in the hint for a quota of 0', () => {
    expect(a.probe).toEqual({ tool: `${P}list_accounts`, params: {} });
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    for (const text of [a.instructions, a.prerequisites, a.verifyHints.rate_limited]) {
      expect(text).toContain('https://support.google.com/business/contact/api_default');
      expect(text).toContain('Application for Basic API Access');
      expect(text).toContain('14 days');
    }
    expect(a.verifyHints.rate_limited).toMatch(/not approved/);
    expect(tool('list_accounts').description).toMatch(/429/);
  });

  it('maps every tool to its documented method and URL', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).map((name) => P + name).sort());
    for (const [name, route] of Object.entries(ROUTES)) {
      const m = tool(name).endpointMapping;
      expect([m.method, m.path]).toEqual(route);
    }
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^google_business_profile_[a-z_]+$/);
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

  it('installs deletes, posts and location edits switched off and keeps the review reply on', () => {
    const off = a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name);
    expect(off.sort()).toEqual(SWITCHED_OFF.map((name) => P + name));
    for (const name of SWITCHED_OFF) expect(tool(name).description).toMatch(/installed switched off/i);
    for (const entry of a.tools) {
      const writes = entry.enabled === false || entry.name === `${P}reply_to_review`;
      expect(annotationsOf(entry).readOnlyHint === true).toBe(!writes);
    }
    const reply = tool('reply_to_review');
    expect(reply.enabled).toBeUndefined();
    expect(reply.description).toMatch(/PUBLIC/);
    expect(reply.description).toMatch(/explicit approval/);
  });

  it('names every tool in the instructions, only real ones, and writes no em dashes', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    for (const name of names) expect(a.instructions).toContain(`\`${name}\``);
    for (const text of [a.instructions, ...a.tools.map((entry) => entry.description), ...Object.values(a.verifyHints)]) {
      for (const [name] of text.matchAll(/\bgoogle_business_profile_[a-z_]+/g)) expect(names).toContain(name);
      expect(text).not.toMatch(/\u2014/);
    }
  });

  it('lists accounts and locations, always with a read mask', async () => {
    ok();
    await call('list_accounts', {});
    expect(sent().url).toBe(`${ACCOUNTS}/v1/accounts`);
    expect(sent().params).toEqual({ pageSize: 20 });
    expect(header(sent(), 'Authorization')).toBe('Bearer test-token');

    ok();
    await call('list_locations', { account_id: '111' });
    expect(sent().url).toBe(`${INFO}/accounts/111/locations`);
    expect(sent().params.readMask).toMatch(/^name,title,/);
    expect(sent().params.readMask).not.toMatch(/\s/);

    const account = new RegExp(tool('list_locations').parameters.properties!.account_id.pattern!);
    for (const good of ['111', '-']) expect(account.test(good)).toBe(true);
    for (const bad of ['accounts/111', '', '../1']) expect(account.test(bad)).toBe(false);
  });

  it('reads reviews of one location and of several', async () => {
    ok();
    await call('list_reviews', { ...IDS, order_by: 'rating' });
    expect(sent().url).toBe(`${V4}/accounts/111/locations/222/reviews`);
    expect(sent().params).toEqual({ orderBy: 'rating', pageSize: 50 });

    ok();
    await call('batch_get_reviews', { account_id: '111', location_names: ['accounts/111/locations/222'] });
    expect(sent().url).toBe(`${V4}/accounts/111/locations:batchGetReviews`);
    expect(sent().data).toEqual({ locationNames: ['accounts/111/locations/222'], pageSize: 50 });
  });

  it('replies to a review with the comment only', async () => {
    ok();
    await call('reply_to_review', { ...IDS, review_id: 'AbC-1_2', comment: 'Thank you for your visit!' });
    expect(String(sent().method).toUpperCase()).toBe('PUT');
    expect(sent().url).toBe(`${V4}/accounts/111/locations/222/reviews/AbC-1_2/reply`);
    expect(sent().data).toEqual({ comment: 'Thank you for your visit!' });
  });

  it('asks for daily metrics and keywords with the dotted date fields', async () => {
    ok();
    await call('get_daily_metrics', {
      location_id: '222',
      metrics: ['CALL_CLICKS', 'WEBSITE_CLICKS'],
      start_year: 2026, start_month: 11, start_day: 1,
      end_year: 2026, end_month: 11, end_day: 30,
    });
    expect(sent().url).toBe(`${PERFORMANCE}/locations/222:fetchMultiDailyMetricsTimeSeries`);
    expect(sent().params).toEqual({
      dailyMetrics: ['CALL_CLICKS', 'WEBSITE_CLICKS'],
      'dailyRange.startDate.year': 2026, 'dailyRange.startDate.month': 11, 'dailyRange.startDate.day': 1,
      'dailyRange.endDate.year': 2026, 'dailyRange.endDate.month': 11, 'dailyRange.endDate.day': 30,
    });

    ok();
    await call('list_search_keywords', { location_id: '222', start_year: 2026, start_month: 9, end_year: 2026, end_month: 11 });
    expect(sent().params).toEqual({
      'monthlyRange.startMonth.year': 2026, 'monthlyRange.startMonth.month': 9,
      'monthlyRange.endMonth.year': 2026, 'monthlyRange.endMonth.month': 11,
      pageSize: 100,
    });
  });

  it('sends only the given fields when a post or a location is changed', async () => {
    ok();
    await call('create_post', { ...IDS, summary: 'We are open on Sunday.' });
    expect(sent().data).toEqual({ topicType: 'STANDARD', summary: 'We are open on Sunday.' });

    ok();
    await call('update_location', { location_id: '222', update_mask: 'websiteUri', website_uri: 'https://example.com', validate_only: true });
    expect(String(sent().method).toUpperCase()).toBe('PATCH');
    expect(sent().url).toBe(`${INFO}/locations/222`);
    expect(sent().params).toEqual({ updateMask: 'websiteUri', validateOnly: true });
    expect(sent().data).toEqual({ websiteUri: 'https://example.com' });
  });
});

// Opt-in: RUN_GOOGLE_BUSINESS_PROFILE_LIVE=1. The first test needs no account;
// the reads need GOOGLE_BUSINESS_PROFILE_ACCESS_TOKEN. Nothing is written.
const live = process.env.RUN_GOOGLE_BUSINESS_PROFILE_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('google-business-profile: live', () => {
  it.each([
    [`${ACCOUNTS}/v1/accounts`],
    [`${INFO}/accounts/1/locations?readMask=name`],
    [`${V4}/accounts/1/locations/1/reviews`],
    [`${VERIFICATIONS}/locations/1/VoiceOfMerchantState`],
    [`${PERFORMANCE}/locations/1/searchkeywords/impressions/monthly`],
  ])('refuses %s without a token', async (url) => {
    expect((await liveFetch.get(url, { validateStatus: () => true })).status).toBe(401);
  }, 30000);

  const token = process.env.GOOGLE_BUSINESS_PROFILE_ACCESS_TOKEN;
  (token ? it : it.skip)('lists the accounts and the locations of the first one', async () => {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const accounts = await liveFetch.get(`${ACCOUNTS}/v1/accounts`, { headers, validateStatus: () => true });
    expect(accounts.status).toBe(200);
    const first = (accounts.data.accounts ?? [])[0] as { name: string } | undefined;
    if (!first) return;
    expect(first.name).toMatch(/^accounts\/\d+$/);
    const locations = await liveFetch.get(`${INFO}/${first.name}/locations`, {
      headers,
      params: { readMask: 'name,title', pageSize: 5 },
      validateStatus: () => true,
    });
    expect(locations.status).toBe(200);
  }, 30000);
});
