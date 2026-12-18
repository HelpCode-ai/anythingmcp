import * as adapter from './activecampaign.json';

const a = adapter as unknown as {
  connector: { baseUrl: string; authType: string; authConfig: Record<string, string> };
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

describe('activecampaign adapter — static spec conformance', () => {
  it('uses account-templated base URL', () => {
    expect(a.connector.baseUrl).toBe('{{ACTIVECAMPAIGN_API_URL}}/api/3');
  });
  it('uses Api-Token header (not Bearer)', () => {
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig.headerName).toBe('Api-Token');
    expect(a.connector.authConfig.apiKey).toBe('{{ACTIVECAMPAIGN_API_KEY}}');
  });
  it('sync-contact uses POST /contact/sync (singular path) — ActiveCampaign-specific upsert', () => {
    const t = a.tools.find((x) => x.name === 'activecampaign_sync_contact')!;
    expect(t.endpointMapping.method).toBe('POST');
    expect(t.endpointMapping.path).toBe('/contact/sync');
  });

  it('segment tools use the Segments v2 and Saved Segment summary paths', () => {
    const routes: Record<string, string> = {
      activecampaign_list_saved_segments: 'GET /audiences',
      activecampaign_get_saved_segment_summary: 'GET /audiences/{segmentId}',
      activecampaign_get_segment: 'GET /segmentsV2/{segmentId}',
      activecampaign_translate_segment: 'GET /segmentsV2/{segmentId}/translate',
      activecampaign_explain_segment_match: 'GET /segmentMatchDetail/{segmentId}/{contactId}',
      activecampaign_create_segment: 'POST /segmentsV2',
      activecampaign_update_segment: 'PUT /segmentsV2/{segmentId}',
      activecampaign_delete_segment: 'DELETE /segmentsV2/{segmentId}',
    };
    for (const [n, route] of Object.entries(routes)) {
      const m = tool(n).endpointMapping;
      expect(`${n} ${m.method} ${m.path}`).toBe(`${n} ${route}`);
    }
    expect(a.tools).toHaveLength(24);
  });

  it('create and update wrap the definition in data[0].attributes', () => {
    const attrs = {
      segment_conditions: '$segment_conditions',
      segment_condition_groups: '$segment_condition_groups',
      segment_condition_group_operator: '$segment_condition_group_operator',
    };
    expect(tool('activecampaign_create_segment').endpointMapping.bodyMapping).toEqual({
      data: [{ attributes: { name: '$name', description: '$description', ...attrs } }],
    });
    // A name cannot be added on update, so the update body has none.
    expect(tool('activecampaign_update_segment').endpointMapping.bodyMapping).toEqual({
      data: [{ attributes: { description: '$description', ...attrs } }],
    });
    expect(tool('activecampaign_create_segment').parameters?.required).toEqual(['segment_conditions']);
    expect(tool('activecampaign_update_segment').parameters?.required).toEqual(['segmentId', 'segment_conditions']);
  });

  it('segment writes stay enabled; delete is installed off', () => {
    expect(tool('activecampaign_create_segment').enabled).not.toBe(false);
    expect(tool('activecampaign_update_segment').enabled).not.toBe(false);
    expect(tool('activecampaign_delete_segment').enabled).toBe(false);
    expect(tool('activecampaign_delete_segment').annotations?.destructiveHint).toBe(true);
  });
});

// Opt-in: RUN_ACTIVECAMPAIGN_LIVE=1 with ACTIVECAMPAIGN_API_URL and ACTIVECAMPAIGN_API_KEY.
// Reads only: lists Saved Segments and, when one exists, reads its definition.
//   RUN_ACTIVECAMPAIGN_LIVE=1 ACTIVECAMPAIGN_API_URL=https://ACCOUNT.api-us1.com ACTIVECAMPAIGN_API_KEY=... \
//     npx jest src/adapters/intl/activecampaign.live.spec.ts
const live = process.env.RUN_ACTIVECAMPAIGN_LIVE === '1';
(live ? describe : describe.skip)('activecampaign: live segment reads', () => {
  const get = async (path: string) => {
    const res = await fetch(`${process.env.ACTIVECAMPAIGN_API_URL}/api/3${path}`, {
      headers: { 'Api-Token': process.env.ACTIVECAMPAIGN_API_KEY ?? '', Accept: 'application/json' },
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null };
  };

  it('lists Saved Segments and reads the first definition', async () => {
    const list = await get('/audiences?page_size=1');
    // 404 is the documented answer when the account has no Saved Segment.
    expect([200, 404]).toContain(list.status);
    const id = list.body?.data?.[0]?.attributes?.segment_id ?? list.body?.data?.[0]?.id;
    if (!id) return;
    const seg = await get(`/segmentsV2/${id}`);
    expect(seg.status).toBe(200);
    expect(Array.isArray(seg.body?.data?.[0]?.attributes?.segment_conditions)).toBe(true);
  });
});
