import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { OpenApiParser, describeSpecDownloadFailure } from './openapi.parser';

describe('OpenApiParser', () => {
  let parser: OpenApiParser;

  beforeEach(() => {
    parser = new OpenApiParser();
  });

  const minimalSpec = {
    openapi: '3.0.0',
    info: { title: 'Test API', version: '1.0.0' },
    paths: {},
  };

  // ── Basics ──────────────────────────────────────────────────────────────

  describe('documents only', () => {
    let dir: string;
    let localFile: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'openapi-parser-'));
      localFile = join(dir, 'local.json');
      writeFileSync(
        localFile,
        JSON.stringify({ ...minimalSpec, paths: { '/leaked': { get: { operationId: 'leaked', responses: { '200': { description: 'ok' } } } } } }),
      );
    });

    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('rejects text that is not a document instead of reading it as a path', async () => {
      await expect(parser.parse(localFile)).rejects.toThrow('This is not an OpenAPI document');
      await expect(parser.parse('curl https://api.example.com/v1/items')).rejects.toThrow(
        'This is not an OpenAPI document',
      );
      await expect(parser.parse('[]')).rejects.toThrow('This is not an OpenAPI document');
    });

    it('names what is missing instead of "[object Object] is not a valid Openapi API definition"', async () => {
      await expect(parser.parse('{"name": "my api", "endpoints": []}')).rejects.toThrow(
        'This is not an OpenAPI document: it has no `openapi` or `swagger` field.',
      );
      await expect(parser.parse({ openapi: '3.0.0', info: { title: 't', version: '1' } })).rejects.toThrow(
        'This OpenAPI document has no `paths` section',
      );
      await expect(parser.parse({ swagger: '2.0' })).rejects.toThrow(
        'This OpenAPI document has no `info` or `paths` section',
      );
      await expect(parser.parse({ openapi: '3.1.0', info: { title: 't', version: '1' } })).rejects.toThrow(
        'This OpenAPI document has no `paths` section',
      );
      await expect(parser.parse({ ...minimalSpec, openapi: '3.1.0' })).resolves.toEqual([]);
    });

    it('does not follow external $refs', async () => {
      const spec = {
        ...minimalSpec,
        paths: {
          '/items': {
            get: {
              operationId: 'listItems',
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: `${localFile}#/paths` } } },
                },
              },
            },
          },
        },
      };

      let output = '';
      try {
        output = JSON.stringify(await parser.parseSpec(spec));
      } catch (err) {
        output = String(err);
      }
      expect(output).not.toContain('leaked');
    });

    it('still resolves $refs inside the document', async () => {
      const tools = await parser.parse({
        ...minimalSpec,
        components: { schemas: { Item: { type: 'object', properties: { id: { type: 'string' } } } } },
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } } },
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      });
      expect(JSON.stringify(tools[0].parameters)).toContain('"id"');
    });
  });

  it('should parse an empty spec', async () => {
    const tools = await parser.parse(minimalSpec);
    expect(tools).toHaveLength(0);
  });

  it('reads an unquoted YAML version (openapi: 3.0 / 3.1) as the version string', async () => {
    const yaml = (version: string) =>
      [
        `openapi: ${version}`,
        'info:',
        '  title: Shop',
        "  version: '1.0.0'",
        'paths:',
        '  /orders:',
        '    get:',
        '      operationId: listOrders',
        '      responses:',
        "        '200':",
        '          description: ok',
      ].join('\n');
    for (const version of ['3.0', '3', '3.1']) {
      const tools = await parser.parse(yaml(version));
      expect(tools).toHaveLength(1);
    }
  });

  it('should parse from JSON string', async () => {
    const tools = await parser.parse(JSON.stringify(minimalSpec));
    expect(tools).toHaveLength(0);
  });

  it('should parse a YAML spec with anchors and merge keys', async () => {
    const yamlSpec = [
      'openapi: 3.0.0',
      'info: { title: Test API, version: 1.0.0 }',
      'x-common: &paging',
      '  in: query',
      '  schema: { type: integer }',
      'paths:',
      '  /points:',
      '    get:',
      '      operationId: listPoints',
      '      parameters:',
      '        - <<: *paging',
      '          name: y',
      '          description: Vertical offset',
      '      responses:',
      "        '200': { description: OK }",
    ].join('\n');
    const tools = await parser.parse(yamlSpec);
    expect(tools).toHaveLength(1);
    const params = tools[0].parameters as any;
    // The merged keys land on the parameter, and `y` stays a name, not `true`.
    expect(params.properties.y).toBeDefined();
    expect(params.properties.y.type).toBe('integer');
    expect(tools[0].endpointMapping.queryParams).toEqual(expect.objectContaining({ y: '$y' }));
  });

  // ── GET endpoints ──────────────────────────────────────────────────────

  it('should parse a simple GET endpoint', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users': {
          get: {
            operationId: 'listUsers',
            summary: 'List all users',
            parameters: [],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('listusers');
    expect(tools[0].description).toBe('List all users');
    expect(tools[0].endpointMapping.method).toBe('GET');
    expect(tools[0].endpointMapping.path).toBe('/users');
  });

  it('should parse GET with path parameters', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users/{id}': {
          get: {
            operationId: 'getUser',
            summary: 'Get a user by ID',
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                schema: { type: 'string' },
                description: 'User ID',
              },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    expect(tools[0].endpointMapping.path).toBe('/users/{id}');
    const params = tools[0].parameters as any;
    expect(params.properties.id).toBeDefined();
    expect(params.properties.id.description).toBe('User ID');
    expect(params.required).toContain('id');
  });

  it('should parse GET with query parameters', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/search': {
          get: {
            operationId: 'search',
            summary: 'Search items',
            parameters: [
              {
                name: 'q',
                in: 'query',
                required: true,
                schema: { type: 'string' },
                description: 'Search query',
              },
              {
                name: 'limit',
                in: 'query',
                required: false,
                schema: { type: 'integer', default: 10 },
                description: 'Max results',
              },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    const params = tools[0].parameters as any;
    expect(params.properties.q).toBeDefined();
    expect(params.required).toContain('q');
    expect(params.properties.limit).toBeDefined();
    expect(params.properties.limit.default).toBe(10);
    expect(tools[0].endpointMapping.queryParams!['q']).toBe('$q');
    expect(tools[0].endpointMapping.queryParams!['limit']).toBe('$limit');
  });

  // ── POST endpoints ────────────────────────────────────────────────────

  it('should parse POST with request body', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users': {
          post: {
            operationId: 'createUser',
            summary: 'Create a new user',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      name: { type: 'string', description: 'User name' },
                      email: { type: 'string', format: 'email', description: 'Email address' },
                    },
                    required: ['name', 'email'],
                  },
                },
              },
            },
            responses: { '201': { description: 'Created' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    expect(tools[0].endpointMapping.method).toBe('POST');
    const params = tools[0].parameters as any;
    expect(params.properties.name).toBeDefined();
    expect(params.properties.email).toBeDefined();
    expect(params.required).toContain('name');
    expect(params.required).toContain('email');
    expect(tools[0].endpointMapping.bodyMapping!['name']).toBe('$name');
    expect(tools[0].endpointMapping.bodyMapping!['email']).toBe('$email');
  });

  it('should parse POST with form-urlencoded body', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/auth/token': {
          post: {
            operationId: 'getToken',
            summary: 'Get access token',
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: {
                    type: 'object',
                    properties: {
                      grant_type: { type: 'string' },
                      client_id: { type: 'string' },
                    },
                    required: ['grant_type'],
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    const params = tools[0].parameters as any;
    expect(params.properties.grant_type).toBeDefined();
    expect(params.required).toContain('grant_type');
    expect(tools[0].endpointMapping.bodyMapping!['grant_type']).toBe('$grant_type');
  });

  // ── PUT / PATCH / DELETE ──────────────────────────────────────────────

  it('should parse PUT endpoint', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users/{id}': {
          put: {
            operationId: 'updateUser',
            summary: 'Update a user',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            ],
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    expect(tools[0].endpointMapping.method).toBe('PUT');
    expect(tools[0].endpointMapping.path).toBe('/users/{id}');
    const params = tools[0].parameters as any;
    expect(params.properties.id).toBeDefined();
    expect(params.properties.name).toBeDefined();
    expect(params.required).toContain('id');
    expect(tools[0].endpointMapping.bodyMapping!['name']).toBe('$name');
  });

  it('should parse DELETE endpoint', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users/{id}': {
          delete: {
            operationId: 'deleteUser',
            summary: 'Delete a user',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: { '204': { description: 'No Content' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    expect(tools[0].endpointMapping.method).toBe('DELETE');
    expect(tools[0].endpointMapping.path).toBe('/users/{id}');
    const params = tools[0].parameters as any;
    expect(params.required).toContain('id');
  });

  it('should parse PATCH endpoint', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users/{id}': {
          patch: {
            operationId: 'patchUser',
            summary: 'Partially update a user',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            ],
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      email: { type: 'string', format: 'email' },
                    },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    expect(tools[0].endpointMapping.method).toBe('PATCH');
    expect(tools[0].endpointMapping.bodyMapping!['email']).toBe('$email');
  });

  // ── Multiple endpoints ────────────────────────────────────────────────

  it('should parse multiple endpoints from same path', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users': {
          get: {
            operationId: 'listUsers',
            summary: 'List users',
            responses: { '200': { description: 'OK' } },
          },
          post: {
            operationId: 'createUser',
            summary: 'Create user',
            responses: { '201': { description: 'Created' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(2);
    expect(tools[0].endpointMapping.method).toBe('GET');
    expect(tools[1].endpointMapping.method).toBe('POST');
  });

  it('should parse multiple paths', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users': {
          get: {
            operationId: 'listUsers',
            summary: 'List users',
            responses: { '200': { description: 'OK' } },
          },
        },
        '/orders': {
          get: {
            operationId: 'listOrders',
            summary: 'List orders',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(2);
  });

  // ── Tool name generation ──────────────────────────────────────────────

  it('should use operationId for tool name when available', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users': {
          get: {
            operationId: 'listAllActiveUsers',
            summary: 'List users',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools[0].name).toBe('listallactiveusers');
  });

  it('should generate tool name from method+path when no operationId', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/api/users': {
          get: {
            summary: 'List users',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools[0].name).toMatch(/get_.*api.*users/);
  });

  // ── Description ───────────────────────────────────────────────────────

  it('should combine summary and description', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users': {
          get: {
            operationId: 'listUsers',
            summary: 'List all users',
            description: 'Returns a paginated list of all users in the system',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools[0].description).toContain('List all users');
    expect(tools[0].description).toContain('paginated list');
  });

  // ── Header parameters ────────────────────────────────────────────────

  it('should parse non-auth header parameters', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/data': {
          get: {
            operationId: 'getData',
            summary: 'Get data',
            parameters: [
              {
                name: 'X-Request-ID',
                in: 'header',
                required: true,
                schema: { type: 'string' },
                description: 'Unique request identifier',
              },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools).toHaveLength(1);
    const params = tools[0].parameters as any;
    expect(params.properties['X-Request-ID']).toBeDefined();
    expect(params.required).toContain('X-Request-ID');
    // What the model is told it must send has to be sent (#868).
    expect(tools[0].endpointMapping.headers).toEqual({ 'X-Request-ID': '$X-Request-ID' });
  });

  it('sends a header parameter next to a JSON body (#868)', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/orders': {
          post: {
            operationId: 'createOrder',
            parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { sku: { type: 'string' } } } } } },
            responses: { '201': { description: 'Created' } },
          },
        },
      },
    };
    const [tool] = await parser.parse(spec);
    expect(tool.endpointMapping).toMatchObject({
      method: 'POST',
      path: '/orders',
      bodyMapping: { sku: '$sku' },
      headers: { 'Idempotency-Key': '$Idempotency-Key' },
    });
  });

  it('applies parameters declared on the path item to every operation (#868)', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users/{userId}': {
          parameters: [
            { name: 'userId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'fields', in: 'query', schema: { type: 'string' }, description: 'from the path item' },
          ],
          get: {
            operationId: 'getUser',
            parameters: [{ name: 'fields', in: 'query', schema: { type: 'string' }, description: 'from the operation' }],
            responses: { '200': { description: 'OK' } },
          },
          delete: { operationId: 'deleteUser', responses: { '204': { description: 'Deleted' } } },
        },
      },
    };
    const tools = await parser.parse(spec);
    for (const tool of tools) {
      const params = tool.parameters as any;
      expect(params.properties.userId).toBeDefined();
      expect(params.required).toContain('userId');
    }
    const get = tools.find((t) => t.operationId === 'getUser')!;
    // The operation's own entry wins over the path item's on the same name + in.
    expect((get.parameters as any).properties.fields.description).toBe('from the operation');
    expect(get.endpointMapping.queryParams).toEqual({ fields: '$fields' });
  });

  it('should skip authorization and content-type header parameters', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/data': {
          get: {
            operationId: 'getData',
            summary: 'Get data',
            parameters: [
              { name: 'Authorization', in: 'header', schema: { type: 'string' } },
              { name: 'Content-Type', in: 'header', schema: { type: 'string' } },
              { name: 'X-Custom', in: 'header', required: true, schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    const params = tools[0].parameters as any;
    expect(params.properties['Authorization']).toBeUndefined();
    expect(params.properties['Content-Type']).toBeUndefined();
    expect(params.properties['X-Custom']).toBeDefined();
  });

  // ── Schema with enums and formats ──────────────────────────────────────

  it('should preserve enum and format from schema', async () => {
    const spec = {
      ...minimalSpec,
      paths: {
        '/users': {
          get: {
            operationId: 'listUsers',
            summary: 'List users',
            parameters: [
              {
                name: 'status',
                in: 'query',
                schema: { type: 'string', enum: ['active', 'inactive', 'pending'] },
              },
              {
                name: 'created_after',
                in: 'query',
                schema: { type: 'string', format: 'date-time' },
              },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    const params = tools[0].parameters as any;
    expect(params.properties.status.enum).toEqual(['active', 'inactive', 'pending']);
    expect(params.properties.created_after.format).toBe('date-time');
  });

  // ── OpenAPI 3.1 support (via internal normalizer) ─────────────────────────

  describe('OpenAPI 3.1 (FastAPI-style)', () => {
    it('accepts a 3.1 spec without rejection', async () => {
      const spec: any = {
        openapi: '3.1.0',
        info: { title: 'FastAPI', version: '0.1.0' },
        paths: {
          '/ping': {
            get: {
              operationId: 'ping',
              summary: 'Health probe',
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      };
      const tools = await parser.parse(spec);
      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('ping');
    });

    it('normalises type:[X,null], const, and examples to 3.0 form', async () => {
      const spec: any = {
        openapi: '3.1.0',
        info: { title: 'FastAPI', version: '0.1.0' },
        paths: {
          '/items': {
            get: {
              operationId: 'listItems',
              summary: 'List items',
              parameters: [
                {
                  name: 'status',
                  in: 'query',
                  schema: { const: 'active' },
                },
                {
                  name: 'cursor',
                  in: 'query',
                  schema: { type: ['string', 'null'], examples: ['abc'] },
                },
              ],
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      };
      const tools = await parser.parse(spec);
      const params = tools[0].parameters as any;
      expect(params.properties.status.enum).toEqual(['active']);
      expect(params.properties.cursor.type).toBe('string');
      expect(params.properties.cursor.nullable).toBe(true);
      expect(params.properties.cursor.example).toBe('abc');
    });

    it('preserves operationId on the ParsedTool', async () => {
      const spec: any = {
        openapi: '3.1.0',
        info: { title: 'X', version: '1' },
        paths: {
          '/items': {
            get: {
              operationId: 'list_items_v2',
              summary: 'List items',
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      };
      const tools = await parser.parse(spec);
      expect(tools[0].operationId).toBe('list_items_v2');
    });

    it('detects /health as the healthcheck path when present', async () => {
      const spec: any = {
        openapi: '3.1.0',
        info: { title: 'X', version: '1' },
        paths: {
          '/health': { get: { operationId: 'health', responses: { '200': { description: 'OK' } } } },
          '/users': { get: { operationId: 'list', responses: { '200': { description: 'OK' } } } },
        },
      };
      const result = await parser.parseSpec(spec);
      expect(result.healthcheckPath).toBe('/health');
    });

    it('falls back through /healthz, /_health, /ping, /status', async () => {
      const spec: any = {
        openapi: '3.0.0',
        info: { title: 'X', version: '1' },
        paths: {
          '/_health': { get: { operationId: 'x', responses: { '200': { description: 'OK' } } } },
        },
      };
      const result = await parser.parseSpec(spec);
      expect(result.healthcheckPath).toBe('/_health');
    });

    it('uses the first GET with no required params as fallback', async () => {
      const spec: any = {
        openapi: '3.0.0',
        info: { title: 'X', version: '1' },
        paths: {
          '/users/{id}': {
            get: {
              operationId: 'getUser',
              parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
              responses: { '200': { description: 'OK' } },
            },
          },
          '/users': { get: { operationId: 'list', responses: { '200': { description: 'OK' } } } },
        },
      };
      const result = await parser.parseSpec(spec);
      expect(result.healthcheckPath).toBe('/users');
    });

    it('returns undefined when no eligible GET exists', async () => {
      const spec: any = {
        openapi: '3.0.0',
        info: { title: 'X', version: '1' },
        paths: {
          '/users/{id}': {
            get: {
              operationId: 'getUser',
              parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      };
      const result = await parser.parseSpec(spec);
      expect(result.healthcheckPath).toBeUndefined();
    });

    it('unwraps anyOf+null in request body schemas', async () => {
      const spec: any = {
        openapi: '3.1.0',
        info: { title: 'FastAPI', version: '0.1.0' },
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              summary: 'Create item',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        email: {
                          anyOf: [
                            { type: 'string', format: 'email' },
                            { type: 'null' },
                          ],
                        },
                      },
                    },
                  },
                },
              },
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      };
      const tools = await parser.parse(spec);
      const params = tools[0].parameters as any;
      expect(params.properties.email.type).toBe('string');
      expect(params.properties.email.format).toBe('email');
      expect(params.properties.email.nullable).toBe(true);
    });
  });

  it('extracts an output schema from a 2xx JSON response', async () => {
    const spec = {
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: {
        '/customers/{id}': {
          get: {
            operationId: 'getCustomer',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        customer_id: { type: 'string' },
                        addresses: { type: 'array', items: { type: 'object', properties: { city: { type: 'string' } } } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    const t = tools.find((x) => x.name === 'getcustomer')!;
    expect(t.outputSchema).toBeDefined();
    expect((t.outputSchema as any).type).toBe('object');
    expect(Object.keys((t.outputSchema as any).properties)).toEqual(
      expect.arrayContaining(['id', 'customer_id', 'addresses']),
    );
    expect((t.outputSchema as any).properties.addresses.type).toBe('array');
  });

  it('accepts a 3.0.4 spec by coercing the patch version (swagger-parser caps at 3.0.3)', async () => {
    const spec = {
      openapi: '3.0.4',
      info: { title: 't', version: '1' },
      paths: {
        '/pets': {
          get: {
            operationId: 'listPets',
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } },
                },
              },
            },
          },
        },
      },
    };
    const tools = await parser.parse(spec);
    expect(tools.find((t) => t.name === 'listpets')).toBeDefined();
  });

  it('resolves a $ref response schema', async () => {
    const spec = {
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      paths: {
        '/o': { get: { operationId: 'getO', responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } } } } },
      },
      components: { schemas: { Order: { type: 'object', properties: { order_id: { type: 'string' } } } } },
    };
    const tools = await parser.parse(spec);
    const t = tools.find((x) => x.name === 'geto')!;
    expect(Object.keys((t.outputSchema as any).properties)).toContain('order_id');
  });

  // Swagger 2.0 declares the request body as a parameter `in: body`. It used
  // to be dropped, so the tool sent no body and no Content-Type (Amazon
  // SP-API answered 400 "Content type must be set to application/json").
  describe('Swagger 2.0 body parameters', () => {
    const swagger = {
      swagger: '2.0',
      info: { title: 'Inbound', version: '2024-03-20' },
      host: 'sellingpartnerapi-na.amazon.com',
      consumes: ['application/json'],
      paths: {
        '/plans/{planId}/placementOptions': {
          post: {
            operationId: 'generatePlacementOptions',
            parameters: [
              { in: 'path', name: 'planId', required: true, type: 'string' },
              { in: 'body', name: 'body', required: true, schema: { $ref: '#/definitions/GenerateRequest' } },
            ],
            responses: { '202': { description: 'ok' } },
          },
        },
        '/plans/{planId}/confirm': {
          post: {
            operationId: 'confirmPlan',
            parameters: [
              { in: 'path', name: 'planId', required: true, type: 'string' },
              { in: 'body', name: 'body', required: true, schema: { type: 'object' } },
            ],
            responses: { '202': { description: 'ok' } },
          },
        },
        '/plans': {
          post: {
            operationId: 'createPlan',
            parameters: [
              {
                in: 'body',
                name: 'body',
                required: true,
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: { name: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } },
                },
              },
            ],
            responses: { '202': { description: 'ok' } },
          },
        },
      },
      definitions: {
        GenerateRequest: { type: 'object', properties: { customPlacement: { type: 'array', items: { type: 'string' } } } },
      },
    };

    it('maps the body schema to bodyMapping and its required fields', async () => {
      const tools = await parser.parse(swagger as any);
      const create = tools.find((t) => t.operationId === 'createPlan')!;
      expect(create.endpointMapping.bodyMapping).toEqual({ name: '$name', items: '$items' });
      expect((create.parameters as any).required).toEqual(['name']);
      const gen = tools.find((t) => t.operationId === 'generatePlacementOptions')!;
      expect(gen.endpointMapping.bodyMapping).toEqual({ customPlacement: '$customPlacement' });
    });

    it('sends {} for a required body without fields of its own', async () => {
      const tools = await parser.parse(swagger as any);
      const confirm = tools.find((t) => t.operationId === 'confirmPlan')!;
      expect(confirm.endpointMapping.bodyMapping).toBeUndefined();
      expect(confirm.endpointMapping.bodyTemplate).toBe('{}');
    });
  });

});

describe('describeSpecDownloadFailure', () => {
  const url = 'https://docs.example.com/api/swagger.json';

  it('explains a redirect loop and points to pasting the spec', () => {
    const msg = describeSpecDownloadFailure(url, { code: 'ERR_FR_TOO_MANY_REDIRECTS', message: 'Maximum number of redirects exceeded' });
    expect(msg).toContain('keeps redirecting');
    expect(msg).toContain('paste the spec');
  });

  it('explains a 403 from a bot check', () => {
    const msg = describeSpecDownloadFailure(url, { response: { status: 403 }, message: 'Request failed with status code 403' });
    expect(msg).toContain('HTTP 403');
    expect(msg).toContain('paste the spec');
  });

  it('names other HTTP statuses', () => {
    expect(describeSpecDownloadFailure(url, { response: { status: 404 } })).toContain('HTTP 404');
  });

  it('keeps the original message for network errors', () => {
    expect(describeSpecDownloadFailure(url, { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND docs.example.com' })).toContain('ENOTFOUND');
  });
});
