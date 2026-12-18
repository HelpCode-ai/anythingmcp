import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import { McpServerService } from '../mcp-server/mcp-server.service';
import { ConnectorsController } from './connectors.controller';
import { ConnectorsService } from './connectors.service';
import { assertGrpcTools } from './grpc-tool-save.util';
import { parseGrpcProto } from './parsers/grpc.parser';
import { ToolsController } from './tools.controller';

const req = { user: { sub: 'owner', role: 'EDITOR', organizationId: 'org' } };
const connector = {
  id: 'c1', name: 'Orders', type: 'GRPC' as const, baseUrl: 'https://orders.example.com',
  userId: 'owner', organizationId: 'org',
};
const [rpc] = parseGrpcProto(`
  syntax = "proto3";
  message Order { string id = 1; }
  service Orders { rpc Get(Order) returns (Order); }
`);
const tool = {
  name: rpc.name, description: rpc.description, parameters: rpc.parameters,
  endpointMapping: { ...rpc.endpointMapping, headers: { 'x-project': '{{PROJECT}}' } },
};
const invalid = { ...tool, endpointMapping: { ...tool.endpointMapping, grpc: {} } };
const reserved = { ...tool, endpointMapping: { ...tool.endpointMapping, headers: { 'grpc-status': 'ignored' } } };

async function setup() {
  const mcpTool = {
    create: jest.fn().mockResolvedValue(tool),
    updateMany: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
  };
  const createConnector = jest.fn();
  const addEnvVars = jest.fn();
  const moduleRef = await Test.createTestingModule({
    controllers: [ConnectorsController, ToolsController],
    providers: [
      { provide: ConnectorsService, useValue: { findById: () => connector, addEnvVars } },
      { provide: ConfigService, useValue: { get: () => 'a'.repeat(48) } },
      { provide: DeploymentService, useValue: { isCloud: () => true } },
      { provide: PrismaService, useValue: { mcpTool, connector: { create: createConnector } } },
      { provide: McpServerService, useValue: { reloadConnectorTools: jest.fn() } },
    ],
  }).useMocker(() => ({})).compile();
  return {
    tools: moduleRef.get(ToolsController), connectors: moduleRef.get(ConnectorsController),
    mcpTool, createConnector, addEnvVars,
  };
}

describe('gRPC tool definitions supplied by the caller', () => {
  it('accepts a generated mapping with metadata placeholders', async () => {
    const { tools, mcpTool } = await setup();
    await tools.create(req, connector.id, tool);
    expect(mcpTool.create.mock.calls[0][0].data.endpointMapping).toEqual(tool.endpointMapping);
  });

  it.each([
    ['message definitions', invalid],
    ['metadata', reserved],
  ] as const)('rejects invalid %s on create and update before saving', async (_label, bad) => {
    const { tools, mcpTool, addEnvVars } = await setup();
    await expect(tools.create(req, connector.id, bad)).rejects.toThrow(BadRequestException);
    await expect(tools.update(req, 't1', connector.id, bad)).rejects.toThrow(BadRequestException);
    expect(mcpTool.create).not.toHaveBeenCalled();
    expect(mcpTool.updateMany).not.toHaveBeenCalled();
    expect(addEnvVars).not.toHaveBeenCalled();
  });

  it('rejects a bad second entry before bulk create or JSON import can write the first', async () => {
    const { tools, connectors, mcpTool } = await setup();
    const batch = [tool, reserved];
    await expect(tools.bulkCreate(req, connector.id, { tools: batch })).rejects.toThrow(/tools\[1\].*metadata/);
    await expect(connectors.importTools(req, connector.id, { source: 'json', content: JSON.stringify(batch) }))
      .rejects.toThrow(/tools\[1\].*metadata/);
    expect(mcpTool.create).not.toHaveBeenCalled();
    expect(mcpTool.findMany).not.toHaveBeenCalled();
  });

  it('checks the whole backup before creating any connector', async () => {
    const { connectors, createConnector } = await setup();
    const body = { connectors: [
      { ...connector, tools: [tool] },
      { ...connector, name: 'Broken', tools: [invalid] },
    ] };
    await expect(connectors.importAll(req, body)).rejects.toThrow(/connectors\[1\]\.tools\[0\].*gRPC/);
    expect(createConnector).not.toHaveBeenCalled();
  });

  it('counts type definitions across connectors in a single backup', () => {
    const types = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['T' + i, { fields: {} }]));
    const grpc = { requestType: 'T0', responseType: 'T0', types };
    const entry = { endpointMapping: { ...tool.endpointMapping, grpc } };
    const batch = { type: 'GRPC', tools: Array(101).fill(entry) };
    expect(() => assertGrpcTools([batch, batch])).toThrow('Too many gRPC types');
  });

  it('leaves non-RPC tools and same-named remote MCP tools to their own handlers', () => {
    expect(() => assertGrpcTools([
      { type: 'GRPC', tools: [{ endpointMapping: { method: 'static' } }, { endpointMapping: { method: 'code' } }] },
      { type: 'MCP', tools: [{ endpointMapping: { method: 'grpc', path: '/mcp' } }] },
    ])).not.toThrow();
  });
});
