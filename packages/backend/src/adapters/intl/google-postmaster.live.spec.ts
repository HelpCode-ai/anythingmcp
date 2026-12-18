import axios from 'axios';
import * as adapter from './google-postmaster.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Google Postmaster Tools adapter (Gmail Postmaster Tools API v2).
 *
 * Static checks always run: Google OAuth 2.0 with the two read scopes
 * (postmaster.traffic.readonly for statistics and compliance,
 * postmaster.domain for the domain list), every tool's method and path as in
 * the v2 discovery document, read-only hints on the two query POSTs, and the
 * request body of domainStats:query (metric definitions, a date range, the
 * granularity and the page size).
 * https://developers.google.com/workspace/gmail/postmaster/reference/rest
 *
 * Live checks run only with RUN_GOOGLE_POSTMASTER_LIVE=1. Without a token
 * they confirm that the API refuses an unauthenticated call. With
 * GOOGLE_POSTMASTER_ACCESS_TOKEN (an OAuth access token with the scopes
 * above, e.g. from the OAuth 2.0 Playground) they list the domains and read
 * the compliance status of the first one. Reads only.
 *
 *   RUN_GOOGLE_POSTMASTER_LIVE=1 GOOGLE_POSTMASTER_ACCESS_TOKEN=ya29... \
 *     npx jest src/adapters/intl/google-postmaster.live.spec.ts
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
    bodyEncoding?: string;
    headers?: Record<string, string>;
    staticResponse?: string;
  };
  responseMapping?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  instructions: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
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

const ENV: Record<string, string> = {
  GOOGLE_CLIENT_ID: '1234567890-abcdefghij.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'GOCSPX-test-secret-0123456789',
};
const BASE = 'https://gmailpostmastertools.googleapis.com';

const engine = () =>
  new RestEngine(
    { getAccessToken: jest.fn().mockResolvedValue('test-token') } as unknown as OAuth2TokenService,
    {} as LoginTokenService,
  );
const call = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  return engine().execute(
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

// Method and path of every tool, as in the v2 discovery document.
const ROUTES: Record<string, [string, string]> = {
  google_postmaster_playbook: ['static', '/'],
  google_postmaster_list_domains: ['GET', '/v2/domains'],
  google_postmaster_get_domain: ['GET', '/v2/domains/{domain}'],
  google_postmaster_get_compliance_status: ['GET', '/v2/domains/{domain}/complianceStatus'],
  google_postmaster_query_domain_stats: ['POST', '/v2/domains/{domain}/domainStats:query'],
  google_postmaster_batch_query_domain_stats: ['POST', '/v2/domainStats:batchQuery'],
};

describe('google-postmaster adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('signs in with Google OAuth 2.0 and asks only for the read scopes', () => {
    expect(a.slug).toBe('google-postmaster');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('email');
    expect(a.icon).toBe('google-postmaster');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      clientId: '{{GOOGLE_CLIENT_ID}}',
      clientSecret: '{{GOOGLE_CLIENT_SECRET}}',
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&prompt=consent',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: 'https://www.googleapis.com/auth/postmaster.traffic.readonly https://www.googleapis.com/auth/postmaster.domain',
    });
    expect(a.connector.healthcheckPath).toBe('/v2/domains');
    expect(a.requiredEnvVars).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']);
    expect(a.envVarMeta.GOOGLE_CLIENT_SECRET).toMatchObject({ secret: true });
    for (const name of a.requiredEnvVars) {
      const pattern = a.envVarMeta[name].pattern;
      if (pattern) expect(new RegExp(pattern).test(ENV[name])).toBe(true);
    }
  });

  it('probes the domain list and explains 401, 403, 404 and rate limits', () => {
    expect(a.probe).toEqual({ tool: 'google_postmaster_list_domains', params: {} });
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('maps every tool to its documented method and path', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const entry of a.tools) {
      expect([entry.endpointMapping.method, entry.endpointMapping.path]).toEqual(ROUTES[entry.name]);
    }
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^google_postmaster_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('is read-only throughout, the two query POSTs included', () => {
    expect(a.tools.filter((entry) => entry.enabled === false)).toEqual([]);
    for (const entry of a.tools) expect(annotationsOf(entry).readOnlyHint).toBe(true);
    const domain = new RegExp(tool('google_postmaster_get_domain').parameters.properties!.domain.pattern!);
    for (const good of ['example.com', 'mail.example.co.uk']) expect(domain.test(good)).toBe(true);
    for (const bad of ['domains/example.com', 'example', '../x', 'example.com/']) expect(domain.test(bad)).toBe(false);
  });

  it('names every tool in the instructions and only real tools in the playbook', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/\u2014/);
    const playbook = tool('google_postmaster_playbook').endpointMapping.staticResponse!;
    const mentioned = [...playbook.matchAll(/\bgoogle_postmaster_[a-z_]+/g)].map((m) => m[0]);
    expect(mentioned.length).toBeGreaterThan(3);
    for (const name of mentioned) expect(names).toContain(name);
  });

  it('lists domains with the bearer token and the default page size', async () => {
    ok();
    await call('google_postmaster_list_domains', {});
    const req = sent();
    expect(req.url).toBe(`${BASE}/v2/domains`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(header(req, 'Authorization')).toBe('Bearer test-token');
    expect(req.params).toEqual({ pageSize: 200 });

    ok();
    await call('google_postmaster_get_compliance_status', { domain: 'example.com' });
    expect(sent().url).toBe(`${BASE}/v2/domains/example.com/complianceStatus`);
  });

  it('queries domain statistics with metric definitions and one date range', async () => {
    const metrics = [
      { name: 'spam', baseMetric: { standardMetric: 'SPAM_RATE' } },
      { name: 'dkim', baseMetric: { standardMetric: 'AUTH_SUCCESS_RATE' }, filter: 'auth_type = "dkim"' },
    ];
    ok();
    await call('google_postmaster_query_domain_stats', {
      domain: 'example.com',
      metrics,
      start_date: { year: 2026, month: 11, day: 1 },
      end_date: { year: 2026, month: 11, day: 30 },
    });
    const req = sent();
    expect(String(req.method).toUpperCase()).toBe('POST');
    expect(req.url).toBe(`${BASE}/v2/domains/example.com/domainStats:query`);
    expect(req.data).toEqual({
      metricDefinitions: metrics,
      timeQuery: { dateRanges: { dateRanges: [{ start: { year: 2026, month: 11, day: 1 }, end: { year: 2026, month: 11, day: 30 } }] } },
      aggregationGranularity: 'DAILY',
      pageSize: 200,
    });

    const requests = [{ parent: 'domains/example.com', metricDefinitions: metrics }];
    ok();
    await call('google_postmaster_batch_query_domain_stats', { requests });
    expect(sent().url).toBe(`${BASE}/v2/domainStats:batchQuery`);
    expect(sent().data).toEqual({ requests });
  });
});

// Opt-in: RUN_GOOGLE_POSTMASTER_LIVE=1. The first test needs no account; the
// reads need GOOGLE_POSTMASTER_ACCESS_TOKEN. Nothing is written.
const live = process.env.RUN_GOOGLE_POSTMASTER_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('google-postmaster: live', () => {
  it('refuses a call without a token', async () => {
    const refused = await liveFetch.get(`${BASE}/v2/domains`, { validateStatus: () => true });
    expect(refused.status).toBe(401);
  });

  it('lists the domains and reads the compliance status of the first one', async () => {
    const token = process.env.GOOGLE_POSTMASTER_ACCESS_TOKEN;
    if (!token) throw new Error('Set GOOGLE_POSTMASTER_ACCESS_TOKEN for the live reads');
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const domains = await liveFetch.get(`${BASE}/v2/domains`, { headers, params: { pageSize: 20 }, validateStatus: () => true });
    expect(domains.status).toBe(200);
    const list = (domains.data.domains ?? []) as Array<{ name: string }>;
    if (list.length === 0) return;
    expect(list[0].name).toMatch(/^domains\//);
    const compliance = await liveFetch.get(`${BASE}/v2/${list[0].name}/complianceStatus`, { headers, validateStatus: () => true });
    expect([200, 403, 404]).toContain(compliance.status);
  });
});
