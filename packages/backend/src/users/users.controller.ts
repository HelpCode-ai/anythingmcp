import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { BREACHED_PASSWORD_MESSAGE, PasswordBreachService } from '../auth/password-breach.service';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiSecurity, ApiResponse } from '@nestjs/swagger';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { IsString, IsOptional, IsEmail, IsEnum, IsBoolean, MinLength, MaxLength, Matches, Equals } from 'class-validator';
import { UserRole } from '../generated/prisma/client';
import { UsersService } from './users.service';
import { AuthService } from '../auth/auth.service';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { OrganizationsService } from '../organizations/organizations.service';
import { UserLifecycleService, LifecycleContext } from './user-lifecycle.service';
import { SEAT_LIMIT, seatLimitMessage } from '../ee/licensing/edition.service';
import { sameEmail } from '../common/email.util';

class RevokeSessionsDto {
  @ApiPropertyOptional({
    description:
      'Also deactivate the member\'s MCP API keys in this workspace. Off by default: API keys are not sessions and are never touched by a plain revocation.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  revokeApiKeys?: boolean;
}

class UpdateProfileDto {
  @ApiPropertyOptional({ description: 'Display name.' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ description: 'Email. Must be the current address: users cannot change their own.' })
  @IsOptional()
  @IsEmail()
  email?: string;
}

const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^a-zA-Z0-9]).{8,}$/;
const PASSWORD_MESSAGE =
  'Password must be at least 8 characters and include uppercase, lowercase, number, and special character';

class ChangePasswordDto {
  @ApiProperty({ description: 'Current password (verified before applying the change).', format: 'password' })
  @IsString()
  @MinLength(8)
  currentPassword: string;

  @ApiProperty({ description: 'New password (8+ chars, mixed case, digit, special).', format: 'password' })
  @IsString()
  @MinLength(8)
  @Matches(PASSWORD_REGEX, { message: PASSWORD_MESSAGE })
  newPassword: string;
}

class UpdateOnboardingStateDto {
  @ApiPropertyOptional({
    description:
      'Mark onboarding as completed (sets onboardingCompletedAt = now). ' +
      'Frontend calls this when the user finishes or explicitly skips the welcome wizard.',
  })
  @IsOptional()
  @IsBoolean()
  completed?: boolean;

  @ApiPropertyOptional({
    description: 'Hard unsubscribe from drip emails. Transactional mail keeps flowing.',
  })
  @IsOptional()
  @IsBoolean()
  emailMarketingOptOut?: boolean;
}

class UpdateUserRoleDto {
  @ApiProperty({ enum: UserRole, description: 'New organization role for the target user.' })
  @IsEnum(UserRole)
  role: UserRole;
}

class UpdateMemberDto {
  @ApiPropertyOptional({
    description:
      'Display name of the member. On Cloud only for a member who belongs to no other workspace; ' +
      'refused for members provisioned by SCIM.',
    maxLength: 100,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({
    description:
      'Admin-only note about the member in this workspace (role, department, company). Plain text; an empty string clears it.',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

/** How recent a sign-in must be to delete an account that has no password. */
const FRESH_SESSION_MS = 10 * 60 * 1000;

class DeleteSelfDto {
  @ApiPropertyOptional({
    description:
      'Account password (re-confirmation). Accounts without a password (social sign-in) confirm with a fresh sign-in instead.',
    format: 'password',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  password?: string;

  @ApiProperty({
    description: 'Must equal the literal string "DELETE" — protection against accidental calls.',
    example: 'DELETE',
  })
  @IsString()
  @Equals('DELETE')
  confirm: string;
}

@ApiTags('Users')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly authService: AuthService,
    private readonly organizations: OrganizationsService,
    private readonly lifecycle: UserLifecycleService,
    // Breached-password check; absent in specs that build this by hand.
    @Optional() private readonly passwordBreach?: PasswordBreachService,
  ) {}

  @Get('me')
  @ApiOperation({
    summary: 'Get current user profile',
    description:
      'The account behind the credential: with an API key, the key\'s owner. A quick way to check that a credential ' +
      'works; `amcp login` calls it to validate a key. `organizationId` is the workspace last active in the dashboard. ' +
      'The password hash is never returned.\n\n' +
      '```bash\ncurl -s "$AMCP_URL/api/users/me" -H "Authorization: Bearer $AMCP_API_KEY"\n```',
  })
  @ApiResponse({
    status: 200,
    schema: {
      type: 'object',
      example: {
        id: 'cmo8a7b6c0000abcdx1y2z3w4',
        email: 'ana@example.com',
        name: 'Ana',
        role: 'ADMIN',
        emailVerified: true,
        organizationId: 'cmo8a7b6c0001abcdk5l6m7n8',
        createdAt: '2026-03-02T08:15:00.000Z',
      },
    },
  })
  async getProfile(@Req() req: any) {
    const user = await this.usersService.findById(req.user.sub);
    if (!user) return { error: 'User not found' };
    const { passwordHash, ...profile } = user;
    return profile;
  }

  @Get('me/onboarding-state')
  @ApiOperation({
    summary: 'Get onboarding/wizard state for the current user',
    description:
      'Returns the fields used by the welcome wizard and the drip cron. ' +
      'The frontend combines this with /api/license/status and /api/connectors ' +
      'to decide whether to redirect to /welcome.',
  })
  async getOnboardingState(@Req() req: any) {
    return this.usersService.getOnboardingState(req.user.sub);
  }

  @Patch('me/onboarding-state')
  @ApiOperation({
    summary: 'Update onboarding state (skip/finish the wizard, opt out of marketing emails)',
  })
  async updateOnboardingState(
    @Req() req: any,
    @Body() dto: UpdateOnboardingStateDto,
  ) {
    return this.usersService.updateOnboardingState(req.user.sub, dto);
  }

  @Put('me')
  @ApiOperation({ summary: 'Update current user profile' })
  async updateProfile(@Req() req: any, @Body() dto: UpdateProfileDto) {
    const data: any = {};
    if (dto.name) data.name = dto.name;
    if (dto.email) {
      // The address is the account's identity, and this endpoint neither
      // re-verifies it nor asks for the password. A user who could set any
      // address would become someone else wherever that identity is trusted:
      // `{{amcp.user_email}}` forwards it to connected systems, which act with
      // that person's permissions; on Cloud a stolen session could also move
      // the account and take it over through a password reset. So nobody
      // changes it from here, on Cloud or self-hosted. Sending the current
      // address back is accepted, so a client that echoes the whole profile
      // keeps working.
      const current = await this.usersService.findById(req.user.sub);
      if (!sameEmail(dto.email, current?.email)) {
        throw new BadRequestException(
          process.env.DEPLOYMENT_MODE === 'cloud'
            ? 'Your email address cannot be changed here. Contact support@anythingmcp.com to change it.'
            : 'Your email address cannot be changed here. Ask your administrator to change it.',
        );
      }
    }

    const user = await this.usersService.update(req.user.sub, data);
    const { passwordHash, ...profile } = user;
    return profile;
  }

  @Delete('me')
  @ApiOperation({ summary: 'Delete current user account (self-delete)' })
  async deleteSelf(@Req() req: any, @Body() dto: DeleteSelfDto) {
    const user = await this.usersService.findById(req.user.sub);
    if (!user) throw new UnauthorizedException('User not found');

    if (user.passwordHash) {
      if (!dto.password) throw new UnauthorizedException('Invalid password');
      const isValid = await this.authService.comparePassword(dto.password, user.passwordHash);
      if (!isValid) throw new UnauthorizedException('Invalid password');
    } else if (await this.usersService.hasSocialIdentity(user.id)) {
      // Signed up with Google, Microsoft or GitHub: there is no password to
      // re-type, so the confirmation is a sign-in that just happened. A stolen
      // session that is more than a few minutes old cannot delete the account.
      if (!this.isFreshSession(req)) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'reauth_required',
          message: 'For your security, sign in again to confirm, then delete your account within 10 minutes.',
        });
      }
    } else {
      // An IdP-provisioned user has no password to confirm with. Refuse rather
      // than hand null to bcrypt — and rather than skip the confirmation, which
      // would make account deletion a one-click action on a stolen session.
      throw new UnauthorizedException(
        'This account has no password. Account deletion is not available for SSO-only accounts.',
      );
    }

    await this.usersService.deleteSelf(req.user.sub);
    return { message: 'Account deleted' };
  }

  /** Whether the bearer token on this request was issued in the last 10 minutes. */
  private isFreshSession(req: any): boolean {
    const header: string | undefined = req?.headers?.authorization;
    if (!header?.startsWith('Bearer ')) return false;
    try {
      const iat = (this.authService.verifyToken(header.slice(7).trim()) as any)?.iat;
      return typeof iat === 'number' && Date.now() - iat * 1000 <= FRESH_SESSION_MS;
    } catch {
      return false;
    }
  }

  @Put('me/password')
  @ApiOperation({ summary: 'Change password' })
  async changePassword(@Req() req: any, @Body() dto: ChangePasswordDto) {
    const user = await this.usersService.findById(req.user.sub);
    if (!user) return { error: 'User not found' };

    // SSO-only accounts must not be able to grow a password: that would create
    // a second way in that bypasses the IdP's MFA and Conditional Access.
    if (user.passwordLoginDisabled || !user.passwordHash) {
      return {
        error:
          'Password sign-in is disabled for this account. Manage credentials through your organization sign-in.',
      };
    }

    const isValid = await this.authService.comparePassword(
      dto.currentPassword,
      user.passwordHash,
    );
    if (!isValid) {
      return { error: 'Current password is incorrect' };
    }

    if (await this.passwordBreach?.isBreached(dto.newPassword)) {
      return { error: BREACHED_PASSWORD_MESSAGE };
    }

    // Revoke every session issued before now, exactly as the reset flow does.
    // Changing a password is a "lock everyone else out" action; leaving old
    // tokens alive would keep an attacker's session valid for up to 24h (longer
    // on an MCP refresh token) after the user thinks they have shut it down.
    const newHash = await this.authService.hashPassword(dto.newPassword);
    await this.usersService.update(req.user.sub, {
      passwordHash: newHash,
      sessionsValidFrom: new Date(),
    });
    return {
      message:
        'Password changed successfully. Other sessions have been signed out.',
    };
  }

  // ── Admin endpoints ──────────────────────────────────────────────────────

  @Get()
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({
    summary: 'List all users in organization (ADMIN only)',
    description:
      'The members of your workspace, in the order they joined, with their workspace `role` (ADMIN, EDITOR, VIEWER), ' +
      'whether they are `active` (not deactivated), every MCP role they hold (`mcpRoles`: `source` is `manual` or the ' +
      'identity provider group sync, `global` marks a grant that applies in every workspace; the member may call the ' +
      'union of their tools) and their memory access. `mcpRoleId` / `mcpRole` are deprecated: they hold one of the ' +
      'roles at most. `description` is the admin-only note set with `PATCH /api/users/{id}`. Use the `id` with ' +
      '`/api/roles/assignments/{userId}` to manage MCP roles.',
  })
  @ApiResponse({
    status: 200,
    schema: {
      type: 'array',
      items: { type: 'object' },
      example: [
        {
          id: 'cmo8a7b6c0000abcdx1y2z3w4',
          email: 'ana@example.com',
          name: 'Ana',
          role: 'ADMIN',
          organizationId: 'cmo8a7b6c0001abcdk5l6m7n8',
          mcpRoleId: null,
          mcpRole: null,
          mcpRoles: [],
          joinedAt: '2026-03-02T08:15:00.000Z',
          deactivatedAt: null,
          active: true,
          description: 'Accounting, works with client A',
        },
      ],
    },
  })
  async listUsers(@Req() req: any) {
    return this.usersService.findAll(req.user.organizationId);
  }

  @Get('invitations')
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({ summary: 'List pending/expired invitations (ADMIN only)' })
  async listInvitations(@Req() req: any) {
    return this.usersService.findAllInvitations(req.user.organizationId);
  }

  @Delete('invitations/:id')
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Revoke an invitation (ADMIN only)' })
  async deleteInvitation(@Req() req: any, @Param('id') id: string) {
    const ok = await this.usersService.deleteInvitationInOrg(id, req.user.organizationId);
    if (!ok) return { error: 'Invitation not found' };
    return { message: 'Invitation revoked' };
  }

  @Put(':id/role')
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Update user role (ADMIN only)' })
  async updateRole(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateUserRoleDto,
  ) {
    if (id === req.user.sub) {
      throw new BadRequestException('Cannot change your own role');
    }

    // Writes the MEMBERSHIP role (what authorization reads), refreshes the
    // cache, and revokes sessions on a demotion. The previous implementation
    // wrote only `users.role`, so a demoted admin kept unrestricted MCP
    // tools.
    const result = await this.organizations.updateMemberRole(
      id,
      req.user.organizationId,
      dto.role,
      this.actionContext(req),
    );
    if (!result) throw new NotFoundException('User not found');
    return {
      message: `User role updated to ${dto.role}`,
      sessionsRevoked: result.sessionsRevoked,
    };
  }

  @Patch(':id')
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({
    summary: "Change a member's name or admin-only description (ADMIN only)",
    description:
      'Send `name`, `description` or both; a field left out is not changed. The description is a note for admins ' +
      '(role, department, company) and is returned only by `GET /api/users`. The name belongs to the account: on ' +
      'Cloud it can be changed here only when the member belongs to no other workspace (otherwise 409 ' +
      '`name_shared`), and never for a member managed by SCIM (409 `name_scim_managed`).\n\n' +
      '```bash\ncurl -s -X PATCH "$AMCP_URL/api/users/$USER_ID" -H "Authorization: Bearer $AMCP_API_KEY" \\\n' +
      '  -H "Content-Type: application/json" -d \'{"name":"Ana Rossi","description":"Accounting, client A"}\'\n```',
  })
  async updateMember(@Req() req: any, @Param('id') id: string, @Body() dto: UpdateMemberDto) {
    const result = await this.organizations.updateMemberProfile(
      id,
      req.user.organizationId,
      { name: dto.name, description: dto.description },
      this.actionContext(req),
    );
    switch (result.status) {
      case 'not_a_member':
        throw new NotFoundException('User not found');
      case 'name_shared':
        throw new ConflictException({
          statusCode: 409,
          code: 'name_shared',
          message:
            'This person also belongs to other workspaces, where the same name is shown. They can change their name in Settings.',
        });
      case 'name_scim_managed':
        throw new ConflictException({
          statusCode: 409,
          code: 'name_scim_managed',
          message: 'This name comes from your identity provider. Change it there; it is updated at the next sync.',
        });
      default:
        return { id, name: result.name, description: result.description, changed: result.changed };
    }
  }

  @Post(':id/revoke-sessions')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({
    summary:
      'Force a member to sign in again (ADMIN only): every dashboard session and every AI-client connection (including ones holding a refresh token) is invalidated. MCP API keys are unaffected unless revokeApiKeys is set. Acting on yourself is allowed.',
  })
  async revokeUserSessions(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: RevokeSessionsDto,
  ) {
    const result = await this.organizations.revokeMemberSessions(
      id,
      req.user.organizationId,
      { revokeApiKeys: dto.revokeApiKeys === true },
      this.actionContext(req),
    );
    if (!result) throw new NotFoundException('User not found');
    return {
      message: 'Sessions revoked. The user must sign in again.',
      self: id === req.user.sub,
      ...result,
    };
  }

  @Post(':id/deactivate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({
    summary:
      'Deactivate a member (ADMIN only): ends their sessions, revokes their MCP keys and removes their access to this workspace. Reversible.',
  })
  async deactivateUser(@Req() req: any, @Param('id') id: string) {
    if (id === req.user.sub) {
      throw new BadRequestException('Cannot deactivate your own account');
    }
    const result = await this.lifecycle.deactivateInOrganization(
      id,
      req.user.organizationId,
      { reason: 'admin', ...this.lifecycleContext(req) },
    );
    switch (result.status) {
      case 'not_a_member':
        throw new NotFoundException('User not found');
      case 'already_inactive':
        return { message: 'User is already deactivated' };
      case 'last_admin_retained':
        // Unreachable for reason 'admin' (the service throws instead), kept
        // so the switch is exhaustive if that policy ever changes.
        return { message: 'Sessions and keys revoked; the last administrator was kept active' };
      default:
        return {
          message: 'User deactivated',
          keysDeactivated: result.keysDeactivated,
        };
    }
  }

  @Post(':id/reactivate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({
    summary:
      'Reactivate a member (ADMIN only). Restores the membership only — revoked MCP keys stay revoked.',
  })
  async reactivateUser(@Req() req: any, @Param('id') id: string) {
    const result = await this.lifecycle.reactivateInOrganization(
      id,
      req.user.organizationId,
      { reason: 'admin', ...this.lifecycleContext(req) },
    );
    if (result.status === 'not_a_member') throw new NotFoundException('User not found');
    if (result.status === 'already_active') return { message: 'User is already active' };
    if (result.status === 'seat_limit') {
      throw new ForbiddenException({ statusCode: 403, code: SEAT_LIMIT, message: seatLimitMessage(result.limit) });
    }
    return { message: 'User reactivated' };
  }

  @Delete(':id')
  @UseGuards(RolesGuard)
  @Roles('ADMIN')
  @ApiOperation({
    summary:
      'Remove a user from this workspace (ADMIN only). Deletes the account only when this was their sole workspace.',
  })
  async deleteUser(@Req() req: any, @Param('id') id: string) {
    if (id === req.user.sub) {
      throw new BadRequestException('Cannot delete your own account');
    }

    const ok = await this.usersService.deleteInOrg(id, req.user.organizationId, {
      reason: 'admin',
      ...this.lifecycleContext(req),
    });
    if (!ok) throw new NotFoundException('User not found');
    return { message: 'User removed' };
  }

  private actionContext(req: any) {
    return {
      actorUserId: req.user.sub as string,
      ip: req.ip as string | undefined,
      userAgent: req.headers?.['user-agent'] as string | undefined,
    };
  }

  private lifecycleContext(req: any): Omit<LifecycleContext, 'reason'> {
    return {
      actor: { type: 'USER', userId: req.user.sub },
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    };
  }
}
