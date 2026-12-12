import axios from 'axios';
import * as adapter from './bookstack.json';
import { describeAdapterEnvVars } from '../env-var-meta';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';

/**
 * Two layers for the BookStack adapter (read-only):
 *
 *   1. Static: always runs. Pins the `Authorization: Token ...` header, the
 *      URL variable, every tool's method, path and query parameters, and that
 *      the connector is read-only. Checked against the BookStack API docs
 *      (https://demo.bookstackapp.com/api/docs).
 *
 *   2. Live: skipped unless RUN_BOOKSTACK_LIVE=1 with BOOKSTACK_URL and
 *      BOOKSTACK_API_TOKEN (token_id:token_secret) set. Only GET requests.
 *
 *        RUN_BOOKSTACK_LIVE=1 BOOKSTACK_URL=http://localhost:6875 \
 *          BOOKSTACK_API_TOKEN=token_id:token_secret \
 *          npx jest src/adapters/intl/bookstack.live.spec.ts
 */

type Tool = {
  name: string;
  description: string;
  parameters: { properties?: Record<string, unknown>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
  };
  annotations?: Record<string, unknown>;
};

const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  unlisted?: boolean;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean }>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: {
    baseUrl: string;
    authType: string;
    authConfig: Record<string, string>;
    healthcheckPath?: string;
  };
  tools: Tool[];
};

const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

const annotationsOf = (t: Tool) =>
  deriveToolAnnotations({
    name: t.name,
    connectorType: 'REST',
    endpointMapping: t.endpointMapping,
    annotations: t.annotations,
  });

describe('bookstack adapter: static spec conformance', () => {
  it('is an intl connector with a Token Authorization header and a URL variable', () => {
    expect(a.unlisted).toBeUndefined();
    expect(a.slug).toBe('bookstack');
    expect(a.region).toBe('intl');
    expect(a.connector.baseUrl).toBe('{{BOOKSTACK_URL}}/api');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({
      headerName: 'Authorization',
      apiKey: 'Token {{BOOKSTACK_API_TOKEN}}',
    });
    expect(a.requiredEnvVars).toEqual(['BOOKSTACK_URL', 'BOOKSTACK_API_TOKEN']);
  });

  it('validates the URL and token variables', () => {
    const url = new RegExp(a.envVarMeta.BOOKSTACK_URL.pattern!);
    expect(url.test('https://docs.example.com')).toBe(true);
    expect(url.test('http://192.168.1.10:6875')).toBe(true);
    expect(url.test('https://docs.example.com/')).toBe(false);
    expect(url.test('https://docs.example.com/api')).toBe(false);
    const token = new RegExp(a.envVarMeta.BOOKSTACK_API_TOKEN.pattern!);
    expect(token.test('abc123:def456')).toBe(true);
    expect(token.test('abc123')).toBe(false);
    expect(token.test('Token abc:def')).toBe(false);
    const described = describeAdapterEnvVars(a as never);
    expect(described.find((d) => d.name === 'BOOKSTACK_URL')!.kind).toBe('address');
    expect(described.find((d) => d.name === 'BOOKSTACK_API_TOKEN')!.secret).toBe(true);
  });

  it('probes get_system and health-checks /system', () => {
    expect(a.probe).toEqual({ tool: 'bookstack_get_system' });
    expect(a.connector.healthcheckPath).toBe('/system');
  });

  it('exposes exactly the five read-only tools, prefixed bookstack_', () => {
    expect(a.tools.map((t) => t.name)).toEqual([
      'bookstack_get_system',
      'bookstack_search',
      'bookstack_list_books',
      'bookstack_get_book',
      'bookstack_get_page',
    ]);
    for (const t of a.tools) {
      expect(t.name).toMatch(/^bookstack_[a-z_]+$/);
      expect(t.endpointMapping.method).toBe('GET');
      expect(annotationsOf(t).readOnlyHint).toBe(true);
      expect(t.description.length).toBeGreaterThan(40);
    }
  });

  it('maps every tool to its BookStack path and query parameters', () => {
    expect(tool('bookstack_get_system').endpointMapping.path).toBe('/system');
    expect(tool('bookstack_search').endpointMapping).toMatchObject({
      path: '/search',
      queryParams: { query: '$query', page: '$page', count: '$count' },
    });
    expect(tool('bookstack_search').parameters.required).toEqual(['query']);
    expect(tool('bookstack_list_books').endpointMapping).toMatchObject({
      path: '/books',
      queryParams: {
        count: '$count',
        offset: '$offset',
        sort: '$sort',
        'filter[name]': '$name',
        'filter[name:like]': '$name_like',
      },
    });
    expect(tool('bookstack_get_book').endpointMapping.path).toBe('/books/{id}');
    expect(tool('bookstack_get_book').parameters.required).toEqual(['id']);
    expect(tool('bookstack_get_page').endpointMapping.path).toBe('/pages/{id}');
    expect(tool('bookstack_get_page').parameters.required).toEqual(['id']);
  });

  it('writes no em dashes and only mentions tools that exist', () => {
    expect(JSON.stringify(adapter)).not.toMatch(/[–—]/);
    const names = new Set(a.tools.map((t) => t.name));
    const mentioned = [...JSON.stringify(adapter).matchAll(/\bbookstack_[a-z_]+/g)].map((m) => m[0]);
    for (const name of mentioned) expect(names).toContain(name);
  });
});

const live =
  process.env.RUN_BOOKSTACK_LIVE === '1' &&
  process.env.BOOKSTACK_URL &&
  process.env.BOOKSTACK_API_TOKEN
    ? describe
    : describe.skip;

live('bookstack adapter: live (read-only)', () => {
  const base = `${(process.env.BOOKSTACK_URL ?? '').replace(/\/$/, '')}/api`;
  const get = (path: string, params?: Record<string, unknown>) =>
    axios.get(`${base}${path}`, {
      headers: {
        Authorization: `Token ${process.env.BOOKSTACK_API_TOKEN}`,
        Accept: 'application/json',
      },
      params,
      timeout: 20000,
      validateStatus: () => true,
    });

  it('reads system info', async () => {
    const res = await get('/system');
    expect(res.status).toBe(200);
    expect(typeof res.data.version).toBe('string');
  }, 30000);

  it('lists books with count, offset and sort', async () => {
    const res = await get('/books', { count: 5, offset: 0, sort: '-updated_at' });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.data.data)).toBe(true);
    expect(typeof res.data.total).toBe('number');
  }, 30000);

  it('applies the name LIKE filter', async () => {
    const res = await get('/books', { 'filter[name:like]': '%zzz-no-such-book%' });
    expect(res.status).toBe(200);
    expect(res.data.data).toEqual([]);
  }, 30000);

  it('searches with paging parameters', async () => {
    const res = await get('/search', { query: 'a', page: 1, count: 5 });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.data.data)).toBe(true);
  }, 30000);

  it('reads the first book and its first page when content exists', async () => {
    const books = await get('/books', { count: 1 });
    const book = books.data?.data?.[0];
    if (!book) return;
    const bookRes = await get(`/books/${book.id}`);
    expect(bookRes.status).toBe(200);
    expect(bookRes.data.id).toBe(book.id);
    const page = (bookRes.data.contents ?? []).find((c: { type: string }) => c.type === 'page');
    if (!page) return;
    const pageRes = await get(`/pages/${page.id}`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.data.id).toBe(page.id);
    expect(typeof pageRes.data.html).toBe('string');
  }, 60000);

  it('answers 404 for a missing page', async () => {
    const res = await get('/pages/999999999');
    expect(res.status).toBe(404);
  }, 30000);
});
