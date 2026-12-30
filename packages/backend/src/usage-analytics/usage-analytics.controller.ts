import { Controller, ForbiddenException, Get, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { UsageAnalyticsConnectorService } from './usage-analytics-connector.service';

interface AuthedRequest {
  user: { sub: string; role: string; organizationId: string };
}

@ApiTags('Audit')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/usage-analytics/connector')
export class UsageAnalyticsController {
  constructor(private readonly connector: UsageAnalyticsConnectorService) {}

  @Get()
  @ApiOperation({ summary: 'Get the Usage Analytics connector of the workspace (admin only)' })
  async get(@Req() req: AuthedRequest) {
    this.assertAdmin(req);
    return { connector: await this.connector.find(req.user.organizationId) };
  }

  @Post()
  @ApiOperation({
    summary: 'Add the Usage Analytics connector, or take it over (admin only)',
    description:
      'Creates the built-in connector that reports the usage of this workspace over MCP and attaches it to your ' +
      'default MCP server. When it exists but its owner is no longer an administrator, you become the owner.',
  })
  ensure(@Req() req: AuthedRequest) {
    this.assertAdmin(req);
    return this.connector.ensure(req.user);
  }

  private assertAdmin(req: AuthedRequest) {
    if (req.user.role !== 'ADMIN') {
      throw new ForbiddenException('Only workspace administrators can manage the Usage Analytics connector.');
    }
  }
}
