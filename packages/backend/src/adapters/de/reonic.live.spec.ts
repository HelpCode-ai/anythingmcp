import axios from 'axios';
import * as adapter from './reonic.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applyEnvDefaults, applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * Reonic REST API v3 adapter (software for solar and heat pump installers).
 *
 * Static checks always run: the key in the X-Authorization header, the filter
 * names with dots, the project, contact, note, activity and task bodies, that
 * colleagues are not e-mailed unless asked for, and which tools install
 * switched off. No tool sends anything to an end customer.
 * https://api.reonic.de/rest/v3/docs
 *
 * Live checks run only with RUN_REONIC_LIVE=1. Without a key they confirm that
 * the API refuses a wrong one; with REONIC_API_KEY they read the workspace.
 * Reads only.
 *
 *   RUN_REONIC_LIVE=1 REONIC_API_KEY=... \
 *     npx jest src/adapters/de/reonic.live.spec.ts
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
  REONIC_API_KEY: 'rnc_v3_test0123456789',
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
  'reonic_delete_note',
  'reonic_delete_task',
];

describe('reonic adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('shares no tool name with another adapter and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^reonic_[a-z0-9_]+$/);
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

  it('sends the v3 key in X-Authorization', async () => {
    expect(a.slug).toBe('reonic');
    expect(a.region).toBe('de');
    expect(a.category).toBe('crm');
    expect(a.icon).toBe('reonic');
    expect(a.requiredEnvVars).toEqual(['REONIC_API_KEY']);
    expect(a.envVarMeta.REONIC_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    const key = new RegExp(a.envVarMeta.REONIC_API_KEY.pattern!);
    expect(key.test(ENV.REONIC_API_KEY)).toBe(true);
    for (const bad of ['', 'rnc_v2_abc', 'Bearer rnc_v3_abc']) expect(key.test(bad)).toBe(false);
    ok();
    await call('reonic_get_workspace');
    expect(a.probe).toEqual({ tool: 'reonic_get_workspace', params: {} });
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/me');
    expect(header('X-Authorization')).toBe(ENV.REONIC_API_KEY);
    expect(header('Reonic-Cache-Control')).toBeUndefined();
    for (const code of ['401', '403', '429']) expect(a.verifyHints[code]).toBeTruthy();
  });

  it('marks reads read-only and switches off the deletions', () => {
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(OFF);
    for (const entry of a.tools) {
      expect(annotationsOf(entry).readOnlyHint).toBe(entry.endpointMapping.method === 'GET');
      if (entry.endpointMapping.path.endsWith('/delete')) expect(OFF).toContain(entry.name);
      if (entry.endpointMapping.path.includes('signatureRequests')) expect(entry.endpointMapping.method).toBe('GET');
    }
  });

  it('filters projects by stage, deal and dates, and can ask for fresh data', async () => {
    ok({ data: [] });
    await call('reonic_list_residential_projects', {
      stage: ['offer', 'installation'],
      deal_state: ['Won'],
      deal_decided_at_after: '2026-09-01T00:00:00Z',
      cache_control: 'no-cache',
    });
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/residentialProjects');
    expect(sent().params).toEqual({
      stage: ['offer', 'installation'],
      dealState: ['Won'],
      archived: 'exclude',
      'dealDecidedAt.gt': '2026-09-01T00:00:00Z',
      page: 1,
      itemsPerPage: 50,
    });
    expect(sent().paramsSerializer(sent().params)).toContain('stage=offer&stage=installation');
    expect(header('Reonic-Cache-Control')).toBe('no-cache');
  });

  it('reads variants, simulation and signature requests of a project', async () => {
    ok({ data: [] });
    await call('reonic_list_residential_variants', { project_id: 'p1' });
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/residentialProjects/offerVariants');
    expect(sent().params).toEqual({ projectId: 'p1', page: 1, itemsPerPage: 10 });
    ok({ status: 'running', retryAfterSeconds: 5 }, 202);
    await call('reonic_get_residential_simulation', { project_id: 'p1', variant_id: 'v1' });
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/residentialProjects/p1/variants/v1/simulation');
    ok({ data: [] });
    await call('reonic_list_signature_requests', { project_id: 'p1' });
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/residentialProjects/p1/signatureRequests');
  });

  it('creates a project for an existing contact without e-mailing colleagues', async () => {
    ok({}, 201);
    await call('reonic_create_residential_project', { contact_id: 'c1', assigned_user_ids: ['u1'] });
    expect(method()).toBe('POST');
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/residentialProjects/create');
    expect(sent().data).toEqual({
      stage: 'request',
      customerContact: { id: 'c1' },
      assignedUserIds: ['u1'],
      notifyNewAssignees: false,
    });
    ok();
    await call('reonic_update_residential_project', { project_id: 'p1', deal: { state: 'Lost', lostReason: 'highPricing' } });
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/residentialProjects/p1/update');
    expect(sent().data).toEqual({ deal: { state: 'Lost', lostReason: 'highPricing' }, notifyNewAssignees: false });
  });

  it('builds the contact, note, activity and task bodies as Reonic documents them', async () => {
    ok({}, 201);
    await call('reonic_create_contact', { first_name: 'Erika', last_name: 'Muster', marketing_consent: false });
    expect(sent().data).toEqual({ firstName: 'Erika', lastName: 'Muster', marketingConsent: false });
    ok({}, 201);
    await call('reonic_create_note', { parent_type: 'residentialProject', parent_id: 'p1', text: 'Roof checked' });
    expect(sent().data).toEqual({ parent: { id: 'p1', type: 'residentialProject' }, text: 'Roof checked' });
    ok({}, 201);
    await call('reonic_log_call_or_meeting', {
      type: 'call',
      outcome: 'noAnswer',
      note: 'Try again tomorrow',
      parent_type: 'commercialProject',
      parent_id: 'p2',
    });
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/activities/manual/create');
    expect(sent().data).toEqual({
      type: 'call',
      outcome: 'noAnswer',
      note: 'Try again tomorrow',
      parentType: 'commercialProject',
      parentId: 'p2',
    });
    ok();
    await call('reonic_update_task', { task_id: 't1', completed_at: '2026-09-01T10:00:00Z' });
    expect(sent().url).toBe('https://api.reonic.de/rest/v3/tasks/t1/update');
    expect(sent().data).toEqual({ completedAt: '2026-09-01T10:00:00Z' });
  });
});

// Opt-in. The refusal check needs no account; the read needs a key.
const live = process.env.RUN_REONIC_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('Reonic: live', () => {
  const key = process.env.REONIC_API_KEY;
  const me = (value: string) =>
    liveFetch.get('https://api.reonic.de/rest/v3/me', { headers: { 'X-Authorization': value }, validateStatus: () => true });

  it('refuses a wrong key', async () => {
    expect((await me('rnc_v3_not_a_key')).status).toBe(401);
  });

  (key ? it : it.skip)('reads the workspace', async () => {
    expect((await me(key!)).status).toBe(200);
  });
});
