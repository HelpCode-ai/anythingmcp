import { common, Enum, MapField, Namespace, parse, Root, Service, Type, types as wireTypes, util } from 'protobufjs';
import { FileDescriptorProto, IFileDescriptorProto, IFileDescriptorSet } from 'protobufjs/ext/descriptor';
import { FieldDefinition, fitsMethodLimits, GrpcType, MAX_METHOD_FIELDS, MAX_METHOD_TYPES, RPC_PATH, typeDefinition } from './grpc-codec';
import type { ParsedTool } from './openapi.parser';
import { capToolName } from './tool-name.util';

export { grpcCodec } from './grpc-codec';

const MAX_PROTO_BYTES = 1024 * 1024;
const MAX_TOOLS = 1000;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_GRPC_IMPORT_TYPES = 20_000;

class GrpcImportError extends Error {}

/** Parser diagnostics can quote arbitrary text from a spec or a remote peer. */
function readServices(load: () => Service[]): ParsedTool[] {
  try {
    const tools: ParsedTool[] = [];
    const schemas = new ImportSchemas();
    let visits = 0;
    let bytes = 0;
    for (const service of load()) {
      for (const method of service.methodsArray) {
        if (method.requestStream || method.responseStream) continue;
        const path = '/' + service.fullName.slice(1) + '/' + method.name;
        if (!RPC_PATH.test(path)) throw new Error();
        const input = schemas.forMessage(method.resolvedRequestType!, false);
        const output = schemas.forMessage(method.resolvedResponseType!, true);
        // Count every stored copy, even on a cache hit. Shared request and
        // response types are stored just once within a method.
        const types = { ...input.types, ...output.types };
        if (!fitsMethodLimits(types)) throw new GrpcImportError('Too many types or fields for one gRPC method.');
        visits += Object.keys(types).length;
        if (visits > MAX_GRPC_IMPORT_TYPES) throw new GrpcImportError('Too many message types in this gRPC import.');
        const grpc = { requestType: input.name, responseType: output.name, types };
        const endpointMapping = { method: 'grpc', path, grpc };
        const tool = {
          name: capToolName(path.slice(1).replace(/[./]/g, '-')),
          operationId: path,
          description: method.comment?.trim() || 'Call the unary gRPC method ' + path + '.',
          parameters: input.schema,
          outputSchema: output.schema,
          endpointMapping,
        };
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
    const parsed = parse(content, { keepCase: true, alternateCommentMode: true });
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

type Schema = Record<string, unknown>;
type MessageSchema = { name: string; types: Record<string, GrpcType>; schema: Schema };

function scalarSchema(type: string, output: boolean): Schema {
  switch (type) {
    case 'string': return { type: 'string' };
    case 'bool': return { type: 'boolean' };
    case 'bytes': return { type: 'string', contentEncoding: 'base64' };
    case 'float':
    case 'double': return output
      ? { anyOf: [{ type: 'number' }, { type: 'string', enum: ['NaN', 'Infinity', '-Infinity'] }] }
      : { type: 'number' };
    case 'uint32':
    case 'fixed32': return { type: 'integer', minimum: 0, maximum: 4294967295 };
    case 'int32':
    case 'sfixed32':
    case 'sint32': return { type: 'integer', minimum: -2147483648, maximum: 2147483647 };
    default: {
      const unsigned = type === 'uint64' || type === 'fixed64';
      const decimal = { type: 'string', pattern: unsigned ? '^\\d{1,20}$' : '^-?\\d{1,19}$' };
      return output ? decimal : { anyOf: [
        decimal,
        { type: 'integer', minimum: unsigned ? 0 : Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
      ] };
    }
  }
}

type ProtoType = Type | Enum;
type TypeInfo = {
  definition: GrpcType;
  targets: Map<string, ProtoType>;
  comments: Map<string, string>;
};

/** Assign local names and normalize each protobuf type once per import. A
 * method stores only its reachable definitions, even across shared services. */
class ImportSchemas {
  private readonly names = new Map<ProtoType, string>();
  private readonly definitions = new Map<ProtoType, TypeInfo>();
  private readonly inputs = new Map<Type, MessageSchema>();
  private readonly outputs = new Map<Type, MessageSchema>();

  private name(type: ProtoType): string {
    if (!this.names.has(type)) this.names.set(type, 'T' + this.names.size);
    return this.names.get(type)!;
  }

  private describe(type: ProtoType): TypeInfo {
    const cached = this.definitions.get(type);
    if (cached) return cached;
    const targets = new Map<string, ProtoType>();
    const comments = new Map<string, string>();
    let definition: GrpcType;
    if (type instanceof Enum) {
      definition = { values: type.values };
    } else {
      const fields: Record<string, FieldDefinition> = {};
      for (const field of type.fieldsArray) {
        const key = util.camelCase(field.name);
        if (key in fields) throw new GrpcImportError('Duplicate or reserved gRPC field name.');
        let value = field;
        let keyType = field instanceof MapField ? field.keyType : undefined;
        // Reflection represents a map as a repeated nested key/value entry.
        const entry = field.resolvedType;
        if (
          field.repeated && entry instanceof Type && entry.parent === type &&
          entry.getOption('map_entry') && entry.fieldsById[1]?.name === 'key' && entry.fieldsById[2]?.name === 'value'
        ) {
          keyType = entry.fieldsById[1].type;
          value = entry.fieldsById[2];
        }
        const target = value.resolvedType;
        if (target) targets.set(key, target);
        if (field.comment?.trim()) comments.set(key, field.comment.trim());
        const wire: FieldDefinition = { id: field.id, type: target ? this.name(target) : value.type };
        if (keyType) wire.keyType = keyType;
        else if (field.required) wire.rule = 'required';
        else if (field.repeated) {
          wire.rule = 'repeated';
          if (entry instanceof Enum || Object.hasOwn(wireTypes.packed, field.type)) {
            wire.options = { packed: field.packed };
          }
        }
        fields[key] = wire;
      }
      const oneofs = Object.fromEntries(type.oneofsArray.map(group => [
        group.name, { oneof: group.oneof.map(util.camelCase) },
      ]));
      definition = { fields, ...(type.oneofsArray.length ? { oneofs } : {}) };
    }
    const info = { definition: typeDefinition.parse(definition), targets, comments };
    this.definitions.set(type, info);
    return info;
  }

  forMessage(root: Type, output: boolean): MessageSchema {
    const cache = output ? this.outputs : this.inputs;
    const cached = cache.get(root);
    if (cached) return cached;
    const types: Record<string, GrpcType> = {};
    const defs: Record<string, Schema> = {};
    const seen = new Map<ProtoType, { body: Schema; uses: Schema[] }>();
    let fieldCount = 0;

    // Record where a type occurs while visiting its fields once. A second
    // use (including a back edge) needs a reference so neither cycles nor
    // diamond-shaped graphs expand. The root itself is addressable as "#".
    const visit = (type: ProtoType, slot: Schema) => {
      const previous = seen.get(type);
      if (previous) {
        previous.uses.push(slot);
        return;
      }
      if (seen.size >= MAX_METHOD_TYPES) throw new GrpcImportError('Too many message types for one gRPC method.');
      fieldCount += type instanceof Enum ? Object.keys(type.values).length : type.fieldsArray.length;
      if (fieldCount > MAX_METHOD_FIELDS) throw new GrpcImportError('Too many fields for one gRPC method.');
      const name = this.name(type);
      const { definition, targets, comments } = this.describe(type);
      types[name] = definition;
      const body: Schema = {};
      seen.set(type, { body, uses: [slot] });
      if ('values' in definition) {
        const named = { type: 'string', enum: Object.keys(definition.values) };
        Object.assign(body, output ? { anyOf: [named, { type: 'integer' }] } : named);
        return;
      }

      const properties: Record<string, Schema> = {};
      const required: string[] = [];
      for (const [key, field] of Object.entries(definition.fields)) {
        const target = targets.get(key);
        const item = target ? {} : scalarSchema(field.type, output);
        if (target) visit(target, item);
        let property: Schema = item;
        if (field.keyType) property = { type: 'object', additionalProperties: item };
        else if (field.rule === 'required') required.push(key);
        else if (field.rule === 'repeated') property = { type: 'array', items: item };
        if (comments.has(key)) property.description = comments.get(key);
        properties[key] = property;
      }
      Object.assign(body, { type: 'object', properties, additionalProperties: false });
      if (required.length) body.required = required;
    };

    const schema: Schema = {};
    visit(root, schema);
    for (const [type, { body, uses }] of seen) {
      if (uses.length === 1 || type === root) Object.assign(uses[0], body);
      else defs[this.name(type)] = body;
      if (uses.length > 1) {
        const $ref = type === root ? '#' : '#/$defs/' + this.name(type);
        for (const slot of uses) if (slot !== schema) slot.$ref = $ref;
      }
    }
    if (Object.keys(defs).length) schema.$defs = defs;
    const result = { name: this.name(root), types, schema };
    cache.set(root, result);
    return result;
  }
}
