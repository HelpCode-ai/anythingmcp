import * as adapter from './kling-ai.json';
import { localMcpToolName } from '../../connectors/mcp-connector-config.util';
import { needsBrowserAuthorization } from '../env-var-meta';
import { getAdapter, listAdapters } from '../catalog';
import { isExcludedAdapterSlug } from '../../mcp-server/shared-toolset';

/**
 * Static checks for the KLING AI MCP bridge. KLING's server lists its tools
 * only after an OAuth sign-in, so the catalog ships the tools named in KLING's
 * official plugin (github.com/klingai-tech/claude-plugin, MIT) as a snapshot;
 * the server's own list replaces it at authorization. Verified on 10 Dec 2026:
 * a 401 with resource_metadata from /mcp/plugin without a token, the
 * protected-resource document (authorization server https://kling.ai/auth),
 * and authorization-server metadata with a registration endpoint, PKCE S256
 * and the `none` token endpoint auth method (a public client).
 */

type Tool = {
  name: string;
  description: string;
  parameters: { type: string; properties: Record<string, unknown> };
  endpointMapping: { method: string; path: string };
  annotations?: Record<string, unknown>;
  enabled?: boolean;
};
const a = adapter as unknown as {
  slug: string;
  name: string;
  instructions: string;
  requiredEnvVars: string[];
  envVarMeta?: Record<string, unknown>;
  prerequisites?: string;
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, string>;
    config: { mcpToolPrefix: string; mcpOAuth?: { registration?: string } };
  };
  tools: Tool[];
};
const tool = (method: string) => a.tools.find((t) => t.endpointMapping.method === method)!;

const SPENDS_CREDITS = ['text_to_image', 'image_to_image', 'text_to_video', 'image_to_video', 'omni_ref_video', 'motion_control', 'draft_to_final_video'];
const FREE = ['who_am_i', 'query_membership_and_credits', 'query_tasks', 'element_list'];
const DISABLED = ['logout'];

describe('kling-ai adapter: static spec conformance', () => {
  it("bridges KLING's official Global MCP server with OAuth and dynamic client registration", () => {
    expect(a.name).toBe('KLING AI');
    expect(a.connector.type).toBe('MCP');
    expect(a.connector.baseUrl).toBe('https://kling.ai/mcp/plugin');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toBeUndefined();
    expect(a.connector.config).toEqual({ mcpToolPrefix: 'kling_ai_', mcpOAuth: { registration: 'dcr' } });
    expect(needsBrowserAuthorization(a as never)).toBe(true);
  });

  it('asks for no key: the user signs in with KLING after saving', () => {
    expect(a.requiredEnvVars).toEqual([]);
    expect(Object.keys(a.envVarMeta ?? {})).toEqual([]);
    expect(a.prerequisites).toMatch(/sign in with KLING/);
    expect(a.instructions).toMatch(/dynamic client registration/);
    expect(a.instructions).toMatch(/no API key, client id or secret/);
    expect(a.instructions).toMatch(/Global accounts only/);
  });

  it('names each tool with the prefix and calls it by its remote name', () => {
    expect(a.tools.map((t) => t.endpointMapping.method).sort()).toEqual([...SPENDS_CREDITS, ...FREE, ...DISABLED].sort());
    for (const t of a.tools) {
      expect(t.name).toBe(localMcpToolName(t.endpointMapping.method, a.connector.config.mcpToolPrefix));
      expect(t.endpointMapping.path).toBe('/mcp');
      expect(t.parameters.type).toBe('object');
      expect(t.description.length).toBeGreaterThanOrEqual(40);
    }
    expect(tool('text_to_video').name).toBe('kling_ai_text_to_video');
    expect(tool('logout').name).toBe('kling_ai_logout');
    expect(tool('logout').enabled).toBe(false);
  });

  it('says that generations spend KLING credits and need a yes, in the instructions and on each tool', () => {
    expect(a.instructions).toMatch(/KLING credits/);
    expect(a.instructions).toMatch(/wait for a yes/);
    expect(a.instructions).toMatch(/Never start several generations in a loop/);
    for (const m of SPENDS_CREDITS) {
      expect(tool(m).description).toMatch(/COSTS KLING CREDITS/);
      expect(tool(m).description).toMatch(/wait for a yes/);
      expect(tool(m).annotations?.readOnlyHint).toBe(false);
    }
    for (const m of FREE) expect(tool(m).annotations?.readOnlyHint).toBe(true);
    expect(a.tools.filter((t) => t.annotations?.destructiveHint === true)).toHaveLength(0);
  });

  it('is withheld from the shared Claude endpoint like the other generation services, served elsewhere', () => {
    expect(isExcludedAdapterSlug('kling-ai', 'default')).toBe(true);
    expect(isExcludedAdapterSlug('kling-ai', 'chatgpt')).toBe(false);
  });

  it('shares no tool name with another adapter and uses no em or en dashes', () => {
    const mine = new Set(a.tools.map((t) => t.name));
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const t of getAdapter(meta.slug)!.tools) expect(mine.has(t.name)).toBe(false);
    }
    expect(JSON.stringify(adapter)).not.toMatch(/[–—]/);
  });
});
