import axios from 'axios';
import * as adapter from './taskade.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { applyEnvDefaults, applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const mocked = jest.fn();
  return {
    __esModule: true,
    default: Object.assign(mocked, actual.default, { __actual: actual.default }),
    AxiosError: actual.AxiosError,
  };
});
const mockedAxios = axios as unknown as jest.Mock & { __actual: typeof axios };

/**
 * Taskade REST API v1 (https://www.taskade.com/api/documentation/v1): base
 * https://www.taskade.com/api/v1, a personal access token as a bearer token.
 *   1. Static: always runs. Base URL, auth, tool names, path parameters, writes.
 *   2. Requests: the engine with axios mocked. Method, URL and body of each write.
 *   3. Live: skipped unless RUN_TASKADE_LIVE=1. Reads workspaces, folders,
 *      projects and tasks through the engine. Nothing writes.
 *        RUN_TASKADE_LIVE=1 TASKADE_API_KEY=... npx jest src/adapters/intl/taskade.live.spec.ts
 */

type Tool = {
  name: string;
  description: string;
  parameters: { properties?: Record<string, { default?: unknown }>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, unknown>; bodyMapping?: Record<string, unknown> };
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  instructions: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { secret?: boolean; pattern?: string }>;
  probe: { tool: string };
  connector: { baseUrl: string; authType: string; authConfig: Record<string, string>; headers?: Record<string, string> };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

// Mirrors DynamicMcpTools: {{VAR}} interpolated, env defaults, then the schema defaults.
const execute = (name: string, env: Record<string, string>, params: Record<string, unknown>) => {
  const { config, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    env,
  );
  return new RestEngine({} as OAuth2TokenService, {} as LoginTokenService).execute(
    {
      baseUrl: config.baseUrl,
      authType: a.connector.authType as 'BEARER_TOKEN',
      authConfig: interpolateDeep({ ...a.connector.authConfig }, env),
      headers: config.headers,
    },
    endpointMapping as any,
    applySchemaDefaults(tool(name).parameters, applyEnvDefaults(tool(name).endpointMapping, { ...params }, env)),
  ) as Promise<any>;
};

const WRITES = [
  ['taskade_create_project', 'POST'],
  ['taskade_create_task', 'POST'],
  ['taskade_update_task', 'PUT'],
  ['taskade_complete_task', 'POST'],
  ['taskade_uncomplete_task', 'POST'],
  ['taskade_set_task_note', 'PUT'],
  ['taskade_set_task_date', 'PUT'],
];

describe('taskade adapter: static contract', () => {
  it('calls the public REST API v1 with the personal access token as a bearer token', () => {
    expect(a.slug).toBe('taskade');
    expect(a.region).toBe('intl');
    expect(a.requiredEnvVars).toEqual(['TASKADE_API_KEY']);
    expect(a.connector.baseUrl).toBe('https://www.taskade.com/api/v1');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig.token).toBe('{{TASKADE_API_KEY}}');
    expect(a.envVarMeta.TASKADE_API_KEY.secret).toBe(true);
    expect(new RegExp(a.envVarMeta.TASKADE_API_KEY.pattern!).test('Bearer abc')).toBe(false);
    expect(tool(a.probe.tool).endpointMapping).toEqual({ method: 'GET', path: '/workspaces' });
  });

  it('prefixes every tool, requires every path parameter and names every tool in the instructions', () => {
    expect(new Set(a.tools.map((t) => t.name)).size).toBe(a.tools.length);
    for (const t of a.tools) {
      expect(t.name.startsWith('taskade_')).toBe(true);
      expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
      for (const [, param] of t.endpointMapping.path.matchAll(/\{(\w+)\}/g)) expect(t.parameters.required).toContain(param);
    }
    expect(JSON.stringify(a)).not.toMatch(/[\u2013\u2014]/);
  });

  it('marks every write and asks for confirmation in its description', () => {
    const writes = a.tools.filter((t) => t.endpointMapping.method !== 'GET').map((t) => [t.name, t.endpointMapping.method]);
    expect(writes).toEqual(WRITES);
    for (const [name] of WRITES) expect(tool(name).description).toMatch(/confirm/i);
  });
});

describe('taskade adapter: requests', () => {
  const env = { TASKADE_API_KEY: ['tsk', 'dp_test'].join('') };
  const sent = () => mockedAxios.mock.calls[0][0] as any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAxios.mockResolvedValue({ status: 200, data: { ok: true }, headers: {} });
  });

  it('sends the token as a bearer token and pages tasks with limit and after', async () => {
    await execute('taskade_list_tasks', env, { project_id: 'p1', after: 't9' });
    expect(sent().method.toUpperCase()).toBe('GET');
    expect(sent().url).toBe('https://www.taskade.com/api/v1/projects/p1/tasks');
    expect(sent().params).toEqual({ limit: 100, after: 't9' });
    expect(sent().headers.Authorization).toBe(`Bearer ${env.TASKADE_API_KEY}`);
  });

  it('wraps one new task in the tasks array, with the default type and placement', async () => {
    await execute('taskade_create_task', env, { project_id: 'p1', content: 'Call the supplier' });
    expect(sent().method.toUpperCase()).toBe('POST');
    expect(sent().url).toBe('https://www.taskade.com/api/v1/projects/p1/tasks/');
    expect(sent().data).toEqual({ tasks: [{ contentType: 'text/markdown', content: 'Call the supplier', placement: 'beforeend' }] });
  });

  it('places a new task inside an existing task when task_id is given', async () => {
    await execute('taskade_create_task', env, { project_id: 'p1', content: 'Sub step', task_id: 't1', placement: 'afterbegin' });
    expect(sent().data).toEqual({ tasks: [{ contentType: 'text/markdown', content: 'Sub step', taskId: 't1', placement: 'afterbegin' }] });
  });

  it('creates a project from Markdown in a folder', async () => {
    await execute('taskade_create_project', env, { folder_id: 'w1', content: '# Plan\n\n- One' });
    expect(sent().url).toBe('https://www.taskade.com/api/v1/projects');
    expect(sent().data).toEqual({ folderId: 'w1', contentType: 'text/markdown', content: '# Plan\n\n- One' });
  });

  it('replaces the text, the note and the date of a task', async () => {
    await execute('taskade_update_task', env, { project_id: 'p1', task_id: 't1', content: 'New text' });
    expect(sent().method.toUpperCase()).toBe('PUT');
    expect(sent().url).toBe('https://www.taskade.com/api/v1/projects/p1/tasks/t1');
    expect(sent().data).toEqual({ contentType: 'text/markdown', content: 'New text' });

    jest.clearAllMocks();
    await execute('taskade_set_task_note', env, { project_id: 'p1', task_id: 't1', value: 'Bring the contract' });
    expect(sent().url).toBe('https://www.taskade.com/api/v1/projects/p1/tasks/t1/note');
    expect(sent().data).toEqual({ type: 'text/markdown', value: 'Bring the contract' });

    jest.clearAllMocks();
    const start = { date: '2026-12-31', time: '09:30', timezone: 'Europe/Berlin' };
    await execute('taskade_set_task_date', env, { project_id: 'p1', task_id: 't1', start });
    expect(sent().url).toBe('https://www.taskade.com/api/v1/projects/p1/tasks/t1/date');
    expect(sent().data).toEqual({ start });
  });

  // An empty JSON body: with no body, axios sends a form content type on a POST, and Taskade answers 415.
  it('completes and reopens a task with an empty JSON body', async () => {
    await execute('taskade_complete_task', env, { project_id: 'p1', task_id: 't1' });
    expect(sent().url).toBe('https://www.taskade.com/api/v1/projects/p1/tasks/t1/complete');
    expect(sent().data).toEqual({});
    jest.clearAllMocks();
    await execute('taskade_uncomplete_task', env, { project_id: 'p1', task_id: 't1' });
    expect(sent().url).toBe('https://www.taskade.com/api/v1/projects/p1/tasks/t1/uncomplete');
    expect(sent().data).toEqual({});
  });
});

const live = process.env.RUN_TASKADE_LIVE === '1' && process.env.TASKADE_API_KEY ? describe : describe.skip;
live('taskade adapter: live (read-only)', () => {
  beforeAll(() => mockedAxios.mockImplementation((config: any) => mockedAxios.__actual.request(config)));

  it('reads workspaces, folders, projects and tasks through the engine', async () => {
    const env = { TASKADE_API_KEY: process.env.TASKADE_API_KEY as string };
    const workspaces = await execute('taskade_list_workspaces', env, {});
    expect(workspaces.ok).toBe(true);
    const workspaceId = workspaces.items[0].id as string;
    const folders = await execute('taskade_list_folders', env, { workspace_id: workspaceId });
    expect(Array.isArray(folders.items)).toBe(true);
    const projects = await execute('taskade_list_projects', env, { folder_id: workspaceId });
    expect(Array.isArray(projects.items)).toBe(true);
    if (projects.items.length > 0) {
      const tasks = await execute('taskade_list_tasks', env, { project_id: projects.items[0].id, limit: 5 });
      expect(tasks).toHaveProperty('hasMore');
    }
  }, 60_000);
});
