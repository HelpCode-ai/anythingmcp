#!/usr/bin/env node
/**
 * Standalone stdio MCP server for directory evaluation (Glama, MCP Inspector).
 *
 * Glama scores a server by building its Dockerfile, starting it, and sending
 * MCP introspection (initialize + tools/list). It requires a server that runs
 * LOCALLY and self-contained (no external endpoint proxy, no external DB).
 *
 * The full AnythingMCP gateway needs PostgreSQL to boot, so it can't run in
 * Glama's sandbox. This tiny script has NO dependency on the app, NestJS,
 * Prisma or any database — it only needs @modelcontextprotocol/sdk + zod. It
 * exposes the same static, self-describing "how to use AnythingMCP" tools as
 * the public /mcp/demo endpoint, so Glama can introspect a working server and
 * assign a quality score. It exposes no customer data.
 *
 * Run: node scripts/glama-stdio-demo.mjs   (speaks MCP over stdio)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Counted from the catalog at startup, not typed in.
 *
 * This script hardcoded "175+" and a version of "1.0.0". Glama builds it from
 * a pinned commit and shows the result as our listing, so those two strings
 * were what the directory told the world for months after both stopped being
 * true. Reading the adapter JSONs means the listing cannot drift again — the
 * container has the whole repo checked out, so they are right there.
 */
function catalogStats() {
  try {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const dir = join(root, 'packages/backend/src/adapters');
    const adapters = [];
    for (const region of readdirSync(dir)) {
      const sub = join(dir, region);
      if (!statSync(sub).isDirectory()) continue;
      for (const f of readdirSync(sub)) {
        if (f.endsWith('.json')) adapters.push(JSON.parse(readFileSync(join(sub, f), 'utf8')));
      }
    }
    if (!adapters.length) throw new Error('no adapters found');
    return {
      total: adapters.length,
      keyless: adapters.filter((a) => a.connector?.authType === 'NONE').length,
      version: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? '0.0.0',
    };
  } catch {
    // A directory listing is not worth crashing an introspection run over.
    return { total: 0, keyless: 0, version: '0.0.0' };
  }
}

const CATALOG = catalogStats();
const COUNT = CATALOG.total ? String(CATALOG.total) : 'many';
const KEYLESS = CATALOG.keyless;

const SITE = 'https://anythingmcp.com';
const REPO = 'https://github.com/HelpCode-ai/anythingmcp';
const CLOUD = 'https://cloud.anythingmcp.com';

const OVERVIEW = `AnythingMCP is a self-hosted, open-source MCP gateway that turns any API, database or MCP server into custom connectors for Claude, ChatGPT, Gemini, Copilot and Cursor — no code.

This is a read-only demo server that describes the product; it exposes no customer data.

• Website: ${SITE}
• Source:  ${REPO}
• Cloud:   ${CLOUD}

Next: call "anythingmcp_get_started", "anythingmcp_connect_client", or "anythingmcp_list_connectors".`;

const GET_STARTED = `Run your own AnythingMCP in ~60 seconds:

  git clone ${REPO}.git
  cd anythingmcp && ./setup.sh

Open http://localhost:3000, register the first user (admin), import an API spec
(OpenAPI/Postman/WSDL/GraphQL) or pick a pre-built adapter, assign it to an MCP
server, then connect your AI client to http://localhost:4000/mcp.

Managed cloud: ${CLOUD} · Guides: ${SITE}/guides`;

const CONNECT = {
  claude: `Claude: Plugins → Add → Add custom connector (older menu: Customize → Connectors → + Add) → add your AnythingMCP server URL as a custom connector (OAuth 2.0 supported). Guide: ${SITE}/guides`,
  chatgpt: `ChatGPT: AnythingMCP is the MCP backend behind "apps in ChatGPT" (formerly connectors). Add it as a connector/app, or use it as the tool layer of an Apps SDK app. Guide: ${SITE}/guides`,
  muse: `Meta Muse: Settings → Connectors → Add custom connector, paste your AnythingMCP server URL, then sign in to AnythingMCP and approve (OAuth 2.0). Guide: ${SITE}/guides`,
  gemini: `Google Gemini: point Gemini's MCP tooling at your AnythingMCP server URL over HTTP/SSE. Guide: ${SITE}/guides`,
  copilot: `GitHub Copilot: add your AnythingMCP server URL as an MCP server (Streamable HTTP). Guide: ${SITE}/guides`,
  cursor: `Cursor: add your AnythingMCP server URL as an MCP server (Streamable HTTP) in Cursor's MCP settings. Guide: ${SITE}/guides`,
};

const CONNECTORS = `AnythingMCP ships ${COUNT} pre-built connectors (${KEYLESS} of them need no API key). Highlights:
• Logistics & shipping — Deutsche Bahn, DHL, DPD, GLS, Sendcloud
• ERP & invoicing — weclapp, Xentral, Scopevisio, Billomat
• E-commerce — Etsy, Shopware 6, WooCommerce, Mercado Libre, ImmobilienScout24
• HR — Personio, HRWorks, Kenjo
• Government & public data — VIES VAT, Handelsregister, DESTATIS, OpenPLZ
• Banking & payments — Revolut Business, Wise, PAYONE
• Messaging — WhatsApp, LINE
• Sports & Web3 — API-Football, Sorare

Plus 5 connector types you build with no code: REST, SOAP/WSDL, GraphQL,
Database (Postgres/MySQL/MSSQL/Oracle/MongoDB/SQLite), MCP-to-MCP bridge.
Browse all: ${SITE}/guides`;

const server = new McpServer(
  { name: 'AnythingMCP', version: CATALOG.version },
  {
    instructions:
      'Read-only demo of AnythingMCP. These tools describe the product and how ' +
      'to use it; they expose no customer data. Start with anythingmcp_overview.',
  },
);

server.tool(
  'anythingmcp_overview',
  'Read-only, no side effects. Returns a concise plain-text overview of AnythingMCP (a self-hosted, no-code MCP gateway) with links to the website, GitHub repo and cloud. Call this FIRST to understand the product; then use anythingmcp_get_started to install it, anythingmcp_connect_client to wire up an AI client, or anythingmcp_list_connectors to browse integrations.',
  {},
  { title: 'AnythingMCP overview', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  async () => ({ content: [{ type: 'text', text: OVERVIEW }] }),
);
server.tool(
  'anythingmcp_get_started',
  'Read-only, no side effects. Returns copy-pasteable plain-text steps to install and run your own AnythingMCP gateway in ~60 seconds (self-host with Docker, or the managed cloud). Use this when you want to DEPLOY AnythingMCP; to connect an already-running instance to an AI client, use anythingmcp_connect_client instead.',
  {},
  { title: 'Get started with AnythingMCP', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  async () => ({ content: [{ type: 'text', text: GET_STARTED }] }),
);
server.tool(
  'anythingmcp_connect_client',
  'Read-only, no side effects. Returns plain-text setup instructions for connecting ONE AI client to an AnythingMCP server; pass the required `client`. Use this once you already have an AnythingMCP instance running; to install one first, use anythingmcp_get_started.',
  { client: z.enum(['claude', 'chatgpt', 'muse', 'gemini', 'copilot', 'cursor']).describe('Which AI client to get connection instructions for.') },
  { title: 'Connect an AI client', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  async ({ client }) => ({ content: [{ type: 'text', text: CONNECT[client] ?? CONNECT.claude }] }),
);
server.tool(
  'anythingmcp_list_connectors',
  `Read-only, no side effects. Returns a plain-text catalog of AnythingMCP's ${COUNT} pre-built connectors grouped by category (logistics, ERP, e-commerce, HR, public data, banking, messaging, sports), plus the 5 connector types you can build with no code (REST, SOAP/WSDL, GraphQL, Database, MCP-bridge), with a link to the full list. Use this to discover available integrations before connecting a client.`,
  {},
  { title: 'List AnythingMCP connectors', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  async () => ({ content: [{ type: 'text', text: CONNECTORS }] }),
);

await server.connect(new StdioServerTransport());
