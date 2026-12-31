import { PlanCapsModule } from './plan-caps/plan-caps.module';
import { Module, MiddlewareConsumer, NestModule, Logger, ClassSerializerInterceptor } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { join } from 'path';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './common/app-throttler.guard';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import * as Sentry from '@sentry/nestjs';
import { SentryModule } from '@sentry/nestjs/setup';
import { AppExceptionFilter } from './common/app-exception.filter';
import { MCP_STRATEGY } from '@rekog/mcp-nest';
import { McpAuthModule } from '@rekog/mcp-nest-auth';
import { mcpStrategy } from './mcp-server/mcp-strategy';
import { AuthModule } from './auth/auth.module';
import { ConnectorsModule } from './connectors/connectors.module';
import { McpServerModule } from './mcp-server/mcp-server.module';

import { UsersModule } from './users/users.module';
import { AuditModule } from './audit/audit.module';
import { WorkspaceRetentionModule } from './workspace-retention/workspace-retention.module';
import { HealthModule } from './health/health.module';
import { SettingsModule } from './settings/settings.module';
import { MemberVisibilityModule } from './settings/member-visibility.module';
import { RolesModule } from './roles/roles.module';
import { KgModule } from './knowledge-graph/kg.module';
import { MemoryModule } from './memory/memory.module';
import { FileUploadsModule } from './file-uploads/file-uploads.module';
import { KnowledgeFoldersModule } from './knowledge-folders/knowledge-folders.module';
import { McpServersModule } from './mcp-servers/mcp-servers.module';
import { UsageAnalyticsModule } from './usage-analytics/usage-analytics.module';
import { FileSearchModule } from './file-search/file-search.module';
import { LicenseModule } from './license/license.module';
import { PrismaModule } from './common/prisma.module';
import { RedisModule } from './common/redis.module';
import { RedisService } from './common/redis.service';
import { throttlerModuleOptions } from './common/redis-throttler.storage';
import { McpAuthMiddleware } from './auth/mcp-auth.middleware';
import { McpRateLimitMiddleware } from './auth/mcp-rate-limit.middleware';
import { ClientCredentialsMiddleware } from './auth/client-credentials.middleware';
import { TokenRequestShapeMiddleware } from './auth/token-request-shape.middleware';
import { RefreshTokenRevocationMiddleware } from './auth/refresh-token-revocation.middleware';
import { OAuthRegisterGuardMiddleware } from './auth/oauth-register-guard.middleware';
import {
  AuthorizePkceMiddleware,
  pkceExemptionsConfigured,
} from './auth/authorize-pkce.middleware';
import { ResourceIndicatorMiddleware } from './auth/resource-indicator.middleware';
import { AuthorizationIssuerMiddleware } from './auth/authorization-issuer.middleware';
import { AuthorizationAttemptMiddleware } from './auth/authorization-attempt.middleware';
import { CallbackGuardMiddleware } from './auth/callback-guard.middleware';
import { IdentityProvidersModule } from './identity-providers/identity-providers.module';
import { LocalOAuthProvider } from './auth/local-oauth.provider';
import { PrismaOAuthStore } from './auth/prisma-oauth.store';
import { PrismaService } from './common/prisma.service';
import { OAuthUrlRewriteInterceptor } from './auth/oauth-url-rewrite.interceptor';
import { EmailVerifiedGuard } from './auth/email-verified.guard';
import { AdaptersModule } from './adapters/adapters.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { PublicStatsModule } from './public-stats/public-stats.module';
import { CloudModule } from './ee/cloud/cloud.module';
import { LicensingModule } from './ee/licensing/licensing.module';
import { LearningModule } from './ee/learning/learning.module';
import { SupportModule } from './ee/support/support.module';
import { supportModuleEnabled } from './ee/support/support-config';
import { getRequiredSecret } from './common/secrets.util';
import { AppLoggerModule } from './common/logger.module';
import { SentryContextInterceptor } from './common/sentry-context.interceptor';
import { mcpAuthMode } from './auth/mcp-auth-mode';

// Determine deployment and auth mode from env
const useCloud = process.env.DEPLOYMENT_MODE === 'cloud';
const cloudImports = useCloud ? [CloudModule] : [];
// Support chat of the instances we operate (Cloud + dedicated enterprise
// instances); off unless SUPPORT_CHAT_* / LIBREDESK_* are set.
const supportImports = supportModuleEnabled() ? [SupportModule] : [];

// Determine auth mode from env
const authMode = mcpAuthMode();
const useOAuth = authMode === 'oauth2' || authMode === 'both';

// Build module imports conditionally
const conditionalImports: any[] = [];

if (useOAuth) {
  const serverUrl = process.env.SERVER_URL || 'http://localhost:4000';
  const jwtSecret = getRequiredSecret('JWT_SECRET', process.env.JWT_SECRET);

  conditionalImports.push(
    McpAuthModule.forRoot({
      provider: LocalOAuthProvider,
      clientId: 'local',
      clientSecret: 'local',
      jwtSecret,
      serverUrl,
      resource: `${serverUrl}/mcp`,
      storeConfiguration: {
        type: 'custom' as const,
        store: new PrismaOAuthStore(new PrismaService()),
      },
      authorizationServerMetadata: {
        // No `client_credentials`: every client here comes from open Dynamic
        // Client Registration, so ClientCredentialsMiddleware refuses that
        // grant for all of them (see its comment).
        grantTypesSupported: ['authorization_code', 'refresh_token'],
        // OpenID Connect, the minimum of it: lets a relying party (ChatGPT
        // Enterprise, for one) ask who the user is via /userinfo and restrict
        // a connector to the company's e-mail domain. The scope policy only
        // grants scopes listed here, so without this line a request for
        // `openid email` is silently narrowed to nothing.
        scopesSupported: ['openid', 'email'],
      },
      // The module verifies at bootstrap that cookie-parser is mounted by
      // looking for an Express layer whose handler is named `cookieParser`.
      // With Sentry on, its Express instrumentation wraps every handler as
      // `layerHandlePatched`, the check finds nothing and throws, and the
      // backend never starts: that took the cloud down on 2026-09-24. main.ts
      // always mounts cookie-parser (see the regression test in
      // main-cookie-parser.spec.ts), so the check is skipped only then.
      skipCookieParserCheck: Sentry.isInitialized(),
      // How long a pending authorization (an AI client's "Connect" click)
      // waits for the user. The default 10 minutes is too short for someone
      // without an account: from the login page they create one, verify their
      // email and come back to approve. 30 minutes covers that comfortably.
      oauthSessionExpiresIn: 30 * 60 * 1000,
      // Upstream requires PKCE itself, with no way to exempt a client. When an
      // operator lists PKCE-exempt confidential clients (Copilot Studio
      // connectors cannot send PKCE), AuthorizePkceMiddleware becomes the one
      // place that enforces it on /authorize: S256 for every other client, and
      // the exemption only for listed clients registered with a secret. Codes
      // without a challenge can then only be issued to those clients, and the
      // token endpoint still checks any challenge that was sent. With no list,
      // upstream keeps enforcing PKCE as well.
      requirePkce: !pkceExemptionsConfigured(),
    }),
  );
}

@Module({
  imports: [
    // Sentry first, so its instrumentation wraps every module below. Inert
    // when SENTRY_DSN is unset (instrument.ts never calls Sentry.init).
    SentryModule.forRoot(),

    // Configuration
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [
        join(__dirname, '..', '..', '..', '..', '.env'),
        join(__dirname, '..', '..', '..', '.env'),
        '.env',
      ],
    }),

    // Structured logging — replaces the default NestJS console logger with
    // Pino, attaches a request-scoped correlation id, and redacts auth headers.
    AppLoggerModule,

    // Database
    PrismaModule,

    // Cache
    RedisModule,

    // Public aggregate numbers (GitHub stars, downloads, ...) for emails and
    // the sign-in pages. Global: EmailService and LoginController use it.
    PublicStatsModule,

    // Rate limiting — single default bucket (100 req/min). Sensitive routes
    // (login, register, password reset) override this with @Throttle() so
    // they can have a much stricter cap without throttling general traffic.
    // Note: do NOT add additional named buckets here. With nestjs/throttler
    // v6, ALL configured buckets apply to every request, which means a
    // strict bucket would also throttle the MCP endpoints.
    // With REDIS_URL set the counters live in Redis (shared by every backend
    // process, kept across deploys); without it, in memory as before.
    ThrottlerModule.forRootAsync({
      inject: [ConfigService, RedisService],
      useFactory: (config: ConfigService, redis: RedisService) =>
        throttlerModuleOptions(config.get<string>('REDIS_URL'), redis),
    }),

    // OAuth2 module (conditionally loaded)
    ...conditionalImports,

    // Core modules
    AuthModule,
    UsersModule,
    ConnectorsModule,
    AdaptersModule,
    McpServerModule,

    OrganizationsModule,
    AuditModule,
    WorkspaceRetentionModule,
    IdentityProvidersModule,
    HealthModule,
    SettingsModule,
    MemberVisibilityModule,
    RolesModule,
    KgModule,
    MemoryModule,
    FileUploadsModule,
    KnowledgeFoldersModule,
    McpServersModule,
    FileSearchModule,
    UsageAnalyticsModule,
    LicenseModule,
    PlanCapsModule,
    LicensingModule,
    LearningModule,

    // Cloud-specific modules (conditionally loaded)
    ...cloudImports,
    ...supportImports,
  ],
  providers: [
    // Reports exceptions Nest turns into a 500 response, which otherwise never
    // reach Sentry. HttpExceptions (4xx, auth failures) are expected and are
    // not reported, and client errors of the HTTP stack (an aborted upload)
    // are logged as a warning. Must stay the first APP_FILTER.
    { provide: APP_FILTER, useClass: AppExceptionFilter },
    { provide: APP_INTERCEPTOR, useClass: SentryContextInterceptor },
    // The stock ThrottlerGuard plus a stricter cap for POST /register.
    { provide: APP_GUARD, useClass: AppThrottlerGuard },
    { provide: APP_GUARD, useClass: EmailVerifiedGuard },
    // Injected by McpServerService, which registers the tools defined in the
    // database once the app is up.
    { provide: MCP_STRATEGY, useValue: mcpStrategy },
    ...(useOAuth
      ? [{ provide: APP_INTERCEPTOR, useClass: OAuthUrlRewriteInterceptor }]
      : []),
  ],
})
export class AppModule implements NestModule {
  private readonly logger = new Logger(AppModule.name);

  constructor(private readonly configService: ConfigService) {}

  configure(consumer: MiddlewareConsumer) {
    const mode = mcpAuthMode(this.configService.get<string>('MCP_AUTH_MODE'));
    this.logger.log(`MCP Auth Mode: ${mode}`);
    if (mode === 'none') {
      this.logger.warn(
        'MCP_AUTH_MODE=none: MCP endpoints accept requests without authentication, ' +
          'and every MCP server of every workspace is reachable by its id. Use only on a trusted local network.',
      );
    }
    if (this.configService.get<string>('MCP_ALLOW_ANONYMOUS') === 'true') {
      this.logger.warn(
        'MCP_ALLOW_ANONYMOUS=true: in legacy mode without MCP_API_KEY/MCP_BEARER_TOKEN, ' +
          'MCP endpoints accept requests without authentication. Use only on a trusted local network.',
      );
    }

    // Pre-process POST /token for OAuth2 mode. The two middlewares match
    // disjoint `grant_type` values (client_credentials, which is refused, vs
    // refresh_token), so their order is immaterial; declaring them together
    // makes it explicit that both must run before the upstream
    // @rekog/mcp-nest-auth controller.
    // RefreshTokenRevocationMiddleware is what makes `sessionsValidFrom`
    // actually revoke a session: without it a refresh grant mints a fresh
    // access token whose `iat` sits above the watermark.
    // TokenRequestShapeMiddleware runs first: it refuses parameters that are
    // not plain strings, so the two above and the upstream controller all read
    // the same values.
    if (mode === 'oauth2' || mode === 'both') {
      consumer
        .apply(
          TokenRequestShapeMiddleware,
          ClientCredentialsMiddleware,
          RefreshTokenRevocationMiddleware,
        )
        .forRoutes('token');
    }

    // Reject malformed POST /register bodies before they reach the
    // upstream @rekog/mcp-nest controller (which would otherwise crash
    // with a 500 on undefined.redirect_uris). Always on — the guard is
    // a pure body-shape validator and a no-op for valid JSON requests.
    consumer.apply(OAuthRegisterGuardMiddleware).forRoutes('register');

    // Require PKCE with S256 on /authorize. Upstream only validates a code
    // challenge when one is present and defaults the method to 'plain', which
    // — with open DCR — leaves authorization codes replayable.
    if (mode === 'oauth2' || mode === 'both') {
      consumer.apply(AuthorizePkceMiddleware).forRoutes('authorize');

      // MCP 2026-07-28 alignment. Capture the client's RFC 8707 `resource`
      // (upstream ignores it) and append the RFC 9207 `iss` to authorization
      // responses — the latter MUST stay in step with
      // `authorization_response_iss_parameter_supported` in the metadata.
      consumer.apply(ResourceIndicatorMiddleware).forRoutes('authorize');
      consumer.apply(AuthorizationIssuerMiddleware).forRoutes('callback');
      // Statistics only: lets the `authorization_code_issued` event carry the
      // device and the page arm of the attempt (authorization-attempt.ts).
      consumer.apply(AuthorizationAttemptMiddleware).forRoutes('callback');
      // A browser without an open authorization gets a page instead of the
      // library's JSON 400, and the sign-in cookie ends with the code.
      consumer.apply(CallbackGuardMiddleware).forRoutes('callback');
    }

    // Apply legacy auth middleware for MCP endpoint. In 'both' it passes every
    // request on to McpCombinedAuthGuard, so OAuth works as in 'oauth2'; only
    // 'legacy' keeps its own refusal when no static credential is configured.
    if (mode === 'legacy' || mode === 'both') {
      consumer
        .apply(McpAuthMiddleware, McpRateLimitMiddleware)
        .forRoutes('mcp');
    } else if (mode === 'none') {
      // No auth — only rate limiting
      consumer.apply(McpRateLimitMiddleware).forRoutes('mcp');
    }
    // For 'oauth2' mode the bearer token is checked by McpCombinedAuthGuard on
    // McpEndpointController, which now serves the global /mcp too. mcp-nest v2
    // removed the `guards` option that used to apply McpAuthJwtGuard here, so
    // relying on it would leave the endpoint open.
  }
}
