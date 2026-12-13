import { McpServerService } from './mcp-server.service';
import { ToolRegistry, type RegisteredTool } from './tool-registry';

/**
 * The scope of a `tools/call` on the global /mcp in `direct` mode
 * (`resolveCallScope`): which connector runs, and which workspace the call
 * belongs to. The workspace is the one that owns the tool, not the caller's
 * active one, so licence, limits, quota and the call log land in the right
 * workspace under a grant into another workspace.
 */
function tool(id: string, name: string, organizationId: string, connectorId: string): RegisteredTool {
  return {
    id,
    connectorId,
    organizationId,
    name,
    description: name,
    parameters: {},
    connectorType: 'REST',
    connectorConfig: { baseUrl: 'https://example.com', authType: 'NONE' },
    endpointMapping: { method: 'GET', path: '/' },
  };
}

const TOOLS = [
  tool('t-a1', 'crm_find_customer', 'org-A', 'conn-A1'),
  tool('t-b1', 'crm_find_customer', 'org-B', 'conn-B1'),
  tool('t-b2', 'erp_list_orders', 'org-B', 'conn-B2'),
];

function service(opts: { inactiveServers?: string[]; allowed?: string[] | null } = {}) {
  const svc = Object.create(McpServerService.prototype) as any;
  const registry = new ToolRegistry();
  for (const t of TOOLS) registry.registerTool(t);
  svc.toolRegistry = registry;
  svc.rolesService = { getAllowedToolIds: jest.fn(async () => opts.allowed ?? null) };
  svc.mcpServersService = {
    getConnectorIds: jest.fn(async (id: string, o?: { activeOnly?: boolean }) =>
      o?.activeOnly && opts.inactiveServers?.includes(id) ? [] : id === 'srv-B' ? ['conn-B1', 'conn-B2'] : [],
    ),
  };
  return svc;
}

describe('resolveCallScope on the global /mcp (direct mode)', () => {
  it('under a grant into another workspace, the call belongs to the workspace that owns the tool', async () => {
    const scope = await service().resolveCallScope(
      { sub: 'u1', organizationId: 'org-A', grantedConnectorIds: ['conn-B1', 'conn-B2'] },
      'erp_list_orders',
    );
    expect(scope).toEqual({ connectorIds: ['conn-B2'], organizationId: 'org-B', allowedToolIds: null });
  });

  it('pins a granted call to the connector that was checked', async () => {
    const scope = await service().resolveCallScope(
      { sub: 'u1', organizationId: 'org-A', grantedConnectorIds: ['conn-B1'] },
      'crm_find_customer',
    );
    expect(scope).toMatchObject({ connectorIds: ['conn-B1'], organizationId: 'org-B' });
  });

  it('a key for a server: that server\'s workspace and connector', async () => {
    const scope = await service().resolveCallScope(
      { sub: 'u1', organizationId: 'org-B', mcpServerId: 'srv-B' },
      'crm_find_customer',
    );
    expect(scope).toMatchObject({ connectorIds: ['conn-B1'], organizationId: 'org-B' });
  });

  it('a key for a deactivated server reaches nothing', async () => {
    const scope = await service({ inactiveServers: ['srv-B'] }).resolveCallScope(
      { sub: 'u1', organizationId: 'org-B', mcpServerId: 'srv-B' },
      'crm_find_customer',
    );
    expect(scope).toHaveProperty('error');
  });

  it('without a grant: the active workspace, its own copy of the name', async () => {
    const scope = await service().resolveCallScope(
      { sub: 'u1', organizationId: 'org-A' },
      'crm_find_customer',
    );
    expect(scope).toMatchObject({ connectorIds: ['conn-A1'], organizationId: 'org-A' });
  });

  it('passes the caller\'s allow-list along for code tools in invoker mode', async () => {
    const scope = await service({ allowed: ['t-a1'] }).resolveCallScope(
      { sub: 'u1', organizationId: 'org-A' },
      'crm_find_customer',
    );
    expect(scope).toMatchObject({ allowedToolIds: ['t-a1'] });
  });
});
