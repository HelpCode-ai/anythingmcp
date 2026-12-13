import axios from 'axios';
import * as adapter from './simplepay.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { applyResponseTransform } from '../../connectors/response-transform.util';

/**
 * SimplePay payroll API adapter, API key sent as the raw Authorization header.
 *
 * Static checks always run: the key header (no Bearer prefix), every tool's
 * method and path against SimplePay's API documentation
 * (https://www.simplepay.co.za/api-docs/), the report bodies, the query
 * parameters, that bank account details are cut from employee answers, that
 * nothing creates, finalises or pays a pay run, and that the leave day delete
 * installs switched off.
 *
 * Live checks run only with RUN_SIMPLEPAY_LIVE=1 and never write. Without a
 * key they confirm the API refuses an unknown key with 401; with
 * SIMPLEPAY_API_KEY they list the clients.
 *
 *   RUN_SIMPLEPAY_LIVE=1 [SIMPLEPAY_API_KEY=...] npx jest src/adapters/intl/simplepay.live.spec.ts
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
  responseMapping?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  description: string;
  instructions: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, string>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers?: Record<string, string>;
    config?: { errorWhen?: unknown; largeIntegers?: string };
  };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error('missing tool ' + name);
  return found;
};
const annotationsOf = (entry: Tool) =>
  deriveToolAnnotations({ name: entry.name, connectorType: 'REST', endpointMapping: entry.endpointMapping, annotations: entry.annotations });
const used = (entry: Tool) => {
  const m = entry.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)) out.add(p);
  const walk = (v: unknown) => {
    if (typeof v === 'string' && /^\$\w+$/.test(v)) out.add(v.slice(1));
    else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  return out;
};
const plain = (text: string) => text.replace(/`[^`]*`/g, '');

// Placeholder, not a credential.
const ENV: Record<string, string> = { SIMPLEPAY_API_KEY: 'sp-placeholder-key-0123456789abcdef' };
const BASE = 'https://api.payroll.simplepay.cloud/v1';

// name, method, path, required parameters: as SimplePay documents them.
const TOOLS: Array<[string, string, string, string]> = [
  ['simplepay_list_clients', 'GET', '/clients/', ''],
  ['simplepay_list_employees', 'GET', '/clients/{client_id}/employees', 'client_id'],
  ['simplepay_get_employee', 'GET', '/employees/{employee_id}', 'employee_id'],
  ['simplepay_list_custom_employee_fields', 'GET', '/clients/{client_id}/custom_employee_fields', 'client_id'],
  ['simplepay_list_pay_frequencies', 'GET', '/clients/{client_id}/waves', 'client_id'],
  ['simplepay_list_pay_points', 'GET', '/clients/{client_id}/pay_points', 'client_id'],
  ['simplepay_list_employee_payslips', 'GET', '/employees/{employee_id}/payslips', 'employee_id'],
  ['simplepay_get_payslip', 'GET', '/payslips/{payslip_id}', 'payslip_id'],
  ['simplepay_list_pay_runs', 'GET', '/clients/{client_id}/payment_runs', 'client_id'],
  ['simplepay_list_pay_run_payslips', 'GET', '/payment_runs/{payment_run_id}/payslips', 'payment_run_id'],
  ['simplepay_get_pay_run_accounting', 'GET', '/payment_runs/{payment_run_id}/accounting', 'payment_run_id'],
  ['simplepay_get_emp201', 'GET', '/clients/{client_id}/submissions/emp201', 'client_id,date'],
  ['simplepay_list_tax_certificates', 'GET', '/employees/{employee_id}/tax_certificates', 'employee_id'],
  ['simplepay_report_eti', 'POST', '/clients/{client_id}/reports/eti', 'client_id,start_date,end_date'],
  ['simplepay_report_transaction_history', 'POST', '/clients/{client_id}/reports/transaction_history', 'client_id,start_date,end_date,account_names'],
  ['simplepay_report_variance', 'POST', '/clients/{client_id}/reports/variance', 'client_id,wave_id,period_offset'],
  ['simplepay_report_leave_comparison', 'POST', '/clients/{client_id}/reports/comparison_leave', 'client_id,start_date,end_date,leave_types'],
  ['simplepay_report_leave_liability', 'POST', '/clients/{client_id}/reports/leave_liability_v2', 'client_id,date'],
  ['simplepay_report_tracked_balances', 'POST', '/clients/{client_id}/reports/tracked_balances', 'client_id,date'],
  ['simplepay_start_large_report', 'POST', '/clients/{client_id}/reports/{report}/async', 'client_id,report'],
  ['simplepay_get_large_report', 'GET', '/clients/{client_id}/reports/poll/{uuid}', 'client_id,uuid'],
  ['simplepay_list_employee_calculations', 'GET', '/employees/{employee_id}/calculations', 'employee_id'],
  ['simplepay_list_payslip_calculations', 'GET', '/payslips/{payslip_id}/calculations', 'payslip_id'],
  ['simplepay_list_inherited_calculations', 'GET', '/employees/{employee_id}/inherited_calculations', 'employee_id'],
  ['simplepay_list_items_and_outputs', 'GET', '/clients/{client_id}/items_and_outputs', 'client_id'],
  ['simplepay_list_service_periods', 'GET', '/employees/{employee_id}/service_periods', 'employee_id'],
  ['simplepay_get_leave_balances', 'GET', '/employees/{employee_id}/leave_balances', 'employee_id'],
  ['simplepay_list_leave_types', 'GET', '/clients/{client_id}/leave_types', 'client_id'],
  ['simplepay_list_leave_days', 'GET', '/employees/{employee_id}/leave_days', 'employee_id'],
  ['simplepay_create_leave_day', 'POST', '/employees/{employee_id}/leave_days', 'employee_id,date,type_id'],
  ['simplepay_update_leave_day', 'PATCH', '/leave_days/{leave_day_id}', 'leave_day_id'],
  ['simplepay_delete_leave_day', 'DELETE', '/leave_days/{leave_day_id}', 'leave_day_id'],
];
const SWITCHED_OFF = ['simplepay_delete_leave_day'];
const REPORTS = TOOLS.filter(([name]) => name.startsWith('simplepay_report_') || name === 'simplepay_start_large_report').map(([name]) => name);
const READ_ONLY = new Set([...TOOLS.filter(([, method]) => method === 'GET').map(([name]) => name), ...REPORTS]);

const call = (name: string, params: Record<string, unknown> = {}) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  const tokens = { getAccessToken: jest.fn().mockResolvedValue('test-token') } as unknown as OAuth2TokenService;
  return new RestEngine(tokens, {} as LoginTokenService).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, ENV),
      headers: cfg.headers,
      errorWhen: a.connector.config?.errorWhen,
      largeIntegers: a.connector.config?.largeIntegers,
    } as never,
    endpointMapping as never,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const ok = (data: unknown = [], status = 200) => mockedAxios.mockResolvedValueOnce({ status, data, headers: {} });

describe('simplepay adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('has the expected envelope, variable, probe and hints', () => {
    expect(a.slug).toBe('simplepay');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('hr');
    expect(a.icon).toBe('simplepay');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(BASE);
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'Authorization', apiKey: '{{SIMPLEPAY_API_KEY}}' });
    expect(a.requiredEnvVars).toEqual(['SIMPLEPAY_API_KEY']);
    expect(a.envVarMeta.SIMPLEPAY_API_KEY).toMatchObject({ kind: 'credential', secret: true });
    const pattern = new RegExp(a.envVarMeta.SIMPLEPAY_API_KEY.pattern!);
    expect(pattern.test(ENV.SIMPLEPAY_API_KEY)).toBe(true);
    for (const bad of ['Bearer ' + ENV.SIMPLEPAY_API_KEY, 'short', 'has spaces in the key 12345']) expect(pattern.test(bad)).toBe(false);
    expect(a.probe.tool).toBe('simplepay_list_clients');
    for (const key of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('sends the key as the raw Authorization header', async () => {
    ok([{ client: { id: 1, name: 'Demo' } }]);
    await call('simplepay_list_clients');
    expect(sent().url).toBe(BASE + '/clients/');
    expect(sent().headers.Authorization).toBe(ENV.SIMPLEPAY_API_KEY);
  });

  it('keeps every tool on its documented method and path', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path, (t.parameters.required ?? []).join(',')])).toEqual(TOOLS);
  });

  it('prefixes every tool and declares every argument it reads', () => {
    const names = new Set(a.tools.map((entry) => entry.name));
    expect(names.size).toBe(a.tools.length);
    for (const entry of a.tools) {
      expect(entry.name).toMatch(/^simplepay_[a-z0-9_]+$/);
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(def.description).toBeTruthy();
      expect(entry.description.length).toBeGreaterThanOrEqual(60);
    }
  });

  it('marks reads and reports read-only, and installs the delete switched off', () => {
    for (const entry of a.tools) {
      expect(entry.name + ':' + String(annotationsOf(entry).readOnlyHint)).toBe(entry.name + ':' + String(READ_ONLY.has(entry.name)));
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name)).toEqual(SWITCHED_OFF);
  });

  it('never creates, finalises or pays a pay run, and never writes employees or calculations', () => {
    for (const entry of a.tools.filter((t) => t.endpointMapping.method !== 'GET')) {
      expect(entry.endpointMapping.path).toMatch(/\/reports\/|\/leave_days/);
      expect(entry.endpointMapping.path).not.toMatch(/payment_runs|bulk_input|calculations|\/employees$|service_periods|waves|profile_mappings/);
    }
  });

  it('names every tool in the instructions and keeps the texts MDX-safe', () => {
    for (const entry of a.tools) {
      expect(a.instructions).toContain(entry.name);
      expect(plain(entry.description)).not.toMatch(/[{}<]/);
      for (const def of Object.values(entry.parameters.properties ?? {})) expect(plain(def.description ?? '')).not.toMatch(/[{}<]/);
    }
    expect(plain(a.instructions)).not.toMatch(/[{}<]/);
    expect(plain(a.description)).not.toMatch(/[{}<]/);
    expect(a.instructions).not.toMatch(/—/);
  });

  it('sends the documented query parameters', async () => {
    ok();
    await call('simplepay_list_employees', { client_id: 36818, include: 'service_periods,recent_payslips' });
    expect(sent().url).toBe(BASE + '/clients/36818/employees');
    expect(sent().params).toEqual({ include: 'service_periods,recent_payslips' });

    ok();
    await call('simplepay_list_pay_frequencies', { client_id: 36818 });
    expect(sent().url).toBe(BASE + '/clients/36818/waves');
    expect(sent().params).toEqual({ format: 'simplified' });

    ok();
    await call('simplepay_get_emp201', { client_id: 36818, date: '2026-11-30' });
    expect(sent().url).toBe(BASE + '/clients/36818/submissions/emp201');
    expect(sent().params).toEqual({ date: '2026-11-30' });

    ok({});
    await call('simplepay_get_leave_balances', { employee_id: 22304 });
    expect(sent().url).toBe(BASE + '/employees/22304/leave_balances');
    expect(sent().params).toEqual({ date: 'latest' });

    ok({});
    await call('simplepay_get_payslip', { payslip_id: 43, raw: false });
    expect(sent().url).toBe(BASE + '/payslips/43');
    expect(sent().params).toEqual({ raw: false });

    ok();
    await call('simplepay_get_pay_run_accounting', { payment_run_id: 2890831 });
    expect(sent().url).toBe(BASE + '/payment_runs/2890831/accounting');
  });

  it('posts the report bodies as SimplePay documents them', async () => {
    ok();
    await call('simplepay_report_transaction_history', {
      client_id: 36818,
      start_date: '2026-01-01',
      end_date: '2026-11-30',
      account_names: ['basic_salary', 'tax'],
      employee_ids: [6, 2],
    });
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(sent().url).toBe(BASE + '/clients/36818/reports/transaction_history');
    expect(sent().data).toEqual({ start_date: '2026-01-01', end_date: '2026-11-30', account_names: ['basic_salary', 'tax'], employee_ids: [6, 2], raw: true });

    ok();
    await call('simplepay_report_variance', { client_id: 36818, wave_id: 1350864197, period_offset: 171 });
    expect(sent().url).toBe(BASE + '/clients/36818/reports/variance');
    expect(sent().data).toEqual({ wave_id: 1350864197, period_offset: 171, raw: true });

    ok({ message: 'Started', uuid: 'ad8b49de-fa5c-4603-8831-b26cb086941a' });
    await call('simplepay_start_large_report', { client_id: 36818, report: 'leave_liability_v2', date: '2026-12-31' });
    expect(sent().url).toBe(BASE + '/clients/36818/reports/leave_liability_v2/async');
    expect(sent().data).toEqual({ date: '2026-12-31', raw: true });

    ok([]);
    await call('simplepay_get_large_report', { client_id: 36818, uuid: 'ad8b49de-fa5c-4603-8831-b26cb086941a' });
    expect(sent().url).toBe(BASE + '/clients/36818/reports/poll/ad8b49de-fa5c-4603-8831-b26cb086941a');
  });

  it('records and changes leave days with the documented bodies', async () => {
    ok({ message: 'Leave day created', id: 157 });
    await call('simplepay_create_leave_day', { employee_id: 22304, date: '2026-12-24', type_id: 5 });
    expect(sent().url).toBe(BASE + '/employees/22304/leave_days');
    expect(sent().data).toEqual({ date: '2026-12-24', type_id: 5 });

    ok({ message: 'Leave day successfully updated.', id: 157 });
    await call('simplepay_update_leave_day', { leave_day_id: 157, hours: 4 });
    expect(String(sent().method).toUpperCase()).toBe('PATCH');
    expect(sent().url).toBe(BASE + '/leave_days/157');
    expect(sent().data).toEqual({ hours: 4 });
  });

  it('cuts bank account details from employee answers', () => {
    const bank = { bank_id: 1, account_number: '123456778', branch_code: '011006' };
    const list = applyResponseTransform([{ employee: { id: 1, first_name: 'Kenneth', bank_account: bank } }], tool('simplepay_list_employees').responseMapping);
    expect(list.value).toEqual([{ employee: { id: 1, first_name: 'Kenneth' } }]);
    const one = applyResponseTransform({ employee: { id: 1, first_name: 'Kenneth', bank_account: bank } }, tool('simplepay_get_employee').responseMapping);
    expect(one.value).toEqual({ employee: { id: 1, first_name: 'Kenneth' } });
  });
});

// Opt-in: RUN_SIMPLEPAY_LIVE=1. Reads only; nothing is recorded or changed.
const live = process.env.RUN_SIMPLEPAY_LIVE === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('simplepay: live', () => {
  it('refuses an unknown key with 401', async () => {
    const response = await liveFetch.get(BASE + '/clients/', {
      headers: { Authorization: 'not-a-valid-simplepay-key-000000' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(401);
  });

  it('lists the clients with a valid key', async () => {
    const key = process.env.SIMPLEPAY_API_KEY;
    if (!key) throw new Error('Set SIMPLEPAY_API_KEY for the live check');
    const response = await liveFetch.get(BASE + '/clients/', { headers: { Authorization: key }, validateStatus: () => true });
    expect(response.status).toBe(200);
    expect(Array.isArray(response.data)).toBe(true);
  });
});
