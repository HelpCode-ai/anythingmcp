import { RegisteredTool, ToolRegistry, ToolRegistryLoader } from './tool-registry';
import { toolRegistryMode } from './tool-registry-mode';

/**
 * On-demand mode: the registry holds the tools of the workspaces in use, not
 * of all of them. What must hold: a caller that awaited `ensure…` reads what
 * the database said at or after its request, a change is never lost, and
 * nothing in use disappears under a running call.
 */
const tool = (id: string, connectorId: string, organizationId: string): RegisteredTool => ({
  id,
  connectorId,
  organizationId,
  name: `t_${id}`,
  description: '',
  parameters: {},
  connectorType: 'REST',
  connectorConfig: { baseUrl: 'https://x', authType: 'NONE' },
  endpointMapping: { method: 'GET', path: '/' },
});

/** A database: organization → connector → tool ids; reads can be held back. */
function setup(db: Record<string, Record<string, string[]>>, options = {}) {
  const held: Array<() => void> = [];
  const state = { hold: false, fail: false };
  const loader = {
    readOrganization: jest.fn(async (org: string) => {
      const rows = structuredClone(db[org] ?? {});
      if (state.hold) await new Promise<void>((go) => held.push(go));
      if (state.fail) throw new Error('database is away');
      return {
        connectorIds: Object.keys(rows),
        tools: Object.entries(rows).flatMap(([c, ids]) => ids.map((id) => tool(id, c, org))),
      };
    }),
    organizationsOf: jest.fn(
      async (ids: string[]) =>
        new Map(
          Object.entries(db).flatMap(([org, connectors]) =>
            ids.filter((id) => id in connectors).map((id) => [id, org] as [string, string]),
          ),
        ),
    ),
  } satisfies ToolRegistryLoader;
  const registry = new ToolRegistry();
  registry.serveOnDemand(loader, options);
  const ids = (org: string) => registry.getToolsForOrganization(org).map((t) => t.id);
  const release = async () => {
    held.splice(0).forEach((go) => go());
    await new Promise((r) => setImmediate(r));
  };
  return { registry, loader, state, db, ids, release };
}

describe('ToolRegistry on demand', () => {
  let current: ReturnType<typeof setup>;
  const make = (...args: Parameters<typeof setup>) => (current = setup(...args));
  afterEach(() => current?.registry.onModuleDestroy());

  it('holds nothing until an organization is used, then only that one', async () => {
    const { registry, ids } = make({ a: { c1: ['1', '2'] }, b: { c2: ['3'] } });
    expect(registry.getToolCount()).toBe(0);
    await registry.ensureOrganization('a');
    expect(ids('a')).toEqual(['1', '2']);
    expect(ids('b')).toEqual([]);
  });

  it('reads once for many simultaneous first requests, and not again for later ones', async () => {
    const { registry, loader, state, ids, release } = make({ a: { c1: ['1'] } });
    state.hold = true;
    const waiting = Promise.all(Array.from({ length: 50 }, () => registry.ensureOrganization('a')));
    await release();
    await waiting;
    await registry.ensureOrganization('a');
    expect(loader.readOrganization).toHaveBeenCalledTimes(1);
    expect(ids('a')).toEqual(['1']);
  });

  it('finds the organization of a connector, and asks only while it is unknown', async () => {
    const { registry, loader } = make({ a: { c1: ['1'] }, b: { c2: ['2'] } });
    await registry.ensureConnectors(['c1', 'c2']);
    expect(registry.getToolsForConnectors(['c1', 'c2']).map((t) => t.id).sort()).toEqual(['1', '2']);
    await registry.ensureConnectors(['c1', 'c2']);
    expect(loader.organizationsOf).toHaveBeenCalledTimes(1);
  });

  it('reads again when an organization does not know its own connector (a missed change)', async () => {
    const { registry, db } = make({ a: { c1: ['1'] } });
    await registry.ensureOrganization('a');
    db.a.c9 = ['9'];
    await registry.ensureConnectors(['c9']);
    expect(registry.getToolsForConnectors(['c9']).map((t) => t.id)).toEqual(['9']);
  });

  it('does not ask forever about a connector without tools', async () => {
    const { registry, loader } = make({ a: { off: [] } });
    await registry.ensureConnectors(['off']);
    await registry.ensureConnectors(['off']);
    expect(loader.organizationsOf).toHaveBeenCalledTimes(1);
    expect(loader.readOrganization).toHaveBeenCalledTimes(1);
  });

  it('applies a change, a removed tool and a removed connector', async () => {
    const { registry, db, ids } = make({ a: { c1: ['1', '2'], c2: ['3'] } });
    await registry.ensureOrganization('a');
    db.a = { c1: ['2', '4'] };
    await registry.organizationChanged('a');
    expect(ids('a')).toEqual(['2', '4']);
    expect(registry.organizationOf('c2')).toBeUndefined();
  });

  it('reads again after a change that arrived during a read, once for all of them', async () => {
    const { registry, loader, state, db, ids, release } = make({ a: { c1: ['old'] } });
    state.hold = true;
    const first = registry.ensureOrganization('a');
    db.a.c1 = ['new']; // the read in progress has already seen 'old'
    const changes = [registry.organizationChanged('a'), registry.organizationChanged('a')];
    state.hold = false;
    await release();
    await Promise.all([first, ...changes]);
    expect(ids('a')).toEqual(['new']);
    expect(loader.readOrganization).toHaveBeenCalledTimes(2);
  });

  it('does not read an organization nobody uses because it changed', async () => {
    const { registry, loader } = make({ a: { c1: ['1'] } });
    await registry.organizationChanged('a');
    expect(loader.readOrganization).not.toHaveBeenCalled();
  });

  it('keeps the old tools readable until the new read is applied', async () => {
    const { registry, state, db, ids, release } = make({ a: { c1: ['old'] } });
    await registry.ensureOrganization('a');
    expect(registry.expireAll()).toBe(1);
    expect(ids('a')).toEqual(['old']); // a call that is already running
    db.a.c1 = ['new'];
    state.hold = true;
    const next = registry.ensureOrganization('a');
    expect(ids('a')).toEqual(['old']);
    await release();
    await next;
    expect(ids('a')).toEqual(['new']);
  });

  it('expireAll during a first read reads once more', async () => {
    const { registry, state, db, ids, release } = make({ a: { c1: ['old'] } });
    state.hold = true;
    const first = registry.ensureOrganization('a');
    db.a.c1 = ['new'];
    registry.expireAll();
    state.hold = false;
    await release();
    await first;
    await new Promise((r) => setImmediate(r));
    expect(ids('a')).toEqual(['new']);
  });

  it('a failed read fails the request and is tried again by the next one', async () => {
    const { registry, state, ids } = make({ a: { c1: ['1'] } });
    state.fail = true;
    await expect(registry.ensureOrganization('a')).rejects.toThrow('database is away');
    state.fail = false;
    await registry.ensureOrganization('a');
    expect(ids('a')).toEqual(['1']);
  });

  it('an old entry is read again in the background; a failure keeps what is here', async () => {
    const { registry, loader, state, ids } = make({ a: { c1: ['1'] } }, { maxAgeMs: -1 });
    await registry.ensureOrganization('a');
    state.fail = true;
    await registry.ensureOrganization('a');
    await new Promise((r) => setImmediate(r));
    expect(loader.readOrganization).toHaveBeenCalledTimes(2);
    expect(ids('a')).toEqual(['1']);
  });

  it('drops the idle, and above the limit the least recently used, but nothing in use', async () => {
    const { registry, ids } = make(
      { a: { c1: ['1', '2'] }, b: { c2: ['3', '4'] }, c: { c3: ['5'] } },
      { idleMs: 1000, keepMs: 100, maxTools: 3 },
    );
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(start);
      await registry.ensureOrganization('a');
      clock.mockReturnValue(start + 200);
      await registry.ensureOrganization('b');
      clock.mockReturnValue(start + 400);
      await registry.ensureOrganization('c');
      registry.evict(start + 250); // over the limit; a is the oldest
      expect([ids('a'), ids('b'), ids('c')]).toEqual([[], ['3', '4'], ['5']]);
      registry.evict(start + 1300); // b idle for 1100 ms, c for 900 ms
      expect([ids('b'), ids('c')]).toEqual([[], ['5']]);
      await registry.ensureOrganization('b');
      expect(ids('b')).toEqual(['3', '4']);
    } finally {
      clock.mockRestore();
    }
  });

  it('is not used by default: ensure returns at once and reads nothing', async () => {
    const registry = new ToolRegistry();
    await registry.ensureOrganization('a');
    await registry.ensureConnectors(['c1']);
    expect(registry.onDemand).toBe(false);
  });
});

describe('toolRegistryMode', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  it.each([
    [{}, 'eager'],
    [{ DEPLOYMENT_MODE: 'cloud' }, 'on-demand'],
    [{ DEPLOYMENT_MODE: 'cloud', MCP_TOOL_REGISTRY: 'eager' }, 'eager'],
    [{ MCP_TOOL_REGISTRY: 'on-demand', MCP_SHARED_ENDPOINT_TOOLS: 'fixed' }, 'on-demand'],
    // The library serves the direct surface from its own list of every tool.
    [{ MCP_TOOL_REGISTRY: 'on-demand' }, 'eager'],
    [{ DEPLOYMENT_MODE: 'cloud', MCP_SHARED_ENDPOINT_TOOLS: 'direct' }, 'eager'],
  ])('%j → %s', (env, mode) => {
    for (const k of ['DEPLOYMENT_MODE', 'MCP_TOOL_REGISTRY', 'MCP_SHARED_ENDPOINT_TOOLS']) delete process.env[k];
    Object.assign(process.env, env);
    expect(toolRegistryMode()).toBe(mode);
  });
});
