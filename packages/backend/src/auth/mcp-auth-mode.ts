/**
 * The MCP authentication mode, from `MCP_AUTH_MODE`.
 *
 * Unset (or empty) means `oauth2`, the mode the docs and `.env.example`
 * describe as the default. It used to mean `none`, so an instance started
 * without the variable served every MCP server of every workspace to anyone
 * who knew its id. `none` now has to be chosen explicitly.
 */
export type McpAuthMode = 'none' | 'legacy' | 'oauth2' | 'both';

export const DEFAULT_MCP_AUTH_MODE: McpAuthMode = 'oauth2';

export function mcpAuthMode(raw: string | undefined | null = process.env.MCP_AUTH_MODE): string {
  const value = (raw ?? '').trim();
  return value || DEFAULT_MCP_AUTH_MODE;
}
