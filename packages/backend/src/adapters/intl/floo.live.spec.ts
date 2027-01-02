import * as adapter from './floo.json';
import { localMcpToolName } from '../../connectors/mcp-connector-config.util';

/**
 * Floo adapter: a bridge to Floo's hosted MCP server.
 * https://getfloo.com/docs/guides/mcp
 *
 *   1. Static, always run: the endpoint, the API key as a Bearer token, the
 *      tool prefix, the snapshot's tool names against the remote names, the
 *      read-only annotations and the tools installed switched off.
 *   2. Live, skipped unless RUN_FLOO_LIVE=1 and FLOO_KEY are set: initialize
 *      and tools/list against api.getfloo.com. Nothing is created or billed.
 *
 *   RUN_FLOO_LIVE=1 FLOO_KEY=<key> npx jest src/adapters/intl/floo.live.spec.ts
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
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
    config: { mcpToolPrefix: string };
  };
  tools: Tool[];
};

const READ_ONLY = [
  'list_orgs',
  'list_apps',
  'plan_deploy',
  'get_app_status',
  'list_files',
  'read_file',
  'poll_github_setup',
  'list_deploys',
  'get_deploy',
  'list_deploy_steps',
  'get_logs',
  'list_releases',
  'get_spend_cap',
  'get_paygo_balance',
  'search_api',
  'read_api',
  'search_app_api',
  'read_app_api',
];

describe('floo adapter: static spec conformance', () => {
  it("bridges Floo's hosted MCP server with the key as a Bearer token", () => {
    expect(a.slug).toBe('floo');
    expect(a.connector.type).toBe('MCP');
    expect(a.connector.baseUrl).toBe('https://api.getfloo.com/mcp');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{FLOO_KEY}}' });
    expect(a.connector.config).toEqual({ mcpToolPrefix: 'floo_' });
    expect(a.requiredEnvVars).toEqual(['FLOO_KEY']);
    expect(a.envVarMeta.FLOO_KEY.secret).toBe(true);
    const key = new RegExp(a.envVarMeta.FLOO_KEY.pattern);
    expect(key.test('some-key-value')).toBe(true);
    expect(key.test('Bearer some-key-value')).toBe(false);
  });

  it('names every tool floo_<remote name> and calls it by the remote name', () => {
    for (const t of a.tools) {
      expect(t.name).toBe(localMcpToolName(t.endpointMapping.method, a.connector.config.mcpToolPrefix));
      expect(t.name).toBe(`floo_${t.endpointMapping.method}`);
      expect(t.endpointMapping.path).toBe('/mcp');
      expect(t.name.length).toBeLessThanOrEqual(64);
      expect(a.instructions).toContain(t.name);
    }
    expect(new Set(a.tools.map((t) => t.name)).size).toBe(a.tools.length);
    expect(a.tools).toHaveLength(31);
  });

  it('marks exactly the read-only tools read-only', () => {
    const ro = a.tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.endpointMapping.method);
    expect(ro.sort()).toEqual([...READ_ONLY].sort());
  });

  it('ships promote, rollback and the generic write tools switched off', () => {
    const off = a.tools.filter((t) => t.enabled === false).map((t) => t.endpointMapping.method);
    expect(off.sort()).toEqual(['promote_app', 'rollback_deploy', 'write_api', 'write_app_api']);
  });

  it('uses no em or en dashes', () => {
    expect(JSON.stringify(adapter)).not.toMatch(/[–—]/);
  });
});

const live = process.env.RUN_FLOO_LIVE === '1' && process.env.FLOO_KEY ? describe : describe.skip;

live('floo adapter: live tools/list', () => {
  jest.setTimeout(60_000);

  async function rpc(body: unknown, session?: string) {
    const res = await fetch(a.connector.baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${process.env.FLOO_KEY}`,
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

  it('lists the snapshot tools', async () => {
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
    expect(remote.has('list_orgs')).toBe(true);
    expect(remote.has('plan_deploy')).toBe(true);
    const missing = a.tools.map((t) => t.endpointMapping.method).filter((n) => !remote.has(n));
    expect(missing).toEqual([]);
  });
});
