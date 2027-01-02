import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import ecwid from '../../adapters/intl/ecwid.json';
import { z } from 'zod';
import { jsonSchemaToZodShape } from '../../mcp-server/tool-schema.util';
import { RestEngine } from './rest.engine';

/**
 * The writing tools of the Ecwid connector for images, prices, stock,
 * promotions, options and categories, sent by the real engine to a local server. Ecwid itself is never called: this proves the request on the
 * wire (method, path, query, headers, body), not Ecwid's answer to it.
 */
describe('Ecwid: images, prices, stock, promotions, options and categories', () => {
  let server: Server;
  let baseUrl: string;
  let reply: { status: number; body: unknown };
  let requests: Array<{ method?: string; url: URL; rawUrl: string; headers: Record<string, unknown>; body: string; raw: Buffer }>;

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
          raw: Buffer.concat(chunks),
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

  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  const FILE_REF = 'amcp-file:0123456789abcdef01234567';
  const fileUploads = {
    resolveForEngine: jest.fn(async (_ref: string, _org?: string) => ({ buffer: PNG, filename: 'mug.png', contentType: 'image/png' })),
  };
  const engine = new RestEngine({} as any, {} as any, undefined, undefined, undefined, undefined, undefined, fileUploads as any);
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
      ['ecwid_delete_category', { categoryId: 1 }],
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
      ['sets the purchase limits', { minPurchaseQuantity: 2, maxPurchaseQuantity: 10 }],
      ['removes a purchase limit with an explicit null', { maxPurchaseQuantity: null }],
      ['sets the subtitle', { subtitle: 'Hand-made' }],
      ['marks it as not shipped', { isShippingRequired: false }],
      ['features it on the front page', { showOnFrontpage: 1 }],
      ['takes it off the front page', { showOnFrontpage: -1 }],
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

  describe('product options', () => {
    // As Ecwid returns them, with the fields this connector does not explain.
    const size = {
      type: 'SIZE',
      name: 'Size',
      nameTranslated: { en: 'Size', de: 'Größe' },
      required: true,
      defaultChoice: null,
      choices: [
        { text: 'S', textTranslated: { en: 'S' }, priceModifier: 0, priceModifierType: 'ABSOLUTE', changedTime: 1725523087 },
        { text: 'L', textTranslated: { en: 'L' }, priceModifier: -2.5, priceModifierType: 'ABSOLUTE' },
      ],
    };
    const color = {
      type: 'SWATCHES',
      name: 'Color',
      required: false,
      defaultChoice: 0,
      useImageAsSwatchSelector: false,
      choices: [{ text: 'Orange', hexCodes: ['#FFA500'], priceModifier: 0, priceModifierType: 'PERCENT' }],
    };
    const licence = {
      type: 'RADIO',
      name: 'Licence',
      required: true,
      defaultChoice: 0,
      choices: [
        { text: 'Private', priceModifierType: 'PERCENT', priceModifier: 0 },
        { text: 'Commercial', priceModifierType: 'PERCENT', priceModifier: 25 },
      ],
    };
    const sentOptions = () => {
      expect(requests).toHaveLength(1);
      const [{ method, url, body }] = requests;
      expect(method).toBe('PUT');
      expect(url.pathname).toBe('/api/v3/1003/products/39766764');
      return JSON.parse(body);
    };

    it('reads only what the next write needs, variations included', async () => {
      await run('ecwid_get_product_options', { productId: 39766764 });
      const [req] = requests;
      expect(req.method).toBe('GET');
      expect(req.url.pathname).toBe('/api/v3/1003/products/39766764');
      const fields = req.url.searchParams.get('responseFields')!;
      expect(fields).toMatch(/^id,name,price,options,/);
      expect(fields).toContain('combinations(id,');
    });

    it('sends a 0% and a +25% choice next to the other options, untouched', async () => {
      await run('ecwid_set_product_options', { productId: 39766764, options: [size, color, licence] });
      expect(sentOptions()).toEqual({ options: [size, color, licence] });
    });

    it('asks for the saved options back and never for a change of the variations', async () => {
      await run('ecwid_set_product_options', { productId: 39766764, options: [licence] });
      const query = requests[0].url.searchParams;
      expect([...query.keys()].sort()).toEqual(['responseFields', 'returnItem']);
      expect(query.get('returnItem')).toBe('true');
      expect(query.get('responseFields')).toMatch(/^item\(.*options.*\)$/);
      expect(sentOptions()).not.toHaveProperty('combinations');
    });

    it.each(['TEXTFIELD', 'TEXTAREA', 'DATE', 'FILES'])('sends a %s option without choices', async (type) => {
      await run('ecwid_set_product_options', { productId: 39766764, options: [{ type, name: 'Engraving', required: false }] });
      expect(sentOptions()).toEqual({ options: [{ type, name: 'Engraving', required: false }] });
    });

    it('removes all options only with an explicit empty list', async () => {
      await expect(async () => run('ecwid_set_product_options', { productId: 39766764 })).rejects.toThrow();
      expect(requests).toHaveLength(0);
      await run('ecwid_set_product_options', { productId: 39766764, options: [] });
      expect(sentOptions()).toEqual({ options: [] });
    });

    it('hands on the refusal when a variation uses a removed choice, without a second try', async () => {
      reply = { status: 409, body: { errorCode: 'COMBINATION_CONTAINS_REMOVED_OPTION_VALUE', errorMessage: 'removed value' } };
      await expect(run('ecwid_set_product_options', { productId: 39766764, options: [licence] })).rejects.toThrow();
      expect(requests).toHaveLength(1);
    });
  });

  describe('single product settings', () => {
    it.each([
      [
        'ecwid_set_related_products',
        { productIds: [], relatedCategory: { enabled: true, categoryId: 9691094, productCount: 3 } },
        { relatedProducts: { productIds: [], relatedCategory: { enabled: true, categoryId: 9691094, productCount: 3 } } },
      ],
      ['ecwid_set_product_ribbon', { text: 'New', color: '#F35A66' }, { ribbon: { text: 'New', color: '#F35A66' } }],
      ['ecwid_set_product_pay_what_you_want', { enabled: false }, { nameYourPriceEnabled: false }],
      [
        'ecwid_set_product_pay_what_you_want',
        { enabled: true, suggestedAmounts: [{ value: 20 }, { value: 30 }], defaultAmountIndex: 0 },
        { nameYourPriceEnabled: true, customPriceTiers: [{ value: 20 }, { value: 30 }], priceDefaultTier: 0 },
      ],
      [
        'ecwid_set_eu_guarantee_label',
        { guaranteeYears: 2.5, brand: 'Acme', modelNumber: 'M-1', acknowledged: true, enabled: false },
        { euGuaranteeLabelSettings: { guaranteeYears: 2.5, brand: 'Acme', modelNumber: 'M-1', acknowledged: true, enabled: false } },
      ],
    ])('%s sends its own field and nothing else', async (name, params, body) => {
      await run(name, { productId: 39766764, ...params });
      expect(sent()).toEqual({ method: 'PUT', path: '/products/39766764', body });
    });

    // Ecwid: "when the field is present, all nested fields must be provided".
    it.each(['guaranteeYears', 'brand', 'modelNumber', 'acknowledged', 'enabled'])('refuses a guarantee label without %s', async (missing) => {
      const { [missing]: _left, ...rest } = { guaranteeYears: 3, brand: 'A', modelNumber: 'M', acknowledged: true, enabled: true } as Record<string, unknown>;
      await expect(async () => run('ecwid_set_eu_guarantee_label', { productId: 1, ...rest })).rejects.toThrow();
      expect(requests).toHaveLength(0);
    });

    it.each(['productIds', 'relatedCategory'])('refuses related products without %s', async (missing) => {
      const { [missing]: _left, ...rest } = { productIds: [1], relatedCategory: { enabled: false } } as Record<string, unknown>;
      await expect(async () => run('ecwid_set_related_products', { productId: 1, ...rest })).rejects.toThrow();
      expect(requests).toHaveLength(0);
    });
  });

  it('adds a gallery video with its link in the documented header and in the JSON body', async () => {
    const videoUrl = 'https://www.youtube.com/watch?v=abc123&t=5';
    await run('ecwid_add_product_gallery_video', { productId: 39766764, videoUrl });
    expect(sent()).toEqual({ method: 'POST', path: '/products/39766764/gallery/video', body: { url: videoUrl } });
    expect(requests[0].headers.url).toBe(videoUrl);
    expect(requests[0].headers['content-type']).toBe('application/json;charset=utf-8');
  });

  describe('image files without a public URL', () => {
    it.each([
      ['ecwid_upload_main_product_image_file', { productId: 39766764 }, '/products/39766764/image'],
      ['ecwid_upload_product_gallery_image_file', { productId: 39766764, fileName: 'Side view' }, '/products/39766764/gallery?fileName=Side+view'],
      ['ecwid_upload_category_image_file', { categoryId: 9691094 }, '/categories/9691094/image'],
    ])('%s sends the bytes of the uploaded file and no link', async (name, params, path) => {
      const tool = ecwid.tools.find((t) => t.name === name)!;
      fileUploads.resolveForEngine.mockClear();
      await engine.execute(
        { baseUrl, authType: 'BEARER_TOKEN', authConfig: { token: 'secret_test' }, organizationId: 'org-a' } as any,
        tool.endpointMapping as any,
        { ...params, imageFile: FILE_REF },
      );
      expect(requests).toHaveLength(1);
      const [req] = requests;
      expect(req.method).toBe('POST');
      expect(req.rawUrl.replace('/api/v3/1003', '')).toBe(path);
      expect(req.raw.equals(PNG)).toBe(true);
      expect(req.headers['content-type']).toBe('application/octet-stream');
      // The reference is looked up in the workspace of the connector only.
      expect(fileUploads.resolveForEngine).toHaveBeenCalledWith(FILE_REF, 'org-a');
    });

    it('sends nothing when the reference is unknown in this workspace', async () => {
      fileUploads.resolveForEngine.mockRejectedValueOnce(new Error('unknown or expired'));
      await expect(run('ecwid_upload_main_product_image_file', { productId: 1, imageFile: FILE_REF })).rejects.toThrow('unknown or expired');
      expect(requests).toHaveLength(0);
    });
  });

  describe('categories', () => {
    it('creates one inside another, hidden when asked', async () => {
      const category = { name: 'Lemons', parentId: 9691094, enabled: false, description: '<p>Sour</p>', orderBy: 10 };
      await run('ecwid_create_category', category);
      expect(sent()).toEqual({ method: 'POST', path: '/categories', body: category });
    });

    it.each([
      ['renames', { name: 'Citrus' }],
      ['hides', { enabled: false }],
      ['moves to the top level', { parentId: 0 }],
      ['replaces the HTML description of', { description: '<h2>Citrus</h2><p>Fresh &amp; sour</p>' }],
      ['changes the position of', { orderBy: 20 }],
    ])('%s a category and sends no other field', async (_what, fields) => {
      await run('ecwid_update_category', { categoryId: 9691094, ...fields });
      expect(sent()).toEqual({ method: 'PUT', path: '/categories/9691094', body: fields });
    });

    it('reads and writes the order of the top level, with parent 0 kept', async () => {
      await run('ecwid_get_category_order', { parentCategoryId: 0 });
      expect(sent()).toEqual({ method: 'GET', path: '/categories/sort?parentCategory=0', body: undefined });
      requests = [];
      await run('ecwid_reorder_categories', { parentCategoryId: 0, sortedIds: [172966754, 172786255] });
      expect(sent()).toEqual({ method: 'PUT', path: '/categories/sort?parentCategory=0', body: { sortedIds: [172966754, 172786255] } });
    });

    it('sets the image by externalUrl with an empty body', async () => {
      await run('ecwid_set_category_image', { categoryId: 9691094, imageUrl: 'https://cdn.example.com/a.jpg?w=1&h=2' });
      const [req] = requests;
      expect(req.method).toBe('POST');
      expect(req.url.pathname).toBe('/api/v3/1003/categories/9691094/image');
      expect([...req.url.searchParams]).toEqual([['externalUrl', 'https://cdn.example.com/a.jpg?w=1&h=2']]);
      expect(req.body).toBe('');
      expect(req.headers['content-type']).toBe('application/octet-stream');
    });

    it('deletes exactly the one that was named', async () => {
      await expect(async () => run('ecwid_delete_category', {})).rejects.toThrow();
      expect(requests).toHaveLength(0);
      await run('ecwid_delete_category', { categoryId: 9691094 });
      expect(sent()).toEqual({ method: 'DELETE', path: '/categories/9691094', body: undefined });
    });

    it('lists hidden ones on request', async () => {
      await run('ecwid_list_categories', { parent: 0, includeHidden: true, withSubcategories: true });
      expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({ parent: '0', hidden_categories: 'true', withSubcategories: 'true' });
    });
  });
});
