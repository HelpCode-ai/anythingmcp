import * as adapter from './open-library.json';

/**
 * Open Library public catalog API (https://openlibrary.org/developers/api), no key, read-only.
 * Identified clients (User-Agent with a contact) get about 3 requests a second; no bulk harvesting.
 * Live part (keyless, four calls): RUN_OPEN_LIBRARY_LIVE=1 npx jest src/adapters/intl/open-library
 */

type Prop = { type?: string; default?: unknown; pattern?: string; enum?: unknown[]; items?: { type?: string; enum?: unknown[] } };
type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  annotations?: { readOnlyHint?: boolean };
  parameters?: { properties?: Record<string, Prop>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, unknown>; bodyMapping?: unknown; headers?: Record<string, unknown>; timeoutMs?: number };
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  icon: string;
  category: string;
  aliases?: string[];
  description: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta?: Record<string, { secret?: boolean; kind?: string; pattern?: string }>;
  verifyHints?: Record<string, unknown>;
  probe?: { tool: string; params?: Record<string, unknown> };
  instructions: string;
  connector: { type: string; baseUrl: string; authType: string; authConfig?: Record<string, unknown>; headers?: Record<string, string>; config?: Record<string, unknown> };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};
// Every argument a tool reads: {path} segments and "$arg" values in query, body and headers.
const used = (t: Tool) => {
  const m = t.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/\{(\w+)\}/g)) out.add(p);
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.startsWith('$') && !v.includes('${')) out.add(v.slice(1));
      for (const [, p] of v.matchAll(/\$\{(\w+)\}/g)) out.add(p);
    } else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  walk(m.headers ?? {});
  return out;
};
const SLUG = 'open-library';
const REGION = 'intl';
const BASE = 'https://openlibrary.org';
const PREFIX = 'open_library_';
const ENV_VARS: string[] = [];
// Tools installed switched off.
const OFF: string[] = [];
// name: [method, path, required arguments]
const TOOLS: Record<string, [string, string, string[]]> = {
  open_library_search_books: ['GET', '/search.json', []],
  open_library_search_authors: ['GET', '/search/authors.json', ['q']],
  open_library_get_work: ['GET', '/works/{work_id}.json', ['work_id']],
  open_library_get_work_editions: ['GET', '/works/{work_id}/editions.json', ['work_id']],
  open_library_get_edition: ['GET', '/books/{edition_id}.json', ['edition_id']],
  open_library_get_edition_by_isbn: ['GET', '/isbn/{isbn}.json', ['isbn']],
  open_library_get_author: ['GET', '/authors/{author_id}.json', ['author_id']],
  open_library_get_author_works: ['GET', '/authors/{author_id}/works.json', ['author_id']],
  open_library_get_subject: ['GET', '/subjects/{subject}.json', ['subject']],
};

describe('open-library adapter: static spec conformance', () => {
  it('has the expected envelope and authentication', () => {
    expect(a.slug).toBe(SLUG);
    expect(a.region).toBe(REGION);
    expect(a.icon).toBe(SLUG);
    expect(a.category).toBe('data');
    expect(a.requiredEnvVars).toEqual([]);
    expect(a.optionalEnvVars ?? []).toEqual([]);
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('NONE');
    expect(a.connector.authConfig).toBeUndefined();
    // Open Library raises the rate limit for clients that identify themselves with a contact.
    expect(a.connector.headers?.['User-Agent']).toBe('AnythingMCP (support@anythingmcp.com)');
    for (const alias of a.aliases ?? []) expect(alias.length).toBeLessThanOrEqual(40);
  });

  it('probes with a read tool and arguments it declares', () => {
    const p = a.probe!;
    const t = tool(p.tool);
    expect(t.enabled).toBeUndefined();
    const props = Object.keys(t.parameters?.properties ?? {});
    for (const k of Object.keys(p.params ?? {})) expect(props).toContain(k);
    for (const r of t.parameters?.required ?? []) expect(Object.keys(p.params ?? {})).toContain(r);
    expect(a.probe).toEqual({ tool: 'open_library_get_edition_by_isbn', params: { isbn: '9780140328721' } });
  });

  it('pins the method, path and required arguments of every tool', () => {
    expect(a.tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOLS).sort());
    for (const [name, [method, path, required]] of Object.entries(TOOLS)) {
      const t = tool(name);
      expect(`${name}:${t.endpointMapping.method}`).toBe(`${name}:${method}`);
      expect(`${name}:${t.endpointMapping.path}`).toBe(`${name}:${path}`);
      expect(`${name}:${(t.parameters?.required ?? []).join(',')}`).toBe(`${name}:${required.join(',')}`);
    }
  });

  it('every tool is prefixed, described, maps every declared argument and requires its path parameters', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith(PREFIX)).toBe(true);
      expect(t.description.length).toBeGreaterThanOrEqual(60);
      const u = used(t);
      const props = Object.keys(t.parameters?.properties ?? {});
      for (const p of props) expect(`${t.name}:${p}:${u.has(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of u) expect(`${t.name}:${p}:${props.includes(p) || ENV_VARS.includes(p)}`).toBe(`${t.name}:${p}:true`);
      for (const [, p] of t.endpointMapping.path.matchAll(/\{(\w+)\}/g)) expect(t.parameters?.required).toContain(p);
    }
  });

  it('installs exactly the expected tools switched off', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...OFF].sort());
  });

  it('documents every tool in the instructions and has no em dash', () => {
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(a)).not.toMatch(/—/);
  });

  it('is read-only and stays on openlibrary.org', () => {
    for (const t of a.tools) {
      expect(`${t.name}:${t.endpointMapping.method}`).toBe(`${t.name}:GET`);
      expect(t.endpointMapping.path.startsWith('/')).toBe(true);
    }
  });

  it('checks id formats before calling', () => {
    expect(tool('open_library_get_work').parameters?.properties?.work_id.pattern).toBe('^OL\\d+W$');
    expect(tool('open_library_get_edition').parameters?.properties?.edition_id.pattern).toBe('^OL\\d+M$');
    expect(tool('open_library_get_author').parameters?.properties?.author_id.pattern).toBe('^OL\\d+A$');
    const isbn = new RegExp(tool('open_library_get_edition_by_isbn').parameters!.properties!.isbn.pattern!);
    for (const ok of ['9780140328721', '014032872X']) expect(isbn.test(ok)).toBe(true);
    for (const bad of ['978-0140328721', '12345']) expect(isbn.test(bad)).toBe(false);
    expect(tool('open_library_search_books').parameters?.properties?.sort.enum).toEqual(['new', 'old', 'random', 'key']);
  });
});

const live = process.env.RUN_OPEN_LIBRARY_LIVE === '1' ? describe : describe.skip;
live('open-library adapter: live (keyless, read-only)', () => {
  const get = async (path: string) => (await fetch(`${BASE}${path}`, { headers: { Accept: 'application/json', 'User-Agent': 'AnythingMCP (support@anythingmcp.com)' } })).json();
  it('follows an ISBN to its work, editions, author and a subject', async () => {
    const ed = (await get('/isbn/9780140328721.json')) as { key: string; works: { key: string }[]; authors: { key: string }[] };
    expect(ed.key).toBe('/books/OL7353617M');
    expect(ed.works[0].key).toBe('/works/OL45804W');
    expect(ed.authors[0].key).toBe('/authors/OL34184A');
    const eds = (await get('/works/OL45804W/editions.json?limit=2')) as { size: number; entries: unknown[] };
    expect(eds.entries).toHaveLength(2);
    expect(eds.size).toBeGreaterThan(2);
    const au = (await get('/authors/OL34184A.json')) as { key: string; name: string };
    expect(au.key).toBe('/authors/OL34184A');
    const subj = (await get('/subjects/place:united_states.json?limit=1')) as { key: string; subject_type: string; works: unknown[] };
    expect(subj.key).toBe('/subjects/place:united_states');
    expect(subj.subject_type).toBe('place');
    expect(subj.works).toHaveLength(1);
  }, 60_000);
});
