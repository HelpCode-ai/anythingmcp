import axios from 'axios';
import * as adapter from './clockin.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { applyResponseTransform } from '../../connectors/response-transform.util';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applyEnvDefaults, applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * clockin Customer API adapter (v3, time tracking).
 *
 * Static checks always run: the bearer token, the POST searches with their
 * scopes, the project, customer, time stamp and absence bodies, the employee
 * fields that are removed from the answers, and which tools install switched
 * off.
 * https://docs.clockin.de/customer-api/v3
 *
 * Live checks run only with RUN_CLOCKIN_LIVE=1. Without a token they confirm
 * that the API refuses a wrong one; with CLOCKIN_API_TOKEN they read one
 * project. Reads only.
 *
 *   RUN_CLOCKIN_LIVE=1 CLOCKIN_API_TOKEN=... \
 *     npx jest src/adapters/de/clockin.live.spec.ts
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
    envDefaults?: Record<string, string>;
  };
  responseMapping?: { transform?: Record<string, unknown> };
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
  connector: {
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers?: Record<string, string>;
    config?: { errorWhen?: unknown };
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
  CLOCKIN_API_TOKEN: '1|test-token-0123456789abcdefghij',
};

const call = (name: string, params: Record<string, unknown> = {}, env: Record<string, string> = ENV) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    env,
  );
  return new RestEngine({} as OAuth2TokenService, {} as LoginTokenService).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, env),
      headers: cfg.headers,
      errorWhen: a.connector.config?.errorWhen,
    } as never,
    endpointMapping,
    { ...applySchemaDefaults(tool(name).parameters as never, applyEnvDefaults(tool(name).endpointMapping, params, env)), ...env },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const method = () => String(sent().method).toUpperCase();
const ok = (data: unknown = {}, status = 200) => mockedAxios.mockResolvedValueOnce({ status, data, headers: {} });
const header = (name: string) =>
  Object.entries(sent().headers as Record<string, string>).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

const OFF = [
  'clockin_create_employee',
  'clockin_delete_absence',
  'clockin_delete_event',
  'clockin_update_employee',
];

describe('clockin adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('shares no tool name with another adapter and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^clockin_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = Object.keys(entry.parameters.properties ?? {});
      expect([...used(entry)].sort()).toEqual([...declared].sort());
      for (const req of entry.parameters.required ?? []) expect(declared).toContain(req);
      for (const prop of Object.values(entry.parameters.properties ?? {})) expect(prop.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain('`' + entry.name + '`');
    expect(JSON.stringify(a.tools) + a.instructions).not.toMatch(/[\u2013\u2014]/);
  });

  it('uses a bearer token on the customer API', async () => {
    expect(a.slug).toBe('clockin');
    expect(a.region).toBe('de');
    expect(a.category).toBe('time-tracking');
    expect(a.icon).toBe('clockin');
    expect(a.requiredEnvVars).toEqual(['CLOCKIN_API_TOKEN']);
    expect(a.envVarMeta.CLOCKIN_API_TOKEN).toMatchObject({ kind: 'credential', secret: true });
    const token = new RegExp(a.envVarMeta.CLOCKIN_API_TOKEN.pattern!);
    expect(token.test(ENV.CLOCKIN_API_TOKEN)).toBe(true);
    expect(token.test('Bearer ' + ENV.CLOCKIN_API_TOKEN)).toBe(false);
    ok({ data: [] });
    await call('clockin_list_projects', a.probe.params);
    expect(a.probe.tool).toBe('clockin_list_projects');
    expect(sent().url).toBe('https://customerapi.clockin.de/v3/projects');
    expect(sent().params).toEqual({ limit: 1 });
    expect(header('Authorization')).toBe(`Bearer ${ENV.CLOCKIN_API_TOKEN}`);
    for (const key of ['401', '403', '429']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('marks the POST searches read-only and switches off employee changes and deletions', () => {
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(OFF);
    for (const entry of a.tools) {
      const { method: verb, path } = entry.endpointMapping;
      expect(annotationsOf(entry).readOnlyHint).toBe(verb === 'GET' || path.endsWith('/search'));
      if (verb === 'DELETE') expect(OFF).toContain(entry.name);
    }
  });

  it('sends the search filters as scopes in the body and the paging in the query', async () => {
    const scopes = [{ name: 'byOccuredAt', parameters: ['>=', '2026-09-01T00:00:00Z'] }, { name: 'byEmployeeId', parameters: [5] }];
    ok({ data: [] });
    await call('clockin_search_events', { scopes, page: 2 });
    expect(method()).toBe('POST');
    expect(sent().url).toBe('https://customerapi.clockin.de/v3/events/search');
    expect(sent().params).toEqual({ limit: 50, page: 2 });
    expect(sent().data).toEqual({ scopes });
  });

  it('asks for workdays by employee and period', async () => {
    ok({ data: [] });
    await call('clockin_search_workdays', { employee_ids: [5, 6], start_date: '2026-09-01', end_date: '2026-09-30' });
    expect(sent().url).toBe('https://customerapi.clockin.de/v3/workdays/search');
    expect(sent().data).toEqual({ employee_ids: [5, 6], start_date: '2026-09-01', end_date: '2026-09-30' });
  });

  it('builds the write bodies as clockin documents them', async () => {
    ok({}, 201);
    await call('clockin_create_project', { name: 'Roof', number: 'P-1', customer_id: 7 });
    expect(sent().url).toBe('https://customerapi.clockin.de/v3/projects');
    expect(sent().data).toEqual({ name: 'Roof', number: 'P-1', customer_id: 7 });
    ok();
    await call('clockin_add_project_employees', { project_id: 9, employee_ids: [5] });
    expect(sent().url).toBe('https://customerapi.clockin.de/v3/projects/9/employees/attach');
    expect(sent().data).toEqual({ resources: [5] });
    ok({}, 201);
    await call('clockin_create_event', { employee_id: 5, occurred_at: '2026-09-01T08:00:00Z', task_id: 4, project_id: 9 });
    expect(sent().data).toEqual({ employee_id: 5, occured_at: '2026-09-01T08:00:00Z', task_id: 4, project_id: 9 });
    ok({}, 201);
    await call('clockin_create_absence', {
      employee_id: 5,
      category: 'vacation',
      approval: 'pending',
      starts_at: '2026-09-07T00:00:00Z',
      ends_at: '2026-09-11T00:00:00Z',
    });
    expect(sent().data).toEqual({
      employee_id: 5,
      absencecategory_name: 'vacation',
      approval: 'pending',
      starts_at: '2026-09-07T00:00:00Z',
      ends_at: '2026-09-11T00:00:00Z',
    });
  });

  it('removes bank, tax, health and pay data from the employee answers', () => {
    const row = { id: 5, last_name: 'Muster', iban: 'DE00', social_number: '12', hourly_wage: 20, confession: 'x', onboarding_secret: 's' };
    const list = applyResponseTransform({ data: [row] }, tool('clockin_list_employees').responseMapping).value;
    const text = JSON.stringify(list);
    expect(text).toContain('Muster');
    for (const field of ['iban', 'social_number', 'hourly_wage', 'confession', 'onboarding_secret']) expect(text).not.toContain(field);
    for (const name of ['clockin_search_employees', 'clockin_get_employee', 'clockin_create_employee', 'clockin_update_employee']) {
      expect(JSON.stringify(tool(name).responseMapping)).toContain('iban');
    }
    expect(a.instructions).toMatch(/personal/i);
  });
});

// Opt-in. The refusal check needs no account; the read needs a token.
const live = process.env.RUN_CLOCKIN_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('clockin: live', () => {
  const token = process.env.CLOCKIN_API_TOKEN;
  const projects = (bearer: string) =>
    liveFetch.get('https://customerapi.clockin.de/v3/projects', {
      params: { limit: 1 },
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
      validateStatus: () => true,
    });

  it('refuses a wrong token', async () => {
    expect((await projects('not-a-token')).status).toBe(401);
  });

  (token ? it : it.skip)('reads one project', async () => {
    const response = await projects(token!);
    expect(response.status).toBe(200);
    expect(Array.isArray(response.data.data)).toBe(true);
  });
});
