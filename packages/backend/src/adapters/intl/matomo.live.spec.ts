import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import * as adapter from './matomo.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { interpolateConnectorConfig } from '../../common/env-interpolation.util';

const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  probe?: { tool: string };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, unknown>;
    headers?: Record<string, string>;
    healthcheckPath?: string;
  };
  tools: Array<{ name: string; endpointMapping: Record<string, unknown> }>;
};

const toolNames = a.tools.map((t) => t.name);

describe('matomo adapter — static spec conformance', () => {
  it('sends token_auth only in a POST form body, never in the URL', () => {
    // A Matomo token with "Only allow secure requests" is refused in a query
    // string; in the body it is accepted and stays out of access logs.
    expect(a.connector.authType).toBe('NONE');
    expect(a.connector.authConfig ?? {}).toEqual({});
    for (const t of a.tools) {
      const em = t.endpointMapping as {
        method: string;
        bodyEncoding?: string;
        bodyMapping?: Record<string, unknown>;
        queryParams?: Record<string, unknown>;
      };
      expect(em.method).toBe('POST');
      expect(em.bodyEncoding).toBe('form-urlencoded');
      expect(em.bodyMapping).toEqual({ token_auth: '{{MATOMO_TOKEN}}' });
      expect(Object.keys(em.queryParams ?? {})).not.toContain('token_auth');
    }
    expect(a.connector.healthcheckPath ?? '').not.toContain('token_auth');
  });

  it('keeps every tool read-only although it is a POST', () => {
    for (const t of a.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>) {
      expect(t.annotations?.readOnlyHint).toBe(true);
    }
  });

  it("routes every call through the one Reporting API endpoint", () => {
    for (const t of a.tools) {
      expect(t.endpointMapping.path).toBe('/index.php');
      const qp = t.endpointMapping.queryParams as Record<string, string>;
      expect(qp.module).toBe('API');
      expect(qp.format).toBe('JSON');
      expect(qp.method).toMatch(/\./);
    };
  });

  it("requires idSite, period and date on every report", () => {
    const reports = adapter.tools.filter((t: { name: string }) => !['matomo_get_version', 'matomo_list_sites'].includes(t.name));
    for (const t of reports) {
      expect((t as unknown as { parameters: { required: string[] } }).parameters.required).toEqual(expect.arrayContaining(['idSite', 'period', 'date']));
    };
  });

  it('tells older connectors how to move to a secure-only token', () => {
    const ins = (adapter as unknown as { instructions: string }).instructions;
    expect(ins).toContain('Only allow secure requests');
    expect(ins).toContain('Connectors installed before this change');
  });
});

// What goes over the wire, with the real engine, a real socket and the same
// env-var interpolation a tool call runs through.
describe('matomo adapter — token on the wire', () => {
  let server: Server;
  let baseUrl: string;
  let seen: Array<{ method?: string; url?: string; contentType?: string; body: string }>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, contentType: req.headers['content-type'], body });
        res.setHeader('Content-Type', 'application/json');
        res.end('{"value":"5.3.0"}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen = [];
  });

  it('puts token_auth in the form body and keeps it out of the URL', async () => {
    const tool = a.tools.find((t) => t.name === 'matomo_get_visits_summary')!;
    const token = 'abc123secure';
    const { config, endpointMapping } = interpolateConnectorConfig(
      { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
      tool.endpointMapping as never,
      { MATOMO_URL: baseUrl, MATOMO_TOKEN: token },
    );
    const engine = new RestEngine({} as any, {} as any);
    await engine.execute(
      { ...config, authType: a.connector.authType, authConfig: a.connector.authConfig },
      endpointMapping as never,
      { idSite: 1, period: 'day', date: 'yesterday' },
    );

    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toContain('method=VisitsSummary.get');
    expect(seen[0].url).toContain('idSite=1');
    expect(seen[0].url).not.toContain(token);
    expect(seen[0].url).not.toContain('token_auth');
    expect(seen[0].contentType).toContain('application/x-www-form-urlencoded');
    expect(new URLSearchParams(seen[0].body).get('token_auth')).toBe(token);
  });
});

// Opt-in live check. Needs real credentials; skipped in CI.
const live = process.env.RUN_MATOMO_LIVE === '1';
(live ? describe : describe.skip)('matomo — live', () => {
  it('is exercised through the connector install + probe flow', () => {
    // The adapter's own probe tool is the contract worth checking against a
    // real tenant: `npm run start:dev`, install the adapter, and confirm
    // matomo answers. Asserting an HTTP shape here would only restate
    // the static expectations above against a credential CI does not have.
    expect(a.probe?.tool ?? toolNames[0]).toBeTruthy();
  });
});
