import { parse } from 'protobufjs';
import { FileDescriptorProto } from 'protobufjs/ext/descriptor';
import { grpcCodec, parseGrpcDescriptors, parseGrpcProto } from './grpc.parser';

const orders = `
  syntax = "proto3";
  package shop.v1;
  message Request {
    enum State { PENDING = 0; SENT = 1; }
    message Item { string sku = 1; uint32 count = 2; }
    uint64 order_id = 1;
    repeated Item items = 2;
    map<string, string> labels = 3;
    State state = 4;
    bytes proof = 5;
    oneof lookup { string code = 6; int32 index = 7; }
  }
  message Reply { bool in_stock = 1; int64 available = 2; }
  message Unrelated { string ignored = 1; }
  service Orders {
    rpc Get(Request) returns (Reply);
    rpc Watch(Request) returns (stream Reply);
    rpc Upload(stream Request) returns (Reply);
    rpc Subscribe(stream Request) returns (stream Reply);
  }
`;

describe('gRPC import', () => {
  it('imports only unary methods with a stable path and self-contained wire types', () => {
    const tools = parseGrpcProto(orders);
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: 'shop-v1-Orders-Get',
      operationId: '/shop.v1.Orders/Get',
      endpointMapping: { method: 'grpc', path: '/shop.v1.Orders/Get' },
      parameters: {
        type: 'object',
        properties: {
          orderId: { anyOf: [{ type: 'string' }, { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }] },
          items: { type: 'array', items: { type: 'object', properties: { sku: { type: 'string' } } } },
          labels: { type: 'object', additionalProperties: { type: 'string' } },
          state: { type: 'string', enum: ['PENDING', 'SENT'] },
          proof: { type: 'string', contentEncoding: 'base64' },
        },
      },
      outputSchema: { type: 'object', properties: { inStock: { type: 'boolean' } } },
    });
    expect(JSON.stringify(tools[0].endpointMapping)).not.toContain('ignored');
  });

  it('resolves imported descriptors, selects only listed services and handles reflected maps like a file', () => {
    const messages = FileDescriptorProto.encode({
      name: 'data.proto', package: 'test', syntax: 'proto3',
      messageType: [{
        name: 'Data',
        field: [
          { name: 'first_name', number: 1, type: 9, label: 1 },
          { name: 'tags', number: 2, type: 11, label: 3, typeName: '.test.Data.TagsEntry' },
        ],
        nestedType: [{
          name: 'TagsEntry', options: { mapEntry: true },
          field: [{ name: 'key', number: 1, type: 9, label: 1 }, { name: 'value', number: 2, type: 5, label: 1 }],
        }],
      }],
    }).finish();
    const echo = { name: 'Call', inputType: '.test.Data', outputType: '.test.Data' };
    const services = FileDescriptorProto.encode({
      name: 'svc.proto', package: 'test', syntax: 'proto3', dependency: ['data.proto'],
      service: [
        { name: 'Echo', method: [echo, { ...echo, name: 'Watch', serverStreaming: true }] },
        { name: 'Hidden', method: [echo] },
      ],
    }).finish();
    const files = [services, messages];
    const reflected = parseGrpcDescriptors(files, ['test.Echo']);
    expect(reflected).toEqual(parseGrpcProto(`
      syntax = "proto3";
      package test;
      message Data { string first_name = 1; map<string, int32> tags = 2; }
      service Echo { rpc Call(Data) returns (Data); }
    `));
    const codec = grpcCodec(reflected[0].endpointMapping);
    const data = { firstName: 'Jo', tags: { a: 22 } };
    expect(codec.deserialize(codec.serialize(data))).toEqual(data);
    expect(() => parseGrpcDescriptors(files, ['test.Echo', 'test.Missing'])).toThrow('Invalid gRPC schema');
    expect(() => parseGrpcDescriptors([services], ['test.Echo'])).toThrow('Invalid gRPC schema');
  });

  it('supports bundled imports without reading external files', () => {
    const [tool] = parseGrpcProto(`
      syntax = "proto3";
      import "google/protobuf/empty.proto";
      import "google/protobuf/timestamp.proto";
      service Clock { rpc Now(google.protobuf.Empty) returns (google.protobuf.Timestamp); }
    `);
    const codec = grpcCodec(tool.endpointMapping);
    expect(codec.serialize({})).toEqual(Buffer.alloc(0));
    expect(codec.deserialize(Buffer.from([8, 1]))).toEqual({ seconds: '1' });
    expect(() => parseGrpcProto('import "local.proto";')).toThrow('Only bundled');
    expect(() => parseGrpcProto('import weak "https://example.com/data.proto";')).toThrow('Only bundled');
  });

  it('bounds recursive types and keeps long method names distinct', () => {
    const prefix = 'Get'.repeat(24);
    const tools = parseGrpcProto(`
      syntax = "proto3";
      message Tree { string name = 1; repeated Tree children = 2; }
      service Trees {
        rpc ${prefix}Left(Tree) returns (Tree);
        rpc ${prefix}Right(Tree) returns (Tree);
      }
    `);
    expect(tools[0].name.length).toBeLessThanOrEqual(64);
    expect(tools[0].name).not.toBe(tools[1].name);
    const codec = grpcCodec(tools[0].endpointMapping);
    const input = { name: 'root', children: [{ name: 'leaf', children: [] }] };
    expect(codec.deserialize(codec.serialize(input))).toEqual(input);
  });

  it('uses line comments and only references reused or recursive types', () => {
    const [tool] = parseGrpcProto(`
      syntax = "proto3";
      message Point {
        // Longitude in degrees.
        double longitude = 1;
      }
      message Route {
        // Start of the route.
        Point start = 1;
        Point end = 2;
        repeated Route alternatives = 3;
      }
      service Routes {
        // Find a route.
        rpc Find(Route) returns (Point);
      }
    `);
    expect(tool.description).toBe('Find a route.');
    expect(tool.parameters).toMatchObject({
      properties: {
        start: { description: 'Start of the route.', $ref: '#/$defs/T1' },
        end: { $ref: '#/$defs/T1' },
        alternatives: { items: { $ref: '#' } },
      },
      $defs: { T1: { properties: { longitude: { description: 'Longitude in degrees.' } } } },
    });
    expect(Object.keys(tool.parameters.$defs as object)).toHaveLength(1);
    expect(tool.outputSchema).not.toHaveProperty('$defs');
  });

  function sharedMessages(depth: number, methods: number): string {
    const messages = Array.from({ length: depth }, (_, i) =>
      'message M' + i + ' { ' + (i ? 'M' + (i - 1) : 'string') + ' value = 1; }',
    );
    const rpcs = Array.from({ length: methods }, (_, i) =>
      'rpc Read' + i + '(M' + (depth - 1) + ') returns (M0);',
    );
    return 'syntax = "proto3";\n' + messages.join('\n') + '\nservice Data { ' + rpcs.join('\n') + ' }';
  }

  it('reuses the schemas for 50 methods sharing a 200-level message', () => {
    const tools = parseGrpcProto(sharedMessages(200, 50));
    expect(tools).toHaveLength(50);
    expect(tools[49].parameters).toBe(tools[0].parameters);
    expect(tools[49].outputSchema).toBe(tools[0].outputSchema);
    expect(tools[0].parameters).not.toHaveProperty('$defs');
  });

  it('bounds a method and the whole import, even when methods reuse the same definitions', () => {
    expect(() => parseGrpcProto(sharedMessages(257, 1))).toThrow('one gRPC method');
    const source = sharedMessages(200, 101);
    expect(() => parseGrpcProto(source)).toThrow('this gRPC import');
    const { root } = parse(source);
    const files = root.toDescriptor('proto3').file.map(file => FileDescriptorProto.encode(file).finish());
    expect(() => parseGrpcDescriptors(files, ['Data'])).toThrow('this gRPC import');
  });

  it('refuses invalid, oversized and streaming-only imports before reconciliation', () => {
    expect(() => parseGrpcProto('secret_value')).toThrow(/^Invalid gRPC schema\./);
    expect(() => parseGrpcProto(' '.repeat(1024 * 1024 + 1))).toThrow('1 MiB');
    expect(() => parseGrpcProto(orders.replace('rpc Get(Request) returns (Reply);', ''))).toThrow('No unary RPCs');
  });
});

describe('gRPC message codec', () => {
  const [tool] = parseGrpcProto(orders);
  const codec = grpcCodec(JSON.parse(JSON.stringify(tool.endpointMapping)));

  it('encodes nested requests and decodes responses after a JSON round trip of the tool', () => {
    const root = parse(orders).root.resolveAll();
    const request = root.lookupType('shop.v1.Request');
    const reply = root.lookupType('shop.v1.Reply');
    const params = {
      orderId: '18446744073709551615', items: [{ sku: 'red', count: 3 }],
      labels: { market: 'de' }, state: 'SENT', proof: 'AQI=', code: 'x',
    };
    expect(codec.serialize(params)).toEqual(request.encode(request.fromObject(params)).finish());
    const answer = { inStock: true, available: '-9007199254740993' };
    expect(codec.deserialize(Buffer.from(reply.encode(reply.fromObject(answer)).finish()))).toEqual(answer);
  });

  it('preserves false and 64-bit map keys as distinct JSON properties', () => {
    const [mapTool] = parseGrpcProto(`
      syntax = "proto3";
      message Data { map<bool, string> labels = 1; map<uint64, string> ids = 2; }
      service Maps { rpc Echo(Data) returns (Data); }
    `);
    const maps = grpcCodec(mapTool.endpointMapping);
    const data = { labels: { false: 'no', true: 'yes' }, ids: { '18446744073709551615': 'max' } };
    expect(maps.deserialize(maps.serialize(data))).toEqual(data);
    expect(() => maps.serialize({ labels: { invalid: 'no' } }))
      .toThrow(/^Invalid gRPC request\. labels\[\*\]: expected bool map key$/);
  });

  it.each([
    { orderId: '18446744073709551616' },
    { orderId: '-1' },
    { items: [{ count: -1 }] },
    { labels: ['a'] },
    { state: 'UNKNOWN' },
    { proof: 'invalid' },
    { code: 'x', index: 3 },
    { unknown: 'sensitive value' },
  ])('rejects invalid input without echoing it (%#)', params => {
    expect(() => codec.serialize(params)).toThrow(/^Invalid gRPC request\./);
  });

  it('accepts safe 64-bit numbers and preserves decimal strings outside the safe range', () => {
    const [tool] = parseGrpcProto(`
      syntax = "proto3";
      message Data { int64 amount = 1; fixed64 id = 2; }
      service Numbers { rpc Echo(Data) returns (Data); }
    `);
    const numbers = grpcCodec(tool.endpointMapping);
    const params = { amount: Number.MIN_SAFE_INTEGER, id: Number.MAX_SAFE_INTEGER };
    expect(numbers.deserialize(numbers.serialize(params))).toEqual({ amount: String(params.amount), id: String(params.id) });
    expect(numbers.serialize({ amount: '-9223372036854775808' })).toBeInstanceOf(Buffer);
    for (const bad of [{ id: -1 }, { amount: 1.2 }, { amount: Number.MAX_SAFE_INTEGER + 1 }, { id: 2 ** 53 }]) {
      expect(() => numbers.serialize(bad)).toThrow('Invalid gRPC request');
    }
  });

  it('accepts unknown enum numbers and non-finite floats only on responses', () => {
    const proto = `
      syntax = "proto3";
      enum State { READY = 0; }
      message Data { State state = 1; repeated double readings = 2; }
      service Meter { rpc Read(Data) returns (Data); }
    `;
    const [tool] = parseGrpcProto(proto);
    const meter = grpcCodec(tool.endpointMapping);
    const message = parse(proto).root.lookupType('Data');
    const bytes = message.encode({ state: 17, readings: [NaN, Infinity, -Infinity, 2] }).finish();
    expect(meter.deserialize(Buffer.from(bytes))).toEqual({ state: 17, readings: ['NaN', 'Infinity', '-Infinity', 2] });
    expect(tool.outputSchema).toMatchObject({ properties: {
      state: { anyOf: [{ enum: ['READY'] }, { type: 'integer' }] },
      readings: { items: { anyOf: [{ type: 'number' }, { enum: ['NaN', 'Infinity', '-Infinity'] }] } },
    } });
    expect(() => meter.serialize({ state: 17 })).toThrow('expected enum name');
    expect(() => meter.serialize({ readings: ['NaN'] })).toThrow('expected double');
  });

  it('reports schema paths and expected types without input values or arbitrary keys', () => {
    expect(() => codec.serialize({ items: [{ count: 'private' }], labels: { private: 42 } }))
      .toThrow(/^Invalid gRPC request\. items\[0\]\.count: expected uint32; labels\[\*\]: expected string$/);
    expect(() => codec.serialize({ private: 'secret' })).toThrow(/^Invalid gRPC request\. request: expected only declared fields$/);
    expect(() => codec.serialize({ code: 'secret', index: 1 })).toThrow(/lookup: expected only one/);
  });

  it('rejects oversized or unresolved stored mappings before the first call', () => {
    const check = (types: object) => grpcCodec({
      method: 'grpc', path: '/Orders/Get', grpc: { requestType: 'T0', responseType: 'T0', types },
    });
    const types = Object.fromEntries(Array.from({ length: 257 }, (_, i) => ['T' + i, { fields: {} }]));
    const fields = Object.fromEntries(Array.from({ length: 2049 }, (_, i) => ['n' + i, { id: i + 1, type: 'bool' }]));
    expect(() => check(types)).toThrow('Invalid gRPC tool mapping');
    expect(() => check({ T0: { fields } })).toThrow('Invalid gRPC tool mapping');
    expect(() => check({ T0: { fields: { child: { type: 'T9', id: 1 } } } })).toThrow('Invalid gRPC tool mapping');
  });

  it('honours proto2 required fields and rejects invalid responses and edited mappings', () => {
    const [required] = parseGrpcProto(`
      syntax = "proto2";
      message Request { required bool enabled = 1; }
      service API { rpc Set(Request) returns (Request); }
    `);
    expect(required.parameters.required).toEqual(['enabled']);
    expect(() => grpcCodec(required.endpointMapping).serialize({})).toThrow('Invalid gRPC request');
    expect(() => codec.deserialize(Buffer.from([0x80]))).toThrow('Invalid gRPC response');
    expect(() => grpcCodec({ ...tool.endpointMapping, path: '/other/path?query' })).toThrow('Invalid gRPC tool mapping');
    expect(() => grpcCodec({ method: 'grpc', path: '/API/Set' })).toThrow('Invalid gRPC tool mapping');
  });
});
