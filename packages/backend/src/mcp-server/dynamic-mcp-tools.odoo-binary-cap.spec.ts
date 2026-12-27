import { Logger } from '@nestjs/common';
import { DynamicMcpTools } from './dynamic-mcp-tools';
import type { RegisteredTool } from './tool-registry';

/**
 * Odoo tools return attachment and image content inline as base64. Over 2 MB
 * such a value reaches neither the client, the cache nor the call log: a note
 * with a link into Odoo takes its place. Other connectors are not touched.
 */
describe('DynamicMcpTools: large Odoo file content is left out of the result', () => {
  function build(tools: RegisteredTool[], rest: jest.Mock) {
    const audit = { logInvocation: jest.fn().mockResolvedValue(undefined) };
    const redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn(), incr: jest.fn(), expire: jest.fn(), ttl: jest.fn() };
    const unexpected = { execute: jest.fn().mockRejectedValue(new Error('unexpected engine')) };
    const byName = (name: string) => tools.find((t) => t.name === name);
    const executor = new DynamicMcpTools(
      {
        getTool: byName,
        getToolForOrg: byName,
        getToolsForConnectors: (ids: Iterable<string>) => {
          const wanted = new Set(ids);
          return tools.filter((t) => wanted.has(t.connectorId));
        },
      } as any,
      audit as any,
      redis as any,
      { checkLicenseActive: jest.fn().mockResolvedValue(undefined) } as any,
      { isCloud: () => false } as any,
      {} as any,
      { execute: rest } as any,
      unexpected as any,
      unexpected as any,
      unexpected as any,
      unexpected as any,
      { scheduleObservationalIngest: jest.fn() } as any,
      { recentEvents: jest.fn().mockResolvedValue([]) } as any,
    );
    return { executor, audit, redis };
  }

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const big = Buffer.alloc(Math.round(2.25 * 1024 * 1024), 7).toString('base64'); // 3 MB of base64
  const small = Buffer.alloc(75 * 1024, 7).toString('base64'); // 100 KB of base64

  const tool = (slug: string, overrides: Partial<RegisteredTool> = {}): RegisteredTool =>
    ({
      id: `tool-${slug}`,
      connectorId: `conn-${slug}`,
      organizationId: 'org-1',
      name: `${slug.replace(/-/g, '_')}_read`,
      description: 'Read records',
      parameters: {
        type: 'object',
        properties: { model: { type: 'string' }, ids: { type: 'array' }, fields: { type: 'array' } },
        required: ['model', 'ids'],
      },
      connectorType: 'REST',
      connectorConfig: {
        baseUrl: '{{ODOO_URL}}/json/2',
        authType: 'BEARER_TOKEN',
        authConfig: JSON.stringify({ token: '{{ODOO_API_KEY}}' }),
        envVars: { ODOO_URL: 'https://acme.odoo.example', ODOO_API_KEY: 'key-123' },
        config: { adapterSlug: slug },
      },
      endpointMapping: { method: 'POST', path: '/{model}/read', bodyMapping: { ids: '$ids', fields: '$fields' } },
      responseMapping: { cacheTtl: 60 },
      ...overrides,
    }) as unknown as RegisteredTool;

  it('replaces a 3 MB attachment with a note and link, keeps a 100 KB one, for client, cache and log', async () => {
    const rest = jest.fn().mockResolvedValue([
      { id: 42, name: 'scan.pdf', file_size: 2359296, datas: big },
      { id: 43, name: 'logo.png', file_size: 76800, datas: small },
    ]);
    const { executor, audit, redis } = build([tool('odoo')], rest);

    const res: any = await executor.executeTool('odoo_read', { model: 'ir.attachment', ids: [42, 43] });
    expect(res.isError).toBeFalsy();
    const text: string = res.content[0].text;
    expect(text.length).toBeLessThan(200_000);
    const records = JSON.parse(text);
    expect(records[0].datas).toMatch(/^\[File content not returned: 2\.3 MB \(3\.0 MB as base64\)/);
    expect(records[0].datas).toContain('Open or download it in Odoo: https://acme.odoo.example/web/content/42]');
    expect(records[1].datas).toBe(small);

    // The cache and the call log get the same short body.
    const cached = redis.set.mock.calls[0][1] as string;
    expect(cached).not.toContain(big);
    expect(cached).toContain('/web/content/42');
    const logged = audit.logInvocation.mock.calls[0][0];
    expect(logged.status).toBe('SUCCESS');
    expect(JSON.stringify(logged.output)).not.toContain(big);
  });

  it('caps the JSON-RPC adapter too, inside its envelope', async () => {
    const rest = jest.fn().mockResolvedValue({ jsonrpc: '2.0', id: 1, result: [{ id: 9, image_1920: big }] });
    const { executor } = build(
      [
        tool('odoo-jsonrpc', {
          connectorConfig: {
            baseUrl: '{{ODOO_URL}}',
            authType: 'NONE',
            envVars: { ODOO_URL: 'https://legacy.odoo.example/' },
            config: { adapterSlug: 'odoo-jsonrpc' },
          },
          endpointMapping: { method: 'POST', path: '/jsonrpc', bodyTemplate: '{}' },
        } as Partial<RegisteredTool>),
      ],
      rest,
    );
    const res: any = await executor.executeTool('odoo_jsonrpc_read', { model: 'product.template', ids: [9] });
    const body = JSON.parse(res.content[0].text);
    expect(body.result[0].image_1920).toContain(
      'Open or download it in Odoo: https://legacy.odoo.example/web/content/product.template/9/image_1920]',
    );
  });

  it('leaves the same body from a non-Odoo connector untouched', async () => {
    const payload = [{ id: 42, datas: big }];
    const rest = jest.fn().mockResolvedValue(payload);
    const { executor } = build([tool('acme-files')], rest);
    const res: any = await executor.executeTool('acme_files_read', { model: 'ir.attachment', ids: [42] });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)[0].datas).toBe(big);
  });
});
