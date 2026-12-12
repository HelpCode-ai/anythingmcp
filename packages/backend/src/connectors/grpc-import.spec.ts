import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { encrypt } from '../common/crypto/encryption.util';
import { PrismaService } from '../common/prisma.service';
import { McpServerService } from '../mcp-server/mcp-server.service';
import { ConnectorsController } from './connectors.controller';
import { ConnectorsService } from './connectors.service';
import { GrpcEngine } from './engines/grpc.engine';
import { parseGrpcProto } from './parsers/grpc.parser';

const req = { user: { sub: 'u1', organizationId: 'org', role: 'EDITOR' } };
const proto = `
  syntax = "proto3";
  package shop;
  message Order { string id = 1; }
  service Orders {
    rpc Get(Order) returns (Order);
    rpc Watch(Order) returns (stream Order);
  }
`;

async function setup() {
  const key = 'a'.repeat(48);
  const connector = {
    id: 'c1', name: 'Orders', organizationId: 'org', userId: 'u1', type: 'GRPC',
    baseUrl: 'https://orders.example.com', authType: 'CERTIFICATE',
    authConfig: encrypt(JSON.stringify({ ca: '{{CA}}' }), key),
    headers: { authorization: 'Bearer {{TOKEN}}' },
    envVars: { CA: 'test-ca', TOKEN: 'test-token', OTHER: 'unrelated' },
  };
  const mcpTool = {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(({ data }) => ({ id: 't1', ...data })),
    update: jest.fn(({ where, data }) => ({ id: where.id, ...data })),
  };
  const discover = jest.fn().mockResolvedValue(parseGrpcProto(proto));
  const reloadConnectorTools = jest.fn();
  const moduleRef = await Test.createTestingModule({
    controllers: [ConnectorsController],
    providers: [
      ConnectorsService,
      { provide: PrismaService, useValue: { connector: { findUnique: () => connector }, mcpTool } },
      { provide: ConfigService, useValue: { get: () => key } },
      { provide: McpServerService, useValue: { reloadConnectorTools } },
      { provide: GrpcEngine, useValue: { discover } },
    ],
  }).useMocker(() => ({})).compile();
  return { controller: moduleRef.get(ConnectorsController), connector, discover, mcpTool, reloadConnectorTools };
}

describe('gRPC connector imports', () => {
  it('imports only unary methods offline and reloads the tools', async () => {
    const { controller, discover, reloadConnectorTools } = await setup();
    const result = await controller.importTools(req, 'c1', { source: 'grpc', content: proto });
    expect(result).toMatchObject({
      created: 1, tools: [{ name: 'shop-Orders-Get', operationId: '/shop.Orders/Get' }],
    });
    expect(JSON.stringify(result)).not.toContain('test-token');
    expect(discover).not.toHaveBeenCalled();
    expect(reloadConnectorTools).toHaveBeenCalledWith('c1');
  });

  it('uses the resolved connector settings for reflection on both import routes', async () => {
    const { controller, discover } = await setup();
    await controller.importTools(req, 'c1', { source: 'grpc' });
    await controller.importSpec(req, 'c1');
    const config = {
      baseUrl: 'https://orders.example.com', authType: 'CERTIFICATE', authConfig: { ca: 'test-ca' },
      headers: { authorization: 'Bearer test-token' },
    };
    expect(discover.mock.calls).toEqual([[config], [config]]);
  });

  it.each(['/shop.Orders/Get', '/old.Orders/Get'])('refreshes a tool previously mapped to %s', async path => {
    const { controller, mcpTool } = await setup();
    const headers = { 'x-project': '{{PROJECT}}' };
    mcpTool.findMany.mockResolvedValue([
      { id: 't1', name: 'shop-Orders-Get', endpointMapping: { method: 'grpc', path, headers }, isEnabled: false },
      { id: 't2', name: 'removed', endpointMapping: { method: 'grpc', path: '/shop.Orders/Removed' } },
    ]);
    const result = await controller.importTools(req, 'c1', { source: 'grpc', content: proto });
    expect(result).toMatchObject({ created: 0, updated: 1, deprecated: ['removed'] });
    const [{ data }] = mcpTool.update.mock.calls[0];
    expect(data).toMatchObject({ isEnabled: false, endpointMapping: { path: '/shop.Orders/Get', grpc: expect.any(Object) } });
    expect(data.endpointMapping.headers).toEqual(path === '/shop.Orders/Get' ? headers : undefined);
    expect(mcpTool.update).toHaveBeenCalledWith({
      where: { id: 't2' }, data: { isEnabled: false, deprecatedAt: expect.any(Date) },
    });
  });

  it('does not retire existing tools on a bad file, streaming-only service or failed reflection', async () => {
    const { controller, mcpTool, discover, reloadConnectorTools } = await setup();
    discover.mockRejectedValue(new Error('Reflection unavailable'));
    for (const content of ['', proto.replace('rpc Get(Order)', 'rpc Get(stream Order)'), undefined]) {
      await expect(controller.importTools(req, 'c1', { source: 'grpc', content })).resolves
        .toMatchObject({ error: expect.stringContaining('Import failed') });
    }
    expect(discover).toHaveBeenCalledTimes(1);
    expect(mcpTool.findMany).not.toHaveBeenCalled();
    expect(reloadConnectorTools).not.toHaveBeenCalled();
  });

  it('checks ownership, connector type and import source before making a network request', async () => {
    const { controller, connector, discover } = await setup();
    const other = { user: { ...req.user, sub: 'other' } };
    await expect(controller.importSpec(other, 'c1')).rejects.toThrow(ForbiddenException);
    await expect(controller.importTools(req, 'c1', { source: 'grpc', url: 'https://other.example.com' }))
      .resolves.toMatchObject({ error: expect.any(String) });
    await expect(controller.importTools(req, 'c1', { source: 'wsdl' }))
      .resolves.toMatchObject({ error: expect.any(String) });
    connector.type = 'REST';
    await expect(controller.importTools(req, 'c1', { source: 'grpc' }))
      .resolves.toMatchObject({ error: expect.any(String) });
    expect(discover).not.toHaveBeenCalled();
  });
});
