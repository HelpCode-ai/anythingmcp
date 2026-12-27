import { CatalogReconciler } from './catalog-reconciler.service';
import { getAdapter } from '../adapters/catalog';

/**
 * The boot catalog sync writes the new tool definitions to the database. The
 * tool registry of the running process is loaded once at boot, so a synced
 * connector must also be reloaded there, or it keeps serving its old
 * definitions (for example an old timeout) until the next restart.
 */
describe('CatalogReconciler', () => {
  const adapter = getAdapter('odoo')!;

  function setup(diffs: Record<string, unknown>) {
    const connectors = Object.keys(diffs).map((id) => ({
      id,
      name: id,
      config: { adapterSlug: 'odoo', adapterVersion: 'old' },
    }));
    const prisma = {
      connector: {
        findMany: jest.fn().mockResolvedValue(connectors),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const resync = {
      resolveSlug: jest.fn().mockReturnValue('odoo'),
      computeDiff: jest.fn((id: string) => Promise.resolve(diffs[id])),
      resync: jest.fn().mockResolvedValue({ applied: true }),
    };
    const config = { get: jest.fn().mockReturnValue(undefined) };
    const order: string[] = [];
    resync.resync.mockImplementation((id: string) => {
      order.push(`resync ${id}`);
      return Promise.resolve({ applied: true });
    });
    const mcpServer = {
      reloadConnectorTools: jest.fn((id: string) => {
        order.push(`reload ${id}`);
        return Promise.resolve();
      }),
    };
    const reconciler = new CatalogReconciler(
      prisma as never,
      resync as never,
      config as never,
      mcpServer as never,
    );
    return { reconciler, resync, mcpServer, order };
  }

  const safeDiff = {
    isUpToDate: false,
    isSafeClass: true,
    updated: [{ kind: 'safe' }],
    instructionsRefreshable: false,
  };

  it('reloads each auto-synced connector into the registry after its sync', async () => {
    expect(adapter.version).not.toBe('old');
    const { reconciler, mcpServer, order } = setup({ c1: safeDiff, c2: safeDiff });

    const result = await reconciler.reconcile();

    expect(result.autoSynced).toBe(2);
    expect(order).toEqual(['resync c1', 'reload c1', 'resync c2', 'reload c2']);
    expect(mcpServer.reloadConnectorTools).toHaveBeenCalledWith('c1', {
      syncKg: false,
      notifySessions: false,
    });
  });

  it('does not reload a connector that needed no sync', async () => {
    const { reconciler, resync, mcpServer } = setup({
      upToDate: { isUpToDate: true },
      structuralOnly: {
        isUpToDate: false,
        isSafeClass: false,
        updated: [{ kind: 'structural' }],
        instructionsRefreshable: false,
      },
    });

    const result = await reconciler.reconcile();

    expect(result.autoSynced).toBe(0);
    expect(result.structuralPending).toBe(1);
    expect(resync.resync).not.toHaveBeenCalled();
    expect(mcpServer.reloadConnectorTools).not.toHaveBeenCalled();
  });

  it('looks again at a connector on the current version stamped under older sync rules', async () => {
    const { CATALOG_SYNC_RULES } = jest.requireActual('./catalog-resync.service');
    const { reconciler, resync } = setup({ old: { isUpToDate: true }, current: { isUpToDate: true } });
    const findMany = (reconciler as any).prisma.connector.findMany as jest.Mock;
    findMany.mockResolvedValue([
      { id: 'old', name: 'old', config: { adapterSlug: 'odoo', adapterVersion: adapter.version } },
      {
        id: 'current',
        name: 'current',
        config: { adapterSlug: 'odoo', adapterVersion: adapter.version, catalogSyncRules: CATALOG_SYNC_RULES },
      },
    ]);
    await reconciler.reconcile();
    expect(resync.computeDiff).toHaveBeenCalledWith('old');
    expect(resync.computeDiff).not.toHaveBeenCalledWith('current');
    const update = (reconciler as any).prisma.connector.update as jest.Mock;
    expect(update).toHaveBeenCalledWith({
      where: { id: 'old' },
      data: { config: expect.objectContaining({ adapterVersion: adapter.version, catalogSyncRules: CATALOG_SYNC_RULES }) },
    });
  });
});
