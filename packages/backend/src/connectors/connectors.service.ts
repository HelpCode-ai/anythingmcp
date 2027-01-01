import { runsBackgroundJobs } from '../common/process-role';
import { withCatalogUserAgent } from './catalog-user-agent.util';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../common/prisma.service';
import { Connector, ConnectorType, AuthType } from '../generated/prisma/client';
import { randomUUID } from 'crypto';
import type { Prisma } from '../generated/prisma/client';
import { RestEngine } from './engines/rest.engine';
import { isLoginRequestError } from './engines/login-token.service';
import { attachResponseMeta } from './engines/response-headers.util';
import { SoapEngine, WsdlReadError } from './engines/soap.engine';
import { wsdlUrlForLog } from './parsers/wsdl.parser';
import { connectorSecretValues, isSecretName } from './connector-secrets.util';
import { classifyToolExecutionError } from './connector-error.util';
import { egressIps } from './egress';
import { checkedSettings, PassedChecks, passedEarlierMessage, sweepMayRun } from './health-sweep.util';
import { withoutTypedValues } from './user-variable-save.util';
import { moveUrlCredentials, urlUserinfo } from './database-url-credentials.util';
import { BASE_URL_SECRET_RULES, baseUrlSecrets } from './base-url-secrets.util';
import { SECRET_GUARDED_TYPES, SecretExtractor } from './secret-extraction.util';
import { GraphqlEngine } from './engines/graphql.engine';
import { GrpcEngine } from './engines/grpc.engine';
import { authConfigWithCaCertificate } from './connector-ca-certificate.util';
import { DatabaseEngine, assertSafeSqlIdentifierVars } from './engines/database.engine';
import { McpClientEngine } from './engines/mcp-client.engine';
import { UserCredentialError, UserCredentialsService } from './user-credentials.service';
import {
  USER_VARIABLES_CONFIG_KEY,
  USER_VARIABLES_FALLBACK_CONFIG_KEY,
  effectiveVariables,
  sharedFallbackEnabled,
  sharedFallbackValues,
  userVariableNames,
  withoutUserTokens,
} from './user-credential.util';
import { userCredentialKey } from '../common/credential-key.util';
import {
  planUserVariableSwitch,
  unreferencedUserVariables,
  userVariableEligibilityProblem,
  userVariablePlacementProblem,
} from './user-variable-switch.util';
import { getAdapter } from '../adapters/catalog';
import type { AdapterDefinition, RefusalReason } from '../adapters/catalog';
import { pickProbe, probePassesOnStatus, probeResultFailure } from '../adapters/probe.util';
import {
  errorStatus,
  failureAdvice,
  rawResponseText,
  trimTrailingDotsAndSpace,
  withResponseExcerpt,
} from '../adapters/provider-answer';
import { describeFieldProblems, sameValueProblems } from '../adapters/env-var-checks';
import { encrypt, decrypt } from '../common/crypto/encryption.util';
import { FilesWorkerClient } from '../file-search/files-worker.client';
import { localRootsFromEnv, parseFileSearchConfig, pickSecrets } from '../file-search/file-search-config';
import { openEnvVarsStrict, sealEnvVars } from '../common/crypto/env-vars-at-rest';
import { getRequiredSecret } from '../common/secrets.util';
import { CASCADE_DELETE_TRANSACTION } from '../common/cascade-delete-transaction';
import { describeInvalidHeaderNames, invalidConnectorHeaderNames } from '../common/http-header-name.util';
import {
  interpolateConnectorConfig,
  interpolateDeep,
} from '../common/env-interpolation.util';
import { CALLER_CONTEXT_PREFIX } from '../common/caller-context.util';
import { assertNoUnresolvedPlaceholders } from '../common/unresolved-placeholders.util';
import { assertAbsoluteBaseUrl } from '../common/base-url-variable.util';
import { extractSsrfBlockedHostname } from '../common/ssrf.util';
import { connectorPageUrl, normalizeConnectorBaseUrl } from '../common/url.util';
import { resolveAdapterIcon } from './connector-icon.util';
import { envVarsForMcpTool, mcpPathOf, resolveMcpFixedArguments } from './mcp-connector-config.util';
import { applyEnvDefaults, applySchemaDefaults } from '../common/schema-defaults.util';
import { applyEnvAllowlist, applyEnvAllowlistResponse } from '../common/env-allowlist.util';
import { missingRequiredDefault } from '../mcp-server/required-env-defaults';
import { renderStaticResponse } from './static-response.util';
import { ODataEngine, isODataBuiltinMethod } from './engines/odata.engine';
import { EmailEngine } from './engines/email.engine';
import { EmailConnectorError } from './email/email-settings';
import { OAuth2TokenService } from './engines/oauth2-token.service';
import { ConnectorAuthStatusService, authCredentialRef } from './engines/connector-auth-status.service';
import { BearerTokenRenewalService, withTokenRenewal } from './engines/bearer-token-renewal.service';
import { connectorErrorWhen, connectorLargeIntegers } from './error-when.util';
import { ResponseBodyError } from './engines/response-error.util';
import { metaLoginFlavourOfSlug } from './engines/meta-login.util';
import { resolveHealthcheckPath } from './healthcheck-path.util';
import { acceptedTestAnswer, connectorHealthcheckOkWhen } from './healthcheck-ok.util';
import { isUsageAnalyticsConnector } from '../usage-analytics/usage-analytics-builtins';

/** Whether a URL has a query string (`?singleWsdl`), so `?wsdl` cannot simply be added. */
function hasQueryString(url: string): boolean {
  try {
    return new URL(url).search !== '' || url.includes('?');
  } catch {
    return url.includes('?');
  }
}

/**
 * What a log line may say about a failed write: the error's code or class,
 * never its message. A Prisma message can quote the arguments of the call,
 * and here those include a connection string.
 */
function errorKind(err: unknown): string {
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
  if (typeof code === 'string' && code) return code;
  return typeof name === 'string' && name ? name : 'Error';
}

/** A catalog connector's install-time base URL (`config.baseUrlBaseline`), or null. */
function baselineOf(config: unknown): string | null {
  const value = (config as { baseUrlBaseline?: unknown } | null | undefined)?.baseUrlBaseline;
  return typeof value === 'string' ? value : null;
}

/** Connector ids for a log line: the first few, then how many more. */
function idsForLog(ids: string[], max = 20): string {
  if (ids.length === 0) return '';
  const more = ids.length > max ? `, and ${ids.length - max} more` : '';
  return ` (${ids.slice(0, max).join(', ')}${more})`;
}

/** A connector's fields as a switch to per-user variables would store them (previewUserVariableSwitch). */
export interface UserVariableSwitchPreview {
  credentialScope: 'USER';
  config: Prisma.JsonValue;
  envVars: Prisma.JsonValue;
  authConfig?: string;
  baseUrl?: string;
  headers?: Prisma.JsonValue;
}

@Injectable()
export class ConnectorsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConnectorsService.name);
  private readonly encryptionKey: string;
  /** Adapter check calls that passed, which the health check sweep does not repeat for a while. */
  private readonly passedChecks = new PassedChecks();

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly restEngine: RestEngine,
    private readonly soapEngine: SoapEngine,
    private readonly graphqlEngine: GraphqlEngine,
    private readonly databaseEngine: DatabaseEngine,
    private readonly mcpClientEngine: McpClientEngine,
    @Optional() private readonly odataEngine?: ODataEngine,
    @Optional() private readonly oauth2TokenService?: OAuth2TokenService,
    @Optional() private readonly authStatus?: ConnectorAuthStatusService,
    @Optional() private readonly bearerTokens?: BearerTokenRenewalService,
    @Optional() private readonly userCredentials?: UserCredentialsService,
    @Optional() private readonly emailEngine?: EmailEngine,
    @Optional() private readonly filesWorker?: FilesWorkerClient,
    private readonly grpcEngine?: GrpcEngine,
  ) {
    this.encryptionKey = getRequiredSecret(
      'ENCRYPTION_KEY',
      this.configService.get<string>('ENCRYPTION_KEY'),
    );
  }

  onApplicationBootstrap() {
    if (!runsBackgroundJobs()) return;
    // Not awaited, so a large table never holds up the start. The pass
    // catches its own errors; the catch here is for anything it did not
    // foresee, so that nothing it does can stop the boot. The base URL pass
    // runs after the database one, so the two never read the table at once.
    void this.repairDatabaseUrlCredentials()
      .catch((err) =>
        this.logger.error(`Database connection strings not checked: ${errorKind(err)}`),
      )
      .then(() => this.repairBaseUrlSecrets())
      .catch((err) => this.logger.error(`Base URL secrets not checked: ${errorKind(err)}`));
  }

  async findAll(): Promise<Connector[]> {
    return this.prisma.connector.findMany({
      include: { tools: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findByUser(userId: string): Promise<Connector[]> {
    return this.prisma.connector.findMany({
      where: { userId },
      include: { tools: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findByOrg(
    organizationId: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<Array<Connector & { icon: string | null }>> {
    const rows = await this.prisma.connector.findMany({
      where: { organizationId },
      include: { tools: true },
      orderBy: { createdAt: 'desc' },
      ...(opts?.limit !== undefined ? { take: opts.limit } : {}),
      ...(opts?.offset !== undefined ? { skip: opts.offset } : {}),
    });
    return rows.map((c) => ({ ...c, icon: resolveAdapterIcon(c) }));
  }

  /**
   * `findByOrg` narrowed by an extra `where` (member visibility, see
   * settings/member-visibility.service.ts `connectorWhere`). The filter is
   * added to the workspace filter with AND, in the query, so `limit` and
   * `offset` page over visible connectors only. Each row keeps all its tools;
   * the caller filters them.
   */
  async findVisibleByOrg(
    organizationId: string,
    visibility: Prisma.ConnectorWhereInput,
    opts?: { limit?: number; offset?: number },
  ): Promise<Array<Connector & { icon: string | null }>> {
    const rows = await this.prisma.connector.findMany({
      where: { AND: [{ organizationId }, visibility] },
      include: { tools: true },
      orderBy: { createdAt: 'desc' },
      ...(opts?.limit !== undefined ? { take: opts.limit } : {}),
      ...(opts?.offset !== undefined ? { skip: opts.offset } : {}),
    });
    return rows.map((c) => ({ ...c, icon: resolveAdapterIcon(c) }));
  }

  async findById(id: string): Promise<Connector & { icon: string | null }> {
    const connector = await this.prisma.connector.findUnique({
      where: { id },
      include: { tools: true, resources: true, prompts: true, mcpServers: { select: { mcpServerId: true } } },
    });
    if (!connector) {
      throw new NotFoundException(`Connector ${id} not found`);
    }
    return { ...connector, icon: resolveAdapterIcon(connector) };
  }

  async findByIdInternal(id: string): Promise<Connector> {
    const connector = await this.prisma.connector.findUnique({
      where: { id },
      include: { tools: true },
    });
    if (!connector) {
      throw new NotFoundException(`Connector ${id} not found`);
    }
    return connector;
  }

  async create(
    userId: string,
    organizationId: string,
    data: {
      name: string;
      type: ConnectorType;
      baseUrl: string;
      authType?: AuthType;
      authConfig?: Record<string, unknown>;
      specUrl?: string;
      headers?: Record<string, string>;
      config?: Record<string, unknown>;
      envVars?: Record<string, string>;
      instructions?: string;
      webhookEnabled?: boolean;
      webhookProvider?: string;
      webhookSecret?: string;
      caCertificate?: string | null;
    },
  ): Promise<Connector> {
    assertValidHeaderNames(data.headers, data.authConfig);
    // A password typed into a connection string goes to the encrypted
    // authConfig; the engine splices it back in at call time.
    const moved =
      data.type === 'DATABASE' ? moveUrlCredentials(data.baseUrl, data.authConfig) : null;
    if (moved) data = { ...data, baseUrl: moved.baseUrl, authConfig: moved.authConfig };
    const withCertificate = authConfigWithCaCertificate({ ...data, stored: {} });
    if (withCertificate) data = { ...data, authConfig: withCertificate };
    const encryptedAuth = data.authConfig
      ? encrypt(JSON.stringify(data.authConfig), this.encryptionKey)
      : null;

    const baseUrl = normalizeConnectorBaseUrl(data.baseUrl, data.type);

    return this.prisma.connector.create({
      data: {
        userId,
        organizationId,
        name: data.name,
        type: data.type,
        baseUrl,
        authType: data.authType || 'NONE',
        authConfig: encryptedAuth,
        specUrl: data.specUrl,
        headers: data.headers as any,
        config: data.config as any,
        envVars: data.envVars as any,
        instructions: data.instructions,
        webhookEnabled: data.webhookEnabled ?? false,
        webhookProvider: data.webhookProvider,
        webhookSecret: data.webhookSecret
          ? encrypt(data.webhookSecret, this.encryptionKey)
          : null,
      },
    });
  }

  /**
   * The connector's decrypted webhook secret, or null when webhooks are not
   * enabled for it. Internal use only (webhook-ingest.controller.ts): never
   * return this value from any API or tool response.
   */
  decryptWebhookSecret(connector: Connector): string | null {
    if (!connector.webhookSecret) return null;
    return decrypt(connector.webhookSecret, this.encryptionKey);
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      baseUrl: string;
      authType: AuthType;
      authConfig: Record<string, unknown>;
      isActive: boolean;
      headers: Record<string, string>;
      config: Record<string, unknown>;
      envVars: Record<string, string>;
      instructions: string;
      webhookEnabled: boolean;
      webhookProvider: string;
      webhookSecret: string;
      /** PostgreSQL only: the CA certificate (PEM). Empty removes it, left out keeps the stored one. */
      caCertificate: string | null;
    }>,
  ): Promise<Connector> {
    // Only the type (base URL normalisation), the stored credential (auth
    // status below) and the stored base URL (DATABASE credentials) are
    // needed: loading every tool, resource and prompt here made each save as
    // heavy as the connector was large.
    const existing = await this.prisma.connector.findUnique({
      where: { id },
      select: { type: true, authConfig: true, baseUrl: true },
    });
    if (!existing) {
      throw new NotFoundException(`Connector ${id} not found`);
    }
    assertValidHeaderNames(data.headers, data.authConfig);

    if (existing.type === 'DATABASE' && data.baseUrl !== undefined) {
      let authConfig = data.authConfig ?? this.readAuthConfig(existing.authConfig);
      // Credentials retyped into the URL replace the ones in authConfig, as
      // the URL is where the database form asks for them (the Basic Auth
      // fields send authConfig themselves). An unchanged userinfo keeps the
      // rule that credentials already in authConfig are left alone.
      const typed = urlUserinfo(data.baseUrl);
      const retyped = !data.authConfig && typed !== urlUserinfo(existing.baseUrl);
      if (retyped) {
        const { username: _username, password: _password, ...rest } = authConfig;
        authConfig = rest;
      }
      const moved = moveUrlCredentials(data.baseUrl, authConfig);
      if (moved) data = { ...data, baseUrl: moved.baseUrl, authConfig: moved.authConfig };
      // Not movable (no password, or {{VAR}} references) but typed with a
      // username: the URL's credentials are the ones to use from now on.
      else if (retyped && typed !== '' && !typed.startsWith(':')) data = { ...data, authConfig };
    }

    const withCertificate = authConfigWithCaCertificate({
      type: existing.type,
      baseUrl: data.baseUrl ?? existing.baseUrl,
      authConfig: data.authConfig,
      caCertificate: data.caCertificate,
      stored: existing.type === 'DATABASE' ? this.readAuthConfig(existing.authConfig) : {},
    });
    if (withCertificate) data = { ...data, authConfig: withCertificate };

    const updateData: any = { ...data };
    // Part of the encrypted authConfig, not a column of its own.
    delete updateData.caCertificate;
    if (data.authConfig) {
      updateData.authConfig = encrypt(
        JSON.stringify(data.authConfig),
        this.encryptionKey,
      );
    }
    // webhookSecret is write-only, like authConfig: never returned by any
    // API, so a client has nothing to echo back. Omit it entirely unless a
    // real value is given, rather than let a falsy/absent one overwrite the
    // stored secret with an empty value.
    if (data.webhookSecret) {
      updateData.webhookSecret = encrypt(data.webhookSecret, this.encryptionKey);
    } else {
      delete updateData.webhookSecret;
    }
    if (data.baseUrl !== undefined) {
      updateData.baseUrl = normalizeConnectorBaseUrl(data.baseUrl, existing.type);
    }

    const updated = await this.prisma.connector.update({
      where: { id },
      data: updateData,
    });
    if (data.authConfig) this.oauth2TokenService?.forget(id);
    // A new app id or secret is a variable, not authConfig: start the
    // renewal state over on any edit.
    this.bearerTokens?.forget(id);
    // A status recorded against a credential the connector no longer holds
    // is over; one against the credential it still holds stays (clearing it
    // would let the same refused token start a new incident, and a second
    // email).
    await this.authStatus?.clear(id, {
      exceptRef: authCredentialRef(data.authConfig ?? this.readAuthConfig(existing.authConfig)),
    });
    return updated;
  }

  private readAuthConfig(value: unknown): Record<string, unknown> {
    if (typeof value !== 'string' || !value) return {};
    try {
      return JSON.parse(decrypt(value, this.encryptionKey)) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  /**
   * Move the credentials still written in stored DATABASE connection strings
   * into the encrypted `auth_config`, as `create` and `update` do for a
   * connector saved today. Connectors saved before those did it kept
   * `user:password@` in the plaintext `base_url` until someone opened Edit
   * and saved; this does it for them at boot.
   *
   * - Same rule as a save: `moveUrlCredentials` decides, and what it declines
   *   (credentials already in authConfig, a string `new URL` cannot parse
   *   such as ADO.NET or multi-host MongoDB, `{{VAR}}` references, no
   *   password) stays exactly as stored and is counted as left as is. Such a
   *   password is still masked on read (`toPublicConnector`).
   * - The credential does not change, only where it is stored, so the token
   *   caches and the auth status that `update` resets are not touched.
   * - Instance-level maintenance, like `reconcileEnvVarsAtRest`: one query
   *   over every workspace's connectors, outside `tenantTx`. Each row is then
   *   written by id, and only if its URL and authConfig are still what was
   *   read, so a save in between, or a second instance running the same
   *   pass, wins. A second run finds nothing to move.
   * - An authConfig that cannot be decrypted is never overwritten.
   * - Never throws. Logs connector ids and counts only: no connection
   *   string, user name, password or error message.
   */
  async repairDatabaseUrlCredentials(): Promise<{
    moved: string[];
    leftAsIs: string[];
    failed: string[];
  }> {
    const moved: string[] = [];
    const leftAsIs: string[] = [];
    const failed: string[] = [];
    let rows: Array<{ id: string; baseUrl: string; authConfig: string | null }>;
    try {
      // Userinfo needs an `@`: the rows without one, nearly all of them, are
      // filtered out by the database.
      rows = await this.prisma.connector.findMany({
        where: { type: 'DATABASE', baseUrl: { contains: '@' } },
        select: { id: true, baseUrl: true, authConfig: true },
        orderBy: { id: 'asc' },
      });
    } catch (err) {
      this.logger.error(`Database connection strings not checked: ${errorKind(err)}`);
      return { moved, leftAsIs, failed };
    }

    for (const row of rows) {
      let authConfig: Record<string, unknown>;
      try {
        authConfig = row.authConfig
          ? (JSON.parse(decrypt(row.authConfig, this.encryptionKey)) as Record<string, unknown>)
          : {};
        if (!authConfig || typeof authConfig !== 'object' || Array.isArray(authConfig)) {
          throw new Error('not an object');
        }
      } catch {
        failed.push(row.id);
        this.logger.warn(
          `Connector ${row.id}: the stored auth config could not be read (wrong ENCRYPTION_KEY?), its connection string is left as is`,
        );
        continue;
      }
      try {
        const next = moveUrlCredentials(row.baseUrl, authConfig);
        if (!next) {
          leftAsIs.push(row.id);
          continue;
        }
        const { count } = await this.prisma.connector.updateMany({
          where: { id: row.id, baseUrl: row.baseUrl, authConfig: row.authConfig },
          data: {
            baseUrl: normalizeConnectorBaseUrl(next.baseUrl, 'DATABASE'),
            // Stored as `create` and `update` store it: the JSON, encrypted.
            authConfig: encrypt(JSON.stringify(next.authConfig), this.encryptionKey),
          },
        });
        // No row: it was saved, or repaired by another instance, in between.
        (count > 0 ? moved : leftAsIs).push(row.id);
      } catch (err) {
        failed.push(row.id);
        this.logger.warn(
          `Connector ${row.id}: moving the connection string credentials failed (${errorKind(err)}), the connector is left as is`,
        );
      }
    }

    const summary =
      `Database connection strings: credentials of ${moved.length} connector${moved.length === 1 ? '' : 's'} ` +
      `moved into the encrypted auth config${idsForLog(moved)}; ` +
      `${leftAsIs.length} left as is${idsForLog(leftAsIs)}; ` +
      `${failed.length} failed${idsForLog(failed)}`;
    if (failed.length > 0) this.logger.warn(summary);
    else this.logger.log(summary);
    return { moved, leftAsIs, failed };
  }

  /**
   * Move the secrets still written in stored HTTP base URLs (a Bitrix24,
   * Slack, Discord, Teams, Zapier or Make webhook token, a Telegram bot
   * token, a `?api_key=` value, `user:password@`) into the connector's
   * encrypted variables, leaving `{{VAR}}` in the URL. A save has done this
   * since the extraction existed (SecretExtractor), and for webhook URLs and
   * userinfo since its rules learned them; connectors stored before kept the
   * secret in the plaintext `base_url` until someone saved them. This does
   * it for them at boot, like `repairDatabaseUrlCredentials`.
   *
   * - The rules are a save's, minus the long-random-token heuristic
   *   (base-url-secrets.util.ts): nobody sees a notice for what this pass
   *   moves, so it only moves shapes that are certain. Only the secret
   *   segment moves; host and path stay readable. `config.baseUrlBaseline`
   *   (catalog connectors) holds the same URL and gets the same variable.
   * - Calls are unchanged: `{{VAR}}` in a base URL is replaced verbatim from
   *   the variables on every call (env-interpolation.util.ts), so the URL
   *   sent is byte for byte the one stored before. A variable that already
   *   holds the value is reused.
   * - Variables are read as stored and decrypted strictly: a row whose
   *   variables cannot be decrypted is never written (its secret stays, and
   *   stays masked on read).
   * - Instance-level maintenance, outside `tenantTx`, like the database
   *   pass. Each row is written by id, and only if its base URL and
   *   `updatedAt` are still what was read, so a save in between, or a
   *   second instance running the same pass, wins. A second run finds
   *   nothing to move.
   * - Never throws. Logs connector ids and counts only: no URL, variable
   *   value or error message.
   */
  async repairBaseUrlSecrets(): Promise<{
    moved: string[];
    leftAsIs: string[];
    failed: string[];
  }> {
    const moved: string[] = [];
    const leftAsIs: string[] = [];
    const failed: string[] = [];
    type Row = {
      id: string;
      name: string;
      type: string;
      baseUrl: string;
      config: unknown;
      updatedAt: Date;
    };
    let candidates: Row[];
    let storedEnv: Map<string, unknown>;
    try {
      const rows: Row[] = await this.prisma.connector.findMany({
        where: { type: { in: [...SECRET_GUARDED_TYPES] as ConnectorType[] } },
        select: { id: true, name: true, type: true, baseUrl: true, config: true, updatedAt: true },
        orderBy: { id: 'asc' },
      });
      candidates = rows.filter(
        (r) => baseUrlSecrets(r.baseUrl).length > 0 || baseUrlSecrets(baselineOf(r.config)).length > 0,
      );
      storedEnv = new Map();
      if (candidates.length > 0) {
        // Raw on purpose: what is stored, before the at-rest extension, so
        // that "cannot be decrypted" is told apart from "no variables".
        const ids = candidates.map((r) => r.id);
        const envRows = await this.prisma.$queryRaw<Array<{ id: string; env_vars: unknown }>>`
          SELECT id, env_vars FROM connectors WHERE id = ANY(${ids})`;
        for (const r of envRows) storedEnv.set(r.id, r.env_vars);
      }
    } catch (err) {
      this.logger.error(`Base URL secrets not checked: ${errorKind(err)}`);
      return { moved, leftAsIs, failed };
    }

    for (const row of candidates) {
      const env = openEnvVarsStrict(storedEnv.get(row.id));
      if (env === null) {
        failed.push(row.id);
        this.logger.warn(
          `Connector ${row.id}: its variables could not be read (wrong ENCRYPTION_KEY?), the secret in its base URL is left as is`,
        );
        continue;
      }
      try {
        const strings = Object.fromEntries(
          Object.entries(env).filter(([, v]) => typeof v === 'string'),
        ) as Record<string, string>;
        const secrets = new SecretExtractor(row.name, strings);
        const baseUrl = secrets.extractUrl(row.baseUrl, 'baseUrl', BASE_URL_SECRET_RULES);
        const baseline = baselineOf(row.config);
        const cleanedBaseline =
          baseline === null
            ? null
            : secrets.extractUrl(baseline, 'config.baseUrlBaseline', BASE_URL_SECRET_RULES);
        if (baseUrl === row.baseUrl && cleanedBaseline === baseline) {
          leftAsIs.push(row.id);
          continue;
        }
        const data: Prisma.ConnectorUpdateManyMutationInput = { baseUrl };
        if (Object.keys(secrets.newEnvVars).length > 0) {
          // Every stored key is kept, non-string values included; the
          // extension encrypts the whole object on write.
          data.envVars = { ...env, ...secrets.newEnvVars } as Prisma.InputJsonValue;
        }
        if (cleanedBaseline !== baseline) {
          data.config = {
            ...(row.config as Record<string, unknown>),
            baseUrlBaseline: cleanedBaseline,
          } as Prisma.InputJsonValue;
        }
        const { count } = await this.prisma.connector.updateMany({
          where: { id: row.id, baseUrl: row.baseUrl, updatedAt: row.updatedAt },
          data,
        });
        // No row: it was saved, or repaired by another instance, in between.
        (count > 0 ? moved : leftAsIs).push(row.id);
      } catch (err) {
        failed.push(row.id);
        this.logger.warn(
          `Connector ${row.id}: moving the secret in its base URL failed (${errorKind(err)}), the connector is left as is`,
        );
      }
    }

    const summary =
      `Base URL secrets: secrets of ${moved.length} connector${moved.length === 1 ? '' : 's'} ` +
      `moved into encrypted variables${idsForLog(moved)}; ` +
      `${leftAsIs.length} left as is${idsForLog(leftAsIs)}; ` +
      `${failed.length} failed${idsForLog(failed)}`;
    if (failed.length > 0) this.logger.warn(summary);
    else this.logger.log(summary);
    return { moved, leftAsIs, failed };
  }

  /**
   * Merges `patch` into the connector's existing (decrypted) authConfig and
   * re-encrypts it, instead of replacing the whole object. Used by the OAuth
   * callback so storing the freshly-issued tokens does not drop static config
   * such as `authorizationUrl` and `scopes` (needed for later re-authorization).
   */
  async updateAuthConfigMerge(
    id: string,
    patch: Record<string, unknown>,
  ): Promise<Connector> {
    const connector = await this.findByIdInternal(id);
    const existing = connector.authConfig
      ? (JSON.parse(
          decrypt(connector.authConfig, this.encryptionKey),
        ) as Record<string, unknown>)
      : {};
    const merged = { ...existing, ...patch };
    const updated = await this.prisma.connector.update({
      where: { id },
      data: {
        authConfig: encrypt(JSON.stringify(merged), this.encryptionKey),
      },
    });
    // A new authorization or new client settings: a token cached from the
    // old ones, or the error the old refresh token got, no longer applies.
    this.oauth2TokenService?.forget(id);
    this.passedChecks.forget(id);
    await this.authStatus?.clear(id, { exceptRef: authCredentialRef(merged) });
    return updated;
  }

  /**
   * Store a complete authConfig the caller already merged (the Login → Token
   * settings, where a merge also removes fields). Clears a recorded
   * credential refusal that no longer applies, as updateAuthConfigMerge does.
   */
  async replaceAuthConfig(id: string, authConfig: Record<string, unknown>): Promise<Connector> {
    await this.findByIdInternal(id);
    const updated = await this.prisma.connector.update({
      where: { id },
      data: { authConfig: encrypt(JSON.stringify(authConfig), this.encryptionKey) },
    });
    await this.authStatus?.clear(id, { exceptRef: authCredentialRef(authConfig) });
    return updated;
  }

  /**
   * Switch whose credential the connector's calls carry (user-credential.util).
   *
   * To USER, the connector's own tokens are removed in the same write: they
   * belong to whoever authorized it and would otherwise sit there, unused but
   * one setting away from being sent for everyone. Back to SHARED, every
   * user's own sign-in is removed: nothing uses it any more, and the
   * connector needs one authorization of its own again.
   */
  /**
   * What a switch of the credential scope writes. Nothing is stored here.
   * With `wanted` (per-user variables) it empties the connector's own values
   * of them and makes sure they are stored nowhere else, and throws when that
   * cannot be guaranteed (user-variable-switch.util).
   */
  private scopeChange(
    connector: Connector,
    scope: 'SHARED' | 'USER',
    wanted: string[],
    /** Keep the connector's own values of `wanted` for callers without theirs (off unless asked for). */
    sharedFallback = false,
  ): Prisma.ConnectorUpdateInput {
    // Read only on the way to per-user. Back to shared must work whatever is
    // stored (an auth config that cannot be decrypted, a lapsed licence).
    let client: Record<string, unknown> | null =
      scope === 'USER' && connector.authConfig
        ? withoutUserTokens(JSON.parse(decrypt(connector.authConfig, this.encryptionKey)))
        : null;
    const data: Prisma.ConnectorUpdateInput = { credentialScope: scope };
    const config =
      connector.config && typeof connector.config === 'object' && !Array.isArray(connector.config)
        ? { ...(connector.config as Record<string, unknown>) }
        : {};
    if (wanted.length > 0) {
      const slug = config.adapterSlug;
      const planned = planUserVariableSwitch({
        names: wanted,
        authType: connector.authType,
        envVars: (connector.envVars as Record<string, string> | null) ?? {},
        authConfig: client,
        baseUrl: connector.baseUrl,
        headers: (connector.headers as Record<string, string> | null) ?? null,
        config,
        toolMappings: ((connector as { tools?: Array<{ endpointMapping: unknown }> }).tools ?? []).map(
          (tool) => tool.endpointMapping,
        ),
        adapter: typeof slug === 'string' ? getAdapter(slug) : null,
      });
      if ('error' in planned) throw new BadRequestException(planned.error);
      if (planned.plan.authConfig) client = planned.plan.authConfig;
      if (planned.plan.baseUrl !== undefined) data.baseUrl = planned.plan.baseUrl;
      if (planned.plan.headers) data.headers = planned.plan.headers;
      const stored = (connector.envVars as Record<string, string> | null) ?? {};
      // The plan empties them; an explicit shared fallback keeps the
      // connector's own values for callers who have not entered theirs.
      data.envVars = sharedFallback
        ? {
            ...planned.plan.envVars,
            ...Object.fromEntries(wanted.filter((n) => typeof stored[n] === 'string').map((n) => [n, stored[n]])),
          }
        : planned.plan.envVars;
      config[USER_VARIABLES_CONFIG_KEY] = wanted;
      if (sharedFallback) config[USER_VARIABLES_FALLBACK_CONFIG_KEY] = true;
      else delete config[USER_VARIABLES_FALLBACK_CONFIG_KEY];
      data.config = config as Prisma.InputJsonValue;
    } else if (USER_VARIABLES_CONFIG_KEY in config || USER_VARIABLES_FALLBACK_CONFIG_KEY in config) {
      delete config[USER_VARIABLES_CONFIG_KEY];
      delete config[USER_VARIABLES_FALLBACK_CONFIG_KEY];
      data.config = config as Prisma.InputJsonValue;
    }
    if (scope === 'USER' && client) data.authConfig = encrypt(JSON.stringify(client), this.encryptionKey);
    return data;
  }

  /**
   * The connector as a switch to per-user variables would store it, without
   * storing it: for testing the connection in that state first
   * (testConnection `as`). Throws what the switch itself would refuse.
   */
  async previewUserVariableSwitch(id: string, userVariables: readonly string[]): Promise<UserVariableSwitchPreview> {
    const connector = await this.findByIdInternal(id);
    // Without the fallback: the preview is what a user's own values are tested against.
    const data = this.scopeChange(connector, 'USER', [...userVariables]);
    return {
      credentialScope: 'USER',
      config: data.config as Prisma.JsonValue,
      envVars: data.envVars as Prisma.JsonValue,
      ...(typeof data.authConfig === 'string' ? { authConfig: data.authConfig } : {}),
      ...(typeof data.baseUrl === 'string' ? { baseUrl: data.baseUrl } : {}),
      ...(data.headers !== undefined ? { headers: data.headers as Prisma.JsonValue } : {}),
    };
  }

  async setCredentialScope(
    id: string,
    scope: 'SHARED' | 'USER',
    /**
     * `userVariables`: the variables each user enters for themselves, for a
     * connector that is not a browser OAuth2 one. The connector's own values
     * of them are emptied in the same write, for the reason its tokens are:
     * a call must never carry them for someone who has not entered their own.
     * The caller has checked the names (ConnectorsController).
     */
    options: {
      userVariables?: readonly string[];
      /**
       * With `userVariables`: callers without their own values use the
       * connector's (user-credential.util USER_VARIABLES_FALLBACK_CONFIG_KEY).
       * Off unless set; turning it off empties the connector's values again.
       */
      sharedFallback?: boolean;
      /** Who switched, for the security log. */
      actorUserId?: string;
    } = {},
  ): Promise<Connector> {
    const connector = await this.findByIdInternal(id);
    const wanted = scope === 'USER' ? [...(options.userVariables ?? [])] : [];
    const fallback = wanted.length > 0 && options.sharedFallback === true;
    const current = userVariableNames(connector.config);
    const sameVariables = wanted.length === current.length && wanted.every((name) => current.includes(name));
    const sameFallback = fallback === sharedFallbackEnabled(connector.config);
    if (connector.credentialScope === scope && sameVariables && sameFallback) return connector;

    let data: Prisma.ConnectorUpdateInput;
    if (connector.credentialScope === scope && sameVariables && wanted.length > 0) {
      // Only the shared fallback changes. On: the connector's values (empty
      // since the switch) are entered again through its variables. Off: they
      // are emptied, so no call carries them any more.
      const config = { ...((connector.config as Record<string, unknown> | null) ?? {}) };
      if (fallback) config[USER_VARIABLES_FALLBACK_CONFIG_KEY] = true;
      else delete config[USER_VARIABLES_FALLBACK_CONFIG_KEY];
      data = { config: config as Prisma.InputJsonValue };
      if (!fallback) {
        const envVars = { ...((connector.envVars as Record<string, string> | null) ?? {}) };
        for (const name of wanted) envVars[name] = '';
        data.envVars = envVars;
      }
    } else {
      data = this.scopeChange(connector, scope, wanted, fallback);
    }
    const updated = await this.prisma.connector.update({ where: { id }, data });
    this.oauth2TokenService?.forget(id);
    this.odataEngine?.forget(id);
    await this.authStatus?.clear(id);
    if (scope === 'SHARED') {
      await this.userCredentials?.removeAll(id, connector.organizationId, options.actorUserId);
    }
    this.logger.log(
      `Connector ${id}: credentials are now ${
        scope === 'USER'
          ? `per user${wanted.length > 0 ? ` (${wanted.length} variables${fallback ? ', shared fallback on' : ''})` : ''}`
          : 'shared'
      }`,
    );
    return updated;
  }

  /**
   * Adds variables to a connector, keeping the ones it has. Used when a
   * secret typed into a URL, header or tool is moved into a variable; the
   * column is encrypted at rest (env-vars-at-rest.ts).
   */
  async addEnvVars(id: string, vars: Record<string, string>): Promise<void> {
    if (Object.keys(vars).length === 0) return;
    // The caller has already written `{{NAME}}` into the tool it is about to
    // store, and the value exists nowhere else: losing it to a concurrent
    // save (two tools created in parallel, an edit of the variables) would
    // lose the secret. So the row is replaced only if it is unchanged since it
    // was read, a variable holding another value is never overwritten, and
    // variables that cannot be decrypted are never replaced by an empty set.
    for (let attempt = 0; attempt < 5; attempt++) {
      // Raw on purpose: what is stored, before the at-rest extension.
      const rows = await this.prisma.$queryRaw<Array<{ env_vars: unknown }>>`
        SELECT env_vars FROM connectors WHERE id = ${id}`;
      if (rows.length === 0) throw new NotFoundException(`Connector ${id} not found`);
      const stored = rows[0].env_vars;
      const current = openEnvVarsStrict(stored);
      if (current === null) {
        throw new InternalServerErrorException(
          "The connector's variables cannot be read (check ENCRYPTION_KEY). Nothing was saved.",
        );
      }
      for (const [name, value] of Object.entries(vars)) {
        if (Object.prototype.hasOwnProperty.call(current, name) && current[name] !== value) {
          throw new ConflictException(
            `The variable ${name} of this connector was changed at the same time. Nothing was saved; try again.`,
          );
        }
      }
      const next = JSON.stringify(sealEnvVars({ ...current, ...vars }));
      const updated =
        stored === null || stored === undefined
          ? await this.prisma.$executeRaw`
              UPDATE connectors SET env_vars = ${next}::jsonb, updated_at = now()
              WHERE id = ${id} AND (env_vars IS NULL OR env_vars = 'null'::jsonb)`
          : await this.prisma.$executeRaw`
              UPDATE connectors SET env_vars = ${next}::jsonb, updated_at = now()
              WHERE id = ${id} AND env_vars = ${JSON.stringify(stored)}::jsonb`;
      if (updated === 1) return;
    }
    throw new ConflictException('The connector was changed at the same time. Nothing was saved; try again.');
  }

  async remove(id: string): Promise<void> {
    const connector = await this.findById(id);
    const slug = (connector.config as { adapterSlug?: unknown } | null)?.adapterSlug;
    if (metaLoginFlavourOfSlug(slug)) {
      // Meta Platform Terms: Instagram data goes when the user deletes the
      // connector. Its tool-call log rows (with tool outputs) would cascade
      // with its tools anyway; delete them explicitly, in the same
      // transaction, so that keeps holding if the relation ever changes.
      // A busy connector has many log rows and its delete cascades further,
      // which can take longer than Prisma's default 5 s transaction timeout.
      await this.prisma.$transaction([
        this.prisma.toolInvocation.deleteMany({
          where: { connectorId: id, organizationId: connector.organizationId },
        }),
        this.prisma.connector.delete({ where: { id } }),
      ], CASCADE_DELETE_TRANSACTION);
      return;
    }
    await this.prisma.connector.delete({ where: { id } });
  }

  async testConnection(
    id: string,
    /**
     * Who tests: a connector with per-user credentials is tested with that
     * user's own sign-in. `userVariables` tests values the user has typed and
     * not saved yet (a connector with per-user variables), instead of the
     * stored ones.
     */
    options: {
      userId?: string;
      userVariables?: Record<string, string>;
      /**
       * Test the connector as it would be stored after a change that is not
       * written yet (previewUserVariableSwitch), instead of as it is.
       */
      as?: UserVariableSwitchPreview;
      /**
       * A user asked for this test and reads its answer (Test connection, the
       * check after a sign-in at the provider). A connector without a test
       * path then runs its adapter's setup check call instead of a GET on the
       * base URL, which many APIs refuse whatever the credentials are, and a
       * refusal is worded with the adapter's own advice.
       */
      interactive?: boolean;
      /**
       * The health check of all connectors, on every dashboard load. Runs the
       * same check call as an interactive test, but only one that cannot
       * write, and not again for a while once it passed (health-sweep.util).
       */
      sweep?: boolean;
    } = {},
  ): Promise<{
    ok: boolean;
    message: string;
    /** The provider's own error code, when its answer names one (interactive tests). */
    code?: string;
    /** Set when the credentials are not what the provider refused (interactive tests). */
    reason?: RefusalReason;
    /**
     * Coarse classification of the result so the UI can show useful state
     * (icon, hint, suggested fix) instead of treating every non-2xx as a
     * blanket failure.
     *
     *   ok           — 2xx response
     *   auth_failed  — 401 / 403: handshake reached the API, credentials rejected
     *   not_found    — 404: URL reachable but the healthcheck path doesn't exist;
     *                  also 400/405 at the bare base URL of a REST connector
     *                  that has no test path anywhere
     *   unreachable  — DNS/network/SSRF/timeout
     *   unsupported  — connector type with no test implementation yet
     *   error        — anything else (5xx, parse error, etc.)
     */
    kind?:
      | 'ok'
      | 'auth_failed'
      | 'not_found'
      | 'unreachable'
      | 'unsupported'
      | 'error';
    httpStatus?: number;
    suggestedFix?: { action: string; hostname?: string; url?: string };
  }> {
    const stored = await this.findById(id);
    const connector = options.as ? { ...stored, ...options.as } : stored;

    if (isUsageAnalyticsConnector(connector)) {
      return { ok: true, kind: 'ok', message: 'Usage Analytics needs no connection.' };
    }

    // File Search: the worker connects and lists the folder; this process never does.
    if ((connector.type as string) === 'FILE_SEARCH') {
      const cfg = (connector.config as { fileSearch?: unknown; fileShare?: boolean } | null) ?? {};
      if (cfg.fileShare) return { ok: true, kind: 'ok', message: 'File Share needs no connection.' };
      if (!this.filesWorker?.configured) {
        return { ok: false, kind: 'unsupported', message: 'The files worker is not configured (FILES_WORKER_URL).' };
      }
      try {
        const config = parseFileSearchConfig(cfg.fileSearch, {
          cloud: process.env.DEPLOYMENT_MODE === 'cloud',
          localRoots: localRootsFromEnv(),
          connectorName: connector.name,
        });
        const secrets = connector.authConfig ? pickSecrets(JSON.parse(decrypt(connector.authConfig, this.encryptionKey))) : {};
        const r = await this.filesWorker.test(config, secrets, { cloud: process.env.DEPLOYMENT_MODE === 'cloud' });
        return {
          ok: r.ok,
          kind: r.ok ? 'ok' : r.errorKind === 'auth' ? 'auth_failed' : r.errorKind === 'not_found' ? 'not_found' : 'unreachable',
          message: r.ok ? `Connection successful — ${r.rootEntries ?? 0} entries in the folder` : (r.message ?? 'The connection failed.'),
        };
      } catch (err) {
        return { ok: false, kind: 'error', message: (err as Error).message };
      }
    }

    // One key stored in both of two fields that must differ (Etsy) is told
    // here: the provider's refusal of it reads as "not approved yet".
    const adapterSlug = (connector.config as { adapterSlug?: unknown } | null)?.adapterSlug;
    const adapter = typeof adapterSlug === 'string' ? getAdapter(adapterSlug) : undefined;
    const same = adapter ? sameValueProblems(adapter, (connector.envVars as Record<string, unknown> | null) ?? {}) : {};
    if (Object.keys(same).length > 0) {
      return { ok: false, kind: 'auth_failed', message: describeFieldProblems(same) };
    }

    // The connector's own path, else its catalog adapter's, else "/".
    const healthcheck = resolveHealthcheckPath(connector);

    // An interactive test or a sweep of a connector without a test path: the
    // call the adapter declares as its check, when the connector still has
    // that tool.
    const check =
      (options.interactive || options.sweep) && adapter?.probe?.tool && connector.type === 'REST' && healthcheck.source === 'default'
        ? pickProbe(adapter)
        : null;
    const ownCheckTool = check
      ? (
          (connector as {
            tools?: Array<{ name: string; endpointMapping: unknown; parameters: unknown; useProxy?: boolean }>;
          }).tools ?? []
        ).find((t) => t.name === check.toolName)
      : undefined;
    const checkTool =
      ownCheckTool && adapter && options.sweep && !sweepMayRun(adapter, ownCheckTool) ? undefined : ownCheckTool;
    // What the check call is remembered under when it passes. Not for a
    // per-user connector: it passes for one user, not for the others.
    const checkSettings =
      checkTool && connector.credentialScope !== 'USER'
        ? checkedSettings(connector, this.readAuthConfig(connector.authConfig), checkTool.endpointMapping)
        : undefined;

    // The key of a test with values not stored yet; what engines cached under it is dropped afterwards.
    let oneOffKey: string | undefined;
    try {
      // Same substitution the tool path does, so Test connection exercises the
      // credentials the workspace actually has rather than the placeholders the
      // adapter shipped with.
      let envVars = (connector.envVars as Record<string, string> | null) || {};
      let credentialKey = connector.id;
      // Per-user variables (config.userVariables): the tester's own values,
      // or the ones just typed, in place of the connector's. Never the
      // connector's own value of such a variable.
      const userVariables = connector.credentialScope === 'USER' ? userVariableNames(connector.config) : [];
      if (userVariables.length > 0) {
        if (!this.userCredentials) {
          return { ok: false, kind: 'auth_failed', message: 'Per-user sign-in is not available on this server.' };
        }
        // A user's value never decides where the test connects to, and
        // never reaches a sign-in that is not one for per-user values.
        const storedAuthConfig = connector.authConfig
          ? JSON.parse(decrypt(connector.authConfig, this.encryptionKey))
          : undefined;
        const misplaced =
          userVariableEligibilityProblem({
            type: connector.type,
            authType: connector.authType,
            authConfig: storedAuthConfig,
            config: connector.config,
            webhookEnabled: connector.webhookEnabled,
          }) ?? userVariablePlacementProblem(userVariables, { ...connector, authConfig: storedAuthConfig });
        if (misplaced) return { ok: false, kind: 'error', message: misplaced };
        if (options.userVariables) {
          envVars = effectiveVariables(envVars, userVariables, options.userVariables);
          // A key of its own: nothing an engine cached for the values the
          // user had before may answer for the new ones.
          credentialKey = `${userCredentialKey(connector.id, options.userId ?? 'unsaved')}:check:${randomUUID()}`;
          oneOffKey = credentialKey;
        } else {
          try {
            const own = await this.userCredentials.variablesForCall({
              connectorId: connector.id,
              connectorName: connector.name,
              organizationId: connector.organizationId,
              userId: options.userId,
              userVariables,
              sharedFallback: sharedFallbackValues(connector.config, connector.envVars, userVariables),
            });
            envVars = effectiveVariables(envVars, userVariables, own.userVars);
            credentialKey = own.credentialKey;
          } catch (err: any) {
            if (err instanceof UserCredentialError) return { ok: false, kind: 'auth_failed', message: err.message };
            throw err;
          }
        }
      }
      let storedAuth: Record<string, unknown> | undefined = connector.authConfig
        ? interpolateDeep(JSON.parse(decrypt(connector.authConfig, this.encryptionKey)), envVars)
        : undefined;
      if (connector.credentialScope === 'USER' && userVariables.length === 0) {
        if (!this.userCredentials) {
          return { ok: false, kind: 'auth_failed', message: 'Per-user sign-in is not available on this server.' };
        }
        try {
          const resolved = await this.userCredentials.resolveForCall({
            connectorId: credentialKey,
            connectorName: connector.name,
            organizationId: connector.organizationId,
            userId: options.userId,
            connectorAuthConfig: storedAuth,
          });
          storedAuth = resolved.authConfig;
          credentialKey = resolved.credentialKey;
        } catch (err: any) {
          if (err instanceof UserCredentialError) return { ok: false, kind: 'auth_failed', message: err.message };
          throw err;
        }
      }
      const authConfig = withTokenRenewal(connector.authType, storedAuth, connector.config, envVars);
      const baseUrl = interpolateDeep(connector.baseUrl, envVars);
      const headers = withCatalogUserAgent(
        interpolateDeep((connector.headers as Record<string, string>) || undefined, envVars),
        connector.config,
      );
      // Masked in the engines' log lines (a user's own values included).
      const logSecrets = connectorSecretValues({ ...connector, envVars });

      // A connector whose credentials were never filled in would otherwise send
      // "{{MY_TOKEN}}" upstream and report the vendor's complaint about it,
      // which tells the operator nothing about what to fix.
      assertNoUnresolvedPlaceholders(
        { baseUrl, headers, authConfig },
        `the "${connector.name}" connector`,
        connectorPageUrl(connector.id),
      );
      assertAbsoluteBaseUrl(
        {
          baseUrl,
          connectorType: connector.type,
          template: connector.baseUrl,
          envVars,
        },
        `the "${connector.name}" connector`,
      );

      switch (connector.type) {
        case 'REST': {
          if (check && checkTool && adapter) {
            const passedAt = options.sweep && checkSettings ? this.passedChecks.passedAt(id, checkSettings) : null;
            if (passedAt !== null) return { ok: true, kind: 'ok', message: passedEarlierMessage(passedAt) };
            // Forgotten first, so a check that fails in any way leaves nothing.
            this.passedChecks.forget(id);
            const answer = await this.executeConnectorCall(
              connector,
              checkTool.endpointMapping as Parameters<ConnectorsService['executeConnectorCall']>[1],
              check.params,
              check.toolName,
              checkTool.parameters,
              { useProxy: checkTool.useProxy === true, userId: options.userId },
            );
            const refused = probeResultFailure(adapter, answer);
            if (refused) return { ok: false, kind: testKind(refused.kind), message: refused.message };
            if (checkSettings) this.passedChecks.remember(id, checkSettings);
            break;
          }
          // The configured healthcheckPath (auto-detected on OpenAPI import,
          // set by the user, or copied from the catalog), else the catalog
          // adapter's current one, else "/". Many APIs have no handler at
          // "/" and answer 400, 404 or 405 there; classifyTestError reports
          // that as a missing test path, not as a broken connector.
          const path = healthcheck.path;
          await this.restEngine.execute(
            {
              baseUrl,
              authType: connector.authType,
              authConfig,
              headers,
              // Without it an OAuth2 refresh here was never saved: the
              // provider rotated the refresh token, the connector kept the
              // spent one, and its next refresh was refused as revoked.
              connectorId: credentialKey,
              errorWhen: connectorErrorWhen(connector.config),
              largeIntegers: connectorLargeIntegers(connector.config),
              logSecrets,
            },
            { method: 'GET', path },
            {},
          );
          break;
        }
        case 'GRPC':
          if (!this.grpcEngine) throw new Error('The gRPC engine is not available.');
          await this.grpcEngine.testConnection({ baseUrl, headers, authType: connector.authType, authConfig });
          return { ok: true, kind: 'ok', message: 'gRPC channel ready. No application method was called.' };
        case 'GRAPHQL':
          await this.graphqlEngine.execute(
            {
              baseUrl,
              authType: connector.authType,
              authConfig,
              headers,
              connectorId: credentialKey,
              logSecrets,
            },
            { method: 'query', path: '{ __typename }' },
            {},
          );
          break;
        case 'DATABASE':
          // The interpolated URL, as on a tool call: a connection string
          // written with {{VAR}} tests the way it runs.
          await this.databaseEngine.testConnection({
            baseUrl,
            authType: connector.authType,
            authConfig,
          });
          break;
        case 'ODATA': {
          if (!this.odataEngine) throw new Error('The OData engine is not available.');
          const settings = interpolateDeep(
            (connector.config as { odata?: Record<string, unknown> } | null)?.odata,
            envVars,
          );
          const isSap = !!settings?.sap || !!settings?.sapClient;
          const out = (await this.odataEngine.execute(
            { baseUrl, authType: connector.authType, authConfig, headers, connectorId: credentialKey },
            { method: isSap ? 'odata_list_services' : 'odata_describe_service', path: '' },
            {},
            settings,
          )) as { total?: number; entitySets?: unknown[] };
          return {
            ok: true,
            kind: 'ok',
            message: isSap
              ? `Connection successful — the SAP service catalog lists ${out.total ?? 0} services`
              : `Connection successful — the service has ${out.entitySets?.length ?? 0} entity sets`,
          };
        }
        case 'EMAIL': {
          if (!this.emailEngine) throw new Error('The email engine is not available.');
          try {
            const out = await this.emailEngine.testConnection(
              { authConfig, baseUrl },
              interpolateDeep((connector.config as { email?: unknown } | null)?.email, envVars),
            );
            return {
              ok: true,
              kind: 'ok',
              message:
                `Connection successful — IMAP login accepted, ${out.folders} folders` +
                (out.smtp === 'ok'
                  ? '; SMTP login accepted'
                  : out.smtp === 'blocked'
                    ? `; SMTP not reachable: ${out.smtpMessage}`
                    : '; no SMTP server set, so sending is off'),
            };
          } catch (err) {
            if (!(err instanceof EmailConnectorError)) throw err;
            const kind =
              err.kind === 'auth_failed' || err.kind === 'unreachable' || err.kind === 'not_found'
                ? err.kind
                : 'error';
            return { ok: false, kind, message: err.message };
          }
        }
        case 'SOAP':
          // specUrl is used as stored, as the engine uses it.
          return await this.testSoapConnection(connector.specUrl || undefined, baseUrl);
        case 'MCP': {
          const tools = await this.mcpClientEngine.listTools({
            baseUrl,
            authType: connector.authType,
            authConfig,
            headers,
            connectorId: credentialKey,
            mcpPath: mcpPathOf(connector.config),
            logSecrets,
          });
          return {
            ok: true,
            kind: 'ok',
            message: `Connection successful — found ${tools.length} tools on remote MCP server`,
          };
        }
        default:
          return {
            ok: true,
            kind: 'unsupported',
            message: `Connection type ${connector.type} — test not yet implemented`,
          };
      }
      return { ok: true, kind: 'ok', message: 'Connection successful' };
    } catch (error: any) {
      // Only a REST test sends a request to the healthcheck path. GraphQL and
      // the other types never read it, so "set a test path" would be wrong
      // advice there and could hide a real credential error behind it.
      const baseUrlOnly = connector.type === 'REST' && healthcheck.source === 'default';
      // An error answer the adapter lists as proof that the credentials work:
      // the API checked them, then refused the test path itself (Odoo's
      // documentation route to a user who is not an administrator).
      if (connector.type === 'REST') {
        const accepted = acceptedTestAnswer(error, connectorHealthcheckOkWhen(connector.config));
        if (accepted) {
          return {
            ok: true,
            kind: 'ok',
            httpStatus: accepted.status,
            message:
              'Connection successful: the API accepted the credentials. ' +
              (accepted.note?.trim() ||
                `It answered HTTP ${accepted.status} to the test request, which this connector reads as a refusal of the test path only.`),
          };
        }
      }
      if (checkTool && adapter && probePassesOnStatus(adapter, errorStatus(error))) {
        if (checkSettings) this.passedChecks.remember(id, checkSettings);
        return { ok: true, kind: 'ok', message: 'Connection successful' };
      }
      const result = this.classifyTestError(error, healthcheck.path, baseUrlOnly);
      return (options.interactive || checkTool) && adapter
        ? this.withAdapterAdvice(result, error, { adapter, connector, checkTool })
        : result;
    } finally {
      if (oneOffKey) {
        this.odataEngine?.forget(oneOffKey);
        this.oauth2TokenService?.forget(oneOffKey);
      }
    }
  }

  /**
   * The tools a remote MCP server offers right now, as tool definitions ready
   * to store. The catalog's MCP adapters call this at install, so a workspace
   * gets the tools its own server version has rather than the catalog's copy.
   * Throws what the server or the transport threw.
   */
  async discoverRemoteMcpTools(connector: {
    id?: string;
    name: string;
    baseUrl: string;
    authType: string;
    authConfig: string | null;
    headers: unknown;
    envVars: unknown;
    config?: unknown;
  }): Promise<DiscoveredMcpTool[]> {
    const envVars = (connector.envVars as Record<string, string> | null) || {};
    const authConfig = connector.authConfig
      ? interpolateDeep(JSON.parse(decrypt(connector.authConfig, this.encryptionKey)), envVars)
      : undefined;
    const baseUrl = interpolateDeep(connector.baseUrl, envVars);
    const headers = interpolateDeep(
      (connector.headers as Record<string, string>) || undefined,
      envVars,
    );
    assertNoUnresolvedPlaceholders(
      { baseUrl, headers, authConfig },
      `the "${connector.name}" connector`,
    );
    const mcpPath = mcpPathOf(connector.config);
    const remote = await this.mcpClientEngine.listTools({
      baseUrl,
      authType: connector.authType,
      authConfig,
      headers,
      connectorId: connector.id,
      mcpPath,
      logSecrets: connectorSecretValues(connector),
    });
    return remote.map((rt) => ({
      name: rt.name,
      description: rt.description || `MCP tool: ${rt.name}`,
      parameters: (rt.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} },
      // '/mcp' is the historical default that resolveMcpEndpointUrl() treats
      // as unset, so the path in the connector's base URL is used (#501). A
      // connector whose server sits at the root of its host sets config.mcpPath.
      endpointMapping: { method: rt.name, path: mcpPath ?? '/mcp' },
      outputSchema: (rt.outputSchema as Record<string, unknown>) ?? null,
      annotations: (rt.annotations as Record<string, unknown>) ?? null,
    }));
  }

  /**
   * Test a SOAP connector by reading its WSDL through the guarded path and
   * cache a tool call uses: specUrl, else the base URL and, when that is not
   * a WSDL and has no query string, the base URL with `?wsdl` (WCF, JAX-WS).
   * No operation is called, since any of them may change data, so the
   * credentials are not checked; the WSDL is read without them, as an
   * import reads it.
   *
   * This also feeds the health check, which only looks at `ok`. Many
   * connectors have the service address as base URL and work without a
   * WSDL (their tools carry what they need), so a service that answers over
   * HTTP below 500 is reported ok even when no WSDL could be read there.
   * Only an unreachable service (DNS, connection, timeout, TLS, SSRF block)
   * or a server error (HTTP 500 and above) is not ok.
   */
  private async testSoapConnection(
    specUrl: string | undefined,
    baseUrl: string,
  ): Promise<Awaited<ReturnType<ConnectorsService['testConnection']>>> {
    const notChecked =
      'No operation was called, so the credentials (HTTP Basic, WS-Security, ...) were not checked.';
    const candidates = [specUrl ?? baseUrl];
    if (!specUrl && !hasQueryString(baseUrl)) candidates.push(`${baseUrl}?wsdl`);

    const failures: WsdlReadError[] = [];
    for (const [index, wsdlUrl] of candidates.entries()) {
      try {
        const wsdl = await this.soapEngine.inspectWsdl(wsdlUrl);
        if (wsdl.operations === 0) {
          return {
            ok: true,
            kind: 'ok',
            message: `The WSDL at ${wsdlUrlForLog(wsdlUrl)} was read, but it declares no SOAP operations. ${notChecked}`,
          };
        }
        const soap12 = wsdl.soap12Ports > 0 ? `, ${wsdl.soap12Ports} of them SOAP 1.2` : '';
        const where =
          index > 0
            ? ` The WSDL was found at the base URL with ?wsdl: set it as the connector's WSDL URL to import tools from it.`
            : '';
        return {
          ok: true,
          kind: 'ok',
          message:
            `WSDL read: ${wsdl.operations} operation${wsdl.operations === 1 ? '' : 's'} on ` +
            `${wsdl.ports} port${wsdl.ports === 1 ? '' : 's'}${soap12}.${where} ${notChecked}`,
        };
      } catch (error: any) {
        if (!(error instanceof WsdlReadError)) throw error;
        failures.push(error);
        // A host that cannot be reached will not be reached with ?wsdl either.
        if (!error.reachedServer) break;
      }
    }

    const where = wsdlUrlForLog(candidates[0]);
    const triedWsdl = failures.length > 1 ? ' (also with ?wsdl)' : '';
    // The service answered: report it reachable, with what was found.
    const answered = failures.find((f) => f.reachedServer && !(f.status && f.status >= 500));
    if (answered) {
      const refused = failures.find((f) => f.status === 401 || f.status === 403);
      if (refused) {
        return {
          ok: true,
          kind: 'ok',
          httpStatus: refused.status,
          message:
            `The service at ${where} answered, but refused the WSDL download with HTTP ${refused.status}${triedWsdl}. ` +
            "AnythingMCP reads the WSDL without the connector's credentials; a WSDL that requires them " +
            `cannot be downloaded. ${notChecked}`,
        };
      }
      const answer = answered.status ? `HTTP ${answered.status}` : `a document that is not a WSDL (${answered.message})`;
      return {
        ok: true,
        kind: 'ok',
        ...(answered.status ? { httpStatus: answered.status } : {}),
        message:
          `The service at ${where} answered with ${answer}, but no WSDL could be read there${triedWsdl}. ` +
          (specUrl
            ? "Check the connector's WSDL URL to import or refresh tools. "
            : "Set the connector's WSDL URL to import or refresh tools. ") +
          notChecked,
      };
    }

    const [first] = failures;
    if (first.status) {
      return {
        ok: false,
        kind: 'error',
        httpStatus: first.status,
        message: `The service at ${where} answered with HTTP ${first.status}: a server error. No WSDL could be read.`,
      };
    }
    // DNS, connection, timeout, TLS and SSRF errors, classified like any
    // other connector's.
    const result = this.classifyTestError(first, '/');
    return { ...result, message: `The service at ${where} could not be reached: ${result.message}` };
  }

  /**
   * A failed test in the words of the setup check: the adapter's own hint for
   * what the provider answered, then the start of that answer. A refusal by
   * the provider's IP allow-list or a missing permission is told apart from a
   * wrong key, which `classifyTestError` cannot do (it sees a 401 or 403).
   */
  private withAdapterAdvice(
    result: ReturnType<ConnectorsService['classifyTestError']>,
    error: any,
    ctx: {
      adapter: AdapterDefinition;
      connector: Connector;
      /** The adapter's check call, when the test ran it instead of a test path. */
      checkTool?: { useProxy?: boolean };
    },
  ): ReturnType<ConnectorsService['classifyTestError']> & { code?: string; reason?: RefusalReason } {
    // Nothing was refused by the API itself: no answer, a blocked address, or
    // a login that failed before the call and says so.
    if (result.suggestedFix || result.kind === 'unreachable' || isLoginRequestError(error)) return result;
    const { adapter, connector, checkTool } = ctx;
    const status = errorStatus(error);
    // An error answer can quote the request: no stored secret goes to the page.
    const secrets = Object.fromEntries(this.storedSecrets(connector).map((value, i) => [String(i), value]));
    const mask = (text: string) => withoutTypedValues(text, secrets);
    const upstream = mask(withResponseExcerpt(String(error?.message ?? error ?? 'unknown error'), error)).slice(0, 400);
    const classified = classifyToolExecutionError({ status, authType: connector.authType, message: upstream });
    const advice = failureAdvice({
      verifyHints: adapter.verifyHints,
      status,
      kind: classified.kind,
      text: `${upstream}\n${mask(rawResponseText(error))}`,
      ips: egressIps(),
      cloud: process.env.DEPLOYMENT_MODE === 'cloud',
      usedProxy: checkTool?.useProxy === true,
    });
    const said = {
      ...(advice.code ? { code: advice.code } : {}),
      ...(advice.reason ? { reason: advice.reason } : {}),
    };
    // The hints are written for the adapter's check call. On a test path only
    // a refusal means the same thing there; a 404 is about the path.
    const applies = !!checkTool || advice.byCode || !!advice.reason || status === 401 || status === 403;
    if (!applies || (!checkTool && !advice.hint)) return { ...result, ...said };
    const hint =
      advice.hint ??
      (typeof error?.hint === 'string' && error.hint ? error.hint : undefined) ??
      // Meta's 400 for a refused token.
      (result.kind === 'auth_failed' && classified.kind !== 'auth_failed' ? result.message : classified.hint);
    return {
      ...result,
      kind: result.kind === 'auth_failed' ? result.kind : checkTool ? testKind(classified.kind) : result.kind,
      message: `${hint} (${trimTrailingDotsAndSpace(upstream)})`,
      ...said,
    };
  }

  /** The secret values stored on a connector: its secret variables and what its auth settings hold. */
  private storedSecrets(connector: Connector): string[] {
    const values = connectorSecretValues(connector);
    if (!connector.authConfig) return values;
    try {
      const auth = JSON.parse(decrypt(connector.authConfig, this.encryptionKey)) as Record<string, unknown>;
      for (const [name, value] of Object.entries(auth)) {
        if (typeof value === 'string' && value.length >= 8 && !value.includes('{{') && isSecretName(name)) values.push(value);
      }
    } catch {
      // Unreadable settings: the test failed on them already.
    }
    return values;
  }

  private classifyTestError(
    error: any,
    healthcheckPath: string,
    /** No test path is set anywhere: the request went to the base URL itself. */
    baseUrlOnly = false,
  ): {
    ok: false;
    message: string;
    kind: NonNullable<Awaited<ReturnType<typeof this.testConnection>>['kind']>;
    httpStatus?: number;
    suggestedFix?: { action: string; hostname?: string; url?: string };
  } {
    // A 200 whose body the connector's errorWhen rules read as an error. Its
    // status is the one the rule assigned, not an HTTP one, so it is not
    // reported as httpStatus.
    if (error instanceof ResponseBodyError) {
      const auth = error.status === 401 || error.status === 403;
      return { ok: false, kind: auth ? 'auth_failed' : 'error', message: error.message };
    }

    // HTTP responses (axios)
    const status: number | undefined = error?.response?.status;
    // The Login → Token login failed: the healthcheck was never sent, so the
    // result names the login and its answer, not the healthcheck path.
    if (isLoginRequestError(error)) {
      const kind =
        status === 401 || status === 403
          ? 'auth_failed'
          : status === 404 || status === 405
            ? 'not_found'
            : status === undefined && /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout|SSRF guard/i.test(String(error?.message ?? ''))
              ? 'unreachable'
              : 'error';
      return {
        ok: false,
        kind,
        ...(typeof status === 'number' ? { httpStatus: status } : {}),
        message: [error.message, error.hint].filter((v) => typeof v === 'string' && v).join(' '),
      };
    }
    if (status === 401 || status === 403) {
      return {
        ok: false,
        kind: 'auth_failed',
        httpStatus: status,
        message:
          'Auth handshake reached the API, but the credentials were rejected. Update authConfig and retry.' +
          // A Login → Token header that replaced a connector header says so.
          (typeof error?.hint === 'string' && error.hint ? ` ${error.hint}` : ''),
      };
    }
    // Meta's Graph API answers a refused or expired token with HTTP 400
    // (error code 190; 10 and 200-299 are missing permissions), not 401.
    if (status === 400 && isTokenRefusalBody(error?.response?.data)) {
      return {
        ok: false,
        kind: 'auth_failed',
        httpStatus: status,
        message: 'The API rejected the access token or one of its permissions. Authorize again or update the token, then retry.',
      };
    }
    // No test path anywhere, so the request went to the bare base URL. Plenty
    // of APIs have nothing there and answer 400 (Meta's Graph API:
    // "Unsupported get request"), 404 or 405 whatever the credentials are.
    // That is a missing test path, not a broken connector.
    if (baseUrlOnly && (status === 400 || status === 404 || status === 405)) {
      return {
        ok: false,
        kind: 'not_found',
        httpStatus: status,
        message:
          `The API answered HTTP ${status} at its base URL, which has no endpoint to test; ` +
          'this does not show whether the credentials work. Set Connector.healthcheckPath to an ' +
          'endpoint that only reads (e.g. /me or /health) and test again.',
      };
    }
    if (status === 404) {
      return {
        ok: false,
        kind: 'not_found',
        httpStatus: status,
        message:
          `Healthcheck path "${healthcheckPath}" returned 404. ` +
          'If the API has no root handler, set Connector.healthcheckPath to an existing endpoint (e.g. /health).',
      };
    }
    if (typeof status === 'number') {
      return {
        ok: false,
        kind: 'error',
        httpStatus: status,
        message: `Healthcheck path "${healthcheckPath}" returned HTTP ${status}.`,
      };
    }

    // Network-layer errors (DNS, ECONNREFUSED, SSRF guard, timeout)
    const msg = String(error?.message || '');

    // Specifically: SSRF guard blocked an internal host. Attach a fix hint so
    // the UI can deep-link to the admin allowlist page. This covers every
    // blocked-host variant, not just the DNS one — a private IP, 'localhost'
    // and an unresolvable Docker service name are all fixed by allowlisting,
    // and MCP bridges to a server on the local network hit exactly those.
    // Not in cloud: the allowlist there belongs to the operator (see
    // SiteSettingsController), so the hint would point at a page that is gone.
    const ssrfHostname =
      process.env.DEPLOYMENT_MODE === 'cloud' ? undefined : extractSsrfBlockedHostname(msg);
    if (ssrfHostname) {
      return {
        ok: false,
        kind: 'unreachable',
        message: msg,
        suggestedFix: {
          action: 'add-to-ssrf-allowlist',
          hostname: ssrfHostname,
          url: '/settings/admin#ssrf',
        },
      };
    }

    if (
      /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout|SSRF guard/i.test(
        msg,
      )
    ) {
      return {
        ok: false,
        kind: 'unreachable',
        message: msg || 'Network error',
      };
    }
    return { ok: false, kind: 'error', message: msg || 'Connection failed' };
  }

  async executeConnectorCall(
    connector: Connector,
    endpointMapping: {
      method: string;
      path: string;
      queryParams?: Record<string, unknown>;
      bodyMapping?: Record<string, unknown>;
      headers?: Record<string, string>;
      staticResponse?: string;
      staticResponses?: Record<string, unknown>;
      topicParam?: string;
    },
    params: Record<string, unknown>,
    /** Names the tool in the missing-variable error, as the MCP path does. */
    toolName?: string,
    /**
     * The tool's JSON-Schema parameters. Their defaults are filled in after
     * the env vars, in the same order as a real MCP call.
     */
    parameters?: unknown,
    /**
     * `useProxy`: the tool asked for the outbound proxy (mcp_tools.use_proxy),
     * as an MCP call honours it. Without this the setup check and "Run Test"
     * went direct and failed for vendors that refuse our servers' address
     * (Uzum Market, 12 Oct 2026) while real calls would have worked.
     *
     * `userId`: who runs it. A connector with per-user credentials runs with
     * that user's own sign-in, as their MCP calls do, and refuses without one.
     */
    options: { useProxy?: boolean; userId?: string; responseMapping?: { render?: unknown } } = {},
  ): Promise<unknown> {
    // Per-user variables (config.userVariables): the caller's own values in
    // place of the connector's, as on a call through MCP (DynamicMcpTools),
    // and nothing sent when the caller has none or the connector no longer
    // refers to the variable.
    const userVariables = connector.credentialScope === 'USER' ? userVariableNames(connector.config) : [];
    let ownVariables: { userVars: Record<string, string>; credentialKey: string } | undefined;
    if (userVariables.length > 0) {
      if (!this.userCredentials) {
        throw new Error('Per-user sign-in is not available on this server. No request was sent to the API.');
      }
      const asStored = {
        baseUrl: connector.baseUrl,
        headers: connector.headers,
        authConfig: connector.authConfig ? JSON.parse(decrypt(connector.authConfig, this.encryptionKey)) : undefined,
        config: connector.config,
      };
      const unused = unreferencedUserVariables(
        userVariables,
        asStored,
        [
          endpointMapping,
          ...((connector as { tools?: Array<{ endpointMapping: unknown }> }).tools ?? []).map((t) => t.endpointMapping),
        ],
      );
      if (unused.length > 0) {
        throw new Error(
          `The connector "${connector.name.slice(0, 80)}" asks every user for their own ${unused.join(', ')}, ` +
            'but no longer uses it. No request was sent to the API. Put the variable back where the credential ' +
            'goes, or switch the connector back to a shared sign-in.',
        );
      }
      const misplaced =
        userVariableEligibilityProblem({
          type: connector.type,
          authType: connector.authType,
          authConfig: asStored.authConfig,
          config: connector.config,
          webhookEnabled: connector.webhookEnabled,
        }) ?? userVariablePlacementProblem(userVariables, asStored, [endpointMapping]);
      if (misplaced) {
        throw new Error(
          `${misplaced} No request was sent to the API. Change the connector, or switch it back to a shared sign-in.`,
        );
      }
      ownVariables = await this.userCredentials.variablesForCall({
        connectorId: connector.id,
        connectorName: connector.name,
        organizationId: connector.organizationId,
        userId: options.userId,
        userVariables,
        sharedFallback: sharedFallbackValues(connector.config, connector.envVars, userVariables),
      });
    }
    // Inject env vars as parameter defaults
    const envVars = ownVariables
      ? effectiveVariables(connector.envVars as Record<string, string> | null, userVariables, ownVariables.userVars)
      : (connector.envVars as Record<string, string> | undefined);
    // Only declared request fields can become remote MCP or gRPC arguments.
    const injected =
      envVars && (connector.type === 'MCP' || connector.type === 'GRPC')
        ? envVarsForMcpTool(envVars, parameters)
        : envVars;
    const withEnv = injected
      ? { ...params, ...Object.fromEntries(
          Object.entries(injected).filter(([k]) => params[k] === undefined),
        ) }
      : params;
    // A parameter left out takes the variable the tool names for it (envDefaults),
    // and one limited to a variable's list (envAllowlist) is filled or refused.
    const mergedParams = applySchemaDefaults(
      parameters,
      applyEnvAllowlist(endpointMapping, applyEnvDefaults(endpointMapping, withEnv, envVars), envVars),
    );
    // Refused before sending, as on a real call (DynamicMcpTools).
    const missingDefault = missingRequiredDefault(
      (connector.config as { adapterSlug?: string } | null | undefined)?.adapterSlug,
      endpointMapping,
      mergedParams,
    );
    if (missingDefault) throw missingDefault;

    // Static response tools — return text immediately without engine dispatch.
    //
    // The `method` alone decides this, not `method && staticResponse`. With the
    // old `&&`, a static tool whose staticResponse was missing fell through to
    // the engine below, which built a URL from an endpointMapping that has no
    // `path` and died with "Cannot read properties of undefined (reading
    // 'replace')" — a message naming neither the tool nor the real problem.
    // api-football's af_analysis_playbook spent six weeks failing that way.
    if (endpointMapping.method === 'static') {
      return { text: renderStaticResponse(endpointMapping, params) };
    }

    // Resolve {{VAR}} at call time, exactly as DynamicMcpTools does, then
    // refuse to send what is left. This path (the in-app "Run Test" and the
    // install probe) used to skip both, so a connector installed without its
    // base-URL variable failed with "SSRF guard: invalid URL
    // '{{SUBSTACK_PUBLICATION_URL}}/api/v1/posts'", which names neither the
    // variable nor the fix — and a variable filled in after install was
    // never picked up here at all.
    const resolveVars = { reservedPrefix: CALLER_CONTEXT_PREFIX };
    let authConfig: Record<string, unknown> | undefined = connector.authConfig
      ? interpolateDeep(
          JSON.parse(decrypt(connector.authConfig, this.encryptionKey)),
          envVars ?? {},
          resolveVars,
        )
      : undefined;
    let credentialKey: string | undefined = ownVariables?.credentialKey;
    if (connector.credentialScope === 'USER' && !ownVariables) {
      if (!this.userCredentials) {
        throw new Error('Per-user sign-in is not available on this server. No request was sent to the API.');
      }
      const resolved = await this.userCredentials.resolveForCall({
        connectorId: connector.id,
        connectorName: connector.name,
        organizationId: connector.organizationId,
        userId: options.userId,
        connectorAuthConfig: authConfig,
      });
      authConfig = resolved.authConfig;
      credentialKey = resolved.credentialKey;
    }
    // Table-name variables of a DATABASE connector (config.sqlIdentifierVars)
    // are checked before they become SQL text, exactly as DynamicMcpTools does.
    if ((connector.type as string) === 'DATABASE') {
      assertSafeSqlIdentifierVars(
        (connector.config as { sqlIdentifierVars?: unknown } | null)?.sqlIdentifierVars,
        endpointMapping.path,
        envVars ?? {},
      );
    }
    const { config: resolved, endpointMapping: resolvedMapping } =
      interpolateConnectorConfig(
        {
          baseUrl: connector.baseUrl,
          headers: (connector.headers as Record<string, string>) ?? undefined,
        },
        endpointMapping,
        envVars ?? {},
        resolveVars,
      );
    assertNoUnresolvedPlaceholders(
      {
        baseUrl: resolved.baseUrl,
        path: resolvedMapping.path,
        queryParams: resolvedMapping.queryParams,
        headers: resolved.headers,
        authConfig,
        body: {
          template: resolvedMapping.bodyTemplate,
          mapping: resolvedMapping.bodyMapping,
          headers: resolvedMapping.headers,
        },
      },
      toolName ? `the connector behind ${toolName}` : `the "${connector.name}" connector`,
      connectorPageUrl(connector.id),
    );
    // Arguments an MCP bridge sends with every call (mcpFixedArguments), as
    // on a real call (DynamicMcpTools).
    const mcpFixedArguments =
      connector.type === 'MCP' ? resolveMcpFixedArguments(connector.config, envVars) : undefined;
    if (mcpFixedArguments) {
      assertNoUnresolvedPlaceholders(
        { body: mcpFixedArguments },
        toolName ? `the connector behind ${toolName}` : `the "${connector.name}" connector`,
        connectorPageUrl(connector.id),
      );
    }
    assertAbsoluteBaseUrl(
      {
        baseUrl: resolved.baseUrl,
        connectorType: connector.type,
        template: connector.baseUrl,
        envVars,
      },
      toolName ? `the connector behind ${toolName}` : `the "${connector.name}" connector`,
    );
    endpointMapping = { ...endpointMapping, ...resolvedMapping };

    const config = {
      baseUrl: resolved.baseUrl,
      authType: connector.authType,
      authConfig: withTokenRenewal(connector.authType, authConfig, connector.config, envVars),
      headers: withCatalogUserAgent(resolved.headers as Record<string, string>, connector.config) as Record<string, string>,
      specUrl: connector.specUrl ?? undefined,
      connectorId: credentialKey ?? connector.id,
      errorWhen: connectorErrorWhen(connector.config),
      largeIntegers: connectorLargeIntegers(connector.config),
      // The caller's own values included, when the connector asks for them.
      logSecrets: connectorSecretValues({ ...connector, envVars }),
      // Lets the test run take an uploaded file (amcp-file:) of this workspace.
      organizationId: connector.organizationId,
      ...(options.useProxy && process.env.CONNECTOR_PROXY_URL
        ? { proxyUrl: process.env.CONNECTOR_PROXY_URL }
        : {}),
      ...(mcpFixedArguments ? { fixedArguments: mcpFixedArguments } : {}),
    };

    if (
      (connector.type as string) === 'ODATA' ||
      (connector.type === 'REST' && isODataBuiltinMethod(endpointMapping.method))
    ) {
      if (!this.odataEngine) throw new Error('The OData engine is not available.');
      return this.odataEngine.execute(
        config,
        endpointMapping,
        mergedParams,
        interpolateDeep((connector.config as any)?.odata, envVars ?? {}),
      );
    }

    if ((connector.type as string) === 'EMAIL') {
      if (!this.emailEngine) throw new Error('The email engine is not available.');
      return this.emailEngine.execute(
        { authConfig: config.authConfig, baseUrl: config.baseUrl },
        endpointMapping,
        mergedParams,
        // Catalog installs keep {{VAR}} in config.email, resolved per call.
        interpolateDeep((connector.config as { email?: unknown } | null)?.email, envVars ?? {}),
      );
    }

    switch (connector.type) {
      case 'REST': {
        if (options.responseMapping?.render !== undefined && options.responseMapping.render !== null) {
          return this.restEngine.execute(config, endpointMapping, mergedParams, options.responseMapping);
        }
        // The in-app "Run Test" must show what a model will see, so a tool
        // that asked for response headers gets them here as well.
        const wanted = (endpointMapping as { exposeHeaders?: string[] }).exposeHeaders;
        if (Array.isArray(wanted) && wanted.length > 0) {
          const out = await this.restEngine.executeWithMeta(
            config,
            endpointMapping,
            mergedParams,
          );
          return attachResponseMeta(
            applyEnvAllowlistResponse(endpointMapping, out.body, envVars, (message) =>
              this.logger.warn(`${toolName ?? endpointMapping.path}: ${message}`),
            ),
            { headers: out.headers },
            endpointMapping.queryParams,
          );
        }
        // A list tool shows only the entries the connector's allowlist
        // names, as on a real call (envAllowlistResponse).
        return applyEnvAllowlistResponse(
          endpointMapping,
          await this.restEngine.execute(config, endpointMapping, mergedParams),
          envVars,
          (message) => this.logger.warn(`${toolName ?? endpointMapping.path}: ${message}`),
        );
      }
      case 'SOAP':
        return this.soapEngine.execute(config, endpointMapping, mergedParams);
      case 'GRPC':
        if (!this.grpcEngine) throw new Error('The gRPC engine is not available.');
        return this.grpcEngine.execute(config, endpointMapping, mergedParams);
      case 'GRAPHQL':
        return this.graphqlEngine.execute(config, endpointMapping, mergedParams);
      case 'DATABASE': {
        const readOnly = (connector.config as any)?.readOnly !== false;
        return this.databaseEngine.execute(config, endpointMapping, mergedParams, {
          readOnly,
          deniedTables: (connector.config as any)?.deniedTables,
        });
      }
      case 'MCP':
        return this.mcpClientEngine.execute(config, endpointMapping, mergedParams);
      default:
        throw new NotFoundException(
          `Connector type '${connector.type}' not yet implemented`,
        );
    }
  }

  getDecryptedAuthConfig(
    connector: Connector,
  ): Record<string, unknown> | undefined {
    if (!connector.authConfig) return undefined;
    return JSON.parse(decrypt(connector.authConfig, this.encryptionKey));
  }

  /**
   * Generate the 3 default tools for DATABASE connectors:
   *   1. get_database_schema — introspect tables/columns/types
   *   2. get_example_queries — return static example SQL patterns
   *   3. execute_query — run an arbitrary SELECT query
   */
  generateDefaultDatabaseTools(baseUrl: string, readOnly = true): Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    endpointMapping: Record<string, unknown>;
  }> {
    const isMongo =
      baseUrl.startsWith('mongodb://') || baseUrl.startsWith('mongodb+srv://');

    if (isMongo) {
      return this.generateMongoTools(readOnly);
    }

    const isHana = baseUrl.startsWith('hana://') || baseUrl.startsWith('saphana://');
    const isMssql = baseUrl.startsWith('mssql://') || baseUrl.startsWith('sqlserver://');
    const isMysql = baseUrl.startsWith('mysql://') || baseUrl.startsWith('mariadb://');
    const isOracle = baseUrl.startsWith('oracle://') || baseUrl.startsWith('oracledb://');
    const isSqlite = baseUrl.startsWith('sqlite://') || baseUrl.startsWith('sqlite:');

    let schemaQuery: string;
    let dbType: string;
    let topSyntax: string;

    if (isHana) {
      dbType = 'SAP HANA';
      topSyntax = 'SELECT TOP 10';
      // Scoped to the session schema (`currentSchema` on the connection
      // string) and carrying HANA's column comments. On an SAP ERP schema this
      // is still far beyond the 1000-row cap; the SAP S/4HANA adapter's
      // dictionary tools are the way in there.
      schemaQuery = `SELECT c.SCHEMA_NAME AS TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE_NAME AS DATA_TYPE, c.LENGTH AS CHARACTER_MAXIMUM_LENGTH, c.IS_NULLABLE, CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 'YES' ELSE 'NO' END AS IS_PRIMARY_KEY, c.COMMENTS FROM SYS.TABLE_COLUMNS c LEFT JOIN (SELECT SCHEMA_NAME, TABLE_NAME, COLUMN_NAME FROM SYS.CONSTRAINTS WHERE IS_PRIMARY_KEY = 'TRUE') pk ON c.SCHEMA_NAME = pk.SCHEMA_NAME AND c.TABLE_NAME = pk.TABLE_NAME AND c.COLUMN_NAME = pk.COLUMN_NAME WHERE c.SCHEMA_NAME = CURRENT_SCHEMA ORDER BY c.TABLE_NAME, c.POSITION`;
    } else if (isMssql) {
      dbType = 'SQL Server';
      topSyntax = 'SELECT TOP 10';
      schemaQuery = `SELECT t.TABLE_SCHEMA, t.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.CHARACTER_MAXIMUM_LENGTH, c.IS_NULLABLE, CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 'YES' ELSE 'NO' END AS IS_PRIMARY_KEY FROM INFORMATION_SCHEMA.TABLES t JOIN INFORMATION_SCHEMA.COLUMNS c ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME LEFT JOIN (SELECT ku.TABLE_SCHEMA, ku.TABLE_NAME, ku.COLUMN_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY') pk ON c.TABLE_SCHEMA = pk.TABLE_SCHEMA AND c.TABLE_NAME = pk.TABLE_NAME AND c.COLUMN_NAME = pk.COLUMN_NAME WHERE t.TABLE_TYPE = 'BASE TABLE' ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME, c.ORDINAL_POSITION`;
    } else if (isMysql) {
      dbType = baseUrl.startsWith('mariadb://') ? 'MariaDB' : 'MySQL';
      topSyntax = 'SELECT ... LIMIT 10';
      schemaQuery = `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, CASE WHEN COLUMN_KEY = 'PRI' THEN 'YES' ELSE 'NO' END AS IS_PRIMARY_KEY FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`;
    } else if (isOracle) {
      dbType = 'Oracle';
      topSyntax = 'SELECT ... FETCH FIRST 10 ROWS ONLY';
      schemaQuery = `SELECT t.OWNER AS TABLE_SCHEMA, t.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.DATA_LENGTH AS CHARACTER_MAXIMUM_LENGTH, c.NULLABLE AS IS_NULLABLE, CASE WHEN cc.COLUMN_NAME IS NOT NULL THEN 'YES' ELSE 'NO' END AS IS_PRIMARY_KEY FROM ALL_TABLES t JOIN ALL_TAB_COLUMNS c ON t.OWNER = c.OWNER AND t.TABLE_NAME = c.TABLE_NAME LEFT JOIN (SELECT acc.OWNER, acc.TABLE_NAME, acc.COLUMN_NAME FROM ALL_CONSTRAINTS ac JOIN ALL_CONS_COLUMNS acc ON ac.CONSTRAINT_NAME = acc.CONSTRAINT_NAME AND ac.OWNER = acc.OWNER WHERE ac.CONSTRAINT_TYPE = 'P') cc ON c.OWNER = cc.OWNER AND c.TABLE_NAME = cc.TABLE_NAME AND c.COLUMN_NAME = cc.COLUMN_NAME WHERE t.OWNER NOT IN ('SYS','SYSTEM','MDSYS','CTXSYS','XDB','WMSYS','DBSNMP','OUTLN') ORDER BY t.OWNER, t.TABLE_NAME, c.COLUMN_ID`;
    } else if (isSqlite) {
      dbType = 'SQLite';
      topSyntax = 'SELECT ... LIMIT 10';
      schemaQuery = `SELECT '' AS table_schema, m.name AS table_name, p.name AS column_name, p.type AS data_type, NULL AS character_maximum_length, CASE WHEN p."notnull" = 0 THEN 'YES' ELSE 'NO' END AS is_nullable, CASE WHEN p.pk > 0 THEN 'YES' ELSE 'NO' END AS is_primary_key FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' ORDER BY m.name, p.cid`;
    } else {
      dbType = 'PostgreSQL';
      topSyntax = 'SELECT ... LIMIT 10';
      schemaQuery = `SELECT t.table_schema, t.table_name, c.column_name, c.data_type, c.character_maximum_length, c.is_nullable, CASE WHEN pk.column_name IS NOT NULL THEN 'YES' ELSE 'NO' END AS is_primary_key FROM information_schema.tables t JOIN information_schema.columns c ON t.table_schema = c.table_schema AND t.table_name = c.table_name LEFT JOIN (SELECT ku.table_schema, ku.table_name, ku.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage ku ON tc.constraint_name = ku.constraint_name WHERE tc.constraint_type = 'PRIMARY KEY') pk ON c.table_schema = pk.table_schema AND c.table_name = pk.table_name AND c.column_name = pk.column_name WHERE t.table_type = 'BASE TABLE' AND t.table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY t.table_schema, t.table_name, c.ordinal_position`;
    }

    const executeQueryDesc = readOnly
      ? `Execute a read-only SQL query against the ${dbType} database. ` +
        `IMPORTANT: Only SELECT statements are allowed. ` +
        `Always call get_database_schema first to learn the table/column names, then use get_example_queries for syntax guidance. ` +
        `Results are limited to 1000 rows.`
      : `Execute a SQL query against the ${dbType} database. ` +
        `Supports SELECT, INSERT, UPDATE, DELETE, and other SQL statements. ` +
        `Always call get_database_schema first to learn the table/column names, then use get_example_queries for syntax guidance. ` +
        `SELECT results are limited to 1000 rows. Write operations return affected row counts.`;

    const queryParamDesc = readOnly
      ? `The SQL SELECT query to execute. Only SELECT is allowed. Example: "${topSyntax} * FROM table_name"`
      : `The SQL query to execute. Supports SELECT, INSERT, UPDATE, DELETE, and other statements. Example: "${topSyntax} * FROM table_name"`;

    return [
      // 1. Schema introspection
      {
        name: 'get_database_schema',
        description:
          `Retrieve the full database schema: all tables, columns, data types, nullable flags, and primary keys. ` +
          `Use this FIRST to understand the database structure before writing any queries. ` +
          `Returns one row per column across all user tables.`,
        parameters: { type: 'object', properties: {} },
        endpointMapping: { method: 'query', path: schemaQuery },
      },
      // 2. Example queries (static text, no DB execution)
      {
        name: 'get_example_queries',
        description:
          `Returns example SQL query patterns for this ${dbType} database. ` +
          `Use this to understand common query patterns before writing your own. ` +
          `This tool does NOT execute any query — it returns a text guide with examples.`,
        parameters: { type: 'object', properties: {} },
        endpointMapping: {
          method: 'static',
          path: '',
          staticResponse: this.buildExampleQueriesText({ isHana, isMssql, isMysql, isOracle, isSqlite, dbType, readOnly }),
        },
      },
      // 3. Dynamic query execution
      {
        name: 'execute_query',
        description: executeQueryDesc,
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: queryParamDesc,
            },
          },
          required: ['query'],
        },
        endpointMapping: { method: 'query', path: '${query}' },
      },
    ];
  }

  private generateMongoTools(readOnly = true): Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    endpointMapping: Record<string, unknown>;
  }> {
    const executeDesc = readOnly
      ? `Execute a read-only MongoDB find query. ` +
        `The query parameter must be a JSON string with the format: { "collection": "name", "filter": {}, "projection": {}, "sort": {}, "limit": 10 }. ` +
        `Only "collection" is required; filter, projection, sort, and limit are optional. ` +
        `Always call get_database_schema first to learn collection and field names, then use get_example_queries for syntax guidance. ` +
        `Results are limited to 1000 documents.`
      : `Execute a MongoDB query. ` +
        `The query parameter must be a JSON string with the format: { "collection": "name", "filter": {}, "projection": {}, "sort": {}, "limit": 10 }. ` +
        `Only "collection" is required; filter, projection, sort, and limit are optional. ` +
        `Always call get_database_schema first to learn collection and field names, then use get_example_queries for syntax guidance. ` +
        `Results are limited to 1000 documents.`;

    return [
      // 1. Schema introspection (MongoDB-specific)
      {
        name: 'get_database_schema',
        description:
          `Retrieve the MongoDB database structure: all collections and their document fields inferred from sample documents. ` +
          `Use this FIRST to understand the database structure before writing any queries. ` +
          `Returns collection names with sample field names, types, and example values.`,
        parameters: { type: 'object', properties: {} },
        endpointMapping: { method: 'mongo_schema', path: '' },
      },
      // 2. Example queries (static text, no DB execution)
      {
        name: 'get_example_queries',
        description:
          `Returns example MongoDB query patterns for this database. ` +
          `Use this to understand the JSON query format before writing your own. ` +
          `This tool does NOT execute any query — it returns a text guide with examples.`,
        parameters: { type: 'object', properties: {} },
        endpointMapping: {
          method: 'static',
          path: '',
          staticResponse: this.buildMongoExampleQueriesText(readOnly),
        },
      },
      // 3. Dynamic query execution
      {
        name: 'execute_query',
        description: executeDesc,
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                'A JSON object describing the MongoDB query. Required field: "collection". ' +
                'Optional fields: "filter" (match criteria), "projection" (fields to include/exclude), ' +
                '"sort" (ordering), "limit" (max docs). ' +
                'Example: {"collection":"users","filter":{"age":{"$gt":18}},"limit":10}',
            },
          },
          required: ['query'],
        },
        endpointMapping: { method: 'query', path: '${query}' },
      },
    ];
  }

  private buildExampleQueriesText(opts: {
    isHana?: boolean;
    isMssql: boolean;
    isMysql: boolean;
    isOracle: boolean;
    isSqlite: boolean;
    dbType: string;
    readOnly?: boolean;
  }): string {
    const readOnly = opts.readOnly !== false;
    const note = readOnly
      ? '> NOTE: Only SELECT queries are allowed. INSERT, UPDATE, DELETE, DROP, and other write operations are blocked.'
      : '> NOTE: This connector supports both read and write operations (SELECT, INSERT, UPDATE, DELETE, etc.). Use write operations with caution.';

    if (opts.isHana) {
      return [
        '# SAP HANA Example Queries',
        '',
        '## Tables in the current schema, with their comments',
        'SELECT TABLE_NAME, COMMENTS FROM SYS.TABLES WHERE SCHEMA_NAME = CURRENT_SCHEMA ORDER BY TABLE_NAME',
        '',
        '## Columns of one table, with comments',
        "SELECT COLUMN_NAME, DATA_TYPE_NAME, LENGTH, SCALE, IS_NULLABLE, COMMENTS FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = CURRENT_SCHEMA AND TABLE_NAME = 'MY_TABLE' ORDER BY POSITION",
        '',
        '## Views (including calculation views published to _SYS_BIC)',
        "SELECT SCHEMA_NAME, VIEW_NAME, COMMENTS FROM SYS.VIEWS WHERE SCHEMA_NAME IN (CURRENT_SCHEMA, '_SYS_BIC') ORDER BY 1, 2",
        '',
        '## Preview rows',
        'SELECT TOP 10 * FROM MY_TABLE',
        '',
        '## Names with a namespace or lower case must be quoted',
        'SELECT TOP 10 * FROM "/BIC/AZSALES2"',
        '',
        '## Aggregate, then limit',
        'SELECT CATEGORY, COUNT(*) AS CNT, SUM(AMOUNT) AS TOTAL FROM MY_TABLE GROUP BY CATEGORY ORDER BY TOTAL DESC LIMIT 20',
        '',
        '## Dates: DATE columns compare to DATE literals',
        "SELECT * FROM MY_TABLE WHERE CREATED_AT BETWEEN '2026-01-01' AND '2026-03-31'",
        '',
        '## Constant expressions select FROM DUMMY',
        'SELECT CURRENT_SCHEMA, CURRENT_USER, CURRENT_DATE FROM DUMMY',
        '',
        '> SAP ERP schemas (SAPHANADB, SAPABAP1): table and column names are SAP abbreviations and',
        '> almost every business table has a client column MANDT. Use the SAP S/4HANA adapter, whose',
        '> dictionary tools explain each table and field.',
        '',
        note,
      ].join('\n');
    }

    if (opts.isMssql) {
      return [
        '# SQL Server Example Queries',
        '',
        '## List all tables',
        "SELECT TABLE_SCHEMA, TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_SCHEMA, TABLE_NAME",
        '',
        '## Preview table data (first 10 rows)',
        'SELECT TOP 10 * FROM [schema].[TableName]',
        '',
        '## Count rows in a table',
        'SELECT COUNT(*) AS total FROM [schema].[TableName]',
        '',
        '## Search by text column (case-insensitive)',
        "SELECT TOP 50 * FROM [dbo].[TableName] WHERE ColumnName LIKE '%search_term%'",
        '',
        '## Filter by date range',
        "SELECT * FROM [dbo].[TableName] WHERE DateColumn BETWEEN '2024-01-01' AND '2024-12-31' ORDER BY DateColumn DESC",
        '',
        '## Join two tables',
        'SELECT a.*, b.ColumnName FROM [dbo].[TableA] a JOIN [dbo].[TableB] b ON a.ForeignKey = b.PrimaryKey',
        '',
        '## Aggregate with GROUP BY',
        'SELECT Category, COUNT(*) AS cnt, SUM(Amount) AS total FROM [dbo].[TableName] GROUP BY Category ORDER BY total DESC',
        '',
        '## Get column details for a specific table',
        "SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'YourTable' ORDER BY ORDINAL_POSITION",
        '',
        '## Distinct values in a column',
        'SELECT DISTINCT ColumnName FROM [dbo].[TableName] ORDER BY ColumnName',
        '',
        '## Pagination (SQL Server 2012+)',
        'SELECT * FROM [dbo].[TableName] ORDER BY Id OFFSET 0 ROWS FETCH NEXT 50 ROWS ONLY',
        '',
        note,
      ].join('\n');
    }

    if (opts.isMysql) {
      return [
        `# ${opts.dbType} Example Queries`,
        '',
        '## List all tables',
        'SHOW TABLES',
        '',
        '## Preview table data (first 10 rows)',
        'SELECT * FROM table_name LIMIT 10',
        '',
        '## Describe table structure',
        'DESCRIBE table_name',
        '',
        '## Count rows in a table',
        'SELECT COUNT(*) AS total FROM table_name',
        '',
        '## Search by text column (case-insensitive by default with utf8)',
        "SELECT * FROM table_name WHERE column_name LIKE '%search_term%' LIMIT 50",
        '',
        '## Filter by date range',
        "SELECT * FROM table_name WHERE date_column BETWEEN '2024-01-01' AND '2024-12-31' ORDER BY date_column DESC",
        '',
        '## Join two tables',
        'SELECT a.*, b.column_name FROM table_a a JOIN table_b b ON a.foreign_key = b.primary_key',
        '',
        '## Aggregate with GROUP BY',
        'SELECT category, COUNT(*) AS cnt, SUM(amount) AS total FROM table_name GROUP BY category ORDER BY total DESC',
        '',
        '## Distinct values in a column',
        'SELECT DISTINCT column_name FROM table_name ORDER BY column_name',
        '',
        '## Pagination',
        'SELECT * FROM table_name ORDER BY id LIMIT 50 OFFSET 0',
        '',
        note,
      ].join('\n');
    }

    if (opts.isOracle) {
      return [
        '# Oracle Example Queries',
        '',
        '## List all user tables',
        'SELECT table_name FROM user_tables ORDER BY table_name',
        '',
        '## Preview table data (first 10 rows)',
        'SELECT * FROM table_name FETCH FIRST 10 ROWS ONLY',
        '',
        '## Count rows in a table',
        'SELECT COUNT(*) AS total FROM table_name',
        '',
        '## Search by text column (case-insensitive)',
        "SELECT * FROM table_name WHERE LOWER(column_name) LIKE '%search_term%' FETCH FIRST 50 ROWS ONLY",
        '',
        '## Filter by date range',
        "SELECT * FROM table_name WHERE date_column BETWEEN DATE '2024-01-01' AND DATE '2024-12-31' ORDER BY date_column DESC",
        '',
        '## Join two tables',
        'SELECT a.*, b.column_name FROM table_a a JOIN table_b b ON a.foreign_key = b.primary_key',
        '',
        '## Aggregate with GROUP BY',
        'SELECT category, COUNT(*) AS cnt, SUM(amount) AS total FROM table_name GROUP BY category ORDER BY total DESC',
        '',
        '## Describe table columns',
        "SELECT column_name, data_type, data_length, nullable FROM all_tab_columns WHERE table_name = 'YOUR_TABLE' ORDER BY column_id",
        '',
        '## Distinct values in a column',
        'SELECT DISTINCT column_name FROM table_name ORDER BY column_name',
        '',
        '## Pagination',
        'SELECT * FROM table_name ORDER BY id OFFSET 0 ROWS FETCH NEXT 50 ROWS ONLY',
        '',
        note,
      ].join('\n');
    }

    if (opts.isSqlite) {
      return [
        '# SQLite Example Queries',
        '',
        '## List all tables',
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        '',
        '## Preview table data (first 10 rows)',
        'SELECT * FROM table_name LIMIT 10',
        '',
        '## Count rows in a table',
        'SELECT COUNT(*) AS total FROM table_name',
        '',
        '## Search by text column (case-insensitive)',
        "SELECT * FROM table_name WHERE column_name LIKE '%search_term%' LIMIT 50",
        '',
        '## Filter by date range',
        "SELECT * FROM table_name WHERE date_column BETWEEN '2024-01-01' AND '2024-12-31' ORDER BY date_column DESC",
        '',
        '## Join two tables',
        'SELECT a.*, b.column_name FROM table_a a JOIN table_b b ON a.foreign_key = b.primary_key',
        '',
        '## Aggregate with GROUP BY',
        'SELECT category, COUNT(*) AS cnt, SUM(amount) AS total FROM table_name GROUP BY category ORDER BY total DESC',
        '',
        '## Table info (columns and types)',
        "SELECT name, type, pk FROM pragma_table_info('table_name')",
        '',
        '## Distinct values in a column',
        'SELECT DISTINCT column_name FROM table_name ORDER BY column_name',
        '',
        '## Pagination',
        'SELECT * FROM table_name ORDER BY id LIMIT 50 OFFSET 0',
        '',
        note,
      ].join('\n');
    }

    // PostgreSQL (default)
    return [
      '# PostgreSQL Example Queries',
      '',
      '## List all tables',
      "SELECT table_schema, table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_schema, table_name",
      '',
      '## Preview table data (first 10 rows)',
      'SELECT * FROM schema_name.table_name LIMIT 10',
      '',
      '## Count rows in a table',
      'SELECT COUNT(*) AS total FROM schema_name.table_name',
      '',
      '## Search by text column (case-insensitive)',
      "SELECT * FROM table_name WHERE column_name ILIKE '%search_term%' LIMIT 50",
      '',
      '## Filter by date range',
      "SELECT * FROM table_name WHERE date_column BETWEEN '2024-01-01' AND '2024-12-31' ORDER BY date_column DESC",
      '',
      '## Join two tables',
      'SELECT a.*, b.column_name FROM table_a a JOIN table_b b ON a.foreign_key = b.primary_key',
      '',
      '## Aggregate with GROUP BY',
      'SELECT category, COUNT(*) AS cnt, SUM(amount) AS total FROM table_name GROUP BY category ORDER BY total DESC',
      '',
      '## Get column details for a specific table',
      "SELECT column_name, data_type, character_maximum_length, is_nullable FROM information_schema.columns WHERE table_name = 'your_table' ORDER BY ordinal_position",
      '',
      '## Distinct values in a column',
      'SELECT DISTINCT column_name FROM table_name ORDER BY column_name',
      '',
      '## Pagination',
      'SELECT * FROM table_name ORDER BY id LIMIT 50 OFFSET 0',
      '',
      note,
    ].join('\n');
  }

  private buildMongoExampleQueriesText(readOnly = true): string {
    const note = readOnly
      ? '> NOTE: Only read-only find queries are supported. Insert, update, delete, and aggregate operations are not allowed.'
      : '> NOTE: This connector supports read operations via find queries. Write operations are not yet supported through this interface.';

    return [
      '# MongoDB Example Queries',
      '',
      'Queries are JSON objects with the format:',
      '  { "collection": "name", "filter": {}, "projection": {}, "sort": {}, "limit": N }',
      '',
      '## List first 10 documents in a collection',
      '{"collection":"users","limit":10}',
      '',
      '## Filter by exact field value',
      '{"collection":"users","filter":{"status":"active"},"limit":50}',
      '',
      '## Filter with comparison operators',
      '{"collection":"orders","filter":{"total":{"$gt":100}},"sort":{"total":-1},"limit":20}',
      '',
      '## Search by text (regex, case-insensitive)',
      '{"collection":"products","filter":{"name":{"$regex":"search_term","$options":"i"}},"limit":50}',
      '',
      '## Filter by date range',
      '{"collection":"events","filter":{"createdAt":{"$gte":{"$date":"2024-01-01T00:00:00Z"},"$lte":{"$date":"2024-12-31T23:59:59Z"}}},"sort":{"createdAt":-1},"limit":100}',
      '',
      '## Select specific fields (projection)',
      '{"collection":"users","filter":{},"projection":{"name":1,"email":1,"_id":0},"limit":20}',
      '',
      '## Filter by nested field',
      '{"collection":"users","filter":{"address.city":"New York"},"limit":20}',
      '',
      '## Filter with $in operator (match any of several values)',
      '{"collection":"products","filter":{"category":{"$in":["electronics","books"]}},"limit":50}',
      '',
      '## Filter by existence of a field',
      '{"collection":"users","filter":{"phone":{"$exists":true}},"limit":50}',
      '',
      '## Combine multiple conditions (AND)',
      '{"collection":"orders","filter":{"status":"completed","total":{"$gt":50}},"sort":{"createdAt":-1},"limit":20}',
      '',
      '## OR conditions',
      '{"collection":"users","filter":{"$or":[{"role":"admin"},{"role":"manager"}]},"limit":50}',
      '',
      note,
    ].join('\n');
  }
}

/** A tool listed by a remote MCP server, shaped like a catalog tool. */
export interface DiscoveredMcpTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  endpointMapping: { method: string; path: string };
  outputSchema: Record<string, unknown> | null;
  annotations: Record<string, unknown> | null;
}

/** A setup check's failure kind as a connection test reports it. */
function testKind(kind: string): 'auth_failed' | 'not_found' | 'unreachable' | 'error' {
  return kind === 'auth_failed' || kind === 'not_found' || kind === 'unreachable' ? kind : 'error';
}

function assertValidHeaderNames(
  headers?: Record<string, unknown> | null,
  authConfig?: Record<string, unknown> | null,
): void {
  const invalid = invalidConnectorHeaderNames(headers, authConfig);
  if (invalid.length > 0) throw new BadRequestException(describeInvalidHeaderNames(invalid));
}

/**
 * A Graph-API style error body (Meta) that refuses the token or its
 * permissions: 190 invalid or expired token, 102 session, 10 and 200-299
 * missing permission, all of type OAuthException. Meta also labels plain
 * request errors such as code 100 ("nonexisting field") OAuthException, so
 * the type alone decides nothing.
 */
function isTokenRefusalBody(data: unknown): boolean {
  let body = data;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return false;
    }
  }
  const err = (body as { error?: { type?: unknown; code?: unknown } } | null | undefined)?.error;
  if (!err || err.type !== 'OAuthException') return false;
  const code = err.code;
  if (typeof code !== 'number') return false;
  return code === 190 || code === 102 || code === 10 || (code >= 200 && code <= 299);
}
