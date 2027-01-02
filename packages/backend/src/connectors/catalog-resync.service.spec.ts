import { Logger } from '@nestjs/common';
import {
  CatalogResyncService,
  diffBaseUrl,
  RESYNC_TRANSACTION,
  toPublicCatalogDiff,
} from './catalog-resync.service';
import { getAdapter } from '../adapters/catalog';
import {
  computeAdapterVersion,
  hashInstructions,
} from '../adapters/catalog-fingerprint';

const SLUG = 'weclapp';

function connectorFromCatalog(mutate?: (tools: any[]) => void) {
  const adapter = getAdapter(SLUG)!;
  const tools = adapter.tools.map((t: any, i: number) => ({
    id: `tool${i}`,
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    endpointMapping: t.endpointMapping,
    responseMapping: t.responseMapping ?? null,
    useProxy: t.useProxy === true,
    isEnabled: true,
    deprecatedAt: null,
  }));
  if (mutate) mutate(tools);
  return {
    id: 'c1',
    name: adapter.connector.name,
    instructions: adapter.instructions ?? null,
    config: {
      adapterSlug: SLUG,
      adapterVersion: adapter.version,
      instructionsBaseline: hashInstructions(adapter.instructions),
    },
    tools,
  };
}

function serviceFor(connector: any) {
  const prisma = {
    connector: { findUnique: jest.fn().mockResolvedValue(connector) },
  } as any;
  return new CatalogResyncService(prisma);
}

describe('catalog fingerprint', () => {
  it('adapter version is deterministic and 12 hex chars', () => {
    const a = getAdapter(SLUG)!;
    expect(a.version).toMatch(/^[0-9a-f]{12}$/);
    expect(computeAdapterVersion(a)).toBe(a.version);
  });

  it('version changes when a tool description changes', () => {
    const a = getAdapter(SLUG)!;
    const mutated = {
      ...a,
      tools: a.tools.map((t: any, i: number) =>
        i === 0 ? { ...t, description: t.description + ' (changed)' } : t,
      ),
    };
    expect(computeAdapterVersion(mutated as any)).not.toBe(a.version);
  });
});

describe('CatalogResyncService.computeDiff', () => {
  it('reports up-to-date when the connector matches the catalog', async () => {
    const svc = serviceFor(connectorFromCatalog());
    const diff = await svc.computeDiff('c1');
    expect(diff).not.toBeNull();
    expect(diff!.isUpToDate).toBe(true);
    expect(diff!.isSafeClass).toBe(false);
    expect(diff!.updated).toHaveLength(0);
  });

  it('classifies a description-only change as safe', async () => {
    const svc = serviceFor(
      connectorFromCatalog((tools) => {
        tools[0].description = 'stale description';
      }),
    );
    const diff = await svc.computeDiff('c1');
    expect(diff!.isUpToDate).toBe(false);
    expect(diff!.isSafeClass).toBe(true);
    expect(diff!.updated).toEqual([
      { name: tools0Name(), kind: 'safe' },
    ]);
  });

  it('classifies a parameters-only change as safe', async () => {
    const svc = serviceFor(
      connectorFromCatalog((tools) => {
        tools[0].parameters = { type: 'object', properties: {} };
      }),
    );
    const diff = await svc.computeDiff('c1');
    expect(diff!.isSafeClass).toBe(true);
    expect(diff!.updated[0].kind).toBe('safe');
  });

  it('classifies an endpoint change as structural', async () => {
    const svc = serviceFor(
      connectorFromCatalog((tools) => {
        tools[0].endpointMapping = { method: 'GET', path: '/changed' };
      }),
    );
    const diff = await svc.computeDiff('c1');
    expect(diff!.isSafeClass).toBe(false);
    expect(diff!.updated[0].kind).toBe('structural');
  });

  it('treats a missing catalog tool as a structural addition', async () => {
    const svc = serviceFor(
      connectorFromCatalog((tools) => {
        tools.shift(); // connector is missing the first catalog tool
      }),
    );
    const diff = await svc.computeDiff('c1');
    expect(diff!.added.length).toBe(1);
    expect(diff!.isSafeClass).toBe(false);
  });

  it('treats an extra connector tool as a structural removal', async () => {
    const svc = serviceFor(
      connectorFromCatalog((tools) => {
        tools.push({
          id: 'extra',
          name: 'weclapp_unknown_tool',
          description: 'x',
          parameters: {},
          endpointMapping: { method: 'GET', path: '/x' },
          responseMapping: null,
          useProxy: false,
          isEnabled: true,
          deprecatedAt: null,
          origin: 'catalog',
        });
      }),
    );
    const diff = await svc.computeDiff('c1');
    expect(diff!.removed).toContain('weclapp_unknown_tool');
    expect(diff!.isSafeClass).toBe(false);
  });

  it('returns null for a connector with no resolvable catalog slug', async () => {
    const c = connectorFromCatalog();
    c.config = {} as any;
    c.name = 'Totally Custom Connector';
    const svc = serviceFor(c);
    expect(await svc.computeDiff('c1')).toBeNull();
  });
});

function tools0Name(): string {
  return getAdapter(SLUG)!.tools[0].name;
}


/**
 * Base URL drift.
 *
 * Correcting a hostname in the catalog does not reach connectors already
 * installed — NINA kept calling nina.api.proxy.bund.dev, which has no DNS
 * record, for a day after the catalog was fixed. The obvious repair, copying
 * the catalog value over, would also have repointed the two connectors whose
 * operators had deliberately chosen a different host: datadog at the us3
 * region, DATEV at the sandbox. Hence a proposal rather than an overwrite.
 */
describe('diffBaseUrl', () => {
  const CAT = 'https://warnung.bund.de/api31';

  it('reports nothing when they agree', () => {
    expect(diffBaseUrl(CAT, CAT, CAT)).toBeNull();
  });

  it('ignores a trailing slash', () => {
    expect(diffBaseUrl(CAT, `${CAT}/`, CAT)).toBeNull();
  });

  it('never compares a templated catalog URL', () => {
    // The connector holds the resolved form, so every templated adapter would
    // otherwise report a change on every single diff.
    expect(
      diffBaseUrl(
        'https://{{TENANT}}.weclapp.com/webapp/api/v1',
        'https://acme.weclapp.com/webapp/api/v1',
        null,
      ),
    ).toBeNull();
  });

  it('calls it catalog-moved when the connector still holds what it was given', () => {
    const old = 'https://nina.api.proxy.bund.dev/api31';
    expect(diffBaseUrl(CAT, old, old)).toEqual({
      from: old,
      to: CAT,
      provenance: 'catalog-moved',
    });
  });

  it('calls it user-edited when the operator moved it themselves', () => {
    // datadog: installed against api.datadoghq.com, pointed at us3 on purpose.
    const change = diffBaseUrl(
      'https://api.datadoghq.com',
      'https://api.us3.datadoghq.com',
      'https://api.datadoghq.com',
    );
    expect(change?.provenance).toBe('user-edited');
  });

  it('calls it unknown when no baseline was recorded', () => {
    // Everything installed before baseUrlBaseline existed. Indistinguishable,
    // so it is shown and left to a human.
    const change = diffBaseUrl(CAT, 'https://old.example.com', null);
    expect(change?.provenance).toBe('unknown');
  });
});

describe('CatalogResyncService.computeDiff — baseUrl', () => {
  const NINA = 'nina-warnung';

  function ninaConnector(baseUrl: string, baseline?: string | null) {
    const adapter = getAdapter(NINA)!;
    return {
      id: 'c-nina',
      name: adapter.connector.name,
      baseUrl,
      instructions: adapter.instructions ?? null,
      config: {
        adapterSlug: NINA,
        adapterVersion: adapter.version,
        instructionsBaseline: hashInstructions(adapter.instructions),
        ...(baseline === undefined ? {} : { baseUrlBaseline: baseline }),
      },
      tools: adapter.tools.map((t: any, i: number) => ({
        id: `t${i}`,
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        endpointMapping: t.endpointMapping,
        responseMapping: t.responseMapping ?? null,
        useProxy: t.useProxy === true,
        isEnabled: true,
        deprecatedAt: null,
      })),
    };
  }

  it('is up to date when the base URL matches', async () => {
    const adapter = getAdapter(NINA)!;
    const svc = serviceFor(ninaConnector(adapter.connector.baseUrl));
    const diff = await svc.computeDiff('c-nina');
    expect(diff!.baseUrl).toBeNull();
    expect(diff!.isUpToDate).toBe(true);
  });

  it('reports a drifted base URL and is no longer up to date', async () => {
    const stale = 'https://nina.api.proxy.bund.dev/api31';
    const svc = serviceFor(ninaConnector(stale, stale));
    const diff = await svc.computeDiff('c-nina');
    expect(diff!.baseUrl).toEqual({
      from: stale,
      to: getAdapter(NINA)!.connector.baseUrl,
      provenance: 'catalog-moved',
    });
    expect(diff!.isUpToDate).toBe(false);
  });

  it('keeps a base-URL change out of the safe class', async () => {
    // The boot-time reconciler applies safe-class diffs unattended. It must
    // never be able to repoint a customer's connector at a different host.
    const stale = 'https://nina.api.proxy.bund.dev/api31';
    const svc = serviceFor(ninaConnector(stale, stale));
    const diff = await svc.computeDiff('c-nina');
    expect(diff!.isSafeClass).toBe(false);
  });
});

describe('CatalogResyncService.resync — baseUrl is never applied unasked', () => {
  const NINA = 'nina-warnung';
  const STALE = 'https://nina.api.proxy.bund.dev/api31';

  function setup(baseUrl = STALE) {
    const adapter = getAdapter(NINA)!;
    const connector = {
      id: 'c-nina',
      name: adapter.connector.name,
      baseUrl,
      instructions: adapter.instructions ?? null,
      config: {
        adapterSlug: NINA,
        adapterVersion: adapter.version,
        instructionsBaseline: hashInstructions(adapter.instructions),
        baseUrlBaseline: STALE,
      },
      tools: adapter.tools.map((t: any, i: number) => ({
        id: `t${i}`,
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        endpointMapping: t.endpointMapping,
        responseMapping: t.responseMapping ?? null,
        useProxy: t.useProxy === true,
        isEnabled: true,
        deprecatedAt: null,
      })),
    };
    const connectorUpdate = jest.fn().mockResolvedValue({});
    const tx = {
      connector: {
        findUnique: jest.fn().mockResolvedValue(connector),
        update: connectorUpdate,
      },
      mcpTool: {
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const prisma = {
      connector: { findUnique: jest.fn().mockResolvedValue(connector) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    } as any;
    return { service: new CatalogResyncService(prisma), connectorUpdate, adapter };
  }

  it('leaves the base URL alone by default, even in full mode', async () => {
    const { service, connectorUpdate } = setup();
    const { applied } = await service.resync('c-nina', 'full');
    expect(applied).toBe(true);
    expect((service as any).prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), RESYNC_TRANSACTION);
    expect(RESYNC_TRANSACTION.timeout).toBeGreaterThan(5_000);
    expect(connectorUpdate).toHaveBeenCalledTimes(1);
    expect(connectorUpdate.mock.calls[0][0].data.baseUrl).toBeUndefined();
  });

  it('moves it when the caller explicitly asks, and re-baselines', async () => {
    const { service, connectorUpdate, adapter } = setup();
    await service.resync('c-nina', 'full', { applyBaseUrl: true });
    const data = connectorUpdate.mock.calls[0][0].data;
    expect(data.baseUrl).toBe(adapter.connector.baseUrl);
    // Without re-baselining, the next diff would read our own fix as an
    // operator edit and stop offering anything ever again.
    expect(data.config.baseUrlBaseline).toBe(adapter.connector.baseUrl);
  });

  it('refuses in safe mode even when asked', async () => {
    // Safe mode is what the unattended boot-time reconciler uses.
    const { service, connectorUpdate } = setup();
    await service.resync('c-nina', 'safe', { applyBaseUrl: true });
    expect(connectorUpdate).not.toHaveBeenCalled();
  });

  describe('the log line of an applied base URL', () => {
    let lines: string[];

    beforeEach(() => {
      lines = [];
      jest.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
        lines.push(String(message));
      });
    });

    afterEach(() => jest.restoreAllMocks());

    it('names both hosts', async () => {
      const { service, adapter } = setup();
      await service.resync('c-nina', 'full', { applyBaseUrl: true });

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`baseUrl → ${adapter.connector.baseUrl} (was ${STALE})`);
    });

    it.each([
      [
        'credentials and a key in the query',
        'https://ops:s3cret-pw@nina.old.example/api31?apikey=s3cret-key',
        '(was https://nina.old.example/api31?apikey=***)',
      ],
      [
        'a connection string with an @ in the password',
        'postgresql://ops:s3cret@pw@db.old.example:5432/nina',
        '(was postgresql://db.old.example:5432/nina)',
      ],
      [
        // `new URL` cannot read it: the userinfo is masked, the hosts stay.
        'a multi-host connection string',
        'mongodb://ops:s3cret-pw@m1.old.example:27017,m2.old.example:27017/nina',
        '(was mongodb://***@m1.old.example:27017,m2.old.example:27017/nina)',
      ],
    ])('leaves out the password of the URL it replaces: %s', async (_label, stored, shown) => {
      const { service } = setup(stored);
      await service.resync('c-nina', 'full', { applyBaseUrl: true });

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(shown);
      expect(lines[0]).not.toContain('s3cret');
    });
  });
});

describe('toPublicCatalogDiff', () => {
  const diff = (from: string, to: string) => ({
    slug: 'x',
    isUpToDate: false,
    baseUrl: { from, to, provenance: 'user-edited' as const },
  });

  it('masks a password in the connector\'s base URL, as toPublicConnector does', () => {
    const shown = toPublicCatalogDiff(
      diff('postgresql://ops:s3cret@pw@db.example.com:5432/shop', 'postgresql://db.example.org:5432/shop'),
    );

    expect(shown.baseUrl).toEqual({
      from: 'postgresql://ops:********@db.example.com:5432/shop',
      to: 'postgresql://db.example.org:5432/shop',
      provenance: 'user-edited',
    });
    expect(shown.slug).toBe('x');
  });

  it('masks the catalog side too, and a multi-host URL', () => {
    const shown = toPublicCatalogDiff(
      diff(
        'mongodb://ops:s3cret@m1.example.com:27017,m2.example.com:27017/shop',
        'mongodb://demo:s3cret@demo.example.org:27017/shop',
      ),
    );

    expect(JSON.stringify(shown)).not.toContain('s3cret');
    expect(shown.baseUrl!.from).toBe('mongodb://ops:********@m1.example.com:27017,m2.example.com:27017/shop');
  });

  it('keeps a {{VAR}} reference and a URL without a password as they are', () => {
    const plain = diff('https://api.us3.example.com', 'https://ops:{{API_PASSWORD}}@api.example.com');
    expect(toPublicCatalogDiff(plain)).toEqual(plain);
  });

  it('leaves the diff it was given untouched, so resync still applies the real URL', () => {
    const original = diff('postgresql://ops:s3cret@db.example.com/shop', 'postgresql://db.example.org/shop');
    const copy = JSON.parse(JSON.stringify(original));

    toPublicCatalogDiff(original);

    expect(original).toEqual(copy);
  });

  it('passes a diff without a base URL change through', () => {
    const none = { slug: 'x', baseUrl: null };
    expect(toPublicCatalogDiff(none)).toBe(none);
  });
});

describe('CatalogResyncService — the user\'s own tools are never touched', () => {
  const userTool = (over: Record<string, unknown> = {}) => ({
    id: 'mine',
    name: 'weclapp_my_custom_report',
    description: 'mine',
    parameters: {},
    endpointMapping: { method: 'GET', path: '/mine' },
    responseMapping: null,
    useProxy: false,
    isEnabled: true,
    deprecatedAt: null,
    ...over,
  });

  it('lists a tool the user added as custom, not as removed', async () => {
    const svc = serviceFor(connectorFromCatalog((tools) => tools.push(userTool({ origin: 'user' }))));
    const diff = await svc.computeDiff('c1');
    expect(diff!.removed).toEqual([]);
    expect(diff!.custom).toEqual(['weclapp_my_custom_report']);
    // Nothing else changed: still up to date.
    expect(diff!.isUpToDate).toBe(true);
  });

  it('decides rows from before the origin column by age', async () => {
    const created = new Date('2026-09-01T10:00:00Z');
    const c: any = connectorFromCatalog((tools) => {
      tools.push(userTool({ origin: null, createdAt: new Date('2026-09-20T10:00:00Z') }));
      tools.push(userTool({ id: 'old', name: 'weclapp_dropped_upstream', origin: null, createdAt: new Date('2026-09-01T10:01:00Z') }));
    });
    c.createdAt = created;
    const diff = await serviceFor(c).computeDiff('c1');
    expect(diff!.custom).toEqual(['weclapp_my_custom_report']);
    expect(diff!.removed).toEqual(['weclapp_dropped_upstream']);
  });

  function applySetup(mutate: (tools: any[]) => void, slug = SLUG) {
    const connector: any = connectorFromCatalog(mutate);
    connector.config = { ...connector.config, adapterSlug: slug, adapterVersion: 'old-version' };
    const tx = {
      connector: { findUnique: jest.fn().mockResolvedValue(connector), update: jest.fn().mockResolvedValue({}) },
      mcpTool: { update: jest.fn().mockResolvedValue({}), create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      connector: { findUnique: jest.fn().mockResolvedValue(connector) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    } as any;
    return { service: new CatalogResyncService(prisma), tx };
  }

  it('a full update never retires the user\'s tool, and marks new tools as catalog', async () => {
    const { service, tx } = applySetup((tools) => {
      tools.push(userTool({ origin: 'user' }));
      tools.splice(0, 1); // a catalog tool missing → will be added
    });
    await service.resync('c1', 'full');
    const retired = tx.mcpTool.update.mock.calls.filter((c: any) => c[0].data.deprecatedAt instanceof Date);
    expect(retired.map((c: any) => c[0].where.id)).not.toContain('mine');
    expect(tx.mcpTool.create).toHaveBeenCalledTimes(1);
    expect(tx.mcpTool.create.mock.calls[0][0].data.origin).toBe('catalog');
  });

  it('adds a tool the catalog ships switched off as switched off, as an install would', async () => {
    const off = getAdapter(SLUG)!.tools.find((t) => t.enabled === false)!;
    expect(off).toBeDefined();
    const { service, tx } = applySetup((tools) => {
      const i = tools.findIndex((t) => t.name === off.name);
      tools.splice(i, 1);
    });
    await service.resync('c1', 'full');
    expect(tx.mcpTool.create).toHaveBeenCalledTimes(1);
    expect(tx.mcpTool.create.mock.calls[0][0].data).toMatchObject({ name: off.name, isEnabled: false });
  });

  it('brings a read-only weclapp install up to date without touching the tools its users built', async () => {
    // An install from before the write tools: the first 11 tools, plus the
    // kind of tool workspaces build themselves on that connector.
    const readOnly = new Set(getAdapter(SLUG)!.tools.slice(0, 11).map((t) => t.name));
    const { service, tx } = applySetup((tools) => {
      for (let i = tools.length - 1; i >= 0; i--) if (!readOnly.has(tools[i].name)) tools.splice(i, 1);
      tools.push(userTool({ id: 'own1', name: 'weclapp_update_sales_invoice', origin: 'user' }));
      tools.push(userTool({ id: 'own2', name: 'rechnung_verantwortlichen_setzen', origin: null }));
    });
    const diff = await service.computeDiff('c1');
    expect(diff!.added.length).toBe(getAdapter(SLUG)!.tools.length - 11);
    expect(diff!.custom.sort()).toEqual(['rechnung_verantwortlichen_setzen', 'weclapp_update_sales_invoice']);
    await service.resync('c1', 'full');
    const touched = [
      ...tx.mcpTool.update.mock.calls.map((c: any) => c[0].where.id),
    ];
    expect(touched).not.toContain('own1');
    expect(touched).not.toContain('own2');
    const created = tx.mcpTool.create.mock.calls.map((c: any) => c[0].data);
    expect(created.map((d: any) => d.name)).not.toContain('weclapp_update_sales_invoice');
    expect(created.filter((d: any) => d.isEnabled === false).map((d: any) => d.name).sort()).toEqual(
      getAdapter(SLUG)!.tools.filter((t) => t.enabled === false).map((t) => t.name).sort(),
    );
  });

  it('repairs one query without switching the tools the owner turned on or off', async () => {
    // ebay-sell: an update fixed the query of ebay_sell_get_listing, for
    // owners who had switched the listing write tools on by hand.
    const adapter = getAdapter('ebay-sell')!;
    const on = ['ebay_sell_get_listing', 'ebay_sell_update_listing', 'ebay_sell_update_listing_price_quantity'];
    const { service, tx } = applySetup((tools) => {
      tools.length = 0;
      adapter.tools.forEach((t: any) => tools.push({ ...t, id: t.name, isEnabled: on.includes(t.name), deprecatedAt: null }));
      const broken = tools.find((t) => t.name === 'ebay_sell_get_listing');
      broken.endpointMapping = { ...broken.endpointMapping, bodyMapping: { query: 'old' } };
    }, 'ebay-sell');
    const { diff } = await service.resync('c1', 'full');
    expect(diff).toMatchObject({ updated: [{ name: 'ebay_sell_get_listing', kind: 'structural' }], added: [], removed: [] });
    expect(tx.mcpTool.create).not.toHaveBeenCalled();
    const after = tx.mcpTool.update.mock.calls.map((c: any) => [c[0].where.id, c[0].data.isEnabled]);
    expect(after).toHaveLength(adapter.tools.length);
    expect(after.filter(([, enabled]: any) => enabled).map(([id]: any) => id).sort()).toEqual([...on].sort());
  });

  it('adds the Ecwid delete tools switched off to an older install and keeps the tools in use as they were', async () => {
    // An install from v0.55.53: 12 tools, one of them switched off by its admin.
    const adapter = getAdapter('ecwid')!;
    const added = [
      'ecwid_set_product_dimensions', 'ecwid_reorder_product_gallery_images', 'ecwid_delete_product_gallery_image',
      'ecwid_delete_main_product_image', 'ecwid_list_promotions', 'ecwid_create_promotion', 'ecwid_update_promotion',
      'ecwid_delete_promotion',
      'ecwid_get_product_options', 'ecwid_set_product_options', 'ecwid_set_related_products', 'ecwid_set_product_ribbon',
      'ecwid_set_product_pay_what_you_want', 'ecwid_set_eu_guarantee_label', 'ecwid_upload_main_product_image_file',
      'ecwid_upload_product_gallery_image_file', 'ecwid_add_product_gallery_video', 'ecwid_get_category', 'ecwid_create_category',
      'ecwid_update_category', 'ecwid_get_category_order', 'ecwid_reorder_categories', 'ecwid_set_category_image',
      'ecwid_upload_category_image_file', 'ecwid_delete_category',
    ];
    const { service, tx } = applySetup((tools) => {
      tools.length = 0;
      adapter.tools
        .filter((t) => !added.includes(t.name))
        .forEach((t: any) => tools.push({ ...t, id: t.name, isEnabled: t.name !== 'ecwid_update_order', deprecatedAt: null }));
      const update = tools.find((t) => t.name === 'ecwid_update_product');
      update.endpointMapping = { ...update.endpointMapping, bodyMapping: { name: '$name', price: '$price' } };
    }, 'ecwid');
    await service.resync('c1', 'full');
    const created = tx.mcpTool.create.mock.calls.map((c: any) => c[0].data);
    expect(created.map((d: any) => d.name).sort()).toEqual([...added].sort());
    expect(created.filter((d: any) => !d.isEnabled).map((d: any) => d.name)).toEqual([
      'ecwid_delete_product_gallery_image', 'ecwid_delete_main_product_image', 'ecwid_delete_promotion', 'ecwid_delete_category',
    ]);
    const kept = tx.mcpTool.update.mock.calls.map((c: any) => [c[0].where.id, c[0].data.isEnabled]);
    expect(kept).toHaveLength(12);
    expect(kept.filter(([, on]: any) => !on).map(([id]: any) => id)).toEqual(['ecwid_update_order']);
  });

  it('safe mode applies description fixes even when a new tool is also pending', async () => {
    const { service, tx } = applySetup((tools) => {
      tools[1] = { ...tools[1], description: 'stale description' };
      tools.splice(0, 1); // structural: a tool to add
    });
    const { applied, diff } = await service.resync('c1', 'safe');
    expect(diff.isSafeClass).toBe(false);
    expect(applied).toBe(true);
    expect(tx.mcpTool.create).not.toHaveBeenCalled();
    const fixed = tx.mcpTool.update.mock.calls.find((c: any) => c[0].data.description !== 'stale description');
    expect(fixed).toBeDefined();
    // Not stamped as in sync: the structural part is still pending.
    const cfg = tx.connector.update.mock.calls[0][0].data.config;
    expect(cfg.adapterVersion).toBe('old-version');
  });

  it('safe mode does nothing when only structural changes are pending', async () => {
    const { service, tx } = applySetup((tools) => tools.splice(0, 1));
    const { applied } = await service.resync('c1', 'safe');
    expect(applied).toBe(false);
    expect(tx.connector.update).not.toHaveBeenCalled();
  });
});

describe('CatalogResyncService.computeDiff for an MCP adapter', () => {
  // The workspace's own MCP server owns the tool list: a catalog snapshot that
  // differs from it (another server version) must not be offered as an update,
  // and tools the server added must not be retired.
  it('never adds, rewrites or retires the tools of an MCP adapter', async () => {
    const adapter = getAdapter('splunk')!;
    const connector = {
      id: 'c1',
      name: adapter.connector.name,
      baseUrl: 'https://acme.splunkcloud.com:8089/services/mcp',
      instructions: adapter.instructions ?? null,
      createdAt: new Date('2026-10-01T00:00:00Z'),
      config: {
        adapterSlug: 'splunk',
        adapterVersion: adapter.version,
        instructionsBaseline: hashInstructions(adapter.instructions),
      },
      tools: [
        {
          id: 't1',
          name: 'splunk_run_query',
          description: 'what this server version says',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
          endpointMapping: { method: 'splunk_run_query', path: '/mcp' },
          origin: 'catalog',
          deprecatedAt: null,
        },
        {
          id: 't2',
          name: 'splunk_tool_from_a_newer_server',
          description: 'new upstream tool',
          parameters: {},
          endpointMapping: { method: 'splunk_tool_from_a_newer_server', path: '/mcp' },
          origin: 'catalog',
          deprecatedAt: null,
        },
      ],
    };
    const diff = await serviceFor(connector).computeDiff('c1');
    expect(diff!.updated).toEqual([]);
    expect(diff!.added).toEqual([]);
    expect(diff!.removed).toEqual([]);
    expect(diff!.isUpToDate).toBe(true);
  });
});

describe('CatalogResyncService.resync for an MCP adapter', () => {
  // An instructions update is offered for a bridge too; applying it must not
  // write the snapshot over the tools the server listed (a gateway's remote
  // names, its descriptions) or retire the tools the snapshot lacks.
  it('updates the instructions and leaves the tools alone, in full mode too', async () => {
    const adapter = getAdapter('tradingview')!;
    const connector = {
      id: 'c1',
      name: adapter.connector.name,
      baseUrl: adapter.connector.baseUrl,
      instructions: 'older catalog instructions',
      createdAt: new Date('2026-10-01T00:00:00Z'),
      config: {
        adapterSlug: 'tradingview',
        adapterVersion: 'old-version',
        instructionsBaseline: hashInstructions('older catalog instructions'),
        baseUrlBaseline: adapter.connector.baseUrl,
      },
      tools: [
        {
          id: 't1',
          name: 'tradingview_get_ohlcv',
          description: 'what the server says',
          parameters: { type: 'object', properties: {} },
          endpointMapping: { method: 'mcp-tv-get-ohlcv', path: '/mcp' },
          origin: 'catalog',
          deprecatedAt: null,
          isEnabled: true,
        },
        {
          id: 't2',
          name: 'tradingview_mcp_tv_brand_new_tool',
          description: 'a tool the snapshot lacks',
          parameters: {},
          endpointMapping: { method: 'mcp-tv-brand-new-tool', path: '/mcp' },
          origin: 'catalog',
          deprecatedAt: null,
          isEnabled: true,
        },
      ],
    };
    const tx = {
      connector: { findUnique: jest.fn().mockResolvedValue(connector), update: jest.fn().mockResolvedValue({}) },
      mcpTool: { update: jest.fn().mockResolvedValue({}), create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      connector: { findUnique: jest.fn().mockResolvedValue(connector) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    } as any;
    const { applied, diff } = await new CatalogResyncService(prisma).resync('c1', 'full');
    expect(diff.instructionsRefreshable).toBe(true);
    expect(applied).toBe(true);
    expect(tx.mcpTool.update).not.toHaveBeenCalled();
    expect(tx.mcpTool.create).not.toHaveBeenCalled();
    expect(tx.connector.update.mock.calls[0][0].data.instructions).toBe(adapter.instructions);
  });
});

describe('CatalogResyncService — a catalog response mapping reaches installed tools', () => {
  // v0.55.46 gave printify_list_products a mapping that trims each page; the
  // safe sync left it out, so it reached 2 of 515 installed tools.
  const PRINTIFY = 'printify';
  const MAPPED = 'printify_list_products';

  function setup(mutate?: (tools: any[]) => void) {
    const adapter = getAdapter(PRINTIFY)!;
    const tools = adapter.tools.map((t: any, i: number) => ({
      id: `t${i}`,
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      endpointMapping: t.endpointMapping,
      responseMapping: t.responseMapping ?? null,
      useProxy: t.useProxy === true,
      isEnabled: true,
      deprecatedAt: null,
    }));
    if (mutate) mutate(tools);
    const connector = {
      id: 'c-printify',
      name: adapter.connector.name,
      baseUrl: adapter.connector.baseUrl,
      instructions: adapter.instructions ?? null,
      config: {
        adapterSlug: PRINTIFY,
        adapterVersion: adapter.version,
        instructionsBaseline: hashInstructions(adapter.instructions),
      },
      tools,
    };
    const tx = {
      connector: {
        findUnique: jest.fn().mockResolvedValue(connector),
        update: jest.fn().mockResolvedValue({}),
      },
      mcpTool: {
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const prisma = {
      connector: { findUnique: jest.fn().mockResolvedValue(connector) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    } as any;
    return { service: new CatalogResyncService(prisma), tx, adapter };
  }

  const updateOf = (tx: any, name: string, adapter: any) => {
    const index = adapter.tools.findIndex((t: any) => t.name === name);
    return tx.mcpTool.update.mock.calls.find((c: any) => c[0].where.id === `t${index}`)?.[0].data;
  };

  it('the catalog tool ships a mapping (precondition)', () => {
    const tool = getAdapter(PRINTIFY)!.tools.find((t: any) => t.name === MAPPED) as any;
    expect(tool?.responseMapping).toBeTruthy();
  });

  it('a tool without a mapping is a safe change, applied by the safe sync and stamped', async () => {
    const { service, tx, adapter } = setup((tools) => {
      tools.find((t) => t.name === MAPPED).responseMapping = null;
    });
    const { applied, diff } = await service.resync('c-printify', 'safe');
    expect(diff.isSafeClass).toBe(true);
    expect(diff.updated).toEqual([{ name: MAPPED, kind: 'safe' }]);
    expect(applied).toBe(true);
    const catalogMapping = (adapter.tools.find((t: any) => t.name === MAPPED) as any).responseMapping;
    expect(updateOf(tx, MAPPED, adapter).responseMapping).toEqual(catalogMapping);
    const cfg = tx.connector.update.mock.calls[0][0].data.config;
    expect(cfg.adapterVersion).toBe(adapter.version);
  });

  // What v0.55.46 to v0.55.51 gave every installed tool.
  const PREVIOUS = { transform: { exclude: ['data[*].print_areas', 'data[*].images[*].variant_ids'] } };

  it('the mapping of an earlier catalog is replaced by the current one, by the safe sync', async () => {
    const { service, tx, adapter } = setup((tools) => {
      tools.find((t) => t.name === MAPPED).responseMapping = PREVIOUS;
    });
    const { applied, diff } = await service.resync('c-printify', 'safe');
    expect(diff.updated).toEqual([{ name: MAPPED, kind: 'safe' }]);
    expect(applied).toBe(true);
    const catalogMapping = (adapter.tools.find((t: any) => t.name === MAPPED) as any).responseMapping;
    expect(catalogMapping).not.toEqual(PREVIOUS);
    expect(updateOf(tx, MAPPED, adapter).responseMapping).toEqual(catalogMapping);
  });

  it('an earlier catalog mapping the operator changed is theirs and stays', async () => {
    const { service } = setup((tools) => {
      tools.find((t) => t.name === MAPPED).responseMapping = {
        transform: { exclude: [...PREVIOUS.transform.exclude, 'data[*].tags'] },
      };
    });
    expect((await service.computeDiff('c-printify'))!.isUpToDate).toBe(true);
  });

  it('an operator mapping stays, and is not reported as a change', async () => {
    const own = { path: 'data' };
    const { service, tx, adapter } = setup((tools) => {
      const t = tools.find((x) => x.name === MAPPED);
      t.responseMapping = own;
      t.description = 'stale description';
    });
    const diff = await service.computeDiff('c-printify');
    expect(diff!.updated).toEqual([{ name: MAPPED, kind: 'safe' }]);
    await service.resync('c-printify', 'safe');
    expect(updateOf(tx, MAPPED, adapter).responseMapping).toBeUndefined();

    const unchanged = setup((tools) => {
      tools.find((x) => x.name === MAPPED).responseMapping = own;
    });
    expect((await unchanged.service.computeDiff('c-printify'))!.isUpToDate).toBe(true);
  });
});
