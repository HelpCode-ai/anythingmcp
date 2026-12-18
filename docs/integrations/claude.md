# Connect AnythingMCP to Claude

> Setup guide for Claude (claude.ai, Claude Desktop, the mobile apps), Claude Code and Cursor.

[Back to README](../../README.md)

---

## Which URL to use

Every MCP server you create in AnythingMCP has its own endpoint. It exposes the connectors assigned to that server, and nothing else:

```
https://<your-host>/mcp/<server-id>
```

Copy it from the server's page (**MCP Servers → your server → MCP endpoint**). On AnythingMCP Cloud the host is `cloud.anythingmcp.com`; a self-hosted instance uses its own public URL.

There is also a shared endpoint, `https://<your-host>/mcp`. When a client connects to it, the sign-in asks which of your servers (or which workspace) the connection may reach; with a single server, it is picked for you. The Claude Directory listing below uses this shared endpoint.

On AnythingMCP Cloud the shared endpoint follows the Claude Directory policy, so it does not serve everything a workspace has: tools that generate images, video or audio with an AI model (text to speech included), cryptocurrency, trading and betting odds connectors, connectors that rely on an unofficial API, a few others kept out of the directory (such as Playtomic), and the write tools of payment and banking connectors are left out. These connectors are still in the catalog: add them to a server and use its own URL. This also holds for a connector you built yourself for an image, video or audio generation service. All of them stay available on the server's own URL above. A self-hosted instance serves the same tools on both URLs by default.

---

## Option 1: the Claude Directory (AnythingMCP Cloud)

AnythingMCP is listed in Claude's connector directory: [claude.ai/directory/anythingmcp](https://claude.ai/directory/anythingmcp). This is the fastest path if you use AnythingMCP Cloud.

1. Open [the AnythingMCP listing](https://claude.ai/directory/anythingmcp), or in Claude open **Plugins** and search for AnythingMCP.
2. Click **Connect**.
3. Sign in to AnythingMCP Cloud and approve access. If you have several MCP servers, choose the ones Claude may reach.

AnythingMCP Cloud needs a verified email address. If you sign in with an email and password that are not verified yet, the page asks for the 6-digit code from the verification email before you can approve. You can send a new code from there. You can also continue with Google, Microsoft or GitHub instead, which verifies the address without a code.

If your workspace has no apps yet, the page after approving says so. You can pick one of a few quick-setup apps there (Etsy, Telegram, WooCommerce, Odoo, Printify), or skip it: **Continue to Claude** works either way. A picked app is added without credentials, and you finish it in the chat. Telegram can be finished right on that page: **Create your Telegram bot** opens Telegram with a name and a username filled in (on a computer, scan the QR code with your phone), you confirm, press **Start** in the new bot's chat, and the page shows the bot as connected. Keep the suggested username: a bot whose username you change cannot be matched, and you then paste its token on the same page, as you can for a bot you already have. Back in Claude, you can add any catalog app by asking, for example "Connect my Telegram bot to AnythingMCP." Claude finds the connector and adds it. Passwords and keys are never typed into the chat: Claude gives you a link to a page where you enter them.

The listing always connects to AnythingMCP Cloud. For a self-hosted instance, use option 2.

---

## Option 2: a custom connector (claude.ai and Claude Desktop)

Adds one specific MCP server, on Cloud or on a self-hosted instance.

1. In Claude, open **Plugins** ([claude.ai/plugins](https://claude.ai/plugins)).
2. Click **Add** (top right), then **Add custom connector**.
3. Enter a name (for example AnythingMCP) and paste the endpoint URL, `https://<your-host>/mcp/<server-id>`, then click **Continue**.
4. Keep the detected authentication settings and click **Continue**.
5. Choose **Sign in now**, keep the default OAuth client and click **Add**.
6. Sign in to AnythingMCP and approve access.

Claude replaced **Customize** with a single **Plugins** page that holds skills, connectors and plugins; there is no separate Connectors tab any more (use the **Connectors** filter to list them). Free, Pro, Max and Ultra plans have it; Team plans get it gradually from November 30, 2026 and Enterprise plans in the following weeks. If your account still shows **Customize**, open **Customize → Connectors**, click **+ Add**, then **Add custom connector**; the remaining steps are the same.

Connectors added on claude.ai also appear in Claude Desktop and the mobile apps. The **Add to Claude** button in the server's Quick Connect panel opens the **Add custom connector** dialog directly on individual plans (Free, Pro, Max, Ultra). On Team and Enterprise plans it opens only the Plugins page, because there an owner adds custom connectors (see below).

### Team and Enterprise plans

On Team and Enterprise plans, an owner adds the custom connector once for the whole organization:

1. Open **Organization settings → Connectors**.
2. Click **Add**, hover **Custom** and select **Web**.
3. Enter a name and the endpoint URL, then finish the same steps as above.

Members then open **Plugins** (or **Customize → Connectors** where Claude still shows it), find the connector, click **Connect**, sign in to AnythingMCP and approve access.

Claude connects to custom connectors from Anthropic's cloud, so a self-hosted instance must be reachable on a **public HTTPS URL**; `localhost` does not work here. See the [Deployment Guide](../deployment.md).

### Claude Desktop and `claude_desktop_config.json`

Use **Plugins** → **Add** → **Add custom connector** in Claude Desktop as well. The `claude_desktop_config.json` file only launches local (stdio) commands: a remote URL entry in it is skipped as "not a valid MCP server configuration".

If you must use the config file, bridge the remote server through the [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) package (requires Node.js), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "anythingmcp": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<your-host>/mcp/<server-id>"]
    }
  }
}
```

`mcp-remote` runs the OAuth sign-in in your browser. To use an MCP API key instead, append `"--header", "X-API-Key:mcp_your_key"` to `args`.

---

## Option 3: Claude Code

Add the server from the command line:

```bash
claude mcp add --transport http anythingmcp https://<your-host>/mcp/<server-id>
```

Then run `/mcp` inside Claude Code and choose the server to sign in to AnythingMCP (OAuth).

With an MCP API key instead of OAuth (generate one on the server's page, under **API keys**):

```bash
claude mcp add --transport http anythingmcp https://<your-host>/mcp/<server-id> \
  --header "X-API-Key: mcp_your_key"
```

Check the connection:

```bash
claude mcp list
```

---

## Cursor

Use the **Open in Cursor** button in the server's Quick Connect panel, or add the server to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "anythingmcp": {
      "url": "https://<your-host>/mcp/<server-id>"
    }
  }
}
```

Cursor discovers the OAuth endpoints and asks you to sign in. To use an MCP API key instead, add `"headers": { "X-API-Key": "mcp_your_key" }`.

---

## Any MCP Client

AnythingMCP exposes standard **Streamable HTTP** MCP endpoints:

```
POST https://<your-host>/mcp/<server-id>   # one MCP server
POST https://<your-host>/mcp               # shared endpoint, scope chosen at sign-in
```

### Authentication Modes

Configure `MCP_AUTH_MODE` in your `.env` (self-hosted):

| Mode | Description |
|------|-------------|
| `oauth2` | OAuth 2.0 Authorization Code (PKCE) (the value in `.env.example`) |
| `legacy` | Static Bearer Token or API Key |
| `both` | Accepts either OAuth2 or legacy tokens |
| `none` | No authentication (development only) |

Per-user MCP API keys (`mcp_…`, generated on a server's page) are sent in the `X-API-Key` header:

```http
POST /mcp/<server-id> HTTP/1.1
X-API-Key: mcp_your_key
Content-Type: application/json
```

Clients that can only send a bearer token can send the same key as `Authorization: Bearer mcp_your_key`. AnythingMCP tells it apart from an OAuth access token by the `mcp_` prefix, and it gets the same permissions as with `X-API-Key`. The MCP connector of Anthropic's Messages API works this way:

```json
"mcp_servers": [
  {
    "type": "url",
    "url": "https://cloud.anythingmcp.com/mcp/<server-id>",
    "name": "anythingmcp",
    "authorization_token": "mcp_your_key"
  }
]
```

In `legacy` or `both` mode, the static `MCP_BEARER_TOKEN` / `MCP_API_KEY` from `.env` are accepted as well:

```http
POST /mcp/<server-id> HTTP/1.1
Authorization: Bearer YOUR_MCP_BEARER_TOKEN
Content-Type: application/json
```

### OAuth2 Flow

In `oauth2` or `both` mode, interactive clients authenticate with the
**Authorization Code + PKCE** flow (dynamic client registration is supported).
The `client_credentials` grant is refused with `unauthorized_client`: for
server-to-server integrations, use a per-user MCP API key (see above).

Clients discover the endpoints from:

```
GET https://<your-host>/.well-known/oauth-protected-resource/mcp/<server-id>
GET https://<your-host>/.well-known/oauth-authorization-server
```

### Test with the MCP Inspector

The [MCP Inspector](https://github.com/modelcontextprotocol/inspector) shows what this server exposes from the outside: `tools/list`, input schemas, a test call and the raw JSON-RPC messages. On the server page, open **Quick Connect → MCP Inspector** and run the command it shows (`npx @modelcontextprotocol/inspector --server-url <endpoint> --transport http`, Node 22.19+); the Inspector opens at http://localhost:6274 already pointed at this server. Sign in with OAuth, or add an `X-API-Key` header in the Inspector's server settings. Passing `--header "X-API-Key: <your key>"` also works, but leaves the key in your shell history. Never put a key in a link.

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| "No tools available" | Assign connectors to the MCP server, and check that their tools are enabled |
| Tools added later don't show up | Claude loads the tool list when it connects. Open the connector in Claude and choose **⋮ → Refresh tools list** |
| 401 Unauthorized | Sign in again from the client, or check the API key and that `MCP_AUTH_MODE` matches your auth method |
| Claude cannot reach a self-hosted instance | It needs a public HTTPS URL; `localhost` works only for local clients such as Claude Code and Cursor |
| Connection refused | Ensure the AnythingMCP backend is running (port 4000 by default) |

---

[Back to README](../../README.md)
