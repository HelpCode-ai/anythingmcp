import { Controller, Get, Logger, Optional } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import {
  HealthCheck,
  HealthCheckError,
  HealthCheckService,
  HealthCheckResult,
  HealthIndicatorResult,
} from '@nestjs/terminus';
import * as v8 from 'node:v8';
import {
  heapStatus,
  readProcessMemoryLimit,
  readHealthDbTimeoutMs,
  readHealthHeapPercent,
} from '../common/process-vitals';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { UsersService } from '../users/users.service';
import { DeploymentService } from '../common/deployment.service';
import { SocialProviderRegistry } from '../auth/social/social-providers';
import { anonymousSignInProviders } from '../identity-providers/sign-in-providers';
import { turnstileSiteKey } from '../auth/turnstile.service';
import { mcpAuthMode } from '../auth/mcp-auth-mode';

@ApiTags('Health')
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly health: HealthCheckService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly deployment: DeploymentService,
    @Optional() private readonly socialProviders?: SocialProviderRegistry,
  ) {}

  @Get('server-info')
  async getServerInfo() {
    const authMode = mcpAuthMode(this.configService.get<string>('MCP_AUTH_MODE'));
    const serverUrl = this.configService.get<string>('SERVER_URL') || '';
    const userCount = await this.usersService.count();
    const allowOpen = this.configService.get<string>('ALLOW_OPEN_REGISTRATION') === 'true';

    // Sign-in buttons for the login page — SELF-HOST ONLY.
    //
    // This endpoint is unauthenticated. On a self-hosted instance there is
    // effectively one organization, so listing its providers is the expected
    // behaviour. In cloud it would be a workspace ENUMERATION oracle: anyone
    // could read off every customer's provider names and entry links. There,
    // users reach sign-in through the opaque /sso/<initiateId> link their
    // admin distributes, which is exactly why that id is opaque.
    //
    // The rule lives in anonymousSignInProviders, shared with the MCP
    // authorization page, so the two pages always show the same providers.
    const ssoProviders = (await anonymousSignInProviders(this.prisma, this.deployment)).map((p) => ({
      name: p.name,
      type: p.type,
      startUrl: `/sso/${p.initiateId}`,
    }));

    // Cloud social sign-in buttons (Google, Microsoft, GitHub). Platform
    // configuration, the same for everyone, so listing it reveals nothing
    // about any workspace. Always empty on a self-hosted instance.
    const socialProviders = this.deployment.isCloud() ? (this.socialProviders?.enabled() ?? []) : [];

    return {
      ssoProviders,
      socialProviders,
      mcpAuthMode: authMode,
      serverUrl,
      mcpEndpoint: '/mcp',
      deploymentMode: this.deployment.mode,
      // Cloudflare Turnstile site key for the sign-in, sign-up and
      // forgot-password forms; null when Turnstile is off. Public by design.
      turnstileSiteKey: turnstileSiteKey(this.configService),
      hasUsers: userCount > 0,
      registrationEnabled: userCount === 0 || allowOpen,
      oauthEndpoints: authMode === 'oauth2' || authMode === 'both'
        ? {
            wellKnown: '/.well-known/oauth-authorization-server',
            authorize: '/authorize',
            token: '/token',
            register: '/register',
          }
        : null,
    };
  }

  @Get()
  @HealthCheck()
  check(): Promise<HealthCheckResult> {
    return this.health.check([
      () => this.checkDatabase(),
      () => this.checkRedis(),
      () => this.checkHeap(),
    ]);
  }

  /**
   * The process itself, not just its dependencies.
   *
   * On 2026-09-20 this endpoint returned 200 for the whole of four declines
   * into heap exhaustion: Postgres was up, Redis was up, and the Node process
   * was spending 8 seconds per GC cycle recovering nothing. Docker's
   * healthcheck saw a healthy container right up to the abort. The numbers
   * are reported even when up, so a probe from outside can see the trend
   * without SSH.
   */
  /** Read once: it does not change for the life of the container. */
  private static readonly cgroupLimit = readProcessMemoryLimit();

  private checkHeap(): HealthIndicatorResult {
    const mem = process.memoryUsage();
    const sample = {
      heapUsed: mem.heapUsed,
      heapLimit: v8.getHeapStatistics().heap_size_limit,
      // The kernel enforces the cgroup limit on RSS and never looks at the
      // V8 heap; on 21 Sep it killed the process nineteen times with the
      // heap at 60 %. So RSS is judged too.
      rss: mem.rss,
      rssLimit: HealthController.cgroupLimit,
    };
    const heap = heapStatus(sample, readHealthHeapPercent());
    const result: HealthIndicatorResult = { heap };
    if (heap.status === 'down') {
      throw new HealthCheckError(
        `heap at ${heap.percent}% of its ${heap.limitMb} MB limit` +
          (heap.rssPercent !== undefined ? `, rss at ${heap.rssPercent}% of the ${heap.rssLimitMb} MB cgroup limit` : ''),
        result,
      );
    }
    return result;
  }

  /**
   * `SELECT 1`, bounded in time.
   *
   * Without a bound the query waits for a pool connection for up to the 30 s
   * acquire timeout. When the pool is exhausted (30/30 on 2026-12-19) the
   * probe's 15 s request then times out and the endpoint tells nothing. Now
   * the check reports the database down, so /health answers 503, after
   * HEALTH_DB_TIMEOUT_MS (default 3 s). A failing query answers 503 as before
   * (Terminus counts a `down` result as an error).
   */
  private async checkDatabase(): Promise<HealthIndicatorResult> {
    const timeoutMs = readHealthDbTimeoutMs();
    let timer: NodeJS.Timeout | undefined;
    try {
      const query = this.prisma.$queryRaw`SELECT 1`;
      if (timeoutMs > 0) {
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        });
        // The query may still fail after the timeout: swallow it then.
        query.catch(() => undefined);
        if ((await Promise.race([query, timeout])) === 'timeout') {
          this.logger.warn(`Health check: database did not answer within ${timeoutMs} ms`);
          return { database: { status: 'down', message: 'timeout' } };
        }
      } else {
        await query;
      }
      return { database: { status: 'up' } };
    } catch {
      return { database: { status: 'down' } };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async checkRedis(): Promise<HealthIndicatorResult> {
    if (this.redis.isConnected) {
      return { redis: { status: 'up' } };
    }
    // Redis is optional: report up with a message so the health check does
    // not fail, but tell "not configured" apart from "configured and down".
    return {
      redis: {
        status: 'up',
        message: this.redis.isConfigured
          ? 'Configured but not reachable (caching disabled)'
          : 'Not configured (optional)',
      },
    };
  }
}
