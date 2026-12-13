import { gzipSync } from 'zlib';
import {
  DOWNLOAD_MAX_LIMIT,
  followDownload,
  hostAllowed,
  parseDelimited,
  validateDownloadConfig,
  type DownloadFollowConfig,
} from './download-follow.util';

const config: DownloadFollowConfig = {
  urlField: 'url',
  compressionField: 'compressionAlgorithm',
  allowedHosts: ['amazonaws.com'],
  offset: '$offset',
  limit: '$limit',
  columns: '$columns',
  filterColumn: '$filterColumn',
  filterValue: '$filterValue',
};

const LINK = 'https://tortuga-prod-na.s3-external-1.amazonaws.com/doc?X-Amz-Signature=abc';
const TSV = 'sku\tasin\tprice\tquantity\nA-1\tB001\t9.99\t3\nA-2\tB002\t19.99\t0\nA-3\tB003\t5.00\t7\n';

function fakeFetch(body: Buffer, contentType = 'text/plain') {
  return jest.fn().mockResolvedValue({ status: 200, headers: { 'content-type': contentType }, body, finalUrl: LINK });
}

describe('followDownload', () => {
  it('gunzips a GZIP document and pages its tab-separated rows', async () => {
    const fetch = fakeFetch(gzipSync(Buffer.from(TSV)));
    const out = await followDownload({ url: LINK, compressionAlgorithm: 'GZIP' }, config, { limit: 2 }, fetch as any);
    expect(fetch).toHaveBeenCalledWith(LINK, expect.objectContaining({ maxBytes: expect.any(Number) }));
    // No connector credentials: only the URL and the limits are passed.
    expect(Object.keys(fetch.mock.calls[0][1])).toEqual(['maxBytes', 'timeoutMs']);
    expect(out).toMatchObject({
      format: 'tsv',
      columns: ['sku', 'asin', 'price', 'quantity'],
      totalRows: 3,
      matchedRows: 3,
      returned: 2,
      nextOffset: 2,
      rows: [
        { sku: 'A-1', asin: 'B001', price: '9.99', quantity: '3' },
        { sku: 'A-2', asin: 'B002', price: '19.99', quantity: '0' },
      ],
    });
  });

  it('detects gzip by its magic bytes when the marker is missing', async () => {
    const out = await followDownload({ url: LINK }, config, {}, fakeFetch(gzipSync(Buffer.from(TSV))) as any);
    expect(out.totalRows).toBe(3);
  });

  it('filters by a column (case-insensitive, several values) and picks columns', async () => {
    const out = await followDownload(
      { url: LINK },
      config,
      { filterColumn: 'SKU', filterValue: 'a-1, A-3', columns: 'sku,quantity', offset: 0 },
      fakeFetch(Buffer.from(TSV)) as any,
    );
    expect(out).toMatchObject({
      matchedRows: 2,
      nextOffset: null,
      rows: [
        { sku: 'A-1', quantity: '3' },
        { sku: 'A-3', quantity: '7' },
      ],
    });
  });

  it('names the columns when a filter or column does not exist', async () => {
    await expect(
      followDownload({ url: LINK }, config, { filterColumn: 'seller-sku', filterValue: 'x' }, fakeFetch(Buffer.from(TSV)) as any),
    ).rejects.toThrow(/Columns: sku, asin, price, quantity/);
    await expect(
      followDownload({ url: LINK }, config, { columns: 'nope' }, fakeFetch(Buffer.from(TSV)) as any),
    ).rejects.toThrow(/Columns not in this file: nope/);
  });

  it('filters a tab-separated report that quotes every field', async () => {
    // The FBA inventory ledger wraps each field in double quotes.
    const quoted =
      '"Date"\t"FNSKU"\t"Title"\t"Quantity"\n' +
      '"12/01/2026"\t"X001"\t"Mug ""XL"""\t"4"\n' +
      '"12/01/2026"\t"X002"\t"Cup"\t"2"\n';
    const out = await followDownload(
      { url: LINK },
      config,
      { filterColumn: 'FNSKU', filterValue: 'X001' },
      fakeFetch(Buffer.from(quoted)) as any,
    );
    expect(out).toMatchObject({
      format: 'tsv',
      columns: ['Date', 'FNSKU', 'Title', 'Quantity'],
      matchedRows: 1,
      rows: [{ Date: '12/01/2026', FNSKU: 'X001', Title: 'Mug "XL"', Quantity: '4' }],
    });
  });

  it('caps the page size', async () => {
    const out = await followDownload({ url: LINK }, config, { limit: 100000 }, fakeFetch(Buffer.from(TSV)) as any);
    expect(out.returned).toBe(3);
    expect(DOWNLOAD_MAX_LIMIT).toBe(500);
  });

  it('returns a JSON document whole', async () => {
    const out = await followDownload({ url: LINK }, config, {}, fakeFetch(Buffer.from('{"a":[1,2]}'), 'application/json') as any);
    expect(out).toEqual({ format: 'json', sizeBytes: 11, data: { a: [1, 2] } });
  });

  it('decodes a Cp1252 document', async () => {
    const latin = Buffer.from([0x73, 0x6b, 0x75, 0x0a, 0x43, 0x61, 0x66, 0xe9, 0x0a]); // "sku\nCafé\n"
    const out = await followDownload({ url: LINK }, { ...config, format: 'tsv' }, {}, fakeFetch(latin, 'text/plain;charset=Cp1252') as any);
    expect(out.rows).toEqual([{ sku: 'Café' }]);
  });

  it('refuses links that are not https or not on an allowed host', async () => {
    const fetch = fakeFetch(Buffer.from(TSV));
    await expect(followDownload({ url: 'http://x.amazonaws.com/a' }, config, {}, fetch as any)).rejects.toThrow(/not https/);
    await expect(followDownload({ url: 'https://evil.example/a' }, config, {}, fetch as any)).rejects.toThrow(/does not allow/);
    await expect(followDownload({ url: 'https://amazonaws.com.evil.example/a' }, config, {}, fetch as any)).rejects.toThrow(/does not allow/);
    await expect(followDownload({}, config, {}, fetch as any)).rejects.toThrow(/no download link/);
    expect(fetch).not.toHaveBeenCalled();
  });

  // Compressing and inflating tens of MB takes several seconds on a busy CI
  // runner, so this test gets its own timeout. 40 MB is enough to pass the cap.
  it('stops a gzip bomb at the decompressed cap', async () => {
    const bomb = gzipSync(Buffer.alloc(40 * 1024 * 1024, 0x41));
    await expect(followDownload({ url: LINK }, config, {}, fakeFetch(bomb) as any)).rejects.toThrow(/larger than 32 MB/);
  }, 30_000);
});

describe('followDownload with source "body"', () => {
  const bodyConfig: DownloadFollowConfig = {
    source: 'body',
    format: 'tsv',
    offset: '$offset',
    limit: '$limit',
    columns: '$columns',
    filterColumn: '$filterColumn',
    filterValue: '$filterValue',
  };
  /** A file as the REST engine hands it over (binary-response.util). */
  const binary = (buf: Buffer, contentType = 'application/octet-stream') => ({
    __amcpBinary: 1,
    contentType,
    bytes: buf.length,
    base64: buf.toString('base64'),
  });

  it('gunzips a gzipped TSV response body and pages its rows, without fetching anything', async () => {
    const fetch = fakeFetch(Buffer.from('unused'));
    const out = await followDownload(binary(gzipSync(Buffer.from(TSV))), bodyConfig, { offset: 1, limit: 1 }, fetch as any);
    expect(fetch).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      format: 'tsv',
      columns: ['sku', 'asin', 'price', 'quantity'],
      totalRows: 3,
      offset: 1,
      returned: 1,
      nextOffset: 2,
      rows: [{ sku: 'A-2', asin: 'B002', price: '19.99', quantity: '0' }],
    });
  });

  it('filters and picks columns like a followed link', async () => {
    const out = await followDownload(
      binary(gzipSync(Buffer.from(TSV))),
      bodyConfig,
      { filterColumn: 'sku', filterValue: 'a-3', columns: 'sku,price' },
    );
    expect(out.rows).toEqual([{ sku: 'A-3', price: '5.00' }]);
  });

  it('reads a body that is not gzipped: a text string, or bytes', async () => {
    // A TSV body arrives as text when it was not compressed (or the HTTP
    // layer already inflated it).
    expect(await followDownload(TSV, bodyConfig, {})).toMatchObject({ totalRows: 3 });
    expect(await followDownload(binary(Buffer.from(TSV)), bodyConfig, {})).toMatchObject({ totalRows: 3 });
  });

  it('returns a parsed JSON answer as data', async () => {
    expect(await followDownload({ a: 1 }, bodyConfig, {})).toEqual({ format: 'json', data: { a: 1 } });
  });

  it('refuses an empty body and invalid gzip', async () => {
    await expect(followDownload(undefined, bodyConfig, {})).rejects.toThrow(/empty body/);
    const broken = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08]), Buffer.from('not really gzip')]);
    await expect(followDownload(binary(broken), bodyConfig, {})).rejects.toThrow(/not valid gzip/);
  });

  it('caps the size before and after decompression', async () => {
    const tooBig = binary(Buffer.alloc(26 * 1024 * 1024, 0x41));
    await expect(followDownload(tooBig, bodyConfig, {})).rejects.toThrow(/larger than 25 MB/);
    const bomb = binary(gzipSync(Buffer.alloc(40 * 1024 * 1024, 0x41)));
    await expect(followDownload(bomb, bodyConfig, {})).rejects.toThrow(/larger than 32 MB/);
  }, 30_000);
});

describe('download helpers', () => {
  it('matches hosts and their subdomains only', () => {
    expect(hostAllowed('tortuga-prod-eu.s3-eu-west-1.amazonaws.com', ['amazonaws.com'])).toBe(true);
    expect(hostAllowed('amazonaws.com', ['.amazonaws.com'])).toBe(true);
    expect(hostAllowed('notamazonaws.com', ['amazonaws.com'])).toBe(false);
  });

  it('parses quoted CSV', () => {
    expect(parseDelimited('a,b\n"x, y","say ""hi"""\r\n', ',')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
    ]);
  });

  it('strips the quotes around tab-separated fields only when a field is wrapped', () => {
    expect(parseDelimited('"a"\tb\t"say ""hi"""\t"\t""\n', '\t')).toEqual([['a', 'b', 'say "hi"', '"', '']]);
    expect(parseDelimited('12" pipe\tx\n', '\t')).toEqual([['12" pipe', 'x']]);
  });

  it('validates the stored block', () => {
    expect(validateDownloadConfig(config)).toBeNull();
    expect(validateDownloadConfig({ urlField: 'url' })).toMatch(/allowedHosts/);
    expect(validateDownloadConfig({ urlField: 'url', allowedHosts: ['a'], format: 'xml' })).toMatch(/format/);
    // A body source has no link to check.
    expect(validateDownloadConfig({ source: 'body' })).toBeNull();
    expect(validateDownloadConfig({ source: 'body', format: 'xml' })).toMatch(/format/);
    expect(validateDownloadConfig({ source: 'file' })).toMatch(/source/);
    expect(validateDownloadConfig({ source: 'link' })).toMatch(/urlField/);
  });
});
