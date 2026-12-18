import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import type { Prisma } from '../generated/prisma/client';
import { McpServerService } from '../mcp-server/mcp-server.service';
import { encrypt } from '../common/crypto/encryption.util';
import { ConfigService } from '@nestjs/config';
import { listAdapters, getAdapter, AdapterMeta, AdapterDefinition } from './catalog';
import { hashInstructions } from './catalog-fingerprint';
import { SerializedBody, serializeWithEtag, toAdapterSummary } from './catalog-summary';
import { getRequiredSecret } from '../common/secrets.util';
import {
  withOperatorProvided,
  withoutOperatorProvided,
} from './cloud-managed-env';
import { pickProbe, probePassesOnStatus, probeResultFailure } from './probe.util';
import { resolveDerivedEnvVars, withDerivedValues } from './derived-settings';
import { shopeeNeedsAuthorization } from '../connectors/engines/shopee-token.service';
import { tiktokShopNeedsAuthorization } from '../connectors/engines/tiktok-shop-token.service';
import { iopNeedsAuthorization } from '../connectors/engines/iop-token.service';
import { sheinNeedsAuthorization } from '../connectors/engines/shein-token.service';
import { metaLoginNeedsAuthorization } from '../connectors/engines/meta-login.util';
import { isOdooAdapter, odooCheckAdvice, odooDatabaseForEmptyField } from './odoo-database-hint';
import {
  discoverWooCommerce,
  EgressContext,
  WOOCOMMERCE_SLUG,
  WOOCOMMERCE_URL_VAR,
  wooCommerceCheckAdvice,
  WooCommerceDiscovery,
  wooCommerceSiteOf,
} from './woocommerce-setup';
import { checkAdapterEnvValues, describeFieldProblems, normalizeAdapterEnvValues } from './env-var-checks';
import { outboundRequest } from '../common/outbound-http';
import { interpolateString } from '../common/env-interpolation.util';
import { normalizeAddressVariables } from '../common/base-url-variable.util';
import { STARTER_PACK } from './starter-pack';
import {
  POPULAR_CACHE_MS,
  POPULAR_FALLBACK,
  POPULAR_MAX,
  POPULAR_MIN_WORKSPACES,
  POPULAR_WINDOW_DAYS,
} from './popular-connectors';
import { INSTALL_RANKING_CACHE_MS, INSTALL_RANKING_MIN_WORKSPACES } from './install-ranking';
import { ConnectorsService } from '../connectors/connectors.service';
import { classifyToolExecutionError } from '../connectors/connector-error.util';
import { egressIps, ipRefusalHint, looksLikeIpRefusal } from '../connectors/egress';
import { applyResponseTransform } from '../connectors/response-transform.util';
import {
  carriedSetupValues,
  describeAdapterEnvVars,
  envVarDefaults,
  EnvVarDescriptor,
  needsBrowserAuthorization,
  setupKind,
  SetupKind,
} from './env-var-meta';
import { computeSetupState } from '../connectors/connector-setup-status.util';
import { serverFallbackMappings, serverFallbackMissingMessage } from '../connectors/server-fallback-vars.util';
import { storableBaseUrl } from '../connectors/catalog-env-rebuild.util';
import { setupEffort } from './setup-guide';
import { fileSearchSetupPath } from './file-search-setup';
import { describeDiscoveredTools, mergeDiscoveredMcpTools } from './mcp-adapter.util';
import { deriveToolAnnotations } from '../mcp-server/tool-annotations';
import { codeHint, providerErrorCode } from '../mcp-server/error-hints';
import { mcpFixedArgumentsOf, mcpToolPrefixOf } from '../connectors/mcp-connector-config.util';
import { matchCatalogUrl, UrlMatch, UrlMatchCandidate } from './catalog-url-match';
import { APP_APPROVAL_ADAPTERS } from './app-approval-watch';
import { describeHtmlAnswer, looksLikeHtml } from './html-excerpt';

@Injectable()
export class AdaptersService {
  private readonly logger = new Logger(AdaptersService.name);
  private readonly encryptionKey: string;
  private readonly publicCatalogCache = new Map<string, SerializedBody>();
  private urlMatchCandidates: UrlMatchCandidate[] | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mcpServer: McpServerService,
    private readonly configService: ConfigService,
    private readonly connectors: ConnectorsService,
  ) {
    this.encryptionKey = getRequiredSecret(
      'ENCRYPTION_KEY',
      this.configService.get<string>('ENCRYPTION_KEY'),
    );
  }

  listAll(): AdapterMeta[] {
    return listAdapters()
      .filter((a) => this.isInstallableHere(a))
      .map((a) => {
        const requiredEnvVars = withoutOperatorProvided(a.requiredEnvVars) ?? [];
        const full = getAdapter(a.slug);
        return {
          ...a,
          requiredEnvVars,
          setupKind: full ? setupKind({ ...full, requiredEnvVars }) : undefined,
          setupEffort: full ? setupEffort({ ...full, requiredEnvVars }) : undefined,
        };
      });
  }

  /**
   * The public catalog as a ready-to-send body: the full list (`full`, what
   * the connector store loads) or the website's slim one (`slim`, see
   * AdapterSummary). The catalog only changes with a release, so each view is
   * built and serialised once per process (per deployment mode) instead of
   * per request.
   */
  publicCatalog(view: 'full' | 'slim'): SerializedBody {
    const key = `${view}|${this.configService.get<string>('DEPLOYMENT_MODE') ?? ''}`;
    let entry = this.publicCatalogCache.get(key);
    if (!entry) {
      const all = this.listAll();
      entry = serializeWithEtag(view === 'slim' ? all.map(toAdapterSummary) : all);
      this.publicCatalogCache.set(key, entry);
    }
    return entry;
  }

  /**
   * The listed adapters that serve the API at `url`, for the custom connector
   * form: someone typing a base URL the catalog knows is offered the
   * ready-made connector (see catalog-url-match.ts).
   */
  matchByUrl(url: string): UrlMatch[] {
    this.urlMatchCandidates ??= this.listAll().flatMap((a) => {
      const definition = getAdapter(a.slug);
      const template = definition?.connector?.baseUrl;
      // A host that is a variable with a default (HERO's, unless a
      // white-label instance is set) is matched by that default.
      const baseUrl = typeof template === 'string' ? this.resolveString(template, envVarDefaults(definition)) : undefined;
      return typeof baseUrl === 'string'
        ? [{ slug: a.slug, name: a.name, icon: a.icon, description: a.description, toolCount: a.toolCount, baseUrl }]
        : [];
    });
    return matchCatalogUrl(url, this.urlMatchCandidates);
  }

  /** Setup instructions of one listed adapter, for its marketplace page. */
  publicInstructions(slug: string): { slug: string; instructions: string | null } {
    const adapter = this.getBySlug(slug);
    return { slug: adapter.slug, instructions: adapter.instructions ?? null };
  }

  /**
   * The adapter as the setup form needs it: the definition, each variable
   * described (label, address / credential / setting, secret, help), and what
   * setting it up involves.
   */
  describe(slug: string): AdapterDefinition & {
    envVars: EnvVarDescriptor[];
    setupKind: SetupKind;
    egressIps: string[];
  } {
    const adapter = this.getBySlug(slug);
    return {
      ...adapter,
      envVars: describeAdapterEnvVars(adapter),
      setupKind: setupKind(adapter),
      // Shown on the setup page, for servers that only accept approved addresses.
      egressIps: egressIps(),
    };
  }

  /** Cloud or self-hosted, and the addresses calls leave from: how a firewall hint names them. */
  private egressContext(): EgressContext {
    return {
      cloud: this.configService.get<string>('DEPLOYMENT_MODE') === 'cloud',
      egressIps: egressIps(),
    };
  }

  /**
   * What a WooCommerce address says about itself, without a key (see
   * woocommerce-setup.ts), for a chat install, where only the address is
   * known. Undefined when it says nothing.
   */
  inspectWooCommerceAddress(url: string): Promise<WooCommerceDiscovery | undefined> {
    return discoverWooCommerce(url, this.egressContext()).catch(() => undefined);
  }

  getBySlug(slug: string): AdapterDefinition {
    const adapter = getAdapter(slug);
    if (!adapter || !this.isInstallableHere(adapter)) {
      throw new NotFoundException(`Adapter "${slug}" not found`);
    }
    return {
      ...adapter,
      requiredEnvVars: withoutOperatorProvided(adapter.requiredEnvVars) ?? [],
    };
  }

  /**
   * The starter pack as this deployment can serve it, for this workspace.
   * An entry drops out when its adapter is missing, hidden here, or would
   * need a value from the user (the pack promises one click and no keys);
   * `installed` marks the ones the workspace already has, so the page can
   * show them as done instead of offering a duplicate.
   */
  async starterPack(organizationId: string, visible: Prisma.ConnectorWhereInput = {}): Promise<StarterPackItem[]> {
    const installed = await this.installedAdapterSlugs(organizationId, visible);
    const items: StarterPackItem[] = [];
    for (const entry of STARTER_PACK) {
      const adapter = getAdapter(entry.slug);
      if (!adapter || !this.isInstallableHere(adapter)) continue;
      if ((withoutOperatorProvided(adapter.requiredEnvVars) ?? []).length > 0) continue;
      items.push({
        slug: entry.slug,
        name: adapter.name,
        pitch: entry.pitch,
        icon: adapter.icon,
        category: adapter.category,
        toolCount: adapter.tools.length,
        preselected: entry.preselected,
        installed: installed.has(entry.slug),
      });
    }
    return items;
  }

  private popularCache: { at: number; slugs: string[] } | null = null;

  /**
   * The apps /welcome offers first, most-working first (see
   * ./popular-connectors.ts), each with what its setup asks for and whether
   * this workspace already has it.
   */
  async popularConnectors(
    organizationId: string,
    visible: Prisma.ConnectorWhereInput = {},
  ): Promise<PopularConnectorItem[]> {
    const [ranked, installed] = await Promise.all([
      this.rankedPopularSlugs(),
      this.installedAdapterSlugs(organizationId, visible),
    ]);
    const items: PopularConnectorItem[] = [];
    for (const slug of [...ranked, ...POPULAR_FALLBACK]) {
      if (items.length >= POPULAR_MAX) break;
      if (items.some((i) => i.slug === slug)) continue;
      const adapter = getAdapter(slug);
      if (!adapter || !this.isInstallableHere(adapter)) continue;
      const requiredEnvVars = withoutOperatorProvided(adapter.requiredEnvVars) ?? [];
      const kind = setupKind({ ...adapter, requiredEnvVars });
      if (kind === 'none') continue;
      const needs = describeAdapterEnvVars({ ...adapter, requiredEnvVars })
        .filter((v) => v.required && !v.advanced)
        .map((v) => v.label);
      items.push({
        slug,
        name: adapter.name,
        icon: adapter.icon,
        category: adapter.category,
        setupKind: kind,
        needs,
        installed: installed.has(slug),
      });
    }
    return items;
  }

  /** Adapter slugs by successful workspaces over the window, cached for an hour. */
  private async rankedPopularSlugs(): Promise<string[]> {
    const now = Date.now();
    if (this.popularCache && now - this.popularCache.at < POPULAR_CACHE_MS) {
      return this.popularCache.slugs;
    }
    let slugs: string[] = [];
    try {
      // tool_invocations is large; the EXISTS goes through its
      // (connector_id, created_at) index, one recent connector at a time.
      const rows = await this.prisma.$queryRaw<Array<{ slug: string; workspaces: bigint }>>`
        SELECT c.config->>'adapterSlug' AS slug,
               COUNT(DISTINCT c.organization_id) AS workspaces
        FROM connectors c
        WHERE c.created_at > now() - make_interval(days => ${POPULAR_WINDOW_DAYS})
          AND c.config ? 'adapterSlug'
          AND EXISTS (
            SELECT 1 FROM tool_invocations ti
            WHERE ti.connector_id = c.id AND ti.status = 'SUCCESS'
          )
        GROUP BY 1
        HAVING COUNT(DISTINCT c.organization_id) >= ${POPULAR_MIN_WORKSPACES}
        ORDER BY 2 DESC, 1
        LIMIT 40`;
      slugs = rows.map((r) => r.slug).filter((s): s is string => typeof s === 'string');
    } catch (err: any) {
      // The page still has the fallback list; a ranking that fails is not
      // worth an error on a new user's first screen.
      this.logger.warn(`Could not rank popular connectors: ${err?.message ?? err}`);
    }
    this.popularCache = { at: now, slugs };
    return slugs;
  }

  private installRankingCache: { at: number; ranking: SerializedBody } | null = null;

  /**
   * `{ slugs }`: the listed adapters, most-installed first, as a ready-to-send
   * body (see ./install-ranking.ts). Cached for six hours; when the query
   * fails, the last good ranking (or an empty one) is served and the next
   * request tries again.
   */
  async installRanking(): Promise<SerializedBody> {
    const now = Date.now();
    const cached = this.installRankingCache;
    if (cached && now - cached.at < INSTALL_RANKING_CACHE_MS) return cached.ranking;
    try {
      // The EXISTS goes through tool_invocations' (connector_id, created_at)
      // index and stops at the first successful call of each connector.
      const rows = await this.prisma.$queryRaw<Array<{ slug: string | null }>>`
        SELECT c.config->>'adapterSlug' AS slug
        FROM connectors c
        WHERE c.config ? 'adapterSlug'
          AND EXISTS (
            SELECT 1 FROM tool_invocations ti
            WHERE ti.connector_id = c.id AND ti.status = 'SUCCESS'
          )
        GROUP BY 1
        HAVING COUNT(DISTINCT c.organization_id) >= ${INSTALL_RANKING_MIN_WORKSPACES}
        ORDER BY COUNT(DISTINCT c.organization_id) DESC, 1`;
      const listed = new Set(this.listAll().map((a) => a.slug));
      const slugs = rows
        .map((r) => r.slug)
        .filter((s): s is string => typeof s === 'string' && listed.has(s));
      const ranking = serializeWithEtag({ slugs });
      this.installRankingCache = { at: now, ranking };
      return ranking;
    } catch (err: any) {
      this.logger.warn(`Could not rank adapters by installs: ${err?.message ?? err}`);
      return cached?.ranking ?? serializeWithEtag({ slugs: [] });
    }
  }

  /** The owner of a connector of this workspace, or null when there is none. */
  async connectorOwnerId(organizationId: string, connectorId: string): Promise<string | null> {
    const row = await this.prisma.connector.findFirst({
      where: { id: connectorId, organizationId },
      select: { userId: true },
    });
    return row?.userId ?? null;
  }

  /**
   * Catalog slugs this workspace already has a connector for. `visible`
   * (member visibility's `connectorWhere`) narrows it to the connectors the
   * caller may see, so "installed" never reveals a connector hidden from them.
   */
  async installedAdapterSlugs(
    organizationId: string,
    visible: Prisma.ConnectorWhereInput = {},
  ): Promise<Set<string>> {
    const rows = await this.prisma.connector.findMany({
      where: Object.keys(visible).length ? { AND: [{ organizationId }, visible] } : { organizationId },
      select: { config: true },
    });
    const slugs = new Set<string>();
    for (const r of rows) {
      const slug = (r.config as { adapterSlug?: unknown } | null)?.adapterSlug;
      if (typeof slug === 'string') slugs.add(slug);
    }
    return slugs;
  }

  /**
   * Adapters that only work from a residential IP (upstreams behind Cloudflare
   * or Akamai bot walls, session-token scrapers) are marked `selfHostOnly` in
   * the catalog. From the cloud's datacenter address they fail every call, so
   * the cloud does not list them at all. Self-host shows them as usual.
   */
  private isInstallableHere(adapter: { selfHostOnly?: boolean; unlisted?: boolean }): boolean {
    // Unlisted adapters do not match the vendor's API; nowhere offers them.
    if (adapter.unlisted) return false;
    if (!adapter.selfHostOnly) return true;
    return this.configService.get<string>('DEPLOYMENT_MODE') !== 'cloud';
  }

  /**
   * The connector an adapter becomes with these credentials, before anything
   * is written: credentials trimmed and operator values applied, base-URL
   * variables normalised, {{VAR}} resolved in auth, address and headers.
   * Shared by the import and by the pre-save verification, so both judge
   * exactly the same configuration.
   */
  private prepareConnector(
    adapter: AdapterDefinition,
    input?: Record<string, string>,
    options: ImportAdapterOptions = {},
  ) {
    let credentials = input;
    // Values the operator provides for everyone (e.g. the cloud's own MOTIS
    // URL) go in here, and override anything the request carried. Only the
    // adapters that declare the variable get it. The declared list comes from
    // the catalog entry as well: the copy getBySlug hands out has the
    // operator-provided vars removed (they are hidden from the setup form),
    // and without them the value was never applied, so every Deutsche Bahn
    // install with MOTIS_INTERNAL_URL set failed with "MOTIS_URL is required".
    const catalogEntry = getAdapter(adapter.slug);
    credentials = withOperatorProvided(credentials, [
      ...adapter.requiredEnvVars,
      ...(adapter.optionalEnvVars ?? []),
      ...(catalogEntry?.requiredEnvVars ?? []),
      ...(catalogEntry?.optionalEnvVars ?? []),
    ]);

    // An optional variable the caller left out is stored empty, as the setup
    // form stores it: empty is its meaning (MSSQL_DOMAIN: a SQL login). Left
    // out, it stayed a literal {{MSSQL_DOMAIN}}, so an import by API showed
    // "Still empty: MSSQL_DOMAIN" and its tools were kept off MCP (#1774).
    // A value that was sent, or that the operator provides, is kept; an import
    // without credentials stores nothing, as before.
    if (input && Object.keys(input).length > 0) {
      const omitted = [
        ...new Set([...(adapter.optionalEnvVars ?? []), ...(catalogEntry?.optionalEnvVars ?? [])]),
      ].filter((name) => !(name in (credentials ?? {})));
      if (omitted.length > 0) {
        credentials = {
          ...Object.fromEntries(omitted.map((name) => [name, ''])),
          ...credentials,
        };
      }
    }

    // Credentials arrive from the UI verbatim — a stray leading/trailing
    // space (easy to pick up when pasting) would otherwise be encrypted into
    // authConfig and break auth downstream (e.g. Basic Auth 401s that are
    // invisible in the UI because the displayed env var looks correct).
    if (credentials) {
      // Rebuild via Object.fromEntries (no dynamic user-keyed property write)
      // so a pasted leading/trailing space in a credential can't survive into
      // the encrypted authConfig and break auth.
      credentials = Object.fromEntries(
        Object.entries(credentials).map(([k, v]) => [
          k,
          typeof v === 'string' ? v.trim() : v,
        ]),
      ) as Record<string, string>;

      // A base URL built from a variable (Substack, Magento, WordPress, …)
      // needs that variable to be a whole URL. `yourname.substack.com` gets
      // its https:// here; a value that is not a web address at all is
      // refused while the user is still on the form, naming the variable.
      // The normalised value is what gets stored, so the environment-variable
      // editor shows what is actually used.
      // A tenant field (`{{WECLAPP_TENANT}}.weclapp.com`) given as the whole
      // address the browser shows keeps the label it stands for; an address
      // on another domain is refused, naming the variable.
      credentials = normalizeAddressVariables(
        adapter.connector.baseUrl,
        // Per-adapter clean-ups first (a bot token with spaces, a Bitrix24
        // webhook URL with a method name after it): env-var-checks.ts.
        normalizeAdapterEnvValues(adapter, credentials),
        adapter.connector.type,
        { singleLabel: true },
      );
    }

    // An optional variable with a default (envVarMeta.default: the host of a
    // white-label instance) stands for that default when it was not sent at
    // all, as in an install from the chat, which carries no values. One sent
    // empty already holds its default (normalizeAdapterEnvValues above). The
    // default is only resolved here, not stored: an install without values
    // stores none, and the setup page saves it with the rest.
    const defaults = envVarDefaults(adapter);
    const resolving =
      Object.keys(defaults).length > 0 ? { ...defaults, ...(credentials ?? {}) } : credentials;

    // Resolve {{VAR}} placeholders in authConfig with provided credentials
    const resolvedAuthConfig = adapter.connector.authConfig
      ? this.resolveTemplate(adapter.connector.authConfig, resolving)
      : null;

    const encryptedAuth = resolvedAuthConfig
      ? encrypt(JSON.stringify(resolvedAuthConfig), this.encryptionKey)
      : null;

    // Resolve {{VAR}} placeholders in baseUrl (e.g. weclapp tenant)
    const resolvedBaseUrl = this.resolveString(adapter.connector.baseUrl, resolving);
    this.assertBaseUrlFullyResolved(
      adapter.slug,
      adapter.connector.baseUrl,
      resolvedBaseUrl,
      options.addressMayWait === true,
    );
    // What the connector stores: a secret in the address (Telegram's bot
    // token, a Bitrix24 webhook URL) stays `{{VAR}}` and is resolved per call
    // from the encrypted variables, never written to the base URL in clear.
    const storedBaseUrl = storableBaseUrl(adapter, resolving);

    // Resolve {{VAR}} placeholders in static connector headers (e.g. Harvest
    // requires a per-tenant Harvest-Account-Id header on every call).
    const adapterHeaders = (adapter.connector as { headers?: Record<string, string> }).headers;
    const resolvedHeaders = adapterHeaders
      ? (this.resolveTemplate(adapterHeaders, resolving) as Record<string, string>)
      : null;

    // Persist the import credentials as envVars so the engine can use them
    // for runtime $varname substitution inside tool bodies/queries/paths.
    // (authConfig has its own {{VAR}} substitution; envVars covers everything
    // outside auth/baseUrl.)
    const envVarsToPersist = credentials && Object.keys(credentials).length > 0
      ? (credentials as Record<string, unknown>)
      : null;

    return {
      credentials,
      resolvedAuthConfig,
      encryptedAuth,
      resolvedBaseUrl,
      storedBaseUrl,
      resolvedHeaders,
      envVarsToPersist,
    };
  }

  /**
   * Try the adapter with these credentials before anything is saved: the same
   * preparation as the import, then its probe call against a connector that
   * exists only in memory (no row, no token cache written).
   *
   * - `ok: true`: the API answered; `sample` shows what came back.
   * - `ok: false`: a value is missing or malformed (`kind: 'invalid_input'`),
   *   or the API refused the call (`kind` from the shared classifier, e.g.
   *   `auth_failed`).
   * - `ok: null`: nothing to try yet: the connector needs a sign-in at the
   *   provider first, or the adapter has no safe read call.
   */
  async verifyCredentials(
    slug: string,
    organizationId: string,
    credentials?: Record<string, string>,
    /** Finishing an existing connector: a field left empty uses what it stores (masked secrets come back empty). */
    existingConnectorId?: string,
  ): Promise<VerifyResult> {
    // Odoo: a database name left empty is found from the address, and the
    // check tries it; the page then puts it in the field and saves it.
    const lookup = await this.odooDatabaseForSetup(slug, organizationId, credentials, existingConnectorId);
    if (lookup?.several) {
      const message = `This Odoo has several databases: ${lookup.several
        .slice(0, 5)
        .map((name) => `"${name}"`)
        .join(', ')}. Enter the one you use as the database name.`;
      return { ok: false, kind: 'invalid_input', fields: { ODOO_DB: message }, message };
    }
    if (lookup?.database) {
      const found = lookup.database;
      const checked = withoutRetryHint(
        await this.checkCredentials(slug, organizationId, { ...(credentials ?? {}), ODOO_DB: found }, existingConnectorId),
      );
      const note = `Your Odoo's database is called "${found}": it is filled in for you.`;
      if (checked.ok === null) return checked;
      if (checked.ok === false && checked.kind !== 'auth_failed') return { ...checked, corrected: { ODOO_DB: found } };
      return checked.ok === false
        ? { ...checked, corrected: { ODOO_DB: found }, message: `${note} ${checked.message}` }
        : { ...checked, corrected: { ODOO_DB: found }, note };
    }
    const first = await this.checkCredentials(slug, organizationId, credentials, existingConnectorId);
    if (first.ok !== false || !first.odooDatabase) return withoutRetryHint(first);
    // Odoo: the database name is wrong and the address serves one database.
    // 19 of the Odoo setups stuck on 9 Nov 2026 had been told its name and
    // never typed it in, so the check tries it. When Odoo accepts it, or only
    // the key is refused now, the page puts the name in the field and saves it.
    const database = first.odooDatabase;
    const retry = await this.checkCredentials(
      slug,
      organizationId,
      { ...(credentials ?? {}), ODOO_DB: database },
      existingConnectorId,
    );
    const note = `Your Odoo's database is called "${database}": it is filled in for you.`;
    if (retry.ok === true) return { ...retry, corrected: { ODOO_DB: database }, note };
    if (retry.ok === false && retry.kind === 'auth_failed' && !retry.odooDatabase) {
      return { ...retry, corrected: { ODOO_DB: database }, message: `${note} ${retry.message}` };
    }
    return withoutRetryHint(first);
  }

  /**
   * Odoo: what to use for a database name left empty (the form no longer
   * requires it), from the address typed or stored; undefined when a name is
   * there, or there is no address to ask. Of 32 people who opened the Odoo
   * setup on 15-16 Nov 2026, 6 were stopped by that empty field, and the name
   * is one Odoo rarely shows.
   */
  private async odooDatabaseForSetup(
    slug: string,
    organizationId: string,
    credentials: Record<string, string> | undefined,
    existingConnectorId: string | undefined,
  ): Promise<{ database?: string; several?: string[] } | undefined> {
    if (!isOdooAdapter(slug)) return undefined;
    let url = credentials?.ODOO_URL?.trim() ?? '';
    let database = credentials?.ODOO_DB?.trim() ?? '';
    if (existingConnectorId && (!url || !database)) {
      const stored = await this.prisma.connector.findFirst({
        where: { id: existingConnectorId, organizationId },
        select: { envVars: true },
      });
      const env = (stored?.envVars ?? {}) as Record<string, unknown>;
      if (!url && typeof env.ODOO_URL === 'string') url = env.ODOO_URL.trim();
      if (!database && typeof env.ODOO_DB === 'string') database = env.ODOO_DB.trim();
    }
    if (database || !/^https?:\/\/[^\s/]+/i.test(url)) return undefined;
    return odooDatabaseForEmptyField(url);
  }

  /** One setup check, as described on verifyCredentials. */
  private async checkCredentials(
    slug: string,
    organizationId: string,
    credentials?: Record<string, string>,
    existingConnectorId?: string,
  ): Promise<CheckResult> {
    const adapter = this.getBySlug(slug);
    if (existingConnectorId) {
      const stored = await this.prisma.connector.findFirst({
        where: { id: existingConnectorId, organizationId },
        select: { envVars: true },
      });
      const env = (stored?.envVars ?? {}) as Record<string, unknown>;
      // Only names the adapter declares come from the request.
      const declared = new Set([...adapter.requiredEnvVars, ...(adapter.optionalEnvVars ?? [])]);
      // An optional variable may be empty on purpose (MSSQL_DOMAIN: a SQL
      // login). The form shows its stored value unless it is a secret, so an
      // empty one means "cleared", except for a secret, where it means "keep".
      const optional = new Set(adapter.optionalEnvVars ?? []);
      const secret = new Set(describeAdapterEnvVars(adapter).filter((d) => d.secret).map((d) => d.name));
      const merged = new Map<string, string>();
      for (const [k, v] of Object.entries(env)) {
        if (typeof v === 'string' && (v || optional.has(k))) merged.set(k, v);
      }
      for (const [k, v] of Object.entries(credentials ?? {})) {
        if (!declared.has(k) || typeof v !== 'string') continue;
        if (v.trim()) merged.set(k, v);
        else if (optional.has(k) && !(secret.has(k) && merged.get(k))) merged.set(k, '');
      }
      credentials = Object.fromEntries(merged);
    }
    // Required fields left empty: say which, before anything else complains
    // about the address they would have formed.
    const empty = adapter.requiredEnvVars.filter((name) => !credentials?.[name]?.trim());
    const browserTokens = needsBrowserAuthorization(adapter)
      ? new Set(describeAdapterEnvVars(adapter).filter((d) => d.advanced).map((d) => d.name))
      : new Set<string>();
    const missingRequired = empty.filter((name) => !browserTokens.has(name));
    if (missingRequired.length > 0) {
      return {
        ok: false,
        kind: 'invalid_input',
        missing: missingRequired,
        message: `Still empty: ${missingRequired.join(', ')}.`,
      };
    }
    let prepared: ReturnType<AdaptersService['prepareConnector']>;
    try {
      prepared = this.prepareConnector(adapter, credentials);
    } catch (err: any) {
      return { ok: false, kind: 'invalid_input', message: String(err?.message ?? err) };
    }
    // A value that cannot be the real one (the example `host`, an address
    // the adapter's pattern refuses, a key pasted twice) is named before any
    // request: the provider's answer to it ("could not be resolved") does not
    // say which field to fix.
    const fields = checkAdapterEnvValues(adapter, prepared.credentials ?? {});
    if (Object.keys(fields).length > 0) {
      return { ok: false, kind: 'invalid_input', fields, message: describeFieldProblems(fields) };
    }
    // Settings looked up from a value the user typed (Atlassian's cloudId
    // from the site): a site that answers without one is named on its field.
    const derived = await resolveDerivedEnvVars(adapter, prepared.credentials ?? {});
    if (Object.keys(derived.fields).length > 0) {
      return {
        ok: false,
        kind: 'invalid_input',
        fields: derived.fields,
        message: describeFieldProblems(derived.fields),
      };
    }
    // WooCommerce: the site is asked, without the key, what it is (its own
    // address, WooCommerce present, Plain permalinks, a firewall). Its own
    // address replaces the one typed; a site the key cannot reach either
    // (no such host, no valid https, Plain permalinks) is told without
    // sending the key.
    let woo: WooCommerceDiscovery | undefined;
    let wooCorrected: Record<string, string> | undefined;
    const typedSite = prepared.credentials?.[WOOCOMMERCE_URL_VAR];
    if (slug === WOOCOMMERCE_SLUG && typedSite) {
      woo = await discoverWooCommerce(typedSite, this.egressContext()).catch(() => undefined);
      if (woo?.corrected && woo.corrected !== typedSite) {
        try {
          const next = this.prepareConnector(adapter, { ...(credentials ?? {}), [WOOCOMMERCE_URL_VAR]: woo.corrected });
          if (Object.keys(checkAdapterEnvValues(adapter, next.credentials ?? {}, [WOOCOMMERCE_URL_VAR])).length === 0) {
            prepared = next;
            credentials = { ...(credentials ?? {}), [WOOCOMMERCE_URL_VAR]: woo.corrected };
            wooCorrected = { [WOOCOMMERCE_URL_VAR]: woo.corrected };
          }
        } catch {
          // The site's own address does not fit the adapter: keep the one typed.
        }
      }
      if (woo?.final && woo.message) {
        return {
          ok: false,
          kind: woo.problem === 'plain_permalinks' ? 'not_found' : 'unreachable',
          status: null,
          message: woo.message,
          fields: { [WOOCOMMERCE_URL_VAR]: woo.message },
          ...(wooCorrected ? { corrected: wooCorrected } : {}),
        };
      }
    }
    const state = computeSetupState({
      authType: adapter.connector.authType,
      authConfig: prepared.resolvedAuthConfig,
      baseUrl: prepared.resolvedBaseUrl,
      headers: prepared.resolvedHeaders,
      envVars: prepared.envVarsToPersist,
      config: { adapterSlug: slug },
      toolMappings: adapter.tools.map((t) => t.endpointMapping),
    });
    if (state.status === 'needs_input') {
      // A variable the server could provide (serverFallbackEnvVars) but does
      // not, on this server: say where the value can come from.
      const fallbacks = new Map(serverFallbackMappings(getAdapter(slug)));
      const labels = new Map(describeAdapterEnvVars(adapter).map((d) => [d.name, d.label]));
      const fields = Object.fromEntries(
        state.missing
          .filter((name) => fallbacks.has(name))
          .map((name) => [name, serverFallbackMissingMessage(labels.get(name) ?? name, fallbacks.get(name)!)]),
      );
      const others = state.missing.filter((name) => !fallbacks.has(name));
      if (Object.keys(fields).length > 0) {
        return {
          ok: false,
          kind: 'invalid_input',
          missing: state.missing,
          fields,
          message: [others.length > 0 ? `Still empty: ${others.join(', ')}.` : '', ...Object.values(fields)]
            .filter(Boolean)
            .join(' '),
        };
      }
      return {
        ok: false,
        kind: 'invalid_input',
        missing: state.missing,
        message: `Still empty: ${state.missing.join(', ')}.`,
      };
    }
    if (state.status === 'needs_authorization') {
      return (
        (await this.checkAppKeys(adapter, prepared.resolvedBaseUrl, credentials)) ?? {
          ok: null,
          skipped: 'authorization',
        }
      );
    }

    const call = pickProbe(adapter);
    const tool = call ? adapter.tools.find((t) => t.name === call.toolName) : undefined;
    const transient = this.transientConnector(adapter, prepared, organizationId);
    // A vendor's MCP server without a declared probe: listing its tools is
    // what the install does next, and it fails the same way for a refused
    // token, so the form hears it before anything is saved.
    const viaToolList = (!call || !tool) && adapter.connector.type === 'MCP';
    if ((!call || !tool) && !viaToolList) return { ok: null, skipped: 'no_probe' };
    const toolName = viaToolList ? 'tools/list' : call!.toolName;

    const started = Date.now();
    try {
      if (viaToolList) {
        const discovered = await this.connectors.discoverRemoteMcpTools(transient);
        return {
          ok: true,
          toolName,
          durationMs: Date.now() - started,
          sample: describeDiscoveredTools(discovered),
        };
      }
      const raw = await this.connectors.executeConnectorCall(
        transient,
        tool!.endpointMapping as any,
        call!.params,
        toolName,
        tool!.parameters,
        { useProxy: tool!.useProxy === true },
      );
      // Answered, but not with something a working connector answers: an MCP
      // tool result with isError, or what the adapter's probe.failWhen names
      // (Atlassian: a token without scopes finds no product to search).
      const refused = probeResultFailure(adapter, raw);
      if (refused) {
        return {
          ok: false,
          kind: refused.kind,
          toolName,
          status: null,
          message: refused.message,
          ...(refused.field ? { fields: { [refused.field]: refused.message } } : {}),
        };
      }
      const shaped = applyResponseTransform(raw, tool!.responseMapping as any).value;
      return {
        ok: true,
        toolName,
        durationMs: Date.now() - started,
        sample: truncateSample(shaped),
        ...(wooCorrected ? { corrected: wooCorrected, ...(woo?.message ? { note: woo.message } : {}) } : {}),
      };
    } catch (err: any) {
      const status = errorStatus(err);
      const upstream = withResponseExcerpt(String(err?.message ?? err ?? 'unknown error'), err).slice(0, 400);
      // The adapter names statuses that only a working credential gets.
      if (!viaToolList && probePassesOnStatus(adapter, status)) {
        return {
          ok: true,
          toolName,
          durationMs: Date.now() - started,
          sample: `HTTP ${status}: ${upstream}`.slice(0, 400),
        };
      }
      const classified = classifyToolExecutionError({
        status,
        authType: adapter.connector.authType,
        message: upstream,
      });
      // The adapter knows its own failures better than the shared classifier:
      // an Odoo 404 means "older than 19", not "check the tool path".
      // A provider that answers every refusal with the same status says which
      // one in its body (Shopify's token request: 400 with `app_not_installed`,
      // `shop_not_permitted`…): a hint filed under that code comes first.
      const own =
        codeHint(adapter.verifyHints, providerErrorCode(`${upstream}\n${rawResponseText(err)}`)) ??
        adapter.verifyHints?.[String(status)] ??
        adapter.verifyHints?.[classified.kind];
      // A server that only accepts approved addresses answers with a page or
      // a refusal that says nothing about the keys: name the address to allow.
      const ipRefusal =
        !own && looksLikeIpRefusal({ status: status ?? undefined, text: `${upstream}\n${rawResponseText(err)}` })
          ? ipRefusalHint({
              ips: egressIps(),
              cloud: this.configService.get<string>('DEPLOYMENT_MODE') === 'cloud',
              usedProxy: tool!.useProxy === true,
            })
          : undefined;
      const hint = typeof own === 'string' ? own : own?.hint ?? ipRefusal ?? classified.hint;
      const message = hint ? `${hint} (${upstream.replace(/[.\s]+$/, '')})` : upstream;
      // Odoo: a JSON-2 404 is told apart by asking Odoo its version (older
      // than 19, a wrong database name, no database at this address), and a
      // wrong database name is looked up rather than left for the user to
      // find. When that says what is wrong, the adapter's own suggestion (the
      // JSON-RPC connector) stands only if the advice repeats it.
      const odoo = await odooCheckAdvice({
        adapterSlug: adapter.slug,
        status,
        kind: classified.kind,
        message,
        upstream,
        baseUrl: prepared.resolvedBaseUrl,
        enteredDatabase: credentials?.ODOO_DB,
      });
      // WooCommerce: a refused key told apart by its code, or what the site
      // said about itself before the key was tried.
      const wooAdvice = await wooCommerceCheckAdvice({
        adapterSlug: adapter.slug,
        status,
        text: `${upstream}\n${rawResponseText(err)}`,
        siteUrl: prepared.credentials?.[WOOCOMMERCE_URL_VAR],
        ctx: this.egressContext(),
        // Asked once already, before the key was sent.
        discovery: woo ?? { url: '' },
      });
      const wooMessage = wooAdvice ? `${wooAdvice} (${upstream.replace(/[.\s]+$/, '')})` : undefined;
      const correctedNote = wooCorrected && woo?.message ? `${woo.message} ` : '';
      const suggest = odoo
        ? odoo.suggest
        : typeof own === 'object' && own?.suggest
          ? own.suggest
          : undefined;
      // A hint about one value (Atlassian: the token) goes under that field.
      const field = !odoo && typeof own === 'object' && own?.field ? own.field : undefined;
      // The other adapter as something the page can act on: its setup,
      // started with what was already entered (an Odoo below 19: the JSON-RPC
      // connector, with the address and database the user typed).
      const target = suggest ? getAdapter(suggest) : undefined;
      return {
        ok: false,
        kind: classified.kind,
        toolName,
        status: status ?? null,
        // The hint is what the user acts on; the provider's own words follow.
        message: correctedNote + (odoo ? odoo.message : (wooMessage ?? message)),
        ...(odoo?.database ? { odooDatabase: odoo.database } : {}),
        ...(wooCorrected ? { corrected: wooCorrected } : {}),
        ...(field ? { fields: { [field]: message } } : {}),
        ...(suggest ? { suggest, suggestName: target?.name ?? suggest } : {}),
        ...(target
          ? {
              switchTo: {
                slug: target.slug,
                name: target.name,
                prefill: carriedSetupValues(adapter, target, prepared.credentials),
              },
            }
          : {}),
      };
    }
  }

  /**
   * The adapter's checkBeforeAuthorization, when it has one: a refusal of the
   * app keys (401/403) as a failed check, anything else (keys accepted, the
   * provider down, a timeout) as nothing, so the sign-in goes ahead as before.
   * On 7 Oct 2026 every Etsy user who started the sign-in and never came back
   * had keys Etsy refused: an app still Pending, or the wrong shared secret.
   *
   * For an adapter whose approval is watched (APP_APPROVAL_ADAPTERS), a 403 is
   * also flagged `appPending`: the setup page then keeps the keys and says the
   * owner will be emailed when the provider accepts them. Etsy answers the
   * same 403 for an app still Pending and for an active app with a wrong
   * shared secret, so the flag means "maybe pending": the page's wording
   * covers both, and the hint names both.
   */
  private async checkAppKeys(
    adapter: AdapterDefinition,
    baseUrl: string,
    credentials?: Record<string, string>,
  ): Promise<VerifyResult | undefined> {
    const answer = await this.pingAppKeys(adapter, baseUrl, credentials);
    if (!answer) return undefined;
    const { status, body } = answer;
    if (status !== 401 && status !== 403) return undefined;
    const own = adapter.verifyHints?.[String(status)] ?? adapter.verifyHints?.auth_failed;
    const hint = typeof own === 'string' ? own : own?.hint;
    const words = body && looksLikeHtml(body) ? describeHtmlAnswer(body) : body?.replace(/\s+/g, ' ').trim();
    const upstream = `${status}${words ? `: ${words}` : ''}`;
    return {
      ok: false,
      kind: 'auth_failed',
      status,
      message: hint ? `${hint} (${upstream})` : `The provider refused the app keys (${upstream}).`,
      ...(status === 403 && APP_APPROVAL_ADAPTERS.has(adapter.slug) ? { appPending: true } : {}),
    };
  }

  /**
   * The same call as the setup check, with a connector's stored variables:
   * 'accepted' when the provider answers 2xx, 'refused' on 401/403, 'unknown'
   * for anything else (provider down, timeout, no check for this adapter).
   * Used by AppApprovalWatcherService to notice an app the provider approved.
   */
  async recheckAppKeys(
    slug: string,
    baseUrl: string,
    envVars: Record<string, string>,
  ): Promise<'accepted' | 'refused' | 'unknown'> {
    const adapter = getAdapter(slug);
    if (!adapter?.checkBeforeAuthorization) return 'unknown';
    const answer = await this.pingAppKeys(adapter, baseUrl, envVars);
    if (!answer) return 'unknown';
    if (answer.status >= 200 && answer.status < 300) return 'accepted';
    if (answer.status === 401 || answer.status === 403) return 'refused';
    return 'unknown';
  }

  /** One GET of the adapter's checkBeforeAuthorization; null when it cannot be sent or did not answer. */
  private async pingAppKeys(
    adapter: AdapterDefinition,
    baseUrl: string,
    credentials?: Record<string, string>,
  ): Promise<{ status: number; body: string } | null> {
    const check = adapter.checkBeforeAuthorization;
    if (!check) return null;
    const headers = Object.fromEntries(
      Object.entries(check.headers ?? {}).map(([k, v]) => [k, this.resolveString(v, credentials)]),
    );
    if (Object.values(headers).some((v) => /\{\{\w+\}\}/.test(v))) return null;
    try {
      const response = await outboundRequest({
        method: 'GET',
        url: `${baseUrl.replace(/\/+$/, '')}/${check.path.replace(/^\/+/, '')}`,
        headers,
        timeout: 10000,
        validateStatus: () => true,
        responseType: 'text',
      });
      return { status: response.status, body: String(response.data ?? '').slice(0, 200) };
    } catch {
      return null;
    }
  }

  /**
   * Run every read-only tool of an adapter definition with these credentials,
   * against a connector that exists only in memory, and report what each
   * returned without the data itself: status, duration and the shape of the
   * answer (type, item count, top-level keys).
   *
   * For checking a new adapter against a working account before it ships
   * (scripts/ops/verify-adapter-with-connector.mjs). The definition is passed
   * in, not looked up, so an adapter that is not in the catalog yet can be
   * checked. A tool runs only when its annotations say read-only, the same
   * conservative derivation the MCP surface uses: a GET, a GraphQL query, or
   * an explicit `readOnlyHint` in the adapter JSON. Everything else is
   * reported as skipped and never sent.
   */
  async exerciseReadTools(
    adapter: AdapterDefinition,
    organizationId: string,
    credentials: Record<string, string>,
    opts: {
      /** Arguments per tool, for tools with required parameters. */
      params?: Record<string, Record<string, unknown>>;
      /** Only these tools. */
      only?: string[];
    } = {},
  ): Promise<ExerciseResult[]> {
    const prepared = this.prepareConnector(adapter, credentials);
    const transient = this.transientConnector(adapter, prepared, organizationId);
    const results: ExerciseResult[] = [];
    for (const tool of adapter.tools) {
      if (opts.only && !opts.only.includes(tool.name)) continue;
      const annotations = deriveToolAnnotations({
        name: tool.name,
        connectorType: adapter.connector.type,
        endpointMapping: tool.endpointMapping as { method?: string; path?: string },
        annotations: (tool as { annotations?: unknown }).annotations,
      });
      if (annotations.readOnlyHint !== true) {
        results.push({ tool: tool.name, outcome: 'skipped', reason: 'not read-only' });
        continue;
      }
      const required = ((tool.parameters as { required?: string[] })?.required ?? []) as string[];
      const params = { ...(opts.params?.[tool.name] ?? {}) };
      const missing = required.filter((name) => params[name] === undefined && credentials[name] === undefined);
      if (missing.length > 0) {
        results.push({ tool: tool.name, outcome: 'skipped', reason: `needs ${missing.join(', ')}` });
        continue;
      }
      const started = Date.now();
      try {
        const raw = await this.connectors.executeConnectorCall(
          transient,
          tool.endpointMapping as any,
          params,
          tool.name,
          tool.parameters,
          { useProxy: tool.useProxy === true },
        );
        const shaped = applyResponseTransform(raw, tool.responseMapping as any).value;
        results.push({ tool: tool.name, outcome: 'ok', durationMs: Date.now() - started, shape: describeShape(shaped) });
      } catch (err: any) {
        const status: number | null =
          typeof err?.status === 'number'
            ? err.status
            : typeof err?.response?.status === 'number'
              ? err.response.status
              : null;
        results.push({
          tool: tool.name,
          outcome: 'error',
          durationMs: Date.now() - started,
          status,
          message: String(err?.message ?? err ?? 'unknown error').slice(0, 200),
        });
      }
    }
    return results;
  }

  /** The in-memory connector a verification runs against: no id, no row. */
  private transientConnector(
    adapter: AdapterDefinition,
    prepared: ReturnType<AdaptersService['prepareConnector']>,
    organizationId: string,
  ) {
    return {
      // No id: token services then keep what they fetch in memory only.
      id: '',
      name: adapter.connector.name,
      type: adapter.connector.type,
      baseUrl: prepared.resolvedBaseUrl,
      authType: adapter.connector.authType || 'NONE',
      authConfig: prepared.encryptedAuth,
      headers: prepared.resolvedHeaders,
      envVars: prepared.envVarsToPersist,
      config: { ...(adapter.connector.config ?? {}), adapterSlug: adapter.slug },
      organizationId,
      specUrl: null,
    } as unknown as Parameters<ConnectorsService['executeConnectorCall']>[0];
  }

  async importAdapter(
    slug: string,
    userId: string,
    organizationId: string,
    credentials?: Record<string, string>,
    options: ImportAdapterOptions = {},
  ): Promise<{
    connectorId: string;
    toolsCreated: number;
    probe: ImportProbeResult | null;
  }> {
    const adapter = this.getBySlug(slug);
    const fileSearchPath = fileSearchSetupPath(adapter);
    if (fileSearchPath) {
      // Tested, scanned and checked against the plan by the File Search wizard;
      // a direct install would skip all three.
      throw new BadRequestException({
        statusCode: 400,
        code: 'file_search_wizard',
        setupPath: fileSearchPath,
        message: 'File Search connectors are set up with the File Search wizard: Connectors → New → File Search.',
      });
    }
    const {
      credentials: prepared,
      resolvedAuthConfig,
      encryptedAuth,
      resolvedBaseUrl,
      storedBaseUrl,
      resolvedHeaders,
      envVarsToPersist,
    } = this.prepareConnector(adapter, credentials, options);
    // Only with addressMayWait: part of the API address is still to come, so
    // there is nothing to call yet.
    const addressPending = /\{\{\w+\}\}/.test(resolvedBaseUrl);
    // Same field checks as the verification: "Save anyway" and a chat
    // install skip the check, and a placeholder saved there fails every call.
    const fields = checkAdapterEnvValues(adapter, prepared ?? {});
    if (Object.keys(fields).length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'invalid_values',
        fields,
        message: describeFieldProblems(fields),
      });
    }
    // Settings looked up from what was typed (Atlassian's cloudId from the
    // site) are stored with the variables. A lookup that finds nothing does
    // not stop the install ("Save anyway" got here past the check): the
    // connector's instructions then tell the model how to do without.
    const derived = await resolveDerivedEnvVars(adapter, prepared ?? {});
    if (Object.keys(derived.fields).length > 0) {
      this.logger.warn(`Installed "${slug}" without a looked-up setting: ${describeFieldProblems(derived.fields)}`);
    }
    const envVarsToStore = withDerivedValues(envVarsToPersist, derived);

    const connector = await this.prisma.connector.create({
      data: {
        userId,
        organizationId,
        name: adapter.connector.name,
        type: adapter.connector.type as any,
        baseUrl: storedBaseUrl,
        isActive: true,
        authType: (adapter.connector.authType as any) || 'NONE',
        authConfig: encryptedAuth,
        headers: resolvedHeaders as any,
        // Without this the "Test connection" probe GETs `/`, which plenty of
        // APIs answer with 404 and the UI reports as a broken connector.
        healthcheckPath:
          (adapter.connector as { healthcheckPath?: string }).healthcheckPath ||
          null,
        envVars: envVarsToStore as any,
        instructions: adapter.instructions || null,
        // Persist the source adapter slug (brand-logo resolution survives a
        // rename) plus the catalog version + instructions baseline at install
        // time, so the catalog re-sync feature can later detect that the
        // catalog has moved on and whether the user has edited instructions.
        config: {
          ...((adapter.connector as { config?: Record<string, unknown> }).config ?? {}),
          adapterSlug: slug,
          adapterVersion: adapter.version,
          instructionsBaseline: hashInstructions(adapter.instructions),
          // What the catalog's baseUrl resolved to at install. Later, when the
          // catalog moves, this is the only way to tell "we fixed a wrong
          // hostname" from "the operator deliberately pointed this at their
          // own region or sandbox" — the two look identical without it.
          baseUrlBaseline: storedBaseUrl,
        },
      },
    });

    let toolsCreated = 0;

    // An adapter for a vendor's own MCP server installs the tools that server
    // lists now; the catalog's copy is the fallback. Listing them is also the
    // proof that the address and token work, so it stands in for the probe.
    let toolsToCreate = adapter.tools;
    let mcpProbe: ImportProbeResult | null = null;
    // A bridge that needs a sign-in at the provider has no token yet: listing
    // could only return a 401. It installs the snapshot, and the tools are
    // listed again, through the same policy, once the authorization completes.
    if (adapter.connector.type === 'MCP' && !needsBrowserAuthorization(adapter) && !addressPending) {
      const started = Date.now();
      try {
        const discovered = await this.connectors.discoverRemoteMcpTools(connector);
        toolsToCreate = mergeDiscoveredMcpTools(
          adapter.tools,
          discovered,
          mcpToolPrefixOf(adapter.connector.config),
          mcpFixedArgumentsOf(adapter.connector.config),
        );
        mcpProbe = {
          ok: true,
          toolName: 'tools/list',
          durationMs: Date.now() - started,
          sample: describeDiscoveredTools(discovered),
        };
      } catch (err: any) {
        // The MCP SDK reports the HTTP status of a failed request as `code`.
        const status: number | undefined =
          typeof err?.status === 'number'
            ? err.status
            : typeof err?.code === 'number' && err.code >= 400
              ? err.code
              : undefined;
        const upstream = String(err?.message ?? err ?? 'unknown error').slice(0, 400);
        const { hint } = classifyToolExecutionError({
          status,
          authType: adapter.connector.authType,
          message: upstream,
        });
        this.logger.warn(
          `Could not list the tools of "${slug}" at install (${upstream}); installed the catalog's list`,
        );
        mcpProbe = {
          ok: false,
          toolName: 'tools/list',
          durationMs: Date.now() - started,
          status: status ?? null,
          message: `${upstream} ${hint}`.trim(),
        };
      }
    }

    const toolRows = toolsToCreate.map((tool) => ({
      connectorId: connector.id,
      name: tool.name,
      description: tool.description,
      isEnabled: tool.enabled !== false,
      // Seed the proxy preference from the adapter spec (default off).
      useProxy: tool.useProxy === true,
      parameters: tool.parameters as any,
      endpointMapping: tool.endpointMapping as any,
      responseMapping: tool.responseMapping as any,
      outputSchema: ((tool as any).outputSchema ?? null) as any,
      annotations: (tool.annotations ?? undefined) as any,
      // A catalog tool: catalog updates may change or retire it.
      origin: 'catalog',
    }));

    try {
      // One insert for the whole adapter instead of one per tool
      // (ANYTHINGMCP-CLOUD-BACKEND-5: 40-odd inserts for Telegram Bot). A
      // name the connector already has is skipped, as before.
      toolsCreated = (
        await this.prisma.mcpTool.createMany({ data: toolRows, skipDuplicates: true })
      ).count;
    } catch (err: any) {
      // A row the batch cannot take would otherwise lose every tool: insert
      // one by one so only that tool is left out, as the import always did.
      this.logger.warn(`Batch insert of the "${slug}" tools failed (${err.message}); inserting one by one`);
      for (const data of toolRows) {
        try {
          await this.prisma.mcpTool.create({ data });
          toolsCreated++;
        } catch (e: any) {
          if (e.code !== 'P2002') {
            this.logger.warn(`Failed to create tool ${data.name}: ${e.message}`);
          }
        }
      }
    }

    await this.mcpServer.reloadConnectorTools(connector.id);

    this.logger.log(
      `Imported adapter "${slug}" as connector ${connector.id} with ${toolsCreated} tools`,
    );

    const probe = addressPending
      ? null
      : adapter.connector.type === 'MCP'
        ? mcpProbe
        : await this.runImportProbe(
            adapter,
            connector.id,
            resolvedAuthConfig as Record<string, unknown> | null,
          );

    return { connectorId: connector.id, toolsCreated, probe };
  }

  /**
   * Call one read-only tool of the connector just created, with the
   * credentials just entered, and report the outcome to the install form.
   *
   * Never blocks or undoes the import: a slow or unreachable upstream is
   * reported, not treated as a failed install (the connector may need an
   * allow-listed IP, or the user may fix a value in the editor). The result is
   * whatever the agent would have got, run through the same engine and the
   * same response mapping, so "green" here means the first real call will
   * work and "red" carries the upstream's own words.
   */
  private async runImportProbe(
    adapter: AdapterDefinition,
    connectorId: string,
    resolvedAuthConfig?: Record<string, unknown> | null,
  ): Promise<ImportProbeResult | null> {
    // An OAuth2 connector authorised in the browser (authorizationUrl, no
    // refresh token of its own) holds no token until the user completes that
    // step on the connector page. Probing it now can only return a 401 that
    // the form would present as a wrong credential.
    //
    // Judged on the config as installed, not the catalog template: Etsy and
    // Pinterest take either a pasted refresh token or the browser flow, so
    // the template always says `{{ETSY_REFRESH_TOKEN}}` and only the resolved
    // value says whether one was given. One that was is probed, as before.
    const auth = (resolvedAuthConfig ?? adapter.connector.authConfig) as
      | Record<string, unknown>
      | undefined;
    if (
      adapter.connector.authType === 'OAUTH2' &&
      auth?.authorizationUrl &&
      !hasUsableValue(auth.refreshToken)
    ) {
      return null;
    }
    // Same for a Shopee shop, authorized with "Authorize shop" after install.
    if (shopeeNeedsAuthorization(adapter.connector.authType, auth)) return null;
    // And for a TikTok shop, authorized from the connector page too.
    if (tiktokShopNeedsAuthorization(adapter.connector.authType, auth)) return null;
    // And for a seller at an IOP gateway (Lazada, Miravia, AliExpress seller).
    if (iopNeedsAuthorization(adapter.connector.authType, auth)) return null;
    // And for a SHEIN shop, authorized through SHEIN's store authorization.
    if (sheinNeedsAuthorization(adapter.connector.authType, auth)) return null;
    const call = pickProbe(adapter);
    if (!call) return null;
    const started = Date.now();
    let envVars: Record<string, string> = {};
    let baseUrl: string | undefined;
    try {
      const connector = await this.prisma.connector.findUnique({
        where: { id: connectorId },
        include: { tools: { where: { name: call.toolName } } },
      });
      envVars = (connector?.envVars as Record<string, string> | null) ?? {};
      // An Instagram connector installed to sign in with Facebook or
      // Instagram right after: no token yet, nothing to probe.
      if (metaLoginNeedsAuthorization(adapter.slug, envVars)) return null;
      baseUrl = connector ? interpolateString(connector.baseUrl, envVars) : undefined;
      const tool = connector?.tools[0];
      if (!connector || !tool) return null;
      const raw = await this.connectors.executeConnectorCall(
        connector,
        tool.endpointMapping as any,
        call.params,
        call.toolName,
        tool.parameters,
        { useProxy: tool.useProxy === true },
      );
      const shaped = applyResponseTransform(raw, tool.responseMapping as any).value;
      return {
        ok: true,
        toolName: call.toolName,
        durationMs: Date.now() - started,
        sample: truncateSample(shaped),
      };
    } catch (err: any) {
      const status: number | undefined =
        typeof err?.status === 'number'
          ? err.status
          : typeof err?.response?.status === 'number'
            ? err.response.status
            : undefined;
      const upstream = String(err?.message ?? err ?? 'unknown error').slice(0, 400);
      if (probePassesOnStatus(adapter, status)) {
        return {
          ok: true,
          toolName: call.toolName,
          durationMs: Date.now() - started,
          sample: `HTTP ${status}: ${upstream}`.slice(0, 400),
        };
      }
      const { hint } = classifyToolExecutionError({
        status,
        authType: adapter.connector.authType,
        message: upstream,
      });
      const message = hint ? `${hint} (${upstream.replace(/[.\s]+$/, '')})` : upstream;
      const odoo = await odooCheckAdvice({
        adapterSlug: adapter.slug,
        status,
        message,
        upstream,
        baseUrl,
        enteredDatabase: envVars.ODOO_DB,
      });
      // WooCommerce: the refused key told apart, or what the site says about
      // itself (no WooCommerce, Plain permalinks, a firewall), asked now.
      const woo = await wooCommerceCheckAdvice({
        adapterSlug: adapter.slug,
        status,
        text: `${upstream}\n${rawResponseText(err)}`,
        siteUrl: wooCommerceSiteOf(envVars, baseUrl),
        ctx: this.egressContext(),
      }).catch(() => undefined);
      return {
        ok: false,
        toolName: call.toolName,
        durationMs: Date.now() - started,
        status: status ?? null,
        // The hint is what the user acts on; the provider's own words follow.
        message: odoo ? odoo.message : woo ? `${woo} (${upstream.replace(/[.\s]+$/, '')})` : message,
      };
    }
  }

  /** Replace {{VAR}} placeholders in a string with credential values */
  /**
   * An unresolved placeholder in `baseUrl` produces a connector that cannot
   * ever work. `resolveString` deliberately keeps the placeholder when a key
   * is absent — right for `authConfig`, where an operator may fill a secret in
   * later, but fatal here: every request then goes to a URL like
   * `{{SPAPI_ENDPOINT}}/sellers/v1/...` and dies in the SSRF guard with a
   * message that names neither the adapter nor the missing variable.
   *
   * Eleven live connectors were in exactly this state when the check was
   * added — bitrix24, substack, amazon-seller, magento, wordpress,
   * woocommerce, xentral, ghost, agilecrm, sap-concur and telegram-bot —
   * and bitrix24 had already spent 97 tool calls on it. None of them could
   * have succeeded once. Failing the import is the kinder outcome: the user
   * is still on the form with the value in front of them.
   */
  private assertBaseUrlFullyResolved(
    slug: string,
    template: string,
    resolved: string,
    addressMayWait = false,
  ): void {
    const names = [
      ...new Set([...resolved.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1])),
    ];

    // A whole URL pasted into a variable that wanted one fragment. Insightly
    // asks for a pod name to go in `https://api.{{INSIGHTLY_POD}}.insightly.com`;
    // someone gave it `https://api.na1.insightly.com/v3.1`, which resolved to a
    // host of `api.https` and failed every call with "cannot resolve
    // 'api.https'". The URL is syntactically fine, so validateBaseUrl lets it
    // through — only the template tells you the value was meant to be a part,
    // not a whole.
    if (names.length === 0) {
      const placeholders = [
        ...new Set([...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1])),
      ];
      if (placeholders.length > 0 && resolved.split('://').length > 2) {
        throw new BadRequestException(
          `The value given for ${placeholders.join(' or ')} looks like a full ` +
            `URL. "${slug}" builds the address as ` +
            `${template.replace(/^https?:\/\//, '')}, so it needs just that ` +
            `part — not another https:// inside it.`,
        );
      }
      return;
    }
    // A chat or one-click install never has these values: a secret (Telegram's
    // bot token) is never taken from the chat, and the post-approve picker
    // sends none. The connector is created waiting for them, its setup state
    // names them, and the setup link asks for them; saving them rebuilds the
    // address from the catalog template.
    if (addressMayWait) return;
    const plural = names.length > 1;
    // The hint shows the adapter's own template, never `resolved`. They differ
    // precisely in the parts the user supplied, and those can be secrets —
    // telegram-bot templates the bot token straight into the path, so echoing
    // the resolved URL would put it in an error message and a server log.
    throw new BadRequestException(
      `${names.join(' and ')} ${plural ? 'are' : 'is'} required to install ` +
        `"${slug}" — ${plural ? 'they form' : 'it forms'} part of the API ` +
        `address (${template.replace(/^https?:\/\//, '')}), so the connector ` +
        `cannot be created without ${plural ? 'them' : 'it'}.`,
    );
  }

  private resolveString(
    str: string,
    credentials?: Record<string, string>,
  ): string {
    if (!credentials) return str;
    // An explicitly-supplied empty value must resolve to empty, not fall back
    // to the literal placeholder — some APIs require a credential header to be
    // present but blank (e.g. Destatis GENESIS wants `password: ""` when
    // identifying via API token). A `||` fallback here would send the string
    // "{{DESTATIS_PASSWORD}}" as the password. Only an *absent* key keeps its
    // placeholder, so the operator can still fill it in later.
    return str.replace(/\{\{(\w+)\}\}/g, (_, key) =>
      key in credentials ? credentials[key] : `{{${key}}}`,
    );
  }

  /** Deep-replace {{VAR}} placeholders in an object/value */
  private resolveTemplate(
    obj: unknown,
    credentials?: Record<string, string>,
  ): unknown {
    if (!credentials) return obj;
    if (typeof obj === 'string') return this.resolveString(obj, credentials);
    if (Array.isArray(obj)) return obj.map((v) => this.resolveTemplate(v, credentials));
    if (obj && typeof obj === 'object') {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        result[k] = this.resolveTemplate(v, credentials);
      }
      return result;
    }
    return obj;
  }
}

export interface PopularConnectorItem {
  slug: string;
  name: string;
  icon: string;
  category: string;
  setupKind: SetupKind;
  /** Labels of the values the setup asks for, e.g. ["Keystring", "Shared secret"]. */
  needs: string[];
  installed: boolean;
}

export interface StarterPackItem {
  slug: string;
  name: string;
  pitch: string;
  icon: string;
  category: string;
  toolCount: number;
  preselected: boolean;
  installed: boolean;
}

export type VerifyResult =
  | {
      ok: true;
      toolName: string;
      durationMs: number;
      sample: string;
      /**
       * Values the check changed to get through (an Odoo database name the
       * address names itself): the page fills them in and saves them.
       */
      corrected?: Record<string, string>;
      /** What was changed, in a sentence for the page. */
      note?: string;
    }
  | {
      ok: false;
      kind: string;
      message: string;
      /** As on success: values to fill in although the check still failed (an Odoo database name, then a refused key). */
      corrected?: Record<string, string>;
      missing?: string[];
      /** Values refused field by field (a placeholder, a pattern miss, a key pasted twice). */
      fields?: Record<string, string>;
      toolName?: string;
      status?: number | null;
      /** Another adapter to offer instead, from the adapter's verifyHints. */
      suggest?: string;
      suggestName?: string;
      /**
       * The same suggestion, ready to act on: the setup of `slug`, started
       * with `prefill` (the values entered here that it takes under the same
       * name; never a secret or a credential, as they go into a link).
       */
      switchTo?: { slug: string; name: string; prefill: Record<string, string> };
      /**
       * The provider refused the app keys of an adapter whose approval is
       * watched (an Etsy app still Pending, or a wrong shared secret): the
       * setup page keeps the keys and the owner is emailed on approval.
       */
      appPending?: boolean;
    }
  | { ok: null; skipped: 'authorization' | 'no_probe' };

/** A single check: a failure may carry the one Odoo database to try instead (never sent to the page). */
type CheckResult = VerifyResult & { odooDatabase?: string };

function withoutRetryHint(result: CheckResult): VerifyResult {
  if (!('odooDatabase' in result)) return result;
  const { odooDatabase: _unused, ...rest } = result;
  return rest as VerifyResult;
}

export type ExerciseResult =
  | { tool: string; outcome: 'ok'; durationMs: number; shape: string }
  | { tool: string; outcome: 'error'; durationMs: number; status: number | null; message: string }
  | { tool: string; outcome: 'skipped'; reason: string };

export interface ImportAdapterOptions {
  /**
   * Create the connector even when a variable that forms part of the API
   * address (Telegram's bot token, a Shopify store name) is not given yet.
   * For installs that cannot carry it: the chat never takes a secret, and the
   * post-approve picker sends no values. The setup link asks for it. Without
   * this option such an install is refused, as before.
   */
  addressMayWait?: boolean;
}

export type ImportProbeResult =
  | { ok: true; toolName: string; durationMs: number; sample: string }
  | {
      ok: false;
      toolName: string;
      durationMs: number;
      status: number | null;
      message: string;
    };

/**
 * The HTTP status of a failed call: axios puts it on `response.status`, the
 * MCP SDK on `data.status` (an SdkHttpError whose message is only the body,
 * e.g. `{"error":"invalid_token"}`), and an error explained on top of either
 * keeps the original as its `cause`.
 */
export function errorStatus(err: unknown, depth = 0): number | undefined {
  const e = err as
    | { status?: unknown; response?: { status?: unknown }; data?: { status?: unknown }; cause?: unknown }
    | null
    | undefined;
  if (!e || typeof e !== 'object') return undefined;
  for (const value of [e.status, e.response?.status, e.data?.status]) {
    if (typeof value === 'number' && value >= 100 && value <= 599) return value;
  }
  return depth < 3 && e.cause !== undefined && e.cause !== err ? errorStatus(e.cause, depth + 1) : undefined;
}

/** Set, and not a `{{VAR}}` placeholder left over from the template. */
function hasUsableValue(value: unknown): boolean {
  // [^{}] rather than [^}]: linear on a run of '{' (#788).
  return typeof value === 'string' && value.trim() !== '' && !/\{\{[^{}]+\}\}/.test(value);
}

/**
 * What came back, without the data: `array(25) of {id,title,…}`,
 * `object {data,meta}`, `string(120)`. Keys only, never values.
 */
function describeShape(value: unknown): string {
  const keys = (v: unknown) => {
    const k = v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v as object) : [];
    return `{${k.slice(0, 12).join(',')}${k.length > 12 ? ',…' : ''}}`;
  };
  if (Array.isArray(value)) return `array(${value.length})${value.length ? ` of ${keys(value[0])}` : ''}`;
  if (value && typeof value === 'object') return `object ${keys(value)}`;
  if (typeof value === 'string') return `string(${value.length})`;
  return typeof value;
}

/** A short, printable slice of the probe's response for the install form. */
/**
 * The setup check's error with the start of the provider's answer appended,
 * when the message does not carry it already. A bare "Request failed with
 * status code 500" told one ShipStation user on 10 Oct 2026 nothing; the body
 * holds the provider's own reason and the request id its support asks for.
 */
/** The raw response body of a failed call, as text (empty when there is none). */
function rawResponseText(err: any): string {
  const data = err?.response?.data;
  if (data === undefined || data === null) return '';
  try {
    return (typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 4000);
  } catch {
    return '';
  }
}

/**
 * `text` without its trailing dots and whitespace: what `/[.\s]+$/` removes,
 * in one pass from the end. The regex retries every run of spaces in the
 * middle of a long message, which is quadratic in its length.
 */
export function trimTrailingDotsAndSpace(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch !== '.' && !/\s/.test(ch)) break;
    end--;
  }
  return text.slice(0, end);
}

function withResponseExcerpt(message: string, err: any, max = 200): string {
  const data = err?.response?.data;
  if (data === undefined || data === null || message.includes('body=')) return message;
  let body: string;
  try {
    body = typeof data === 'string' ? data : JSON.stringify(data);
  } catch {
    return message;
  }
  // A web page instead of API data: its readable words, never its markup.
  if (looksLikeHtml(body)) return `${trimTrailingDotsAndSpace(message)}: ${describeHtmlAnswer(body, max)}`;
  body = body.replace(/\s+/g, ' ').trim();
  if (!body || body === '{}' || body === '""' || message.includes(body)) return message;
  return `${trimTrailingDotsAndSpace(message)}: ${body.length > max ? `${body.slice(0, max)}…` : body}`;
}

function truncateSample(value: unknown, max = 600): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
