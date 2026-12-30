import { Body, ConflictException, Controller, ForbiddenException, Get, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import { SecurityEvents, SecurityEventService } from '../audit/security-event.service';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { UsageAnalyticsSettingsService } from './usage-analytics-settings';

interface AuthedRequest {
  user: { sub: string; role: string; organizationId: string };
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
}

export class UsageAnalyticsSettingsDto {
  @ApiProperty({ description: 'Usage reports for this workspace. Off: nothing returns a figure.', example: true })
  @IsBoolean()
  enabled: boolean;

  @ApiProperty({
    description: 'Names and e-mail addresses in the reports. Always off while `enabled` is false.',
    example: false,
  })
  @IsBoolean()
  names: boolean;
}

@ApiTags('Audit')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/usage-analytics')
export class UsageAnalyticsController {
  constructor(
    private readonly connector: UsageAnalyticsConnectorService,
    private readonly settings: UsageAnalyticsSettingsService,
    private readonly securityEvents: SecurityEventService,
  ) {}

  @Get('settings')
  @ApiOperation({ summary: 'Get the usage report switches of the workspace (admin only)' })
  async getSettings(@Req() req: AuthedRequest) {
    this.assertAdmin(req);
    return this.settings.get(req.user.organizationId);
  }

  @Put('settings')
  @ApiOperation({
    summary: 'Switch usage reports, and user names in them, on or off (admin only)',
    description:
      'Both are off until an administrator turns them on. `enabled: false` stops the Usage Analytics tools at once ' +
      'and also switches `names` off. A change writes a `USAGE_ANALYTICS_SETTINGS_CHANGED` security event.',
  })
  async setSettings(@Req() req: AuthedRequest, @Body() dto: UsageAnalyticsSettingsDto) {
    this.assertAdmin(req);
    const { organizationId, sub } = req.user;
    const { before, after, changed } = await this.settings.set(organizationId, dto);
    if (changed) {
      const userAgent = req.headers?.['user-agent'];
      await this.securityEvents.log({
        event: SecurityEvents.USAGE_ANALYTICS_SETTINGS_CHANGED,
        actorType: 'USER',
        organizationId,
        actorUserId: sub,
        metadata: { from: { ...before }, to: { ...after } },
        ip: req.ip,
        userAgent: typeof userAgent === 'string' ? userAgent : undefined,
      });
    }
    if (before.enabled !== after.enabled) await this.connector.setActive(organizationId, after.enabled);
    return after;
  }

  @Get('connector')
  @ApiOperation({ summary: 'Get the Usage Analytics connector of the workspace (admin only)' })
  async get(@Req() req: AuthedRequest) {
    this.assertAdmin(req);
    return { connector: await this.connector.find(req.user.organizationId) };
  }

  @Post('connector')
  @ApiOperation({
    summary: 'Add the Usage Analytics connector, or take it over (admin only)',
    description:
      'Creates the built-in connector that reports the usage of this workspace over MCP and attaches it to your ' +
      'default MCP server. When it exists but its owner is no longer an administrator, you become the owner. ' +
      'Answers 409 while usage reports are switched off.',
  })
  async ensure(@Req() req: AuthedRequest) {
    this.assertAdmin(req);
    if (!(await this.settings.get(req.user.organizationId)).enabled) {
      throw new ConflictException('Usage reports are switched off in this workspace. Switch them on first.');
    }
    return this.connector.ensure(req.user);
  }

  private assertAdmin(req: AuthedRequest) {
    if (req.user.role !== 'ADMIN') {
      throw new ForbiddenException('Only workspace administrators can manage usage reports.');
    }
  }
}
