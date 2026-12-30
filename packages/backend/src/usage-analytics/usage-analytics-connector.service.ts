import { ConflictException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { McpServerService } from '../mcp-server/mcp-server.service';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import {
  USAGE_ANALYTICS_CONNECTOR,
  USAGE_ANALYTICS_INSTRUCTIONS,
  USAGE_ANALYTICS_METHODS,
  buildUsageAnalyticsTools,
} from './usage-analytics-builtins';
import { USAGE_ANALYTICS_SETTINGS_KEY, parseUsageAnalyticsSettings } from './usage-analytics-settings';

export interface UsageAnalyticsConnectorView {
  id: string;
  name: string;
  isActive: boolean;
  /** Its owner is no longer an administrator, so its tools refuse to run. */
  needsOwner: boolean;
}

export interface EnsuredUsageAnalyticsConnector {
  connector: UsageAnalyticsConnectorView;
  /** What this call did; `null` when the connector was already there and in order. */
  change: 'added' | 'taken_over' | null;
  previousOwnerId: string | null;
}

/** The Usage Analytics connector (#2249): one per workspace, added by an administrator. */
@Injectable()
export class UsageAnalyticsConnectorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mcpServer: McpServerService,
    private readonly mcpServers: McpServersService,
  ) {}

  async find(organizationId: string): Promise<UsageAnalyticsConnectorView | null> {
    return (await this.read(this.prisma, organizationId))?.view ?? null;
  }

  /**
   * After the switch was changed: hides the tools while the feature is off, and
   * brings them back. The engine refuses them in any case. Reads the switch
   * under the lock of `ensure`, so that a connector added at the same moment is
   * either refused there or found here.
   */
  async followSwitch(organizationId: string): Promise<void> {
    const changed = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, organizationId);
      const isActive = await this.isEnabled(tx, organizationId);
      const connectors = await tx.connector.findMany({
        where: { organizationId, ...USAGE_ANALYTICS_CONNECTOR, isActive: !isActive },
        select: { id: true },
      });
      await tx.connector.updateMany({ where: { organizationId, id: { in: connectors.map((c) => c.id) } }, data: { isActive } });
      return connectors;
    });
    for (const { id } of changed) await this.mcpServer.reloadConnectorTools(id);
  }

  /**
   * Creates the connector, or returns the existing one; 409 while usage reports
   * are off. When its owner is no
   * longer an administrator, the caller becomes the owner and the connector is
   * set back to how it ships: the previous owner could edit the tools, also
   * swap two names, and could store variables or headers of their own. The
   * tool rows stay, because the call log hangs on them, but no role lists them
   * any more: a role lists a tool by its id, so an administrator has to choose
   * the tools again.
   */
  async ensure(actor: { sub: string; organizationId: string }): Promise<EnsuredUsageAnalyticsConnector> {
    const { sub: userId, organizationId } = actor;
    const result = await this.prisma.$transaction(async (tx) => {
      // Two administrators at the same moment: the second one waits here and then finds the connector.
      await this.lock(tx, organizationId);
      if (!(await this.isEnabled(tx, organizationId))) {
        throw new ConflictException('Usage reports are switched off in this workspace. Switch them on first.');
      }
      const existing = await this.read(tx, organizationId);
      if (existing && !existing.view.needsOwner) {
        return { connector: existing.view, change: null, previousOwnerId: null };
      }
      const taken = await tx.mcpTool.findFirst({
        where: {
          name: { in: [...USAGE_ANALYTICS_METHODS] },
          connector: { organizationId, NOT: USAGE_ANALYTICS_CONNECTOR },
        },
        select: { name: true },
      });
      if (taken) throw new ConflictException(`A tool named ${taken.name} already exists in this workspace.`);

      const shipped = {
        userId,
        authType: 'NONE' as const,
        config: { usageAnalytics: true },
        instructions: USAGE_ANALYTICS_INSTRUCTIONS,
      };
      const row = existing
        ? await tx.connector.update({
            where: { id: existing.view.id },
            data: {
              ...shipped,
              credentialScope: 'SHARED',
              envVars: Prisma.DbNull,
              headers: Prisma.DbNull,
              authConfig: null,
              specUrl: null,
              healthcheckPath: null,
              webhookEnabled: false,
              webhookProvider: null,
              webhookSecret: null,
            },
          })
        : await tx.connector.create({
            data: { ...shipped, ...USAGE_ANALYTICS_CONNECTOR, organizationId, name: 'Usage Analytics', isActive: true },
          });
      if (existing) {
        await tx.toolRoleAccess.deleteMany({ where: { tool: { connectorId: row.id } } });
        await tx.mcpTool.updateMany({
          where: { connectorId: row.id, name: { notIn: [...USAGE_ANALYTICS_METHODS] } },
          data: { isEnabled: false },
        });
      }
      for (const t of buildUsageAnalyticsTools()) {
        const definition = {
          description: t.description,
          parameters: t.parameters as Prisma.InputJsonObject,
          endpointMapping: t.endpointMapping,
        };
        await tx.mcpTool.upsert({
          where: { connectorId_name: { connectorId: row.id, name: t.name } },
          create: { ...definition, connectorId: row.id, name: t.name },
          update: {
            ...definition,
            isEnabled: true,
            useProxy: false,
            operationId: null,
            deprecatedAt: null,
            outputSchema: Prisma.DbNull,
            responseMapping: Prisma.DbNull,
            annotations: Prisma.DbNull,
          },
        });
      }
      return {
        connector: { id: row.id, name: row.name, isActive: row.isActive, needsOwner: false },
        change: existing ? ('taken_over' as const) : ('added' as const),
        previousOwnerId: existing?.ownerId ?? null,
      };
    });
    if (result.change) await this.mcpServer.reloadConnectorTools(result.connector.id);
    if (result.change === 'added') {
      await this.mcpServers.attachToDefaultServer(userId, organizationId, result.connector.id);
    }
    return result;
  }

  private async lock(tx: Prisma.TransactionClient, organizationId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`usage-analytics-connector:${organizationId}`}, 0))`;
  }

  /** The switch as this transaction sees it. */
  private async isEnabled(tx: Prisma.TransactionClient, organizationId: string): Promise<boolean> {
    const row = await tx.orgSettings.findUnique({
      where: { organizationId_key: { organizationId, key: USAGE_ANALYTICS_SETTINGS_KEY } },
      select: { value: true },
    });
    return parseUsageAnalyticsSettings(row?.value).enabled;
  }

  private async read(
    db: Prisma.TransactionClient,
    organizationId: string,
  ): Promise<{ view: UsageAnalyticsConnectorView; ownerId: string } | null> {
    const c = await db.connector.findFirst({
      where: { organizationId, ...USAGE_ANALYTICS_CONNECTOR },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, isActive: true, userId: true },
    });
    if (!c) return null;
    const owner = await db.organizationMember.findUnique({
      where: { userId_organizationId: { userId: c.userId, organizationId } },
      select: { role: true, deactivatedAt: true },
    });
    const needsOwner = owner?.role !== 'ADMIN' || owner.deactivatedAt !== null;
    return { view: { id: c.id, name: c.name, isActive: c.isActive, needsOwner }, ownerId: c.userId };
  }
}
