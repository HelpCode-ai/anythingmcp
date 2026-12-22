import axios from 'axios';
import * as adapter from './everos.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

/**
 * EverOS memory API by EverMind (Cloud OpenAPI at
 * https://docs.evermind.ai/api-reference/openapi.json, the open-source server's
 * docs/api.md in github.com/EverMind-AI/EverOS), checked on 22 Dec 2026 against
 * a self-hosted EverOS 1.8.0: `/api/v2/memory/*` and `/api/v2/tasks` have the
 * same request bodies on EverOS Cloud (`https://api.evermind.ai`,
 * `Authorization: Bearer <key>`) and on a self-hosted server (no sign-in of
 * its own). Only tools both serve are in the adapter.
 *
 * Static part: always runs, through the real RestEngine with axios mocked.
 * Live part: writes two messages under a throw-away user id, reads them back
 * and deletes them again. Against a local self-hosted server:
 *   RUN_EVEROS_LIVE=1 EVEROS_URL=http://127.0.0.1:8000 npx jest src/adapters/intl/everos
 * Against EverOS Cloud (uses a little of the plan's quota):
 *   RUN_EVEROS_LIVE=1 EVEROS_API_KEY=... npx jest src/adapters/intl/everos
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

type Schema = { type?: string; description?: string; enum?: unknown[]; minimum?: number; properties?: Record<string, Schema>; required?: string[]; items?: Schema };
type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters?: { properties?: Record<string, Schema>; required?: string[] };
  endpointMapping: { method: string; path: string; timeoutMs?: number; queryParams?: Record<string, unknown>; bodyMapping?: Record<string, unknown>; headers?: Record<string, string> };
  annotations?: Record<string, boolean>;
};
const a = adapter as unknown as {
  description: string;
  prerequisites: string;
  requiredEnvVars: string[];
  optionalEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string; default?: string; help?: string }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params: Record<string, unknown> };
  instructions: string;
  connector: { baseUrl: string; authType: string; authConfig: Record<string, string>; headers: Record<string, string>; healthcheckPath: string };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};
// Every argument a tool reads: {path} segments, "$arg" values and "${arg}" inside strings.
const used = (t: Tool) => {
  const m = t.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.replace(/\{\{\w+\}\}/g, '').matchAll(/\{(\w+)\}/g)) out.add(p);
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.startsWith('$') && !v.includes('${')) out.add(v.slice(1));
      for (const [, p] of v.matchAll(/\$\{(\w+)\}/g)) out.add(p);
    } else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  walk(m.headers ?? {});
  return out;
};
const annotationsOf = (t: Tool) => deriveToolAnnotations({ name: t.name, connectorType: 'REST', endpointMapping: t.endpointMapping, annotations: t.annotations } as never);

const CLOUD = 'https://api.evermind.ai';
// Built at runtime so no literal looks like a real credential.
const FAKE_KEY = ['ev', '-', 'Qw7'.repeat(13)].join('');
const CLOUD_ENV: Record<string, string> = { EVEROS_API_KEY: FAKE_KEY, EVEROS_URL: CLOUD };

const callWith = (env: Record<string, string>, name: string, params: Record<string, unknown>) => {
  const { config, endpointMapping } = interpolateConnectorConfig({ baseUrl: a.connector.baseUrl, headers: a.connector.headers }, tool(name).endpointMapping, env);
  return new RestEngine({} as OAuth2TokenService, {} as LoginTokenService).execute(
    { baseUrl: config.baseUrl, authType: a.connector.authType, authConfig: interpolateDeep(a.connector.authConfig, env), headers: config.headers } as never,
    endpointMapping as never,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...env },
  ) as Promise<any>;
};
const call = (name: string, params: Record<string, unknown>) => callWith(CLOUD_ENV, name, params);
const sent = () => mockedAxios.mock.calls[0][0];
const ok = () => {
  mockedAxios.mockReset();
  mockedAxios.mockResolvedValue({ data: {}, status: 200, headers: {} });
};

const SWITCHED_OFF = ['everos_delete_memories', 'everos_delete_memories_by_ids'];
const WRITES = ['everos_add_messages', 'everos_flush_session', ...SWITCHED_OFF];

describe('everos adapter: static spec conformance', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('sends the key as a bearer token to EverOS Cloud unless EVEROS_URL names another server', async () => {
    expect(a.requiredEnvVars).toEqual(['EVEROS_API_KEY']);
    expect(a.optionalEnvVars).toEqual(['EVEROS_URL']);
    expect(a.connector.baseUrl).toBe('{{EVEROS_URL}}');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{EVEROS_API_KEY}}' });
    expect(a.envVarMeta.EVEROS_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    expect(a.envVarMeta.EVEROS_URL).toMatchObject({ kind: 'address', default: CLOUD });
    expect(a.envVarMeta.EVEROS_URL.secret).toBeUndefined();

    const key = new RegExp(a.envVarMeta.EVEROS_API_KEY.pattern!);
    expect(key.test(FAKE_KEY)).toBe(true);
    expect(key.test(`Bearer ${FAKE_KEY}`)).toBe(false);
    const url = new RegExp(a.envVarMeta.EVEROS_URL.pattern!);
    for (const good of [CLOUD, 'http://127.0.0.1:8000', 'https://everos.yourcompany.com', 'https://intranet.yourcompany.com/everos']) expect(`${good}:${url.test(good)}`).toBe(`${good}:true`);
    for (const bad of ['api.evermind.ai', `${CLOUD}/`, 'https://everos.yourcompany.com/everos/', 'ftp://everos.yourcompany.com']) expect(`${bad}:${url.test(bad)}`).toBe(`${bad}:false`);

    ok();
    await call('everos_get_user_profile', { user_id: 'user_42' });
    expect(sent().url).toBe(`${CLOUD}/api/v2/memory/get`);
    expect(sent().headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);

    ok();
    await callWith({ EVEROS_API_KEY: 'self-hosted', EVEROS_URL: 'http://127.0.0.1:8000' }, 'everos_list_tasks', {});
    expect(sent().url).toBe('http://127.0.0.1:8000/api/v2/tasks');
  });

  it('maps every tool to the method and path EverOS Cloud and a self-hosted server share', () => {
    const table = Object.fromEntries(a.tools.map((t) => [t.name, `${t.endpointMapping.method} ${t.endpointMapping.path}`]));
    expect(table).toEqual({
      everos_search_memories: 'POST /api/v2/memory/search',
      everos_list_memories: 'POST /api/v2/memory/get',
      everos_get_user_profile: 'POST /api/v2/memory/get',
      everos_add_messages: 'POST /api/v2/memory/add',
      everos_flush_session: 'POST /api/v2/memory/flush',
      everos_list_tasks: 'GET /api/v2/tasks',
      everos_get_task: 'GET /api/v2/tasks/{task_id}',
      everos_delete_memories: 'POST /api/v2/memory/delete',
      everos_delete_memories_by_ids: 'POST /api/v2/memory/delete_by_ids',
    });
    // Routes only one of the two serves stay out: Cloud's context, update, edit,
    // feedback, rebuild, tags and knowledge bases, the server's /health and ome.
    for (const t of a.tools) expect(t.endpointMapping.path).toMatch(/^\/api\/v2\/(memory\/(search|get|add|flush|delete|delete_by_ids)|tasks(\/\{task_id\})?)$/);
    expect(a.connector.healthcheckPath).toBe('/api/v2/tasks');
  });

  it('adds messages as given, each with sender, role, a millisecond timestamp and content', async () => {
    const item = tool('everos_add_messages').parameters!.properties!.messages.items!;
    expect(item.required).toEqual(['sender_id', 'role', 'timestamp', 'content']);
    expect(item.properties!.role.enum).toEqual(['user', 'assistant', 'tool']);
    // EverOS Cloud rejects a timestamp in seconds: the schema keeps it at 13 digits.
    expect(item.properties!.timestamp).toMatchObject({ type: 'integer', minimum: 1_000_000_000_000 });
    expect(Date.UTC(2027, 0, 1)).toBe(1798761600000);
    expect(item.properties!.timestamp.description).toContain('2027-01-01T00:00:00Z is 1798761600000');

    ok();
    const messages = [
      { sender_id: 'user_42', sender_name: 'Alice', role: 'user', timestamp: 1798761600000, content: 'I prefer window seats.' },
      { sender_id: 'assistant', role: 'assistant', timestamp: 1798761601000, content: 'Noted.' },
    ];
    await call('everos_add_messages', { session_id: 's1', messages });
    expect(sent().method).toBe('POST');
    expect(sent().data).toEqual({ session_id: 's1', messages });
    expect(sent().timeout).toBe(120000);

    ok();
    await call('everos_add_messages', { session_id: 's1', messages, async_mode: false, app_id: 'shop', project_id: 'support' });
    expect(sent().data).toEqual({ session_id: 's1', messages, async_mode: false, app_id: 'shop', project_id: 'support' });

    ok();
    await call('everos_flush_session', { session_id: 's1' });
    expect(sent().data).toEqual({ session_id: 's1' });
  });

  it('searches and lists with the owner at the top level and sends only what was given', async () => {
    ok();
    await call('everos_search_memories', { query: 'seat?', user_id: 'user_42', method: 'keyword', top_k: 5, include_profile: true, filters: { session_id: 's1' } });
    expect(sent().data).toEqual({ query: 'seat?', user_id: 'user_42', method: 'keyword', top_k: 5, include_profile: true, filters: { session_id: 's1' } });

    ok();
    await call('everos_search_memories', { query: 'deploys', agent_id: 'support-bot' });
    expect(sent().data).toEqual({ query: 'deploys', agent_id: 'support-bot' });

    ok();
    await call('everos_list_memories', { memory_type: 'episode', user_id: 'user_42', page: 2, page_size: 50, sort_order: 'asc' });
    expect(sent().data).toEqual({ memory_type: 'episode', user_id: 'user_42', page: 2, page_size: 50, sort_order: 'asc' });

    // Exactly one of user_id and agent_id: neither may be required nor carry a default.
    for (const name of ['everos_search_memories', 'everos_list_memories']) {
      const p = tool(name).parameters!;
      expect(p.required).not.toContain('user_id');
      expect(p.required).not.toContain('agent_id');
      expect(p.properties!.user_id.description).toContain('never both');
      expect(p.properties!.agent_id.description).toContain('never both');
    }
    expect(tool('everos_search_memories').parameters!.properties!.method.enum).toEqual(['keyword', 'vector', 'hybrid', 'agentic']);
    expect(tool('everos_list_memories').parameters!.properties!.memory_type.enum).toEqual(['episode', 'profile', 'agent_case', 'agent_skill']);
  });

  it('reads a profile and deletes by id with the fixed memory type in the body', async () => {
    ok();
    await call('everos_get_user_profile', { user_id: 'user_42', app_id: 'shop' });
    expect(sent().data).toEqual({ memory_type: 'profile', user_id: 'user_42', app_id: 'shop' });

    ok();
    await call('everos_delete_memories_by_ids', { memory_ids: ['m1', 'm2'], user_id: 'user_42', reason: { code: 'outdated' } });
    expect(sent().url).toBe(`${CLOUD}/api/v2/memory/delete_by_ids`);
    expect(sent().data).toEqual({ memory_type: 'episode', memory_ids: ['m1', 'm2'], user_id: 'user_42', reason: { code: 'outdated' } });

    ok();
    await call('everos_delete_memories', { user_id: 'user_42', session_id: 's1' });
    expect(sent().data).toEqual({ user_id: 'user_42', session_id: 's1' });
  });

  it('lists tasks with the filters both servers know and reads one by the request id', async () => {
    ok();
    await call('everos_list_tasks', { session_id: 's1', status: 'queued', page: 2, page_size: 10 });
    expect(sent().method).toBe('GET');
    expect(sent().url).toBe(`${CLOUD}/api/v2/tasks`);
    expect(sent().params).toEqual({ session_id: 's1', status: 'queued', page: 2, page_size: 10 });
    // start and end exist only on EverOS Cloud, app_id and project_id only on the server.
    expect(Object.keys(tool('everos_list_tasks').parameters!.properties!).sort()).toEqual(['page', 'page_size', 'session_id', 'status']);

    ok();
    await call('everos_get_task', { task_id: 'ae78d3f689c941eea135893e702fd171' });
    expect(sent().url).toBe(`${CLOUD}/api/v2/tasks/ae78d3f689c941eea135893e702fd171`);
  });

  it('switches off exactly the two deletes, marks them destructive and names them in the instructions', () => {
    const off = a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort();
    expect(off).toEqual(SWITCHED_OFF);
    for (const name of SWITCHED_OFF) {
      expect(annotationsOf(tool(name)).destructiveHint).toBe(true);
      expect(tool(name).description).toContain('It cannot be undone. Installed switched off.');
    }
    expect(a.instructions).toContain('**Switched off at install**: `everos_delete_memories` and `everos_delete_memories_by_ids`; they cannot be undone');
    expect(a.instructions).toContain('so an admin switches them on when the team needs them.');
    for (const t of a.tools) expect(t.endpointMapping.path).not.toContain('purge');
  });

  it('marks the POST search, list and profile read-only, and add, flush and the deletes as writes', () => {
    for (const t of a.tools) {
      const ann = annotationsOf(t);
      expect(`${t.name}:${ann.readOnlyHint}`).toBe(`${t.name}:${!WRITES.includes(t.name)}`);
    }
    expect(annotationsOf(tool('everos_add_messages')).destructiveHint).toBe(false);
    expect(annotationsOf(tool('everos_flush_session')).destructiveHint).toBe(false);
  });

  it('every tool is prefixed, every declared parameter reaches the request and path parameters are required', () => {
    for (const t of a.tools) {
      expect(t.name).toMatch(/^everos_[a-z_]+$/);
      const u = used(t);
      const props = Object.keys(t.parameters?.properties ?? {});
      for (const p of props) expect(`${t.name}:${p}:${u.has(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of u) expect(`${t.name}:${p}:${props.includes(p)}`).toBe(`${t.name}:${p}:true`);
      for (const [p, schema] of Object.entries(t.parameters?.properties ?? {})) expect(`${t.name}.${p}:${typeof schema.description}`).toBe(`${t.name}.${p}:string`);
      for (const [, p] of t.endpointMapping.path.matchAll(/\{(\w+)\}/g)) expect(t.parameters?.required).toContain(p);
    }
  });

  it('probes with the profile read and documents every tool in the instructions, without em dashes', () => {
    expect(a.probe).toEqual({ tool: 'everos_get_user_profile', params: { user_id: 'anythingmcp-setup-check' } });
    expect(annotationsOf(tool(a.probe.tool)).readOnlyHint).toBe(true);
    for (const p of tool(a.probe.tool).parameters?.required ?? []) expect(Object.keys(a.probe.params)).toContain(p);
    const names = new Set(a.tools.map((t) => t.name));
    const mentioned = [...a.instructions.matchAll(/\beveros_[a-z_]+/g), ...a.tools.flatMap((t) => [...t.description.matchAll(/\beveros_[a-z_]+/g)])].map((m) => m[0]);
    for (const name of mentioned) expect(names).toContain(name);
    for (const name of names) expect(a.instructions).toContain(`\`${name}\``);
    expect(JSON.stringify(adapter)).not.toMatch(/[–—]/);
  });

  it('says how it behaves on AnythingMCP Cloud and self-hosted, and never sells the vendor MCP server', () => {
    expect(a.instructions).toContain('SSRF_ALLOWED_HOSTS');
    expect(a.instructions).toContain('On **AnythingMCP Cloud** the server must be reachable from the internet over HTTPS.');
    expect(a.envVarMeta.EVEROS_URL.help).toContain('Leave empty for EverOS Cloud');
    for (const status of ['401', '403', '404', 'unreachable', 'rate_limited']) expect(Object.keys(a.verifyHints)).toContain(status);
    const texts = [a.description, a.prerequisites, a.instructions, ...a.tools.map((t) => t.description)].join('\n');
    expect(texts).not.toMatch(/MCP server|official MCP|bridge/i);
  });
});

const live = process.env.RUN_EVEROS_LIVE === '1' ? describe : describe.skip;
live('everos adapter: live (writes under a throw-away user, then deletes it)', () => {
  const env = (): Record<string, string> => ({
    EVEROS_URL: process.env.EVEROS_URL || (process.env.EVEROS_API_KEY ? CLOUD : 'http://127.0.0.1:8000'),
    EVEROS_API_KEY: process.env.EVEROS_API_KEY || 'self-hosted',
  });
  const run = (name: string, params: Record<string, unknown> = {}) => callWith(env(), name, params);
  const stamp = Date.now();
  const user = `amcp-live-${stamp}`;
  const session = `amcp-live-session-${stamp}`;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeAll(() => {
    mockedAxios.mockReset();
    mockedAxios.mockImplementation((cfg: unknown) => mockedAxios.__actual(cfg as never));
  });
  afterAll(async () => {
    // Leave nothing behind, also when an assertion above failed.
    await run('everos_delete_memories', { session_id: session }).catch(() => undefined);
    await run('everos_delete_memories', { user_id: user }).catch(() => undefined);
  });

  it('passes the setup probe and lists tasks', async () => {
    const probe = await run(a.probe.tool, a.probe.params);
    expect(Array.isArray(probe.data.profiles)).toBe(true);
    const tasks = await run('everos_list_tasks', { page_size: 1 });
    expect(Array.isArray(tasks.data.items)).toBe(true);
    await expect(run('everos_get_task', { task_id: 'anythingmcp-no-such-task' })).rejects.toThrow(/404/);
  }, 60_000);

  it('refuses both owners at once, a kind that does not fit the owner and a timestamp that is missing', async () => {
    await expect(run('everos_search_memories', { query: 'x', user_id: user, agent_id: 'a', method: 'keyword' })).rejects.toThrow(/4(00|22)/);
    await expect(run('everos_list_memories', { memory_type: 'agent_case', user_id: user })).rejects.toThrow(/422/);
    await expect(run('everos_add_messages', { session_id: session, messages: [{ sender_id: user, role: 'user', content: 'no timestamp' }] })).rejects.toThrow(/4(00|22)/);
  }, 60_000);

  it('adds two messages, flushes them into an episode, finds it and deletes it', async () => {
    const messages = [
      { sender_id: user, sender_name: 'Live Check', role: 'user', timestamp: stamp, content: 'My favourite tea is sencha and I drink it every morning.' },
      { sender_id: 'assistant', role: 'assistant', timestamp: stamp + 1000, content: 'Noted: sencha in the morning.' },
    ];
    const added = await run('everos_add_messages', { session_id: session, messages, async_mode: false });
    expect(added.data.message_count).toBe(2);
    expect(['accumulated', 'extracted']).toContain(added.data.status);

    if (added.data.status === 'accumulated') {
      const buffered = await run('everos_search_memories', { query: 'tea', user_id: user, method: 'keyword', filters: { session_id: session } });
      expect(buffered.data.unprocessed_messages.map((m: { content: string }) => m.content)).toContain(messages[0].content);
      const flushed = await run('everos_flush_session', { session_id: session });
      expect(flushed.data.status).toBe('extracted');
    }
    expect((await run('everos_flush_session', { session_id: session })).data.status).toBe('no_extraction');

    // A memory is listed as soon as it is extracted and indexed: seconds.
    let episodes: { id: string; session_id: string }[] = [];
    for (let i = 0; i < 30 && episodes.length === 0; i++) {
      await sleep(2000);
      episodes = (await run('everos_list_memories', { memory_type: 'episode', user_id: user, page_size: 5 })).data.episodes;
    }
    expect(episodes.length).toBeGreaterThan(0);
    expect(episodes[0].session_id).toBe(session);

    const found = await run('everos_search_memories', { query: 'sencha tea', user_id: user, method: 'keyword', top_k: 5, include_profile: true });
    for (const key of ['episodes', 'profiles', 'agent_cases', 'agent_skills', 'unprocessed_messages']) expect(Array.isArray(found.data[key])).toBe(true);
    expect((await run('everos_get_user_profile', { user_id: user })).data.count).toBeLessThanOrEqual(1);

    const byId = await run('everos_delete_memories_by_ids', { memory_ids: [episodes[0].id], user_id: user, reason: { code: 'other', note: 'AnythingMCP live check' } });
    expect(byId.data).toMatchObject({ memory_type: 'episode', success: true, deleted: 1 });
    const gone = await run('everos_delete_memories', { user_id: user });
    expect(gone.data.filters).toEqual(['user_id']);
    expect((await run('everos_list_memories', { memory_type: 'episode', user_id: user })).data.total_count).toBe(0);
  }, 180_000);
});
