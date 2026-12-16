import * as adapter from './fathom.json';
import { pickProbe } from '../probe.util';
import type { AdapterDefinition } from '../catalog';

const a = adapter as unknown as AdapterDefinition;
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};
const endpoint = (name: string) => tool(name).endpointMapping as { method: string; path: string };

describe('fathom adapter — static spec conformance', () => {
  it('api.usefathom.com/v1', () => expect(a.connector.baseUrl).toBe('https://api.usefathom.com/v1'));
  it('Bearer auth', () => expect(a.connector.authType).toBe('BEARER_TOKEN'));
  it('counts its tools in the description', () => {
    expect(a.description).toContain(`${a.tools.length} tools`);
  });
});

describe('fathom adapter — setup check', () => {
  // Fathom answers GET /account only for a Full access key and GET /sites only
  // for Full access or Read all sites. Both refuse a key limited to some sites
  // with 400 "This token doesn't have permission to access this endpoint",
  // although that key runs every report. GET /token answers any valid key.
  it('probes the endpoint every valid key can read', () => {
    const call = pickProbe(a);
    expect(call).toEqual({ toolName: 'fathom_get_token', params: {} });
    expect(endpoint('fathom_get_token')).toEqual({ method: 'GET', path: '/token' });
  });

  it('does not probe an endpoint Fathom limits to wider keys', () => {
    const probed = endpoint(pickProbe(a)!.toolName).path;
    expect(probed).not.toBe(endpoint('fathom_current_user').path);
    expect(probed).not.toBe(endpoint('fathom_list_sites').path);
  });

  it('names the access levels Fathom offers, not scopes it does not have', () => {
    for (const level of ['Full access', 'Read all sites', 'Read some sites', 'Manage some sites']) {
      expect(a.instructions).toContain(level);
    }
    expect(a.instructions).not.toMatch(/sites:read|aggregations:read/);
  });
});

// Opt-in live check. Needs a real key; skipped in CI.
const live = process.env.RUN_FATHOM_LIVE === '1';
(live ? describe : describe.skip)('fathom — live', () => {
  it('GET /token answers the key', async () => {
    const res = await fetch(`${a.connector.baseUrl}/token`, {
      headers: { Authorization: `Bearer ${process.env.FATHOM_API_TOKEN}`, Accept: 'application/json' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { abilities?: unknown };
    expect(Array.isArray(body.abilities)).toBe(true);
  });
});
