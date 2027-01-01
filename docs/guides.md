# AnythingMCP — Client setup, connector types & FAQ

Guides for connecting AI clients to AnythingMCP, the connector types you can build, and frequently asked questions. New here? Start with the [README](../README.md) and [Get started in 60 seconds](../README.md#run-it-yourself).

Per-adapter setup guides (English, German, Italian and more) live at **[anythingmcp.com/guides](https://anythingmcp.com/guides)**. The [connector catalog](catalog/README.md) lists every connector by category, with links to its guide for each AI client.

---

## Connect your AI client

| Client | Guide | Transport |
|---|---|---|
| **Claude (claude.ai, Desktop, Code)** | [Setup →](integrations/claude.md) · [Claude Directory](https://claude.ai/directory/anythingmcp) (Cloud) | Streamable HTTP |
| **ChatGPT** | [Setup →](integrations/chatgpt.md) | Streamable HTTP |
| **Meta Muse** | [Setup →](integrations/muse.md) | Streamable HTTP |
| **Google Gemini** | [Setup →](integrations/gemini.md) | HTTP / SSE |
| **GitHub Copilot** | [Setup →](integrations/copilot.md) | Streamable HTTP |
| **Cursor** | [Setup →](integrations/claude.md#cursor) | Streamable HTTP |
| **Raycast** (Pro) | [Setup →](integrations/raycast.md) | Streamable HTTP |
| **Any MCP client** | [Setup →](integrations/claude.md#any-mcp-client) | Streamable HTTP |

### Share a server with your team

On an MCP server's page, the **Share this server** card gives you "Add to Cursor" and "Add to VS Code" badges to paste into a team README, wiki or onboarding page (**Copy Markdown** or **Copy HTML**). They use the editors' https install links, so they survive GitHub's Markdown sanitizer. A badge carries only the server's MCP URL, never an API key: whoever clicks it signs in with OAuth and must be a member of the workspace, so badges are shown only when `MCP_AUTH_MODE` is `oauth2` or `both`. If the URL is `localhost` or `127.0.0.1`, the badges only work on that machine. The card appears once the server's auth mode is known. The preview on the page is rendered locally and links to the same https install URLs as the snippet; only the copied snippet references remote badge images.

---

## Connector guides

| Connector | Use case | Docs |
|---|---|---|
| **REST** | HTTP APIs, OpenAPI/Swagger, Postman | [Guide →](connectors/rest.md) |
| **SOAP** | WSDL web services, WCF, legacy enterprise APIs | [Guide →](connectors/soap.md) |
| **GraphQL** | GraphQL endpoints with introspection | [Guide →](connectors/graphql.md) |
| **Database** | PostgreSQL, MySQL, MariaDB, MSSQL, Oracle, MongoDB, SQLite | [Guide →](connectors/database.md) |
| **Email (IMAP/SMTP)** | Any mailbox: IONOS, Strato, GMX, T-Online, Gmail (app password), self-hosted Dovecot | [Guide →](connectors/email.md) |
| **File Search** | Search inside the documents of a folder: SFTP, FTP/FTPS, WebDAV/Nextcloud, S3, network folders; plus File Share links | [Guide →](connectors/file-search.md) |
| **MCP Bridge** | Aggregate multiple MCP servers into one | [Guide →](connectors/mcp-bridge.md) |
| **LOGIN_TOKEN auth** | APIs that POST credentials → return long-lived bearer | [Guide →](connectors/login-token-auth.md) |

---

## Documentation

| Topic | Description |
|---|---|
| [API reference](api-reference.md) | Full REST API for connectors, tools, auth, audit |
| [Tool definition format](tool-definition.md) | Parameters, endpoint mapping, response mapping |
| [Knowledge Graph &amp; AI skills](knowledge-graph.md) | Per-workspace data-relationship map served over MCP, plus AI skills composed into server instructions |
| [Usage Analytics](usage-analytics.md) | Usage reports on a page with CSV export and from your AI client: calls and active users by connector, role, department, period and person (every plan; for administrators, who can add the connector for others; names are off by default) |
| [Workspace memory](memory.md) | Personal and company memory AI clients save and search over MCP (Enterprise) |
| [Learning projects](learning-projects.md) | Keep what one colleague teaches the AI on an MCP server as skills for everyone (Team and Enterprise) |
| [MCP resources](mcp-resources.md) | Read-only resources on per-server endpoints: URIs, role visibility, fail-closed rules |
| [Deployment guide](deployment.md) | Docker, production setup, reverse proxy, env vars |
| [Authentication](deployment.md#authentication) | OAuth2, JWT, API keys, MCP auth modes |
| [Single sign-on](sso.md) | Entra ID, Google, Okta &amp; OIDC; role sync from directory groups; recovery codes — **self-hosted only** |
| [License FAQ](license-faq.md) | Plain-language AGPL explanation |

---

## FAQ

<details>
<summary><strong>How do I create a custom connector for Claude?</strong></summary>

Run AnythingMCP (self-hosted or [Cloud](https://cloud.anythingmcp.com)), import your API spec or pick a pre-built adapter, then add the gateway URL in Claude under **Plugins** → **Add** → **Add custom connector** (on plans that still show **Customize**: **Customize** → **Connectors** → **+ Add**). On AnythingMCP Cloud you can instead add AnythingMCP from the [Claude Directory](https://claude.ai/directory/anythingmcp) in one click. No code required — the [Claude guide](integrations/claude.md) walks through it in ~5 minutes.
</details>

<details>
<summary><strong>Can I build a ChatGPT app from my existing API?</strong></summary>

Yes. As of December 2025, OpenAI calls these **apps in ChatGPT** (the term now covers both interactive apps and data connectors), and they're built on MCP via the Apps SDK. AnythingMCP generates the MCP backend from your existing API: add it in ChatGPT under Plugins (+, **Add custom MCP server**), or use it as the tool layer of an Apps SDK app. See [Turn your API into a ChatGPT app](../README.md#use-it-from-claude-chatgpt-copilot-and-gemini).
</details>

<details>
<summary><strong>Do I need to know how to code?</strong></summary>

No. Importing an OpenAPI/Postman/WSDL spec, editing tools in the visual editor, and connecting Claude or ChatGPT are all point-and-click. Code only comes into play if you want to contribute a new adapter (a single JSON file) or self-host with custom infrastructure.
</details>

<details>
<summary><strong>What is an MCP server?</strong></summary>

An MCP server exposes tools to an AI agent over the [Model Context Protocol](https://modelcontextprotocol.io/) — an open standard from Anthropic. Once connected, the AI can call those tools to read data, run queries, or perform actions on your behalf. AnythingMCP is a self-hosted MCP server that wraps your existing APIs so you don't have to write one from scratch.
</details>

<details>
<summary><strong>How is AnythingMCP different from writing my own MCP server?</strong></summary>

You don't write code. AnythingMCP imports your OpenAPI / Postman / WSDL spec (or you point it at a database) and generates the MCP tools automatically. You also get auth, audit logging, RBAC, and a visual editor on top — features that would take weeks to build per service.
</details>

<details>
<summary><strong>Is AnythingMCP really open source?</strong></summary>

Yes. AnythingMCP is licensed under the [GNU AGPL v3](../LICENSE), an OSI-approved open-source license — the same model as Twenty, Cal.com, Grafana and Plausible. You can read, fork, modify, self-host and even offer it as a service; the AGPL's network copyleft simply requires that modifications to the software stay open. The only exception is code under `ee/` directories (cloud-operator features), which is commercially licensed and not needed for self-hosting. See the [License FAQ](license-faq.md).
</details>

<details>
<summary><strong>Is AnythingMCP free?</strong></summary>

Yes. AnythingMCP is free software under the AGPL v3. The self-hosted Community edition is free for any use, including commercial use, for up to 3 active users, with unlimited connectors and MCP servers. If you modify it and run it as a network service for others, the AGPL requires you to make your modified source available to those users. More users, single sign-on, SCIM, File Search beyond the 30-day trial and support come with Enterprise, on request: [contact us](https://anythingmcp.com/contact?plan=enterprise). Existing Starter and Team licence keys keep working. For commercial licensing without copyleft obligations: [info@helpcode.ai](mailto:info@helpcode.ai).
</details>

<details>
<summary><strong>Can I self-host?</strong></summary>

Yes — it ships as a Docker image and runs on your own infrastructure. Run `./setup.sh` or use the [Railway](https://railway.com/deploy/8-X4WD?referralCode=k30bPV) and [DigitalOcean](https://marketplace.digitalocean.com/apps/anythingmcp) one-click installs. There's also a managed [Cloud version](https://cloud.anythingmcp.com) if you'd rather not run it yourself.
</details>

<details>
<summary><strong>What about SOAP and WSDL?</strong></summary>

Built-in. AnythingMCP automatically parses WSDL documents and generates one MCP tool per SOAP operation. Useful for legacy enterprise APIs (SAP, Oracle, .NET WCF, banking middleware) that no AI client speaks natively.
</details>

<details>
<summary><strong>Is MCP dead now that agents use CLI tools?</strong></summary>

No — but the question conflates two problems. CLI is the right call when the model already knows the tool from training (`git`, `docker`, `kubectl`), the agent is acting for the builder, and a CLI actually exists. MCP wins when you need per-user auth, scoped permissions, audit logs, multi-tenant isolation, or SaaS integrations without a CLI. The mature pattern in 2026 is **hybrid**: CLI for local/dev tools, MCP for SaaS / multi-tenant / compliance-bound integrations. Full decision matrix on [anythingmcp.com/vs/cli](https://anythingmcp.com/vs/cli).
</details>

<details>
<summary><strong>Can the AI access my production database directly?</strong></summary>

Yes, with safety. PostgreSQL, MySQL, MariaDB, MSSQL, Oracle, MongoDB and SQLite are supported. Each tool is whitelisted, every invocation is audit-logged, and you can scope a connector to read-only credentials. See the [Database Connector Guide](connectors/database.md).
</details>

<details>
<summary><strong>How is auth handled?</strong></summary>

OAuth2 (PKCE + Client Credentials), Bearer Token, API Key, Basic Auth, query-parameter auth and HMAC request signing are supported, and SOAP connectors can send a WS-Security UsernameToken (PasswordText or PasswordDigest). Signed or encrypted WS-Security messages and TLS client certificates are not implemented yet. Credentials are stored AES-256-GCM encrypted at rest. Per-user MCP API keys are issued on top so each AI client gets its own key with usage tracking.
</details>
