import { Injectable, Logger } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { OAuth2TokenService } from './oauth2-token.service';
import { assertSafeOutboundUrl } from '../../common/ssrf.util';
import { DEFAULT_MCP_PATH, resolveMcpEndpointUrl } from '../../common/url.util';
import { ssrfGuardedFetch } from '../../common/outbound-http';
import { engineLogSecrets, urlForLog } from '../../common/log-safe-url.util';
import { withMcpFixedArguments } from '../mcp-connector-config.util';

/**
 * Pages of tools/list followed at most (MCP pagination). Enforced by the SDK
 * through `listMaxPages`: since client 2.4 a `listTools()` call without a
 * cursor walks every page itself, so a loop of our own never saw a cursor.
 */
export const MAX_TOOL_LIST_PAGES = 50;
/** Bound background cleanup before aborting the local transport. */
const SESSION_TERMINATION_TIMEOUT_MS = 5_000;

@Injectable()
export class McpClientEngine {
  private readonly logger = new Logger(McpClientEngine.name);

  /**
   * Base URLs already reported by {@link warnLegacyUrlChange}, so an upgrade
   * notice is logged once per connector instead of on every tool call.
   */
  private readonly legacyUrlWarned = new Set<string>();

  constructor(private readonly oauth2TokenService: OAuth2TokenService) {}

  async execute(
    config: {
      baseUrl: string;
      authType: string;
      authConfig?: Record<string, unknown>;
      headers?: Record<string, string>;
      connectorId?: string;
      // Masked in log lines; see RestEngine.
      logSecrets?: readonly string[];
      // The connector's `config.mcpFixedArguments`, variables resolved:
      // merged into the arguments of the call, winning over the caller's.
      fixedArguments?: Record<string, unknown>;
    },
    endpointMapping: {
      method: string; // MCP tool name on remote server
      path: string; // remote MCP endpoint path
    },
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const logSecrets = engineLogSecrets(config);
    this.logger.debug(
      `MCP bridge call: ${endpointMapping.method} → ${urlForLog(config.baseUrl, { secrets: logSecrets })}`,
    );

    const mcpUrl = resolveMcpEndpointUrl(config.baseUrl, endpointMapping.path);
    this.warnLegacyUrlChange(config.baseUrl, endpointMapping.path, mcpUrl, logSecrets);
    assertNotThisServer(mcpUrl);
    await assertSafeOutboundUrl(mcpUrl.toString());

    const headers: Record<string, string> = { ...config.headers };
    await this.injectAuth(headers, config.authType, config.authConfig, config.connectorId);

    // Without fixed arguments this is `params` itself.
    const args = withMcpFixedArguments(params, config.fixedArguments);

    const transport = new StreamableHTTPClientTransport(mcpUrl, {
      fetch: ssrfGuardedFetch,
      requestInit: { headers },
    });

    const client = new Client({
      name: 'anythingmcp-bridge',
      version: '1.0.0',
    });

    const sentAt = Date.now();
    try {
      await client.connect(transport);

      const result = await client.callTool({
        name: endpointMapping.method,
        arguments: args,
      });

      return result;
    } catch (error: any) {
      // OAuth2 safety-net: retry once on auth error
      if (
        config.authType === 'OAUTH2' &&
        config.authConfig?.refreshToken &&
        config.authConfig?.tokenUrl &&
        isUnauthorized(error)
      ) {
        this.logger.debug('MCP OAuth2: 401 despite proactive refresh, retrying...');
        const newToken = await this.oauth2TokenService.renewAfterRejection(
          config.authConfig,
          config.connectorId,
          sentAt,
        );
        if (newToken) {
          const retryHeaders: Record<string, string> = { ...config.headers };
          retryHeaders['Authorization'] = `Bearer ${newToken}`;

          const retryTransport = new StreamableHTTPClientTransport(mcpUrl, {
            fetch: ssrfGuardedFetch,
            requestInit: { headers: retryHeaders },
          });
          const retryClient = new Client({
            name: 'anythingmcp-bridge',
            version: '1.0.0',
          });
          try {
            await retryClient.connect(retryTransport);
            return await retryClient.callTool({
              name: endpointMapping.method,
              arguments: args,
            });
          } finally {
            void this.closeSession(retryClient, retryTransport);
          }
        }
      }
      throw error;
    } finally {
      void this.closeSession(client, transport);
    }
  }

  /**
   * Discover available tools on a remote MCP server.
   */
  async listTools(config: {
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, unknown>;
    headers?: Record<string, string>;
    mcpPath?: string;
    connectorId?: string;
    logSecrets?: readonly string[];
  }): Promise<
    Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      outputSchema?: Record<string, unknown>;
      annotations?: Record<string, unknown>;
    }>
  > {
    const mcpUrl = resolveMcpEndpointUrl(config.baseUrl, config.mcpPath);
    const logSecrets = engineLogSecrets(config);
    this.warnLegacyUrlChange(config.baseUrl, config.mcpPath, mcpUrl, logSecrets);

    this.logger.debug(`MCP listTools: ${urlForLog(mcpUrl.toString(), { secrets: logSecrets })}`);

    // Discovery reaches a user-supplied URL just like execute() does, so it
    // needs the same SSRF guard — it was missing here.
    assertNotThisServer(mcpUrl);
    await assertSafeOutboundUrl(mcpUrl.toString());

    const headers: Record<string, string> = { ...config.headers };
    await this.injectAuth(headers, config.authType, config.authConfig, config.connectorId);

    const transport = new StreamableHTTPClientTransport(mcpUrl, {
      fetch: ssrfGuardedFetch,
      requestInit: { headers },
    });

    const client = new Client(
      {
        name: 'anythingmcp-bridge',
        version: '1.0.0',
      },
      { listMaxPages: MAX_TOOL_LIST_PAGES },
    );

    try {
      try {
        await client.connect(transport);
      } catch (err) {
        throw explainMcpConnectError(err, mcpUrl, config.authType);
      }
      // tools/list is paginated (MCP spec): a server with a large catalogue
      // (Atlassian with ?tools=all) returns a nextCursor. Called without a
      // cursor, the SDK follows every page and stops at listMaxPages, so a
      // server that never stops cannot hold the request.
      let tools: Awaited<ReturnType<Client['listTools']>>['tools'];
      try {
        tools = (await client.listTools()).tools || [];
      } catch (err) {
        throw explainToolListPageCap(err);
      }

      return tools.map((tool) => ({
        name: tool.name,
        description: tool.description || '',
        inputSchema: (tool.inputSchema as Record<string, unknown>) || {
          type: 'object',
          properties: {},
        },
        ...(tool.outputSchema
          ? { outputSchema: tool.outputSchema as Record<string, unknown> }
          : {}),
        // The upstream server knows its own tools' semantics better than any
        // heuristic of ours, so carry its annotations through verbatim.
        ...(tool.annotations
          ? { annotations: tool.annotations as Record<string, unknown> }
          : {}),
      }));
    } finally {
      void this.closeSession(client, transport);
    }
  }

  private async closeSession(client: Client, transport: StreamableHTTPClientTransport): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // close() aborts locally; it does not release the upstream session.
      // The SDK makes termination a no-op when the server issued no session ID.
      await Promise.race([
        transport.terminateSession(),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, SESSION_TERMINATION_TIMEOUT_MS); }),
      ]);
    } catch {
      // Cleanup must never replace the tool result or its original error.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // Also abort a DELETE that exceeded the deadline. Its rejection is still
      // observed by Promise.race, so it cannot become an unhandled rejection.
      try {
        await client.close();
      } catch {
        // Background cleanup must not produce an unhandled rejection.
      }
    }
  }

  /**
   * Until issue #501 was fixed, every bridge request went to `<origin>/mcp`
   * because the path was resolved root-absolutely against the base URL. Any
   * connector whose base URL carried a path is therefore called at a different
   * address after the upgrade — log that once per connector so a self-hosted
   * operator can see exactly what moved instead of guessing.
   */
  private warnLegacyUrlChange(
    baseUrl: string,
    pathOverride: string | undefined,
    resolved: URL,
    logSecrets: readonly string[],
  ): void {
    if (this.legacyUrlWarned.has(baseUrl)) return;

    let legacy: string;
    try {
      legacy = new URL(pathOverride || DEFAULT_MCP_PATH, baseUrl).toString();
    } catch {
      return;
    }
    if (legacy === resolved.toString()) return;

    this.legacyUrlWarned.add(baseUrl);
    // An MCP server's URL often carries its key (`?api_key=`, `/<key>/mcp`).
    const forLog = (url: string) => urlForLog(url, { secrets: logSecrets });
    this.logger.warn(
      `MCP endpoint for "${forLog(baseUrl)}" now resolves to ${forLog(resolved.toString())} ` +
        `(previous releases called it at ${forLog(legacy)}) — the base URL's path is ` +
        `no longer discarded.`,
    );
  }

  private async injectAuth(
    headers: Record<string, string>,
    authType: string,
    authConfig?: Record<string, unknown>,
    connectorId?: string,
  ): Promise<void> {
    if (!authConfig) return;

    switch (authType) {
      case 'BEARER_TOKEN':
        headers['Authorization'] = `Bearer ${authConfig.token}`;
        break;
      case 'API_KEY':
        headers[String(authConfig.headerName || 'X-API-Key')] = String(
          authConfig.apiKey,
        );
        break;
      case 'BASIC_AUTH':
      case 'BASIC': {
        // Atlassian's Rovo MCP server takes a personal API token as
        // Basic base64(email:token). An absent password is an empty one, as
        // in the REST engine, never the string "undefined".
        const credentials = `${String(authConfig.username ?? '')}:${String(authConfig.password ?? '')}`;
        headers['Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`;
        break;
      }
      case 'OAUTH2': {
        const accessToken = await this.oauth2TokenService.getAccessToken(
          authConfig,
          connectorId,
        );
        if (accessToken) {
          headers['Authorization'] = `Bearer ${accessToken}`;
        }
        break;
      }
    }
  }
}

/**
 * The remote MCP server refused the access token. The SDK reports a 401 as an
 * SdkHttpError whose message is only the response body ("Error POSTing to
 * endpoint: {"error":"invalid_token",...}", Cloudinary) with the status in
 * `data.status`, so looking for "401" in the message missed it and the
 * renewal after a rejection never ran.
 */
export function isUnauthorized(error: unknown): boolean {
  const err = error as
    | { data?: { status?: unknown }; status?: unknown; message?: unknown; cause?: unknown }
    | null
    | undefined;
  if (!err) return false;
  if (err.data?.status === 401 || err.status === 401) return true;
  const message = typeof err.message === 'string' ? err.message : '';
  if (/\bHTTP 401\b|\b401 Unauthorized\b|"invalid_token"/i.test(message)) return true;
  return err.cause !== undefined && err.cause !== error && isUnauthorized(err.cause);
}

/**
 * The public hosts of this AnythingMCP instance (SERVER_URL, FRONTEND_URL,
 * CLOUD_PUBLIC_URL), lower-cased, with the port when it is not the default:
 * another MCP server on the same machine (localhost:8080 next to
 * localhost:4000) is a different server.
 */
export function thisServerHostnames(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>();
  for (const raw of [env.SERVER_URL, env.FRONTEND_URL, env.CLOUD_PUBLIC_URL]) {
    if (!raw) continue;
    try {
      out.add(new URL(raw).host.toLowerCase());
    } catch {
      /* not a URL: ignore */
    }
  }
  return out;
}

/**
 * An MCP connector pointing at this very server makes every call re-enter
 * our own /mcp, which calls the connector again: an endless loop that holds
 * a request for the full timeout at each hop. On 4 Oct 2026 one such
 * connector ("Claude Etsy", URL cloud.anythingmcp.com) made 13,709 calls in
 * two hours, each timing out after 60 s, and doubled everyone's p95.
 */
export function assertNotThisServer(mcpUrl: URL, env: NodeJS.ProcessEnv = process.env): void {
  if (!thisServerHostnames(env).has(mcpUrl.host.toLowerCase())) return;
  throw new Error(
    `This MCP connector points at this AnythingMCP server itself (${mcpUrl.host}), so every call ` +
      `would call itself again in a loop. Its tools are already here: use this server's own connectors ` +
      `instead, and point an MCP connector only at another MCP server.`,
  );
}

/**
 * A remote MCP server built on the MCP SDK with DNS-rebinding protection on
 * answers 403 "Invalid Host header" / "host not allowed" to any hostname it
 * was not told about, e.g. its own public tunnel (trycloudflare, ngrok). The
 * raw message reads like our fault; say which setting on their side to change.
 */
/**
 * The SDK refuses a tools/list walk longer than {@link MAX_TOOL_LIST_PAGES}
 * pages. Say what happened in words an operator can act on; any other error
 * passes through unchanged.
 */
export function explainToolListPageCap(err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  if (code !== 'LIST_PAGINATION_EXCEEDED') return err;
  return new Error(
    `The MCP server listed its tools on more than ${MAX_TOOL_LIST_PAGES} pages, ` +
      'so discovery stopped. Narrow the tool list on the server side (for example ' +
      'a toolset or filter option in the endpoint address) and discover again.',
  );
}

export function explainMcpConnectError(err: unknown, mcpUrl: URL, authType?: string): Error {
  const message = String((err as Error)?.message ?? err);
  if (!/invalid host header|host not allowed|dns rebinding/i.test(message)) {
    return explainHttpRefusal(err, message, mcpUrl, authType);
  }
  const explained = new Error(
    `${message}. The MCP server refused the hostname '${mcpUrl.hostname}': its DNS-rebinding ` +
      `protection only accepts the hosts it was configured with. Add '${mcpUrl.hostname}' to the ` +
      `server's allowed hosts (allowedHosts in the MCP SDK; with a tunnel, the tunnel's hostname) ` +
      `or turn that check off behind the tunnel, then discover the tools again.`,
  );
  (explained as Error & { cause?: unknown }).cause = err;
  return explained;
}

/**
 * Discovery that fails before the MCP handshake, in words that say what to
 * change. Seven of ten custom MCP connectors created in early October ended
 * with no tools and nothing said why: two servers (TradingView, an Odoo 19
 * /mcp) wanted an OAuth sign-in the connector was created without, and the
 * rest were not MCP servers at all (a REST API, a website, a webmail inbox).
 */
function explainHttpRefusal(err: unknown, message: string, mcpUrl: URL, authType?: string): Error {
  const original = err instanceof Error ? err : new Error(message);
  const data = (err as { data?: { status?: unknown } } | null)?.data;
  const status =
    typeof data?.status === 'number'
      ? data.status
      : Number(message.match(/\bHTTP (\d{3})\b/)?.[1] ?? NaN);
  const webPage =
    (err as { code?: unknown } | null)?.code === 'CLIENT_HTTP_UNEXPECTED_CONTENT' ||
    /<!doctype html|<html/i.test(message);

  // The address as the user may see it and as it may be logged: no userinfo
  // (also inside the path), no query values.
  const shownUrl = urlForLog(mcpUrl.toString());
  let advice: string | undefined;
  if (status === 401 || status === 403) {
    advice =
      authType === 'OAUTH2'
        ? `The MCP server at ${shownUrl} refused the sign-in (HTTP ${status}). Open the connector ` +
          'and click Authorize with Provider again, then discover the tools again.'
        : `The MCP server at ${shownUrl} requires sign-in (HTTP ${status}), and this connector sends ` +
          'no credentials it accepts. Most hosted MCP servers use OAuth: set the connector\'s ' +
          'authentication to OAuth2 and click Authorize with Provider, then discover the tools ' +
          'again. If the server uses an API key or token instead, enter it under Authentication.';
  } else if (status === 404 || status === 405 || webPage) {
    advice =
      `${shownUrl} does not answer as an MCP server (${webPage ? 'it returned a web page' : `HTTP ${status}`}). ` +
      'An MCP connector needs the address of an MCP endpoint, which usually ends in /mcp. ' +
      'For a website or a REST API, create a REST connector (or import its OpenAPI spec), ' +
      'or pick a ready connector from the catalog.';
  }
  if (!advice) return original;
  const explained = new Error(advice);
  (explained as Error & { cause?: unknown }).cause = err;
  return explained;
}
