import * as adapter from './systeme-io.json';

/**
 * systeme.io public API (reference https://developer.systeme.io/reference/api):
 * base https://api.systeme.io/api, X-API-Key header, cursor paging with limit (10 to 100)
 * and startingAfter, answers wrapped as { items, hasMore }, PATCH as application/merge-patch+json.
 * Live part (reads only: tags, contact fields, contacts, courses):
 *   SYSTEME_IO_API_KEY=... RUN_SYSTEME_IO_LIVE=1 npx jest src/adapters/intl/systeme-io
 */

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters?: { properties?: Record<string, { enum?: unknown[]; default?: unknown }>; required?: string[] };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: unknown;
    headers?: Record<string, unknown>;
    envDefaults?: Record<string, string>;
  };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  responseMapping?: unknown;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  requiredEnvVars: string[];
  envVarMeta: Record<string, { pattern?: string; secret?: boolean; kind?: string }>;
  probe: { tool: string; params?: Record<string, unknown> };
  instructions: string;
  connector: { baseUrl: string; authType: string; authConfig?: Record<string, unknown>; healthcheckPath?: string };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};
const pathParams = (t: Tool) => [...t.endpointMapping.path.replace(/\{\{\w+\}\}/g, '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
// Every argument a tool reads: {path} segments and "$arg" values.
const used = (t: Tool) => {
  const m = t.endpointMapping;
  const out = new Set<string>(pathParams(t));
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.startsWith('$')) out.add(v.slice(1));
    } else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  walk(m.headers ?? {});
  return out;
};
const route = (name: string) => `${tool(name).endpointMapping.method} ${tool(name).endpointMapping.path}`;

describe('systeme-io adapter: static spec conformance', () => {
  it('authenticates with the X-API-Key header', () => {
    expect(a.region).toBe('intl');
    expect(a.category).toBe('marketing-automation');
    expect(a.requiredEnvVars).toEqual(['SYSTEME_IO_API_KEY']);
    expect(a.connector.baseUrl).toBe('https://api.systeme.io/api');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'X-API-Key', apiKey: '{{SYSTEME_IO_API_KEY}}' });
    expect(a.envVarMeta.SYSTEME_IO_API_KEY.secret).toBe(true);
  });

  it('maps the documented endpoints', () => {
    expect(route('systeme_io_list_contacts')).toBe('GET /contacts');
    expect(route('systeme_io_get_contact')).toBe('GET /contacts/{contact_id}');
    expect(route('systeme_io_create_contact')).toBe('POST /contacts');
    expect(route('systeme_io_update_contact')).toBe('PATCH /contacts/{contact_id}');
    expect(route('systeme_io_delete_contact')).toBe('DELETE /contacts/{contact_id}');
    expect(route('systeme_io_add_contact_tag')).toBe('POST /contacts/{contact_id}/tags');
    expect(route('systeme_io_remove_contact_tag')).toBe('DELETE /contacts/{contact_id}/tags/{tag_id}');
    expect(route('systeme_io_list_contact_fields')).toBe('GET /contact_fields');
    expect(route('systeme_io_create_contact_field')).toBe('POST /contact_fields');
    expect(route('systeme_io_delete_contact_field')).toBe('DELETE /contact_fields/{slug}');
    expect(route('systeme_io_list_tags')).toBe('GET /tags');
    expect(route('systeme_io_create_tag')).toBe('POST /tags');
    expect(route('systeme_io_rename_tag')).toBe('PUT /tags/{tag_id}');
    expect(route('systeme_io_delete_tag')).toBe('DELETE /tags/{tag_id}');
    expect(route('systeme_io_list_courses')).toBe('GET /school/courses');
    expect(route('systeme_io_list_enrollments')).toBe('GET /school/enrollments');
    expect(route('systeme_io_enroll_contact')).toBe('POST /school/courses/{course_id}/enrollments');
    expect(route('systeme_io_delete_enrollment')).toBe('DELETE /school/enrollments/{enrollment_id}');
    expect(route('systeme_io_list_communities')).toBe('GET /community/communities');
    expect(route('systeme_io_list_community_members')).toBe('GET /community/memberships');
    expect(route('systeme_io_add_community_member')).toBe('POST /community/communities/{community_id}/memberships');
    expect(route('systeme_io_remove_community_member')).toBe('DELETE /community/memberships/{membership_id}');
    expect(route('systeme_io_list_subscriptions')).toBe('GET /payment/subscriptions');
    expect(route('systeme_io_cancel_subscription')).toBe('POST /payment/subscriptions/{subscription_id}/cancel');
    expect(route('systeme_io_list_price_plans')).toBe('GET /payment/price-plans');
    expect(route('systeme_io_list_physical_products')).toBe('GET /payment/physical-products');
    expect(route('systeme_io_list_coupons')).toBe('GET /payment/coupons');
    expect(route('systeme_io_list_newsletters')).toBe('GET /mailing/newsletters');
    expect(route('systeme_io_get_newsletter')).toBe('GET /mailing/newsletters/{newsletter_id}');
    expect(route('systeme_io_create_newsletter_draft')).toBe('POST /mailing/newsletters');
    expect(route('systeme_io_send_newsletter')).toBe('POST /mailing/newsletters/{newsletter_id}/send');
    expect(route('systeme_io_get_newsletter_statistics')).toBe('GET /mailing/newsletters/{newsletter_id}/statistics');
    expect(route('systeme_io_list_funnels')).toBe('GET /funnels');
    expect(route('systeme_io_list_funnel_steps')).toBe('GET /funnels/{funnel_id}/steps');
    expect(route('systeme_io_list_bookings')).toBe('GET /booking-calendar/bookings');
  });

  it('pages every paged list with limit, startingAfter and order', () => {
    const paged = a.tools.filter((t) => t.parameters?.properties?.starting_after);
    expect(paged).toHaveLength(14);
    for (const t of paged) {
      expect(t.endpointMapping.queryParams).toMatchObject({ limit: '$limit', startingAfter: '$starting_after', order: '$order' });
      expect(t.parameters?.properties?.limit).toMatchObject({ minimum: 10, maximum: 100 });
    }
    expect(a.probe.params?.limit).toBe(10);
  });

  it('sends contact updates as merge patch and never the email address', () => {
    const m = tool('systeme_io_update_contact').endpointMapping;
    expect(m.headers).toEqual({ 'Content-Type': 'application/merge-patch+json' });
    expect(m.bodyMapping).toEqual({ locale: '$locale', fields: '$fields' });
    expect(tool('systeme_io_enroll_contact').endpointMapping.bodyMapping).toEqual({ contactId: '$contact_id', accessType: '$access_type', modules: '$module_ids' });
    expect(tool('systeme_io_cancel_subscription').parameters?.properties?.when.enum).toEqual(['WhenBillingPeriodEnds', 'Now']);
    expect(tool('systeme_io_list_subscriptions').parameters?.required).toEqual(['contact_id']);
  });

  it('every tool is prefixed, every declared parameter reaches the request and path parameters are required or have a default', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith('systeme_io_')).toBe(true);
      const u = used(t);
      const props = Object.keys(t.parameters?.properties ?? {});
      for (const p of props) expect(`${t.name}:${p}:${u.has(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of u) expect(`${t.name}:${p}:${props.includes(p)}`).toBe(`${t.name}:${p}:true`);
      for (const p of t.parameters?.required ?? []) expect(props).toContain(p);
      for (const p of pathParams(t)) {
        const covered = (t.parameters?.required ?? []).includes(p) || Boolean(t.endpointMapping.envDefaults?.[p]);
        expect(`${t.name}:${p}:${covered}`).toBe(`${t.name}:${p}:true`);
      }
    }
  });

  it('marks writes as writes and installs exactly the risky tools switched off', () => {
    for (const t of a.tools) {
      if (t.endpointMapping.method === 'GET') expect(`${t.name}:${t.annotations?.readOnlyHint === false}`).toBe(`${t.name}:false`);
      else expect(`${t.name}:${t.annotations?.readOnlyHint}`).toBe(`${t.name}:false`);
    }
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([
      'systeme_io_cancel_subscription',
      'systeme_io_delete_contact',
      'systeme_io_delete_contact_field',
      'systeme_io_delete_enrollment',
      'systeme_io_delete_tag',
      'systeme_io_remove_community_member',
      'systeme_io_send_newsletter',
    ]);
  });

  it('probes with a read tool and documents every tool in the instructions', () => {
    expect(tool(a.probe.tool).endpointMapping.method).toBe('GET');
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(a)).not.toMatch(/\u2014/);
  });
});

const live = process.env.RUN_SYSTEME_IO_LIVE === '1' && process.env.SYSTEME_IO_API_KEY ? describe : describe.skip;
live('systeme-io adapter: live (read-only)', () => {
  const list = async (path: string) => {
    const res = await fetch(`${a.connector.baseUrl}${path}`, { headers: { 'X-API-Key': process.env.SYSTEME_IO_API_KEY as string, Accept: 'application/json' } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { items: unknown }).items;
  };
  it('reads tags, contact fields, contacts and courses', async () => {
    expect(Array.isArray(await list('/tags?limit=10'))).toBe(true);
    expect(Array.isArray(await list('/contact_fields'))).toBe(true);
    expect(Array.isArray(await list('/contacts?limit=10'))).toBe(true);
    expect(Array.isArray(await list('/school/courses?limit=10'))).toBe(true);
  }, 60_000);
});
