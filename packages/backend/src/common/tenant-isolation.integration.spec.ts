import { randomUUID } from 'node:crypto';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { AuditController } from '../audit/audit.controller';
import { AuditService } from '../audit/audit.service';
import { SecurityEventService } from '../audit/security-event.service';
import { CatalogResyncService } from '../connectors/catalog-resync.service';
import { ConnectorsController } from '../connectors/connectors.controller';
import { ConnectorsService } from '../connectors/connectors.service';
import { ToolsController } from '../connectors/tools.controller';
import { UserCredentialsService } from '../connectors/user-credentials.service';
import { WebhookEventsService } from '../connectors/webhook-events.service';
import { EditionService } from '../ee/licensing/edition.service';
import { LicenseGuardService } from '../license/license-guard.service';
import { LicenseReleaseService } from '../license/license-release.service';
import { McpServersController } from '../mcp-servers/mcp-servers.controller';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { McpApiKeysController } from '../roles/mcp-api-keys.controller';
import { McpApiKeysService } from '../roles/mcp-api-keys.service';
import { RolesService } from '../roles/roles.service';
import { MemberVisibilityService } from '../settings/member-visibility.service';
import { OrgSettingsService } from '../settings/org-settings.service';
import { SiteSettingsService } from '../settings/site-settings.service';
import { UserLifecycleService } from '../users/user-lifecycle.service';
import { UsersController } from '../users/users.controller';
import { UsersService } from '../users/users.service';
import { DeploymentService } from './deployment.service';
import { PrismaService } from './prisma.service';

/**
 * Tenant isolation, end to end over HTTP: the real controllers and services
 * against the migrated schema, two workspaces, and the admin of workspace B
 * trying to read, change and delete what belongs to workspace A by its ids.
 *
 * Covered: connectors, tools (a code tool among them), MCP servers, API keys,
 * tool-call logs, and members. Every refusal is checked twice: the answer
 * (403 or 404, never data of A) and the row in the database (unchanged). A's
 * own admin reads the same ids successfully, so a refusal cannot come from a
 * broken fixture.
 *
 * Authentication is replaced by a header naming the fixture user (as in the
 * member-visibility integration specs); everything after the guard is real.
 *
 * Needs a migrated PostgreSQL in AUDIT_TEST_DATABASE_URL (as in CI). Every
 * row it creates belongs to fixture workspaces and users it deletes again.
 */
const url = process.env.AUDIT_TEST_DATABASE_URL;
const KEY = 'k'.repeat(48);

(url ? describe : describe.skip)('tenant isolation between workspaces (PostgreSQL)', () => {
  jest.setTimeout(30_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  let base: string;

  const ids: Record<string, string> = {};
  const users: Record<string, { sub: string; role: string; organizationId: string; email: string }> = {};

  const call = async (who: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'x-test-user': who, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed, text };
  };

  /** Refused as forbidden or unknown, with nothing of workspace A in the answer. */
  const expectRefused = (res: { status: number; text: string }) => {
    expect([403, 404]).toContain(res.status);
    for (const secret of [ids.connectorName, ids.serverName, 'api-a.example.invalid', ids.keySuffix]) {
      expect(res.text).not.toContain(secret);
    }
  };

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? KEY;
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    await prisma.$connect();
    const tag = randomUUID();
    ids.connectorName = `isolation-connector-${tag}`;
    ids.serverName = `isolation-server-${tag}`;
    ids.keySuffix = tag.replace(/-/g, '').slice(0, 8);

    ids.orgA = (await prisma.organization.create({ data: { name: 'tenant isolation A' } })).id;
    ids.orgB = (await prisma.organization.create({ data: { name: 'tenant isolation B' } })).id;
    const mkUser = async (key: string, org: string, role: 'ADMIN' | 'EDITOR') => {
      const email = `iso-${key.toLowerCase()}-${tag}@example.invalid`;
      const id = (await prisma.user.create({ data: { email, name: key, organizationId: org, role } })).id;
      await prisma.organizationMember.create({ data: { userId: id, organizationId: org, role } });
      ids[key] = id;
      users[key] = { sub: id, role, organizationId: org, email };
    };
    await mkUser('ADMIN_A', ids.orgA, 'ADMIN');
    await mkUser('MEMBER_A', ids.orgA, 'EDITOR');
    await mkUser('ADMIN_B', ids.orgB, 'ADMIN');

    const mkConnector = async (name: string, owner: string, org: string, host: string) =>
      (
        await prisma.connector.create({
          data: { userId: owner, organizationId: org, name, type: 'REST', baseUrl: `https://${host}` },
        })
      ).id;
    ids.connectorA = await mkConnector(ids.connectorName, ids.ADMIN_A, ids.orgA, 'api-a.example.invalid');
    ids.connectorB = await mkConnector('isolation connector B', ids.ADMIN_B, ids.orgB, 'api-b.example.invalid');
    const mkTool = async (connectorId: string, name: string, endpointMapping: object) =>
      (
        await prisma.mcpTool.create({
          data: { connectorId, name, description: 'fixture', parameters: {}, endpointMapping },
        })
      ).id;
    ids.toolA = await mkTool(ids.connectorA, `iso_a_tool_${ids.keySuffix}`, { method: 'GET', path: '/x' });
    ids.codeToolA = await mkTool(ids.connectorA, `iso_a_code_${ids.keySuffix}`, { method: 'CODE', code: 'return 1;' });
    ids.toolB = await mkTool(ids.connectorB, `iso_b_tool_${ids.keySuffix}`, { method: 'GET', path: '/y' });

    ids.serverA = (
      await prisma.mcpServerConfig.create({
        data: { userId: ids.ADMIN_A, organizationId: ids.orgA, name: ids.serverName, slug: `iso-a-${ids.keySuffix}` },
      })
    ).id;
    await prisma.mcpServerConnector.create({ data: { mcpServerId: ids.serverA, connectorId: ids.connectorA } });
    ids.serverB = (
      await prisma.mcpServerConfig.create({
        data: { userId: ids.ADMIN_B, organizationId: ids.orgB, name: 'isolation server B', slug: `iso-b-${ids.keySuffix}` },
      })
    ).id;

    ids.keyA = (
      await prisma.mcpApiKey.create({
        data: {
          userId: ids.ADMIN_A,
          organizationId: ids.orgA,
          key: `mcp_isolation_${tag}`,
          keySuffix: ids.keySuffix,
          name: 'isolation key A',
        },
      })
    ).id;

    ids.invocationA = (
      await prisma.toolInvocation.create({
        data: {
          toolId: ids.toolA,
          userId: ids.ADMIN_A,
          status: 'SUCCESS',
          organizationId: ids.orgA,
          connectorId: ids.connectorA,
          mcpServerId: ids.serverA,
          durationMs: 10,
          input: { q: 'isolation fixture' },
        },
      })
    ).id;

    const prismaService = prisma as unknown as PrismaService;
    const configService = { get: (k: string) => (k === 'ENCRYPTION_KEY' ? KEY : undefined) };
    const securityEvents = { log: async () => undefined };
    const licenseRelease = { releaseIfOrphaned: async () => undefined };
    const roles = new RolesService(prismaService);
    const visibility = new MemberVisibilityService(new OrgSettingsService(prismaService, {} as SiteSettingsService), roles);
    const connectorsService = new ConnectorsService(
      prismaService,
      configService as unknown as ConfigService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const servers = new McpServersService(prismaService, {} as any, { notifyToolsChanged: async () => undefined } as any);
    const organizations = new OrganizationsService(prismaService, securityEvents as any, licenseRelease as any);
    const edition = { hasEnterprise: async () => true, assertEnterprise: async () => undefined, assertSeatAvailable: async () => undefined };
    const lifecycle = new UserLifecycleService(prismaService, organizations, securityEvents as any, edition as any);
    const usersService = new UsersService(prismaService, organizations, lifecycle, securityEvents as any, licenseRelease as any);

    const moduleRef = await Test.createTestingModule({
      controllers: [
        ConnectorsController,
        ToolsController,
        McpServersController,
        McpApiKeysController,
        AuditController,
        UsersController,
      ],
      providers: [
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: configService },
        { provide: DeploymentService, useValue: { isCloud: () => false, isSelfHosted: () => true, mode: 'self-hosted' } },
        { provide: ConnectorsService, useValue: connectorsService },
        { provide: McpServersService, useValue: servers },
        { provide: McpApiKeysService, useValue: new McpApiKeysService(prismaService) },
        { provide: OrganizationsService, useValue: organizations },
        { provide: UserLifecycleService, useValue: lifecycle },
        { provide: UsersService, useValue: usersService },
        { provide: RolesService, useValue: roles },
        { provide: MemberVisibilityService, useValue: visibility },
        { provide: SecurityEventService, useValue: securityEvents },
        { provide: LicenseReleaseService, useValue: licenseRelease },
        { provide: EditionService, useValue: edition },
        { provide: LicenseGuardService, useValue: { checkCanCreateMcpServer: async () => undefined } },
        { provide: UserCredentialsService, useValue: { status: async () => ({ connected: false }), remove: async () => false } },
        { provide: WebhookEventsService, useValue: { recentEvents: async () => [] } },
        { provide: CatalogResyncService, useValue: { computeDiff: async () => null } },
      ],
    })
      .useMocker(() => ({}))
      .overrideGuard(JwtOrManagementKeyGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest();
          req.user = users[req.headers['x-test-user']];
          return !!req.user;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) {
      await prisma.organization.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB].filter(Boolean) } } });
      await prisma.user.deleteMany({
        where: { id: { in: ['ADMIN_A', 'MEMBER_A', 'ADMIN_B'].map((k) => ids[k]).filter(Boolean) } },
      });
      await prisma.$disconnect();
    }
  });

  describe('connectors', () => {
    it("workspace A's admin reads its connector (control)", async () => {
      const res = await call('ADMIN_A', 'GET', `/api/connectors/${ids.connectorA}`);
      expect(res.status).toBe(200);
      expect(res.body.name).toBe(ids.connectorName);
    });

    it("B's list holds none of A's connectors", async () => {
      const res = await call('ADMIN_B', 'GET', '/api/connectors');
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(ids.connectorA);
      expect(res.text).toContain(ids.connectorB);
    });

    it('B cannot read, change or delete A\'s connector', async () => {
      expectRefused(await call('ADMIN_B', 'GET', `/api/connectors/${ids.connectorA}`));
      expectRefused(await call('ADMIN_B', 'PUT', `/api/connectors/${ids.connectorA}`, { name: 'taken over' }));
      expectRefused(await call('ADMIN_B', 'DELETE', `/api/connectors/${ids.connectorA}`));
      const row = await prisma.connector.findUnique({ where: { id: ids.connectorA } });
      expect(row?.name).toBe(ids.connectorName);
      expect(row?.organizationId).toBe(ids.orgA);
    });
  });

  describe('tools, code tools included', () => {
    it("workspace A's admin lists its tools (control)", async () => {
      const res = await call('ADMIN_A', 'GET', `/api/connectors/${ids.connectorA}/tools`);
      expect(res.status).toBe(200);
      expect(res.text).toContain(ids.codeToolA);
    });

    it.each(['toolA', 'codeToolA'])('B cannot read, change or delete %s through A\'s connector', async (tool) => {
      expectRefused(await call('ADMIN_B', 'GET', `/api/connectors/${ids.connectorA}/tools`));
      expectRefused(
        await call('ADMIN_B', 'PUT', `/api/connectors/${ids.connectorA}/tools/${ids[tool]}`, { description: 'taken over' }),
      );
      expectRefused(await call('ADMIN_B', 'DELETE', `/api/connectors/${ids.connectorA}/tools/${ids[tool]}`));
      const row = await prisma.mcpTool.findUnique({ where: { id: ids[tool] } });
      expect(row?.description).toBe('fixture');
      expect(row?.connectorId).toBe(ids.connectorA);
    });

    it.each(['toolA', 'codeToolA'])('B cannot reach %s through its own connector either', async (tool) => {
      expectRefused(
        await call('ADMIN_B', 'PUT', `/api/connectors/${ids.connectorB}/tools/${ids[tool]}`, { description: 'taken over' }),
      );
      expectRefused(await call('ADMIN_B', 'DELETE', `/api/connectors/${ids.connectorB}/tools/${ids[tool]}`));
      const row = await prisma.mcpTool.findUnique({ where: { id: ids[tool] } });
      expect(row?.description).toBe('fixture');
      expect(row?.connectorId).toBe(ids.connectorA);
    });
  });

  describe('MCP servers', () => {
    it("workspace A's admin reads its server (control)", async () => {
      const res = await call('ADMIN_A', 'GET', `/api/mcp-servers/${ids.serverA}`);
      expect(res.status).toBe(200);
      expect(res.body.name).toBe(ids.serverName);
    });

    it("B's list holds none of A's servers", async () => {
      const res = await call('ADMIN_B', 'GET', '/api/mcp-servers');
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(ids.serverA);
    });

    it("B cannot read, change or delete A's server", async () => {
      expectRefused(await call('ADMIN_B', 'GET', `/api/mcp-servers/${ids.serverA}`));
      expectRefused(await call('ADMIN_B', 'PUT', `/api/mcp-servers/${ids.serverA}`, { name: 'taken over' }));
      expectRefused(await call('ADMIN_B', 'DELETE', `/api/mcp-servers/${ids.serverA}`));
      const row = await prisma.mcpServerConfig.findUnique({ where: { id: ids.serverA } });
      expect(row?.name).toBe(ids.serverName);
    });

    it("B cannot attach A's connector to its own server", async () => {
      await call('ADMIN_B', 'PUT', `/api/mcp-servers/${ids.serverB}/connectors`, { connectorIds: [ids.connectorA] });
      const links = await prisma.mcpServerConnector.findMany({ where: { mcpServerId: ids.serverB } });
      expect(links.map((l) => l.connectorId)).not.toContain(ids.connectorA);
    });
  });

  describe('API keys', () => {
    it("workspace A's admin lists its key (control)", async () => {
      const res = await call('ADMIN_A', 'GET', '/api/mcp-keys');
      expect(res.status).toBe(200);
      expect(res.text).toContain(ids.keyA);
    });

    it("B neither sees nor revokes nor deletes A's key", async () => {
      const list = await call('ADMIN_B', 'GET', '/api/mcp-keys');
      expect(list.status).toBe(200);
      expect(list.text).not.toContain(ids.keyA);
      await call('ADMIN_B', 'POST', `/api/mcp-keys/${ids.keyA}/revoke`);
      await call('ADMIN_B', 'DELETE', `/api/mcp-keys/${ids.keyA}`);
      const row = await prisma.mcpApiKey.findUnique({ where: { id: ids.keyA } });
      expect(row).not.toBeNull();
      expect(row?.isActive).toBe(true);
    });
  });

  describe('tool-call logs', () => {
    it("workspace A's admin sees its call (control)", async () => {
      const res = await call('ADMIN_A', 'GET', '/api/audit/invocations');
      expect(res.status).toBe(200);
      expect(res.text).toContain(ids.invocationA);
    });

    it("B sees none of A's calls, also when filtering by A's ids", async () => {
      for (const query of ['', `?connectorId=${ids.connectorA}`, `?mcpServerId=${ids.serverA}`, `?toolId=${ids.toolA}`]) {
        const res = await call('ADMIN_B', 'GET', `/api/audit/invocations${query}`);
        expect(res.status).toBeLessThan(500);
        expect(res.text).not.toContain(ids.invocationA);
        expect(res.text).not.toContain('isolation fixture');
      }
    });
  });

  describe('members', () => {
    it("workspace A's admin lists its members (control)", async () => {
      const res = await call('ADMIN_A', 'GET', '/api/users');
      expect(res.status).toBe(200);
      expect(res.text).toContain(ids.MEMBER_A);
    });

    it("B's member list holds nobody of A", async () => {
      const res = await call('ADMIN_B', 'GET', '/api/users');
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(ids.MEMBER_A);
      expect(res.text).not.toContain(ids.ADMIN_A);
    });

    it("B cannot change the role of, sign out, deactivate or remove A's member", async () => {
      expectRefused(await call('ADMIN_B', 'PUT', `/api/users/${ids.MEMBER_A}/role`, { role: 'VIEWER' }));
      expectRefused(await call('ADMIN_B', 'POST', `/api/users/${ids.MEMBER_A}/revoke-sessions`, {}));
      expectRefused(await call('ADMIN_B', 'POST', `/api/users/${ids.MEMBER_A}/deactivate`));
      expectRefused(await call('ADMIN_B', 'DELETE', `/api/users/${ids.MEMBER_A}`));
      const member = await prisma.organizationMember.findUnique({
        where: { userId_organizationId: { userId: ids.MEMBER_A, organizationId: ids.orgA } },
      });
      expect(member?.role).toBe('EDITOR');
      expect(member?.deactivatedAt).toBeNull();
      const user = await prisma.user.findUnique({ where: { id: ids.MEMBER_A } });
      expect(user?.sessionsValidFrom).toBeNull();
    });
  });
});
