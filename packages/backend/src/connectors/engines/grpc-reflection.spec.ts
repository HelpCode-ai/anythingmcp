import {
  Client, credentials, Metadata, Server, ServerCredentials, ServerDuplexStream, status,
} from '@grpc/grpc-js';
import { parse } from 'protobufjs';
import * as responseLimit from '../../common/response-size-limit';
import { reflectGrpcServices } from './grpc-reflection';

// Independent wire fixture for the two ServerReflectionInfo queries.
const { root } = parse(`
  syntax = "proto3";
  message Query { string symbol = 4; string list = 7; }
  message Reply { Files files = 4; List list = 6; Failure failure = 7; }
  message List { repeated Service services = 1; }
  message Service { string name = 1; }
  message Files { repeated bytes descriptors = 1; }
  message Failure { int32 code = 1; string message = 2; }
`);
const query = root.lookupType('Query');
const reply = root.lookupType('Reply');
type Query = { symbol?: string; list?: string };
type Stream = ServerDuplexStream<Query, Record<string, unknown>>;

describe('gRPC server reflection', () => {
  let server: Server;
  let client: Client;
  const metadata = new Metadata();
  metadata.set('x-project', 'orders');

  beforeEach(async () => {
    server = new Server();
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
    client = new Client(`127.0.0.1:${port}`, credentials.createInsecure());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    client.close();
    server.forceShutdown();
  });

  function serve(version: string, handler: (stream: Stream) => void) {
    server.register<Query, Record<string, unknown>>(
      `/grpc.reflection.${version}.ServerReflection/ServerReflectionInfo`,
      handler,
      (value) => Buffer.from(reply.encode(value).finish()),
      (value) => query.toObject(query.decode(value)),
      'bidi',
    );
  }

  const discover = (ms = 3000) => reflectGrpcServices(client, metadata, new Date(Date.now() + ms));

  function serveOrders(onDescriptorRequest: (stream: Stream) => void) {
    serve('v1', (stream) => {
      stream.once('data', () => {
        stream.write({ list: { services: [{ name: 'Orders' }] } });
        stream.once('data', () => onDescriptorRequest(stream));
      });
    });
  }

  it.each(['v1', 'v1alpha'])('discovers %s on one stream with metadata and shared dependencies', async (version) => {
    const requests: Query[] = [];
    const projects: string[][] = [];
    const shared = Buffer.from('common');
    const names = ['grpc.reflection.v1.ServerReflection', 'grpc.reflection.v1alpha.ServerReflection', 'A', 'A', 'pkg.B'];
    serve(version, (stream) => {
      projects.push(stream.metadata.get('x-project') as string[]);
      stream.on('data', (request: Query) => {
        requests.push(request);
        if (request.symbol) {
          stream.write({ files: { descriptors: [shared, Buffer.from(request.symbol)] } });
        } else {
          stream.write({ list: { services: names.map((name) => ({ name })) } });
        }
      });
      stream.on('end', () => stream.end());
    });
    await expect(discover()).resolves.toEqual({
      services: ['A', 'pkg.B'],
      files: [shared, Buffer.from('A'), Buffer.from('pkg.B')],
    });
    expect(requests).toEqual([{ list: '' }, { symbol: 'A' }, { symbol: 'pkg.B' }]);
    expect(projects).toEqual([['orders']]);
  });

  it('suggests a file when the server supports neither reflection version', async () => {
    await expect(discover()).rejects.toThrow('Import a .proto file');
  });

  it('does not retry or expose details on a permission failure', async () => {
    serve('v1', (stream) => {
      stream.once('data', () => stream.emit('error', { code: status.PERMISSION_DENIED, details: 'private' }));
    });
    await expect(discover()).rejects.toThrow(/^gRPC reflection failed \(PERMISSION_DENIED\)\.$/);
  });

  it('rejects in-band descriptor errors without exposing the upstream error message', async () => {
    serveOrders((stream) => stream.write({ failure: { code: status.NOT_FOUND, message: 'private' } }));
    await expect(discover()).rejects.toThrow(/^gRPC reflection failed \(NOT_FOUND\)\.$/);
  });

  it('rejects an incomplete stream rather than importing a partial schema', async () => {
    serveOrders((stream) => stream.end());
    await expect(discover()).rejects.toThrow('ended before all schemas');
  });

  it('checks the final status even after receiving the requested descriptors', async () => {
    serveOrders((stream) => {
      stream.write({ files: { descriptors: [Buffer.from('orders')] } });
      stream.on('end', () => stream.emit('error', { code: status.ABORTED, details: 'private' }));
    });
    await expect(discover()).rejects.toThrow('ABORTED');
  });

  it('limits aggregate bytes even when each message fits separately', async () => {
    jest.spyOn(responseLimit, 'toolMaxResponseBytes').mockReturnValue(25);
    serveOrders((stream) => stream.write({ files: { descriptors: [Buffer.alloc(16)] } }));
    await expect(discover()).rejects.toThrow('size limit');
  });

  it('limits the service list before requesting any descriptors', async () => {
    serve('v1', (stream) => {
      const services = Array.from({ length: 129 }, (_, i) => ({ name: `Service${i}` }));
      stream.once('data', () => stream.write({ list: { services } }));
    });
    await expect(discover()).rejects.toThrow('128 services');
  });

  it('honours the deadline when reflection stops responding', async () => {
    serve('v1', (stream) => stream.resume());
    await expect(discover(100)).rejects.toThrow('DEADLINE_EXCEEDED');
  });
});
