import { Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import * as mssql from 'mssql';
import { MongoClient } from 'mongodb';
import * as mysql from 'mysql2/promise';
import * as oracledb from 'oracledb';
import Database from 'better-sqlite3';
import { promises as dnsPromises } from 'dns';
import {
  SsrfBlockedError,
  assertSafeOutboundHost,
  outboundGuardEnabled,
  resolveSafeOutboundHost,
} from '../../common/ssrf.util';
import { withGuardedSockets } from '../../common/guarded-sockets.util';
import {
  HanaConnectOptions,
  HanaDriverName,
  openHanaSession,
  resolveHanaDriverName,
} from './hana.driver';
import { renderStaticResponse } from '../static-response.util';
import {
  asUrlParserInput,
  CLOUD_ALLOWED_MONGODB_AUTH_MECHANISMS,
  CLOUD_BLOCKED_MONGODB_PARAMS,
  CLOUD_BLOCKED_POSTGRES_PARAMS,
  CLOUD_REFUSED_MYSQL_PARAMS,
  CLOUD_REFUSED_POSTGRES_PARAMS,
  findConnectionParams,
  stripConnectionParams,
} from './db-connection-params.util';
import { PostgresConnection, explainCertificateError, withCaCertificate } from './postgres-tls.util';

@Injectable()
export class DatabaseEngine {
  private readonly logger = new Logger(DatabaseEngine.name);
  private readonly MAX_ROWS = 1000;
  // Upper bound on an incoming SQL string. The query is untrusted; capping its
  // length bounds the read-only lexical scan below (no unbounded work on a
  // hostile, oversized payload). 100k chars is far beyond any real analytics query.
  private readonly MAX_QUERY_LENGTH = 100_000;
  // Server-side ceiling on one statement. An agent's unbounded scan on a
  // production ERP would otherwise run until someone kills it by hand.
  // MSSQL keeps its own 30 s request timeout; HANA reads `statementTimeout`
  // from its connection string (see buildHanaConfig).
  private readonly STATEMENT_TIMEOUT_MS = 60_000;
  private readonly CONNECT_TIMEOUT_MS = 15_000;

  async execute(
    config: {
      baseUrl: string; // connection string
      authType: string;
      authConfig?: Record<string, unknown>;
    },
    endpointMapping: {
      method: string; // "query" or "static"
      path: string; // SQL template
      staticResponse?: string;
      staticResponses?: Record<string, unknown>;
      topicParam?: string;
    },
    params: Record<string, unknown>,
    options?: { readOnly?: boolean; deniedTables?: unknown },
  ): Promise<unknown> {
    const readOnly = options?.readOnly !== false; // default true
    const deniedTables = normalizeDeniedTables(options?.deniedTables);
    // Static response tools (e.g. example queries) — return text without DB execution
    if (
      endpointMapping.method === 'static' &&
      (endpointMapping.staticResponse || endpointMapping.staticResponses)
    ) {
      return { text: renderStaticResponse(endpointMapping, params) };
    }

    config = this.asDriverReads(config);

    // SSRF guard: a connector's connection string is user-supplied, so block it
    // from reaching internal/metadata hosts before any driver opens a socket.
    const guardSockets = await this.assertSafeDbHost(config.baseUrl);
    const call = () => this.executeOnHost(config, endpointMapping, params, readOnly, deniedTables);
    return guardSockets ? withGuardedSockets(call) : call();
  }

  /** {@link execute}, once the connection string has passed the host checks. */
  private async executeOnHost(
    config: { baseUrl: string; authType: string; authConfig?: Record<string, unknown> },
    endpointMapping: { method: string; path: string },
    params: Record<string, unknown>,
    readOnly: boolean,
    deniedTables: ReturnType<typeof normalizeDeniedTables>,
  ): Promise<unknown> {
    // MongoDB schema introspection
    if (endpointMapping.method === 'mongo_schema' && this.isMongodb(config.baseUrl)) {
      return this.getMongoSchema(config);
    }

    // MongoDB uses JSON-based queries, not SQL
    if (this.isMongodb(config.baseUrl)) {
      return this.executeMongodb(config, endpointMapping, params);
    }

    // If the path is a single param reference like ${query}, use the raw value as SQL.
    // The query value is fully untrusted; rely on validateQuery() (in readOnly mode)
    // and on the database role's grants. Prepared statements cannot help here because
    // the entire statement comes from the caller.
    const rawParamMatch = endpointMapping.path.match(/^\$\{(\w+)\}$/);
    const isRawSql = !!rawParamMatch;

    if (isRawSql) {
      const sql = String(params[rawParamMatch![1]] || '');
      if (readOnly) {
        this.validateQuery(sql, this.detectDriver(config.baseUrl));
      }
      this.assertNoDeniedTables(sql, deniedTables, this.detectDriver(config.baseUrl));
      return this.dispatch(config, sql, [], readOnly);
    }

    // Templated SQL: compile ${name} / $name placeholders to driver-specific
    // parameterised queries. Values are bound, never inlined.
    const driver = this.detectDriver(config.baseUrl);
    const { sql, values } = compileParameterized(
      endpointMapping.path,
      params,
      driver,
    );
    if (readOnly) {
      this.validateQuery(sql, driver);
    }
    this.assertNoDeniedTables(sql, deniedTables, driver);
    return this.dispatch(config, sql, values, readOnly);
  }

  /**
   * Merge credentials held in the connector's encrypted `authConfig` into the
   * connection URL.
   *
   * The mssql and oracle drivers take user/password as config fields, so they
   * already read `authConfig` (see buildMssqlConfig / buildOracleConfig). pg,
   * mysql2 and the Mongo driver only take a URL, which would force an adapter
   * to carry the password in the plaintext `baseUrl` column. Splicing it in
   * here keeps the secret in `authConfig`, which is encrypted at rest.
   *
   * A username already present in the URL wins: it is the more specific
   * statement, and overriding it would silently break existing connectors.
   */
  private withUrlCredentials(
    baseUrl: string,
    authConfig?: Record<string, unknown>,
  ): string {
    const username = authConfig?.username;
    if (typeof username !== 'string' || username === '') return baseUrl;
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      // `new URL` refuses a multi-host MongoDB URL: put the credentials in
      // after the scheme, unless the string carries some already. A string
      // with no scheme (ADO.NET) goes to the driver as-is.
      const start = baseUrl.indexOf('://') + 3;
      const rest = baseUrl.slice(start);
      const stop = rest.search(/[/?#]/);
      if (start < 3 || (stop === -1 ? rest : rest.slice(0, stop)).includes('@')) return baseUrl;
      const password = authConfig?.password;
      const secret = typeof password === 'string' && password !== '' ? `:${encodeURIComponent(password)}` : '';
      return `${baseUrl.slice(0, start)}${encodeURIComponent(username)}${secret}@${rest}`;
    }
    if (url.username) return baseUrl;
    url.username = encodeURIComponent(username);
    const password = authConfig?.password;
    if (typeof password === 'string' && password !== '') {
      url.password = encodeURIComponent(password);
    }
    return url.toString();
  }

  /**
   * The connection string pg receives: credentials spliced in and, on
   * AnythingMCP Cloud, without the parameters that read server files or set
   * server startup options (see db-connection-params.util).
   */
  private postgresConnectionString(config: {
    baseUrl: string;
    authConfig?: Record<string, unknown>;
  }): string {
    return this.cloudSafeConnectionString(
      this.withUrlCredentials(config.baseUrl, config.authConfig),
      CLOUD_BLOCKED_POSTGRES_PARAMS,
      false,
      'PostgreSQL',
    );
  }

  /**
   * What pg connects with. Only the connection string, exactly as before,
   * unless the connector holds a CA certificate (postgres-tls.util).
   */
  private postgresConnection(config: {
    baseUrl: string;
    authConfig?: Record<string, unknown>;
  }): PostgresConnection {
    const connectionString = this.postgresConnectionString(config);
    const caCertificate = config.authConfig?.caCertificate;
    return typeof caCertificate === 'string' && caCertificate.trim() !== ''
      ? withCaCertificate(connectionString, caCertificate)
      : { connectionString };
  }

  /** The same for the MongoDB driver, whose option names ignore case. */
  private mongoConnectionString(config: {
    baseUrl: string;
    authConfig?: Record<string, unknown>;
  }): string {
    return this.cloudSafeConnectionString(
      this.withUrlCredentials(config.baseUrl, config.authConfig),
      CLOUD_BLOCKED_MONGODB_PARAMS,
      true,
      'MongoDB',
    );
  }

  private cloudSafeConnectionString(
    connectionString: string,
    blocked: readonly string[],
    caseInsensitive: boolean,
    engine: string,
  ): string {
    if (process.env.DEPLOYMENT_MODE !== 'cloud') return connectionString;
    const out = stripConnectionParams(connectionString, blocked, { caseInsensitive });
    if (out.removed.length > 0) {
      // Names only: a value can be a path or part of a secret.
      this.logger.warn(
        `${engine} connection string: ignored ${out.removed.join(', ')} ` +
          '(not available on AnythingMCP Cloud: they read files on the server or set server startup options)',
      );
    }
    return out.connectionString;
  }

  /**
   * On AnythingMCP Cloud, the connector with its connection string as the
   * drivers' URL parser reads it (asUrlParserInput), so that the checks below
   * and the driver work on the same text. Self-hosted instances have no Cloud
   * checks to agree with and keep the string as it was typed.
   */
  private asDriverReads<T extends { baseUrl: string }>(config: T): T {
    if (process.env.DEPLOYMENT_MODE !== 'cloud') return config;
    return { ...config, baseUrl: asUrlParserInput(config.baseUrl) };
  }

  private detectDriver(baseUrl: string): SqlDriver {
    if (this.isHana(baseUrl)) return 'hana';
    if (this.isMssql(baseUrl)) return 'mssql';
    if (this.isMysql(baseUrl)) return 'mysql';
    if (this.isOracle(baseUrl)) return 'oracle';
    if (this.isSqlite(baseUrl)) return 'sqlite';
    return 'postgres';
  }

  private dispatch(
    config: { baseUrl: string; authType: string; authConfig?: Record<string, unknown> },
    sql: string,
    values: unknown[],
    readOnly: boolean,
  ): Promise<unknown> {
    if (this.isHana(config.baseUrl)) {
      return this.executeHana(config, sql, values, readOnly);
    }
    if (this.isMssql(config.baseUrl)) {
      return this.executeMssql(config, sql, values, readOnly);
    }
    if (this.isMysql(config.baseUrl)) {
      return this.executeMysql(config, sql, values, readOnly);
    }
    if (this.isOracle(config.baseUrl)) {
      return this.executeOracle(config, sql, values, readOnly);
    }
    if (this.isSqlite(config.baseUrl)) {
      return Promise.resolve(
        this.executeSqlite(config.baseUrl, sql, values, readOnly),
      );
    }
    return this.executePostgres(config, sql, values, readOnly);
  }

  /** Test connectivity — runs SELECT 1 (SQL) or ping (MongoDB) */
  async testConnection(config: {
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, unknown>;
  }): Promise<void> {
    const checked = this.asDriverReads(config);
    const guardSockets = await this.assertSafeDbHost(checked.baseUrl);
    const call = () => this.testConnectionOnHost(checked);
    return guardSockets ? withGuardedSockets(call) : call();
  }

  private async testConnectionOnHost(config: {
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, unknown>;
  }): Promise<void> {
    if (this.isMongodb(config.baseUrl)) {
      const client = new MongoClient(this.mongoConnectionString(config), {
        serverSelectionTimeoutMS: 10000,
      });
      try {
        await client.connect();
        await client.db().command({ ping: 1 });
      } finally {
        await client.close();
      }
    } else if (this.isHana(config.baseUrl)) {
      await this.executeHana(config, 'SELECT 1 AS OK FROM DUMMY', [], true);
    } else if (this.isMssql(config.baseUrl)) {
      const pool = await openMssqlPool(this.buildMssqlConfig(config));
      try {
        await pool.request().query('SELECT 1 AS ok');
      } finally {
        await pool.close();
      }
    } else if (this.isMysql(config.baseUrl)) {
      const conn = await mysql.createConnection(
        this.mysqlUri(config.baseUrl, config.authConfig),
      );
      try {
        await conn.query('SELECT 1');
      } finally {
        await conn.end();
      }
    } else if (this.isOracle(config.baseUrl)) {
      const oraConfig = this.buildOracleConfig(config);
      const conn = await oracledb.getConnection(oraConfig);
      try {
        await conn.execute('SELECT 1 FROM DUAL');
      } finally {
        await conn.close();
      }
    } else if (this.isSqlite(config.baseUrl)) {
      const filePath = this.sqlitePath(config.baseUrl);
      const db = new Database(filePath, { readonly: true });
      try {
        db.prepare('SELECT 1').get();
      } finally {
        db.close();
      }
    } else {
      const connection = this.postgresConnection(config);
      const pool = new Pool(connection);
      try {
        await pool.query('SELECT 1');
      } catch (err) {
        throw explainCertificateError(err, connection.ssl !== undefined);
      } finally {
        await pool.end();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /*  PostgreSQL                                                         */
  /* ------------------------------------------------------------------ */

  private async executePostgres(
    config: { baseUrl: string; authConfig?: Record<string, unknown> },
    sql: string,
    values: unknown[] = [],
    readOnly = true,
  ): Promise<unknown> {
    const connection = this.postgresConnection(config);
    // The host only. What follows the first `@` can be the rest of a
    // password that contains one.
    const safeHost = this.extractHosts(connection.connectionString).join(',') || 'unknown';
    this.logger.debug(`PostgreSQL query → ${safeHost}`);

    try {
      return await this.runPostgres(connection, sql, values, true, readOnly);
    } catch (err) {
      // PgBouncer refuses statement_timeout as a startup parameter
      // ("unsupported startup parameter: statement_timeout"). Retry with
      // a client-side timeout instead of failing every call.
      if (!/unsupported startup parameter/i.test((err as Error)?.message ?? '')) {
        throw explainCertificateError(err, connection.ssl !== undefined);
      }
      this.logger.debug(
        `PostgreSQL ${safeHost} refused statement_timeout; using a client-side timeout`,
      );
      return this.runPostgres(connection, sql, values, false, readOnly);
    }
  }

  /**
   * A read-only connector runs its statement inside `BEGIN READ ONLY` and
   * always rolls back: PostgreSQL then refuses any write the statement causes,
   * including one done by a function it calls (`SELECT some_function()`),
   * which the lexical guard cannot see. The database user's grants remain the
   * real boundary.
   */
  private async runPostgres(
    connection: PostgresConnection,
    sql: string,
    values: unknown[],
    serverTimeout: boolean,
    readOnly = true,
  ): Promise<unknown> {
    const pool = new Pool({
      ...connection,
      ...(serverTimeout
        ? { statement_timeout: this.STATEMENT_TIMEOUT_MS }
        : { query_timeout: this.STATEMENT_TIMEOUT_MS }),
      connectionTimeoutMillis: this.CONNECT_TIMEOUT_MS,
    });
    try {
      let result: any;
      if (readOnly) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN TRANSACTION READ ONLY');
          result =
            values.length > 0 ? await client.query(sql, values) : await client.query(sql);
        } finally {
          await client.query('ROLLBACK').catch(() => undefined);
          client.release();
        }
      } else {
        result =
          values.length > 0 ? await pool.query(sql, values) : await pool.query(sql);
      }
      if (result.rows && result.rows.length > 0) {
        const rows = Array.isArray(result.rows) ? result.rows : [result.rows];
        return this.truncateRows(rows);
      }
      // Write operations return rowCount instead of rows
      return { rowCount: result.rowCount, command: result.command };
    } finally {
      await pool.end();
    }
  }

  /* ------------------------------------------------------------------ */
  /*  MSSQL                                                              */
  /* ------------------------------------------------------------------ */

  private async executeMssql(
    config: {
      baseUrl: string;
      authType: string;
      authConfig?: Record<string, unknown>;
    },
    sql: string,
    values: unknown[] = [],
    readOnly = true,
  ): Promise<unknown> {
    const mssqlConfig = this.buildMssqlConfig(config);
    this.logger.debug(`MSSQL query → ${mssqlConfig.server}/${mssqlConfig.database}`);

    const pool = await openMssqlPool(mssqlConfig);
    // SQL Server has no read-only transaction mode. A read-only connector runs
    // its statement in a transaction that is always rolled back, so a write
    // caused by the statement does not persist. Only a database user without
    // write rights stops writes that leave the database (linked servers, mail).
    const transaction = readOnly ? new mssql.Transaction(pool) : undefined;
    try {
      if (transaction) await transaction.begin();
      const request = transaction ? new mssql.Request(transaction) : pool.request();
      values.forEach((value, idx) => {
        request.input(`p${idx}`, value as any);
      });
      const result = await request.query(sql);
      if (result.recordset && result.recordset.length > 0) {
        return this.truncateRows(result.recordset);
      }
      // Write operations return rowsAffected
      return { rowsAffected: result.rowsAffected?.[0] ?? 0 };
    } finally {
      if (transaction) await transaction.rollback().catch(() => undefined);
      await pool.close();
    }
  }

  /**
   * Build mssql config from the connector's baseUrl and authConfig.
   *
   * Supported formats:
   *   - mssql://user:pass@host/database           (SQL Server Auth via URL)
   *   - mssql://user:pass@host:1433/database       (with explicit port)
   *   - mssql://host/database + authConfig          (auth via connector config)
   *
   *   - mssql://host/database?encrypt=true&trustServerCertificate=false
   *
   * authConfig fields:
   *   - username, password        → SQL Server Auth
   *   - username, password, domain → Windows / NTLM Auth
   *
   * TLS: see mssqlTlsOptions. Azure SQL hosts encrypt and verify the
   * certificate by default; other hosts keep the unencrypted default.
   */
  buildMssqlConfig(config: {
    baseUrl: string;
    authType: string;
    authConfig?: Record<string, unknown>;
  }): mssql.config {
    const url = new URL(config.baseUrl);

    const server = url.hostname;
    const port = url.port ? parseInt(url.port, 10) : 1433;
    const database = url.pathname.replace(/^\//, '') || undefined;

    // Credentials: prefer authConfig, fall back to URL
    const auth = config.authConfig || {};
    const user =
      (auth.username as string) || decodeURIComponent(url.username) || undefined;
    const password =
      (auth.password as string) || decodeURIComponent(url.password) || undefined;
    const domain = auth.domain as string | undefined;

    const { encrypt, trustServerCertificate } = mssqlTlsOptions(server, url.searchParams);

    const baseConfig: mssql.config = {
      server,
      port,
      database,
      options: {
        encrypt,
        trustServerCertificate,
      },
      requestTimeout: 30000,
      connectionTimeout: 15000,
    };

    if (domain) {
      // Windows / NTLM Authentication
      this.logger.debug(`MSSQL auth: Windows (NTLM) domain=${domain}`);
      baseConfig.authentication = {
        type: 'ntlm',
        options: {
          domain,
          userName: user || '',
          password: password || '',
        },
      };
    } else if (user) {
      // SQL Server Authentication
      // Which kind of login, not who: a user name is half a credential.
      this.logger.debug('MSSQL auth: SQL Server login');
      baseConfig.user = user;
      baseConfig.password = password;
    }

    return baseConfig;
  }

  /* ------------------------------------------------------------------ */
  /*  MongoDB                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Execute a MongoDB read-only query.
   *
   * endpointMapping.path is a JSON string describing the query:
   *   { "collection": "users", "filter": { "age": { "$gt": 18 } } }
   *
   * Or the path can be a param reference like ${query} whose value is a
   * JSON string with { collection, filter?, projection?, sort?, limit? }.
   */
  private async executeMongodb(
    config: { baseUrl: string; authConfig?: Record<string, unknown> },
    endpointMapping: { method: string; path: string },
    params: Record<string, unknown>,
  ): Promise<unknown> {
    // Resolve the query spec (may be a param reference or inline JSON)
    const rawParamMatch = endpointMapping.path.match(/^\$\{(\w+)\}$/);
    const queryStr = rawParamMatch
      ? String(params[rawParamMatch[1]] || '{}')
      : this.interpolateMongoParams(endpointMapping.path, params);

    let spec: {
      collection: string;
      filter?: Record<string, unknown>;
      projection?: Record<string, unknown>;
      sort?: Record<string, unknown>;
      limit?: number;
    };

    try {
      spec = JSON.parse(queryStr);
    } catch {
      throw new Error(
        'MongoDB query must be a valid JSON object with at least a "collection" field',
      );
    }

    if (!spec.collection) {
      throw new Error('MongoDB query must specify a "collection" field');
    }

    const client = new MongoClient(this.mongoConnectionString(config), {
      serverSelectionTimeoutMS: 10000,
    });

    try {
      await client.connect();
      const db = client.db(); // uses the database from the connection string

      this.logger.debug(`MongoDB query → ${spec.collection}`);

      let cursor = db
        .collection(spec.collection)
        .find(spec.filter || {}, { projection: spec.projection });

      if (spec.sort) {
        cursor = cursor.sort(spec.sort as any);
      }

      const limit = Math.min(spec.limit || this.MAX_ROWS, this.MAX_ROWS);
      cursor = cursor.limit(limit);

      const rows = await cursor.toArray();
      return this.truncateRows(rows as Record<string, unknown>[]);
    } finally {
      await client.close();
    }
  }

  /**
   * Introspect a MongoDB database: list collections and sample one document
   * per collection to infer field names and types.
   */
  private async getMongoSchema(
    config: { baseUrl: string; authConfig?: Record<string, unknown> },
  ): Promise<unknown> {
    const client = new MongoClient(this.mongoConnectionString(config), {
      serverSelectionTimeoutMS: 10000,
    });

    try {
      await client.connect();
      const db = client.db();

      const collectionInfos = await db.listCollections().toArray();
      const collections: Array<{
        name: string;
        type: string;
        documentCount?: number;
        sampleFields: Array<{ field: string; type: string; example?: unknown }>;
      }> = [];

      for (const info of collectionInfos) {
        const col = db.collection(info.name);
        const count = await col.estimatedDocumentCount();
        const sample = await col.findOne();

        const sampleFields: Array<{ field: string; type: string; example?: unknown }> = [];
        if (sample) {
          for (const [key, value] of Object.entries(sample)) {
            const fieldType = value === null
              ? 'null'
              : Array.isArray(value)
                ? 'array'
                : typeof value === 'object' && value instanceof Date
                  ? 'date'
                  : typeof value === 'object' && (value as any)?._bsontype === 'ObjectId'
                    ? 'ObjectId'
                    : typeof value;

            // Provide a short example (truncate strings, stringify objects)
            let example: unknown = value;
            if (typeof value === 'string' && value.length > 80) {
              example = value.slice(0, 80) + '...';
            } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
              example = `{${Object.keys(value as object).join(', ')}}`;
            } else if (Array.isArray(value)) {
              example = `[${value.length} items]`;
            }

            sampleFields.push({ field: key, type: fieldType, example });
          }
        }

        collections.push({
          name: info.name,
          type: info.type || 'collection',
          documentCount: count,
          sampleFields,
        });
      }

      return { collections };
    } finally {
      await client.close();
    }
  }

  private interpolateMongoParams(
    template: string,
    params: Record<string, unknown>,
  ): string {
    let result = template;
    for (const [key, value] of Object.entries(params)) {
      const jsonValue = JSON.stringify(value);
      result = result.replace(new RegExp(`\\$\\{${key}\\}`, 'g'), jsonValue);
      result = result.replace(new RegExp(`\\$${key}\\b`, 'g'), jsonValue);
    }
    return result;
  }

  /* ------------------------------------------------------------------ */
  /*  MySQL / MariaDB                                                    */
  /* ------------------------------------------------------------------ */

  private async executeMysql(
    config: {
      baseUrl: string;
      authType: string;
      authConfig?: Record<string, unknown>;
    },
    sql: string,
    values: unknown[] = [],
    readOnly = true,
  ): Promise<unknown> {
    const uri = this.mysqlUri(config.baseUrl, config.authConfig);
    this.logger.debug(`MySQL query → ${new URL(uri).hostname}`);

    const conn = await mysql.createConnection({
      uri,
      connectTimeout: this.CONNECT_TIMEOUT_MS,
    });
    try {
      // A read-only connector runs its statement in a read-only transaction
      // that is rolled back, so MySQL refuses writes made through a function
      // the statement calls (temporary tables excepted).
      if (readOnly) await conn.query('START TRANSACTION READ ONLY');
      const [result] =
        values.length > 0
          ? await conn.execute({ sql, timeout: this.STATEMENT_TIMEOUT_MS }, values as any[])
          : await conn.query({ sql, timeout: this.STATEMENT_TIMEOUT_MS });
      if (Array.isArray(result)) {
        return this.truncateRows(result as Record<string, unknown>[]);
      }
      // Write operations return OkPacket
      const info = result as any;
      return { affectedRows: info.affectedRows, insertId: info.insertId };
    } finally {
      if (readOnly) await conn.query('ROLLBACK').catch(() => undefined);
      await conn.end();
    }
  }

  /**
   * Normalize mariadb:// to mysql:// since mysql2 only understands mysql://,
   * and splice in any authConfig credentials.
   */
  private mysqlUri(
    baseUrl: string,
    authConfig?: Record<string, unknown>,
  ): string {
    const normalized = baseUrl.startsWith('mariadb://')
      ? 'mysql://' + baseUrl.slice('mariadb://'.length)
      : baseUrl;
    return this.withUrlCredentials(normalized, authConfig);
  }

  /* ------------------------------------------------------------------ */
  /*  Oracle                                                             */
  /* ------------------------------------------------------------------ */

  private async executeOracle(
    config: {
      baseUrl: string;
      authType: string;
      authConfig?: Record<string, unknown>;
    },
    sql: string,
    values: unknown[] = [],
    readOnly = true,
  ): Promise<unknown> {
    const oraConfig = this.buildOracleConfig(config);
    this.logger.debug(`Oracle query → ${oraConfig.connectString}`);

    const conn = await oracledb.getConnection(oraConfig);
    // Round-trip ceiling; oracledb cancels the call and raises DPI-1067.
    conn.callTimeout = this.STATEMENT_TIMEOUT_MS;
    try {
      // A read-only connector runs its statement in a read-only transaction
      // that is rolled back, never committed. Oracle refuses writes made
      // through a function the statement calls, except in an autonomous
      // transaction: only the database user's grants stop those.
      if (readOnly) await conn.execute('SET TRANSACTION READ ONLY');
      const result = await conn.execute(sql, values as any[], {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        autoCommit: !readOnly,
      });
      if (result.rows && result.rows.length > 0) {
        return this.truncateRows(result.rows as Record<string, unknown>[]);
      }
      // Write operations return rowsAffected
      return { rowsAffected: result.rowsAffected ?? 0 };
    } finally {
      if (readOnly) await conn.rollback().catch(() => undefined);
      await conn.close();
    }
  }

  /**
   * Parse oracle://user:pass@host:1521/service_name into oracledb config.
   */
  private buildOracleConfig(config: {
    baseUrl: string;
    authConfig?: Record<string, unknown>;
  }): oracledb.ConnectionAttributes {
    const url = new URL(config.baseUrl.replace(/^oracledb:\/\//, 'oracle://'));
    const auth = config.authConfig || {};

    const user = (auth.username as string) || decodeURIComponent(url.username) || undefined;
    const password = (auth.password as string) || decodeURIComponent(url.password) || undefined;
    const host = url.hostname;
    const port = url.port || '1521';
    const serviceName = url.pathname.replace(/^\//, '') || undefined;

    return {
      user,
      password,
      connectString: `${host}:${port}/${serviceName}`,
    };
  }

  /* ------------------------------------------------------------------ */
  /*  SAP HANA                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * One session per call, like every other engine here. The session is set up
   * before the caller's statement runs:
   *
   * - `SET TRANSACTION READ ONLY` when the connector is read-only, so HANA
   *   itself refuses writes for the rest of the session. The lexical guard is
   *   the first line; this is the second; the database user's grants are the
   *   real boundary.
   * - `SET SCHEMA` so SAP's unqualified table names (ACDOCA, VBAK…) resolve.
   * - `SET 'CDS_CLIENT'` when an SAP client is configured. SAP's CDS views
   *   filter on that session variable, and without it they return no rows at
   *   all, which reads as "no data" rather than as a setup mistake.
   *
   * The whole call races a timeout; on expiry the session is closed, which
   * makes HANA cancel the running statement.
   */
  private async executeHana(
    config: {
      baseUrl: string;
      authType: string;
      authConfig?: Record<string, unknown>;
    },
    sql: string,
    values: unknown[] = [],
    readOnly = true,
  ): Promise<unknown> {
    const hana = this.buildHanaConfig(config);
    this.logger.debug(
      `SAP HANA query → ${hana.connect.host}:${hana.connect.port}` +
        `${hana.connect.databaseName ? `/${hana.connect.databaseName}` : ''} (${hana.driver})`,
    );

    const session = await openHanaSession(hana.driver, hana.connect);
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = (async () => {
        if (readOnly) await session.run('SET TRANSACTION READ ONLY');
        if (hana.currentSchema) {
          await session.run(`SET SCHEMA ${quoteHanaIdentifier(hana.currentSchema)}`);
        }
        if (hana.sapClient) {
          await session.run(`SET 'CDS_CLIENT' = '${hana.sapClient}'`);
        }
        return session.query(sql, values, this.MAX_ROWS);
      })();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `SAP HANA query exceeded ${hana.timeoutSeconds}s and was cancelled. ` +
                  'Narrow it (filter on company code, fiscal year, period) or aggregate in SQL.',
              ),
            ),
          hana.timeoutSeconds * 1000,
        );
      });
      const result = await Promise.race([work, timeout]);
      if (result.rowsAffected !== undefined && result.rows.length === 0) {
        return { rowsAffected: result.rowsAffected };
      }
      if (result.truncated) {
        return {
          rows: result.rows,
          truncated: true,
          totalRows: `more than ${this.MAX_ROWS}`,
          message: `Results truncated to ${this.MAX_ROWS} rows`,
        };
      }
      return { rows: result.rows, totalRows: result.rows.length };
    } finally {
      if (timer) clearTimeout(timer);
      await session.close().catch(() => undefined);
    }
  }

  /**
   * Parse a HANA connection string:
   *
   *   hana://host:30015                          tenant's own SQL port
   *   hana://host:30013/QAS                      system DB port + tenant name
   *   hana://host:30015/?databaseName=QAS&currentSchema=SAPHANADB&sapClient=100
   *
   * Query options: `databaseName`, `currentSchema` (alias `schema`),
   * `tls` (verify | no-verify | off), or the separate `encrypt` (default
   * true) and `sslValidateCertificate` (default true),
   * `sapClient` (3 digits), `driver` (`hdb` | `hana-client`),
   * `statementTimeout` in seconds (default 60, max 600).
   *
   * Credentials come from the encrypted `authConfig`, falling back to the URL.
   */
  buildHanaConfig(config: {
    baseUrl: string;
    authConfig?: Record<string, unknown>;
  }): {
    driver: HanaDriverName;
    connect: HanaConnectOptions;
    currentSchema?: string;
    sapClient?: string;
    timeoutSeconds: number;
  } {
    const url = new URL(config.baseUrl.replace(/^saphana:\/\//, 'hana://'));
    const q = url.searchParams;
    const auth = config.authConfig || {};

    const pathDb = decodeURIComponent(url.pathname.replace(/^\//, '')).trim();
    const databaseName = (q.get('databaseName') || pathDb || '').trim() || undefined;

    const sapClient = (q.get('sapClient') || q.get('sap-client') || '').trim() || undefined;
    if (sapClient && !/^\d{3}$/.test(sapClient)) {
      throw new Error(`sapClient must be a three-digit SAP client such as 100, got "${sapClient}".`);
    }
    const currentSchema = (q.get('currentSchema') || q.get('schema') || '').trim() || undefined;

    const bool = (v: string | null, dflt: boolean) =>
      v === null || v === '' ? dflt : !/^(false|0|no|off)$/i.test(v);

    // `tls` is the one-knob form adapters expose: verify | no-verify | off.
    // It wins over encrypt / sslValidateCertificate when both are present.
    const tls = (q.get('tls') || '').trim().toLowerCase();
    if (tls && !['verify', 'no-verify', 'off'].includes(tls)) {
      throw new Error(`tls must be verify, no-verify or off, got "${tls}".`);
    }
    const encrypt = tls ? tls !== 'off' : bool(q.get('encrypt'), true);
    const validateCertificate = tls
      ? tls === 'verify'
      : bool(q.get('sslValidateCertificate'), true);

    const rawTimeout = Number(q.get('statementTimeout') || 60);
    const timeoutSeconds = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.floor(rawTimeout), 600)
      : 60;

    const port = Number(url.port || 30015);
    return {
      driver: resolveHanaDriverName(q.get('driver')),
      connect: {
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port,
        user: (auth.username as string) || decodeURIComponent(url.username) || undefined,
        password: (auth.password as string) || decodeURIComponent(url.password) || undefined,
        databaseName,
        encrypt,
        validateCertificate,
      },
      currentSchema,
      sapClient,
      timeoutSeconds,
    };
  }

  /* ------------------------------------------------------------------ */
  /*  SQLite                                                             */
  /* ------------------------------------------------------------------ */

  private executeSqlite(
    baseUrl: string,
    sql: string,
    values: unknown[] = [],
    readOnly = true,
  ): unknown {
    const filePath = this.sqlitePath(baseUrl);
    this.logger.debug(`SQLite query → ${filePath}`);

    const db = new Database(filePath, { readonly: readOnly });
    try {
      const stmt = db.prepare(sql);
      if (stmt.reader) {
        const rows = stmt.all(...(values as any[])) as Record<string, unknown>[];
        return this.truncateRows(rows);
      }
      // Write statement (INSERT, UPDATE, DELETE, etc.)
      const info = stmt.run(...(values as any[]));
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    } finally {
      db.close();
    }
  }

  /** Extract file path from sqlite:///absolute/path or sqlite://./relative */
  private sqlitePath(baseUrl: string): string {
    // sqlite:///absolute/path → /absolute/path
    // sqlite://./relative     → ./relative
    // sqlite:/path            → /path
    const stripped = baseUrl.replace(/^sqlite:\/\//, '');
    if (stripped.startsWith('/')) return stripped;
    return stripped;
  }

  /* ------------------------------------------------------------------ */
  /*  Shared helpers                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * SSRF guard for a database connection string. SQLite is a local file (no
   * network host): on a self-hosted instance the operator's own disk is fair
   * game, but on the multi-tenant cloud it would let any workspace open or
   * create files inside the shared container, so it is refused there. Every
   * other engine resolves one or more
   * hosts that must pass the same outbound policy as REST/SOAP/GraphQL — so a
   * connector can't be pointed at cloud metadata, loopback, or internal-only
   * databases unless an operator allowlists them (SSRF_ALLOWED_HOSTS /
   * SSRF_ALLOW_PRIVATE).
   *
   * Returns whether the driver's sockets must be checked as well while they
   * connect (guarded-sockets.util): on the multi-tenant cloud, unless the
   * operator allowlisted every host. A self-hosted instance keeps the check
   * above only: its replica set members, routed SQL Servers and RAC nodes are
   * often internal hosts the operator never had to allowlist by name.
   */
  private async assertSafeDbHost(baseUrl: string): Promise<boolean> {
    if (this.isSqlite(baseUrl)) {
      if (process.env.DEPLOYMENT_MODE === 'cloud') {
        throw new SsrfBlockedError(
          'SQLite connectors read files on the server and are not available on AnythingMCP Cloud. Use a network database (PostgreSQL, MySQL, SQL Server, Oracle, SAP HANA or MongoDB).',
        );
      }
      return false;
    }
    if (this.isMongodb(baseUrl) && /^[^/]*:\/\/[^/?]*#/.test(baseUrl)) {
      // For a URL parser the address ends at the `#`, but the MongoDB driver
      // reads on, up to the first `/` or `?`: it would connect to hosts, and
      // take options, that are not checked here.
      throw new SsrfBlockedError(
        'The MongoDB connection string has a # in its address part. Write it as %23 if it belongs to the user name or password, or remove it.',
      );
    }
    const hosts = this.extractHosts(baseUrl);
    if (process.env.DEPLOYMENT_MODE === 'cloud') {
      this.assertCloudConnectionString(baseUrl, hosts);
      let guardSockets = false;
      // Null means there is nothing to check: the host is allowlisted, or the
      // outbound guard is off.
      const check = async (host: string) => {
        if (await resolveSafeOutboundHost(host)) guardSockets = true;
      };
      if (baseUrl.startsWith('mongodb+srv://')) {
        // The driver never connects to the +srv name itself: it connects to
        // the targets of its DNS SRV record, so those are what is checked.
        await this.assertSafeSrvTargets(baseUrl, hosts[0]);
        guardSockets = outboundGuardEnabled();
      } else {
        for (const host of hosts) await check(host);
      }
      // A SOCKS5 proxy is the first hop of every MongoDB connection.
      if (this.isMongodb(baseUrl)) {
        for (const { value } of findConnectionParams(baseUrl, ['proxyHost'], { caseInsensitive: true })) {
          await check(value);
        }
      }
      return guardSockets;
    }
    for (const host of hosts) {
      await assertSafeOutboundHost(host);
    }
    return false;
  }

  /**
   * AnythingMCP Cloud only: refuse a connection string that would make the
   * driver connect somewhere other than the host(s) checked above, or
   * authenticate with what it finds on the server. Self-hosted instances keep
   * these options, as the operator owns the network and the environment.
   *
   * - no host at all: pg and mysql2 then connect to localhost;
   * - a scheme no driver claims, which falls through to pg (pg reads
   *   `socket:` as a Unix socket path);
   * - a host that is a Unix socket path (`%2Fvar%2Frun%2F...`);
   * - pg `host` / `hostaddr`, which replace the URL host;
   * - mysql2 `socketPath`, which replaces the host with a Unix socket;
   * - a MongoDB `authMechanism` other than those that take their credentials
   *   from the connection string: MONGODB-AWS and MONGODB-OIDC read them from
   *   the server's environment or metadata service.
   */
  private assertCloudConnectionString(baseUrl: string, hosts: string[]): void {
    const unavailable = 'This is not available on AnythingMCP Cloud.';
    if (hosts.length === 0) {
      throw new SsrfBlockedError(
        `The connection string must name the database host, for example postgresql://user:password@db.example.com:5432/app. ${unavailable}`,
      );
    }
    for (const host of hosts) {
      let decoded = host;
      try {
        decoded = decodeURIComponent(host);
      } catch {
        // Not valid percent-encoding: DNS refuses such a name anyway.
      }
      if (decoded.includes('/')) {
        throw new SsrfBlockedError(
          `The connection string names a Unix socket instead of a database host. ${unavailable}`,
        );
      }
    }
    const refuse = (found: Array<{ name: string }>) => {
      if (found.length === 0) return;
      const names = [...new Set(found.map((f) => f.name))].join(', ');
      throw new SsrfBlockedError(
        `The connection string parameter ${names} is not supported on AnythingMCP Cloud: ` +
          'put the database host in the address itself, for example postgresql://user:password@db.example.com:5432/app.',
      );
    };
    if (this.isMongodb(baseUrl)) {
      const allowed = new Set<string>(CLOUD_ALLOWED_MONGODB_AUTH_MECHANISMS);
      const refusedMechanism = findConnectionParams(baseUrl, ['authMechanism'], { caseInsensitive: true }).some(
        (p) => !allowed.has(p.value.toUpperCase()),
      );
      if (refusedMechanism) {
        throw new SsrfBlockedError(
          `MongoDB authMechanism must be one of ${CLOUD_ALLOWED_MONGODB_AUTH_MECHANISMS.join(', ')} on AnythingMCP Cloud: ` +
            'any other reads credentials from the server environment. Use a username and password (SCRAM) instead.',
        );
      }
      return;
    }
    const driver = this.detectDriver(baseUrl);
    if (driver === 'postgres' && !/^postgres(ql)?:\/\//i.test(baseUrl)) {
      // Every unrecognised scheme reaches pg, which reads `socket:` (and a
      // few other shapes) as a Unix socket path.
      throw new SsrfBlockedError(
        'Unrecognised connection string scheme. Use postgresql://, mysql://, mssql://, oracle://, hana:// or mongodb://.',
      );
    }
    if (driver === 'postgres') {
      refuse(findConnectionParams(baseUrl, CLOUD_REFUSED_POSTGRES_PARAMS, { caseInsensitive: true }));
    } else if (driver === 'mysql') {
      refuse(findConnectionParams(baseUrl, CLOUD_REFUSED_MYSQL_PARAMS, { caseInsensitive: true }));
    }
  }

  /**
   * Resolve the DNS SRV record of a `mongodb+srv://` host the way the driver
   * does (`_<srvServiceName>._tcp.<host>`, default service `mongodb`) and
   * apply the outbound host policy to every target. The TXT record the driver
   * also reads can only set authSource, replicaSet and loadBalanced (the
   * driver refuses anything else), so it cannot add a host.
   */
  private async assertSafeSrvTargets(baseUrl: string, srvHost: string | undefined): Promise<void> {
    if (!srvHost || !outboundGuardEnabled()) return;
    const service =
      findConnectionParams(baseUrl, ['srvServiceName'], { caseInsensitive: true }).at(-1)?.value || 'mongodb';
    let records: Array<{ name: string }>;
    try {
      records = await dnsPromises.resolveSrv(`_${service}._tcp.${srvHost}`);
    } catch (e: any) {
      throw new SsrfBlockedError(
        `Host not found: '${srvHost}' has no DNS SRV record for mongodb+srv (${e?.code || e?.message || e}). ` +
          'Check the address in the connector settings.',
      );
    }
    if (records.length === 0) {
      throw new SsrfBlockedError(
        `Host not found: '${srvHost}' has no DNS SRV record for mongodb+srv. Check the address in the connector settings.`,
      );
    }
    for (const { name } of records) {
      await assertSafeOutboundHost(name);
    }
  }

  /**
   * Pull the host(s) out of a DB connection string without assuming http(s).
   * Handles `scheme://user:pass@host:port/db`, comma-separated replica-set hosts
   * (`mongodb://h1:27017,h2:27017/db`) and bracketed IPv6 (`[::1]:5432`).
   */
  private extractHosts(baseUrl: string): string[] {
    const m = baseUrl.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(.*)$/s);
    if (!m) return [];
    // Authority = everything before the first path/query/fragment separator.
    let authority = m[1].split(/[/?#]/)[0];
    // Strip credentials (user:pass@) — keep only what follows the last '@'.
    const at = authority.lastIndexOf('@');
    if (at !== -1) authority = authority.slice(at + 1);
    return authority
      .split(',')
      .map((hp) => {
        const h = hp.trim();
        if (!h) return '';
        if (h.startsWith('[')) {
          const end = h.indexOf(']'); // [ipv6]:port
          return end !== -1 ? h.slice(1, end) : h.slice(1);
        }
        const colon = h.indexOf(':'); // host:port
        return colon !== -1 ? h.slice(0, colon) : h;
      })
      .filter(Boolean);
  }

  private isMongodb(baseUrl: string): boolean {
    return baseUrl.startsWith('mongodb://') || baseUrl.startsWith('mongodb+srv://');
  }

  private isHana(baseUrl: string): boolean {
    return baseUrl.startsWith('hana://') || baseUrl.startsWith('saphana://');
  }

  private isMssql(baseUrl: string): boolean {
    // `sqlserver://` is accepted as a connection string (base-url.util) and
    // parses the same way; without it here it fell through to the pg driver.
    return baseUrl.startsWith('mssql://') || baseUrl.startsWith('sqlserver://');
  }

  private isMysql(baseUrl: string): boolean {
    return baseUrl.startsWith('mysql://') || baseUrl.startsWith('mariadb://');
  }

  private isOracle(baseUrl: string): boolean {
    return baseUrl.startsWith('oracle://') || baseUrl.startsWith('oracledb://');
  }

  private isSqlite(baseUrl: string): boolean {
    return baseUrl.startsWith('sqlite://') || baseUrl.startsWith('sqlite:');
  }

  private truncateRows(rows: Record<string, unknown>[]): unknown {
    if (rows.length > this.MAX_ROWS) {
      return {
        rows: rows.slice(0, this.MAX_ROWS),
        truncated: true,
        totalRows: rows.length,
        message: `Results truncated to ${this.MAX_ROWS} rows`,
      };
    }
    return { rows, totalRows: rows.length };
  }

  /**
   * Remove string literals and comments for the denied-tables check below, so
   * it does not trip over names inside literals. The read-only checks use the
   * engine-aware `maskSqlForReadOnlyCheck` instead.
   *
   * Done as a single linear character scan rather than regex: a regex for
   * unterminated block comments backtracks in polynomial time on hostile input
   * (`/*a/*a/*…`), and the query string is fully untrusted.
   */
  private stripLiteralsAndComments(sql: string): string {
    if (sql.length > this.MAX_QUERY_LENGTH) {
      throw new Error(
        `Query too long (${sql.length} chars; max ${this.MAX_QUERY_LENGTH}).`,
      );
    }
    let out = '';
    let i = 0;
    const n = Math.min(sql.length, this.MAX_QUERY_LENGTH);
    while (i < n) {
      const c = sql[i];
      const next = sql[i + 1];

      // Line comment: -- … end of line
      if (c === '-' && next === '-') {
        i += 2;
        while (i < n && sql[i] !== '\n') i++;
        out += ' ';
        continue;
      }

      // Block comment: /* … */ (an unterminated one runs to end of input)
      if (c === '/' && next === '*') {
        i += 2;
        while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
        i += 2;
        out += ' ';
        continue;
      }

      // Single-quoted string with '' escape → collapse to an empty literal
      if (c === "'") {
        i++;
        while (i < n) {
          if (sql[i] === "'") {
            if (sql[i + 1] === "'") {
              i += 2;
              continue;
            }
            i++;
            break;
          }
          i++;
        }
        out += "''";
        continue;
      }

      out += c;
      i++;
    }
    return out;
  }

  /**
   * Refuse a statement that names a denied table (`connector.config.deniedTables`).
   *
   * Every identifier in the statement is checked, not only the ones after
   * FROM / JOIN: comma joins, subqueries and schema-qualified or quoted names
   * (`"SAPHANADB"."PA0008"`) would each slip past a FROM-only parser. The cost
   * is that a column whose name matches a denied table pattern is refused too,
   * so keep patterns table-shaped (`PA####`, not `PA*`).
   *
   * This is defence in depth against an agent wandering into HR or security
   * tables. The database user's grants remain the boundary.
   */
  /**
   * Refuse a statement that names a table on the connector's denied-tables
   * list. The names are read twice: from the generic literal/comment strip
   * (keeps SAP names such as `"/BIC/AZ"` whole) and from the masking the
   * target database's own lexer implies (`maskSqlForReadOnlyCheck`, every
   * backslash reading), so a name that the database reads as code is seen
   * even where the generic strip took it for a comment or a string (a MySQL
   * `/*! … *\/` block, a backslash-escaped quote).
   */
  private assertNoDeniedTables(sql: string, denied: RegExp[], driver: SqlDriver): void {
    if (denied.length === 0) return;
    const sources = [this.stripLiteralsAndComments(sql)];
    const readings = driver === 'postgres' || driver === 'mysql' ? [false, true] : [false];
    for (const backslashEscapes of readings) {
      sources.push(maskSqlForReadOnlyCheck(sql, driver, backslashEscapes).names);
    }
    for (const source of sources) {
      const tokens = source.match(/"(?:[^"]|"")+"|[A-Za-z_/][A-Za-z0-9_/$#]*/g) || [];
      for (const raw of tokens) {
        const name = raw.startsWith('"') ? raw.slice(1, -1).replace(/""/g, '"') : raw;
        if (denied.some((re) => re.test(name))) {
          throw new Error(
            `Access to table ${name.toUpperCase()} is blocked by this connector's denied-tables list. ` +
              'Ask an administrator if you need it.',
          );
        }
      }
    }
  }

  /**
   * The lexical read-only guard. It runs before the read-only session (see
   * `runPostgres`, `executeMssql`, …) and also covers what that session
   * cannot: a SQL Server batch (statements need no semicolon there, so
   * `SELECT 1 COMMIT DELETE FROM t` would end our transaction and write), and
   * functions that act outside the transaction (PostgreSQL `dblink_exec` opens
   * its own connection, `pg_read_file` / MySQL `LOAD_FILE()` read server
   * files, SQL Server `OPENQUERY` reaches a linked server).
   *
   * The statement is masked the way the target database lexes it (see
   * `maskSqlForReadOnlyCheck`). Where the lexing depends on a server setting
   * (backslash escapes in PostgreSQL and MySQL strings) every reading is
   * checked, so a quote trick that hides a keyword under one reading is still
   * caught under the other.
   */
  private validateQuery(sql: string, driver: SqlDriver): void {
    if (sql.length > this.MAX_QUERY_LENGTH) {
      throw new Error(
        `Query too long (${sql.length} chars; max ${this.MAX_QUERY_LENGTH}).`,
      );
    }
    const readings =
      driver === 'postgres' || driver === 'mysql' ? [false, true] : [false];
    for (const backslashEscapes of readings) {
      this.checkReadOnlyStatement(
        maskSqlForReadOnlyCheck(sql, driver, backslashEscapes),
        driver,
      );
    }
  }

  private checkReadOnlyStatement(
    masked: { code: string; names: string },
    driver: SqlDriver,
  ): void {
    const normalized = masked.code.trim().toUpperCase();

    // Read-only entry points: a plain SELECT, or a WITH (CTE) that ultimately
    // selects. Common Table Expressions are a legitimate read-only construct
    // (`WITH q AS (SELECT …) SELECT … FROM q`) and were previously rejected.
    if (!normalized.startsWith('SELECT') && !normalized.startsWith('WITH')) {
      throw new Error(
        'Only SELECT queries are allowed (a leading WITH … SELECT CTE is also accepted). INSERT, UPDATE, DELETE, DROP, and other write operations are blocked.',
      );
    }

    // Reject stacked statements (e.g. "SELECT 1; DROP TABLE x"). A single
    // trailing semicolon is tolerated; anything after it is not.
    if (normalized.replace(/;\s*$/, '').includes(';')) {
      throw new Error(
        'Only a single SQL statement is allowed; stacked statements are blocked.',
      );
    }

    // Postgres allows data-modifying CTEs — `WITH x AS (INSERT … RETURNING …)
    // SELECT …`. Those write despite the leading WITH, so block any write
    // keyword that opens a CTE body. Kept ahead of the general keyword check
    // below for its more precise message.
    const dataModifyingCte =
      /\(\s*(INSERT|UPDATE|DELETE|MERGE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE)\b/;
    const cteMatch = normalized.match(dataModifyingCte);
    if (cteMatch) {
      throw new Error(
        `Blocked SQL keyword in CTE: ${cteMatch[1]}. Only read-only queries are allowed.`,
      );
    }

    // A SELECT can still write or lock. `SELECT … INTO t` creates a table
    // (Postgres, SQL Server) or a file (MySQL `INTO OUTFILE`); `FOR UPDATE` /
    // `FOR SHARE` (Postgres, MySQL, Oracle, SAP HANA) and MySQL's
    // `LOCK IN SHARE MODE` hold row locks that block the application writing
    // those rows — on an ERP that is the posting run, not a harmless read.
    if (sqlWord('INTO').test(normalized)) {
      throw new Error(
        'SELECT … INTO is blocked: it writes a table or file. Only read-only queries are allowed.',
      );
    }
    if (
      sqlWord('FOR\\s+(?:NO\\s+KEY\\s+)?(?:UPDATE|SHARE|KEY\\s+SHARE)|LOCK\\s+IN\\s+SHARE\\s+MODE').test(
        normalized,
      )
    ) {
      throw new Error(
        'Locking reads (FOR UPDATE / FOR SHARE) are blocked: they hold row locks on the source system. Remove the locking clause.',
      );
    }

    // A data-changing keyword anywhere in the code, not only at the start:
    // `WITH c AS (SELECT 1) DELETE FROM t` begins with WITH, and SQL Server
    // runs `SELECT 1 DROP TABLE t` as two statements. Literals, quoted
    // identifiers and comments are masked, so `updated_at`, `"delete"` or
    // `'DELETE'` still pass.
    const keywords =
      driver === 'mssql'
        ? [...READ_ONLY_BLOCKED_KEYWORDS, ...MSSQL_BLOCKED_KEYWORDS]
        : READ_ONLY_BLOCKED_KEYWORDS;
    const keywordMatch = normalized.match(sqlWord(keywords.join('|')));
    if (keywordMatch) {
      throw new Error(
        `Blocked SQL keyword: ${keywordMatch[0]}. Read-only connectors run a single SELECT; ` +
          'statements that change data, run procedures or end the transaction are refused anywhere in the query.',
      );
    }

    if (driver === 'postgres' && /(?<![A-Z0-9_$])U&""/.test(normalized)) {
      throw new Error(
        'Unicode-escaped identifiers (U&"…") are not accepted in read-only queries. Write the name plainly.',
      );
    }

    // Functions that act outside the read-only transaction. Quoted names
    // count too: `"dblink_exec"(…)` calls the same function.
    const functions = READ_ONLY_BLOCKED_FUNCTIONS[driver];
    if (functions) {
      const fnMatch = masked.names.toUpperCase().match(sqlWord(functions.join('|')));
      if (fnMatch) {
        throw new Error(
          `Blocked function in a read-only query: ${fnMatch[0]}. It can act outside the read-only ` +
            'transaction (another connection, server files, session settings or SQL passed as text).',
        );
      }
    }
  }

}

/**
 * Keywords refused anywhere in a read-only statement (outside literals,
 * quoted identifiers and comments). The write statements that can follow a
 * leading WITH, plus DDL and privilege changes.
 */
const READ_ONLY_BLOCKED_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'UPSERT',
  'TRUNCATE',
  'DROP',
  'ALTER',
  'CREATE',
  'GRANT',
  'REVOKE',
];

/**
 * SQL Server runs a whole batch, and its statements need no semicolon. These
 * are T-SQL reserved words, so they cannot be unquoted column names: running
 * a procedure, ending our always-rolled-back transaction (after which later
 * statements commit on their own), and server actions no rollback undoes.
 */
const MSSQL_BLOCKED_KEYWORDS = [
  'EXEC',
  'EXECUTE',
  'COMMIT',
  'ROLLBACK',
  'DENY',
  'BULK',
  'BACKUP',
  'RESTORE',
  'DBCC',
  'KILL',
  'SHUTDOWN',
  'RECONFIGURE',
  'CHECKPOINT',
  'WRITETEXT',
  'UPDATETEXT',
];

/**
 * Functions refused in a read-only statement, per engine (regex fragments,
 * upper case). They act outside the read-only transaction: a connection of
 * their own (dblink), server files, session settings, other backends, or
 * SQL passed as text, which the lexical guard cannot see into.
 */
const READ_ONLY_BLOCKED_FUNCTIONS: Partial<Record<SqlDriver, string[]>> = {
  postgres: [
    'DBLINK',
    'DBLINK_EXEC',
    'DBLINK_CONNECT',
    'DBLINK_CONNECT_U',
    'DBLINK_SEND_QUERY',
    'DBLINK_OPEN',
    'LO_IMPORT',
    'LO_EXPORT',
    'LO_UNLINK',
    'LO_CREATE',
    'LO_CREAT',
    'LO_FROM_BYTEA',
    'LO_PUT',
    'SET_CONFIG',
    'PG_READ_FILE',
    'PG_READ_BINARY_FILE',
    'PG_LS_\\w+',
    'PG_STAT_FILE',
    'PG_FILE_WRITE',
    'PG_FILE_RENAME',
    'PG_FILE_UNLINK',
    'PG_FILE_SYNC',
    'PG_LOGDIR_LS',
    'PG_TERMINATE_BACKEND',
    'PG_CANCEL_BACKEND',
    'PG_RELOAD_CONF',
    'PG_ROTATE_LOGFILE',
    'QUERY_TO_XML\\w*',
    // Read tables named in a string literal, out of sight of the
    // denied-tables list.
    'TABLE_TO_XML\\w*',
    'SCHEMA_TO_XML\\w*',
    'DATABASE_TO_XML\\w*',
    'TS_STAT',
    'TS_REWRITE',
    'CROSSTAB\\d*',
  ],
  mysql: ['LOAD_FILE'],
  mssql: ['OPENROWSET', 'OPENDATASOURCE', 'OPENQUERY'],
};

/**
 * A whole SQL word (or one of `alternatives`) in upper-cased, masked SQL.
 * Only a letter, underscore or `@` before it, or a letter, digit or
 * underscore after it, makes it part of another name. A digit before it does
 * not: SQL Server reads `SELECT 1DELETE FROM t` as `SELECT 1` and a DELETE.
 */
function sqlWord(alternatives: string): RegExp {
  return new RegExp(`(?<![A-Z_@])(?:${alternatives})(?![A-Z0-9_])`);
}

function isSqlIdentifierChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(ch);
}

/**
 * Mask a statement for the read-only checks the way `driver` lexes it.
 *
 * Returns two strings of code: in `code` every string literal is `''`, every
 * quoted identifier `""` and every comment a space; `names` is the same but
 * keeps a quoted identifier's text as a bare word, so `"dblink_exec"(…)` is
 * still seen as that function.
 *
 * Where it is unsure, it keeps text as code: that can refuse a harmless
 * query, never hide a statement. Per engine:
 * - PostgreSQL: dollar-quoted strings (`$tag$…$tag$`), `E'…'` with backslash
 *   escapes;
 * - MySQL / MariaDB: backslash escapes, `#` comments, `--` only before a
 *   space, `/*! … *\/` and `/*M! … *\/` read as code (MySQL runs them),
 *   backtick identifiers;
 * - SQL Server and SQLite: `[bracketed]` identifiers (and backticks on SQLite);
 * - Oracle: `q'[…]'` quoting.
 *
 * `backslashEscapes` reads a backslash as an escape in every string: the
 * MySQL default and PostgreSQL with `standard_conforming_strings = off`.
 */
export function maskSqlForReadOnlyCheck(
  sql: string,
  driver: SqlDriver,
  backslashEscapes: boolean,
): { code: string; names: string } {
  let code = '';
  let names = '';
  // Oracle q-quote closers already searched for in vain: the search runs
  // to the end of the statement, and a later q' of the same kind cannot
  // find a closer that an earlier one did not (later start, same text), so
  // a run of unclosed q' tags stays linear instead of searching each time.
  const missingQuoteClosers = new Set<string>();
  const emit = (c: string, n = c) => {
    code += c;
    names += n;
  };
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];

    // Line comments. MySQL needs whitespace after `--` (`1--1` is 1 - -1)
    // and also takes `#`.
    if (
      (c === '-' &&
        next === '-' &&
        (driver !== 'mysql' || i + 2 >= n || sql.charCodeAt(i + 2) <= 32)) ||
      (c === '#' && driver === 'mysql')
    ) {
      while (i < n && sql[i] !== '\n') i++;
      emit(' ');
      continue;
    }

    if (c === '/' && next === '*') {
      // MySQL executes the body of `/*! … */` and MariaDB that of `/*M! … */`.
      const executable =
        driver === 'mysql' && (sql.startsWith('/*!', i) || sql.startsWith('/*M!', i));
      if (executable) {
        i += sql[i + 2] === '!' ? 3 : 4;
        while (i < n && /[0-9]/.test(sql[i])) i++;
        emit(' ');
        continue;
      }
      // Not nested: on engines that nest comments this ends early, which
      // only exposes more text to the checks.
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      emit(' ');
      continue;
    }

    if (c === "'") {
      const prev = sql[i - 1];
      // Oracle q'<…>' quoting: the body may hold single quotes.
      if (
        driver === 'oracle' &&
        (prev === 'q' || prev === 'Q') &&
        (!isSqlIdentifierChar(sql[i - 2]) ||
          ((sql[i - 2] === 'n' || sql[i - 2] === 'N') && !isSqlIdentifierChar(sql[i - 3]))) &&
        next !== undefined
      ) {
        const close = ({ '[': ']', '{': '}', '(': ')', '<': '>' } as Record<string, string>)[next] ?? next;
        const end = missingQuoteClosers.has(close) ? -1 : sql.indexOf(`${close}'`, i + 2);
        if (end !== -1) {
          i = end + 2;
          emit("''");
          continue;
        }
        missingQuoteClosers.add(close);
      }
      const escapes =
        backslashEscapes ||
        (driver === 'postgres' &&
          (prev === 'E' || prev === 'e') &&
          !isSqlIdentifierChar(sql[i - 2]));
      i++;
      while (i < n) {
        if (escapes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      emit("''");
      continue;
    }

    const identifierClose =
      c === '"'
        ? '"'
        : c === '`' && (driver === 'mysql' || driver === 'sqlite')
          ? '`'
          : c === '[' && (driver === 'mssql' || driver === 'sqlite')
            ? ']'
            : undefined;
    if (identifierClose) {
      // MySQL reads "…" as a string with backslash escapes (or, with
      // ANSI_QUOTES, as an identifier); masking it either way is the same.
      const escapes = c === '"' && driver === 'mysql' && backslashEscapes;
      let text = '';
      i++;
      while (i < n) {
        if (escapes && sql[i] === '\\') {
          text += sql[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (sql[i] === identifierClose) {
          if (sql[i + 1] === identifierClose) {
            text += identifierClose;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        text += sql[i];
        i++;
      }
      emit('""', ` ${text.replace(/[^A-Za-z0-9_]/g, '_')} `);
      continue;
    }

    // PostgreSQL dollar quoting. `$1` is a parameter and `a$b` an identifier.
    if (c === '$' && driver === 'postgres' && !isSqlIdentifierChar(sql[i - 1])) {
      const tag = /^\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(
        sql.slice(i, i + 64),
      );
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        if (end === -1) {
          // PostgreSQL refuses it too. Stopping here also keeps the scan
          // linear: many unclosed tags would each search to the end.
          throw new Error(
            `Unterminated dollar-quoted string (${tag[0]} … ${tag[0]}). Close it or use single quotes.`,
          );
        }
        i = end + tag[0].length;
        emit("''");
        continue;
      }
    }

    emit(c);
    i++;
  }
  return { code, names };
}

/**
 * Compile `connector.config.deniedTables` into anchored, case-insensitive
 * matchers. Glob syntax: `*` any run of characters, `?` one character,
 * `#` one digit — `PA####` is SAP's HR infotype tables PA0000–PA9999 without
 * also matching a column such as PARVW. Anything that is not a non-empty
 * string is ignored.
 */
export function normalizeDeniedTables(input: unknown): RegExp[] {
  const list = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,]+/)
      : [];
  const out: RegExp[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const pattern = item.trim();
    if (!pattern) continue;
    let re = '';
    for (const ch of pattern) {
      if (ch === '*') re += '.*';
      else if (ch === '?') re += '.';
      else if (ch === '#') re += '[0-9]';
      else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    out.push(new RegExp(`^${re}$`, 'i'));
  }
  return out;
}

/** What a variable used inside a SQL identifier may hold: a table prefix such as `oc_`, or nothing. */
const SQL_IDENTIFIER_VALUE = /^[A-Za-z0-9_]{0,20}$/;

/**
 * Guard for `connector.config.sqlIdentifierVars`, the opt-in list of variables
 * a DATABASE connector may use as part of an identifier in its tools' SQL
 * (`SELECT … FROM {{OPENCART_DB_PREFIX}}order`: the shop chooses its table
 * prefix, and an identifier cannot be a bound parameter).
 *
 * `{{VAR}}` in a tool's `endpointMapping.path` is filled in as plain text by
 * the generic interpolation before the statement reaches the engine, so the
 * value would become SQL. Call this with the template as written, before
 * that interpolation. With the list present:
 * - every `{{VAR}}` in the SQL must be on the list; anything else belongs in
 *   a `${parameter}`, which is bound;
 * - the value of each one must be at most 20 letters, digits or underscores.
 *   A quote, backtick, space, dot or semicolon refuses the call.
 * A listed variable with no value at all is left alone here: the callers'
 * unresolved-placeholder check names it.
 *
 * Without the list (not an array) nothing is checked and nothing changes for
 * the connector.
 */
export function assertSafeSqlIdentifierVars(
  identifierVars: unknown,
  sqlTemplate: unknown,
  envVars: Record<string, unknown> | null | undefined,
): void {
  if (!Array.isArray(identifierVars)) return;
  if (typeof sqlTemplate !== 'string' || !sqlTemplate.includes('{{')) return;
  const allowed = new Set(
    identifierVars.filter((name): name is string => typeof name === 'string'),
  );
  for (const match of sqlTemplate.matchAll(/\{\{([^{}]+)\}\}/g)) {
    const name = match[1].trim();
    if (!allowed.has(name)) {
      throw new Error(
        `The variable ${name} cannot be used in this connector's SQL: only the table-name variables it declares ` +
          `(${[...allowed].join(', ') || 'none'}) are filled into a statement. Pass values as \${parameter} so they are bound. ` +
          'No query was sent to the database.',
      );
    }
    const value = envVars?.[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || !SQL_IDENTIFIER_VALUE.test(value)) {
      throw new Error(
        `The variable ${name} is used as part of a table name, so it may only contain letters, digits and underscores ` +
          "(at most 20 characters, for example oc_). Correct it in the connector's variables. " +
          'No query was sent to the database.',
      );
    }
  }
}

/**
 * A connection pool of this call's own. `mssql.connect()` opens one pool for
 * the whole process and, while it is open, returns it whatever config is
 * passed: two MSSQL calls that overlapped ran on the first caller's server,
 * database and login, and the first to finish closed the pool for both
 * ("Connection is closed."). Callers close the pool when they are done.
 */
/**
 * Azure SQL Database, Managed Instance, Synapse and Fabric endpoints. They
 * refuse unencrypted connections and present a certificate that verifies.
 */
const AZURE_SQL_HOST_SUFFIXES = [
  '.database.windows.net',
  '.database.usgovcloudapi.net',
  '.database.chinacloudapi.cn',
  '.sql.azuresynapse.net',
  '.datawarehouse.fabric.microsoft.com',
];

export function isAzureSqlHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return AZURE_SQL_HOST_SUFFIXES.some((suffix) => h.endsWith(suffix));
}

/**
 * TLS settings for SQL Server, read from the connection string's query
 * (`encrypt`, `trustServerCertificate`; names are case-insensitive, as in
 * an ADO.NET connection string).
 *
 * Defaults:
 *   - Azure SQL hosts: encrypt, verify the certificate.
 *   - Other hosts: no encryption (unchanged behaviour). With `encrypt=true`
 *     and no `trustServerCertificate`, the certificate is trusted, since an
 *     on-premises SQL Server usually presents a self-signed one.
 *
 * `encrypt=strict` selects TDS 8.0 (TLS before the login handshake).
 */
export function mssqlTlsOptions(
  host: string,
  query: URLSearchParams,
): { encrypt: boolean | 'strict'; trustServerCertificate: boolean } {
  const get = (name: string): string | undefined => {
    for (const [key, value] of query) {
      if (key.toLowerCase() === name.toLowerCase()) return value.trim();
    }
    return undefined;
  };
  const parseBool = (name: string, raw: string): boolean => {
    if (/^(true|1|yes|on|mandatory)$/i.test(raw)) return true;
    if (/^(false|0|no|off|optional)$/i.test(raw)) return false;
    throw new Error(`${name} must be true or false, got "${raw}".`);
  };

  const azure = isAzureSqlHost(host);
  const rawEncrypt = get('encrypt');
  let encrypt: boolean | 'strict';
  if (rawEncrypt === undefined || rawEncrypt === '') encrypt = azure;
  else if (/^strict$/i.test(rawEncrypt)) encrypt = 'strict';
  else encrypt = parseBool('encrypt', rawEncrypt);

  const rawTrust = get('trustServerCertificate');
  const trustServerCertificate =
    rawTrust === undefined || rawTrust === ''
      ? !azure
      : parseBool('trustServerCertificate', rawTrust);

  return { encrypt, trustServerCertificate };
}

export async function openMssqlPool(config: mssql.config): Promise<mssql.ConnectionPool> {
  const pool = new mssql.ConnectionPool(config);
  try {
    await pool.connect();
  } catch (err) {
    await pool.close().catch(() => undefined);
    throw err;
  }
  return pool;
}

export type SqlDriver = 'postgres' | 'mysql' | 'mssql' | 'oracle' | 'sqlite' | 'hana';

/**
 * Quote a HANA identifier. SAP namespaced objects (`/BIC/AZSALES2`) are only
 * valid quoted; a double quote inside the name is doubled.
 */
export function quoteHanaIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Compile a SQL template with `${name}` or `$name` placeholders into a
 * parameterised query for the given driver. Each placeholder becomes a
 * positional or named bind variable; values are returned in the order the
 * driver expects them.
 *
 * - postgres   →  `$1, $2, ...`
 * - mysql      →  `?, ?, ...` (bound via `connection.execute()`)
 * - mssql      →  `@p0, @p1, ...` (bound via `request.input('p0', value)`)
 * - oracle     →  `:b0, :b1, ...` (positional array)
 * - sqlite     →  `?, ?, ...`
 * - hana       →  `?, ?, ...` (hdb and @sap/hana-client prepared statements)
 *
 * The same param name appearing twice in the template is bound twice (once
 * per occurrence) to keep the indices simple. A reference to a parameter
 * that is not present in `params` is left unresolved (yielding a SQL error
 * at execution time, not a SQL injection).
 */
export function compileParameterized(
  template: string,
  params: Record<string, unknown>,
  driver: SqlDriver,
): { sql: string; values: unknown[] } {
  const values: unknown[] = [];
  const sql = template.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)\b/g,
    (match, brace: string | undefined, bare: string | undefined) => {
      const name = brace || bare;
      if (!name || !Object.prototype.hasOwnProperty.call(params, name)) {
        return match;
      }
      values.push(params[name]);
      return placeholderFor(driver, values.length);
    },
  );
  return { sql, values };
}

function placeholderFor(driver: SqlDriver, oneBasedIndex: number): string {
  switch (driver) {
    case 'postgres':
      return `$${oneBasedIndex}`;
    case 'mssql':
      return `@p${oneBasedIndex - 1}`;
    case 'oracle':
      return `:b${oneBasedIndex - 1}`;
    case 'mysql':
    case 'sqlite':
    case 'hana':
    default:
      return '?';
  }
}
