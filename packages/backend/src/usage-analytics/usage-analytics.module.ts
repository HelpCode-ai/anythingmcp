import { Module } from '@nestjs/common';
import { McpServerModule } from '../mcp-server/mcp-server.module';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { SettingsModule } from '../settings/settings.module';
import { UsageAnalyticsController } from './usage-analytics.controller';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { UsageAnalyticsSettingsService } from './usage-analytics-settings';

/** The switches and adding the connector. UsageAnalyticsEngine, which runs its tools, is provided by McpServerModule. */
@Module({
  imports: [McpServerModule, McpServersModule, SettingsModule],
  controllers: [UsageAnalyticsController],
  providers: [UsageAnalyticsConnectorService, UsageAnalyticsSettingsService],
})
export class UsageAnalyticsModule {}
