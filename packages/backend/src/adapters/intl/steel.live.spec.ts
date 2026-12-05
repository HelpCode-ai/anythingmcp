import * as adapter from './steel.json';
import { localMcpToolName } from '../../connectors/mcp-connector-config.util';
import { resolveMcpEndpointUrl } from '../../common/url.util';

/**
 * Steel adapter: a bridge to Steel's hosted MCP server.
 * https://steel.dev/docs/control/mcp-server
 * https://steel.dev/docs/reference/mcp-tools
 *
 *   1. Static, always run: the endpoint (with every tool group requested
 *      through `features`), the project key as a Bearer token, the tool
 *      prefix, the snapshot's tool names against the remote names, the
 *      read-only annotations and the tools installed switched off.
 *   2. Live, skipped unless RUN_STEEL_LIVE=1 and STEEL_API_KEY are set:
 *      initialize and tools/list against mcp.steel.dev. No session is
 *      started and nothing is billed.
 *
 *   RUN_STEEL_LIVE=1 STEEL_API_KEY=ste-... npx jest src/adapters/intl/steel.live.spec.ts
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string }>; required?: string[] };
  endpointMapping: { method: string; path: string };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};
const a = adapter as unknown as {
  slug: string;
  instructions: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern: string; secret: boolean }>;
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, string>;
    config: { mcpToolPrefix: string; mcpPath?: string };
  };
  tools: Tool[];
};

const READ_ONLY = [
  'session_list',
  'session_live_view',
  'scrape',
  'snapshot',
  'wait',
  'get',
  'find',
  'screenshot',
  'status',
  'session_logs',
  'session_traces',
  'fetch_doc',
];

describe('steel adapter: static spec conformance', () => {
  it("bridges Steel's hosted MCP server with every tool group and the key as a Bearer token", () => {
    expect(a.slug).toBe('steel');
    expect(a.connector.type).toBe('MCP');
    expect(a.connector.baseUrl).toBe('https://mcp.steel.dev/mcp?features=sessions,web,page,extras,logs,docs');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{STEEL_API_KEY}}' });
    expect(a.connector.config).toEqual({ mcpToolPrefix: 'steel_' });
    expect(a.requiredEnvVars).toEqual(['STEEL_API_KEY']);
    expect(a.envVarMeta.STEEL_API_KEY.secret).toBe(true);
    const key = new RegExp(a.envVarMeta.STEEL_API_KEY.pattern);
    expect(key.test('ste-' + 'Ab9_'.repeat(8))).toBe(true);
    expect(key.test('Bearer ste-abc')).toBe(false);
  });

  it('keeps the features query on the endpoint the bridge calls', () => {
    const url = resolveMcpEndpointUrl(a.connector.baseUrl, a.connector.config.mcpPath);
    expect(url.origin + url.pathname).toBe('https://mcp.steel.dev/mcp');
    expect(url.searchParams.get('features')).toBe('sessions,web,page,extras,logs,docs');
  });

  it('names every tool steel_<remote name> and calls it by the remote name', () => {
    for (const t of a.tools) {
      expect(t.name).toBe(localMcpToolName(t.endpointMapping.method, a.connector.config.mcpToolPrefix));
      expect(t.name).toBe(`steel_${t.endpointMapping.method}`);
      expect(t.endpointMapping.path).toBe('/mcp');
      expect(t.name.length).toBeLessThanOrEqual(64);
    }
    expect(new Set(a.tools.map((t) => t.name)).size).toBe(a.tools.length);
    expect(a.tools.map((t) => t.endpointMapping.method)).toEqual(
      expect.arrayContaining([
        'session_create',
        'session_release',
        'scrape',
        'navigate',
        'snapshot',
        'click',
        'type',
        'fill',
        'press_key',
        'screenshot',
        'eval',
        'batch',
      ]),
    );
    expect(a.tools).toHaveLength(30);
  });

  it('requires session_id on every page tool', () => {
    const sessionless = ['session_create', 'session_list', 'scrape', 'fetch_doc', 'send_feedback'];
    for (const t of a.tools) {
      if (sessionless.includes(t.endpointMapping.method)) continue;
      expect(`${t.name}: ${t.parameters.required?.includes('session_id')}`).toBe(`${t.name}: true`);
    }
  });

  it('describes every top-level parameter and names every tool in the instructions', () => {
    for (const t of a.tools) {
      for (const [p, def] of Object.entries(t.parameters.properties ?? {})) {
        expect(`${t.name}.${p}: ${def.description ? 'ok' : 'missing'}`).toBe(`${t.name}.${p}: ok`);
      }
      expect(a.instructions).toContain(t.name);
    }
  });

  it('marks exactly the read-only tools read-only', () => {
    const ro = a.tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.endpointMapping.method);
    expect(ro.sort()).toEqual([...READ_ONLY].sort());
  });

  it('ships cancel, feedback and the viewer-only live view switched off', () => {
    const off = a.tools.filter((t) => t.enabled === false).map((t) => t.endpointMapping.method);
    expect(off.sort()).toEqual(['cancel', 'send_feedback', 'session_live_view']);
    // session_release ends the caller's own session and stops its billing: it stays on.
    expect(a.tools.find((t) => t.endpointMapping.method === 'session_release')?.enabled).not.toBe(false);
  });

  it('mentions costs and the user responsibility for the sites visited', () => {
    expect(a.instructions).toContain('credits');
    expect(a.instructions).toContain('Your responsibility');
  });

  it('uses no em or en dashes', () => {
    expect(JSON.stringify(adapter)).not.toMatch(/[–—]/);
  });
});

const live = process.env.RUN_STEEL_LIVE === '1' && process.env.STEEL_API_KEY ? describe : describe.skip;

live('steel adapter: live tools/list', () => {
  jest.setTimeout(60_000);

  async function rpc(body: unknown, session?: string) {
    const res = await fetch(a.connector.baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${process.env.STEEL_API_KEY}`,
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const data = text.trim().startsWith('{')
      ? text
      : text
          .split('\n')
          .find((l) => l.startsWith('data: '))
          ?.slice(6);
    return { res, json: data ? JSON.parse(data) : undefined };
  }

  it('lists the snapshot tools, including every tool shipped switched off', async () => {
    const init = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'anythingmcp-spec', version: '1' } },
    });
    expect(init.res.status).toBe(200);
    const session = init.res.headers.get('mcp-session-id') ?? undefined;
    await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, session);
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, session);
    const remote = new Set<string>((list.json?.result?.tools ?? []).map((t: { name: string }) => t.name));
    expect(remote.has('session_create')).toBe(true);
    expect(remote.has('scrape')).toBe(true);
    const off = a.tools.filter((t) => t.enabled === false).map((t) => t.endpointMapping.method);
    // session_live_view is app-only and a server may leave it out of the model's list.
    expect(off.filter((n) => n !== 'session_live_view' && !remote.has(n))).toEqual([]);
  });
});
