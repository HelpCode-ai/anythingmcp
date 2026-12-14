import { sharedToolAccess } from './shared-toolset';
import type { RegisteredTool } from './tool-registry';

/**
 * Read or write on the fixed tool set: `anythingmcp_run_read_tool` is the one
 * clients may approve without asking. An explicit `readOnlyHint: true` turns a
 * tool the connector shape marks as a write into a read only on a connector the
 * workspace built itself, or when our catalog declares the tool read-only.
 */
function tool(over: Partial<RegisteredTool>): RegisteredTool {
  return {
    id: 't1',
    connectorId: 'c1',
    organizationId: 'org-A',
    name: 'my_tool',
    description: '',
    parameters: {},
    connectorType: 'REST',
    connectorConfig: { baseUrl: 'https://example.com', authType: 'NONE' },
    endpointMapping: { method: 'GET', path: '/' },
    ...over,
  } as RegisteredTool;
}

describe('sharedToolAccess', () => {
  it('a GET is a read, a DELETE a write', () => {
    expect(sharedToolAccess(tool({}))).toBe('read');
    expect(sharedToolAccess(tool({ endpointMapping: { method: 'DELETE', path: '/x' } }))).toBe('write');
  });

  it('an override cannot turn a POST or DELETE of a catalog connector into a read', () => {
    for (const method of ['POST', 'DELETE']) {
      expect(
        sharedToolAccess(
          tool({
            endpointMapping: { method, path: '/x' },
            annotations: { readOnlyHint: true },
            connectorConfig: { baseUrl: 'https://www.apaczka.pl/api/v2', authType: 'NONE', config: { adapterSlug: 'apaczka' } },
          }),
        ),
      ).toBe('write');
    }
  });

  it("an override marks a POST of the workspace's own connector as a read", () => {
    expect(
      sharedToolAccess(tool({ endpointMapping: { method: 'POST', path: '/reports/stock' }, annotations: { readOnlyHint: true } })),
    ).toBe('read');
    expect(sharedToolAccess(tool({ endpointMapping: { method: 'POST', path: '/reports/stock' } }))).toBe('write');
  });

  it('an override can still mark a GET as a write', () => {
    expect(sharedToolAccess(tool({ annotations: { readOnlyHint: false } }))).toBe('write');
  });

  it('a read our catalog declares over POST stays a read', () => {
    expect(
      sharedToolAccess(
        tool({
          name: 'apaczka_get_service_structure',
          endpointMapping: { method: 'POST', path: '/service_structure/' },
          annotations: { readOnlyHint: true },
          connectorConfig: { baseUrl: 'https://www.apaczka.pl/api/v2', authType: 'NONE', config: { adapterSlug: 'apaczka' } },
        }),
      ),
    ).toBe('read');
  });

  it('a catalog read counts on an install that has no annotations stored', () => {
    const odoo = { baseUrl: 'https://x.odoo.com/json/2', authType: 'NONE', config: { adapterSlug: 'odoo' } };
    expect(sharedToolAccess(tool({ name: 'odoo_search_read', endpointMapping: { method: 'POST', path: '/{model}/search_read' }, connectorConfig: odoo }))).toBe('read');
    expect(sharedToolAccess(tool({ name: 'odoo_write', endpointMapping: { method: 'POST', path: '/{model}/write' }, connectorConfig: odoo }))).toBe('write');
    expect(
      sharedToolAccess(
        tool({ name: 'odoo_search_read', endpointMapping: { method: 'POST', path: '/{model}/search_read' }, annotations: { readOnlyHint: false }, connectorConfig: odoo }),
      ),
    ).toBe('write');
  });

  it('the catalog declaration counts only for the tool it names', () => {
    expect(
      sharedToolAccess(
        tool({
          name: 'apaczka_custom_post',
          endpointMapping: { method: 'POST', path: '/order_send/' },
          annotations: { readOnlyHint: true },
          connectorConfig: { baseUrl: 'https://www.apaczka.pl/api/v2', authType: 'NONE', config: { adapterSlug: 'apaczka' } },
        }),
      ),
    ).toBe('write');
  });

  it('a remote MCP tool keeps what its server reports, unless its name says delete', () => {
    expect(sharedToolAccess(tool({ connectorType: 'MCP', name: 'list_items', endpointMapping: { method: 'tools/call', path: '' }, annotations: { readOnlyHint: true } }))).toBe('read');
    expect(sharedToolAccess(tool({ connectorType: 'MCP', name: 'delete_item', endpointMapping: { method: 'tools/call', path: '' }, annotations: { readOnlyHint: true } }))).toBe('write');
  });
});
