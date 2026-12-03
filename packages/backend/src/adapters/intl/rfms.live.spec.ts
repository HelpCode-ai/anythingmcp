import * as adapter from './rfms.json';

/**
 * rFMS 2.1 adapter (Volvo Trucks, HTTP Basic).
 * https://www.fms-standard.com/Truck/down_load/Technical_Specification_rFMS_V2.1.1.pdf
 *
 * Static checks always run: Basic auth from the two credential variables,
 * the fixed Volvo Trucks host, every tool's path, its
 * rFMS 2.1 media type in Accept, its query parameters (latestOnly fixed on
 * the latest tools, starttime required on the history tools) and that every
 * tool only reads.
 *
 * Live checks run only with RUN_RFMS_LIVE=1. Without credentials they confirm
 * that the host refuses a wrong Basic login with 401; with RFMS_USERNAME,
 * RFMS_PASSWORD they
 * read the vehicle list and the latest positions. Reads only; the vehicle
 * list is rate limited by the manufacturers, so run this sparingly.
 *
 *   RUN_RFMS_LIVE=1 RFMS_USERNAME=... RFMS_PASSWORD=... npx jest src/adapters/intl/rfms.live.spec.ts
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string; pattern?: string }>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, string>; headers?: Record<string, string> };
  annotations?: { readOnlyHint?: boolean };
};
const a = adapter as unknown as {
  slug: string;
  instructions: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; secret: boolean; options?: Array<{ value: string; label: string }> }>;
  probe: { tool: string; params: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, string> };
  tools: Tool[];
};
const byName = (n: string) => {
  const t = a.tools.find((x) => x.name === n);
  if (!t) throw new Error(`missing tool ${n}`);
  return t;
};

const HOSTS = ['https://api.volvotrucks.com/rfms'];
const ACCEPT = {
  vehicles: 'application/vnd.fmsstandard.com.Vehicles.v2.1+json',
  vehiclepositions: 'application/vnd.fmsstandard.com.Vehiclepositions.v2.1+json',
  vehiclestatuses: 'application/vnd.fmsstandard.com.Vehiclestatuses.v2.1+json',
};

describe('rfms adapter: static spec conformance', () => {
  it('uses HTTP Basic on the fixed Volvo Trucks host', () => {
    expect(a.slug).toBe('rfms');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(HOSTS[0]);
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig).toEqual({ username: '{{RFMS_USERNAME}}', password: '{{RFMS_PASSWORD}}' });
    expect(a.requiredEnvVars).toEqual(['RFMS_USERNAME', 'RFMS_PASSWORD']);
    expect(a.envVarMeta.RFMS_PASSWORD.secret).toBe(true);
  });

  it('has no host variable: only the documented Volvo Trucks host is supported', () => {
    expect((a.envVarMeta as Record<string, unknown>).RFMS_BASE_URL).toBeUndefined();
    expect(JSON.stringify(adapter)).not.toMatch(/renault-trucks|RFMS_BASE_URL/);
  });

  it('maps every tool to its rFMS 2.1 resource and media type', () => {
    const expected: Record<string, string> = {
      rfms_list_vehicles: '/vehicles',
      rfms_get_latest_positions: '/vehiclepositions',
      rfms_get_position_history: '/vehiclepositions',
      rfms_get_latest_statuses: '/vehiclestatuses',
      rfms_get_status_history: '/vehiclestatuses',
    };
    expect(a.tools.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());
    for (const t of a.tools) {
      expect(t.endpointMapping.method).toBe('GET');
      expect(t.endpointMapping.path).toBe(expected[t.name]);
      const resource = t.endpointMapping.path.slice(1) as keyof typeof ACCEPT;
      expect(t.endpointMapping.headers).toEqual({ Accept: ACCEPT[resource] });
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.enabled).not.toBe(false);
      expect(a.instructions).toContain(t.name);
    }
  });

  it('asks for the latest data or for a period, never both', () => {
    for (const n of ['rfms_get_latest_positions', 'rfms_get_latest_statuses']) {
      const q = byName(n).endpointMapping.queryParams ?? {};
      expect(q.latestOnly).toBe('true');
      expect(q.starttime).toBeUndefined();
      expect(q.stoptime).toBeUndefined();
      expect(q.lastVin).toBe('$last_vin');
    }
    for (const n of ['rfms_get_position_history', 'rfms_get_status_history']) {
      const t = byName(n);
      expect(t.endpointMapping.queryParams).toMatchObject({
        starttime: '$start_time',
        stoptime: '$stop_time',
        datetype: '$date_type',
      });
      expect(t.endpointMapping.queryParams?.latestOnly).toBeUndefined();
      expect(t.endpointMapping.queryParams?.lastVin).toBeUndefined();
      expect(t.parameters.required).toEqual(['start_time']);
    }
    expect(byName('rfms_list_vehicles').endpointMapping.queryParams).toEqual({ lastVin: '$last_vin' });
    expect(byName('rfms_get_latest_statuses').endpointMapping.queryParams?.contentFilter).toBe('$content_filter');
  });

  it('validates VINs, times and comma separated filters loosely', () => {
    const vin = new RegExp(byName('rfms_get_latest_positions').parameters.properties?.vin.pattern as string);
    expect(vin.test('YV2RT40A8KB123456')).toBe(true);
    expect(vin.test('YV2RT40A8KB12345')).toBe(false);
    const start = new RegExp(byName('rfms_get_status_history').parameters.properties?.start_time.pattern as string);
    expect(start.test('2026-12-01T06:00:00Z')).toBe(true);
    expect(start.test('2026-12-01T06:00:00.123+01:00')).toBe(true);
    expect(start.test('2026-12-01')).toBe(false);
    const content = new RegExp(byName('rfms_get_status_history').parameters.properties?.content_filter.pattern as string);
    expect(content.test('SNAPSHOT,UPTIME')).toBe(true);
    expect(content.test('SNAPSHOT, UPTIME')).toBe(false);
    const trigger = new RegExp(byName('rfms_get_position_history').parameters.properties?.trigger_filter.pattern as string);
    expect(trigger.test('DRIVER_LOGIN,TIMER')).toBe(true);
  });

  it('describes every parameter and probes with the vehicle list', () => {
    for (const t of a.tools) {
      for (const [p, def] of Object.entries(t.parameters.properties ?? {})) {
        expect(`${t.name}.${p}: ${def.description ? 'ok' : 'missing'}`).toBe(`${t.name}.${p}: ok`);
      }
    }
    expect(a.probe).toEqual({ tool: 'rfms_list_vehicles', params: {} });
  });

  it('uses no em or en dashes', () => {
    expect(JSON.stringify(adapter)).not.toMatch(/[–—]/);
  });
});

const live = process.env.RUN_RFMS_LIVE === '1' ? describe : describe.skip;

live('rfms adapter: live', () => {
  jest.setTimeout(60_000);
  const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

  it.each(HOSTS)('%s refuses a wrong Basic login with 401', async (host) => {
    const res = await fetch(`${host}/vehicles`, {
      headers: { Accept: ACCEPT.vehicles, Authorization: basic('anythingmcp-spec', 'wrong') },
    });
    expect(res.status).toBe(401);
  });

  const withCreds = process.env.RFMS_USERNAME && process.env.RFMS_PASSWORD ? it : it.skip;
  withCreds('reads the vehicle list and the latest positions', async () => {
    const host = HOSTS[0];
    const auth = basic(process.env.RFMS_USERNAME as string, process.env.RFMS_PASSWORD as string);
    const vehicles = await fetch(`${host}/vehicles`, { headers: { Accept: ACCEPT.vehicles, Authorization: auth } });
    expect(vehicles.status).toBe(200);
    const vBody = (await vehicles.json()) as { Vehicle?: Array<{ VIN?: string }>; MoreDataAvailable?: boolean };
    expect(Array.isArray(vBody.Vehicle ?? [])).toBe(true);
    const positions = await fetch(`${host}/vehiclepositions?latestOnly=true`, {
      headers: { Accept: ACCEPT.vehiclepositions, Authorization: auth },
    });
    expect(positions.status).toBe(200);
    const pBody = (await positions.json()) as { VehiclePosition?: unknown[]; RequestServerDateTime?: string };
    expect(Array.isArray(pBody.VehiclePosition ?? [])).toBe(true);
  });
});
