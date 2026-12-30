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
  ForbiddenException,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { isUsageAnalyticsMethod } from '../usage-analytics/usage-analytics-builtins';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiSecurity } from '@nestjs/swagger';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import {
  IsString,
  IsOptional,
  IsObject,
  IsBoolean,
  IsArray,
  ValidateNested,
  MaxLength,
} from 'class-validator';
import { MAX_TOOL_NAME_LENGTH, trimToolName } from './parsers/tool-name.util';
import { Transform, Type } from 'class-transformer';
import { PrismaService } from '../common/prisma.service';
import {
  MemberVisibilityService,
  canSeeConnector,
  toolWhere,
  type VisibilityScope,
} from '../settings/member-visibility.service';
import { seesMemberView, toMemberTool } from './connector-member-view.util';
import { McpServerService } from '../mcp-server/mcp-server.service';
import { DynamicMcpTools } from '../mcp-server/dynamic-mcp-tools';
import { ConnectorsService } from './connectors.service';
import { inferJsonSchema } from './output-schema.util';
import { classifyToolExecutionError } from './connector-error.util';
import { ResponseBodyError } from './engines/response-error.util';
import {
  applyResponseTransform,
  hasTransform,
  validateTransform,
} from './response-transform.util';
import { validateDecode } from './mime-decode.util';
import { validateImages } from './response-images.util';
import { validateBinaryConfig, withoutBinaryData } from './binary-response.util';
import {
  ToolAnnotations,
  deriveToolAnnotations,
  parseAnnotationsOverride,
} from '../mcp-server/tool-annotations';
import {
  CALLER_CONTEXT_VARIABLES,
  findUnknownCallerContextVars,
  usesCallerContextDeep,
} from '../common/caller-context.util';
import {
  SECRET_GUARDED_TYPES,
  SecretExtractor,
  type SecretMoveSummary,
  type ToolDraft,
} from './secret-extraction.util';
import { isCodeMethod, parseCodeToolMapping } from '../mcp-server/code-tool.util';
import {
  assertCodeToolBatch,
  assertValidCodeTool,
  type CodeToolSaveDeps,
} from './code-tool-save.util';
import { assertGrpcTools } from './grpc-tool-save.util';
import { EditionService } from '../ee/licensing/edition.service';
import { LicenseGuardService } from '../license/license-guard.service';
import { RolesService } from '../roles/roles.service';

const RESPONSE_MAPPING_DESC =
  'Optional response handling for this tool. Keys: `cacheTtl` (seconds), ' +
  '`followUp` (workflow hint appended to the result) and `transform` — the ' +
  'response shaping applied before the result reaches the MCP client. ' +
  '`transform` accepts `include` / `exclude` (path lists, shape preserved), ' +
  '`select` (output template: leaves are paths like `$.a.b`, `= literal` for ' +
  'static values, `{ $from, $select }` to reshape array elements), ' +
  '`expression` with `mode: "jmespath"`, `fallbackToRaw` (default true) and ' +
  '`maxBytes`. Omit `transform` and the raw upstream response is returned ' +
  'unchanged.';

const RESPONSE_MAPPING_EXAMPLE = {
  transform: {
    select: {
      page: { count: '$.pageDetails.count', totalCount: '$.pageDetails.totalCount' },
      devices: {
        $from: '$.devices[*]',
        $select: {
          id: 'id',
          hostname: 'hostname',
          category: 'deviceType.category',
          antivirusStatus: 'antivirus.antivirusStatus',
        },
      },
    },
  },
};

export class CreateToolDto {
  @ApiProperty({
    description: 'Tool name exposed via MCP (unique per connector).',
    example: 'list_invoices',
  })
  @Transform(({ value }) => trimToolName(value))
  @IsString()
  @MaxLength(MAX_TOOL_NAME_LENGTH)
  name: string;

  @ApiProperty({
    description: 'One-line description shown in MCP tools/list.',
    example: 'List all invoices for the given customer.',
  })
  @IsString()
  description: string;

  @ApiProperty({
    description: 'JSON Schema describing the tool input parameters.',
    type: 'object',
    additionalProperties: true,
    example: {
      type: 'object',
      properties: { customerId: { type: 'string' } },
      required: ['customerId'],
    },
  })
  @IsObject()
  parameters: Record<string, unknown>;

  @ApiProperty({
    description:
      'Engine-specific routing. For REST: { method, path, queryParams?, bodyMapping?, headers? }.',
    type: 'object',
    additionalProperties: true,
    example: { method: 'GET', path: '/customers/{customerId}/invoices' },
  })
  @IsObject()
  endpointMapping: Record<string, unknown>;

  @ApiPropertyOptional({
    description: RESPONSE_MAPPING_DESC,
    type: 'object',
    additionalProperties: true,
    example: RESPONSE_MAPPING_EXAMPLE,
  })
  @IsOptional()
  @IsObject()
  responseMapping?: Record<string, unknown>;
}

export class UpdateToolDto {
  @ApiPropertyOptional({ description: 'Tool name.' })
  @Transform(({ value }) => trimToolName(value))
  @IsOptional()
  @IsString()
  @MaxLength(MAX_TOOL_NAME_LENGTH)
  name?: string;

  @ApiPropertyOptional({ description: 'One-line description.' })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({
    description: 'JSON Schema for input parameters.',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  parameters?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Engine-specific routing.',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  endpointMapping?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: RESPONSE_MAPPING_DESC,
    type: 'object',
    additionalProperties: true,
    example: RESPONSE_MAPPING_EXAMPLE,
  })
  @IsOptional()
  @IsObject()
  responseMapping?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Set to false to hide the tool from MCP without deleting it.',
  })
  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;
}

export class BulkCreateToolsDto {
  @ApiProperty({
    description: 'Tools to create in a single call. Duplicates (same name) on the connector are skipped.',
    type: [CreateToolDto],
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateToolDto)
  tools: CreateToolDto[];
}

class SetToolAnnotationsDto {
  @ApiPropertyOptional({
    description:
      'MCP tool annotations to advertise for this tool, overriding the values ' +
      'derived from the connector. Allowed keys: title, readOnlyHint, ' +
      'destructiveHint, idempotentHint, openWorldHint. Send null to drop the ' +
      'override and go back to the derived values. Typical use: marking a ' +
      'search endpoint that is exposed over POST as readOnlyHint=true.',
    type: 'object',
    additionalProperties: true,
    nullable: true,
    example: { readOnlyHint: true },
  })
  @IsOptional()
  @IsObject()
  annotations?: Record<string, unknown> | null;
}

class SetToolProxyDto {
  @ApiProperty({
    description:
      'Whether this tool should route its request through the configured proxy / web-unblocker.',
  })
  @IsBoolean()
  useProxy: boolean;
}

class TestToolDto {
  @ApiPropertyOptional({
    description:
      'MCP-standard input map for the tool. Equivalent to the `arguments` field MCP clients send.',
    type: 'object',
    additionalProperties: true,
    example: { customerId: 'cus_123' },
  })
  @IsOptional()
  @IsObject()
  arguments?: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      'Legacy alias for `arguments`. Accepted for backward compatibility; new clients should use `arguments`.',
    deprecated: true,
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      'Response transform to preview for this run, overriding the one stored on ' +
      'the tool. Lets the editor try an unsaved mapping against a live response. ' +
      'The stored mapping is not modified.',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  transform?: Record<string, unknown>;
}

class SetResponseMappingDto {
  @ApiPropertyOptional({
    description:
      'The response transform to store. Send `null` to remove it and go back to ' +
      'returning the raw upstream response. `cacheTtl` and `followUp` on the ' +
      'tool are preserved.',
    type: 'object',
    additionalProperties: true,
    nullable: true,
    example: RESPONSE_MAPPING_EXAMPLE.transform,
  })
  @IsOptional()
  @IsObject()
  transform?: Record<string, unknown> | null;
}

class PreviewMappingDto {
  @ApiPropertyOptional({
    description:
      'The transform to evaluate. Defaults to the one stored on the tool.',
    type: 'object',
    additionalProperties: true,
    nullable: true,
  })
  @IsOptional()
  @IsObject()
  transform?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    description:
      'Sample response to map. When omitted, the most recent real response ' +
      'recorded for this tool is used.',
  })
  @IsOptional()
  sample?: unknown;
}

const UNRESTRICTED_SCOPE: VisibilityScope = Object.freeze({ restricted: false as const });

/**
 * Member visibility (settings/member-visibility.service.ts) on the tools of a
 * connector: in a workspace set to `restricted`, a member who is not an admin
 * gets 404 (the body an unknown connector id gets) on every GET route of a
 * connector they cannot see. Of a connector they do not own, the list holds
 * only the tools their roles allow, each reduced to its name, description and
 * whether it is enabled (connector-member-view.util.ts): no parameters, no
 * endpoint mapping. A tool outside their roles answers the same 404 on the
 * routes that take a tool id. Writes keep their owner-or-admin rule. Admins
 * and open workspaces take today's code path.
 */
@ApiTags('Tools')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/connectors/:connectorId/tools')
export class ToolsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mcpServer: McpServerService,
    private readonly connectorsService: ConnectorsService,
    private readonly edition: EditionService,
    private readonly licenseGuard: LicenseGuardService,
    private readonly toolExecutor: DynamicMcpTools,
    // Not @Optional: Nest refuses to boot without it. It is missing only in
    // unit specs that build the controller by hand and predate the setting.
    private readonly visibility?: MemberVisibilityService,
    // Same as visibility: required by Nest, missing only in hand-built specs.
    // Without it a non-admin's test run of a code tool reaches no inner tool.
    private readonly roles?: RolesService,
  ) {}

  /** The caller's member visibility; unrestricted for admins and open workspaces. */
  private scopeFor(req: any): Promise<VisibilityScope> {
    return this.visibility ? this.visibility.scopeFor(req.user) : Promise.resolve(UNRESTRICTED_SCOPE);
  }

  /** A connector the scope may not see: exactly the 404 ConnectorsService.findById gives an unknown id. */
  private assertVisible(scope: VisibilityScope, connector: { userId: string; tools?: Array<{ id: string }> }, connectorId: string) {
    if (!canSeeConnector(scope, { userId: connector.userId, tools: connector.tools ?? [] })) {
      throw new NotFoundException(`Connector ${connectorId} not found`);
    }
  }

  /**
   * For a restricted member: another workspace's connector stays the 403 it is
   * today, a hidden one is a 404. Nothing at all for admins and open workspaces.
   */
  private async hideUnlessVisible(connectorId: string, req: any, toolId?: string): Promise<void> {
    const scope = await this.scopeFor(req);
    if (!scope.restricted) return;
    const connector = await this.assertConnectorOrgMatch(connectorId, req);
    this.assertVisible(scope, connector as any, connectorId);
    // With a tool id: a tool outside the member's roles is as hidden as a
    // connector with none of them, even on a connector they can see. Checked
    // against the allowed ids alone, so the answer does not say whether the
    // tool exists.
    if (
      toolId !== undefined &&
      seesMemberView(scope, connector) &&
      scope.allowedToolIds !== null &&
      !scope.allowedToolIds.includes(toolId)
    ) {
      throw new NotFoundException(`Connector ${connectorId} not found`);
    }
  }

  /** Save-time code tool checks (code-tool-save.util.ts), shared with the imports. */
  private get codeToolDeps(): CodeToolSaveDeps {
    return { prisma: this.prisma, edition: this.edition, licenseGuard: this.licenseGuard };
  }

  private assertValidCodeTool(
    endpointMapping: unknown,
    connector: { organizationId: string },
    req: any,
  ): Promise<void> {
    return assertValidCodeTool(this.codeToolDeps, endpointMapping, connector, req.user);
  }

  private async assertConnectorOrgMatch(connectorId: string, req: any) {
    const connector = await this.connectorsService.findById(connectorId);
    if (connector.organizationId !== req.user.organizationId) {
      throw new ForbiddenException('Resource not found');
    }
    return connector;
  }

  private async assertCanWriteConnector(connectorId: string, req: any) {
    const connector = await this.assertConnectorOrgMatch(connectorId, req);
    if (req.user.role === 'VIEWER') {
      throw new ForbiddenException('Viewers cannot modify tools');
    }
    if (connector.userId !== req.user.sub && req.user.role !== 'ADMIN') {
      throw new ForbiddenException('Only the connector owner or an admin can modify this resource');
    }
    return connector;
  }

  /**
   * Reject a typo'd reserved variable (e.g. `{{amcp.user_mail}}`) at save time.
   * At runtime these resolve to an empty string on purpose — so without this
   * check a misspelling would silently forward nothing.
   */
  private assertKnownCallerContextVars(endpointMapping: unknown) {
    const unknown = findUnknownCallerContextVars(endpointMapping);
    if (unknown.length > 0) {
      throw new BadRequestException(
        `Unknown caller-context variable(s): ${unknown.join(', ')}. ` +
          `Available: ${Object.keys(CALLER_CONTEXT_VARIABLES).join(', ')}.`,
      );
    }
  }

  /**
   * Reject a malformed response transform at save time. Left to runtime it
   * would silently fall back to the raw response, which reads as "the mapping
   * does nothing" — the hardest kind of bug to diagnose from the UI.
   */
  private assertValidResponseMapping(responseMapping: unknown) {
    if (!responseMapping || typeof responseMapping !== 'object') return;
    const render = (responseMapping as Record<string, unknown>).render;
    if (render !== undefined && render !== null && render !== 'onenote-page') {
      throw new BadRequestException('Invalid response mapping: render must be onenote-page');
    }
    const decodeError = validateDecode((responseMapping as Record<string, unknown>).decode);
    if (decodeError) {
      throw new BadRequestException(`Invalid response mapping: ${decodeError}`);
    }
    const imagesError = validateImages((responseMapping as Record<string, unknown>).images);
    if (imagesError) {
      throw new BadRequestException(`Invalid response mapping: ${imagesError}`);
    }
    const binaryError = validateBinaryConfig((responseMapping as Record<string, unknown>).binary);
    if (binaryError) {
      throw new BadRequestException(`Invalid response mapping: ${binaryError}`);
    }
    const transform = (responseMapping as Record<string, unknown>).transform;
    if (transform === undefined || transform === null) return;
    const error = validateTransform(transform);
    if (error) {
      throw new BadRequestException(`Invalid response mapping: ${error}`);
    }
  }

  /**
   * Most recent real response recorded for a tool, used as the sample for the
   * mapping preview. Scans the last few successful invocations rather than
   * filtering on JSON null in SQL: `output` is only null for older rows, and a
   * small scan keeps the query portable.
   */
  private async findLatestSample(
    toolId: string,
  ): Promise<{ output: unknown; createdAt: Date } | null> {
    const recent = await this.prisma.toolInvocation.findMany({
      where: { toolId, status: 'SUCCESS' },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { output: true, createdAt: true },
    });
    const hit = recent.find((r) => r.output !== null && r.output !== undefined);
    return hit ? { output: hit.output, createdAt: hit.createdAt } : null;
  }

  private static byteLength(value: unknown): number {
    try {
      const json = JSON.stringify(value);
      return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
    } catch {
      return 0;
    }
  }

  /**
   * Summary of what a transform did to a response, shared by the test and
   * preview endpoints so the UI can render the same "12.4 KB → 0.9 KB (−93%)"
   * badge in both places.
   */
  private static mappingSummary(raw: unknown, mapping: unknown) {
    const outcome = applyResponseTransform(raw, mapping as any);
    const rawBytes = ToolsController.byteLength(raw);
    const mappedBytes = outcome.applied
      ? ToolsController.byteLength(outcome.value)
      : rawBytes;
    return {
      mapped: outcome.value,
      mappingApplied: outcome.applied,
      ...(outcome.error ? { mappingError: outcome.error } : {}),
      ...(outcome.truncated ? { mappingTruncated: true } : {}),
      rawBytes,
      mappedBytes,
      bytesSavedPct:
        rawBytes > 0 ? Math.round(((rawBytes - mappedBytes) / rawBytes) * 100) : 0,
    };
  }

  @Get()
  @ApiOperation({
    summary: 'List tools for a connector',
    description:
      'In a workspace with restricted member visibility, a member who is not an admin gets 404 for a connector they ' +
      'cannot see. Of a connector they own they get every tool in full. Of one they do not own they get only the ' +
      'tools their roles allow, each with `id`, `name`, `description` and `isEnabled` only: no parameters, endpoint ' +
      'mapping, response mapping, output schema or annotations.',
  })
  async list(@Req() req: any, @Param('connectorId') connectorId: string) {
    const connector = await this.assertConnectorOrgMatch(connectorId, req);
    const scope = await this.scopeFor(req);
    if (!scope.restricted) {
      return this.prisma.mcpTool.findMany({
        where: { connectorId },
        orderBy: { createdAt: 'desc' },
      });
    }
    this.assertVisible(scope, connector as any, connectorId);
    const tools = await this.prisma.mcpTool.findMany({
      where: { AND: [{ connectorId }, toolWhere(scope, connector)] },
      orderBy: { createdAt: 'desc' },
    });
    return seesMemberView(scope, connector) ? tools.map((tool) => toMemberTool(tool)) : tools;
  }

  /**
   * A key typed into a tool (`/bot<token>/sendMessage`, `?api_key=…`, an
   * `X-Api-Key` header, a parameter default) moves into an encrypted variable
   * of the connector and is referenced as {{VAR}}; a name that carried it is
   * regenerated from the rewritten path. The variables are stored before the
   * tool, so the registry reload that follows sees both.
   */
  private async guardToolSecrets<T extends ToolDraft>(
    connector: {
      id: string;
      name: string;
      type: string;
      envVars: unknown;
      tools?: Array<{ id: string; name: string }>;
    },
    tools: T[],
    exceptToolId?: string,
  ): Promise<{ tools: T[]; summary: SecretMoveSummary }> {
    // A DATABASE tool's "path" is its SQL; a WEBHOOK has no outgoing request.
    if (!SECRET_GUARDED_TYPES.has(connector.type)) return { tools, summary: {} };
    const secrets = new SecretExtractor(
      connector.name,
      connector.envVars as Record<string, string> | null,
      {
        takenToolNames: (connector.tools ?? [])
          .filter((t) => t.id !== exceptToolId)
          .map((t) => t.name),
      },
    );
    const guarded = tools.map((t) => secrets.extractTool(t));
    if (Object.keys(secrets.newEnvVars).length > 0) {
      await this.connectorsService.addEnvVars(connector.id, secrets.newEnvVars);
    }
    return { tools: guarded, summary: secrets.summary() };
  }

  @Post()
  @ApiOperation({ summary: 'Create a new MCP tool for a connector' })
  async create(
    @Req() req: any,
    @Param('connectorId') connectorId: string,
    @Body() dto: CreateToolDto,
  ) {
    const connector = await this.assertCanWriteConnector(connectorId, req);
    assertGrpcTools([{ type: connector.type, tools: [dto] }]);
    this.assertKnownCallerContextVars(dto.endpointMapping);
    this.assertValidResponseMapping(dto.responseMapping);
    const isCode = isCodeMethod(dto.endpointMapping);
    if (isCode) {
      await this.assertValidCodeTool(dto.endpointMapping, connector, req);
      await this.licenseGuard.checkCanCreateCodeTool(connector.organizationId);
    }
    // A code tool's program is not an upstream request, so the secret-extraction
    // pass (which rewrites paths/headers) must not touch it.
    const {
      tools: [guarded],
      summary,
    } = isCode
      ? { tools: [{ ...dto }], summary: {} as SecretMoveSummary }
      : await this.guardToolSecrets(connector, [{ ...dto }]);
    const tool = await this.prisma.mcpTool
      .create({
        data: {
          connectorId,
          name: guarded.name,
          description: guarded.description,
          parameters: guarded.parameters as any,
          endpointMapping: guarded.endpointMapping as any,
          responseMapping: guarded.responseMapping as any,
        },
      })
      .catch((err) => ToolsController.duplicateNameAsConflict(err, guarded.name));

    // Reload MCP tools for this connector
    await this.mcpServer.reloadConnectorTools(connectorId);
    return { ...tool, ...summary };
  }

  /**
   * Tool names are unique per connector. The database says so with a P2002,
   * which used to surface as a 500; answer what actually happened instead.
   */
  private static duplicateNameAsConflict(err: unknown, name: string | undefined): never {
    if ((err as { code?: string } | null)?.code === 'P2002') {
      throw new ConflictException(
        `A tool named "${name ?? ''}" already exists on this connector. Choose another name or edit the existing tool.`,
      );
    }
    throw err;
  }

  @Post('bulk')
  @ApiOperation({
    summary: 'Bulk create MCP tools for a connector',
    description:
      'Create multiple tools at once. Accepts an array of tool definitions. ' +
      'Skips duplicates (by name) and returns created + skipped counts.',
  })
  async bulkCreate(
    @Req() req: any,
    @Param('connectorId') connectorId: string,
    @Body() body: BulkCreateToolsDto,
  ) {
    const connector = await this.assertCanWriteConnector(connectorId, req);
    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      return { error: 'Provide a "tools" array with at least one tool definition' };
    }
    for (const dto of body.tools) this.assertValidResponseMapping(dto.responseMapping);
    assertGrpcTools([{ type: connector.type, tools: body.tools }]);
    // Code tools get the same checks and plan cap as a single create, for the
    // whole batch before anything is written.
    await assertCodeToolBatch(this.codeToolDeps, body.tools, connector, req.user, {
      label: (i) => `tools[${i}]`,
    });
    // As in create: a code tool's program is not an upstream request, so only
    // the other tools go through secret extraction. Order is kept.
    const drafts = body.tools.map((t) => ({ ...t }));
    const { tools: guardedPlain, summary } = await this.guardToolSecrets(
      connector,
      drafts.filter((t) => !isCodeMethod(t.endpointMapping)),
    );
    let plainIndex = 0;
    const toolDefs = drafts.map((t) =>
      isCodeMethod(t.endpointMapping) ? t : guardedPlain[plainIndex++],
    );

    const created = [];
    const skipped: string[] = [];

    for (const dto of toolDefs) {
      try {
        const tool = await this.prisma.mcpTool.create({
          data: {
            connectorId,
            name: dto.name,
            description: dto.description,
            parameters: dto.parameters as any,
            endpointMapping: dto.endpointMapping as any,
            responseMapping: dto.responseMapping as any,
          },
        });
        created.push(tool);
      } catch (err: any) {
        if (err.code === 'P2002') {
          skipped.push(dto.name);
        } else {
          throw err;
        }
      }
    }

    await this.mcpServer.reloadConnectorTools(connectorId);

    return {
      message: `Created ${created.length} tools${skipped.length > 0 ? `, skipped ${skipped.length} duplicates` : ''}`,
      tools: created,
      skipped,
      ...summary,
    };
  }

  @Put(':toolId')
  @ApiOperation({ summary: 'Update an MCP tool' })
  async update(
    @Req() req: any,
    @Param('toolId') toolId: string,
    @Param('connectorId') connectorId: string,
    @Body() dto: UpdateToolDto,
  ) {
    const connector = await this.assertCanWriteConnector(connectorId, req);
    if (dto.endpointMapping !== undefined) {
      assertGrpcTools([{ type: connector.type, tools: [dto] }]);
      this.assertKnownCallerContextVars(dto.endpointMapping);
    }
    if (dto.responseMapping !== undefined) {
      this.assertValidResponseMapping(dto.responseMapping);
    }
    if (dto.endpointMapping !== undefined && isCodeMethod(dto.endpointMapping)) {
      await this.assertValidCodeTool(dto.endpointMapping, connector, req);
    }

    const data: Record<string, unknown> = { ...(dto as Record<string, unknown>) };

    // Secrets: the tool as it will be after this edit is scanned, so a key
    // left in it by an earlier save (or a name built from it) goes too.
    const stored = await this.prisma.mcpTool.findFirst({
      where: { id: toolId, connectorId },
      select: { name: true, description: true, parameters: true, endpointMapping: true },
    });
    let summary: SecretMoveSummary = {};
    // A code tool's program is not an upstream request; skip secret extraction,
    // which rewrites paths/headers and has nothing to do here.
    const effectiveMapping = dto.endpointMapping ?? stored?.endpointMapping;
    if (stored && !isCodeMethod(effectiveMapping)) {
      const draft = {
        name: dto.name ?? stored.name,
        description: dto.description ?? stored.description,
        parameters: dto.parameters ?? stored.parameters,
        endpointMapping: dto.endpointMapping ?? stored.endpointMapping,
      };
      const guarded = await this.guardToolSecrets(connector, [draft], toolId);
      summary = guarded.summary;
      const [after] = guarded.tools;
      for (const key of Object.keys(draft) as Array<keyof typeof draft>) {
        if (JSON.stringify(after[key]) !== JSON.stringify(draft[key])) data[key] = after[key];
      }
    }

    // A changed transform or renderer changes the shape clients receive, so the stored
    // outputSchema (inferred from the previous shape) no longer describes it.
    // Drop it and let the next successful test re-infer it.
    if (dto.responseMapping !== undefined) {
      const current = await this.prisma.mcpTool.findFirst({
        where: { id: toolId, connectorId },
        select: { responseMapping: true },
      });
      const currentMapping = current?.responseMapping as Record<string, unknown> | null;
      const before = JSON.stringify({ transform: currentMapping?.transform ?? null, render: currentMapping?.render ?? null });
      const after = JSON.stringify({ transform: dto.responseMapping?.transform ?? null, render: dto.responseMapping?.render ?? null });
      if (before !== after) data.outputSchema = null;
    }

    // Bind the toolId to the connectorId in the WHERE clause so that
    // a request like /connectors/<my>/tools/<other-org's-tool> cannot
    // update a tool that doesn't belong to the requested connector.
    const result = await this.prisma.mcpTool
      .updateMany({
        where: { id: toolId, connectorId },
        data: data as any,
      })
      .catch((err) => ToolsController.duplicateNameAsConflict(err, data.name as string | undefined));
    if (result.count === 0) {
      throw new ForbiddenException('Tool not found');
    }

    await this.mcpServer.reloadConnectorTools(connectorId);
    const tool = await this.prisma.mcpTool.findUnique({ where: { id: toolId } });
    return tool ? { ...tool, ...summary } : tool;
  }

  @Get(':toolId/annotations')
  @ApiOperation({
    summary: 'Get the MCP annotations advertised for a tool',
    description:
      'Returns `derived` (inferred from the connector: HTTP verb, ' +
      'query/mutation, readOnly flag, SQL text), `override` (the stored ' +
      'explicit value, if any) and `effective` (what MCP clients actually ' +
      'see). Also lists the supported keys. Connector owner or admin; in a workspace with restricted member ' +
      'visibility, a member who is not an admin gets 404 for a connector they cannot see, and for a tool outside ' +
      'their roles on a connector they do not own.',
  })
  async getAnnotations(
    @Req() req: any,
    @Param('toolId') toolId: string,
    @Param('connectorId') connectorId: string,
  ) {
    await this.hideUnlessVisible(connectorId, req, toolId);
    const connector = await this.assertCanWriteConnector(connectorId, req);
    const tool = await this.prisma.mcpTool.findFirst({
      where: { id: toolId, connectorId },
    });
    if (!tool) throw new ForbiddenException('Tool not found');

    const source = {
      name: tool.name,
      connectorType: (connector as { type: string }).type,
      endpointMapping: tool.endpointMapping as { method?: string; path?: string },
      connectorConfig: {
        config: (connector as { config?: Record<string, unknown> | null }).config,
      },
    };
    return {
      derived: deriveToolAnnotations(source),
      override: (tool.annotations as Record<string, unknown> | null) ?? null,
      effective: deriveToolAnnotations({ ...source, annotations: tool.annotations }),
      supportedKeys: [
        'title',
        'readOnlyHint',
        'destructiveHint',
        'idempotentHint',
        'openWorldHint',
      ],
    };
  }

  @Patch(':toolId/annotations')
  @ApiOperation({
    summary: 'Override the MCP annotations advertised for a tool',
    description:
      'Annotations are advisory hints (per the MCP spec, clients must not base ' +
      'trust decisions on them) that let an agent tell a read-only tool from a ' +
      'mutating one. They are normally derived from the connector; use this to ' +
      'correct a case the derivation cannot know — most commonly a read-only ' +
      'search exposed over POST. Send `annotations: null` to reset to derived.',
  })
  async setAnnotations(
    @Req() req: any,
    @Param('toolId') toolId: string,
    @Param('connectorId') connectorId: string,
    @Body() dto: SetToolAnnotationsDto,
  ) {
    const connector = await this.assertCanWriteConnector(connectorId, req);

    let override: ToolAnnotations | null;
    try {
      override = parseAnnotationsOverride(dto.annotations ?? null);
    } catch (err: any) {
      throw new BadRequestException(err.message);
    }

    const result = await this.prisma.mcpTool.updateMany({
      where: { id: toolId, connectorId },
      data: { annotations: (override ?? null) as any },
    });
    if (result.count === 0) {
      throw new ForbiddenException('Tool not found');
    }

    await this.mcpServer.reloadConnectorTools(connectorId);
    const tool = await this.prisma.mcpTool.findUnique({ where: { id: toolId } });
    return {
      override,
      effective: deriveToolAnnotations({
        name: tool!.name,
        connectorType: (connector as { type: string }).type,
        endpointMapping: tool!.endpointMapping as { method?: string; path?: string },
        connectorConfig: {
          config: (connector as { config?: Record<string, unknown> | null }).config,
        },
        annotations: tool!.annotations,
      }),
    };
  }

  @Get(':toolId/response-mapping')
  @ApiOperation({
    summary: 'Get the response mapping configured for a tool',
    description:
      'Returns the stored `transform` (or null), whether it is active, and ' +
      'whether a recent real response is available to preview it against. Connector owner or admin; in a workspace ' +
      'with restricted member visibility, a member who is not an admin gets 404 for a connector they cannot see, and ' +
      'for a tool outside their roles on a connector they do not own.',
  })
  async getResponseMapping(
    @Req() req: any,
    @Param('toolId') toolId: string,
    @Param('connectorId') connectorId: string,
  ) {
    await this.hideUnlessVisible(connectorId, req, toolId);
    await this.assertCanWriteConnector(connectorId, req);
    const tool = await this.prisma.mcpTool.findFirst({
      where: { id: toolId, connectorId },
      select: { responseMapping: true },
    });
    if (!tool) throw new ForbiddenException('Tool not found');

    const responseMapping = tool.responseMapping as Record<string, unknown> | null;
    const lastSample = await this.findLatestSample(toolId);

    return {
      transform: (responseMapping?.transform as Record<string, unknown>) ?? null,
      active: hasTransform(responseMapping),
      sampleAvailable: !!lastSample,
      sampleCapturedAt: lastSample?.createdAt ?? null,
    };
  }

  @Patch(':toolId/response-mapping')
  @ApiOperation({
    summary: 'Set or clear the response mapping for a tool',
    description:
      'Stores `responseMapping.transform` without touching `cacheTtl` or ' +
      '`followUp`. Response mapping shrinks what an MCP client receives — ' +
      'fewer tokens, and only the fields the tool actually needs leave the ' +
      'workspace. Send `transform: null` to go back to the raw response. ' +
      'A malformed transform is rejected here rather than silently ignored at ' +
      'call time.',
  })
  async setResponseMapping(
    @Req() req: any,
    @Param('toolId') toolId: string,
    @Param('connectorId') connectorId: string,
    @Body() dto: SetResponseMappingDto,
  ) {
    await this.assertCanWriteConnector(connectorId, req);

    const tool = await this.prisma.mcpTool.findFirst({
      where: { id: toolId, connectorId },
      select: { responseMapping: true },
    });
    if (!tool) throw new ForbiddenException('Tool not found');

    if (dto.transform) {
      const error = validateTransform(dto.transform);
      if (error) throw new BadRequestException(`Invalid response mapping: ${error}`);
    }

    // Merge, so cacheTtl / followUp survive a mapping edit.
    const current = (tool.responseMapping as Record<string, unknown> | null) ?? {};
    const next: Record<string, unknown> = { ...current };
    if (dto.transform) {
      next.transform = dto.transform;
    } else {
      delete next.transform;
    }

    await this.prisma.mcpTool.updateMany({
      where: { id: toolId, connectorId },
      data: {
        responseMapping: (Object.keys(next).length > 0 ? next : null) as any,
        // The advertised outputSchema described the previous shape.
        outputSchema: null as any,
      },
    });

    await this.mcpServer.reloadConnectorTools(connectorId);
    return {
      transform: dto.transform ?? null,
      active: hasTransform(next),
    };
  }

  @Post(':toolId/preview-mapping')
  @ApiOperation({
    summary: 'Preview a response mapping without calling the upstream API',
    description:
      'Runs a transform against a sample response and returns the mapped ' +
      'result plus the size delta. With no `sample`, the most recent real ' +
      'response recorded for this tool is used — so a mapping can be built and ' +
      'checked against production-shaped data without hitting the API again. ' +
      'Purely read-only: nothing is stored.',
  })
  async previewMapping(
    @Req() req: any,
    @Param('toolId') toolId: string,
    @Param('connectorId') connectorId: string,
    @Body() dto: PreviewMappingDto,
  ) {
    await this.assertCanWriteConnector(connectorId, req);

    const tool = await this.prisma.mcpTool.findFirst({
      where: { id: toolId, connectorId },
      select: { responseMapping: true },
    });
    if (!tool) throw new ForbiddenException('Tool not found');

    if (dto.transform) {
      const error = validateTransform(dto.transform);
      if (error) throw new BadRequestException(`Invalid response mapping: ${error}`);
    }

    let sample = dto.sample;
    let sampleSource: 'body' | 'last-invocation' | 'none' = 'body';
    let sampleCapturedAt: Date | null = null;

    if (sample === undefined) {
      const last = await this.findLatestSample(toolId);
      if (!last) {
        return {
          ok: false,
          sampleSource: 'none' as const,
          error:
            'No sample available. Run the tool once (Test, or from a connected ' +
            'client), or pass a `sample` in the request body. Calls to eBay ' +
            'leave no sample, because their content is not stored: pass one.',
        };
      }
      sample = last.output;
      sampleSource = 'last-invocation';
      sampleCapturedAt = last.createdAt;
    }

    // An explicit `transform: null` previews "no mapping"; omitting the key
    // previews whatever is stored on the tool.
    const mapping =
      dto.transform !== undefined
        ? dto.transform === null
          ? null
          : { transform: dto.transform }
        : (tool.responseMapping as Record<string, unknown> | null);

    return {
      ok: true,
      sampleSource,
      sampleCapturedAt,
      raw: sample,
      ...ToolsController.mappingSummary(sample, mapping),
    };
  }

  @Patch(':toolId/proxy')
  @ApiOperation({
    summary: 'Toggle proxy / web-unblocker routing for a single tool',
    description:
      'Sets mcp_tools.use_proxy. Takes effect only when CONNECTOR_PROXY_URL ' +
      'is configured on the instance; otherwise the request still goes out ' +
      'directly. Does not change the workspace rate limit (DB/admin only).',
  })
  async setProxy(
    @Req() req: any,
    @Param('toolId') toolId: string,
    @Param('connectorId') connectorId: string,
    @Body() dto: SetToolProxyDto,
  ) {
    await this.assertCanWriteConnector(connectorId, req);
    const result = await this.prisma.mcpTool.updateMany({
      where: { id: toolId, connectorId },
      data: { useProxy: dto.useProxy },
    });
    if (result.count === 0) {
      throw new ForbiddenException('Tool not found');
    }
    await this.mcpServer.reloadConnectorTools(connectorId);
    return this.prisma.mcpTool.findUnique({ where: { id: toolId } });
  }

  @Post(':toolId/test')
  @ApiOperation({
    summary: 'Test an MCP tool with sample parameters',
    description:
      'Execute a tool against its connector with provided parameters. ' +
      'Accepts MCP-standard `{ arguments: {...} }` or legacy `{ params: {...} }` ' +
      '(deprecated). Returns the API response or error details.',
  })
  async testTool(
    @Param('connectorId') connectorId: string,
    @Param('toolId') toolId: string,
    @Req() req: any,
    @Body() body: TestToolDto,
  ) {
    await this.assertCanWriteConnector(connectorId, req);

    const tool = await this.prisma.mcpTool.findUnique({
      where: { id: toolId },
      include: { connector: true },
    });

    if (!tool || tool.connectorId !== connectorId) {
      return { ok: false, error: 'Tool not found' };
    }

    // MCP standard uses `arguments`; we historically accepted `params`. Take
    // `arguments` first, fall back to `params` so old clients keep working.
    const inputs = body.arguments ?? body.params ?? {};

    // Code tools run their stored program in the out-of-process runner, not the
    // REST/engine path. Route them there so the Test button exercises the real
    // code-mode path instead of trying to HTTP-call the connector's base URL.
    if (isCodeMethod(tool.endpointMapping)) {
      const codeStart = Date.now();
      const uses = parseCodeToolMapping(tool.endpointMapping)?.uses ?? [];
      // An admin tests unrestricted (invoker mode then behaves like ADMIN). The
      // connector owner may also be a member who is not an admin: they test
      // with their own roles, as their AI client would call it. Either way the
      // run is still bounded by the tool's `uses` and its write setting.
      const allowedToolIds =
        req.user?.role === 'ADMIN'
          ? null
          : this.roles
            ? await this.roles.getAllowedToolIds(req.user.sub, tool.connector.organizationId)
            : [];
      const codeRes = await this.toolExecutor.runSavedCodeTool(
        {
          id: tool.id,
          name: tool.name,
          connectorId: tool.connectorId,
          connectorType: tool.connector.type,
          organizationId: tool.connector.organizationId,
          endpointMapping: tool.endpointMapping,
          connectorConfig: {
            baseUrl: tool.connector.baseUrl,
            config: tool.connector.config,
            envVars: tool.connector.envVars,
          },
        },
        inputs,
        {
          userId: req.user?.sub,
          userEmail: req.user?.email,
          organizationId: tool.connector.organizationId,
          authMethod: 'dashboard-test',
          allowedToolIds,
          connectorIds: uses.map((u) => u.connectorId),
        },
      );
      return {
        ok: !codeRes.isError,
        durationMs: Date.now() - codeStart,
        result: codeRes.structured ?? codeRes.content,
      };
    }

    // Usage Analytics (#2249) has no engine behind its connector type. Its own
    // access check applies here as well.
    const usageMethod = (tool.endpointMapping as { method?: unknown } | null)?.method;
    if (isUsageAnalyticsMethod(usageMethod)) {
      const usageStart = Date.now();
      try {
        const result = await this.toolExecutor.runUsageAnalytics(usageMethod, inputs, {
          organizationId: tool.connector.organizationId,
          connectorId: tool.connectorId,
          toolId: tool.id,
          toolName: tool.name,
          userId: req.user?.sub,
        });
        return { ok: true, durationMs: Date.now() - usageStart, result };
      } catch (err) {
        return { ok: false, durationMs: Date.now() - usageStart, error: (err as Error).message };
      }
    }

    // This runs from the admin UI, not through an authenticated MCP session,
    // so {{amcp.*}} resolves to empty here and the result can differ from a
    // real call. Say so rather than letting it look like a broken tool.
    const callerContextNote = usesCallerContextDeep(tool.endpointMapping)
      ? 'This tool uses caller-context variables ({{amcp.*}}). They resolve to ' +
        'empty in this test because it does not run through an authenticated ' +
        'MCP session — run it from a connected client to see the real result.'
      : undefined;

    const startTime = Date.now();
    try {
      // A file comes back described, without its bytes: the test panel shows
      // what arrived, and megabytes of base64 would only freeze the editor.
      const result = withoutBinaryData(
        await this.connectorsService.executeConnectorCall(
          tool.connector,
          tool.endpointMapping as any,
          inputs,
          tool.name,
          tool.parameters,
          {
            useProxy: tool.useProxy === true,
            userId: req.user?.sub,
            ...((tool.responseMapping as Record<string, unknown> | null)?.render
              ? { responseMapping: tool.responseMapping as { render?: unknown } }
              : {}),
          },
        ),
      );
      const durationMs = Date.now() - startTime;
      const withNote = callerContextNote ? { note: callerContextNote } : {};

      // Shape the response the same way a real MCP call would. `result` stays
      // the raw upstream payload so existing API consumers are unaffected; the
      // mapped view is additive. An unsaved `transform` in the body wins, so
      // the editor can try a mapping before committing to it.
      const mapping = body.transform
        ? { transform: body.transform }
        : (tool.responseMapping as Record<string, unknown> | null);
      const summary = ToolsController.mappingSummary(result, mapping);

      // Auto-fill the tool's output schema from this real response (first time
      // only). Infer from the mapped shape when a mapping is active, so the
      // advertised schema describes what clients actually receive.
      // Best-effort — never let it affect the test result.
      if (!tool.outputSchema) {
        try {
          const inferred = inferJsonSchema(
            summary.mappingApplied ? summary.mapped : result,
          );
          if (inferred) {
            await this.prisma.mcpTool.update({
              where: { id: tool.id },
              data: { outputSchema: inferred as any },
            });
            await this.mcpServer.reloadConnectorTools(connectorId);
          }
        } catch {
          /* schema inference is best-effort */
        }
      }
      return {
        ok: true,
        durationMs,
        result,
        ...summary,
        ...withNote,
      };
    } catch (err: any) {
      const durationMs = Date.now() - startTime;
      const withNote = callerContextNote ? { note: callerContextNote } : {};
      // Return rich error details for debugging. Deliberately left untouched:
      // spreading anything extra here makes CodeQL attribute its pre-existing
      // js/reflected-xss finding on `err.soapDetail` to whichever PR edits the
      // line. That pattern deserves its own assessment, not a silent ride-along
      // (the response is JSON and React escapes it, so it is not exploitable
      // today). The caller-context note is still returned on every other path.
      if (err.soapDetail) {
        return { ok: false, durationMs, ...err.soapDetail };
      }
      const { AxiosError: AxiosErr } = await import('axios');
      if (err instanceof AxiosErr && err.response) {
        const { kind, hint } = classifyToolExecutionError({
          status: err.response.status,
          authType: tool.connector.authType,
          message: err.message,
        });
        return {
          ok: false,
          durationMs,
          error: err.message,
          status: err.response.status,
          statusText: err.response.statusText,
          responseBody: err.response.data,
          kind,
          // The engine's own hint when it knows more than the status says (a
          // failed Login → Token login, a token header that replaced a
          // connector header).
          hint: engineHintOf(err) ?? hint,
          ...withNote,
        };
      }
      // A 200 whose body the connector's errorWhen rules read as an error:
      // classified by the status the rule gave it, with the body shown like
      // an HTTP error's.
      if (err instanceof ResponseBodyError) {
        const { kind, hint } = classifyToolExecutionError({
          status: err.status,
          authType: tool.connector.authType,
          message: err.message,
        });
        return {
          ok: false,
          durationMs,
          error: err.message,
          responseBody: err.responseBody,
          kind,
          hint,
          ...withNote,
        };
      }
      const { kind, hint } = classifyToolExecutionError({
        authType: tool.connector.authType,
        message: err.message,
      });
      return {
        ok: false,
        durationMs,
        error: err.message || 'Execution failed',
        kind,
        hint,
        ...withNote,
      };
    }
  }

  @Delete(':toolId')
  @ApiOperation({ summary: 'Delete an MCP tool' })
  async remove(
    @Req() req: any,
    @Param('toolId') toolId: string,
    @Param('connectorId') connectorId: string,
  ) {
    await this.assertCanWriteConnector(connectorId, req);
    const result = await this.prisma.mcpTool.deleteMany({
      where: { id: toolId, connectorId },
    });
    if (result.count === 0) {
      throw new ForbiddenException('Tool not found');
    }
    await this.mcpServer.reloadConnectorTools(connectorId);
    return { message: 'Tool deleted' };
  }
}

/** The hint an engine attached to an error (`error.hint`), if any. */
function engineHintOf(err: unknown): string | undefined {
  const hint = (err as { hint?: unknown } | null)?.hint;
  return typeof hint === 'string' && hint ? hint : undefined;
}
