import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { LicenseModule } from '../license/license.module';
import { McpServerModule } from '../mcp-server/mcp-server.module';
import { SettingsModule } from '../settings/settings.module';
import { PlanCapsService } from './plan-caps.service';
import { PlanEndedInterceptor } from './plan-ended.interceptor';

/**
 * The automatic downgrade and its undo on Cloud (PlanCapsService). Kept out
 * of LicenseModule, which McpServerModule imports: it listens to plan changes
 * from LicenseService and reloads tools through McpServerService.
 *
 * Also registers PlanEndedInterceptor app-wide: once the plan has ended, it
 * refuses the routes that create or change connectors and tools.
 */
@Module({
  imports: [LicenseModule, McpServerModule, SettingsModule],
  providers: [PlanCapsService, { provide: APP_INTERCEPTOR, useClass: PlanEndedInterceptor }],
  exports: [PlanCapsService],
})
export class PlanCapsModule {}
