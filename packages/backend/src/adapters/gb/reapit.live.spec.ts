import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import * as adapter from './reapit.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { PrismaService } from '../../common/prisma.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Reapit Foundations Platform API adapter.
 *
 * Static checks always run: the Reapit Connect client-credentials token
 * request (client id and secret as Basic auth at connect.reapit.cloud), the
 * reapit-customer and api-version headers on every call, every tool's method
 * and path against the public OpenAPI document at
 * https://platform.reapit.cloud/docs, the If-Match ETag on every PATCH, the
 * write bodies and the Location header on creates. Nothing deletes.
 * https://foundations-documentation.reapit.cloud/api/api-documentation
 *
 * Live checks run only with RUN_REAPIT_LIVE=1. Without credentials they
 * confirm the token endpoint refuses wrong credentials; with REAPIT_CLIENT_ID,
 * REAPIT_CLIENT_SECRET and REAPIT_CUSTOMER_ID (SBOX for the sandbox) they read
 * one page of properties and negotiators. Reads only.
 *
 *   RUN_REAPIT_LIVE=1 REAPIT_CLIENT_ID=... REAPIT_CLIENT_SECRET=... REAPIT_CUSTOMER_ID=SBOX \
 *     npx jest src/adapters/gb/reapit.live.spec.ts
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
    exposeHeaders?: string[];
  };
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
  REAPIT_CLIENT_ID: '6qe0mfh1ar4b5l9u7r2k3j8s1d',
  REAPIT_CLIENT_SECRET: 'test-secret-value-0123456789abcdef0123',
  REAPIT_CUSTOMER_ID: 'SBOX',
};
const BASE = 'https://platform.reapit.cloud';

const engine = () =>
  new RestEngine(
    { getAccessToken: jest.fn().mockResolvedValue('test-token') } as unknown as OAuth2TokenService,
    {} as LoginTokenService,
  );
const prepare = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  return {
    config: {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, ENV),
      headers: cfg.headers,
    } as never,
    endpointMapping,
    params: { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  };
};
const call = (name: string, params: Record<string, unknown>) => {
  const p = prepare(name, params);
  return engine().execute(p.config, p.endpointMapping, p.params);
};
const callWithMeta = (name: string, params: Record<string, unknown>) => {
  const p = prepare(name, params);
  return engine().executeWithMeta(p.config, p.endpointMapping, p.params);
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (status = 200, headers: Record<string, string> = {}) =>
  mockedAxios.mockResolvedValueOnce({ status, data: {}, headers });
const header = (req: { headers: Record<string, string> }, name: string) =>
  Object.entries(req.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

// Method and path of every tool, as in https://platform.reapit.cloud/docs.
const ROUTES: Record<string, [string, string]> = {
  reapit_list_properties: ['GET', '/properties/'],
  reapit_get_property: ['GET', '/properties/{property_id}'],
  reapit_update_property: ['PATCH', '/properties/{property_id}'],
  reapit_list_property_certificates: ['GET', '/properties/{property_id}/certificates'],
  reapit_list_certificates: ['GET', '/certificates/'],
  reapit_list_tenancies: ['GET', '/tenancies/'],
  reapit_get_tenancy: ['GET', '/tenancies/{tenancy_id}'],
  reapit_list_tenancy_relationships: ['GET', '/tenancies/{tenancy_id}/relationships'],
  reapit_list_tenancy_checks: ['GET', '/tenancies/{tenancy_id}/checks'],
  reapit_update_tenancy: ['PATCH', '/tenancies/{tenancy_id}'],
  reapit_list_landlords: ['GET', '/landlords/'],
  reapit_get_landlord: ['GET', '/landlords/{landlord_id}'],
  reapit_list_vendors: ['GET', '/vendors/'],
  reapit_list_applicants: ['GET', '/applicants/'],
  reapit_get_applicant: ['GET', '/applicants/{applicant_id}'],
  reapit_update_applicant: ['PATCH', '/applicants/{applicant_id}'],
  reapit_list_contacts: ['GET', '/contacts/'],
  reapit_get_contact: ['GET', '/contacts/{contact_id}'],
  reapit_list_contact_relationships: ['GET', '/contacts/{contact_id}/relationships'],
  reapit_list_negotiators: ['GET', '/negotiators/'],
  reapit_get_negotiator: ['GET', '/negotiators/{negotiator_id}'],
  reapit_list_offices: ['GET', '/offices/'],
  reapit_list_areas: ['GET', '/areas/'],
  reapit_list_appointments: ['GET', '/appointments/'],
  reapit_get_appointment: ['GET', '/appointments/{appointment_id}'],
  reapit_list_tasks: ['GET', '/tasks/'],
  reapit_get_task: ['GET', '/tasks/{task_id}'],
  reapit_create_task: ['POST', '/tasks/'],
  reapit_update_task: ['PATCH', '/tasks/{task_id}'],
  reapit_list_journal_entries: ['GET', '/journalEntries/'],
  reapit_create_journal_entry: ['POST', '/journalEntries/'],
  reapit_list_enquiries: ['GET', '/enquiries/'],
  reapit_list_documents: ['GET', '/documents/'],
  reapit_list_offers: ['GET', '/offers/'],
  reapit_list_configuration: ['GET', '/configuration/{kind}'],
};

describe('reapit adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('uses Reapit Connect client credentials and sends the customer and API version on every call', () => {
    expect(a.slug).toBe('reapit');
    expect(a.region).toBe('gb');
    expect(a.category).toBe('real-estate');
    expect(a.icon).toBe('reapit');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      grant: 'client_credentials',
      clientId: '{{REAPIT_CLIENT_ID}}',
      clientSecret: '{{REAPIT_CLIENT_SECRET}}',
      tokenUrl: 'https://connect.reapit.cloud/token',
      tokenAuthMethod: 'client_secret_basic',
    });
    expect(a.connector.headers).toMatchObject({
      'api-version': '2020-01-31',
      'reapit-customer': '{{REAPIT_CUSTOMER_ID}}',
    });
    expect(a.requiredEnvVars).toEqual(['REAPIT_CLIENT_ID', 'REAPIT_CLIENT_SECRET', 'REAPIT_CUSTOMER_ID']);
    expect(a.envVarMeta.REAPIT_CLIENT_SECRET).toMatchObject({ kind: 'credential', secret: true });
    for (const name of a.requiredEnvVars) expect(new RegExp(a.envVarMeta[name].pattern!).test(ENV[name])).toBe(true);
    for (const id of ['SBOX', 'RES-GRTA', 'RPT']) expect(new RegExp(a.envVarMeta.REAPIT_CUSTOMER_ID.pattern!).test(id)).toBe(true);
    for (const bad of ['', 'has space', 'https://x']) expect(new RegExp(a.envVarMeta.REAPIT_CUSTOMER_ID.pattern!).test(bad)).toBe(false);
  });

  it('asks for the token with Basic auth and grant_type only in the form body', async () => {
    const service = new OAuth2TokenService(
      {} as PrismaService,
      { get: () => 'test-encryption-key-32-chars!!!!' } as unknown as ConfigService,
    );
    const post = jest
      .spyOn(mockedAxios as unknown as typeof axios, 'post')
      .mockResolvedValue({ data: { access_token: 'eyJ.token', expires_in: 3600, token_type: 'Bearer' } });
    await expect(service.getAccessToken(interpolateDeep({ ...a.connector.authConfig }, ENV))).resolves.toBe('eyJ.token');
    const [url, body, options] = post.mock.calls[0] as unknown as [string, string, { headers: Record<string, string> }];
    expect(url).toBe('https://connect.reapit.cloud/token');
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({ grant_type: 'client_credentials' });
    expect(options.headers.Authorization).toBe(
      `Basic ${Buffer.from(`${ENV.REAPIT_CLIENT_ID}:${ENV.REAPIT_CLIENT_SECRET}`).toString('base64')}`,
    );
    post.mockRestore();
  });

  it('probes one property and explains 401, 403, 404, 412 and rate limits', () => {
    expect(a.probe).toEqual({ tool: 'reapit_list_properties', params: { page_size: 1 } });
    for (const key of ['401', '403', '404', '412', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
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
    for (const name of mine) expect(name).toMatch(/^reapit_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    const envNames = new Set([...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]);
    for (const entry of a.tools) {
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg) || envNames.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('marks reads read-only, sends If-Match on every PATCH, returns Location on creates and never deletes', () => {
    for (const entry of a.tools) {
      const m = entry.endpointMapping;
      expect(annotationsOf(entry).readOnlyHint).toBe(m.method === 'GET');
      expect(m.method).not.toBe('DELETE');
      expect(entry.enabled).not.toBe(false);
      if (m.method === 'PATCH') {
        expect(m.headers).toEqual({ 'If-Match': '$etag' });
        expect(entry.parameters.required).toContain('etag');
        expect(m.bodyMapping?.__merge).toBe('$changes');
      }
      if (m.method === 'POST') expect(m.exposeHeaders).toEqual(['location']);
    }
    expect(tool('reapit_create_task').parameters.required!.sort()).toEqual(['recipient_id', 'recipient_type', 'sender_id', 'text']);
    expect(tool('reapit_create_journal_entry').parameters.required).toEqual(['description']);
  });

  it('caps page_size at 100 with the documented default of 25', () => {
    for (const entry of a.tools) {
      const size = entry.parameters.properties?.page_size as { maximum?: number; default?: number } | undefined;
      if (!size) continue;
      expect(size.maximum).toBe(100);
      expect(size.default).toBe(25);
      expect(entry.endpointMapping.queryParams).toMatchObject({ pageSize: '$page_size', pageNumber: '$page_number' });
    }
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/—/);
    expect(a.instructions.length).toBeGreaterThanOrEqual(800);
  });

  it('lists properties with the bearer token, customer header and repeated array filters', async () => {
    ok();
    await call('reapit_list_properties', { address: 'High Street', selling_status: ['forSale', 'underOffer'], embed: ['landlord'] });
    const req = sent();
    expect(req.url).toBe(`${BASE}/properties/`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(header(req, 'Authorization')).toBe('Bearer test-token');
    expect(header(req, 'reapit-customer')).toBe('SBOX');
    expect(header(req, 'api-version')).toBe('2020-01-31');
    expect(req.params).toEqual({ pageSize: 25, address: 'High Street', sellingStatus: ['forSale', 'underOffer'], embed: ['landlord'] });
  });

  it('reads one record and a configuration list on their paths', async () => {
    ok();
    await call('reapit_get_tenancy', { tenancy_id: 'RPT20000001' });
    expect(sent().url).toBe(`${BASE}/tenancies/RPT20000001`);

    ok();
    await call('reapit_list_tenancy_relationships', { tenancy_id: 'RPT20000001' });
    expect(sent().url).toBe(`${BASE}/tenancies/RPT20000001/relationships`);

    ok();
    await call('reapit_list_configuration', { kind: 'taskTypes' });
    expect(sent().url).toBe(`${BASE}/configuration/taskTypes`);

    ok();
    await call('reapit_list_journal_entries', { associated_type: 'tenancy', associated_id: ['RPT20000001'] });
    expect(sent().params).toEqual({ pageSize: 25, associatedType: 'tenancy', associatedId: ['RPT20000001'] });
  });

  it('updates a task with the ETag in If-Match and merges further fields into the body', async () => {
    ok(204);
    await call('reapit_update_task', {
      task_id: 'RPT21000001',
      etag: '"0CC34A62ACD7EC1F9E2EEE3E9DE9C5D9"',
      completed: '2026-12-12',
    });
    let req = sent();
    expect(String(req.method).toUpperCase()).toBe('PATCH');
    expect(req.url).toBe(`${BASE}/tasks/RPT21000001`);
    expect(header(req, 'If-Match')).toBe('"0CC34A62ACD7EC1F9E2EEE3E9DE9C5D9"');
    expect(req.data).toEqual({ completed: '2026-12-12' });

    ok(204);
    await call('reapit_update_property', {
      property_id: 'RPT20000017',
      etag: '"ABC"',
      strapline: 'Two bedroom flat',
      changes: { councilTax: 'C', strapline: 'ignored' },
    });
    req = sent();
    expect(req.url).toBe(`${BASE}/properties/RPT20000017`);
    expect(header(req, 'If-Match')).toBe('"ABC"');
    expect(req.data).toEqual({ councilTax: 'C', strapline: 'Two bedroom flat' });
  });

  it('creates a task and a journal entry and hands back the Location header', async () => {
    ok(201, { location: `${BASE}/tasks/RPT21000002` });
    const created = await callWithMeta('reapit_create_task', {
      sender_id: 'JAS',
      recipient_id: 'RPT',
      recipient_type: 'office',
      text: 'Chase gas safety certificate',
      property_id: 'RPT20000017',
    });
    expect(sent().url).toBe(`${BASE}/tasks/`);
    expect(sent().data).toEqual({
      text: 'Chase gas safety certificate',
      senderId: 'JAS',
      recipientId: 'RPT',
      recipientType: 'office',
      propertyId: 'RPT20000017',
    });
    expect(created.headers).toEqual({ location: `${BASE}/tasks/RPT21000002` });

    ok(201, { location: `${BASE}/journalEntries/X` });
    await call('reapit_create_journal_entry', { description: 'Called the tenant', associated_type: 'tenancy', associated_id: 'RPT20000001' });
    expect(sent().url).toBe(`${BASE}/journalEntries/`);
    expect(sent().data).toEqual({ description: 'Called the tenant', associatedType: 'tenancy', associatedId: 'RPT20000001' });
  });
});

// Opt-in: RUN_REAPIT_LIVE=1. The refusal check needs no account; the reads
// need REAPIT_CLIENT_ID, REAPIT_CLIENT_SECRET and REAPIT_CUSTOMER_ID.
// Nothing is written.
const live = process.env.RUN_REAPIT_LIVE === '1';
const liveFetch = mockedAxios.__actual;
const token = (id: string, secret: string) =>
  liveFetch.post('https://connect.reapit.cloud/token', 'grant_type=client_credentials', {
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    validateStatus: () => true,
  });
(live ? describe : describe.skip)('reapit: live', () => {
  it('refuses wrong client credentials at the token endpoint', async () => {
    const response = await token('notaclientid0000000000000', 'not-a-secret-value-000000');
    expect([400, 401]).toContain(response.status);
  });

  it('reads one page of properties and negotiators', async () => {
    const id = process.env.REAPIT_CLIENT_ID;
    const secret = process.env.REAPIT_CLIENT_SECRET;
    const customer = process.env.REAPIT_CUSTOMER_ID ?? 'SBOX';
    if (!id || !secret) throw new Error('Set REAPIT_CLIENT_ID and REAPIT_CLIENT_SECRET for the live check');
    const response = await token(id, secret);
    expect(response.status).toBe(200);
    const headers = {
      Authorization: `Bearer ${response.data.access_token}`,
      'reapit-customer': customer,
      'api-version': '2020-01-31',
      Accept: 'application/json',
    };
    for (const path of ['/properties/', '/negotiators/']) {
      const page = await liveFetch.get(`${BASE}${path}`, { headers, params: { pageSize: 1 }, validateStatus: () => true });
      expect(page.status).toBe(200);
      expect(Array.isArray(page.data._embedded)).toBe(true);
    }
  });
});
