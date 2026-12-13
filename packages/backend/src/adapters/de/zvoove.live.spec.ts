import axios from 'axios';
import * as adapter from './zvoove.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * zvoove API adapter for zvoove One (Temp Staffing Germany), API key from the
 * zvoove HUB sent as a Bearer token.
 *
 * Static checks always run: the Bearer key, every tool's method and path
 * against zvoove's published OpenAPI document
 * (https://api.zvoove.cloud/openapi/temp-staffing-de/zvoove-one/v1/swagger.yaml),
 * the PascalCase query names and repeated array parameters, the booking and
 * absence bodies, the optional X-MANDANT-ID header, and which tools install
 * switched off (both deletes).
 *
 * Without a key the live check confirms the gateway refuses the call with
 * 401; with ZVOOVE_API_KEY it reads the tenant and one page of employees.
 *
 * Live checks run only with RUN_ZVOOVE_LIVE=1 and never write.
 *
 *   RUN_ZVOOVE_LIVE=1 [ZVOOVE_API_KEY=...] npx jest src/adapters/de/zvoove.live.spec.ts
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
const ENV_NAMES = new Set(['ZVOOVE_API_KEY', 'ZVOOVE_MANDANT_ID']);
const used = (entry: Tool) => {
  const m = entry.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)) out.add(p);
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (/^\$\w+$/.test(v)) out.add(v.slice(1));
      for (const [, p] of v.matchAll(/\$\{(\w+)\}/g)) if (!ENV_NAMES.has(p)) out.add(p);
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
  ZVOOVE_API_KEY: 'eyJhbGciOiJSUzI1NiJ9.placeholder-payload.placeholder-signature',
  ZVOOVE_MANDANT_ID: '',
};
const BASE = 'https://api.zvoove.cloud/temp-staffing-de';

// name, method, path below /temp-staffing-de, required parameters: as zvoove documents them (the
// changelog also refuses a call without From, checked against the live API).
const TOOLS: Array<[string, string, string, string]> = [
  ['zvoove_get_current_tenant', 'GET', '/v1/tenants/current', ''],
  ['zvoove_list_employees', 'GET', '/v6/employees', ''],
  ['zvoove_get_employee', 'GET', '/v5/employees/{employee_id}', 'employee_id'],
  ['zvoove_match_employees', 'POST', '/v5/employees/match', ''],
  ['zvoove_list_employee_changes', 'GET', '/v2/employees/changelog', 'from'],
  ['zvoove_get_employee_time_data', 'GET', '/v2/employees/{employee_id}/time-data', 'employee_id'],
  ['zvoove_get_employee_aggregated_hours', 'GET', '/v5/employees/{employee_id}/time-data/aggregated-hours', 'employee_id,from,to'],
  ['zvoove_get_employee_overtime_balance', 'GET', '/v1/bookings/employee/{employee_id}/overtime-balance', 'employee_id'],
  ['zvoove_list_assignments', 'GET', '/v1/assignments', ''],
  ['zvoove_list_bookings', 'GET', '/v4/bookings', ''],
  ['zvoove_get_booking', 'GET', '/v4/bookings/{booking_id}/{booking_db_id}', 'booking_id,booking_db_id'],
  ['zvoove_create_booking', 'POST', '/v4/bookings', 'booking_type,booking_timestamp'],
  ['zvoove_update_booking', 'PUT', '/v4/bookings/{booking_id}/{booking_db_id}', 'booking_id,booking_db_id,order_id,booking_type,booking_timestamp'],
  ['zvoove_delete_booking', 'DELETE', '/v3/bookings/{booking_id}/{booking_db_id}', 'booking_id,booking_db_id'],
  ['zvoove_list_absence_types', 'GET', '/v1/absences/types', ''],
  ['zvoove_get_employee_absences', 'GET', '/v6/employees/{employee_id}/absences', 'employee_id'],
  ['zvoove_list_pending_absences', 'GET', '/v3/employees/{employee_id}/pending-absences', 'employee_id'],
  ['zvoove_get_pending_absence', 'GET', '/v3/pending-absences/{absence_id}/{absence_db_id}', 'absence_id,absence_db_id'],
  ['zvoove_create_pending_absence', 'POST', '/v3/employees/{employee_id}/pending-absences', 'employee_id,absence_type,description'],
  ['zvoove_update_pending_absence', 'PUT', '/v3/pending-absences/{absence_id}/{absence_db_id}', 'absence_id,absence_db_id,absence_type,description'],
  ['zvoove_delete_pending_absence', 'DELETE', '/v3/pending-absences/{absence_id}/{absence_db_id}', 'absence_id,absence_db_id'],
  ['zvoove_list_invoices', 'GET', '/v5/invoices/list', ''],
  ['zvoove_list_invoice_overview', 'GET', '/v4/invoices/overview', ''],
  ['zvoove_get_invoice', 'GET', '/v5/invoices/{invoice_id}', 'invoice_id'],
  ['zvoove_list_invoice_employees', 'GET', '/v3/invoices/{invoice_id}/employees', 'invoice_id'],
  ['zvoove_list_companies', 'GET', '/v3/companies', ''],
  ['zvoove_get_company', 'GET', '/v3/companies/{company_id}', 'company_id'],
  ['zvoove_list_company_changes', 'GET', '/v2/companies/changelog', 'from'],
  ['zvoove_list_company_contacts', 'GET', '/v2/companies/{company_id}/contacts', 'company_id'],
  ['zvoove_list_orders', 'GET', '/v1/orders', ''],
  ['zvoove_get_order', 'GET', '/v2/orders/{order_id}', 'order_id'],
  ['zvoove_list_order_positions', 'GET', '/v1/order-positions', ''],
  ['zvoove_list_employee_documents', 'GET', '/v5/employees/documents', ''],
  ['zvoove_list_wage_types', 'GET', '/v1/payrolls/wage-types', ''],
  ['zvoove_list_departments', 'GET', '/v5/departments', ''],
];
const SWITCHED_OFF = ['zvoove_delete_booking', 'zvoove_delete_pending_absence'];
const READ_ONLY = new Set([...TOOLS.filter(([, method]) => method === 'GET').map(([name]) => name), 'zvoove_match_employees']);

const call = (name: string, params: Record<string, unknown> = {}, env: Record<string, string> = ENV) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    env,
  );
  const tokens = { getAccessToken: jest.fn().mockResolvedValue('test-token') } as unknown as OAuth2TokenService;
  return new RestEngine(tokens, {} as LoginTokenService).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, env),
      headers: cfg.headers,
      errorWhen: a.connector.config?.errorWhen,
      largeIntegers: a.connector.config?.largeIntegers,
    } as never,
    endpointMapping as never,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...env },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (data: unknown = {}, status = 200) => mockedAxios.mockResolvedValueOnce({ status, data, headers: {} });
const header = (req: { headers: Record<string, string> }, name: string) =>
  Object.entries(req.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

describe('zvoove adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variables, probe and hints', () => {
    expect(a.slug).toBe('zvoove');
    expect(a.region).toBe('de');
    expect(a.category).toBe('hr');
    expect(a.icon).toBe('zvoove');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://api.zvoove.cloud');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.requiredEnvVars).toEqual(['ZVOOVE_API_KEY']);
    expect(a.optionalEnvVars).toEqual(['ZVOOVE_MANDANT_ID']);
    expect(a.probe.tool).toBe('zvoove_get_current_tenant');
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(a.envVarMeta.ZVOOVE_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    const keyPattern = new RegExp(a.envVarMeta.ZVOOVE_API_KEY.pattern!);
    expect(keyPattern.test(ENV.ZVOOVE_API_KEY)).toBe(true);
    for (const bad of ['Bearer ' + ENV.ZVOOVE_API_KEY, 'short', 'has a space in it 0123456789']) expect(keyPattern.test(bad)).toBe(false);
    expect(a.prerequisites.length).toBeGreaterThan(40);
    // The optional mandant id must never sit in connector-level headers.
    expect(JSON.stringify(a.connector)).not.toContain('MANDANT');
  });

  it('sends the HUB key as a Bearer token and adds X-MANDANT-ID only when it is set', async () => {
    expect(a.connector.authConfig).toEqual({ token: '{{ZVOOVE_API_KEY}}' });
    ok({ mandantId: 'm-1', mandantNumber: 1, customerType: 'OnSaaS', departments: [] });
    await call('zvoove_get_current_tenant');
    expect(sent().url).toBe(BASE + '/v1/tenants/current');
    expect(sent().headers.Authorization).toBe('Bearer ' + ENV.ZVOOVE_API_KEY);
    expect(header(sent(), 'X-MANDANT-ID')).toBeUndefined();
    expect(sent().headers).not.toHaveProperty('X-MANDANT-ID');

    ok({});
    await call('zvoove_get_current_tenant', {}, { ...ENV, ZVOOVE_MANDANT_ID: 'mandant-42' });
    expect(header(sent(), 'X-MANDANT-ID')).toBe('mandant-42');
  });

  it('keeps every tool on its documented method and path', () => {
    expect(
      a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path.replace('/temp-staffing-de', ''), (t.parameters.required ?? []).join(',')]),
    ).toEqual(TOOLS);
    expect(a.tools).toHaveLength(35);
    for (const entry of a.tools) {
      expect(entry.endpointMapping.path.startsWith('/temp-staffing-de/v')).toBe(true);
      expect(entry.endpointMapping.headers).toEqual({ 'X-MANDANT-ID': '${ZVOOVE_MANDANT_ID}' });
    }
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^zvoove_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads read-only and installs the deletes switched off', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    for (const entry of a.tools.filter((t) => t.endpointMapping.method === 'DELETE')) expect(entry.enabled).toBe(false);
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

  it('sends the PascalCase query names, paging defaults and repeated arrays', async () => {
    ok({ metadata: {}, data: [] });
    await call('zvoove_list_employees', { search: 'Schmidt', statuses: ['Employee', 'Freelancer'] });
    expect(sent().url).toBe(BASE + '/v6/employees');
    expect(sent().params).toEqual({ SearchTerm: 'Schmidt', Statuses: ['Employee', 'Freelancer'], PageNumber: 1, PageSize: 20 });
    expect(sent().paramsSerializer(sent().params)).toBe('SearchTerm=Schmidt&Statuses=Employee&Statuses=Freelancer&PageNumber=1&PageSize=20');

    ok({ metadata: {}, data: [] });
    await call('zvoove_get_employee_time_data', { employee_id: 4711, from: '2026-11-01', to: '2026-11-30' });
    expect(sent().url).toBe(BASE + '/v2/employees/4711/time-data');
    expect(sent().params).toEqual({ From: '2026-11-01', To: '2026-11-30', PageNumber: 1, PageSize: 20 });

    ok({ metadata: {}, data: [] });
    await call('zvoove_get_employee_aggregated_hours', { employee_id: 4711, from: '2026-01-01', to: '2026-12-31' });
    expect(sent().url).toBe(BASE + '/v5/employees/4711/time-data/aggregated-hours');
    expect(sent().params).toEqual({ From: '2026-01-01', To: '2026-12-31', AggregationPeriod: 'Month', PageNumber: 1, PageSize: 20 });

    ok({ metadata: {}, data: [] });
    await call('zvoove_list_invoices', { customer_id: 12, is_open: true });
    expect(sent().url).toBe(BASE + '/v5/invoices/list');
    expect(sent().params).toEqual({ CustomerId: 12, IsOpen: true, PageNumber: 1, PageSize: 20 });

    ok({ metadata: {}, data: [] });
    await call('zvoove_list_assignments', { employee_id: 4711, from: '2026-12-01' });
    expect(sent().url).toBe(BASE + '/v1/assignments');
    expect(sent().params).toEqual({ EmployeeId: 4711, From: '2026-12-01', PageNumber: 1, PageSize: 20 });
  });

  it('builds the booking, absence and match bodies as zvoove documents them', async () => {
    ok({ id: 5, dbId: 1 }, 201);
    await call('zvoove_create_booking', { booking_type: 'Come', booking_timestamp: '2026-12-01T07:30:00+01:00', employee_id: 4711, order_id: 88 });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe(BASE + '/v4/bookings');
    expect(sent().data).toEqual({ bookingType: 'Come', bookingTimestamp: '2026-12-01T07:30:00+01:00', employeeId: 4711, orderId: 88 });

    ok(undefined, 204);
    await call('zvoove_update_booking', { booking_id: 5, booking_db_id: 1, order_id: 88, booking_type: 'Go', booking_timestamp: '2026-12-01T16:00:00+01:00', break_hours: 0.5 });
    expect(String(sent().method).toUpperCase()).toBe('PUT');
    expect(sent().url).toBe(BASE + '/v4/bookings/5/1');
    expect(sent().data).toEqual({ bookingType: 'Go', bookingTimestamp: '2026-12-01T16:00:00+01:00', orderId: 88, breakHours: 0.5 });

    ok({ id: 9, dbId: 1 }, 201);
    await call('zvoove_create_pending_absence', { employee_id: 4711, absence_type: 'U', description: 'Urlaub', date: '2026-12-24', whole_day: true });
    expect(sent().url).toBe(BASE + '/v3/employees/4711/pending-absences');
    expect(sent().data).toEqual({ absenceType: 'U', description: 'Urlaub', date: '2026-12-24', wholeDay: true });

    ok({ candidates: [] });
    await call('zvoove_match_employees', { first_name: 'Anna', last_name: 'Schmidt' });
    expect(sent().url).toBe(BASE + '/v5/employees/match');
    expect(sent().data).toEqual({ firstName: 'Anna', lastName: 'Schmidt' });
  });
});

// Opt-in: RUN_ZVOOVE_LIVE=1. Reads only; nothing is booked or changed.
const live = process.env.RUN_ZVOOVE_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('zvoove: live', () => {
  it('refuses a call without a valid key', async () => {
    const response = await liveFetch.get(BASE + '/v1/tenants/current', {
      headers: { Authorization: 'Bearer not-a-valid-key-0000000000' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it('reads the tenant and one page of employees', async () => {
    const key = process.env.ZVOOVE_API_KEY;
    if (!key) throw new Error('Set ZVOOVE_API_KEY for the live check');
    const headers = { Authorization: 'Bearer ' + key };
    const tenant = await liveFetch.get(BASE + '/v1/tenants/current', { headers, validateStatus: () => true });
    expect(tenant.status).toBe(200);
    expect(tenant.data.mandantId).toBeTruthy();
    const employees = await liveFetch.get(BASE + '/v6/employees', { headers, params: { PageSize: 5 }, validateStatus: () => true });
    expect(employees.status).toBe(200);
    expect(Array.isArray(employees.data.data)).toBe(true);
  });
});
