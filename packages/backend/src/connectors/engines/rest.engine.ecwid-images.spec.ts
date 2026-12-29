import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import ecwid from '../../adapters/intl/ecwid.json';
import { RestEngine } from './rest.engine';

/**
 * The two image tools of the Ecwid connector, sent by the real engine to a
 * local server. Ecwid itself is never called: this proves the request on the
 * wire (method, path, query, headers, no body), not Ecwid's answer to it.
 */
describe('Ecwid: images of an existing product', () => {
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
    return engine.execute(
      { baseUrl, authType: 'BEARER_TOKEN', authConfig: { token: 'secret_test' } } as any,
      tool.endpointMapping as any,
      params,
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
});
