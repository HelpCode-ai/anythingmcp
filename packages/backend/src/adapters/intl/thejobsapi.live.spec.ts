import * as adapter from './thejobsapi.json';
import { localMcpToolName } from '../../connectors/mcp-connector-config.util';

/**
 * The Jobs API runs a Streamable HTTP MCP server at https://api.thejobsapi.com/mcp
 * (docs: https://thejobsapi.com/docs/mcp). Its server owns the tools; the
 * adapter's `tools` array is the snapshot the catalog shows.
 *
 *   1. Static, always runs. Pins the endpoint, the bearer key, the prefix, the
 *      three read-only tools and the install check: the server lists its tools
 *      without a key (verified live 2027-01-02), so listing alone would accept
 *      a wrong key. The probe therefore calls job_stats, which answers
 *      "Invalid or revoked API key" (isError) for a bad key.
 *
 *   2. Live, skipped unless RUN_THEJOBSAPI_LIVE=1. Without a key it lists the
 *      tools of the production server and checks that the snapshot's names
 *      and required arguments still match, runs the keyless sample server
 *      (https://thejobsapi.com/mcp/demo), and checks that a wrong key is
 *      refused with the text the probe's failWhen matches. With
 *      THEJOBSAPI_API_KEY set it also runs job_stats for US.
 *
 *   Run live with:  RUN_THEJOBSAPI_LIVE=1 npx jest src/adapters/intl/thejobsapi.live.spec.ts
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string }>; required?: string[] };
  endpointMapping: { method: string; path: string };
  annotations?: Record<string, unknown>;
};

const a = adapter as unknown as {
  slug: string;
  category: string;
  icon: string;
  instructions: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { secret?: boolean }>;
  probe: { tool: string; params: Record<string, unknown>; failWhen: { matches: string; field?: string }[] };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, string>;
    config: { mcpToolPrefix: string };
  };
  tools: Tool[];
};

const MCP_URL = 'https://api.thejobsapi.com/mcp';
const DEMO_URL = 'https://thejobsapi.com/mcp/demo';
const REMOTE_TOOLS = ['get_job', 'job_stats', 'search_jobs'];

describe('thejobsapi adapter: static spec conformance', () => {
  it("uses The Jobs API's MCP server with a bearer key", () => {
    expect(a.slug).toBe('thejobsapi');
    expect(a.category).toBe('hr');
    expect(a.icon).toBe('thejobsapi');
    expect(a.connector.type).toBe('MCP');
    expect(a.connector.baseUrl).toBe(MCP_URL);
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({ token: '{{THEJOBSAPI_API_KEY}}' });
    expect(a.connector.config).toEqual({ mcpToolPrefix: 'thejobsapi_' });
    expect(a.requiredEnvVars).toEqual(['THEJOBSAPI_API_KEY']);
    expect(a.envVarMeta.THEJOBSAPI_API_KEY.secret).toBe(true);
  });

  it('names the three tools <prefix><remote name>, calls them on /mcp and keeps them read-only', () => {
    expect(a.tools.map((t) => t.endpointMapping.method).sort()).toEqual(REMOTE_TOOLS);
    for (const t of a.tools) {
      expect(t.name).toBe(localMcpToolName(t.endpointMapping.method, a.connector.config.mcpToolPrefix));
      expect(t.endpointMapping.path).toBe('/mcp');
      expect(t.enabled).toBeUndefined();
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      for (const [p, def] of Object.entries(t.parameters.properties ?? {})) {
        expect(`${t.name}.${p}: ${def.description ? 'ok' : 'missing'}`).toBe(`${t.name}.${p}: ok`);
      }
      expect(a.instructions).toContain(t.name);
    }
    expect(a.tools.find((t) => t.name === 'thejobsapi_get_job')?.parameters.required).toEqual(['id']);
  });

  it('checks the key with a job_stats call instead of the keyless tool list', () => {
    expect(a.probe.tool).toBe('thejobsapi_job_stats');
    expect(a.probe.params).toEqual({ country: 'US' });
    const rule = new RegExp(a.probe.failWhen[0].matches, 'i');
    expect(rule.test('Invalid or revoked API key. Check your key at /dashboard/keys')).toBe(true);
    expect(rule.test('Send your The Jobs API key as `Authorization: Bearer <key>`.')).toBe(true);
    expect(a.probe.failWhen[0].field).toBe('THEJOBSAPI_API_KEY');
  });

  it('has no em dash and never says it bridges or wraps a server', () => {
    const text = JSON.stringify(a);
    expect(text).not.toMatch(/\u2014/);
    expect(`${a.instructions} ${JSON.stringify((adapter as { description?: string }).description)}`).not.toMatch(/\bbridg|\bwrap/i);
  });
});

async function rpc(url: string, method: string, params: unknown, key?: string): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

const live = process.env.RUN_THEJOBSAPI_LIVE === '1' ? describe : describe.skip;
live('thejobsapi adapter: live', () => {
  it('lists the same tools and required arguments as the snapshot, without a key', async () => {
    const init = await rpc(MCP_URL, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'anythingmcp-spec', version: '1' } });
    expect(init.result.serverInfo.name).toBe('thejobsapi');
    const list = await rpc(MCP_URL, 'tools/list', {});
    const remote = list.result.tools as { name: string; inputSchema: { required?: string[] } }[];
    expect(remote.map((t) => t.name).sort()).toEqual(REMOTE_TOOLS);
    for (const t of remote) {
      const snap = a.tools.find((s) => s.endpointMapping.method === t.name)!;
      expect(snap.parameters.required ?? []).toEqual(t.inputSchema.required ?? []);
    }
  }, 60_000);

  it('refuses a wrong key with the text the probe matches', async () => {
    const res = await rpc(MCP_URL, 'tools/call', { name: 'job_stats', arguments: { country: 'US' } }, 'tja_live_not_a_real_key');
    expect(res.result.isError).toBe(true);
    expect(new RegExp(a.probe.failWhen[0].matches, 'i').test(res.result.content[0].text)).toBe(true);
  }, 60_000);

  it('searches the keyless sample server', async () => {
    const res = await rpc(DEMO_URL, 'tools/call', { name: 'search_jobs', arguments: { title: 'nurse', limit: 1 } });
    const body = JSON.parse(res.result.content[0].text) as { sample: { country: string }; jobs: unknown[] };
    expect(body.sample.country).toBe('US');
    expect(Array.isArray(body.jobs)).toBe(true);
  }, 60_000);

  const withKey = process.env.THEJOBSAPI_API_KEY ? it : it.skip;
  withKey('counts US jobs with a real key', async () => {
    const res = await rpc(MCP_URL, 'tools/call', { name: 'job_stats', arguments: { country: 'US' } }, process.env.THEJOBSAPI_API_KEY);
    expect(res.result.isError).not.toBe(true);
  }, 60_000);
});
