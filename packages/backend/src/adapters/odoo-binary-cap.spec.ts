import { capOdooBinaries, ODOO_BINARY_INLINE_LIMIT, odooModelOfCall } from './odoo-binary-cap';

/** Base64 of `bytes` bytes of a repeating pattern (all base64 characters occur). */
function base64Of(bytes: number): string {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) buf[i] = i % 256;
  return buf.toString('base64');
}

const ODOO_URL = 'https://acme.odoo.example';
const big = base64Of(Math.round(2.25 * 1024 * 1024)); // 3 MB of base64 text
const small = base64Of(75 * 1024); // 100 KB of base64 text

describe('capOdooBinaries', () => {
  it('replaces a 3 MB attachment content with a note and the attachment link', () => {
    expect(big.length).toBe(3 * 1024 * 1024);
    const records = [{ id: 42, name: 'scan.pdf', mimetype: 'application/pdf', datas: big }];
    const out = capOdooBinaries(records, 'odoo', { odooUrl: ODOO_URL, model: 'ir.attachment' });

    // Replaced in place: no copy of the body is made.
    expect(out).toBe(records);
    expect(out[0]).toMatchObject({ id: 42, name: 'scan.pdf', mimetype: 'application/pdf' });
    expect(out[0].datas).toBe(
      '[File content not returned: 2.3 MB (3.0 MB as base64), over the 2.0 MB limit for file content in a ' +
        `tool result. Open or download it in Odoo: ${ODOO_URL}/web/content/42]`,
    );
  });

  it('links a large field of another model by model, id and field', () => {
    const out = capOdooBinaries([{ id: 7, image_1920: big }], 'odoo-jsonrpc', {
      odooUrl: `${ODOO_URL}/`,
      model: 'product.template',
    });
    expect(out[0].image_1920).toContain(`Open or download it in Odoo: ${ODOO_URL}/web/content/product.template/7/image_1920]`);
  });

  it('takes the Odoo address from the JSON-2 base URL', () => {
    const out = capOdooBinaries([{ id: 3, raw: big }], 'odoo', {
      odooUrl: `${ODOO_URL}/json/2`,
      model: 'ir.attachment',
    });
    expect(out[0].raw).toContain(`${ODOO_URL}/web/content/3]`);
  });

  it('keeps a 100 KB field inline and returns the very same value', () => {
    const records = [{ id: 1, name: 'logo.png', datas: small }];
    const out = capOdooBinaries(records, 'odoo', { odooUrl: ODOO_URL, model: 'ir.attachment' });
    expect(out).toBe(records);
    expect(out[0].datas).toBe(small);
  });

  it('keeps a value just at the limit and a large text that is not base64', () => {
    const atLimit = 'A'.repeat(ODOO_BINARY_INLINE_LIMIT);
    const html = `<p>${'Lorem ipsum dolor sit amet. '.repeat(100_000)}</p>`;
    expect(html.length).toBeGreaterThan(ODOO_BINARY_INLINE_LIMIT);
    const records = [{ id: 1, datas: atLimit, body_html: html }];
    expect(capOdooBinaries(records, 'odoo', { odooUrl: ODOO_URL, model: 'mail.message' })).toBe(records);
  });

  it('walks nested records and arrays: JSON-RPC envelope, wrappers and related records', () => {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        length: 2,
        records: [
          { id: 10, name: 'a.pdf', datas: big, thumbnails: [small, big] },
          { id: 11, name: 'b.pdf', datas: small, partner_id: { id: 5, image_128: big } },
          { id: 12, name: 'c.pdf', datas: small },
        ],
      },
    };
    const out = capOdooBinaries(body, 'odoo-jsonrpc', { odooUrl: ODOO_URL, model: 'ir.attachment' });
    const [first, second] = out.result.records as any[];

    // The envelope's request id is not taken for a record id.
    expect(first.datas).toContain(`${ODOO_URL}/web/content/10]`);
    // A large string in an array: a note, no link (no field to point to).
    expect(first.thumbnails[0]).toBe(small);
    expect(first.thumbnails[1]).toMatch(/^\[File content not returned: .*Open the record in Odoo/);
    expect(second.datas).toBe(small);
    // A related record is of another model: a note without a link.
    expect(second.partner_id.id).toBe(5);
    expect(second.partner_id.image_128).toMatch(/^\[File content not returned: .*Open the record in Odoo/);
    expect(second.partner_id.image_128).not.toContain('/web/content/');
    expect(out).toBe(body);
    expect(out.jsonrpc).toBe('2.0');
  });

  it('never puts a user name or password from the Odoo address into the link', () => {
    const out = capOdooBinaries([{ id: 42, datas: big }], 'odoo', {
      odooUrl: 'https://admin:s3cret@acme.odoo.example/',
      model: 'ir.attachment',
    });
    expect(out[0].datas).toContain(`${ODOO_URL}/web/content/42]`);
    expect(out[0].datas).not.toMatch(/admin|s3cret/);
  });

  it('gives no link without a model or a usable Odoo address', () => {
    expect(capOdooBinaries([{ id: 4, datas: big }], 'odoo', { odooUrl: ODOO_URL })[0].datas).not.toContain(
      '/web/content/',
    );
    expect(
      capOdooBinaries([{ id: 4, datas: big }], 'odoo', { odooUrl: '{{ODOO_URL}}', model: 'ir.attachment' })[0].datas,
    ).not.toContain('/web/content/');
  });

  it('caps a base64 string returned as the whole result', () => {
    expect(capOdooBinaries(big, 'odoo', {})).toMatch(/^\[File content not returned: 2\.3 MB/);
  });

  it('leaves the results of other connectors untouched', () => {
    const records = [{ id: 42, datas: big }];
    expect(capOdooBinaries(records, 'printify', { odooUrl: ODOO_URL, model: 'ir.attachment' })).toBe(records);
    expect(capOdooBinaries(records, 'odoo-mcp', { odooUrl: ODOO_URL, model: 'ir.attachment' })).toBe(records);
    expect(capOdooBinaries(records, undefined, { odooUrl: ODOO_URL, model: 'ir.attachment' })).toBe(records);
    expect(records[0].datas).toBe(big);
  });
});

describe('odooModelOfCall', () => {
  it('takes the model argument, else the model of a JSON-2 path', () => {
    expect(odooModelOfCall({ model: 'ir.attachment' }, '/{model}/read')).toBe('ir.attachment');
    expect(odooModelOfCall({}, '/res.partner/search_read')).toBe('res.partner');
    expect(odooModelOfCall({}, '/jsonrpc')).toBeUndefined();
    expect(odooModelOfCall({ model: 'bad model!' }, '/{model}/read')).toBeUndefined();
  });
});
