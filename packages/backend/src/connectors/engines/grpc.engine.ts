import { Client, credentials, Metadata, status } from '@grpc/grpc-js';
import { Injectable } from '@nestjs/common';
import { isIPv6 } from 'node:net';
import { DeploymentService } from '../../common/deployment.service';
import { toolMaxResponseBytes } from '../../common/response-size-limit';
import { resolveSafeOutboundHost } from '../../common/ssrf.util';
import { assertNoUnresolvedPlaceholders } from '../../common/unresolved-placeholders.util';
import { isGrpcOrigin } from '../base-url.util';
import { grpcCodec, parseGrpcDescriptors } from '../parsers/grpc.parser';
import { ConnectorEngineConfig, GrpcEndpointMapping } from './engine-types';
import { reflectGrpcServices } from './grpc-reflection';
import { DEFAULT_TOOL_TIMEOUT_MS, toolTimeoutMs } from './request-limits.util';

const RESERVED = new Set([
  'connection', 'content-length', 'content-type', 'host', 'keep-alive', 'proxy-connection',
  'te', 'transfer-encoding', 'upgrade', 'user-agent',
]);

function callMetadata(...sources: (Record<string, string> | undefined)[]): Metadata {
  const metadata = new Metadata();
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) {
      const key = name.toLowerCase();
      if (!/^[a-z0-9_.-]+$/.test(key) || key.endsWith('-bin') || key.startsWith('grpc-') || RESERVED.has(key)) {
        throw new Error('Use a non-reserved gRPC text metadata key.');
      }
      if (typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) {
        throw new Error('gRPC metadata values must be printable ASCII text.');
      }
      // Metadata keys are case insensitive. A tool can override a connector default.
      metadata.set(key, value);
    }
  }
  return metadata;
}

function tlsSettings({ authType, authConfig }: ConnectorEngineConfig) {
  if (authType === 'NONE') return {};
  if (authType !== 'CERTIFICATE') throw new Error('Use TLS certificates or no client certificate for gRPC.');
  const { ca, cert, key } = authConfig ?? {};
  if ((!ca && !cert) || !!cert !== !!key) {
    throw new Error('Provide a CA certificate or a matching gRPC client certificate and private key.');
  }
  return { ca, cert, key };
}

function channelCredentials({ ca, cert, key }: ReturnType<typeof tlsSettings>) {
  function pem(value: unknown) {
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string' || !value.trim().startsWith('-----BEGIN ')) throw new Error();
    return Buffer.from(value);
  }
  try {
    return credentials.createSsl(pem(ca), pem(key), pem(cert));
  } catch {
    throw new Error('Invalid gRPC TLS settings. Check the PEM certificates and private key.');
  }
}

/** Check settings on save and again with resolved variables when opening the channel. */
export function validateGrpcSettings(config: ConnectorEngineConfig): void {
  callMetadata(config.headers);
  const settings = tlsSettings(config);
  if (!Object.values(settings).some(value => typeof value === 'string' && value.includes('{{'))) {
    channelCredentials(settings);
  }
}

@Injectable()
export class GrpcEngine {
  constructor(private readonly deployment: DeploymentService) {}

  private async withClient<T>(
    config: ConnectorEngineConfig,
    headers: Record<string, string> | undefined,
    run: (client: Client, metadata: Metadata) => Promise<T>,
  ): Promise<T> {
    assertNoUnresolvedPlaceholders(config);
    assertNoUnresolvedPlaceholders({ headers });
    const url = URL.parse(config.baseUrl);
    if (!url || !isGrpcOrigin(url)) throw new Error('Use an HTTPS origin for the gRPC server.');
    const metadata = callMetadata(config.headers, headers);
    const tls = channelCredentials(tlsSettings(config));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await resolveSafeOutboundHost(host, process.env, {
      skipAllowlists: this.deployment.isCloud(),
    });
    // Dial the checked IP, retaining the original authority for HTTP/2 and
    // certificate verification. Only an allowlisted host needs DNS at dial time.
    const pinned = addresses?.find(a => a.family === 4) ?? addresses?.[0];
    const address = pinned?.address ?? host;
    const target = (isIPv6(address) ? '[' + address + ']' : address) + ':' + (url.port || '443');
    const client = new Client('dns:' + target, tls, {
      'grpc.default_authority': url.host,
      'grpc.ssl_target_name_override': host,
      'grpc.enable_http_proxy': 0,
      'grpc.enable_retries': 0,
      'grpc.service_config_disable_resolution': 1,
      'grpc.use_local_subchannel_pool': 1,
      'grpc.max_receive_message_length': toolMaxResponseBytes(),
    });
    try {
      return await run(client, metadata);
    } finally {
      client.close();
    }
  }

  async testConnection(config: ConnectorEngineConfig): Promise<void> {
    // Reflection is optional, and no application method is safe to assume read-only.
    await this.withClient(config, undefined, client => new Promise<void>((resolve, reject) => {
      client.waitForReady(Date.now() + 10_000, error => {
        if (error) reject(new Error('Could not establish a gRPC channel. Check the server address and TLS certificates.'));
        else resolve();
      });
    }));
  }

  async discover(config: ConnectorEngineConfig) {
    const deadline = new Date(Date.now() + DEFAULT_TOOL_TIMEOUT_MS);
    const schema = await this.withClient(config, undefined, (client, metadata) =>
      reflectGrpcServices(client, metadata, deadline),
    );
    return parseGrpcDescriptors(schema.files, schema.services);
  }

  async execute(config: ConnectorEngineConfig, mapping: GrpcEndpointMapping, params: Record<string, unknown>) {
    const codec = grpcCodec(mapping);
    const request = codec.serialize(params);
    const deadline = Date.now() + toolTimeoutMs(mapping.timeoutMs);
    const response = await this.withClient(config, mapping.headers, (client, metadata) =>
      new Promise<Buffer>((resolve, reject) => {
        client.makeUnaryRequest<Buffer, Buffer>(
          mapping.path, bytes => bytes, bytes => bytes, request, metadata, { deadline },
          (error, bytes) => {
            // Server-supplied details and trailers can echo request credentials.
            if (error) reject(new Error('gRPC call failed (' + (status[error.code] ?? 'UNKNOWN') + ').'));
            else if (!bytes) reject(new Error('The gRPC server returned no message.'));
            else resolve(bytes);
          },
        );
      }),
    );
    return codec.deserialize(response);
  }
}
