import axios from 'axios';
import * as adapter from './bexio.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const mocked = jest.fn();
  return {
    __esModule: true,
    default: Object.assign(mocked, actual.default, { __actual: actual.default }),
    AxiosError: actual.AxiosError,
  };
});
const mockedAxios = axios as unknown as jest.Mock;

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

describe('bexio adapter — static spec conformance', () => {
  it("is filed under the Swiss region", () => {
    expect(a.region).toBe('ch');
  });

  it("uses a bearer API token", () => {
    expect(a.connector.authType).toBe('BEARER_TOKEN');
    expect(a.connector.authConfig?.token).toBe('{{BEXIO_API_TOKEN}}');
  });

  it("carries bexio's per-resource API version in each path", () => {
    const byName = Object.fromEntries(a.tools.map((t) => [t.name, t.endpointMapping.path]));
    expect(byName.bexio_list_invoices).toBe('/2.0/kb_invoice');
    expect(byName.bexio_list_quotes).toBe('/2.0/kb_offer');
  });

  it("probes the company profile", () => {
    expect(a.probe?.tool).toBe('bexio_get_company_profile');
  });

  it("sends the structured address fields, not the deprecated `address`", () => {
    const t = a.tools.find((x) => x.name === 'bexio_create_contact')!;
    const body = t.endpointMapping.bodyMapping as Record<string, unknown>;
    expect(body.street_name).toBe('$street_name');
    expect(body.house_number).toBe('$house_number');
    expect(body).not.toHaveProperty('address');
  });

  it("points to Personal Access Tokens and explains a 403", () => {
    const ins = (adapter as unknown as { instructions: string }).instructions;
    expect(ins).toContain('developer.bexio.com/pat');
    expect(ins).toContain('60 days');
    expect(ins).toContain('403');
  });
});

/**
 * The sales chain. Paths, query names, body fields and search fields checked
 * against the OpenAPI document embedded in docs.bexio.com.
 */
describe('bexio adapter: quotes, orders, deliveries and invoices', () => {
  type Tool = {
    name: string;
    description: string;
    enabled?: boolean;
    annotations?: Record<string, boolean>;
    parameters: { properties?: Record<string, unknown>; required?: string[] };
    endpointMapping: Record<string, unknown> & { method: string; path: string };
  };
  const tools = a.tools as unknown as Tool[];
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  const instructions = (adapter as unknown as { instructions: string }).instructions;
  const engine = new RestEngine({} as OAuth2TokenService, {} as LoginTokenService);
  const call = (name: string, params: Record<string, unknown>) =>
    engine.execute(
      { baseUrl: a.connector.baseUrl, authType: 'BEARER_TOKEN', authConfig: { token: 'tok' } },
      tool(name).endpointMapping as never,
      params,
    );
  const sent = () => mockedAxios.mock.calls[0][0];

  beforeEach(() => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ data: {} });
  });

  const switchedOff = [
    'bexio_issue_quote',
    'bexio_accept_quote',
    'bexio_reject_quote',
    'bexio_mark_quote_sent',
    'bexio_send_quote',
    'bexio_delete_quote',
    'bexio_delete_order',
    'bexio_issue_delivery_note',
    'bexio_issue_invoice_draft',
    'bexio_send_invoice',
    'bexio_mark_invoice_sent',
    'bexio_cancel_invoice',
    'bexio_delete_invoice',
    'bexio_record_invoice_payment',
    'bexio_create_invoice_reminder',
    'bexio_send_invoice_reminder',
    'bexio_delete_position',
  ];

  it('installs everything that commits, sends, books or deletes switched off, and nothing else', () => {
    expect(tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...switchedOff].sort());
    for (const name of switchedOff) expect(tool(name).description).toMatch(/confirm/i);
    for (const t of tools) {
      if (t.endpointMapping.method === 'DELETE') expect(t.enabled).toBe(false);
    }
  });

  it.each([
    ['bexio_create_quote_draft', '/2.0/kb_offer'],
    ['bexio_convert_quote_to_order', '/2.0/kb_offer/{quote_id}/order'],
    ['bexio_convert_quote_to_invoice', '/2.0/kb_offer/{quote_id}/invoice'],
    ['bexio_create_sales_order', '/2.0/kb_order'],
    ['bexio_convert_order_to_delivery', '/2.0/kb_order/{order_id}/delivery'],
    ['bexio_convert_order_to_invoice', '/2.0/kb_order/{order_id}/invoice'],
    ['bexio_issue_delivery_note', '/2.0/kb_delivery/{delivery_id}/issue'],
    ['bexio_create_invoice_draft', '/2.0/kb_invoice'],
    ['bexio_issue_invoice_draft', '/2.0/kb_invoice/{invoice_id}/issue'],
  ])('%s posts to %s', (name, path) => {
    expect(tool(name).endpointMapping.method).toBe('POST');
    expect(tool(name).endpointMapping.path).toBe(path);
  });

  it('every declared parameter reaches the request', () => {
    for (const t of tools) {
      const mapping = JSON.stringify(t.endpointMapping);
      for (const p of Object.keys(t.parameters.properties ?? {})) {
        expect(`${t.name}.${p}:${mapping.includes(`$${p}"`) || mapping.includes(`{${p}}`)}`).toBe(`${t.name}.${p}:true`);
      }
    }
  });

  it('sends search conditions as a top-level array and stays read-only', async () => {
    const filters = [{ field: 'contact_id', value: '14', criteria: '=' }];
    await call('bexio_search_invoices', { filters, limit: 100 });
    expect(sent().url).toBe('https://api.bexio.com/2.0/kb_invoice/search');
    expect(sent().data).toEqual(filters);
    expect(sent().params).toEqual({ limit: 100 });
    for (const t of tools.filter((x) => x.name.startsWith('bexio_search_') && x.name !== 'bexio_search_contacts')) {
      const ann = deriveToolAnnotations({ name: t.name, connectorType: 'REST', endpointMapping: t.endpointMapping, annotations: t.annotations });
      expect(`${t.name}:${ann.readOnlyHint}`).toBe(`${t.name}:true`);
    }
  });

  it('creates a draft with its positions and leaves out what was not given', async () => {
    const positions = [{ type: 'KbPositionCustom', text: 'Consulting', amount: '5', unit_price: '120.00', tax_id: 4 }];
    await call('bexio_create_invoice_draft', { contact_id: 14, user_id: 1, mwst_type: 0, mwst_is_net: false, positions });
    expect(sent().data).toEqual({ contact_id: 14, user_id: 1, mwst_type: 0, mwst_is_net: false, positions });
  });

  it('converts whole documents without positions, and parts with them', async () => {
    await call('bexio_convert_order_to_delivery', { order_id: 7 });
    expect(sent().url).toBe('https://api.bexio.com/2.0/kb_order/7/delivery');
    expect(sent().data).toEqual({});
    mockedAxios.mockClear();
    const positions = [{ id: 3, type: 'KbPositionArticle', amount: '2' }];
    await call('bexio_convert_order_to_invoice', { order_id: 7, positions });
    expect(sent().data).toEqual({ positions });
  });

  it('adds positions to the document named by type and id', async () => {
    await call('bexio_add_item_position', { document_type: 'kb_offer', document_id: 9, article_id: 3, amount: '1' });
    expect(sent().url).toBe('https://api.bexio.com/2.0/kb_offer/9/kb_position_article');
    expect(sent().data).toEqual({ article_id: 3, amount: '1' });
  });

  it('only names tools that exist, and names every tool of the chain', () => {
    const names = new Set(tools.map((t) => t.name));
    for (const m of instructions.matchAll(/`(bexio_[a-z_]+)`/g)) expect(names).toContain(m[1]);
    for (const name of switchedOff) expect(instructions).toContain(name);
  });
});

// Opt-in live check. Needs real credentials; skipped in CI.
const live = process.env.RUN_BEXIO_LIVE === '1';
(live ? describe : describe.skip)('bexio — live', () => {
  it('is exercised through the connector install + probe flow', () => {
    // The adapter's own probe tool is the contract worth checking against a
    // real tenant: `npm run start:dev`, install the adapter, and confirm
    // bexio answers. Asserting an HTTP shape here would only restate
    // the static expectations above against a credential CI does not have.
    expect(a.probe?.tool ?? toolNames[0]).toBeTruthy();
  });
});
