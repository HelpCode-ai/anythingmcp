import { common, Enum, MapField, Method, Namespace, parse, Root, Service, Type, types as wireTypes, util } from 'protobufjs';
import { FileDescriptorProto, IFileDescriptorProto, IFileDescriptorSet } from 'protobufjs/ext/descriptor';
import { z } from 'zod';
import type { ParsedTool } from './openapi.parser';
import { capToolName } from './tool-name.util';

const MAX_PROTO_BYTES = 1024 * 1024;
const MAX_TOOLS = 1000;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const RPC_PATH = /^\/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\/[A-Za-z_]\w*$/;

// An endpoint mapping can also arrive via JSON import or the tool editor.
// Accept just the message and enum definitions this importer writes.
const identifier = z.string().max(256).regex(/^[A-Za-z_]\w*$/)
  .refine(name => !Object.hasOwn(Object.prototype, name));
const localType = z.string().regex(/^T\d+$/);
const fieldDefinition = z.object({
  id: z.int().positive().max(536870911),
  type: z.union([localType, z.string().refine(name => Object.hasOwn(wireTypes.basic, name))]),
  keyType: z.string().refine(name => Object.hasOwn(wireTypes.mapKey, name)).optional(),
  rule: z.enum(['repeated', 'required']).optional(),
  options: z.object({ packed: z.boolean() }).optional(),
});
const messageDefinition = z.object({
  fields: z.record(identifier, fieldDefinition),
  oneofs: z.record(identifier, z.object({ oneof: z.array(identifier) })).optional(),
});
const methodSchema = z.object({
  requestType: localType,
  responseType: localType,
  types: z.record(localType, z.union([
    messageDefinition,
    z.object({ values: z.record(identifier, z.int32()) }),
  ])),
});
type MethodSchema = z.infer<typeof methodSchema>;

class GrpcImportError extends Error {}

/** Parser diagnostics can quote arbitrary text from a spec or a remote peer. */
function readServices(load: () => Service[]): ParsedTool[] {
  try {
    const tools: ParsedTool[] = [];
    let bytes = 0;
    for (const service of load()) {
      for (const method of service.methodsArray) {
        if (method.requestStream || method.responseStream) continue;
        const tool = makeTool(service, method);
        bytes += Buffer.byteLength(JSON.stringify(tool));
        if (tools.length >= MAX_TOOLS || bytes > MAX_IMPORT_BYTES) {
          throw new GrpcImportError('Too many gRPC tools or message definitions. Import a smaller .proto file.');
        }
        tools.push(tool);
      }
    }
    if (!tools.length) throw new GrpcImportError('No unary RPCs found. Streaming RPCs are not supported.');
    return tools;
  } catch (error) {
    if (error instanceof GrpcImportError) throw error;
    throw new Error('Invalid gRPC schema. Check service definitions, field names and referenced message types.');
  }
}

export function parseGrpcProto(content: string): ParsedTool[] {
  if (Buffer.byteLength(content) > MAX_PROTO_BYTES) throw new Error('The .proto file exceeds 1 MiB.');
  return readServices(() => {
    // parse() only reads text. Never use load() here: it follows paths and URLs.
    const parsed = parse(content, { keepCase: true });
    const imports = new Set([...(parsed.imports ?? []), ...(parsed.weakImports ?? [])]);
    for (const file of imports) {
      const bundled = common.get(file);
      if (!bundled?.nested) {
        throw new GrpcImportError('Only bundled google/protobuf imports are supported. Inline other types or use server reflection.');
      }
      parsed.root.addJSON(bundled.nested);
    }
    const root = parsed.root.resolveAll();
    const scope = parsed.package ? root.lookup(parsed.package) : root;
    if (!(scope instanceof Namespace)) throw new Error();
    return scope.nestedArray.filter((item): item is Service => item instanceof Service);
  });
}

export function parseGrpcDescriptors(files: Uint8Array[], services: string[]): ParsedTool[] {
  return readServices(() => {
    // protobufjs/ext/descriptor adds this static method at runtime only.
    const descriptorRoot = Root as typeof Root & { fromDescriptor(set: IFileDescriptorSet): Root };
    const file = files.map(bytes => FileDescriptorProto.decode(bytes) as IFileDescriptorProto);
    const root = descriptorRoot.fromDescriptor({ file });
    return [...new Set(services)].map(name => {
      const service = root.lookupService('.' + name);
      if (service.fullName !== '.' + name) throw new Error();
      return service;
    });
  });
}

/** Keep just the types reachable from this RPC. Local names preserve cycles
 * and strip package options, comments and unrelated service definitions. */
function methodTypes(method: Method): MethodSchema {
  const names = new Map<Type | Enum, string>();
  const types: MethodSchema['types'] = {};
  function visit(type: Type | Enum): string {
    const existing = names.get(type);
    if (existing) return existing;
    if (names.size >= 512) throw new GrpcImportError('Too many message types for one gRPC method.');
    const name = 'T' + names.size;
    names.set(type, name);
    if (type instanceof Enum) {
      types[name] = { values: { ...type.values } };
      return name;
    }
    const fields: z.infer<typeof messageDefinition>['fields'] = {};
    for (const field of type.fieldsArray) {
      const key = util.camelCase(field.name);
      if (key in fields) throw new GrpcImportError('Duplicate or reserved gRPC field name.');
      let value = field;
      let keyType = field instanceof MapField ? field.keyType : undefined;
      // Reflection encodes a map as a repeated nested entry with fields 1 and 2.
      const entry = field.resolvedType;
      if (
        field.repeated && entry instanceof Type && entry.parent === type &&
        entry.getOption('map_entry') && entry.fieldsById[1]?.name === 'key' && entry.fieldsById[2]?.name === 'value'
      ) {
        keyType = entry.fieldsById[1].type;
        value = entry.fieldsById[2];
      }
      const definition: z.infer<typeof fieldDefinition> = {
        id: field.id,
        type: value.resolvedType ? visit(value.resolvedType) : value.type,
      };
      if (keyType) definition.keyType = keyType;
      else if (field.required) definition.rule = 'required';
      else if (field.repeated) {
        definition.rule = 'repeated';
        if (entry instanceof Enum || Object.hasOwn(wireTypes.packed, field.type)) {
          definition.options = { packed: field.packed };
        }
      }
      fields[key] = definition;
    }
    const oneofs = Object.fromEntries(type.oneofsArray.map(group => [
      group.name, { oneof: group.oneof.map(util.camelCase) },
    ]));
    types[name] = { fields, ...(type.oneofsArray.length ? { oneofs } : {}) };
    return name;
  }
  return {
    requestType: visit(method.resolvedRequestType!),
    responseType: visit(method.resolvedResponseType!),
    types,
  };
}

function decimal64(unsigned: boolean) {
  const pattern = unsigned ? /^\d{1,20}$/ : /^-?\d{1,19}$/;
  return z.string().regex(pattern).refine(s => {
    if (!pattern.test(s)) return false;
    const n = BigInt(s);
    return n === (unsigned ? BigInt.asUintN(64, n) : BigInt.asIntN(64, n));
  });
}

function scalar(type: string): z.ZodType {
  switch (type) {
    case 'bool': return z.boolean();
    case 'string': return z.string();
    case 'bytes': return z.base64().describe('Base64-encoded bytes');
    case 'float':
    case 'double': return z.number();
    case 'uint32':
    case 'fixed32': return z.uint32();
    case 'int32':
    case 'sint32':
    case 'sfixed32': return z.int32();
    default: return decimal64(type === 'uint64' || type === 'fixed64').describe(type + ' as a decimal string');
  }
}

function mapKey(field: MapField) {
  const type = field.keyType;
  if (type === 'string') return z.string();
  if (type === 'bool') {
    // protobufjs writes both non-empty keys "true" and "false" as true.
    // A bool has the same wire representation as a 0/1 uint32 varint.
    field.keyType = 'uint32';
    return z.codec(z.string().regex(/^(true|false)$/), z.string(), {
      decode: key => key === 'true' ? '1' : '0',
      encode: key => key === '1' ? 'true' : 'false',
    });
  }
  if (Object.hasOwn(wireTypes.long, type)) {
    // On decode protobufjs uses an eight-byte hash as the JS property name.
    const unsigned = type === 'uint64' || type === 'fixed64';
    return z.codec(decimal64(unsigned), z.string(), {
      decode: key => key,
      encode: key => util.longFromHash(key, unsigned).toString(),
    });
  }
  const integer = scalar(type);
  return z.string().regex(/^-?\d{1,10}$/).refine(key => integer.safeParse(Number(key)).success);
}

// The advertised parameters and the values accepted by the encoder agree.
// protobufjs.fromObject alone silently converts "false" to true and wraps integers.
function messageSchema(type: Type, seen: Map<Type, z.ZodType>): z.ZodType {
  const existing = seen.get(type);
  if (existing) return existing;
  const fields: Record<string, z.ZodType> = {};
  const schema = z.lazy(() => z.strictObject(fields));
  seen.set(type, schema);
  for (const field of type.fieldsArray) {
    const target = field.resolvedType;
    let value: z.ZodType;
    if (target instanceof Type) value = messageSchema(target, seen);
    else if (target instanceof Enum) value = z.enum(Object.keys(target.values));
    else value = scalar(field.type);
    if (field instanceof MapField) value = z.record(mapKey(field), value);
    else if (field.repeated) value = z.array(value);
    fields[field.name] = field.required ? value : value.optional();
  }
  return schema;
}

function resolveMethod(definition: unknown) {
  const grpc = methodSchema.parse(definition);
  const root = Root.fromJSON({ nested: grpc.types });
  const request = root.lookupType(grpc.requestType);
  const response = root.lookupType(grpc.responseType);
  const seen = new Map<Type, z.ZodType>();
  const input = messageSchema(request, seen);
  const output = messageSchema(response, seen);
  return { grpc, request, response, input, output };
}

function makeTool(service: Service, method: Method): ParsedTool {
  const path = '/' + service.fullName.slice(1) + '/' + method.name;
  if (!RPC_PATH.test(path)) throw new Error();
  const { grpc, input, output } = resolveMethod(methodTypes(method));
  const schema = (type: z.ZodType) => z.toJSONSchema(type, { reused: 'ref', io: 'input' });
  const endpointMapping = { method: 'grpc', path, grpc };
  return {
    name: capToolName(path.slice(1).replace(/[./]/g, '-')),
    operationId: path,
    description: 'Call the unary gRPC method ' + path + '.',
    parameters: schema(input),
    outputSchema: schema(output),
    endpointMapping,
  };
}

export function grpcCodec(mapping: { method: string; path: string; grpc?: unknown }) {
  try {
    if (mapping.method !== 'grpc' || !RPC_PATH.test(mapping.path)) throw new Error();
    const { request, response, input, output } = resolveMethod(mapping.grpc);
    return {
      serialize(params: Record<string, unknown>): Buffer {
        try {
          const message = request.fromObject(input.parse(params) as Record<string, unknown>);
          if (request.verify(message)) throw new Error();
          return Buffer.from(request.encode(message).finish());
        } catch {
          throw new Error('Invalid gRPC request. Check the tool parameter types and oneof fields.');
        }
      },
      deserialize(bytes: Buffer): Record<string, unknown> {
        try {
          const object = response.toObject(response.decode(bytes), {
            longs: String, bytes: String, enums: String, arrays: true, objects: true, json: true,
          });
          return output.encode(object) as Record<string, unknown>;
        } catch {
          throw new Error('Invalid gRPC response. Check the server schema and re-import the tool.');
        }
      },
    };
  } catch {
    throw new Error('Invalid gRPC tool mapping. Re-import the service definition.');
  }
}
