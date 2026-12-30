import { Module } from '@nestjs/common';
import { McpServerModule } from '../mcp-server/mcp-server.module';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { UsageAnalyticsController } from './usage-analytics.controller';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';

/** Adding the connector. UsageAnalyticsEngine, which runs its tools, is provided by McpServerModule. */
@Module({
  imports: [McpServerModule, McpServersModule],
  controllers: [UsageAnalyticsController],
  providers: [UsageAnalyticsConnectorService],
})
export class UsageAnalyticsModule {}
