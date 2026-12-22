#!/usr/bin/env node
/**
 * Regenerates the auto-managed sections of
 * packages/backend/src/adapters/catalog.ts by scanning every *.json under
 * packages/backend/src/adapters/{de,gb,intl,br,in,jp,ng,it,es,fr,nl,be,ch,se,dk}/.
 *
 * Hand-written code OUTSIDE the AUTOGEN markers is preserved.
 *
 * Run: node scripts/regenerate-catalog.mjs
 * Wired in: npm --workspace packages/backend run prebuild (see package.json).
 *
 * Rationale: at >100 adapters, hand-editing two lists in catalog.ts on every
 * new adapter is error-prone (forgot the import, forgot the RAW_ADAPTERS
 * entry, mis-ordered them). A codegen step is deterministic, diff-friendly,
 * and runs before nest build so dist/ always has the up-to-date registration.
 */

import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const ADAPTERS_DIR = join(REPO_ROOT, 'packages/backend/src/adapters');
const CATALOG_PATH = join(ADAPTERS_DIR, 'catalog.ts');

const REGIONS = [
  'de', 'gb', 'intl', 'br', 'in', 'jp', 'ng',
  'it', 'es', 'fr', 'nl', 'be', 'ch', 'se', 'dk',
  'no', 'fi', 'cz', 'pl', 'ro', 'eg',
];

const IMPORTS_BEGIN = '// === AUTOGEN-IMPORTS-BEGIN === run scripts/regenerate-catalog.mjs ===';
const IMPORTS_END = '// === AUTOGEN-IMPORTS-END ===';
const ARRAY_BEGIN = '// === AUTOGEN-ARRAY-BEGIN === run scripts/regenerate-catalog.mjs ===';
const ARRAY_END = '// === AUTOGEN-ARRAY-END ===';

export function toCamelCase(slug) {
  return slug.replace(/[-_]([a-z0-9])/g, (_, c) => c.toUpperCase());
}

// Words that cannot name an import binding in a module (strict mode).
const RESERVED_WORDS = new Set([
  'arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally',
  'for', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let',
  'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);

/** The import binding catalog.ts uses for an adapter slug. */
export function importBinding(slug) {
  const name = toCamelCase(slug);
  return RESERVED_WORDS.has(name) ? `${name}Adapter` : name;
}

/**
 * Two adapter files whose slugs map to the same import binding (for example
 * `shopware-6` and `shopware6`, or the same slug in two regions) would write a
 * duplicate import into catalog.ts and break the backend build. Returns one
 * entry per clashing binding, with the files involved.
 */
export function findBindingCollisions(adapters) {
  const byBinding = new Map();
  for (const a of adapters) {
    const binding = importBinding(a.slug);
    const files = byBinding.get(binding) ?? [];
    files.push(`${a.region}/${a.file}`);
    byBinding.set(binding, files);
  }
  return [...byBinding]
    .filter(([, files]) => files.length > 1)
    .map(([binding, files]) => ({ binding, files }));
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Catalog order: by region (REGIONS order), then alphabetical by slug. */
export function compareAdapters(a, b) {
  const r = REGIONS.indexOf(a.region) - REGIONS.indexOf(b.region);
  if (r !== 0) return r;
  // Not localeCompare: its order depends on the system locale.
  if (a.slug === b.slug) return 0;
  return a.slug < b.slug ? -1 : 1;
}

function collectAdapters() {
  const out = [];
  for (const region of REGIONS) {
    const regionPath = join(ADAPTERS_DIR, region);
    let entries;
    try {
      entries = readdirSync(regionPath);
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const fullPath = join(regionPath, file);
      if (!statSync(fullPath).isFile()) continue;
      const slug = file.replace(/\.json$/, '');
      out.push({ region, slug, file });
    }
  }
  return out.sort(compareAdapters);
}

function replaceBlock(source, begin, end, replacement) {
  const re = new RegExp(`${escapeRegex(begin)}[\\s\\S]*?${escapeRegex(end)}`);
  if (!re.test(source)) {
    throw new Error(`Markers not found:\n  ${begin}\n  ${end}\nin ${CATALOG_PATH}`);
  }
  return source.replace(re, `${begin}\n${replacement}\n${end}`);
}

function regenerate() {
  const adapters = collectAdapters();

  const collisions = findBindingCollisions(adapters);
  if (collisions.length > 0) {
    const lines = collisions.map((c) => `  ${c.binding}: ${c.files.join(', ')}`);
    throw new Error(
      `These adapter files map to the same import name in catalog.ts; rename one slug of each pair:\n${lines.join('\n')}`,
    );
  }

  const importsBody = adapters
    .map((a) => `import * as ${importBinding(a.slug)} from './${a.region}/${a.file}';`)
    .join('\n');

  const arrayBody =
    `const RAW_ADAPTERS: AdapterDefinition[] = [\n` +
    adapters
      .map((a) => `  ${importBinding(a.slug)} as unknown as AdapterDefinition,`)
      .join('\n') +
    `\n];`;

  let source = readFileSync(CATALOG_PATH, 'utf8');
  source = replaceBlock(source, IMPORTS_BEGIN, IMPORTS_END, importsBody);
  source = replaceBlock(source, ARRAY_BEGIN, ARRAY_END, arrayBody);
  writeFileSync(CATALOG_PATH, source, 'utf8');

  console.log(
    `✓ Regenerated ${CATALOG_PATH}: ${adapters.length} adapters across ${new Set(adapters.map((a) => a.region)).size} regions.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) regenerate();
