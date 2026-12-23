import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer, Server, Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { TLSSocket } from 'tls';
import { DatabaseEngine } from './database.engine';

/**
 * A PostgreSQL connector against a server whose certificate comes from a
 * private CA, over real TLS connections of the real pg driver.
 *
 * The server is a stand-in that speaks just enough of the protocol. With
 * RUN_POSTGRES_TLS_LIVE=1 (needs Docker) the same expectations run against a
 * real PostgreSQL in a container started for the test and removed after it.
 */
const live = process.env.RUN_POSTGRES_TLS_LIVE === '1';
const dir = mkdtempSync(join(tmpdir(), 'amcp-pg-ca-'));
const container = `amcp-pg-ca-test-${process.pid}`;
const file = (name: string) => join(dir, name);
const pem = (name: string) => readFileSync(file(name), 'utf8');

function openssl(...args: string[]) {
  execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
}

function makeCertificates() {
  // A config of our own: the defaults of the system's openssl differ.
  writeFileSync(
    file('ca.cnf'),
    '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=AnythingMCP test CA\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n',
  );
  for (const ca of ['ca', 'other-ca']) {
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', 'ca.cnf', '-keyout', `${ca}.key`, '-out', `${ca}.crt`);
  }
  // For `localhost` only, so 127.0.0.1 is a host name that does not match.
  writeFileSync(file('ext.cnf'), 'subjectAltName=DNS:localhost\nauthorityKeyIdentifier=keyid\n');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-config', 'ca.cnf', '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'server.csr');
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'ext.cnf', '-out', 'leaf.crt');
  // The whole chain, as Supabase's pooler sends it: SELF_SIGNED_CERT_IN_CHAIN.
  writeFileSync(file('server.crt'), pem('leaf.crt') + pem('ca.crt'));
}

const SSL_REQUEST = 80877103;
const message = (type: string, body: Buffer) => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const READY = message('Z', Buffer.from('I'));

/** Startup, trust authentication and an empty answer to every simple query. */
function serve(socket: Socket, tls: boolean, seen: { encrypted?: boolean }) {
  let started = false;
  let buffer = Buffer.alloc(0);
  socket.on('error', () => undefined);
  socket.on('data', function onData(chunk: Buffer) {
    buffer = Buffer.concat([buffer, chunk]);
    if (!started) {
      if (buffer.length < 8 || buffer.length < buffer.readInt32BE(0)) return;
      if (!tls && buffer.readInt32BE(4) === SSL_REQUEST) {
        socket.removeListener('data', onData);
        socket.write('S');
        serve(new TLSSocket(socket, { isServer: true, key: pem('server.key'), cert: pem('server.crt') }), true, seen);
        return;
      }
      buffer = buffer.subarray(buffer.readInt32BE(0));
      started = true;
      seen.encrypted = tls;
      socket.write(Buffer.concat([message('R', Buffer.alloc(4)), READY]));
    }
    while (buffer.length >= 5 && buffer.length > buffer.readInt32BE(1)) {
      const type = String.fromCharCode(buffer[0]);
      buffer = buffer.subarray(1 + buffer.readInt32BE(1));
      if (type === 'Q') socket.write(Buffer.concat([message('C', Buffer.from('SELECT 0\0')), READY]));
    }
  });
}

describe(`DatabaseEngine — PostgreSQL server with a private CA (${live ? 'container' : 'stand-in'})`, () => {
  const engine = new DatabaseEngine();
  const seen: { encrypted?: boolean } = {};
  let server: Server | undefined;
  let port = 0;

  beforeAll(async () => {
    makeCertificates();
    if (live) {
      const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
      docker('create', '--name', container, '-e', 'POSTGRES_PASSWORD=test', '-p', '127.0.0.1::5432', '--entrypoint', 'sh',
        'postgres:17-alpine', '-c',
        'chown -R postgres /tls && chmod 600 /tls/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.crt -c ssl_key_file=/tls/server.key');
      docker('cp', dir, `${container}:/tls`);
      docker('start', container);
      port = Number(docker('port', container, '5432').split(':').pop());
      for (let i = 0; ; i++) {
        try {
          docker('exec', container, 'pg_isready', '-h', '127.0.0.1');
          break;
        } catch (err) {
          if (i > 40 || docker('inspect', '-f', '{{.State.Running}}', container) !== 'true') throw err;
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    } else {
      server = createServer((socket) => serve(socket, false, seen));
      await new Promise<void>((resolve) => server!.listen(0, resolve));
      port = (server.address() as { port: number }).port;
    }
  }, 60_000);

  afterAll(async () => {
    if (live) execFileSync('docker', ['rm', '-f', '-v', container], { stdio: 'pipe' });
    if (server) await new Promise((resolve) => server!.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const config = (query: string, caCertificate?: string, host = 'localhost') => ({
    baseUrl: `postgresql://${host}:${port}/postgres${query}`,
    authType: 'CONNECTION_STRING',
    authConfig: { username: 'postgres', password: 'test', ...(caCertificate === undefined ? {} : { caCertificate }) },
  });
  /** Whether the connection the tool call ran on was encrypted. */
  const encrypted = async (cfg: ReturnType<typeof config>) => {
    seen.encrypted = undefined;
    const out = (await engine.execute(
      cfg,
      { method: 'query', path: '${q}' },
      { q: 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()' },
    )) as { rows: Array<{ ssl: boolean }> };
    return live ? out.rows[0].ssl : seen.encrypted;
  };

  describe('without a certificate, as before', () => {
    it.each(['?sslmode=require', '?sslmode=verify-full', '?sslmode=verify-ca', '?sslmode=prefer'])(
      'refuses the server with %s, and the error names the field',
      async (query) => {
        for (const caCertificate of [undefined, '']) {
          await expect(engine.testConnection(config(query, caCertificate))).rejects.toMatchObject({
            code: 'SELF_SIGNED_CERT_IN_CHAIN',
            message: expect.stringContaining('"CA certificate" field'),
          });
        }
        await expect(encrypted(config(query))).rejects.toMatchObject({ code: 'SELF_SIGNED_CERT_IN_CHAIN' });
      },
    );

    it('connects encrypted and unverified with sslmode=no-verify', async () => {
      await engine.testConnection(config('?sslmode=no-verify'));
      expect(await encrypted(config('?sslmode=no-verify'))).toBe(true);
    });

    it('connects unencrypted without sslmode', async () => {
      await engine.testConnection(config(''));
      expect(await encrypted(config(''))).toBe(false);
    });
  });

  describe('with the right certificate', () => {
    it.each(['', '?sslmode=require', '?sslmode=verify-full', '?sslmode=no-verify', '?sslmode=disable'])(
      'connects encrypted with "%s" in the connection string',
      async (query) => {
        await engine.testConnection(config(query, pem('ca.crt')));
        expect(await encrypted(config(query, pem('ca.crt')))).toBe(true);
      },
    );

    it('finds it in a bundle', async () => {
      await engine.testConnection(config('', pem('other-ca.crt') + pem('ca.crt')));
    });

    it('still checks the host name, except with libpq semantics', async () => {
      await expect(engine.testConnection(config('', pem('ca.crt'), '127.0.0.1'))).rejects.toMatchObject({
        code: 'ERR_TLS_CERT_ALTNAME_INVALID',
      });
      await engine.testConnection(config('?uselibpqcompat=true&sslmode=verify-ca', pem('ca.crt'), '127.0.0.1'));
    });
  });

  it.each(['', '?sslmode=require', '?sslmode=no-verify'])(
    'refuses the server with a certificate of another CA ("%s")',
    async (query) => {
      const wrong = config(query, pem('other-ca.crt'));
      await expect(engine.testConnection(wrong)).rejects.toThrow(/not signed by the certificate in the "CA certificate" field/);
      await expect(encrypted(wrong)).rejects.toThrow(/not signed by the certificate in the "CA certificate" field/);
    },
  );
});
