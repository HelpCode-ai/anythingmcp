# Observability

Three pipelines. All three are opt-in for self-hosters: the default install ships nothing externally.

## 1. Structured logs (Pino, always on)

Every HTTP request emits one JSON line at completion (or earlier on error), tagged with:

- `req.id` — UUID, present on the response as `X-Request-Id`. Quote it in bug reports.
- `userId` / `orgId` / `authMethod` — propagated from the authenticated request.
- `req.method`, `req.url` (path only, no query string), `res.statusCode`, `responseTime`.
- `req.mcpMethod` (the `Mcp-Method` header, on MCP requests), `req.userAgent`, `req.ip` (first `X-Forwarded-For` hop, else the socket address).

Request and response headers are not logged (`packages/backend/src/common/log-serializers.ts` keeps only the fields above), so no credential header can reach a line. As a second line of defence, pino also strips:
- headers: `authorization`, `cookie`, `x-api-key`, `set-cookie`.
- bodies: any `password`, `token`, `refreshToken`, `accessToken`, `apiKey`, `secret` field.

Log level: `LOG_LEVEL` env (default `info`). Format: `pino-pretty` in dev, JSON in prod.

`/health` is excluded from autoLogging — it's hit every few seconds by liveness probes.

Forward to:
- Loki / Promtail (recommended for self-hosted)
- CloudWatch Logs / Datadog / Logtail (managed)
- Whatever already eats JSON in your stack

## 2. Errors (Sentry, opt-in)

Set `SENTRY_DSN` on the process that should report: the backend, the frontend, or both (with the unified image, the same variable serves both; with separate containers, give each its own project's DSN). Unset = no-op, and nothing about Sentry appears on the page.

The DSN is read **at runtime**. The frontend's root layout hands it to the browser from the container's env, so the published image contains no DSN and every installation reports to its own Sentry, or to none. `NEXT_PUBLIC_SENTRY_DSN` is no longer read: Next.js inlines `NEXT_PUBLIC_*` at build time, which never worked with the prebuilt image.

Backend (`@sentry/nestjs`) auto-instruments http/express/prisma. `SentryGlobalFilter` reports exceptions that become a 500; `HttpException`s (4xx, auth failures) are expected and are not reported. Events are tagged `org_id` with the internal organization id: never an e-mail or a name.

Frontend (`@sentry/nextjs`) wires browser / server / edge runtimes; `error.tsx`, `global-error.tsx` and `onRequestError` report what reaches them. Browser events are sent to `/monitoring` on the same origin and forwarded to Sentry, so ad blockers do not drop them; put that path behind a reverse proxy that does not forward the client address (see `deploy/cloud/Caddyfile`).

What leaves the process is an allowlist (`packages/backend/src/common/sentry-scrub.ts`, `packages/frontend/src/lib/sentry-scrub.ts`): request method, URL without query string or fragment, and the `user-agent` header. No request bodies (MCP tool arguments), cookies, query strings (OAuth codes, invitation and reset tokens), fragments (licence keys), IP addresses or user. Outgoing HTTP breadcrumbs and spans lose their query string, where some upstream APIs take their key; console breadcrumbs are dropped. Spans carry no MCP tool arguments or results and no AI prompts: the SDK's `dataCollection` option turns every such category off, and the scrubbers drop those span attributes as a second line of defence. Session replay is off.

| Env | Default | Purpose |
|---|---|---|
| `SENTRY_DSN` | unset | enables reporting for the process that reads it |
| `SENTRY_ENVIRONMENT` | `NODE_ENV` | environment tag |
| `SENTRY_RELEASE` | image build | release tag; the published image sets it to the commit |
| `SENTRY_TRACES_SAMPLE_RATE` | 0 | backend (or Next.js server) transactions |
| `SENTRY_PROFILES_SAMPLE_RATE` | 0 | backend CPU profiling |
| `SENTRY_BROWSER_TRACES_SAMPLE_RATE` | 0 | browser transactions (frontend container) |
| `SENTRY_VERIFY_TOKEN` | unset | enables the one-off checks below; unset it afterwards |

Set rates between `0` and `1`. `0.1` = 10 %.

With `SENTRY_TRACES_SAMPLE_RATE` and `SENTRY_MCP_TRACES_SAMPLE_RATE` both `0` (the default), the backend does not load Sentry's tracing instrumentation at all. Any rate above `0` loads it for every request, sampled or not, which costs CPU on a busy server: keep tracing for short investigations.

To confirm the pipeline end to end, set `SENTRY_VERIFY_TOKEN` and:

- backend: `curl -H "x-sentry-verify: $TOKEN" https://<host>/health/sentry-verify` → a 500 and an event "Sentry verification (backend)";
- frontend server: `curl -H "x-sentry-verify: $TOKEN" https://<host>/sentry-verify`;
- browser: open `https://<host>/sentry-verify#$TOKEN`.

Without the variable all three answer 404.

## 3. Distributed tracing (OpenTelemetry, opt-in)

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (backend only). Auto-instrumentations cover http/express/pg/mysql/redis. `fs` spans are disabled (they'd be 90 % of cold-start noise) and `/health` is excluded.

URLs are reduced before a span is exported: query parameters keep their names and lose every value (`?api_key=REDACTED`), token-like path segments (Telegram's `/bot<token>/`, a JWT, a long random key) become `REDACTED`, and user-info and fragments are dropped. The same applies to a URL quoted in a span's name, its status message or a recorded exception. This holds in both deployment modes whenever the endpoint is set; AnythingMCP Cloud does not set it. A short key in a path that reads like an ordinary id cannot be told apart from one and is exported as it is.

With the endpoint set, the OpenTelemetry SDK also sends the backend's log lines to `<endpoint>/v1/logs` (its default), the same lines as on stdout. Set `OTEL_LOGS_EXPORTER=none` to keep them out of the collector.

Service identity:

| Env | Default |
|---|---|
| `OTEL_SERVICE_NAME` | `anythingmcp-backend` |
| `OTEL_SERVICE_VERSION` | `APP_VERSION` (from `package.json`) |
| `OTEL_DEPLOYMENT_ENVIRONMENT` | `NODE_ENV` |

The `service.version` value now comes from `APP_VERSION` (resolved from `package.json`), with `APP_COMMIT` and `APP_BUILD_DATE` available as build-time env vars.

Auth: standard `OTEL_EXPORTER_OTLP_HEADERS` (e.g. `authorization=Bearer …`).

### Tool-call spans

Every MCP tool call gets its own span, following the OpenTelemetry MCP
semantic conventions: `tools/call {tool}` (kind `SERVER`), with the upstream
HTTP request as its child span. Its attributes are fixed and contain no data
of the call:

| Attribute | Value |
|---|---|
| `mcp.method.name` | `tools/call` |
| `gen_ai.operation.name` | `execute_tool` |
| `gen_ai.tool.name` | the tool name |
| `anythingmcp.organization.id`, `anythingmcp.mcp_server.id` | ids of the workspace and the MCP server |
| `anythingmcp.connector.id`, `anythingmcp.connector.type` | the connector the tool belongs to |
| `anythingmcp.tool.status` | `success` or `error` |
| `anythingmcp.upstream.status_code` | the upstream HTTP status of a failed call |
| `error.type` | `tool_error`, or the error's code or class name |

Parameter values, response bodies, URLs (with their query strings), headers
and error messages are never added; a failed call is described by
`error.type` only (`packages/backend/src/mcp-server/tool-call-span.ts`).

### Tool-call metrics (OTLP)

The same endpoint also receives the tool-call metrics that
[`/metrics`](#6-prometheus-metrics-opt-in) serves, at `<endpoint>/v1/metrics`,
every `OTEL_METRIC_EXPORT_INTERVAL` ms (60 s by default). Both work alone or
together; neither needs the other.

| Metric | Type | Attributes |
|---|---|---|
| `anythingmcp.tool_calls` | counter | `anythingmcp.connector.type`, `anythingmcp.tool.status` |
| `anythingmcp.tool_call.duration` | histogram (s, same buckets as `/metrics`) | `anythingmcp.connector.type`, `anythingmcp.tool.status` |
| `anythingmcp.tool_call.upstream_errors` | counter (4xx/5xx upstream answers only) | `anythingmcp.connector.type`, `anythingmcp.upstream.status_class` |

With `METRICS_TOOL_LABELS=true` all three also carry `anythingmcp.connector.id`
and `gen_ai.tool.name`, exactly like the Prometheus labels: never on Cloud,
where thousands of workspaces would each add their own series. Once a meter
provider is registered, the auto-instrumentations add their standard HTTP
metrics as well (`packages/backend/src/common/otel-metrics.ts`).

Suggested collectors:
- Self-hosted: Tempo + Grafana, or Jaeger.
- Managed: Honeycomb, Lightstep, Datadog APM (via OTLP receiver).

Sentry's tracing pipeline is independent. Both can run side by side — Sentry for error correlation, OTLP for an in-house collector — and that's intentional.

## 4. Host jobs (AnythingMCP Cloud droplet only)

Two systemd timers run on the managed cloud host, installed by `.github/workflows/deploy-cloud.yml`. Both read their settings from `/opt/anythingmcp-cloud/.env` and mail through the same `SMTP_*` the backend uses. Self-hosted installs have neither.

| Timer | Script | When | Mails |
|---|---|---|---|
| `anythingmcp-probe.timer` | `deploy/cloud/uptime-probe.sh` | every minute | `UPTIME_ALERT_TO`, on a change of state only (down, recovered) |
| `anythingmcp-stuck-report.timer` | `deploy/cloud/stuck-users-report.sh` | Monday 07:00 Europe/Berlin | `REPORT_TO`, falling back to `UPTIME_ALERT_TO` |

The weekly report lists, for the last 7 days with 30-day context: organizations whose tool calls have never succeeded (marked NEW or STILL STUCK against the previous report, whose list is kept in `/var/lib/anythingmcp-report/stuck-orgs`), grouped by the likely cause of their most frequent error (provider quota or billing, credentials, configuration, not reachable, other), with every "other" and every org whose admin has a company address listed and free-mail orgs in a known cause only counted; catalog connectors at 0 % success, or under 20 % with at least 5 calls, across all organizations; signups that never created a connector or never made a call; the funnel of the organizations created in the window (AI client connected, catalog searched from a chat or in the store, setup started and completed, has a connector, successful call) next to the previous week's cohort; and Etsy apps waiting for Etsy's approval (keys refused this week, approved this week, still pending). It only reads the database, never selects tool inputs, outputs or credentials, and scrubs error texts (one line, no URL query strings, e-mail addresses or long tokens, 150 characters). It does contain customer e-mail addresses, so send it to the team only.

| Env (in the host `.env`) | Default | |
|---|---|---|
| `REPORT_TO` | `UPTIME_ALERT_TO` | Recipients, comma-separated. With neither set the report goes to the journal only. |
| `REPORT_WINDOW_DAYS` | `7` | Length of the reporting window. |
| `REPORT_TZ` | `Europe/Berlin` | Time zone for the times in the report. |
| `REPORT_CONNECTOR_MIN_CALLS` / `REPORT_CONNECTOR_MAX_RATE` | `5` / `20` | A connector is listed at 0 % success, or under `MAX_RATE` % with at least `MIN_CALLS` calls. |
| `REPORT_LIST_MAX` | `30` | Longest list of signup e-mails printed per group; above it, only the count. |

```bash
# on the droplet
/opt/anythingmcp-cloud/stuck-users-report.sh --dry-run   # print this week's report, send nothing
systemctl start anythingmcp-stuck-report                  # send it now (and remember who was listed)
systemctl list-timers 'anythingmcp-*'
journalctl -u anythingmcp-stuck-report -n 50
```

`bash deploy/cloud/stuck-users-report.test.sh` runs the report against a throwaway database with every migration applied and a throwaway SMTP server; CI runs it on each PR.

## 5. Connector-failure alerts (webhook, opt-in per organization)

The three pipelines above tell *you* something is wrong once you go looking. This one pushes a notification the moment a connector starts failing, so you find out without watching the logs.

An admin configures one webhook per organization at `PUT /api/admin/settings/alert-webhook` (`GET`/`DELETE` and `POST .../test` alongside it; ADMIN role required). Nothing fires until it's configured: self-hosted installs that never set one up get no outbound traffic from this feature.

```json
{
  "url": "https://example.com/hooks/anythingmcp",
  "type": "json",
  "enabled": true,
  "threshold": 5,
  "windowMinutes": 10,
  "cooldownMinutes": 30
}
```

`type: "slack"` posts a ready-to-render Slack message (`{ "text": "..." }`) instead of the JSON event below; point it at an Incoming Webhook URL. The signing secret is generated server-side on first save (or when `rotateSecret: true` is sent) and returned exactly once in the response; `GET` never returns it.

### When it fires

Every tool call against a connector that ends in `ERROR` or `TIMEOUT` counts toward a window of `windowMinutes` (default 10) that starts at the connector's first failure. Once the count for that connector reaches `threshold` (default 5) within the window, exactly one alert is dispatched; a `cooldownMinutes` (default 30) cooldown then suppresses further alerts for that connector even if it keeps failing, so a sustained outage sends one notification, not one per call.

### Payload (`type: "json"`)

```json
{
  "event": "connector.failing",
  "organizationId": "org_123",
  "connector": { "id": "conn_abc", "name": "SAP OData" },
  "failures": 5,
  "windowMinutes": 10,
  "lastError": { "tool": "sap_get_orders", "message": "503 Service Unavailable" },
  "firstFailureAt": "2026-10-09T10:00:00.000Z",
  "lastFailureAt": "2026-10-09T10:04:12.000Z",
  "logsUrl": "https://<your-instance>/logs?connectorId=conn_abc"
}
```

`lastError.message` is truncated to 300 characters and never includes tool input or output, the same boundary the audit log itself keeps.

### Headers and signature

```
Content-Type: application/json
X-AnythingMCP-Event: connector.failing
X-AnythingMCP-Timestamp: 1760000000
X-AnythingMCP-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Verify it (Node):

```js
const crypto = require('crypto');

function verify(secret, timestamp, rawBody, signatureHeader) {
  const expected = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false; // reject replays
  if (signatureHeader.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
}
```

Use the *raw* request body, not a re-serialized JSON object, since re-serializing can change key order or whitespace and break the comparison.

### SSRF

The webhook URL is validated with the same guard (`SSRF_GUARD`, private/loopback/metadata-address blocking) used for every other outbound call this app makes on a user's behalf, both when it's saved and again on every dispatch, and redirects are not followed. On AnythingMCP Cloud the URL must use `https`, and it ignores both the env (`SSRF_ALLOWED_HOSTS`) and the admin-editable SSRF allowlist, which name hosts only the platform may reach. On a self-hosted instance the operator's allowlist applies, so an internal Mattermost or Slack proxy can receive alerts.

## 6. Prometheus metrics (opt-in)

Off unless `METRICS_ENABLED=true`. When on, the backend starts a **second, separate `node:http` listener** for `/metrics` — it never shares the main app's port 4000, because `/health*` is proxied publicly on both Cloud and self-hosted (`deploy/cloud/Caddyfile`, [deployment.md](../deployment.md)), and `/metrics` must not be.

| Env | Default | |
|---|---|---|
| `METRICS_ENABLED` | `false` | Starts the listener. |
| `METRICS_PORT` | `9464` | Metrics listener port. |
| `METRICS_HOST` | `0.0.0.0` | Metrics listener bind host — a Prometheus container needs to reach it over the compose network, so the port is deliberately **not** published in `docker-compose.yml`. |
| `METRICS_TOKEN` | unset | **Required** `Authorization: Bearer` token, compared with `timingSafeEqual`, whenever `METRICS_ENABLED=true` — on Cloud and self-hosted alike. Without it the listener refuses to start and logs an error; the default bind host `0.0.0.0` would otherwise serve `/metrics` to anyone who can reach the host. Shorter than 32 chars (the same bar as `JWT_SECRET`/`ENCRYPTION_KEY`) logs a one-time warning but still starts. |
| `METRICS_TOOL_LABELS` | `false` | Adds `connector_id` (cuid, not name) and `tool` labels to the tool-call metrics. Self-hosted only — **always ignored on Cloud**, even if set, so no series can carry a connector or tool identity across tenant workspaces. |

### Metrics (prefix `anythingmcp_`)

- `tool_calls_total{connector_type,status}` — counter, `status` is `success` or `error`.
- `tool_call_duration_seconds{connector_type,status}` — histogram, buckets from 0.05 s to 60 s (tool calls can run 20 s or more).
- `tool_call_upstream_errors_total{connector_type,upstream_status_class}` — only incremented for an actual upstream error; `upstream_status_class` is `4xx` or `5xx`.
- `tool_calls_in_flight`, `mcp_requests_in_flight`, `registered_tools` — gauges mirrored from the in-process `processGauges` singleton at scrape time (not polled on an interval).
- The standard `prom-client` Node runtime metrics (`collectDefaultMetrics()`: event loop lag, heap, GC, etc.).

### Sample Prometheus scrape config

```yaml
scrape_configs:
  - job_name: anythingmcp
    scheme: http
    bearer_token: '<METRICS_TOKEN>'
    static_configs:
      - targets: ['app:9464']
```

### Cloud vs self-hosted

On Cloud, metrics are instance-wide only: no series may carry an organization id, connector name, tool name or user, which is why `METRICS_TOOL_LABELS` has no effect there. Per-organization usage already exists in the database (`AuditService.getBreakdowns`) and is unaffected by this endpoint. On self-hosted, the operator who sets `METRICS_TOOL_LABELS=true` is the only consumer of their own instance's metrics, so per-connector/per-tool labels are allowed. `METRICS_TOKEN` is required on both: the listener's default bind host is `0.0.0.0`.

## 7. Inbound webhook ingestion (opt-in per connector)

Any connector may opt in (`webhookEnabled`, regardless of its type) to receive inbound webhook deliveries at `POST /api/webhooks/:connectorId`. Stripe is the only verified provider today (`Stripe-Signature`: HMAC-SHA256 over `timestamp.body`, with a 300 s replay tolerance); other providers each need their own verification scheme and are a follow-up. Nothing is stored before the signature checks out. An unknown connector id, a disabled hook, and a bad signature all answer identically, so the endpoint cannot be used to probe which connector ids exist.

Stored payloads are returned to the model exactly as received by the connector's `<prefix>_recent_events` tool — including whatever personal data the provider's event carries (a Stripe payload can include a customer's name, e-mail and address). They are kept for `WEBHOOK_EVENT_RETENTION_DAYS` (7 days by default) and a single call returns at most 50 events, regardless of the `limit` requested.

The same data is available outside an AI client, trimmed for a dashboard rather than a model: `GET /api/connectors/:id/webhook/events` (`limit`, `since`) returns the same rows as metadata only — `payload` is left out, so none of that personal data reaches this endpoint — and `GET /api/connectors/:id/webhook/url` returns the delivery URL to paste into the provider, built from `SERVER_URL` the same way `GET /api/connectors/oauth/redirect-uri` builds the OAuth callback. Both are gated like any other connector setting — the connector owner or an admin.

The connector page's "Inbound webhooks" card (`webhook-card.tsx`) is this feature's UI, shown for a Stripe connector or any connector that already has `webhookEnabled` on: the owner or an admin flips the switch there, pastes the provider's signing secret (write-only, never read back), copies the delivery URL, and sees the last ten deliveries (type, id, time — no payload). It calls the same endpoints above, so it carries no logic of its own about retention or the per-connector cap.

| Env | Default | |
|---|---|---|
| `WEBHOOK_EVENT_RETENTION_DAYS` | `7` | A periodic sweep (hourly, like the connector-auth-status sweep) deletes received events older than this. |
| `WEBHOOK_EVENT_MAX_PER_CONNECTOR` | `500` | Enforced on every insert, deleting the oldest rows first — bounds storage for one connector even between sweeps, during a burst of deliveries. |

### Cloud vs self-hosted

Same behavior on both: ingestion, verification, storage and retention all run the same code path, with no Cloud-only or self-hosted-only branch. The one difference: on Cloud, the plan caps how many active connectors may have webhooks turned on (Starter 1, Team and the trial 5, Business and Enterprise no limit; see [Cloud plan limits](../cloud-plans.md)). The cap follows `PLAN_CAPS_ENFORCE` like the other plan caps: `dry-run` only logs. Self-hosted has no cap.

## Progress during long MCP calls

On SSE connections, a `tools/call` request that includes `_meta.progressToken`
receives `notifications/progress` after five seconds and every five seconds
while it runs. The notification echoes the token, with elapsed seconds in
`progress` and a message such as `Running for 5 seconds`. Tool results arrive
on completion; updates carry elapsed time, with no estimated total or tool data.

Progress stops when the call completes, fails or is cancelled. Cancelling a
request stops its progress timer even if the upstream operation is still
finishing. Upstream cancellation and client timeout policies keep their existing
behavior. Progress delivery is best-effort; notification failures do not change
the tool result.

With `MCP_STREAMABLE_JSON_RESPONSE=true`, calls return their usual final JSON
response and create no progress timer, including when a client supplies a token.
Cloud and self-hosted instances follow the same rule: progress depends on SSE
mode and the client's token, independently of external telemetry settings.

## Fatal crash reports (always on in the Docker image)

A fatal V8 error, such as an out-of-memory abort, ends the backend before any JavaScript handler runs, so the log has no stack. `start.sh` therefore starts the backend with `--report-on-fatalerror`: on such a crash Node writes a diagnostic report (`report.<date>.<time>.<pid>...json`) with the native stack, heap spaces and resource usage, plus the JavaScript stack when V8 can still produce one. It goes to `HEAP_SNAPSHOT_DIR` (`/app/diagnostics` in the image, a volume on AnythingMCP Cloud), next to the heap snapshots. Environment variables are left out of the report (`--report-exclude-env`); a Node older than 22.13 cannot do that, so on such a build the report stays off. Self-hosted and Cloud behave the same; to keep the reports across container recreation on a self-hosted install, mount a volume at `/app/diagnostics`.

## Correlating across pipelines

The same `req.id` UUID appears in:
- the Pino log line (`req.id`)
- the response header (`X-Request-Id`)
- Sentry events that include the request scope (added automatically by `@sentry/nestjs`)
- OTLP traces: with `OTEL_EXPORTER_OTLP_ENDPOINT` set, a Pino line logged inside a span also carries that span's `trace_id` and `span_id`

When a customer reports a problem, the **first** thing to ask is "what's the `X-Request-Id` on the failed response?" — it cuts triage time by an order of magnitude.

## What we do not collect

- No usage telemetry. The dashboard does not phone home.
- No customer payloads in error reports — they're scrubbed before they leave the process.
- No PII in error reports: the organization id is the only identifier, and no IP address is sent.

If a self-hoster wants any of these enabled, every knob is a documented env var. If we add one that isn't, that's a bug — file it.

