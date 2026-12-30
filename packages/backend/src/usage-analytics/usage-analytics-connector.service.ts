import { ConflictException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { McpServerService } from '../mcp-server/mcp-server.service';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import {
  USAGE_ANALYTICS_BASE_URL,
  USAGE_ANALYTICS_CONNECTOR_TYPE,
  USAGE_ANALYTICS_INSTRUCTIONS,
  USAGE_ANALYTICS_METHODS,
  buildUsageAnalyticsTools,
} from './usage-analytics-builtins';

/** The Usage Analytics connector (#2249): one per workspace, added by an administrator. */
@Injectable()
export class UsageAnalyticsConnectorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mcpServer: McpServerService,
    private readonly mcpServers: McpServersService,
  ) {}

  /** `needsOwner`: its owner is no longer an administrator, so its tools refuse to run. */
  async find(organizationId: string) {
    const c = await this.prisma.connector.findFirst({
      where: { organizationId, type: USAGE_ANALYTICS_CONNECTOR_TYPE, baseUrl: USAGE_ANALYTICS_BASE_URL },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, isActive: true, userId: true },
    });
    if (!c) return null;
    const owner = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId: c.userId, organizationId } },
      select: { role: true, deactivatedAt: true },
    });
    return {
      id: c.id,
      name: c.name,
      isActive: c.isActive,
      needsOwner: owner?.role !== 'ADMIN' || owner.deactivatedAt !== null,
    };
  }

  /** Hides the tools while the feature is off, and brings them back. The engine refuses them in any case. */
  async setActive(organizationId: string, isActive: boolean): Promise<void> {
    const connector = await this.find(organizationId);
    if (!connector || connector.isActive === isActive) return;
    await this.prisma.connector.update({ where: { id: connector.id }, data: { isActive } });
    await this.mcpServer.reloadConnectorTools(connector.id);
  }

  /**
   * Creates the connector, or returns the existing one. When its owner is no
   * longer an administrator, the caller becomes the owner and the tools are
   * created again as they ship: the previous owner could edit them, also swap
   * two names, and a role lists a tool by its id. Roles therefore have to list
   * the new tools again.
   */
  async ensure(actor: { sub: string; organizationId: string }) {
    const { sub: userId, organizationId } = actor;
    const existing = await this.find(organizationId);
    if (existing && !existing.needsOwner) return existing;

    const taken = await this.prisma.mcpTool.findFirst({
      where: {
        name: { in: [...USAGE_ANALYTICS_METHODS] },
        connector: { organizationId },
        ...(existing ? { connectorId: { not: existing.id } } : {}),
      },
      select: { name: true },
    });
    if (taken) throw new ConflictException(`A tool named ${taken.name} already exists in this workspace.`);

    const connector = await this.prisma.$transaction(async (tx) => {
      const shipped = {
        userId,
        authType: 'NONE' as const,
        config: { usageAnalytics: true },
        instructions: USAGE_ANALYTICS_INSTRUCTIONS,
      };
      const row = existing
        ? await tx.connector.update({ where: { id: existing.id }, data: shipped })
        : await tx.connector.create({
            data: {
              ...shipped,
              organizationId,
              name: 'Usage Analytics',
              type: USAGE_ANALYTICS_CONNECTOR_TYPE,
              baseUrl: USAGE_ANALYTICS_BASE_URL,
              isActive: true,
            },
          });
      if (existing) await tx.mcpTool.deleteMany({ where: { connectorId: row.id } });
      await tx.mcpTool.createMany({
        data: buildUsageAnalyticsTools().map((t) => ({
          connectorId: row.id,
          name: t.name,
          description: t.description,
          parameters: t.parameters as object,
          endpointMapping: t.endpointMapping,
        })),
      });
      return row;
    });
    await this.mcpServer.reloadConnectorTools(connector.id);
    if (!existing) await this.mcpServers.attachToDefaultServer(userId, organizationId, connector.id);
    return { id: connector.id, name: connector.name, isActive: connector.isActive, needsOwner: false };
  }
}
