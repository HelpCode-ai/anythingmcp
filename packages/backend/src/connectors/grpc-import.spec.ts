import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { encrypt } from '../common/crypto/encryption.util';
import { DeploymentService } from '../common/deployment.service';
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

async function setup(withEngine = true) {
  const key = 'a'.repeat(48);
  const connector = {
    id: 'c1', name: 'Orders', organizationId: 'org', userId: 'u1', type: 'GRPC',
    baseUrl: 'https://orders.example.com', authType: 'CERTIFICATE',
    authConfig: encrypt(JSON.stringify({ ca: '{{CA}}' }), key),
    headers: { authorization: 'Bearer {{TOKEN}}' },
    envVars: { CA: 'test-ca', TOKEN: 'test-token', OTHER: 'unrelated', id: '42' },
  };
  const mcpTool = {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(({ data }) => ({ id: 't1', ...data })),
    update: jest.fn(({ where, data }) => ({ id: where.id, ...data })),
  };
  const tools = parseGrpcProto(proto);
  const discover = jest.fn().mockResolvedValue(tools);
  const execute = jest.fn().mockResolvedValue({ id: '42' });
  const testConnection = jest.fn();
  const reloadConnectorTools = jest.fn();
  const moduleRef = await Test.createTestingModule({
    controllers: [ConnectorsController],
    providers: [
      ConnectorsService,
      { provide: DeploymentService, useValue: { isCloud: () => false } },
      { provide: PrismaService, useValue: { connector: { findUnique: () => connector }, mcpTool } },
      { provide: ConfigService, useValue: { get: () => key } },
      { provide: McpServerService, useValue: { reloadConnectorTools } },
      { provide: GrpcEngine, useValue: withEngine ? { discover, execute, testConnection } : null },
    ],
  }).useMocker(() => ({})).compile();
  return {
    controller: moduleRef.get(ConnectorsController), service: moduleRef.get(ConnectorsService),
    connector, tool: tools[0], discover, execute, testConnection, mcpTool, reloadConnectorTools,
  };
}

describe('gRPC connector settings and tests', () => {
  it('rejects reserved metadata before creating or updating a connector', async () => {
    const { controller, service, connector } = await setup();
    const create = jest.spyOn(service, 'create');
    const update = jest.spyOn(service, 'update');
    const headers = { 'grpc-timeout': '10S' };
    const error = { status: 400, message: expect.stringContaining('non-reserved gRPC') };
    await expect(controller.create(req, {
      name: 'Orders', type: 'GRPC', baseUrl: connector.baseUrl, headers,
    })).rejects.toMatchObject(error);
    await expect(controller.update(req, connector.id, { headers })).rejects.toMatchObject(error);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('validates a partial update with the stored auth type and retains omitted credentials', async () => {
    const { controller, service } = await setup();
    const update = jest.spyOn(service, 'update').mockResolvedValue(await service.findById('c1'));
    await expect(controller.update(req, 'c1', { authConfig: { cert: '{{CERT}}' } }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('private key') });
    expect(update).not.toHaveBeenCalled();
    const headers = { 'x-region': 'eu' };
    await controller.update(req, 'c1', { headers });
    expect(update).toHaveBeenCalledWith('c1', { headers });
  });

  it('tests the channel with resolved TLS settings and metadata without calling a method', async () => {
    const { service, testConnection, execute, discover } = await setup();
    await expect(service.testConnection('c1')).resolves.toMatchObject({ ok: true, kind: 'ok' });
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'https://orders.example.com', authType: 'CERTIFICATE', authConfig: { ca: 'test-ca' },
      headers: { authorization: 'Bearer test-token' },
    }));
    expect(execute).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it('Run Test sends only declared variables and gives explicit arguments priority', async () => {
    const { service, execute, tool } = await setup();
    const connector = await service.findById('c1');
    const mapping = { ...tool.endpointMapping, headers: { 'x-project': '{{OTHER}}' } };
    const run = (params: Record<string, string>) =>
      service.executeConnectorCall(connector, mapping, params, tool.name, tool.parameters);
    await expect(run({})).resolves.toEqual({ id: '42' });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { authorization: 'Bearer test-token' }, authConfig: { ca: 'test-ca' } }),
      expect.objectContaining({ ...mapping, headers: { 'x-project': 'unrelated' } }),
      { id: '42' },
    );
    await run({ id: '23' });
    expect(execute.mock.calls[1][2]).toEqual({ id: '23' });
  });

  it('reports an unavailable engine for reflection, Test connection and Run Test', async () => {
    const { controller, service, tool } = await setup(false);
    const message = 'The gRPC engine is not available.';
    await expect(controller.importTools(req, 'c1', { source: 'grpc' }))
      .resolves.toMatchObject({ error: expect.stringContaining(message) });
    await expect(service.testConnection('c1')).resolves.toMatchObject({ ok: false, message });
    const connector = await service.findById('c1');
    await expect(service.executeConnectorCall(connector, tool.endpointMapping, {})).rejects.toThrow(message);
  });
});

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
