import { promises as dnsPromises } from 'dns';
import { Pool } from 'pg';
import { MongoClient } from 'mongodb';
import * as mysql from 'mysql2/promise';
import { DatabaseEngine } from './database.engine';
import { SsrfBlockedError } from '../../common/ssrf.util';

const mockQuery = jest.fn();
jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => ({
    query: mockQuery,
    connect: jest.fn().mockResolvedValue({ query: mockQuery, release: jest.fn() }),
    end: jest.fn(),
  })),
}));

jest.mock('mysql2/promise', () => ({
  createConnection: jest.fn().mockResolvedValue({
    query: jest.fn().mockResolvedValue([[{ ok: 1 }]]),
    execute: jest.fn(),
    end: jest.fn(),
  }),
}));

jest.mock('mongodb', () => ({
  MongoClient: jest.fn().mockImplementation(() => ({
    connect: jest.fn(),
    close: jest.fn(),
    db: () => ({
      command: jest.fn(),
      collection: () => ({ find: () => ({ limit: () => ({ toArray: jest.fn().mockResolvedValue([]) }) }) }),
    }),
  })),
}));

/**
 * On AnythingMCP Cloud the host named in a connection string is the one the
 * outbound policy checks, so options that make the driver connect elsewhere
 * (pg `host`/`hostaddr`, mysql2 `socketPath`, a missing host, a Unix socket,
 * the targets of a mongodb+srv record) or authenticate from the server's
 * environment (MONGODB-AWS, MONGODB-OIDC) are refused or checked there.
 * Self-hosted instances keep them.
 */
describe('DatabaseEngine — connection hosts on Cloud', () => {
  const engine = new DatabaseEngine();
  const sql = { method: 'query', path: '${q}' };
  const mongoQuery = { q: '{"collection":"c"}' };
  const cfg = (baseUrl: string) => ({ baseUrl, authType: 'NONE' });

  let resolveSrv: jest.SpyInstance;
  let lookup: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [{ ok: 1 }], rowCount: 1 });
    resolveSrv = jest.spyOn(dnsPromises, 'resolveSrv');
    lookup = jest.spyOn(dnsPromises, 'lookup');
  });
  afterEach(() => {
    resolveSrv.mockRestore();
    lookup.mockRestore();
    delete process.env.DEPLOYMENT_MODE;
    delete process.env.SSRF_GUARD;
  });

  describe('cloud', () => {
    beforeEach(() => {
      process.env.DEPLOYMENT_MODE = 'cloud';
    });

    it.each([
      'postgres://u:p@db.example.com:5432/app?host=10.0.0.5',
      'postgres://u:p@db.example.com:5432/app?sslmode=require&host=%2Fvar%2Frun%2Fpostgresql',
      'postgres://u:p@db.example.com:5432/app?hostaddr=10.0.0.5',
      'postgres://u:p@db.example.com:5432/app?ho%73t=10.0.0.5',
      // The URL parser in pg drops tabs and line breaks: this is `host` to it.
      'postgres://u:p@db.example.com:5432/app?h\tost=10.0.0.5',
      'postgres://u:p@db.example.com:5432/app?sslmode=require&ho\r\nst=10.0.0.5',
      'postgres://u:p@db.example.com:5432/my app?h\tost=10.0.0.5',
    ])('refuses pg host overrides: %s', async (url) => {
      await expect(engine.execute(cfg(url), sql, { q: 'SELECT 1' })).rejects.toBeInstanceOf(SsrfBlockedError);
      await expect(engine.testConnection(cfg(url))).rejects.toThrow('not supported on AnythingMCP Cloud');
      expect(Pool).not.toHaveBeenCalled();
    });

    it.each([
      ['no host', 'postgres:///app'],
      ['no host after credentials', 'postgres://u:p@/app'],
      ['a Unix socket as host', 'postgres://%2Fvar%2Frun%2Fpostgresql/app'],
      ['the socket: scheme', 'socket://db.example.com/var/run/postgresql'],
      ['no scheme', '/var/run/postgresql app'],
      ['mysql without a host', 'mysql://u:p@/app'],
    ])('refuses %s', async (_label, url) => {
      await expect(engine.execute(cfg(url), sql, { q: 'SELECT 1' })).rejects.toBeInstanceOf(SsrfBlockedError);
      expect(Pool).not.toHaveBeenCalled();
      expect(mysql.createConnection).not.toHaveBeenCalled();
    });

    it('refuses mysql2 socketPath', async () => {
      const url = 'mysql://u:p@db.example.com:3306/app?socketPath=%2Fvar%2Frun%2Fmysqld%2Fmysqld.sock';
      await expect(engine.execute(cfg(url), sql, { q: 'SELECT 1' })).rejects.toThrow('socketPath');
      await expect(engine.testConnection(cfg('mariadb://db.example.com/app?SOCKETPATH=/tmp/s'))).rejects.toBeInstanceOf(
        SsrfBlockedError,
      );
      expect(mysql.createConnection).not.toHaveBeenCalled();
    });

    it('refuses mysql2 socketPath with a tab in its name', async () => {
      const url = 'mysql://u:p@db.example.com:3306/app?socket\tPath=/tmp/s';
      await expect(engine.testConnection(cfg(url))).rejects.toThrow('socketPath');
      expect(mysql.createConnection).not.toHaveBeenCalled();
    });

    it.each([
      'MONGODB-AWS',
      'MONGODB-OIDC',
      'mongodb-oidc',
      // The driver drops these characters before it reads the value...
      'MONGODB-\tAWS',
      'MONGODB-AWS\x01',
      // ...and matches the value as a regular expression.
      'AWS',
      'OIDC',
      'MONGODB',
      'MONGODB.AWS',
      'GSSAPI',
    ])('refuses MongoDB authMechanism %s', async (mech) => {
      const url = `mongodb://db.example.com:27017/app?authSource=%24external&authMechanism=${mech}`;
      await expect(engine.execute(cfg(url), sql, mongoQuery)).rejects.toThrow('reads credentials from the server');
      await expect(engine.testConnection(cfg(url.replace('authMechanism', 'AUTHMECHANISM')))).rejects.toBeInstanceOf(
        SsrfBlockedError,
      );
      expect(MongoClient).not.toHaveBeenCalled();
    });

    it.each(['DEFAULT', 'SCRAM-SHA-1', 'scram-sha-256', 'PLAIN', 'MONGODB-X509'])(
      'accepts MongoDB authMechanism %s',
      async (mech) => {
        await engine.testConnection(cfg(`mongodb://u:p@db.example.com:27017/app?authMechanism=${mech}`));
        expect(MongoClient).toHaveBeenCalledTimes(1);
      },
    );

    it('gives the driver the string it checked, without tabs and line breaks', async () => {
      await engine.testConnection(cfg('mongodb://u:p@db.example.com:27017\n/app?retryWrites=\ttrue\n'));
      expect((MongoClient as unknown as jest.Mock).mock.calls[0][0]).toBe(
        'mongodb://u:p@db.example.com:27017/app?retryWrites=true',
      );
    });

    it('accepts ordinary connection strings', async () => {
      await engine.execute(cfg('postgresql://u:p@db.example.com:5432/app?sslmode=require'), sql, { q: 'SELECT 1' });
      expect(Pool).toHaveBeenCalledTimes(1);
      await engine.execute(cfg('mysql://u:p@db.example.com:3306/app?ssl={"rejectUnauthorized":true}'), sql, { q: 'SELECT 1' });
      expect(mysql.createConnection).toHaveBeenCalledTimes(1);
      await engine.execute(cfg('mongodb://u:p@db.example.com:27017/app?authMechanism=SCRAM-SHA-256'), sql, mongoQuery);
      expect(MongoClient).toHaveBeenCalledTimes(1);
    });

    describe('with the outbound guard on', () => {
      beforeEach(() => {
        process.env.SSRF_GUARD = 'enabled';
      });

      it('checks every target of a mongodb+srv record and refuses a private one', async () => {
        resolveSrv.mockResolvedValue([
          { name: 'a.cluster.example.com', port: 27017, priority: 0, weight: 0 },
          { name: 'b.cluster.example.com', port: 27017, priority: 0, weight: 0 },
        ]);
        lookup.mockImplementation(async (host: string) =>
          host === 'b.cluster.example.com' ? [{ address: '10.0.0.7', family: 4 }] : [{ address: '93.184.216.34', family: 4 }],
        );
        await expect(
          engine.execute(cfg('mongodb+srv://u:p@cluster.example.com/app'), sql, mongoQuery),
        ).rejects.toThrow("'b.cluster.example.com'");
        expect(resolveSrv).toHaveBeenCalledWith('_mongodb._tcp.cluster.example.com');
        expect(MongoClient).not.toHaveBeenCalled();
      });

      it('connects when every SRV target is public, using srvServiceName', async () => {
        resolveSrv.mockResolvedValue([{ name: 'a.cluster.example.com', port: 27017, priority: 0, weight: 0 }]);
        lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
        await engine.testConnection(cfg('mongodb+srv://u:p@cluster.example.com/app?srvServiceName=custom'));
        expect(resolveSrv).toHaveBeenCalledWith('_custom._tcp.cluster.example.com');
        expect(lookup).toHaveBeenCalledWith('a.cluster.example.com', { all: true });
        expect(lookup).not.toHaveBeenCalledWith('cluster.example.com', expect.anything());
        expect(MongoClient).toHaveBeenCalledTimes(1);
      });

      it('refuses a mongodb+srv host without an SRV record', async () => {
        resolveSrv.mockRejectedValue(Object.assign(new Error('queryNotFound'), { code: 'ENOTFOUND' }));
        await expect(engine.testConnection(cfg('mongodb+srv://cluster.example.com/app'))).rejects.toThrow(
          'no DNS SRV record',
        );
        expect(MongoClient).not.toHaveBeenCalled();
      });

      it.each(['proxyHost', 'proxy\tHost'])('checks a MongoDB proxyHost like a host: %j', async (name) => {
        await expect(
          engine.testConnection(cfg(`mongodb://93.184.216.34:27017/app?${name}=10.0.0.9&proxyPort=1080`)),
        ).rejects.toBeInstanceOf(SsrfBlockedError);
        expect(MongoClient).not.toHaveBeenCalled();
      });
    });
  });

  // The driver reads the host list up to the first `/` or `?`, past a `#`.
  describe.each(['cloud', 'self-hosted'])('a # in the address of a MongoDB string (%s)', (mode) => {
    it.each([
      'mongodb://db.example.com#,10.0.0.5:6379/app',
      'mongodb://db.example.com#/app?authMechanism=MONGODB-AWS',
      'mongodb://u:p#x@db.example.com/app',
    ])('is refused: %s', async (url) => {
      process.env.DEPLOYMENT_MODE = mode;
      await expect(engine.testConnection(cfg(url))).rejects.toThrow('Write it as %23');
      await expect(engine.execute(cfg(url), sql, mongoQuery)).rejects.toBeInstanceOf(SsrfBlockedError);
      expect(MongoClient).not.toHaveBeenCalled();
    });

    it('is accepted when escaped, or after the address', async () => {
      process.env.DEPLOYMENT_MODE = mode;
      await engine.testConnection(cfg('mongodb://u:p%23x@db.example.com/app'));
      await engine.testConnection(cfg('mongodb://u:p@db.example.com/app#note'));
      expect(MongoClient).toHaveBeenCalledTimes(2);
    });
  });

  describe('self-hosted', () => {
    it('passes the connection string on as it was typed', async () => {
      const url = 'postgres://u:p@db.example.com/app?h\tost=/tmp\n';
      await engine.execute(cfg(url), sql, { q: 'SELECT 1' });
      expect((Pool as unknown as jest.Mock).mock.calls[0][0].connectionString).toBe(url);
    });

    it('keeps pg host, mysql2 socketPath and MongoDB environment authentication', async () => {
      await engine.execute(cfg('postgres://u:p@db.example.com/app?host=%2Fvar%2Frun%2Fpostgresql'), sql, { q: 'SELECT 1' });
      expect(Pool).toHaveBeenCalledTimes(1);
      await engine.execute(cfg('mysql://u:p@db.example.com/app?socketPath=/tmp/mysql.sock'), sql, { q: 'SELECT 1' });
      expect(mysql.createConnection).toHaveBeenCalledTimes(1);
      await engine.execute(cfg('mongodb://db.example.com/app?authMechanism=MONGODB-AWS'), sql, mongoQuery);
      expect(MongoClient).toHaveBeenCalledTimes(1);
      expect(resolveSrv).not.toHaveBeenCalled();
    });
  });
});
