import axios from 'axios';
import { buildClientSchema, getIntrospectionQuery, Kind, OperationDefinitionNode, parse, validate } from 'graphql';
import * as adapter from './hero-software.json';
import { GraphqlEngine } from '../../connectors/engines/graphql.engine';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { GraphqlSchemaService } from '../../connectors/engines/graphql-schema.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';
import { AdaptersService } from '../adapters.service';
import { checkAdapterEnvValues, normalizeAdapterEnvValues } from '../env-var-checks';
import { writeConnectorEnvVars } from '../../connectors/connector-env-write.util';

/**
 * HERO Software adapter (external GraphQL API v7).
 *
 * Static checks always run: Bearer auth on the v7 endpoint, on HERO's own
 * host unless the host of a white-label instance (Sonepar HERO) is set, for
 * the install, the setup check, the variable editor and the calls alike;
 * every operation parses, its variables match the tool's queryParams one to one, each request
 * goes through the real GraphqlEngine with the documented variables, only the
 * four create and save tools write, nothing deletes, and the generic mutation
 * helper installs switched off. Every operation was validated on 19 Nov 2026
 * against an introspection result of the v7 schema (PartnerQuery and
 * PartnerMutation); the schema itself needs a key, so that check is repeated
 * here only in the live block.
 * https://hero-software.de/api-doku/graphql-guide
 *
 * Live checks run only with RUN_HERO_SOFTWARE_LIVE=1. Without a key they
 * confirm that a wrong key is answered with 403 invalid_token. With
 * HERO_API_TOKEN they validate every operation against the live schema and
 * read the account, contacts, projects and documents. Nothing is written.
 * HERO_API_HOST points them at a white-label instance (its key only works
 * there).
 *
 *   RUN_HERO_SOFTWARE_LIVE=1 HERO_API_TOKEN=... \
 *     npx jest src/adapters/de/hero-software.live.spec.ts
 */

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const post = jest.fn();
  return {
    __esModule: true,
    default: Object.assign(Object.create(actual.default), actual.default, { post, __actual: actual.default }),
    AxiosError: actual.AxiosError,
  };
});
const mockedPost = (axios as unknown as { post: jest.Mock }).post;
const actualAxios = (axios as unknown as { __actual: typeof axios }).__actual;

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string; default?: unknown }>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, string> };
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
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean; default?: string; example?: string; help?: string }>;
  verifyHints: Record<string, string>;
  probe: { tool: string };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, string>;
    headers: Record<string, string>;
    config: { graphqlBuiltinsOff: string[] };
  };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const operation = (entry: Tool) =>
  parse(entry.endpointMapping.path).definitions.find((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION)!;
const annotationsOf = (entry: Tool) =>
  deriveToolAnnotations({ name: entry.name, connectorType: 'GRAPHQL', endpointMapping: entry.endpointMapping, annotations: entry.annotations });

const HOST = 'login.hero-software.de';
const URL = `https://${HOST}/api/external/v7/graphql`;
// A white-label instance: same API, its own host, its own keys.
const WHITE_LABEL_HOST = 'login.sonepar-hero.de';
const WHITE_LABEL_URL = `https://${WHITE_LABEL_HOST}/api/external/v7/graphql`;
// Built at runtime so no literal looks like a real credential.
const FAKE_TOKEN = ['test', 'hero', 'key', '0'.repeat(16)].join('-');
const ENV: Record<string, string> = { HERO_API_TOKEN: FAKE_TOKEN };

// Mirrors DynamicMcpTools for a GraphQL connector. `baseUrl` is the address
// the connector stores: the install resolves the host into it.
const call = (name: string, params: Record<string, unknown>, env = ENV, baseUrl = URL) => {
  const { config, endpointMapping } = interpolateConnectorConfig(
    { baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    env,
  );
  return new GraphqlEngine({} as OAuth2TokenService, {} as LoginTokenService, {} as GraphqlSchemaService).execute(
    {
      baseUrl: config.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, env),
      headers: config.headers,
    },
    endpointMapping as any,
    { ...applySchemaDefaults(tool(name).parameters as any, params), ...env },
  ) as Promise<any>;
};

const WRITES = [
  'hero_software_add_logbook_entry',
  'hero_software_create_contact',
  'hero_software_create_project',
  'hero_software_save_task',
];

describe('hero-software adapter: static contract', () => {
  beforeEach(() => mockedPost.mockReset());

  it('posts to the v7 GraphQL endpoint with the API key as Bearer', () => {
    expect(a.slug).toBe('hero-software');
    expect(a.region).toBe('de');
    expect(a.category).toBe('field-service');
    expect(a.icon).toBe('hero-software');
    expect(a.connector.type).toBe('GRAPHQL');
    expect(a.connector.baseUrl).toBe('https://{{HERO_API_HOST}}/api/external/v7/graphql');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{HERO_API_TOKEN}}' });
    expect(a.requiredEnvVars).toEqual(['HERO_API_TOKEN']);
    // The host is optional and stands for HERO's own when left empty.
    expect(a.optionalEnvVars).toEqual(['HERO_API_HOST']);
    expect(a.envVarMeta.HERO_API_HOST).toMatchObject({ kind: 'address', default: HOST });
    expect(a.envVarMeta.HERO_API_HOST.secret).not.toBe(true);
    expect(a.envVarMeta.HERO_API_TOKEN).toMatchObject({ kind: 'credential', secret: true });
    const pattern = new RegExp(a.envVarMeta.HERO_API_TOKEN.pattern!);
    expect(pattern.test(FAKE_TOKEN)).toBe(true);
    for (const bad of ['', `Bearer ${FAKE_TOKEN}`, 'short']) expect(pattern.test(bad)).toBe(false);
  });

  it('probes the account query and explains a refused key', () => {
    expect(a.probe.tool).toBe('hero_software_get_account');
    expect(tool('hero_software_get_account').endpointMapping.method).toBe('query');
    for (const key of ['401', '403', 'invalid_token', 'auth_failed', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('prefixes every tool and shares no tool name with another adapter', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^hero_software_[a-z_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
  });

  it('every operation parses, matches its method, and maps each variable to a parameter', () => {
    for (const entry of a.tools) {
      const op = operation(entry);
      expect(`${entry.name}:${op.operation}`).toBe(`${entry.name}:${entry.endpointMapping.method}`);
      const declared = (op.variableDefinitions ?? []).map((d) => d.variable.name.value).sort();
      expect(`${entry.name}:${Object.keys(entry.endpointMapping.queryParams ?? {}).sort()}`).toBe(`${entry.name}:${declared}`);
      const properties = Object.keys(entry.parameters.properties ?? {});
      for (const value of Object.values(entry.endpointMapping.queryParams ?? {})) expect(properties).toContain(value.slice(1));
      for (const property of properties) expect(Object.values(entry.endpointMapping.queryParams ?? {})).toContain(`$${property}`);
      for (const required of entry.parameters.required ?? []) expect(properties).toContain(required);
    }
  });

  it('only the create and save tools write, nothing deletes, and no tool is switched off', () => {
    const writes = a.tools.filter((entry) => annotationsOf(entry).readOnlyHint !== true).map((entry) => entry.name).sort();
    expect(writes).toEqual(WRITES);
    expect(a.tools.filter((entry) => entry.enabled === false)).toEqual([]);
    const mutations = a.tools
      .filter((entry) => entry.endpointMapping.method === 'mutation')
      .flatMap((entry) => operation(entry).selectionSet.selections.map((s) => (s.kind === Kind.FIELD ? s.name.value : '')));
    expect(mutations.sort()).toEqual(['add_logbook_entry', 'create_contact', 'create_project_match', 'update_task']);
    for (const entry of a.tools) {
      expect(entry.endpointMapping.path).not.toMatch(/delete_|create_payment|send_mail|is_deleted:\s*\$/);
    }
    for (const name of ['hero_software_create_contact', 'hero_software_create_project', 'hero_software_add_logbook_entry', 'hero_software_save_task']) {
      expect(tool(name).description).toMatch(/wait for their yes/);
    }
  });

  it('installs the generic mutation and subscription helpers switched off', () => {
    expect(a.connector.config.graphqlBuiltinsOff).toEqual(['mutation', 'subscription']);
    const tools = getAdapter('hero-software')!.tools as Array<{ name: string; enabled?: boolean }>;
    const byName = new Map(tools.map((entry) => [entry.name, entry]));
    expect(byName.get('hero-software_graphql_mutation')?.enabled).toBe(false);
    expect(byName.get('hero-software_graphql_subscription')?.enabled).toBe(false);
    expect(byName.get('hero-software_graphql_query')?.enabled).not.toBe(false);
  });

  it('names every tool in the instructions, points only at tools that exist, and writes no em dashes', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    const builtins = [
      'hero-software_graphql_query',
      'hero-software_graphql_mutation',
      'hero-software_graphql_subscription',
      'hero-software_graphql_schema',
      'hero-software_graphql_schema_url',
    ];
    const mentioned = [
      ...a.instructions.matchAll(/\bhero_software_[a-z_]+/g),
      ...a.tools.flatMap((entry) => [...entry.description.matchAll(/\bhero_software_[a-z_]+/g)]),
    ].map((m) => m[0]);
    for (const name of mentioned) expect([...names, ...builtins]).toContain(name);
    for (const name of names) expect(a.instructions).toContain(`\`${name}\``);
    expect(a.instructions).toMatch(/installed switched off/);
    for (const entry of a.tools) {
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
      for (const [param, schema] of Object.entries(entry.parameters.properties ?? {})) {
        expect(`${entry.name}.${param}:${typeof schema.description}`).toBe(`${entry.name}.${param}:string`);
      }
    }
    expect(JSON.stringify(adapter)).not.toMatch(/[–—]/);
  });

  const table: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['hero_software_get_account', {}, {}],
    ['hero_software_list_employees', {}, {}],
    ['hero_software_list_trades', {}, {}],
    ['hero_software_list_project_types', { is_active: true }, { isActive: true }],
    ['hero_software_list_countries', {}, {}],
    ['hero_software_list_contacts', { search: 'Mertens', category: 'customer', last: 20 }, { search: 'Mertens', category: 'customer', last: 20 }],
    ['hero_software_get_contact', { contact_id: 6804656 }, { id: 6804656 }],
    [
      'hero_software_list_projects',
      { customer_id: 6804656, step_ids: [11, 12], project_nr: 'UNB-123', offset: 50 },
      { customerId: 6804656, stepIds: [11, 12], projectNr: 'UNB-123', offset: 50 },
    ],
    ['hero_software_get_project', { project_id: 150798 }, { id: 150798 }],
    ['hero_software_list_project_history', { project_id: 150798, show_system_entries: false }, { projectId: 150798, showSystem: false }],
    [
      'hero_software_list_documents',
      { project_ids: [150798], invoice_style: 'full', order_by: 'created' },
      { projectIds: [150798], invoiceStyle: 'full', orderBy: 'created' },
    ],
    ['hero_software_get_document', { document_id: 77 }, { id: 77, expires: 3600 }],
    ['hero_software_list_document_types', { base_types: ['invoice'] }, { baseTypes: ['invoice'] }],
    ['hero_software_list_tasks', { project_id: 150798, is_done: false }, { projectId: 150798, isDone: false }],
    [
      'hero_software_list_calendar_events',
      { start: '2026-11-19T00:00:00+01:00', end: '2026-11-20T00:00:00+01:00', partner_ids: [3] },
      { start: '2026-11-19T00:00:00+01:00', end: '2026-11-20T00:00:00+01:00', partnerIds: [3] },
    ],
    ['hero_software_search_calendar_events', { search: 'Aufmass', start_date: '2026-11-01' }, { search: 'Aufmass', startDate: '2026-11-01' }],
    ['hero_software_list_calendar_event_categories', {}, {}],
    ['hero_software_list_field_service_jobs', { project_id: 150798, status_codes: [1] }, { projectId: 150798, statusCodes: [1] }],
    [
      'hero_software_list_time_entries',
      { start: '2026-11-01', end: '2026-11-30', show_all_employees: true, statuses: ['confirmed'] },
      { start: '2026-11-01', end: '2026-11-30', showAll: true, statuses: ['confirmed'] },
    ],
    ['hero_software_list_products', { search: 'Kartusche', first: 10 }, { search: 'Kartusche', first: 10 }],
    ['hero_software_list_services', { service_ids: [5] }, { serviceIds: [5] }],
    ['hero_software_search', { term: 'Mertens', category: 'contacts' }, { term: 'Mertens', category: 'contacts' }],
    [
      'hero_software_create_contact',
      { first_name: 'Erna', last_name: 'Mertens', email: 'erna@example.com', address: { street: 'Hauptstr. 1', zipcode: '79098', city: 'Freiburg' } },
      {
        findExisting: false,
        category: 'customer',
        firstName: 'Erna',
        lastName: 'Mertens',
        email: 'erna@example.com',
        address: { street: 'Hauptstr. 1', zipcode: '79098', city: 'Freiburg' },
      },
    ],
    [
      'hero_software_create_project',
      { customer_id: 6804656, name: 'Badmodernisierung', address_id: 14356616, type_id: 1, assigned_user_ids: [315200] },
      { customerId: 6804656, name: 'Badmodernisierung', addressId: 14356616, typeId: 1, assignedUserIds: [315200] },
    ],
    [
      'hero_software_add_logbook_entry',
      { target_id: 150798, text: 'Kunde ruft morgen zurueck.' },
      { targetId: 150798, text: 'Kunde ruft morgen zurueck.', target: 'project_match' },
    ],
    [
      'hero_software_save_task',
      { title: 'Angebot nachfassen', due_date: '2026-11-24T09:00:00+01:00', project_id: 150798 },
      { title: 'Angebot nachfassen', dueDate: '2026-11-24T09:00:00+01:00', projectId: 150798 },
    ],
  ];

  it('lists every tool in the request table', () => {
    expect(table.map(([name]) => name).sort()).toEqual(a.tools.map((entry) => entry.name).sort());
  });

  it.each(table)('%s posts its operation with the Bearer key and the right variables', async (name, params, variables) => {
    mockedPost.mockResolvedValue({ data: { data: {} } });
    await call(name, params);
    expect(mockedPost).toHaveBeenCalledTimes(1);
    const [url, body, opts] = mockedPost.mock.calls[0];
    expect(url).toBe(URL);
    expect(body.query).toBe(tool(name).endpointMapping.path);
    // undefined variables are dropped when the body is serialized.
    expect(JSON.parse(JSON.stringify(body.variables))).toEqual(variables);
    expect(opts.headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(JSON.stringify(body)).not.toContain('{{');
  });

  it('reads a single contact, project and document through the list arguments HERO documents', () => {
    expect(tool('hero_software_get_contact').endpointMapping.path).toContain('contacts(ids: [$id]');
    expect(tool('hero_software_get_project').endpointMapping.path).toContain('project_match(project_match_id: $id)');
    expect(tool('hero_software_get_document').endpointMapping.path).toContain('customer_documents(ids: [$id])');
    expect(tool('hero_software_get_document').endpointMapping.path).toContain('temporary_url(expires: $expires)');
  });

  it('reports a GraphQL error as a failed call', async () => {
    mockedPost.mockResolvedValue({ data: { errors: [{ message: 'Cannot query field "foo" on type "Customer".' }], data: null } });
    await expect(call('hero_software_list_contacts', {})).rejects.toThrow(/Cannot query field/);
  });
});

// A HERO API key only works on the instance that issued it. HERO's own is
// login.hero-software.de; a white-label instance (Sonepar HERO) has the same
// API on its own host, where a key sent to HERO's host got 403 invalid_token.
describe('hero-software adapter: the host of a white-label instance', () => {
  beforeEach(() => mockedPost.mockReset());

  const definition = getAdapter('hero-software')!;

  function build() {
    const execute = jest.fn().mockResolvedValue({ user: { id: 1 } });
    const prisma = {
      connector: { create: jest.fn().mockResolvedValue({ id: 'c1' }), findUnique: jest.fn().mockResolvedValue(null) },
      mcpTool: { create: jest.fn(), createMany: jest.fn(async ({ data }: any) => ({ count: data.length })) },
    };
    const service = new AdaptersService(
      prisma as any,
      { reloadConnectorTools: jest.fn().mockResolvedValue(undefined) } as any,
      { get: (k: string) => (k === 'ENCRYPTION_KEY' ? 'a'.repeat(48) : undefined) } as any,
      { executeConnectorCall: execute } as any,
    );
    const stored = () => prisma.connector.create.mock.calls[0][0].data as { baseUrl: string; envVars: Record<string, string> | null };
    return { service, prisma, execute, stored };
  }

  // What people paste for the host, and the one host all of it stands for.
  const TYPED = [
    WHITE_LABEL_HOST,
    ` ${WHITE_LABEL_HOST} `,
    'Login.Sonepar-HERO.de',
    `https://${WHITE_LABEL_HOST}`,
    `https://${WHITE_LABEL_HOST}/`,
    `http://${WHITE_LABEL_HOST}/login`,
    WHITE_LABEL_URL,
    `${WHITE_LABEL_HOST}/api/external/v7/graphql`,
  ];

  it('installs on HERO own host when the host is left empty or left out', async () => {
    const typed: Array<Record<string, string>> = [
      { HERO_API_TOKEN: FAKE_TOKEN },
      { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: '' },
      { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: '  ' },
    ];
    for (const values of typed) {
      const { service, stored } = build();
      await service.importAdapter('hero-software', 'u1', 'org1', values);
      expect(stored().baseUrl).toBe(URL);
      // Stored like a typed value, so the variable editor shows the host in use.
      expect(stored().envVars).toEqual({ HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: HOST });
    }
  });

  it('installs from a chat, which carries no values, on HERO own host', async () => {
    for (const values of [undefined, {}]) {
      const { service, stored } = build();
      await service.importAdapter('hero-software', 'u1', 'org1', values, { addressMayWait: true });
      expect(stored().baseUrl).toBe(URL);
      expect(stored().envVars).toBeNull();
    }
    // Without the chat's allowance the address is complete as well: only the key is missing.
    const { service, stored } = build();
    await service.importAdapter('hero-software', 'u1', 'org1');
    expect(stored().baseUrl).toBe(URL);
  });

  it.each(TYPED)('installs on the white-label host typed as "%s"', async (typed) => {
    const { service, stored } = build();
    await service.importAdapter('hero-software', 'u1', 'org1', { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: typed });
    expect(stored().baseUrl).toBe(WHITE_LABEL_URL);
    expect(stored().envVars).toEqual({ HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: WHITE_LABEL_HOST });
  });

  it('the setup check asks HERO own host by default and the white-label host when one is set', async () => {
    const own = build();
    const first: any = await own.service.verifyCredentials('hero-software', 'org1', { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: '' });
    expect(first.ok).toBe(true);
    expect(own.execute).toHaveBeenCalledTimes(1);
    expect(own.execute.mock.calls[0][0].baseUrl).toBe(URL);
    expect(own.execute.mock.calls[0][3]).toBe('hero_software_get_account');
    expect(own.execute.mock.calls[0][1].path).toBe(tool('hero_software_get_account').endpointMapping.path);

    for (const typed of [WHITE_LABEL_HOST, WHITE_LABEL_URL]) {
      const other = build();
      const second: any = await other.service.verifyCredentials('hero-software', 'org1', { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: typed });
      expect(second.ok).toBe(true);
      expect(other.execute).toHaveBeenCalledTimes(1);
      expect(other.execute.mock.calls[0][0].baseUrl).toBe(WHITE_LABEL_URL);
      expect(other.execute.mock.calls[0][0].envVars.HERO_API_HOST).toBe(WHITE_LABEL_HOST);
    }
  });

  it('tool calls go to the host the install stored, with the same key and operation', async () => {
    for (const [typed, url] of [['', URL], [WHITE_LABEL_URL, WHITE_LABEL_URL]] as const) {
      const { service, stored } = build();
      await service.importAdapter('hero-software', 'u1', 'org1', { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: typed });
      mockedPost.mockReset();
      mockedPost.mockResolvedValue({ data: { data: {} } });
      await call('hero_software_get_account', {}, stored().envVars!, stored().baseUrl);
      expect(mockedPost).toHaveBeenCalledTimes(1);
      const [target, body, opts] = mockedPost.mock.calls[0];
      expect(target).toBe(url);
      expect(body.query).toBe(tool('hero_software_get_account').endpointMapping.path);
      expect(opts.headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    }
  });

  it('refuses a host that is not one, on its own field, and sends nothing', async () => {
    for (const bad of ['sonepar', 'my hero account', '10.0.0.5', 'https://192.168.1.20/api/external/v7/graphql', 'localhost']) {
      const values = normalizeAdapterEnvValues(definition, { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: bad });
      expect(`${bad}:${Object.keys(checkAdapterEnvValues(definition, values))}`).toBe(`${bad}:HERO_API_HOST`);
    }
    const { service, execute, prisma } = build();
    const out: any = await service.verifyCredentials('hero-software', 'org1', { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: 'sonepar' });
    expect(out).toMatchObject({ ok: false, kind: 'invalid_input', fields: { HERO_API_HOST: expect.stringMatching(/the host of the login page/) } });
    expect(execute).not.toHaveBeenCalled();
    await expect(
      service.importAdapter('hero-software', 'u1', 'org1', { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: 'sonepar' }),
    ).rejects.toMatchObject({ response: { code: 'invalid_values' } });
    expect(prisma.connector.create).not.toHaveBeenCalled();
  });

  it('accepts what people paste, stores only the host, and never takes the scheme, a port or a path from it', () => {
    // The form checks the pattern before anything is sent, so it accepts
    // every shape the setup cleans up; what is stored is the bare host.
    const pattern = new RegExp(a.envVarMeta.HERO_API_HOST.pattern!);
    for (const typed of [...TYPED, HOST, 'hero.example-partner.com']) {
      expect(`${typed}:${pattern.test(typed.trim())}`).toBe(`${typed}:true`);
      const host = normalizeAdapterEnvValues(definition, { HERO_API_HOST: typed.trim() }).HERO_API_HOST;
      expect(`${typed}:${host}`).toMatch(/:[a-z0-9-]+(\.[a-z0-9-]+)+$/);
      expect(checkAdapterEnvValues(definition, { HERO_API_HOST: host })).toEqual({});
    }
    for (const bad of [`${HOST}:8443`, `https://${HOST}:8443/api`, 'user@host.de', 'login', '127.0.0.1', 'http://10.0.0.5/api', 'a b.de', 'ftp://login.hero-software.de']) {
      expect(`${bad}:${pattern.test(bad)}`).toBe(`${bad}:false`);
    }
    expect(a.envVarMeta.HERO_API_HOST.default).toBe(HOST);
    expect(a.envVarMeta.HERO_API_HOST.example).toBe(HOST);
    // https and the API path are the adapter's: the variable is only the host.
    expect(a.connector.baseUrl).toMatch(/^https:\/\/\{\{HERO_API_HOST\}\}\/api\/external\/v7\/graphql$/);
  });

  describe('the variable editor', () => {
    // A connector as the dashboard holds it; `update` answers with the change applied.
    const connector = (over: Record<string, unknown>) =>
      ({
        id: 'c1',
        type: 'GRAPHQL',
        authType: 'BEARER_TOKEN',
        authConfig: null,
        headers: a.connector.headers,
        credentialScope: 'ORGANIZATION',
        config: { adapterSlug: 'hero-software' },
        baseUrl: URL,
        envVars: { HERO_API_TOKEN: FAKE_TOKEN },
        ...over,
      }) as any;
    const save = async (row: any, incoming: Record<string, unknown>) => {
      const update = jest.fn(async (_id: string, data: any) => ({ ...row, ...data }));
      const { warnings } = await writeConnectorEnvVars(
        { connectorsService: { update }, mcpServer: { reloadConnectorTools: jest.fn() }, encryptionKey: 'a'.repeat(48) },
        row,
        incoming,
      );
      return { data: update.mock.calls[0][1] as { envVars: Record<string, string>; baseUrl?: string }, warnings };
    };

    it('moves a connector installed before the host existed to a white-label host', async () => {
      const { data, warnings } = await save(connector({}), { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: `https://${WHITE_LABEL_HOST}/` });
      expect(data.baseUrl).toBe(WHITE_LABEL_URL);
      expect(data.envVars.HERO_API_HOST).toBe(WHITE_LABEL_HOST);
      expect(warnings).toEqual([]);
    });

    it('leaves such a connector where it is when the host stays empty or is not sent', async () => {
      const empty = await save(connector({}), { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: '' });
      expect(empty.data.baseUrl).toBeUndefined();
      expect(empty.data.envVars.HERO_API_HOST).toBe(HOST);
      const absent = await save(connector({}), { HERO_API_TOKEN: FAKE_TOKEN });
      expect(absent.data.baseUrl).toBeUndefined();
      expect(absent.data.envVars).toEqual({ HERO_API_TOKEN: FAKE_TOKEN });
      expect(absent.warnings).toEqual([]);
    });

    it('does not reset an address pointed elsewhere by hand when the host stays empty', async () => {
      const row = connector({ baseUrl: WHITE_LABEL_URL });
      const { data } = await save(row, { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: '' });
      expect(data.baseUrl).toBeUndefined();
    });

    it('returns to HERO own host when the white-label host is cleared or removed', async () => {
      const row = connector({ baseUrl: WHITE_LABEL_URL, envVars: { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: WHITE_LABEL_HOST } });
      const cleared = await save(row, { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: '' });
      expect(cleared.data.baseUrl).toBe(URL);
      expect(cleared.data.envVars.HERO_API_HOST).toBe(HOST);
      const removed = await save(row, { HERO_API_TOKEN: FAKE_TOKEN });
      expect(removed.data.baseUrl).toBe(URL);
      expect(removed.warnings).toEqual([]);
    });

    it('fills in the address of a connector installed from a chat once the key is saved', async () => {
      const row = connector({ envVars: null });
      const { data } = await save(row, { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: '' });
      expect(data.baseUrl).toBeUndefined();
      expect(data.envVars).toEqual({ HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: HOST });
    });

    it('refuses a host that is not one', async () => {
      await expect(save(connector({}), { HERO_API_TOKEN: FAKE_TOKEN, HERO_API_HOST: 'sonepar' })).rejects.toMatchObject({
        response: { code: 'invalid_values', fields: { HERO_API_HOST: expect.any(String) } },
      });
    });
  });

  it('still offers the catalog connector to someone building one by hand on HERO own address', () => {
    const { service } = build();
    expect(service.matchByUrl(URL).map((m) => m.slug)).toContain('hero-software');
    expect(service.matchByUrl(`https://${HOST}`).map((m) => m.slug)).toContain('hero-software');
  });

  it('tells a white-label customer what to enter and why a key is refused', () => {
    expect(a.envVarMeta.HERO_API_HOST.help).toMatch(/Leave empty for HERO Software itself/);
    expect(a.envVarMeta.HERO_API_HOST.help).toContain(WHITE_LABEL_HOST);
    expect(a.instructions).toContain('`HERO_API_HOST`');
    expect(a.instructions).toContain(WHITE_LABEL_HOST);
    for (const key of ['403', 'invalid_token']) expect(a.verifyHints[key]).toMatch(/white-label HERO instance/);
  });
});

// Opt-in: RUN_HERO_SOFTWARE_LIVE=1. The refusal check needs no account; the
// schema validation and the reads need HERO_API_TOKEN. Nothing is written.
const live = process.env.RUN_HERO_SOFTWARE_LIVE === '1' ? describe : describe.skip;
live('hero-software adapter: live', () => {
  const real = !!process.env.HERO_API_TOKEN;
  // A key of a white-label instance is only accepted on its own host.
  const liveHost = process.env.HERO_API_HOST?.trim() || HOST;
  const LIVE_URL = `https://${liveHost}/api/external/v7/graphql`;
  const env = () => ({ HERO_API_TOKEN: process.env.HERO_API_TOKEN!, HERO_API_HOST: liveHost });
  const liveCall = (name: string, params: Record<string, unknown>) => call(name, params, env(), LIVE_URL);
  beforeAll(() => mockedPost.mockImplementation((url: string, data: unknown, opts: any) => actualAxios.post(url, data, opts)));
  afterAll(() => mockedPost.mockReset());

  it('answers a wrong key with 403 invalid_token', async () => {
    const res = await actualAxios.post(
      LIVE_URL,
      { query: '{ echo(message: "x") }' },
      { headers: { Authorization: `Bearer ${FAKE_TOKEN}`, 'Content-Type': 'application/json' }, validateStatus: () => true, timeout: 30000 },
    );
    expect(res.status).toBe(403);
    expect(res.data.error).toBe('invalid_token');
  }, 30000);

  (real ? it : it.skip)('every operation is valid against the live schema', async () => {
    const res = await actualAxios.post(
      LIVE_URL,
      { query: getIntrospectionQuery() },
      { headers: { Authorization: `Bearer ${env().HERO_API_TOKEN}`, 'Content-Type': 'application/json' }, timeout: 60000 },
    );
    const schema = buildClientSchema(res.data.data);
    for (const entry of a.tools) {
      const errors = validate(schema, parse(entry.endpointMapping.path)).map((e) => e.message);
      expect(`${entry.name}:${errors.join('; ')}`).toBe(`${entry.name}:`);
    }
  }, 90000);

  (real ? it : it.skip)('reads the account, contacts, projects and documents', async () => {
    const account = await liveCall('hero_software_get_account', {});
    expect(account.user.id).toBeTruthy();
    const contacts = await liveCall('hero_software_list_contacts', { last: 5 });
    expect(Array.isArray(contacts.contacts)).toBe(true);
    const projects = await liveCall('hero_software_list_projects', { last: 5 });
    expect(Array.isArray(projects.project_matches)).toBe(true);
    const documents = await liveCall('hero_software_list_documents', { last: 5 });
    expect(Array.isArray(documents.customer_documents)).toBe(true);
  }, 120000);
});
