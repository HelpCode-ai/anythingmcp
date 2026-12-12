import { Server, ServerCredentials, ServerUnaryCall, sendUnaryData, status } from '@grpc/grpc-js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'protobufjs';
import { DeploymentService } from '../../common/deployment.service';
import { validateBaseUrl } from '../base-url.util';
import { parseGrpcProto } from '../parsers/grpc.parser';
import { GrpcEngine, validateGrpcSettings } from './grpc.engine';

const proto = `
  syntax = "proto3";
  package example;
  message Data { string text = 1; }
  service Echo { rpc Say(Data) returns (Data); }
`;
const mapping = parseGrpcProto(proto)[0].endpointMapping;
const data = parse(proto).root.lookupType('example.Data');
type Data = { text: string };

describe('gRPC over mutual TLS', () => {
  // The existing ImapKit test dependency ships a long-lived localhost fixture.
  const dir = join(dirname(require.resolve('imapkit')), '../../cert');
  const key = readFileSync(join(dir, 'server.key'));
  const cert = readFileSync(join(dir, 'server.crt'));
  const server = new Server();
  const engine = new GrpcEngine(new DeploymentService());
  const config = {
    baseUrl: '',
    authType: 'CERTIFICATE',
    authConfig: { ca: cert.toString(), key: key.toString(), cert: cert.toString() },
    headers: { 'X-Project': 'default', authorization: 'test-metadata' },
  };
  const handle = jest.fn((call: ServerUnaryCall<Data, Data>, callback: sendUnaryData<Data>) => {
    if (call.request.text === 'reject') {
      callback({ code: status.PERMISSION_DENIED, details: 'private server details' });
    } else {
      callback(null, { text: 'Received ' + call.request.text });
    }
  });

  beforeAll(async () => {
    server.register<Data, Data>(
      '/example.Echo/Say', handle,
      value => Buffer.from(data.encode(value).finish()),
      bytes => data.decode(bytes) as unknown as Data, 'unary',
    );
    const tls = ServerCredentials.createSsl(cert, [{ private_key: key, cert_chain: cert }], true);
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync('127.0.0.1:0', tls, (error, port) => error ? reject(error) : resolve(port));
    });
    config.baseUrl = 'https://localhost:' + port;
  });

  beforeEach(() => {
    handle.mockClear();
    jest.replaceProperty(process, 'env', {
      ...process.env, SSRF_GUARD: 'enabled', SSRF_ALLOWED_HOSTS: 'localhost',
      SSRF_ALLOW_LOCALHOST: 'false', DEPLOYMENT_MODE: 'self-hosted',
    });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => server.forceShutdown());

  it('checks the channel without reflection or calling an RPC', async () => {
    await engine.testConnection(config);
    expect(handle).not.toHaveBeenCalled();
  }, 15_000);

  it('calls the imported method with connector and per-tool metadata', async () => {
    const method = { ...mapping, headers: { 'x-project': 'orders' } };
    await expect(engine.execute(config, method, { text: 'hello' })).resolves.toEqual({ text: 'Received hello' });
    const [{ metadata }] = handle.mock.calls[0];
    expect(metadata.get('x-project')).toEqual(['orders']);
    expect(metadata.get('authorization')).toEqual(['test-metadata']);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('requires the configured client credentials and a trusted server certificate', async () => {
    const ca = cert.toString();
    await expect(engine.execute({ ...config, authConfig: { ca } }, mapping, {})).rejects.toThrow('UNAVAILABLE');
    const { cert: clientCert, key: clientKey } = config.authConfig;
    await expect(engine.execute({ ...config, authConfig: { cert: clientCert, key: clientKey } }, mapping, {}))
      .rejects.toThrow('UNAVAILABLE');
    expect(handle).not.toHaveBeenCalled();
  });

  it('returns just the status, without upstream details, and limits responses', async () => {
    await expect(engine.execute(config, mapping, { text: 'reject' }))
      .rejects.toThrow(/^gRPC call failed \(PERMISSION_DENIED\)\.$/);
    process.env.TOOL_MAX_RESPONSE_BYTES = '8';
    await expect(engine.execute(config, mapping, { text: 'overflow' })).rejects.toThrow('RESOURCE_EXHAUSTED');
  });

  it('rejects internal servers on Cloud for all three operations', async () => {
    process.env.DEPLOYMENT_MODE = 'cloud';
    const cloud = new GrpcEngine(new DeploymentService());
    await expect(cloud.execute(config, mapping, {})).rejects.toThrow('SSRF guard');
    await expect(cloud.testConnection(config)).rejects.toThrow('SSRF guard');
    await expect(cloud.discover(config)).rejects.toThrow('SSRF guard');
  });

  it('fails before sending invalid metadata or unresolved variables', async () => {
    for (const name of [':authority', 'grpc-timeout', 'x-data-bin', 'connection', 'bad key']) {
      expect(() => validateGrpcSettings({ ...config, headers: { [name]: 'v' } })).toThrow('metadata');
    }
    await expect(engine.execute(config, { ...mapping, headers: { token: '{{MISSING}}' } }, {}))
      .rejects.toThrow('MISSING');
    expect(() => validateGrpcSettings({ ...config, authConfig: { cert: 'invalid' } })).toThrow('private key');
    expect(() => validateGrpcSettings({ ...config, authConfig: { cert: '{{CERT}}' } })).toThrow('private key');
    expect(() => validateGrpcSettings({ ...config, authConfig: { cert: '{{CERT}}', key: '{{KEY}}' } })).not.toThrow();
    expect(handle).not.toHaveBeenCalled();
  });

  it.each(['http://host', 'https://host:0', 'https://host/path', 'https://user@host', 'https://host?q=1'])(
    'checks the origin on save and after interpolation: %s', async baseUrl => {
      expect(validateBaseUrl(baseUrl, { type: 'GRPC', requirePublicHost: false })).toContain('HTTPS origin');
      await expect(engine.discover({ ...config, baseUrl })).rejects.toThrow('HTTPS origin');
    },
  );
});
