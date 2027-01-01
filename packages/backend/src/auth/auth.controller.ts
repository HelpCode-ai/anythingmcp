import { LicenseGuardService } from '../license/license-guard.service';
import {
  Controller,
  Post,
  Get,
  Body,
  Query,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  UseGuards,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsString, MinLength, MaxLength, IsOptional, IsEnum, IsBoolean, Equals, Matches, IsArray, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { UserRole } from '../generated/prisma/client';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { Response } from 'express';
import { AuthService } from './auth.service';
import { CloudAccountService } from './social/cloud-account.service';
import { TurnstileService } from './turnstile.service';
import { validateDashboardPayload } from './jwt.strategy';
import { UsersService } from '../users/users.service';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { PrismaService } from '../common/prisma.service';
import { EmailService } from '../settings/email.service';
import { SiteSettingsService } from '../settings/site-settings.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { SecurityEventService, SecurityEvents } from '../audit/security-event.service';
import { ProductEventService, ProductEvents } from '../audit/product-event.service';
import { AdsSignupService } from '../audit/ads-signup.service';
import { LicenseService } from '../license/license.service';
import { RolesService } from '../roles/roles.service';
import { RecoveryCodesService } from './recovery-codes.service';
import { SsoEnforcementService } from './sso-enforcement.service';
import { Roles, RolesGuard } from './roles.guard';
import { SelfHostedOnlyGuard } from '../common/self-hosted-only.guard';
import { EditionService } from '../ee/licensing/edition.service';
import { SignupAttributionDto } from './signup-attribution.dto';
import { DISPOSABLE_EMAIL_MESSAGE, disposableEmailCheckEnabled, isDisposableEmail } from './disposable-email.util';
import { PasswordBreachService } from './password-breach.service';
import { emailLookupWhere, normalizeEmail, sameEmail } from '../common/email.util';
import { maskEmail } from './mcp-email-verification';
import { EmailVerificationService, MAX_CODES_PER_HOUR } from './email-verification.service';
import { RedisService } from '../common/redis.service';
import { findInvitationByToken, hashInviteToken, newInviteToken } from './invite-token.util';
import {
  PasswordSignInLimiter,
  signInPausedException,
  type PasswordSignInAccount,
  type PasswordSignInCheck,
  type PasswordSignInContext,
} from './password-sign-in-limiter';

/**
 * Registration and password reset answer the same whether or not the address
 * has an account, and no sooner than this, so that the time the answer takes
 * does not tell the two apart either (creating an account does more work than
 * noticing one exists). Read at call time so tests can shrink it.
 */
const neutralFloorMs = () => Number(process.env.AUTH_NEUTRAL_FLOOR_MS ?? 700);

async function answerNoSoonerThan<T>(startedAt: number, value: T): Promise<T> {
  const wait = startedAt + neutralFloorMs() - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  return value;
}

/** The answer to every cloud sign-up, new address or not. */
export const NEUTRAL_REGISTRATION = {
  verificationRequired: true,
  message:
    'Check your inbox. We have sent an email to this address: a verification code if it is new here, or a sign-in link if it already has an account.',
};

export const NEUTRAL_PASSWORD_RESET = {
  message: 'If the email exists, a reset link has been sent.',
};

/** At most one "you already have an account" email per address per hour. */
const EXISTING_ACCOUNT_NOTICE_MS = 60 * 60 * 1000;

class RecoveryLoginDto {
  @ApiProperty()
  @IsEmail()
  email: string;

  @ApiProperty({ description: 'One of the codes issued at generation. Case and dashes are ignored.' })
  @IsString()
  code: string;
}

class LoginDto {
  @ApiProperty({ description: 'Email address.', example: 'user@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ description: 'Password (min 8 characters).', format: 'password' })
  @IsString()
  @MinLength(8)
  password: string;

  @ApiPropertyOptional({
    description:
      'Cloudflare Turnstile token from the form\'s widget. Required only when the server has Turnstile turned on ' +
      '(`turnstileSiteKey` in GET /health/server-info).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}

const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^a-zA-Z0-9]).{8,}$/;
const PASSWORD_MESSAGE =
  'Password must be at least 8 characters and include uppercase, lowercase, number, and special character';

export class RegisterDto {
  @ApiProperty({ description: 'Email address.', example: 'user@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({
    description: 'Password: 8+ chars, mixed case, digit, special.',
    format: 'password',
  })
  @IsString()
  @MinLength(8)
  @Matches(PASSWORD_REGEX, { message: PASSWORD_MESSAGE })
  password: string;

  @ApiProperty({ description: 'Display name.', example: 'Jane Doe' })
  @IsString()
  name: string;

  @ApiProperty({
    description: 'Must be true: caller has accepted the Terms of Use.',
    example: true,
  })
  @IsBoolean()
  @Equals(true, { message: 'You must accept the Terms of Use' })
  acceptTerms: boolean;

  @ApiPropertyOptional({
    type: SignupAttributionDto,
    description:
      'Cloud only: where the visitor came from (campaign tags, referrer host). ' +
      'Recorded for a newly created account, ignored otherwise.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => SignupAttributionDto)
  attribution?: SignupAttributionDto;

  @ApiPropertyOptional({
    description:
      'Cloudflare Turnstile token from the form\'s widget. Required only when the server has Turnstile turned on ' +
      '(`turnstileSiteKey` in GET /health/server-info).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}

class VerifyEmailDto {
  @ApiProperty({ description: 'Email verification code sent to the user.' })
  @IsString()
  code: string;
}

class ForgotPasswordDto {
  @ApiProperty({ description: 'Email to send the reset link to.' })
  @IsEmail()
  email: string;

  @ApiPropertyOptional({
    description:
      'Cloudflare Turnstile token from the form\'s widget. Required only when the server has Turnstile turned on ' +
      '(`turnstileSiteKey` in GET /health/server-info).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstileToken?: string;
}

class ResetPasswordDto {
  @ApiProperty({ description: 'Reset token from the reset email.' })
  @IsString()
  token: string;

  @ApiProperty({ description: 'New password (same rules as register).', format: 'password' })
  @IsString()
  @MinLength(8)
  @Matches(PASSWORD_REGEX, { message: PASSWORD_MESSAGE })
  newPassword: string;
}

class InviteUserDto {
  @ApiProperty({ description: 'Email of the user being invited.' })
  @IsEmail()
  email: string;

  @ApiProperty({ enum: UserRole, description: 'Organization role to grant.' })
  @IsEnum(UserRole)
  role: UserRole;

  @ApiPropertyOptional({
    description: 'Optional MCP role id to attach (controls which tools the invitee can call).',
  })
  @IsOptional()
  @IsString()
  mcpRoleId?: string;

  @ApiPropertyOptional({
    description:
      'MCP role ids to attach. Supersedes mcpRoleId; the invitee receives the UNION of these roles\' tool whitelists.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mcpRoleIds?: string[];
}

class AcceptInviteDto {
  @ApiProperty({ description: 'Invite token from the invitation email.' })
  @IsString()
  token: string;

  // Optional: a brand-new account needs a password to be created with; an
  // existing account proves control with its *current* password (or a live
  // session), so strength is enforced per-branch in the handler rather than
  // here — an old, still-valid password must not be rejected by today's rules.
  @ApiPropertyOptional({ description: 'Password (new account) or the existing account password to prove ownership.', format: 'password' })
  @IsOptional()
  @IsString()
  password?: string;

  @ApiPropertyOptional({ description: 'Display name for a new account.' })
  @IsOptional()
  @IsString()
  name?: string;
}

@ApiTags('Auth')
@Controller('api/auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);
  /** Addresses sent an existing-account notice, and when. */
  private readonly existingAccountNotices = new Map<string, number>();
  /** Compared against when an address has no account, so a failed login costs the same bcrypt time. */
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly authService: AuthService,
    private readonly usersService: UsersService,
    private readonly mcpServersService: McpServersService,
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
    private readonly siteSettings: SiteSettingsService,
    private readonly organizationsService: OrganizationsService,
    private readonly licenseService: LicenseService,
    private readonly securityEvents: SecurityEventService,
    private readonly rolesService: RolesService,
    private readonly recoveryCodes: RecoveryCodesService,
    private readonly ssoEnforcement: SsoEnforcementService,
    private readonly productEvents: ProductEventService,
    private readonly edition: EditionService,
    @Optional() private readonly adsSignup?: AdsSignupService,
    @Optional() private readonly licenseGuard?: LicenseGuardService,
    @Optional() redis?: RedisService,
    // Sign-in attempt limits per address. Optional only so specs that build
    // this controller by hand can leave it out; Nest always provides it.
    @Optional() private readonly signInLimiter?: PasswordSignInLimiter,
    // Breached-password check (sign-up, invite acceptance, reset). Optional
    // for the same reason; when absent nothing is checked.
    @Optional() private readonly passwordBreach?: PasswordBreachService,
    // Cloudflare Turnstile, off unless configured. Optional for the same
    // reason; when absent nothing is checked.
    @Optional() private readonly turnstile?: TurnstileService,
    // Not @Optional: Nest refuses to boot without it. Missing only in specs that build the controller by hand.
    private readonly cloudAccounts?: CloudAccountService,
  ) {
    // Built from this controller's own dependencies (it is stateless), so the
    // dashboard endpoints and the MCP authorization page share one
    // implementation without changing how this controller is constructed.
    // Redis (or, without it, the per-process fallback) holds the wrong-code
    // count, so both pages count against the same account.
    this.verification = new EmailVerificationService(
      prisma,
      usersService,
      emailService,
      configService,
      licenseService,
      adsSignup,
      redis,
    );
  }

  /** Issuing and checking email verification codes (shared with LoginController). */
  private readonly verification: EmailVerificationService;

  /** Who is signing in with a password, for the sign-in events. */
  private signInContext(req: any, surface: PasswordSignInContext['surface']): PasswordSignInContext {
    return { surface, ip: req?.ip ?? null, userAgent: req?.headers?.['user-agent'] ?? null };
  }

  /**
   * Refuses a password sign-in while the address is paused, before any
   * password is compared: status 429, the wait in Retry-After.
   */
  private async refuseIfPaused(
    req: any,
    email: string,
    ctx: PasswordSignInContext,
    account?: PasswordSignInAccount | null,
  ): Promise<void> {
    const check: PasswordSignInCheck = (await this.signInLimiter?.check(email)) ?? { paused: false };
    if (!check.paused) return;
    this.signInLimiter?.refused(email, ctx, account);
    req?.res?.setHeader?.('Retry-After', String(Math.ceil(check.retryAfterMs / 1000)));
    throw signInPausedException(check);
  }

  private getFrontendUrl(_req?: any): string {
    // SECURITY: we deliberately ignore req.headers.origin / req.headers.referer
    // here. They are attacker-controlled and previously got interpolated into
    // password-reset email HTML, enabling XSS via Origin-header injection.
    // The frontend URL must come from server-side config only.
    return (
      this.configService.get<string>('FRONTEND_URL') ||
      this.configService.get<string>('SERVER_URL') ||
      'http://localhost:3000'
    );
  }

  /**
   * The user behind the request's dashboard session, or null. Used to let an
   * already-signed-in owner accept an invitation to one of their other
   * addresses without re-typing a password. The bearer must be a dashboard
   * session exactly as JwtStrategy accepts one (signature and expiry, not an
   * MCP token, the user still exists, not revoked by `sessionsValidFrom`, an
   * active membership). Never throws: anything else is simply "no session".
   */
  private async sessionUserFromRequest(req: any): Promise<{ id: string; email: string } | null> {
    const header: string | undefined = req?.headers?.authorization;
    if (!header?.startsWith('Bearer ')) return null;
    try {
      const payload = this.authService.verifyToken(header.slice(7).trim());
      const session = await validateDashboardPayload(payload, this.prisma);
      return { id: session.sub, email: normalizeEmail(session.email) };
    } catch {
      return null;
    }
  }

  private async createAndSendVerificationCode(
    userId: string,
    email: string,
    _req?: any,
    opts: { sendInBackground?: boolean } = {},
  ): Promise<boolean> {
    return this.verification.sendCode(userId, email, opts);
  }

  @Post('login/recovery')
  @HttpCode(HttpStatus.OK)
  // Recovery codes exist only to make `enforceSso` safe to enable, and that is
  // self-hosted only. Leaving this mounted in cloud would keep a password-free
  // authentication path reachable for a feature no cloud tenant can even turn
  // on.
  @UseGuards(SelfHostedOnlyGuard)
  // Tighter than the password path: a recovery code is 50 bits and single-use,
  // but it is also the credential that bypasses the workspace's SSO policy, so
  // an attacker gets fewer attempts at it, not the same number.
  @Throttle({ default: { limit: 3, ttl: 300_000 } })
  @ApiOperation({
    summary: 'Sign in with a recovery code when single sign-on is unreachable',
  })
  async loginWithRecoveryCode(@Req() req: any, @Body() dto: RecoveryLoginDto) {
    const user = await this.usersService.findByEmail(dto.email);

    // One message for every failure below — unknown address, wrong code, code
    // already spent. Each distinction would confirm something to an attacker
    // that they cannot otherwise learn.
    const refuse = () =>
      new UnauthorizedException('Invalid email or recovery code');

    if (!user) throw refuse();

    const ok = await this.recoveryCodes.consume(user.id, dto.code, {
      organizationId: user.organizationId,
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    });
    if (!ok) throw refuse();

    const token = this.authService.generateToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      mcpRoleId: user.mcpRoleId,
    });

    const { unused } = await this.recoveryCodes.status(user.id);

    return {
      accessToken: token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        organizationId: user.organizationId,
        emailVerified: user.emailVerified,
      },
      recoveryCodesRemaining: unused,
    };
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Login with email and password' })
  async login(@Req() req: any, @Body() dto: LoginDto) {
    // Before the address is looked at, so the answer says nothing about it.
    await this.turnstile?.assertHuman(dto.turnstileToken, req?.ip);
    const signIn = this.signInContext(req, 'dashboard');
    let user = await this.usersService.findByEmail(dto.email);

    // Sign-in attempt limits per address: while paused, refuse before any
    // password is compared, for an address with an account or without one.
    await this.refuseIfPaused(req, dto.email, signIn, user);

    if (!user) {
      // Same bcrypt work as a wrong password, so the time taken does not say
      // whether the address has an account.
      this.dummyHash ??= this.authService.hashPassword(crypto.randomBytes(16).toString('hex'));
      await this.authService.comparePassword(dto.password, await this.dummyHash);
      await this.signInLimiter?.failed(dto.email, 'unknown_account', signIn);
      throw new UnauthorizedException('Invalid email or password');
    }

    // SSO-only account: refuse the password path entirely. Checked BEFORE the
    // bcrypt compare so a disabled account cannot be used as a password oracle.
    if (user.passwordLoginDisabled) {
      await this.signInLimiter?.failed(dto.email, 'password_login_disabled', signIn, user);
      throw new UnauthorizedException(
        'Password sign-in is disabled for this account. Use your organization sign-in.',
      );
    }

    // Organization-wide enforcement. Checked BEFORE bcrypt for the same reason
    // as the per-account flag: comparing first would turn this into an oracle
    // for whether a password is correct on an account that cannot use one.
    if (await this.ssoEnforcement.isPasswordLoginBlocked(user.id)) {
      await this.signInLimiter?.failed(dto.email, 'password_login_disabled', signIn, user);
      throw new UnauthorizedException(
        'This workspace requires single sign-on. Use your organization sign-in, or a recovery code if you cannot reach it.',
      );
    }

    // `passwordHash` is nullable for SSO-provisioned users — never hand null to
    // bcrypt, which would throw a 500 instead of failing the login cleanly.
    if (!user.passwordHash) {
      await this.signInLimiter?.failed(dto.email, 'wrong_password', signIn, user);
      throw new UnauthorizedException('Invalid email or password');
    }

    const isValid = await this.authService.comparePassword(
      dto.password,
      user.passwordHash,
    );
    if (!isValid) {
      await this.signInLimiter?.failed(dto.email, 'wrong_password', signIn, user);
      throw new UnauthorizedException('Invalid email or password');
    }
    await this.signInLimiter?.succeeded(dto.email, signIn, user);

    // Cloud: an account whose last workspace was deleted gets a new, empty one.
    user = (await this.cloudAccounts?.ensureWorkspace(user.id)) ?? user;

    const token = this.authService.generateToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      mcpRoleId: user.mcpRoleId,
    });

    // If user hasn't verified email, resend a verification code — unless one
    // went out in the last minute: a cloud sign-up logs in straight after
    // registering, and a second code would only void the first.
    if (!user.emailVerified) {
      const justSent = await this.prisma.emailVerificationToken.count({
        where: { userId: user.id, usedAt: null, createdAt: { gt: new Date(Date.now() - 60_000) } },
      });
      if (justSent === 0) {
        await this.createAndSendVerificationCode(user.id, user.email, req);
      }
    }

    // Check if ADMIN needs to complete license setup
    let needsLicenseSetup = false;
    if (user.role === 'ADMIN') {
      const isCloud = this.configService.get<string>('DEPLOYMENT_MODE') === 'cloud';
      if (isCloud) {
        // Cloud licences belong to the workspace; the instance-wide
        // `license_key` setting is never written there. Reading it made every
        // cloud admin "need licence setup" at every sign-in, and the app then
        // showed "Trial Activated!" to paying customers ("0 days") and again
        // to users mid-trial. Only a workspace with no licence at all needs it.
        const orgId = user.organizationId ?? undefined;
        const current = orgId ? await this.licenseService.getCurrentLicense(orgId) : null;
        const ended = !current && orgId ? await this.licenseService.getLatestInactiveLicense(orgId) : null;
        // A workspace without a free trial has nothing to start: the licence wall offers the plans.
        needsLicenseSetup = !current && !ended && !(orgId && (await this.licenseService.hasNoFreeTrial(orgId)));
      } else {
        const licenseKey = await this.siteSettings.get('license_key');
        // Self-hosted: once the Enterprise trial has been started the choice has
        // been made, and the chooser would only offer a trial that cannot start.
        if (!licenseKey && (await this.edition.getState()).trialAvailable) {
          needsLicenseSetup = true;
        }
      }
    }

    return {
      accessToken: token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        organizationId: user.organizationId,
        emailVerified: user.emailVerified,
      },
      ...(needsLicenseSetup && { needsLicenseSetup: true }),
    };
  }

  @Post('register')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Register a new user account',
    description:
      'Self-hosted: returns an access token for the new account. Cloud: returns ' +
      '`{ verificationRequired: true, message }` whether or not the address already ' +
      'has an account, and emails either a verification code or a sign-in link; ' +
      'sign in with the same credentials to continue.',
  })
  async register(@Req() req: any, @Body() dto: RegisterDto) {
    await this.turnstile?.assertHuman(dto.turnstileToken, req?.ip);
    const isCloud = this.configService.get<string>('DEPLOYMENT_MODE') === 'cloud';
    const userCount = await this.usersService.count();

    // Closed registration is refused before the address is looked at, so
    // this answer does not depend on whether it has an account.
    if (userCount > 0 && this.configService.get<string>('ALLOW_OPEN_REGISTRATION') !== 'true') {
      throw new ForbiddenException(
        'Registration is disabled. Please contact an administrator for an invitation.',
      );
    }

    // A throwaway inbox buys a fresh trial every week on Cloud (the licence
    // site grants one per address). Refused on the domain alone, before the
    // address is looked up, so the answer says nothing about existing
    // accounts; the same for a breached password, which depends on the
    // password alone.
    this.assertNotDisposable(dto.email, isCloud);
    await this.passwordBreach?.assertNotBreached(dto.password);

    if (isCloud) return this.registerCloud(req, dto);

    const existing = await this.usersService.findByEmail(dto.email);
    if (existing) {
      throw new ConflictException('Email already registered');
    }
    if (userCount > 0) await this.edition.assertSeatAvailable();

    // Self-hosted: first user is ADMIN of a new organization, later ones
    // join the existing (first) organization as EDITOR.
    const role = userCount === 0 ? 'ADMIN' : 'EDITOR';
    let organizationId: string | undefined;
    if (userCount > 0) {
      const existingOrg = await this.prisma.organization.findFirst({ orderBy: { createdAt: 'asc' } });
      organizationId = existingOrg!.id;
    }

    const { user, organizationId: orgId } = await this.createAccount(dto, role, organizationId);

    const token = this.authService.generateToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      organizationId: orgId,
      mcpRoleId: user.mcpRoleId,
    });

    // Send verification email
    await this.createAndSendVerificationCode(user.id, user.email, req);

    return {
      accessToken: token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        organizationId: orgId,
        emailVerified: false,
      },
      isFirstUser: role === 'ADMIN',
    };
  }

  /**
   * Cloud sign-up. Anyone can sign up here, so the answer must not say
   * whether an address already has an account — "Email already registered"
   * did, to anyone who asked. Every sign-up gets NEUTRAL_REGISTRATION, no
   * sooner than the same floor; what differs goes to the address itself: a
   * verification code for a new account, a sign-in and reset link for an
   * existing one. The client then signs in with the credentials it just sent,
   * which works only for the account it has just created.
   */
  private async registerCloud(req: any, dto: RegisterDto) {
    const startedAt = Date.now();
    const existing = await this.usersService.findByEmail(dto.email);

    if (existing) {
      // The bcrypt work account creation would have done.
      await this.authService.hashPassword(dto.password);
      this.noticeExistingAccount(existing.email);
      return answerNoSoonerThan(startedAt, NEUTRAL_REGISTRATION);
    }

    try {
      const { user, organizationId } = await this.createAccount(dto, 'ADMIN');
      // Only here, for the account just created: an existing address, or a
      // sign-up that lost the race above, must not add a second attribution
      // to someone else's account. Not awaited, and log() never throws.
      if (dto.attribution) {
        void this.productEvents.log({
          event: ProductEvents.SIGNUP_ATTRIBUTED,
          userId: user.id,
          organizationId,
          metadata: dto.attribution as Record<string, unknown>,
        });
      }
      await this.createAndSendVerificationCode(user.id, user.email, req, { sendInBackground: true });
    } catch (err: any) {
      // Two sign-ups for one new address at once: the other one won.
      if (err?.code !== 'P2002') throw err;
      this.noticeExistingAccount(dto.email);
    }
    return answerNoSoonerThan(startedAt, NEUTRAL_REGISTRATION);
  }

  /**
   * Refuse a throwaway inbox for a new account when the check is on
   * (`DISPOSABLE_EMAIL_CHECK`; on by default for Cloud, off for self-hosted).
   */
  private assertNotDisposable(email: string, isCloud: boolean): void {
    if (
      disposableEmailCheckEnabled(this.configService.get<string>('DISPOSABLE_EMAIL_CHECK'), isCloud) &&
      isDisposableEmail(email)
    ) {
      throw new BadRequestException(DISPOSABLE_EMAIL_MESSAGE);
    }
  }

  /** Create the user, their membership and default MCP server; a new organization unless one is given. */
  private async createAccount(dto: RegisterDto, role: 'ADMIN' | 'EDITOR', organizationId?: string) {
    let orgId = organizationId;
    if (!orgId) {
      const orgName = `${dto.name || dto.email.split('@')[0]}'s Workspace`;
      const org = await this.organizationsService.create(orgName);
      orgId = org.id;
    }

    const passwordHash = await this.authService.hashPassword(dto.password);
    const user = await this.usersService.create({
      email: dto.email,
      passwordHash,
      name: dto.name,
      role: role as any,
      organizationId: orgId,
    });

    // Create organization membership
    await this.organizationsService.addMember(user.id, orgId, role as any);

    // Create default MCP server for new user
    await this.mcpServersService.createDefaultForUser(user.id, orgId);

    return { user, organizationId: orgId };
  }

  /** Email the owner of an existing account about a sign-up attempt, at most hourly. Never awaited. */
  private noticeExistingAccount(email: string): void {
    const key = email.toLowerCase();
    const now = Date.now();
    const last = this.existingAccountNotices.get(key);
    if (last && now - last < EXISTING_ACCOUNT_NOTICE_MS) return;
    this.existingAccountNotices.set(key, now);
    for (const [k, t] of this.existingAccountNotices) {
      if (now - t >= EXISTING_ACCOUNT_NOTICE_MS) this.existingAccountNotices.delete(k);
    }
    const base = this.getFrontendUrl();
    this.emailService
      .sendExistingAccountEmail(email, `${base}/login`, `${base}/forgot-password`)
      .catch((err) => this.logger.warn(`Existing-account notice failed: ${err?.message ?? err}`));
  }

  // ── Sign-out ────────────────────────────────────────────────────────────────

  @Post('logout')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign out this session',
    description:
      'Ends the dashboard session that makes the call: from now on its token is refused by the API and by /mcp, ' +
      'even before it expires. Other sessions, connected AI apps and API keys are not affected. ' +
      'A dashboard sign-in only; an API key gets 401.',
  })
  async logout(@Req() req: any) {
    const payload = this.bearerPayload(req);
    if (payload?.jti && payload.exp) {
      const now = new Date();
      await this.prisma.revokedDashboardToken.upsert({
        where: { jti: payload.jti },
        create: { jti: payload.jti, userId: req.user.sub, expiresAt: new Date(payload.exp * 1000) },
        update: {},
      });
      // A row is only needed until its token would have expired anyway.
      await this.prisma.revokedDashboardToken
        .deleteMany({ where: { expiresAt: { lt: now } } })
        .catch(() => undefined);
    }
    // A token issued before tokens carried an id cannot be ended alone; it
    // expires within 24 hours.
    return { message: 'Signed out' };
  }

  @Post('logout-all')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Sign out of all devices',
    description:
      'Ends every dashboard session of your account, this one included, and every AI app connection signed in ' +
      'with it (Claude, ChatGPT and other OAuth clients must sign in again). API keys keep working; revoke them ' +
      'under API keys. The same cutover a password change applies. A dashboard sign-in only; an API key gets 401.',
  })
  async logoutAll(@Req() req: any) {
    const userId = req.user.sub;
    await this.prisma.user.update({
      where: { id: userId },
      data: { sessionsValidFrom: new Date() },
    });
    // The cutover compares whole seconds, so also end this token by its id.
    const payload = this.bearerPayload(req);
    if (payload?.jti && payload.exp) {
      await this.prisma.revokedDashboardToken
        .upsert({
          where: { jti: payload.jti },
          create: { jti: payload.jti, userId, expiresAt: new Date(payload.exp * 1000) },
          update: {},
        })
        .catch(() => undefined);
    }
    await this.securityEvents.log({
      event: SecurityEvents.SESSIONS_REVOKED,
      actorType: 'USER',
      actorUserId: userId,
      targetUserId: userId,
      organizationId: req.user.organizationId ?? null,
      metadata: { reason: 'sign_out_everywhere' },
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    });
    return { message: 'Signed out of all devices' };
  }

  /** The verified claims of the request's bearer token (already accepted by the guard). */
  private bearerPayload(req: any): { jti?: string; exp?: number } | null {
    const header: string | undefined = req?.headers?.authorization;
    if (!header?.startsWith('Bearer ')) return null;
    try {
      return this.authService.verifyToken(header.slice(7).trim());
    } catch {
      return null;
    }
  }

  // ── Email Verification ───────────────────────────────────────────────────────

  @Post('verify-email')
  @UseGuards(AuthGuard('jwt'))
  // Same cap as the authorization page's code form (POST /auth/verify-email);
  // both count wrong codes against the same account (EmailVerificationService).
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify email with 6-digit code' })
  async verifyEmail(@Req() req: any, @Body() dto: VerifyEmailDto) {
    const userId = req.user.sub;

    if (!(await this.verification.verifyCode(userId, dto.code))) {
      throw new BadRequestException('Invalid or expired verification code');
    }

    return { message: 'Email verified successfully', emailVerified: true };
  }

  @Get('verify-email-link')
  @ApiOperation({ summary: 'Verify email via link token' })
  async verifyEmailLink(@Req() req: any, @Query('token') token: string, @Res() res: Response) {
    if (!token) throw new BadRequestException('Token is required');

    const record = await this.prisma.emailVerificationToken.findUnique({
      where: { token },
    });

    if (!record) throw new BadRequestException('Invalid verification token');
    if (record.usedAt) throw new BadRequestException('This link has already been used');
    if (record.expiresAt < new Date()) throw new BadRequestException('This link has expired');

    // Mark as used and verify user
    await this.prisma.emailVerificationToken.update({
      where: { id: record.id },
      data: { usedAt: new Date() },
    });
    // Cloud: also ensures a trial exists before the user lands back in the app.
    await this.verification.markVerified(record.userId);

    // Redirect to frontend
    const frontendUrl = this.getFrontendUrl(req);
    return res.redirect(`${frontendUrl}/login?emailVerified=true`);
  }

  @Post('resend-verification')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Resend email verification code' })
  async resendVerification(@Req() req: any) {
    const userId = req.user.sub;
    const user = await this.usersService.findById(userId);

    if (!user) throw new BadRequestException('User not found');
    if (user.emailVerified) {
      return { message: 'Email is already verified' };
    }

    // Rate limit: max 5 tokens in the last hour
    const recentCount = await this.verification.codesSentWithin(userId, 60 * 60 * 1000);
    if (recentCount >= MAX_CODES_PER_HOUR) {
      throw new BadRequestException('Too many verification attempts. Please try again later.');
    }

    const sent = await this.createAndSendVerificationCode(userId, user.email, req);

    if (!sent) {
      throw new BadRequestException('Failed to send verification email. SMTP may not be configured.');
    }

    return { message: 'Verification code resent' };
  }

  // ── Invitation Flow ─────────────────────────────────────────────────────────

  @Post('invite')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('ADMIN')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Invite a user to the workspace (ADMIN only)' })
  async inviteUser(@Req() req: any, @Body() dto: InviteUserDto) {
    // Check if user already exists in THIS organization
    const existing = await this.usersService.findByEmail(dto.email);
    if (existing) {
      const membership = await this.organizationsService.getMembership(existing.id, req.user.organizationId);
      if (membership) {
        // A deactivated member is still a member: inviting them again must
        // not become a back door that re-creates access. Reactivation is an
        // explicit action under Users.
        throw new ConflictException(
          membership.deactivatedAt
            ? 'This user is deactivated in your organization. Reactivate them from Users instead of inviting them again.'
            : 'This user is already a member of your organization',
        );
      }
      // User exists but not in this org — allow invitation for multi-org membership
    }
    // Refused here too, not only on acceptance, so the admin learns it before
    // the invitee does.
    await this.edition.assertSeatAvailable(existing?.id);
    // Cloud: the plan's user cap (PLAN_CAPS_ENFORCE).
    await this.licenseGuard?.checkCanAddMember(req.user.organizationId);

    // Reuse an existing pending invitation instead of rejecting: throwing a
    // 409 here left admins stuck with no way to get the link after a failed
    // email send (the response with the URL only comes with a NEW invite).
    // Matched in any case: invitations written before addresses were
    // normalised keep their original spelling.
    const inviteEmail = normalizeEmail(dto.email);
    const pendingInvites = await this.prisma.invitationToken.findMany({
      where: {
        ...emailLookupWhere(inviteEmail),
        organizationId: req.user.organizationId,
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    const existingInvite = pendingInvites.find((i) => sameEmail(i.email, inviteEmail)) ?? null;

    // Only the token's hash is stored, so a pending invitation's link cannot
    // be read back: inviting again issues a new link, and the earlier one
    // stops working. The admin sees the link once, in this response.
    const inviteToken = newInviteToken();

    // `mcpRoleIds` supersedes the single `mcpRoleId`; accept either so an older
    // frontend bundle keeps working.
    const invitedMcpRoleIds = [
      ...new Set(dto.mcpRoleIds ?? (dto.mcpRoleId ? [dto.mcpRoleId] : [])),
    ];

    if (existingInvite) {
      // Inviting the same address again states a role in the mail it sends:
      // the pending invitation must grant that role, not the one of the first
      // attempt. An admin who first picked EDITOR and corrected it to VIEWER
      // otherwise got an EDITOR, with the mail saying VIEWER. The expiry stays;
      // the link is the new one sent now. `existingInvite` was found inside
      // this workspace, so its id is this workspace's row. Written every
      // time: an invitation of the previous release can hold its role in
      // `mcpRoleId` alone, which an empty list must clear too.
      await this.prisma.invitationToken.update({
        where: { id: existingInvite.id },
        data: {
          token: hashInviteToken(inviteToken),
          role: dto.role,
          mcpRoleId: invitedMcpRoleIds[0] ?? null,
          mcpRoleIds: invitedMcpRoleIds,
          invitedBy: req.user.sub,
        },
      });
    } else {
      const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000); // 48 hours
      await this.prisma.invitationToken.create({
        data: {
          email: inviteEmail,
          token: hashInviteToken(inviteToken),
          role: dto.role,
          mcpRoleId: invitedMcpRoleIds[0] ?? null,
          mcpRoleIds: invitedMcpRoleIds,
          invitedBy: req.user.sub,
          organizationId: req.user.organizationId,
          expiresAt,
        },
      });
    }

    // Link straight to the instance's accept-invite page. (The old
    // anythingmcp.com/accept-invite hop 404'd — that route is shadowed by the
    // marketing site's i18n middleware — and it isn't needed now that we send
    // via the org's own SMTP.)
    const instanceUrl = this.getFrontendUrl(req);
    const inviteUrl = `${instanceUrl}/accept-invite?token=${inviteToken}`;

    // Get inviter's name for the email
    const inviter = await this.usersService.findById(req.user.sub);
    const inviterName = inviter?.name || inviter?.email || 'An administrator';

    // Build role label
    let roleName: string = dto.role;
    if (invitedMcpRoleIds.length > 0) {
      const mcpRoles = await this.prisma.role.findMany({
        where: { id: { in: invitedMcpRoleIds } },
        select: { name: true },
      });
      if (mcpRoles.length > 0) {
        roleName = `${dto.role} (MCP: ${mcpRoles.map((r) => r.name).join(', ')})`;
      }
    }

    // Send email
    const emailResult = await this.emailService.sendInvitationEmail(
      inviteEmail,
      inviteUrl,
      inviterName,
      roleName,
      req.user.organizationId,
    );

    const created = existingInvite ? 'A pending invitation already existed' : 'Invitation created';
    return {
      message: emailResult.sent
        ? existingInvite
          ? `${created} for ${inviteEmail} — a new link was sent; the earlier one no longer works.`
          : `Invitation sent to ${inviteEmail}`
        : `${created} for ${inviteEmail}, but the email could not be sent. Share the link manually.`,
      inviteUrl,
      emailSent: emailResult.sent,
      ...(emailResult.error ? { emailError: emailResult.error } : {}),
    };
  }

  @Get('invite/verify')
  @ApiOperation({ summary: 'Verify an invitation token' })
  async verifyInvite(@Query('token') token: string) {
    if (!token) throw new BadRequestException('Token is required');

    const invite = await findInvitationByToken(this.prisma, token);

    if (!invite) throw new BadRequestException('Invalid invitation token');
    if (invite.usedAt) throw new BadRequestException('This invitation has already been used');
    if (invite.expiresAt < new Date()) throw new BadRequestException('This invitation has expired');

    // Tell the page whether this address already has an account, so it can ask
    // the existing owner to prove control (sign in / existing password) rather
    // than offer to "create an account" and silently ignore what they type.
    // No enumeration risk: the token is 32 unguessable bytes bound to the one
    // address the admin chose, so whoever holds it is already the invitee.
    const existing = await this.usersService.findByEmail(invite.email);
    return {
      email: invite.email,
      role: invite.role,
      valid: true,
      exists: !!existing,
      // A password can only be verified for a local account; SSO-only accounts
      // (no password hash) must sign in through their provider.
      ssoOnly: !!existing && !existing.passwordHash,
    };
  }

  @Post('accept-invite')
  // The password branch checks an existing account's password: the same cap
  // as POST /api/auth/login.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Accept an invitation and create account' })
  async acceptInvite(@Req() req: any, @Body() dto: AcceptInviteDto) {
    const invite = await findInvitationByToken(this.prisma, dto.token);

    if (!invite) throw new BadRequestException('Invalid invitation token');
    if (invite.usedAt) throw new BadRequestException('This invitation has already been used');
    if (invite.expiresAt < new Date()) throw new BadRequestException('This invitation has expired');

    // Check if email already registered
    const existing = await this.usersService.findByEmail(invite.email);
    const isCloud = this.configService.get<string>('DEPLOYMENT_MODE') === 'cloud';

    let user: any;
    /** A Cloud account created just now: it still has to enter its email code. */
    let newAccountUnverified = false;
    if (existing) {
      // SECURITY: an invitation link is not proof that the holder controls the
      // invited address. Before attaching an *existing* account to the new org
      // (and handing back a session for it), the caller must prove they are
      // that account's owner — either a live session for the same address, or
      // its current password. Otherwise anyone who can create an invite (every
      // workspace admin, i.e. every signed-up user) could take over an
      // arbitrary account by inviting it and accepting the invite themselves.
      const session = await this.sessionUserFromRequest(req);
      const provenBySession = session?.id === existing.id && sameEmail(session.email, invite.email);
      if (!provenBySession) {
        // The sign-in attempt limits of the address, as on POST
        // /api/auth/login: while paused, no password is compared here either.
        const signIn = this.signInContext(req, 'accept_invite');
        await this.refuseIfPaused(req, invite.email, signIn, existing);
        if (!existing.passwordHash) {
          throw new UnauthorizedException(
            'This email already has an account that signs in with single sign-on. ' +
              'Sign in first, then open this invitation again to join the workspace.',
          );
        }
        // The same refusals as POST /api/auth/login, before the password is
        // compared: an account that may not sign in with a password cannot
        // prove itself with one here either.
        if (existing.passwordLoginDisabled) {
          throw new UnauthorizedException(
            'Password sign-in is disabled for this account. Use your organization sign-in.',
          );
        }
        if (await this.ssoEnforcement.isPasswordLoginBlocked(existing.id)) {
          throw new UnauthorizedException(
            'This workspace requires single sign-on. Use your organization sign-in, or a recovery code if you cannot reach it.',
          );
        }
        const ok =
          !!dto.password &&
          (await this.authService.comparePassword(dto.password, existing.passwordHash));
        if (!ok) {
          await this.signInLimiter?.failed(invite.email, 'wrong_password', signIn, existing);
          throw new UnauthorizedException(
            'Enter the current password for this account to accept the invitation.',
          );
        }
        await this.signInLimiter?.succeeded(invite.email, signIn, existing);
      }

      // Existing user — add to the new organization (multi-org)
      const alreadyMember = await this.organizationsService.getMembership(existing.id, invite.organizationId);
      if (alreadyMember) {
        // Includes deactivated memberships: accepting an invite must never
        // silently reactivate someone an admin or the directory removed.
        throw new ConflictException(
          alreadyMember.deactivatedAt
            ? 'Your access to this organization was deactivated. Ask an administrator to reactivate it.'
            : 'You are already a member of this organization',
        );
      }
      await this.edition.assertSeatAvailable(existing.id);
      await this.licenseGuard?.checkCanAddMember(invite.organizationId);
      await this.organizationsService.addMember(existing.id, invite.organizationId, invite.role);
      // Switch their active org to the newly joined one
      user = await this.organizationsService.switchOrg(existing.id, invite.organizationId);
    } else {
      // New user — create account and join the organization. A password that
      // meets today's rules and a name are required here (the DTO allows them
      // to be absent for the existing-account path above).
      if (!dto.password || !PASSWORD_REGEX.test(dto.password)) {
        throw new BadRequestException(PASSWORD_MESSAGE);
      }
      if (!dto.name || !dto.name.trim()) {
        throw new BadRequestException('A display name is required.');
      }
      this.assertNotDisposable(invite.email, isCloud);
      await this.passwordBreach?.assertNotBreached(dto.password);
      await this.edition.assertSeatAvailable();
      await this.licenseGuard?.checkCanAddMember(invite.organizationId);
      const passwordHash = await this.authService.hashPassword(dto.password);
      user = await this.usersService.create({
        email: invite.email,
        passwordHash,
        name: dto.name,
        role: invite.role,
        organizationId: invite.organizationId,
      });

      // Create organization membership
      await this.organizationsService.addMember(user.id, invite.organizationId, invite.role);

      // Create default MCP server for new user
      await this.mcpServersService.createDefaultForUser(user.id, invite.organizationId);

      if (isCloud) {
        // Cloud: the account starts unverified, like a password sign-up, and
        // is sent the usual code; until it is entered the account is limited
        // as any unverified one.
        await this.createAndSendVerificationCode(user.id, user.email, req, { sendInBackground: true });
      } else {
        // Self-hosted: invited users are trusted as before.
        await this.usersService.update(user.id, { emailVerified: true });
      }
      newAccountUnverified = isCloud;
    }

    // Apply the MCP roles the inviting admin chose. This sits OUTSIDE the
    // branch on purpose: it used to live in the new-user path only, so an
    // EXISTING user joining a second organization silently lost the roles the
    // admin had selected — and losing a role fails OPEN here (no role at all
    // means unrestricted), which is the wrong direction to fail.
    const invitedRoleIds =
      invite.mcpRoleIds.length > 0
        ? invite.mcpRoleIds
        : invite.mcpRoleId
          ? [invite.mcpRoleId]
          : [];
    if (invitedRoleIds.length > 0) {
      await this.rolesService.setUserRoles(
        user.id,
        invitedRoleIds,
        invite.organizationId,
      );
    }

    // Mark invitation as used
    await this.prisma.invitationToken.update({
      where: { id: invite.id },
      data: { usedAt: new Date() },
    });

    // Generate auth token
    const authToken = this.authService.generateToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      organizationId: invite.organizationId,
      mcpRoleId: user.mcpRoleId,
    });

    return {
      accessToken: authToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        organizationId: invite.organizationId,
        // Cloud: what the account really is, so the page asks a new (or
        // never verified) account for its email code.
        emailVerified: !newAccountUnverified && !(isCloud && existing && !existing.emailVerified),
      },
      ...(newAccountUnverified && { verificationRequired: true }),
    };
  }

  // ── Password Reset ──────────────────────────────────────────────────────────

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Request password reset email' })
  async forgotPassword(@Req() req: any, @Body() dto: ForgotPasswordDto) {
    // Refused on the token alone, before the address is looked at.
    await this.turnstile?.assertHuman(dto.turnstileToken, req?.ip);
    // The same answer, no sooner than the same floor, whether or not the
    // address has an account; the email is sent after the answer, so a slow
    // mail server does not give an existing account away either.
    const startedAt = Date.now();
    // At most RESET_MAILS_PER_HOUR reset emails per address an hour: over it,
    // the same answer, and no new link is made or sent.
    if (this.signInLimiter && !(await this.signInLimiter.resetMailAllowed(dto.email))) {
      this.logger.warn(`Password reset email limit reached for ${maskEmail(dto.email)}`);
      return answerNoSoonerThan(startedAt, NEUTRAL_PASSWORD_RESET);
    }
    const user = await this.usersService.findByEmail(dto.email);
    if (!user) {
      return answerNoSoonerThan(startedAt, NEUTRAL_PASSWORD_RESET);
    }

    // SSO-only account: issue no reset token. Gating login alone would leave
    // this endpoint as a way for anyone with mailbox access to set a password
    // and walk past SSO, MFA and Conditional Access. The response is identical
    // to the unknown-email case so this does not become an enumeration oracle
    // for which accounts are SSO-only.
    if (user.passwordLoginDisabled) {
      this.logger.warn(
        `Password reset refused for SSO-only account: ${maskEmail(user.email)}`,
      );
      return answerNoSoonerThan(startedAt, NEUTRAL_PASSWORD_RESET);
    }

    // Generate secure token
    const resetToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Save token
    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        token: resetToken,
        expiresAt,
      },
    });

    // Build reset URL
    const resetUrl = `${this.getFrontendUrl(req)}/reset-password?token=${resetToken}`;

    // Send email (not awaited, see above)
    this.emailService
      .sendPasswordResetEmail(user.email, resetUrl)
      .then((sent) => {
        if (!sent) {
          this.logger.warn(
            `Password reset requested for ${maskEmail(dto.email)} but email could not be sent (SMTP not configured)`,
          );
        }
      })
      .catch((err) => this.logger.warn(`Password reset email failed: ${err?.message ?? err}`));

    return answerNoSoonerThan(startedAt, NEUTRAL_PASSWORD_RESET);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Reset password using token' })
  async resetPassword(@Req() req: any, @Body() dto: ResetPasswordDto) {
    const resetRecord = await this.prisma.passwordResetToken.findUnique({
      where: { token: dto.token },
    });

    if (!resetRecord) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    if (resetRecord.usedAt) {
      throw new BadRequestException('This reset link has already been used');
    }

    if (resetRecord.expiresAt < new Date()) {
      throw new BadRequestException('This reset link has expired');
    }

    // Refused before the token is used, so the link still works for another try.
    await this.passwordBreach?.assertNotBreached(dto.newPassword);

    // Update the password AND revoke every session issued before now. A reset
    // is the classic "someone else may be in my account" moment: leaving old
    // tokens valid would let an attacker keep a live session for up to 24h
    // (longer on an MCP refresh token) after the victim locks them out.
    const newHash = await this.authService.hashPassword(dto.newPassword);
    const updated = await this.prisma.user.update({
      where: { id: resetRecord.userId },
      data: { passwordHash: newHash, sessionsValidFrom: new Date() },
    });
    // The owner proved the mailbox: the address's sign-in count starts again
    // and any pause ends.
    if (updated?.email) await this.signInLimiter?.clear(updated.email);

    // Mark token as used
    await this.prisma.passwordResetToken.update({
      where: { id: resetRecord.id },
      data: { usedAt: new Date() },
    });

    await this.securityEvents.log({
      event: SecurityEvents.SESSIONS_REVOKED,
      actorType: 'USER',
      actorUserId: resetRecord.userId,
      targetUserId: resetRecord.userId,
      metadata: { reason: 'password_reset' },
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    });

    return { message: 'Password has been reset successfully' };
  }

  // ── Recovery codes ────────────────────────────────────────────────────────

  @Get('recovery-codes')
  @UseGuards(SelfHostedOnlyGuard, AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'How many recovery codes the caller still holds' })
  async recoveryCodeStatus(@Req() req: any) {
    return this.recoveryCodes.status(req.user.sub);
  }

  @Post('recovery-codes')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SelfHostedOnlyGuard, AuthGuard('jwt'))
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Generate a fresh set of recovery codes. Returns them ONCE; any previous set stops working.',
  })
  async generateRecoveryCodes(@Req() req: any) {
    const codes = await this.recoveryCodes.generate(req.user.sub, {
      organizationId: req.user.organizationId,
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    });
    return { codes };
  }
}
