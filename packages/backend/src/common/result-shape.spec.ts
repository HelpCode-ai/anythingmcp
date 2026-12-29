import { TABLE_MIN_ROWS, TABULAR_SHARE_MAX_CHARS, isTable, tabularShare } from './result-shape';

const share = (value: unknown) => tabularShare(value, (JSON.stringify(value) ?? '').length);

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: i, name: `Customer ${i}`, city: 'Freiburg', amount: i * 1.5, note: null }));

describe('isTable', () => {
  it('takes rows with the same flat fields', () => {
    expect(isTable(rows(TABLE_MIN_ROWS))).toBe(true);
  });

  it('needs a minimum number of rows', () => {
    expect(isTable(rows(TABLE_MIN_ROWS - 1))).toBe(false);
    expect(isTable([])).toBe(false);
  });

  it('refuses a row with another field, a missing field or a renamed one', () => {
    expect(isTable([...rows(5), { id: 9, name: 'x', city: 'y', amount: 1, note: null, extra: 1 }])).toBe(false);
    expect(isTable([...rows(5), { id: 9, name: 'x', city: 'y', amount: 1 }])).toBe(false);
    expect(isTable([...rows(5), { id: 9, name: 'x', town: 'y', amount: 1, note: null }])).toBe(false);
  });

  it('refuses a field that holds a list or an object', () => {
    // An Odoo many2one arrives as [id, name]: the row is not flat.
    expect(isTable(Array.from({ length: 6 }, (_, i) => ({ id: i, partner_id: [i, 'Customer'] })))).toBe(false);
    expect(isTable(Array.from({ length: 6 }, (_, i) => ({ id: i, address: { city: 'Basel' } })))).toBe(false);
  });

  it('refuses lists of scalars, of lists and of empty objects', () => {
    expect(isTable([1, 2, 3, 4, 5, 6])).toBe(false);
    expect(isTable([[1], [2], [3], [4], [5]])).toBe(false);
    expect(isTable([{}, {}, {}, {}, {}])).toBe(false);
    expect(isTable([null, null, null, null, null])).toBe(false);
  });

  it('counts a Date as a scalar, as a database row holds one', () => {
    expect(isTable(Array.from({ length: 5 }, (_, i) => ({ id: i, created: new Date(0) })))).toBe(true);
  });

  it('reads a field JSON leaves out as missing', () => {
    const list: unknown[] = Array.from({ length: 5 }, (_, i) => ({ id: i, note: 'x' }));
    expect(isTable([...list, { id: 9, note: undefined }])).toBe(false);
    expect(isTable(Array.from({ length: 5 }, (_, i) => ({ id: i, gone: undefined })))).toBe(true);
  });

  it('does not take an inherited field for an own one', () => {
    const inherited = Object.create({ name: 'x' }) as Record<string, unknown>;
    inherited.id = 1;
    inherited.other = 2;
    expect(isTable([...Array.from({ length: 5 }, (_, i) => ({ id: i, name: 'x' })), inherited])).toBe(false);
  });
});

describe('tabularShare', () => {
  it('is 1 for a bare table and close to 1 for a table in an envelope', () => {
    expect(share(rows(50))).toBe(1);
    const wrapped = share({ rowCount: 50, rows: rows(50) });
    expect(wrapped).toBeGreaterThan(0.95);
    expect(wrapped).toBeLessThanOrEqual(1);
  });

  it('is 0 for nested records, a single record and scalars', () => {
    expect(share(Array.from({ length: 20 }, (_, i) => ({ id: i, owner: { login: 'a' }, tags: ['x'] })))).toBe(0);
    expect(share({ id: 5, name: 'ACME', address: { city: 'Milano' } })).toBe(0);
    expect(share('plain text')).toBe(0);
    expect(share(42)).toBe(0);
    expect(share(null)).toBe(0);
  });

  it('counts only the table part of a mixed result', () => {
    const value = { meta: { note: 'x'.repeat(2000) }, items: rows(20) };
    const expected = JSON.stringify(value.items).length / JSON.stringify(value).length;
    expect(share(value)).toBeCloseTo(expected, 2);
  });

  it('finds tables inside the records of a list', () => {
    // Orders with line items: each order's lines are a table of their own.
    const orders = Array.from({ length: 3 }, (_, o) => ({ id: o, lines: rows(10) }));
    expect(share(orders)).toBeGreaterThan(0.9);
  });

  it('ignores tables nested deeper than it looks', () => {
    let value: unknown = rows(10);
    for (let i = 0; i < 12; i++) value = { next: value };
    expect(share(value)).toBe(0);
  });

  it('does not measure a result over the size limit, or one without a size', () => {
    expect(tabularShare(rows(10), TABULAR_SHARE_MAX_CHARS + 1)).toBeUndefined();
    expect(tabularShare(rows(10), 0)).toBeUndefined();
    expect(tabularShare(rows(10), Number.NaN)).toBeUndefined();
  });

  it('gives no number when a row cannot be written as JSON', () => {
    const value = Array.from({ length: 5 }, (_, i) => ({ id: BigInt(i) }));
    expect(tabularShare(value, 100)).toBeUndefined();
  });

  it('ends on a result that contains itself', () => {
    const loop: Record<string, unknown> = { rows: rows(5) };
    loop.self = loop;
    expect(tabularShare(loop, 10_000)).toEqual(expect.any(Number));
  });

  it('never returns more than 1', () => {
    expect(tabularShare(rows(50), 10)).toBe(1);
  });
});
