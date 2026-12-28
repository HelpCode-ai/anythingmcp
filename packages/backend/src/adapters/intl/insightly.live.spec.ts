import * as adapter from './insightly.json';
const a = adapter as unknown as { connector: { baseUrl: string; authType: string; authConfig: Record<string,string> } };
describe('insightly adapter — static spec conformance', () => {
  it('pod-templated base URL', () => {
    expect(a.connector.baseUrl).toBe('https://api.{{INSIGHTLY_POD}}.insightly.com/v3.1');
  });
  it('Basic auth with key as user', () => {
    expect(a.connector.authConfig.username).toBe('{{INSIGHTLY_API_KEY}}');
    expect(a.connector.authConfig.password).toBe('');
  });
});

describe('insightly adapter: search', () => {
  const t = adapter as unknown as {
    instructions: string;
    tools: Array<{ name: string; endpointMapping: { method: string; path: string; queryParams?: Record<string, string> } }>;
  };
  it.each([
    ['insightly_search_leads', '/Leads/Search'],
    ['insightly_search_contacts', '/Contacts/Search'],
    ['insightly_search_opportunities', '/Opportunities/Search'],
    ['insightly_search_organisations', '/Organisations/Search'],
  ])('%s reads %s with field_name and field_value', (name, path) => {
    const tool = t.tools.find((x) => x.name === name)!;
    expect(tool.endpointMapping).toMatchObject({
      method: 'GET',
      path,
      queryParams: { field_name: '$field_name', field_value: '$field_value', skip: '$skip', top: '$top' },
    });
    expect(t.instructions).toContain(name);
  });
});
