#!/usr/bin/env node
/**
 * One-off: bring every installed connector of one catalog adapter up to the
 * current catalog, the way the connector page's "Update from catalog" button
 * does — for all of them at once, and dry-run unless told otherwise.
 *
 *   node resync.mjs <slug> [--base-url-from=<url>[,<url>…]] [--keep-edited-from=<old.json>] [--used-days=<n>] [--new-writes-off] [--apply]
 *
 * Why an ops step at all: tool definitions and the base URL are copied into
 * the connector row at install. The boot-time reconciler only applies the
 * "safe" class of catalog changes (descriptions, parameters, instructions);
 * a changed GraphQL document or REST path is structural and waits for each
 * owner to click, and a base URL never moves without an explicit say-so.
 * Written for:
 *
 *   buffer  every tool's operation was rewritten to Buffer's real schema,
 *           and the host moved to https://api.buffer.com. Installs from
 *           before 2026-09-12 still call graphql.buffer.com (no DNS record);
 *           later ones call api.buffer.com/graphql. Both are catalog values:
 *             --base-url-from=https://graphql.buffer.com,https://api.buffer.com/graphql
 *   immobilienscout24
 *           geo autocomplete path and search range parameters. Its base URL
 *           did not change, so no --base-url-from. This does NOT repair a
 *           wrong consumer key: authConfig is never touched here, and an
 *           e-mail address typed into the key field has to be replaced by
 *           its owner (reinstall with the real key pair).
 *   slab, wave-accounting
 *           GraphQL variables moved from bodyMapping (never read by the
 *           engine, so every call sent "variables":{}) to queryParams, and the
 *           operations were corrected against each vendor's published schema.
 *           slab_me is replaced by slab_get_organization (the old tool is
 *           soft-deprecated, the new one added). Base URLs unchanged, so no
 *           --base-url-from.
 *   tidio   NOT repairable here: the adapter moved from a GraphQL connector
 *           to Tidio's real REST API with a different auth pair. Connector
 *           type, authConfig and env vars are never touched by a resync, so an
 *           existing install must be deleted and reinstalled.
 *
 * It calls the compiled CatalogResyncService itself, so the rules are the
 * shipped ones, not a copy: operator-written response mappings, role access,
 * manual disables and useProxy are kept, tools the catalog dropped are
 * soft-deprecated, instructions are refreshed only where the owner has not
 * edited them, auth and env vars are never read or written.
 *
 * The base URL moves only when the connector's current value is one of the
 * --base-url-from values, whatever provenance the diff reports: a connector
 * pointed somewhere else on purpose (a proxy, a sandbox) is left alone and
 * listed.
 *
 * A full update writes the catalog's endpointMapping over a catalog tool its
 * owner has edited. --keep-edited-from takes the adapter file as it was BEFORE
 * the release (`git show <old tag>:packages/backend/src/adapters/<region>/<slug>.json`):
 * a tool whose stored mapping is neither that one nor the new one was edited,
 * and keeps its description, parameters and mapping. Listed as "kept". A tool
 * the update would retire although the old file did not have it either was
 * renamed by its owner, and stays as it is. Listed as "kept renamed".
 *
 * --used-days=30 limits the run to connectors with a tool call in the last 30
 * days. For an adapter with thousands of installs, most of them idle: every new
 * tool is one more row per connector that each backend process keeps in memory.
 * The others get the change with the "Update from catalog" button.
 *
 * --new-writes-off adds the new tools that change data switched off, so an
 * update never gives a running assistant a new right to write; the owner turns
 * them on per tool. A new tool counts as a write unless it is a GET, a static
 * answer or marked readOnlyHint in the catalog.
 *
 * Run it inside the backend container AFTER the release carrying the adapter
 * change is deployed — the diff is computed against the catalog compiled into
 * that container:
 *
 *   docker cp scripts/ops/resync-catalog-connectors.mjs amcp-cloud-backend:/app/backend/resync.mjs
 *   docker exec -w /app/backend amcp-cloud-backend node resync.mjs buffer \
 *     --base-url-from=https://graphql.buffer.com,https://api.buffer.com/graphql        # dry run
 *   docker exec -w /app/backend amcp-cloud-backend node resync.mjs buffer \
 *     --base-url-from=https://graphql.buffer.com,https://api.buffer.com/graphql --apply
 *   # Then, on the droplet host, bring the running backend's tool registry up
 *   # to date — no restart, no downtime. It reloads, from the database, every
 *   # connector written since the backend loaded it (McpServerService.
 *   # catchUpRegistry). This used to be `docker restart amcp-cloud-backend`,
 *   # 30-60 s of API downtime; if a full restart is ever wanted, use the
 *   # zero-downtime one: `bash /opt/anythingmcp-cloud/release.sh --restart`.
 *   docker exec amcp-cloud-backend wget -qO- --post-data= http://127.0.0.1:4000/internal/registry/catch-up
 *
 * Prints connector ids and what changed; no credentials, no customer data.
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PrismaPg } from '@prisma/adapter-pg';

// Resolved next to this file, i.e. /app/backend inside the container.
const require = createRequire(import.meta.url);
const { PrismaClient } = require('./dist/src/generated/prisma/client.js');
const { CatalogResyncService } = require('./dist/src/connectors/catalog-resync.service.js');
const { getAdapter } = require('./dist/src/adapters/catalog.js');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const slug = args.find((a) => !a.startsWith('--'));
const trim = (u) => u.trim().replace(/\/+$/, '');
const baseUrlFrom = new Set(
  (args.find((a) => a.startsWith('--base-url-from='))?.split('=')[1] ?? '')
    .split(',')
    .map(trim)
    .filter(Boolean),
);

const oldFile = args.find((a) => a.startsWith('--keep-edited-from='))?.split('=')[1];
// Key order is not kept by jsonb, so mappings are compared with sorted keys.
const canon = (v) =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
      : v;
const same = (a, b) => JSON.stringify(canon(a ?? {})) === JSON.stringify(canon(b ?? {}));

if (!slug || !getAdapter(slug)) {
  console.error(`Usage: node resync.mjs <slug> [--base-url-from=<url>,…] [--apply]` +
    (slug ? `\nNo adapter "${slug}" in this build's catalog.` : ''));
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set — run this inside the backend container.');
  process.exit(1);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});
const resync = new CatalogResyncService(prisma);

const oldTools = oldFile
  ? new Map(JSON.parse(readFileSync(oldFile, 'utf8')).tools.map((t) => [t.name, t]))
  : null;
const newTools = new Map(getAdapter(slug).tools.map((t) => [t.name, t]));
/** Catalog tools of a connector whose endpoint mapping its owner changed. */
async function editedTools(connectorId) {
  if (!oldTools) return [];
  const tools = await prisma.mcpTool.findMany({
    where: { connectorId, deprecatedAt: null },
    select: { id: true, name: true, description: true, parameters: true, endpointMapping: true },
  });
  return tools.filter(
    (t) =>
      newTools.has(t.name) &&
      !same(t.endpointMapping, newTools.get(t.name).endpointMapping) &&
      !(oldTools.has(t.name) && same(t.endpointMapping, oldTools.get(t.name).endpointMapping)),
  );
}

/** Tools an update would retire that were not in the old catalog: renamed by the owner. */
async function renamedTools(connectorId, removed) {
  const names = oldTools ? removed.filter((n) => !oldTools.has(n)) : [];
  if (!names.length) return [];
  return prisma.mcpTool.findMany({
    where: { connectorId, deprecatedAt: null, name: { in: names } },
    select: { id: true, name: true, isEnabled: true },
  });
}

const usedDays = Number(args.find((a) => a.startsWith('--used-days='))?.split('=')[1] ?? 0);
if (!Number.isInteger(usedDays) || usedDays < 0) {
  console.error('--used-days takes a whole number of days.');
  process.exit(1);
}
const usedIds = usedDays
  ? (
      await prisma.$queryRaw`
        SELECT c.id FROM connectors c
        WHERE c.config->>'adapterSlug' = ${slug} AND EXISTS (
          SELECT 1 FROM mcp_tools t JOIN tool_invocations i ON i.tool_id = t.id
          WHERE t.connector_id = c.id
            AND i.created_at > now() - make_interval(days => ${usedDays}::int))`
    ).map((r) => r.id)
  : null;
const rows = await prisma.connector.findMany({
  where: {
    config: { path: ['adapterSlug'], equals: slug },
    ...(usedIds ? { id: { in: usedIds } } : {}),
  },
  select: { id: true },
  orderBy: { createdAt: 'asc' },
});

// Installs old enough to predate config.adapterSlug are invisible to the
// re-sync service (it will not guess a slug). Name them so nobody assumes
// they were handled.
const unmanaged = baseUrlFrom.size
  ? (
      await prisma.connector.findMany({
        where: { baseUrl: { in: [...baseUrlFrom].flatMap((u) => [u, `${u}/`]) } },
        select: { id: true, config: true },
      })
    ).filter((c) => c.config?.adapterSlug !== slug)
  : [];

const newWritesOff = args.includes('--new-writes-off');
const isWrite = (t) =>
  t?.annotations?.readOnlyHint !== true &&
  !['GET', 'STATIC'].includes(String(t?.endpointMapping?.method).toUpperCase());

const counts = { synced: 0, upToDate: 0, baseUrlKept: 0 };
for (const { id } of rows) {
  const diff = await resync.computeDiff(id);
  if (!diff || diff.isUpToDate) {
    counts.upToDate++;
    continue;
  }
  const moveBaseUrl = diff.baseUrl !== null && baseUrlFrom.has(trim(diff.baseUrl.from));
  const onlyAKeptBaseUrl =
    !moveBaseUrl &&
    diff.updated.length === 0 &&
    diff.added.length === 0 &&
    diff.removed.length === 0 &&
    !diff.instructionsRefreshable;
  const kept = await editedTools(id);
  const renamed = await renamedTools(id, diff.removed);
  const retired = diff.removed.filter((n) => !renamed.some((t) => t.name === n));
  const parts = [
    kept.length && `kept ${kept.map((t) => t.name).join(', ')}`,
    diff.updated.length && `${diff.updated.length} updated`,
    diff.added.length && `added ${diff.added.join(', ')}`,
    renamed.length && `kept renamed ${renamed.map((t) => t.name).join(', ')}`,
    retired.length && `deprecated ${retired.join(', ')}`,
    diff.instructionsRefreshable && 'instructions',
    diff.baseUrl &&
      (moveBaseUrl
        ? `baseUrl ${diff.baseUrl.from} → ${diff.baseUrl.to}`
        : `baseUrl KEPT at ${diff.baseUrl.from} (${diff.baseUrl.provenance})`),
  ].filter(Boolean);
  if (diff.baseUrl && !moveBaseUrl) counts.baseUrlKept++;
  if (onlyAKeptBaseUrl) {
    // Tools already current; the one difference is a base URL we leave be.
    console.log(`= ${id}: ${parts.join('; ')}`);
    counts.upToDate++;
    continue;
  }

  if (APPLY) {
    await resync.resync(id, 'full', { applyBaseUrl: moveBaseUrl });
    const writes = newWritesOff ? diff.added.filter((n) => isWrite(newTools.get(n))) : [];
    if (writes.length) {
      await prisma.mcpTool.updateMany({
        where: { connectorId: id, name: { in: writes } },
        data: { isEnabled: false },
      });
    }
    for (const t of renamed) {
      await prisma.mcpTool.update({
        where: { id: t.id },
        data: { deprecatedAt: null, isEnabled: t.isEnabled },
      });
    }
    for (const t of kept) {
      await prisma.mcpTool.update({
        where: { id: t.id },
        data: {
          description: t.description,
          parameters: t.parameters,
          endpointMapping: t.endpointMapping,
        },
      });
    }
  }
  console.log(`${APPLY ? '✓' : '→'} ${id}: ${parts.join('; ')}`);
  counts.synced++;
}

console.log(
  `\n${slug}: ${rows.length} connectors, ${APPLY ? 'synced' : 'would sync'} ${counts.synced}, ` +
    `${counts.upToDate} already current` +
    (counts.baseUrlKept ? `, ${counts.baseUrlKept} with a base URL left as it is` : '') +
    '.',
);
for (const { id } of unmanaged) {
  console.log(`! ${id}: on an old ${slug} base URL but not catalog-managed (no adapterSlug) — not touched`);
}
if (!APPLY && counts.synced > 0) console.log('Re-run with --apply, then restart the backend (see the header).');

await prisma.$disconnect();
