import { Controller, ForbiddenException, Get, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiSecurity, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { SecurityEvents, SecurityEventService } from '../audit/security-event.service';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { UsageReportExportDto, UsageReportPeriodDto, UsageReportQueryDto } from './usage-report.dto';
import { UsageReportService } from './usage-report.service';

interface AuthedRequest {
  user: { sub: string; role: string; organizationId: string };
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
}

const HOUR_MS = 60 * 60 * 1000;

/** The report page. Every answer is employee data: administrators only, and never cached. */
@ApiTags('Audit')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/usage-analytics/report')
export class UsageReportController {
  private readonly viewed = new Map<string, number>();

  constructor(
    private readonly reports: UsageReportService,
    private readonly securityEvents: SecurityEventService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Usage report: calls per day and a full table by person, connector or both (admin only)',
    description:
      'Whole UTC days. Numbers only, never what a call contained. 409 while usage reports are switched off. While user ' +
      'names are off, no row names a person, and `view=person` takes complete calendar months only.',
  })
  async report(@Req() req: AuthedRequest, @Query() query: UsageReportQueryDto, @Res({ passthrough: true }) res: Response) {
    this.assertAdmin(req);
    res.setHeader('Cache-Control', 'no-store');
    const report = await this.reports.report(req.user, query);
    if (this.firstViewThisHour(req.user)) {
      await this.log(req, SecurityEvents.USAGE_REPORT_VIEWED, {
        from: report.period.from, to: report.period.to, view: report.view, names: report.names,
      });
    }
    return report;
  }

  @Get('options')
  @ApiOperation({ summary: 'The connectors and people a usage report can be limited to (admin only)' })
  options(@Req() req: AuthedRequest, @Query() query: UsageReportPeriodDto, @Res({ passthrough: true }) res: Response) {
    this.assertAdmin(req);
    res.setHeader('Cache-Control', 'no-store');
    return this.reports.options(req.user, query);
  }

  @Get('export')
  @ApiProduces('text/csv')
  @ApiOperation({
    summary: 'Download the usage report as CSV (admin only)',
    description:
      'All rows of the chosen view and filters, at most 50,000: a larger report is refused, not cut. Each download ' +
      'writes a `USAGE_REPORT_EXPORTED` security event.',
  })
  async export(@Req() req: AuthedRequest, @Query() query: UsageReportExportDto, @Res({ passthrough: true }) res: Response) {
    this.assertAdmin(req);
    const { fileName, csv, log } = await this.reports.export(req.user, query);
    await this.log(req, SecurityEvents.USAGE_REPORT_EXPORTED, {
      ...log, people: query.people?.length ?? 0, connectors: query.connectors?.length ?? 0,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    return csv;
  }

  /** The page asks again for every filter and page of the table: one event an hour says who read it. Per server process. */
  private firstViewThisHour(user: AuthedRequest['user'], now = Date.now()): boolean {
    for (const [key, at] of this.viewed) if (now - at >= HOUR_MS) this.viewed.delete(key);
    const key = `${user.organizationId} ${user.sub}`;
    if (this.viewed.has(key)) return false;
    this.viewed.set(key, now);
    return true;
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
      throw new ForbiddenException('Only workspace administrators can see usage reports.');
    }
  }
}
