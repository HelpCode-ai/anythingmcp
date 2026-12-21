import * as adapter from './kling-ai-cn.json';
import { localMcpToolName } from '../../connectors/mcp-connector-config.util';
import { needsBrowserAuthorization } from '../env-var-meta';
import { getAdapter, listAdapters } from '../catalog';
import { isExcludedAdapterSlug } from '../../mcp-server/shared-toolset';

/**
 * Static checks for the KLING AI China Mainland MCP bridge. Verified on
 * 19 Dec 2026: an unauthenticated POST to https://klingai.com/mcp/plugin
 * returns 401 with WWW-Authenticate resource_metadata pointing to
 * https://klingai.com/.well-known/oauth-protected-resource/mcp/plugin
 * (authorization server https://klingai.com/auth), and authorization-server
 * metadata includes registration_endpoint https://klingai.com/auth/register,
 * PKCE S256 and token_endpoint_auth_methods_supported ["none"].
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

const SPENDS_CREDITS = [
  'text_to_image',
  'image_to_image',
  'text_to_video',
  'image_to_video',
  'omni_ref_video',
  'motion_control',
  'draft_to_final_video',
];
const FREE = ['who_am_i', 'query_membership_and_credits', 'query_tasks', 'element_list'];
const DISABLED = ['logout'];

describe('kling-ai-cn adapter: static spec conformance', () => {
  it("bridges KLING's official China Mainland MCP server with OAuth and dynamic client registration", () => {
    expect(a.name).toBe('KLING AI (China)');
    expect(a.connector.type).toBe('MCP');
    expect(a.connector.baseUrl).toBe('https://klingai.com/mcp/plugin');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toBeUndefined();
    expect(a.connector.config).toEqual({ mcpToolPrefix: 'kling_ai_cn_', mcpOAuth: { registration: 'dcr' } });
    expect(needsBrowserAuthorization(a as never)).toBe(true);
  });

  it('asks for no key: the user signs in with KLING China after saving', () => {
    expect(a.requiredEnvVars).toEqual([]);
    expect(Object.keys(a.envVarMeta ?? {})).toEqual([]);
    expect(a.prerequisites).toMatch(/sign in with KLING/);
    expect(a.instructions).toMatch(/dynamic client registration/);
    expect(a.instructions).toMatch(/no API key, client id or secret/);
    expect(a.instructions).toMatch(/China Mainland accounts only/);
    expect(a.instructions).toMatch(/kling-video-v4_5_preview/);
  });

  it('names each tool with the prefix and calls it by its remote name', () => {
    expect(a.tools.map((t) => t.endpointMapping.method).sort()).toEqual([...SPENDS_CREDITS, ...FREE, ...DISABLED].sort());
    for (const t of a.tools) {
      expect(t.name).toBe(localMcpToolName(t.endpointMapping.method, a.connector.config.mcpToolPrefix));
      expect(t.endpointMapping.path).toBe('/mcp');
      expect(t.parameters.type).toBe('object');
      expect(t.description.length).toBeGreaterThanOrEqual(60);
    }
    expect(tool('text_to_video').name).toBe('kling_ai_cn_text_to_video');
    expect(tool('draft_to_final_video').name).toBe('kling_ai_cn_draft_to_final_video');
    expect(tool('logout').name).toBe('kling_ai_cn_logout');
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
    expect(isExcludedAdapterSlug('kling-ai-cn', 'default')).toBe(true);
    expect(isExcludedAdapterSlug('kling-ai-cn', 'chatgpt')).toBe(false);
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
