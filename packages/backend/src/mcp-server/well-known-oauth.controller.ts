import { Controller, Get, Param, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

/**
 * Serves OAuth/OIDC discovery documents that some MCP clients require but
 * @rekog/mcp-nest does not expose at these paths:
 *   - GET /.well-known/openid-configuration                          (+ per-server)
 *   - GET /.well-known/oauth-authorization-server/mcp/:serverId      (per-server)
 *   - GET /.well-known/oauth-protected-resource/mcp                  (shared /mcp)
 *   - GET /.well-known/oauth-protected-resource/mcp/:serverId        (per-server)
 *
 * Background: per RFC 8414 / RFC 9728 and the MCP authorization spec, a protected
 * resource served at `<base>/mcp/<id>` advertises its metadata at
 * `<base>/.well-known/oauth-protected-resource/mcp/<id>` (the resource path is
 * appended to the well-known prefix). @rekog only serves the ROOT well-known
 * documents, so a spec-compliant client that appends the resource path gets a
 * 404 and cannot complete discovery. Microsoft Copilot Studio's MCP connector
 * also probes `/.well-known/openid-configuration`. These routes fill both gaps.
 *
 * The authorization-server document mirrors what @rekog serves at the root, so
 * existing clients (e.g. Claude) are unaffected; only the previously-404 paths
 * gain a valid response. Routes use an explicit `:serverId` segment (the MCP
 * resource is always `/mcp/<id>`) rather than a wildcard, to avoid any
 * path-matching ambiguity.
 */
@ApiTags('OAuth discovery')
@Controller('.well-known')
export class WellKnownOAuthController {
  constructor(private readonly config: ConfigService) {}

  private baseUrl(req: Request): string {
    const proto =
      (req.headers['x-forwarded-proto'] as string) ||
      (req.secure ? 'https' : 'http');
    const host =
      (req.headers['x-forwarded-host'] as string) || req.headers.host;
    return host
      ? `${proto}://${host}`
      : this.config.get<string>('SERVER_URL') || 'http://localhost:4000';
  }

  private authServerMetadata(base: string) {
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      revocation_endpoint: `${base}/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      // No `client_credentials`: ClientCredentialsMiddleware refuses it for
      // every client, since all of them come from open Dynamic Client
      // Registration. Keep in step with grantTypesSupported in app.module.ts.
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: [
        'client_secret_basic',
        'client_secret_post',
        'none',
      ],
      // `plain` is no longer accepted: AuthorizePkceMiddleware requires S256 on
      // /authorize, so advertising `plain` would promise something we refuse.
      code_challenge_methods_supported: ['S256'],
      // RFC 9207: we append `iss` to authorization responses
      // (AuthorizationIssuerMiddleware), so clients may validate it. Per the
      // MCP 2026-07-28 authorization spec, a client that sees this set to true
      // and NO `iss` in the response MUST reject that response — so this flag
      // and the middleware have to ship together, and stay together.
      authorization_response_iss_parameter_supported: true,
      // `offline_access` is deliberately absent (MCP 2026-07-28: refresh
      // tokens are a client concern, not a requirement of the resource).
      // `openid` and `email` are what an OIDC relying party needs to call
      // /userinfo; ChatGPT requests them by default when it sees them here
      // and uses the verified e-mail for Enterprise domain restrictions.
      scopes_supported: ['openid', 'email'],
      userinfo_endpoint: `${base}/userinfo`,
      claims_supported: ['sub', 'email', 'email_verified', 'name'],
      // Minimal OIDC fields so clients that probe openid-configuration accept
      // the document. Tokens are HS256-signed (symmetric), so there is no jwks_uri.
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['HS256'],
    };
  }

  private protectedResourceMetadata(base: string, resourcePath: string) {
    return {
      resource: `${base}${resourcePath}`,
      authorization_servers: [base],
      // See the note in authServerMetadata: the MCP authorization spec says a
      // protected resource SHOULD NOT list `offline_access` in scopes_supported.
      scopes_supported: [],
      bearer_methods_supported: ['header'],
      // `2025-06-18` remains first because it is what the transport in this
      // build actually implements. `2026-07-28` removed protocol sessions, the
      // initialize handshake and the GET endpoint, and added `server/discover`
      // — that migration is a separate workstream; only its AUTHORIZATION
      // requirements (RFC 9207 `iss`, S256 PKCE, resource indicators,
      // scopes_supported) are honoured here.
      mcp_versions_supported: ['2025-06-18'],
    };
  }

  // OIDC discovery (root). Some MCP clients fetch this instead of
  // oauth-authorization-server; we return the same authorization-server doc.
  /**
   * Domain-verification challenge for the OpenAI plugin directory.
   *
   * The portal generates a token per plugin draft and expects it, as plain
   * text, at the origin root under this exact name before it will let the
   * server be submitted. The value lives in the environment
   * (`OPENAI_APPS_CHALLENGE_TOKEN`) so rotating it is a config change, and the
   * route is a plain 404 when nothing is set, so a self-hosted deployment
   * that never submits anything advertises nothing.
   */
  @Get('openai-apps-challenge')
  openaiAppsChallenge(@Res() res: Response) {
    const token = this.config.get<string>('OPENAI_APPS_CHALLENGE_TOKEN');
    if (!token) {
      res.status(404).type('text/plain').send('Not Found');
      return;
    }
    res.status(200).type('text/plain').send(token);
  }

  /**
   * Host-ownership challenge for the Muse Connector Platform (Meta).
   *
   * The portal puts the token in the path and expects `muse-challenge=<token>`
   * back as plain text. Same rules as the OpenAI route: the token comes from
   * the environment (`MUSE_CHALLENGE_TOKEN`), and any other token, or none
   * configured, is a plain 404.
   */
  @Get('muse-challenge/:token')
  museChallenge(@Param('token') requested: string, @Res() res: Response) {
    const token = this.config.get<string>('MUSE_CHALLENGE_TOKEN');
    if (!token || requested !== token) {
      res.status(404).type('text/plain').send('Not Found');
      return;
    }
    res.status(200).type('text/plain').send(`muse-challenge=${token}`);
  }

  @Get('openid-configuration')
  openidConfiguration(@Req() req: Request) {
    return this.authServerMetadata(this.baseUrl(req));
  }

  // OIDC discovery (per-server variant).
  @Get('openid-configuration/mcp/:serverId')
  openidConfigurationScoped(@Req() req: Request) {
    return this.authServerMetadata(this.baseUrl(req));
  }

  // Per-server authorization-server metadata (the root path is served by @rekog).
  @Get('oauth-authorization-server/mcp/:serverId')
  authorizationServerScoped(@Req() req: Request) {
    return this.authServerMetadata(this.baseUrl(req));
  }

  // Protected-resource metadata for the shared /mcp endpoint. @rekog serves
  // the same document at the root path; a client that appends the resource
  // path per RFC 9728 lands here, and the 401 for /mcp points at this URL.
  @Get('oauth-protected-resource/mcp')
  protectedResourceShared(@Req() req: Request) {
    return this.protectedResourceMetadata(this.baseUrl(req), '/mcp');
  }

  // Per-server protected-resource metadata. `resource` is the specific MCP URL.
  @Get('oauth-protected-resource/mcp/:serverId')
  protectedResourceScoped(
    @Req() req: Request,
    @Param('serverId') serverId: string,
  ) {
    return this.protectedResourceMetadata(
      this.baseUrl(req),
      `/mcp/${serverId}`,
    );
  }
}
