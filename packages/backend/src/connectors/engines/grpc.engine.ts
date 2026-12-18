import { Client, credentials, Metadata, ServiceError, status } from '@grpc/grpc-js';
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { DeploymentService } from '../../common/deployment.service';
import { engineLogSecrets, LOG_MASK } from '../../common/log-safe-url.util';
import { toolMaxResponseBytes } from '../../common/response-size-limit';
import { isCredentialHeaderName, redactSecretLiterals } from '../../common/secret-literals.util';
import { resolveSafeOutboundHost } from '../../common/ssrf.util';
import { assertNoUnresolvedPlaceholders } from '../../common/unresolved-placeholders.util';
import { isGrpcOrigin } from '../base-url.util';
import { grpcCodec } from '../parsers/grpc-codec';
import { parseGrpcDescriptors } from '../parsers/grpc.parser';
import { ConnectorEngineConfig, GrpcEndpointMapping } from './engine-types';
import { reflectGrpcServices } from './grpc-reflection';
import { DEFAULT_TOOL_TIMEOUT_MS, toolResponseLimitBytes, toolTimeoutMs } from './request-limits.util';

// Repeated empty messages can expand far beyond their size on the wire.
const DEFAULT_GRPC_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_CODECS = 16;
const RESERVED = new Set([
  'connection', 'content-length', 'content-type', 'host', 'keep-alive', 'proxy-connection',
  'te', 'transfer-encoding', 'upgrade', 'user-agent',
]);

function callMetadata(...sources: (Record<string, string> | undefined)[]): Metadata {
  const metadata = new Metadata();
  for (const source of sources) {
    if (source === undefined) continue;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error('Use a key-value object for gRPC metadata.');
    }
    for (const [name, value] of Object.entries(source)) {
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

function callError(error: ServiceError, config: ConnectorEngineConfig, metadata: Metadata): Error {
  // The server can echo a credential, including just the token from a header.
  // Redact before truncating so a secret crossing the cutoff is not exposed.
  const secrets = engineLogSecrets(config);
  for (const [name, value] of Object.entries(metadata.getMap())) {
    if (typeof value !== 'string') continue;
    if (value.length >= 6) secrets.push(value);
    if (isCredentialHeaderName(name)) secrets.push(value.trim().replace(/^\S+\s+/, ''));
  }
  let details = redactSecretLiterals(error.details ?? '', secrets, { marker: LOG_MASK });
  // The generic redactor skips values below six characters to avoid masking
  // ordinary words. Explicit credentials must stay private even when short.
  for (const secret of new Set(secrets)) {
    if (secret && secret.length < 6) details = details.replaceAll(secret, LOG_MASK);
  }
  details = details.replace(/\s+/g, ' ').trim().slice(0, 300);
  const reason = status[error.code] ?? 'UNKNOWN';
  return new Error(`gRPC call failed (${reason}).${details ? ' ' + details : ''}`);
}

/** Check stored definitions and metadata before a tool is saved or restored from JSON. */
export function validateGrpcMapping(mapping: GrpcEndpointMapping): void {
  grpcCodec(mapping);
  callMetadata(mapping.headers);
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
  callMetadata(config.headers ?? undefined);
  const settings = tlsSettings(config);
  if (!Object.values(settings).some(value => typeof value === 'string' && value.includes('{{'))) {
    channelCredentials(settings);
  }
}

@Injectable()
export class GrpcEngine {
  private readonly codecs = new Map<string, ReturnType<typeof grpcCodec>>();

  constructor(private readonly deployment: DeploymentService) {}

  private codec(mapping: GrpcEndpointMapping) {
    // The database and interpolation return fresh mappings. Key only the wire
    // definition, so a re-import invalidates it and we never cache credentials.
    const key = createHash('sha256')
      .update(JSON.stringify([mapping.method, mapping.path, mapping.grpc]))
      .digest('hex');
    const cached = this.codecs.get(key);
    const codec = cached ?? grpcCodec(mapping);
    if (cached) this.codecs.delete(key);
    this.codecs.set(key, codec);
    if (this.codecs.size > MAX_CACHED_CODECS) {
      const oldest = this.codecs.keys().next().value;
      if (oldest !== undefined) this.codecs.delete(oldest);
    }
    return codec;
  }

  private async withClient<T>(
    config: ConnectorEngineConfig,
    mapping: GrpcEndpointMapping | undefined,
    run: (client: Client, metadata: Metadata) => Promise<T>,
  ): Promise<T> {
    const headers = mapping?.headers;
    assertNoUnresolvedPlaceholders(config);
    assertNoUnresolvedPlaceholders({ headers });
    const url = URL.parse(config.baseUrl);
    if (!url || !isGrpcOrigin(url)) throw new Error('Use an HTTPS origin for the gRPC server.');
    const metadata = callMetadata(config.headers ?? undefined, headers);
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
      'grpc.max_receive_message_length': mapping
        ? toolResponseLimitBytes(mapping.maxResponseBytes, process.env, DEFAULT_GRPC_RESPONSE_BYTES)
        : toolMaxResponseBytes(),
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
    const codec = this.codec(mapping);
    const request = codec.serialize(params);
    const deadline = Date.now() + toolTimeoutMs(mapping.timeoutMs);
    const response = await this.withClient(config, mapping, (client, metadata) =>
      new Promise<Buffer>((resolve, reject) => {
        client.makeUnaryRequest<Buffer, Buffer>(
          mapping.path, bytes => bytes, bytes => bytes, request, metadata, { deadline },
          (error, bytes) => {
            if (error) reject(callError(error, config, metadata));
            else if (!bytes) reject(new Error('The gRPC server returned no message.'));
            else resolve(bytes);
          },
        );
      }),
    );
    return codec.deserialize(response);
  }
}
