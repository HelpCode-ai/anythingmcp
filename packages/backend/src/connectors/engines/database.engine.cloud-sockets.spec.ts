import type { LookupAddress, LookupOptions } from 'dns';
import type { AddressInfo, Server, Socket } from 'net';
import { BSON } from 'mongodb';
import * as guard from '../../common/guarded-sockets.util';
import { DatabaseEngine } from './database.engine';

// The module objects themselves (not import copies), so that what is replaced
// here is what the drivers and Node's own socket code call.
const dns = jest.requireActual<typeof import('dns')>('dns');
const net = jest.requireActual<typeof import('net')>('net');
const realEmit = net.Socket.prototype.emit;

/**
 * On AnythingMCP Cloud the outbound policy has to hold for the address a
 * driver really connects to, not only for the one the connection string named
 * when it was checked. Two ways to get another one, both with the real
 * drivers here:
 *
 * - the host name answers with a public address for the check and with an
 *   internal one a moment later, when the driver looks it up again;
 * - the database server itself tells the driver to go on elsewhere (SQL Server
 *   routing, MongoDB replica set members, Oracle redirect).
 */
describe('DatabaseEngine — sockets on Cloud', () => {
  const engine = new DatabaseEngine();
  const PUBLIC = { address: '93.184.215.14', family: 4 };
  const LOOPBACK = { address: '127.0.0.1', family: 4 };
  /** Private, and nothing answers there: only the attempt matters. */
  const INTERNAL = '10.255.255.1';

  const servers: Server[] = [];
  const attempts: string[] = [];
  let promiseLookup: jest.SpyInstance;
  let callbackLookup: jest.SpyInstance;

  /** A local server that hands every connection to `onSocket`. */
  const listen = async (onSocket: (s: Socket) => void) => {
    const server = net.createServer((s) => {
      s.on('error', () => undefined);
      onSocket(s);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  };

  /** Each name lookup, by whichever API, takes the next answer; the last one stays. */
  const answerWith = (...answers: LookupAddress[]) => {
    const next = () => (answers.length > 1 ? answers.shift()! : answers[0]);
    promiseLookup.mockImplementation(async (_host: string, options?: LookupOptions) =>
      options?.all ? [next()] : next(),
    );
    callbackLookup.mockImplementation((_host: string, options: any, callback: any) => {
      const a = next();
      process.nextTick(() =>
        options?.all ? callback(null, [a]) : callback(null, a.address, a.family),
      );
    });
  };

  const run = async (baseUrl: string) => {
    const started = Date.now();
    const error = await engine
      .testConnection({ baseUrl, authType: 'NONE' })
      .then(() => undefined, (e: Error) => e);
    return { error, ms: Date.now() - started };
  };

  beforeEach(() => {
    process.env.DEPLOYMENT_MODE = 'cloud';
    process.env.SSRF_GUARD = 'enabled';
    promiseLookup = jest.spyOn(dns.promises, 'lookup');
    callbackLookup = jest.spyOn(dns, 'lookup');
    attempts.length = 0;
    // Node announces each connection right before it opens it.
    jest.spyOn(net.Socket.prototype, 'emit').mockImplementation(function (
      this: Socket,
      event: string | symbol,
      ...args: any[]
    ) {
      if (event === 'connectionAttempt') attempts.push(String(args[0]));
      return realEmit.call(this, event, ...args);
    } as any);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    delete process.env.DEPLOYMENT_MODE;
    delete process.env.SSRF_GUARD;
    delete process.env.SSRF_ALLOW_LOCALHOST;
    delete process.env.SSRF_ALLOWED_HOSTS;
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  describe('a name that answers differently the second time', () => {
    it.each([
      ['postgresql', 'postgresql://u:p@rebind.example.com:PORT/db'],
      ['postgresql, TLS', 'postgresql://u:p@rebind.example.com:PORT/db?sslmode=no-verify'],
      ['mysql', 'mysql://u:p@rebind.example.com:PORT/db'],
      ['mssql', 'mssql://u:p@rebind.example.com:PORT/db'],
      ['mongodb', 'mongodb://rebind.example.com:PORT/db'],
      ['mongodb, TLS', 'mongodb://rebind.example.com:PORT/db?tls=true'],
      ['oracle', 'oracle://u:p@rebind.example.com:PORT/svc'],
      ['hana', 'hana://u:p@rebind.example.com:PORT/'],
      ['hana, plain', 'hana://u:p@rebind.example.com:PORT/?tls=off'],
    ])('%s does not reach the internal address', async (_name, url) => {
      let reached = 0;
      const port = await listen((s) => {
        reached++;
        s.destroy();
      });
      answerWith(PUBLIC, LOOPBACK);
      const { error } = await run(url.replace('PORT', String(port)));
      expect(error).toBeDefined();
      expect(reached).toBe(0);
      expect(attempts).not.toContain('127.0.0.1');
    }, 25_000);
  });

  describe('a server that sends the driver elsewhere', () => {
    beforeEach(() => {
      // The first hop is a local server; only the second one is internal.
      process.env.SSRF_ALLOW_LOCALHOST = 'true';
      answerWith(LOOPBACK);
    });

    it('SQL Server routing', async () => {
      const packet = (type: number, body: Buffer) => {
        const head = Buffer.alloc(8);
        head[0] = type;
        head[1] = 1;
        head.writeUInt16BE(body.length + 8, 2);
        head[6] = 1;
        return Buffer.concat([head, body]);
      };
      const routing = () => {
        const name = Buffer.from(INTERNAL, 'ucs2');
        const route = Buffer.alloc(5 + name.length);
        route.writeUInt16LE(1433, 1);
        route.writeUInt16LE(INTERNAL.length, 3);
        name.copy(route, 5);
        const value = Buffer.alloc(3 + route.length + 2);
        value[0] = 20;
        value.writeUInt16LE(route.length, 1);
        route.copy(value, 3);
        const env = Buffer.concat([Buffer.from([0xe3, 0, 0]), value]);
        env.writeUInt16LE(value.length, 1);
        const prog = Buffer.from('test\0\0', 'ucs2').subarray(0, 8);
        const ackBody = Buffer.concat([
          Buffer.from([1, 0x74, 0, 0, 4, prog.length / 2]),
          prog,
          Buffer.from([16, 0, 0, 0]),
        ]);
        const ack = Buffer.concat([Buffer.from([0xad, 0, 0]), ackBody]);
        ack.writeUInt16LE(ackBody.length, 1);
        const done = Buffer.alloc(13);
        done[0] = 0xfd;
        return packet(4, Buffer.concat([ack, env, done]));
      };
      // PRELOGIN answer: version 16, encryption not supported.
      const prelogin = packet(
        4,
        Buffer.from([0, 0, 11, 0, 6, 1, 0, 17, 0, 1, 0xff, 16, 0, 0, 0, 0, 0, 2]),
      );
      const port = await listen((s) =>
        s.on('data', (d) => s.write(d[0] === 0x12 ? prelogin : routing())),
      );
      const { error } = await run(`mssql://u:p@db.example.com:${port}/db`);
      expect(error).toBeDefined();
      expect(attempts).toContain('127.0.0.1');
      expect(attempts).not.toContain(INTERNAL);
    }, 25_000);

    it('MongoDB replica set member', async () => {
      const port = await listen((s) =>
        s.on('data', (d) => {
          const hello = {
            ok: 1, isWritablePrimary: true, setName: 'rs0', setVersion: 1,
            hosts: [`db.example.com:${port}`, `${INTERNAL}:27017`],
            me: `db.example.com:${port}`, maxWireVersion: 25, minWireVersion: 0,
            maxBsonObjectSize: 16777216, maxMessageSizeBytes: 48000000, maxWriteBatchSize: 100000,
          };
          const doc = Buffer.from(BSON.serialize(hello));
          const legacy = d.readInt32LE(12) === 2004;
          const head = Buffer.alloc(16);
          const body = legacy
            ? Buffer.concat([Buffer.from([8, 0, 0, 0, ...Array(12).fill(0), 1, 0, 0, 0]), doc])
            : Buffer.concat([Buffer.from([0, 0, 0, 0, 0]), doc]);
          head.writeInt32LE(16 + body.length, 0);
          head.writeInt32LE(d.readInt32LE(4), 8);
          head.writeInt32LE(legacy ? 1 : 2013, 12);
          s.write(Buffer.concat([head, body]));
        }),
      );
      await run(`mongodb://db.example.com:${port}/db?replicaSet=rs0`);
      expect(attempts).toContain('127.0.0.1');
      expect(attempts).not.toContain(INTERNAL);
    }, 25_000);

    it('Oracle redirect', async () => {
      const port = await listen((s) =>
        s.on('data', () => {
          const address = Buffer.from(`(ADDRESS=(PROTOCOL=TCP)(HOST=${INTERNAL})(PORT=1521))`);
          const head = Buffer.alloc(10);
          head.writeUInt16BE(10 + address.length, 0);
          head[4] = 5;
          head.writeUInt16BE(address.length, 8);
          s.write(Buffer.concat([head, address]));
        }),
      );
      const { error } = await run(`oracle://u:p@db.example.com:${port}/svc`);
      expect(error).toBeDefined();
      expect(attempts).toContain('127.0.0.1');
      expect(attempts).not.toContain(INTERNAL);
    }, 25_000);
  });

  describe('when the sockets are checked', () => {
    const guardedFor = async (url = 'postgresql://u:p@db.example.com:PORT/db') => {
      const port = await listen((s) => s.destroy());
      answerWith(LOOPBACK);
      const used = jest.spyOn(guard, 'withGuardedSockets');
      const { error } = await run(url.replace('PORT', String(port)));
      expect(error).toBeDefined(); // the server hangs up
      expect(attempts).toContain('127.0.0.1');
      return used.mock.calls.length > 0;
    };

    it('on Cloud', async () => {
      process.env.SSRF_ALLOW_LOCALHOST = 'true';
      expect(await guardedFor()).toBe(true);
    });

    it('not for a host the operator allowlisted', async () => {
      process.env.SSRF_ALLOWED_HOSTS = 'db.example.com';
      expect(await guardedFor()).toBe(false);
    });

    it('not on a self-hosted instance', async () => {
      delete process.env.DEPLOYMENT_MODE;
      process.env.SSRF_ALLOW_LOCALHOST = 'true';
      expect(await guardedFor()).toBe(false);
    });
  });
});
