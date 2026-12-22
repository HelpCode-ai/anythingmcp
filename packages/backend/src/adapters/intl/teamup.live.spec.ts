import * as adapter from './teamup.json';
import { applyResponseTransform } from '../../connectors/response-transform.util';

/**
 * Teamup Calendar API (reference https://apidocs.teamup.com): base https://api.teamup.com,
 * Teamup-Token header with the API key, secret calendar key as first path segment.
 * Live part (reads only: access check, sub-calendars, configuration, events of today):
 *   TEAMUP_API_KEY=... TEAMUP_CALENDAR_KEY=... RUN_TEAMUP_LIVE=1 npx jest src/adapters/intl/teamup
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

describe('teamup adapter: static spec conformance', () => {
  const K = '/{{TEAMUP_CALENDAR_KEY}}';

  it('sends the API key as Teamup-Token and keeps the calendar key secret and out of the base URL', () => {
    expect(a.region).toBe('intl');
    expect(a.category).toBe('scheduling');
    expect(a.requiredEnvVars).toEqual(['TEAMUP_API_KEY', 'TEAMUP_CALENDAR_KEY']);
    expect(a.connector.baseUrl).toBe('https://api.teamup.com');
    expect(a.connector.healthcheckPath).toBe('/check-access');
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'Teamup-Token', apiKey: '{{TEAMUP_API_KEY}}' });
    expect(a.envVarMeta.TEAMUP_API_KEY.secret).toBe(true);
    expect(a.envVarMeta.TEAMUP_CALENDAR_KEY).toMatchObject({ secret: true, kind: 'credential' });
    const pattern = new RegExp(a.envVarMeta.TEAMUP_CALENDAR_KEY.pattern as string);
    expect('ks0123456789abcdef').toMatch(pattern);
    expect('https://teamup.com/ks0123456789abcdef').not.toMatch(pattern);
  });

  it('maps the documented endpoints', () => {
    expect(route('teamup_get_configuration')).toBe(`GET ${K}/configuration`);
    expect(route('teamup_list_subcalendars')).toBe(`GET ${K}/subcalendars`);
    expect(route('teamup_get_subcalendar')).toBe(`GET ${K}/subcalendars/{subcalendar_id}`);
    expect(route('teamup_create_subcalendar')).toBe(`POST ${K}/subcalendars`);
    expect(route('teamup_update_subcalendar')).toBe(`PATCH ${K}/subcalendars/{subcalendar_id}`);
    expect(route('teamup_delete_subcalendar')).toBe(`DELETE ${K}/subcalendars/{subcalendar_id}`);
    expect(route('teamup_list_events')).toBe(`GET ${K}/events`);
    expect(route('teamup_search_events')).toBe(`GET ${K}/events`);
    expect(route('teamup_list_changed_events')).toBe(`GET ${K}/events`);
    expect(route('teamup_get_event')).toBe(`GET ${K}/events/{event_id}`);
    expect(route('teamup_create_event')).toBe(`POST ${K}/events`);
    expect(route('teamup_update_event')).toBe(`PUT ${K}/events/{event_id}`);
    expect(route('teamup_undo_event_change')).toBe(`PUT ${K}/events/undo/{undo_id}`);
    expect(route('teamup_delete_event')).toBe(`DELETE ${K}/events/{event_id}`);
    expect(route('teamup_get_event_page_url')).toBe(`POST ${K}/events/{event_id}/pointer`);
    expect(route('teamup_list_signups')).toBe(`GET ${K}/events/{event_id}/signups`);
    expect(route('teamup_add_signup')).toBe(`POST ${K}/events/{event_id}/signups`);
    expect(route('teamup_update_signup')).toBe(`PUT ${K}/events/{event_id}/signups/{signup_id}`);
    expect(route('teamup_delete_signup')).toBe(`DELETE ${K}/events/{event_id}/signups/{signup_id}`);
    expect(route('teamup_add_comment')).toBe(`POST ${K}/events/{event_id}/comments`);
    expect(route('teamup_update_comment')).toBe(`PUT ${K}/events/{event_id}/comments/{comment_id}`);
    expect(route('teamup_delete_comment')).toBe(`DELETE ${K}/events/{event_id}/comments/{comment_id}`);
    expect(route('teamup_list_access_keys')).toBe(`GET ${K}/keys`);
  });

  it('lists, searches and syncs events with the documented query parameters', () => {
    const range = { startDate: '$start_date', endDate: '$end_date', 'subcalendarId[]': '$subcalendar_ids', tz: '$tz' };
    expect(tool('teamup_list_events').endpointMapping.queryParams).toMatchObject(range);
    expect(tool('teamup_search_events').endpointMapping.queryParams).toMatchObject({ query: '$query', ...range });
    expect(tool('teamup_search_events').parameters?.required).toEqual(['query', 'start_date', 'end_date']);
    expect(tool('teamup_list_changed_events').endpointMapping.queryParams).toEqual({ modifiedSince: '$modified_since' });
  });

  it('sends the whole event with id and version on update, without schema defaults that could switch something off', () => {
    const t = tool('teamup_update_event');
    expect(t.endpointMapping.bodyMapping).toMatchObject({ id: '$event_id', version: '$version', subcalendar_ids: '$subcalendar_ids', notes: '$notes', redit: '$redit' });
    // An empty list could drop the files attached to the event.
    expect(t.endpointMapping.bodyMapping).not.toHaveProperty('attachments');
    expect(t.parameters?.required).toEqual(['event_id', 'version', 'subcalendar_ids', 'start_dt', 'end_dt', 'all_day', 'signup_enabled', 'comments_enabled']);
    for (const p of ['all_day', 'signup_enabled', 'comments_enabled']) {
      expect(t.parameters?.properties?.[p].default).toBeUndefined();
      expect(tool('teamup_create_event').parameters?.properties?.[p].default).toBe(false);
    }
    expect(tool('teamup_create_event').endpointMapping.bodyMapping).toMatchObject({ attachments: [] });
  });

  it('never returns link keys to the model', () => {
    const config = applyResponseTransform({ configuration: { link: { name: 'AI', key: 'ks0' }, subcalendars: [] } }, tool('teamup_get_configuration').responseMapping as never).value;
    expect(config).toEqual({ configuration: { link: { name: 'AI' }, subcalendars: [] } });
    const keys = applyResponseTransform({ keys: [{ id: 1, key: 'ks0', role: 'read_only' }] }, tool('teamup_list_access_keys').responseMapping as never).value;
    expect(keys).toEqual({ keys: [{ id: 1, role: 'read_only' }] });
  });

  it('every tool is prefixed, every declared parameter reaches the request and path parameters are required or have a default', () => {
    for (const t of a.tools) {
      expect(t.name.startsWith('teamup_')).toBe(true);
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
      'teamup_delete_comment',
      'teamup_delete_event',
      'teamup_delete_signup',
      'teamup_delete_subcalendar',
      'teamup_list_access_keys',
    ]);
  });

  it('probes with a read tool and documents every tool in the instructions', () => {
    expect(tool(a.probe.tool).endpointMapping.method).toBe('GET');
    for (const t of a.tools) expect(`${t.name}:${a.instructions.includes(t.name)}`).toBe(`${t.name}:true`);
    expect(JSON.stringify(a)).not.toMatch(/\u2014/);
  });
});

const live = process.env.RUN_TEAMUP_LIVE === '1' && process.env.TEAMUP_API_KEY && process.env.TEAMUP_CALENDAR_KEY ? describe : describe.skip;
live('teamup adapter: live (read-only)', () => {
  const get = async (path: string) => {
    const res = await fetch(`${a.connector.baseUrl}${path}`, { headers: { 'Teamup-Token': process.env.TEAMUP_API_KEY as string, Accept: 'application/json' } });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  it('reads the access check, sub-calendars, configuration and events of today', async () => {
    const k = `/${process.env.TEAMUP_CALENDAR_KEY}`;
    await get('/check-access');
    expect(Array.isArray((await get(`${k}/subcalendars?limit=1`)).subcalendars)).toBe(true);
    expect((await get(`${k}/configuration`)).configuration).toBeDefined();
    expect(Array.isArray((await get(`${k}/events`)).events)).toBe(true);
  }, 60_000);
});
