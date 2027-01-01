import { getAdapter, listAdapters } from '../adapters/catalog';
import { parseImportFile, serializeExport } from './connector-export.util';
import { CREDENTIAL_MASK, toCredentialFreeEntry, toCredentialFreeEnvelope } from './credential-free-export.util';

const connector = (over: Record<string, unknown> = {}) => ({
  name: 'Shop',
  type: 'REST',
  baseUrl: 'https://api.example.com/v1',
  isActive: true,
  authType: 'BEARER_TOKEN',
  authConfig: null,
  specUrl: null,
  headers: null,
  config: null,
  envVars: null,
  tools: [],
  ...over,
});
const tool = (endpointMapping: unknown, over: Record<string, unknown> = {}) => ({
  name: 'shop_get',
  description: 'Read an order',
  isEnabled: true,
  parameters: { type: 'object', properties: { id: { type: 'string' } } },
  endpointMapping,
  responseMapping: null,
  outputSchema: null,
  ...over,
});

describe('the export of a workspace without a running plan', () => {
  it('empties every environment variable, whatever it is called', () => {
    const entry = toCredentialFreeEntry(
      connector({ envVars: { API_TOKEN: 'tok-plain', SHOP: 'my-shop', LOGIN: 'plain-word', UNSET: '' } }),
    );
    expect(entry.envVars).toEqual({ API_TOKEN: '', SHOP: '', LOGIN: '', UNSET: '' });
    expect(entry.maskedEnvVars).toEqual(['API_TOKEN', 'SHOP', 'LOGIN']);
  });

  it('keeps references and content headers, and empties every other fixed header', () => {
    const entry = toCredentialFreeEntry(
      connector({
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer {{API_TOKEN}}',
          'X-Shop': 'plain-word',
          'X-Mixed': 'typed-in-{{SUFFIX}}',
        },
      }),
    );
    expect(entry.headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer {{API_TOKEN}}',
      'X-Shop': '',
      'X-Mixed': '',
    });
    expect(entry.maskedHeaders).toEqual(['X-Shop', 'X-Mixed']);
  });

  it('never carries the sign-in settings, and hides their values where they were typed in again', () => {
    const entry = toCredentialFreeEntry(
      connector({
        authConfig: { token: 'plain-looking-value', tokenUrl: 'https://login.example.com/token' },
        config: { note: 'uses plain-looking-value' },
        tools: [tool({ method: 'GET', path: '/orders/plain-looking-value' }, { description: 'Uses plain-looking-value' })],
      }),
    );
    expect(entry).not.toHaveProperty('authConfig');
    expect(JSON.stringify(entry)).not.toContain('plain-looking-value');
    expect(entry.tools[0].endpointMapping.path).toBe(`/orders/${CREDENTIAL_MASK}`);
  });

  it('hides the password of a database address', () => {
    const entry = toCredentialFreeEntry(
      connector({ type: 'DATABASE', baseUrl: 'postgresql://reader:hunter2x@db.example.com:5432/shop' }),
    );
    expect(entry.baseUrl).toContain('db.example.com');
    expect(entry.baseUrl).not.toContain('hunter2x');
  });

  it('hides a fixed value under a credential name in what a tool sends', () => {
    const mapping = {
      method: 'POST',
      path: '/orders',
      headers: { 'X-Api-Key': 'abc', Accept: 'application/json' },
      queryParams: { api_key: 'abc', token: '$token', page: '$page' },
      bodyMapping: { login: { user: 'me', password: 'abc', pin: 1234 }, secret: '{{SECRET}}' },
      bodyTemplate: '{"password": "abc", "note": "kept"}<Password>abc</Password><Id>7</Id>',
    };
    const { endpointMapping } = toCredentialFreeEntry(connector({ tools: [tool(mapping)] })).tools[0];
    expect(endpointMapping).toEqual({
      method: 'POST',
      path: '/orders',
      headers: { 'X-Api-Key': CREDENTIAL_MASK, Accept: 'application/json' },
      queryParams: { api_key: CREDENTIAL_MASK, token: '$token', page: '$page' },
      bodyMapping: { login: { user: 'me', password: CREDENTIAL_MASK, pin: CREDENTIAL_MASK }, secret: '{{SECRET}}' },
      bodyTemplate: `{"password": "${CREDENTIAL_MASK}", "note": "kept"}<Password>${CREDENTIAL_MASK}</Password><Id>7</Id>`,
    });
  });

  it('hides a credential given as the default of a parameter, and keeps the parameter', () => {
    const parameters = {
      type: 'object',
      properties: { password: { type: 'string', description: 'The password', default: 'abc' }, id: { type: 'string', default: '1' } },
      required: ['password'],
    };
    const entry = toCredentialFreeEntry(connector({ tools: [tool({ method: 'GET', path: '/' }, { parameters })] }));
    expect(entry.tools[0].parameters).toEqual({
      ...parameters,
      properties: { ...parameters.properties, password: { type: 'string', description: 'The password', default: CREDENTIAL_MASK } },
    });
  });

  it('reads back as an import file', () => {
    const file = toCredentialFreeEnvelope([connector({ envVars: { API_TOKEN: 'x' }, tools: [tool({ method: 'GET', path: '/' })] })]);
    expect(file.secretsIncluded).toBe(false);
    for (const format of ['json', 'yaml'] as const) {
      expect(parseImportFile(serializeExport(file, format)).connectors).toEqual(JSON.parse(JSON.stringify(file.connectors)));
    }
  });

  it('leaves the tools of the catalog as they are, but for example addresses in four descriptions', () => {
    const changed: string[] = [];
    for (const { slug } of listAdapters()) {
      const adapter = getAdapter(slug)!;
      const tools = adapter.tools.map((t: any) =>
        tool(t.endpointMapping, { name: t.name, description: t.description, parameters: t.parameters }),
      );
      const entry = toCredentialFreeEntry(connector({ tools }));
      entry.tools.forEach((t: any, i: number) => {
        if (JSON.stringify(t) !== JSON.stringify(tools[i])) changed.push(t.name);
      });
    }
    // A public blockchain address looks like a key; only the description changes.
    expect(changed.sort()).toEqual([
      'blockcypher_get_address',
      'blockcypher_get_address_balance',
      'blockcypher_get_address_full',
      'helius_get_token_accounts',
    ]);
  });
});
