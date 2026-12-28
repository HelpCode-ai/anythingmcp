import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { getAdapter, AdapterDefinition } from '../adapters/catalog';
import {
  hashContent,
  hashInstructions,
} from '../adapters/catalog-fingerprint';
import { urlForLog } from '../common/log-safe-url.util';
import { maskUrlPassword } from './database-url-credentials.util';

/**
 * Re-sync of catalog-installed connectors with the current catalog.
 *
 * Tool definitions (description/parameters/endpointMapping) are copied into
 * `mcp_tools` at install, so later catalog fixes do not reach existing
 * connectors. This service computes the connector ↔ catalog diff and applies
 * it, matching by tool NAME (the stable identity for catalog adapters, and
 * unique per connector) and preserving operator customisations
 * (responseMapping, role access, manual enable/disable, useProxy).
 *
 * Change classes:
 *   - safe       — only description/parameters changed, or the catalog only
 *                  added optional query parameters (see additiveQueryParams).
 *                  Non-breaking: a call that does not pass the new argument
 *                  sends exactly the same request as before. Eligible for
 *                  automatic (boot-time) application.
 *   - structural — any other endpointMapping change, or a tool was
 *                  added/removed. Requires an explicit user/operator action.
 */

export type ToolChangeKind = 'safe' | 'structural';

/**
 * Where the connector's current baseUrl came from, which decides whether the
 * catalog's value is an improvement or an unwanted overwrite.
 *
 *   catalog-moved — the connector still holds exactly what the catalog gave it
 *                   at install, and the catalog has since changed. Our fix.
 *   user-edited   — the operator changed it. Deliberate, and the reason we do
 *                   not overwrite: of the five live connectors whose baseUrl
 *                   differs from the catalog, datadog points at the us3 region
 *                   and DATEV at the sandbox. Both work; both would break.
 *   unknown       — installed before the baseline was recorded, so the two are
 *                   indistinguishable. Shown, never applied without a say-so.
 */
export type BaseUrlProvenance = 'catalog-moved' | 'user-edited' | 'unknown';

export interface BaseUrlChange {
  /** What the connector calls today. */
  from: string;
  /** What the catalog says it should call. */
  to: string;
  provenance: BaseUrlProvenance;
}

export interface CatalogDiff {
  connectorId: string;
  slug: string;
  catalogVersion: string;
  connectorVersion: string | null;
  /**
   * `addedQueryParams` is set on a safe change whose endpointMapping only
   * gains optional query parameters (additiveQueryParams).
   */
  updated: Array<{ name: string; kind: ToolChangeKind; addedQueryParams?: string[] }>;
  added: string[];
  removed: string[];
  /**
   * The user's own tools on this connector (not from the catalog). Never
   * changed or retired by an update; listed so the UI can say they stay.
   */
  custom: string[];
  /** instructions changed upstream AND the user has not edited theirs. */
  instructionsRefreshable: boolean;
  /**
   * Set when the catalog's baseUrl differs from the connector's. Always a
   * proposal: `resync` applies it only when explicitly asked, whatever the
   * provenance says, because a base URL is the whole address of the API and
   * getting it wrong takes every tool down at once.
   */
  baseUrl: BaseUrlChange | null;
  isUpToDate: boolean;
  /** Has changes, and every change is safe (no structural). */
  isSafeClass: boolean;
}

type CatalogTool = AdapterDefinition['tools'][number] & {
  responseMapping?: unknown;
  useProxy?: boolean;
};

/**
 * Response mappings an earlier catalog shipped and the current one replaced,
 * by tool name. An installed tool that still holds exactly one of these was
 * never shaped by its operator, so the sync may put the current mapping in its
 * place. When a catalog mapping changes, add the previous one here: without it
 * the change reaches new installs only.
 */
const SUPERSEDED_CATALOG_MAPPINGS: Record<string, unknown[]> = {
  // v0.55.46 to v0.55.51: every variant stayed in, and pages reached 7.9 MB.
  printify_list_products: [
    { transform: { exclude: ['data[*].print_areas', 'data[*].images[*].variant_ids'] } },
  ],
};

const PLAIN_PARAM_REF = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * The names of the query parameters the catalog added to an installed tool,
 * when that is the ONLY difference in its endpointMapping and each addition
 * is harmless for every existing call. Otherwise null.
 *
 * Harmless means: the new key maps a plain `$arg` (never a constant or a
 * template), and `arg` is an optional property of the catalog's parameters
 * with no `default`. The REST engine drops a `$arg` query key when the
 * argument is absent (rest.engine.ts resolveValue), so a call that does not
 * pass it sends byte for byte the request it sent before; only a model that
 * reads the new parameter and passes it changes anything. Everything else in
 * the mapping (method, path, existing query keys and their values, body,
 * headers, timeouts) must be identical, so an operator's own edit of the
 * mapping keeps the tool structural and untouched.
 *
 * Example: WooCommerce list_orders gained `_fields` (#1619); without this,
 * the reconciler skipped the whole tool on 106 of 109 installed connectors.
 */
export function additiveQueryParams(
  catalog: { endpointMapping?: unknown; parameters?: unknown },
  installed: { endpointMapping?: unknown },
): string[] | null {
  const ce = asRecord(catalog.endpointMapping);
  const ie = asRecord(installed.endpointMapping);
  if (!ce || !ie) return null;
  const cq = asRecord(ce.queryParams ?? {});
  const iq = asRecord(ie.queryParams ?? {});
  if (!cq || !iq) return null;

  const { queryParams: _cq, ...cRest } = ce;
  const { queryParams: _iq, ...iRest } = ie;
  if (hashContent(cRest) !== hashContent(iRest)) return null;

  for (const [key, value] of Object.entries(iq)) {
    if (!Object.hasOwn(cq, key) || hashContent(cq[key]) !== hashContent(value)) {
      return null;
    }
  }
  const addedKeys = Object.keys(cq).filter((k) => !Object.hasOwn(iq, k));
  if (addedKeys.length === 0) return null;

  const params = asRecord(catalog.parameters) ?? {};
  const properties = asRecord(params.properties) ?? {};
  const required = Array.isArray(params.required) ? params.required : [];
  for (const key of addedKeys) {
    const value = cq[key];
    const ref = typeof value === 'string' ? PLAIN_PARAM_REF.exec(value) : null;
    if (!ref) return null;
    const arg = ref[1];
    const schema = asRecord(properties[arg]);
    if (!schema || required.includes(arg) || Object.hasOwn(schema, 'default')) {
      return null;
    }
  }
  return addedKeys;
}

/**
 * Whether the only difference in a tool's endpointMapping is a `timeoutMs`
 * the catalog added. The REST engine waits 30 s by default; a catalog that
 * lets a slow tool wait longer (Bright Data page fetches, Odoo method calls:
 * #1966) changes nothing in the request itself, only how long we wait for
 * the answer. An installed mapping that already has its own `timeoutMs`
 * (an operator's choice) stays structural and untouched.
 */
export function addedTimeoutOnly(
  catalog: { endpointMapping?: unknown },
  installed: { endpointMapping?: unknown },
): boolean {
  const ce = asRecord(catalog.endpointMapping);
  const ie = asRecord(installed.endpointMapping);
  if (!ce || !ie) return false;
  if (Object.hasOwn(ie, 'timeoutMs')) return false;
  const timeout = ce.timeoutMs;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout <= 0) {
    return false;
  }
  const { timeoutMs: _t, ...cRest } = ce;
  return hashContent(cRest) === hashContent(ie);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * A connector with many tools (WooCommerce, Etsy) updates every tool row in
 * one interactive transaction. At boot, while the reconciler syncs thousands
 * of connectors, that can pass Prisma's default 5 s and the connector is
 * skipped until the next boot ("expired transaction").
 */
export const RESYNC_TRANSACTION = { maxWait: 10_000, timeout: 30_000 } as const;

@Injectable()
export class CatalogResyncService {
  private readonly logger = new Logger(CatalogResyncService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Resolve the source adapter slug for a connector (explicit, else name match). */
  resolveSlug(connector: {
    name: string;
    config?: unknown;
  }): string | null {
    const cfg = connector.config as Record<string, unknown> | null | undefined;
    const explicit =
      cfg && typeof cfg.adapterSlug === 'string' ? cfg.adapterSlug : null;
    if (explicit && getAdapter(explicit)) return explicit;
    return null;
  }

  /**
   * Whether a connector's tool came from the catalog (and so may be retired
   * when the catalog drops it) or was written by the user (and is never
   * touched by an update). Rows from before the `origin` column are decided
   * here: a name the adapter has today, or a tool created with the install,
   * is the catalog's; anything added later under another name is the user's.
   */
  static isCatalogTool(
    tool: { name: string; origin?: string | null; createdAt?: Date | null },
    connectorCreatedAt: Date | null | undefined,
    catalogNames: Set<string>,
  ): boolean {
    if (tool.origin === 'catalog') return true;
    if (tool.origin === 'user') return false;
    if (catalogNames.has(tool.name)) return true;
    if (tool.createdAt && connectorCreatedAt) {
      return tool.createdAt.getTime() - connectorCreatedAt.getTime() <= 10 * 60 * 1000;
    }
    return false;
  }

  /**
   * Compute the diff between a connector and its catalog adapter.
   * Returns null when the connector is not catalog-managed (no resolvable slug).
   */
  async computeDiff(connectorId: string): Promise<CatalogDiff | null> {
    const connector = await this.prisma.connector.findUnique({
      where: { id: connectorId },
      include: { tools: true },
    });
    if (!connector) return null;

    const slug = this.resolveSlug(connector);
    if (!slug) return null;
    const adapter = getAdapter(slug);
    if (!adapter) return null;

    // An adapter for a vendor's own MCP server ships a snapshot of its tools;
    // the workspace's server is the authority on them (it may run another
    // version), so a catalog update never adds, rewrites or retires them.
    // Instructions and the base URL are still compared below.
    const serverOwnsTools = adapter.connector.type === 'MCP';
    const catalogTools = serverOwnsTools ? [] : (adapter.tools as CatalogTool[]);
    const catalogByName = new Map(catalogTools.map((t) => [t.name, t]));
    const existingByName = new Map(connector.tools.map((t) => [t.name, t]));
    // Only the REST engine is known to drop an absent `$arg` query key.
    const additiveAllowed = adapter.connector.type === 'REST';

    const updated: CatalogDiff['updated'] = [];
    const added: string[] = [];

    for (const ct of catalogTools) {
      const et = existingByName.get(ct.name);
      if (!et) {
        added.push(ct.name);
        continue;
      }
      const endpointChanged =
        hashContent(ct.endpointMapping ?? {}) !==
        hashContent(et.endpointMapping ?? {});
      const descParamsChanged =
        (ct.description ?? '') !== (et.description ?? '') ||
        hashContent(ct.parameters ?? {}) !== hashContent(et.parameters ?? {});
      if (endpointChanged) {
        const additive = additiveAllowed ? additiveQueryParams(ct, et) : null;
        const timeoutOnly = !additive && additiveAllowed && addedTimeoutOnly(ct, et);
        updated.push(
          additive
            ? { name: ct.name, kind: 'safe', addedQueryParams: additive }
            : timeoutOnly
              ? { name: ct.name, kind: 'safe' }
              : { name: ct.name, kind: 'structural' },
        );
      } else if (descParamsChanged || CatalogResyncService.catalogMappingMissing(ct, et)) {
        updated.push({ name: ct.name, kind: 'safe' });
      }
    }

    // Existing, non-deprecated CATALOG tools no longer present upstream. The
    // user's own tools are listed apart and never retired by an update.
    const catalogNames = new Set(catalogByName.keys());
    const removed: string[] = [];
    const custom: string[] = [];
    for (const et of serverOwnsTools ? [] : connector.tools) {
      if (catalogByName.has(et.name)) continue;
      if (!CatalogResyncService.isCatalogTool(et, connector.createdAt, catalogNames)) {
        if (!et.deprecatedAt) custom.push(et.name);
        continue;
      }
      if (et.deprecatedAt) continue;
      removed.push(et.name);
    }

    const cfg = (connector.config ?? {}) as Record<string, unknown>;
    const connectorVersion =
      typeof cfg.adapterVersion === 'string' ? cfg.adapterVersion : null;
    const baseline =
      typeof cfg.instructionsBaseline === 'string'
        ? cfg.instructionsBaseline
        : null;
    const instructionsChanged =
      hashInstructions(adapter.instructions) !==
      hashInstructions(connector.instructions);
    const userEditedInstructions =
      baseline !== null &&
      baseline !== hashInstructions(connector.instructions);
    const instructionsRefreshable = instructionsChanged && !userEditedInstructions;

    const baseUrl = diffBaseUrl(
      adapter.connector.baseUrl,
      connector.baseUrl,
      typeof cfg.baseUrlBaseline === 'string' ? cfg.baseUrlBaseline : null,
    );

    const isUpToDate =
      updated.length === 0 &&
      added.length === 0 &&
      removed.length === 0 &&
      !instructionsRefreshable &&
      baseUrl === null;
    // A baseUrl change is never safe-class. The boot-time reconciler applies
    // safe-class diffs on its own, and it must not be able to repoint a
    // customer's connector at a different host while nobody is looking.
    const isSafeClass =
      !isUpToDate &&
      added.length === 0 &&
      removed.length === 0 &&
      baseUrl === null &&
      updated.every((u) => u.kind === 'safe');

    return {
      connectorId,
      slug,
      catalogVersion: adapter.version,
      connectorVersion,
      updated,
      added,
      removed,
      custom,
      instructionsRefreshable,
      baseUrl,
      isUpToDate,
      isSafeClass,
    };
  }

  /**
   * Apply the catalog to a connector. `mode: 'safe'` applies only
   * description/parameters updates (and instructions-if-untouched), refusing if
   * the diff has any structural change. `mode: 'full'` applies everything,
   * including endpoint changes, new tools, and soft-deprecating removed tools.
   *
   * Always preserves an existing responseMapping, role access, manual
   * enable/disable and useProxy; a catalog mapping is only added where the
   * tool has none. Never touches auth/envVars/headers.
   *
   * `opts.applyBaseUrl` is the one way a base URL can change, and it is
   * deliberately not implied by `mode: 'full'`. Fixing a wrong hostname in the
   * catalog does not reach connectors already installed — NINA kept calling a
   * host with no DNS record for a day after the catalog was corrected — but
   * the same overwrite would have repointed a DATEV connector from the
   * sandbox it was deliberately set to. So the diff proposes and the caller
   * decides, per connector.
   */
  /**
   * The catalog ships a response mapping and the installed tool has none, or
   * still has one an earlier catalog gave it (SUPERSEDED_CATALOG_MAPPINGS). A
   * mapping the operator wrote or changed matches neither.
   */
  static catalogMappingMissing(
    ct: { name: string; responseMapping?: unknown },
    et: { responseMapping?: unknown },
  ): boolean {
    if (ct.responseMapping == null) return false;
    if (et.responseMapping == null) return true;
    const installed = hashContent(et.responseMapping);
    return (
      installed !== hashContent(ct.responseMapping) &&
      (SUPERSEDED_CATALOG_MAPPINGS[ct.name] ?? []).some((old) => hashContent(old) === installed)
    );
  }

  /** Something a safe-mode resync would actually change. */
  static hasSafeWork(diff: CatalogDiff): boolean {
    return diff.updated.some((u) => u.kind === 'safe') || diff.instructionsRefreshable;
  }

  async resync(
    connectorId: string,
    mode: 'safe' | 'full' = 'full',
    opts: { applyBaseUrl?: boolean } = {},
  ): Promise<{ applied: boolean; diff: CatalogDiff; snapshot: unknown }> {
    const diff = await this.computeDiff(connectorId);
    if (!diff) {
      throw new Error('Connector is not catalog-managed');
    }
    if (diff.isUpToDate) {
      return { applied: false, diff, snapshot: null };
    }
    // Safe mode applies the safe part of any diff (descriptions, parameters,
    // untouched instructions) and leaves the structural part (endpoints, new
    // or retired tools, base URL) for an explicit update. It used to refuse
    // the whole diff as soon as it held one structural change, so a catalog
    // fix to a description never arrived on a connector that was also
    // offered a new tool.
    if (mode === 'safe' && !CatalogResyncService.hasSafeWork(diff)) {
      return { applied: false, diff, snapshot: null };
    }

    const adapter = getAdapter(diff.slug) as AdapterDefinition;
    // As in computeDiff: the tools of a bridge to a vendor's MCP server are
    // the server's. An update for its instructions or base URL must not write
    // the snapshot's descriptions and remote names over them (a gateway's
    // namespaced name would go back to one it does not answer to) or retire
    // the tools the snapshot lacks.
    const serverOwnsTools = adapter.connector.type === 'MCP';
    const catalogTools = serverOwnsTools ? [] : (adapter.tools as CatalogTool[]);
    const catalogByName = new Map(catalogTools.map((t) => [t.name, t]));

    const result = await this.prisma.$transaction(async (tx) => {
      const connector = await tx.connector.findUnique({
        where: { id: connectorId },
        include: { tools: true },
      });
      if (!connector) throw new Error('Connector vanished mid-resync');

      // Pre-image snapshot for rollback / audit.
      const snapshot = {
        connectorId,
        slug: diff.slug,
        at: new Date().toISOString(),
        tools: connector.tools.map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          endpointMapping: t.endpointMapping,
          deprecatedAt: t.deprecatedAt,
          isEnabled: t.isEnabled,
        })),
        instructions: connector.instructions,
        // Part of the pre-image since resync can now move it.
        baseUrl: connector.baseUrl,
        config: connector.config,
      };

      const existingByName = new Map(connector.tools.map((t) => [t.name, t]));
      const additiveAllowed = adapter.connector.type === 'REST';
      let updatedCount = 0;
      let createdCount = 0;
      let deprecatedCount = 0;

      for (const ct of catalogTools) {
        const et = existingByName.get(ct.name);
        if (et) {
          const endpointChanged =
            hashContent(ct.endpointMapping ?? {}) !==
            hashContent(et.endpointMapping ?? {});
          // In safe mode the endpointMapping changes only when the catalog
          // merely added optional query parameters or a timeout (re-checked
          // here against the row read inside the transaction); any other
          // endpoint change waits for an explicit update.
          const additive =
            endpointChanged && additiveAllowed ? additiveQueryParams(ct, et) : null;
          const safeEndpoint =
            !!additive || (endpointChanged && additiveAllowed && addedTimeoutOnly(ct, et));
          if (mode === 'safe' && endpointChanged && !safeEndpoint) continue;
          // A response mapping the operator wrote is theirs and stays. One
          // the catalog ships is only applied where the tool has none, or
          // still has the catalog's previous one (catalogMappingMissing) — so an
          // adapter that gains a mapping (Deutsche Bahn's move to MOTIS cut its
          // boards from 12 KB to 2 KB this way) reaches installed connectors,
          // while a tool the operator has already shaped is left alone.
          // Safe mode too: a mapping only trims or reshapes the answer, it
          // never changes the request (the Printify page trim of v0.55.46
          // reached 2 of 515 installed tools while this waited for 'full').
          const takeCatalogMapping = CatalogResyncService.catalogMappingMissing(ct, et);
          await tx.mcpTool.update({
            where: { id: et.id },
            data: {
              description: ct.description,
              parameters: ct.parameters as any,
              endpointMapping:
                mode === 'safe' && !safeEndpoint
                  ? (et.endpointMapping as any)
                  : (ct.endpointMapping as any),
              ...(takeCatalogMapping
                ? { responseMapping: ct.responseMapping as any }
                : {}),
              // Un-deprecate a tool the catalog brought back; never flip a
              // user's manual disable.
              deprecatedAt: null,
              isEnabled: et.deprecatedAt ? true : et.isEnabled,
              // useProxy / roleAccess preserved.
            },
          });
          updatedCount++;
        } else if (mode === 'full') {
          await tx.mcpTool.create({
            data: {
              connectorId,
              name: ct.name,
              description: ct.description,
              parameters: ct.parameters as any,
              endpointMapping: ct.endpointMapping as any,
              responseMapping: (ct.responseMapping as any) ?? undefined,
              useProxy: ct.useProxy === true,
              // A tool the catalog ships switched off (a delete, say) arrives
              // switched off here too, as it does on a fresh install. Without
              // this an update turned on what an install would have left off.
              isEnabled: ct.enabled !== false,
              // Only on create: on an existing tool this column may hold the
              // operator's own override.
              annotations: (ct.annotations as any) ?? undefined,
              origin: 'catalog',
            },
          });
          createdCount++;
        }
      }

      // Soft-deprecate CATALOG tools no longer in the catalog (full mode
      // only). The user's own tools on this connector are never retired.
      if (mode === 'full' && !serverOwnsTools) {
        const now = new Date();
        const catalogNames = new Set(catalogByName.keys());
        for (const et of connector.tools) {
          if (et.deprecatedAt) continue;
          if (catalogByName.has(et.name)) continue;
          if (!CatalogResyncService.isCatalogTool(et, connector.createdAt, catalogNames)) continue;
          await tx.mcpTool.update({
            where: { id: et.id },
            data: { deprecatedAt: now, isEnabled: false },
          });
          deprecatedCount++;
        }
      }

      // Refresh instructions only if the user hasn't edited them.
      let newInstructions = connector.instructions;
      if (diff.instructionsRefreshable) {
        newInstructions = adapter.instructions ?? null;
      }

      // The base URL moves only when the caller asked for this specific
      // change, and only in full mode.
      const applyBaseUrl =
        mode === 'full' && opts.applyBaseUrl === true && diff.baseUrl !== null;

      // Bump the stored version only when the connector is now fully in sync
      // with the catalog (full mode, or safe mode on a pure safe-class diff).
      const fullySynced = mode === 'full' || diff.isSafeClass;
      const cfg = ((connector.config ?? {}) as Record<string, unknown>) || {};
      const newConfig = {
        ...cfg,
        ...(fullySynced ? { adapterVersion: adapter.version } : {}),
        instructionsBaseline: hashInstructions(newInstructions),
        // Re-baseline so the next diff reads this value as ours rather than
        // as an operator edit.
        ...(applyBaseUrl ? { baseUrlBaseline: diff.baseUrl!.to } : {}),
      };

      await tx.connector.update({
        where: { id: connectorId },
        data: {
          instructions: newInstructions,
          config: newConfig as any,
          ...(applyBaseUrl ? { baseUrl: diff.baseUrl!.to } : {}),
        },
      });

      return {
        snapshot,
        updatedCount,
        createdCount,
        deprecatedCount,
        baseUrlApplied: applyBaseUrl,
      };
    }, RESYNC_TRANSACTION);

    this.logger.log(
      `Re-synced connector ${connectorId} (${diff.slug}, mode=${mode}): ` +
        `${result.updatedCount} updated, ${result.createdCount} added, ` +
        `${result.deprecatedCount} deprecated` +
        (result.baseUrlApplied
          ? `, baseUrl → ${baseUrlForLog(diff.baseUrl!.to)} (was ${baseUrlForLog(diff.baseUrl!.from)})`
          : '') +
        ` → ${adapter.version}`,
    );

    return { applied: true, diff, snapshot: result.snapshot };
  }
}

/**
 * A base URL as a log line may carry it: scheme, host and path. The
 * connector's own URL can hold a password (a DATABASE connection string saved
 * before credentials moved to authConfig), so it is never logged as stored.
 * The mask comes first for the strings `new URL` cannot read, which
 * `urlForLog` would otherwise keep whole.
 */
function baseUrlForLog(url: string): string {
  return urlForLog(maskUrlPassword(url));
}

/**
 * The diff as an API response may carry it: a password in either base URL is
 * masked, as `toPublicConnector` masks the connector's own. `resync` keeps
 * working on the unmasked diff; this is for what leaves the server.
 */
export function toPublicCatalogDiff<T extends { baseUrl: BaseUrlChange | null }>(diff: T): T {
  if (!diff.baseUrl) return diff;
  return {
    ...diff,
    baseUrl: {
      ...diff.baseUrl,
      from: maskUrlPassword(diff.baseUrl.from),
      to: maskUrlPassword(diff.baseUrl.to),
    },
  };
}

/**
 * Compare the catalog's baseUrl with the connector's, and say which way to
 * read the difference.
 *
 * A templated catalog value (`https://{{TENANT}}.weclapp.com`) is never
 * comparable: the connector holds the resolved form, so every such adapter
 * would report a change on every diff. Those return null.
 */
export function diffBaseUrl(
  catalogBaseUrl: string,
  connectorBaseUrl: string,
  baseline: string | null,
): BaseUrlChange | null {
  if (catalogBaseUrl.includes('{{')) return null;
  const from = (connectorBaseUrl ?? '').trim();
  const to = (catalogBaseUrl ?? '').trim();
  if (!to || normaliseUrl(from) === normaliseUrl(to)) return null;

  const provenance: BaseUrlProvenance =
    baseline === null
      ? 'unknown'
      : normaliseUrl(baseline) === normaliseUrl(from)
        ? 'catalog-moved'
        : 'user-edited';

  return { from, to, provenance };
}

/** A trailing slash is not a difference worth telling anyone about. */
function normaliseUrl(value: string): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}
