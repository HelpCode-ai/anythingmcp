import * as adapter from './vikunja.json';
import { McpClientEngine } from '../../connectors/engines/mcp-client.engine';
import type { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { describeAdapterEnvVars } from '../env-var-meta';
import { localMcpToolName } from '../../connectors/mcp-connector-config.util';
import { mergeDiscoveredMcpTools } from '../mcp-adapter.util';
import type { DiscoveredMcpTool } from '../../connectors/connectors.service';

/**
 * Two layers for the Vikunja adapter (read-only by default):
 *
 *   1. Static: always runs. Pins the connector settings, the URL and token
 *      patterns, the tool snapshot, that every tool that is not read-only
 *      ships switched off (including the generic do_action), and that the
 *      texts people read describe projects and tasks.
 *
 *   2. Live: skipped unless RUN_VIKUNJA_LIVE=1 with VIKUNJA_URL and
 *      VIKUNJA_API_TOKEN set. VIKUNJA_API_TOKEN must be a token created with
 *      the "Read only" preset (Settings > MCP in Vikunja 2.7.0 or later).
 *      Only reads run; the write check never changes data. Against a local
 *      instance the SSRF guard has to allow it:
 *
 *        RUN_VIKUNJA_LIVE=1 VIKUNJA_URL=http://localhost:3456 \
 *          VIKUNJA_API_TOKEN=tk_... SSRF_ALLOWED_HOSTS=localhost \
 *          npx jest src/adapters/intl/vikunja.live.spec.ts
 *
 *      Optionally add VIKUNJA_FULL_API_TOKEN (a token with the Full access
 *      preset) to compare the snapshot with the complete tool list. That
 *      token is only used to list tools.
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, unknown>; required?: string[] };
  endpointMapping: { method: string; path: string };
  annotations?: Record<string, unknown>;
};

const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  unlisted?: boolean;
  description: string;
  instructions: string;
  prerequisites: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string; help?: string; example?: string }>;
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, string>;
    config: { mcpToolPrefix: string };
  };
  probe?: unknown;
  tools: Tool[];
};

const PREFIX = a.connector.config.mcpToolPrefix;

const READ_TOOLS = [
  'buckets_list',
  'filter_syntax',
  'labels_list',
  'labels_read',
  'project_views_list',
  'projects_list',
  'projects_read',
  'task_assignees_list',
  'task_comments_list',
  'task_comments_read',
  'tasks_list',
  'tasks_read',
  'user_show',
  'users_search',
];

const SWITCHED_OFF_TOOLS = [
  'do_action',
  'find_action',
  'labels_create',
  'labels_delete',
  'labels_update',
  'projects_create',
  'projects_delete',
  'projects_update',
  'task_assignees_create',
  'task_assignees_delete',
  'task_bucket_update',
  'task_comments_create',
  'task_comments_delete',
  'task_comments_update',
  'task_references_upsert',
  'tasks_bulk_create',
  'tasks_bulk_update',
  'tasks_create',
  'tasks_delete',
  'tasks_update',
];

const remoteName = (t: Tool) => t.endpointMapping.method;

describe('vikunja adapter: static spec conformance', () => {
  it('is an intl project-management connector to the Vikunja API v2 endpoint with a Bearer token', () => {
    expect(a.unlisted).toBeUndefined();
    expect(a.slug).toBe('vikunja');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('project-management');
    expect(a.connector.type).toBe('MCP');
    expect(a.connector.baseUrl).toBe('{{VIKUNJA_URL}}/api/v2/mcp');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{VIKUNJA_API_TOKEN}}' });
    expect(PREFIX).toBe('vikunja_');
    expect(a.requiredEnvVars).toEqual(['VIKUNJA_URL', 'VIKUNJA_API_TOKEN']);
  });

  it('checks the setup by listing the tools, so it declares no probe', () => {
    expect(a.probe).toBeUndefined();
  });

  it('validates the URL variable: HTTP(S), no credentials, query, fragment, trailing slash or MCP path', () => {
    const url = new RegExp(a.envVarMeta.VIKUNJA_URL.pattern!);
    for (const ok of [
      'https://vikunja.example.com',
      'http://localhost:3456',
      'http://192.168.1.10:3456',
      'https://example.com/vikunja',
      'https://api.example.com',
    ]) {
      expect(url.test(ok)).toBe(true);
    }
    for (const bad of [
      'https://vikunja.example.com/',
      'https://vikunja.example.com/api',
      'https://vikunja.example.com/api/',
      'https://vikunja.example.com/api/v1',
      'https://vikunja.example.com/api/v2/mcp',
      'https://example.com/vikunja/api/v2/mcp',
      'https://user:secret@vikunja.example.com',
      'https://vikunja.example.com?x=1',
      'https://vikunja.example.com#top',
      'https://vikunja.example.com/vikunja?x=1',
      'vikunja.example.com',
      'ftp://vikunja.example.com',
      'https://vikunja example.com',
    ]) {
      expect(url.test(bad)).toBe(false);
    }
    expect(a.envVarMeta.VIKUNJA_URL.help).toMatch(/public over HTTPS/);
  });

  it('validates the token variable: tk_ prefix, stored as a secret', () => {
    const token = new RegExp(a.envVarMeta.VIKUNJA_API_TOKEN.pattern!);
    expect(token.test(`tk_${'a1b2c3d4e5'.repeat(4)}`)).toBe(true);
    expect(token.test('tk_abc')).toBe(false);
    expect(token.test('abcdefghijklmnop')).toBe(false);
    expect(token.test(`Bearer tk_${'a1b2c3d4e5'.repeat(4)}`)).toBe(false);
    const described = describeAdapterEnvVars(a as never);
    expect(described.find((d) => d.name === 'VIKUNJA_URL')!.kind).toBe('address');
    expect(described.find((d) => d.name === 'VIKUNJA_API_TOKEN')!.secret).toBe(true);
  });

  it('names each tool with the prefix and calls it by its remote name', () => {
    for (const t of a.tools) {
      expect(t.name).toBe(localMcpToolName(remoteName(t), PREFIX));
      expect(t.name.length).toBeLessThanOrEqual(64);
      expect(t.endpointMapping.path).toBe('/mcp');
      expect(t.description.length).toBeGreaterThanOrEqual(40);
    }
    expect(new Set(a.tools.map((t) => t.name)).size).toBe(a.tools.length);
    for (const t of a.tools) {
      expect(t.parameters).toMatchObject({ type: 'object', properties: expect.any(Object) });
    }
    expect(a.tools.map(remoteName).sort()).toEqual([...READ_TOOLS, ...SWITCHED_OFF_TOOLS].sort());
  });

  it('keeps the read tools on', () => {
    const on = a.tools.filter((t) => t.enabled !== false).map(remoteName);
    expect(on.sort()).toEqual([...READ_TOOLS].sort());
    for (const t of a.tools.filter((x) => READ_TOOLS.includes(remoteName(x)))) {
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
  });

  it('ships every write, delete or mixed tool switched off, including do_action', () => {
    const off = a.tools.filter((t) => t.enabled === false).map(remoteName);
    expect(off.sort()).toEqual([...SWITCHED_OFF_TOOLS].sort());
    expect(a.tools.find((t) => remoteName(t) === 'do_action')!.enabled).toBe(false);
    for (const t of a.tools.filter((x) => x.annotations?.readOnlyHint !== true)) {
      expect(t.enabled).toBe(false);
    }
    for (const t of a.tools.filter((x) => /_(create|update|delete|upsert)$|^do_action$|_bulk_/.test(remoteName(x)))) {
      expect(t.enabled).toBe(false);
      expect(t.annotations?.readOnlyHint).toBe(false);
    }
    for (const t of a.tools.filter((x) => /_delete$/.test(remoteName(x)))) {
      expect(t.annotations?.destructiveHint).toBe(true);
    }
  });

  it('describes projects and tasks to people, not a relay of the vendor server', () => {
    const copy = [a.description, a.prerequisites, a.instructions, ...a.tools.map((t) => t.description)];
    for (const text of copy) {
      expect(text).not.toMatch(/bridg|relay|proxy|official MCP|MCP server|Vikunja'?s MCP|\/api\/v2\/mcp/i);
    }
    for (const text of [a.description, ...a.tools.map((t) => t.description)]) {
      expect(text).not.toMatch(/MCP/);
    }
    expect(a.description).toMatch(/projects and tasks/);
    expect(a.instructions).toMatch(/Read only/);
    expect(a.instructions).toMatch(/2\.7\.0/);
    expect(a.prerequisites).toMatch(/2\.7\.0/);
    expect(a.prerequisites).toMatch(/Read only/);
  });

  it('uses no em or en dashes', () => {
    expect(JSON.stringify(adapter)).not.toMatch(/[\u2013\u2014]/);
  });
});

const live = process.env.RUN_VIKUNJA_LIVE === '1' ? describe : describe.skip;

live('vikunja adapter: live (read-only token)', () => {
  const baseUrl = `${process.env.VIKUNJA_URL ?? ''}/api/v2/mcp`;
  const connection = (token: string | undefined) => ({
    baseUrl,
    authType: 'BEARER_TOKEN',
    authConfig: { token },
  });
  const engine = new McpClientEngine({} as unknown as OAuth2TokenService);

  const listed = async (token = process.env.VIKUNJA_API_TOKEN): Promise<DiscoveredMcpTool[]> =>
    (await engine.listTools(connection(token))).map((rt) => ({
      name: rt.name,
      description: rt.description,
      parameters: rt.inputSchema,
      endpointMapping: { method: rt.name, path: '/mcp' },
      outputSchema: (rt.outputSchema as Record<string, unknown>) ?? null,
      annotations: (rt.annotations as Record<string, unknown>) ?? null,
    }));

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await engine.execute(
      connection(process.env.VIKUNJA_API_TOKEN),
      { method: name, path: '/mcp' },
      args,
    )) as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> };
    return result;
  };

  let discovered: DiscoveredMcpTool[];

  beforeAll(async () => {
    if (!process.env.VIKUNJA_URL || !process.env.VIKUNJA_API_TOKEN) {
      throw new Error('Set VIKUNJA_URL and VIKUNJA_API_TOKEN (a token with the Read only preset) to run the live tests.');
    }
    discovered = await listed();
  });

  it('lists only tools the snapshot knows, and the read tools among them', () => {
    const names = discovered.map((t) => t.name);
    const snapshot = a.tools.map(remoteName);
    for (const n of names) expect(snapshot).toContain(n);
    for (const n of ['projects_list', 'projects_read', 'tasks_list', 'tasks_read', 'labels_list']) {
      expect(names).toContain(n);
    }
  });

  it('installs nothing that can write as switched on', () => {
    const installed = mergeDiscoveredMcpTools(a.tools as never, discovered, PREFIX);
    const on = installed.filter((t) => (t as { enabled?: boolean }).enabled !== false);
    expect(on.length).toBeGreaterThan(0);
    for (const t of on) {
      expect(READ_TOOLS.map((n) => PREFIX + n)).toContain(t.name);
      expect((t as { annotations?: Record<string, unknown> }).annotations?.readOnlyHint).toBe(true);
    }
    const doAction = installed.find((t) => t.name === `${PREFIX}do_action`);
    if (doAction) expect((doAction as { enabled?: boolean }).enabled).toBe(false);
  });

  it('reads projects and tasks', async () => {
    const projects = await call('projects_list', { fields: ['id', 'title'] });
    expect(projects.isError).toBeFalsy();
    const items = (projects.structuredContent?.items ?? []) as Array<{ id: number }>;
    expect(Array.isArray(items)).toBe(true);

    const tasks = await call('tasks_list', {
      filter: 'done = false && due_date < now+7d',
      filter_timezone: 'UTC',
      fields: ['id', 'title', 'due_date'],
    });
    expect(tasks.isError).toBeFalsy();
    const taskItems = (tasks.structuredContent?.items ?? []) as Array<{ id: number }>;
    expect(Array.isArray(taskItems)).toBe(true);

    const labels = await call('labels_list', {});
    expect(labels.isError).toBeFalsy();

    const syntax = await call('filter_syntax', {});
    expect(syntax.isError).toBeFalsy();

    const me = await call('user_show', { fields: ['username'] });
    expect(me.isError).toBeFalsy();

    if (items.length > 0) {
      const project = await call('projects_read', { id: items.find((p) => p.id > 0)?.id ?? items[0].id, fields: ['id', 'title'] });
      expect(project.isError).toBeFalsy();
    }
    if (taskItems.length > 0) {
      const task = await call('tasks_read', { task: taskItems[0].id, format: 'markdown', fields: ['id', 'title', 'description'] });
      expect(task.isError).toBeFalsy();
      const comments = await call('task_comments_list', { task: taskItems[0].id });
      expect(comments.isError).toBeFalsy();
    }
  });

  it('rejects a write with a read-only token, without changing anything', async () => {
    const names = discovered.map((t) => t.name);
    if (names.includes('tasks_create')) {
      // The token can write: not a Read only token, so do not try a write.
      return;
    }
    const outcome = await call('tasks_create', { project: 1, title: 'must not be created' }).then(
      (r) => r,
      (e: unknown) => ({ isError: true, message: String(e) }),
    );
    expect(outcome.isError).toBe(true);
  });

  it('refuses a wrong token', async () => {
    await expect(listed(`tk_${'0'.repeat(40)}`)).rejects.toBeDefined();
  });

  const full = process.env.VIKUNJA_FULL_API_TOKEN ? it : it.skip;
  full('matches the complete tool list of a Full access token', async () => {
    const all = await listed(process.env.VIKUNJA_FULL_API_TOKEN);
    expect(all.map((t) => t.name).sort()).toEqual(a.tools.map(remoteName).sort());
    const installed = mergeDiscoveredMcpTools(a.tools as never, all, PREFIX);
    const off = installed.filter((t) => (t as { enabled?: boolean }).enabled === false).map((t) => t.name);
    expect(off.sort()).toEqual(SWITCHED_OFF_TOOLS.map((n) => PREFIX + n).sort());
  });
});
