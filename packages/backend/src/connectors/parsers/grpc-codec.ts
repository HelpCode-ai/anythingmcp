import { Enum, Field, MapField, Root, Type, types as wireTypes, util } from 'protobufjs';
import { z } from 'zod';

export const MAX_METHOD_TYPES = 256;
export const MAX_METHOD_FIELDS = 2048;
export const RPC_PATH = /^\/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\/[A-Za-z_]\w*$/;

// An endpoint mapping can also arrive via JSON import or the tool editor.
// Accept just the message and enum definitions this importer writes.
const identifier = z.string().max(256).regex(/^[A-Za-z_]\w*$/)
  .refine(name => !Object.hasOwn(Object.prototype, name));
const localType = z.string().max(8).regex(/^T\d+$/);
const fieldDefinition = z.strictObject({
  id: z.int().positive().max(536870911),
  type: z.union([localType, z.string().refine(name => Object.hasOwn(wireTypes.basic, name))]),
  keyType: z.string().refine(name => Object.hasOwn(wireTypes.mapKey, name)).optional(),
  rule: z.enum(['repeated', 'required']).optional(),
  options: z.strictObject({ packed: z.boolean() }).optional(),
});
const messageDefinition = z.strictObject({
  fields: z.record(identifier, fieldDefinition),
  oneofs: z.record(identifier, z.strictObject({ oneof: z.array(identifier).max(MAX_METHOD_FIELDS) })).optional(),
});
export type FieldDefinition = z.infer<typeof fieldDefinition>;
export const typeDefinition = z.union([messageDefinition, z.strictObject({ values: z.record(identifier, z.int32()) })]);
export type GrpcType = z.infer<typeof typeDefinition>;

// Check sizes before constructing Zod issues or protobuf objects for each
// entry. Count enum values too, and cap oneof membership separately.
export function fitsMethodLimits(types: Record<string, GrpcType>): boolean {
  const entries = Object.values(types);
  if (entries.length > MAX_METHOD_TYPES) return false;
  let fields = 0;
  let members = 0;
  for (const type of entries) {
    if (!type || typeof type !== 'object') return false;
    if ('fields' in type) {
      fields += Object.keys(type.fields ?? {}).length;
      for (const group of Object.values(type.oneofs ?? {})) {
        members += group?.oneof?.length || 1;
        if (members > MAX_METHOD_FIELDS) return false;
      }
    } else {
      fields += Object.keys(type.values ?? {}).length;
    }
    if (fields > MAX_METHOD_FIELDS) return false;
  }
  return true;
}

const methodSchema = z.strictObject({
  requestType: localType,
  responseType: localType,
  types: z.custom<Record<string, GrpcType>>(types =>
    !!types && typeof types === 'object' && fitsMethodLimits(types as Record<string, GrpcType>),
  ).pipe(z.record(localType, typeDefinition)),
});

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
    default: {
      const unsigned = type === 'uint64' || type === 'fixed64';
      return z.union([decimal64(unsigned), unsigned ? z.int().nonnegative() : z.int()]);
    }
  }
}

function mapKey(type: string) {
  if (type === 'string') return z.string();
  if (type === 'bool') {
    // protobufjs writes both non-empty keys "true" and "false" as true.
    // A bool has the same wire representation as a 0/1 uint32 varint.
    return z.string().regex(/^(true|false)$/).transform(key => key === 'true' ? '1' : '0');
  }
  if (Object.hasOwn(wireTypes.long, type)) {
    return decimal64(type === 'uint64' || type === 'fixed64');
  }
  const integer = scalar(type);
  return z.string().regex(/^-?\d{1,10}$/).refine(key => integer.safeParse(Number(key)).success);
}

// protobufjs.fromObject silently coerces strings to booleans and wraps
// out-of-range numbers. Compile the input validator once per reachable type.
function requestSchema(type: Type | Enum, seen = new Map<Type | Enum, z.ZodType | null>()): z.ZodType {
  const cached = seen.get(type);
  if (cached) return cached;
  if (cached === null) return z.lazy(() => seen.get(type)!);
  if (type instanceof Enum) {
    const names = z.enum(Object.keys(type.values));
    seen.set(type, names);
    return names;
  }
  seen.set(type, null);
  const fields: Record<string, z.ZodType> = {};
  for (const field of type.fieldsArray) {
    const target = field.resolvedType;
    let value = target ? requestSchema(target, seen) : scalar(field.type);
    if (field instanceof MapField) value = z.record(mapKey(field.keyType), value);
    else if (field.repeated) value = z.array(value);
    fields[field.name] = field.required ? value : value.optional();
  }
  const schema = z.strictObject(fields).superRefine((data, ctx) => {
    for (const group of type.oneofsArray) {
      if (group.oneof.filter(key => data[key] !== undefined).length > 1) {
        ctx.addIssue({ code: 'custom', path: [group.name], message: 'only one field of the oneof' });
      }
    }
  });
  seen.set(type, schema);
  return schema;
}

// Report only names from the schema and numeric array indices. Zod messages,
// map keys and unknown property names may contain user-provided values.
function requestIssue(request: Type, issue: z.core.$ZodIssue, keys: Map<MapField, string>): string {
  let type: Type | null = request;
  let field: Field | undefined;
  let path = '';
  let collection = false;
  for (const key of issue.path) {
    if (collection) {
      path += typeof key === 'number' ? '[' + key + ']' : '[*]';
      collection = false;
    } else if (type && typeof key === 'string') {
      if (issue.code === 'custom' && type.oneofs?.[key]) {
        return (path ? path + '.' : '') + key + ': expected only one field of the oneof';
      }
      field = type.fields[key];
      if (!field) break;
      path += (path ? '.' : '') + key;
      collection = field.map || field.repeated;
      type = field.resolvedType instanceof Type ? field.resolvedType : null;
    }
  }
  let expected = 'object';
  if (issue.code === 'unrecognized_keys') expected = 'only declared fields';
  else if (issue.code === 'invalid_key' && field instanceof MapField) {
    expected = (keys.get(field) ?? field.keyType) + ' map key';
  } else if (field) {
    if (field.resolvedType instanceof Enum) expected = 'enum name';
    else if (!type) expected = field.type;
    if (collection) expected = field.map ? 'map of ' + expected : 'array of ' + expected;
  }
  return (path || 'request') + ': expected ' + expected;
}

// Only boolean and 64-bit maps need special handling. protobufjs uses an
// eight-byte hash for long keys and we encode bool keys as 0/1 varints.
function restoreMapKeys(type: Type, object: Record<string, unknown>, keys: Map<MapField, string>) {
  for (const field of type.fieldsArray) {
    const value = object[field.name];
    if (!value) continue;
    const nested = field.resolvedType;
    if (field instanceof MapField) {
      const keyType = keys.get(field);
      const map = value as Record<string, Record<string, unknown>>;
      if (nested instanceof Type) for (const item of Object.values(map)) restoreMapKeys(nested, item, keys);
      if (keyType) {
        const fixed: Record<string, unknown> = {};
        for (const key of Object.keys(map)) {
          const name = keyType === 'bool' ? String(key !== '0')
            : util.longFromHash(key, keyType === 'uint64' || keyType === 'fixed64').toString();
          fixed[name] = map[key];
        }
        object[field.name] = fixed;
      }
    } else if (nested instanceof Type) {
      if (Array.isArray(value)) for (const item of value) restoreMapKeys(nested, item, keys);
      else restoreMapKeys(nested, value as Record<string, unknown>, keys);
    }
  }
}

export function grpcCodec(mapping: { method: string; path: string; grpc?: unknown }) {
  try {
    if (mapping.method !== 'grpc' || typeof mapping.path !== 'string' || !RPC_PATH.test(mapping.path)) throw new Error();
    const grpc = methodSchema.parse(mapping.grpc);
    const root = Root.fromJSON({ nested: grpc.types }).resolveAll();
    const request = root.lookupType(grpc.requestType);
    const response = root.lookupType(grpc.responseType);
    const input = requestSchema(request);
    const keys = new Map<MapField, string>();
    for (const type of root.nestedArray) {
      if (!(type instanceof Type)) continue;
      for (const field of type.fieldsArray) {
        if (!(field instanceof MapField)) continue;
        if (field.keyType === 'bool' || Object.hasOwn(wireTypes.long, field.keyType)) {
          keys.set(field, field.keyType);
          if (field.keyType === 'bool') field.keyType = 'uint32';
        }
      }
    }
    return {
      serialize(params: Record<string, unknown>): Buffer {
        try {
          const message = request.fromObject(input.parse(params) as Record<string, unknown>);
          if (request.verify(message)) throw new Error();
          return Buffer.from(request.encode(message).finish());
        } catch (error) {
          if (error instanceof z.ZodError) {
            const issues = error.issues.slice(0, 3).map(issue => requestIssue(request, issue, keys));
            throw new Error('Invalid gRPC request. ' + issues.join('; ').slice(0, 300));
          }
          throw new Error('Invalid gRPC request. Check the tool parameter types and oneof fields.');
        }
      },
      deserialize(bytes: Buffer): Record<string, unknown> {
        try {
          // toObject already preserves unknown enum numbers and converts
          // non-finite floats to strings. Avoid a second full response clone.
          const object = response.toObject(response.decode(bytes), {
            longs: String, bytes: String, enums: String, arrays: true, objects: true, json: true,
          });
          if (keys.size) restoreMapKeys(response, object, keys);
          return object;
        } catch {
          throw new Error('Invalid gRPC response. Check the server schema and re-import the tool.');
        }
      },
    };
  } catch {
    throw new Error('Invalid gRPC tool mapping. Re-import the service definition.');
  }
}
