import * as adapter from './buk.json';
/**
 * Buk (HR and payroll) adapter, Buk Data Access API v1.
 *
 * Static checks always run: the per-account host and the country path in the
 * base URL, the API key in the auth_token header, the five country choices,
 * every route against Buk's published Swagger (https://demo.buk.cl/apidocs,
 * served per country at /api/<country>/en/api_docs), the day-first date
 * format of the payroll and vacation balance calls, and that the two writes
 * install switched off. No tool deletes records, runs a payroll or pays.
 *
 * Live checks run only with RUN_BUK_LIVE=1 and BUK_HOST, BUK_COUNTRY and
 * BUK_API_KEY set: they read the companies and one page of active employees.
 * Reads only.
 *
 *   RUN_BUK_LIVE=1 BUK_HOST=mycompany.buk.cl BUK_COUNTRY=chile BUK_API_KEY=... npx jest src/adapters/intl/buk.live.spec.ts
 */
type Mapping = {
  method: string;
  path: string;
  queryParams?: Record<string, unknown>;
  bodyMapping?: unknown;
  envDefaults?: Record<string, string>;
};
type Param = { description?: string; pattern?: string; enum?: unknown[]; minimum?: number; maximum?: number };
type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, Param>; required?: string[] };
  endpointMapping: Mapping;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  instructions: string;
  description: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string; label?: string; help?: string; options?: { value: string; label: string }[] }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers?: Record<string, string> };
  tools: Tool[];
};
const tool = (name: string): Tool => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const pathParams = (path: string): string[] => [...path.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)].map((m) => m[1]);
const refs = (value: unknown, out: Set<string> = new Set<string>()): Set<string> => {
  if (typeof value === 'string') {
    if (/^\$\w+$/.test(value)) out.add(value.slice(1));
  } else if (Array.isArray(value)) {
    value.forEach((item) => refs(item, out));
  } else if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((item) => refs(item, out));
  }
  return out;
};
const outsideBackticks = (text: string): string => text.replace(/`[^`]*`/g, '');

const ROUTES: Record<string, [string, string]> = {
  buk_list_companies: ['GET', '/companies'],
  buk_list_employees: ['GET', '/employees'],
  buk_list_active_employees: ['GET', '/employees/active'],
  buk_get_employee: ['GET', '/employees/{employee_id}'],
  buk_list_employee_jobs: ['GET', '/employees/{employee_id}/jobs'],
  buk_list_hires: ['GET', '/jobs/events/hires'],
  buk_list_terminations: ['GET', '/jobs/events/terminations'],
  buk_list_job_movements: ['GET', '/jobs/events/movements'],
  buk_list_areas: ['GET', '/organization/areas/'],
  buk_list_roles: ['GET', '/roles'],
  buk_list_cost_centers: ['GET', '/centro_costo_definitions'],
  buk_list_licences: ['GET', '/absences/licence'],
  buk_list_licence_types: ['GET', '/absences/licence/types'],
  buk_list_absence_requests: ['GET', '/absences/permission'],
  buk_list_absence_request_types: ['GET', '/absences/permission/types'],
  buk_list_time_off: ['GET', '/absences/absence'],
  buk_list_all_absences: ['GET', '/absences'],
  buk_list_vacations: ['GET', '/vacations'],
  buk_list_vacation_requests: ['GET', '/vacations/requested'],
  buk_get_vacation_balance: ['GET', '/employees/{employee_id}/vacations_available'],
  buk_list_vacation_balances: ['GET', '/accounting/vacations/balance'],
  buk_list_payroll: ['GET', '/payroll_detail/{period}'],
  buk_get_employee_payroll: ['GET', '/employees/{employee_id}/payroll_detail'],
  buk_list_process_periods: ['GET', '/process_periods'],
  buk_list_items: ['GET', '/items'],
  buk_list_employee_items: ['GET', '/employees/{employee_id}/assigns'],
  buk_list_credits: ['GET', '/credits'],
  buk_get_accounting_export: ['GET', '/accounting/export'],
  buk_list_accounting_structure_assignments: ['GET', '/accounting_structure/assignments'],
  buk_get_accounting_structure_export: ['GET', '/accounting_structure/export'],
  buk_list_overtime: ['GET', '/attendances/overtime'],
  buk_list_non_worked_hours: ['GET', '/attendances/non-worked-hours'],
  buk_list_working_days: ['GET', '/working_days'],
  buk_create_vacation: ['POST', '/vacations'],
  buk_create_absence_request: ['POST', '/absences/permission'],
};
const SWITCHED_OFF = ['buk_create_absence_request', 'buk_create_vacation'];
const REQUIRED: Record<string, string[]> = {
  buk_list_companies: [],
  buk_list_employees: [],
  buk_list_active_employees: [],
  buk_get_employee: ['employee_id'],
  buk_list_employee_jobs: ['employee_id'],
  buk_list_hires: [],
  buk_list_terminations: [],
  buk_list_job_movements: [],
  buk_list_areas: [],
  buk_list_roles: [],
  buk_list_cost_centers: [],
  buk_list_licences: [],
  buk_list_licence_types: [],
  buk_list_absence_requests: [],
  buk_list_absence_request_types: [],
  buk_list_time_off: [],
  buk_list_all_absences: [],
  buk_list_vacations: [],
  buk_list_vacation_requests: [],
  buk_get_vacation_balance: ['employee_id'],
  buk_list_vacation_balances: ['month', 'year'],
  buk_list_payroll: ['period'],
  buk_get_employee_payroll: ['employee_id'],
  buk_list_process_periods: [],
  buk_list_items: [],
  buk_list_employee_items: ['employee_id'],
  buk_list_credits: ['date'],
  buk_get_accounting_export: ['month', 'year'],
  buk_list_accounting_structure_assignments: [],
  buk_get_accounting_structure_export: ['accounting_structure_assignment_id', 'month', 'year'],
  buk_list_overtime: [],
  buk_list_non_worked_hours: [],
  buk_list_working_days: [],
  buk_create_vacation: ['employee_id', 'end_date', 'percent_day', 'start_date', 'type'],
  buk_create_absence_request: ['days_count', 'employee_id', 'paid', 'permission_type_id', 'start_date'],
};
const PROBE = { tool: 'buk_list_companies', params: {} };

describe('buk adapter: static contract', () => {
  it('calls the account host under the country path with the key in auth_token', () => {
    expect(a.slug).toBe('buk');
    expect(a.region).toBe('intl');
    expect(a.category).toBe('hr');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe('https://{{BUK_HOST}}/api/v1/{{BUK_COUNTRY}}');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'auth_token', apiKey: '{{BUK_API_KEY}}' });
    expect(a.requiredEnvVars).toEqual(['BUK_HOST', 'BUK_COUNTRY', 'BUK_API_KEY']);
    expect(a.envVarMeta.BUK_API_KEY.secret).toBe(true);
  });

  it('offers the five documented countries and accepts only Buk hosts', () => {
    expect(a.envVarMeta.BUK_COUNTRY.options?.map((o) => o.value)).toEqual(['chile', 'peru', 'colombia', 'mexico', 'brasil']);
    const host = new RegExp(a.envVarMeta.BUK_HOST.pattern as string);
    for (const ok of ['mycompany.buk.cl', 'my-co.buk.pe', 'acme.buk.co', 'acme.buk.mx', 'acme.buk.com.br']) expect(`${ok}:${host.test(ok)}`).toBe(`${ok}:true`);
    for (const bad of ['https://mycompany.buk.cl', 'mycompany.buk.cl/', 'mycompany.example.com', 'buk.cl']) expect(`${bad}:${host.test(bad)}`).toBe(`${bad}:false`);
  });

  it('sends day-first dates where Buk documents DD-MM-YYYY', () => {
    const dmy = '^\\d{2}-\\d{2}-\\d{4}$';
    expect(tool('buk_list_payroll').parameters.properties?.date?.pattern).toBe(dmy);
    expect(tool('buk_list_payroll').parameters.properties?.period?.enum).toEqual(['month', 'semi_month', 'week']);
    expect(tool('buk_get_vacation_balance').parameters.properties?.date?.pattern).toBe(dmy);
    expect(tool('buk_get_employee_payroll').parameters.properties?.start?.pattern).toBe(dmy);
    expect(tool('buk_list_hires').parameters.properties?.start_date?.pattern).toBe('^\\d{4}-\\d{2}-\\d{2}$');
  });

  it('keeps page sizes inside the documented 25 to 100', () => {
    for (const t of a.tools) {
      const size = t.parameters.properties?.page_size;
      if (size) expect(`${t.name}:${size.minimum}-${size.maximum}`).toBe(`${t.name}:25-100`);
    }
  });

  it('pins the method and path of every tool', () => {
    const actual: Record<string, [string, string]> = {};
    for (const t of a.tools) actual[t.name] = [t.endpointMapping.method, t.endpointMapping.path];
    expect(actual).toEqual(ROUTES);
  });

  it('installs exactly the writes switched off and never deletes', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...SWITCHED_OFF].sort());
    for (const t of a.tools) expect(['GET', 'POST']).toContain(t.endpointMapping.method);
    for (const t of a.tools) if (t.endpointMapping.method !== 'GET') expect(t.enabled).toBe(false);
    expect(tool('buk_create_vacation').endpointMapping.bodyMapping).toEqual({
      employee_id: '$employee_id', type: '$type', start_date: '$start_date', end_date: '$end_date', percent_day: '$percent_day', workday_stage: '$workday_stage',
    });
  });

  it('wires every parameter into the request and requires every path parameter', () => {
    for (const t of a.tools) {
      const m = t.endpointMapping;
      const used = refs([m.queryParams ?? {}, m.bodyMapping ?? {}]);
      for (const p of pathParams(m.path)) used.add(p);
      for (const p of Object.keys(m.envDefaults ?? {})) used.add(p);
      for (const p of Object.keys(t.parameters.properties ?? {})) expect(`${t.name}:${p}:${used.has(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of pathParams(m.path)) expect(`${t.name}:${p}:${(t.parameters.required ?? []).includes(p)}`).toBe(`${t.name}:${p}:true`);
      for (const r of t.parameters.required ?? []) expect(`${t.name}:${r}:${r in (t.parameters.properties ?? {})}`).toBe(`${t.name}:${r}:true`);
    }
  });

  it('pins the required parameters of every tool', () => {
    const actual: Record<string, string[]> = {};
    for (const t of a.tools) actual[t.name] = [...(t.parameters.required ?? [])].sort();
    expect(actual).toEqual(REQUIRED);
  });

  it('names every tool in the instructions, prefixes it with the slug and keeps the text MDX-safe', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith('buk_')).toBe(true);
      expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
      expect(outsideBackticks(t.description)).not.toMatch(/[{}<]/);
      for (const [p, d] of Object.entries(t.parameters.properties ?? {})) {
        expect(`${t.name}.${p}:${Boolean(d.description)}`).toBe(`${t.name}.${p}:true`);
        expect(outsideBackticks(d.description ?? '')).not.toMatch(/[{}<]/);
      }
    }
    expect(outsideBackticks(a.instructions)).not.toMatch(/[{}<]/);
    expect(outsideBackticks(a.description)).not.toMatch(/[{}<]/);
    expect(JSON.stringify(a)).not.toMatch(/—/);
  });

  it('describes every variable and probes with a cheap read', () => {
    for (const v of [...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]) {
      expect(a.envVarMeta[v]).toMatchObject({ label: expect.any(String), kind: expect.any(String), help: expect.any(String) });
    }
    expect(a.probe).toEqual(PROBE);
    expect(tool(a.probe.tool).endpointMapping.method).toBe('GET');
    for (const status of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[status]).toBeDefined();
  });
});

const live = process.env.RUN_BUK_LIVE === '1' ? describe : describe.skip;
live('buk adapter: live reads', () => {
  it('reads the companies and one page of active employees', async () => {
    const base = `https://${process.env.BUK_HOST}/api/v1/${process.env.BUK_COUNTRY ?? 'chile'}`;
    const headers = { auth_token: String(process.env.BUK_API_KEY), Accept: 'application/json' };
    for (const path of ['/companies?page_size=25', '/employees/active?page_size=25']) {
      const res = await fetch(`${base}${path}`, { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data?: unknown; pagination?: unknown };
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.pagination).toBeDefined();
    }
  });
});
