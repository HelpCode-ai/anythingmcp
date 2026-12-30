import { Module } from '@nestjs/common';
import { McpServerModule } from '../mcp-server/mcp-server.module';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { UsageAnalyticsController } from './usage-analytics.controller';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';

/** The switches and adding the connector. McpServerModule provides the settings service and UsageAnalyticsEngine, which runs the tools. */
@Module({
  imports: [McpServerModule, McpServersModule],
  controllers: [UsageAnalyticsController],
  providers: [UsageAnalyticsConnectorService],
})
export class UsageAnalyticsModule {}
