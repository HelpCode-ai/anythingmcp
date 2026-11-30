import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { RecoveryCodesService } from './recovery-codes.service';
import { SsoEnforcementService } from './sso-enforcement.service';
import { AuthController } from './auth.controller';
import { LoginController } from './login.controller';
import { UserInfoController } from './userinfo.controller';
import { JwtStrategy } from './jwt.strategy';
import { McpAuthGuard } from './mcp-auth.guard';
import { McpAuthMiddleware } from './mcp-auth.middleware';
import { McpRateLimitGuard } from './mcp-rate-limit.guard';
import { RolesGuard } from './roles.guard';
import { PrismaOAuthStore } from './prisma-oauth.store';
import { ClientCredentialsMiddleware } from './client-credentials.middleware';
import { RefreshTokenRevocationMiddleware } from './refresh-token-revocation.middleware';
import { CrossWorkspaceRefusalStore } from './cross-workspace-refusal.store';
import { UsersModule } from '../users/users.module';
import { SettingsModule } from '../settings/settings.module';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { OrganizationsModule } from '../organizations/organizations.module';
import { LicenseModule } from '../license/license.module';
import { getRequiredSecret } from '../common/secrets.util';
import { IdentityProvidersModule } from '../identity-providers/identity-providers.module';
import * as openidClient from 'openid-client';
import { OIDC_LIB, SocialProviderRegistry } from './social/social-providers';
import { CloudAccountService } from './social/cloud-account.service';
import { SocialAuthService } from './social/social-auth.service';
import { SocialAuthController } from './social/social-auth.controller';
import { CloudOnlyGuard } from '../common/cloud-only.guard';

import { RecentSignInService } from './recent-sign-in.service';
import { EmailVerificationService } from './email-verification.service';
import { PasswordSignInLimiter } from './password-sign-in-limiter';
import { PasswordBreachService } from './password-breach.service';
import { TurnstileService } from './turnstile.service';
import { RecentSignInController } from './recent-sign-in.controller';
@Global()
@Module({
  imports: [
    UsersModule,
    SettingsModule,
    McpServersModule,
    OrganizationsModule,
    LicenseModule,
    // LoginController offers the workspace's identity providers on the MCP
    // authorization page, so it needs SsoService.
    IdentityProvidersModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        secret: getRequiredSecret(
          'JWT_SECRET',
          configService.get<string>('JWT_SECRET'),
        ),
        signOptions: { expiresIn: '24h' },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [AuthController, LoginController, UserInfoController, SocialAuthController, RecentSignInController],
  providers: [
    // Cloud social sign-in (Google, Microsoft, GitHub).
    { provide: OIDC_LIB, useValue: openidClient },
    SocialProviderRegistry,
    CloudAccountService,
    SocialAuthService,
    CloudOnlyGuard,
    AuthService,
    RecoveryCodesService,
    SsoEnforcementService,
    RecentSignInService,
    EmailVerificationService,
    // Sign-in attempt limits per address, shared by every password sign-in.
    PasswordSignInLimiter,
    // Breached-password check (Have I Been Pwned range API).
    PasswordBreachService,
    // Cloudflare Turnstile on sign-in, sign-up and forgot-password (off unless configured).
    TurnstileService,
    JwtStrategy,
    McpAuthGuard,
    McpAuthMiddleware,
    McpRateLimitGuard,
    RolesGuard,
    PrismaOAuthStore,
    ClientCredentialsMiddleware,
    RefreshTokenRevocationMiddleware,
    // Shared by the MCP endpoint (writes) and the refresh middleware (reads).
    CrossWorkspaceRefusalStore,
  ],
  exports: [
    AuthService,
    PasswordBreachService,
    RecentSignInService,
    EmailVerificationService,
    PasswordSignInLimiter,
    RecoveryCodesService,
    SsoEnforcementService,
    McpAuthGuard,
    McpAuthMiddleware,
    McpRateLimitGuard,
    RolesGuard,
    PrismaOAuthStore,
    ClientCredentialsMiddleware,
    RefreshTokenRevocationMiddleware,
    CrossWorkspaceRefusalStore,
    SocialProviderRegistry,
    JwtModule,
  ],
})
export class AuthModule {}
