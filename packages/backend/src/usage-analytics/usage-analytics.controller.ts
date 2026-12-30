import { Body, Controller, ForbiddenException, Get, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional } from 'class-validator';
import { SecurityEvents, SecurityEventService } from '../audit/security-event.service';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';
import { USAGE_SPLITS, UsageAnalyticsSettingsService, type UsageAnalyticsSettings, type UsageSplit } from './usage-analytics-settings';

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

  @ApiPropertyOptional({
    enum: USAGE_SPLITS,
    description:
      'The report for people who get no figures per person, and for everybody while `names` is off: by MCP role or by ' +
      'group. The other one is refused to them. A change counts from the current calendar month (UTC) on; the first ' +
      'report by the new choice comes when that month is over, and earlier months keep theirs. `splits` in the answer ' +
      'lists every choice with its first month; before the first one it is `role`. `split: null` in the answer: the stored ' +
      'choices could not be read, and neither report is there until you choose again. Left out: not changed.',
  })
  @IsOptional()
  @IsIn(USAGE_SPLITS as unknown as string[])
  split?: UsageSplit;
}

/** For the security log, which has the date itself. */
const chosen = ({ enabled, names, split }: UsageAnalyticsSettings) => ({ enabled, names, split });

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
      'Names are off until an administrator switches them on. Without a choice of an administrator, reports are on for ' +
      'self-hosted servers and for Cloud workspaces created from 1 January 2027 on, and off for older Cloud workspaces ' +
      'and where the server sets `USAGE_REPORTS_DEFAULT=off`. `enabled: false` stops the Usage Analytics tools at once ' +
      'and also switches `names` off. A change writes a `USAGE_ANALYTICS_SETTINGS_CHANGED` security event.',
  })
  async setSettings(@Req() req: AuthedRequest, @Body() dto: UsageAnalyticsSettingsDto) {
    this.assertAdmin(req);
    const { organizationId } = req.user;
    const { before, after, changed } = await this.settings.set(organizationId, dto);
    if (changed) {
      await this.log(req, SecurityEvents.USAGE_ANALYTICS_SETTINGS_CHANGED, { from: chosen(before), to: chosen(after) });
    }
    await this.connector.followSwitch(organizationId, !before.enabled && after.enabled);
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
      'default MCP server. When it exists but its owner is no longer an administrator, you become the owner: the ' +
      'connector is set back to how it ships, and roles have to list its tools again. Writes a ' +
      '`USAGE_ANALYTICS_CONNECTOR_ADDED` or `USAGE_ANALYTICS_CONNECTOR_TAKEN_OVER` security event. ' +
      'Answers 409 while usage reports are switched off.',
  })
  async ensure(@Req() req: AuthedRequest) {
    this.assertAdmin(req);
    const { connector, change, previousOwnerId } = await this.connector.ensure(req.user);
    if (change === 'added') {
      await this.log(req, SecurityEvents.USAGE_ANALYTICS_CONNECTOR_ADDED, { connectorId: connector.id });
    } else if (change === 'taken_over') {
      await this.log(req, SecurityEvents.USAGE_ANALYTICS_CONNECTOR_TAKEN_OVER, { connectorId: connector.id, previousOwnerId });
    }
    return connector;
  }

  private async log(req: AuthedRequest, event: (typeof SecurityEvents)[keyof typeof SecurityEvents], metadata: Record<string, unknown>) {
    const userAgent = req.headers?.['user-agent'];
    await this.securityEvents.log({
      event,
      actorType: 'USER',
      organizationId: req.user.organizationId,
      actorUserId: req.user.sub,
      metadata,
      ip: req.ip,
      userAgent: typeof userAgent === 'string' ? userAgent : undefined,
    });
  }

  private assertAdmin(req: AuthedRequest) {
    if (req.user.role !== 'ADMIN') {
      throw new ForbiddenException('Only workspace administrators can manage usage reports.');
    }
  }
}
