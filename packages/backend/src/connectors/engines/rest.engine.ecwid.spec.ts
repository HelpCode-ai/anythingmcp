import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import ecwid from '../../adapters/intl/ecwid.json';
import { z } from 'zod';
import { jsonSchemaToZodShape } from '../../mcp-server/tool-schema.util';
import { RestEngine } from './rest.engine';

/**
 * The writing tools of the Ecwid connector for images, prices, stock and
 * promotions, sent by the real engine to a local server. Ecwid itself is never called: this proves the request on the
 * wire (method, path, query, headers, body), not Ecwid's answer to it.
 */
describe('Ecwid: images, prices, stock and promotions', () => {
  let server: Server;
  let baseUrl: string;
  let reply: { status: number; body: unknown };
  let requests: Array<{ method?: string; url: URL; rawUrl: string; headers: Record<string, unknown>; body: string }>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        requests.push({
          method: req.method,
          url: new URL(req.url!, 'http://mock'),
          rawUrl: req.url!,
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        });
        res.statusCode = reply.status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v3/1003`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    requests = [];
    reply = { status: 200, body: { id: 240198557 } };
  });

  const engine = new RestEngine({} as any, {} as any);
  const run = (name: string, params: Record<string, unknown>) => {
    const tool = ecwid.tools.find((t) => t.name === name)!;
    // Through the schema an MCP client's arguments go through first.
    const args = z.object(jsonSchemaToZodShape(tool.parameters as any)).parse(params);
    return engine.execute(
      { baseUrl, authType: 'BEARER_TOKEN', authConfig: { token: 'secret_test' } } as any,
      tool.endpointMapping as any,
      args,
    );
  };

  it('sets the main image with externalUrl in the query and no body', async () => {
    await expect(
      run('ecwid_set_main_product_image', { productId: 39766764, imageUrl: 'https://cdn.example.com/a.jpg' }),
    ).resolves.toEqual({ id: 240198557 });
    expect(requests).toHaveLength(1);
    const [req] = requests;
    expect(req.method).toBe('POST');
    expect(req.rawUrl).toBe('/api/v3/1003/products/39766764/image?externalUrl=https:%2F%2Fcdn.example.com%2Fa.jpg');
    expect(req.headers.authorization).toBe('Bearer secret_test');
    // Ecwid lists 415 "expected application/octet-stream" for these calls. Without
    // a header of its own the request goes out as application/x-www-form-urlencoded.
    expect(req.body).toBe('');
    expect(req.headers['content-type']).toBe('application/octet-stream');
  });

  it('adds a gallery image, with its title when one is given', async () => {
    await run('ecwid_add_product_gallery_image', {
      productId: 39766764,
      imageUrl: 'https://cdn.example.com/side.png',
      fileName: 'Side view & back',
    });
    const [req] = requests;
    expect(req.method).toBe('POST');
    expect(req.url.pathname).toBe('/api/v3/1003/products/39766764/gallery');
    expect(Object.fromEntries(req.url.searchParams)).toEqual({
      externalUrl: 'https://cdn.example.com/side.png',
      fileName: 'Side view & back',
    });
    expect(req.body).toBe('');
    expect(req.headers['content-type']).toBe('application/octet-stream');
  });

  it('leaves fileName out when it is not given', async () => {
    await run('ecwid_add_product_gallery_image', { productId: 1, imageUrl: 'https://cdn.example.com/side.png' });
    expect([...requests[0].url.searchParams.keys()]).toEqual(['externalUrl']);
  });

  it.each(['ecwid_set_main_product_image', 'ecwid_add_product_gallery_image'])(
    '%s keeps an image address with its own query string in one piece',
    async (name) => {
      const imageUrl = 'https://cdn.example.com/a%20b.jpg?w=1200&fileName=x&sig=a+b%3D#v1';
      await run(name, { productId: 1, imageUrl });
      expect([...requests[0].url.searchParams]).toEqual([['externalUrl', imageUrl]]);
    },
  );

  it('sends a refused or failed upload once', async () => {
    for (const status of [403, 422, 500]) {
      requests = [];
      reply = { status, body: { errorMessage: 'refused' } };
      await expect(run('ecwid_add_product_gallery_image', { productId: 1, imageUrl: 'https://cdn.example.com/a.jpg' })).rejects.toThrow();
      expect(requests).toHaveLength(1);
    }
  });

  const sent = () => {
    expect(requests).toHaveLength(1);
    const [{ method, rawUrl, body }] = requests;
    return { method, path: rawUrl.replace('/api/v3/1003', ''), body: body === '' ? undefined : JSON.parse(body) };
  };

  describe('gallery order and deletion', () => {
    it('reorders the gallery through galleryImages, with position 0 kept', async () => {
      const galleryImages = [{ id: 240198559, orderBy: 0 }, { id: 240198558, orderBy: 1 }];
      await run('ecwid_reorder_product_gallery_images', { productId: 39766764, galleryImages });
      expect(sent()).toEqual({ method: 'PUT', path: '/products/39766764', body: { galleryImages } });
    });

    it('deletes exactly the image that was named', async () => {
      reply.body = { deleteCount: 1 };
      await expect(
        run('ecwid_delete_product_gallery_image', { productId: 39766764, galleryImageId: 240198558 }),
      ).resolves.toEqual({ deleteCount: 1 });
      expect(sent()).toEqual({ method: 'DELETE', path: '/products/39766764/gallery/240198558', body: undefined });
    });

    // DELETE .../gallery without an id is Ecwid's "delete all gallery images".
    it('never deletes the whole gallery when the image id is missing', async () => {
      await expect(async () => run('ecwid_delete_product_gallery_image', { productId: 39766764 })).rejects.toThrow();
      expect(requests).toHaveLength(0);
    });

    it('deletes the main image', async () => {
      await run('ecwid_delete_main_product_image', { productId: 39766764 });
      expect(sent()).toEqual({ method: 'DELETE', path: '/products/39766764/image', body: undefined });
    });

    it.each([
      ['ecwid_delete_product_gallery_image', { productId: 1, galleryImageId: 2 }],
      ['ecwid_delete_main_product_image', { productId: 1 }],
      ['ecwid_delete_promotion', { promotionId: 1 }],
    ])('%s is sent once when Ecwid fails', async (name, params) => {
      for (const status of [403, 404, 500, 502, 504]) {
        requests = [];
        reply = { status, body: { errorMessage: 'failed' } };
        await expect(run(name, params)).rejects.toThrow();
        expect(requests).toHaveLength(1);
      }
    });
  });

  describe('prices and stock of a product', () => {
    it.each([
      ['sets the crossed-out price', { compareToPrice: 24.99 }],
      ['clears it with an explicit null', { compareToPrice: null }],
      ['sets the quantity discounts', { wholesalePrices: [{ quantity: 10, price: 95 }, { quantity: 50, price: 90 }] }],
      ['sends an empty list of quantity discounts', { wholesalePrices: [] }],
      ['sets the lowest price', { lowestPriceSettings: { lowestPriceEnabled: true, manualLowestPrice: 19.9 } }],
      ['hides the lowest price', { lowestPriceSettings: { lowestPriceEnabled: false, manualLowestPrice: 0 } }],
      ['switches to limited stock', { unlimited: false, quantity: 0 }],
      ['switches to unlimited stock', { unlimited: true }],
      ['sets the low-stock warning to 0', { warningLimit: 0 }],
      ['hides a sold-out product', { outOfStockVisibilityBehaviour: 'HIDE' }],
      ['sets the weight', { weight: 0.5 }],
      ['changes only the name', { name: 'Mug' }],
    ])('%s and sends no other field', async (_what, fields) => {
      reply.body = { updateCount: 1 };
      await run('ecwid_update_product', { productId: 39766764, ...fields });
      expect(sent()).toEqual({ method: 'PUT', path: '/products/39766764', body: fields });
    });

    it('refuses an out-of-stock behaviour Ecwid does not know', async () => {
      await expect(async () =>
        run('ecwid_update_product', { productId: 1, outOfStockVisibilityBehaviour: 'GONE' }),
      ).rejects.toThrow();
      expect(requests).toHaveLength(0);
    });

    it('sends the package size as one complete object and nothing else', async () => {
      await run('ecwid_set_product_dimensions', { productId: 39766764, length: 30, width: 20.5, height: 0 });
      expect(sent()).toEqual({
        method: 'PUT',
        path: '/products/39766764',
        body: { dimensions: { length: 30, width: 20.5, height: 0 } },
      });
    });

    // Ecwid does not say what happens to a dimension left out of the object.
    it.each(['length', 'width', 'height'])('refuses a package size without %s', async (missing) => {
      const { [missing]: _left, ...rest } = { length: 30, width: 20, height: 10 } as Record<string, number>;
      await expect(async () => run('ecwid_set_product_dimensions', { productId: 1, ...rest })).rejects.toThrow();
      expect(requests).toHaveLength(0);
    });

    it('creates a product with compareToPrice', async () => {
      await run('ecwid_create_product', { name: 'Mug', price: 20, compareToPrice: 25 });
      expect(sent()).toEqual({ method: 'POST', path: '/products', body: { name: 'Mug', price: 20, compareToPrice: 25 } });
    });
  });

  describe('promotions', () => {
    const promotion = {
      name: 'Spring sale',
      enabled: false,
      discountBase: 'ITEM',
      discountType: 'PERCENT',
      amount: 10,
      triggers: { startDate: '2027-03-06 00:00:00 +0000', endDate: '2027-03-30 23:00:00 +0000' },
      targets: { categories: [9691094] },
    };

    it('lists them', async () => {
      await run('ecwid_list_promotions', {});
      expect(sent()).toEqual({ method: 'GET', path: '/promotions', body: undefined });
    });

    it('creates one as given, switched off when asked', async () => {
      await run('ecwid_create_promotion', promotion);
      expect(sent()).toEqual({ method: 'POST', path: '/promotions', body: promotion });
    });

    it('does not create one without saying whether it is live', async () => {
      const { enabled: _enabled, ...rest } = promotion;
      await expect(async () => run('ecwid_create_promotion', rest)).rejects.toThrow();
      expect(requests).toHaveLength(0);
    });

    it('switches one off without touching its conditions', async () => {
      await run('ecwid_update_promotion', { promotionId: 608502, enabled: false });
      expect(sent()).toEqual({ method: 'PUT', path: '/promotions/608502', body: { enabled: false } });
    });

    it('deletes one', async () => {
      await run('ecwid_delete_promotion', { promotionId: 608502 });
      expect(sent()).toEqual({ method: 'DELETE', path: '/promotions/608502', body: undefined });
    });
  });
});
