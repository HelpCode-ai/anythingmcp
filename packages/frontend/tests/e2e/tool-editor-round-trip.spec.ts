import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  applyParamEdit,
  buildToolPayload,
  editorDataFromForm,
  formStateFromParsed,
  parseExistingTool,
  roundTripTool,
  type EditorFormState,
  type ExistingTool,
} from '../../src/components/tool-editor/mapping';

/**
 * Opening a tool in the dashboard tool editor and saving it must not change
 * what the tool does. The editor used to rebuild the endpoint mapping from
 * its own simplified model: a body key that differed from the parameter name
 * (`vals: "$values"`) became the parameter name, special keys such as
 * `__merge` were renamed, query templates (`eq.${active}`) and literals were
 * dropped, parameters used inside a raw body were sent again in the query
 * string, and `items` / `enum` / `default` disappeared from the schema. A
 * workspace that only edited a description ended up with broken tools.
 *
 * These checks need no browser: they load every catalog tool through the
 * editor's own parse/build functions and save it back without edits.
 */

const ADAPTERS_DIR = join(__dirname, '../../../backend/src/adapters');

interface CatalogTool extends Partial<ExistingTool> {
  name: string;
  description: string;
  endpointMapping: Record<string, unknown>;
}

function adapterFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return adapterFiles(full);
    return entry.name.endsWith('.json') ? [full] : [];
  });
}

function loadCatalog(): { id: string; type: string; tool: CatalogTool }[] {
  const out: { id: string; type: string; tool: CatalogTool }[] = [];
  for (const file of adapterFiles(ADAPTERS_DIR)) {
    const adapter = JSON.parse(readFileSync(file, 'utf8'));
    // Test fixtures under __fixtures__ are not adapters (no connector block).
    if (!adapter.connector || !Array.isArray(adapter.tools)) continue;
    for (const tool of adapter.tools as CatalogTool[]) {
      out.push({ id: `${adapter.slug}/${tool.name}`, type: adapter.connector.type, tool });
    }
  }
  return out;
}

/** The tool exactly as the connector page hands it to the editor. */
function asExistingTool(tool: CatalogTool): ExistingTool {
  return {
    name: tool.name,
    description: tool.description,
    // Normalisation 1: the connector page passes this default when a tool has
    // no parameters at all (connectors/[id]/page.tsx), so it is the editor's
    // input, not something the editor invents.
    parameters: tool.parameters || { type: 'object', properties: {} },
    endpointMapping: tool.endpointMapping || { method: 'GET', path: '/' },
    responseMapping: tool.responseMapping || undefined,
  };
}

/** JSON paths at which two values differ (object key order is ignored). */
function diffPaths(a: unknown, b: unknown, path = '$'): string[] {
  if (Object.is(a, b)) return [];
  if (Array.isArray(a) && Array.isArray(b)) {
    const out: string[] = [];
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) out.push(...diffPaths(a[i], b[i], `${path}[${i}]`));
    return out;
  }
  if (
    a && b && typeof a === 'object' && typeof b === 'object' &&
    !Array.isArray(a) && !Array.isArray(b)
  ) {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
    const out: string[] = [];
    for (const k of keys) {
      if (!(k in ao)) out.push(`${path}.${k}: added ${JSON.stringify(bo[k])}`);
      else if (!(k in bo)) out.push(`${path}.${k}: dropped ${JSON.stringify(ao[k])}`);
      else out.push(...diffPaths(ao[k], bo[k], `${path}.${k}`));
    }
    return out;
  }
  return [`${path}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`];
}

function roundTripDiff(type: string, tool: CatalogTool): string[] {
  const input = asExistingTool(tool);
  const saved = roundTripTool(input, type);
  return [
    ...diffPaths(input.parameters, saved.parameters, 'parameters'),
    ...diffPaths(input.endpointMapping, saved.endpointMapping, 'endpointMapping'),
    // Normalisation 2: the editor always sends a responseMapping, `{}` when
    // the tool has none — omitting the key would leave a stored mapping in
    // place when the user switches it off. The backend reads a missing and an
    // empty responseMapping the same way (no transform, no cache), which is
    // why a saved tool shows `{}` where the catalog has nothing.
    ...diffPaths(input.responseMapping ?? {}, saved.responseMapping ?? {}, 'responseMapping'),
  ];
}

const catalog = loadCatalog();

function catalogTool(id: string) {
  const entry = catalog.find((e) => e.id === id);
  if (!entry) throw new Error(`catalog tool ${id} not found`);
  return entry;
}

/** Load a tool, apply an edit to the editor's state, save. */
function editAndSave(
  type: string,
  tool: ExistingTool,
  edit: (form: EditorFormState) => EditorFormState,
) {
  const form = edit(formStateFromParsed(parseExistingTool(tool, type)));
  return buildToolPayload(editorDataFromForm(form, type), type);
}

const describeOnly = (name: string, description: string) => (form: EditorFormState) => ({
  ...form,
  params: form.params.map((p) => (p.name === name ? { ...p, description } : p)),
});

test.describe('tool editor: load and save without edits', () => {
  test('the catalog is there to check', () => {
    expect(catalog.length).toBeGreaterThan(10_000);
  });

  test('every catalog tool keeps its parameters, endpoint and response mapping', () => {
    const failures: string[] = [];
    for (const { id, type, tool } of catalog) {
      const diff = roundTripDiff(type, tool);
      if (diff.length > 0) failures.push(`${id} (${type}): ${diff.slice(0, 4).join(' | ')}`);
    }
    expect(
      failures,
      `${failures.length} of ${catalog.length} tools change on save, e.g.:\n${failures.slice(0, 25).join('\n')}`,
    ).toEqual([]);
  });
});

test.describe('tool editor: the reported breakages', () => {
  test('odoo_write keeps vals and the items of ids after a description edit', () => {
    const { type, tool } = catalogTool('odoo/odoo_write');
    const saved = editAndSave(type, asExistingTool(tool), describeOnly('values', 'Fields to set.'));
    expect(saved.endpointMapping).toEqual(tool.endpointMapping);
    expect(saved.endpointMapping.bodyMapping).toEqual({ ids: '$ids', vals: '$values' });
    const props = (saved.parameters as any).properties;
    expect(props.ids.items).toEqual({ type: 'number' });
    expect(props.values.description).toBe('Fields to set.');
  });

  test('odoo_call_method keeps the __merge key', () => {
    const { type, tool } = catalogTool('odoo/odoo_call_method');
    const saved = editAndSave(type, asExistingTool(tool), describeOnly('kwargs', 'Keyword args.'));
    expect(saved.endpointMapping.bodyMapping).toEqual({ ids: '$ids', __merge: '$kwargs' });
    expect(saved.endpointMapping.queryParams).toBeUndefined();
  });

  test('odoo_create does not send the record values in the URL', () => {
    const { type, tool } = catalogTool('odoo/odoo_create');
    const parsed = parseExistingTool(asExistingTool(tool), type);
    expect(parsed.params.find((p) => p.name === 'values')?.target).toBe('body');
    const saved = editAndSave(type, asExistingTool(tool), describeOnly('model', 'Model.'));
    expect(saved.endpointMapping.queryParams).toBeUndefined();
    expect(saved.endpointMapping.bodyMapping).toEqual({ vals_list: ['$values'] });
  });

  test('query templates and literals stay as they are', () => {
    const tool: ExistingTool = {
      name: 'list_products',
      description: 'List products.',
      parameters: {
        type: 'object',
        properties: {
          active: { type: 'boolean', description: 'Only active ones.' },
          ids: { type: 'string', description: 'Comma-separated ids.' },
          page: { type: 'integer', minimum: 1, default: 1 },
        },
      },
      endpointMapping: {
        method: 'GET',
        path: '/products',
        queryParams: {
          'filter[active]': 'eq.${active}',
          'filter[id]': 'in.(${ids})',
          'page[number]': '$page',
          'page[size]': 100,
          include: 'category',
        },
        envDefaults: { page: 1 },
        encodePathParams: true,
      },
    };
    const parsed = parseExistingTool(tool, 'REST');
    expect(parsed.params.find((p) => p.name === 'active')?.target).toBe('query');
    const saved = editAndSave('REST', tool, describeOnly('active', 'Active only.'));
    expect(saved.endpointMapping).toEqual(tool.endpointMapping);
    expect((saved.parameters as any).properties.page).toEqual({ type: 'integer', minimum: 1, default: 1 });
  });

  test('a body key that differs from the parameter name is kept', () => {
    const tool: ExistingTool = {
      name: 'add_recipients',
      description: 'Add recipients to a campaign.',
      parameters: {
        type: 'object',
        properties: {
          campaign_id: { type: 'integer' },
          addresses: { type: 'array', items: { type: 'string', format: 'email' }, minItems: 1 },
        },
        required: ['campaign_id', 'addresses'],
      },
      endpointMapping: {
        method: 'POST',
        path: '/recipients/add',
        bodyMapping: { campaignID: '$campaign_id', recipients: '$addresses' },
      },
    };
    const saved = editAndSave('REST', tool, describeOnly('addresses', 'Email addresses.'));
    expect(saved.endpointMapping).toEqual(tool.endpointMapping);
    expect((saved.parameters as any).properties.addresses.items).toEqual({
      type: 'string',
      format: 'email',
    });
    expect((saved.parameters as any).required).toEqual(['campaign_id', 'addresses']);
  });

  test('changing a parameter type drops schema keys that belonged to the old type', () => {
    const { type, tool } = catalogTool('odoo/odoo_write');
    const saved = editAndSave(type, asExistingTool(tool), (form) => ({
      ...form,
      params: form.params.map((p) => (p.name === 'ids' ? { ...p, type: 'string' } : p)),
    }));
    expect((saved.parameters as any).properties.ids).toEqual({
      type: 'string',
      description: 'Ids of the records to update.',
    });
    // The endpoint mapping is untouched by a type change.
    expect(saved.endpointMapping).toEqual(tool.endpointMapping);
  });

  test('a parameter that is mapped nowhere is not added to the query string', () => {
    const tool: ExistingTool = {
      name: 'get_order',
      description: 'Get an order.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          marketplace: { type: 'string', description: 'Filled from the connector settings.' },
        },
        required: ['order_id'],
      },
      endpointMapping: {
        method: 'GET',
        path: '/orders/{order_id}',
        envDefaults: { marketplace: 'MARKETPLACE_ID' },
      },
    };
    const saved = roundTripTool(tool, 'REST');
    expect(saved.endpointMapping).toEqual(tool.endpointMapping);
  });

  test('moving a parameter to another target maps it there', () => {
    const tool: ExistingTool = {
      name: 'list_products',
      description: 'List products.',
      parameters: { type: 'object', properties: { active: { type: 'boolean' } } },
      endpointMapping: {
        method: 'POST',
        path: '/products/search',
        queryParams: { 'filter[active]': 'eq.${active}' },
      },
    };
    const parsed = parseExistingTool(tool, 'REST');
    const form = formStateFromParsed(parsed);
    // The row handler the component uses for every edit.
    const moved = { ...form, params: form.params.map((p) => applyParamEdit(p, { target: 'body' })) };
    const saved = buildToolPayload(editorDataFromForm(moved, 'REST'), 'REST');
    expect(saved.endpointMapping.bodyMapping).toEqual({ active: '$active' });
    // The template entry the user did not touch stays.
    expect(saved.endpointMapping.queryParams).toEqual({ 'filter[active]': 'eq.${active}' });
    // A description edit alone does not change where it goes.
    expect(applyParamEdit(parsed.params[0], { description: 'x' }).keepMapping).toBe(true);
  });

  test('an XML body template keeps its encoding', () => {
    const tool: ExistingTool = {
      name: 'create_item',
      description: 'Create an item.',
      parameters: { type: 'object', properties: { title: { type: 'string' } } },
      endpointMapping: {
        method: 'POST',
        path: '/items',
        bodyTemplate: '<item><title>${title}</title></item>',
        bodyEncoding: 'xml',
      },
    };
    expect(roundTripTool(tool, 'REST').endpointMapping).toEqual(tool.endpointMapping);
  });

  test('a response transform the mapping panel cannot show is kept until it is edited', () => {
    const transform = { include: ['data[*].id', 'data[*].name'], maxBytes: 20000 };
    const tool: ExistingTool = {
      name: 'list_items',
      description: 'List items.',
      parameters: { type: 'object', properties: {} },
      endpointMapping: { method: 'GET', path: '/items' },
      responseMapping: { transform, binary: { maxBytes: 1000 } },
    };
    expect(roundTripTool(tool, 'REST').responseMapping).toEqual(tool.responseMapping);
    // Switching the mapping off in the panel still removes it.
    const off = editAndSave('REST', tool, (form) => ({
      ...form,
      responseMapping: { ...form.responseMapping, mode: 'off' },
    }));
    expect(off.responseMapping).toEqual({ binary: { maxBytes: 1000 } });
  });

  test('a simple field mapping is still edited field by field', () => {
    const tool: ExistingTool = {
      name: 'create_note',
      description: 'Create a note.',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' }, body: { type: 'string' } },
        required: ['title'],
      },
      endpointMapping: {
        method: 'POST',
        path: '/notes',
        bodyMapping: { title: '$title', body: '$body' },
      },
    };
    const parsed = parseExistingTool(tool, 'REST');
    expect(parsed.useBodyMappingJson).toBe(false);
    expect(parsed.params.map((p) => p.target)).toEqual(['body', 'body']);
    // Adding a field in the editor adds it to the body.
    const saved = editAndSave('REST', tool, (form) => ({
      ...form,
      params: [
        ...form.params,
        { name: 'color', type: 'string', description: '', required: false, target: 'body' },
      ],
    }));
    expect(saved.endpointMapping.bodyMapping).toEqual({
      title: '$title',
      body: '$body',
      color: '$color',
    });
  });
});
