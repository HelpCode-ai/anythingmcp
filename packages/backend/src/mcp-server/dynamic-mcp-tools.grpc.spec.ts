import { Test } from '@nestjs/testing';
import { AuditService } from '../audit/audit.service';
import { DeploymentService } from '../common/deployment.service';
import { ConnectorAuthStatusService } from '../connectors/engines/connector-auth-status.service';
import { GrpcEngine } from '../connectors/engines/grpc.engine';
import { parseGrpcProto } from '../connectors/parsers/grpc.parser';
import { KgService } from '../knowledge-graph/kg.service';
import { LicenseGuardService } from '../license/license-guard.service';
import { DynamicMcpTools } from './dynamic-mcp-tools';
import { ToolRateLimitService } from './tool-rate-limit.service';
import { RegisteredTool, ToolRegistry } from './tool-registry';
import { WorkspaceCallLimiter } from './workspace-call-limits';

async function setup(withEngine = true) {
  const [method] = parseGrpcProto(`
    syntax = "proto3";
    message Order { string id = 1; string region = 2; }
    service Orders { rpc Get(Order) returns (Order); }
  `);
  const tool: RegisteredTool = {
    ...method,
    id: 't1', connectorId: 'c1', organizationId: 'org', connectorType: 'GRPC',
    connectorConfig: {
      baseUrl: 'https://orders.example.com', authType: 'NONE',
      headers: { authorization: 'Bearer {{TOKEN}}' },
      envVars: { TOKEN: 'test-token', PROJECT: 'shop', region: 'eu', id: 'default' },
    },
    endpointMapping: { ...method.endpointMapping, headers: { 'x-project': '{{PROJECT}}' } },
  };
  const execute = jest.fn().mockResolvedValue({ id: '42', region: 'eu' });
  const moduleRef = await Test.createTestingModule({
    providers: [
      DynamicMcpTools,
      { provide: ToolRegistry, useValue: { getToolForOrg: () => tool } },
      { provide: GrpcEngine, useValue: withEngine ? { execute } : null },
      { provide: DeploymentService, useValue: { isCloud: () => false } },
      { provide: LicenseGuardService, useValue: { checkLicenseActive: jest.fn() } },
      { provide: AuditService, useValue: { logInvocation: jest.fn() } },
      { provide: KgService, useValue: { scheduleObservationalIngest: jest.fn() } },
      { provide: ToolRateLimitService, useValue: { check: jest.fn() } },
      { provide: WorkspaceCallLimiter, useValue: null },
      { provide: ConnectorAuthStatusService, useValue: null },
    ],
  }).useMocker(() => ({})).compile();
  const executor = moduleRef.get(DynamicMcpTools);
  const call = () => executor.executeTool(tool.name, { id: '42' }, { organizationId: tool.organizationId });
  return { call, execute, method };
}

describe('DynamicMcpTools with gRPC connectors', () => {
  it('resolves metadata and only fills missing arguments declared by the request schema', async () => {
    const { call, execute, method } = await setup();
    const result = await call();
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({ id: '42', region: 'eu' });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { authorization: 'Bearer test-token' }, organizationId: 'org' }),
      expect.objectContaining({ ...method.endpointMapping, headers: { 'x-project': 'shop' } }),
      { id: '42', region: 'eu' },
    );
  });

  it('reports an unavailable gRPC engine to the caller', async () => {
    const { call } = await setup(false);
    const result = await call();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('The gRPC engine is not available.');
  });
});
