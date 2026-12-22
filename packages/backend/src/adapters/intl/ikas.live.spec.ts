import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { Kind, OperationDefinitionNode, parse, print } from 'graphql';
import * as adapter from './ikas.json';
import { GraphqlEngine } from '../../connectors/engines/graphql.engine';
import { GraphqlSchemaService } from '../../connectors/engines/graphql-schema.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { PrismaService } from '../../common/prisma.service';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * ikas Admin API v2 (GraphQL, https://builders.ikas.com/docs/admin-api):
 * private app with client credentials at api.myikas.com, 50 requests per 10
 * seconds, Unix millisecond timestamps, page/limit pagination.
 *
 * Every document was validated against the published v2 schema. ikas answers
 * introspection and validates documents without a token, so the live part
 * repeats that check with no credentials; with IKAS_CLIENT_ID and
 * IKAS_CLIENT_SECRET it also reads the app, products and orders.
 *   RUN_IKAS_LIVE=1 IKAS_CLIENT_ID=... IKAS_CLIENT_SECRET=... \
 *     npx jest src/adapters/intl/ikas.live.spec.ts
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
const http = (axios as unknown as { __actual: typeof axios }).__actual;

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string; enum?: unknown[]; default?: unknown }>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, string> };
  annotations?: { readOnlyHint?: boolean };
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  instructions: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, string>;
  probe: { tool: string };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers: Record<string, string>; config: { graphqlBuiltinsOff: string[] } };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const operation = (entry: Tool) =>
  parse(entry.endpointMapping.path).definitions.find((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION)!;
const variables = (entry: Tool) =>
  (operation(entry).variableDefinitions ?? []).map((v) => ({
    name: v.variable.name.value,
    nonNull: v.type.kind === Kind.NON_NULL_TYPE,
    type: print(v.type),
  }));

const ENDPOINT = 'https://api.myikas.com/api/v2/admin/graphql';
const TOKEN_URL = 'https://api.myikas.com/api/admin/oauth/token';
const ENV: Record<string, string> = { IKAS_CLIENT_ID: 'b1f0c2d4-0000-4000-8000-000000000001', IKAS_CLIENT_SECRET: 's_test0123456789abcdef' };

describe('ikas adapter: static contract', () => {
  it('uses the v2 endpoint with private app client credentials', () => {
    expect(a.slug).toBe('ikas');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('e-commerce');
    expect(a.icon).toBe('ikas');
    expect(a.connector.type).toBe('GRAPHQL');
    expect(a.connector.baseUrl).toBe(ENDPOINT);
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      grant: 'client_credentials',
      clientId: '{{IKAS_CLIENT_ID}}',
      clientSecret: '{{IKAS_CLIENT_SECRET}}',
      tokenUrl: TOKEN_URL,
      tokenAuthMethod: 'client_secret_post',
    });
    expect(a.connector.config.graphqlBuiltinsOff).toEqual(['mutation', 'subscription', 'schema']);
    expect(a.requiredEnvVars).toEqual(['IKAS_CLIENT_ID', 'IKAS_CLIENT_SECRET']);
    expect(a.envVarMeta.IKAS_CLIENT_SECRET).toMatchObject({ kind: 'credential', secret: true });
    for (const key of a.requiredEnvVars) expect(new RegExp(a.envVarMeta[key].pattern!).test(ENV[key])).toBe(true);
  });

  it('asks for the token with the client id and secret in the form body', async () => {
    const service = new OAuth2TokenService(
      {} as PrismaService,
      { get: () => 'test-encryption-key-32-chars!!!!' } as unknown as ConfigService,
    );
    mockedPost.mockReset().mockResolvedValue({ data: { access_token: 'tok', expires_in: 14400, token_type: 'Bearer' } });
    await expect(service.getAccessToken(interpolateDeep({ ...a.connector.authConfig }, ENV))).resolves.toBe('tok');
    const [url, body] = mockedPost.mock.calls[0] as [string, string];
    expect(url).toBe(TOKEN_URL);
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: 'client_credentials',
      client_id: ENV.IKAS_CLIENT_ID,
      client_secret: ENV.IKAS_CLIENT_SECRET,
    });
  });

  it('parses every document and maps each variable to one declared parameter', () => {
    for (const entry of a.tools) {
      expect(`${entry.name}:${operation(entry).operation}`).toBe(`${entry.name}:${entry.endpointMapping.method}`);
      const names = variables(entry).map((v) => v.name).sort().join(',');
      const mapping = entry.endpointMapping.queryParams ?? {};
      expect(`${entry.name}:${Object.keys(mapping).sort().join(',')}`).toBe(`${entry.name}:${names}`);
      expect(`${entry.name}:${Object.keys(entry.parameters.properties ?? {}).sort().join(',')}`).toBe(`${entry.name}:${names}`);
      for (const [key, value] of Object.entries(mapping)) expect(value).toBe(`$${key}`);
      for (const v of variables(entry)) {
        const required = (entry.parameters.required ?? []).includes(v.name);
        expect(`${entry.name}:${v.name}:${v.nonNull}`).toBe(`${entry.name}:${v.name}:${required}`);
      }
      for (const prop of Object.values(entry.parameters.properties ?? {})) expect(prop.description).toBeTruthy();
    }
  });

  it('prefixes every tool and shares no tool name with another adapter', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^ikas_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
  });

  it('switches the cancellations off and has no refund or delete mutation', () => {
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual([
      'ikas_cancel_fulfillment',
      'ikas_cancel_order_lines',
    ]);
    for (const entry of a.tools) {
      expect(entry.annotations?.readOnlyHint).toBe(entry.endpointMapping.method === 'query');
      if (entry.endpointMapping.method === 'mutation') expect(entry.endpointMapping.path).not.toMatch(/refundOrder|delete[A-Z]/);
    }
    expect(tool('ikas_update_package_status').parameters.properties?.status.enum).toEqual(['READY_FOR_SHIPMENT', 'FULFILLED', 'DELIVERED']);
  });

  it('probes the app and names every tool in the instructions', () => {
    expect(a.probe).toEqual({ tool: 'ikas_get_app' });
    for (const entry of a.tools) expect(a.instructions).toContain(`\`${entry.name}\``);
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
    expect(JSON.stringify(adapter)).not.toMatch(/\u2014/);
  });
});

describe('ikas adapter: requests', () => {
  const call = (name: string, params: Record<string, unknown>) =>
    new GraphqlEngine(
      { getAccessToken: jest.fn().mockResolvedValue('tok') } as unknown as OAuth2TokenService,
      {} as LoginTokenService,
      {} as GraphqlSchemaService,
    ).execute(
      { baseUrl: a.connector.baseUrl, authType: 'OAUTH2', authConfig: interpolateDeep(a.connector.authConfig, ENV), headers: a.connector.headers } as never,
      tool(name).endpointMapping as never,
      applySchemaDefaults(tool(name).parameters as never, params),
    );
  const sentVariables = () => JSON.parse(JSON.stringify(mockedPost.mock.calls[0][1].variables));

  beforeEach(() => mockedPost.mockReset().mockResolvedValue({ data: { data: {} } }));

  it('lists open orders newest first with the bearer token', async () => {
    await call('ikas_list_orders', { package_status: { eq: 'UNFULFILLED' }, ordered_at: { gte: 1764547200000 } });
    const [url, , options] = mockedPost.mock.calls[0];
    expect(url).toBe(ENDPOINT);
    expect(options.headers.Authorization).toBe('Bearer tok');
    expect(sentVariables()).toEqual({
      package_status: { eq: 'UNFULFILLED' },
      ordered_at: { gte: 1764547200000 },
      sort: '-orderedAt',
      page: 1,
      limit: 20,
    });
  });

  it('leaves out optional values, so an update changes only what was given', async () => {
    await call('ikas_update_customer', { customer_id: 'c1', note: 'VIP' });
    expect(sentVariables()).toEqual({ customer_id: 'c1', note: 'VIP' });
  });

  it('sets one stock value and ships without notifying the customer by default', async () => {
    await call('ikas_set_variant_stock', { product_id: 'p', variant_id: 'v', stock_location_id: 'l', stock_count: 0 });
    expect(sentVariables()).toEqual({ product_id: 'p', variant_id: 'v', stock_location_id: 'l', stock_count: 0 });
    mockedPost.mockClear();
    await call('ikas_fulfill_order', { order_id: 'o', tracking_number: 'T1', cargo_company_id: 'MNG_KARGO' });
    expect(sentVariables()).toEqual({ order_id: 'o', tracking_number: 'T1', cargo_company_id: 'MNG_KARGO', notify_customer: false });
  });
});

const live = process.env.RUN_IKAS_LIVE === '1';
(live ? describe : describe.skip)('ikas: live (read-only)', () => {
  const post = (query: string, vars: Record<string, unknown> = {}, token?: string) =>
    http.post(ENDPOINT, { query, variables: vars }, {
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      validateStatus: () => true,
    });

  it('every document validates against the published schema', async () => {
    const { buildClientSchema, getIntrospectionQuery, validate } = await import('graphql');
    const data = (await post(getIntrospectionQuery())).data.data;
    const schema = buildClientSchema(data);
    for (const entry of a.tools) {
      const errors = validate(schema, parse(entry.endpointMapping.path)).map((e) => e.message).join('; ');
      expect(`${entry.name}: ${errors}`).toBe(`${entry.name}: `);
    }
  }, 60_000);

  const tokenFor = (id: string, secret: string) =>
    http.post(TOKEN_URL, new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }).toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      validateStatus: () => true,
    });

  it('refuses wrong client credentials', async () => {
    expect([400, 401]).toContain((await tokenFor('not-a-client', 'not-a-secret')).status);
  }, 60_000);

  const id = process.env.IKAS_CLIENT_ID;
  const secret = process.env.IKAS_CLIENT_SECRET;
  (id && secret ? it : it.skip)('reads the app, products and orders', async () => {
    const token = (await tokenFor(id!, secret!)).data.access_token as string;
    expect(token).toBeTruthy();
    for (const [name, vars] of [
      ['ikas_get_app', {}],
      ['ikas_list_products', { page: 1, limit: 1 }],
      ['ikas_list_orders', { page: 1, limit: 1, sort: '-orderedAt' }],
    ] as const) {
      const res = await post(tool(name).endpointMapping.path, vars, token);
      expect(`${name}:${JSON.stringify(res.data.errors)}`).toBe(`${name}:undefined`);
    }
  }, 60_000);
});
