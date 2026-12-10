import {
  Controller,
  Get,
  Put,
  Post,
  Delete,
  Body,
  Req,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiSecurity } from '@nestjs/swagger';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { IsString, IsNumber, IsOptional, IsBoolean, IsArray, ValidateNested, Matches } from 'class-validator';
import { Type } from 'class-transformer';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { SiteSettingsService } from './site-settings.service';
import { OrgSettingsService } from './org-settings.service';
import { EmailService } from './email.service';
import { SsrfPolicyService } from '../common/ssrf-policy.service';
import { SelfHostedOnlyGuard } from '../common/self-hosted-only.guard';
import { DeploymentService } from '../common/deployment.service';
import { Throttle } from '@nestjs/throttler';
import {
  SMTP_HOST_BLOCKED_MESSAGE,
  assertSmtpHostAllowed,
  openSmtpPass,
  sealSmtpPass,
  smtpErrorKind,
} from './workspace-smtp';

class SmtpConfigDto {
  @ApiProperty({ description: 'SMTP server hostname.', example: 'smtp.sendgrid.net' })
  @IsString()
  host: string;

  @ApiProperty({ description: 'SMTP port.', example: 587 })
  @IsNumber()
  port: number;

  @ApiProperty({ description: 'SMTP username.' })
  @IsString()
  user: string;

  @ApiPropertyOptional({
    description:
      'SMTP password / API key. Omit or leave empty to keep the currently stored password.',
  })
  @IsOptional()
  @IsString()
  pass?: string;

  @ApiPropertyOptional({
    description: '"From" address used by outbound mail. Defaults to the SMTP user.',
    example: 'noreply@example.com',
  })
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({
    description: 'Use implicit TLS (port 465). Default false (STARTTLS).',
  })
  @IsOptional()
  @IsBoolean()
  secure?: boolean;
}

class FooterLinkDto {
  @ApiProperty({ description: 'Link label shown in the footer.', example: 'Privacy' })
  @IsString()
  label: string;

  // Shown as a link on the app's own origin to every member of the workspace,
  // so only web and mail links: no javascript:, data: or other schemes.
  @ApiProperty({ description: 'Target URL (https://, http:// or mailto:).', example: 'https://example.com/privacy' })
  @IsString()
  @Matches(/^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i, {
    message: 'Footer link URLs must start with https://, http:// or mailto:',
  })
  url: string;
}

class FooterLinksDto {
  @ApiProperty({
    description: 'Footer links. Replaces the existing array.',
    type: [FooterLinkDto],
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FooterLinkDto)
  links: FooterLinkDto[];
}

class SsrfAllowedHostsDto {
  @ApiProperty({
    description:
      'Hostnames (and *.suffix wildcards / plain IPs) that the SSRF guard will let through even when they resolve to a private/loopback address. Replaces the stored list. Hosts merged at request time with whatever is in the SSRF_ALLOWED_HOSTS env var.',
    type: [String],
    example: ['koch-filesystem-bridge', '*.internal.example.com', '172.23.0.0'],
  })
  @IsArray()
  @IsString({ each: true })
  hosts: string[];
}

// ── Public endpoints (no auth) ──────────────────────────────────────────────

@ApiTags('Site Settings')
@Controller('api/site-settings')
export class SiteSettingsPublicController {
  constructor(private readonly siteSettings: SiteSettingsService) {}

  @Get('footer-links')
  @ApiOperation({ summary: 'Get footer links (public)' })
  async getFooterLinks() {
    return this.siteSettings.getFooterLinks();
  }
}

// ── Member endpoints ────────────────────────────────────────────────────────

/**
 * The footer of a signed-in member shows their workspace's links. Admins save
 * them per workspace (PUT /api/admin/settings/footer-links), but the footer
 * used to read only the instance-wide list from the public route above, so on
 * Cloud a workspace's own links never appeared. Any member may read them: they
 * are shown to everyone in the workspace anyway.
 */
@ApiTags('Site Settings')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/settings')
export class SiteSettingsMemberController {
  constructor(private readonly orgSettings: OrgSettingsService) {}

  @Get('footer-links')
  @ApiOperation({
    summary: "Footer links of the caller's workspace, falling back to the instance-wide links",
  })
  async getFooterLinks(@Req() req: any) {
    const orgId = req.user?.organizationId;
    if (!orgId) return [];
    return (await this.orgSettings.getFooterLinks(orgId)) || [];
  }
}

// ── Admin endpoints ─────────────────────────────────────────────────────────

@ApiTags('Site Settings')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard, RolesGuard)
@Roles('ADMIN')
@Controller('api/admin/settings')
export class SiteSettingsAdminController {
  constructor(
    private readonly siteSettings: SiteSettingsService,
    private readonly orgSettings: OrgSettingsService,
    private readonly emailService: EmailService,
    private readonly ssrfPolicy: SsrfPolicyService,
    private readonly deployment: DeploymentService,
  ) {}

  @Get('smtp')
  @ApiOperation({ summary: 'Get SMTP configuration for current organization (ADMIN)' })
  async getSmtpConfig(@Req() req: any) {
    // Org-only — never fall back to the global/system config, so operator
    // credentials are never exposed to workspace admins.
    const config = await this.orgSettings.getJson<any>(req.user.organizationId, 'smtp_config');
    if (!config?.host) return { configured: false };
    return {
      configured: true,
      host: config.host,
      port: config.port,
      user: config.user,
      from: config.from,
      secure: config.secure,
    };
  }

  @Put('smtp')
  @ApiOperation({ summary: 'Update SMTP configuration for current organization (ADMIN)' })
  async updateSmtpConfig(@Req() req: any, @Body() dto: SmtpConfigDto) {
    const orgId = req.user.organizationId;
    const host = String(dto.host || '').trim();
    if (!host) throw new BadRequestException('SMTP host is required');
    if (!Number.isInteger(dto.port) || dto.port < 1 || dto.port > 65535) {
      throw new BadRequestException('SMTP port must be between 1 and 65535');
    }
    // On Cloud every sign-up is the admin of its own workspace: refuse
    // internal addresses before saving. Self-hosted, the admin is the
    // operator and an internal relay is allowed, as before.
    try {
      await assertSmtpHostAllowed(host, this.deployment.isCloud());
    } catch (err) {
      if (smtpErrorKind(err) === 'blocked') {
        throw new BadRequestException(SMTP_HOST_BLOCKED_MESSAGE);
      }
      // A name that does not resolve yet is saved: every connection checks
      // and pins the address again, so it cannot reach an internal host later.
    }
    // Empty password = keep the stored one, so admins can edit host/port
    // without re-entering the secret (the GET never returns it).
    let pass = dto.pass;
    if (!pass) {
      const existing = await this.orgSettings.getJson<any>(orgId, 'smtp_config');
      pass = openSmtpPass(existing?.pass, orgId);
      if (!pass) {
        throw new BadRequestException('SMTP password is required');
      }
    }
    await this.orgSettings.setJson(orgId, 'smtp_config', {
      host,
      port: dto.port,
      user: dto.user,
      pass: sealSmtpPass(pass, orgId),
      from: dto.from || '',
      secure: dto.secure ?? (dto.port === 465),
    });
    return { message: 'SMTP configuration saved' };
  }

  @Delete('smtp')
  @ApiOperation({
    summary:
      'Remove the SMTP configuration for the current organization (ADMIN) — emails fall back to the platform mail service',
  })
  async deleteSmtpConfig(@Req() req: any) {
    await this.orgSettings.delete(req.user.organizationId, 'smtp_config');
    return { message: 'SMTP configuration removed' };
  }

  @Post('smtp/test')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Test SMTP connection (ADMIN)' })
  async testSmtp(@Req() req: any) {
    return this.emailService.testConnection(req.user.organizationId);
  }

  @Get('footer-links')
  @ApiOperation({ summary: 'Get footer links for current organization (ADMIN)' })
  async getFooterLinks(@Req() req: any) {
    return (
      (await this.orgSettings.getFooterLinks(req.user.organizationId)) || []
    );
  }

  @Put('footer-links')
  @ApiOperation({ summary: 'Update footer links for current organization (ADMIN)' })
  async updateFooterLinks(@Req() req: any, @Body() dto: FooterLinksDto) {
    await this.orgSettings.setJson(req.user.organizationId, 'footer_links', dto.links);
    return { message: 'Footer links saved' };
  }

  // The allowlist is instance-wide: a host added here is reachable by every
  // connector of every workspace. That is the operator's call, and on a
  // self-hosted instance the workspace ADMIN is the operator. In cloud every
  // sign-up is the ADMIN of its own workspace, so the list is set through
  // SSRF_ALLOWED_HOSTS on the server instead and these routes answer 404.
  @Get('ssrf-allowed-hosts')
  @UseGuards(SelfHostedOnlyGuard)
  @ApiOperation({
    summary: 'Get the admin-editable SSRF allowlist (ADMIN)',
    description:
      'Returns the DB-backed list of hosts that bypass the SSRF guard. The effective allowlist also includes anything in the SSRF_ALLOWED_HOSTS env var (returned separately so the UI can show them as read-only).',
  })
  async getSsrfAllowedHosts() {
    const dbHosts = await this.ssrfPolicy.getDbAllowedHosts();
    const envHosts = (process.env.SSRF_ALLOWED_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return { hosts: dbHosts, envHosts };
  }

  @Put('ssrf-allowed-hosts')
  @UseGuards(SelfHostedOnlyGuard)
  @ApiOperation({
    summary: 'Replace the admin-editable SSRF allowlist (ADMIN)',
    description:
      'Use with caution: hostnames added here can be reached by every connector in every organization on this deployment.',
  })
  async setSsrfAllowedHosts(@Body() dto: SsrfAllowedHostsDto) {
    const hosts = await this.ssrfPolicy.setDbAllowedHosts(dto.hosts);
    return { hosts };
  }
}
