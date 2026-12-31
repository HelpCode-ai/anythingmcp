import { Module } from '@nestjs/common';
import { McpServerModule } from '../mcp-server/mcp-server.module';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { UsageAnalyticsController } from './usage-analytics.controller';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { UsageReportController } from './usage-report.controller';
import { UsageReportService } from './usage-report.service';

/** The switches, the report page and adding the connector. McpServerModule provides the settings service and UsageAnalyticsEngine, which runs the tools. */
@Module({
  imports: [McpServerModule, McpServersModule],
  controllers: [UsageAnalyticsController, UsageReportController],
  providers: [UsageAnalyticsConnectorService, UsageReportService],
})
export class UsageAnalyticsModule {}
