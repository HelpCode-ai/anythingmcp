import { ProcessBus, ProcessMessage, processBus } from '../common/process-bus';
import { McpServerService } from './mcp-server.service';
import { ToolRegistry } from './tool-registry';

/**
 * McpServerService with the on-demand registry: what it reads for a
 * workspace, and how a change reaches this process and the other ones.
 */
type Row = { id: string; organizationId: string; isActive: boolean; tools: { id: string; isEnabled: boolean }[] };

function setup(rows: Row[]) {
  const prisma = {
    connector: {
      findMany: jest.fn(async ({ where, include, take }: any) =>
        rows
          .filter((r) =>
            where.id.in ? where.id.in.includes(r.id) : r.organizationId === where.organizationId && r.id > where.id.gt,
          )
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .slice(0, take)
          .map((r) => ({
            ...r,
            name: r.id,
            type: 'REST',
            baseUrl: 'https://api.example.com',
            authType: 'NONE',
            authConfig: null,
            envVars: null,
            headers: null,
            config: null,
            // The relation filter of the query, applied as the database would.
            tools: r.tools
              .filter((t) => !include || (t.isEnabled && r.isActive))
              .map((t) => ({
                ...t,
                connectorId: r.id,
                name: `t_${t.id}`,
                description: '',
                parameters: {},
                endpointMapping: { method: 'GET', path: '/' },
              })),
          })),
      ),
      findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null),
    },
  };
  const registry = new ToolRegistry();
  const svc = Object.create(McpServerService.prototype) as any;
  Object.assign(svc, {
    prisma,
    toolRegistry: registry,
    moduleRef: { get: () => ({ registerTool: jest.fn() }) },
    kgStatic: { syncConnector: jest.fn(async () => undefined) },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    sessionManager: { hasSessions: () => false },
    notifySessionsOfConnector: jest.fn(async () => undefined),
  });
  return { svc, registry, prisma, rows };
}

describe('McpServerService, tools on demand', () => {
  const saved = { ...process.env };
  let sent: ProcessMessage[];
  let current: ReturnType<typeof setup>;
  const other = new ProcessBus();

  const start = async (rows: Row[]) => {
    current = setup(rows);
    await current.svc.onModuleInit();
    return current;
  };
  /** A message from another process, handled to the end. */
  const hear = async (message: ProcessMessage) => {
    other.connect({ publish: async (_c, raw) => processBus.receive(raw) });
    other.publish(message);
    await new Promise((r) => setTimeout(r, 5));
  };
  const names = () => current.registry.getToolsForOrganization('a').map((t) => t.id);

  beforeEach(() => {
    process.env.DEPLOYMENT_MODE = 'cloud';
    delete process.env.MCP_TOOL_REGISTRY;
    delete process.env.MCP_SHARED_ENDPOINT_TOOLS;
    sent = [];
    processBus.connect({ publish: async (_c, raw) => sent.push(JSON.parse(raw).message) });
  });
  afterEach(() => {
    current.svc.onModuleDestroy();
    current.registry.onModuleDestroy();
    processBus.connect(null);
    process.env = { ...saved };
  });

  const connector = (id: string, tools: string[], over: Partial<Row> = {}): Row => ({
    id,
    organizationId: 'a',
    isActive: true,
    tools: tools.map((t) => ({ id: t, isEnabled: true })),
    ...over,
  });

  it('reads nothing at start, then one workspace: its enabled tools on active connectors', async () => {
    const { registry, prisma } = await start([
      { ...connector('c1', ['1']), tools: [{ id: '1', isEnabled: true }, { id: 'off', isEnabled: false }] },
      connector('paused', ['2'], { isActive: false }),
      connector('foreign', ['3'], { organizationId: 'b' }),
    ]);
    expect(prisma.connector.findMany).not.toHaveBeenCalled();
    await registry.ensureOrganization('a');
    expect(registry.getAllTools().map((t) => t.id)).toEqual(['1']);
    expect(registry.organizationOf('paused')).toBe('a');
  });

  it('reads a workspace with many connectors in pages, and all of it', async () => {
    const { registry, prisma } = await start(
      Array.from({ length: 50 }, (_, i) => connector(`c${String(i).padStart(2, '0')}`, [`${i}`])),
    );
    await registry.ensureOrganization('a');
    expect(names()).toHaveLength(50);
    expect(prisma.connector.findMany.mock.calls.map(([q]: any) => q.take)).toEqual([25, 25, 25]);
  });

  it('a change here is applied before the reload resolves, and announced to the others', async () => {
    const { svc, registry, rows } = await start([connector('c1', ['1'])]);
    await registry.ensureOrganization('a');
    rows[0].tools.push({ id: '2', isEnabled: true });
    await svc.reloadConnectorTools('c1');
    expect(names()).toEqual(['1', '2']);
    expect(sent).toEqual([{ type: 'connector', connectorId: 'c1', organizationId: 'a' }]);
    expect(svc.kgStatic.syncConnector).toHaveBeenCalledTimes(1);
  });

  it('a change made elsewhere is applied, without a message back or a second graph sync', async () => {
    const { svc, registry, rows } = await start([connector('c1', ['1'])]);
    await registry.ensureOrganization('a');
    rows[0].isActive = false;
    await hear({ type: 'connector', connectorId: 'c1', organizationId: 'a' });
    expect(names()).toEqual([]);
    expect(sent).toEqual([]);
    expect(svc.kgStatic.syncConnector).not.toHaveBeenCalled();
  });

  it('a change elsewhere in a workspace nobody uses here costs no query', async () => {
    const { prisma } = await start([connector('c1', ['1'])]);
    await hear({ type: 'connector', connectorId: 'c1', organizationId: 'a' });
    expect(prisma.connector.findUnique).not.toHaveBeenCalled();
    expect(prisma.connector.findMany).not.toHaveBeenCalled();
  });

  it('a connector deleted here or elsewhere loses its tools', async () => {
    const { svc, registry, rows } = await start([connector('c1', ['1']), connector('c2', ['2']), connector('c3', ['3'])]);
    await registry.ensureOrganization('a');
    rows.splice(0, 1);
    await svc.reloadConnectorTools('c1');
    expect(names()).toEqual(['2', '3']);
    expect(sent).toEqual([{ type: 'connector', connectorId: 'c1', organizationId: 'a' }]);
    rows.splice(0, 1);
    await hear({ type: 'connector', connectorId: 'c2', organizationId: 'a' });
    expect(names()).toEqual(['3']);
  });

  it('the catch-up after a release makes every process read again on the next use', async () => {
    const { svc, registry, rows } = await start([connector('c1', ['1'])]);
    await registry.ensureOrganization('a');
    rows[0].tools = [{ id: '9', isEnabled: true }];
    expect(await svc.catchUpRegistry()).toMatchObject({ reloaded: 1 });
    expect(sent).toEqual([{ type: 'all' }]);
    await registry.ensureOrganization('a');
    expect(names()).toEqual(['9']);
    rows[0].tools = [{ id: '10', isEnabled: true }];
    await hear({ type: 'all' });
    await registry.ensureOrganization('a');
    expect(names()).toEqual(['10']);
  });
});
