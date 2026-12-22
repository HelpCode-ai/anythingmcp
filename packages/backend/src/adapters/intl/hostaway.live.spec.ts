import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import * as adapter from './hostaway.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { PrismaService } from '../../common/prisma.service';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Hostaway Public API v1 (vacation rental management).
 *
 * Static checks always run: the client-credentials request (account id and
 * API key in the form body, scope general), every path against the published
 * reference (https://api.hostaway.com/documentation), the bracketed list
 * filters, the form body of the financial reports and which tools install
 * switched off. No tool charges or refunds a guest or reads card data.
 *
 * Live part (reads only; without credentials it checks that wrong ones are
 * refused):
 *   RUN_HOSTAWAY_LIVE=1 HOSTAWAY_ACCOUNT_ID=... HOSTAWAY_API_KEY=... \
 *     npx jest src/adapters/intl/hostaway.live.spec.ts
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
    bodyEncoding?: string;
    headers?: Record<string, string>;
  };
  responseMapping?: { transform?: { exclude?: string[] } };
  annotations?: { readOnlyHint?: boolean };
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  description: string;
  instructions: string;
  aliases: string[];
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, string>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers?: Record<string, string> };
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
  for (const v of [...Object.values(m.queryParams ?? {}), ...Object.values(m.bodyMapping ?? {})]) {
    if (typeof v === 'string' && v.startsWith('$')) out.add(v.slice(1));
  }
  return out;
};

const ENV: Record<string, string> = { HOSTAWAY_ACCOUNT_ID: '10638', HOSTAWAY_API_KEY: 'test-secret-0123456789abcdef' };
const OFF = [
  'hostaway_cancel_reservation',
  'hostaway_create_reservation',
  'hostaway_delete_task',
  'hostaway_respond_to_review',
  'hostaway_update_calendar',
];
/** POST endpoints that only calculate or report. */
const POST_READS = ['hostaway_get_price_quote', 'hostaway_report_listings', 'hostaway_report_reservations'];
const BASE = 'https://api.hostaway.com/v1';

const call = (name: string, params: Record<string, unknown>) => {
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
    } as never,
    endpointMapping,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (status = 200) => mockedAxios.mockResolvedValueOnce({ status, data: {}, headers: {} });
const method = () => String(sent().method).toUpperCase();
const header = (name: string) =>
  Object.entries(sent().headers as Record<string, string>).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

describe('hostaway adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('uses client credentials with the account id and the general scope', () => {
    expect(a.slug).toBe('hostaway');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('travel');
    expect(a.icon).toBe('hostaway');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://api.hostaway.com');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      grant: 'client_credentials',
      clientId: '{{HOSTAWAY_ACCOUNT_ID}}',
      clientSecret: '{{HOSTAWAY_API_KEY}}',
      tokenUrl: 'https://api.hostaway.com/v1/accessTokens',
      tokenAuthMethod: 'client_secret_post',
      scope: 'general',
    });
    expect(a.requiredEnvVars).toEqual(['HOSTAWAY_ACCOUNT_ID', 'HOSTAWAY_API_KEY']);
    expect(a.envVarMeta.HOSTAWAY_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    for (const key of a.requiredEnvVars) expect(new RegExp(a.envVarMeta[key].pattern!).test(ENV[key])).toBe(true);
    expect(new RegExp(a.envVarMeta.HOSTAWAY_ACCOUNT_ID.pattern!).test('me@example.com')).toBe(false);
    expect(a.probe).toEqual({ tool: 'hostaway_list_listings', params: { limit: 1 } });
  });

  it('asks for the token with id, secret, grant and scope in the form body', async () => {
    const service = new OAuth2TokenService(
      {} as PrismaService,
      { get: () => 'test-encryption-key-32-chars!!!!' } as unknown as ConfigService,
    );
    const post = jest
      .spyOn(mockedAxios as unknown as typeof axios, 'post')
      .mockResolvedValue({ data: { access_token: 'eyJ.token', expires_in: 15897600, token_type: 'Bearer' } });
    await expect(service.getAccessToken(interpolateDeep({ ...a.connector.authConfig }, ENV))).resolves.toBe('eyJ.token');
    const [url, body] = post.mock.calls[0] as unknown as [string, string];
    expect(url).toBe('https://api.hostaway.com/v1/accessTokens');
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: 'client_credentials',
      client_id: ENV.HOSTAWAY_ACCOUNT_ID,
      client_secret: ENV.HOSTAWAY_API_KEY,
      scope: 'general',
    });
    post.mockRestore();
  });

  it('prefixes every tool, shares no tool name with another adapter, and maps every argument it declares', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^hostaway_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = Object.keys(entry.parameters.properties ?? {}).sort();
      expect(`${entry.name}:${[...used(entry)].sort().join(',')}`).toBe(`${entry.name}:${declared.join(',')}`);
      for (const req of entry.parameters.required ?? []) expect(declared).toContain(req);
      for (const prop of Object.values(entry.parameters.properties ?? {})) expect(prop.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('names every tool in the instructions and explains 401, 403, 404 and rate limits', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(`\`${entry.name}\``);
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(JSON.stringify(adapter)).not.toMatch(/\u2014/);
  });

  it('marks reads read-only, switches the risky writes off and never touches card or charge endpoints', () => {
    for (const entry of a.tools) {
      const read = entry.endpointMapping.method === 'GET' || POST_READS.includes(entry.name);
      expect(`${entry.name}:${entry.annotations?.readOnlyHint}`).toBe(`${entry.name}:${read}`);
      expect(entry.endpointMapping.path).not.toMatch(/paymentCards|refund|stripe|webhooks/i);
      if (/guestPayments/.test(entry.endpointMapping.path)) expect(entry.endpointMapping.method).toBe('GET');
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(OFF);
    expect(tool('hostaway_list_users').responseMapping?.transform?.exclude).toEqual(['result[*].verificationCode']);
    expect(JSON.stringify(tool('hostaway_create_reservation').endpointMapping)).not.toMatch(/ccNumber|cvc/i);
  });

  it('lists arrivals with the bearer token and the documented filter names', async () => {
    ok();
    await call('hostaway_list_reservations', { arrival_from: '2026-12-01', arrival_to: '2026-12-01', listing_id: 40160, after_id: 12345 });
    expect(method()).toBe('GET');
    expect(sent().url).toBe(`${BASE}/reservations`);
    expect(header('Authorization')).toBe('Bearer test-token');
    expect(sent().params).toEqual({ arrivalStartDate: '2026-12-01', arrivalEndDate: '2026-12-01', listingId: 40160, limit: 25, afterId: 12345 });
  });

  it('sends list filters under their bracketed names, which Hostaway requires', async () => {
    ok();
    await call('hostaway_list_reviews', { listing_ids: [40160, 40161], statuses: ['published'], has_host_reply: false });
    expect(sent().url).toBe(`${BASE}/reviews`);
    expect(sent().params).toEqual({ 'listingMapIds[]': [40160, 40161], 'statuses[]': ['published'], hasHostReply: false, limit: 25, offset: 0 });
    ok();
    await call('hostaway_list_guest_charges', { reservation_ids: [1], types: ['charge'] });
    expect(sent().url).toBe(`${BASE}/guestPayments/charges`);
    expect(sent().params).toEqual({ 'reservationIds[]': [1], 'types[]': ['charge'], limit: 50, offset: 0 });
  });

  it('quotes a price with version 2 and sends a guest message', async () => {
    ok();
    await call('hostaway_get_price_quote', { listing_id: 40160, arrival_date: '2026-12-01', departure_date: '2026-12-05', guests: 2 });
    expect(method()).toBe('POST');
    expect(sent().url).toBe(`${BASE}/listings/40160/calendar/priceDetails`);
    expect(sent().data).toEqual({ startingDate: '2026-12-01', endingDate: '2026-12-05', numberOfGuests: 2, version: 2 });
    ok();
    await call('hostaway_send_message', { conversation_id: 1406, body: 'Hello', communication_type: 'channel' });
    expect(sent().url).toBe(`${BASE}/conversations/1406/messages`);
    expect(sent().data).toEqual({ body: 'Hello', communicationType: 'channel' });
  });

  it('updates a task with only the given fields and cancels with cancelledBy', async () => {
    ok();
    await call('hostaway_update_task', { task_id: 7, title: 'Clean', status: 'completed' });
    expect(method()).toBe('PUT');
    expect(sent().url).toBe(`${BASE}/tasks/7`);
    expect(sent().data).toEqual({ title: 'Clean', status: 'completed' });
    ok();
    await call('hostaway_cancel_reservation', { reservation_id: 9, cancelled_by: 'guest' });
    expect(method()).toBe('PUT');
    expect(sent().url).toBe(`${BASE}/reservations/9/statuses/cancelled`);
    expect(sent().data).toEqual({ cancelledBy: 'guest' });
  });

  it('posts the financial reports as a form with indexed lists and JSON output', async () => {
    ok();
    await call('hostaway_report_reservations', { from_date: '2026-11-01', to_date: '2026-11-30', listing_ids: [123, 124] });
    expect(sent().url).toBe(`${BASE}/finance/report/consolidated`);
    const form = (sent().data as { getBuffer: () => Buffer }).getBuffer().toString('utf8');
    const field = (name: string) => form.split(`name="${name}"`)[1]?.split('\r\n')[2];
    expect(field('listingMapIds[0]')).toBe('123');
    expect(field('listingMapIds[1]')).toBe('124');
    expect(field('fromDate')).toBe('2026-11-01');
    expect(field('dateType')).toBe('arrivalDate');
    expect(field('format')).toBe('json');
    expect(field('sortBy')).toBeUndefined();
  });
});

const live = process.env.RUN_HOSTAWAY_LIVE === '1';
const http = mockedAxios.__actual;
(live ? describe : describe.skip)('Hostaway: live', () => {
  const token = (id: string, secret: string) =>
    http.post(
      `${BASE}/accessTokens`,
      new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret, scope: 'general' }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, validateStatus: () => true },
    );

  it('refuses wrong client credentials', async () => {
    expect((await token('1', 'not-a-secret')).status).toBe(401);
  }, 60_000);

  const id = process.env.HOSTAWAY_ACCOUNT_ID;
  const secret = process.env.HOSTAWAY_API_KEY;
  (id && secret ? it : it.skip)('reads listings, reservations and tasks', async () => {
    const auth = await token(id!, secret!);
    expect(auth.status).toBe(200);
    // A new token is valid one second after it was issued.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    for (const path of ['listings', 'reservations', 'tasks']) {
      const res = await http.get(`${BASE}/${path}`, {
        params: { limit: 1 },
        headers: { Authorization: `Bearer ${auth.data.access_token}` },
        validateStatus: () => true,
      });
      expect(`${path}:${res.status}`).toBe(`${path}:200`);
      expect(res.data.status).toBe('success');
    }
  }, 60_000);
});
