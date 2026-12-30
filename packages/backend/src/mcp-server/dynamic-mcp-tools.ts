import { withCatalogUserAgent } from '../connectors/catalog-user-agent.util';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AxiosError } from 'axios';
import { ToolRegistry } from './tool-registry';
import { CodeExecutorService } from './code-executor.service';
import {
  isCodeMethod,
  parseCodeToolMapping,
  buildCodeBridge,
  CodeToolAccessError,
  type CodeBridgeDeps,
  type BridgeResolvedTool,
} from './code-tool.util';
import { deriveToolAnnotations } from './tool-annotations';
import { RestEngine } from '../connectors/engines/rest.engine';
import { GraphqlEngine } from '../connectors/engines/graphql.engine';
import { GrpcEngine } from '../connectors/engines/grpc.engine';
import { SoapEngine } from '../connectors/engines/soap.engine';
import { McpClientEngine } from '../connectors/engines/mcp-client.engine';
import { DatabaseEngine, assertSafeSqlIdentifierVars } from '../connectors/engines/database.engine';
import { AuditService } from '../audit/audit.service';
import { errorWithoutContent, toolKeepsNoContent, type ConnectorTarget } from '../audit/call-content-policy';
import { RedisService } from '../common/redis.service';
import { LicenseGuardService, TrialEndedException } from '../license/license-guard.service';
import {
  monthlyCodeRunCapForPlan,
  concurrentCodeRunCapForPlan,
  startOfUtcMonth,
} from '../license/code-run-quotas';
import { ProductEventService } from '../audit/product-event.service';
import { TrialBlockedCallRecorder, trialEndedToolResult } from './trial-blocked-call';
import { trialReactivationLink, trialReactivationUrl } from '../license/license-checkout';
import { DeploymentService } from '../common/deployment.service';
import { PrismaService } from '../common/prisma.service';
import {
  interpolateConnectorConfig,
  interpolateDeep,
} from '../common/env-interpolation.util';
import { assertNoUnresolvedPlaceholders } from '../common/unresolved-placeholders.util';
import { assertAbsoluteBaseUrl } from '../common/base-url-variable.util';
import {
  CALLER_CONTEXT_PREFIX,
  buildCallerContextVars,
  usesCallerContext,
} from '../common/caller-context.util';
import { applyResponseTransform, type TransformOutcome } from '../connectors/response-transform.util';
import {
  attachResponseMeta,
  type ResponseMeta,
} from '../connectors/engines/response-headers.util';
import { KgService } from '../knowledge-graph/kg.service';
import { WebhookEventsService } from '../connectors/webhook-events.service';
import type { ResponseMapping } from '../connectors/engines/engine-types';
import type { RegisteredTool } from './tool-registry';
import {
  bodyText,
  deriveErrorHint,
  hostFromAxiosConfig,
  hostFromUrl,
  isMissingScopeHint,
  isRefusedKeyHint,
  ODOO_FIELD_HINT,
} from './error-hints';
import { egressIps } from '../connectors/egress';
import { envVarsForMcpTool, resolveMcpFixedArguments } from '../connectors/mcp-connector-config.util';
import { processGauges } from '../common/process-vitals';
import { recordToolCall } from '../common/metrics';
import { annotateToolCallSpan, withToolCallSpan } from './tool-call-span';
import { applyEnvDefaults, applySchemaDefaults } from '../common/schema-defaults.util';
import { applyEnvAllowlist, applyEnvAllowlistResponse } from '../common/env-allowlist.util';
import { tabularShare } from '../common/result-shape';
import { renderStaticResponse } from '../connectors/static-response.util';
import { ODataEngine, isODataBuiltinMethod } from '../connectors/engines/odata.engine';
import { EmailEngine } from '../connectors/engines/email.engine';
import { FileSearchEngine } from '../file-search/file-search.engine';
import { UsageAnalyticsEngine, type UsageAnalyticsContext } from '../usage-analytics/usage-analytics.engine';
import { isUsageAnalyticsTool } from '../usage-analytics/usage-analytics-builtins';
import { connectorPageUrl } from '../common/url.util';
import { hashContent } from '../adapters/catalog-fingerprint';
import { getAdapter } from '../adapters/catalog';
import { ArgumentPatternError, catalogPatternViolations } from './catalog-patterns';
import { missingRequiredDefault } from './required-env-defaults';
import { odooNoDatabaseAdvice } from '../adapters/odoo-database-hint';
import { capOdooBinaries, odooModelOfCall } from '../adapters/odoo-binary-cap';
import { UserCredentialsService } from '../connectors/user-credentials.service';
import { effectiveVariables, sharedFallbackValues, userVariableNames } from '../connectors/user-credential.util';
import {
  unreferencedUserVariables,
  userVariableEligibilityProblem,
  userVariablePlacementProblem,
} from '../connectors/user-variable-switch.util';
import { ToolRateLimitService } from './tool-rate-limit.service';
import { WorkspaceCallLimiter } from './workspace-call-limits';
import { connectorErrorWhen, connectorLargeIntegers } from '../connectors/error-when.util';
import {
  isBinaryBody,
  readBinaryConfig,
  renderBinaryBody,
  withoutBinaryData,
  type BinaryContent,
} from '../connectors/binary-response.util';
import { isOneNotePageResult, oneNotePageSummary } from '../connectors/onenote-page-renderer';

/**
 * The content of a tool result: one text item, then the images taken out of
 * the response by `responseMapping.images`, or the file a binary response
 * carried (binary-response.util.ts). None for every other tool. The text
 * comes first so whatever reads `content[0].text` keeps working.
 */
export type ToolResultContent = [
  { type: 'text'; text: string },
  ...(
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } }
  )[],
];
/** Invocation context shared by the code-tool and inline-code paths. */
interface CodeExecContext {
  userId?: string;
  userEmail?: string;
  organizationId?: string;
  authMethod?: string;
  apiKeyName?: string;
  supportKeyId?: string;
  mcpServerId?: string;
  mcpServerName?: string;
  connectorIds?: string[];
  intent?: string;
  learnable?: boolean;
  allowedToolIds?: string[] | null;
  inCodeRun?: boolean;
  codeRunContent?: CodeRunContent;
}

/**
 * Shared by every call of one code run. Set once the run touches a tool whose
 * calls are recorded without content: what the program read there may be in
 * the arguments of its next call, to any connector, in its result and in its
 * error, so from then on none of them is stored.
 */
interface CodeRunContent {
  notStored: boolean;
}

import { ResponseBodyError } from '../connectors/engines/response-error.util';
import { connectorSecretValues } from '../connectors/connector-secrets.util';
import { withLargeResultLease } from '../common/large-result-gate';
import { redactSecretsDeep } from '../common/secret-literals.util';
import { withTokenRenewal } from '../connectors/engines/bearer-token-renewal.service';
import {
  ResponseTooLargeError,
  fitsResponseLimit,
  toolMaxResponseBytes,
} from '../common/response-size-limit';
import { ConnectorAuthStatusService } from '../connectors/engines/connector-auth-status.service';
import { deriveResultHint } from './result-hints';
import {
  isOdooModelName,
  odooFieldAdvice,
  odooFieldsFromFieldsGet,
  parseOdooInvalidField,
  type OdooField,
} from '../adapters/odoo-field-suggestions';
import {
  CREDENTIAL_REFUSED_CODE,
  CredentialRefusalTracker,
  REFUSALS_BEFORE_MARK,
  STATIC_CREDENTIAL_AUTH_TYPES,
  UNDECLARED_CREDENTIAL_AUTH_TYPES,
  credentialRefusedMessage,
  marksAt,
} from '../connectors/engines/credential-refusal-tracker';

/**
 * ToolExecutor — executes dynamically registered MCP tools.
 *
 * Each tool is mapped to a connector engine (REST, GraphQL, SOAP, etc.)
 * and executed with caching, audit logging, and env interpolation.
 */
/**
 * Above this many characters of compact JSON a tool result is rendered without
 * indentation (renderResult). About 1 MB: far more than any answer a person
 * reads, small enough that the event loop never pretty-prints megabytes.
 */
export const COMPACT_RENDER_CHARS = 1_000_000;

/** How long a model's field list is reused for the Odoo "did you mean" hint. */
const ODOO_FIELDS_TTL_MS = 10 * 60 * 1000;
/** The field list must not hold up the error it explains. */
const ODOO_FIELDS_TIMEOUT_MS = 8_000;
/** Field lists kept at most; beyond that the cache starts over (memory bound). */
const ODOO_FIELDS_CACHE_MAX = 500;

/** Redis: refusals in a row of a connector's stored credential (credential-refusal-tracker.ts). */
const REFUSAL_COUNT_KEY = 'cred_refused:';
/** Refusals further apart than this are not "in a row". */
const REFUSAL_COUNT_TTL_S = 14 * 24 * 60 * 60;
/** Redis: an email about a connector's refused credential was sent. */
const REFUSAL_EMAIL_KEY = 'cred_refused_mail:';
const REFUSAL_EMAIL_PAUSE_S = 7 * 24 * 60 * 60;

/** Who is calling executeTool, and through which endpoint. */
export interface ExecuteToolContext {
  userId?: string;
  userEmail?: string;
  organizationId?: string;
  authMethod?: string;
  apiKeyName?: string;
  /** Set when the caller used an operator's support key (support-keys.ts). */
  supportKeyId?: string;
  mcpServerId?: string;
  mcpServerName?: string;
  connectorIds?: string[];
  intent?: string;
  /** The caller contributes to skill learning (stamped on the log row). */
  learnable?: boolean;
  /**
   * The caller's allowed tool ids in this org (null = unrestricted), as the
   * controllers already resolve via RolesService. A code tool in `invoker`
   * mode re-checks this before every inner call; when it is undefined for an
   * identified user the code tool fails closed (denies inner calls) rather
   * than guess. Plain tool calls ignore it (their role is gated upstream).
   */
  allowedToolIds?: string[] | null;
  /** Set on calls made from inside a code run, so a code tool cannot be
   *  reached from within another (no recursion). */
  inCodeRun?: boolean;
  /** The code run this call belongs to (CodeRunContent). */
  codeRunContent?: CodeRunContent;
  /** The OAuth client the caller's access token was issued to, if any. */
  oauthClientId?: string;
}

/** What executeTool returns. */
export interface ExecuteToolResult {
  content: ToolResultContent;
  isError?: boolean;
  /**
   * The result as an object, before it was serialized into `content[0].text`.
   * Lets the MCP endpoint build structuredContent without re-parsing the text
   * — which silently produced `{}` for any tool with a followUp hint.
   */
  structured?: unknown;
}

@Injectable()
export class DynamicMcpTools {
  private readonly logger = new Logger(DynamicMcpTools.name);
  /** Odoo field lists by connector (or user sign-in) and model, for odooModelFields. */
  private readonly odooFieldLists = new Map<string, { at: number; fields: OdooField[] }>();
  /** Repeated 401s on read tools, recorded as the connector's credential status. */
  private readonly credentialRefusals = new CredentialRefusalTracker();

  constructor(
    private readonly toolRegistry: ToolRegistry,
    private readonly auditService: AuditService,
    private readonly redisService: RedisService,
    private readonly licenseGuard: LicenseGuardService,
    private readonly deployment: DeploymentService,
    private readonly prisma: PrismaService,
    private readonly restEngine: RestEngine,
    private readonly graphqlEngine: GraphqlEngine,
    private readonly soapEngine: SoapEngine,
    private readonly mcpClientEngine: McpClientEngine,
    private readonly databaseEngine: DatabaseEngine,
    private readonly kgService: KgService,
    private readonly webhookEvents: WebhookEventsService,
    @Optional() private readonly odataEngine?: ODataEngine,
    @Optional() private readonly userCredentials?: UserCredentialsService,
    @Optional() private readonly emailEngine?: EmailEngine,
    @Optional() private readonly codeExecutor?: CodeExecutorService,
    @Optional() productEvents?: ProductEventService,
    @Optional() private readonly fileSearchEngine?: FileSearchEngine,
    // Required by Nest (no @Optional); older manually built test fixtures may omit it.
    @Inject(ToolRateLimitService) private readonly toolRateLimits?: ToolRateLimitService,
    @Optional() private readonly authStatus?: ConnectorAuthStatusService,
    @Optional() private readonly workspaceLimits?: WorkspaceCallLimiter,
    private readonly grpcEngine?: GrpcEngine,
    @Optional() private readonly usageAnalytics?: UsageAnalyticsEngine,
  ) {
    this.blockedCalls = new TrialBlockedCallRecorder(prisma, productEvents);
  }

  /** Records tool calls refused because the Cloud trial ended (throttled). */
  private readonly blockedCalls: TrialBlockedCallRecorder;

  /** One Usage Analytics tool (#2249). The engine checks the caller. */
  private async runUsageAnalytics(method: unknown, params: Record<string, unknown>, ctx: UsageAnalyticsContext): Promise<unknown> {
    if (!this.usageAnalytics) throw new Error('Usage Analytics is not available on this server.');
    return this.usageAnalytics.execute(method, params, ctx);
  }

  /**
   * The dashboard's test run of a Usage Analytics tool. Logged like a call from
   * a client, without its content: the log has to show who read a report.
   */
  async testUsageAnalytics(
    endpointMapping: unknown,
    params: Record<string, unknown>,
    ctx: UsageAnalyticsContext & { userEmail?: string; apiKeyName?: string },
  ): Promise<{ ok: boolean; durationMs: number; result?: unknown; error?: string }> {
    const { userEmail, apiKeyName, ...usage } = ctx;
    const start = Date.now();
    let result: unknown;
    let failure: Error | undefined;
    try {
      result = await this.runUsageAnalytics((endpointMapping as { method?: unknown } | null)?.method, params, usage);
    } catch (e) {
      failure = e as Error;
    }
    const durationMs = Date.now() - start;
    await this.auditService.logInvocation({
      toolId: usage.toolId,
      userId: usage.userId,
      userEmail,
      organizationId: usage.organizationId,
      connectorId: usage.connectorId,
      input: {},
      status: failure ? 'ERROR' : 'SUCCESS',
      durationMs,
      error: failure ? this.storedError(true, {}, failure) : undefined,
      contentNotStored: true,
      clientInfo: JSON.stringify({ authMethod: 'dashboard-test', apiKeyName, userEmail }),
    });
    return failure ? { ok: false, durationMs, error: failure.message } : { ok: true, durationMs, result };
  }

  /**
   * Decide whether this tool call should be routed through the
   * proxy / web-unblocker, and return the proxy URL when it should.
   *
   * Rules:
   *  - No CONNECTOR_PROXY_URL env  → never proxy (request goes direct,
   *    even if the tool opted in — graceful degradation).
   *  - Tool must opt in (mcp_tools.use_proxy = true).
   *  - Cloud only: the workspace must be under its hourly proxy cap.
   *    The license/trial gate is already enforced at the top of
   *    executeTool (checkLicenseActive throws), so reaching here in
   *    cloud means the workspace is licensed/trialing.
   *  - Over the cap → throw (choice B: explicit error to the caller).
   *
   * Self-hosted installs get no rate limit and no license gate.
   */
  private async resolveProxy(
    tool: RegisteredTool,
    organizationId?: string,
  ): Promise<string | null> {
    const proxyUrl = process.env.CONNECTOR_PROXY_URL;
    if (!proxyUrl) return null; // env absent → direct request
    if (tool.useProxy !== true) return null; // tool didn't opt in

    if (this.deployment.isCloud() && organizationId) {
      const limit = await this.getProxyLimit(organizationId);
      const key = `proxy_rl:${organizationId}`;
      const count = await this.redisService.incr(key);
      if (count === 1) {
        await this.redisService.expire(key, 3600);
      }
      if (count > limit) {
        const ttl = await this.redisService.ttl(key);
        const mins = ttl > 0 ? Math.ceil(ttl / 60) : 60;
        throw new Error(
          `Proxy quota exceeded: this workspace is limited to ${limit} ` +
            `proxy/unblocker tool calls per hour. Try again in ~${mins} minute(s), ` +
            `or run this tool without the proxy.`,
        );
      }
    }

    return proxyUrl;
  }

  /**
   * Effective hourly proxy cap for a workspace:
   * organizations.proxy_rate_limit (DB, admin-only) ?? PROXY_RATE_LIMIT_DEFAULT
   * env ?? 100. There is intentionally no API to change the per-workspace
   * value — only a service admin via the database.
   */
  /**
   * One line per tool call, with the two numbers the 20 Sep incident lacked.
   *
   * The afternoon the backend exhausted its heap, the run that died had 24
   * tool calls that took over 20 seconds — several near two minutes — while
   * the run that stayed healthy had none. The audit log records duration but
   * lives in Postgres; the log is what an operator reads at 2 a.m. Response
   * size is here because a 118-second call that returns 40 MB and one that
   * returns 4 KB are different problems.
   *
   * WARN above 20 s or 1 MB so the outliers are greppable without a threshold
   * in someone's head.
   *
   * A successful call also says what its result would weigh in another form:
   * `resultChars` is the text as sent, `compactChars` the same text without
   * indentation, `tabularShare` how much of it is tables (result-shape.ts).
   * Sizes and a ratio only, so the choice of a result format can rest on the
   * real traffic without anyone reading a result.
   */
  private logToolCall(
    tool: RegisteredTool,
    context: { organizationId?: string; mcpServerId?: string; authMethod?: string; supportKeyId?: string } | undefined,
    durationMs: number,
    status: 'SUCCESS' | 'ERROR',
    renderedText?: string,
    upstreamStatus?: number,
    shape?: { compactChars: number; tabularShare?: number },
  ): void {
    const resultBytes = renderedText ? Buffer.byteLength(renderedText) : 0;
    // The OpenTelemetry span of this call (tool-call-span.ts): ids and the
    // outcome only, never a value, a body, a URL or a header.
    annotateToolCallSpan({
      connectorId: tool.connectorId,
      connectorType: tool.connectorType,
      status,
      upstreamStatus,
    });
    recordToolCall({
      connectorType: tool.connectorType,
      status: status === 'SUCCESS' ? 'success' : 'error',
      durationMs,
      upstreamStatus,
      connectorId: tool.connectorId,
      tool: tool.name,
    });
    const line = {
      msg: 'tool_call',
      toolName: tool.name,
      connectorId: tool.connectorId,
      connectorType: tool.connectorType,
      organizationId: context?.organizationId,
      mcpServerId: context?.mcpServerId,
      authMethod: context?.authMethod,
      // The internal trace of an operator's support call (no workspace log row).
      ...(context?.supportKeyId ? { supportKeyId: context.supportKeyId } : {}),
      durationMs,
      resultBytes,
      ...(shape && renderedText !== undefined
        ? {
            resultChars: renderedText.length,
            compactChars: shape.compactChars,
            ...(shape.tabularShare === undefined ? {} : { tabularShare: shape.tabularShare }),
          }
        : {}),
      status,
      upstreamStatus,
    };
    if (durationMs > 20_000 || resultBytes > 1_048_576) {
      this.logger.warn({ ...line, slow: durationMs > 20_000, large: resultBytes > 1_048_576 });
    } else {
      this.logger.log(line);
    }
  }

  /**
   * Values of the connector's secret variables (by name, by the slot the
   * adapter uses them in, or by their shape), as `connector-secrets.util`
   * decides which ones the dashboard withholds. Short values are skipped:
   * replacing a 3-character string everywhere in a response would mangle it.
   */
  private connectorSecretValues(tool: RegisteredTool): string[] {
    if (!tool.connectorConfig) return [];
    return connectorSecretValues({
      envVars: tool.connectorConfig.envVars,
      config: tool.connectorConfig.config,
      headers: tool.connectorConfig.headers,
    });
  }

  private async getProxyLimit(organizationId: string): Promise<number> {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { proxyRateLimit: true },
    });
    if (org?.proxyRateLimit != null && org.proxyRateLimit >= 0) {
      return org.proxyRateLimit;
    }
    const envDefault = parseInt(process.env.PROXY_RATE_LIMIT_DEFAULT || '', 10);
    return Number.isFinite(envDefault) && envDefault >= 0 ? envDefault : 100;
  }

  /** In on-demand mode, wait until the tools of a call's scope are here. */
  private async ensureToolsOf(context?: { organizationId?: string; connectorIds?: string[] }): Promise<void> {
    if (!this.toolRegistry?.onDemand) return;
    if (context?.connectorIds) await this.toolRegistry.ensureConnectors(context.connectorIds);
    else await this.toolRegistry.ensureOrganization(context?.organizationId);
  }

  /**
   * The tool a call resolves to, in the one scope the caller is entitled to
   * (see executeTool): its server's connectors, else its organization, else
   * (single-tenant self-hosted, no principal) any tool of that name.
   */
  private resolveTool(
    toolName: string,
    context?: { organizationId?: string; connectorIds?: string[] },
  ): RegisteredTool | undefined {
    if (context?.connectorIds) return this.toolRegistry.getTool(toolName, context.connectorIds);
    if (context?.organizationId) return this.toolRegistry.getToolForOrg(toolName, context.organizationId);
    return this.toolRegistry.getTool(toolName);
  }

  /**
   * Cloud: what an ended trial tells the user before any tool call (the
   * anythingmcp_list_connectors notice), with the same reactivation link a
   * blocked call gives; null when the licence is active, on self-hosted, or
   * when the licence cannot be read (the tools then answer for themselves).
   */
  /** Cloud: names of the connectors a plan change paused, or null (see LicenseGuardService). */
  async pausedByPlanConnectorNames(organizationId: string | undefined): Promise<string[] | null> {
    if (!this.deployment.isCloud() || !organizationId) return null;
    return this.licenseGuard.pausedByPlanConnectorNames(organizationId).catch(() => null);
  }

  async trialEndedNotice(
    organizationId: string | undefined,
    userId?: string,
  ): Promise<{ message: string; reactivateUrl: string } | null> {
    if (!organizationId) return null;
    try {
      await this.licenseGuard.checkLicenseActive(organizationId);
      return null;
    } catch (err) {
      if (!(err instanceof TrialEndedException)) return null;
      const link = trialReactivationLink(organizationId, userId);
      const result = trialEndedToolResult(err.trialEndedAt, link.url);
      return { message: result.error, reactivateUrl: result.reactivateUrl };
    }
  }

  /**
   * Execute a tool by name with the given parameters.
   * Handles caching, audit logging, env interpolation, and engine dispatch.
   *
   * Every call first passes the per-workspace limits (workspace-call-limits.ts):
   * counted in `dry-run`; in `on` a call over the concurrency limit waits for
   * a free slot and a call over the per-minute or per-hour limit is refused.
   *
   * Each call runs in a `tools/call {tool}` OpenTelemetry span when OTLP is
   * configured (tool-call-span.ts, #990); otherwise the span is a no-op.
   */
  async executeTool(
    toolName: string,
    params: Record<string, unknown>,
    context?: ExecuteToolContext,
  ): Promise<ExecuteToolResult> {
    return withToolCallSpan(
      { toolName, organizationId: context?.organizationId, mcpServerId: context?.mcpServerId },
      () => this.executeToolAdmitted(toolName, params, context),
    );
  }

  private async executeToolAdmitted(
    toolName: string,
    params: Record<string, unknown>,
    context?: ExecuteToolContext,
  ): Promise<ExecuteToolResult> {
    await this.ensureToolsOf(context);
    // A call made from inside a code run never waits for a slot: the code run
    // that made it holds one, so the workspace could end up waiting on itself.
    const admission = this.workspaceLimits
      ? await this.workspaceLimits.admit(context?.organizationId, undefined, {
          wait: !context?.inCodeRun,
        })
      : null;
    if (admission && !admission.allowed && admission.refusal) {
      const result: { content: ToolResultContent; isError: true } = {
        content: [{ type: 'text', text: JSON.stringify(admission.refusal) }],
        isError: true,
      };
      const tool = this.resolveTool(toolName, context);
      if (tool) await this.logRateLimited(tool, params, context, admission.refusal.error, result);
      return result;
    }
    this.workspaceLimits?.noteRepeat(context?.organizationId, toolName, params);
    try {
      // Several large API responses at once are processed one after the other.
      return await withLargeResultLease(
        () => this.executeToolUnlimited(toolName, params, context),
        context?.organizationId,
      );
    } finally {
      admission?.release();
    }
  }

  private async executeToolUnlimited(
    toolName: string,
    params: Record<string, unknown>,
    context?: ExecuteToolContext,
  ): Promise<ExecuteToolResult> {
    // Check license before executing tool (cloud mode only)
    try {
      await this.licenseGuard.checkLicenseActive(context?.organizationId);
    } catch (err: any) {
      // Cloud trial over: say when it ended, that nothing was deleted, and
      // hand the AI the reactivation link to show. The blocked call is
      // recorded in the background; it never delays or breaks this answer.
      if (err instanceof TrialEndedException) {
        // Half of the workspaces get the no-login reactivation page, half the
        // pricing page (the reactivation-link test, license-checkout.ts).
        const link = context?.organizationId
          ? trialReactivationLink(context.organizationId, context.userId)
          : { url: trialReactivationUrl(), variant: undefined };
        const blocked = this.resolveTool(toolName, context);
        if (blocked && context?.organizationId) {
          const slug = (blocked.connectorConfig?.config as { adapterSlug?: unknown } | undefined)?.adapterSlug;
          void this.blockedCalls.record({
            organizationId: context.organizationId,
            userId: context.userId,
            toolName: blocked.name,
            adapterSlug: typeof slug === 'string' && slug ? slug : undefined,
            oauthClientId: context.oauthClientId,
            variant: link.variant,
          });
        }
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(trialEndedToolResult(err.trialEndedAt, link.url)) }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              error: err.message || 'This workspace\'s license is not active. Ask a workspace administrator to renew it.',
            }),
          },
        ],
        isError: true,
      };
    }

    // Resolve the tool in the ONE scope this caller is entitled to, and never
    // widen when that scope has no match.
    //
    // This used to try `getTool(toolName, context?.connectorIds)` first and
    // fall back to the organization only `if (!tool)`. On the global /mcp
    // endpoint `connectorIds` is undefined, and `getTool` with no connector
    // filter returns `candidates[0]` — whichever connector registered that
    // name FIRST, in ANY organization. The fallback then never ran, because a
    // tool had already been found. So a caller whose own workspace had a tool
    // of the same name executed somebody else's connector, with that tenant's
    // stored credentials and base URL. 610 tool names are shared across more
    // than one organization on the cloud instance today; one is shared by 76.
    //
    // The scopes are mutually exclusive, in decreasing specificity:
    //   - connectorIds — invoked through /mcp/:serverId, or by an API key
    //     pinned to a server. Only that server's connectors, never wider.
    //   - organizationId — any JWT on the global /mcp. Only the caller's org.
    //   - neither — an instance-level static credential on a single-tenant
    //     self-hosted box, where "any tool" is the correct answer.
    const tool = this.resolveTool(toolName, context);
    if (!tool) {
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              error: `Tool '${toolName}' not found.`,
            }),
          },
        ],
        isError: true,
      };
    }

    // Whether this call is recorded without its content (call-content-policy.ts).
    const contentNotStored = this.contentNotStored(tool, params, context);

    // Apply to every invocation, including cache hits, code tools themselves
    // and nested bridge calls. The limiter re-reads the caller's role policy;
    // a definer-mode bridge's broader allowedToolIds must not bypass it.
    if (this.toolRateLimits) {
      try {
        const refused = await this.toolRateLimits.check(tool, context);
        if (refused) {
          const result: { content: ToolResultContent; isError: true } = { content: [{ type: 'text', text: JSON.stringify(refused) }], isError: true };
          await this.logRateLimited(tool, params, context, refused.error, result);
          return result;
        }
      } catch {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: `Could not check rate limits for tool '${toolName}'. Please retry.` }) }],
          isError: true,
        };
      }
    }

    // Code tools run a stored program in the out-of-process runner instead of
    // calling one upstream endpoint. Handled before the cache and the engine
    // dispatch: a run is never cached, and its authority is enforced by the
    // bridge, not the engine. A code tool is refused from inside another code
    // run so there is no recursion to bound.
    if (isCodeMethod(tool.endpointMapping)) {
      if (context?.inCodeRun) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: `'${toolName}' is a code tool and cannot be called from within a code run.` }) }],
          isError: true,
        };
      }
      return this.executeCodeTool(tool, params, context);
    }

    // Check response cache. The cache holds the *raw* upstream response, so
    // editing a tool's response mapping takes effect immediately instead of
    // after up to cacheTtl seconds.
    const responseMapping = tool.responseMapping as ResponseMapping | undefined;
    // A connector with per-user credentials answers each user with what that
    // user's account may see: one user's cached answer is never another's,
    // and a call without a user is not answered from the cache at all.
    const perUser = tool.connectorConfig.credentialScope === 'USER';
    const cacheScope = perUser && context?.userId ? `user:${context.userId}` : undefined;
    // A response that is not stored is not cached either.
    const cacheTtl = contentNotStored || (perUser && !cacheScope) ? undefined : responseMapping?.cacheTtl;
    if (cacheTtl && cacheTtl > 0) {
      const cacheKey = this.buildCacheKey(tool, params, cacheScope);
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        try {
          const raw = JSON.parse(cached);
          this.logger.debug(`Cache hit for tool ${toolName}`);
          // The cache holds the raw body, so a list tool is cut to the
          // connector's allowlist on every read (envAllowlistResponse): a
          // changed list applies at once, not after cacheTtl.
          const allowed = (body: unknown) =>
            applyEnvAllowlistResponse(tool.endpointMapping, body, tool.connectorConfig.envVars, (message) =>
              this.logger.warn(`${toolName}: ${message}`),
            );
          // Entries written with response meta are wrapped; older ones are
          // the bare body. Both must keep rendering.
          if (raw && typeof raw === 'object' && raw.__amcpEnvelope === 1) {
            return this.renderResult(
              allowed(raw.body),
              responseMapping,
              toolName,
              raw.meta,
              tool.endpointMapping?.queryParams,
            ).result;
          }
          return this.renderResult(allowed(raw), responseMapping, toolName).result;
        } catch {
          // Unreadable entry — fall through and re-execute.
          this.logger.warn(`Discarding unparsable cache entry for tool ${toolName}`);
        }
      }
    }

    const startTime = Date.now();
    let usedProxy = false;
    // The connector's credentials, as filled into the URL, headers and auth.
    // An error message or an echoing API can quote them back (a URL with the
    // bot token in its path); they never reach the client or the log.
    const secretValues = this.connectorSecretValues(tool);
    // The catalog adapter the connector was installed from: adapter-specific
    // advice (result-hints.ts, error-hints.ts) is keyed on it.
    const rawAdapterSlug = (tool.connectorConfig?.config as { adapterSlug?: unknown } | undefined)?.adapterSlug;
    const adapterSlug = typeof rawAdapterSlug === 'string' && rawAdapterSlug ? rawAdapterSlug : undefined;
    // Set once the request is built: reads a model's fields with this very
    // connector and caller, for the "did you mean" of an unknown Odoo field.
    let lookupOdooFields: ((model: string) => Promise<OdooField[] | undefined>) | undefined;

    try {
      // A connector whose users enter their own values of some variables
      // (config.userVariables): the caller's values replace the connector's
      // for this call, here, before anything is resolved from them. Throws,
      // with nothing sent, when the caller has not entered them. Every other
      // connector resolves from its own variables, as before.
      const userVariables = perUser ? userVariableNames(tool.connectorConfig.config) : [];
      let ownVariables: { userVars: Record<string, string>; credentialKey: string } | undefined;
      if (userVariables.length > 0) {
        if (!this.userCredentials) {
          throw new Error('Per-user sign-in is not available on this server. No request was sent to the API.');
        }
        // The connector must still use each of them as `{{NAME}}`. A field
        // overwritten with a value since the switch would send that one
        // value for every user, so such a call is not sent at all.
        const unused = unreferencedUserVariables(
          userVariables,
          tool.connectorConfig,
          this.toolRegistry.getToolsForConnectors?.([tool.connectorId]).map((t) => t.endpointMapping) ?? [
            tool.endpointMapping,
          ],
        );
        if (unused.length > 0) {
          throw new Error(
            `The connector "${(tool.connectorName ?? tool.name).slice(0, 80)}" asks every user for their own ` +
              `${unused.join(', ')}, but no longer uses ${unused.length === 1 ? 'it' : 'them'}. No request was ` +
              'sent to the API. A workspace administrator has to put the variable back where the credential ' +
              'goes, or switch the connector back to a shared sign-in.',
          );
        }
        // Nor may one of them have moved to where it would choose the server
        // (the address, a setting, the start of this tool's path).
        const misplaced =
          userVariableEligibilityProblem({
            type: tool.connectorType,
            authType: String(tool.connectorConfig.authType),
            authConfig: tool.connectorConfig.authConfig,
            config: tool.connectorConfig.config,
          }) ?? userVariablePlacementProblem(userVariables, tool.connectorConfig, [tool.endpointMapping]);
        if (misplaced) {
          throw new Error(
            `${misplaced} No request was sent to the API. A workspace administrator has to change the connector, ` +
              'or switch it back to a shared sign-in.',
          );
        }
        ownVariables = await this.userCredentials.variablesForCall({
          connectorId: tool.connectorId,
          connectorName: tool.connectorName ?? tool.name,
          organizationId: tool.organizationId,
          userId: context?.userId,
          userVariables,
          sharedFallback: sharedFallbackValues(tool.connectorConfig.config, tool.connectorConfig.envVars, userVariables),
        });
        // The user's own values are masked like the connector's secrets,
        // whatever the variable is called: each one is that user's credential.
        secretValues.push(...Object.values(ownVariables.userVars).filter((value) => value.length >= 6));
      }
      const envVars = ownVariables
        ? effectiveVariables(tool.connectorConfig.envVars, userVariables, ownVariables.userVars)
        : tool.connectorConfig.envVars || {};

      // Reserved {{amcp.*}} caller-context vars are merged AFTER the
      // workspace's own env vars, so a connector variable can never shadow
      // (i.e. spoof) the authenticated identity.
      const interpolationVars = {
        ...envVars,
        ...buildCallerContextVars(context),
      };

      // A DATABASE connector that declares table-name variables
      // (config.sqlIdentifierVars) has them checked before they become SQL
      // text below. Without the field this does nothing.
      if (tool.connectorType === 'DATABASE') {
        assertSafeSqlIdentifierVars(
          tool.connectorConfig.config?.sqlIdentifierVars,
          tool.endpointMapping?.path,
          interpolationVars,
        );
      }

      // Interpolate {{VAR}} patterns in config and endpoint mapping
      const {
        config: interpolatedConfig,
        endpointMapping: interpolatedMapping,
      } = interpolateConnectorConfig(
        {
          baseUrl: tool.connectorConfig.baseUrl,
          headers: tool.connectorConfig.headers,
        },
        tool.endpointMapping,
        interpolationVars,
        { reservedPrefix: CALLER_CONTEXT_PREFIX },
      );

      // A catalog tool's argument that does not match the pattern the tool
      // declares for it is refused here, with the rule in words, instead of
      // going to the vendor for a refusal of its own (catalog-patterns.ts).
      const patternViolations = catalogPatternViolations(
        (tool.connectorConfig.config as { adapterSlug?: string } | undefined)?.adapterSlug,
        tool.name,
        tool.parameters,
        params,
      );
      if (patternViolations.length > 0) throw new ArgumentPatternError(patternViolations);

      // Decide proxy routing (env present + tool opted in + cloud rate-limit).
      // Throws on over-quota (choice B). Returns null → direct request.
      const proxyUrl = await this.resolveProxy(tool, context?.organizationId);
      usedProxy = proxyUrl != null;

      // authConfig carries {{VAR}} placeholders too, and until now nothing
      // resolved them at call time: they were substituted once, at import, from
      // whatever the install form was given. A workspace that installed the
      // connector first and filled its credentials afterwards therefore kept
      // sending the placeholder text forever. Interpolating here makes the two
      // paths agree.
      let connectorAuthConfig: Record<string, unknown> | undefined = tool.connectorConfig.authConfig
        ? interpolateDeep(
            JSON.parse(tool.connectorConfig.authConfig),
            interpolationVars,
            { reservedPrefix: CALLER_CONTEXT_PREFIX },
          )
        : undefined;
      // Per-user credentials: the caller's own sign-in, keyed on its own in
      // the engines (token cache, refresh lock, refused memo). Throws, with
      // nothing sent, when there is no caller, licence or sign-in.
      let credentialKey: string | undefined = ownVariables?.credentialKey;
      if (perUser && !ownVariables) {
        if (!this.userCredentials) {
          throw new Error('Per-user sign-in is not available on this server. No request was sent to the API.');
        }
        const resolved = await this.userCredentials.resolveForCall({
          connectorId: tool.connectorId,
          connectorName: tool.connectorName ?? tool.name,
          organizationId: tool.organizationId,
          userId: context?.userId,
          connectorAuthConfig,
        });
        connectorAuthConfig = resolved.authConfig;
        credentialKey = resolved.credentialKey;
        // The user's tokens are masked like the connector's own secrets.
        for (const field of ['accessToken', 'refreshToken'] as const) {
          const value = resolved.authConfig[field];
          if (typeof value === 'string' && value) secretValues.push(value);
        }
      }
      const authConfig = withTokenRenewal(
        tool.connectorConfig.authType,
        connectorAuthConfig,
        tool.connectorConfig.config,
        envVars,
      );

      const mcpFixedArguments =
        tool.connectorType === 'MCP'
          ? resolveMcpFixedArguments(tool.connectorConfig.config, envVars)
          : undefined;

      const engineConfig = {
        baseUrl: interpolatedConfig.baseUrl,
        authType: tool.connectorConfig.authType,
        authConfig,
        headers: withCatalogUserAgent(interpolatedConfig.headers, tool.connectorConfig.config),
        specUrl: (tool.connectorConfig as any).specUrl,
        // The engines key the OAuth2 token cache, the refresh lock and the
        // saving of a renewed token on the connector id. Without it every
        // call parsed a fresh authConfig, so nothing was cached, a renewed
        // token was never saved, and the next renewal sent the refresh token
        // the provider had already rotated: Cloudinary (5-minute tokens)
        // answered invalid_grant a few minutes after each authorization.
        // Credentials that depend on the caller ({{amcp.*}}) differ per call,
        // so they stay unkeyed.
        connectorId: credentialKey ??
          (usesCallerContext(tool.connectorConfig.authConfig) ? undefined : tool.connectorId),
        errorWhen: connectorErrorWhen(tool.connectorConfig.config),
        largeIntegers: connectorLargeIntegers(tool.connectorConfig.config),
        // Masked in the engines' log lines (a bot token in the URL path).
        logSecrets: secretValues,
        // The connector's own workspace: an uploaded file (amcp-file:) only
        // resolves for tools of the workspace that uploaded it.
        organizationId: tool.organizationId,
        ...(proxyUrl ? { proxyUrl } : {}),
        // Arguments an MCP bridge sends with every call (mcpFixedArguments).
        ...(mcpFixedArguments ? { fixedArguments: mcpFixedArguments } : {}),
      };

      // An OAuth connector nobody has authorized carries a placeholder where
      // the refresh token goes. Say what to do about it, rather than naming
      // a variable the user is not supposed to fill in by hand.
      if (tool.setupStatus === 'needs_authorization') {
        const page = connectorPageUrl(tool.connectorId);
        throw new Error(
          'OAuth2: this connector has not been authorized yet. No request was sent to the API. ' +
            `Open the connector in AnythingMCP${page ? ` (${page})` : ''} and click Authorize with Provider.`,
        );
      }

      // Nothing left to substitute it with: fail here, with the variable names,
      // rather than let the vendor answer something that reads like our bug.
      assertNoUnresolvedPlaceholders(
        {
          baseUrl: engineConfig.baseUrl,
          path: interpolatedMapping.path,
          queryParams: interpolatedMapping.queryParams,
          headers: engineConfig.headers,
          authConfig,
          body: {
            template: interpolatedMapping.bodyTemplate,
            mapping: interpolatedMapping.bodyMapping,
            headers: interpolatedMapping.headers,
          },
        },
        `the connector behind ${tool.name}`,
        connectorPageUrl(tool.connectorId),
      );
      if (mcpFixedArguments) {
        assertNoUnresolvedPlaceholders(
          { body: mcpFixedArguments },
          `the connector behind ${tool.name}`,
          connectorPageUrl(tool.connectorId),
        );
      }
      // A base URL without https:// (a variable typed as `shop.example.com`
      // on an older install) would otherwise fail in the SSRF guard as
      // "invalid URL", naming neither the variable nor the fix.
      assertAbsoluteBaseUrl(
        {
          baseUrl: engineConfig.baseUrl,
          connectorType: tool.connectorType,
          template: tool.connectorConfig.baseUrl,
          envVars,
        },
        `the connector behind ${tool.name}`,
      );

      // Inject env vars as parameter defaults (env var values fill in params
      // that match by name, so they don't need to be provided by the caller)
      // A remote MCP or gRPC server gets the variables as tool arguments, so only
      // those its schema names: every variable, credentials included, used
      // to be sent with every bridged tool call.
      const paramsWithEnv = this.injectEnvVars(
        params,
        tool.connectorType === 'MCP' || tool.connectorType === 'GRPC'
          ? envVarsForMcpTool(envVars, tool.parameters)
          : envVars,
      );

      // Apply JSON Schema defaults for missing params
      // A parameter left out takes the variable the tool names for it
      // (endpointMapping.envDefaults), before the schema's own defaults.
      // A parameter limited to the values a connector variable lists
      // (endpointMapping.envAllowlist) is filled or refused here, before any
      // request is sent.
      const mergedParams = this.applyDefaults(
        tool.parameters,
        applyEnvAllowlist(
          tool.endpointMapping,
          applyEnvDefaults(tool.endpointMapping, paramsWithEnv, envVars),
          envVars,
        ),
      );
      // A required argument that the call left out and the connector variable
      // meant to fill is empty (a Telegram send with no chat and no default
      // chat) is refused here instead of going out empty.
      const missingDefault = missingRequiredDefault(adapterSlug, tool.endpointMapping, mergedParams);
      if (missingDefault) throw missingDefault;

      if (adapterSlug === 'odoo' || adapterSlug === 'odoo-jsonrpc') {
        lookupOdooFields = (model) =>
          this.odooModelFields(tool, model, engineConfig, interpolationVars, credentialKey);
      }

      processGauges.inc('toolCallsInFlight');
      let engineOut: Awaited<ReturnType<DynamicMcpTools['executeWithEngine']>>;
      try {
        engineOut = await this.executeWithEngine(
          tool.connectorType,
          engineConfig,
          interpolatedMapping,
          mergedParams,
          {
            responseMapping,
            connectorConfig: tool.connectorConfig.config,
            // OData settings may carry {{VAR}} (an adapter's SAP client).
            odataSettings: interpolateDeep(
              (tool.connectorConfig.config as { odata?: unknown } | undefined)?.odata,
              envVars,
            ),
            // Email settings too: a catalog install keeps {{EMAIL_IMAP_HOST}}.
            emailSettings: interpolateDeep(
              (tool.connectorConfig.config as { email?: unknown } | undefined)?.email,
              envVars,
            ),
            connectorId: tool.connectorId,
            organizationId: tool.organizationId,
            // File Search reads its index per workspace and connector; the
            // caller decides the folder scope (Enterprise folder rules).
            fileSearch: {
              organizationId: tool.organizationId,
              connectorId: tool.connectorId,
              connectorName: tool.connectorName,
              userId: context?.userId,
            },
            // Decided by the connector, never by the method alone: a bridged
            // MCP server may have a tool of the same name.
            usageAnalytics: isUsageAnalyticsTool(tool)
              ? {
                  organizationId: tool.organizationId,
                  connectorId: tool.connectorId,
                  toolId: tool.id,
                  toolName: tool.name,
                  userId: context?.userId,
                }
              : undefined,
          },
        );
      } finally {
        processGauges.dec('toolCallsInFlight');
      }
      const { body: upstreamResult, meta } = engineOut;
      if (
        tool.connectorType === 'MCP' &&
        typeof upstreamResult === 'object' &&
        upstreamResult !== null &&
        'isError' in upstreamResult &&
        upstreamResult.isError === true &&
        'content' in upstreamResult &&
        Array.isArray(upstreamResult.content)
      ) {
        const safeText = redactSecretsDeep(
          upstreamResult.content
            .filter((item) => item?.type === 'text' && typeof item.text === 'string')
            .map((item) => item.text)
            .join('\n'),
          secretValues,
        );
        // The remote server refused the call inside a 200 (Atlassian: "The
        // session token is missing the scope claim…" for an API token created
        // without scopes). Same advice as for a thrown error, after its words.
        const mcpRawSlug = (tool.connectorConfig?.config as { adapterSlug?: unknown } | undefined)?.adapterSlug;
        const mcpSlug = typeof mcpRawSlug === 'string' && mcpRawSlug ? mcpRawSlug : undefined;
        const mcpHint = deriveErrorHint({
          host: hostFromUrl(tool.connectorConfig?.baseUrl),
          message: safeText,
          adapterSlug: mcpSlug,
          connectorPage: connectorPageUrl(tool.connectorId),
          cloud: this.deployment.isCloud(),
          egressIps: egressIps(),
          usedProxy,
        });
        const errorResult: { content: ToolResultContent; isError: true } = {
          content: [
            {
              type: 'text',
              text: mcpHint ? `${safeText}\n\n---\nHINT (from AnythingMCP): ${mcpHint}` : safeText,
            },
          ],
          isError: true,
        };
        const durationMs = Date.now() - startTime;
        await this.auditService.logInvocation({
          toolId: tool.id,
          userId: context?.userId,
          userEmail: context?.userEmail,
          supportKeyId: context?.supportKeyId,
          mcpServerId: context?.mcpServerId,
          organizationId: context?.organizationId,
          connectorId: tool.connectorId,
          usedProxy,
          intent: context?.intent,
          learnable: context?.learnable ?? false,
          input: params,
          output: errorResult,
          status: 'ERROR',
          durationMs,
          error: this.storedError(contentNotStored, {
            error: 'MCP tool returned isError: true',
            responseBody: safeText,
          }),
          contentNotStored,
          clientInfo: context ? JSON.stringify({
            authMethod: context.authMethod,
            apiKeyName: context.apiKeyName,
            userEmail: context.userEmail,
            mcpServerName: context.mcpServerName,
          }) : undefined,
        });
        this.logToolCall(tool, context, durationMs, 'ERROR');
        return errorResult;
      }
      // An API that echoes the request (a URL with the bot token in it) must
      // not hand the connector's own credentials to the client, the cache or
      // the log. Only those values are replaced, and the response is copied
      // only when it mentions one. An all-digit value (a PIN, a numeric key)
      // is left alone here: it would also match inside the response's own
      // ids and amounts and corrupt them. Errors still redact it.
      //
      // An Odoo tool's file content over 2 MB (an attachment's base64, a
      // large picture) becomes a note with a link that opens it in Odoo. It
      // is replaced in place in the parsed body, measured by string length,
      // before the redaction searches it and before the client, the cache or
      // the call log serialise it. Other adapters' results are passed on as
      // they are (odoo-binary-cap.ts).
      const result = redactSecretsDeep(
        capOdooBinaries(upstreamResult, adapterSlug, {
          odooUrl: typeof envVars.ODOO_URL === 'string' ? envVars.ODOO_URL : engineConfig.baseUrl,
          model: odooModelOfCall(mergedParams, tool.endpointMapping?.path),
        }),
        secretValues.filter((value) => !/^\d+$/.test(value)),
        { patterns: false },
      );

      // A list tool (gsc_list_sites, …) returns only the entries the
      // connector's allowlist names (endpointMapping.envAllowlistResponse),
      // before any response mapping. The call log records this filtered body,
      // what the client got: the list is a limit, so the log does not show
      // what it removed. The cache keeps the raw body and is cut on every
      // read, so a changed list applies at once.
      const visible = applyEnvAllowlistResponse(tool.endpointMapping, result, envVars, (message) =>
        this.logger.warn(`${toolName}: ${message}`),
      );

      const durationMs = Date.now() - startTime;

      // Rendered before the log row, so a result over the size limit is
      // logged as the error the client gets.
      const { result: rendered, tooLarge, sizes } = this.renderResult(
        visible,
        responseMapping,
        toolName,
        meta,
        tool.endpointMapping?.queryParams,
        // A success that needs explaining (an empty Telegram read).
        deriveResultHint({ adapterSlug, toolName: tool.name, args: params, result: visible }),
      );

      await this.auditService.logInvocation({
        toolId: tool.id,
        userId: context?.userId,
        userEmail: context?.userEmail,
        supportKeyId: context?.supportKeyId,
        mcpServerId: context?.mcpServerId,
        organizationId: context?.organizationId,
        connectorId: tool.connectorId,
        usedProxy,
        intent: context?.intent,
        learnable: context?.learnable ?? false,
        input: params,
        // A file's bytes stay out of the call log: only what it was. An
        // oversized result is not stored either: like an upstream body over
        // the limit, the row keeps the error, and the excerpt would cost one
        // more serialization of the whole payload.
        output: tooLarge
          ? undefined
          : (withoutBinaryData(visible) as Record<string, unknown>),
        status: tooLarge ? 'ERROR' : 'SUCCESS',
        durationMs,
        error: tooLarge ? this.storedError(contentNotStored, { error: tooLarge.message }, tooLarge) : undefined,
        contentNotStored,
        clientInfo: context ? JSON.stringify({
          authMethod: context.authMethod,
          apiKeyName: context.apiKeyName,
          userEmail: context.userEmail,
          mcpServerName: context.mcpServerName,
        }) : undefined,
      });

      if (tooLarge) {
        // Nothing to learn from or cache: every read would fail the same way.
        this.logToolCall(tool, context, durationMs, 'ERROR');
        return rendered;
      }

      // The credential works: a status recorded for repeated 401s is over.
      this.noteCredentialAccepted(tool);

      // Grow the knowledge graph from this real call (debounced, fire-and-forget).
      void this.kgService.scheduleObservationalIngest(context?.organizationId);

      // Cache the raw response if cacheTtl is set (shaping happens on read).
      if (cacheTtl && cacheTtl > 0) {
        const cacheKey = this.buildCacheKey(tool, params, cacheScope);
        // The audit log above got the bare body; the cache needs the headers
        // too, or a cached page would come back without its next cursor.
        const serialized = JSON.stringify(
          meta ? { __amcpEnvelope: 1, body: result, meta } : result,
        );
        if (serialized !== undefined) {
          await this.redisService.set(cacheKey, serialized, cacheTtl);
          this.logger.debug(
            `Cached response for tool ${toolName} (TTL: ${cacheTtl}s)`,
          );
        }
      }

      this.logToolCall(
        tool,
        context,
        durationMs,
        'SUCCESS',
        textOf(rendered.content),
        undefined,
        sizes && {
          compactChars: sizes.compactChars,
          tabularShare: tabularShare(rendered.structured, sizes.dataChars),
        },
      );
      return rendered;
    } catch (error: any) {
      const durationMs = Date.now() - startTime;
      const errorDetail = redactSecretsDeep(this.extractErrorDetail(error), secretValues);
      this.logToolCall(
        tool,
        context,
        durationMs,
        'ERROR',
        undefined,
        typeof errorDetail.status === 'number' ? errorDetail.status : undefined,
      );

      // One actionable line for the client, on top of the vendor's own body.
      // Keyed on the upstream host so hand-built tools get the same help as
      // catalog ones; see error-hints.ts for why this exists.
      // The engines attach their own hint when they know more than the
      // response says (a refresh token refused 7 days after a Google
      // authorization, a Meta session that was logged out).
      const engineHint = typeof error?.hint === 'string' && error.hint ? error.hint : undefined;
      // A catalog connector also gets its adapter's own advice (verifyHints)
      // for a refused credential, and the link to its page where the user
      // fixes it: a connector saved without a passing setup check otherwise
      // repeats the vendor's bare "API key not valid" on every call.
      const message = typeof error?.message === 'string' ? error.message : undefined;
      let hint = engineHint ?? deriveErrorHint({
        host:
          hostFromAxiosConfig(error?.config) ??
          hostFromUrl(tool.connectorConfig?.baseUrl),
        status: typeof errorDetail.status === 'number' ? errorDetail.status : undefined,
        message,
        body: errorDetail.responseBody,
        adapterSlug,
        verifyHints: adapterSlug ? getAdapter(adapterSlug)?.verifyHints : undefined,
        connectorPage: connectorPageUrl(tool.connectorId),
        cloud: this.deployment.isCloud(),
        egressIps: egressIps(),
        usedProxy,
        args: params,
      });
      // Odoo JSON-2 "No database is selected": ask Odoo which databases this
      // address serves and name them, as the setup check does. One small
      // unauthenticated request, made only for this answer.
      if (hint && adapterSlug === 'odoo' && /No database is selected/i.test(`${message ?? ''} ${String(errorDetail.responseBody ?? '')}`)) {
        const envVars = (tool.connectorConfig?.envVars ?? {}) as Record<string, unknown>;
        const advice = await odooNoDatabaseAdvice(
          tool.connectorConfig?.baseUrl ?? undefined,
          typeof envVars.ODOO_DB === 'string' ? envVars.ODOO_DB : undefined,
        ).catch(() => undefined);
        if (advice) hint = `${advice} ${hint}`;
      }
      // Odoo "Invalid field": name the fields of that model that are close
      // to the one asked for, instead of sending the assistant to list them
      // all first. One extra read of the model's field list, cached; the
      // general hint stays when it fails or says nothing.
      if (hint === ODOO_FIELD_HINT && lookupOdooFields) {
        const refused = parseOdooInvalidField(`${message ?? ''}\n${bodyText(errorDetail.responseBody)}`);
        const model = refused?.model ?? params.model;
        if (refused && isOdooModelName(model)) {
          const fields = await lookupOdooFields(model).catch(() => undefined);
          const advice = fields ? odooFieldAdvice(refused.field, model, fields) : undefined;
          if (advice) hint = advice;
        }
      }
      if (hint) errorDetail.hint = hint;

      // A stored key refused again and again: the dashboard and
      // setup_get_status show it, and the owner of a connector that used to
      // work is emailed (credential-refusal-tracker.ts).
      this.noteCredentialRefused(
        tool,
        typeof errorDetail.status === 'number' ? errorDetail.status : undefined,
        hint,
        adapterSlug,
      );

      await this.auditService.logInvocation({
        toolId: tool.id,
        userId: context?.userId,
        userEmail: context?.userEmail,
        supportKeyId: context?.supportKeyId,
        mcpServerId: context?.mcpServerId,
        organizationId: context?.organizationId,
        connectorId: tool.connectorId,
        usedProxy,
        intent: context?.intent,
        learnable: context?.learnable ?? false,
        input: params,
        status: 'ERROR',
        durationMs,
        error: this.storedError(contentNotStored, errorDetail, error),
        contentNotStored,
        clientInfo: context ? JSON.stringify({
          authMethod: context.authMethod,
          apiKeyName: context.apiKeyName,
          userEmail: context.userEmail,
          mcpServerName: context.mcpServerName,
        }) : undefined,
      });

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(errorDetail, null, 2),
          },
        ],
        isError: true,
      };
    }
  }

  /**
   * Whether a refused call on this tool says something about the connector's
   * own stored credential: a read tool, a key stored on the connector (not a
   * user's own sign-in, not one built from the caller, not an OAuth2 or
   * login flow, which record their refusals themselves). A connector without
   * a declared auth type keeps its key in the URL or the body (a Telegram bot
   * token, an Odoo JSON-RPC key): it counts only for an answer the error
   * hints know as a refused key (`knownKeyRefusal`).
   */
  private tracksStoredCredential(tool: RegisteredTool, knownKeyRefusal = false): boolean {
    const cfg = tool.connectorConfig;
    if (!this.authStatus || !cfg || cfg.credentialScope === 'USER') return false;
    const authType = String(cfg.authType);
    if (!STATIC_CREDENTIAL_AUTH_TYPES.has(authType)) {
      if (!(knownKeyRefusal && UNDECLARED_CREDENTIAL_AUTH_TYPES.has(authType))) return false;
    }
    if (usesCallerContext(cfg.authConfig)) return false;
    return (
      deriveToolAnnotations({
        name: tool.name,
        connectorType: tool.connectorType,
        endpointMapping: tool.endpointMapping as { method?: string; path?: string },
        connectorConfig: { baseUrl: cfg.baseUrl, config: cfg.config ?? null },
        annotations: tool.annotations,
      }).readOnlyHint === true
    );
  }

  /**
   * A failed call. When it is a refused credential on a read tool, it is
   * counted; at the threshold the connector's credential status is recorded,
   * and the owner is emailed when the connector worked before.
   */
  private noteCredentialRefused(
    tool: RegisteredTool,
    status: number | undefined,
    hint: string | undefined,
    adapterSlug: string | undefined,
  ): void {
    const knownKeyRefusal = isRefusedKeyHint(hint);
    if (status !== 401 && !knownKeyRefusal) return;
    // The credential works but lacks a scope: a new key would not help.
    if (isMissingScopeHint(hint)) return;
    if (!this.tracksStoredCredential(tool, knownKeyRefusal)) return;
    const seenHere = this.credentialRefusals.refused(tool.connectorId);
    const authStatus = this.authStatus!;
    void (async () => {
      const count = Math.max(seenHere, await this.sharedRefusalCount(tool.connectorId));
      if (count < REFUSALS_BEFORE_MARK) return;
      // Never over a status another service recorded (a revoked sign-in, a logged-out session).
      const current = await authStatus.get(tool.connectorId);
      if (current && current.code !== CREDENTIAL_REFUSED_CODE) return;
      // Already recorded: only its count is brought up to date now and then.
      // Not recorded although past the threshold: an edit cleared it without
      // fixing the key, so the very next refusal says so again.
      if (current && !marksAt(count)) return;
      // What the owner reads: the adapter's own advice from its setup check
      // when it has one, else the hint of this call.
      const own = adapterSlug ? getAdapter(adapterSlug)?.verifyHints : undefined;
      const ownAdvice = (status !== undefined ? own?.[String(status)] : undefined) ?? own?.auth_failed;
      const advice = (typeof ownAdvice === 'string' ? ownAdvice : ownAdvice?.hint) ?? hint;
      await authStatus.mark(
        tool.connectorId,
        {
          status: 'needs_reauth',
          code: CREDENTIAL_REFUSED_CODE,
          message: credentialRefusedMessage(count, advice, status === 401 ? status : undefined),
        },
        { notify: current ? false : await this.emailsRefusedCredential(tool.connectorId) },
      );
    })().catch((err) =>
      this.logger.warn(`Could not record refused credentials for connector ${tool.connectorId}: ${err?.message ?? err}`),
    );
  }

  /**
   * The refusals in a row counted across restarts and processes (Redis), this
   * one included. 0 without Redis: the caller then uses its own count.
   */
  private async sharedRefusalCount(connectorId: string): Promise<number> {
    try {
      const key = `${REFUSAL_COUNT_KEY}${connectorId}`;
      const count = await this.redisService.incr(key);
      if (!Number.isFinite(count) || count <= 0) return 0;
      if (count === 1) await this.redisService.expire(key, REFUSAL_COUNT_TTL_S);
      return count;
    } catch {
      return 0;
    }
  }

  /**
   * Whether the owner gets the email for this incident. Only for a connector
   * that has worked: its owner is not looking at it. One that never worked is
   * still being set up, and the chat and the dashboard already say why. At
   * most one email per connector in REFUSAL_EMAIL_PAUSE_S, for a key that
   * works on and off.
   */
  private async emailsRefusedCredential(connectorId: string): Promise<boolean> {
    try {
      const worked = await this.prisma.toolInvocation.findFirst({
        where: { connectorId, status: 'SUCCESS' },
        select: { id: true },
      });
      if (!worked) return false;
      const key = `${REFUSAL_EMAIL_KEY}${connectorId}`;
      if (await this.redisService.get(key)) return false;
      await this.redisService.set(key, '1', REFUSAL_EMAIL_PAUSE_S);
      return true;
    } catch {
      return false;
    }
  }

  /** A call that worked: clear a status recorded for repeated refusals (once per connector and process otherwise). */
  private noteCredentialAccepted(tool: RegisteredTool): void {
    if (!this.authStatus || !tool.connectorConfig || tool.connectorConfig.credentialScope === 'USER') return;
    const authType = String(tool.connectorConfig.authType);
    if (!STATIC_CREDENTIAL_AUTH_TYPES.has(authType) && !UNDECLARED_CREDENTIAL_AUTH_TYPES.has(authType)) return;
    if (!this.credentialRefusals.succeeded(tool.connectorId)) return;
    void this.redisService.del(`${REFUSAL_COUNT_KEY}${tool.connectorId}`).catch(() => undefined);
    void this.authStatus.clear(tool.connectorId, { onlyCodes: [CREDENTIAL_REFUSED_CODE] });
  }

  /**
   * The fields of an Odoo model, read with the connector's own
   * `odoo_fields_get` tool and the credentials of the failed call (so a
   * user's own sign-in sees what that user may see). Asked only after Odoo
   * refused a field name, kept for ten minutes, and never logged as a call
   * of the customer. `undefined` when the connector has no such tool, the
   * read fails or takes too long: the caller then keeps its general hint.
   */
  private async odooModelFields(
    tool: RegisteredTool,
    model: string,
    engineConfig: Record<string, unknown>,
    interpolationVars: Record<string, string>,
    credentialKey: string | undefined,
  ): Promise<OdooField[] | undefined> {
    const key = `${credentialKey ?? tool.connectorId}:${model}`;
    const known = this.odooFieldLists.get(key);
    if (known && Date.now() - known.at < ODOO_FIELDS_TTL_MS) return known.fields;

    const fieldsTool = this.toolRegistry
      .getToolsForConnectors?.([tool.connectorId])
      .find((t) => t.name === 'odoo_fields_get');
    if (!fieldsTool) return undefined;

    const { endpointMapping } = interpolateConnectorConfig(
      { baseUrl: tool.connectorConfig.baseUrl, headers: tool.connectorConfig.headers },
      fieldsTool.endpointMapping,
      interpolationVars,
      { reservedPrefix: CALLER_CONTEXT_PREFIX },
    );
    const call = this.executeWithEngine(
      fieldsTool.connectorType,
      engineConfig,
      endpointMapping,
      this.applyDefaults(fieldsTool.parameters, { model, attributes: ['string', 'type'] }),
      {
        connectorConfig: tool.connectorConfig.config,
        connectorId: tool.connectorId,
        organizationId: tool.organizationId,
      },
    );
    // Abandoned after the timeout: its late failure is nobody's error.
    call.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooSlow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Odoo field list timed out')), ODOO_FIELDS_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      const { body } = await Promise.race([call, tooSlow]);
      const fields = odooFieldsFromFieldsGet(body);
      if (fields.length === 0) return undefined;
      if (this.odooFieldLists.size >= ODOO_FIELDS_CACHE_MAX) this.odooFieldLists.clear();
      this.odooFieldLists.set(key, { at: Date.now(), fields });
      return fields;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Turn a raw engine result into the MCP tool result.
   *
   * Two opt-in per-tool behaviours live here, in this order:
   *
   *  1. `responseMapping.transform` — response shaping. Upstream endpoints
   *     routinely return far more than the tool needs (a Datto RMM device
   *     carries up to 300 UDF fields when the tool wants five), and every extra
   *     byte is billed to the agent's context and exposed to a third-party
   *     model. A tool without a transform takes the identity path and its
   *     output is byte-identical to before this existed.
   *
   *  2. `responseMapping.followUp` — a workflow hint appended to the result so
   *     the calling agent sees, mid-workflow, what it should do next. Drives
   *     multi-step tool chains far more reliably than a pre-call description.
   *
   * A broken mapping must never break a working tool, so a transform error
   * falls back to the raw response and only warns — unless the operator set
   * `fallbackToRaw: false`, which is an explicit "I'd rather see the error".
   *
   * The text is held to `TOOL_MAX_RESPONSE_BYTES`, the limit the engines
   * already apply to the upstream body, for every connector type. A text over
   * it is written again as compact JSON; if that is still over, the result is
   * the `TOOL_RESPONSE_TOO_LARGE` error instead (`tooLarge` is set), so no
   * text, structuredContent, image or file of that call reaches the client.
   */
  private renderResult(
    raw: unknown,
    responseMapping: ResponseMapping | undefined,
    toolName: string,
    meta?: ResponseMeta,
    queryParams?: Record<string, unknown>,
    /** Advice for this very answer (result-hints.ts), after the tool's own followUp. */
    resultHint?: string,
  ): {
    result: {
      content: ToolResultContent;
      isError?: boolean;
      structured?: unknown;
    };
    tooLarge?: ResponseTooLargeError;
    /** Length of the result as compact JSON, without and with the hint. Set on success. */
    sizes?: { dataChars: number; compactChars: number };
  } {
    // A file (image, PDF, …): described in the text and attached after it.
    // A response mapping has nothing to shape in raw bytes, so it is skipped.
    let binaryContent: BinaryContent[] = [];
    const page = isOneNotePageResult(raw);
    const binary = isBinaryBody(raw) || page;
    if (isOneNotePageResult(raw)) {
      binaryContent = raw.tiles.map((tile) => ({ type: 'image' as const, data: tile.data, mimeType: 'image/png' }));
      raw = oneNotePageSummary(raw);
    }
    if (isBinaryBody(raw)) {
      const rendered = renderBinaryBody(raw, readBinaryConfig(responseMapping), toolName);
      raw = rendered.value;
      binaryContent = rendered.content;
    }
    const outcome: TransformOutcome = binary
      ? { value: raw, applied: false }
      : applyResponseTransform(raw, responseMapping);

    if (outcome.error) {
      if (outcome.fatal) {
        return {
          result: {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  { error: `Response mapping failed: ${outcome.error}` },
                  null,
                  2,
                ),
              },
            ],
            isError: true,
          },
        };
      }
      this.logger.warn(
        `Response mapping for tool ${toolName} failed (${outcome.error}) — returning the raw response.`,
      );
    }

    // Response headers the tool opted into ride along with the (shaped)
    // body, after the transform so a `select` cannot drop them by accident.
    const value = meta
      ? attachResponseMeta(outcome.value, meta, queryParams)
      : outcome.value;

    const guidance = [responseMapping?.followUp, resultHint].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    const hint = guidance.length
      ? `\n\n---\nWORKFLOW HINT (guidance for the assistant, not part of the API response): ${guidance.join(' ')}`
      : '';
    // A large result is rendered compactly from the start: indenting a
    // multi-megabyte object (a page of 100 full WooCommerce orders) more than
    // doubles its text and costs a second full serialization on the event
    // loop, for a reader (the model) that does not need the whitespace.
    // Small results keep the readable indented form.
    // Only an object or an array has indentation; anything else serializes to
    // the same text either way, so it is serialized once.
    const isObject = value !== null && typeof value === 'object';
    const compact = JSON.stringify(value) ?? 'null';
    let resultText =
      (isObject && compact.length <= COMPACT_RENDER_CHARS
        ? (JSON.stringify(value, null, 2) ?? 'null')
        : compact) + hint;

    const limitBytes = toolMaxResponseBytes();
    if (!fitsResponseLimit(resultText, limitBytes)) {
      // Indentation can make up much of a large text. Only an object or an
      // array has any: anything else would serialize to the same text again.
      const prettyChars = resultText.length;
      if (isObject) {
        resultText = compact + hint;
      }
      if (!fitsResponseLimit(resultText, limitBytes)) {
        const tooLarge = new ResponseTooLargeError(limitBytes, { source: 'result' });
        this.logger.warn({
          msg: 'tool_result_too_large',
          toolName,
          limitBytes,
          // Characters, a lower bound of the bytes: measuring them would walk
          // the whole text once more just for this line.
          renderedChars: prettyChars,
          compactChars: resultText.length,
        });
        return {
          result: {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({ error: tooLarge.message, code: tooLarge.code }, null, 2),
              },
            ],
            isError: true,
          },
          tooLarge,
        };
      }
    }

    // `responseMapping.images`: the pictures follow the text, which keeps a
    // placeholder for each. Text stays first, so whatever reads content[0]
    // (the call log, older clients) still finds the JSON there.
    const images = (outcome.images ?? []).map((img) => ({
      type: 'image' as const,
      data: img.data,
      mimeType: img.mimeType,
    }));

    return {
      result: {
        content: [{ type: 'text' as const, text: resultText }, ...images, ...binaryContent],
        structured: value,
      },
      sizes: { dataChars: compact.length, compactChars: compact.length + hint.length },
    };
  }

  private buildCacheKey(
    tool: RegisteredTool,
    params: Record<string, unknown>,
    scope?: string,
  ): string {
    // Keys sorted at every depth: a nested filter is part of the request.
    const paramsHash = hashContent(params);
    // A rendered page is not the raw HTML response. Enabling rendering or
    // changing its byte budgets must not reuse a body cached in another mode.
    const mapping = tool.responseMapping as ResponseMapping | undefined;
    const renderer = mapping?.render ? `render:${hashContent({
      version: 1, render: mapping.render, binary: readBinaryConfig(mapping), limit: toolMaxResponseBytes(),
    })}:` : '';
    // v3: keyed by the tool's id, not its name. Two connectors (in one org or
    // in two) can expose a tool with the same name, and one connector's
    // answer must never be served for the other. v2 keys simply expire.
    return `tool_cache:v3:${tool.id}:${scope ? `${scope}:` : ''}${renderer}${paramsHash}`;
  }

  /**
   * Inject connector env vars into params. If an env var key matches a
   * parameter name and the caller didn't provide a value, use the env var.
   */
  private injectEnvVars(
    params: Record<string, unknown>,
    envVars: Record<string, string>,
  ): Record<string, unknown> {
    if (!envVars || Object.keys(envVars).length === 0) return params;

    const result = { ...params };
    for (const [key, value] of Object.entries(envVars)) {
      if (result[key] === undefined) {
        result[key] = value;
      }
    }
    return result;
  }

  private applyDefaults(
    schema: Record<string, unknown>,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    return applySchemaDefaults(schema, params);
  }


  /**
   * Build the string persisted in the tool_invocations.error column. Beyond the
   * HTTP status line, it folds in the upstream API response body — that body
   * carries the actual cause (e.g. weclapp "unknown property: customerName",
   * Odds API "Missing eventId", Graph API "code 190 invalid token") which the
   * bare axios message ("Request failed with status code 400") hides. Keeping it
   * in the audit log makes failures diagnosable without re-running the call.
   */
  /**
   * A call refused by a per-tool rate limit is recorded like any failed call,
   * so administrators see it under Logs and in GET /api/audit/invocations
   * (status ERROR, error "Rate limit reached: ..."). The upstream system is
   * never called. A failure to write the log never changes the refusal.
   *
   * No connectorId on purpose: connector health, the failure alerts and the
   * support desk's connector_issues group errors by connector, and a refusal
   * we made ourselves says nothing about the connector.
   */
  private async logRateLimited(
    tool: RegisteredTool,
    params: Record<string, unknown>,
    context: ExecuteToolContext | undefined,
    message: string,
    output: { content: ToolResultContent; isError: true },
  ): Promise<void> {
    try {
      await this.auditService.logInvocation({
        toolId: tool.id,
        userId: context?.userId,
        userEmail: context?.userEmail,
        supportKeyId: context?.supportKeyId,
        mcpServerId: context?.mcpServerId,
        organizationId: context?.organizationId,
        usedProxy: false,
        intent: context?.intent,
        learnable: false,
        input: params,
        output,
        status: 'ERROR',
        durationMs: 0,
        error: `Rate limit reached: ${message}`,
        contentNotStored: this.contentNotStored(tool, params, context),
        clientInfo: context ? JSON.stringify({
          authMethod: context.authMethod,
          apiKeyName: context.apiKeyName,
          userEmail: context.userEmail,
          mcpServerName: context.mcpServerName,
        }) : undefined,
      });
    } catch (err: any) {
      this.logger.warn(`Could not log a rate-limited call of ${tool.name}: ${err?.message ?? err}`);
    }
  }

  /**
   * Whether a call is recorded without its content: its tool reaches a host of
   * call-content-policy.ts, it is a code tool that may use one, or it belongs
   * to a code run that already did.
   */
  private contentNotStored(
    tool: RegisteredTool,
    params: Record<string, unknown>,
    context?: { codeRunContent?: CodeRunContent },
  ): boolean {
    const own =
      toolKeepsNoContent(tool, params) ||
      (isCodeMethod(tool.endpointMapping) &&
        this.connectorsKeepNoContent([
          tool.connectorId,
          ...(parseCodeToolMapping(tool.endpointMapping)?.uses ?? []).map((use) => use.connectorId),
        ]));
    if (own && context?.codeRunContent) context.codeRunContent.notStored = true;
    return own || context?.codeRunContent?.notStored === true;
  }

  /** Whether any tool of these connectors is recorded without content. */
  private connectorsKeepNoContent(connectorIds: string[]): boolean {
    return this.toolRegistry.getToolsForConnectors(connectorIds).some((tool) => toolKeepsNoContent(tool));
  }

  /** The error text for the call log, reduced when the content is not stored. */
  private storedError(contentNotStored: boolean, detail: Record<string, unknown>, cause?: unknown): string {
    return contentNotStored ? errorWithoutContent(detail, cause) : this.formatStoredError(detail);
  }

  private formatStoredError(detail: Record<string, unknown>): string {
    const parts: string[] = [];
    const head = detail.status
      ? `${detail.status} ${detail.statusText || ''}`.trim()
      : '';
    if (head) parts.push(head);
    if (detail.error) parts.push(String(detail.error));

    if (detail.responseBody !== undefined && detail.responseBody !== null) {
      let body =
        typeof detail.responseBody === 'string'
          ? detail.responseBody
          : JSON.stringify(detail.responseBody);
      if (body.length > 600) body = `${body.slice(0, 600)}…`;
      if (body && body !== '{}' && body !== '""' && body !== '[]') {
        parts.push(`body=${body}`);
      }
    }

    return parts.length > 0 ? parts.join(': ') : String(detail.error ?? 'Unknown error');
  }

  /**
   * Extract rich error details from different error types so that the AI
   * client receives enough context to understand the failure and retry.
   */
  private extractErrorDetail(error: any): Record<string, unknown> {
    if (error instanceof AxiosError && error.response) {
      const res = error.response;

      // Pick only headers useful for the AI to decide on retries
      const relevantHeaders: Record<string, string> = {};
      const headerKeys = [
        'retry-after',
        'x-ratelimit-limit',
        'x-ratelimit-remaining',
        'x-ratelimit-reset',
        'www-authenticate',
        'content-type',
        // Intuit's per-request correlation id, which its support asks for.
        'intuit_tid',
      ];
      for (const key of headerKeys) {
        const value = res.headers?.[key];
        if (value) relevantHeaders[key] = String(value);
      }

      const detail: Record<string, unknown> = {
        error: error.message,
        status: res.status,
        statusText: res.statusText,
      };

      // Include the API response body (the most useful part for the AI)
      if (res.data !== undefined && res.data !== null && res.data !== '') {
        detail.responseBody = res.data;
      }

      if (Object.keys(relevantHeaders).length > 0) {
        detail.responseHeaders = relevantHeaders;
      }

      return detail;
    }

    // AxiosError without a response (network error, timeout, DNS failure)
    if (error instanceof AxiosError) {
      return {
        error: error.message,
        code: error.code, // e.g. ECONNREFUSED, ECONNABORTED, ETIMEDOUT
      };
    }

    // SOAP errors enriched by SoapEngine
    if (error.soapDetail) {
      return error.soapDetail as Record<string, unknown>;
    }

    // A 200 whose body the connector's errorWhen rules read as an error: the
    // body is what the model needs, as with an HTTP error, and the rule's
    // status classifies it (without it a call recorded without content was
    // stored as a bare "The call failed").
    if (error instanceof ResponseBodyError) {
      return { error: error.message, status: error.status, responseBody: error.responseBody };
    }

    // Generic errors (database, etc.)
    const detail: Record<string, unknown> = { error: error.message };
    if (error.code) detail.code = error.code;
    // The MCP SDK reports a refused request's HTTP status in `data.status`
    // (its message is only the body, e.g. {"error":"invalid_token"}): keep it,
    // so a 401 from a remote MCP server is told apart like any other.
    if (typeof error?.data?.status === 'number') detail.status = error.data.status;
    return detail;
  }

  /**
   * Execute a saved code tool: run its stored program in the out-of-process
   * code-runner, giving it a bridge scoped to the tool's `uses`, the caller's
   * role (in `invoker` mode) and its read/write setting. Every inner tool call
   * goes back through `executeTool` (so licence, tenant scope and audit apply to
   * each), with `inCodeRun` set so no code tool can be reached recursively.
   */
  private async executeCodeTool(
    tool: RegisteredTool,
    params: Record<string, unknown>,
    context?: CodeExecContext,
    opts: { ownerTest?: boolean } = {},
  ): Promise<{ content: ToolResultContent; isError?: boolean; structured?: unknown }> {
    const startTime = Date.now();
    const spec = parseCodeToolMapping(tool.endpointMapping);
    const fail = (message: string, name = 'Error'): { content: ToolResultContent; isError: true } => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ error: message, name }, null, 2) }],
      isError: true,
    });

    if (!spec) return fail('This tool is not a valid code tool.');
    if (!this.codeExecutor || !this.codeExecutor.isConfigured()) {
      return fail('Code mode is not available on this instance (no code-runner configured).', 'Unavailable');
    }

    // Per-server master switch. Code mode is off by default; a code tool reached
    // through a server whose codeMode is 'off' does not run. Calls without a
    // server and without a user (an instance-level operator credential on a
    // single-tenant box) have no switch to consult and are allowed, like every
    // other tool there; so is the owner's test run from the dashboard.
    if (context?.mcpServerId) {
      const server = await this.prisma.mcpServerConfig.findUnique({
        where: { id: context.mcpServerId },
        select: { codeMode: true },
      });
      if (!server || server.codeMode === 'off') {
        return fail('Code mode is turned off for this MCP server.', 'CodeModeOff');
      }
    } else if (context?.userId && !opts.ownerTest) {
      // A signed-in user with no server: the global /mcp. The switch still
      // applies there: the code tool runs only while an active server of its
      // workspace that carries its connector has code mode on. Otherwise
      // turning code mode off on every server would leave the shared endpoint
      // as a way around it.
      const server = await this.prisma.mcpServerConfig.findFirst({
        where: {
          organizationId: tool.organizationId,
          isActive: true,
          codeMode: { not: 'off' },
          connectors: { some: { connectorId: tool.connectorId } },
        },
        select: { id: true },
      });
      if (!server) {
        return fail('Code mode is turned off for the MCP servers of this tool.', 'CodeModeOff');
      }
    }

    // The connectors this code tool may reach, and the caller's role scope.
    const usesConnectorIds = spec.uses.map((u) => u.connectorId);
    // `invoker` mode must know the caller's allowed tool ids. null = unrestricted
    // (ADMIN/operator). Unknown for an identified user → fail closed (deny inner
    // calls) rather than guess; definer mode does not use it.
    const allowedToolIds: string[] | null =
      context?.allowedToolIds !== undefined
        ? context.allowedToolIds
        : context?.userId
          ? []
          : null;

    // A saved code tool always belongs to an organization; without one there is
    // nothing to scope its `uses` to, so it does not run.
    if (!tool.organizationId) return fail('This code tool has no workspace.');
    const runContent: CodeRunContent = { notStored: this.contentNotStored(tool, params, context) };
    const deps = this.codeBridgeDeps(
      usesConnectorIds,
      allowedToolIds,
      { ...context, codeRunContent: runContent },
      spec.runAs === 'invoker',
      tool.organizationId,
    );
    const bridge = buildCodeBridge(spec, deps);
    // The program receives its tool arguments as `args` via a wrapper the runner
    // does not add, so expose them through a declared variable: prepend a const.
    const program = `const args = ${JSON.stringify(params ?? {})};\n${spec.code}`;

    const lease = await this.acquireCodeRunLease(tool.organizationId);
    if (!lease.allowed) return fail(lease.reason ?? 'Code run quota exceeded.', 'QuotaExceeded');
    let result: Awaited<ReturnType<CodeExecutorService['run']>>;
    try {
      result = await this.codeExecutor.run({ code: program, bridge });
    } finally {
      await lease.release();
    }
    const durationMs = Date.now() - startTime;

    // One code_runs row for the run itself (retention/quotas); the inner tool
    // calls keep their own tool_invocations rows. Best-effort: a failed audit
    // write must never fail the run. Uses the tool's own org, always present.
    // A support key's run is not the workspace's (see support-keys.ts).
    if (!context?.supportKeyId) void this.prisma.codeRun
      .create({
        data: {
          organizationId: tool.organizationId,
          userId: context?.userId,
          mcpServerId: context?.mcpServerId,
          toolId: tool.id,
          source: 'tool',
          status: result.ok ? 'SUCCESS' : 'ERROR',
          durationMs,
          toolCallCount: result.calls.length,
          error: result.ok ? undefined : this.codeRunError(runContent, result.error),
        },
      })
      .catch((e) => this.logger.warn(`code_runs audit write failed: ${e?.message ?? e}`));

    // One audit row for the code tool itself; each inner call logged its own.
    await this.auditService.logInvocation({
      toolId: tool.id,
      userId: context?.userId,
      userEmail: context?.userEmail,
      supportKeyId: context?.supportKeyId,
      mcpServerId: context?.mcpServerId,
      organizationId: context?.organizationId,
      connectorId: tool.connectorId,
      usedProxy: false,
      intent: context?.intent,
      learnable: context?.learnable ?? false,
      input: params,
      output: result.ok ? ({ value: result.value } as Record<string, unknown>) : undefined,
      status: result.ok ? 'SUCCESS' : 'ERROR',
      durationMs,
      error: result.ok
        ? undefined
        : this.storedError(runContent.notStored, { error: result.error?.message ?? 'code run failed' }),
      contentNotStored: runContent.notStored,
      clientInfo: context
        ? JSON.stringify({
            authMethod: context.authMethod,
            apiKeyName: context.apiKeyName,
            userEmail: context.userEmail,
            mcpServerName: context.mcpServerName,
            codeRun: true,
            toolCalls: result.calls.length,
          })
        : undefined,
    });
    this.logToolCall(tool, context, durationMs, result.ok ? 'SUCCESS' : 'ERROR');
    return this.codeResultToContent(result);
  }

  /** The error a code_runs row keeps. */
  private codeRunError(content: CodeRunContent, error?: { message: string }): string {
    return this.storedError(content.notStored, { error: error?.message ?? 'code run failed' }).slice(0, 2000);
  }

  /**
   * Run an inline code program (the generic `code_execute` tool): a program the
   * model wrote on the spot, read-only, with the caller's own permissions, over
   * the connectors reachable on this server. Unlike a saved code tool there is
   * no McpTool, so only a `code_runs` row is written (source `inline`); the
   * inner tool calls still log their own `tool_invocations`. Exposure is gated
   * by the caller (server codeMode `inline` + the role's `inlineCode`
   * capability); this method enforces read-only and invoker rights.
   */
  /**
   * Run a saved code tool directly from its stored row, for the dashboard
   * "Test" button. The admin already has the tool in hand, so this skips the
   * name→registry lookup `executeTool` does (the tool may have just been saved
   * and not re-registered yet) and runs the same out-of-process code path with
   * the same governance (uses allow-list, read/write, invoker/definer). No
   * `mcpServerId` is passed, so the per-server codeMode switch is not consulted:
   * this is an owner testing their own tool, like any instance-level operator
   * call. Refuses cleanly when no runner is configured.
   */
  async runSavedCodeTool(
    tool: {
      id: string;
      name: string;
      connectorId: string;
      connectorType?: string;
      organizationId: string;
      endpointMapping: unknown;
      connectorConfig?: ConnectorTarget;
    },
    params: Record<string, unknown>,
    context?: CodeExecContext,
  ): Promise<{ content: ToolResultContent; isError?: boolean; structured?: unknown }> {
    return this.executeCodeTool(tool as unknown as RegisteredTool, params, context, { ownerTest: true });
  }

  /** Whether a code-runner is configured, so code mode can run at all. */
  codeModeAvailable(): boolean {
    return !!this.codeExecutor?.isConfigured();
  }

  /**
   * Whether the organization's plan includes inline code (Team and above). The
   * MCP endpoint uses it to gate `code_execute` / `code_propose_tool` exposure,
   * on top of the per-server `codeMode` and the caller's `inlineCode` role
   * capability. Delegates to the licence guard so the plan→feature map lives in
   * one place.
   */
  async inlineCodeAllowedForOrg(organizationId?: string): Promise<boolean> {
    return this.licenseGuard.canUseInlineCode(organizationId);
  }

  /**
   * Admit one code run against this workspace's Cloud quotas, or refuse it.
   * Two limits: a monthly run cap (counted authoritatively from `code_runs`)
   * and a per-org concurrency cap (best-effort via Redis, to protect the shared
   * runner). Cloud only — self-hosted is single-tenant and not metered, so this
   * is a no-op there and whenever there is no organization to count against.
   * Returns a lease whose `release()` the caller MUST invoke when the run ends.
   */
  private async acquireCodeRunLease(
    organizationId?: string,
  ): Promise<{ allowed: boolean; reason?: string; release: () => Promise<void> }> {
    const noRelease = async () => {};
    if (!this.deployment.isCloud() || !organizationId) {
      return { allowed: true, release: noRelease };
    }

    const plan = await this.licenseGuard.codeRunPlanForOrg(organizationId);

    // 1. Monthly run cap — authoritative from the audit table, so it holds even
    //    when Redis is down. The current run has no row yet, so `used` counts
    //    only runs already finished this month.
    const monthly = monthlyCodeRunCapForPlan(plan);
    if (monthly != null) {
      const used = await this.prisma.codeRun
        .count({ where: { organizationId, createdAt: { gte: startOfUtcMonth() } } })
        .catch((e) => {
          this.logger.warn(`code run quota count failed: ${e?.message ?? e}`);
          return 0;
        });
      if (used >= monthly) {
        return {
          allowed: false,
          reason:
            plan === 'trial'
              ? `Monthly code run limit reached (${monthly} runs during a trial without a card). Add a payment card to the trial under Settings → License to raise it to ${monthlyCodeRunCapForPlan('team')?.toLocaleString('en')} runs.`
              : `Monthly code run limit reached (${monthly} runs on the ${plan} plan this month). It resets at the start of next month; upgrade the plan for more.`,
          release: noRelease,
        };
      }
    }

    // 2. Concurrency cap — best-effort. Without Redis there is no shared counter,
    //    so skip it rather than guess (the monthly cap still applies).
    const concurrent = concurrentCodeRunCapForPlan(plan);
    if (concurrent != null && this.redisService.isConnected) {
      const key = `coderun:inflight:${organizationId}`;
      const n = await this.redisService.incr(key);
      // Safety TTL: a run is bounded to well under this, so the counter can
      // never stick if a release is lost (crash, redeploy mid-run).
      await this.redisService.expire(key, 120);
      if (n > concurrent) {
        await this.releaseInflight(key);
        return {
          allowed: false,
          reason: `Too many code runs at once (limit ${concurrent} concurrent on the ${plan} plan). Wait for a run to finish and retry.`,
          release: noRelease,
        };
      }
      return { allowed: true, release: () => this.releaseInflight(key) };
    }

    return { allowed: true, release: noRelease };
  }

  /** Decrement an in-flight counter, clearing it if it would go negative. */
  private async releaseInflight(key: string): Promise<void> {
    const client = this.redisService.getClient();
    if (!client) return;
    try {
      const v = await client.decr(key);
      if (v < 0) await client.del(key);
    } catch (e: any) {
      this.logger.warn(`code run quota release failed: ${e?.message ?? e}`);
    }
  }

  async executeInlineCode(
    code: string,
    context: CodeExecContext,
    opts: { connectorIds: string[]; allowedToolIds: string[] | null },
  ): Promise<{ content: ToolResultContent; isError?: boolean; structured?: unknown }> {
    const startTime = Date.now();
    const fail = (message: string, name = 'Error'): { content: ToolResultContent; isError: true } => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ error: message, name }, null, 2) }],
      isError: true,
    });
    if (typeof code !== 'string' || !code.trim()) return fail('No code was provided to run.');
    if (!this.codeExecutor || !this.codeExecutor.isConfigured()) {
      return fail('Code mode is not available on this instance (no code-runner configured).', 'Unavailable');
    }

    await this.ensureToolsOf(opts);
    // Inline code is always read-only, invoker rights, over exactly the
    // connectors the caller can reach on this server.
    const spec = {
      code,
      uses: opts.connectorIds.map((connectorId) => ({ connectorId })),
      runAs: 'invoker' as const,
      allowWrites: false,
    };
    // The program is free to use any connector in reach. One that names a tool
    // recorded without content can quote its values before the first call.
    const runContent: CodeRunContent = {
      notStored: this.toolRegistry
        .getToolsForConnectors(opts.connectorIds)
        .some((tool) => toolKeepsNoContent(tool) && code.includes(tool.name)),
    };
    const deps = this.codeBridgeDeps(
      opts.connectorIds,
      opts.allowedToolIds,
      { ...context, codeRunContent: runContent },
      true,
      context.organizationId,
    );
    const bridge = buildCodeBridge(spec, deps);
    const program = `const args = {};\n${code}`;

    const lease = await this.acquireCodeRunLease(context.organizationId);
    if (!lease.allowed) return fail(lease.reason ?? 'Code run quota exceeded.', 'QuotaExceeded');
    let result: Awaited<ReturnType<CodeExecutorService['run']>>;
    try {
      result = await this.codeExecutor.run({ code: program, bridge });
    } finally {
      await lease.release();
    }
    const durationMs = Date.now() - startTime;

    if (context.organizationId) {
      void this.prisma.codeRun
        .create({
          data: {
            organizationId: context.organizationId,
            userId: context.userId,
            mcpServerId: context.mcpServerId,
            toolId: null,
            source: 'inline',
            status: result.ok ? 'SUCCESS' : 'ERROR',
            durationMs,
            toolCallCount: result.calls.length,
            error: result.ok ? undefined : this.codeRunError(runContent, result.error),
          },
        })
        .catch((e) => this.logger.warn(`code_runs audit write failed: ${e?.message ?? e}`));
    }

    return this.codeResultToContent(result);
  }

  /**
   * The CodeBridgeDeps shared by saved code tools and inline code: resolve a
   * tool within the allowed connectors, run it back through executeTool (so
   * licence, tenant scope and audit apply, with inCodeRun set), and search /
   * describe over the same set. The access rules (uses, read/write, role) are
   * applied by buildCodeBridge around these, per the spec.
   *
   * `searchWithinRole`: with invoker rights the search names only the tools
   * the caller's role allows, as `run` and `describe` accept only those. A
   * connector is in reach with one allowed tool, so without this a member
   * read the names and descriptions of every other tool on it. With definer
   * rights the author's `uses` decides, as for the calls.
   *
   * `organizationId`: the organization the run belongs to (the code tool's
   * own, or the caller's for inline code). The registry holds the tools of
   * every organization and a stored `uses` entry is only an id, so connectors
   * of any other organization are dropped before anything is resolved, and
   * resolve, describe, search and run each check the tool's organization
   * again. Undefined only for inline code without an organization (an
   * instance-level credential on a self-hosted instance).
   */
  private codeBridgeDeps(
    usesConnectorIds: string[],
    allowedToolIds: string[] | null,
    context: CodeExecContext | undefined,
    searchWithinRole: boolean,
    organizationId?: string,
  ): CodeBridgeDeps {
    const inOrg = (t: RegisteredTool) => organizationId === undefined || t.organizationId === organizationId;
    const reachableIds =
      organizationId === undefined
        ? usesConnectorIds
        : usesConnectorIds.filter((id) => this.toolRegistry.getToolsForConnectors([id]).every(inOrg));
    if (reachableIds.length < usesConnectorIds.length) {
      this.logger.warn(
        `Code run in organization ${organizationId}: ignored ${usesConnectorIds.length - reachableIds.length} connector(s) of another organization`,
      );
    }
    const lookup = (name: string): RegisteredTool | undefined => {
      const t = this.toolRegistry.getTool(name, reachableIds);
      return t && inOrg(t) ? t : undefined;
    };
    const searchable = searchWithinRole && allowedToolIds !== null ? new Set(allowedToolIds) : null;
    const toBridgeTool = (t: RegisteredTool): BridgeResolvedTool => ({
      id: t.id,
      name: t.name,
      connectorId: t.connectorId,
      organizationId: t.organizationId,
      readOnly:
        deriveToolAnnotations({
          name: t.name,
          connectorType: t.connectorType,
          endpointMapping: t.endpointMapping as { method?: string; path?: string },
          connectorConfig: { baseUrl: t.connectorConfig?.baseUrl, config: t.connectorConfig?.config ?? null },
          annotations: t.annotations,
        }).readOnlyHint === true,
      isCode: isCodeMethod(t.endpointMapping),
    });

    return {
      resolveTool: (name) => {
        const resolved = lookup(name);
        return resolved ? toBridgeTool(resolved) : undefined;
      },
      organizationId,
      allowedToolIds,
      runTool: async (name, args, connectorId) => {
        const target = reachableIds.includes(connectorId)
          ? this.toolRegistry.getTool(name, [connectorId])
          : undefined;
        if (!target || !inOrg(target)) {
          throw new CodeToolAccessError(`'${name}' is not a tool this code tool can use.`);
        }
        const r = await this.executeTool(name, args, {
          ...context,
          connectorIds: [connectorId],
          allowedToolIds,
          inCodeRun: true,
        });
        if (r.isError) {
          throw new Error(textOf(r.content) ?? `Tool '${name}' failed.`);
        }
        if (r.structured !== undefined) return r.structured;
        const text = textOf(r.content);
        try {
          return text ? JSON.parse(text) : null;
        } catch {
          return text ?? null;
        }
      },
      search: async (query) => {
        const q = query.toLowerCase().trim();
        const seen = new Set<string>();
        const out: { tool: string; description: string; readOnly: boolean }[] = [];
        for (const connectorId of reachableIds) {
          // The connector's own tools: reading the whole registry here, once
          // per connector, held the event loop for every other workspace.
          for (const t of this.toolRegistry.getToolsForConnectors([connectorId])) {
            if (isCodeMethod(t.endpointMapping)) continue;
            if (!inOrg(t)) continue;
            if (searchable && !searchable.has(t.id)) continue;
            if (seen.has(t.name)) continue;
            const hay = `${t.name} ${t.description ?? ''}`.toLowerCase();
            if (q && !hay.includes(q)) continue;
            seen.add(t.name);
            out.push({ tool: t.name, description: t.description ?? '', readOnly: toBridgeTool(t).readOnly });
            if (out.length >= 50) return out;
          }
        }
        return out;
      },
      describe: async (name) => {
        const resolved = lookup(name);
        if (!resolved) return null;
        return {
          name: resolved.name,
          description: resolved.description ?? '',
          inputSchema: resolved.parameters ?? {},
          readOnly: toBridgeTool(resolved).readOnly,
        };
      },
    };
  }

  /** Turn a code-run result into a tool result (shared by tool and inline runs). */
  private codeResultToContent(result: {
    ok: boolean;
    value?: unknown;
    error?: { name: string; message: string };
    logs: { level: string; message: string }[];
  }): { content: ToolResultContent; isError?: boolean; structured?: unknown } {
    if (result.ok) {
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result.value ?? null, null, 2) }],
        structured: result.value,
      };
    }
    // A refused tool call surfaces as the access error the bridge threw.
    const name = result.error?.name === 'CodeToolAccessError' ? 'AccessDenied' : result.error?.name ?? 'Error';
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            { error: result.error?.message ?? 'code run failed', name, logs: result.logs.slice(-20) },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }

  private async executeWithEngine(
    connectorType: string,
    config: any,
    endpointMapping: any,
    params: Record<string, unknown>,
    extra?: {
      responseMapping?: ResponseMapping;
      connectorConfig?: Record<string, unknown>;
      odataSettings?: unknown;
      emailSettings?: unknown;
      connectorId?: string;
      organizationId?: string;
      fileSearch?: { organizationId: string; connectorId: string; connectorName?: string; userId?: string };
      usageAnalytics?: UsageAnalyticsContext;
    },
  ): Promise<{ body: unknown; meta?: ResponseMeta }> {
    // Usage Analytics (#2249): the workspace's own call log, no request. Every
    // tool of that connector runs here, and the engine refuses a changed one.
    if (extra?.usageAnalytics) {
      return { body: await this.runUsageAnalytics(endpointMapping.method, params, extra.usageAnalytics) };
    }

    // Recent webhook events — a read of our own storage, never an outbound
    // call, so it bypasses every engine (same shape as the static branch
    // below).
    if (endpointMapping.method === 'webhook_recent_events') {
      if (!extra?.connectorId || !extra?.organizationId) {
        throw new Error('webhook_recent_events requires connectorId and organizationId');
      }
      const events = await this.webhookEvents.recentEvents(extra.connectorId, extra.organizationId, {
        limit: params.limit as number | undefined,
        since: params.since as string | undefined,
      });
      return { body: { events } };
    }

    // Static response tools — return text immediately without engine dispatch.
    //
    // The `method` alone decides this, not `method && staticResponse`. With the
    // old `&&`, a static tool whose staticResponse was missing fell through to
    // the engine below, which built a URL from an endpointMapping that has no
    // `path` and died with "Cannot read properties of undefined (reading
    // 'replace')" — a message naming neither the tool nor the real problem.
    // api-football's af_analysis_playbook spent six weeks failing that way.
    if (endpointMapping.method === 'static') {
      return { body: { text: renderStaticResponse(endpointMapping, params) } };
    }

    // OData built-ins (`odata_*`) run on ODATA connectors and on REST
    // connectors that carry `config.odata`; the ODATA type sends its plain
    // HTTP tools through the same engine for sap-client and V2 unwrapping.
    if (
      connectorType === 'ODATA' ||
      (connectorType === 'REST' && isODataBuiltinMethod(endpointMapping.method))
    ) {
      if (!this.odataEngine) throw new Error('The OData engine is not available.');
      return {
        body: await this.odataEngine.execute(
          config,
          endpointMapping,
          params,
          extra?.odataSettings ?? (extra?.connectorConfig as any)?.odata,
        ),
      };
    }

    switch (connectorType) {
      case 'REST': {
        if (extra?.responseMapping?.render !== undefined && extra.responseMapping.render !== null) {
          const out = await this.restEngine.executeWithMeta(config, endpointMapping, params, extra.responseMapping);
          return { body: out.body };
        }
        // Only a tool that asked for headers pays for them; every other REST
        // call stays on the body-only path it always had.
        const wanted = endpointMapping.exposeHeaders;
        if (Array.isArray(wanted) && wanted.length > 0) {
          const out = await this.restEngine.executeWithMeta(
            config,
            endpointMapping,
            params,
          );
          return { body: out.body, meta: { headers: out.headers } };
        }
        return {
          body: await this.restEngine.execute(config, endpointMapping, params),
        };
      }
      case 'GRAPHQL':
        return {
          body: await this.graphqlEngine.execute(config, endpointMapping, params),
        };
      case 'SOAP':
        return {
          body: await this.soapEngine.execute(config, endpointMapping, params),
        };
      case 'GRPC':
        if (!this.grpcEngine) throw new Error('The gRPC engine is not available.');
        return { body: await this.grpcEngine.execute(config, endpointMapping, params) };
      case 'MCP':
        return {
          body: await this.mcpClientEngine.execute(config, endpointMapping, params),
        };
      case 'EMAIL': {
        if (!this.emailEngine) throw new Error('The email engine is not available.');
        return {
          body: await this.emailEngine.execute(
            { authConfig: config.authConfig, baseUrl: config.baseUrl },
            endpointMapping,
            params,
            extra?.emailSettings ?? (extra?.connectorConfig as { email?: unknown } | undefined)?.email,
          ),
        };
      }
      case 'FILE_SEARCH': {
        if (!this.fileSearchEngine || !extra?.fileSearch) throw new Error('File Search is not available on this server.');
        return {
          body: await this.fileSearchEngine.execute(endpointMapping.method, params, extra.fileSearch),
        };
      }
      case 'DATABASE': {
        const connectorConfig = extra?.connectorConfig as any;
        const readOnly = connectorConfig?.readOnly !== false;
        return {
          body: await this.databaseEngine.execute(config, endpointMapping, params, {
            readOnly,
            deniedTables: connectorConfig?.deniedTables,
          }),
        };
      }
      default:
        throw new Error(`Unsupported connector type: ${connectorType}`);
    }
  }
}

/** The text of a tool result, which is always its first item. */
function textOf(content: ToolResultContent | undefined): string | undefined {
  return content?.[0]?.text;
}
