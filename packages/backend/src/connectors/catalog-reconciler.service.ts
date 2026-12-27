import { runsBackgroundJobs } from '../common/process-role';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../common/prisma.service';
import { getAdapter } from '../adapters/catalog';
import { CatalogResyncService } from './catalog-resync.service';
import { McpServerService } from '../mcp-server/mcp-server.service';

/**
 * On startup, auto-applies the **safe class** of catalog updates (description /
 * parameters, and endpoint changes that only add optional query parameters —
 * see additiveQueryParams; no other endpoint change, no tool added/removed) to
 * every catalog-installed connector. Structural updates are left for an explicit
 * user/operator action (surfaced as "update available").
 *
 * This is what makes adapter fixes like the weclapp filter/description bug
 * self-heal across the fleet without manual DB surgery. Gated by
 * CATALOG_AUTOSYNC (default on); a self-hoster can set it to "false".
 *
 * Each synced connector is reloaded into this process's tool registry right
 * away. The registry is loaded once at boot, and the release's registry
 * catch-up can run before this scan ends, so without the reload a synced
 * connector kept serving its old definitions (an old timeout, for example)
 * until the next restart.
 */
@Injectable()
export class CatalogReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(CatalogReconciler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly resync: CatalogResyncService,
    private readonly config: ConfigService,
    private readonly mcpServer: McpServerService,
  ) {}

  onApplicationBootstrap() {
    if (!runsBackgroundJobs()) return;
    if (this.config.get<string>('CATALOG_AUTOSYNC') === 'false') {
      this.logger.log('Catalog auto-sync disabled (CATALOG_AUTOSYNC=false).');
      return;
    }
    // Fire-and-forget so a slow scan never blocks boot.
    void this.reconcile().catch((err) =>
      this.logger.error(`Catalog auto-sync failed: ${err?.message ?? err}`),
    );
  }

  async reconcile(): Promise<{
    scanned: number;
    autoSynced: number;
    structuralPending: number;
  }> {
    const connectors = await this.prisma.connector.findMany({
      select: { id: true, name: true, config: true },
    });

    let scanned = 0;
    let autoSynced = 0;
    let structuralPending = 0;

    for (const connector of connectors) {
      const slug = this.resync.resolveSlug(connector);
      if (!slug) continue;
      const adapter = getAdapter(slug);
      if (!adapter) continue;
      scanned++;

      // Cheap pre-filter: skip connectors already on the current catalog
      // version (the common case) without loading their tools.
      const cfg = (connector.config ?? {}) as Record<string, unknown>;
      if (cfg.adapterVersion === adapter.version) continue;

      try {
        const diff = await this.resync.computeDiff(connector.id);
        if (!diff || diff.isUpToDate) {
          // Up to date by content but version unstamped (e.g. backfill or a
          // connector synced by hand) — stamp it so we skip it next boot.
          await this.stampVersion(connector.id, adapter.version);
          continue;
        }
        // Apply the safe part (descriptions, parameters, instructions)
        // whatever else the diff holds; the structural part (endpoints, new
        // or retired tools, base URL) waits for the user's "Apply update".
        if (CatalogResyncService.hasSafeWork(diff)) {
          await this.resync.resync(connector.id, 'safe');
          autoSynced++;
          // Serve the new definitions now, not after the next restart. The
          // knowledge graph and live sessions are left alone, as in the
          // registry catch-up: this runs for many connectors at boot.
          await this.mcpServer.reloadConnectorTools(connector.id, {
            syncKg: false,
            notifySessions: false,
          });
        }
        if (!diff.isSafeClass) structuralPending++;
      } catch (err: any) {
        this.logger.warn(
          `Catalog auto-sync skipped connector ${connector.id}: ${err?.message ?? err}`,
        );
      }
    }

    this.logger.log(
      `Catalog auto-sync: ${scanned} catalog connectors scanned, ` +
        `${autoSynced} auto-synced (safe), ${structuralPending} with structural ` +
        `updates pending review.`,
    );
    return { scanned, autoSynced, structuralPending };
  }

  /**
   * Stamp the current catalog version on a connector already in sync by content.
   * Only the key is merged in the database: the config read at the start of
   * the scan may be minutes old, and writing it back whole would undo an edit
   * made in the meantime.
   */
  private async stampVersion(connectorId: string, version: string) {
    await this.prisma.$executeRaw`
      UPDATE connectors
      SET config = (CASE WHEN jsonb_typeof(config) = 'object' THEN config ELSE '{}'::jsonb END)
        || ${JSON.stringify({ adapterVersion: version })}::jsonb
      WHERE id = ${connectorId}`;
  }

}
