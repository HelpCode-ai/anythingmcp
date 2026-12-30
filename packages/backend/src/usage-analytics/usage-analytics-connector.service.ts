import { ConflictException, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { McpServerService } from '../mcp-server/mcp-server.service';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import {
  USAGE_ANALYTICS_CONNECTOR,
  USAGE_ANALYTICS_INSTRUCTIONS,
  USAGE_ANALYTICS_METHODS,
  USAGE_DEPARTMENTS,
  USAGE_DEPARTMENTS_BEFORE,
  buildUsageAnalyticsTools,
} from './usage-analytics-builtins';
import { lockUsageAnalytics, readUsageAnalyticsSettings, usageReportsDefault } from './usage-analytics-settings';

/** In the configuration of the connector: which tools it has been given. 2: with usage_by_group. */
const TOOLS_VERSION = 2;
const hasNewTools = (config: Prisma.JsonValue | null) => Number((config as { version?: unknown } | null)?.version ?? 1) >= TOOLS_VERSION;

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
export class UsageAnalyticsConnectorService implements OnApplicationBootstrap {
  private readonly logger = new Logger(UsageAnalyticsConnectorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mcpServer: McpServerService,
    private readonly mcpServers: McpServersService,
  ) {}

  /**
   * The default can change between two starts (USAGE_REPORTS_DEFAULT). Hides the
   * connectors of workspaces whose reports are off by it, as an administrator's
   * "off" does. Also gives the connectors added by an earlier version the tool
   * that came later. Never keeps the server from starting: the engine refuses anyway.
   */
  async onApplicationBootstrap(): Promise<void> {
    const value = process.env.USAGE_REPORTS_DEFAULT?.trim();
    if (value && usageReportsDefault(value) === 'off' && value.toLowerCase() !== 'off') {
      this.logger.warn('USAGE_REPORTS_DEFAULT is neither "on" nor "off". Usage reports stay off until an administrator switches them on.');
    }
    await this.logged('Could not check the Usage Analytics connectors', async () => {
      // Every workspace on purpose; followSwitch works on one at a time.
      const active = await this.prisma.connector.findMany({
        where: { ...USAGE_ANALYTICS_CONNECTOR, isActive: true },
        select: { organizationId: true },
        distinct: ['organizationId'],
      });
      for (const { organizationId } of active) {
        await this.logged(`Could not check the Usage Analytics connector of workspace ${organizationId}`, () => this.followSwitch(organizationId, false));
      }
      const all = await this.prisma.connector.findMany({ where: USAGE_ANALYTICS_CONNECTOR, select: { id: true, organizationId: true, config: true } });
      for (const c of all.filter((x) => !hasNewTools(x.config))) {
        await this.logged(`Could not update the Usage Analytics connector of workspace ${c.organizationId}`, () => this.addNewTool(c.id, c.organizationId));
      }
    });
  }

  private async logged(failure: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      this.logger.error(`${failure}: ${(e as Error)?.message ?? e}`);
    }
  }

  /**
   * Adds usage_by_group once: an administrator who deletes it keeps it deleted.
   * No role lists the new tool, so at first only administrators can use it.
   */
  private async addNewTool(connectorId: string, organizationId: string): Promise<void> {
    const added = await this.prisma.$transaction(async (tx) => {
      await lockUsageAnalytics(tx, organizationId);
      const c = await tx.connector.findFirst({
        where: { id: connectorId, organizationId, ...USAGE_ANALYTICS_CONNECTOR },
        select: { config: true, instructions: true },
      });
      // Another server process was first, or the connector is gone.
      if (!c || hasNewTools(c.config)) return false;
      const { name, ...rest } = buildUsageAnalyticsTools().find((t) => t.name === 'usage_by_group')!;
      const taken = await tx.mcpTool.findFirst({ where: { name, connector: { organizationId, id: { not: connectorId } } }, select: { id: true } });
      if (taken) {
        this.logger.warn(`Workspace ${organizationId} has another tool named ${name}, so its Usage Analytics connector does not get it.`);
        return false;
      }
      const definition = { ...rest, parameters: rest.parameters as Prisma.InputJsonObject };
      await tx.mcpTool.upsert({
        where: { connectorId_name: { connectorId, name } },
        create: { ...definition, connectorId, name },
        update: definition,
      });
      await tx.connector.update({
        where: { id: connectorId },
        data: {
          config: { ...(c.config as Prisma.JsonObject | null), version: TOOLS_VERSION },
          instructions: c.instructions?.replace(USAGE_DEPARTMENTS_BEFORE, USAGE_DEPARTMENTS),
        },
      });
      return true;
    });
    if (added) await this.mcpServer.reloadConnectorTools(connectorId);
  }

  async find(organizationId: string): Promise<UsageAnalyticsConnectorView | null> {
    return (await this.read(this.prisma, organizationId))?.view ?? null;
  }

  /**
   * After the switch was stored: hides the tools while the feature is off, and
   * brings them back when `resume` says that it was off before; a connector an
   * administrator paused stays paused otherwise. The engine refuses the tools
   * in any case. Follows the switch as it is now, read under the lock of
   * `ensure`, so that a connector added at the same moment is either refused
   * there or found here.
   */
  async followSwitch(organizationId: string, resume: boolean): Promise<void> {
    const changed = await this.prisma.$transaction(async (tx) => {
      await lockUsageAnalytics(tx, organizationId);
      const { enabled } = await readUsageAnalyticsSettings(tx, organizationId);
      if (enabled && !resume) return [];
      const connectors = await tx.connector.findMany({
        where: { organizationId, ...USAGE_ANALYTICS_CONNECTOR, isActive: !enabled },
        select: { id: true },
      });
      await tx.connector.updateMany({ where: { organizationId, id: { in: connectors.map((c) => c.id) } }, data: { isActive: enabled } });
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
      await lockUsageAnalytics(tx, organizationId);
      if (!(await readUsageAnalyticsSettings(tx, organizationId)).enabled) {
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
        config: { usageAnalytics: true, version: TOOLS_VERSION },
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
