import { ToolSchemaCache, PreparedToolSchema } from './tool-schema-cache';

const value = (): PreparedToolSchema => ({ shape: {}, outShape: null, annotations: {} });

describe('ToolSchemaCache', () => {
  it('builds once while the inputs stay the same objects', () => {
    const cache = new ToolSchemaCache();
    const params = { type: 'object' };
    const build = jest.fn(value);
    const first = cache.get('t1:0', [params], build);
    expect(cache.get('t1:0', [params], build)).toBe(first);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('builds again when an input is replaced', () => {
    const cache = new ToolSchemaCache();
    const build = jest.fn(value);
    const first = cache.get('t1:0', [{ type: 'object' }], build);
    const second = cache.get('t1:0', [{ type: 'object' }], build);
    expect(second).not.toBe(first);
    expect(build).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(1);
  });

  it('drops the least recently used entry past its capacity', () => {
    const cache = new ToolSchemaCache(2);
    const inputs = [1];
    const a = cache.get('a', inputs, value);
    cache.get('b', inputs, value);
    cache.get('a', inputs, value); // a is now the most recent
    cache.get('c', inputs, value); // evicts b
    expect(cache.size).toBe(2);
    expect(cache.get('a', inputs, value)).toBe(a);
    const build = jest.fn(value);
    cache.get('b', inputs, build);
    expect(build).toHaveBeenCalledTimes(1);
  });
});
