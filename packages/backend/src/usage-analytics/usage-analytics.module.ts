import { Module } from '@nestjs/common';
import { McpServerModule } from '../mcp-server/mcp-server.module';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { UsageAnalyticsController } from './usage-analytics.controller';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { UsageGroupsController } from './usage-groups.controller';
import { UsageGroupsCleanupService } from './usage-groups-cleanup.service';
import { UsageGroupsService } from './usage-groups.service';
import { UsageReportController } from './usage-report.controller';
import { UsageReportService } from './usage-report.service';

/** The switches, the groups, the report page and adding the connector. McpServerModule provides the settings service and UsageAnalyticsEngine, which runs the tools. */
@Module({
  imports: [McpServerModule, McpServersModule],
  controllers: [UsageAnalyticsController, UsageGroupsController, UsageReportController],
  providers: [UsageAnalyticsConnectorService, UsageGroupsService, UsageGroupsCleanupService, UsageReportService],
})
export class UsageAnalyticsModule {}
