import * as adapter from './vpndetection.json';

/**
 * VPNDetection (docs.vpndetection.io/api): VPN, Tor and relay checks of an
 * address on https://api.vpndetection.io. The key is optional and sent as a
 * Bearer header only when VPNDETECTION_API_KEY is set; both tools also answer
 * without one.
 * Live part (reads only, without a key):
 *   RUN_VPNDETECTION_LIVE=1 npx jest src/adapters/intl/vpndetection
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters?: { properties?: Record<string, { type?: string }>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, unknown>; headers?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean };
};
const a = adapter as unknown as {
  slug: string;
  requiredEnvVars: string[];
  optionalEnvVars: string[];
  envVarMeta?: Record<string, { pattern?: string; secret?: boolean }>;
  probe: { tool: string };
  instructions: string;
  connector: { baseUrl: string; authType: string; authConfig?: Record<string, unknown> };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

describe('vpndetection adapter: static spec conformance', () => {
  it('sends the optional key as a Bearer header on every tool, never in the URL', () => {
    expect(a.requiredEnvVars).toEqual([]);
    expect(a.optionalEnvVars).toEqual(['VPNDETECTION_API_KEY']);
    expect(a.connector.baseUrl).toBe('https://api.vpndetection.io');
    expect(a.connector.authType).toBe('NONE');
    expect(a.connector.authConfig).toBeUndefined();
    expect(a.envVarMeta?.VPNDETECTION_API_KEY.secret).toBe(true);
    const pattern = new RegExp(a.envVarMeta?.VPNDETECTION_API_KEY.pattern ?? '');
    expect(pattern.test('Bearer x')).toBe(false);
    for (const t of a.tools) {
      expect(`${t.name}:${t.endpointMapping.headers?.Authorization}`).toBe(`${t.name}:Bearer \${VPNDETECTION_API_KEY}`);
      expect(t.endpointMapping.queryParams).toBeUndefined();
    }
  });

  it('maps the address and own address lookups', () => {
    expect(tool('vpndetection_lookup_ip').endpointMapping.path).toBe('/{ip}');
    expect(tool('vpndetection_get_my_ip').endpointMapping.path).toBe('/myip');
  });

  it('every tool is a prefixed GET read, its path parameters declared and required', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith('vpndetection_')).toBe(true);
      expect(`${t.name}:${t.endpointMapping.method}`).toBe(`${t.name}:GET`);
      expect(`${t.name}:${t.enabled}`).toBe(`${t.name}:undefined`);
      const path = [...t.endpointMapping.path.matchAll(/\{(\w+)\}/g)].map(([, p]) => p);
      expect(Object.keys(t.parameters?.properties ?? {})).toEqual(path);
      expect(t.parameters?.required ?? []).toEqual(path);
    }
  });

  it('probes with a keyless tool and documents every tool in the instructions', () => {
    expect(a.probe.tool).toBe('vpndetection_get_my_ip');
    expect(tool(a.probe.tool).parameters?.required ?? []).toEqual([]);
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(a)).not.toMatch(/—/);
  });
});

const live = process.env.RUN_VPNDETECTION_LIVE === '1' ? describe : describe.skip;
live('vpndetection adapter: live (read-only, no key)', () => {
  const get = async (path: string) => {
    const res = await fetch(`${a.connector.baseUrl}${path}`, { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    return res.json();
  };

  it('flags a VPN address and clears a public resolver, IPv4 and IPv6', async () => {
    const vpn = (await get('/185.159.157.13')) as { ip: string; is_vpn: boolean; is_tor: boolean; asn: { asn: number } };
    expect(vpn).toMatchObject({ ip: '185.159.157.13', is_vpn: true, is_tor: false, asn: { asn: 209103 } });
    const dns = (await get('/8.8.8.8')) as { ip: string; is_vpn: boolean; is_anycast: boolean; location: { country: string }; asn: { asn: number } };
    expect(dns).toMatchObject({ ip: '8.8.8.8', is_vpn: false, location: { country: 'US' }, asn: { asn: 15169 } });
    expect(typeof dns.is_anycast).toBe('boolean');
    const v6 = (await get('/2001:4860:4860::8888')) as { ip: string; asn: { asn: number } };
    expect(v6).toMatchObject({ ip: '2001:4860:4860::8888', asn: { asn: 15169 } });
  }, 60_000);

  it('looks up the caller IP', async () => {
    const me = (await get('/myip')) as { ip: string; is_tor: boolean };
    expect(typeof me.ip).toBe('string');
    expect(typeof me.is_tor).toBe('boolean');
  }, 60_000);
});
