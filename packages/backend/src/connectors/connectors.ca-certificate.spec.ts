import { X509Certificate } from 'crypto';
import { rootCertificates } from 'tls';
import { getAdapter } from '../adapters/catalog';
import { checkAdapterEnvValues, normalizeAdapterEnvValues } from '../adapters/env-var-checks';
import { decrypt, encrypt } from '../common/crypto/encryption.util';
import { rebuildCatalogCredentials } from './catalog-env-rebuild.util';
import { classifyToolExecutionError } from './connector-error.util';
import { computeSetupState } from './connector-setup-status.util';
import { writeConnectorEnvVars } from './connector-env-write.util';
import { ConnectorsService } from './connectors.service';

const [CA, OTHER] = rootCertificates.slice(0, 2).map((pem) => new X509Certificate(pem).toString().trim());
const KEY = 'k'.repeat(48);
const URL = 'postgresql://db.example.com:5432/shop';

describe('ConnectorsService: the CA certificate of a PostgreSQL connector', () => {
  let stored: Record<string, unknown>;
  const prisma = {
    connector: {
      create: jest.fn(async ({ data }: any) => data),
      findUnique: jest.fn(async () => stored),
      update: jest.fn(async ({ data }: any) => ({ ...stored, ...data })),
    },
  };
  const databaseEngine = { testConnection: jest.fn() };
  const service = new ConnectorsService(
    prisma as any,
    { get: () => KEY } as any,
    {} as any,
    {} as any,
    {} as any,
    databaseEngine as any,
    {} as any,
  );
  const storedAuth = (auth: Record<string, unknown>) => encrypt(JSON.stringify(auth), KEY);
  const authOf = (data: any) => JSON.parse(decrypt(data.authConfig, KEY));
  const updated = () => prisma.connector.update.mock.calls[0][0].data as any;
  const refusal = (reason: string) => ({
    response: { code: 'invalid_values', reason, fields: { caCertificate: expect.any(String) } },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    stored = {
      id: 'c1',
      type: 'DATABASE',
      baseUrl: URL,
      authConfig: storedAuth({ username: 'app', password: 's3cret', caCertificate: CA }),
      config: null,
    };
  });

  it('create stores it encrypted with the credentials, and nowhere else', async () => {
    await service.create('u1', 'org1', {
      name: 'Shop',
      type: 'DATABASE' as any,
      baseUrl: 'postgresql://app:s3cret@db.example.com:5432/shop',
      caCertificate: CA.replace(/\n/g, ' '),
    });
    const { data } = prisma.connector.create.mock.calls[0][0];
    expect(authOf(data)).toEqual({ username: 'app', password: 's3cret', caCertificate: CA });
    expect(data).not.toHaveProperty('caCertificate');
    expect(JSON.stringify(data)).not.toContain('BEGIN CERTIFICATE');
  });

  it('create without one stores what it did before', async () => {
    await service.create('u1', 'org1', { name: 'Shop', type: 'DATABASE' as any, baseUrl: URL });
    expect(prisma.connector.create.mock.calls[0][0].data.authConfig).toBeNull();
  });

  it('update sets, replaces and removes it, keeping the credentials', async () => {
    await service.update('c1', { caCertificate: OTHER });
    expect(authOf(updated())).toEqual({ username: 'app', password: 's3cret', caCertificate: OTHER });
    expect(updated()).not.toHaveProperty('caCertificate');

    prisma.connector.update.mockClear();
    await service.update('c1', { caCertificate: '' });
    expect(authOf(updated())).toEqual({ username: 'app', password: 's3cret' });
  });

  it('update keeps the stored one when a save does not name it', async () => {
    await service.update('c1', { name: 'Renamed' });
    expect(updated()).toEqual({ name: 'Renamed' });

    prisma.connector.update.mockClear();
    await service.update('c1', { baseUrl: 'postgresql://app:n3w@db.example.com:5432/shop' });
    expect(authOf(updated())).toEqual({ username: 'app', password: 'n3w', caCertificate: CA });

    // An API client that replaces the credentials whole.
    prisma.connector.update.mockClear();
    await service.update('c1', { authConfig: { username: 'ro', password: 'pw' } });
    expect(authOf(updated())).toEqual({ username: 'ro', password: 'pw', caCertificate: CA });
  });

  it.each([
    ['not a certificate', 'no_certificate'],
    [CA.slice(0, 300), 'unreadable'],
    [`${CA}\n-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----`, 'private_key'],
  ])('refuses %.20s on its field and saves nothing', async (text, reason) => {
    await expect(service.update('c1', { caCertificate: text })).rejects.toMatchObject(refusal(reason));
    await expect(
      service.update('c1', { authConfig: { username: 'a', password: 'b', caCertificate: text } }),
    ).rejects.toMatchObject(refusal(reason));
    await expect(
      service.create('u1', 'org1', { name: 'x', type: 'DATABASE' as any, baseUrl: URL, caCertificate: text }),
    ).rejects.toMatchObject(refusal(reason));
    expect(prisma.connector.update).not.toHaveBeenCalled();
    expect(prisma.connector.create).not.toHaveBeenCalled();
  });

  it.each([
    ['DATABASE', 'mysql://db.example.com:3306/shop'],
    ['REST', 'https://api.example.com'],
  ])('refuses one on a %s connector at %s, which would ignore it', async (type, baseUrl) => {
    await expect(
      service.create('u1', 'org1', { name: 'x', type: type as any, baseUrl, caCertificate: CA }),
    ).rejects.toMatchObject(refusal('not_postgres'));
  });

  it('the connection test passes it to the engine and returns the engine’s words', async () => {
    const message = 'The certificate could not be verified. Paste it in the "CA certificate" field of this connector.';
    databaseEngine.testConnection.mockRejectedValue(new Error(message));
    prisma.connector.findUnique.mockResolvedValueOnce({ ...stored, authType: 'CONNECTION_STRING', envVars: null, headers: null });
    const result = await service.testConnection('c1');
    expect(databaseEngine.testConnection.mock.calls[0][0].authConfig.caCertificate).toBe(CA);
    expect(result).toMatchObject({ ok: false, kind: 'error', message });
  });
});

describe('the PostgreSQL catalog connector and POSTGRES_CA_CERT', () => {
  const adapter = getAdapter('postgres')!;
  const filled = {
    POSTGRES_HOST: 'db.example.com',
    POSTGRES_PORT: '5432',
    POSTGRES_DATABASE: 'shop',
    POSTGRES_USER: 'app',
    POSTGRES_PASSWORD: 's3cret',
  };
  const auth = { username: 'app', password: 's3cret' };
  const rebuild = (storedAuthConfig: Record<string, unknown>, previousEnvVars: Record<string, string>, nextEnvVars: Record<string, string>) =>
    rebuildCatalogCredentials({
      adapter,
      connectorAuthType: 'CONNECTION_STRING',
      storedAuthConfig,
      storedBaseUrl: 'postgres://db.example.com:5432/shop',
      storedHeaders: null,
      previousEnvVars,
      nextEnvVars,
    });
  const setup = (authConfig: unknown, envVars: Record<string, string>) =>
    computeSetupState({
      authType: 'CONNECTION_STRING',
      authConfig,
      baseUrl: 'postgres://db.example.com:5432/shop',
      envVars,
      config: { adapterSlug: 'postgres' },
    });

  it('checks and cleans the variable like the field', () => {
    expect(checkAdapterEnvValues(adapter, { ...filled, POSTGRES_CA_CERT: 'nope' })).toEqual({
      POSTGRES_CA_CERT: expect.stringContaining('not a PEM certificate'),
    });
    expect(checkAdapterEnvValues(adapter, { ...filled, POSTGRES_CA_CERT: '' })).toEqual({});
    const pasted = normalizeAdapterEnvValues(adapter, { ...filled, POSTGRES_CA_CERT: CA.replace(/\n/g, '') });
    expect(pasted.POSTGRES_CA_CERT).toBe(CA);
    expect(checkAdapterEnvValues(adapter, pasted)).toEqual({});
  });

  it('a connector installed before the variable existed stays ready when another variable is edited', () => {
    const next = { ...filled, POSTGRES_PASSWORD: 'n3w' };
    const result = rebuild(auth, filled, next);
    expect(result.authConfig).toEqual({ username: 'app', password: 'n3w', caCertificate: '' });
    expect(result.missing).toEqual([]);
    expect(setup(result.authConfig, next)).toEqual({ status: 'ready', missing: [] });
    // And on the edit after that.
    const again = rebuild(result.authConfig!, next, next);
    expect(again.authConfig).toBeUndefined();
    expect(again.missing).toEqual([]);
  });

  it('a connector installed without values is ready once the required ones are filled in', () => {
    const templates = adapter.connector.authConfig as Record<string, unknown>;
    const result = rebuild(templates, {}, filled);
    expect(result.authConfig).toEqual({ ...auth, caCertificate: '' });
    expect(setup(result.authConfig, filled).status).toBe('ready');
  });

  it('the variable reaches the credentials, and an authConfig certificate set by API survives other edits', () => {
    expect(rebuild(auth, filled, { ...filled, POSTGRES_CA_CERT: CA }).authConfig).toEqual({ ...auth, caCertificate: CA });
    expect(rebuild({ ...auth, caCertificate: CA }, filled, { ...filled, POSTGRES_PASSWORD: 'n3w' }).authConfig).toEqual({
      username: 'app',
      password: 'n3w',
      caCertificate: CA,
    });
  });

  it('the placeholder of an OAuth token stays one', () => {
    const result = rebuildCatalogCredentials({
      adapter: {
        connector: { baseUrl: 'https://api.example.com', authType: 'OAUTH2', authConfig: { clientId: '{{A_ID}}', refreshToken: '{{A_REFRESH}}' } },
        requiredEnvVars: ['A_ID'],
        optionalEnvVars: ['A_REFRESH'],
      },
      connectorAuthType: 'OAUTH2',
      storedAuthConfig: { clientId: 'a', refreshToken: '{{A_REFRESH}}' },
      storedBaseUrl: 'https://api.example.com',
      storedHeaders: null,
      previousEnvVars: { A_ID: 'a' },
      nextEnvVars: { A_ID: 'b' },
    });
    expect(result.authConfig).toEqual({ clientId: 'b', refreshToken: '{{A_REFRESH}}' });
  });

  it('the variables editor refuses a malformed one on its field', async () => {
    const update = jest.fn();
    await expect(
      writeConnectorEnvVars(
        { connectorsService: { update }, mcpServer: { reloadConnectorTools: jest.fn() }, encryptionKey: KEY },
        { id: 'c1', type: 'DATABASE', authType: 'CONNECTION_STRING', baseUrl: URL, authConfig: null, headers: null, envVars: filled, config: { adapterSlug: 'postgres' } } as any,
        { ...filled, POSTGRES_CA_CERT: 'nope' },
      ),
    ).rejects.toMatchObject({ response: { code: 'invalid_values', fields: { POSTGRES_CA_CERT: expect.any(String) } } });
    expect(update).not.toHaveBeenCalled();
  });
});

it('a failed tool call points at the field, not at the address', () => {
  const r = classifyToolExecutionError({
    message: 'The PostgreSQL server\'s certificate could not be verified (SELF_SIGNED_CERT_IN_CHAIN). Paste it in the "CA certificate" field of this connector.',
  });
  expect(r.kind).toBe('error');
  expect(r.hint).toContain('"CA certificate" field');
  expect(r.hint).not.toMatch(/base URL/i);
});
