import axios from 'axios';
import * as adapter from './dracoon.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * DRACOON adapter (REST API v4).
 *
 * Static checks always run: the OAuth 2.0 authorization-code setup on the
 * tenant's own host (`/oauth/authorize`, `/oauth/token`, scope `all`, client
 * authentication with HTTP Basic as DRACOON's own Swagger UI does it), every
 * tool's method and path against the OpenAPI document the tenant serves at
 * `/api/spec_v4` (DRACOON API 5.62), the switched-off set (deletes and room
 * permission changes), the read-only hints of the two POSTs that only issue
 * download tokens, and the request bodies of the most used writes.
 * https://dracoon.team/api/
 *
 * Live checks run only with RUN_DRACOON_LIVE=1. Without credentials they read
 * the public version endpoint of DRACOON's own tenant and confirm that an
 * API call without a token is refused. With DRACOON_URL and
 * DRACOON_ACCESS_TOKEN (an access token of any user) they read the account
 * and the top-level rooms. Reads only.
 *
 *   RUN_DRACOON_LIVE=1 DRACOON_URL=https://yourcompany.dracoon.cloud DRACOON_ACCESS_TOKEN=... \
 *     npx jest src/adapters/de/dracoon.live.spec.ts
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
  DRACOON_URL: 'https://acme.dracoon.cloud',
  DRACOON_CLIENT_ID: 'anythingmcp_app',
  DRACOON_CLIENT_SECRET: 'Secret0123456789Ab',
};
const BASE = 'https://acme.dracoon.cloud/api';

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
const ok = (status = 200) => mockedAxios.mockResolvedValueOnce({ status, data: {}, headers: {} });
const header = (req: { headers: Record<string, string> }, name: string) =>
  Object.entries(req.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

// Method and path of every tool, as in the tenant's /api/spec_v4 (API 5.62).
const ROUTES: Record<string, [string, string]> = {
  dracoon_get_my_account: ['GET', '/v4/user/account'],
  dracoon_list_nodes: ['GET', '/v4/nodes'],
  dracoon_search_nodes: ['GET', '/v4/nodes/search'],
  dracoon_get_node: ['GET', '/v4/nodes/{node_id}'],
  dracoon_get_node_path: ['GET', '/v4/nodes/{node_id}/parents'],
  dracoon_create_folder: ['POST', '/v4/nodes/folders'],
  dracoon_update_folder: ['PUT', '/v4/nodes/folders/{folder_id}'],
  dracoon_update_file: ['PUT', '/v4/nodes/files/{file_id}'],
  dracoon_create_room: ['POST', '/v4/nodes/rooms'],
  dracoon_update_room: ['PUT', '/v4/nodes/rooms/{room_id}'],
  dracoon_move_nodes: ['POST', '/v4/nodes/{target_parent_id}/move_to'],
  dracoon_copy_nodes: ['POST', '/v4/nodes/{target_parent_id}/copy_to'],
  dracoon_create_download_url: ['POST', '/v4/nodes/files/{file_id}/downloads'],
  dracoon_download_file: ['GET', '/v4/downloads/{token}'],
  dracoon_create_zip_download_url: ['POST', '/v4/nodes/zip'],
  dracoon_create_upload_channel: ['POST', '/v4/nodes/files/uploads'],
  dracoon_upload_file_content: ['POST', '/v4/uploads/{token}'],
  dracoon_complete_upload: ['PUT', '/v4/uploads/{token}'],
  dracoon_get_upload_status: ['GET', '/v4/nodes/files/uploads/{upload_id}'],
  dracoon_list_file_versions: ['GET', '/v4/nodes/files/versions/{reference_id}'],
  dracoon_list_comments: ['GET', '/v4/nodes/{node_id}/comments'],
  dracoon_add_comment: ['POST', '/v4/nodes/{node_id}/comments'],
  dracoon_list_download_shares: ['GET', '/v4/shares/downloads'],
  dracoon_get_download_share: ['GET', '/v4/shares/downloads/{share_id}'],
  dracoon_create_download_share: ['POST', '/v4/shares/downloads'],
  dracoon_send_download_share_email: ['POST', '/v4/shares/downloads/{share_id}/email'],
  dracoon_delete_download_share: ['DELETE', '/v4/shares/downloads/{share_id}'],
  dracoon_list_upload_shares: ['GET', '/v4/shares/uploads'],
  dracoon_create_upload_share: ['POST', '/v4/shares/uploads'],
  dracoon_send_upload_share_email: ['POST', '/v4/shares/uploads/{share_id}/email'],
  dracoon_list_room_users: ['GET', '/v4/nodes/rooms/{room_id}/users'],
  dracoon_list_room_groups: ['GET', '/v4/nodes/rooms/{room_id}/groups'],
  dracoon_set_room_user_permissions: ['PUT', '/v4/nodes/rooms/{room_id}/users'],
  dracoon_list_room_events: ['GET', '/v4/nodes/rooms/{room_id}/events'],
  dracoon_list_recycle_bin: ['GET', '/v4/nodes/{room_id}/deleted_nodes'],
  dracoon_restore_deleted_nodes: ['POST', '/v4/nodes/deleted_nodes/actions/restore'],
  dracoon_delete_nodes: ['DELETE', '/v4/nodes'],
  dracoon_delete_node: ['DELETE', '/v4/nodes/{node_id}'],
  dracoon_list_users: ['GET', '/v4/users'],
  dracoon_list_groups: ['GET', '/v4/groups'],
};

const SWITCHED_OFF = ['dracoon_delete_download_share', 'dracoon_delete_node', 'dracoon_delete_nodes', 'dracoon_set_room_user_permissions'];
// POSTs that only hand out a short-lived download token.
const READ_POSTS = ['dracoon_create_download_url', 'dracoon_create_zip_download_url'];

describe('dracoon adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('signs in with OAuth 2.0 authorization code on the tenant host', () => {
    expect(a.slug).toBe('dracoon');
    expect(a.region).toBe('de');
    expect(a.category).toBe('storage');
    expect(a.icon).toBe('dracoon');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('{{DRACOON_URL}}/api');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      clientId: '{{DRACOON_CLIENT_ID}}',
      clientSecret: '{{DRACOON_CLIENT_SECRET}}',
      authorizationUrl: '{{DRACOON_URL}}/oauth/authorize',
      tokenUrl: '{{DRACOON_URL}}/oauth/token',
      scopes: 'all',
      tokenAuthMethod: 'client_secret_basic',
    });
    expect(a.connector.healthcheckPath).toBe('/v4/user/account');
    expect(a.requiredEnvVars).toEqual(['DRACOON_URL', 'DRACOON_CLIENT_ID', 'DRACOON_CLIENT_SECRET']);
    expect(a.envVarMeta.DRACOON_CLIENT_SECRET).toMatchObject({ kind: 'credential', secret: true });
    for (const name of a.requiredEnvVars) expect(new RegExp(a.envVarMeta[name].pattern!).test(ENV[name])).toBe(true);
    const url = new RegExp(a.envVarMeta.DRACOON_URL.pattern!);
    for (const good of ['https://acme.dracoon.cloud', 'https://dracoon.example.com', 'https://dms.example.de:8443']) expect(url.test(good)).toBe(true);
    for (const bad of ['acme.dracoon.cloud', 'https://acme.dracoon.cloud/', 'https://acme.dracoon.cloud/api', 'http://acme.dracoon.cloud']) {
      expect(url.test(bad)).toBe(false);
    }
  });

  it('probes the signed-in account and explains 401, 403, 404 and rate limits', () => {
    expect(a.probe).toEqual({ tool: 'dracoon_get_my_account', params: {} });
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
    for (const name of mine) expect(name).toMatch(/^dracoon_[a-z0-9_]+$/);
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

  it('installs deletes and permission changes switched off and marks reads read-only', () => {
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name).sort()).toEqual(SWITCHED_OFF);
    for (const entry of a.tools) {
      const m = entry.endpointMapping;
      if (m.method === 'DELETE') expect(entry.enabled).toBe(false);
      const readOnly = m.method === 'GET' || READ_POSTS.includes(entry.name);
      expect(annotationsOf(entry).readOnlyHint).toBe(readOnly);
    }
  });

  it('uploads in three steps with the file as a multipart part named file', () => {
    const upload = tool('dracoon_upload_file_content').endpointMapping;
    expect(upload.bodyEncoding).toBe('form-data');
    expect(upload.bodyMapping).toEqual({ file: { __file: '$file' } });
    expect(tool('dracoon_create_upload_channel').parameters.required).toEqual(['parent_id', 'name']);
    expect(tool('dracoon_complete_upload').parameters.required).toEqual(['token']);
    expect(tool('dracoon_download_file').responseMapping).toEqual({ binary: { maxBytes: 10485760 } });
    const token = new RegExp(tool('dracoon_download_file').parameters.properties!.token.pattern!);
    expect(token.test('aB3dE5fG7hJ9kL1mN')).toBe(true);
    expect(token.test('../x')).toBe(false);
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/—/);
  });

  it('lists and searches nodes with the bearer token and the documented query names', async () => {
    ok();
    await call('dracoon_list_nodes', { parent_id: 5, filter: 'type:eq:file', sort: 'updatedAt:desc' });
    let req = sent();
    expect(req.url).toBe(`${BASE}/v4/nodes`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(header(req, 'Authorization')).toBe('Bearer test-token');
    expect(req.params).toEqual({ parent_id: 5, filter: 'type:eq:file', sort: 'updatedAt:desc', limit: 100 });

    ok();
    await call('dracoon_search_nodes', { search_string: '*.pdf', parent_id: 5 });
    req = sent();
    expect(req.url).toBe(`${BASE}/v4/nodes/search`);
    expect(req.params).toEqual({ search_string: '*.pdf', parent_id: 5, depth_level: -1, limit: 100 });
  });

  it('updates a folder, moves nodes and creates a download URL with the documented bodies', async () => {
    ok();
    await call('dracoon_update_folder', { folder_id: 42, name: 'Archiv 2026', notes: '' });
    let req = sent();
    expect(String(req.method).toUpperCase()).toBe('PUT');
    expect(req.url).toBe(`${BASE}/v4/nodes/folders/42`);
    expect(req.data).toEqual({ name: 'Archiv 2026' });

    ok();
    await call('dracoon_move_nodes', { target_parent_id: 77, items: [{ id: 1 }, { id: 2, name: 'b.pdf' }] });
    req = sent();
    expect(String(req.method).toUpperCase()).toBe('POST');
    expect(req.url).toBe(`${BASE}/v4/nodes/77/move_to`);
    expect(req.data).toEqual({ items: [{ id: 1 }, { id: 2, name: 'b.pdf' }], resolutionStrategy: 'autorename' });

    ok();
    await call('dracoon_create_download_url', { file_id: 9 });
    expect(sent().url).toBe(`${BASE}/v4/nodes/files/9/downloads`);
  });

  it('completes an upload, shares a file and deletes nodes with the documented bodies', async () => {
    ok(201);
    await call('dracoon_complete_upload', { token: 'tok123', resolution_strategy: 'fail' });
    let req = sent();
    expect(String(req.method).toUpperCase()).toBe('PUT');
    expect(req.url).toBe(`${BASE}/v4/uploads/tok123`);
    expect(req.data).toEqual({ resolutionStrategy: 'fail' });

    ok(201);
    await call('dracoon_create_download_share', {
      node_id: 9,
      expiration: { enableExpiration: true, expireAt: '2027-01-31T23:59:00Z' },
      max_downloads: 3,
    });
    req = sent();
    expect(req.url).toBe(`${BASE}/v4/shares/downloads`);
    expect(req.data).toEqual({ nodeId: 9, expiration: { enableExpiration: true, expireAt: '2027-01-31T23:59:00Z' }, maxDownloads: 3 });

    ok();
    await call('dracoon_send_download_share_email', { share_id: 4, recipients: ['a@example.org'], body: 'Hier die Unterlagen' });
    expect(sent().url).toBe(`${BASE}/v4/shares/downloads/4/email`);
    expect(sent().data).toEqual({ recipients: ['a@example.org'], body: 'Hier die Unterlagen' });

    ok(204);
    await call('dracoon_delete_nodes', { node_ids: [1, 2] });
    req = sent();
    expect(String(req.method).toUpperCase()).toBe('DELETE');
    expect(req.url).toBe(`${BASE}/v4/nodes`);
    expect(req.data).toEqual({ nodeIds: [1, 2] });
  });
});

// Opt-in: RUN_DRACOON_LIVE=1. The first test needs no account (it uses
// DRACOON's own tenant dracoon.team); the reads need DRACOON_URL and
// DRACOON_ACCESS_TOKEN. Nothing is written.
const live = process.env.RUN_DRACOON_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('dracoon: live', () => {
  it('serves the public version and refuses an API call without a token', async () => {
    const version = await liveFetch.get('https://dracoon.team/api/v4/public/software/version', { validateStatus: () => true });
    expect(version.status).toBe(200);
    expect(typeof version.data.restApiVersion).toBe('string');
    const refused = await liveFetch.get('https://dracoon.team/api/v4/user/account', { validateStatus: () => true });
    expect(refused.status).toBe(401);
  });

  it('reads the account and the top-level rooms', async () => {
    const base = process.env.DRACOON_URL;
    const token = process.env.DRACOON_ACCESS_TOKEN;
    if (!base || !token) throw new Error('Set DRACOON_URL and DRACOON_ACCESS_TOKEN for the live reads');
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const account = await liveFetch.get(`${base}/api/v4/user/account`, { headers, validateStatus: () => true });
    expect(account.status).toBe(200);
    expect(typeof account.data.id).toBe('number');
    const rooms = await liveFetch.get(`${base}/api/v4/nodes`, { headers, params: { parent_id: 0, limit: 5 }, validateStatus: () => true });
    expect(rooms.status).toBe(200);
    expect(Array.isArray(rooms.data.items)).toBe(true);
    expect(typeof rooms.data.range.total).toBe('number');
  });
});
