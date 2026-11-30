import { NotFoundException } from '@nestjs/common';
import { McpApiKeysController } from './mcp-api-keys.controller';

describe('McpApiKeysController.generateKey', () => {
  function build() {
    const keysService = { generate: jest.fn(async () => ({ id: 'k1' })) };
    const controller = new McpApiKeysController(keysService as any);
    return { controller, keysService };
  }

  it("limits a server key requested with an API key to the key's workspace", async () => {
    const { controller, keysService } = build();
    await controller.generateKey(
      { user: { sub: 'u1', role: 'ADMIN', organizationId: 'org-a' }, mcpKeyScope: 'MANAGEMENT_ADMIN' },
      { name: 'k', mcpServerId: 'srv-1' },
    );
    expect(keysService.generate).toHaveBeenCalledWith('u1', 'org-a', 'k', 'srv-1', 'MCP', {
      keyOrganizationId: 'org-a',
    });
  });

  it('leaves a dashboard session free to pick a server of any of its workspaces', async () => {
    const { controller, keysService } = build();
    await controller.generateKey(
      { user: { sub: 'u1', role: 'ADMIN', organizationId: 'org-a' } },
      { name: 'k', mcpServerId: 'srv-1' },
    );
    expect(keysService.generate).toHaveBeenCalledWith('u1', 'org-a', 'k', 'srv-1', 'MCP', {});
  });
});

/**
 * A user's keys span all their workspaces. A request made with a management
 * API key acts in one workspace, so it lists, revokes and deletes only keys of
 * that workspace; a dashboard session keeps reaching all of them.
 */
describe('McpApiKeysController list, revoke and delete', () => {
  function build(count = 1) {
    const keysService = {
      listByUser: jest.fn(async () => [
        { id: 'k1', name: 'a', keySuffix: '12345678', mcpServerId: null, scope: 'MCP' },
      ]),
      revoke: jest.fn(async () => ({ count })),
      deleteKey: jest.fn(async () => ({ count })),
    };
    const controller = new McpApiKeysController(keysService as any);
    return { controller, keysService };
  }

  const jwtReq = { user: { sub: 'u1', role: 'ADMIN', organizationId: 'org-a' } };
  const keyReq = { ...jwtReq, mcpKeyScope: 'MANAGEMENT_READ' };

  it("lists only the API key's own workspace", async () => {
    const { controller, keysService } = build();
    const out = await controller.listKeys(keyReq);
    expect(keysService.listByUser).toHaveBeenCalledWith('u1', 'org-a');
    expect(out[0].key).toContain('12345678');
  });

  it('lists every workspace for a dashboard session', async () => {
    const { controller, keysService } = build();
    await controller.listKeys(jwtReq);
    expect(keysService.listByUser).toHaveBeenCalledWith('u1', undefined);
  });

  it("revokes and deletes only within the API key's workspace", async () => {
    const { controller, keysService } = build();
    await expect(controller.revokeKey(keyReq, 'k1')).resolves.toEqual({ message: 'Key revoked' });
    expect(keysService.revoke).toHaveBeenCalledWith('k1', 'u1', 'org-a');
    await expect(controller.deleteKey(keyReq, 'k1')).resolves.toEqual({ message: 'Key deleted' });
    expect(keysService.deleteKey).toHaveBeenCalledWith('k1', 'u1', 'org-a');
  });

  it('answers 404 to an API key naming a key of another workspace', async () => {
    const { controller } = build(0);
    await expect(controller.revokeKey(keyReq, 'k-other')).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.deleteKey(keyReq, 'k-other')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps a dashboard session unrestricted and its answers unchanged', async () => {
    const { controller, keysService } = build(0);
    await expect(controller.revokeKey(jwtReq, 'k1')).resolves.toEqual({ message: 'Key revoked' });
    expect(keysService.revoke).toHaveBeenCalledWith('k1', 'u1', undefined);
    await expect(controller.deleteKey(jwtReq, 'k1')).resolves.toEqual({ message: 'Key deleted' });
    expect(keysService.deleteKey).toHaveBeenCalledWith('k1', 'u1', undefined);
  });
});
