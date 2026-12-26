import { sharedEndpointMode } from './shared-toolset';

/**
 * How the registry is filled. `on-demand` is the default on Cloud and
 * `eager` everywhere else; MCP_TOOL_REGISTRY sets it by hand. The `direct`
 * surface of the shared /mcp endpoint is served by the MCP library from its
 * own list of every tool, so it needs the eager registry.
 */
export function toolRegistryMode(): 'on-demand' | 'eager' {
  if (sharedEndpointMode() !== 'fixed') return 'eager';
  const value = (process.env.MCP_TOOL_REGISTRY || '').trim().toLowerCase();
  if (value === 'eager' || value === 'on-demand') return value;
  return process.env.DEPLOYMENT_MODE === 'cloud' ? 'on-demand' : 'eager';
}
