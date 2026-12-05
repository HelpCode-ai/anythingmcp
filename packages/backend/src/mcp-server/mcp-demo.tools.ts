import { enableToolProgress } from './tool-progress';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/server';
import { listAdapters } from '../adapters/catalog';

const ADAPTERS = listAdapters();
const ADAPTER_COUNT = ADAPTERS.length;
// listAdapters() returns AdapterMeta, which surfaces authType directly;
// `connector` only exists on the full AdapterDefinition.
const KEYLESS_COUNT = ADAPTERS.filter((a) => a.authType === 'NONE').length;

/**
 * Static, self-describing tools for the PUBLIC demo MCP server (`/mcp/demo`).
 *
 * These tools return information about AnythingMCP only — they never touch the
 * database, connectors, credentials or any tenant data. The demo endpoint
 * exists so directory crawlers (Glama, Smithery, mcp.so) and curious agents can
 * introspect a working MCP server anonymously and learn how to use the product,
 * without us exposing the auth-protected per-tenant endpoints.
 */

const SITE = 'https://anythingmcp.com';
const REPO = 'https://github.com/HelpCode-ai/anythingmcp';
const CLOUD = 'https://cloud.anythingmcp.com';
const CLAUDE_DIRECTORY = 'https://claude.ai/directory/anythingmcp';
const CHATGPT_DIRECTORY = 'https://chatgpt.com/plugins/plugin_asdk_app_6ade03541ce08191b35bbad1dc5b4121';

const OVERVIEW = `AnythingMCP gives Claude, ChatGPT and Copilot safe access to the software a company already runs: ${ADAPTER_COUNT} ready connectors plus any REST, SOAP, GraphQL or SQL system, without code. Self-hosted, open source (AGPL-3.0), and it learns how your systems connect.

This is a PUBLIC, READ-ONLY demo endpoint: it only describes the product and exposes no customer data. To do real work, run your own instance (it's free, AGPL-3.0) or use the managed cloud.

• Website: ${SITE}
• Source:  ${REPO}
• Cloud:   ${CLOUD}

Next steps — call:
• "anythingmcp_get_started" to install your own instance
• "anythingmcp_connect_client" to connect Claude / ChatGPT / Meta Muse / Gemini / Copilot / Cursor
• "anythingmcp_list_connectors" to see the ${ADAPTER_COUNT} pre-built connectors`;

const GET_STARTED = `Run your own AnythingMCP (Docker required):

  curl -fsSL https://raw.githubusercontent.com/HelpCode-ai/anythingmcp/main/docker-compose.yml -o docker-compose.yml
  docker compose up -d

For a production install with HTTPS and real secrets, clone the repo and run ./setup.sh instead.

Then open http://localhost:3000 and register the first user (it becomes admin).
Import an API spec (OpenAPI/Swagger, Postman, cURL, WSDL, GraphQL) or pick a
pre-built adapter, assign it to an MCP server, and connect your AI client to
http://localhost:4000/mcp.

Prefer not to self-host? Use the managed cloud: ${CLOUD}
Full guides (EN/DE/IT): ${SITE}/guides`;

const CONNECT: Record<string, string> = {
  claude: `Claude (Desktop, Code, claude.ai): on AnythingMCP Cloud the fastest path is the Claude Directory: ${CLAUDE_DIRECTORY}, then Connect. Otherwise open Plugins (https://claude.ai/plugins), click "Add", then "Add custom connector" (where Claude still shows Customize: Customize → Connectors → "+ Add" → "Add custom connector"), enter a name and your AnythingMCP server URL (e.g. http://localhost:4000/mcp or your cloud URL), click Continue twice, choose "Sign in now" and click Add. On Team and Enterprise an owner adds it under Organization settings → Connectors (Add → Custom → Web) and members find it under Plugins and click Connect. OAuth 2.0 is supported out of the box. Guide: ${SITE}/guides`,
  chatgpt: `ChatGPT (on the web): for company databases on AnythingMCP Cloud the fastest path is the ChatGPT Plugin Directory: ${CHATGPT_DIRECTORY}, then Connect. For any connector, open https://chatgpt.com/plugins, click Add (top right), then "Add custom MCP server", enter a name and your AnythingMCP server URL (e.g. ${CLOUD}/mcp/<server-id>) as Server URL with Authentication set to OAuth. Confirm "I understand and want to continue", click "Create as a plugin" and sign in to AnythingMCP; then install it from your personal plugins and @-mention it in a chat. No developer mode needed. On Business, Enterprise and Edu workspaces this needs the "Create plugins with MCPs" permission (on Business only admins and owners can add custom MCP servers). ChatGPT connects from OpenAI's servers, so a self-hosted instance needs a public HTTPS URL. You can also use AnythingMCP as the tool layer of an Apps SDK app. Guide: ${SITE}/guides`,
  muse: `Meta Muse: in Muse open Settings → Connectors → Add custom connector and paste your AnythingMCP server URL (e.g. ${CLOUD}/mcp/<server-id>). Muse opens the AnythingMCP sign-in page: sign in and approve access, then ask Muse to use a tool. Or ask Muse in a chat: "Create a Custom Connector for a new remote MCP server, then connect to it: Name: AnythingMCP, Transport: remote streamable HTTP, URL: <your server URL>, Auth: OAuth". Muse is available in the US and Canada; it connects from Meta's servers, so a self-hosted instance needs a public HTTPS URL. Guide: ${SITE}/guides`,
  gemini: `Google Gemini: point Gemini's MCP/tooling at your AnythingMCP server URL over HTTP/SSE. Guide: ${SITE}/guides`,
  copilot: `GitHub Copilot: add your AnythingMCP server URL as an MCP server (Streamable HTTP). Guide: ${SITE}/guides`,
  cursor: `Cursor: add your AnythingMCP server URL as an MCP server (Streamable HTTP) in Cursor's MCP settings. Guide: ${SITE}/guides`,
};

const CONNECTORS = `AnythingMCP ships ${ADAPTER_COUNT} pre-built connectors (${KEYLESS_COUNT} of them need no API key). Highlights by category:

• Logistics & shipping — Deutsche Bahn, DHL, DPD, GLS, Sendcloud
• ERP, accounting & invoicing — weclapp, Xentral, Scopevisio, Billomat
• E-commerce — Etsy, Shopware 6, WooCommerce, Mercado Libre, ImmobilienScout24
• HR & field service — Personio, HRWorks, Kenjo
• Government & public data — VIES VAT, Handelsregister, DESTATIS, Bundesbank, OpenPLZ
• Banking & payments — Revolut Business, Wise, PAYONE
• Messaging — WhatsApp, LINE, TeamViewer
• Sports & Web3 — API-Football, Sorare

Plus 6 connector types you can build yourself with no code: REST, SOAP/WSDL,
GraphQL, OData (SAP Gateway included), Database (PostgreSQL/MySQL/MSSQL/Oracle/SAP HANA/MongoDB/SQLite) and an
MCP-to-MCP bridge. Browse everything: ${SITE}/guides`;

/**
 * Register the static demo tools on a per-request McpServer instance.
 */
export function registerDemoTools(server: McpServer, progressEnabled = true): void {
  // `server.tool(name, description, shape, cb)` was removed in the 2.0 SDK.
  // `registerTool` takes the description in a config object, and wants a whole
  // schema rather than a raw shape — the shape form still compiles but is
  // deprecated, so these use `z.object()` directly.
  enableToolProgress(server.registerTool(
    'anythingmcp_overview',
    {
      description:
        'What AnythingMCP is, what this demo endpoint does, and where to learn more.',
    },
    async () => ({ content: [{ type: 'text' as const, text: OVERVIEW }] }),
  ), progressEnabled);

  enableToolProgress(server.registerTool(
    'anythingmcp_get_started',
    {
      description:
        'How to install and run your own AnythingMCP instance with Docker.',
    },
    async () => ({ content: [{ type: 'text' as const, text: GET_STARTED }] }),
  ), progressEnabled);

  enableToolProgress(server.registerTool(
    'anythingmcp_connect_client',
    {
      description:
        'Setup instructions to connect an AI client (Claude, ChatGPT, Meta Muse, Gemini, Copilot, Cursor) to AnythingMCP.',
      inputSchema: z.object({
        client: z
          .enum(['claude', 'chatgpt', 'muse', 'gemini', 'copilot', 'cursor'])
          .describe('Which AI client to connect.'),
      }),
    },
    async ({ client }) => ({
      content: [{ type: 'text' as const, text: CONNECT[client] ?? CONNECT.claude }],
    }),
  ), progressEnabled);

  enableToolProgress(server.registerTool(
    'anythingmcp_list_connectors',
    {
      description:
        `Overview of the ${ADAPTER_COUNT} pre-built connectors and the connector types you can build.`,
    },
    async () => ({ content: [{ type: 'text' as const, text: CONNECTORS }] }),
  ), progressEnabled);
}
