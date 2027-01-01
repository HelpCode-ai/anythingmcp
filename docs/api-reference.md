# API Reference

> Full REST API reference for AnythingMCP. All endpoints require JWT authentication unless noted.

[Back to README](../README.md)

---

## Authentication

Get a JWT token via login, then include it in all requests:

```bash
TOKEN=$(curl -s http://localhost:4000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"your-password"}' \
  | jq -r '.accessToken')

# Use in subsequent requests
curl -H "Authorization: Bearer $TOKEN" http://localhost:4000/api/connectors
```

Interactive Swagger docs are available at `http://localhost:4000/api/docs`.

---

## Auth Endpoints

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| POST | `/api/auth/register` | None | Register (first user becomes Admin) |
| POST | `/api/auth/login` | None | Login, returns JWT token |
| POST | `/api/auth/invite` | Admin | Invite a user via email |
| GET | `/api/auth/invite/verify` | None | Verify an invitation token |
| POST | `/api/auth/accept-invite` | None | Accept invitation and create account |
| POST | `/api/auth/forgot-password` | None | Request a password reset email |
| POST | `/api/auth/reset-password` | None | Reset password with token |

### Register

```bash
curl -s http://localhost:4000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"your-password","name":"Admin User"}'
```

A self-hosted instance answers with an `accessToken` for the new account. AnythingMCP Cloud answers `{ "verificationRequired": true, "message": "…" }` whether or not the address already has an account and sends the details by email; sign in with the same credentials to continue.

### Login

```bash
curl -s http://localhost:4000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"your-password"}'
```

Response:
```json
{
  "accessToken": "eyJhbGciOiJIUzI1NiIs..."
}
```

### Sign-in attempt limits

Every email and password sign-in counts against the address it names:
`POST /api/auth/login`, the password form of the MCP authorization page
(`/auth/login`), and accepting an invitation with an existing account's
password. Failed attempts are counted per address (trimmed, lower case)
whether or not it has an account, so the answer never says which addresses
have one.

- 10 failed attempts within 15 minutes pause password sign-in for that address
  for 15 minutes; 20 within an hour pause it for an hour.
- While paused, `POST /api/auth/login` answers `429` with `Retry-After` and
  "Too many sign-in attempts. Try again in N minutes, or reset your password."
  The authorization page shows the same text on the sign-in form.
- A successful sign-in starts the count again. Completing a password reset
  starts it again and ends any pause.
- A pause never affects signing in with Google, Microsoft, GitHub or single
  sign-on, an existing session, or the password reset flow.
- When an existing account's password sign-in is paused, its owner gets one
  email (at most one an hour) with the time and a link to reset the password.
- `POST /api/auth/forgot-password` sends at most 3 reset emails per address an
  hour. Further requests get the same answer, and no new link is made.
- Sign-ins are recorded as security events: `PASSWORD_LOGIN_SUCCESS`,
  `PASSWORD_LOGIN_FAILED` (with a `reason`) and `SIGN_IN_PAUSED`. For an
  address with no account, only a SHA-256 hash of the address is stored.

The per-address request limits (for example 5 sign-in requests a minute) apply
as before. Cloud and self-hosted behave the same. With `REDIS_URL` set, the
counters and the request limits live in Redis, are shared by every backend
process and survive a restart; without it, they are kept in memory per process
(bounded) and start again on restart.

### Invite User (Admin)

```bash
curl -s http://localhost:4000/api/auth/invite \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com","role":"EDITOR","mcpRoleId":"optional-role-id"}'
```

The response carries `inviteUrl`, the invitation link. It is shown this once:
only a hash of its token is stored, and `GET /api/users/invitations` lists
invitations without it. Inviting an address that already has a pending
invitation keeps that invitation and its expiry, applies the `role` and MCP
roles of this call to it and sends a new link; the earlier link stops working.
Links expire 48 hours after the invitation was created.

### Accept an invitation

`POST /api/auth/accept-invite` with `{"token":"…","password":"…","name":"…"}`
creates an account for an address that has none and adds it to the workspace;
an existing account proves itself with its current password or a dashboard
session. On AnythingMCP Cloud a new account starts with an unverified address:
the answer has `user.emailVerified: false` and `verificationRequired: true`, a
verification code is sent to the address, and the account is limited like any
unverified one until the code is entered (`POST /api/auth/verify-email`). On a
self-hosted instance the new account is verified straight away, as before.

### Edit a member's name and description (Admin)

**Settings → Users → Edit** next to the name, or the API:

```bash
curl -s -X PATCH http://localhost:4000/api/users/$USER_ID \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Ana Rossi","description":"Accounting, works with client A"}'
```

Send `name`, `description` or both; a field left out is not changed.

- `description` is a note for admins (role, department, the company the person
  works with), at most 500 characters. It belongs to the membership, so a
  person can have a different note in each workspace. Only `GET /api/users`
  (admins) returns it; the member never sees it. An empty string clears it.
- `name` (at most 100 characters) belongs to the account and is the name every
  workspace of that person shows. Self-hosted, an admin can always change it.
  On Cloud, only when the member belongs to no other workspace (a
  deactivated membership counts too); otherwise the answer is 409 with `code: "name_shared"`, and the member
  changes the name in Settings. For a member provisioned by SCIM the answer is
  409 with `code: "name_scim_managed"`: change the name in the identity
  provider.

Each change is logged as `MEMBER_PROFILE_CHANGED` with the names of the
changed fields, not their text.

### Create a workspace

`POST /api/organizations` with `{"name":"..."}` creates a workspace and makes
the caller its ADMIN. Cloud: any signed-in user. Self-hosted: only an ADMIN of
the active workspace (403 otherwise); see
[who may create a workspace](operations/member-visibility.md#who-may-create-a-workspace).

---

## Connector Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/connectors` | List all connectors |
| POST | `/api/connectors` | Create a connector |
| GET | `/api/connectors/:id` | Get connector with tools |
| PUT | `/api/connectors/:id` | Update connector |
| DELETE | `/api/connectors/:id` | Delete connector (cascades tools) |
| POST | `/api/connectors/:id/test` | Test API connection |
| POST | `/api/connectors/:id/import-spec` | Auto-import tools from connector's spec URL |
| POST | `/api/connectors/:id/import` | Import tools from any source |
| GET | `/api/connectors/export-all` | Export every connector of the organization as JSON (backup) |
| POST | `/api/connectors/import-all` | Import connectors from an export, sent as a JSON body |
| GET | `/api/connectors/:id/export?format=json\|yaml` | Export one connector and its tools as a JSON (default) or YAML file |
| POST | `/api/connectors/import` | Import connectors from the text of a JSON or YAML export file (not the same as `:id/import`) |
| PUT | `/api/connectors/:id/env-vars` | Set environment variables |
| POST | `/api/connectors/:id/oauth/authorize` | Start OAuth2 authorization flow (returns redirect URL) |
| GET | `/api/mcp-oauth/callback` | OAuth2 callback — exchanges code for tokens |

### After the plan has ended (Cloud)

On AnythingMCP Cloud, once a workspace's trial or plan has ended, every request that creates, changes or deletes a
connector, a tool, one of their settings or a stored credential, starts a sign-in at a provider, runs a tool as a
test, or changes an existing MCP server answers 403 with `code: "PLAN_ENDED"`, with a dashboard session and with a
management key alike. Reading, exporting connectors, and choosing and paying a plan still work. So does deleting the
account or the whole workspace; deleting the workspace also deletes its connectors, tools and stored credentials.
Nothing is blocked while the bank is still processing a payment. The list of routes is in
`packages/backend/src/plan-caps/plan-ended.routes.ts`. Self-hosted installations are never blocked.

### Export and Import a Connector

`GET /api/connectors/:id/export` writes the same envelope as `export-all` with a
single entry in `connectors`, so its file can be restored with either import
endpoint. `authConfig` (OAuth and other stored credentials) is never exported:
re-authorize the connector after importing it. Secret environment variables
and headers are included only for admins signed in to the dashboard or using a
`MANAGEMENT_ADMIN` key. For other roles, and for any `MANAGEMENT_READ` key, they
are empty and named in `maskedEnvVars` / `maskedHeaders`, and a secret still written in an HTTP
base URL (a webhook token, a key, `user:password@`) shows as `********`; see
[Secrets typed into the base URL](connectors/rest.md#secrets-typed-into-the-base-url). Per-tool `useProxy`, annotation
overrides and role access are not exported.

On AnythingMCP Cloud, once a workspace's plan or trial has ended, only an administrator can export (both
endpoints answer everyone else with 403), and the file holds no credential, whatever kind of key asks for it:
every environment variable and every fixed header is empty and named in `maskedEnvVars` / `maskedHeaders`
(a reference such as `Bearer {{API_TOKEN}}` stays), and a credential typed into an address, a setting or a tool
shows as `********`. The licence page of such a workspace offers the same file. Self-hosted exports are unchanged.

```bash
curl -s "http://localhost:4000/api/connectors/$ID/export?format=yaml" \
  -H "Authorization: Bearer $TOKEN" -OJ
```

```yaml
version: '1.0'
exportedAt: '2026-10-21T10:00:00.000Z'
secretsIncluded: false
connectors:
  - name: Acme CRM
    type: REST
    baseUrl: https://api.acme.test
    authType: OAUTH2
    envVars:
      ACME_API_KEY: ''
    maskedEnvVars:
      - ACME_API_KEY
    tools:
      - name: acme_list_contacts
        isEnabled: true
        endpointMapping:
          method: GET
          path: /contacts
```

`POST /api/connectors/import` takes `{ "content": "<file text>" }`, parses it as
YAML (JSON is accepted too), validates it like `import-all` and imports into
the caller's organization, skipping connectors whose name already exists.
Viewers get 403. A syntax error returns 400 naming the line and column.

```bash
curl -s http://localhost:4000/api/connectors/import \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "$(jq -Rs '{content: .}' acme-crm.anythingmcp.yaml)"
```

### Create Connector

```bash
curl -s http://localhost:4000/api/connectors \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "My API",
    "type": "REST",
    "baseUrl": "https://api.example.com",
    "authType": "BEARER_TOKEN",
    "authConfig": {"token": "api-token"},
    "specUrl": "https://api.example.com/openapi.json"
  }'
```

**Connector types:** `REST`, `SOAP`, `GRAPHQL`, `DATABASE`, `MCP`

**Auth types:** `NONE`, `API_KEY`, `BEARER_TOKEN`, `BASIC_AUTH`, `OAUTH2`, `WS_SECURITY`, `CERTIFICATE`, `CONNECTION_STRING`

### Import Tools

```bash
# From OpenAPI/Swagger spec URL
curl -s http://localhost:4000/api/connectors/$ID/import-spec \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"specUrl": "https://api.example.com/openapi.json"}'

# From Postman collection
curl -s http://localhost:4000/api/connectors/$ID/import \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"source": "postman", "url": "https://postman.com/collections/abc123"}'

# From cURL commands
curl -s http://localhost:4000/api/connectors/$ID/import \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"source": "curl", "content": "curl -X GET https://api.example.com/users"}'

# From GraphQL introspection
curl -s http://localhost:4000/api/connectors/$ID/import \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"source": "graphql", "url": "https://api.example.com/graphql"}'

# From WSDL
curl -s http://localhost:4000/api/connectors/$ID/import \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"source": "wsdl", "url": "https://service.example.com/api?wsdl"}'

# From custom JSON
curl -s http://localhost:4000/api/connectors/$ID/import \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"source": "json", "content": "[{\"name\":\"tool\",\"description\":\"desc\",...}]"}'

# From a HAR file (browser network capture) — the UI slims the file (strips
# response bodies, cookies and credential headers) before upload; do the same
# before sending one by hand.
curl -s http://localhost:4000/api/connectors/$ID/import \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"source": "har", "content": "{\"log\":{\"version\":\"1.2\",\"entries\":[...]}}"}'
```

### Set Environment Variables

```bash
curl -s -X PUT http://localhost:4000/api/connectors/$ID/env-vars \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"envVars": {"API_SECRET": "value", "TENANT_ID": "abc"}}'
```

---

## Tool Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/connectors/:id/tools` | List tools for connector |
| POST | `/api/connectors/:id/tools` | Create a single tool |
| POST | `/api/connectors/:id/tools/bulk` | Bulk create tools |
| PUT | `/api/connectors/:id/tools/:toolId` | Update a tool |
| DELETE | `/api/connectors/:id/tools/:toolId` | Delete a tool |

### Create Tool

```bash
curl -s http://localhost:4000/api/connectors/$ID/tools \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "get_user",
    "description": "Get user by ID",
    "parameters": {
      "type": "object",
      "properties": {
        "id": {"type": "integer", "description": "User ID"}
      },
      "required": ["id"]
    },
    "endpointMapping": {
      "method": "GET",
      "path": "/users/{id}"
    }
  }'
```

### Bulk Create Tools

```bash
curl -s http://localhost:4000/api/connectors/$ID/tools/bulk \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"tools": [...]}'
```

See [Tool Definition Format](tool-definition.md) for the full schema.

---

## MCP Server Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/mcp-servers` | List MCP server configurations |
| POST | `/api/mcp-servers` | Create MCP server config |
| PUT | `/api/mcp-servers/:id` | Update MCP server config |
| DELETE | `/api/mcp-servers/:id` | Delete MCP server config |

---

## Audit Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/audit/invocations` | List invocations (with filters) |
| GET | `/api/audit/stats` | Get invocation stats (24h, 7d, total) |
| GET | `/api/audit/tool-performance` | Per-tool latency percentiles, failure rates and last recorded errors |
| GET / PUT | `/api/usage-analytics/settings` | Admin: switch [usage reports](usage-analytics.md), and user names in them, on or off ([defaults](usage-analytics.md#the-two-switches)), and choose the report without figures per person (`split`: `role` or `group`) |
| GET | `/api/usage-analytics/report` | Admin: calls per day and a paged table by person, by connector, by group or in detail (`from`, `to`, `view`, `people`, `connectors`, `groups`, `limit`, `offset`); 409 while usage reports are off |
| GET | `/api/usage-analytics/report/options` | Admin: the connectors, people and groups the report can be limited to |
| GET | `/api/usage-analytics/report/export` | Admin: that table as CSV (`separator`: `comma` or `semicolon`), at most 50,000 rows |
| GET / POST | `/api/usage-analytics/groups` | Admin: list the [groups for usage reports](usage-analytics.md#groups-of-people) and who is in them, or create one. A group gives no access |
| PATCH / DELETE | `/api/usage-analytics/groups/:id` | Admin: rename or delete a group |
| PUT | `/api/usage-analytics/groups/members` | Admin: put members into a group, or into none, from the current calendar month on |
| POST | `/api/usage-analytics/groups/import` | Admin: the same for many members from CSV text; only a preview without `apply` |
| GET | `/api/usage-analytics/connector` | Admin: the built-in [Usage Analytics](usage-analytics.md) connector of the workspace, or `null` |
| POST | `/api/usage-analytics/connector` | Admin: add that connector, or take it over when its owner is no administrator any more |

### Query Invocations

Filters: `toolId`, `status` (`SUCCESS`, `ERROR` or `TIMEOUT`; any other value answers 400), `search` (tool name contains), `connectorId`, `mcpServerId`. Paging: `limit` (1 to 200, default 100; a larger value returns 200 rows) and `offset`.

```bash
# The last 20 failed calls
curl -s "http://localhost:4000/api/audit/invocations?status=ERROR&limit=20" \
  -H "Authorization: Bearer $TOKEN"

# Calls of tools whose name contains "get_user", second page of 50
curl -s "http://localhost:4000/api/audit/invocations?search=get_user&limit=50&offset=50" \
  -H "Authorization: Bearer $TOKEN"
```

#### Calls recorded without content

Calls to eBay (the `ebay-sell` and `ebay-browse` catalog connectors, and any
connector or tool whose address is on `ebay.com`) are recorded without their
content, on Cloud and self-hosted alike. eBay cannot be opted out. Operators
can add other hosts (and their subdomains) to the same policy via the
`CONTENT_FREE_HOSTS` environment variable, without replacing eBay. Use a
comma-separated list of host names, not URLs, ports or wildcards, and restart
the backend. The policy also applies to connectors installed earlier. Such a row has
`input: {"_amcp_not_stored": true}`, `output: null` and no `intent`; tool, time,
status, duration, connector, user and client are recorded as usual, so counts,
limits, error rates and alerts do not change. A failed call keeps the HTTP
status and the existing reduced error summary (known OAuth and GraphQL
codes, and eBay error numbers, codes, API and category when present). The
original error message is never stored: for the most frequent
numbers the row has a fixed explanation of ours instead, for example
`404 Not Found: eBay error 25713 (the offer is not available): eBay names API_INVENTORY, REQUEST. Details are not stored for this connector.`
The failure alert carries the same text.

The response cache (`cacheTtl`) is not used for these calls and the
[knowledge graph](knowledge-graph.md) learns nothing from them. A code run that
uses such a connector is recorded the same way, including its later calls to
other connectors. Rows written before this rule existed are not changed: they go
when the log is pruned or the connector is deleted.

### Get Stats

```bash
curl -s http://localhost:4000/api/audit/stats \
  -H "Authorization: Bearer $TOKEN"
```

Response:
```json
{
  "last24h": 142,
  "last7d": 1053,
  "total": 8721
}
```

### Tool Performance

The **Tool performance** table on `/analytics` shows calls, failure rate,
p50/p95/p99 latency and the last recorded error for each tool and MCP server.
Its own time selector defaults to the last 24 hours; connector and MCP server
filters narrow the results. This view is available on Cloud and self-hosted
editions, using the invocation history still retained by the instance.

```bash
curl -s "http://localhost:4000/api/audit/tool-performance?hours=24&connectorId=<connectorId>&mcpServerId=<serverId>&limit=25&offset=0" \
  -H "Authorization: Bearer $TOKEN"
```

All results belong to the signed-in user's organization. Optional parameters:

| Parameter | Default | Bounds / meaning |
|-----------|---------|------------------|
| `hours` | `24` | Integer from 1 to 2160 (90 days), rolling window |
| `connectorId` | All connectors | A connector in the user's organization |
| `mcpServerId` | All servers | An MCP server in the user's organization |
| `limit` | `25` | Integer from 1 to 100 |
| `offset` | `0` | Non-negative integer; increase by `limit` for the next page |

Response:

```json
{
  "items": [{
    "toolId": "tool-1",
    "toolName": "search_orders",
    "connectorId": "connector-1",
    "connectorName": "Orders",
    "mcpServerId": null,
    "mcpServerName": null,
    "calls": 10,
    "errors": 2,
    "errorRate": 20,
    "latencySampleCount": 8,
    "p50Ms": 120,
    "p95Ms": 430,
    "p99Ms": 486,
    "lastError": "Request timed out",
    "lastErrorAt": "2026-11-04T10:00:00.000Z"
  }],
  "hasMore": false
}
```

`errors` includes both `ERROR` and `TIMEOUT`; `errorRate` is a percentage.
Counts include the repeated failures represented by each stored record.
Percentiles use only stored, non-null duration samples, without repeating the
first duration for every deduplicated failure. `latencySampleCount` reports
that sample count; absent latencies are `null`, while `0` is a valid duration.
Repeated failures retain their first recorded server, so server attribution
and the last recorded error reflect the saved history rather than every
individual request. A null server means direct calls without a recorded MCP
server. Same-name tools from different connectors remain separate.

Rows are ordered by call count, with stable identity-based tie-breaking.
`hasMore` indicates whether another page exists. The rolling window may change
between page requests as new calls arrive.

### Replay a Tool Call

When viewing an audit log entry in the dashboard (`/logs`), click **Copy as cURL** in the expanded row to copy a command that replays the recorded MCP `tools/call` against the server's endpoint:

```bash
curl -sS -X POST 'http://localhost:4000/mcp/<serverId>' \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2025-06-18" \
  -H "X-API-Key: $AMCP_MCP_API_KEY" \
  --data-binary @- <<'JSON'
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"<tool>","arguments":{...}}}
JSON
```

Export your key as `AMCP_MCP_API_KEY` (or `AMCP_ACCESS_TOKEN` when the server operates in OAuth2 mode) to run the command directly from your terminal. Arguments whose names look like credentials (passwords, tokens, keys) are replaced with `[REDACTED]`, and the command then starts with a comment saying so: fill them in before running it. A [call recorded without content](#calls-recorded-without-content) has no arguments to copy, so the button is disabled.

---

## Roles & Access Control

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/roles` | List all roles |
| POST | `/api/roles` | Create a custom role |
| PUT | `/api/roles/:id` | Update a role |
| DELETE | `/api/roles/:id` | Delete a role |
| GET | `/api/roles/:id/tools` | List tool access for a role |
| PUT | `/api/roles/:id/tools` | Set tool access whitelist |
| PUT | `/api/roles/:id/tools/:toolId/rate-limit` | Update rate limits on an existing tool grant |
| GET | `/api/roles/members` | List members with every MCP role they hold and the connectors those roles reach |
| GET | `/api/roles/assignments/:userId` | List a member's MCP roles, with where each comes from |
| PUT | `/api/roles/assignments/:userId` | Replace a member's manual MCP roles |
| PUT | `/api/roles/assign/:userId` | Deprecated: set one MCP role. Use `PUT /api/roles/assignments/:userId` |

### Create Role with Tool Whitelist

```bash
# 1. Create role
ROLE_ID=$(curl -s http://localhost:4000/api/roles \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name": "Sales Team", "description": "Access to CRM tools only"}' \
  | jq -r '.id')

# 2. Set tool whitelist
curl -s -X PUT http://localhost:4000/api/roles/$ROLE_ID/tools \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"toolIds": ["tool-id-1", "tool-id-2", "tool-id-3"]}'
```

### Assign roles to members

A member can hold several MCP roles and may call the **union** of their tools:
each role adds tools, none takes any away. A role comes from one of two
sources:

- `manual`: set by an admin, under **Settings → Roles** or with
  `PUT /api/roles/assignments/:userId`.
- the single sign-on group sync (for example `entra`): set by the
  provider's role mappings ([SSO guide](sso.md#3-map-directory-groups-to-roles)).
  Change these in the mappings, not on the member.

`PUT /api/roles/assignments/:userId` replaces only the member's **manual**
roles in your workspace; roles from group sync stay.

```bash
curl -s -X PUT http://localhost:4000/api/roles/assignments/$USER_ID \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"roleIds": ["'$ROLE_ID'"]}'
```

`GET /api/roles/members` returns every member of your workspace with all their
roles (`roles[]`: `roleId`, `roleName`, `source`, and `global` for a grant that
applies in every workspace) and `connectors`, the connectors those roles reach.
`connectors` is `null` when roles do not limit the member: a workspace ADMIN,
or a member with no role while no role of the workspace has a tool list.
`GET /api/users` also returns all roles of each member in `mcpRoles`; its
`mcpRoleId` and `mcpRole` fields are deprecated and hold one role at most.

### Per-tool rate limits

An administrator can set optional minute and hour limits on an existing
role/tool grant, under **Settings → Roles → Manage tools** or through the API.
`GET /api/roles/:id/tools` returns `callsPerMinute` and `callsPerHour` on each
grant.

```bash
curl -s -X PUT "http://localhost:4000/api/roles/$ROLE_ID/tools/tool-id-1/rate-limit" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"callsPerMinute": 100, "callsPerHour": 10000}'
```

Each value must be a positive integer (at most 2,147,483,647), or `null` for
unlimited. Omitted fields keep their current value. New grants start unlimited.
Updating the tool whitelist preserves limits on retained grants; removing a
grant deletes its policy. System roles cannot be modified. Configuration is
restricted to grants and tools in the administrator's workspace.

Limits are **per principal and tool within a workspace**, shared across MCP
servers. Each user has one budget per tool, shared by their sessions and all of
their API keys, so creating another key does not raise it. Limits are not
shared by every member of a role. Nested Code Mode `amcp.run` calls use the
same budget as direct calls. A saved code tool can also have its own limit.

For multiple granting roles, resolve **each window independently**: the largest
value wins, and `null` means unlimited for that window. For example, a role
granting 100/min and 200/hour combined with one granting 10/min and 10,000/hour
allows **100/min and 10,000/hour**, even though neither role grants that pair
alone. A granting role with both windows unlimited removes the per-tool limit.
Workspace ADMINs and unrestricted members with no MCP role in a workspace
without whitelists have no per-tool limit; the existing principal limiter
still applies to them.

Both configured windows must allow the call. Each fixed window starts on its
first admitted call and expires after 60 or 3,600 seconds respectively. Admitted
calls count even when answered from the response cache or when the upstream
fails. Refused calls do not consume either budget or extend the windows. A
refusal is an MCP tool result with `isError: true`; its text contains an error
naming the tool and reached limit, plus `retryAfter` in seconds. If both limits
are reached, the retry time is the longer wait. No upstream call is made.

Cloud and self-hosted use the same implementation. With Redis configured,
admission and expiry are atomic across replicas. If configured Redis is
unavailable, calls fail open with a warning; there is no process-local fallback.
Without Redis configured, counters are process-local, reset on restart, and
are **not shared across replicas**. Local storage is bounded to 10,000
principal/tool/workspace buckets; expired buckets are reclaimed when capacity
is needed. When full, calls for new buckets are allowed without tracking and
a warning is logged at most once a minute. Existing buckets remain enforced.

Workspaces without any configured limits skip rate-policy lookups using a
bounded, five-second presence cache. Configuration changes invalidate this
cache immediately on the instance handling the edit; other replicas observe
new limits within five seconds. Positive policies are still read fresh per
call, so cached presence never replaces the caller's current role policy.

### Member visibility

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/settings/member-visibility` | Any member: `{ mode, restrictedForMe }` of the current workspace |
| PUT | `/api/admin/settings/member-visibility` | Admin: set `{ "mode": "open" }` or `{ "mode": "restricted" }` |

In a workspace set to `restricted`, a member who is not an admin gets only
their own calls from the audit endpoints, only the connectors their roles
reach, only the MCP servers they own, and 404 for the others. A connector they can see but do not
own comes back in a reduced view marked `memberView: true`: `id`, `name`,
`type`, `icon`, `isActive`, `credentialScope`, `setupStatus`, `authStatus`,
`authStatusCode`, and of each allowed tool `id`, `name`, `description` and
`isEnabled`; no address, variables, headers, instructions or endpoint
mappings. Admins and `open` workspaces (the default) see everything. What each endpoint returns, how it combines with
roles and SSO group mapping, and what stays visible:
[member visibility](operations/member-visibility.md).

```bash
amcp api GET /api/settings/member-visibility
amcp api PUT /api/admin/settings/member-visibility --data '{"mode":"restricted"}' --yes
```

---

## MCP API Keys

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/mcp-keys` | List your MCP API keys |
| POST | `/api/mcp-keys` | Generate a new MCP API key |
| POST | `/api/mcp-keys/:id/revoke` | Revoke (deactivate) an MCP API key |
| DELETE | `/api/mcp-keys/:id` | Delete an MCP API key |

### Generate API Key

```bash
curl -s http://localhost:4000/api/mcp-keys \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name": "My Claude Desktop Key", "mcpServerId": "optional-server-id"}'
```

A key created with `mcpServerId` (as the dashboard does, from a server's page)
works only for that server: on `/mcp/<that server>`, and on the shared `/mcp`
with that server's tools. Other servers answer `403`. The server must be one of
an organization you belong to, and deleting it deactivates its keys. While the
server is deactivated its keys reach no tools, on either endpoint. A key
created without `mcpServerId` reaches every server of your organization.

### CLI

The repository includes the [`amcp` CLI](../packages/cli/README.md) for logging
in with an MCP API key, listing and describing tools, and calling them on a
specific server. Build it with
`npm run build -w packages/cli`, then run:

```bash
node packages/cli/dist/index.js login --url http://localhost:4000 --server YOUR_SERVER_ID
node packages/cli/dist/index.js tools ls
node packages/cli/dist/index.js tools describe YOUR_TOOL_NAME
node packages/cli/dist/index.js tools call YOUR_TOOL_NAME --args '{"id":"123"}' --json
```

The CLI constructs `/mcp/<serverId>` from the instance URL and server ID.
The `/api/*` endpoints in this reference use a JWT, while the CLI connects to
MCP with an MCP API key.

---

## Site Settings (Admin)

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/admin/settings/smtp` | Get the workspace SMTP configuration (never returns the password) |
| PUT | `/api/admin/settings/smtp` | Update the workspace SMTP configuration |
| DELETE | `/api/admin/settings/smtp` | Remove it; mail goes through the platform sender again |
| POST | `/api/admin/settings/smtp/test` | Test the workspace SMTP connection (5 calls a minute) |
| GET | `/api/admin/settings/footer-links` | Get footer link configuration |
| PUT | `/api/admin/settings/footer-links` | Update footer links |

On Cloud, the workspace SMTP host goes through the outbound SSRF guard, both
when it is saved and on every connection, and the connection uses the address
that was checked: private, loopback and link-local addresses are refused.
Self-hosted, the workspace admin is the operator, so the host is used as
entered and an internal relay keeps working. On both, the password is stored
encrypted with `ENCRYPTION_KEY`, mail sent through the workspace SMTP cannot
attach local files or URLs, and a failed test reports the kind of failure
(refused, timed out, authentication, TLS) without the server's reply.

---

## Health Check

```bash
curl http://localhost:4000/health
```

No authentication required.

---

[Back to README](../README.md) | [Tool Definition Format](tool-definition.md) | [Deployment Guide](deployment.md)
