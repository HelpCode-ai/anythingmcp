import { OpenApiParser } from './openapi.parser';
import {
  OFF_THREAD_MIN_CHARS,
  OFF_THREAD_MIN_OPERATIONS,
  shouldParseOffThread,
} from './openapi-parse-offthread';

/** An OpenAPI 3.0 document with `ops` operations and shared, nested component schemas. */
function bigSpec(ops: number, schemas = 300): Record<string, any> {
  const components: Record<string, any> = { schemas: {} };
  for (let s = 0; s < schemas; s++) {
    const props: Record<string, unknown> = {};
    for (let p = 0; p < 15; p++) {
      props[`field${p}`] = { type: p % 3 ? 'string' : 'integer', description: `Field ${p} of schema ${s}` };
    }
    props.child = { $ref: `#/components/schemas/S${(s + 1) % schemas}Leaf` };
    props.items = { type: 'array', items: { $ref: `#/components/schemas/S${(s + 7) % schemas}Leaf` } };
    components.schemas[`S${s}`] = { type: 'object', properties: props, required: ['field0'] };
    components.schemas[`S${s}Leaf`] = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        ref: { $ref: `#/components/schemas/S${(s + 3) % schemas}Tiny` },
      },
    };
    components.schemas[`S${s}Tiny`] = { type: 'object', properties: { code: { type: 'string', enum: ['a', 'b', 'c'] } } };
  }
  const paths: Record<string, any> = {};
  for (let i = 0; i < ops; i++) {
    const path = `/resource${Math.floor(i / 4)}/{id}/sub${i % 4}`;
    paths[path] = paths[path] || {};
    const method = ['get', 'post', 'put', 'delete'][i % 4];
    paths[path][method] = {
      operationId: `op${i}`,
      summary: `Operation ${i}`,
      description: `Does thing ${i}`,
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer' } },
      ],
      ...(method === 'post' || method === 'put'
        ? { requestBody: { content: { 'application/json': { schema: { $ref: `#/components/schemas/S${i % schemas}` } } } } }
        : {}),
      responses: {
        '200': {
          description: 'ok',
          content: { 'application/json': { schema: { $ref: `#/components/schemas/S${(i + 11) % schemas}` } } },
        },
      },
    };
  }
  return {
    openapi: '3.0.3',
    info: { title: 'Big', version: '1' },
    servers: [{ url: 'https://api.example.com' }],
    paths,
    components,
  };
}

/** Runs `fn` while a 5 ms interval timer measures the longest gap between its ticks. */
async function longestStall<T>(fn: () => Promise<T>): Promise<{ result: T; maxGapMs: number; ticks: number }> {
  let maxGapMs = 0;
  let ticks = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
    ticks++;
  }, 5);
  try {
    const result = await fn();
    maxGapMs = Math.max(maxGapMs, Date.now() - last);
    return { result, maxGapMs, ticks };
  } finally {
    clearInterval(timer);
  }
}

describe('OpenAPI parsing off the event loop', () => {
  describe('shouldParseOffThread', () => {
    it('keeps small specs on the main thread', () => {
      expect(shouldParseOffThread(bigSpec(OFF_THREAD_MIN_OPERATIONS - 1))).toBe(false);
      expect(shouldParseOffThread('x'.repeat(OFF_THREAD_MIN_CHARS - 1))).toBe(false);
      expect(shouldParseOffThread({ openapi: '3.0.0' })).toBe(false);
      expect(shouldParseOffThread(null as unknown as string)).toBe(false);
    });

    it('sends large specs to a worker, by operation count or by text length', () => {
      expect(shouldParseOffThread(bigSpec(OFF_THREAD_MIN_OPERATIONS))).toBe(true);
      expect(shouldParseOffThread('x'.repeat(OFF_THREAD_MIN_CHARS))).toBe(true);
    });
  });

  describe('a 1,288-operation spec', () => {
    const spec = bigSpec(1288);
    const text = JSON.stringify(spec);
    const parser = new OpenApiParser();

    it('gives the same tools and healthcheck path as parsing on the main thread', async () => {
      const onThread = await parser.parseSpecInProcess(JSON.parse(text));
      const offThread = await parser.parseSpec(JSON.parse(text));
      const fromText = await parser.parseSpec(text);

      expect(onThread.tools).toHaveLength(1288);
      expect(offThread).toEqual(onThread);
      expect(fromText).toEqual(onThread);
    }, 120_000);

    it('keeps the event loop free while it parses', async () => {
      // Warm the worker path (first ts-node compile), then measure both ways.
      await parser.parseSpec(JSON.parse(text));
      const inline = await longestStall(() => parser.parseSpecInProcess(JSON.parse(text)));
      const worker = await longestStall(() => parser.parseSpec(JSON.parse(text)));

      expect(worker.result.tools).toHaveLength(1288);
      // On the main thread the timer cannot fire during the parse at all.
      expect(inline.maxGapMs).toBeGreaterThan(200);
      // On the worker it keeps firing; the longest gap is the result arriving.
      expect(worker.maxGapMs).toBeLessThan(inline.maxGapMs / 2);
      expect(worker.ticks).toBeGreaterThan(5);
    }, 120_000);

    it('reports a broken large spec with the same message as on the main thread', async () => {
      const broken = JSON.parse(text);
      broken.paths['/resource0/{id}/sub0'].get.responses = 'not an object';
      const message = (p: Promise<unknown>) => p.then(() => 'no error', (e: Error) => e.message);

      const onThread = await message(parser.parseSpecInProcess(JSON.parse(JSON.stringify(broken))));
      const offThread = await message(parser.parseSpec(broken));

      expect(onThread).not.toBe('no error');
      expect(offThread).toBe(onThread);
    }, 120_000);
  });
});
