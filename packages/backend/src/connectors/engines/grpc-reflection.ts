import { Client, Metadata, ServiceError, status } from '@grpc/grpc-js';
import { parse } from 'protobufjs';
import { toolMaxResponseBytes } from '../../common/response-size-limit';

// Both versions use the same wire format. Only the fields needed for discovery
// are decoded (grpc/grpc-proto, grpc/reflection/v1/reflection.proto).
const { root } = parse(`
  syntax = "proto3";
  message Request {
    oneof query { string file_containing_symbol = 4; string list_services = 7; }
  }
  message Response {
    Files file_descriptor_response = 4;
    Services list_services_response = 6;
    Failure error_response = 7;
  }
  message Files { repeated bytes file_descriptor_proto = 1; }
  message Services { repeated Service service = 1; }
  message Service { string name = 1; }
  message Failure { int32 error_code = 1; }
`);
const requestType = root.lookupType('Request');
const responseType = root.lookupType('Response');

type Request = { listServices: string } | { fileContainingSymbol: string };
interface Response {
  fileDescriptorResponse?: { fileDescriptorProto: Buffer[] };
  listServicesResponse?: { service: { name: string }[] };
  errorResponse?: { errorCode: number };
}

class ReflectionError extends Error {}

/** Keep all queries on one stream: the server may omit already sent dependencies. */
async function discover(client: Client, metadata: Metadata, deadline: Date, version: string) {
  const stream = client.makeBidiStreamRequest<Request, Buffer>(
    `/grpc.reflection.${version}.ServerReflection/ServerReflectionInfo`,
    (query) => Buffer.from(requestType.encode(query).finish()),
    (bytes) => bytes,
    metadata,
    { deadline },
  );
  const replies = stream[Symbol.asyncIterator]();
  let remaining = toolMaxResponseBytes();

  async function ask(query: Request): Promise<Response> {
    stream.write(query);
    const { done, value } = await replies.next();
    if (done) throw new ReflectionError('gRPC reflection ended before all schemas were received.');
    remaining -= value.length;
    if (remaining < 0) throw new ReflectionError('gRPC reflection exceeded the response size limit.');
    const reply = responseType.decode(value) as Response;
    if (reply.errorResponse) {
      throw Object.assign(new Error(), { code: reply.errorResponse.errorCode });
    }
    return reply;
  }

  try {
    const { listServicesResponse } = await ask({ listServices: '' });
    if (!listServicesResponse) throw new ReflectionError('Expected a gRPC service list.');
    const services = new Set<string>();
    for (const { name } of listServicesResponse.service) {
      if (/^grpc\.reflection\.(v1|v1alpha)\.ServerReflection$/.test(name)) continue;
      if (name.length > 512 || !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(name)) {
        throw new ReflectionError('Invalid gRPC service name in the reflection response.');
      }
      services.add(name);
      if (services.size > 128) throw new ReflectionError('gRPC reflection supports up to 128 services.');
    }
    if (!services.size) throw new ReflectionError('gRPC reflection listed no application services.');

    const files = new Map<string, Buffer>();
    for (const name of services) {
      const { fileDescriptorResponse } = await ask({ fileContainingSymbol: name });
      if (!fileDescriptorResponse) throw new ReflectionError('Expected gRPC file descriptors.');
      for (const file of fileDescriptorResponse.fileDescriptorProto) {
        files.set(file.toString('base64'), file);
        if (files.size > 512) throw new ReflectionError('gRPC reflection supports up to 512 files.');
      }
    }
    stream.end();
    // Check the final gRPC status before replacing an existing set of tools.
    if (!(await replies.next()).done) throw new ReflectionError('Unexpected extra gRPC reflection response.');
    return { files: [...files.values()], services: [...services] };
  } finally {
    if (!stream.readableEnded) stream.cancel();
  }
}

export async function reflectGrpcServices(
  client: Client,
  metadata: Metadata,
  deadline: Date,
): Promise<{ files: Uint8Array[]; services: string[] }> {
  for (const version of ['v1', 'v1alpha']) {
    try {
      return await discover(client, metadata, deadline, version);
    } catch (error) {
      if (error instanceof ReflectionError) throw error;
      // Neither gRPC status details nor in-band error text are safe to forward.
      const code = (error as ServiceError).code;
      if (code !== status.UNIMPLEMENTED) {
        throw new Error(`gRPC reflection failed (${status[code] ?? 'invalid response'}).`);
      }
    }
  }
  throw new Error('The server does not support gRPC reflection. Import a .proto file instead.');
}
