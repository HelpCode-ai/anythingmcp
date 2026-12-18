import axios from 'axios';
import * as adapter from './dachser.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * DACHSER Business Integration APIs adapter (REST v2 on api-gateway.dachser.com).
 *
 * Static checks always run: the X-API-Key header, every tool's method, path
 * and query names against the OpenAPI files the DACHSER API Portal publishes
 * (https://api-portal.dachser.com/bi.b2b.portal/swagger-ui/<api>.yaml for
 * shipmentstatus, shipmenthistory, pod, freightcosts, quotation,
 * deliveryorderstatus, deliverynotes, incominggoodsdocuments, stock, routing
 * and transportorder), the Accept-Language header, and that the connector
 * never creates, sends or deletes a forwarding order, prints labels or draws
 * SSCC numbers.
 *
 * Live checks run only with RUN_DACHSER_LIVE=1. Without a token they confirm
 * the gateway refuses a wrong key with 401; with DACHSER_API_KEY and
 * DACHSER_TRACKING_NUMBER they read the status and history of that shipment.
 * Reads only.
 *
 *   RUN_DACHSER_LIVE=1 DACHSER_API_KEY=... DACHSER_TRACKING_NUMBER=... \
 *     npx jest src/adapters/de/dachser.live.spec.ts
 */

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const mocked = jest.fn();
  return {
    __esModule: true,
    default: Object.assign(mocked, actual.default, { __actual: actual.default }),
    AxiosError: actual.AxiosError,
    AxiosHeaders: actual.AxiosHeaders,
  };
});
const mockedAxios = axios as unknown as jest.Mock & { __actual: typeof axios };

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string; default?: unknown }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    headers?: Record<string, string>;
  };
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  instructions: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, string>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers?: Record<string, string> };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const annotationsOf = (entry: Tool) =>
  deriveToolAnnotations({ name: entry.name, connectorType: 'REST', endpointMapping: entry.endpointMapping, annotations: entry.annotations });
const used = (entry: Tool) => {
  const m = entry.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)) out.add(p);
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (/^\$\w+$/.test(v)) out.add(v.slice(1));
      for (const [, p] of v.matchAll(/\$\{(\w+)\}/g)) out.add(p);
    } else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  walk(m.headers ?? {});
  return out;
};

const ENV: Record<string, string> = { DACHSER_API_KEY: 'test-api-key-0123456789abcdef' };
const BASE = 'https://api-gateway.dachser.com';

const call = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  return new RestEngine({} as OAuth2TokenService, {} as LoginTokenService).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, ENV),
      headers: cfg.headers,
    } as never,
    endpointMapping,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = () => mockedAxios.mockResolvedValueOnce({ status: 200, data: {}, headers: {} });
const header = (req: { headers: Record<string, string> }, name: string) =>
  Object.entries(req.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

// Method, path and query names of every tool, as in the portal's OpenAPI files.
const ROUTES: Record<string, [string, string, string[]]> = {
  dachser_get_shipment_status: ['GET', '/rest/v2/shipmentstatus', ['tracking-number', 'customer-id']],
  dachser_get_shipment_history: ['GET', '/rest/v2/shipmenthistory', ['tracking-number', 'customer-id']],
  dachser_get_proof_of_delivery: ['GET', '/rest/v2/pods', ['tracking-number']],
  dachser_get_freight_costs: ['GET', '/rest/v2/freightcosts', ['tracking-number']],
  dachser_calculate_quotation: ['POST', '/rest/v2/quotations', []],
  dachser_get_delivery_order_status: [
    'GET',
    '/rest/v2/deliveryorderstatus',
    ['reference-number1', 'reference-number2', 'reference-number3', 'purchase-order-number', 'delivery-order-date', 'event-code', 'customer-id'],
  ],
  dachser_get_delivery_notes: [
    'GET',
    '/rest/v2/deliverynotes',
    ['reference-number1', 'reference-number2', 'reference-number3', 'purchase-order-number', 'delivery-order-date'],
  ],
  dachser_get_incoming_goods_documents: [
    'GET',
    '/rest/v2/incominggoodsdocuments',
    ['incoming-goods-number', 'order-number', 'supplier-number', 'supplier-reference-number1', 'supplier-reference-number2', 'branch-number', 'date'],
  ],
  dachser_get_stock: [
    'GET',
    '/rest/v2/stocks',
    ['article-number', 'product-variant', 'lot', 'variable-classification', 'blocking-reason', 'best-before-date', 'customer-id', 'branch-id'],
  ],
  dachser_get_routing: ['GET', '/rest/v2/routings', ['branch-id', 'country-code', 'postal-code', 'division']],
  dachser_list_transport_orders: ['GET', '/rest/v2/transportorders', ['date-from', 'date-to']],
  dachser_list_transport_orders_by_basket: ['GET', '/rest/v2/transportorders/{basket}', ['date-from', 'date-to']],
  dachser_get_transfer_lists: ['GET', '/rest/v2/transferlists/{order_date}', []],
};

describe('dachser adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('sends the API token as X-API-Key to the DACHSER API gateway', () => {
    expect(a.slug).toBe('dachser');
    expect(a.region).toBe('de');
    expect(a.category).toBe('logistics');
    expect(a.icon).toBe('dachser');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'X-API-Key', apiKey: '{{DACHSER_API_KEY}}' });
    expect(a.requiredEnvVars).toEqual(['DACHSER_API_KEY']);
    expect(a.envVarMeta.DACHSER_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    expect(new RegExp(a.envVarMeta.DACHSER_API_KEY.pattern!).test(ENV.DACHSER_API_KEY)).toBe(true);
    expect(new RegExp(a.envVarMeta.DACHSER_API_KEY.pattern!).test('has space in it 0123456')).toBe(false);
  });

  it('probes the shipment status and explains 401, 422 and rate limits', () => {
    expect(a.probe.tool).toBe('dachser_get_shipment_status');
    expect(a.probe.params).toHaveProperty('tracking_number');
    // A made-up number gets 422 with a valid token (checked against a live
    // token), 401 with a wrong one.
    expect((a.probe as { passStatuses?: number[] }).passStatuses).toEqual([422]);
    for (const key of ['401', '400', '422', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('maps every tool to its documented method, path and query names', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const entry of a.tools) {
      const [method, path, query] = ROUTES[entry.name];
      expect([entry.endpointMapping.method, entry.endpointMapping.path]).toEqual([method, path]);
      expect(Object.keys(entry.endpointMapping.queryParams ?? {}).sort()).toEqual([...query].sort());
    }
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^dachser_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg) || a.requiredEnvVars.includes(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('only reads: the quotation is a calculation, and no order, label or SSCC tool exists', () => {
    for (const entry of a.tools) {
      expect(annotationsOf(entry).readOnlyHint).toBe(true);
      expect(entry.enabled).not.toBe(false);
      if (entry.endpointMapping.method !== 'GET') expect(entry.name).toBe('dachser_calculate_quotation');
      for (const forbidden of ['/labels', '/ssccs', '/send']) expect(entry.endpointMapping.path).not.toContain(forbidden);
    }
    expect(JSON.stringify(tool('dachser_calculate_quotation').endpointMapping)).not.toContain('saveQuotation');
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/—/);
    expect(a.instructions.length).toBeGreaterThanOrEqual(800);
  });

  it('tracks a shipment with the key header, the tracking number and English descriptions by default', async () => {
    ok();
    await call('dachser_get_shipment_status', { tracking_number: '4803096501' });
    const req = sent();
    expect(req.url).toBe(`${BASE}/rest/v2/shipmentstatus`);
    expect(String(req.method).toUpperCase()).toBe('GET');
    expect(header(req, 'X-API-Key')).toBe(ENV.DACHSER_API_KEY);
    expect(header(req, 'Accept-Language')).toBe('en-US');
    expect(req.params).toEqual({ 'tracking-number': '4803096501' });

    ok();
    await call('dachser_get_shipment_history', { tracking_number: '00340336850591178159', customer_id: '45646645', language: 'de-DE' });
    expect(sent().url).toBe(`${BASE}/rest/v2/shipmenthistory`);
    expect(header(sent(), 'Accept-Language')).toBe('de-DE');
    expect(sent().params).toEqual({ 'tracking-number': '00340336850591178159', 'customer-id': '45646645' });
  });

  it('reads POD, basket lists and transfer lists on their paths', async () => {
    ok();
    await call('dachser_get_proof_of_delivery', { tracking_number: '4803096501' });
    expect(sent().url).toBe(`${BASE}/rest/v2/pods`);

    ok();
    await call('dachser_list_transport_orders_by_basket', { basket: 'sent', date_from: '2026-12-01' });
    expect(sent().url).toBe(`${BASE}/rest/v2/transportorders/sent`);
    expect(sent().params).toEqual({ 'date-from': '2026-12-01' });

    ok();
    await call('dachser_get_transfer_lists', { order_date: '2026-12-11' });
    expect(sent().url).toBe(`${BASE}/rest/v2/transferlists/2026-12-11`);
  });

  it('prices a transport order without saving the quotation', async () => {
    ok();
    const order = {
      transportDate: '2026-12-23',
      division: 'T',
      product: 'Y',
      term: '031',
      consignee: { addressInformation: { postalCode: '87466', countryCode: 'DE' } },
      transportOrderLines: [{ quantity: 1, packaging: 'EU', weight: { weight: 146.73, unit: 'KG' } }],
    };
    await call('dachser_calculate_quotation', { transport_order: order });
    const req = sent();
    expect(String(req.method).toUpperCase()).toBe('POST');
    expect(req.url).toBe(`${BASE}/rest/v2/quotations`);
    expect(req.data).toEqual({ logisticsType: 'D', transportOrder: order });
  });
});

// Opt-in: RUN_DACHSER_LIVE=1. The refusal check needs no account; the reads
// need DACHSER_API_KEY subscribed to shipmentstatus and shipmenthistory, and a
// DACHSER_TRACKING_NUMBER of the last 180 days. Nothing is written.
const live = process.env.RUN_DACHSER_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('dachser: live', () => {
  it('refuses a wrong API key with 401', async () => {
    const response = await liveFetch.get(`${BASE}/rest/v2/shipmentstatus`, {
      headers: { 'X-API-Key': 'not-a-real-dachser-api-key', Accept: 'application/json' },
      params: { 'tracking-number': '0000000000' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it('reads the status and history of one shipment', async () => {
    const key = process.env.DACHSER_API_KEY;
    const number = process.env.DACHSER_TRACKING_NUMBER;
    if (!key || !number) throw new Error('Set DACHSER_API_KEY and DACHSER_TRACKING_NUMBER for the live check');
    for (const path of ['/rest/v2/shipmentstatus', '/rest/v2/shipmenthistory']) {
      const response = await liveFetch.get(`${BASE}${path}`, {
        headers: { 'X-API-Key': key, Accept: 'application/json', 'Accept-Language': 'en-US' },
        params: { 'tracking-number': number },
        validateStatus: () => true,
      });
      expect([200, 206]).toContain(response.status);
      expect(Array.isArray(response.data.shipments)).toBe(true);
    }
  });
});
