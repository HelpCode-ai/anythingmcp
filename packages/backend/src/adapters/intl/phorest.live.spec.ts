import * as adapter from './phorest.json';
const a = adapter as unknown as {
  connector: { baseUrl: string; authType: string; authConfig: Record<string, string> };
  envVarMeta: Record<string, { pattern?: string }>;
  probe: { tool: string };
  tools: Array<{
    name: string;
    enabled?: boolean;
    parameters?: { properties?: Record<string, unknown>; required?: string[] };
    endpointMapping: { method: string; path: string; queryParams?: Record<string, string>; bodyMapping?: unknown };
    annotations?: Record<string, boolean>;
  }>;
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};
const refs = (v: unknown, out: Set<string>) => {
  if (typeof v === 'string' && v.startsWith('$')) out.add(v.slice(1));
  else if (v && typeof v === 'object') for (const x of Object.values(v)) refs(x, out);
};

describe('phorest adapter: static spec conformance', () => {
  it('uses Basic auth on the third-party API server, scoped to the business', () => {
    expect(a.connector.baseUrl).toBe('{{PHOREST_API_URL}}/third-party-api-server/api/business/{{PHOREST_BUSINESS_ID}}');
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig).toEqual({ username: '{{PHOREST_USERNAME}}', password: '{{PHOREST_PASSWORD}}' });
  });

  it('accepts the documented regional hosts and the global/ username form', () => {
    const host = new RegExp(a.envVarMeta.PHOREST_API_URL.pattern as string);
    expect(host.test('https://api-gateway-eu.phorest.com')).toBe(true);
    expect(host.test('https://api-gateway-us.phorest.com')).toBe(true);
    expect(host.test('https://api-gateway-eu.phorest.com/third-party-api-server')).toBe(false);
    expect(new RegExp(a.envVarMeta.PHOREST_USERNAME.pattern as string).test('global/name@example.com')).toBe(true);
  });

  it('probes with the branch list', () => {
    expect(a.probe.tool).toBe('phorest_list_branches');
    expect(tool('phorest_list_branches').endpointMapping.path).toBe('/branch');
  });

  it('branch-scoped tools put branch_id in the path', () => {
    for (const n of ['phorest_list_staff', 'phorest_list_appointments', 'phorest_list_services', 'phorest_list_products', 'phorest_check_availability']) {
      expect(tool(n).endpointMapping.path.startsWith('/branch/{branch_id}/')).toBe(true);
      expect(tool(n).parameters?.required).toContain('branch_id');
    }
  });

  it('every declared parameter reaches the request', () => {
    for (const t of a.tools) {
      const m = t.endpointMapping;
      const used = new Set<string>();
      for (const [, p] of m.path.matchAll(/\{(\w+)\}/g)) used.add(p);
      refs(m.queryParams, used);
      refs(m.bodyMapping, used);
      for (const p of Object.keys(t.parameters?.properties ?? {})) expect(`${t.name}:${used.has(p)}`).toBe(`${t.name}:true`);
    }
  });

  it('covers stock movements and CSV export jobs', () => {
    const inv = tool('phorest_list_inventory_transactions');
    expect(inv.endpointMapping.method).toBe('GET');
    expect(inv.endpointMapping.path).toBe('/branch/{branch_id}/inventorytransaction');
    expect(inv.endpointMapping.queryParams).toMatchObject({ compensatingTransaction: '$compensating_transaction', updated_from: '$updated_from', updated_to: '$updated_to' });
    const create = tool('phorest_create_csv_export_job');
    expect(create.endpointMapping.method).toBe('POST');
    expect(create.endpointMapping.path).toBe('/branch/{branch_id}/csvexportjob');
    expect(create.endpointMapping.bodyMapping).toEqual({ jobType: '$job_type', startFilter: '$start_date', finishFilter: '$finish_date' });
    expect(create.parameters?.required).toEqual(['branch_id', 'job_type', 'start_date', 'finish_date']);
    expect((create.parameters?.properties?.job_type as { enum: string[] }).enum).toContain('TRANSACTIONS_CSV');
    expect(create.enabled).not.toBe(false);
    expect(create.annotations).toEqual({ readOnlyHint: true });
    const job = tool('phorest_get_csv_export_job');
    expect(job.endpointMapping.method).toBe('GET');
    expect(job.endpointMapping.path).toBe('/branch/{branch_id}/csvexportjob/{job_id}');
  });

  it('adds the documented reads with their paths', () => {
    const reads: Record<string, string> = {
      phorest_list_client_courses: '/clientcourse',
      phorest_get_client_course: '/clientcourse/{client_course_id}',
      phorest_list_courses: '/branch/{branch_id}/course',
      phorest_list_breaks: '/branch/{branch_id}/break',
      phorest_get_branch_timetable: '/branch/{branch_id}/worktimetable',
      phorest_list_service_packages: '/branch/{branch_id}/package',
      phorest_list_service_special_offers: '/branch/{branch_id}/service-special-offer',
      phorest_list_tax_rates: '/branch/{branch_id}/taxrate',
      phorest_list_tills: '/branch/{branch_id}/till',
      phorest_list_till_sessions: '/branch/{branch_id}/till/{till_id}/till-session',
      phorest_get_till_balance: '/branch/{branch_id}/till/{till_id}/balance',
      phorest_list_voucher_transactions: '/vouchertransaction',
      phorest_list_client_categories: '/category/client',
      phorest_list_leads: '/branch/{branch_id}/leads',
      phorest_get_lead_stats: '/branch/{branch_id}/leads/stats',
      phorest_list_time_off_policies: '/time-off-policy',
      phorest_list_machines: '/branch/{branch_id}/machine',
      phorest_get_consultation_link: '/branch/{branch_id}/appointment/{appointment_id}/consultation-link',
    };
    for (const [n, path] of Object.entries(reads)) {
      expect(`${n} ${tool(n).endpointMapping.method} ${tool(n).endpointMapping.path}`).toBe(`${n} GET ${path}`);
      expect(tool(n).enabled).not.toBe(false);
    }
    expect(tool('phorest_list_voucher_transactions').parameters?.required).toEqual(['date_from', 'date_to']);
    expect(tool('phorest_list_breaks').parameters?.required).toEqual(['branch_id', 'from_date', 'to_date']);
    expect(a.tools).toHaveLength(44);
  });

  it('availability is a POST read; writes are installed off', () => {
    expect(tool('phorest_check_availability').annotations).toEqual({ readOnlyHint: true });
    for (const n of ['phorest_create_client', 'phorest_create_booking', 'phorest_cancel_appointments']) expect(tool(n).enabled).toBe(false);
    expect(tool('phorest_cancel_appointments').annotations?.destructiveHint).toBe(true);
  });
});

// Opt-in: RUN_PHOREST_LIVE=1 with PHOREST_API_URL, PHOREST_BUSINESS_ID,
// PHOREST_USERNAME and PHOREST_PASSWORD (and optionally PHOREST_BRANCH_ID).
// Reads only: branches, one page of inventory transactions, tills and tax rates.
//   RUN_PHOREST_LIVE=1 PHOREST_API_URL=... PHOREST_BUSINESS_ID=... PHOREST_USERNAME=... PHOREST_PASSWORD=... \
//     npx jest src/adapters/intl/phorest.live.spec.ts
const live = process.env.RUN_PHOREST_LIVE === '1';
(live ? describe : describe.skip)('phorest: live reads', () => {
  const env = process.env;
  const base = () => `${env.PHOREST_API_URL}/third-party-api-server/api/business/${env.PHOREST_BUSINESS_ID}`;
  const get = async (path: string) => {
    const res = await fetch(`${base()}${path}`, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.PHOREST_USERNAME}:${env.PHOREST_PASSWORD}`).toString('base64')}`,
        Accept: 'application/json',
      },
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null };
  };
  let branchId = env.PHOREST_BRANCH_ID ?? '';

  it('lists branches', async () => {
    const r = await get('/branch?size=1');
    expect(r.status).toBe(200);
    branchId ||= r.body?._embedded?.branches?.[0]?.branchId ?? '';
    expect(branchId).not.toBe('');
  });

  it('reads inventory transactions, tills and tax rates of the branch', async () => {
    const inv = await get(`/branch/${branchId}/inventorytransaction?size=5`);
    expect(inv.status).toBe(200);
    expect(inv.body?.page).toBeDefined();
    expect((await get(`/branch/${branchId}/till`)).status).toBe(200);
    expect((await get(`/branch/${branchId}/taxrate?size=5`)).status).toBe(200);
  });
});
