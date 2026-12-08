import * as adapter from './google-analytics-4.json';
import { applyEnvAllowlist, applyEnvAllowlistResponse } from '../../common/env-allowlist.util';
const a = adapter as unknown as {
  optionalEnvVars: string[];
  envVarMeta: Record<string, { kind?: string; secret?: boolean; pattern?: string }>;
  instructionFacts?: string[];
  instructions: string;
  connector: { baseUrl: string; authType: string; authConfig: { tokenUrl: string } };
  tools: Array<{
    name: string;
    parameters?: { properties?: Record<string, unknown>; required?: string[] };
    endpointMapping: { path: string; envAllowlist?: Record<string, unknown> };
  }>;
};
describe('google-analytics-4 adapter — static spec conformance', () => {
  it('baseUrl points at the Admin host (Data endpoints use absolute URLs)', () =>
    expect(a.connector.baseUrl).toBe('https://analyticsadmin.googleapis.com'));
  it('OAuth2 against the standard Google token endpoint', () => {
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig.tokenUrl).toBe('https://oauth2.googleapis.com/token');
  });
  it('reporting tools target analyticsdata.googleapis.com via absolute URL', () => {
    // The engine routes absolute URLs out of the connector's baseUrl, so a
    // single adapter can hit both googleanalytics hosts. Regression-guard
    // the Data API hostname so a refactor doesn't silently drop reports
    // onto the Admin host (where they 404).
    const reportTools = a.tools.filter((t) => /_run_.*report$/.test(t.name));
    expect(reportTools.length).toBeGreaterThanOrEqual(3);
    for (const t of reportTools) {
      try {
        const u = new URL(t.endpointMapping.path);
        expect(u.hostname).toBe('analyticsdata.googleapis.com');
      } catch {
        throw new Error(`${t.name} path is not an absolute URL: ${t.endpointMapping.path}`);
      }
    }
  });
  it('admin metadata tools target analyticsadmin.googleapis.com', () => {
    const adminTools = a.tools.filter(
      (t) => /get_(account|property)|list_(google_ads|custom_)/.test(t.name),
    );
    expect(adminTools.length).toBeGreaterThanOrEqual(3);
    for (const t of adminTools) {
      const u = new URL(t.endpointMapping.path);
      expect(u.hostname).toBe('analyticsadmin.googleapis.com');
    }
  });
  it('exposes the 7 tools mirroring the upstream MCP server', () => {
    const names = a.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'ga4_get_account_summaries',
      'ga4_get_property_details',
      'ga4_list_custom_dimensions',
      'ga4_list_custom_metrics',
      'ga4_list_google_ads_links',
      'ga4_run_funnel_report',
      'ga4_run_realtime_report',
      'ga4_run_report',
    ]);
  });
});

// #1963: GA4_PROPERTY_IDS limits the connector to some properties, checked in
// the engine before a request is sent (common/env-allowlist.util.ts).
describe('google-analytics-4 adapter: property allowlist (GA4_PROPERTY_IDS)', () => {
  const withProperty = a.tools.filter((t) => t.endpointMapping.path.includes('{property_id}'));
  const rule = { variable: 'GA4_PROPERTY_IDS', normalize: 'digits' };

  it('declares GA4_PROPERTY_IDS as an optional, non-secret setting', () => {
    expect(a.optionalEnvVars).toContain('GA4_PROPERTY_IDS');
    expect(a.envVarMeta.GA4_PROPERTY_IDS.kind).toBe('setting');
    expect(a.envVarMeta.GA4_PROPERTY_IDS.secret).toBeUndefined();
    const pattern = new RegExp(a.envVarMeta.GA4_PROPERTY_IDS.pattern!);
    for (const ok of ['385356434', '385356434,412345678', ' 385356434 , 412345678 ']) expect(pattern.test(ok)).toBe(true);
    for (const bad of ['G-ABCDEF1234', '385356434;412345678', 'properties/385356434']) expect(pattern.test(bad)).toBe(false);
  });

  it('limits every tool that takes property_id, which is no longer required', () => {
    expect(withProperty).toHaveLength(7);
    for (const t of withProperty) {
      expect(`${t.name}:${JSON.stringify(t.endpointMapping.envAllowlist)}`).toBe(`${t.name}:${JSON.stringify({ property_id: rule })}`);
      expect(`${t.name}:${(t.parameters?.required ?? []).includes('property_id')}`).toBe(`${t.name}:false`);
    }
  });

  it('tells the model about the limit in the instructions and as a fact', () => {
    expect(a.instructions).toMatch(/GA4_PROPERTY_IDS/);
    expect(a.instructionFacts?.some((f) => f.includes('{{GA4_PROPERTY_IDS}}'))).toBe(true);
  });

  it('fills, normalises and refuses property ids as the engine would', () => {
    const mapping = withProperty[0].endpointMapping;
    expect(applyEnvAllowlist(mapping, {}, { GA4_PROPERTY_IDS: '385356434' })).toEqual({ property_id: '385356434' });
    expect(applyEnvAllowlist(mapping, { property_id: 'properties/412345678' }, { GA4_PROPERTY_IDS: '385356434,412345678' }))
      .toEqual({ property_id: '412345678' });
    expect(() => applyEnvAllowlist(mapping, { property_id: '111111111' }, { GA4_PROPERTY_IDS: '385356434' })).toThrow(/Allowed: 385356434/);
    expect(applyEnvAllowlist(mapping, { property_id: '111111111' }, {})).toEqual({ property_id: '111111111' });
  });

  it('lists only the allowed properties, and only the accounts that hold one', () => {
    const summaries = a.tools.find((t) => t.name === 'ga4_get_account_summaries')!;
    const body = {
      accountSummaries: [
        {
          account: 'accounts/1',
          displayName: 'Client A',
          propertySummaries: [
            { property: 'properties/385356434', displayName: 'A web' },
            { property: 'properties/111111111', displayName: 'A old' },
          ],
        },
        { account: 'accounts/2', displayName: 'Client B', propertySummaries: [{ property: 'properties/222222222' }] },
      ],
      nextPageToken: 'next',
    };
    expect(applyEnvAllowlistResponse(summaries.endpointMapping, body, { GA4_PROPERTY_IDS: '385356434' })).toEqual({
      accountSummaries: [
        {
          account: 'accounts/1',
          displayName: 'Client A',
          propertySummaries: [{ property: 'properties/385356434', displayName: 'A web' }],
        },
      ],
      nextPageToken: 'next',
    });
    expect(applyEnvAllowlistResponse(summaries.endpointMapping, body, {})).toBe(body);
  });
});
