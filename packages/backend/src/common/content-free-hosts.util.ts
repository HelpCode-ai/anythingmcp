/**
 * Hosts whose calls are recorded without their content: eBay.
 *
 * eBay's API terms ask an application to delete a member's data when eBay says
 * so, or not to keep that data at all. AnythingMCP does not keep it: what goes
 * to these hosts and what comes back is never written down, only that the call
 * was made (audit/call-content-policy.ts). There is no setting for it.
 *
 * No imports: the Sentry and OpenTelemetry filters load this before the app.
 */
const CONTENT_FREE_DOMAINS = ['ebay.com'];

/** Whether a host name is one of these domains or a subdomain of one. */
export function isContentFreeHost(host: string | null | undefined): boolean {
  if (typeof host !== 'string') return false;
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  return CONTENT_FREE_DOMAINS.some((domain) => name === domain || name.endsWith(`.${domain}`));
}

/**
 * Whether an address points at one of these hosts. Reads what a connector may
 * hold: a URL, a host without a scheme (`api.ebay.com/sell`), a URL template
 * the URL parser refuses.
 */
export function isContentFreeAddress(address: unknown): boolean {
  if (typeof address !== 'string') return false;
  const text = address.replace(/[\t\r\n]/g, '').replace(/\\/g, '/').trim();
  if (!text) return false;
  try {
    const { hostname } = new URL(text);
    if (hostname) return isContentFreeHost(hostname);
  } catch {
    // Not a complete URL: read the host out of the text below.
  }
  const rest = text.replace(/^[a-z][a-z0-9+.-]*:(?=\/\/)/i, '').replace(/^\/\//, '');
  const authority = rest.split(/[/?#]/, 1)[0];
  return isContentFreeHost(authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/, ''));
}
