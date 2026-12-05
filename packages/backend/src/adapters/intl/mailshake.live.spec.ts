import * as adapter from './mailshake.json';
const a = adapter as unknown as { connector: { baseUrl: string; authType: string; authConfig: Record<string,string> } };
describe('mailshake adapter — static spec conformance', () => {
  it('api.mailshake.com/2017-04-01', () => expect(a.connector.baseUrl).toBe('https://api.mailshake.com/2017-04-01'));
  it('Basic auth with key as user', () => {
    expect(a.connector.authConfig.username).toBe('{{MAILSHAKE_API_KEY}}');
    expect(a.connector.authConfig.password).toBe('');
  });
  it('sends recipients as `addresses`, the field /recipients/add reads', () => {
    const t = (adapter as unknown as { tools: Array<{ name: string; parameters: { required: string[] }; endpointMapping: { bodyMapping: Record<string, string> } }> })
      .tools.find((x) => x.name === 'mailshake_add_recipients_to_campaign');
    expect(t?.endpointMapping.bodyMapping.addresses).toBe('$addresses');
    expect(t?.endpointMapping.bodyMapping).not.toHaveProperty('recipients');
    expect(t?.parameters.required).toEqual(['campaignID', 'addresses']);
  });
});
