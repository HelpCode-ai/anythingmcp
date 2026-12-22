import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { MongoClient } from 'mongodb';
import { DatabaseEngine, maskSqlForReadOnlyCheck } from './database.engine';
import * as mongoAdapter from '../../adapters/intl/mongodb.json';

// Mock pg — use factory functions to avoid hoisting issues
const mockQuery = jest.fn();
const mockEnd = jest.fn();
// Statements a read-only call wraps around the caller's SQL on its client.
const mockTxStatements: string[] = [];
const mockRelease = jest.fn();
jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => ({
    query: mockQuery,
    end: mockEnd,
    connect: () =>
      Promise.resolve({
        query: (sql: string, values?: unknown[]) => {
          if (/^(BEGIN|ROLLBACK)/.test(sql)) {
            mockTxStatements.push(sql);
            return Promise.resolve({});
          }
          return values === undefined ? mockQuery(sql) : mockQuery(sql, values);
        },
        release: mockRelease,
      }),
  })),
}));

// Mock mssql — return lazy reference
const mockMssqlQuery = jest.fn();
const mockMssqlBegin = jest.fn().mockResolvedValue(undefined);
const mockMssqlRollback = jest.fn().mockResolvedValue(undefined);
jest.mock('mssql', () => ({
  ConnectionPool: jest.fn().mockImplementation(() => ({
    connect: jest.fn().mockResolvedValue(undefined),
    request: () => ({ query: mockMssqlQuery, input: jest.fn() }),
    close: jest.fn().mockResolvedValue(undefined),
  })),
  Transaction: jest.fn().mockImplementation(() => ({
    begin: mockMssqlBegin,
    rollback: mockMssqlRollback,
  })),
  Request: jest.fn().mockImplementation(() => ({ query: mockMssqlQuery, input: jest.fn() })),
}));

// Mock mysql2 — a read-only call wraps the statement in a read-only transaction.
const mockMysqlQuery = jest.fn();
const mockMysqlExecute = jest.fn();
jest.mock('mysql2/promise', () => ({
  createConnection: jest.fn().mockImplementation(() =>
    Promise.resolve({
      query: (arg: unknown) =>
        typeof arg === 'string' ? Promise.resolve([[]]) : mockMysqlQuery(arg),
      execute: mockMysqlExecute,
      end: jest.fn().mockResolvedValue(undefined),
    }),
  ),
}));

// Mock mongodb
const mockToArray = jest.fn();
const mockLimit = jest.fn().mockReturnValue({ toArray: mockToArray });
const mockSort = jest.fn().mockReturnValue({ limit: mockLimit });
const mockFind = jest.fn().mockReturnValue({ sort: mockSort, limit: mockLimit });
const mockCollection = jest.fn().mockReturnValue({ find: mockFind });
const mockDb = jest.fn().mockReturnValue({ collection: mockCollection });
const mockConnect = jest.fn();
const mockClose = jest.fn();
jest.mock('mongodb', () => ({
  MongoClient: jest.fn().mockImplementation(() => ({
    connect: mockConnect,
    db: mockDb,
    close: mockClose,
  })),
}));

describe('DatabaseEngine', () => {
  let engine: DatabaseEngine;

  beforeEach(() => {
    engine = new DatabaseEngine();
    jest.clearAllMocks();
    mockTxStatements.length = 0;
    mockMssqlBegin.mockResolvedValue(undefined);
    mockMssqlRollback.mockResolvedValue(undefined);
    // Re-set default mock chain
    mockFind.mockReturnValue({ sort: mockSort, limit: mockLimit });
    mockSort.mockReturnValue({ limit: mockLimit });
    mockLimit.mockReturnValue({ toArray: mockToArray });
  });

  describe('static response mode', () => {
    it('should return static response without DB execution', async () => {
      const result = await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'static', path: '', staticResponse: 'Example: SELECT * FROM users' },
        {},
      );
      expect(result).toEqual({ text: 'Example: SELECT * FROM users' });
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  describe('SQL validation (validateQuery)', () => {
    it('should allow SELECT queries', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM users' },
        {},
      );
      expect(mockQuery).toHaveBeenCalledWith('SELECT * FROM users');
    });

    it('should block INSERT queries', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: 'INSERT INTO users VALUES (1)' },
          {},
        ),
      ).rejects.toThrow('Only SELECT queries are allowed');
    });

    it('should block UPDATE queries', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: 'UPDATE users SET name = \'x\'' },
          {},
        ),
      ).rejects.toThrow('Only SELECT queries are allowed');
    });

    it('should block DELETE queries', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: 'DELETE FROM users' },
          {},
        ),
      ).rejects.toThrow('Only SELECT queries are allowed');
    });

    it('should block DROP queries', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: 'DROP TABLE users' },
          {},
        ),
      ).rejects.toThrow('Only SELECT queries are allowed');
    });

    it('should allow read-only WITH … SELECT CTE queries', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const cte =
        'WITH q AS (SELECT id, amount FROM sales WHERE amount > 0) ' +
        'SELECT COUNT(*) AS n, SUM(amount) AS total FROM q';
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: cte },
        {},
      );
      expect(mockQuery).toHaveBeenCalledWith(cte);
    });

    it('should allow a multi-CTE read-only query', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const cte =
        'WITH a AS (SELECT 1 AS x), b AS (SELECT 2 AS y) ' +
        'SELECT * FROM a JOIN b ON true';
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: cte },
        {},
      );
      expect(mockQuery).toHaveBeenCalledWith(cte);
    });

    it('should block data-modifying CTEs (WITH … AS (INSERT …))', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          {
            method: 'query',
            path: 'WITH x AS (INSERT INTO users VALUES (1) RETURNING id) SELECT * FROM x',
          },
          {},
        ),
      ).rejects.toThrow('Blocked SQL keyword in CTE: INSERT');
    });

    it('should block data-modifying CTEs (WITH … AS (DELETE …))', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          {
            method: 'query',
            path: 'WITH d AS (DELETE FROM users RETURNING id) SELECT * FROM d',
          },
          {},
        ),
      ).rejects.toThrow('Blocked SQL keyword in CTE: DELETE');
    });

    it('should block stacked statements after a SELECT', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: 'SELECT 1; DROP TABLE users' },
          {},
        ),
      ).rejects.toThrow('single SQL statement');
    });

    it('should not be fooled by keyword-looking string literals', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const q = "SELECT * FROM audit WHERE action = 'DELETE' AND note = 'a;b'";
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: q },
        {},
      );
      expect(mockQuery).toHaveBeenCalledWith(q);
    });

    it('should ignore keywords inside comments', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const q = 'SELECT id /* DROP TABLE x */ FROM t -- ; DELETE FROM t\n';
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: q },
        {},
      );
      expect(mockQuery).toHaveBeenCalledWith(q);
    });

    it('rejects an unterminated block comment quickly (no ReDoS)', async () => {
      const hostile = `/*${'a/*'.repeat(30000)}`; // ~90k chars, under MAX_QUERY_LENGTH
      const start = Date.now();
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: hostile },
          {},
        ),
      ).rejects.toThrow('Only SELECT queries are allowed');
      expect(Date.now() - start).toBeLessThan(1000);
    });

    it('rejects an oversized query', async () => {
      const huge = `SELECT '${'a'.repeat(100_001)}'`;
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: huge },
          {},
        ),
      ).rejects.toThrow('Query too long');
    });
  });

  describe('SQL parameter binding (prepared statements)', () => {
    it('binds string values as positional parameters', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM users WHERE name = $name' },
        { name: 'John' },
      );
      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM users WHERE name = $1',
        ['John'],
      );
    });

    it('passes single quotes through as a parameter (no escaping)', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM users WHERE name = $name' },
        { name: "O'Brien" },
      );
      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM users WHERE name = $1',
        ["O'Brien"],
      );
    });

    it('rejects classic SQL-injection payloads as a literal value, not as SQL', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM users WHERE name = $name' },
        { name: "x'; DROP TABLE users; --" },
      );
      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM users WHERE name = $1',
        ["x'; DROP TABLE users; --"],
      );
    });

    it('binds null values', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM users WHERE name = $name' },
        { name: null },
      );
      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM users WHERE name = $1',
        [null],
      );
    });

    it('binds numeric values', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM users WHERE age = $age' },
        { age: 25 },
      );
      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM users WHERE age = $1',
        [25],
      );
    });

    it('binds boolean values', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM users WHERE active = $active' },
        { active: true },
      );
      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM users WHERE active = $1',
        [true],
      );
    });

    it('binds repeated occurrences of the same param twice', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        {
          method: 'query',
          path: 'SELECT * FROM users WHERE first = $name OR last = $name',
        },
        { name: 'Alice' },
      );
      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM users WHERE first = $1 OR last = $2',
        ['Alice', 'Alice'],
      );
    });
  });

  describe('row truncation', () => {
    it('should truncate results exceeding MAX_ROWS (1000)', async () => {
      const bigResult = Array.from({ length: 1500 }, (_, i) => ({ id: i }));
      mockQuery.mockResolvedValue({ rows: bigResult });
      const result = (await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM big_table' },
        {},
      )) as any;
      expect(result.truncated).toBe(true);
      expect(result.rows).toHaveLength(1000);
      expect(result.totalRows).toBe(1500);
    });

    it('should not truncate results under MAX_ROWS', async () => {
      mockQuery.mockResolvedValue({ rows: [{ id: 1 }, { id: 2 }] });
      const result = (await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'SELECT * FROM users' },
        {},
      )) as any;
      expect(result.truncated).toBeUndefined();
      expect(result.rows).toHaveLength(2);
      expect(result.totalRows).toBe(2);
    });
  });

  describe('read-write mode (readOnly: false)', () => {
    it('should allow INSERT queries when readOnly is false', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1, command: 'INSERT' });
      const result = await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'INSERT INTO users (name) VALUES (\'John\')' },
        {},
        { readOnly: false },
      );
      expect(mockQuery).toHaveBeenCalledWith("INSERT INTO users (name) VALUES ('John')");
      expect(result).toEqual({ rowCount: 1, command: 'INSERT' });
    });

    it('should allow UPDATE queries when readOnly is false', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 3, command: 'UPDATE' });
      const result = await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'UPDATE users SET name = \'x\'' },
        {},
        { readOnly: false },
      );
      expect(mockQuery).toHaveBeenCalled();
      expect(result).toEqual({ rowCount: 3, command: 'UPDATE' });
    });

    it('should allow DELETE queries when readOnly is false', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 2, command: 'DELETE' });
      const result = await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'DELETE FROM users WHERE id = 1' },
        {},
        { readOnly: false },
      );
      expect(mockQuery).toHaveBeenCalled();
      expect(result).toEqual({ rowCount: 2, command: 'DELETE' });
    });

    it('should still block write queries when readOnly is true (default)', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: 'INSERT INTO users VALUES (1)' },
          {},
          { readOnly: true },
        ),
      ).rejects.toThrow('Only SELECT queries are allowed');
    });

    it('should default to read-only when no options provided', async () => {
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: 'INSERT INTO users VALUES (1)' },
          {},
        ),
      ).rejects.toThrow('Only SELECT queries are allowed');
    });
  });

  /**
   * The lexical guard only sees the statement text. A SELECT that calls a
   * function can still write, so a read-only connector also makes the database
   * itself refuse writes (or roll them back) for the statement.
   */
  describe('read-only enforced by the database', () => {
    it('PostgreSQL: runs the statement in a read-only transaction and rolls back', async () => {
      mockQuery.mockResolvedValue({ rows: [{ n: 1 }] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: '${query}' },
        { query: 'SELECT some_function(1)' },
      );
      expect(mockTxStatements).toEqual(['BEGIN TRANSACTION READ ONLY', 'ROLLBACK']);
      expect(mockQuery).toHaveBeenCalledWith('SELECT some_function(1)');
      expect(mockRelease).toHaveBeenCalledTimes(1);
    });

    it('PostgreSQL: rolls back and releases the client when the statement fails', async () => {
      mockQuery.mockRejectedValueOnce(
        new Error('cannot execute INSERT in a read-only transaction'),
      );
      await expect(
        engine.execute(
          { baseUrl: 'postgres://host/db', authType: 'NONE' },
          { method: 'query', path: '${query}' },
          { query: 'SELECT some_function(1)' },
        ),
      ).rejects.toThrow('read-only transaction');
      expect(mockTxStatements).toEqual(['BEGIN TRANSACTION READ ONLY', 'ROLLBACK']);
      expect(mockRelease).toHaveBeenCalledTimes(1);
    });

    it('PostgreSQL: a read-write connector runs without a transaction', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1, command: 'INSERT' });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: 'INSERT INTO t VALUES (1)' },
        {},
        { readOnly: false },
      );
      expect(mockTxStatements).toEqual([]);
    });

    it('SQL Server: runs the statement in a transaction that is always rolled back', async () => {
      mockMssqlQuery.mockResolvedValue({ recordset: [{ n: 1 }], rowsAffected: [1] });
      await engine.execute(
        { baseUrl: 'mssql://sql.example.test:1433/sales', authType: 'CONNECTION_STRING' },
        { method: 'query', path: '${query}' },
        { query: 'SELECT dbo.some_function(1)' },
      );
      expect(mockMssqlBegin).toHaveBeenCalledTimes(1);
      expect(mockMssqlRollback).toHaveBeenCalledTimes(1);
    });

    it('SQL Server: a read-write connector runs without a transaction', async () => {
      mockMssqlQuery.mockResolvedValue({ recordset: [], rowsAffected: [1] });
      await engine.execute(
        { baseUrl: 'mssql://sql.example.test:1433/sales', authType: 'CONNECTION_STRING' },
        { method: 'query', path: 'INSERT INTO t VALUES (1)' },
        {},
        { readOnly: false },
      );
      expect(mockMssqlBegin).not.toHaveBeenCalled();
    });
  });

  /**
   * The lexical check also covers what the read-only session cannot: a write
   * keyword after a leading WITH, SQL Server batches (statements need no
   * semicolon there, and a COMMIT inside the batch would end the rolled-back
   * transaction), and functions that act outside the transaction.
   */
  describe('read-only check: keywords anywhere, batches, out-of-transaction functions', () => {
    const PG = 'postgres://host/db';
    const MSSQL = 'mssql://sql.example.test:1433/sales';
    const MYSQL = 'mysql://user:pw@host:3306/shop';
    const ORACLE = 'oracle://user:pw@host:1521/ORCL';
    const run = (baseUrl: string, sql: string) =>
      engine.execute(
        { baseUrl, authType: 'CONNECTION_STRING' },
        { method: 'query', path: '${query}' },
        { query: sql },
      );

    beforeEach(() => {
      mockQuery.mockResolvedValue({ rows: [{ n: 1 }] });
      mockMssqlQuery.mockResolvedValue({ recordset: [{ n: 1 }], rowsAffected: [1] });
      mockMysqlQuery.mockResolvedValue([[{ n: 1 }]]);
    });

    it.each([
      ['SQL Server', 'SELECT 1 DROP TABLE t', 'DROP', MSSQL],
      ['SQL Server', 'SELECT 1 COMMIT DELETE FROM t', 'COMMIT', MSSQL],
      ['SQL Server', 'SELECT 1 COMMIT', 'COMMIT', MSSQL],
      ['SQL Server', 'SELECT 1 ROLLBACK', 'ROLLBACK', MSSQL],
      ['SQL Server', "SELECT 1 EXEC xp_cmdshell 'dir'", 'EXEC', MSSQL],
      ['SQL Server', "SELECT 1 EXECUTE('SELECT 1')", 'EXECUTE', MSSQL],
      ['SQL Server', 'SELECT 1DELETE FROM t', 'DELETE', MSSQL],
      ['SQL Server', 'SELECT "a"DELETE FROM t', 'DELETE', MSSQL],
      ['SQL Server', 'SELECT [a]DELETE FROM t', 'DELETE', MSSQL],
      ['SQL Server', 'SELECT 1 KILL 53', 'KILL', MSSQL],
      ['PostgreSQL', 'SELECT 1 DROP TABLE t', 'DROP', PG],
      ['PostgreSQL', 'WITH c AS (SELECT 1 AS a) DELETE FROM t', 'DELETE', PG],
      ['PostgreSQL', 'WITH c AS (SELECT 1) UPDATE t SET a = 1', 'UPDATE', PG],
      ['PostgreSQL', 'WITH c AS (SELECT * FROM t) UPDATE c SET a = 1', 'UPDATE', PG],
      ['PostgreSQL', 'WITH c AS (SELECT 1) MERGE INTO t USING c ON true WHEN MATCHED THEN DELETE', 'INTO', PG],
      ['SQL Server', 'WITH c AS (SELECT * FROM t) UPDATE c SET a = 1', 'UPDATE', MSSQL],
      ['SQL Server', 'WITH c AS (SELECT 1 AS a) DELETE FROM t', 'DELETE', MSSQL],
      ['MySQL', 'WITH c AS (SELECT 1 AS a) DELETE FROM t', 'DELETE', MYSQL],
    ])('%s: refuses %s', async (_engine, sql, word, baseUrl) => {
      await expect(run(baseUrl, sql)).rejects.toThrow(word);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockMssqlQuery).not.toHaveBeenCalled();
      expect(mockMysqlQuery).not.toHaveBeenCalled();
    });

    it.each([
      ['PostgreSQL', "SELECT dblink_exec('host=http://example.com', 'DELETE FROM t')", 'DBLINK_EXEC', PG],
      ['PostgreSQL', "SELECT * FROM dblink('dbname=x', 'SELECT 1') AS r(a int)", 'DBLINK', PG],
      ['PostgreSQL', "SELECT dblink_connect('c', 'dbname=x')", 'DBLINK_CONNECT', PG],
      ['PostgreSQL', 'SELECT "dblink_exec"(\'dbname=x\', \'DELETE FROM t\')', 'DBLINK_EXEC', PG],
      ['PostgreSQL', "SELECT public.dblink_exec ('dbname=x', 'DELETE FROM t')", 'DBLINK_EXEC', PG],
      ['PostgreSQL', "SELECT lo_import('/etc/passwd')", 'LO_IMPORT', PG],
      ['PostgreSQL', "SELECT lo_export(16384, '/tmp/x')", 'LO_EXPORT', PG],
      ['PostgreSQL', "SELECT set_config('default_transaction_read_only', 'off', false)", 'SET_CONFIG', PG],
      ['PostgreSQL', "SELECT pg_catalog.set_config('statement_timeout', '0', true)", 'SET_CONFIG', PG],
      ['PostgreSQL', "SELECT pg_read_file('/etc/passwd')", 'PG_READ_FILE', PG],
      ['PostgreSQL', "SELECT pg_ls_dir('.')", 'PG_LS_DIR', PG],
      ['PostgreSQL', 'SELECT pg_terminate_backend(123)', 'PG_TERMINATE_BACKEND', PG],
      ['PostgreSQL', "SELECT query_to_xml('SELECT 1', true, true, '')", 'QUERY_TO_XML', PG],
      ['PostgreSQL', "SELECT * FROM crosstab('SELECT 1') AS c(a int)", 'CROSSTAB', PG],
      ['MySQL', "SELECT LOAD_FILE('/etc/passwd')", 'LOAD_FILE', MYSQL],
      ['SQL Server', "SELECT * FROM OPENQUERY(srv, 'UPDATE t SET a = 1')", 'OPENQUERY', MSSQL],
      ['SQL Server', "SELECT * FROM OPENROWSET(BULK 'C:\\x.txt', SINGLE_CLOB) AS f", 'BULK', MSSQL],
      ['SQL Server', "SELECT * FROM OPENDATASOURCE('SQLNCLI', 'x').db.dbo.t", 'OPENDATASOURCE', MSSQL],
    ])('%s: refuses the function in %s', async (_engine, sql, word, baseUrl) => {
      await expect(run(baseUrl, sql)).rejects.toThrow(word);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockMssqlQuery).not.toHaveBeenCalled();
      expect(mockMysqlQuery).not.toHaveBeenCalled();
    });

    // Quoting that the old check read differently from the database, so a
    // keyword or function looked like part of a literal or comment.
    it.each([
      ['PostgreSQL E-string', "SELECT E'\\'' , dblink_exec($$x$$, $$DELETE FROM t$$) , ''", 'DBLINK_EXEC', PG],
      ['PostgreSQL dollar quote', "SELECT $$'$$, set_config($a$x$a$, $a$y$a$, false), $$'$$", 'SET_CONFIG', PG],
      ['PostgreSQL, standard_conforming_strings off', "SELECT '\\'' , pg_read_file($$/etc/passwd$$) , ''", 'PG_READ_FILE', PG],
      ['PostgreSQL U& identifier', 'SELECT U&"\\0064blink_exec"(1)', 'Unicode-escaped', PG],
      ['MySQL backslash escape', "SELECT '\\'' , LOAD_FILE(0x2f) , ''", 'LOAD_FILE', MYSQL],
      ['MySQL --x is not a comment', "SELECT a--a INTO OUTFILE '/tmp/x' FROM t", 'INTO', MYSQL],
      ['MySQL executable comment', "SELECT * FROM t /*!50000 INTO OUTFILE '/tmp/x' */", 'INTO', MYSQL],
      ['MySQL executable comment, locking', 'SELECT * FROM t /*! FOR UPDATE */', 'Locking reads', MYSQL],
      ['MySQL code after a # comment line', 'SELECT 1 # x\n, LOAD_FILE(0x2f)', 'LOAD_FILE', MYSQL],
      ["Oracle q'' quoting", "SELECT q'[it's]' FROM dual FOR UPDATE", 'Locking reads', ORACLE],
      ['semicolon after an E-string', "SELECT E'\\'' ; DELETE FROM t --'", 'single SQL statement', PG],
      ['PostgreSQL unterminated dollar quote', 'SELECT $a$ x', 'Unterminated dollar-quoted', PG],
    ])('%s: refuses %s', async (_name, sql, message, baseUrl) => {
      await expect(run(baseUrl, sql)).rejects.toThrow(message);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockMysqlQuery).not.toHaveBeenCalled();
    });

    it('stays fast on many unclosed dollar-quote tags', async () => {
      let sql = 'SELECT ';
      for (let k = 0; sql.length < 99_000; k++) sql += ` $t${k}$`;
      const start = Date.now();
      await expect(run(PG, sql)).rejects.toThrow('Unterminated dollar-quoted');
      expect(Date.now() - start).toBeLessThan(1000);
    });

    it.each([
      ['PostgreSQL', 'SELECT id, updated_at, deleted, is_deleted, created_by FROM orders WHERE deleted = false', PG],
      ['PostgreSQL', "SELECT * FROM audit WHERE action IN ('delete', 'UPDATE', 'drop table') AND note = 'commit;'", PG],
      ['PostgreSQL', 'SELECT "update", "delete", "drop" FROM t', PG],
      ['PostgreSQL', "SELECT $$DELETE FROM t$$ AS txt, E'it\\'s' AS q, $1::text AS p", PG],
      ['PostgreSQL', "SELECT current_setting('statement_timeout'), replace(name, 'a', 'b') FROM t", PG],
      ['PostgreSQL', 'SELECT * FROM crosstab_results, dblink_log, lo_imports', PG],
      ['PostgreSQL', 'WITH recent AS (SELECT * FROM orders WHERE updated_at > now()) SELECT count(*) FROM recent', PG],
      ['PostgreSQL', 'SELECT id FROM t ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY', PG],
      ['PostgreSQL', 'SELECT id /* DELETE FROM t; */ FROM t -- UPDATE t SET a = 1\n', PG],
      ['SQL Server', 'SELECT TOP 10 [Update], [Delete], DeletedAt, LastUpdated, ExecutedBy FROM dbo.Orders', MSSQL],
      ['SQL Server', "SELECT * FROM log WHERE msg LIKE '%EXEC sp_who%' -- COMMIT\n", MSSQL],
      ['SQL Server', 'SELECT @@ROWCOUNT AS n, sp_orders.id FROM sp_orders', MSSQL],
      ['MySQL', 'SELECT `update`, `delete`, updated_at FROM orders WHERE note <> "DELETE"', MYSQL],
      ['MySQL', "SELECT a -- DELETE FROM t\n FROM t # UPDATE t\n", MYSQL],
      ['MySQL', "SELECT 'it\\'s', REPLACE(name, 'x', 'y') FROM t", MYSQL],
    ])('%s: still accepts %s', async (_engine, sql, baseUrl) => {
      await expect(run(baseUrl, sql)).resolves.toBeDefined();
    });

    it('stays fast on many unclosed Oracle q-quotes', () => {
      // Each unclosed q' used to search the rest of the statement for its
      // closer again: ~1.7 s for 33,000 of them before (quadratic, so ~15 s
      // for this input), a few ms now. The budget leaves room for a busy CI
      // runner, which made the old 300 ms limit fail on correct code.
      const start = Date.now();
      maskSqlForReadOnlyCheck(" q'".repeat(100_000), 'oracle', false);
      expect(Date.now() - start).toBeLessThan(2000);
    });

    it("still reads a closed q'[…]' after an unclosed one of another kind", async () => {
      await expect(run(ORACLE, "SELECT q'x' AS a, q'[it's]' FROM dual FOR UPDATE")).rejects.toThrow('Locking reads');
    });

    it.each([
      ['PostgreSQL', "SELECT table_to_xml('payroll', true, false, '')", 'TABLE_TO_XML', PG],
      ['PostgreSQL', "SELECT schema_to_xml('public', true, false, '')", 'SCHEMA_TO_XML', PG],
      ['PostgreSQL', "SELECT database_to_xml_and_xmlschema(true, false, '')", 'DATABASE_TO_XML_AND_XMLSCHEMA', PG],
    ])('%s: refuses the function in %s', async (_engine, sql, word, baseUrl) => {
      await expect(run(baseUrl, sql)).rejects.toThrow(word);
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  /**
   * The denied-tables list reads table names the way the target database
   * lexes the statement, so a name it runs as code is seen even where a
   * generic literal/comment strip would hide it.
   */
  describe('denied tables: dialect-aware reading', () => {
    const PG = 'postgres://host/db';
    const MYSQL = 'mysql://user:pw@host:3306/shop';
    const MSSQL = 'mssql://sql.example.test:1433/sales';
    const run = (baseUrl: string, sql: string, readOnly = true) =>
      engine.execute(
        { baseUrl, authType: 'CONNECTION_STRING' },
        { method: 'query', path: '${query}' },
        { query: sql },
        { deniedTables: ['payroll', 'hr_*'], readOnly },
      );

    it.each([
      ['MySQL executable comment', 'SELECT * FROM t /*! , payroll */', MYSQL],
      ['MySQL backslash-escaped quote', "SELECT 'a\\'' , x FROM payroll -- '", MYSQL],
      ['PostgreSQL E-string', "SELECT E'a\\'' , x FROM hr_salary -- '", PG],
      ['SQL Server bracketed name', 'SELECT * FROM [payroll]', MSSQL],
      ['MySQL backtick name', 'SELECT * FROM `hr_bonus`', MYSQL],
    ])('%s: refuses %s', async (_name, sql, baseUrl) => {
      await expect(run(baseUrl, sql)).rejects.toThrow(/denied-tables list/);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockMysqlQuery).not.toHaveBeenCalled();
      expect(mockMssqlQuery).not.toHaveBeenCalled();
    });

    it('applies on connectors that allow writes too', async () => {
      await expect(run(MYSQL, 'SELECT 1 /*! , payroll */', false)).rejects.toThrow(/denied-tables list/);
    });

    it('still accepts names only inside literals and comments', async () => {
      await expect(
        run(PG, "SELECT 'payroll' AS note, payroll_month FROM orders -- payroll\n"),
      ).resolves.toBeDefined();
    });
  });

  /**
   * A DATABASE connector's baseUrl is stored in plaintext; authConfig is
   * encrypted. The pg/mysql2/mongo drivers only take a URL, so the engine
   * splices the credentials in at call time rather than making adapters put a
   * password in the DSN.
   */
  describe('PostgreSQL statement timeout', () => {
    const run = () =>
      engine.execute(
        { baseUrl: 'postgres://db.example.test:6432/sales', authType: 'CONNECTION_STRING' },
        { method: 'query', path: '${query}' },
        { query: 'SELECT 1' },
      );

    it('sets statement_timeout on the server by default', async () => {
      mockQuery.mockResolvedValue({ rows: [{ one: 1 }] });
      await run();
      expect(Pool).toHaveBeenCalledTimes(1);
      expect(Pool).toHaveBeenCalledWith(
        expect.objectContaining({ statement_timeout: 60_000 }),
      );
    });

    it('retries with a client-side timeout when PgBouncer refuses the startup parameter', async () => {
      mockQuery
        .mockRejectedValueOnce(new Error('unsupported startup parameter: statement_timeout'))
        .mockResolvedValueOnce({ rows: [{ one: 1 }] });
      await expect(run()).resolves.toEqual(
        expect.objectContaining({ rows: [{ one: 1 }] }),
      );
      expect(Pool).toHaveBeenCalledTimes(2);
      const retry = (Pool as unknown as jest.Mock).mock.calls[1][0];
      expect(retry).toEqual(expect.objectContaining({ query_timeout: 60_000 }));
      expect(retry).not.toHaveProperty('statement_timeout');
      expect(mockEnd).toHaveBeenCalledTimes(2);
    });

    it('does not retry other errors', async () => {
      mockQuery.mockRejectedValueOnce(new Error('relation "x" does not exist'));
      await expect(run()).rejects.toThrow('relation "x" does not exist');
      expect(Pool).toHaveBeenCalledTimes(1);
    });
  });

  describe('authConfig credentials', () => {
    it('splices username and password into the Postgres URL', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        {
          baseUrl: 'postgres://db.example.test:5432/sales',
          authType: 'CONNECTION_STRING',
          authConfig: { username: 'reader', password: 'p@ss:word' },
        },
        { method: 'query', path: '${query}' },
        { query: 'SELECT 1' },
      );
      expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString:
          'postgres://reader:p%40ss%3Aword@db.example.test:5432/sales',
      }),
    );
    });

    it('leaves a URL that already names a user untouched', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        {
          baseUrl: 'postgres://inurl:secret@db.example.test:5432/sales',
          authType: 'CONNECTION_STRING',
          authConfig: { username: 'reader', password: 'other' },
        },
        { method: 'query', path: '${query}' },
        { query: 'SELECT 1' },
      );
      expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: 'postgres://inurl:secret@db.example.test:5432/sales',
      }),
    );
    });

    it('passes the URL through when authConfig carries no username', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        {
          baseUrl: 'postgres://db.example.test:5432/sales',
          authType: 'CONNECTION_STRING',
          authConfig: { password: 'orphan' },
        },
        { method: 'query', path: '${query}' },
        { query: 'SELECT 1' },
      );
      expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: 'postgres://db.example.test:5432/sales',
      }),
    );
    });

    it('splices credentials into the MongoDB URL too', async () => {
      mockConnect.mockResolvedValue(undefined);
      mockToArray.mockResolvedValue([]);
      await engine.execute(
        {
          baseUrl: 'mongodb://mongo.example.test:27017/shop',
          authType: 'CONNECTION_STRING',
          authConfig: { username: 'reader', password: 'sesame' },
        },
        { method: 'query', path: '${query}' },
        { query: '{"collection":"orders"}' },
      );
      expect(MongoClient).toHaveBeenCalledWith(
        'mongodb://reader:sesame@mongo.example.test:27017/shop',
        expect.objectContaining({ serverSelectionTimeoutMS: 10000 }),
      );
    });
  });

  /**
   * A debug line names where a query goes, never who connects or with what.
   * The PostgreSQL line used to print whatever followed the first `@` of the
   * connection string, which is the rest of a password that contains one.
   */
  describe('log lines carry the host only', () => {
    let lines: string[];

    beforeEach(() => {
      lines = [];
      jest.spyOn(Logger.prototype, 'debug').mockImplementation((message: unknown) => {
        lines.push(String(message));
      });
    });

    afterEach(() => jest.restoreAllMocks());

    it.each([
      ['a password with an @ in the URL', 'postgres://reader:p@ss@w0rd@db.example.test:5432/sales', undefined],
      ['credentials in the URL', 'postgres://reader:s3same@db.example.test:5432/sales', undefined],
      ['credentials from authConfig', 'postgres://db.example.test:5432/sales', { username: 'reader', password: 'p@ss@w0rd' }],
    ])('PostgreSQL with %s', async (_label, baseUrl, authConfig) => {
      mockQuery.mockResolvedValue({ rows: [] });

      await engine.execute(
        { baseUrl, authType: 'CONNECTION_STRING', authConfig },
        { method: 'query', path: '${query}' },
        { query: 'SELECT 1' },
      );

      expect(lines).toEqual(['PostgreSQL query → db.example.test']);
    });

    it('PostgreSQL behind PgBouncer, on the retry line too', async () => {
      mockQuery
        .mockRejectedValueOnce(new Error('unsupported startup parameter: statement_timeout'))
        .mockResolvedValue({ rows: [] });

      await engine.execute(
        { baseUrl: 'postgres://reader:p@ss@w0rd@db.example.test:6432/sales', authType: 'CONNECTION_STRING' },
        { method: 'query', path: '${query}' },
        { query: 'SELECT 1' },
      );

      expect(lines).toEqual([
        'PostgreSQL query → db.example.test',
        'PostgreSQL db.example.test refused statement_timeout; using a client-side timeout',
      ]);
    });

    it.each([
      ['in the URL', 'mssql://sqlreader:s3same@sql.example.test:1433/sales', undefined],
      ['in authConfig', 'mssql://sql.example.test:1433/sales', { username: 'sqlreader', password: 's3same' }],
    ])('MSSQL with the login %s: no user name', async (_label, baseUrl, authConfig) => {
      mockMssqlQuery.mockResolvedValue({ recordset: [], rowsAffected: [0] });

      await engine.execute(
        { baseUrl, authType: 'CONNECTION_STRING', authConfig },
        { method: 'query', path: '${query}' },
        { query: 'SELECT 1' },
      );

      expect(lines).toEqual(['MSSQL auth: SQL Server login', 'MSSQL query → sql.example.test/sales']);
    });
  });

  /**
   * interpolateMongoParams substitutes `${name}` with JSON.stringify(value),
   * which means a placeholder written inside quotes in the template comes out
   * double-quoted and the whole spec stops being JSON. The mongodb adapter's
   * convenience tools are templates, so run them through the real engine
   * rather than trusting that they look right.
   */
  describe('mongodb adapter templates survive interpolation', () => {
    const templateCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        'mongodb_find_recent',
        { collection: 'orders', sortField: 'createdAt', limit: 50 },
        { collection: 'orders', sort: { createdAt: -1 }, limit: 50 },
      ],
      [
        'mongodb_matching',
        { collection: 'orders', filter: { status: 'open' }, limit: 200 },
        { collection: 'orders', filter: { status: 'open' }, limit: 200 },
      ],
    ];

    it.each(templateCases)('%s builds the spec it promises', async (name, params, expected) => {
      const tool = (
        mongoAdapter as unknown as {
          tools: Array<{ name: string; endpointMapping: { method: string; path: string } }>;
        }
      ).tools.find((t) => t.name === name)!;
      mockConnect.mockResolvedValue(undefined);
      mockToArray.mockResolvedValue([]);

      await engine.execute(
        { baseUrl: 'mongodb://mongo.test:27017/shop', authType: 'CONNECTION_STRING' },
        tool.endpointMapping,
        params,
      );

      expect(mockCollection).toHaveBeenCalledWith(expected.collection);
      expect(mockFind).toHaveBeenCalledWith(
        expected.filter ?? {},
        expect.anything(),
      );
      if (expected.sort) expect(mockSort).toHaveBeenCalledWith(expected.sort);
      expect(mockLimit).toHaveBeenCalledWith(expected.limit);
    });
  });

  describe('raw param reference', () => {
    it('should use raw param value as SQL when path is ${param}', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      await engine.execute(
        { baseUrl: 'postgres://host/db', authType: 'NONE' },
        { method: 'query', path: '${query}' },
        { query: 'SELECT 1' },
      );
      expect(mockQuery).toHaveBeenCalledWith('SELECT 1');
    });
  });
});
