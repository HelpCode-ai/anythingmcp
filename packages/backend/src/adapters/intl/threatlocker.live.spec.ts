import axios from 'axios';
import * as adapter from './threatlocker.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { applyResponseTransform } from '../../connectors/response-transform.util';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applyEnvDefaults, applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * ThreatLocker Portal API adapter.
 *
 * Static checks always run: the instance in the host name, the API token in
 * the Authorization header, the organization header, the request bodies, and
 * which tools install switched off. Everything that changes the protection of
 * a computer or decides an approval request is off.
 * https://threatlocker.kb.help/getting-started-with-threatlocker-portalapis/
 *
 * Live checks run only with RUN_THREATLOCKER_LIVE=1 and THREATLOCKER_INSTANCE.
 * Without a token they confirm that the portal refuses a wrong one; with
 * THREATLOCKER_API_TOKEN they count the approval requests. Reads only.
 *
 *   RUN_THREATLOCKER_LIVE=1 THREATLOCKER_INSTANCE=... \
 *     npx jest src/adapters/intl/threatlocker.live.spec.ts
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
  THREATLOCKER_INSTANCE: 'g',
  THREATLOCKER_API_TOKEN: 'TESTTOKEN0123456789ABCDEF',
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
  'threatlocker_disable_computer_protection',
  'threatlocker_enable_computer_protection',
  'threatlocker_end_maintenance_mode',
  'threatlocker_permit_approval_request',
  'threatlocker_reject_approval_request',
  'threatlocker_update_maintenance_mode',
];

describe('threatlocker adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('shares no tool name with another adapter and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^threatlocker_[a-z0-9_]+$/);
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

  it('puts the instance in the host and the token in the Authorization header', async () => {
    expect(a.slug).toBe('threatlocker');
    expect(a.region).toBe('intl');
    expect(a.icon).toBe('threatlocker');
    expect(a.requiredEnvVars).toEqual(['THREATLOCKER_INSTANCE', 'THREATLOCKER_API_TOKEN']);
    expect(a.optionalEnvVars).toEqual(['THREATLOCKER_ORGANIZATION_ID']);
    expect(a.envVarMeta.THREATLOCKER_API_TOKEN).toMatchObject({ kind: 'credential', secret: true });
    const instance = new RegExp(a.envVarMeta.THREATLOCKER_INSTANCE.pattern!);
    expect(instance.test('g')).toBe(true);
    for (const bad of ['', 'portal.g.threatlocker.com', 'g/x', 'evil.com#']) expect(instance.test(bad)).toBe(false);
    expect(new RegExp(a.envVarMeta.THREATLOCKER_API_TOKEN.pattern!).test('Bearer 0123456789abcdef')).toBe(false);
    ok(3);
    await call('threatlocker_count_approval_requests');
    expect(sent().url).toBe('https://portalapi.g.threatlocker.com/portalapi/ApprovalRequest/ApprovalRequestGetCount');
    expect(method()).toBe('GET');
    expect(header('Authorization')).toBe(ENV.THREATLOCKER_API_TOKEN);
    expect(sent().params).toEqual({ includeChildOrganizations: false });
  });

  it('sends the organization header only when an organization is set', async () => {
    const fallback = '11111111-1111-1111-1111-111111111111';
    const other = '22222222-2222-2222-2222-222222222222';
    ok([]);
    await call('threatlocker_list_computers');
    expect(header('ManagedOrganizationId')).toBeUndefined();
    ok([]);
    await call('threatlocker_list_computers', {}, { ...ENV, THREATLOCKER_ORGANIZATION_ID: fallback });
    expect(header('ManagedOrganizationId')).toBe(fallback);
    ok([]);
    await call('threatlocker_list_computers', { managed_organization_id: other }, { ...ENV, THREATLOCKER_ORGANIZATION_ID: fallback });
    expect(header('ManagedOrganizationId')).toBe(other);
    for (const entry of a.tools) {
      expect(entry.endpointMapping.headers?.ManagedOrganizationId).toBe('${managed_organization_id}');
      expect(entry.endpointMapping.envDefaults).toEqual({ managed_organization_id: 'THREATLOCKER_ORGANIZATION_ID' });
    }
  });

  it('probes with the approval count and explains the refusals', () => {
    expect(a.probe).toEqual({ tool: 'threatlocker_count_approval_requests', params: {} });
    for (const key of ['401', '403', '404', 'unreachable']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('switches off everything that changes protection or decides a request', () => {
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(OFF);
    for (const entry of a.tools) {
      const off = OFF.includes(entry.name);
      expect(annotationsOf(entry).readOnlyHint).toBe(!off);
      if (off) expect(annotationsOf(entry).destructiveHint).toBe(true);
    }
  });

  it('searches the action log with the new search header', async () => {
    ok([]);
    await call('threatlocker_search_action_log', {
      start_date: '2026-09-01T00:00:00Z',
      end_date: '2026-09-02T00:00:00Z',
      hostname: 'PC-1',
    });
    expect(method()).toBe('POST');
    expect(sent().url).toBe('https://portalapi.g.threatlocker.com/portalapi/ActionLog/ActionLogGetByParametersV2');
    expect(header('usenewsearch')).toBe('true');
    expect(sent().data).toEqual({
      startDate: '2026-09-01T00:00:00Z',
      endDate: '2026-09-02T00:00:00Z',
      hostname: 'PC-1',
      paramsFieldsDto: [],
      pageNumber: 1,
      pageSize: 100,
    });
  });

  it('lists policies with an empty filter and filters them with a given one', async () => {
    ok([]);
    await call('threatlocker_list_policies');
    expect(sent().data).toMatchObject({ filter: '', computerGroupId: '00000000-0000-0000-0000-000000000000', osType: 0 });
    expect(tool('threatlocker_filter_policies').parameters.required).toEqual(['filter']);
    expect(tool('threatlocker_filter_policies').endpointMapping.path).toBe(tool('threatlocker_list_policies').endpointMapping.path);
  });

  it('reads pending approval requests by default', async () => {
    ok([]);
    await call('threatlocker_find_approval_requests');
    expect(sent().data).toEqual({ statusId: 1, orderBy: 'datetime', pageNumber: 1, pageSize: 25 });
  });

  it('removes the install key of a computer group from the answers', () => {
    const clean = (name: string, body: unknown) => JSON.stringify(applyResponseTransform(body, tool(name).responseMapping).value);
    const groups = clean('threatlocker_list_computer_groups', [{ name: 'Servers', installKey: 'secret' }]);
    expect(groups).toContain('Servers');
    expect(groups).not.toContain('secret');
    expect(clean('threatlocker_get_computer_group', { name: 'Servers', installKey: 'secret' })).not.toContain('secret');
  });

  it('builds the maintenance and rejection bodies as documented', async () => {
    ok();
    await call('threatlocker_end_maintenance_mode', { computer_id: 'c', maintenance_mode_id: 'm', maintenance_type_id: 3 });
    expect(method()).toBe('PATCH');
    expect(sent().data).toEqual({ ComputerID: 'c', MaintenanceModeId: 'm', MaintenanceTypeId: 3 });
    ok();
    await call('threatlocker_reject_approval_request', { approval_request_id: 'r', reject_reason: 'Not needed' });
    expect(sent().data).toEqual({ approvalRequestDtos: [{ approvalRequestId: 'r' }], rejectReason: 'Not needed', notifyOnResponse: false });
  });
});

// Opt-in. The refusal check needs no account; the read needs a token.
const live = process.env.RUN_THREATLOCKER_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('ThreatLocker: live', () => {
  const token = process.env.THREATLOCKER_API_TOKEN;
  const url = `https://portalapi.${process.env.THREATLOCKER_INSTANCE}.threatlocker.com/portalapi/ApprovalRequest/ApprovalRequestGetCount`;

  it('refuses a wrong token', async () => {
    const response = await liveFetch.get(url, { headers: { Authorization: 'not-a-token' }, validateStatus: () => true });
    expect([401, 403]).toContain(response.status);
  });

  (token ? it : it.skip)('counts the approval requests', async () => {
    const response = await liveFetch.get(url, { headers: { Authorization: token! }, validateStatus: () => true });
    expect(response.status).toBe(200);
  });
});
