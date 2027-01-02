import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
  Logger,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ValidationPipe,
  Optional,
} from '@nestjs/common';
import type { Response } from 'express';
import { USAGE_ANALYTICS_CONNECTOR, isUsageAnalyticsConnector } from '../usage-analytics/usage-analytics-builtins';
import { UsageAnalyticsSettingsService } from '../usage-analytics/usage-analytics-settings';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery, ApiProperty, ApiPropertyOptional, ApiSecurity, ApiBody, ApiResponse } from '@nestjs/swagger';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { PaginationQueryDto } from '../common/pagination.dto';
import { ConfigService } from '@nestjs/config';
import {
  IsString,
  IsEnum,
  IsOptional,
  IsObject,
  IsBoolean,
  IsArray,
  IsIn,
  ValidateNested,
  ArrayMinSize,
  ArrayMaxSize,
  MaxLength,
  IsNumber,
  Allow,
} from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ConnectorType, AuthType } from '../generated/prisma/client';
import { caCertificateVariable, hasCaCertificate, storableCaCertificate } from './connector-ca-certificate.util';
import { ConnectorsService } from './connectors.service';
import { buildGraphqlBuiltinTools, slugifyForPrefix } from './graphql-builtins';
import { OpenApiParser } from './parsers/openapi.parser';
import { WsdlParser } from './parsers/wsdl.parser';
import { GraphqlParser } from './parsers/graphql.parser';
import { parseGrpcProto } from './parsers/grpc.parser';
import { GrpcEngine, validateGrpcSettings } from './engines/grpc.engine';
import { PostmanParser } from './parsers/postman.parser';
import { CurlParser } from './parsers/curl.parser';
import { HarParser } from './parsers/har.parser';
import { describeSpecError, normalizeSpecUrl, readRemoteSpec } from './parsers/spec-read-error';
import { McpClientEngine } from './engines/mcp-client.engine';
import { McpOAuthService } from './mcp-oauth.service';
import { connectorOAuthCallbackUrl, startConnectorAuthorization } from './connector-authorization';
import { CatalogResyncService, toPublicCatalogDiff } from './catalog-resync.service';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { DeploymentService } from '../common/deployment.service';
import { validateBaseUrl } from './base-url.util';
import { PrismaService } from '../common/prisma.service';
import { McpServerService } from '../mcp-server/mcp-server.service';
import { LicenseGuardService } from '../license/license-guard.service';
import { getRequiredSecret } from '../common/secrets.util';
import { decrypt, encrypt } from '../common/crypto/encryption.util';
import { keepMaskedUrlPassword, moveUrlCredentials } from './database-url-credentials.util';
import { getAdapter } from '../adapters/catalog';
import {
  parseAuthorizationParams,
  readAuthorizationParams,
  resolvePkce,
} from './oauth-authorize-settings';
import { LoginTokenService } from './engines/login-token.service';
import {
  mergeLoginTokenConfig,
  toPublicLoginTokenConfig,
  type LoginTokenConfigPatch,
} from './login-token-config.util';
import { isMachineGrant } from './oauth-grant.util';
import { mcpPathOf } from './mcp-connector-config.util';
import {
  EXPORT_FORMATS,
  IMPORT_FILE_MAX_CHARS,
  exportFileName,
  parseImportFile,
  serializeExport,
  toExportEnvelope,
  type ExportFormat,
} from './connector-export.util';
import { toCredentialFreeEnvelope } from './credential-free-export.util';
import { catalogMcpToolsFor } from '../adapters/mcp-adapter.util';
import { interpolateDeep, interpolateString } from '../common/env-interpolation.util';
import {
  connectorSecretValues,
  mergeMaskedEnvVars,
  mergeMaskedHeaders,
  secretContext,
  toPublicConnector,
} from './connector-secrets.util';
import { seesMemberView, toMemberConnector } from './connector-member-view.util';
import { rebuildCatalogCredentials, variablesForAuthFields } from './catalog-env-rebuild.util';
import {
  buildODataBuiltinTools,
  odataToolPrefix,
  wantsODataBuiltins,
} from './odata/odata-builtins';
import { parseODataTools } from './parsers/odata.parser';
import { normalizeSettings } from './engines/odata.engine';
import { buildEmailBuiltinTools } from './email/email-builtins';
import { buildWebhookBuiltinTools, wantsWebhookBuiltins, webhookToolPrefix } from './webhook-builtins';
import { WebhookEventsService } from './webhook-events.service';
import { EmailConnectorError, emailToolPrefix, resolveEmailSettings } from './email/email-settings';
import { computeSetupState } from './connector-setup-status.util';
import { assertConsumerKeyIsNotEmail, looksLikeEmail } from './oauth1-consumer-key.util';
import {
  assertCatalogValues,
  assertClientKeysDiffer,
  normalizeConnectorVariables,
  readStoredAuthConfig,
  withDerivedSettings,
  writeConnectorEnvVars,
} from './connector-env-write.util';
import { EditionService } from '../ee/licensing/edition.service';
import { isCodeMethod } from '../mcp-server/code-tool.util';
import { assertCodeToolBatch, type CodeToolSaveDeps } from './code-tool-save.util';
import { assertGrpcTools } from './grpc-tool-save.util';
import {
  USER_CREDENTIALS_FEATURE,
  UserCredentialError,
  UserCredentialsService,
} from './user-credentials.service';
import { randomBytes } from 'crypto';
import {
  MAX_USER_VARIABLES,
  USER_VARIABLES_CONFIG_KEY,
  USER_VARIABLES_FALLBACK_CONFIG_KEY,
  effectiveVariables,
  sharedFallbackEnabled,
  sharedFallbackValues,
  variablesKeptEmpty,
  userCredentialModeOf,
  userVariableCredentialsEnabled,
  userVariableNames,
} from './user-credential.util';
import {
  checkUserVariableNames,
  unreferencedUserVariables,
  userVariableEligibilityProblem,
  userVariablePlacementProblem,
} from './user-variable-switch.util';
import { withTokenRenewal } from './engines/bearer-token-renewal.service';
import { describeUserVariables } from './user-variable-fields.util';
import { saveOwnUserVariables } from './user-variable-save.util';
import { connectorConnectUrl } from '../common/url.util';
import { maskUrlUserinfo } from '../common/log-safe-url.util';
import { egressIps } from './egress';
import { matchImportedTools, type ImportMatchMode } from './tool-import-match.util';
import { IOP_TOKEN_PROVIDER, isIopAuth } from './engines/iop-token.service';
import { SHEIN_TOKEN_PROVIDER, isSheinAuth } from './engines/shein-token.service';
import {
  SECRET_GUARDED_TYPES,
  SecretExtractor,
  mergeSummaries,
  type SecretMoveSummary,
} from './secret-extraction.util';
import { hasHttpBaseUrl, keepMaskedBaseUrl } from './base-url-secrets.util';
import {
  MemberVisibilityService,
  canSeeConnector,
  connectorWhere,
  ownedConnectorWhere,
  serverWhere,
  visibleTools,
  type VisibilityScope,
} from '../settings/member-visibility.service';

class UpdateCredentialScopeDto {
  @ApiProperty({
    description:
      'Whose credential the connector\'s calls carry. `SHARED`: the one ' +
      'stored on the connector, for every caller. `USER` (Enterprise, OAuth2 ' +
      'connectors only): each user signs in to the provider with their own ' +
      'account, and the provider decides what each one may see.',
    enum: ['SHARED', 'USER'],
  })
  @IsIn(['SHARED', 'USER'])
  credentialScope!: 'SHARED' | 'USER';

  @ApiPropertyOptional({
    description:
      'With `USER`, for a connector that has no provider sign-in for each user (an API key, a password, ' +
      'a token): the variables every user enters for themselves, e.g. `["ACME_API_KEY"]`. The connector\'s ' +
      'own values of them are removed. Not used for an OAuth2 connector users authorize in the browser.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_USER_VARIABLES)
  @IsString({ each: true })
  userVariables?: string[];

  @ApiPropertyOptional({
    description:
      'With `userVariables` only. `true` lets a caller who has not entered their own values use the ' +
      'connector\'s own values of those variables instead (a shared fallback). Off unless sent as `true`; ' +
      'sending `false` on a connector that has it empties the connector\'s values again.',
  })
  @IsOptional()
  @IsBoolean()
  sharedFallback?: boolean;
}

class SetMyCredentialDto {
  @ApiProperty({
    description: 'Your own value of every per-user variable of the connector, by variable name.',
    example: { ACME_API_KEY: 'sk_live_…' },
    type: 'object',
    additionalProperties: { type: 'string' },
  })
  @IsObject()
  variables!: Record<string, string>;
}

class CreateConnectorDto {
  @ApiProperty({
    description: 'Human-readable connector name shown in the UI and surfaced via MCP.',
    example: 'Acme CRM',
  })
  @IsString()
  name: string;

  @ApiProperty({
    enum: ConnectorType,
    description: 'Transport family for this connector.',
    example: 'REST',
  })
  @IsEnum(ConnectorType)
  type: ConnectorType;

  @ApiProperty({
    description: 'Root URL the engine will call. Path interpolation is applied per-tool.',
    example: 'https://api.acme.example/v1',
  })
  @IsString()
  baseUrl: string;

  @ApiPropertyOptional({
    enum: AuthType,
    description: 'Auth scheme. Omit to send no auth.',
    example: 'BEARER_TOKEN',
  })
  @IsOptional()
  @IsEnum(AuthType)
  authType?: AuthType;

  @ApiPropertyOptional({
    description:
      'Credential payload keyed by authType (e.g. { token: "..." } for BEARER_TOKEN, { username, password } for BASIC_AUTH).',
    example: { token: 'sk_live_…' },
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  authConfig?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Public URL of an OpenAPI/WSDL/GraphQL spec to associate with this connector.',
    example: 'https://api.acme.example/v1/openapi.json',
  })
  @IsOptional()
  @IsString()
  specUrl?: string;

  @ApiPropertyOptional({
    description:
      'Path appended to baseUrl when "Test connection" runs. Defaults to "/" when not set. Auto-detected from imported OpenAPI specs if /health, /healthz, /_health, /ping or /status exist.',
    example: '/health',
  })
  @IsOptional()
  @IsString()
  healthcheckPath?: string;

  @ApiPropertyOptional({
    description: 'Extra HTTP headers sent on every request.',
    example: { 'X-Tenant': 'acme' },
    type: 'object',
    additionalProperties: { type: 'string' },
  })
  @IsOptional()
  @IsObject()
  headers?: Record<string, string>;

  @ApiPropertyOptional({
    description: 'Engine-specific options (e.g. { readOnly: true } for DATABASE connectors).',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      'Per-connector runtime values. Referenced from tool params with `$envVarName` so the AI never has to provide them.',
    example: { ACME_TENANT_ID: '42' },
    type: 'object',
    additionalProperties: { type: 'string' },
  })
  @IsOptional()
  @IsObject()
  envVars?: Record<string, string>;

  @ApiPropertyOptional({
    description:
      'Markdown notes appended to the MCP server instructions for any server that exposes this connector. Use it to tell clients about token lifetime, scopes, or quirks.',
  })
  @IsOptional()
  @IsString()
  instructions?: string;

  @ApiPropertyOptional({
    description: 'Opt this connector into inbound webhook ingestion, regardless of its type.',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  webhookEnabled?: boolean;

  @ApiPropertyOptional({
    description: 'Which signature scheme verifies inbound deliveries. Only "stripe" is supported today.',
    enum: ['stripe'],
  })
  @IsOptional()
  @IsString()
  @IsIn(['stripe'])
  webhookProvider?: string;

  @ApiPropertyOptional({
    description: 'The signing secret for the chosen webhookProvider. Encrypted at rest; never returned by any API.',
  })
  @IsOptional()
  @IsString()
  webhookSecret?: string;

  @ApiPropertyOptional({
    description:
      'PostgreSQL connectors only: the CA certificate (PEM text, one or several certificates) that verifies the database server, for a server whose certificate comes from a private CA. Stored encrypted with the credentials; never returned by any API.',
  })
  @IsOptional()
  @IsString()
  caCertificate?: string;
}

class UpdateConnectorDto {
  @ApiPropertyOptional({ description: 'Human-readable connector name.' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ description: 'Root URL the engine will call.' })
  @IsOptional()
  @IsString()
  baseUrl?: string;

  @ApiPropertyOptional({
    description: 'Path appended to baseUrl when "Test connection" runs. See CreateConnectorDto.',
  })
  @IsOptional()
  @IsString()
  healthcheckPath?: string;

  @ApiPropertyOptional({ enum: AuthType, description: 'Auth scheme.' })
  @IsOptional()
  @IsEnum(AuthType)
  authType?: AuthType;

  @ApiPropertyOptional({
    description: 'Credential payload (see CreateConnectorDto.authConfig).',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  authConfig?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Set to false to disable the connector without deleting it.',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    description: 'Extra HTTP headers sent on every request.',
    type: 'object',
    additionalProperties: { type: 'string' },
  })
  @IsOptional()
  @IsObject()
  headers?: Record<string, string>;

  @ApiPropertyOptional({
    description: 'Engine-specific options.',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Per-connector runtime values referenced by tool params with `$name`.',
    type: 'object',
    additionalProperties: { type: 'string' },
  })
  @IsOptional()
  @IsObject()
  envVars?: Record<string, string>;

  @ApiPropertyOptional({ description: 'Markdown notes surfaced to MCP clients.' })
  @IsOptional()
  @IsString()
  instructions?: string;

  @ApiPropertyOptional({ description: 'Opt this connector into inbound webhook ingestion, regardless of its type.' })
  @IsOptional()
  @IsBoolean()
  webhookEnabled?: boolean;

  @ApiPropertyOptional({
    description: 'Which signature scheme verifies inbound deliveries. Only "stripe" is supported today.',
    enum: ['stripe'],
  })
  @IsOptional()
  @IsString()
  @IsIn(['stripe'])
  webhookProvider?: string;

  @ApiPropertyOptional({
    description:
      'The signing secret for the chosen webhookProvider. Write-only like authConfig: never returned by any API, and omitting it (or sending empty) leaves the stored secret unchanged.',
  })
  @IsOptional()
  @IsString()
  webhookSecret?: string;

  @ApiPropertyOptional({
    description:
      'PostgreSQL connectors only: the CA certificate (PEM text, one or several certificates) that verifies the database server, for a server whose certificate comes from a private CA. Write-only: never returned by any API (`hasCaCertificate` says whether one is stored). Left out, the stored one stays; empty removes it.',
  })
  @IsOptional()
  @IsString()
  caCertificate?: string;
}

class UpdateOAuthConfigDto {
  @ApiPropertyOptional({ description: 'OAuth2 client id.' })
  @IsOptional()
  @IsString()
  clientId?: string;

  @ApiPropertyOptional({ description: 'OAuth2 client secret.' })
  @IsOptional()
  @IsString()
  clientSecret?: string;

  @ApiPropertyOptional({ description: 'Authorization endpoint.' })
  @IsOptional()
  @IsString()
  authorizationUrl?: string;

  @ApiPropertyOptional({ description: 'Token endpoint.' })
  @IsOptional()
  @IsString()
  tokenUrl?: string;

  @ApiPropertyOptional({ description: 'Space-separated scopes.' })
  @IsOptional()
  @IsString()
  scopes?: string;

  @ApiPropertyOptional({
    description:
      'How client credentials are presented to the token endpoint. ' +
      '`client_secret_post` (default) sends them in the request body; ' +
      '`client_secret_basic` sends them as an HTTP Basic header (RFC 6749 ' +
      '§2.3.1). Providers such as Datto RMM and DATEV reject body-supplied ' +
      'credentials with 401 and require basic. Applies to both the initial ' +
      'authorization-code exchange and later token refreshes. ' +
      '`private_key_jwt` signs a client assertion (RFC 7523) with the key in ' +
      'authConfig.clientAssertion instead of sending a secret (Revolut ' +
      'Business). Empty string resets to the default.',
    enum: ['', 'client_secret_post', 'client_secret_basic', 'basic', 'post', 'private_key_jwt'],
  })
  @IsOptional()
  @IsString()
  @IsIn(['', 'client_secret_post', 'client_secret_basic', 'basic', 'post', 'private_key_jwt'])
  tokenAuthMethod?: string;

  @ApiPropertyOptional({
    description:
      'How the connector obtains its access token. `authorization_code` ' +
      '(default, also sent as an empty string) signs in at the provider with ' +
      '"Authorize with Provider" and renews with the refresh token. ' +
      '`client_credentials` asks the token endpoint with the client id and ' +
      'secret alone. `password` (RFC 6749 §4.3) sends `username` and ' +
      '`password` as well, and asks again whenever the token expires: for ' +
      'APIs that issue no refresh token, such as Datto RMM (username = API ' +
      'key, password = API secret, client `public-client` / `public` sent as ' +
      'HTTP Basic).',
    enum: ['', 'authorization_code', 'client_credentials', 'password'],
  })
  @IsOptional()
  @IsString()
  @IsIn(['', 'authorization_code', 'client_credentials', 'password'])
  grant?: string;

  @ApiPropertyOptional({ description: 'Username for the password grant.' })
  @IsOptional()
  @IsString()
  username?: string;

  @ApiPropertyOptional({ description: 'Password for the password grant.' })
  @IsOptional()
  @IsString()
  password?: string;

  @ApiPropertyOptional({
    description:
      'Whether "Authorize with Provider" uses PKCE (RFC 7636): a ' +
      '`code_challenge` on the authorization URL and a `code_verifier` on the ' +
      'code exchange. On by default. Turn it off for providers that refuse ' +
      "it, such as LinkedIn's standard web flow (401 invalid_client). " +
      'REST and GraphQL connectors only; MCP servers always use PKCE.',
  })
  @IsOptional()
  @IsBoolean()
  pkce?: boolean;

  @ApiPropertyOptional({
    description:
      'Pushed authorization request endpoint (RFC 9126). When set, "Authorize ' +
      'with Provider" first posts the authorization request there, ' +
      'authenticated like the code exchange, and sends the browser to the ' +
      'authorization URL with `client_id` and the returned `request_uri` ' +
      'only. For providers that refuse a plain authorization URL (FAPI ' +
      'profiles, some healthcare and banking APIs). Empty string turns it off. ' +
      'REST and GraphQL connectors only; MCP servers use PAR when their ' +
      'metadata requires it.',
  })
  @IsOptional()
  @IsString()
  parUrl?: string;

  @ApiPropertyOptional({
    description:
      'Extra static parameters of the authorization request, as an object of ' +
      'parameter name to string value, for providers that want more than the ' +
      'standard ones: `{"aud": "https://fhir.example.com/R4"}` for a SMART on ' +
      'FHIR server, `{"audience": "…"}` for Auth0. With `parUrl` they are sent ' +
      'in the pushed authorization request, otherwise in the authorization ' +
      'URL. Values may use `{{VARIABLES}}` and are not secret. The parameters ' +
      'the request sets itself (`client_id`, `redirect_uri`, `state`, `scope`, ' +
      'the PKCE challenge, …) cannot be set here. Replaces the stored set; an ' +
      'empty object or null removes it. REST and GraphQL connectors only.',
    type: 'object',
    additionalProperties: { type: 'string' },
    nullable: true,
  })
  @IsOptional()
  @IsObject()
  authorizationParams?: Record<string, string> | null;
}

class UpdateLoginTokenConfigDto {
  @ApiPropertyOptional({ description: 'The login endpoint (Login → Token). Cannot be emptied.' })
  @IsOptional()
  @IsString()
  loginUrl?: string;

  @ApiPropertyOptional({ description: 'HTTP method of the login request.', enum: ['GET', 'POST', 'PUT', 'PATCH'] })
  @IsOptional()
  @IsString()
  @IsIn(['GET', 'POST', 'PUT', 'PATCH', 'get', 'post', 'put', 'patch'])
  loginMethod?: string;

  @ApiPropertyOptional({
    description:
      'The login body: a JSON value (strings may use ${username}, ${password} and {{VARIABLES}}) or a string. ' +
      'null removes it (the login then sends username and password as JSON).',
  })
  @IsOptional()
  @Allow()
  loginBody?: unknown;

  @ApiPropertyOptional({ description: 'Username for the login. Empty or null removes it.', nullable: true })
  @IsOptional()
  @IsString()
  username?: string | null;

  @ApiPropertyOptional({ description: 'Password (or key) for the login. Empty or null removes it.', nullable: true })
  @IsOptional()
  @IsString()
  password?: string | null;

  @ApiPropertyOptional({
    description:
      'Where the token is in the login answer: a dotted path (data.token), a list of paths tried in order, ' +
      'or empty for the whole response body (a plain-text token or a JSON string).',
  })
  @IsOptional()
  @Allow()
  tokenJsonPath?: string | string[];

  @ApiPropertyOptional({ description: 'Token lifetime when the answer does not say; null removes it (30 days).', nullable: true })
  @IsOptional()
  @IsNumber()
  tokenTTLSeconds?: number | null;

  @ApiPropertyOptional({ description: 'Log in again and retry once when a call gets HTTP 401.' })
  @IsOptional()
  @IsBoolean()
  refreshOn401?: boolean;

  @ApiPropertyOptional({
    description:
      'The complete set of headers sent with the login request only (connector headers are not). A name left out ' +
      'is removed; a header the GET answer listed in maskedLoginHeaders, sent back empty, keeps its stored value. ' +
      'null removes them all.',
    nullable: true,
  })
  @IsOptional()
  @IsObject()
  loginHeaders?: Record<string, string> | null;
}

class UpdateOAuth1ConfigDto {
  @ApiPropertyOptional({
    description:
      'OAuth 1.0a consumer key (the application key the provider issued, not a login).',
  })
  @IsOptional()
  @IsString()
  consumerKey?: string;

  @ApiPropertyOptional({ description: 'OAuth 1.0a consumer secret.' })
  @IsOptional()
  @IsString()
  consumerSecret?: string;

  @ApiPropertyOptional({
    description:
      'Access token, for three-legged (user-context) OAuth 1.0a. Empty string removes it.',
  })
  @IsOptional()
  @IsString()
  token?: string;

  @ApiPropertyOptional({
    description: 'Access token secret, paired with `token`. Empty string removes it.',
  })
  @IsOptional()
  @IsString()
  tokenSecret?: string;
}

class ImportToolsDto {
  @ApiProperty({
    enum: ['openapi', 'wsdl', 'graphql', 'grpc', 'postman', 'curl', 'har', 'json', 'mcp', 'odata'],
    description: 'Which parser to run on the supplied content/url.',
    example: 'openapi',
  })
  @IsString()
  source: 'openapi' | 'wsdl' | 'graphql' | 'grpc' | 'postman' | 'curl' | 'har' | 'json' | 'mcp' | 'odata';

  @ApiPropertyOptional({
    description: 'Inline spec content (including .proto text for gRPC). Mutually exclusive with `url`.',
  })
  @IsOptional()
  @IsString()
  content?: string;

  @ApiPropertyOptional({
    description: 'Public URL to fetch the spec from. Mutually exclusive with `content`.',
    example: 'https://api.acme.example/v1/openapi.json',
  })
  @IsOptional()
  @IsString()
  url?: string;

  @ApiPropertyOptional({
    description:
      'OData import: the service path on the connector host (e.g. /sap/opu/odata/sap/API_BUSINESS_PARTNER). ' +
      'Its $metadata is fetched with the connector credentials unless `content` carries the document.',
  })
  @IsOptional()
  @IsString()
  service?: string;

  @ApiPropertyOptional({
    description: 'OData import: only these entity sets (default: all).',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  entitySets?: string[];
}

// ── DTOs for importAll / updateEnvVars ─────────────────────────────────────

class ImportToolDto {
  @ApiProperty({ description: 'Tool name exposed via MCP (must be unique per connector).' })
  @IsString()
  name: string;

  @ApiProperty({ description: 'One-line description shown in MCP tools/list.' })
  @IsString()
  description: string;

  @ApiPropertyOptional({ description: 'If false, the tool is registered but hidden.' })
  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;

  @ApiProperty({
    description: 'JSON Schema describing the tool input parameters.',
    type: 'object',
    additionalProperties: true,
  })
  @IsObject()
  parameters: Record<string, unknown>;

  @ApiProperty({
    description: 'Engine-specific routing: method, path, queryParams, bodyMapping, etc.',
    type: 'object',
    additionalProperties: true,
  })
  @IsObject()
  endpointMapping: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Optional response shaping (field selection, key rename).',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  responseMapping?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: "JSON Schema of the tool's response.",
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  outputSchema?: Record<string, unknown>;
}

class ImportConnectorDto {
  @ApiProperty({ description: 'Connector name.' })
  @IsString()
  name: string;

  @ApiProperty({ enum: ConnectorType })
  @IsEnum(ConnectorType)
  type: ConnectorType;

  @ApiProperty({ description: 'Root URL.' })
  @IsString()
  baseUrl: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ enum: AuthType })
  @IsOptional()
  @IsEnum(AuthType)
  authType?: AuthType;

  @ApiPropertyOptional({ description: 'Spec URL associated with this connector.' })
  @IsOptional()
  @IsString()
  specUrl?: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' } })
  @IsOptional()
  @IsObject()
  headers?: Record<string, string>;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' } })
  @IsOptional()
  @IsObject()
  envVars?: Record<string, string>;

  @ApiPropertyOptional({
    description: 'Tools to seed under this connector. Skipped if the connector already has tools with the same names.',
    type: [ImportToolDto],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ImportToolDto)
  tools?: ImportToolDto[];

  // Written by export-all for non-admins: the names of the secrets it left
  // empty. Accepted so that such a backup can be restored as downloaded;
  // nothing is read from them, the empty values in envVars/headers are what
  // gets stored.
  @ApiPropertyOptional({
    description: 'Env vars whose values the export withheld. Ignored on import.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  maskedEnvVars?: string[];

  @ApiPropertyOptional({
    description: 'Headers whose values the export withheld. Ignored on import.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  maskedHeaders?: string[];
}

class ImportAllDto {
  @ApiProperty({
    description: 'Bulk-import payload: an array of connectors with their tools.',
    type: [ImportConnectorDto],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ImportConnectorDto)
  connectors: ImportConnectorDto[];

  // The envelope export-all wraps around `connectors`. The global
  // ValidationPipe forbids unknown properties, so without these a backup file
  // was rejected as downloaded. Informational only.
  @ApiPropertyOptional({ description: 'Backup format version, as written by export-all.' })
  @IsOptional()
  @IsString()
  version?: string;

  @ApiPropertyOptional({ description: 'When the backup was exported.' })
  @IsOptional()
  @IsString()
  exportedAt?: string;

  @ApiPropertyOptional({
    description: 'Whether the export carried secret values. Ignored on import.',
  })
  @IsOptional()
  @IsBoolean()
  secretsIncluded?: boolean;
}

class ImportFileDto {
  @ApiProperty({
    description:
      'Contents of a file written by export-all or :id/export, JSON or YAML. ' +
      'Parsed with the YAML core schema (JSON is a subset of it).',
    example: 'version: "1.0"\nconnectors:\n  - name: Acme CRM\n    type: REST\n    baseUrl: https://api.acme.test\n',
  })
  @IsString()
  @MaxLength(IMPORT_FILE_MAX_CHARS)
  content: string;
}

/**
 * The same pipe main.ts registers globally, run on the parsed file so a YAML
 * import is validated exactly like a JSON body sent to import-all.
 */
const importFilePipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});

class UpdateEnvVarsDto {
  @ApiProperty({
    description:
      'New env-var map. Replaces the existing map: a name left out is removed. ' +
      'Secrets are returned empty by the read endpoints (see `maskedEnvVars`); ' +
      'sending one back empty keeps its stored value.',
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { ACME_TENANT_ID: '42', ACME_API_KEY: 'sk_…' },
  })
  @IsObject()
  envVars: Record<string, string>;
}

/**
 * Whether an export may carry secret env vars and headers in clear: only for
 * an admin, and never for a read-only management key. A MANAGEMENT_READ key
 * inherits its owner's role, so without the scope check an admin's "read-only"
 * key would hand out every connector credential.
 */
/**
 * The caller's workspace for an export. Exports must never run without one:
 * Prisma reads `organizationId: undefined` as "no filter", which on the
 * multi-tenant Cloud would export every workspace.
 */
function requireOrganizationId(req: any): string {
  const organizationId = req.user?.organizationId;
  if (typeof organizationId !== 'string' || !organizationId) {
    throw new ForbiddenException('No workspace selected');
  }
  return organizationId;
}

function mayExportSecrets(req: any): boolean {
  return req.user?.role === 'ADMIN' && req.mcpKeyScope !== 'MANAGEMENT_READ';
}

const UNRESTRICTED_SCOPE: VisibilityScope = Object.freeze({ restricted: false as const });

/**
 * The health check's `message` for a restricted member who does not own the
 * connector, by status. The real one quotes the provider or the driver.
 */
const MEMBER_HEALTH_MESSAGES: Record<string, string> = {
  healthy: 'Connection successful',
  unhealthy: 'Connection failed. The connector owner or a workspace admin can see why.',
  needs_reauth: 'The provider refused the credential. The connector owner or a workspace admin has to authorize again.',
};

/**
 * Member visibility (settings/member-visibility.service.ts) on this
 * controller: in a workspace set to `restricted`, a member who is not an admin
 * reads only the connectors that hold a tool their roles allow and, for an
 * EDITOR, the connectors they own ("owns" below: `ownsConnector`, never a
 * VIEWER). A connector they own they read in full. Any other they read in
 * the reduced view of connector-member-view.util.ts: its name, type, status
 * and the allowed tools by name and description, never its address, settings
 * or the tools' mappings; routes whose whole answer is settings (the OAuth
 * settings) answer 404 for it. Every GET route with a connector id answers a
 * hidden connector with exactly the 404 an unknown id gets; exports cover
 * owned connectors only. Writes keep their owner-or-admin rule. Admins and
 * open workspaces take today's code path.
 * The route-by-route rules are listed in connectors.member-visibility.spec.ts.
 */

@ApiTags('Connectors')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/connectors')
export class ConnectorsController {
  private readonly logger = new Logger(ConnectorsController.name);

  constructor(
    private readonly connectorsService: ConnectorsService,
    private readonly openApiParser: OpenApiParser,
    private readonly wsdlParser: WsdlParser,
    private readonly graphqlParser: GraphqlParser,
    private readonly postmanParser: PostmanParser,
    private readonly curlParser: CurlParser,
    private readonly harParser: HarParser,
    private readonly mcpClientEngine: McpClientEngine,
    private readonly mcpOAuthService: McpOAuthService,
    private readonly catalogResync: CatalogResyncService,
    private readonly prisma: PrismaService,
    private readonly mcpServer: McpServerService,
    private readonly configService: ConfigService,
    private readonly licenseGuard: LicenseGuardService,
    private readonly mcpServers: McpServersService,
    private readonly deployment: DeploymentService,
    private readonly webhookEvents: WebhookEventsService,
    @Optional() private readonly edition?: EditionService,
    @Optional() private readonly userCredentials?: UserCredentialsService,
    // Not @Optional: Nest refuses to boot without it. It is missing only in
    // unit specs that build the controller by hand and predate the setting.
    private readonly visibility?: MemberVisibilityService,
    // Drops a token obtained with old login settings. Optional for the same
    // reason as `visibility`.
    @Optional() private readonly loginTokens?: LoginTokenService,
    private readonly grpcEngine?: GrpcEngine,
    private readonly usageAnalytics?: UsageAnalyticsSettingsService,
  ) {
    this.encryptionKey = getRequiredSecret(
      'ENCRYPTION_KEY',
      this.configService.get<string>('ENCRYPTION_KEY'),
    );
  }

  private readonly encryptionKey: string;

  private assertOrgMatch(connector: any, req: any) {
    if (connector.organizationId !== req.user.organizationId) {
      throw new ForbiddenException('Resource not found');
    }
  }

  /** The caller's member visibility; unrestricted for admins and open workspaces. */
  private scopeFor(req: any): Promise<VisibilityScope> {
    return this.visibility ? this.visibility.scopeFor(req.user) : Promise.resolve(UNRESTRICTED_SCOPE);
  }

  /** A connector the scope may not see: exactly the 404 ConnectorsService.findById gives an unknown id. */
  private assertVisible(scope: VisibilityScope, connector: { userId: string; tools?: Array<{ id: string }> }, id: string) {
    if (!canSeeConnector(scope, { userId: connector.userId, tools: connector.tools ?? [] })) {
      throw new NotFoundException(`Connector ${id} not found`);
    }
  }

  /**
   * For a restricted member: another workspace's connector stays the 403 it is
   * today, a hidden one is a 404. Nothing at all for admins and open workspaces.
   */
  private async hideUnlessVisible(req: any, connector: any, id: string): Promise<void> {
    const scope = await this.scopeFor(req);
    if (!scope.restricted) return;
    this.assertOrgMatch(connector, req);
    this.assertVisible(scope, connector, id);
  }

  /** `tools` narrowed to the ones the scope may see (all of them for the owner). */
  private narrowTools<V extends object>(scope: VisibilityScope, connector: { userId: string }, view: V): V {
    const tools = (view as { tools?: unknown }).tools;
    if (!Array.isArray(tools)) return view;
    return { ...view, tools: visibleTools(scope, connector, tools as Array<{ id: string }>) };
  }

  /**
   * What a restricted member reads of a connector they can see: all of it
   * when they own it, otherwise the reduced view (connector-member-view.util.ts)
   * with the tools their roles allow.
   */
  private viewFor<V extends object>(scope: VisibilityScope, connector: { userId: string }, view: V) {
    const narrowed = this.narrowTools(scope, connector, view);
    return seesMemberView(scope, connector) ? toMemberConnector(narrowed) : narrowed;
  }

  /**
   * For a restricted member: 404 (the body an unknown id gets) unless they own
   * the connector, for a route whose whole answer is the connector's settings.
   * Another workspace's connector stays the 403 it is today. Nothing at all
   * for admins and open workspaces.
   */
  private async hideUnlessFullView(req: any, connector: any, id: string): Promise<void> {
    const scope = await this.scopeFor(req);
    if (!scope.restricted) return;
    this.assertOrgMatch(connector, req);
    if (seesMemberView(scope, connector)) {
      throw new NotFoundException(`Connector ${id} not found`);
    }
  }

  private assertCanCreate(req: any) {
    if (req.user.role === 'VIEWER') {
      throw new ForbiddenException('Viewers cannot modify connectors');
    }
  }

  /** Save-time code tool checks (code-tool-save.util.ts), shared with ToolsController. */
  private get codeToolDeps(): CodeToolSaveDeps {
    return { prisma: this.prisma, edition: this.edition, licenseGuard: this.licenseGuard };
  }

  private assertCanWrite(connector: any, req: any) {
    this.assertOrgMatch(connector, req);
    if (req.user.role === 'VIEWER') {
      throw new ForbiddenException('Viewers cannot modify connectors');
    }
    if (connector.userId !== req.user.sub && req.user.role !== 'ADMIN') {
      throw new ForbiddenException('Only the connector owner or an admin can modify this connector');
    }
  }

  @Get()
  @ApiOperation({
    summary: 'List connectors for current organization',
    description:
      'Every connector of your workspace, newest first, with its tools. Secrets are never returned: secret variables and ' +
      'headers come back empty and are named in `maskedEnvVars` / `maskedHeaders`, `authConfig` is left out, and a ' +
      'DATABASE connection string shows its password as `********`. ' +
      '`setupStatus` says whether the connector can serve calls: `ready`, `needs_input` (the variables in ' +
      '`missingVariables` are empty) or `needs_authorization` (a sign-in at the provider is pending). ' +
      'Without `limit` all connectors are returned.\n\n' +
      '```bash\namcp api GET "/api/connectors?limit=50"\n```\n\n' +
      'In a workspace with restricted member visibility, a member who is not an admin gets only the connectors that hold ' +
      'a tool their roles allow and, for an EDITOR, the connectors they own. Any other connector comes back in a reduced view, marked ' +
      '`memberView: true`: `id`, `name`, `type`, `icon`, `isActive`, `credentialScope`, `setupStatus`, `authStatus`, ' +
      '`authStatusCode` and, of the tools their roles allow, `id`, `name`, `description` and `isEnabled`. Its address, ' +
      'variables, headers, instructions and the tools\' parameters and endpoint mappings are left out.',
  })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Page size, 1..200. Omit for all.', example: 50 })
  @ApiQuery({ name: 'offset', required: false, type: Number, description: 'Rows to skip.', example: 0 })
  async list(@Req() req: any, @Query() pagination: PaginationQueryDto) {
    const scope = await this.scopeFor(req);
    if (!scope.restricted) {
      const rows = await this.connectorsService.findByOrg(req.user.organizationId, {
        limit: pagination.limit,
        offset: pagination.offset,
      });
      return rows.map((c) => this.withSetupState(c));
    }
    // Filtered in the query, so limit and offset page over visible rows only.
    // The setup state is computed from all tools, as for an admin.
    const rows = await this.connectorsService.findVisibleByOrg(req.user.organizationId, connectorWhere(scope), {
      limit: pagination.limit,
      offset: pagination.offset,
    });
    return rows.map((c) => this.viewFor(scope, c, this.withSetupState(c)));
  }

  /**
   * The public view of a connector plus whether it can serve calls yet
   * (`setupStatus`, and the variables still empty). The dashboard shows it as
   * a badge; MCP does not list connectors that are not ready.
   */
  private withSetupState<C extends Parameters<typeof toPublicConnector>[0] & {
    type?: string;
    authType: string;
    baseUrl: string;
    config?: unknown;
    credentialScope?: string;
    tools?: Array<{ endpointMapping: unknown }>;
  }>(connector: C) {
    let authConfig: unknown = undefined;
    if (typeof connector.authConfig === 'string' && connector.authConfig) {
      try {
        authConfig = JSON.parse(decrypt(connector.authConfig, this.encryptionKey));
      } catch {
        authConfig = undefined;
      }
    }
    const setup = computeSetupState({
      authType: connector.authType,
      authConfig,
      baseUrl: connector.baseUrl,
      headers: connector.headers,
      envVars: connector.envVars,
      config: connector.config,
      credentialScope: connector.credentialScope,
      toolMappings: connector.tools?.map((t) => t.endpointMapping),
    });
    const perUser = connector.credentialScope === 'USER';
    return {
      ...toPublicConnector(connector),
      setupStatus: setup.status,
      missingVariables: setup.missing,
      // Per-user credentials: the page each user opens to connect their own
      // account, and the variables they enter there (none for a provider sign-in).
      ...(perUser
        ? {
            connectUrl: connectorConnectUrl((connector as { id?: string }).id) ?? null,
            userVariables: userVariableNames(connector.config),
          }
        : {}),
      // A seller authorization at an IOP gateway (Lazada, Miravia, AliExpress
      // seller): the connector page shows its Authorize button. Not a secret;
      // absent on every other connector.
      ...(isIopAuth(connector.authType, authConfig) ? { tokenProvider: IOP_TOKEN_PROVIDER } : {}),
      // A SHEIN store authorization, likewise.
      ...(isSheinAuth(connector.authType, authConfig) ? { tokenProvider: SHEIN_TOKEN_PROVIDER } : {}),
      // A CA certificate is stored: the edit page offers to replace or remove
      // it. Never the certificate; absent when there is none.
      ...(connector.type === 'DATABASE' && hasCaCertificate(authConfig, connector.envVars)
        ? { hasCaCertificate: true }
        : {}),
    };
  }

  @Post()
  @ApiOperation({
    summary: 'Create a new connector',
    description:
      'Creates a hand-built connector. For an app in the catalogue, `POST /api/adapters/{slug}/import` is simpler: it ' +
      'creates the connector with its tools in one call. A new connector has no tools: add them with ' +
      '`POST /api/connectors/{id}/import` (from a spec, Postman, cURL, HAR or JSON), `POST /api/connectors/{id}/import-spec` ' +
      '(from `specUrl`), `POST /api/connectors/{id}/discover-tools` (MCP connectors) or the Tools endpoints.\n\n' +
      'A key typed into `baseUrl` or a header is moved into an encrypted variable and referenced as `{{VAR}}`. ' +
      'The connector is added to your default MCP server. File Search connectors are created with ' +
      '`POST /api/file-search/connectors` instead. 403 for VIEWERs or when the plan allows no more connectors.',
  })
  @ApiBody({
    type: CreateConnectorDto,
    examples: {
      rest: {
        summary: 'REST API with a bearer token',
        value: {
          name: 'Acme CRM',
          type: 'REST',
          baseUrl: 'https://api.acme.example/v1',
          authType: 'BEARER_TOKEN',
          authConfig: { token: 'sk_live_…' },
          specUrl: 'https://api.acme.example/v1/openapi.json',
        },
      },
      mcp: {
        summary: 'Remote MCP server',
        value: { name: 'Docs MCP', type: 'MCP', baseUrl: 'https://mcp.example.com/mcp', authType: 'NONE' },
      },
    },
  })
  async create(@Req() req: any, @Body() dto: CreateConnectorDto) {
    this.assertCanCreate(req);
    if ((dto.type as string) === 'FILE_SEARCH') {
      // Set up through the File Search wizard: test, scan, describe, activate.
      throw new BadRequestException('File Search connectors are set up with the File Search wizard (POST /api/file-search/connectors).');
    }
    this.assertUsableBaseUrl(dto.baseUrl, dto.type);
    if (dto.type === 'GRPC') this.assertGrpcSettings({ ...dto, authType: dto.authType ?? 'NONE' });
    if (dto.type === 'EMAIL') this.assertUsableEmailSettings(dto.config, dto.baseUrl);
    // A key typed into the URL or a header (`https://api.telegram.org/bot<token>`)
    // moves into an encrypted variable and is referenced as {{VAR}}.
    const secrets = new SecretExtractor(dto.name, dto.envVars);
    const guarded = SECRET_GUARDED_TYPES.has(dto.type)
      ? {
          ...dto,
          baseUrl: secrets.extractUrl(dto.baseUrl, 'baseUrl'),
          headers: secrets.extractHeaders(dto.headers, 'headers') as Record<string, string> | undefined,
        }
      : dto;
    // Variables typed with a hand-built connector: cleaned as on every later edit.
    const envVars = dto.envVars
      ? this.normalizeVariables({ ...dto, config: null }, dto.envVars)
      : undefined;
    const data =
      envVars || secrets.changed
        ? { ...guarded, envVars: { ...(envVars ?? {}), ...secrets.newEnvVars } }
        : guarded;
    await this.licenseGuard.checkCanCreateConnector(req.user.sub, req.user.organizationId);
    if (dto.webhookEnabled === true) {
      await this.licenseGuard.checkCanEnableWebhook(req.user.organizationId);
    }
    const connector = await this.connectorsService.create(req.user.sub, req.user.organizationId, data);
    if (secrets.changed) {
      this.logger.log(
        `Moved ${secrets.moved.length} secret literal(s) of new connector ${connector.id} into variables`,
      );
    }

    // Auto-create default tools for DATABASE connectors
    if (dto.type === 'DATABASE') {
      const readOnly = (dto.config as any)?.readOnly !== false;
      const defaultTools = this.connectorsService.generateDefaultDatabaseTools(dto.baseUrl, readOnly);
      for (const tool of defaultTools) {
        try {
          await this.prisma.mcpTool.create({
            data: {
              connectorId: connector.id,
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters as any,
              endpointMapping: tool.endpointMapping as any,
            },
          });
        } catch (err: any) {
          if (err.code !== 'P2002') throw err; // skip duplicates
        }
      }
      await this.mcpServer.reloadConnectorTools(connector.id);
      this.logger.log(`Auto-created ${defaultTools.length} default tools for DATABASE connector ${connector.id}`);
    }

    // Auto-create the five generic GraphQL helper tools for every GRAPHQL
    // connector — schema_url, schema (proxy + filter), query, mutation,
    // subscription. Catalog adapters already get these via
    // adapters/catalog.ts; this branch covers user-created connectors so the
    // same out-of-the-box experience exists everywhere.
    if (dto.type === 'GRAPHQL') {
      const builtinTools = buildGraphqlBuiltinTools({
        prefix: slugifyForPrefix(dto.name),
        displayName: dto.name,
        baseUrl: data.baseUrl,
        schemaUrl: (dto.config as { schemaUrl?: string } | undefined)?.schemaUrl,
      });
      for (const tool of builtinTools) {
        try {
          await this.prisma.mcpTool.create({
            data: {
              connectorId: connector.id,
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters as any,
              endpointMapping: tool.endpointMapping as any,
            },
          });
        } catch (err: any) {
          if (err.code !== 'P2002') throw err; // skip duplicates
        }
      }
      await this.mcpServer.reloadConnectorTools(connector.id);
      this.logger.log(
        `Auto-created ${builtinTools.length} generic GraphQL helper tools for connector ${connector.id}`,
      );
    }

    // OData built-ins (list services, describe, query, get) for ODATA
    // connectors and REST connectors that carry config.odata, so an OData
    // service is usable before anyone imports or writes a single tool.
    if (wantsODataBuiltins(dto.type, dto.config)) {
      const settings = normalizeSettings((dto.config as { odata?: unknown } | undefined)?.odata);
      const builtinTools = buildODataBuiltinTools({
        prefix: odataToolPrefix({ toolPrefix: settings.toolPrefix, name: dto.name }),
        displayName: dto.name,
        sap: !!settings.sap,
        listed: !!settings.services?.length,
      });
      for (const tool of builtinTools) {
        try {
          await this.prisma.mcpTool.create({
            data: {
              connectorId: connector.id,
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters as any,
              endpointMapping: tool.endpointMapping as any,
            },
          });
        } catch (err: any) {
          if (err.code !== 'P2002') throw err; // skip duplicates
        }
      }
      await this.mcpServer.reloadConnectorTools(connector.id);
      this.logger.log(
        `Auto-created ${builtinTools.length} OData helper tools for connector ${connector.id}`,
      );
    }

    // Email connectors have no endpoints to map: the mailbox is the API, and
    // the fixed tool set (list folders, search, read, flag, move, draft,
    // send) is created with the connector.
    if (dto.type === 'EMAIL') {
      const builtinTools = buildEmailBuiltinTools({
        prefix: emailToolPrefix({
          toolPrefix: (dto.config as { email?: { toolPrefix?: unknown } } | undefined)?.email?.toolPrefix,
          name: dto.name,
        }),
        displayName: dto.name,
      });
      for (const tool of builtinTools) {
        try {
          await this.prisma.mcpTool.create({
            data: {
              connectorId: connector.id,
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters as any,
              endpointMapping: tool.endpointMapping as any,
              // send and delete start switched off (email-builtins.ts).
              isEnabled: tool.enabled !== false,
            },
          });
        } catch (err: any) {
          if (err.code !== 'P2002') throw err; // skip duplicates
        }
      }
      await this.mcpServer.reloadConnectorTools(connector.id);
      this.logger.log(`Auto-created ${builtinTools.length} email tools for connector ${connector.id}`);
    }

    // Webhook-enabled connectors get the one builtin tool that reads back
    // what webhook-ingest.controller.ts stored for them. Any connector type
    // may opt in (dto.webhookEnabled), not just a dedicated connector type.
    if (wantsWebhookBuiltins(dto.webhookEnabled)) {
      const builtinTools = buildWebhookBuiltinTools({
        prefix: webhookToolPrefix({
          toolPrefix: (dto.config as { webhook?: { toolPrefix?: unknown } } | undefined)?.webhook?.toolPrefix,
          name: dto.name,
        }),
        displayName: dto.name,
      });
      for (const tool of builtinTools) {
        try {
          await this.prisma.mcpTool.create({
            data: {
              connectorId: connector.id,
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters as any,
              endpointMapping: tool.endpointMapping as any,
            },
          });
        } catch (err: any) {
          if (err.code !== 'P2002') throw err; // skip duplicates
        }
      }
      await this.mcpServer.reloadConnectorTools(connector.id);
      this.logger.log(`Auto-created ${builtinTools.length} webhook tool(s) for connector ${connector.id}`);
    }

    // Put the connector on a server straight away. Assigning it was a separate
    // page most people never found: of the 84 workspaces that imported a
    // working connector in the last fortnight, 49 never attached it to
    // anything, so their tools were reachable by nobody. Additive, so an
    // existing server keeps what it already had, and detaching is one click.
    const attachedTo = await this.mcpServers.attachToDefaultServer(
      req.user.sub,
      req.user.organizationId,
      connector.id,
    );
    if (attachedTo) {
      this.logger.log(
        `Attached connector ${connector.id} to MCP server ${attachedTo.id}`,
      );
    }

    return { ...toPublicConnector(connector), attachedToServer: attachedTo, ...secrets.summary() };
  }

  /**
   * The variables to store for a connector, cleaned like the catalog import
   * does it (see normalizeAddressVariables): a base-URL variable gets its
   * https://, a tenant field pasted as a whole address keeps its first label.
   * A catalog connector stores its resolved base URL, so the template comes
   * from the catalog, and its tenant fields are single labels; a hand-built
   * connector keeps its template as the base URL itself.
   */
  /**
   * Refuse, field by field, a catalog connector variable this edit changes to
   * a value its adapter cannot use (env-var-checks.ts). Only changed values
   * are checked, so a stored value never blocks an unrelated edit; a
   * hand-built connector has no adapter and is not checked.
   */
  private assertCatalogValues(
    connector: { envVars?: unknown; config?: unknown },
    next: Record<string, string>,
  ): void {
    assertCatalogValues(connector, next);
  }

  /**
   * The variables with the adapter's derived settings (derived-settings.ts)
   * looked up again for each source this edit changes: Atlassian's cloudId
   * when the site changes, removed when the site is cleared. A site that
   * answers without one is refused on its field, as in the setup form.
   */
  private async withDerivedSettings(
    connector: { envVars?: unknown; config?: unknown },
    next: Record<string, string>,
  ): Promise<Record<string, string>> {
    return withDerivedSettings(connector, next);
  }

  private normalizeVariables(
    connector: { baseUrl: string | null; type: string; config?: unknown },
    values: Record<string, string>,
  ): Record<string, string> {
    return normalizeConnectorVariables(connector, values);
  }

  /**
   * Reject a base URL that cannot work, with a message that says what to do.
   * Single-label hostnames are only refused on cloud — self-hosted instances
   * legitimately reach services by Docker network name.
   */
  /**
   * The email settings must be usable before anything is saved: an IMAP host,
   * and on Cloud encryption and standard ports (email-settings.ts). Values
   * that are still {{VARIABLES}} are checked when the call resolves them.
   */
  private assertUsableEmailSettings(config: unknown, baseUrl?: string): void {
    const email = (config as { email?: Record<string, unknown> } | undefined)?.email;
    const templated = JSON.stringify(email ?? {}).includes('{{');
    if (templated) return;
    try {
      resolveEmailSettings(email, { cloud: this.deployment.isCloud(), baseUrl });
    } catch (err) {
      if (err instanceof EmailConnectorError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  /**
   * An email connector's login is edited without the stored values (they are
   * never sent to the browser): an empty username or password keeps the
   * stored one. The separate SMTP login is kept when the request leaves it
   * out, replaced when it names one (an empty SMTP password keeps the stored
   * one), and removed when smtpUsername is sent empty.
   */
  private mergeEmailAuthConfig(
    stored: string | null,
    incoming: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    // Nothing sent: the stored login stays as it is.
    if (!incoming || typeof incoming !== 'object') return undefined;
    let current: Record<string, unknown> = {};
    if (stored) {
      try {
        current = JSON.parse(decrypt(stored, this.encryptionKey)) as Record<string, unknown>;
      } catch {
        current = {};
      }
    }
    const given = (key: string) => {
      const v = incoming[key];
      return typeof v === 'string' && v !== '' ? v : undefined;
    };
    const merged: Record<string, unknown> = {};
    const keep = (key: string, value: unknown) => {
      if (value !== undefined) merged[key] = value;
    };
    keep('username', given('username') ?? current.username);
    keep('password', given('password') ?? current.password);
    keep('mechanism', given('mechanism') ?? current.mechanism);
    if (!('smtpUsername' in incoming)) {
      keep('smtpUsername', current.smtpUsername);
      keep('smtpPassword', current.smtpPassword);
    } else if (given('smtpUsername')) {
      keep('smtpUsername', given('smtpUsername'));
      keep('smtpPassword', given('smtpPassword') ?? current.smtpPassword);
    }
    return merged;
  }

  private assertUsableBaseUrl(baseUrl: string, type: string): void {
    const problem = validateBaseUrl(baseUrl, {
      type,
      requirePublicHost: this.deployment.isCloud(),
    });
    if (problem) throw new BadRequestException(problem);
  }

  private assertGrpcSettings(settings: Parameters<typeof validateGrpcSettings>[0]): void {
    try {
      validateGrpcSettings(settings);
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
  }

  @Get('proxy-availability')
  @ApiOperation({
    summary: 'Whether the proxy / web-unblocker is configured on this instance',
    description:
      'Returns { available: true } only when CONNECTOR_PROXY_URL is set. ' +
      'The UI uses this to show or hide the per-tool "Use proxy" checkbox. ' +
      '`egressIps` lists the addresses direct calls leave from (EGRESS_IPS), ' +
      'shown on the connector page for servers that only accept approved IPs.',
  })
  async proxyAvailability() {
    return { available: !!process.env.CONNECTOR_PROXY_URL, egressIps: egressIps() };
  }

  @Get('health-check')
  @ApiOperation({
    summary: 'Test connectivity of all active connectors',
    description:
      'Runs a health check against all active connectors and returns their status. Each check is a real request to the ' +
      'provider, the one `POST /api/connectors/:id/test` makes, except that a catalog adapter\'s own check call that ' +
      'passed is not repeated for 12 hours; `message` then says when it ran. A connector whose credential the provider ' +
      'refused for good is reported as `needs_reauth` without being called again. In a workspace with restricted ' +
      'member visibility, a member who is not an admin gets only the connectors they can see in the list; for one ' +
      'they do not own, `message` is a fixed sentence per status instead of the provider\'s answer, which can name ' +
      'the host or the database.',
  })
  @ApiResponse({
    status: 200,
    schema: {
      type: 'object',
      example: {
        total: 2,
        healthy: 1,
        unhealthy: 1,
        connectors: [
          { id: 'cmob60dvv00c01zrpeujwmnep', name: 'HubSpot', type: 'REST', status: 'healthy', message: 'Connection successful', latencyMs: 231 },
          { id: 'cmob61abc00c11zrpq3x8kdm2', name: 'Acme CRM', type: 'REST', status: 'unhealthy', message: 'Auth handshake reached the API, but the credentials were rejected. Update authConfig and retry.', latencyMs: 118 },
        ],
      },
    },
  })
  async healthCheck(@Req() req: any) {
    const scope = await this.scopeFor(req);
    const allConnectors = !scope.restricted
      ? await this.connectorsService.findByOrg(req.user.organizationId)
      : await this.connectorsService.findVisibleByOrg(req.user.organizationId, connectorWhere(scope));
    const active = allConnectors.filter((c) => c.isActive);

    const results = await Promise.allSettled(
      active.map(async (c) => {
        const start = Date.now();
        // The provider refused this connector's credential for good: asking
        // again on every dashboard load only earns the same refusal.
        if (c.authStatus === 'needs_reauth') {
          return {
            id: c.id,
            name: c.name,
            type: c.type,
            status: 'needs_reauth',
            message: c.authStatusMessage ?? 'The provider refused the credential; authorize again.',
            latencyMs: 0,
          };
        }
        try {
          const result = await this.connectorsService.testConnection(c.id, { sweep: true });
          return {
            id: c.id,
            name: c.name,
            type: c.type,
            status: result.ok ? 'healthy' : 'unhealthy',
            message: result.message,
            latencyMs: Date.now() - start,
          };
        } catch (err: any) {
          return {
            id: c.id,
            name: c.name,
            type: c.type,
            status: 'unhealthy',
            message: err.message,
            latencyMs: Date.now() - start,
          };
        }
      }),
    );

    const statuses = results.map((r, i) => {
      if (r.status !== 'fulfilled') return { status: 'error', message: 'Check failed' };
      // A restricted member who does not own the connector gets the outcome,
      // not the provider's or driver's own words: those can name the host,
      // the port or the database.
      return seesMemberView(scope, active[i])
        ? { ...r.value, message: MEMBER_HEALTH_MESSAGES[r.value.status] ?? MEMBER_HEALTH_MESSAGES.unhealthy }
        : r.value;
    });

    const healthy = statuses.filter((s: any) => s.status === 'healthy').length;

    return {
      total: active.length,
      healthy,
      unhealthy: active.length - healthy,
      connectors: statuses,
    };
  }

  /**
   * Cloud, once the plan or trial has ended: an administrator can still take
   * the connectors and tools along, without any stored credential
   * (credential-free-export.util.ts); nobody else can. True when that applies.
   */
  private async exportsWithoutCredentials(req: any, organizationId: string): Promise<boolean> {
    if (!(await this.licenseGuard.hasNoRunningPlan(organizationId))) return false;
    if (req.user?.role !== 'ADMIN') {
      throw new ForbiddenException(
        'This workspace has no active plan. Only a workspace administrator can export its connectors.',
      );
    }
    return true;
  }

  /** authConfig is in no export; decrypted here so that its values are found where they were typed in again. */
  private credentialFreeExport(connectors: any[]) {
    return toCredentialFreeEnvelope(
      connectors.map((c) => {
        if (!c.authConfig) return c;
        try {
          return { ...c, authConfig: JSON.parse(decrypt(c.authConfig, this.encryptionKey)) };
        } catch {
          return { ...c, authConfig: null };
        }
      }),
    );
  }

  @Get('export-all')
  @ApiOperation({
    summary: 'Export all connectors and tools as JSON for backup/migration',
    description:
      'Returns all connectors with their tools, environment variables, ' +
      'and configuration. authConfig is never exported. Secret environment ' +
      'variables and headers are exported only to admins, so that a backup ' +
      'can be restored; for every other role, and for a read-only ' +
      '(MANAGEMENT_READ) API key, they are left empty and named in ' +
      '`maskedEnvVars` / `maskedHeaders`, and a DATABASE connection string ' +
      'shows its password as `********`. A database password kept in ' +
      'authConfig is in no export, so a restored connector needs it typed in again. ' +
      'The built-in Usage Analytics connector is left out: an administrator adds it on the Analytics page. ' +
      'In a workspace with restricted member visibility, a member who is not ' +
      'an admin exports only the connectors they own, and a VIEWER none. ' +
      'On AnythingMCP Cloud, once the plan or trial has ended, only an admin can export, and the file holds no ' +
      'credential: every environment variable and every fixed header is empty and named in `maskedEnvVars` / ' +
      '`maskedHeaders`, and a credential typed into an address, a setting or a tool shows as `********`.',
  })
  async exportAll(@Req() req: any) {
    const organizationId = requireOrganizationId(req);
    const withoutCredentials = await this.exportsWithoutCredentials(req, organizationId);
    const scope = await this.scopeFor(req);
    if (!scope.restricted) {
      const allConnectors = await this.prisma.connector.findMany({
        where: { organizationId, NOT: USAGE_ANALYTICS_CONNECTOR },
        include: { tools: true },
      });
      return withoutCredentials
        ? this.credentialFreeExport(allConnectors)
        : toExportEnvelope(allConnectors, mayExportSecrets(req));
    }
    const owned = await this.prisma.connector.findMany({
      where: { AND: [{ organizationId, NOT: USAGE_ANALYTICS_CONNECTOR }, ownedConnectorWhere(scope)] },
      include: { tools: true },
    });
    return withoutCredentials ? this.credentialFreeExport(owned) : toExportEnvelope(owned, mayExportSecrets(req));
  }

  @Get(':id/export')
  @ApiOperation({
    summary: 'Export one connector and its tools as a JSON or YAML file',
    description:
      'Same file format as export-all, with a single entry in `connectors`, ' +
      'so it can be restored with import-all or import. authConfig is never ' +
      'exported. Secret environment variables and headers are exported only ' +
      'to admins; for every other role, and for a read-only (MANAGEMENT_READ) ' +
      'API key, they are left empty and named in `maskedEnvVars` / `maskedHeaders`, ' +
      'and a DATABASE connection string shows its password as `********`. A database ' +
      'password kept in authConfig is in no export. ' +
      'The `X-Secrets-Included` response header says which it was. In a workspace with restricted member ' +
      'visibility, a member who is not an admin gets 404 for a connector they do not own, and a VIEWER for every connector. ' +
      'On AnythingMCP Cloud, once the plan or trial has ended, the same limits apply as for export-all.\n\n' +
      '```bash\ncurl -s "$AMCP_URL/api/connectors/<id>/export?format=yaml" -H "Authorization: Bearer $AMCP_API_KEY" -o acme.yaml\n```',
  })
  @ApiQuery({ name: 'format', required: false, enum: ['json', 'yaml'], description: 'File format (default json).', example: 'yaml' })
  async exportOne(
    @Req() req: any,
    @Param('id') id: string,
    @Query('format') format: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fmt = (format ?? 'json').toLowerCase() as ExportFormat;
    if (!EXPORT_FORMATS.includes(fmt)) {
      throw new BadRequestException('format must be "json" or "yaml"');
    }
    const organizationId = requireOrganizationId(req);
    const withoutCredentials = await this.exportsWithoutCredentials(req, organizationId);
    const scope = await this.scopeFor(req);
    // Scoped in the query itself: a connector of another workspace (or, for a
    // restricted member, one they do not own) is simply not found, so its
    // existence is not revealed either.
    const connector = await this.prisma.connector.findFirst({
      where: !scope.restricted ? { id, organizationId } : { AND: [{ id, organizationId }, ownedConnectorWhere(scope)] },
      include: { tools: true },
    });
    if (!connector) {
      throw new NotFoundException('Connector not found');
    }
    if (isUsageAnalyticsConnector(connector)) {
      throw new BadRequestException('The built-in Usage Analytics connector cannot be exported. An administrator adds it on the Analytics page.');
    }

    const secretsIncluded = !withoutCredentials && mayExportSecrets(req);
    const data = withoutCredentials
      ? this.credentialFreeExport([connector])
      : toExportEnvelope([connector], secretsIncluded);
    res.setHeader('X-Secrets-Included', String(secretsIncluded));
    res.setHeader(
      'Content-Type',
      fmt === 'yaml' ? 'application/yaml; charset=utf-8' : 'application/json; charset=utf-8',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${exportFileName(connector.name, fmt)}"`,
    );
    return serializeExport(data, fmt);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get connector details',
    description:
      'In a workspace with restricted member visibility, a member who is not an admin gets 404 for a connector they ' +
      'cannot see. For a connector they own as an EDITOR they get all of it, with only the MCP servers they can see. For ' +
      'any other they get the reduced view of `GET /api/connectors` (`memberView: true`): what it is called, whether ' +
      'it works and the tools their roles allow by name and description, without its address, variables, headers, ' +
      'instructions, MCP servers or the tools\' parameters and endpoint mappings.',
  })
  async findOne(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    this.assertOrgMatch(connector, req);
    const scope = await this.scopeFor(req);
    if (!scope.restricted) {
      return this.withSetupState(connector);
    }
    this.assertVisible(scope, connector as any, id);
    if (seesMemberView(scope, connector)) {
      return this.viewFor(scope, connector, this.withSetupState(connector));
    }
    // findById loads `mcpServers: [{ mcpServerId }]` with the connector.
    const view: any = this.narrowTools(scope, connector, this.withSetupState(connector));
    const servers: Array<{ mcpServerId: string }> = Array.isArray(view.mcpServers) ? view.mcpServers : [];
    const serverIds = servers.map((s) => s.mcpServerId);
    if (serverIds.length === 0) return view;
    // A server holding a visible connector is visible by the servers rule, so
    // today this keeps every entry; asked anyway so the two rules cannot drift.
    const visible = await this.prisma.mcpServerConfig.findMany({
      where: { AND: [{ id: { in: serverIds }, organizationId: connector.organizationId }, serverWhere(scope)] },
      select: { id: true },
    });
    const keep = new Set(visible.map((s) => s.id));
    return { ...view, mcpServers: servers.filter((s) => keep.has(s.mcpServerId)) };
  }

  @Get(':id/webhook/url')
  @ApiOperation({
    summary: 'The inbound webhook URL for this connector',
    description:
      'Computed by the server from SERVER_URL, like GET /api/connectors/oauth/redirect-uri, so it always matches ' +
      'the path webhook-ingest.controller.ts listens on. Connector owner or admin; in a workspace with restricted ' +
      'member visibility, a member who is not an admin gets 404 for a connector they cannot see.',
  })
  async webhookUrl(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    await this.hideUnlessVisible(req, connector, id);
    this.assertCanWrite(connector, req);
    return { url: `${this.serverBaseUrl()}/api/webhooks/${connector.id}` };
  }

  @Get(':id/webhook/events')
  @ApiOperation({
    summary: 'Recent webhook deliveries for this connector, for the dashboard',
    description:
      'Metadata only, unlike the `<prefix>_recent_events` MCP tool: `payload` is left out, since it can carry ' +
      'whatever personal data the provider sent (e.g. a Stripe customer\'s name, e-mail and address) and the ' +
      'dashboard only ever shows type, id and time. Each event was verified (signature checked) before being ' +
      'stored. Gated like any other connector setting: the connector owner or an admin. In a workspace with ' +
      'restricted member visibility, a member who is not an admin gets 404 for a connector they cannot see.',
  })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer' }, description: 'At most this many events (default 20, max 50).' })
  @ApiQuery({ name: 'since', required: false, schema: { type: 'string' }, description: 'ISO 8601 timestamp; only events received at or after this time.' })
  async webhookEventsList(
    @Req() req: any,
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('since') since?: string,
  ) {
    const connector = await this.connectorsService.findById(id);
    await this.hideUnlessVisible(req, connector, id);
    this.assertCanWrite(connector, req);
    const events = await this.webhookEvents.recentEvents(connector.id, connector.organizationId, {
      limit: limit !== undefined ? Number(limit) : undefined,
      since,
    });
    return {
      events: events.map(({ id: eventId, provider, eventType, externalId, receivedAt }) => ({
        id: eventId,
        provider,
        eventType,
        externalId,
        receivedAt,
      })),
    };
  }

  /** Shared with oauthCallbackUrl(); both compute from SERVER_URL so a dashboard link always matches the live route. */
  private serverBaseUrl(): string {
    return (this.configService.get<string>('SERVER_URL') || 'http://localhost:4000').replace(/\/+$/, '');
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update connector' })
  async update(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateConnectorDto,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);
    if (dto.isActive === true && !connector.isActive && isUsageAnalyticsConnector(connector)) {
      // Free on every plan, but its switch on the Analytics page decides.
      if (!(await this.usageAnalytics?.get(connector.organizationId))?.enabled) {
        throw new ConflictException('Usage reports are switched off in this workspace. An administrator switches them on under Analytics.');
      }
    } else if (dto.isActive === true && !connector.isActive) {
      // Switching a paused connector back on counts against the plan's cap (Cloud).
      await this.licenseGuard.checkCanActivateConnector(connector.organizationId, connector.type as string);
    }
    // So does turning inbound webhooks on (off -> on only; turning them off is free).
    if (dto.webhookEnabled === true && !connector.webhookEnabled) {
      await this.licenseGuard.checkCanEnableWebhook(connector.organizationId);
    }
    if ((connector.type as string) === 'FILE_SEARCH' && (dto.config !== undefined || dto.baseUrl !== undefined || dto.authConfig !== undefined)) {
      throw new BadRequestException('Change the source of a File Search connector on its Files tab.');
    }
    if (dto.baseUrl !== undefined) {
      this.assertUsableBaseUrl(dto.baseUrl, connector.type);
    }
    if ((connector.type as string) === 'EMAIL' && dto.config && 'email' in (dto.config as object)) {
      this.assertUsableEmailSettings(dto.config, dto.baseUrl ?? connector.baseUrl);
    }
    // Switching to OAuth 1.0a writes a whole authConfig through this route,
    // so it gets the same check as PATCH :id/oauth1-config.
    if ((dto.authType ?? connector.authType) === 'OAUTH1') {
      const consumerKey = dto.authConfig?.consumerKey;
      if (typeof consumerKey === 'string') {
        assertConsumerKeyIsNotEmail(consumerKey.trim());
      }
    }
    // The form was filled from a masked copy: a secret it sends back empty
    // means "unchanged", not "erase".
    const ctx = secretContext(connector);
    const data = { ...dto };
    if (connector.type === 'DATABASE' && dto.baseUrl !== undefined) {
      // The connection string was shown with its password masked.
      data.baseUrl = keepMaskedUrlPassword(dto.baseUrl, connector.baseUrl);
    }
    if (hasHttpBaseUrl(connector.type) && dto.baseUrl !== undefined) {
      // A secret still stored in the base URL was shown as ********: the
      // URL sent back as shown keeps the stored one (and the extraction
      // below then moves the secret into a variable).
      const kept = keepMaskedBaseUrl(dto.baseUrl, connector.baseUrl);
      if (kept === null) {
        throw new BadRequestException(
          'The base URL still contains a hidden secret (********). Type the full address again, secret included: it is then stored in an encrypted variable.',
        );
      }
      data.baseUrl = kept;
    }
    if ((connector.type as string) === 'EMAIL') {
      data.authConfig = this.mergeEmailAuthConfig(connector.authConfig, dto.authConfig);
    }
    if (dto.envVars) {
      // Cleaned as in PUT :id/env-vars: this route stores variables too.
      data.envVars = this.normalizeVariables(
        { ...connector, baseUrl: dto.baseUrl ?? connector.baseUrl },
        mergeMaskedEnvVars(dto.envVars, connector.envVars, ctx),
      );
      this.assertCatalogValues(connector, data.envVars);
      data.envVars = await this.withDerivedSettings(connector, data.envVars);
    }
    if (dto.headers) {
      data.headers = mergeMaskedHeaders(dto.headers, connector.headers, ctx);
    }
    if (connector.type === 'GRPC' && (dto.authType || dto.authConfig || dto.headers)) {
      this.assertGrpcSettings({
        baseUrl: dto.baseUrl ?? connector.baseUrl,
        authType: dto.authType ?? connector.authType,
        authConfig: dto.authConfig ?? this.readAuthConfig(connector.authConfig) ?? undefined,
        headers: data.headers,
      });
    }
    // A key typed into the base URL or a header moves into an encrypted
    // variable. Only what this request writes is scanned: a stored header the
    // form sent back masked (and a catalog connector's resolved headers) is
    // left as it is.
    const secrets = new SecretExtractor(
      connector.name,
      (data.envVars ?? connector.envVars) as Record<string, string> | null,
    );
    if (SECRET_GUARDED_TYPES.has(connector.type)) {
      if (data.baseUrl !== undefined) data.baseUrl = secrets.extractUrl(data.baseUrl, 'baseUrl');
      if (data.headers) {
        const stored = (connector.headers as Record<string, unknown> | null) ?? {};
        const written = new Set(
          Object.keys(data.headers).filter((name) => data.headers![name] !== stored[name]),
        );
        data.headers = secrets.extractHeaders(data.headers, 'headers', written) as Record<string, string>;
      }
      if (Object.keys(secrets.newEnvVars).length > 0) {
        data.envVars = {
          ...((data.envVars ?? connector.envVars ?? {}) as Record<string, string>),
          ...secrets.newEnvVars,
        };
      }
    }
    // A connector whose users enter their own values of some variables: no
    // value of those is stored on it again, and a field that refers to one
    // as {{NAME}} cannot be overwritten with a value, which would then be
    // sent for every user.
    const perUser = this.perUserVariablesOf(connector);
    if (perUser.length > 0) {
      if (dto.authType !== undefined && dto.authType !== connector.authType) {
        throw new BadRequestException(
          'This connector asks every user for their own credentials. Switch it back to a shared sign-in ' +
            'before changing how it signs in.',
        );
      }
      if (data.envVars) {
        const cleared = { ...(data.envVars as Record<string, string>) };
        for (const name of variablesKeptEmpty(connector.config, perUser)) cleared[name] = '';
        data.envVars = cleared;
      }
      const storedAuth = this.readAuthConfig(connector.authConfig);
      const refersBefore = (name: string) =>
        unreferencedUserVariables([name], { baseUrl: connector.baseUrl, headers: connector.headers, authConfig: storedAuth })
          .length === 0;
      const dropped = unreferencedUserVariables(perUser.filter(refersBefore), {
        baseUrl: data.baseUrl ?? connector.baseUrl,
        headers: data.headers ?? connector.headers,
        authConfig: data.authConfig ?? storedAuth,
      });
      const mergedConfig =
        dto.config && typeof dto.config === 'object' && !Array.isArray(dto.config)
          ? { ...((connector.config as Record<string, unknown> | null) ?? {}), ...(dto.config as Record<string, unknown>) }
          : connector.config;
      const nextAuth = data.authConfig ?? storedAuth ?? undefined;
      const misplaced =
        userVariableEligibilityProblem({
          type: connector.type,
          authType: connector.authType,
          authConfig: nextAuth,
          config: mergedConfig,
          webhookEnabled: dto.webhookEnabled ?? connector.webhookEnabled,
        }) ??
        userVariablePlacementProblem(perUser, {
          baseUrl: data.baseUrl ?? connector.baseUrl,
          config: mergedConfig,
          authConfig: nextAuth,
          headers: data.headers ?? connector.headers,
        });
      if (misplaced) {
        throw new BadRequestException(
          `${misplaced} This connector asks every user for their own credentials: switch it back to a shared ` +
            'sign-in before making this change.',
        );
      }
      if (dropped.length > 0) {
        throw new BadRequestException(
          `This connector asks every user for their own ${dropped.join(', ')}. This change would replace ` +
            `${dropped.map((n) => `{{${n}}}`).join(', ')} with one value for everyone. Keep the variable where it ` +
            'is, or switch the connector back to a shared sign-in first.',
        );
      }
    }
    // `config` also carries keys no form edits: the catalog adapter's slug,
    // version and baselines (logo, re-sync), a database adapter's
    // deniedTables. The database settings form sends only { readOnly }, and
    // writing that as the whole object silently dropped the rest. Merge, so a
    // form changes what it shows and nothing else; a key is cleared by
    // sending it as null.
    if (dto.config && typeof dto.config === 'object' && !Array.isArray(dto.config)) {
      const existing =
        connector.config && typeof connector.config === 'object' && !Array.isArray(connector.config)
          ? (connector.config as Record<string, unknown>)
          : {};
      // Built key by key: the keys come from the request body, so the
      // prototype-polluting names are dropped rather than spread in.
      const merged = new Map<string, unknown>(Object.entries(existing));
      for (const [k, v] of Object.entries(dto.config as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        // Set only by PATCH :id/credential-scope, which also empties the
        // connector's own values of those variables.
        if (k === USER_VARIABLES_CONFIG_KEY || k === USER_VARIABLES_FALLBACK_CONFIG_KEY) continue;
        if (v === null) merged.delete(k);
        else merged.set(k, v);
      }
      data.config = Object.fromEntries(merged);
    }
    // A catalog connector keeps its certificate in a variable as well: both
    // copies change together, or the next variable edit would bring back the
    // old one.
    const certificateVariable =
      dto.caCertificate === undefined ? undefined : caCertificateVariable(connector.config);
    if (certificateVariable) {
      data.envVars = {
        ...((data.envVars ?? connector.envVars ?? {}) as Record<string, string>),
        [certificateVariable]: storableCaCertificate(dto.caCertificate, data.baseUrl ?? connector.baseUrl),
      };
    }
    let updated = await this.connectorsService.update(id, data);
    // Usage reports may have been switched off since the check above. Whoever switches
    // them off pauses the connector afterwards, so one of the two sees the other.
    if (
      dto.isActive === true &&
      isUsageAnalyticsConnector(connector) &&
      !(await this.usageAnalytics?.get(connector.organizationId))?.enabled
    ) {
      updated = await this.connectorsService.update(id, { isActive: false });
    }

    // webhookEnabled flipping off -> on or on -> off creates/removes the one
    // builtin tool a webhook-enabled connector ships with (webhook-builtins.ts).
    // Create only ran at connector creation (see POST above); without this, a
    // connector that opted in later via this route got no tool, and one that
    // opted out kept serving a tool for an endpoint that now answers 401 to
    // everything.
    if (!connector.webhookEnabled && updated.webhookEnabled) {
      const builtinTools = buildWebhookBuiltinTools({
        prefix: webhookToolPrefix({
          toolPrefix: (updated.config as { webhook?: { toolPrefix?: unknown } } | null)?.webhook
            ?.toolPrefix,
          name: updated.name,
        }),
        displayName: updated.name,
      });
      for (const tool of builtinTools) {
        try {
          await this.prisma.mcpTool.create({
            data: {
              connectorId: updated.id,
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters as any,
              endpointMapping: tool.endpointMapping as any,
            },
          });
        } catch (err: any) {
          if (err.code !== 'P2002') throw err; // already exists
        }
      }
      this.logger.log(
        `Auto-created ${builtinTools.length} webhook tool(s) for connector ${updated.id} (webhookEnabled turned on)`,
      );
    } else if (connector.webhookEnabled && !updated.webhookEnabled) {
      // Matched by endpointMapping.method, not by recomputing the tool's
      // name: a rename or toolPrefix change in the same request must not
      // leave the old tool behind under its original name.
      const connectorTools =
        (connector as { tools?: Array<{ id: string; endpointMapping: unknown }> }).tools ?? [];
      const webhookToolIds = connectorTools
        .filter(
          (t: { endpointMapping: unknown }) =>
            (t.endpointMapping as { method?: string } | null)?.method === 'webhook_recent_events',
        )
        .map((t: { id: string }) => t.id);
      if (webhookToolIds.length > 0) {
        await this.prisma.mcpTool.deleteMany({ where: { id: { in: webhookToolIds } } });
        this.logger.log(
          `Removed ${webhookToolIds.length} webhook tool(s) for connector ${updated.id} (webhookEnabled turned off)`,
        );
      }
    }

    // The registry keeps its own copy of the connector — base URL, headers,
    // auth — and reads it on every call. Without this, a changed base URL
    // showed in the form and was ignored by every tool until the next
    // restart; the env-vars and tool routes already reload, this one did not.
    await this.mcpServer.reloadConnectorTools(id);
    return { ...toPublicConnector(updated), ...secrets.summary() };
  }

  /** The stored OAuth2 grant, or undefined when there is none or it cannot be read. */
  private readOAuthGrant(authConfig: string | null): string | undefined {
    if (!authConfig) return undefined;
    try {
      const cfg = JSON.parse(decrypt(authConfig, this.encryptionKey));
      return typeof cfg?.grant === 'string' ? cfg.grant : undefined;
    } catch {
      return undefined;
    }
  }

  @Get(':id/oauth-config')
  @ApiOperation({
    summary: 'Read the non-secret OAuth2 settings of a connector',
    description:
      'Returns the endpoints, client id and token-endpoint auth method so the ' +
      'UI can show the current configuration. The client secret and the issued ' +
      'tokens are never returned — only booleans saying whether they are set. ' +
      'In a workspace with restricted member visibility, a member who is not an admin gets 404 for a connector ' +
      'they do not own: the client id, endpoints and scopes are settings of the connector.',
  })
  async getOAuthConfig(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    this.assertOrgMatch(connector, req);
    await this.hideUnlessFullView(req, connector, id);

    let cfg: Record<string, unknown> = {};
    if (connector.authConfig) {
      try {
        cfg = JSON.parse(decrypt(connector.authConfig, this.encryptionKey));
      } catch {
        // Unreadable config (e.g. rotated key) — report it as empty rather
        // than failing the page load.
      }
    }
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const adapterSlug = (connector.config as { adapterSlug?: string } | null)?.adapterSlug;
    return {
      clientId: str(cfg.clientId),
      grant: isMachineGrant(cfg.grant) ? String(cfg.grant) : 'authorization_code',
      authorizationUrl: str(cfg.authorizationUrl),
      tokenUrl: str(cfg.tokenUrl),
      scopes: str(cfg.scopes),
      parUrl: str(cfg.parUrl),
      // As stored, {{VARIABLES}} included: they are settings, not secrets.
      authorizationParams: readAuthorizationParams(cfg.authorizationParams),
      // Report what the token service will actually do. With nothing stored,
      // the client_credentials and password grants send HTTP Basic, not body
      // credentials; showing "in body" there made the form misstate every
      // such connector.
      tokenAuthMethod:
        str(cfg.tokenAuthMethod) ||
        (isMachineGrant(cfg.grant) ? 'client_secret_basic' : 'client_secret_post'),
      // What the authorization will do: the row's own setting, else the
      // catalog adapter's (see resolvePkce).
      pkce: resolvePkce(
        cfg,
        adapterSlug ? getAdapter(adapterSlug)?.connector.authConfig : undefined,
      ),
      hasClientSecret: !!cfg.clientSecret,
      // The password grant's credentials (Datto's API key and secret) are
      // never returned, like the client secret.
      hasUsername: !!cfg.username,
      hasPassword: !!cfg.password,
      hasAccessToken: !!cfg.accessToken,
      hasRefreshToken: !!cfg.refreshToken,
    };
  }

  /** 403 EDITION_REQUIRED without Enterprise; fails closed when the edition cannot be read. */
  private async assertUserCredentialsLicensed(organizationId: string): Promise<void> {
    if (!this.edition) throw new ForbiddenException(`${USER_CREDENTIALS_FEATURE} is not available on this server.`);
    await this.edition.assertEnterprise(organizationId, USER_CREDENTIALS_FEATURE);
  }

  @Patch(':id/credential-scope')
  @ApiOperation({
    summary: 'Choose a shared credential or per-user sign-in for a connector',
    description:
      'USER (Enterprise) on an OAuth2 connector removes the tokens stored on the ' +
      'connector; from then on every call carries the caller\'s own sign-in. ' +
      'USER with `userVariables` (API key, token or login connectors, when the server sets ' +
      'USER_VARIABLE_CREDENTIALS=true) makes every user enter their own values of those variables; ' +
      'the connector\'s own values are removed unless `sharedFallback` is true. ' +
      'SHARED removes every user\'s own sign-in; the connector then needs one ' +
      'authorization of its own again.',
  })
  async updateCredentialScope(
    @Req() req: any,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateCredentialScopeDto,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);
    let userVariables: string[] | undefined;
    if (dto.credentialScope === 'USER') {
      await this.assertUserCredentialsLicensed(connector.organizationId);
      let authConfig: Record<string, unknown> | undefined;
      try {
        authConfig = connector.authConfig
          ? JSON.parse(decrypt(connector.authConfig, this.encryptionKey))
          : undefined;
      } catch {
        authConfig = undefined;
      }
      const how = userCredentialModeOf(
        {
          type: connector.type,
          authType: connector.authType,
          authConfig,
          config: connector.config,
          webhookEnabled: connector.webhookEnabled,
          renewsBearerToken: !!withTokenRenewal(connector.authType, authConfig, connector.config, {})?.tokenRenewal,
        },
        { variablesEnabled: userVariableCredentialsEnabled() },
      );
      if (how.mode === null) throw new BadRequestException(how.reason);
      if (how.mode === 'oauth') {
        if (dto.userVariables?.length || dto.sharedFallback) {
          throw new BadRequestException(
            'Users of this connector sign in through the provider, so there are no variables for them to enter. ' +
              'Leave userVariables and sharedFallback out.',
          );
        }
      } else {
        const checked = checkUserVariableNames(dto.userVariables);
        if ('error' in checked) {
          throw new BadRequestException(
            `This connector has no provider sign-in for each user, so every user enters their own values. ${checked.error}`,
          );
        }
        userVariables = checked.names;
        // A user's own values are checked with the connection test before
        // they are stored. So the test has to tell right from wrong first:
        // pass with the values the connector has now (a test that cannot
        // pass would lock everyone out), and fail with values that are not
        // anyone's (a test that passes without the sign-in, a public health
        // check or a WSDL, would accept whatever a user types).
        if (connector.credentialScope !== 'USER') {
          // Refuses here what the switch itself would refuse, before any test.
          const preview = await this.connectorsService.previewUserVariableSwitch(id, userVariables);
          const test = await this.connectorsService.testConnection(id, { userId: req.user.sub });
          if (!test.ok) {
            throw new BadRequestException(
              'The connection test has to pass with the connector\'s current values before every user enters ' +
                `their own: it is how their values are checked. It answered: ${test.message}`,
            );
          }
          const nobodys = Object.fromEntries(
            userVariables.map((name) => [name, `amcp-check-${randomBytes(9).toString('hex')}`]),
          );
          const blind = await this.connectorsService.testConnection(id, {
            userId: req.user.sub,
            as: preview,
            userVariables: nobodys,
          });
          if (blind.ok) {
            throw new BadRequestException(
              'The connection test passes without these values, so it could not tell a user\'s own values from ' +
                'wrong ones. Set a health check path that needs the sign-in, then switch.',
            );
          }
        }
      }
    }
    if (dto.sharedFallback && !userVariables) {
      throw new BadRequestException('A shared fallback exists only for per-user variables (userVariables).');
    }
    // Unchanged for a provider sign-in and for the way back to shared.
    const updated = userVariables
      ? await this.connectorsService.setCredentialScope(id, dto.credentialScope, {
          userVariables,
          sharedFallback: dto.sharedFallback === true,
          actorUserId: req.user.sub,
        })
      : await this.connectorsService.setCredentialScope(id, dto.credentialScope, { actorUserId: req.user.sub });
    await this.reloadToolsQuietly(id);
    return {
      credentialScope: updated.credentialScope,
      ...(userVariables ? { userVariables, sharedFallback: sharedFallbackEnabled(updated.config) } : {}),
    };
  }

  @Get(':id/my-credential')
  @ApiOperation({
    summary: 'Your own sign-in to a connector with per-user credentials',
    description:
      'Whether you are connected, since when, and whether the provider refused your sign-in. ' +
      '`available` says whether the workspace may use per-user sign-in at all (Enterprise). No token is returned. ' +
      'In a workspace with restricted member visibility, a member who is not an admin gets 404 for a connector ' +
      'they cannot see.',
  })
  async getMyCredential(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    this.assertOrgMatch(connector, req);
    await this.hideUnlessVisible(req, connector, id);
    const available = (await this.edition?.hasEnterprise(connector.organizationId)) ?? false;
    // Whether this server offers per-user values (USER_VARIABLE_CREDENTIALS), so
    // the dashboard knows to offer the switch on a connector without OAuth2.
    const variablesEnabled = userVariableCredentialsEnabled();
    if (!this.userCredentials || connector.credentialScope !== 'USER') {
      return { connected: false, available, variablesEnabled };
    }
    // A connector whose users enter their own values of some variables:
    // which ones (labels only, never a value), and whether this user has.
    const variables = describeUserVariables(connector.config);
    if (variables.length > 0) {
      return {
        ...(await this.userCredentials.status(
          connector.id,
          connector.organizationId,
          req.user.sub,
          variables.map((v) => v.name),
        )),
        available,
        variablesEnabled,
        mode: 'variables',
        variables,
        sharedFallback: sharedFallbackEnabled(connector.config),
      };
    }
    return {
      ...(await this.userCredentials.status(connector.id, connector.organizationId, req.user.sub)),
      available,
      variablesEnabled,
      mode: 'oauth',
    };
  }

  @Put(':id/my-credential')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Enter your own values for a connector with per-user variables',
    description:
      'For a connector whose users each enter their own credentials (`mode: "variables"` in ' +
      '`GET :id/my-credential`). Send a value for every per-user variable. They are tried with the ' +
      'connector\'s connection test first and stored only when it passes; a refused login stores nothing. ' +
      'No value is ever returned. In a workspace with restricted member visibility, a member who is not an ' +
      'admin gets 404 for a connector they cannot see.',
  })
  async setMyCredential(
    @Req() req: any,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: SetMyCredentialDto,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertOrgMatch(connector, req);
    await this.hideUnlessVisible(req, connector, id);
    const saved = await saveOwnUserVariables(
      { connectorsService: this.connectorsService, userCredentials: this.userCredentials, edition: this.edition },
      connector,
      req.user.sub,
      dto.variables,
      { via: 'dashboard', ip: req.ip ?? null, userAgent: req.headers?.['user-agent'] ?? null },
    );
    if (saved.ok) return saved.status;
    if (saved.code === 'not_licensed') await this.assertUserCredentialsLicensed(connector.organizationId);
    throw new BadRequestException({
      statusCode: 400,
      code: saved.code,
      ...(saved.kind ? { kind: saved.kind } : {}),
      message: saved.message,
    });
  }

  @Get(':id/user-credentials')
  @ApiOperation({
    summary: 'Who has connected their own account to a per-user connector',
    description:
      'For the connector\'s owner or an admin: every member who stored their own sign-in or values, with ' +
      'their e-mail address and since when. `complete` is false when per-user variables were added after ' +
      'they entered theirs. No token or value is ever returned.',
  })
  async listUserCredentials(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    await this.hideUnlessVisible(req, connector, id);
    this.assertCanWrite(connector, req);
    if (!this.userCredentials || connector.credentialScope !== 'USER') return { users: [] };
    return {
      users: await this.userCredentials.listConnected(
        connector.id,
        connector.organizationId,
        userVariableNames(connector.config),
      ),
    };
  }

  @Delete(':id/my-credential')
  @ApiOperation({
    summary: 'Disconnect your own account from a connector with per-user credentials',
    description:
      'Removes your stored tokens. The provider-side authorization stays until you revoke it there. ' +
      'In a workspace with restricted member visibility, a member who is not an admin gets 404 for a connector ' +
      'they cannot see.',
  })
  async deleteMyCredential(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    this.assertOrgMatch(connector, req);
    await this.hideUnlessVisible(req, connector, id);
    const removed = this.userCredentials
      ? await this.userCredentials.remove(connector.id, connector.organizationId, req.user.sub, {
          via: 'dashboard',
          ip: req.ip ?? null,
          userAgent: req.headers?.['user-agent'] ?? null,
        })
      : false;
    return { removed };
  }

  /** The registry holds a snapshot of the connector; refresh it after a change. */
  private async reloadToolsQuietly(connectorId: string): Promise<void> {
    try {
      await this.mcpServer.reloadConnectorTools(connectorId);
    } catch (err: any) {
      this.logger.warn(`Failed to reload tools for connector ${connectorId}: ${err?.message ?? err}`);
    }
  }

  @Patch(':id/oauth-config')
  @ApiOperation({
    summary: 'Update the OAuth2 settings of a connector (partial)',
    description:
      'Merges the supplied fields into the connector\'s existing authConfig ' +
      'instead of replacing it, so the stored access/refresh tokens and the ' +
      'endpoints established during authorization are preserved. Omitted ' +
      'fields keep their current value; send an empty string to clear one. ' +
      'Use `tokenAuthMethod` when a provider rejects credentials sent in the ' +
      'request body (RFC 6749 §2.3.1 client_secret_basic) — DATEV requires ' +
      'it. Use `grant` for APIs that issue tokens without a user sign-in: ' +
      '`client_credentials`, or `password` with `username` and `password` ' +
      '(Datto RMM, whose 100-hour tokens come with no refresh token).',
  })
  async updateOAuthConfig(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateOAuthConfigDto,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);

    if (connector.authType !== 'OAUTH2') {
      throw new BadRequestException('Connector auth type must be OAUTH2');
    }

    // Only forward what the caller actually sent, so a partial edit (e.g.
    // just the auth method) never blanks the other settings.
    const patch: Record<string, unknown> = {};
    for (const key of [
      'clientId',
      'clientSecret',
      'authorizationUrl',
      'tokenUrl',
      'scopes',
      'username',
      'password',
    ] as const) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }
    if (dto.parUrl !== undefined) {
      // Empty = no PAR: stored as absent, so a catalog adapter's PAR URL can
      // still be adopted by a row without an authorization URL of its own.
      const parUrl = dto.parUrl.trim();
      if (parUrl && !/^https?:\/\//i.test(parUrl) && !parUrl.startsWith('{{')) {
        throw new BadRequestException('parUrl must be an http(s) URL');
      }
      patch.parUrl = parUrl || undefined;
    }
    if (dto.authorizationParams !== undefined) {
      // The whole set is replaced. None is stored as absent.
      const parsed = parseAuthorizationParams(dto.authorizationParams ?? {});
      if ('error' in parsed) throw new BadRequestException(parsed.error);
      patch.authorizationParams =
        Object.keys(parsed.params).length > 0 ? parsed.params : undefined;
    }
    if (dto.grant !== undefined) {
      // The authorization-code flow is the default and is stored as no grant
      // at all, which is what every connector authorized so far carries.
      patch.grant = isMachineGrant(dto.grant) ? dto.grant : undefined;
    }
    if (dto.tokenAuthMethod !== undefined) {
      // Empty = back to the default (credentials in the body). Except that
      // "in the body" is not the default of the client_credentials and
      // password grants — the token service sends HTTP Basic there unless
      // told otherwise — so for those the form's "in body" choice has to be
      // stored as such, or saving the form would quietly switch e.g. Amadeus
      // back to Basic.
      const grant =
        dto.grant !== undefined ? dto.grant : this.readOAuthGrant(connector.authConfig);
      patch.tokenAuthMethod =
        dto.tokenAuthMethod || (isMachineGrant(grant) ? 'client_secret_post' : undefined);
    }
    if (dto.pkce !== undefined) {
      // Stored either way: an explicit `true` must also beat a catalog
      // adapter's `pkce: false` (see resolvePkce).
      patch.pkce = dto.pkce;
    }

    if (Object.keys(patch).length === 0) {
      return { message: 'Nothing to update' };
    }

    assertClientKeysDiffer(connector, this.readAuthConfig(connector.authConfig), patch);
    await this.connectorsService.updateAuthConfigMerge(id, patch);
    if (patch.clientId !== undefined || patch.clientSecret !== undefined) {
      await this.syncCatalogAuthVariables(connector, ['clientId', 'clientSecret']);
    }
    // The tool registry holds its own decrypted copy of authConfig; without a
    // reload the old client settings stay in use until the next restart.
    await this.mcpServer.reloadConnectorTools(id);
    return { message: 'OAuth configuration updated' };
  }

  @Get(':id/login-token-config')
  @ApiOperation({
    summary: 'Read the Login → Token settings of a connector',
    description:
      'Returns the login URL, method, body, token path, token lifetime, re-login switch and the headers of the login ' +
      'request, so the editor can show the stored configuration. Username and password are never returned, only ' +
      'whether they are set; a login header holding a stored secret comes back empty and is named in ' +
      '`maskedLoginHeaders`; a login body with a literal secret is left out (`loginBodyHidden`). An empty ' +
      '`tokenJsonPath` means the whole response body is the token. ' +
      'In a workspace with restricted member visibility, a member who is not an admin gets 404 for a connector ' +
      'they do not own.',
  })
  async getLoginTokenConfig(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    this.assertOrgMatch(connector, req);
    await this.hideUnlessFullView(req, connector, id);
    // Like the OAuth settings, answered for any auth type: a connector that
    // does not log in this way gets the empty defaults.
    return toPublicLoginTokenConfig(this.readLoginTokenAuthConfig(connector.authConfig), connector);
  }

  @Patch(':id/login-token-config')
  @ApiOperation({
    summary: 'Update the Login → Token settings of a connector (partial)',
    description:
      'Merges the supplied fields into the stored authConfig instead of replacing it: a field left out keeps its ' +
      'value, and the settings the editor does not show (headerName, headerTemplate, extraHeaders, tokenSource, ' +
      'expiry paths, password hashing …) are never touched. Username and password are only needed when the login ' +
      'body or headers use ${username} / ${password} (or the login has no body). The token obtained with the old ' +
      'settings is dropped, so the next call logs in again.',
  })
  async updateLoginTokenConfig(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateLoginTokenConfigDto,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);
    if (connector.authType !== 'LOGIN_TOKEN') {
      throw new BadRequestException('Connector auth type must be LOGIN_TOKEN');
    }
    const patch: LoginTokenConfigPatch = {};
    for (const key of [
      'loginUrl',
      'loginMethod',
      'loginBody',
      'username',
      'password',
      'tokenJsonPath',
      'tokenTTLSeconds',
      'refreshOn401',
      'loginHeaders',
    ] as const) {
      if (dto[key] !== undefined) (patch as Record<string, unknown>)[key] = dto[key];
    }
    if (Object.keys(patch).length === 0) {
      return { message: 'Nothing to update' };
    }
    const existing = this.readLoginTokenAuthConfig(connector.authConfig);
    const merged = mergeLoginTokenConfig(existing, patch, connector);
    await this.connectorsService.replaceAuthConfig(id, merged);
    await this.loginTokens?.forget(id);
    await this.mcpServer.reloadConnectorTools(id);
    return { message: 'Login settings updated' };
  }

  /** The stored authConfig of a LOGIN_TOKEN connector; empty when unreadable. */
  private readLoginTokenAuthConfig(authConfig: string | null): Record<string, unknown> {
    if (!authConfig) return {};
    try {
      const cfg = JSON.parse(decrypt(authConfig, this.encryptionKey));
      return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
    } catch {
      return {};
    }
  }

  @Patch(':id/oauth1-config')
  @ApiOperation({
    summary: 'Update the OAuth 1.0a credentials of a connector (partial)',
    description:
      'Merges the supplied fields into the connector\'s existing authConfig, ' +
      'so a field left out keeps its stored value — the editor sends only ' +
      'what the user typed, and never receives the stored values back. The ' +
      'consumer key and secret cannot be emptied; an empty `token` or ' +
      '`tokenSecret` removes it (back to two-legged signing).',
  })
  async updateOAuth1Config(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateOAuth1ConfigDto,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);

    if (connector.authType !== 'OAUTH1') {
      throw new BadRequestException('Connector auth type must be OAUTH1');
    }

    const patch: Record<string, unknown> = {};
    for (const key of ['consumerKey', 'consumerSecret'] as const) {
      if (dto[key] === undefined) continue;
      const value = dto[key].trim();
      if (!value) {
        throw new BadRequestException(
          `The ${key === 'consumerKey' ? 'consumer key' : 'consumer secret'} ` +
            'cannot be empty. Leave the field out to keep the stored value.',
        );
      }
      patch[key] = value;
    }
    // Two ImmobilienScout24 installs had the account's e-mail address as the
    // consumer key, and IS24 answered "Consumer not found" to every call. No
    // provider issues consumer keys of that shape.
    if (typeof patch.consumerKey === 'string') {
      assertConsumerKeyIsNotEmail(patch.consumerKey);
    }
    for (const key of ['token', 'tokenSecret'] as const) {
      if (dto[key] === undefined) continue;
      // undefined is dropped when the merged config is serialised, so an
      // empty value removes the field rather than storing "".
      patch[key] = dto[key].trim() || undefined;
    }

    if (Object.keys(patch).length === 0) {
      return { message: 'Nothing to update' };
    }

    await this.connectorsService.updateAuthConfigMerge(id, patch);
    if (patch.consumerKey !== undefined || patch.consumerSecret !== undefined) {
      await this.syncCatalogAuthVariables(connector, [
        'consumerKey',
        'consumerSecret',
      ]);
    }
    // The tool registry holds its own decrypted copy of authConfig and signs
    // every call with it; without a reload the old key stays in use.
    await this.mcpServer.reloadConnectorTools(id);
    return { message: 'OAuth 1.0a credentials updated' };
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete connector' })
  async remove(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);
    await this.connectorsService.remove(id);
    // Unregister tools from in-memory MCP registries after DB cascade delete
    await this.mcpServer.reloadConnectorTools(id);
    return { message: 'Connector deleted' };
  }

  @Post(':id/test')
  @ApiOperation({
    summary: 'Test connector connection',
    description:
      'Makes one request to the provider with the stored settings (for REST the connector\'s `healthcheckPath`, else ' +
      'the read call its catalog adapter declares as its check, else a GET on the base URL) and ' +
      'reports the outcome; nothing is changed. `kind` classifies it: `ok`, `auth_failed` (401/403, check the ' +
      'credentials), `not_found` (reachable, but the path does not exist), `unreachable` (DNS, network, timeout or a ' +
      'blocked address), `unsupported` or `error`. `code` is the provider\'s own error code when its answer names one; ' +
      '`reason` is set when the credentials are not the problem: `ip_not_allowed` (the provider does not accept calls ' +
      'from this server\'s address) or `permission`. A connector with per-user credentials is tested with your own sign-in. ' +
      'Only the connector owner or an admin may test it. In a workspace with restricted member visibility, a member ' +
      'who is not an admin gets 404 for a connector they cannot see.',
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: 'object',
      example: { ok: false, kind: 'auth_failed', httpStatus: 401, message: 'Auth handshake reached the API, but the credentials were rejected. Update authConfig and retry.' },
    },
  })
  async test(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    // A restricted member gets the unknown-id 404 for a connector they cannot
    // see, before the owner-or-admin 403 could tell them it exists.
    await this.hideUnlessVisible(req, connector, id);
    this.assertCanWrite(connector, req);
    return this.connectorsService.testConnection(id, { userId: req.user.sub, interactive: true });
  }

  @Get('oauth/redirect-uri')
  @ApiOperation({
    summary: 'The OAuth redirect URI to register in a provider app',
    description:
      'Computed by the server from SERVER_URL, so it matches what the authorization request sends.',
  })
  oauthRedirectUri() {
    return { redirectUri: this.oauthCallbackUrl() };
  }

  /** Where providers send the browser back; must equal what the user registered. */
  private oauthCallbackUrl(): string {
    return connectorOAuthCallbackUrl(this.configService);
  }

  @Post(':id/oauth/authorize')
  @ApiOperation({
    summary: 'Initiate OAuth2 authorization for a connector',
    description:
      'For MCP connectors: discovers OAuth endpoints via .well-known and optionally registers dynamically. ' +
      'For REST/GraphQL connectors: uses authorizationUrl and tokenUrl from authConfig. ' +
      'Returns an authorization URL for the user to visit.\n\n' +
      'Open `authorizationUrl` in a browser and sign in at the provider; the provider then sends the browser back to ' +
      'this server, which stores the tokens on the connector (or, for per-user credentials, for you only). ' +
      'When the flow cannot start, the answer is `{ "error": "…" }` instead, e.g. for a connector whose auth type is not OAUTH2. ' +
      'In a workspace with restricted member visibility, a member who is not an admin gets 404 for a connector they cannot see.\n\n' +
      '```bash\namcp api POST /api/connectors/cmob60dvv00c01zrpeujwmnep/oauth/authorize --yes\n```',
  })
  @ApiBody({
    required: false,
    schema: {
      type: 'object',
      properties: {
        returnTo: {
          type: 'string',
          maxLength: 500,
          description:
            'Dashboard path to come back to when the authorization is done, e.g. `/connectors/{id}`. ' +
            'Only a path on this site is kept; anything else falls back to the connector page.',
        },
      },
    },
    examples: {
      default: { summary: 'Come back to the connector page', value: {} },
      returnTo: { summary: 'Come back to a given page', value: { returnTo: '/connectors' } },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'The URL to open, or the reason the flow could not start.',
    schema: {
      type: 'object',
      example: { authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=…&state=…' },
    },
  })
  async initiateOAuth(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body?: { returnTo?: string },
  ) {
    const connector = await this.connectorsService.findById(id);
    await this.hideUnlessVisible(req, connector, id);
    // Per-user credentials: every member signs in with their own account,
    // which changes nothing on the connector but that member's own sign-in.
    const forUser = connector.credentialScope === 'USER';
    if (forUser) {
      this.assertOrgMatch(connector, req);
      await this.assertUserCredentialsLicensed(connector.organizationId);
    } else {
      this.assertCanWrite(connector, req);
    }

    if (connector.authType !== 'OAUTH2') {
      return { error: 'Connector auth type must be OAUTH2' };
    }

    try {
      const started = await startConnectorAuthorization(
        {
          connectorsService: this.connectorsService,
          mcpOAuthService: this.mcpOAuthService,
          logger: this.logger,
          encryptionKey: this.encryptionKey,
          callbackUrl: this.oauthCallbackUrl(),
        },
        connector,
        { userId: req.user.sub, forUser, returnTo: body?.returnTo },
      );
      return 'error' in started ? started : { authorizationUrl: started.authorizationUrl };
    } catch (error: any) {
      this.logger.error(`OAuth initiation failed for connector ${id}: ${error.message}`);
      return { error: `OAuth initiation failed: ${error.message}` };
    }
  }

  @Post(':id/discover-tools')
  @ApiOperation({
    summary: 'Discover and import tools from a remote MCP server',
    description:
      'Connects to the remote MCP server using stored credentials, ' +
      'lists all available tools, and imports them as MCP tools.\n\n' +
      'Run it again to pick up tools the remote server added or changed: existing tools are updated, new ones created, ' +
      'and tools the server no longer lists are deprecated (disabled, listed in `deprecated`). MCP connectors only. On failure the answer is ' +
      'a success status (201) with `{"error": "…"}`.',
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: 'object',
      example: { message: 'Imported tools: created 12, updated 0', created: 12, updated: 0, deprecated: [], skipped: [], renameConflicts: [], tools: [{ id: '…', name: 'search_docs', isEnabled: true }] },
    },
  })
  async discoverMcpTools(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);

    if (connector.type !== 'MCP') {
      return { error: 'Tool discovery is only available for MCP connectors' };
    }

    try {
      // Per-user variables: the caller's own values resolve the address and
      // the sign-in, as on a call of theirs.
      const ownVariables = await this.ownVariablesOf(connector, req.user.sub);
      const { baseUrl, headers, authConfig: connectorAuth, envVars: resolvedVars } = this.resolvedAddress(
        connector,
        ownVariables,
      );
      // Per-user credentials: listed with the admin's own sign-in, so the
      // tools are what that account may see; MCP servers answer each user
      // with their own permissions at call time anyway.
      let authConfig = connectorAuth;
      let credentialKey = ownVariables?.credentialKey ?? connector.id;
      if (connector.credentialScope === 'USER' && !ownVariables) {
        if (!this.userCredentials) return { error: 'Per-user sign-in is not available on this server.' };
        const resolved = await this.userCredentials.resolveForCall({
          connectorId: connector.id,
          connectorName: connector.name,
          organizationId: connector.organizationId,
          userId: req.user.sub,
          connectorAuthConfig: connectorAuth,
        });
        authConfig = resolved.authConfig;
        credentialKey = resolved.credentialKey;
      }

      const mcpPath = mcpPathOf(connector.config);
      const remoteTools = await this.mcpClientEngine.listTools({
        baseUrl,
        authType: connector.authType,
        authConfig,
        headers,
        connectorId: credentialKey,
        mcpPath,
        logSecrets: connectorSecretValues({ ...connector, envVars: resolvedVars }),
      });

      const discovered = remoteTools.map((rt) => ({
        name: rt.name,
        description: rt.description || `MCP tool: ${rt.name}`,
        parameters: (rt.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} },
        // '/mcp' here is the historical *default*, not a user choice: when the
        // connector's base URL carries a path of its own, resolveMcpEndpointUrl()
        // treats this value as unset and calls the base URL directly (#501).
        endpointMapping: {
          method: rt.name,
          path: mcpPath ?? '/mcp',
        },
        outputSchema: rt.outputSchema ?? null,
        annotations: rt.annotations ?? null,
      }));

      // A connector installed from an MCP catalog adapter keeps the
      // catalog's policy (tool prefix, tools switched off by default,
      // annotations) when its tools are discovered again.
      return this.createToolsFromParsed(
        connector,
        catalogMcpToolsFor(connector.config, discovered),
      );
    } catch (error: any) {
      // Almost always the remote server refusing the user's setup (sign-in
      // required, wrong URL, 4xx): the user sees the message, nothing for us.
      this.logger.warn(`Tool discovery failed for connector ${id}: ${error.message}`);
      return { error: `Tool discovery failed: ${error.message}` };
    }
  }

  @Post('import-all')
  @ApiOperation({
    summary: 'Import connectors and tools from a backup JSON',
    description:
      'Import a previously exported configuration. Skips connectors ' +
      'with duplicate names. authConfig is never read from the file; a ' +
      'password in a DATABASE connection string is moved into the encrypted authConfig.',
  })
  async importAll(@Req() req: any, @Body() body: ImportAllDto) {
    this.assertCanCreate(req);
    if (body.connectors.length === 0) {
      return { error: 'Provide a "connectors" array with at least one connector' };
    }

    return this.importConnectors(body, req);
  }

  @Post('import')
  @ApiOperation({
    summary: 'Import connectors from an exported JSON or YAML file',
    description:
      'Takes the text of a file written by export-all or :id/export, in JSON ' +
      'or YAML, and imports it like import-all: into the caller\'s ' +
      'organization only, skipping connectors with duplicate names and never ' +
      'reading authConfig from the file. Not to be confused with POST :id/import, ' +
      'which imports tools from an API spec into an existing connector.\n\n' +
      '```bash\namcp api POST /api/connectors/import --data "$(jq -Rs \'{content: .}\' acme.yaml)" --yes\n```',
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: 'object',
      example: { message: 'Imported 1 connectors with 14 tools', created: 1, skipped: 0, tools: 14, errors: [] },
    },
  })
  async importFile(@Req() req: any, @Body() dto: ImportFileDto) {
    this.assertCanCreate(req);
    const parsed = parseImportFile(dto.content);
    const body: ImportAllDto = await importFilePipe.transform(parsed, {
      type: 'body',
      metatype: ImportAllDto,
      data: '',
    });
    return this.importConnectors(body, req);
  }

  /**
   * Create the connectors of an export file in the caller's organization.
   * Shared by import-all and import; the target organization and owner
   * always come from the request, never from the file.
   */
  private async importConnectors(file: ImportAllDto, req: any) {
    // An older export can hold the built-in Usage Analytics connector: only
    // an administrator adds it, on the Analytics page.
    const body = { ...file, connectors: file.connectors.filter((c) => !isUsageAnalyticsConnector(c)) };
    const builtIn = file.connectors.length - body.connectors.length;
    const results = { created: 0, skipped: builtIn, tools: 0, errors: [] as string[] };
    const moves: SecretMoveSummary[] = [];

    // Same base URL check as create and update, run for every connector
    // before anything is written, so a bad file imports nothing.
    file.connectors.forEach((c, i) => {
      if (isUsageAnalyticsConnector(c)) return;
      try {
        this.assertUsableBaseUrl(c.baseUrl, c.type);
      } catch (err: any) {
        throw new BadRequestException(`connectors[${i}].baseUrl: ${err.message}`);
      }
    });

    assertGrpcTools(body.connectors);
    await this.assertImportedCodeTools(body, req);

    for (const c of body.connectors) {
      // Connector names are not unique in the schema, so the P2002 branch
      // below never fired and restoring a backup twice doubled every
      // connector. Match by name within the caller's organization instead.
      const existing = await this.prisma.connector.findFirst({
        where: { organizationId: req.user.organizationId, name: c.name },
        select: { id: true },
      });
      if (existing) {
        results.skipped++;
        continue;
      }

      // Same licence and trial-limit check as POST /api/connectors, run per
      // connector because each one counts towards the limit.
      try {
        await this.licenseGuard.checkCanCreateConnector(req.user.sub, req.user.organizationId);
      } catch (err: any) {
        results.errors.push(`Connector ${c.name}: ${err.message}`);
        break;
      }

      // A backup written before the guard existed may hold keys in URLs,
      // headers and tools: restored, they land in variables instead.
      const secrets = new SecretExtractor(c.name, c.envVars as Record<string, string> | undefined);
      const guarded = SECRET_GUARDED_TYPES.has(c.type);
      // An export carries no authConfig, so a database password restored
      // from it can only be in the connection string: move it there.
      const dbCredentials =
        c.type === 'DATABASE' ? moveUrlCredentials(c.baseUrl, undefined) : null;
      const baseUrl = guarded
        ? secrets.extractUrl(c.baseUrl, 'baseUrl')
        : (dbCredentials?.baseUrl ?? c.baseUrl);
      // A catalog connector's headers are rebuilt from its own template when
      // its variables change (catalog-env-rebuild.util.ts); they are left alone.
      const fromCatalog = !!(c.config as { adapterSlug?: unknown } | undefined)?.adapterSlug;
      const headers =
        guarded && !fromCatalog ? secrets.extractHeaders(c.headers, 'headers') : c.headers;
      // A catalog install's snapshot of its base URL holds the same token
      // (and `config` is returned to every member of the workspace).
      const rawConfig = c.config as Record<string, unknown> | undefined;
      const baseline = rawConfig?.baseUrlBaseline;
      const config =
        guarded && typeof baseline === 'string'
          ? { ...rawConfig, baseUrlBaseline: secrets.extractUrl(baseline, 'config.baseUrlBaseline') }
          : c.config;
      const tools =
        guarded && Array.isArray(c.tools) ? c.tools.map((t) => secrets.extractTool(t)) : c.tools;
      const envVars =
        Object.keys(secrets.newEnvVars).length > 0
          ? { ...((c.envVars as Record<string, string> | undefined) ?? {}), ...secrets.newEnvVars }
          : c.envVars;

      try {
        const connector = await this.prisma.connector.create({
          data: {
            userId: req.user.sub,
            organizationId: req.user.organizationId,
            name: c.name,
            type: c.type,
            baseUrl,
            isActive: c.isActive ?? true,
            authType: c.authType || 'NONE',
            ...(dbCredentials
              ? { authConfig: encrypt(JSON.stringify(dbCredentials.authConfig), this.encryptionKey) }
              : {}),
            specUrl: c.specUrl,
            headers: headers as any,
            config: config as any,
            envVars: envVars as any,
          },
        });
        results.created++;
        const summary = secrets.summary();
        if (summary.secretsMoved || summary.renamedTools) {
          moves.push({
            ...summary,
            secretsMoved: summary.secretsMoved?.map((m) => ({ ...m, field: `${c.name}: ${m.field}` })),
          });
        }

        if (Array.isArray(tools)) {
          for (const t of tools) {
            try {
              await this.prisma.mcpTool.create({
                data: {
                  connectorId: connector.id,
                  name: t.name,
                  description: t.description,
                  isEnabled: t.isEnabled ?? true,
                  parameters: t.parameters as any,
                  endpointMapping: t.endpointMapping as any,
                  responseMapping: t.responseMapping as any,
                  outputSchema: (t.outputSchema ?? null) as any,
                },
              });
              results.tools++;
            } catch (err: any) {
              if (err.code !== 'P2002') {
                results.errors.push(`Tool ${t.name}: ${err.message}`);
              }
            }
          }
          await this.mcpServer.reloadConnectorTools(connector.id);
        }
      } catch (err: any) {
        if (err.code === 'P2002') {
          results.skipped++;
        } else {
          results.errors.push(`Connector ${c.name}: ${err.message}`);
        }
      }
    }

    return {
      message: `Imported ${results.created} connectors with ${results.tools} tools${results.skipped > builtIn ? `, skipped ${results.skipped - builtIn} duplicates` : ''}${builtIn ? ', left out the built-in Usage Analytics connector' : ''}`,
      ...results,
      ...mergeSummaries(moves),
    };
  }

  /**
   * Code tools in an export file get the same checks as a single create (shape,
   * definer rights, writes, `uses` in the caller's organization) and the plan's
   * code tool cap, before anything is written. A file without code tools costs
   * no query. Only connectors not skipped as duplicates count towards the cap.
   */
  private async assertImportedCodeTools(body: ImportAllDto, req: any) {
    const entries: Array<{ label: string; connector: string; name?: string; endpointMapping: unknown }> = [];
    body.connectors.forEach((c, i) => {
      (Array.isArray(c.tools) ? c.tools : []).forEach((t, j) => {
        if (isCodeMethod(t?.endpointMapping)) {
          entries.push({ label: `connectors[${i}].tools[${j}]`, connector: c.name, name: t.name, endpointMapping: t.endpointMapping });
        }
      });
    });
    if (entries.length === 0) return;

    const existing = await this.prisma.connector.findMany({
      where: { organizationId: req.user.organizationId, name: { in: [...new Set(entries.map((e) => e.connector))] } },
      select: { name: true },
    });
    const skippedNames = new Set(existing.map((c) => c.name));
    await assertCodeToolBatch(
      this.codeToolDeps,
      entries,
      { organizationId: req.user.organizationId },
      req.user,
      {
        label: (k) => entries[k].label,
        newCodeTools: entries.filter((e) => !skippedNames.has(e.connector)).length,
      },
    );
  }

  @Post(':id/import-spec')
  @ApiOperation({
    summary: 'Auto-generate MCP tools from API specification',
    description:
      'Reads the spec the connector already points at and creates one tool per operation: the OpenAPI document at ' +
      '`specUrl` (or the stored spec) for REST, the WSDL at `specUrl` or the base URL for SOAP, the schema by ' +
      'introspection for GraphQL, or unary methods by gRPC server reflection. No body. Running it again updates the tools and deprecates (disables) those the spec no longer has. ' +
      'For other sources (Postman, cURL, HAR, JSON, inline content) use `POST /api/connectors/{id}/import`. ' +
      'A spec that cannot be fetched or parsed answers 422; a connector without a spec, or of a type with no spec import, ' +
      'answers a success status (201) with `{"error": "…"}`.',
  })
  async importSpec(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);

    let parsedTools: any[] = [];
    let detectedHealthcheckPath: string | undefined;

    switch (connector.type) {
      case 'REST': {
        let parsed;
        if (connector.specUrl) {
          const specUrl = connector.specUrl;
          parsed = await readRemoteSpec('OpenAPI specification', () =>
            this.openApiParser.parseSpecFromUrl(specUrl),
          );
        } else if (connector.specData) {
          parsed = await readRemoteSpec('OpenAPI specification', () =>
            this.openApiParser.parseSpec(connector.specData as any),
          );
        } else {
          return { error: 'No spec URL or spec data provided for this connector' };
        }
        parsedTools = parsed.tools;
        detectedHealthcheckPath = parsed.healthcheckPath;
        break;
      }
      case 'SOAP': {
        const wsdlUrl = connector.specUrl || (await this.addressFor(connector, req.user.sub)).baseUrl;
        parsedTools = await readRemoteSpec('WSDL', () => this.wsdlParser.parse(wsdlUrl));
        break;
      }
      case 'GRPC':
        parsedTools = await readRemoteSpec('gRPC service definition', () =>
          this.discoverGrpc(connector, req.user.sub),
        );
        break;
      case 'GRAPHQL': {
        const { baseUrl, headers } = await this.addressFor(connector, req.user.sub);
        parsedTools = await readRemoteSpec('GraphQL schema', () =>
          this.graphqlParser.parse(
            baseUrl, headers || undefined, connector.specUrl || undefined,
          ),
        );
        break;
      }
      default:
        return { error: `Spec import not supported for ${connector.type} connectors` };
    }

    // Auto-populate healthcheckPath the first time it's detected (only if the
    // user hasn't set one explicitly — preserves customisations on re-import).
    if (detectedHealthcheckPath && !connector.healthcheckPath) {
      await this.prisma.connector.update({
        where: { id: connector.id },
        data: { healthcheckPath: detectedHealthcheckPath },
      });
    }

    return this.createToolsFromParsed(connector, parsedTools);
  }

  private async discoverGrpc(connector: Awaited<ReturnType<ConnectorsService['findById']>>, userId: string) {
    if (!this.grpcEngine) throw new Error('The gRPC engine is not available.');
    const { baseUrl, headers, authConfig } = await this.addressFor(connector, userId);
    return this.grpcEngine.discover({ baseUrl, headers, authConfig, authType: connector.authType });
  }

  @Post(':id/import')
  @ApiOperation({
    summary: 'Import tools from any source: OpenAPI, Postman, cURL, HAR, WSDL, GraphQL, gRPC',
    description:
      'Parses `content` (inline text) or `url` with the parser named by `source` and creates or updates the ' +
      'connector\'s tools.\n\n' +
      '- `openapi`, `postman`: `content` or `url`.\n' +
      '- `wsdl`: `url` or `content` with the WSDL address, else the connector base URL.\n' +
      '- `graphql`: introspects `url` or the connector base URL.\n' +
      '- `grpc`: a .proto file in `content` or server reflection when omitted. Unary methods only.\n' +
      '- `curl`, `har`, `json`: `content` only. These **add** tools and deprecate nothing; `json` takes ' +
      '`[{name, description, parameters, endpointMapping}]`.\n' +
      '- `mcp`: lists the tools of the remote MCP server (MCP connectors; `url` is an optional MCP path).\n' +
      '- `odata`: `service` path (and optional `entitySets`); its `$metadata` is fetched unless `content` holds it.\n\n' +
      'A full spec import (OpenAPI, WSDL, GraphQL, gRPC, Postman, MCP) deprecates (disables) the tools the spec no longer has; ' +
      'an OData import only those of the same service. Tools are matched by operationId, then by name with method and path, then by method and path when only one tool ' +
      'has them, then by name. `json` matches by name only: a new name always adds a tool. ' +
      'Parse failures answer a success status (201) with `{"error": "…"}`.',
  })
  @ApiBody({
    type: ImportToolsDto,
    examples: {
      openapiUrl: {
        summary: 'OpenAPI from a URL',
        value: { source: 'openapi', url: 'https://api.acme.example/v1/openapi.json' },
      },
      curl: {
        summary: 'One tool from a cURL command',
        value: { source: 'curl', content: "curl -X GET 'https://api.acme.example/v1/customers?limit=10' -H 'Accept: application/json'" },
      },
      odata: {
        summary: 'SAP OData service',
        value: { source: 'odata', service: '/sap/opu/odata/sap/API_BUSINESS_PARTNER', entitySets: ['A_BusinessPartner'] },
      },
    },
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: 'object',
      example: {
        message: 'Imported tools: created 42, updated 3, deprecated 1',
        created: 42,
        updated: 3,
        deprecated: ['get_legacy_report'],
        skipped: [],
        renameConflicts: [],
        tools: [{ id: '…', name: 'list_customers', isEnabled: true }],
      },
    },
  })
  async importTools(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: ImportToolsDto,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);

    if (connector.type === 'GRPC' && dto.source !== 'grpc' && dto.source !== 'json') {
      return { error: 'Use a .proto file, server reflection or JSON tool definitions for a gRPC connector.' };
    }
    if (dto.url && ['openapi', 'wsdl', 'graphql', 'postman'].includes(dto.source)) {
      dto.url = normalizeSpecUrl(dto.url);
    }

    let parsedTools: any[] = [];
    // An OData import covers one service: only that service's tools may be
    // retired by it, never another service's or the built-ins.
    let odataScope: string | undefined;

    let detectedHealthcheckPath: string | undefined;
    let harSkipped: { otherOrigin: number; staticAsset: number; duplicate: number } | undefined;

    try {
      switch (dto.source) {
        case 'openapi': {
          let parsed;
          if (dto.url) {
            parsed = await this.openApiParser.parseSpecFromUrl(dto.url);
          } else if (dto.content) {
            parsed = await this.openApiParser.parseSpec(dto.content);
          } else {
            return { error: 'Provide either content or url for OpenAPI import' };
          }
          parsedTools = parsed.tools;
          detectedHealthcheckPath = parsed.healthcheckPath;
          break;
        }
        case 'wsdl': {
          const wsdlUrl = dto.url || dto.content || (await this.addressFor(connector, req.user.sub)).baseUrl;
          parsedTools = await this.wsdlParser.parse(wsdlUrl);
          break;
        }
        case 'graphql': {
          const resolved = await this.addressFor(connector, req.user.sub);
          const headers = resolved.headers;
          const endpoint = dto.url || resolved.baseUrl;
          parsedTools = await this.graphqlParser.parse(
            endpoint, headers || undefined, dto.url || undefined,
          );
          break;
        }
        case 'grpc': {
          if (connector.type !== 'GRPC') return { error: 'gRPC import requires a gRPC connector.' };
          if (dto.url) return { error: 'Upload .proto content or use reflection on the configured gRPC server.' };
          parsedTools = dto.content !== undefined
            ? parseGrpcProto(dto.content)
            : await this.discoverGrpc(connector, req.user.sub);
          break;
        }
        case 'postman': {
          if (dto.url) {
            parsedTools = await this.postmanParser.parseFromUrl(dto.url);
          } else if (dto.content) {
            parsedTools = await this.postmanParser.parseFromContent(dto.content);
          } else {
            return { error: 'Provide either content (JSON) or url for Postman import' };
          }
          break;
        }
        case 'curl': {
          if (!dto.content) {
            return { error: 'Provide the cURL command(s) in content field' };
          }
          parsedTools = this.curlParser.parse(dto.content);
          break;
        }
        case 'har': {
          if (!dto.content) {
            return { error: 'Provide the HAR file content in the content field' };
          }
          const { baseUrl } = await this.addressFor(connector, req.user.sub);
          const result = this.harParser.parse(dto.content, { baseUrl });
          parsedTools = result.tools;
          harSkipped = result.skipped;
          break;
        }
        case 'json': {
          if (!dto.content) {
            return { error: 'Provide the JSON tool definitions in content field' };
          }
          try {
            const parsed = JSON.parse(dto.content);
            const toolArray = Array.isArray(parsed) ? parsed : parsed.tools || [parsed];
            for (const t of toolArray) {
              if (!t.name || !t.description || !t.endpointMapping) {
                return {
                  error: `Invalid tool definition: each tool must have "name", "description", and "endpointMapping". Got keys: ${Object.keys(t).join(', ')}`,
                };
              }
              parsedTools.push({
                name: t.name,
                description: t.description,
                parameters: t.parameters || { type: 'object', properties: {} },
                endpointMapping: t.endpointMapping,
                responseMapping: t.responseMapping,
                outputSchema: t.outputSchema ?? null,
              });
            }
          } catch (e: any) {
            return { error: `Invalid JSON: ${e.message}` };
          }
          break;
        }
        case 'mcp': {
          if (connector.type !== 'MCP') {
            return { error: 'MCP import source is only available for MCP connectors' };
          }
          const { baseUrl, headers, authConfig, envVars: resolvedVars } = await this.addressFor(connector, req.user.sub);
          const remoteTools = await this.mcpClientEngine.listTools({
            baseUrl,
            authType: connector.authType,
            authConfig,
            headers,
            mcpPath: dto.url || '/mcp',
            connectorId: connector.id,
            logSecrets: connectorSecretValues({ ...connector, envVars: resolvedVars }),
          });
          for (const rt of remoteTools) {
            parsedTools.push({
              name: rt.name,
              description: rt.description || `MCP tool: ${rt.name}`,
              parameters: rt.inputSchema || { type: 'object', properties: {} },
              // dto.url is the optional path the user typed in the import
              // dialog; '/mcp' is the fallback default, which
              // resolveMcpEndpointUrl() treats as unset so a path in the
              // connector's base URL wins (#501).
              endpointMapping: {
                method: rt.name,
                path: dto.url || '/mcp',
              },
              outputSchema: rt.outputSchema ?? null,
              annotations: rt.annotations ?? null,
            });
          }
          break;
        }
        case 'odata': {
          if (!wantsODataBuiltins(connector.type, connector.config)) {
            return {
              error: 'OData import needs an OData connector (or a REST connector with OData settings).',
            };
          }
          let xml = dto.content;
          let service = dto.service ?? '';
          if (!xml) {
            const fetched = (await this.connectorsService.executeConnectorCall(
              connector,
              { method: 'odata_metadata_xml', path: '' },
              { service },
            )) as { service: string; xml: string };
            xml = fetched.xml;
            service = fetched.service;
          }
          parsedTools = parseODataTools(xml, { service, entitySets: dto.entitySets }).tools;
          odataScope = service;
          break;
        }
        default:
          return { error: `Unknown import source: ${dto.source}` };
      }
    } catch (err: any) {
      this.logger.warn(`Import failed for connector ${id}: ${maskUrlUserinfo(String(err?.message ?? err))}`);
      return { error: `Import failed: ${describeSpecError(err)}` };
    }

    if (dto.source === 'json') {
      assertGrpcTools([{ type: connector.type, tools: parsedTools }]);
    }

    // Code tools (from JSON definitions) get the same checks and plan cap as a
    // single create, before anything is written. Only the ones that do not
    // update an existing tool of the same name count towards the cap.
    if (parsedTools.some((t) => isCodeMethod(t?.endpointMapping))) {
      const existingNames = new Set(
        (
          await this.prisma.mcpTool.findMany({
            where: { connectorId: connector.id },
            select: { name: true },
          })
        ).map((t) => t.name),
      );
      await assertCodeToolBatch(this.codeToolDeps, parsedTools, connector, req.user, {
        label: (i) => `Tool ${parsedTools[i]?.name ?? i}`,
        newCodeTools: parsedTools.filter(
          (t) => isCodeMethod(t?.endpointMapping) && !existingNames.has(t.name),
        ).length,
      });
    }

    // Auto-populate healthcheckPath when first detected from an OpenAPI import,
    // preserving any explicit value the user may have set.
    if (detectedHealthcheckPath && !connector.healthcheckPath) {
      await this.prisma.connector.update({
        where: { id: connector.id },
        data: { healthcheckPath: detectedHealthcheckPath },
      });
    }

    // JSON definitions and cURL commands describe a few tools, not a whole
    // API: importing them adds or updates those tools and retires nothing.
    // Retiring everything else is what a full spec import (OpenAPI, WSDL…)
    // means; for a handful of hand-written tools it disabled every other tool
    // of the connector, catalog tools included.
    const additive = dto.source === 'json' || dto.source === 'curl' || dto.source === 'har';
    const result = await this.createToolsFromParsed(
      connector,
      parsedTools,
      additive
        ? () => false
        : odataScope !== undefined
          ? (t) => {
              const em = t.endpointMapping as { method?: string; path?: string } | null;
              return String(em?.path ?? '').startsWith(`${odataScope}/`);
            }
          : undefined,
      dto.source === 'json' ? 'name' : additive ? 'add' : 'spec',
    );
    if (harSkipped) {
      return {
        ...result,
        message: `${result.message} (skipped ${harSkipped.otherOrigin} other-origin, ${harSkipped.staticAsset} static/socket, ${harSkipped.duplicate} duplicate entries)`,
        harSkipped,
      };
    }
    return result;
  }

  @Put(':id/env-vars')
  @ApiOperation({ summary: 'Update environment variables for a connector' })
  async updateEnvVars(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: UpdateEnvVarsDto,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);
    // Clean-ups, field checks, derived settings, catalog credentials rebuilt
    // and tools reloaded: connector-env-write.util.ts, shared with the
    // WooCommerce one-click key callback.
    const { updated, warnings } = await writeConnectorEnvVars(
      { connectorsService: this.connectorsService, mcpServer: this.mcpServer, encryptionKey: this.encryptionKey },
      connector,
      body.envVars || {},
    );
    return { ...toPublicConnector(updated), warnings };
  }

  /**
   * After an auth editor saved client credentials on a catalog connector,
   * copy them to the variables they stand for and rebuild every other field
   * built from those variables.
   *
   * Etsy sends `x-api-key: {{ETSY_CLIENT_ID}}:{{ETSY_CLIENT_SECRET}}` next to
   * the OAuth client, and authConfig.extraHeaders wins over the connector's
   * own headers. A shared secret corrected in the OAuth editor reached
   * authConfig.clientSecret, never the header, and Etsy refused every call
   * with the old key. The values are read back from the stored authConfig,
   * so a client ID corrected in an earlier save is carried over as well.
   */
  private async syncCatalogAuthVariables(
    connector: { id: string; authType: string; config: unknown },
    fields: string[],
  ): Promise<void> {
    const cfg = connector.config as { adapterSlug?: string } | null;
    const adapter = cfg?.adapterSlug ? getAdapter(cfg.adapterSlug) : null;
    if (!adapter || adapter.connector.authType !== connector.authType) return;

    const fresh = await this.connectorsService.findById(connector.id);
    const authConfig = this.readAuthConfig(fresh.authConfig);
    if (!authConfig) return;
    const values = Object.fromEntries(fields.map((f) => [f, authConfig[f]]));
    const typed = variablesForAuthFields(adapter.connector.authConfig, values);
    if (Object.keys(typed).length === 0) return;

    const previousEnvVars = (fresh.envVars as Record<string, string> | null) || {};
    const nextEnvVars = { ...previousEnvVars, ...typed };
    if (Object.entries(typed).every(([k, v]) => previousEnvVars[k] === v)) {
      return;
    }
    const rebuilt = rebuildCatalogCredentials({
      adapter,
      connectorAuthType: connector.authType,
      storedAuthConfig: authConfig,
      storedBaseUrl: fresh.baseUrl,
      storedHeaders: (fresh.headers as Record<string, string> | null) ?? null,
      previousEnvVars,
      nextEnvVars,
    });
    await this.connectorsService.update(connector.id, {
      envVars: nextEnvVars,
      ...(rebuilt.authConfig ? { authConfig: rebuilt.authConfig } : {}),
      ...(rebuilt.baseUrl !== undefined ? { baseUrl: rebuilt.baseUrl } : {}),
      ...(rebuilt.headers ? { headers: rebuilt.headers } : {}),
    });
  }

  /**
   * The connector's address, headers and auth with its variables filled in,
   * as a tool call sends them. Discovery and spec imports used the stored
   * values as they are, so a base URL holding `{{VAR}}` (a key moved out of
   * it, a tenant) was requested literally.
   */
  private resolvedAddress(
    connector: {
      baseUrl: string;
      headers: unknown;
      envVars: unknown;
      authConfig: string | null;
      credentialScope?: string;
      config?: unknown;
    },
    /** The caller's own values, for a connector with per-user variables (ownVariablesOf). */
    ownVariables?: { userVars: Record<string, string> },
  ): {
    baseUrl: string;
    headers: Record<string, string> | undefined;
    authConfig: Record<string, unknown> | undefined;
    /** The variables everything above was resolved from. */
    envVars: Record<string, string>;
  } {
    let envVars = (connector.envVars as Record<string, string> | null) ?? {};
    const perUser = this.perUserVariablesOf(connector);
    if (perUser.length > 0) {
      // Never from the connector's own variables: they are empty for these
      // names, and an empty credential is not to be sent in anyone's name.
      if (!ownVariables) {
        throw new BadRequestException(
          'This connector asks every user for their own credentials, and this request carries none.',
        );
      }
      envVars = effectiveVariables(envVars, perUser, ownVariables.userVars);
    }
    const authConfig = connector.authConfig
      ? JSON.parse(decrypt(connector.authConfig, this.encryptionKey))
      : undefined;
    return {
      baseUrl: interpolateString(connector.baseUrl, envVars),
      headers: interpolateDeep(
        (connector.headers as Record<string, string> | null) ?? undefined,
        envVars,
      ),
      authConfig: authConfig ? interpolateDeep(authConfig, envVars) : undefined,
      envVars,
    };
  }

  /** The variables every user enters for themselves, when the connector asks for them; else none. */
  private perUserVariablesOf(connector: { credentialScope?: string; config?: unknown }): string[] {
    return connector.credentialScope === 'USER' ? userVariableNames(connector.config) : [];
  }

  /**
   * The caller's own values of a connector's per-user variables, or undefined
   * for a connector that has none. Refused (400, with what to do) when the
   * caller has not entered them.
   */
  private async ownVariablesOf(
    connector: {
      id: string;
      name: string;
      organizationId: string;
      credentialScope?: string;
      config?: unknown;
      type?: string;
      authType?: string;
      authConfig?: string | null;
      baseUrl?: string;
      headers?: unknown;
      webhookEnabled?: boolean;
      envVars?: unknown;
    },
    userId: string,
  ): Promise<{ userVars: Record<string, string>; credentialKey: string } | undefined> {
    const userVariables = this.perUserVariablesOf(connector);
    if (userVariables.length === 0) return undefined;
    if (!this.userCredentials) throw new BadRequestException('Per-user sign-in is not available on this server.');
    // As on a call: a user's values go only to a sign-in that takes them,
    // and never where they would choose the server or the name of a field.
    const authConfig = this.readAuthConfig(connector.authConfig ?? null) ?? undefined;
    const problem =
      userVariableEligibilityProblem({
        type: String(connector.type ?? ''),
        authType: String(connector.authType ?? ''),
        authConfig,
        config: connector.config,
        webhookEnabled: connector.webhookEnabled,
      }) ??
      userVariablePlacementProblem(userVariables, {
        baseUrl: connector.baseUrl,
        config: connector.config,
        authConfig,
        headers: connector.headers,
      });
    if (problem) {
      throw new BadRequestException(
        `${problem} Nothing was sent. Change the connector, or switch it back to a shared sign-in.`,
      );
    }
    try {
      return await this.userCredentials.variablesForCall({
        connectorId: connector.id,
        connectorName: connector.name,
        organizationId: connector.organizationId,
        userId,
        userVariables,
        sharedFallback: sharedFallbackValues(connector.config, connector.envVars, userVariables),
      });
    } catch (err) {
      if (err instanceof UserCredentialError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  /** The connector's address and sign-in as the caller's own requests carry them. */
  private async addressFor(
    connector: Parameters<ConnectorsController['resolvedAddress']>[0] & {
      id: string;
      name: string;
      organizationId: string;
    },
    userId: string,
  ) {
    return this.resolvedAddress(connector, await this.ownVariablesOf(connector, userId));
  }

  /** The stored authConfig, or null when there is none or it cannot be read. */
  private readAuthConfig(authConfig: string | null): Record<string, unknown> | null {
    return readStoredAuthConfig(authConfig, this.encryptionKey);
  }

  @Get(':id/catalog-diff')
  @ApiOperation({
    summary:
      'Preview catalog updates for a connector installed from the catalog. ' +
      'Returns the tool diff (safe vs structural) without applying anything.',
    description:
      'Connector owner or admin. In a workspace with restricted member visibility, a member who is not an admin gets ' +
      '404 for a connector they cannot see.',
  })
  async catalogDiff(@Req() req: any, @Param('id') id: string) {
    const connector = await this.connectorsService.findById(id);
    await this.hideUnlessVisible(req, connector, id);
    this.assertCanWrite(connector, req);
    const diff = await this.catalogResync.computeDiff(id);
    if (!diff) {
      return { catalogManaged: false };
    }
    return { catalogManaged: true, ...toPublicCatalogDiff(diff) };
  }

  @Post(':id/resync-catalog')
  @ApiOperation({
    summary:
      'Re-sync a catalog-installed connector with the current catalog. ' +
      'Updates tool descriptions/parameters/endpoints from the catalog while ' +
      'preserving response customisations, role access and manual disables. ' +
      'Never touches credentials or env vars. The base URL moves only when ' +
      'applyBaseUrl=true, and only when catalog-diff reported a change: a ' +
      'different host takes every tool down at once, and the operator may ' +
      'have pointed it at their own region or sandbox on purpose.',
  })
  async resyncCatalog(
    @Req() req: any,
    @Param('id') id: string,
    @Query('applyBaseUrl') applyBaseUrl?: string,
  ) {
    const connector = await this.connectorsService.findById(id);
    this.assertCanWrite(connector, req);
    const { applied, diff } = await this.catalogResync.resync(id, 'full', {
      applyBaseUrl: applyBaseUrl === 'true',
    });
    if (applied) {
      await this.mcpServer.reloadConnectorTools(id);
    }
    return { applied, ...toPublicCatalogDiff(diff) };
  }

  /**
   * Reconcile a connector's tools against a freshly parsed spec.
   *
   * Strategy:
   *   1. Snapshot existing (non-deprecated) tools for the connector.
   *   2. For each parsed tool, find a match in the snapshot: by operationId,
   *      then name + method + path, then method + path when only one tool has
   *      them, then name. JSON definitions match by name alone. See
   *      matchImportedTools.
   *   3. Match found → UPDATE in place, preserving responseMapping (unless
   *      the spec now provides one) and isEnabled, and clearing
   *      deprecatedAt if it was set.
   *   4. No match → CREATE.
   *   5. Snapshot entries not matched by any parsed tool → mark
   *      deprecatedAt = now() and isEnabled = false. We do NOT hard-delete
   *      so ToolRoleAccess and ToolInvocation history survive.
   *
   * This preserves operator customisations (custom responseMapping,
   * role-based access, manual disables) across re-imports without losing
   * the visibility of "this endpoint no longer exists upstream".
   */
  private async createToolsFromParsed(
    connector: { id: string; name: string; type: string; envVars: unknown },
    parsedTools: any[],
    /** Which unmatched existing tools this import may retire (default: all but built-ins). */
    inScope?: (tool: { endpointMapping: unknown }) => boolean,
    /** How a parsed tool finds the tool it updates (see matchImportedTools). */
    matchMode: ImportMatchMode = 'spec',
  ) {
    const connectorId = connector.id;
    const existing = await this.prisma.mcpTool.findMany({
      where: { connectorId },
    });

    // A spec, collection or cURL command may carry a key in a path, query
    // string or header (and the generated name or description repeats it).
    // It moves into an encrypted variable before anything is stored. Names
    // of existing tools are not reserved: a re-import of the same request
    // must match the tool the first import created.
    const secrets = new SecretExtractor(
      connector.name,
      connector.envVars as Record<string, string> | null,
    );
    // A DATABASE tool's "path" is its SQL, not an address.
    if (SECRET_GUARDED_TYPES.has(connector.type)) {
      parsedTools = parsedTools.map((tool) => secrets.extractTool(tool));
    }
    if (Object.keys(secrets.newEnvVars).length > 0) {
      await this.connectorsService.addEnvVars(connectorId, secrets.newEnvVars);
    }
    if (secrets.changed) {
      this.logger.log(
        `Import into connector ${connectorId}: moved ${secrets.moved.length} secret literal(s) into variables, renamed ${secrets.renamedTools.length} tool(s)`,
      );
    }
    const byName = new Map<string, typeof existing[number]>(existing.map((t) => [t.name, t]));
    const matches = matchImportedTools(existing, parsedTools, matchMode);

    const matchedIds = new Set<string>();
    // Matched tools that kept their name because another tool of the
    // connector already has the wanted one (the name is unique per connector).
    const renameConflicts: Array<{ toolId: string; kept: string; wanted: string; ownership: { origin?: 'user' } }> = [];
    // Parsed tools not created because their name is already in use.
    const skipped: string[] = [];
    let createdCount = 0;
    let updatedCount = 0;
    const tools: any[] = [];

    for (const [index, tool] of parsedTools.entries()) {
      const em = tool.endpointMapping as any;
      const match = matches[index];

      if (match) {
        matchedIds.add(match.id);
        // When a different tool holds the wanted name (two endpoints swapped
        // names, or a tool renamed by hand), keep the current name and still
        // refresh everything else, instead of failing the import on P2002.
        const holder = byName.get(tool.name);
        const nameTaken = holder !== undefined && holder.id !== match.id;
        if (nameTaken) {
          renameConflicts.push({ toolId: match.id, kept: match.name, wanted: tool.name, ownership: ownedAfterRename(connector.type, match, tool) });
        }
        // Neither a .proto nor reflection describes per-call metadata. Preserve
        // operator overrides only for the same RPC, never on a name-only match.
        const previous = match.endpointMapping as { method?: string; path?: string; headers?: unknown } | null;
        const keepGrpcHeaders = connector.type === 'GRPC' && em?.method === 'grpc' &&
          previous?.method === 'grpc' && previous.path === em.path && previous.headers && em.headers === undefined;
        const updated = await this.prisma.mcpTool.update({
          where: { id: match.id },
          data: {
            ...(nameTaken ? {} : { name: tool.name, ...ownedAfterRename(connector.type, match, tool) }),
            description: tool.description,
            parameters: tool.parameters as any,
            endpointMapping: keepGrpcHeaders ? { ...em, headers: previous.headers } : em,
            // Preserve operator-customised responseMapping unless the spec
            // now declares one (e.g. response shaping was added upstream).
            responseMapping:
              tool.responseMapping !== undefined
                ? (tool.responseMapping as any)
                : (match.responseMapping as any),
            // Same policy for the derived output schema: refresh from the spec
            // when present, otherwise keep whatever was inferred/observed before.
            outputSchema:
              tool.outputSchema != null
                ? (tool.outputSchema as any)
                : (match.outputSchema as any),
            // Annotations only arrive from an upstream MCP server, which is
            // authoritative about its own tools. Every other import path leaves
            // them untouched so an admin override survives a re-import.
            annotations:
              tool.annotations != null
                ? (tool.annotations as any)
                : (match.annotations as any),
            operationId: tool.operationId ?? match.operationId,
            deprecatedAt: null,
            // Re-enable if it was disabled only because we'd previously
            // deprecated it. If the user manually disabled it, isEnabled
            // is already false; we don't flip user choices.
            isEnabled: match.deprecatedAt ? true : match.isEnabled,
          },
        });
        if (!nameTaken && match.name !== tool.name) {
          if (byName.get(match.name)?.id === match.id) byName.delete(match.name);
          byName.set(tool.name, match);
        }
        tools.push(updated);
        updatedCount++;
        continue;
      }

      // Another tool of the connector (an existing one matched by a
      // different entry, or one created earlier in this import) already has
      // this name.
      if (byName.has(tool.name)) {
        skipped.push(tool.name);
        continue;
      }

      try {
        const created = await this.prisma.mcpTool.create({
          data: {
            connectorId,
            name: tool.name,
            description: tool.description,
            operationId: tool.operationId ?? null,
            parameters: tool.parameters as any,
            endpointMapping: tool.endpointMapping as any,
            responseMapping: tool.responseMapping as any,
            outputSchema: (tool.outputSchema ?? null) as any,
            annotations: (tool.annotations ?? null) as any,
            // Only catalog MCP tools carry these (catalogMcpToolsFor): a
            // write the catalog ships switched off arrives switched off.
            ...(tool.enabled === false ? { isEnabled: false } : {}),
            ...(tool.origin === 'catalog' ? { origin: 'catalog' } : {}),
          },
        });
        matchedIds.add(created.id);
        byName.set(created.name, created);
        tools.push(created);
        createdCount++;
      } catch (err: any) {
        // A concurrent write took the name in the meantime.
        if (err.code !== 'P2002') throw err;
        skipped.push(tool.name);
      }
    }

    // A name may have been freed by a rename later in the loop (A wants B's
    // name, B moves on to a new one): apply those renames now. A true swap
    // stays a conflict, the tools keep their names.
    for (let progress = true; progress && renameConflicts.length > 0; ) {
      progress = false;
      for (const conflict of [...renameConflicts]) {
        if (byName.has(conflict.wanted)) continue;
        const renamed = await this.prisma.mcpTool.update({
          where: { id: conflict.toolId },
          data: { name: conflict.wanted, ...conflict.ownership },
        });
        if (byName.get(conflict.kept)?.id === conflict.toolId) byName.delete(conflict.kept);
        byName.set(conflict.wanted, renamed);
        const i = tools.findIndex((t) => t.id === conflict.toolId);
        if (i >= 0) tools[i] = renamed;
        renameConflicts.splice(renameConflicts.indexOf(conflict), 1);
        progress = true;
      }
    }

    // Tools that survived the parse but are no longer in the spec.
    const now = new Date();
    const deprecated: string[] = [];
    for (const t of existing) {
      if (matchedIds.has(t.id)) continue;
      if (t.deprecatedAt) continue; // already deprecated
      // Built-in OData helpers are not part of any spec; an import must not
      // retire them.
      if (String((t.endpointMapping as { method?: unknown } | null)?.method ?? '').startsWith('odata_')) continue;
      if (inScope && !inScope(t)) continue;
      await this.prisma.mcpTool.update({
        where: { id: t.id },
        data: { deprecatedAt: now, isEnabled: false },
      });
      deprecated.push(t.name);
    }

    await this.mcpServer.reloadConnectorTools(connectorId);

    const parts = [`created ${createdCount}`, `updated ${updatedCount}`];
    if (deprecated.length > 0) parts.push(`deprecated ${deprecated.length}`);
    if (skipped.length > 0) parts.push(`skipped ${skipped.length}`);
    if (renameConflicts.length > 0) {
      this.logger.warn(
        `Import into connector ${connectorId}: ${renameConflicts.length} tool(s) kept their name, the new one is used by another tool`,
      );
    }
    return {
      message: `Imported tools: ${parts.join(', ')}`,
      tools,
      created: createdCount,
      updated: updatedCount,
      deprecated,
      skipped,
      renameConflicts: renameConflicts.map(({ toolId, kept, wanted }) => ({ toolId, kept, wanted })),
      ...secrets.summary(),
    };
  }
}

/**
 * A spec import that renames a catalog tool makes it the user's: under a name
 * the catalog does not have, its next update would switch the tool off. Not on
 * an MCP connector: updates never retire its tools, and signing in again only
 * refreshes the ones marked as the catalog's.
 */
function ownedAfterRename(
  connectorType: string,
  match: { name: string; origin?: string | null },
  tool: { name: string },
): { origin?: 'user' } {
  return connectorType !== 'MCP' && match.origin === 'catalog' && match.name !== tool.name ? { origin: 'user' } : {};
}

// Kept importable from here, where they used to live.
export { assertConsumerKeyIsNotEmail, looksLikeEmail };
