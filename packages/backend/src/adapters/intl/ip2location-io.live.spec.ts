import * as adapter from './ip2location-io.json';

/**
 * IP2Location.io (www.ip2location.io/ip2location-documentation): IP lookups on
 * https://api.ip2location.io/. The key is optional and sent as the key query
 * parameter only when IP2LOCATION_IO_API_KEY is set; both tools also answer
 * without one, subject to the keyless daily allowance.
 * Live part (reads only; keyless calls always, and with a key when set):
 *   RUN_IP2LOCATION_IO_LIVE=1 [IP2LOCATION_IO_API_KEY=...] npx jest src/adapters/intl/ip2location-io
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

describe('ip2location-io adapter: static spec conformance', () => {
  it('sends the optional key as the key query parameter on every tool, never as a header', () => {
    expect(a.requiredEnvVars).toEqual([]);
    expect(a.optionalEnvVars).toEqual(['IP2LOCATION_IO_API_KEY']);
    expect(a.connector.baseUrl).toBe('https://api.ip2location.io');
    expect(a.connector.authType).toBe('NONE');
    expect(a.connector.authConfig).toBeUndefined();
    expect(a.envVarMeta?.IP2LOCATION_IO_API_KEY.secret).toBe(true);
    const pattern = new RegExp(a.envVarMeta?.IP2LOCATION_IO_API_KEY.pattern ?? '');
    expect(pattern.test('Bearer x')).toBe(false);
    expect(pattern.test('abc123')).toBe(true);
    for (const t of a.tools) {
      expect(`${t.name}:${t.endpointMapping.queryParams?.key}`).toBe(`${t.name}:\${IP2LOCATION_IO_API_KEY}`);
      expect(t.endpointMapping.headers?.Authorization).toBeUndefined();
    }
  });

  it('maps the address lookup and the caller-IP probe', () => {
    expect(tool('ip2location_io_lookup_ip').endpointMapping).toMatchObject({
      method: 'GET',
      path: '/',
      queryParams: { ip: '$ip', key: '${IP2LOCATION_IO_API_KEY}' },
    });
    expect(tool('ip2location_io_get_my_ip').endpointMapping).toMatchObject({
      method: 'GET',
      path: '/',
      queryParams: { key: '${IP2LOCATION_IO_API_KEY}' },
    });
    expect(tool('ip2location_io_lookup_ip').parameters?.required).toEqual(['ip']);
    expect(tool('ip2location_io_get_my_ip').parameters?.required ?? []).toEqual([]);
  });

  it('every tool is a prefixed GET read', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith('ip2location_io_')).toBe(true);
      expect(`${t.name}:${t.endpointMapping.method}`).toBe(`${t.name}:GET`);
      expect(`${t.name}:${t.enabled}`).toBe(`${t.name}:undefined`);
    }
  });

  it('probes with a keyless tool and documents every tool in the instructions', () => {
    expect(a.probe.tool).toBe('ip2location_io_get_my_ip');
    expect(tool(a.probe.tool).parameters?.required ?? []).toEqual([]);
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(a)).not.toMatch(/—/);
  });
});

const live = process.env.RUN_IP2LOCATION_IO_LIVE === '1' ? describe : describe.skip;
live('ip2location-io adapter: live (read-only, keyless)', () => {
  const get = async (query: string) => {
    const res = await fetch(`${a.connector.baseUrl}/?${query}`, { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    return res.json();
  };

  it('looks up an IPv4 and an IPv6 address', async () => {
    const dns = (await get('ip=8.8.8.8')) as { ip: string; country_code: string; asn: string };
    expect(dns).toMatchObject({ ip: '8.8.8.8', country_code: 'US' });
    expect(String(dns.asn)).toBe('15169');
    const v6 = (await get('ip=2001:4860:4860::8888')) as { ip: string; country_code: string };
    expect(v6.ip.toLowerCase()).toContain('2001:4860:4860::8888'.toLowerCase());
    expect(v6.country_code).toBe('US');
  }, 60_000);

  it('looks up the caller IP', async () => {
    const me = (await get('')) as { ip: string; country_code: string };
    expect(typeof me.ip).toBe('string');
    expect(typeof me.country_code).toBe('string');
  }, 60_000);
});
