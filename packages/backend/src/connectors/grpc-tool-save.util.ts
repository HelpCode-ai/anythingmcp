import { BadRequestException } from '@nestjs/common';
import { isCodeMethod } from '../mcp-server/code-tool.util';
import type { GrpcEndpointMapping } from './engines/engine-types';
import { validateGrpcMapping } from './engines/grpc.engine';
import { MAX_GRPC_IMPORT_TYPES } from './parsers/grpc.parser';

/** Check untrusted tool definitions before any writes, sharing one budget across a backup. */
export function assertGrpcTools(
  connectors: Array<{ type: string; tools?: Array<{ endpointMapping?: unknown }> }>,
): void {
  let visits = 0;
  for (const [i, connector] of connectors.entries()) {
    if (connector.type !== 'GRPC') continue;
    for (const [j, tool] of (connector.tools ?? []).entries()) {
      const mapping = tool.endpointMapping as GrpcEndpointMapping;
      // Static and code tools are handled before dispatch to the connector engine.
      if (mapping?.method === 'static' || isCodeMethod(mapping)) continue;
      try {
        validateGrpcMapping(mapping);
      } catch (error) {
        const prefix = connectors.length > 1 ? `connectors[${i}].` : '';
        throw new BadRequestException(`${prefix}tools[${j}]: ${(error as Error).message}`);
      }
      visits += Object.keys((mapping.grpc as { types: object }).types).length;
      if (visits > MAX_GRPC_IMPORT_TYPES) {
        throw new BadRequestException('Too many gRPC types in one import. Split the tool definitions into smaller batches.');
      }
    }
  }
}
