import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

const fetchOutbound = jest.fn();
jest.mock('../../common/outbound-fetch.util', () => ({
  ...jest.requireActual('../../common/outbound-fetch.util'),
  fetchOutbound: (...args: unknown[]) => fetchOutbound(...args),
}));

import { RestEngine } from './rest.engine';

/**
 * `endpointMapping.download` end to end: the API call goes out with the
 * connector's auth, the link it returns is fetched without it, and the tool
 * answers with parsed rows (Libredesk #268, Amazon report documents).
 */
describe('RestEngine endpointMapping.download', () => {
  const LINK = 'https://tortuga-prod-na.s3-external-1.amazonaws.com/doc?X-Amz-Signature=abc';
  let server: Server;
  let baseUrl: string;
  const seenAuth: Array<string | undefined> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seenAuth.push(req.headers['x-api-key'] as string | undefined);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ reportDocumentId: 'DOC1', url: LINK, compressionAlgorithm: 'GZIP' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('fetches the returned link without credentials and returns rows', async () => {
    fetchOutbound.mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: gzipSync('sku\tqty\nA\t1\nB\t2\n'),
      finalUrl: LINK,
    });
    const engine = new RestEngine({} as any, {} as any);
    const body = await engine.execute(
      { baseUrl, authType: 'API_KEY', authConfig: { headerName: 'x-api-key', apiKey: 'secret-key' } },
      {
        method: 'GET',
        path: '/reports/2021-06-30/documents/{reportDocumentId}',
        download: {
          urlField: 'url',
          compressionField: 'compressionAlgorithm',
          allowedHosts: ['amazonaws.com'],
          filterColumn: '$filterColumn',
          filterValue: '$filterValue',
        },
      },
      { reportDocumentId: 'DOC1', filterColumn: 'sku', filterValue: 'B' },
    );
    expect(seenAuth).toEqual(['secret-key']);
    expect(fetchOutbound).toHaveBeenCalledTimes(1);
    expect(fetchOutbound.mock.calls[0][0]).toBe(LINK);
    expect(JSON.stringify(fetchOutbound.mock.calls[0][1])).not.toContain('secret-key');
    expect(body).toMatchObject({ format: 'tsv', totalRows: 2, matchedRows: 1, rows: [{ sku: 'B', qty: '2' }] });
  });

  it('leaves tools without the block unchanged', async () => {
    fetchOutbound.mockClear();
    const engine = new RestEngine({} as any, {} as any);
    const body = await engine.execute({ baseUrl, authType: 'NONE' }, { method: 'GET', path: '/x' }, {});
    expect(body).toEqual({ reportDocumentId: 'DOC1', url: LINK, compressionAlgorithm: 'GZIP' });
    expect(fetchOutbound).not.toHaveBeenCalled();
  });
});

/**
 * `download.source: "body"`: the authenticated call answers with the file
 * itself (eBay's Promoted Listings report, a gzipped TSV).
 */
describe('RestEngine endpointMapping.download with source "body"', () => {
  let server: Server;
  let baseUrl: string;
  const seenAuth: Array<string | undefined> = [];
  const TSV = 'listing_id\timpressions\tclicks\tad_fees\n1001\t500\t7\t1.20\n1002\t90\t1\t0.30\n';

  beforeAll(async () => {
    server = createServer((req, res) => {
      seenAuth.push(req.headers.authorization as string | undefined);
      if (req.url === '/sell/marketing/v1/ad_report/R1') {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(gzipSync(TSV));
      } else {
        res.setHeader('Content-Type', 'text/tab-separated-values');
        res.end(TSV);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const download = { source: 'body', format: 'tsv', offset: '$offset', limit: '$limit' };

  it('parses the gzipped body of the authenticated call into rows, fetching no link', async () => {
    fetchOutbound.mockClear();
    const engine = new RestEngine({} as any, {} as any);
    const body = await engine.execute(
      { baseUrl, authType: 'BEARER_TOKEN', authConfig: { token: 'user-token' } },
      { method: 'GET', path: '/sell/marketing/v1/ad_report/{report_id}', download },
      { report_id: 'R1', limit: 1 },
    );
    expect(seenAuth.at(-1)).toBe('Bearer user-token');
    expect(fetchOutbound).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      format: 'tsv',
      columns: ['listing_id', 'impressions', 'clicks', 'ad_fees'],
      totalRows: 2,
      returned: 1,
      nextOffset: 1,
      rows: [{ listing_id: '1001', impressions: '500', clicks: '7', ad_fees: '1.20' }],
    });
  });

  it('parses a plain-text body the same way', async () => {
    const engine = new RestEngine({} as any, {} as any);
    const body = await engine.execute(
      { baseUrl, authType: 'NONE' },
      { method: 'GET', path: '/plain', download },
      { offset: 1 },
    );
    expect(body).toMatchObject({ totalRows: 2, rows: [{ listing_id: '1002', ad_fees: '0.30' }] });
  });
});
