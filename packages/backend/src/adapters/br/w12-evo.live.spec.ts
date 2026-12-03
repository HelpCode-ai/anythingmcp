import * as adapter from './w12-evo.json';
/**
 * EVO by W12 (integration API) adapter.
 *
 * Static checks always run: HTTP Basic with the gym DNS as user and the Secret
 * Key as password against evo-integracao-api.w12app.com.br, every route against
 * the public Swagger (https://evo-integracao-api.w12app.com.br/swagger/v1/swagger.json),
 * and that cancelling a booking installs switched off. No tool creates a sale,
 * charges a member, collects or refunds a receivable: those move money and are
 * left out on purpose.
 *
 * Live checks run only with RUN_W12_EVO_LIVE=1 and W12_EVO_DNS plus
 * W12_EVO_SECRET_KEY: they read the branch configuration and one member page.
 * Reads only, but API Pro calls may be metered by W12.
 *
 *   RUN_W12_EVO_LIVE=1 W12_EVO_DNS=... W12_EVO_SECRET_KEY=... npx jest src/adapters/br/w12-evo.live.spec.ts
 */
type Mapping = {
  method: string;
  path: string;
  queryParams?: Record<string, unknown>;
  bodyMapping?: unknown;
  envDefaults?: Record<string, string>;
};
type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { properties?: Record<string, { description?: string }>; required?: string[] };
  endpointMapping: Mapping;
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  instructions: string;
  description: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string; label?: string; help?: string }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: { type: string; baseUrl: string; authType: string; authConfig: Record<string, unknown>; headers?: Record<string, string>; config?: Record<string, unknown> };
  tools: Tool[];
};
const tool = (name: string): Tool => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const pathParams = (p: string): string[] => [...p.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)].map((m) => m[1]);
const refs = (value: unknown, out: Set<string> = new Set<string>()): Set<string> => {
  if (typeof value === 'string') {
    if (/^\$\w+$/.test(value)) out.add(value.slice(1));
    for (const m of value.matchAll(/\$\{(\w+)\}/g)) out.add(m[1]);
  } else if (Array.isArray(value)) {
    value.forEach((item) => refs(item, out));
  } else if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((item) => refs(item, out));
  }
  return out;
};
const outsideBackticks = (text: string): string => text.replace(/`[^`]*`/g, '');

const ROUTES: Record<string, [string, string]> = {
  "w12_evo_get_branch_configuration": [
    "GET",
    "/api/v1/configuration"
  ],
  "w12_evo_get_api_usage": [
    "GET",
    "/api/v1/configuration/api-usage"
  ],
  "w12_evo_get_member": [
    "GET",
    "/api/v2/members/{id_member}"
  ],
  "w12_evo_list_members": [
    "GET",
    "/api/v2/members"
  ],
  "w12_evo_find_member": [
    "GET",
    "/api/v1/members/basic"
  ],
  "w12_evo_list_active_members": [
    "GET",
    "/api/v2/members/active-members"
  ],
  "w12_evo_list_member_memberships": [
    "GET",
    "/api/v3/membermembership"
  ],
  "w12_evo_list_member_services": [
    "GET",
    "/api/v1/members/services"
  ],
  "w12_evo_list_activity_schedule": [
    "GET",
    "/api/v1/activities/schedule"
  ],
  "w12_evo_get_activity_session": [
    "GET",
    "/api/v1/activities/schedule/detail"
  ],
  "w12_evo_list_activities": [
    "GET",
    "/api/v1/activities"
  ],
  "w12_evo_list_appointment_activities": [
    "GET",
    "/api/v1/appointments/activities"
  ],
  "w12_evo_list_member_enrollments": [
    "GET",
    "/api/v2/activities/enroll/member"
  ],
  "w12_evo_list_enrolled_sessions": [
    "GET",
    "/api/v1/activities/enrollment"
  ],
  "w12_evo_book_activity": [
    "POST",
    "/api/v2/activities/booking"
  ],
  "w12_evo_set_booking_status": [
    "POST",
    "/api/v2/activities/booking/change-status"
  ],
  "w12_evo_cancel_booking": [
    "DELETE",
    "/api/v2/activities/booking"
  ],
  "w12_evo_list_entries": [
    "GET",
    "/api/v2/entries"
  ],
  "w12_evo_list_prospects": [
    "GET",
    "/api/v1/prospects"
  ],
  "w12_evo_create_prospect": [
    "POST",
    "/api/v1/prospects"
  ],
  "w12_evo_update_prospect": [
    "PATCH",
    "/api/v1/prospects"
  ],
  "w12_evo_send_member_notification": [
    "POST",
    "/api/v1/notifications"
  ],
  "w12_evo_report_prospects": [
    "GET",
    "/api/v2/management/prospects"
  ],
  "w12_evo_report_active_clients": [
    "GET",
    "/api/v2/management/activeclients"
  ],
  "w12_evo_report_not_renewed": [
    "GET",
    "/api/v2/management/not-renewed"
  ],
  "w12_evo_list_sales": [
    "GET",
    "/api/v2/sales"
  ],
  "w12_evo_get_sale": [
    "GET",
    "/api/v2/sales/{id_sale}"
  ],
  "w12_evo_list_receivables": [
    "GET",
    "/api/v1/receivables"
  ],
  "w12_evo_list_memberships": [
    "GET",
    "/api/v3/membership"
  ],
  "w12_evo_list_services": [
    "GET",
    "/api/v1/service"
  ],
  "w12_evo_list_employees": [
    "GET",
    "/api/v2/employees"
  ],
  "w12_evo_list_cost_centers": [
    "GET",
    "/api/v1/costcenter"
  ],
  "w12_evo_list_revenue_centers": [
    "GET",
    "/api/v1/revenuecenter"
  ]
};
const SWITCHED_OFF = [
  "w12_evo_cancel_booking"
];
const REQUIRED: Record<string, string[]> = {
  "w12_evo_get_branch_configuration": [],
  "w12_evo_get_api_usage": [],
  "w12_evo_get_member": [
    "id_member"
  ],
  "w12_evo_list_members": [],
  "w12_evo_find_member": [],
  "w12_evo_list_active_members": [],
  "w12_evo_list_member_memberships": [],
  "w12_evo_list_member_services": [
    "id_member"
  ],
  "w12_evo_list_activity_schedule": [],
  "w12_evo_get_activity_session": [],
  "w12_evo_list_activities": [],
  "w12_evo_list_appointment_activities": [],
  "w12_evo_list_member_enrollments": [
    "id_member"
  ],
  "w12_evo_list_enrolled_sessions": [],
  "w12_evo_book_activity": [
    "activity_date",
    "id_configuration"
  ],
  "w12_evo_set_booking_status": [
    "status"
  ],
  "w12_evo_cancel_booking": [],
  "w12_evo_list_entries": [],
  "w12_evo_list_prospects": [],
  "w12_evo_create_prospect": [
    "name"
  ],
  "w12_evo_update_prospect": [
    "id_prospect"
  ],
  "w12_evo_send_member_notification": [
    "id_member",
    "message"
  ],
  "w12_evo_report_prospects": [],
  "w12_evo_report_active_clients": [],
  "w12_evo_report_not_renewed": ["end_date", "start_date"],
  "w12_evo_list_sales": [],
  "w12_evo_get_sale": [
    "id_sale"
  ],
  "w12_evo_list_receivables": [],
  "w12_evo_list_memberships": [],
  "w12_evo_list_services": [],
  "w12_evo_list_employees": [],
  "w12_evo_list_cost_centers": [],
  "w12_evo_list_revenue_centers": []
};
const PROBE = {"tool":"w12_evo_get_branch_configuration","params":{}};

describe('w12-evo adapter: static contract', () => {
  it('signs every call with Basic auth: gym DNS as user, Secret Key as password', () => {
    expect(a.slug).toBe('w12-evo');
    expect(a.region).toBe('br');
    expect(a.category).toBe('scheduling');
    expect(a.connector.baseUrl).toBe('https://evo-integracao-api.w12app.com.br');
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig).toEqual({ username: '{{W12_EVO_DNS}}', password: '{{W12_EVO_SECRET_KEY}}' });
    expect(a.requiredEnvVars).toEqual(['W12_EVO_DNS', 'W12_EVO_SECRET_KEY']);
    expect(a.envVarMeta.W12_EVO_SECRET_KEY.secret).toBe(true);
    expect(a.envVarMeta.W12_EVO_DNS.secret).toBeUndefined();
  });

  it('covers the most used member and schedule routes with their EVO query names', () => {
    expect(tool('w12_evo_get_member').endpointMapping).toMatchObject({ method: 'GET', path: '/api/v2/members/{id_member}', queryParams: { showMemberships: '$show_memberships', showsResponsibles: '$show_responsibles' } });
    expect(tool('w12_evo_list_activity_schedule').endpointMapping.queryParams).toMatchObject({ date: '$date', showFullWeek: '$show_full_week', idMember: '$id_member', onlyAvailables: '$only_available' });
    expect(tool('w12_evo_get_activity_session').endpointMapping.queryParams).toEqual({ idActivitySession: '$id_activity_session', idConfiguration: '$id_configuration', activityDate: '$activity_date' });
    expect(tool('w12_evo_list_member_memberships').endpointMapping.path).toBe('/api/v3/membermembership');
    expect(tool('w12_evo_set_booking_status').parameters.properties?.status).toMatchObject({ enum: [0, 1, 2] });
  });

  it('keeps prospect and notification bodies in EVO field names', () => {
    expect(tool('w12_evo_create_prospect').endpointMapping.bodyMapping).toMatchObject({ name: '$name', lastName: '$last_name', cellphone: '$cellphone', marketingType: '$marketing_type' });
    expect(tool('w12_evo_update_prospect').endpointMapping.bodyMapping).toMatchObject({ idProspect: '$id_prospect', currentStep: '$current_step' });
    expect(tool('w12_evo_send_member_notification').endpointMapping.bodyMapping).toEqual({ idMember: '$id_member', notificationMessage: '$message' });
  });

  it('never moves money: sales and receivables are read-only', () => {
    for (const t of a.tools) {
      const { method, path } = t.endpointMapping;
      if (method === 'GET') continue;
      expect(path).not.toMatch(/sales|receivable|payment|charge|refund|voucher|card/i);
    }
    expect(a.tools.map((t) => t.name)).not.toContain('w12_evo_create_sale');
  });

  it('pins the method and path of every tool', () => {
    const actual: Record<string, [string, string]> = {};
    for (const t of a.tools) actual[t.name] = [t.endpointMapping.method, t.endpointMapping.path];
    expect(actual).toEqual(ROUTES);
  });

  it('installs exactly the risky tools switched off', () => {
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([...SWITCHED_OFF].sort());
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
    const prefix = `${a.slug.replace(/-/g, '_')}_`;
    for (const t of a.tools) {
      expect(t.name.startsWith(prefix)).toBe(true);
      expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
      expect(outsideBackticks(t.description)).not.toMatch(/[{}<]/);
      for (const [p, d] of Object.entries(t.parameters.properties ?? {})) {
        expect(`${t.name}.${p}:${Boolean(d.description)}`).toBe(`${t.name}.${p}:true`);
        expect(outsideBackticks(d.description ?? '')).not.toMatch(/[{}<]/);
      }
    }
    expect(outsideBackticks(a.instructions)).not.toMatch(/[{}<]/);
    expect(outsideBackticks(a.description)).not.toMatch(/[{}<]/);
    expect(JSON.stringify(a)).not.toMatch(/\u2014/);
  });

  it('describes every variable and probes with a cheap read', () => {
    for (const v of [...a.requiredEnvVars, ...(a.optionalEnvVars ?? [])]) {
      expect(a.envVarMeta[v]).toMatchObject({ label: expect.any(String), kind: expect.any(String), help: expect.any(String) });
    }
    expect(a.probe).toEqual(PROBE);
    expect(tool(a.probe.tool).annotations?.readOnlyHint).toBe(true);
    for (const status of ['401', '403', '404', 'rate_limited']) expect(a.verifyHints[status]).toBeDefined();
  });
});

const live = process.env.RUN_W12_EVO_LIVE === '1' ? describe : describe.skip;
live('w12-evo adapter: live reads', () => {
  it('reads the branch configuration and one member page', async () => {
    const auth = Buffer.from(`${process.env.W12_EVO_DNS}:${process.env.W12_EVO_SECRET_KEY}`).toString('base64');
    const headers = { Authorization: `Basic ${auth}`, Accept: 'application/json' };
    for (const p of ['/api/v1/configuration', '/api/v2/members?take=1&skip=0']) {
      const res = await fetch(`https://evo-integracao-api.w12app.com.br${p}`, { headers });
      expect(res.status).toBe(200);
      expect(await res.json()).toBeDefined();
    }
  });
});
