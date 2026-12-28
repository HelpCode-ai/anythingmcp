import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Req,
  UseGuards,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  HttpCode,
  HttpException,
  Headers,
  Query,
  Res,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery, ApiSecurity, ApiBody, ApiResponse } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { AdaptersService } from './adapters.service';
import { LicenseGuardService } from '../license/license-guard.service';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { ProductEventService, ProductEvents, scrubProviderMessage } from '../audit/product-event.service';
import { providerErrorCode } from '../mcp-server/error-hints';
import { STARTER_PACK_MAX_INSTALL } from './starter-pack';
import { MemberVisibilityService, connectorWhere } from '../settings/member-visibility.service';

// Public endpoints (no auth required) — used by the marketing website.
//
// Not rate limited. The catalog is the same for every caller and changes only
// with a release: each view is serialised once per process and sent with a
// strong ETag (a revalidation is a 304) and a Cache-Control that lets the
// caller keep it for a while. Every render of the website goes through one
// droplet IP, so the global 100/min per-IP bucket answered its bursts with 429
// and the site fell back to a static list of half the catalog. Exempting the
// website's IP instead would hard-code our infrastructure in the app and break
// on the next droplet move; the endpoint is cheap enough to leave open.
const PUBLIC_CATALOG_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=3600';

/** If-None-Match (a list, `*`, weak or strong tags) names this ETag. */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const bare = (t: string) => t.trim().replace(/^W\//, '');
  return ifNoneMatch.split(',').some((t) => t.trim() === '*' || bare(t) === bare(etag));
}

@ApiTags('Adapters')
@SkipThrottle()
@Controller('api/adapters')
export class AdaptersPublicController {
  constructor(private readonly adaptersService: AdaptersService) {}

  @Get()
  @ApiOperation({
    summary: 'List all available built-in adapters',
    description:
      'Returns metadata for all pre-configured adapters. This endpoint is public so the marketing website can render the marketplace dynamically. ' +
      'With `?fields=slim` each adapter carries only what a catalog page shows (no setup instructions, variable help or prerequisites), ' +
      'plus an `enriched` flag; the instructions of one adapter are at `/api/adapters/:slug/instructions`.\n\n' +
      'There is no server-side search: fetch the slim list once (it is cached with an ETag) and filter on `slug`, `name`, ' +
      '`category`, `region` or `description`. Then read one adapter with `GET /api/adapters/{slug}` to see the variables ' +
      'it needs (`requiredEnvVars`, `envVars`) before installing it with `POST /api/adapters/{slug}/import`.\n\n' +
      '```bash\ncurl -s "$AMCP_URL/api/adapters?fields=slim" | jq \'.[] | select(.category == "crm") | .slug\'\n```',
  })
  @ApiQuery({
    name: 'fields',
    required: false,
    enum: ['slim', 'full'],
    description: '`slim` for the catalog-page view; omit (or `full`) for every field.',
    example: 'slim',
  })
  @ApiResponse({
    status: 200,
    description: 'An array of adapters (slim view shown).',
    schema: {
      type: 'array',
      items: { type: 'object' },
      example: [
        {
          slug: 'hubspot',
          name: 'HubSpot',
          description: 'Let your AI work in HubSpot CRM: search and update contacts, companies, deals and tickets…',
          region: 'intl',
          category: 'crm',
          icon: 'hubspot',
          docsUrl: 'https://developers.hubspot.com/docs/api-reference/latest/overview',
          requiredEnvVars: ['HUBSPOT_ACCESS_TOKEN'],
          toolCount: 14,
          enriched: true,
        },
      ],
    },
  })
  list(
    @Query('fields') fields: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ) {
    if (fields !== undefined && fields !== 'slim' && fields !== 'full') {
      throw new BadRequestException('fields must be "slim" (or omitted for the full list)');
    }
    const { body, etag } = this.adaptersService.publicCatalog(
      fields === 'slim' ? 'slim' : 'full',
    );
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PUBLIC_CATALOG_CACHE_CONTROL);
    if (etagMatches(ifNoneMatch, etag)) {
      res.status(304).end();
      return;
    }
    res.type('application/json').send(body);
  }

  // Two path segments, so the authenticated `GET :slug` never sees it.
  @Get('ranking/installs')
  @ApiOperation({
    summary: 'Listed adapters, most-installed first',
    description:
      'The slugs of listed adapters ordered by how many workspaces on this deployment have them installed, ' +
      'for the marketing website to order its marketplace and guides. Only the order is returned, never a count; ' +
      'adapters installed by fewer than 3 workspaces are left out. Public.',
  })
  async installRanking(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ) {
    const { body, etag } = await this.adaptersService.installRanking();
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', PUBLIC_CATALOG_CACHE_CONTROL);
    if (etagMatches(ifNoneMatch, etag)) {
      res.status(304).end();
      return;
    }
    res.type('application/json').send(body);
  }

  // Two path segments, so the authenticated `GET :slug` never sees it.
  @Get(':slug/instructions')
  @ApiOperation({
    summary: "One adapter's setup instructions",
    description:
      'The Markdown setup instructions of a listed adapter (null when it has none), for its marketplace page. Public.',
  })
  instructions(@Param('slug') slug: string, @Res({ passthrough: true }) res: Response) {
    const result = this.adaptersService.publicInstructions(slug);
    res.setHeader('Cache-Control', PUBLIC_CATALOG_CACHE_CONTROL);
    return result;
  }
}

// Authenticated endpoints
@ApiTags('Adapters')
@ApiBearerAuth()
@ApiSecurity('api-key')
@UseGuards(JwtOrManagementKeyGuard)
@Controller('api/adapters')
export class AdaptersController {
  constructor(
    private readonly adaptersService: AdaptersService,
    private readonly licenseGuard: LicenseGuardService,
    private readonly mcpServers: McpServersService,
    private readonly productEvents: ProductEventService,
    // Not @Optional: Nest refuses to boot without it. It is missing only in
    // unit specs that build the controller by hand and predate the setting.
    private readonly visibility?: MemberVisibilityService,
  ) {}

  /**
   * Member visibility: the connectors whose adapter counts as "installed" for
   * the caller. `{}` (every connector of the workspace) for admins and open
   * workspaces; in a restricted one, only the connectors the member may see.
   */
  private async visibleConnectors(req: any) {
    return this.visibility ? connectorWhere(await this.visibility.scopeFor(req.user)) : {};
  }

  // Declared before `:slug`, which would otherwise take these paths for an
  // adapter slug.
  @Get('popular-connectors')
  @ApiOperation({
    summary: 'Apps new workspaces connect and get working',
    description:
      'Catalog adapters ranked by how many workspaces had a successful call on them in the last 30 days ' +
      '(aggregate counts only), with what each setup asks for and whether this workspace already has it. ' +
      'In a workspace with restricted member visibility, a member who is not an admin gets `installed` only for ' +
      'connectors they can see.',
  })
  async popularConnectors(@Req() req: any) {
    return {
      items: await this.adaptersService.popularConnectors(req.user.organizationId, await this.visibleConnectors(req)),
    };
  }

  @Get('match-url')
  @ApiOperation({
    summary: 'Catalog connectors for an API base URL',
    description:
      'The listed adapters whose API lives at the given URL (matched by host, then base path), best first, ' +
      'so the custom connector form can offer the ready-made connector. An unparseable URL returns none.',
  })
  @ApiQuery({ name: 'url', required: true })
  matchUrl(@Query('url') url: string | undefined) {
    if (typeof url !== 'string') throw new BadRequestException('url is required');
    return { matches: this.adaptersService.matchByUrl(url) };
  }

  @Get('starter-pack')
  @ApiOperation({
    summary: 'Connectors offered to a new workspace',
    description:
      'Keyless connectors that install in one click, with whether this workspace already has each one, ' +
      'plus the connector allowance of the current plan so the page never preselects more than will fit. ' +
      'In a workspace with restricted member visibility, a member who is not an admin gets `installed` only for ' +
      'connectors they can see.',
  })
  async starterPack(@Req() req: any) {
    const visible = await this.visibleConnectors(req);
    const [items, usage] = await Promise.all([
      this.adaptersService.starterPack(req.user.organizationId, visible),
      // Usage is cloud/licence-specific; on a plan with no cap `max` is null.
      this.licenseGuard
        .getUsage(req.user.sub, req.user.organizationId)
        .catch(() => null),
    ]);
    const current = usage?.connectors.current ?? 0;
    const max = usage?.connectors.max ?? null;
    return {
      items,
      // `remaining` is null when the plan is uncapped; otherwise how many more
      // connectors this workspace can add right now (never negative).
      connectors: {
        current,
        max,
        remaining: max == null ? null : Math.max(0, max - current),
      },
    };
  }

  @Post('starter-pack/install')
  @ApiOperation({
    summary: 'Install connectors from the starter pack',
    description:
      'Installs the chosen starter-pack connectors and puts them on your default MCP server. ' +
      'Each one is reported separately, so one failure does not undo the others.\n\n' +
      'Pick the slugs from GET /api/adapters/starter-pack. A slug that is already installed is reported as ' +
      '`already_installed`; one that hits the plan limit or fails to install is `failed`, with the reason in `error`. ' +
      '`server` is the default MCP server the new connectors were put on (null when none was). ' +
      `400 when \`slugs\` is not a list of 1 to ${STARTER_PACK_MAX_INSTALL} strings or names a connector outside the starter pack; ` +
      '403 for VIEWERs.\n\n' +
      '```bash\namcp api POST /api/adapters/starter-pack/install --data \'{"slugs":["hackernews","openplz"]}\' --yes\n```',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['slugs'],
      properties: {
        slugs: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: STARTER_PACK_MAX_INSTALL,
          description: 'Slugs of starter-pack connectors (`items[].slug` on GET /api/adapters/starter-pack).',
        },
      },
    },
    examples: {
      two: { summary: 'Install two keyless connectors', value: { slugs: ['hackernews', 'openplz'] } },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'One result per requested slug.',
    schema: {
      type: 'object',
      example: {
        results: [
          {
            slug: 'hackernews',
            status: 'installed',
            connectorId: 'cmob60dvv00c01zrpeujwmnep',
            toolsCreated: 8,
            probeOk: true,
          },
          { slug: 'openplz', status: 'already_installed' },
        ],
        server: { id: 'cmo9x1k2a0001abcdpq7rs8tu', name: 'Default' },
      },
    },
  })
  async installStarterPack(@Req() req: any, @Body() body: { slugs?: unknown }) {
    if (req.user.role === 'VIEWER') {
      throw new ForbiddenException('Viewers cannot modify connectors');
    }
    const requested = body?.slugs;
    if (
      !Array.isArray(requested) ||
      requested.length === 0 ||
      requested.length > STARTER_PACK_MAX_INSTALL ||
      requested.some((s) => typeof s !== 'string')
    ) {
      throw new BadRequestException('Pick between 1 and 10 connectors from the starter pack.');
    }
    const orgId = req.user.organizationId;
    const offered = new Map(
      (await this.adaptersService.starterPack(orgId)).map((i) => [i.slug, i]),
    );
    const unknown = (requested as string[]).filter((s) => !offered.has(s));
    if (unknown.length) {
      throw new BadRequestException(`Not in the starter pack: ${unknown.join(', ')}`);
    }

    const results: StarterPackInstallResult[] = [];
    let server: { id: string; name: string } | null = null;
    // One at a time: the trial limit counts connectors, so it has to see the
    // previous install before it judges the next one.
    for (const slug of [...new Set(requested as string[])]) {
      if (offered.get(slug)!.installed) {
        results.push({ slug, status: 'already_installed' });
        continue;
      }
      try {
        await this.licenseGuard.checkCanCreateConnector(req.user.sub, orgId);
        const imported = await this.adaptersService.importAdapter(slug, req.user.sub, orgId);
        const attached = await this.mcpServers.attachToDefaultServer(
          req.user.sub,
          orgId,
          imported.connectorId,
        );
        if (attached) server = { id: attached.id, name: attached.name };
        results.push({
          slug,
          status: 'installed',
          connectorId: imported.connectorId,
          toolsCreated: imported.toolsCreated,
          probeOk: imported.probe ? imported.probe.ok : null,
        });
      } catch (err: any) {
        results.push({ slug, status: 'failed', error: String(err?.message ?? err).slice(0, 300) });
      }
    }

    const installed = results.filter((r) => r.status === 'installed').map((r) => r.slug);
    if (installed.length) {
      void this.productEvents.log({
        event: ProductEvents.STARTER_PACK_INSTALLED,
        userId: req.user.sub,
        organizationId: orgId,
        metadata: { adapterSlug: installed.join(','), serverId: server?.id },
      });
    }
    return { results, server };
  }

  @Get(':slug')
  @ApiOperation({
    summary: 'Get adapter details including tool definitions',
    description:
      'Returns the full adapter definition with connector config and all tool mappings, plus what installing it takes: ' +
      '`requiredEnvVars` (the variables to pass as `credentials` on import), `envVars` (each variable described: label, ' +
      'kind, whether it is secret, help text), `setupKind` and `instructions` (Markdown setup guide). ' +
      '404 when the slug is unknown or the adapter is not offered on this deployment.\n\n' +
      '```bash\namcp api GET /api/adapters/hubspot\n```',
  })
  getBySlug(@Param('slug') slug: string) {
    return this.adaptersService.describe(slug);
  }

  @Post(':slug/verify')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Try an adapter with credentials before saving it',
    description:
      'Runs the adapter\'s safe read call against an in-memory connector. Nothing is stored. ' +
      'ok=true: it worked; ok=false: a value is missing or the API refused; ok=null: nothing to try yet (needs a sign-in at the provider, or no safe call).\n\n' +
      'Pass `connectorId` to test new values for an existing connector of this adapter (its owner or an admin; 404 ' +
      'for anyone else). Each try is a real call to the ' +
      'provider: at most 20 tries a minute per user (429 beyond). VIEWERs get 403.',
  })
  @ApiBody({
    required: false,
    schema: {
      type: 'object',
      properties: {
        credentials: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Values for the adapter variables (see `requiredEnvVars` on GET /api/adapters/{slug}).',
        },
        connectorId: { type: 'string', description: 'An existing connector of this adapter to test the values for.' },
      },
    },
    examples: {
      hubspot: { summary: 'Check a HubSpot key', value: { credentials: { HUBSPOT_ACCESS_TOKEN: 'pat-eu1-…' } } },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'The outcome of the test call.',
    schema: {
      type: 'object',
      example: { ok: true, toolName: 'hubspot_list_owners', durationMs: 412, sample: '{"results":[{"id":"…","email":"…"}],…}' },
    },
  })
  async verify(
    @Req() req: any,
    @Param('slug') slug: string,
    @Body() body: { credentials?: Record<string, string>; connectorId?: string; source?: string },
  ) {
    if (req.user.role === 'VIEWER') {
      throw new ForbiddenException('Viewers cannot modify connectors');
    }
    // Testing values for an existing connector fills the empty fields with
    // what it stores, so it runs with that connector's credentials: only for
    // its owner or an admin, like saving them. Anyone else gets the answer of
    // an unknown connector.
    if (typeof body?.connectorId === 'string' && req.user.role !== 'ADMIN') {
      const owner = await this.adaptersService.connectorOwnerId(req.user.organizationId, body.connectorId);
      if (owner !== req.user.sub) throw new NotFoundException('Connector not found');
    }
    // Each try is a real call to the provider; a form does not need more.
    if (!this.verifyLimiter.take(req.user.sub)) {
      throw new HttpException('Too many attempts. Wait a minute and try again.', 429);
    }
    const result = await this.adaptersService.verifyCredentials(
      slug,
      req.user.organizationId,
      body?.credentials,
      body?.connectorId,
    );
    if (result.ok === false) {
      // Recorded here rather than by the page so the provider's own words are
      // kept (scrubbed of the values just entered): the kind alone could not
      // tell a wrong key from a wrong address.
      const entered = Object.values(body?.credentials ?? {});
      // Read from the whole answer (the stored `error` is cut), and dropped
      // if it holds anything that was just entered.
      const named = result.kind !== 'invalid_input' ? (result.code ?? providerErrorCode(result.message)) : undefined;
      const code = named && scrubProviderMessage(named, entered) === named ? named : undefined;
      void this.productEvents.log({
        event: ProductEvents.SETUP_VERIFY_FAILED,
        userId: req.user.sub,
        organizationId: req.user.organizationId,
        metadata: {
          adapterSlug: slug,
          kind: result.kind,
          // Where the setup was opened from (the Odoo module: odoo_module), a short slug only.
          ...(typeof body?.source === 'string' && /^[a-z0-9_]{1,32}$/.test(body.source) ? { source: body.source } : {}),
          ...(result.status != null ? { status: result.status } : {}),
          ...(result.toolName ? { toolName: result.toolName } : {}),
          ...(result.kind !== 'invalid_input'
            ? { error: scrubProviderMessage(result.message, entered) }
            : {}),
          // The provider's own error code, on its own: `error` starts with our
          // hint, and what the provider said is cut off behind a long one.
          ...(code ? { code } : {}),
        },
      });
      // The app is waiting for the provider's approval (Etsy: Pending). The
      // page keeps the keys on a connector, and AppApprovalWatcherService
      // finds it through this event (app-approval-watch.ts).
      if (result.appPending) {
        void this.productEvents.log({
          event: ProductEvents.ETSY_APP_PENDING_SEEN,
          userId: req.user.sub,
          organizationId: req.user.organizationId,
          metadata: {
            adapterSlug: slug,
            via: 'setup',
            ...(typeof body?.connectorId === 'string' ? { connectorId: body.connectorId } : {}),
          },
        });
      }
    }
    return result;
  }

  private readonly verifyLimiter = new PerKeyWindowLimiter(20, 60_000);

  @Post(':slug/import')
  @ApiOperation({
    summary: 'Import a built-in adapter as a new connector',
    description:
      'Creates a new connector and its tools from a pre-configured adapter recipe. ' +
      'Optionally provide credentials in the request body to make the connector immediately functional.\n\n' +
      'The keys of `credentials` are the adapter\'s variable names (`requiredEnvVars` on GET /api/adapters/{slug}). ' +
      'The new connector is added straight away to your default MCP server, the oldest active one you own (`attachedToServer`, null when you have none), ' +
      'and `probe` reports the first test call made with the values given (null when none was made). ' +
      '403 for VIEWERs or when the plan allows no more connectors.\n\n' +
      '```bash\namcp api POST /api/adapters/hubspot/import --data \'{"credentials":{"HUBSPOT_ACCESS_TOKEN":"pat-eu1-…"}}\' --yes\n```',
  })
  @ApiBody({
    required: false,
    schema: {
      type: 'object',
      properties: {
        credentials: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Values for the adapter variables, by name. Omit to install now and fill them in later.',
        },
      },
    },
    examples: {
      hubspot: {
        summary: 'Install HubSpot with its key',
        value: { credentials: { HUBSPOT_ACCESS_TOKEN: 'pat-eu1-…' } },
      },
      keyless: { summary: 'Install an adapter that needs no values', value: {} },
    },
  })
  @ApiResponse({
    status: 201,
    description: 'The connector was created.',
    schema: {
      type: 'object',
      example: {
        message: 'Adapter "hubspot" imported successfully with 14 tools.',
        connectorId: 'cmob60dvv00c01zrpeujwmnep',
        toolsCreated: 14,
        attachedToServer: { id: 'cmo9x1k2a0001abcdpq7rs8tu', name: 'Default' },
        probe: { ok: true, toolName: 'hubspot_list_owners', durationMs: 388, sample: '{"results":[{"id":"…","email":"…"}],…}' },
      },
    },
  })
  async importAdapter(
    @Req() req: any,
    @Param('slug') slug: string,
    @Body() body: { credentials?: Record<string, string> },
  ) {
    if (req.user.role === 'VIEWER') {
      throw new ForbiddenException('Viewers cannot modify connectors');
    }
    await this.licenseGuard.checkCanCreateConnector(req.user.sub, req.user.organizationId);
    const result = await this.adaptersService.importAdapter(
      slug,
      req.user.sub,
      req.user.organizationId,
      body?.credentials,
    );
    // Same as a hand-made connector (connectors.controller): put it on a
    // server straight away. A marketplace install that reaches no server is
    // exactly the connector nobody's client ever sees.
    const attachedTo = await this.mcpServers.attachToDefaultServer(
      req.user.sub,
      req.user.organizationId,
      result.connectorId,
    );
    return {
      message: `Adapter "${slug}" imported successfully with ${result.toolsCreated} tools.`,
      connectorId: result.connectorId,
      toolsCreated: result.toolsCreated,
      attachedToServer: attachedTo ? { id: attachedTo.id, name: attachedTo.name } : null,
      // The store page has always read this to say whether the first test
      // call worked; it was computed and then left out of the response.
      probe: result.probe,
    };
  }
}

export interface StarterPackInstallResult {
  slug: string;
  status: 'installed' | 'already_installed' | 'failed';
  connectorId?: string;
  toolsCreated?: number;
  /** Outcome of the test call made at install; null when none was made. */
  probeOk?: boolean | null;
  error?: string;
}

/** At most `max` events per key within a sliding window of `windowMs`. In memory, per instance. */
export class PerKeyWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  take(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (v.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
    }
    return true;
  }
}
