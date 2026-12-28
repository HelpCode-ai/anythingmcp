import { applyResponseTransform } from '../../connectors/response-transform.util';
import * as adapter from './printify.json';
const a = adapter as unknown as {
  connector: { baseUrl: string; authType: string; authConfig: Record<string, string>; headers: Record<string, string> };
  probe: { tool: string };
  tools: Array<{
    name: string;
    parameters?: { properties?: Record<string, unknown>; required?: string[] };
    endpointMapping: { method: string; path: string; queryParams?: Record<string, string>; bodyMapping?: Record<string, string> };
    annotations?: Record<string, boolean>;
  }>;
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

describe('printify adapter: static spec conformance', () => {
  it('uses the v1 API with a bearer token and a User-Agent', () => {
    expect(a.connector.baseUrl).toBe('https://api.printify.com/v1');
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig.token).toBe('{{PRINTIFY_API_TOKEN}}');
    expect(a.connector.headers['User-Agent']).toBeTruthy();
  });

  it('probes with the shop list, which needs no parameters', () => {
    expect(a.probe.tool).toBe('printify_list_shops');
    expect(tool('printify_list_shops').endpointMapping).toEqual({ method: 'GET', path: '/shops.json' });
  });

  it('every path ends in .json, as the API requires', () => {
    for (const t of a.tools) expect(t.endpointMapping.path).toMatch(/\.json$/);
  });

  it('every declared parameter reaches the request', () => {
    for (const t of a.tools) {
      const m = t.endpointMapping;
      const used = new Set<string>();
      for (const [, p] of m.path.matchAll(/\{(\w+)\}/g)) used.add(p);
      for (const v of Object.values({ ...(m.queryParams ?? {}), ...(m.bodyMapping ?? {}) })) used.add(String(v).replace(/^\$/, ''));
      for (const p of Object.keys(t.parameters?.properties ?? {})) expect(`${t.name}:${used.has(p)}`).toBe(`${t.name}:true`);
    }
  });

  it('caps the uploads page at 50, the most Printify accepts', () => {
    const limit = tool('printify_list_uploads').parameters?.properties?.limit as { maximum?: number; description?: string };
    expect(limit.maximum).toBe(50);
    expect(limit.description).toContain('1-50');
  });

  it('variant filter uses the documented hyphenated query name', () => {
    expect(tool('printify_list_variants').endpointMapping.queryParams).toEqual({ 'show-out-of-stock': '$show_out_of_stock' });
  });

  it('shipping calculation is a read; production, cancel, publish and delete are destructive', () => {
    expect(tool('printify_calculate_shipping').annotations).toEqual({ readOnlyHint: true });
    for (const n of ['printify_send_order_to_production', 'printify_cancel_order', 'printify_publish_product', 'printify_delete_product']) {
      expect(tool(n).annotations?.destructiveHint).toBe(true);
    }
  });

  describe('product list', () => {
    const mapping = (a.tools.find((x) => x.name === 'printify_list_products') as unknown as {
      responseMapping: Record<string, unknown>;
    }).responseMapping;
    const list = (data: unknown[]) => {
      const out = applyResponseTransform({ current_page: 1, last_page: 3, per_page: 50, total: 120, data }, mapping);
      expect(out.error).toBeUndefined();
      expect(out.applied).toBe(true);
      return out.value as { current_page: number; last_page: number; total: number; data: Array<Record<string, unknown>> };
    };
    const variantIds = Array.from({ length: 200 }, (_, i) => 10000 + i);
    const product = {
      id: '5d39b411749d0a000f30e0f4',
      title: 'Mug',
      description: 'A mug. '.repeat(100),
      tags: ['Home'],
      options: [{ name: 'Size', type: 'size', values: [{ id: 1, title: '11oz' }] }],
      visible: true,
      is_locked: false,
      blueprint_id: 68,
      print_provider_id: 9,
      created_at: '2026-01-01 00:00:00+00:00',
      updated_at: '2026-01-02 00:00:00+00:00',
      variants: variantIds.map((id, i) => ({ id, price: 1000 + i, cost: 500, sku: `MUG-${i}`, title: `Colour ${i}`, is_enabled: i === 3 || i === 7 })),
      images: [
        { src: 'https://images.printify.com/b.png', variant_ids: variantIds, position: 'back', is_default: false },
        { src: 'https://images.printify.com/a.png', variant_ids: variantIds, position: 'front', is_default: true },
      ],
      print_areas: [{ variant_ids: variantIds, placeholders: [{ position: 'front', images: [] }] }],
      external: { id: '1', handle: 'https://example.com/mug' },
    };

    it('returns a summary of each product, with the paging fields', () => {
      // Pages of 50 products were up to 7.9 MB on Cloud (Dec 2026), nearly
      // all of it variants: every size and colour, also the disabled ones.
      const page = list([product]);
      expect(page).toMatchObject({ current_page: 1, last_page: 3, per_page: 50, total: 120 });
      expect(page.data).toEqual([
        {
          id: product.id,
          title: 'Mug',
          tags: ['Home'],
          visible: true,
          is_locked: false,
          blueprint_id: 68,
          print_provider_id: 9,
          created_at: product.created_at,
          updated_at: product.updated_at,
          external: product.external,
          image: 'https://images.printify.com/a.png',
          variants_total: 200,
          variants_enabled: 2,
          price_min: 1003,
          price_max: 1007,
        },
      ]);
    });

    it('keeps a full page small enough for a model', () => {
      expect(JSON.stringify(list(Array.from({ length: 50 }, () => product))).length).toBeLessThan(50_000);
    });

    it('lists a product without variants or images too', () => {
      const page = list([{ id: 'x', title: 'Draft' }, { id: 'y', title: 'Empty', variants: [], images: [] }]);
      expect(page.data.map((p) => [p.id, p.variants_total, p.variants_enabled, p.price_min, p.image])).toEqual([
        ['x', 0, 0, null, null],
        ['y', 0, 0, null, null],
      ]);
    });

    it('says where the variants are', () => {
      const description = (tool('printify_list_products') as unknown as { description: string }).description;
      expect(description).toContain('printify_get_product');
    });
  });
});
