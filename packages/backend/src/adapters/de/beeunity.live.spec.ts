import * as adapter from './beeunity.json';
import { localMcpToolName } from '../../connectors/mcp-connector-config.util';

/**
 * Static conformance of the beeUnity MCP adapter: bridges beeUnity's native
 * Streamable-HTTP MCP at <host>/api/mcp/rest with Bearer {api_key}:{api_secret}
 * (same credentials as /api-keys and X-API-Key / X-API-Secret on /api/v1).
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, any>; required?: string[] };
  endpointMapping: { method: string; path: string };
  annotations?: Record<string, unknown>;
};

const a = adapter as unknown as {
  slug: string;
  name: string;
  instructions: string;
  prerequisites: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { kind?: string; secret?: boolean; pattern?: string }>;
  verifyHints: Record<string, unknown>;
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, string>;
    config: { mcpToolPrefix: string; mcpPath?: string; mcpOAuth?: unknown };
  };
  tools: Tool[];
};

describe('beeunity adapter: static spec conformance', () => {
  it('bridges beeUnity /api/mcp/rest with API key+secret as a Bearer token', () => {
    expect(a.slug).toBe('beeunity');
    expect(a.connector.type).toBe('MCP');
    expect(a.connector.baseUrl).toBe('{{BEEUNITY_URL}}/api/mcp/rest');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig).toEqual({
      token: '{{BEEUNITY_API_KEY}}:{{BEEUNITY_API_SECRET}}',
    });
    expect(a.connector.config.mcpToolPrefix).toBe('beeunity_mcp_');
    expect(a.connector.config.mcpOAuth).toBeUndefined();
    expect(a.requiredEnvVars).toEqual([
      'BEEUNITY_URL',
      'BEEUNITY_API_KEY',
      'BEEUNITY_API_SECRET',
    ]);
  });

  it('accepts beeunity.cloud hosts and treats key/secret as credentials', () => {
    const url = new RegExp(a.envVarMeta.BEEUNITY_URL.pattern!);
    for (const ok of [
      'https://app.beeunity.cloud',
      'https://dev.beeunity.cloud',
      'https://beta.beeunity.cloud',
    ]) {
      expect(url.test(ok)).toBe(true);
    }
    for (const bad of [
      'https://app.beeunity.cloud/',
      'https://app.beeunity.cloud/api/mcp/rest',
      'http://app.beeunity.cloud',
      'https://example.com',
    ]) {
      expect(url.test(bad)).toBe(false);
    }
    expect(a.envVarMeta.BEEUNITY_API_KEY.secret).toBe(true);
    expect(a.envVarMeta.BEEUNITY_API_SECRET.secret).toBe(true);
    expect(a.envVarMeta.BEEUNITY_URL.kind).toBe('address');
  });

  it('names each tool with the prefix and calls it by its remote name', () => {
    expect(a.tools.length).toBeGreaterThan(20);
    for (const t of a.tools) {
      expect(t.name).toBe(
        localMcpToolName(t.endpointMapping.method, a.connector.config.mcpToolPrefix),
      );
      expect(t.endpointMapping.path).toBe('/api/mcp/rest');
      expect(t.description.length).toBeGreaterThanOrEqual(40);
    }
    const methods = a.tools.map((t) => t.endpointMapping.method);
    expect(methods).toEqual(expect.arrayContaining([
      'inventory.locations.list',
      'inventory.stock.list',
      'ship.instructions.list',
      'ship.address_validation.index',
    ]));
  });

  it('ships write tools switched off by default', () => {
    const writes = a.tools.filter((t) => t.enabled === false);
    expect(writes.length).toBeGreaterThan(0);
    expect(a.instructions.toLowerCase()).toContain('switched off');
  });

  it('documents setup via /api-keys and the REST-API module', () => {
    expect(a.prerequisites.toLowerCase()).toContain('rest-api');
    expect(a.instructions).toContain('/api-keys');
    expect(a.verifyHints['401']).toBeTruthy();
    expect(a.verifyHints['403']).toBeTruthy();
  });
});
