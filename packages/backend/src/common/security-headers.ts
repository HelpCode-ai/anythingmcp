import type { NextFunction, Request, Response } from 'express';

/**
 * Routes of the MCP OAuth sign-in that an AI client may open in a popup.
 *
 * Microsoft 365 Copilot (and other clients that run the authorization in a
 * popup) keep a handle on the popup through `window.opener`. A response with
 * `Cross-Origin-Opener-Policy: same-origin` anywhere in the redirect chain
 * cuts that link: the user signs in and approves, the code is issued, but the
 * client never learns about it (#1885). These routes therefore send
 * `unsafe-none`, the browser default.
 *
 * - `/authorize` and `/callback`: mounted by @rekog/mcp-nest-auth.
 * - `/auth/*`: the sign-in, consent, SSO and connect pages the chain passes.
 */
const OAUTH_POPUP_PATHS = new Set(['/authorize', '/callback']);
const OAUTH_POPUP_PREFIX = '/auth/';

export function isOAuthPopupPath(path: string | undefined): boolean {
  if (!path) return false;
  // Express routes ignore case and a trailing slash, so match the same way.
  // A loop, not /\/+$/: this runs on every request, and that pattern
  // backtracks quadratically on a path made of many slashes.
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 47) end--;
  const normalized = path.slice(0, end).toLowerCase();
  return OAUTH_POPUP_PATHS.has(normalized) || normalized.startsWith(OAUTH_POPUP_PREFIX);
}

/**
 * Mounted right after helmet: replaces only the opener policy helmet set on
 * the OAuth popup routes. Those routes keep HSTS, X-Frame-Options, nosniff
 * and every other header helmet sets.
 */
export function oauthPopupOpenerPolicy(req: Request, res: Response, next: NextFunction): void {
  if (isOAuthPopupPath(req.path)) {
    res.setHeader('Cross-Origin-Opener-Policy', 'unsafe-none');
  }
  next();
}
