import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { SecurityEvents, SecurityEventService } from '../audit/security-event.service';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { AssignUsageGroupDto, ImportUsageGroupsDto, UsageGroupDto } from './usage-groups.dto';
import { UsageGroupsService } from './usage-groups.service';
import { UsageAnalyticsInputError } from './usage-period';

interface AuthedRequest {
  user: { sub: string; role: string; organizationId: string };
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
}

/**
 * Groups of people for usage reports: administrators only. While the reports are
 * off, what is stored can be corrected and removed, and nothing is added.
 */
@ApiTags('Audit')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/usage-analytics/groups')
export class UsageGroupsController {
  constructor(
    private readonly groups: UsageGroupsService,
    private readonly securityEvents: SecurityEventService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List the groups for usage reports and who is in them (admin only)',
    description: 'A group is a label for reports, for example a department. It gives no access to anything.',
  })
  async list(@Req() req: AuthedRequest) {
    this.assertAdmin(req);
    return this.groups.list(req.user.organizationId);
  }

  @Post()
  @ApiOperation({
    summary: 'Create a group for usage reports (admin only)',
    description: 'The name of a deleted group brings that group back. 409 when the name is in use, and while usage reports are off.',
  })
  async create(@Req() req: AuthedRequest, @Body() dto: UsageGroupDto) {
    this.assertAdmin(req);
    const group = await this.answer(this.groups.create(req.user.organizationId, dto.name));
    await this.log(req, { action: 'created', groupId: group.id });
    return group;
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Rename a group for usage reports, also in reports on earlier months (admin only)' })
  async rename(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: UsageGroupDto) {
    this.assertAdmin(req);
    const { before, ...group } = await this.answer(this.groups.rename(req.user.organizationId, id, dto.name));
    if (before !== group.name) await this.log(req, { action: 'renamed', groupId: id });
    return group;
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Delete a group for usage reports (admin only)',
    description: 'Its people are in no group from the current calendar month on. Reports on earlier months keep it.',
  })
  async remove(@Req() req: AuthedRequest, @Param('id') id: string) {
    this.assertAdmin(req);
    const { people } = await this.answer(this.groups.remove(req.user.organizationId, id));
    await this.log(req, { action: 'deleted', groupId: id, people });
    return { people };
  }

  @Put('members')
  @ApiOperation({
    summary: 'Put members into a group for usage reports, or into none (admin only)',
    description:
      'A person is in one group at a time. A change counts from the current calendar month: a report on an earlier ' +
      'month stays as it is, unless `earlierMonths` is set. While usage reports are off, only people who are in a group can be ' +
      'moved or taken out: 409 for others. Writes a `USAGE_GROUPS_CHANGED` security event.',
  })
  async assign(@Req() req: AuthedRequest, @Body() dto: AssignUsageGroupDto) {
    this.assertAdmin(req);
    const earlierMonths = dto.earlierMonths === true;
    const { people } = await this.answer(
      this.groups.assign(req.user.organizationId, { userIds: dto.userIds, groupId: dto.groupId, earlierMonths }),
    );
    if (people) await this.log(req, { action: 'assigned', groupId: dto.groupId, people, earlierMonths });
    return { people };
  }

  @Post('import')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Import groups for usage reports from CSV text (admin only)',
    description:
      'Without `apply` nothing is changed: the answer lists the new groups, the people who would change, the ' +
      'addresses of nobody in this workspace, which are skipped, and in `header` the first line when it has no e-mail ' +
      'address and was skipped as well. 409 while usage reports are off. No account is created, and people who are not in the ' +
      'file keep their group. 400 with the line number when a line is unclear; then nothing is imported.',
  })
  async import(@Req() req: AuthedRequest, @Body() dto: ImportUsageGroupsDto) {
    this.assertAdmin(req);
    const earlierMonths = dto.earlierMonths === true;
    const result = await this.answer(
      this.groups.import(req.user.organizationId, { csv: dto.csv, apply: dto.apply === true, earlierMonths }),
    );
    if (result.applied && result.changes.length) {
      await this.log(req, { action: 'imported', people: result.changes.length, earlierMonths });
    }
    return result;
  }

  private async answer<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (e) {
      if (e instanceof UsageAnalyticsInputError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  /** Without names of groups: nothing deletes these entries, and a deleted group's name must not stay in them. */
  private async log(req: AuthedRequest, metadata: { action: string; groupId?: string | null; people?: number; earlierMonths?: boolean }) {
    const userAgent = req.headers?.['user-agent'];
    await this.securityEvents.log({
      event: SecurityEvents.USAGE_GROUPS_CHANGED,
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
      throw new ForbiddenException('Only workspace administrators can manage the groups of usage reports.');
    }
  }
}
