# SQL database to MCP

AnythingMCP lets Claude, ChatGPT and Copilot query PostgreSQL, MySQL, MariaDB, Microsoft SQL Server, Oracle, SAP HANA, SQLite and MongoDB through MCP, without code. The connector generates schema, example and query tools; you choose whether the model writes the query or only fills in the parameters of queries you defined. Query tools are read-only by default: a single SELECT (or `WITH … SELECT`) runs, writes and stacked statements are blocked. Pair that with a read-only database user.

[Back to README](../../README.md)

---

## Overview

The Database connector lets AI clients query databases directly through MCP. It auto-generates tools for schema introspection, example queries, and dynamic query execution. Supports **PostgreSQL**, **MySQL**, **MariaDB**, **Microsoft SQL Server**, **Oracle**, **SAP HANA**, **MongoDB**, and **SQLite**.

**Keywords:** Database to MCP, PostgreSQL to MCP, MySQL to MCP, MariaDB to MCP, SQL to MCP, MongoDB to MCP, MSSQL to MCP, Oracle to MCP, SAP HANA to MCP, SQLite to MCP, database MCP bridge, query database with AI, natural language SQL MCP

---

## Supported Databases

| Database | Connection String Format |
|----------|------------------------|
| **PostgreSQL** | `postgresql://user:pass@host:5432/dbname` |
| **MySQL** | `mysql://user:pass@host:3306/dbname` |
| **MariaDB** | `mariadb://user:pass@host:3306/dbname` |
| **Microsoft SQL Server** | `mssql://user:pass@host:1433/dbname` |
| **Oracle** | `oracle://user:pass@host:1521/service_name` |
| **SAP HANA** | `hana://host:30015/?databaseName=TENANT&currentSchema=SCHEMA` (see [SAP HANA](sap-hana.md)) |
| **MongoDB** | `mongodb://user:pass@host:27017/dbname` or `mongodb+srv://...` |
| **SQLite** | `sqlite:///absolute/path/to/db.sqlite` |

**SQL Server encryption.** Add `encrypt` and `trustServerCertificate` to the connection string, for example `mssql://user:pass@myserver.database.windows.net:1433/dbname?encrypt=true`. Names are case-insensitive, as in an ADO.NET connection string, and `encrypt=strict` selects TDS 8.0. Azure SQL hosts (`*.database.windows.net` and the Azure Government, China, Synapse and Fabric endpoints) encrypt and verify the server certificate by default, so they need no parameter. Other hosts stay unencrypted unless `encrypt=true` is set; the certificate is then trusted without verification, because on-premises servers usually present a self-signed one. Add `trustServerCertificate=false` to verify it. This works the same on Cloud and self-hosted instances.

**PostgreSQL encryption.** `sslmode` in the connection string decides. Without it the connection is not encrypted. `sslmode=require`, `prefer`, `verify-ca` and `verify-full` all mean the same: encrypted, and the server's certificate must come from a public authority and match the host name. `sslmode=no-verify` encrypts without checking the certificate.

**PostgreSQL server with a private CA.** A server whose certificate is signed by a private CA, such as Supabase's connection pooler, is refused with `SELF_SIGNED_CERT_IN_CHAIN`. Paste the CA certificate (PEM text) into the optional **CA certificate** field when you create or edit the connector (`POSTGRES_CA_CERT` when you set up PostgreSQL from the catalog). For Supabase, download it in the dashboard under **Database Settings**, **SSL Configuration**.

- With a certificate the connection is always encrypted and always verified against that CA, host name included, whatever `sslmode` says. Only `uselibpqcompat=true` together with `sslmode=require` or `verify-ca` skips the host name, as in `libpq`.
- The certificate you paste replaces the public authorities for this connector. Several certificates in one text are fine, for example an old and a new CA.
- It is stored encrypted with the username and password. No API response, export or log contains it; the API only returns `hasCaCertificate`.
- An empty field changes nothing: the connection works as described above.

This works the same on AnythingMCP Cloud and self-hosted. The other databases have no such field.

On AnythingMCP Cloud, SQLite is not available, and parameters that point at files on the server are ignored with a warning in the log: `sslcert`, `sslkey`, `sslrootcert` and `options` for PostgreSQL, `tlsCAFile`, `tlsCRLFile` and `tlsCertificateKeyFile` for MongoDB. `sslmode` and every other parameter work as usual. Self-hosted instances accept them all.

On AnythingMCP Cloud the connection string must also name the database host in the address itself, and the driver must connect to that host: `host` and `hostaddr` for PostgreSQL and `socketPath` for MySQL are refused, as are Unix sockets and a missing host. For `mongodb+srv://`, every server listed in the DNS SRV record must be a public address. MongoDB `authMechanism` must be `DEFAULT`, `SCRAM-SHA-1`, `SCRAM-SHA-256`, `PLAIN` or `MONGODB-X509`, written in full: the others, such as `MONGODB-AWS` and `MONGODB-OIDC`, take credentials from the server's environment; use a username and password. Self-hosted instances accept all of these.

On AnythingMCP Cloud and self-hosted, a `#` in the user name, password or host list of a MongoDB connection string must be written as `%23`.

---

## Creating a Database Connector

### Via Web UI

1. Go to **Connectors** > **New Connector**
2. Select **Database** as the type
3. Enter the **Connection String**
4. Set auth type to **Connection String**
5. Click **Create**

For PostgreSQL, an optional **CA certificate** field appears below the connection string (see above).

### Via API

```bash
# PostgreSQL
curl -s http://localhost:4000/api/connectors \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Production DB",
    "type": "DATABASE",
    "baseUrl": "postgresql://readonly:password@db.example.com:5432/myapp",
    "authType": "CONNECTION_STRING"
  }'

# PostgreSQL server with a private CA
curl -s http://localhost:4000/api/connectors \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "$(jq -n --rawfile ca ca.crt '{
    name: "Supabase",
    type: "DATABASE",
    baseUrl: "postgresql://readonly:password@pooler.example.com:5432/postgres",
    authType: "CONNECTION_STRING",
    caCertificate: $ca
  }')"

# MongoDB
curl -s http://localhost:4000/api/connectors \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Analytics MongoDB",
    "type": "DATABASE",
    "baseUrl": "mongodb+srv://reader:password@cluster.mongodb.net/analytics",
    "authType": "CONNECTION_STRING"
  }'
```

### Where the password is stored

You can type the username and password into the connection string, as above. When the connector is saved, AnythingMCP moves them into the connector's encrypted credentials and stores the connection string without them; the database engine puts them back when it connects.

- The dashboard and the API show the connection string without `user:password@`. An older connection string that still holds its password shows it as `********`.
- To change the password, type `user:password@` into the connection string again. A string that still shows `********` keeps the stored password.
- An API request that sends `authConfig` replaces it whole, the moved username and password included. Only a stored CA certificate stays: `PUT /api/connectors/{id}` changes it with `caCertificate`, and an empty `caCertificate` removes it.
- No export contains a password that has moved, an admin export included, so a connector restored from a backup needs it typed in again.
- A connection string the parser cannot read, such as a multi-host MongoDB URL typed with its credentials, keeps them in place; the password is shown as `********`.
- `scripts/secret-literals/report.ts` finds a DATABASE connector whose connection string still carries its password (and the same literal-secret cases other connector types have); `repair.ts` moves it, dry run by default, with a backup table before `--apply`. The backend also moves these at every start (below); the scripts are for checking what that pass could not move, and for an instance that has not restarted onto it yet.

Connectors saved before v0.55.0 kept `user:password@` in the stored connection string. The backend moves those too: every start checks the stored database connection strings once and moves the credentials it still finds, the same way a save does. This needs no setting and works the same on AnythingMCP Cloud and self-hosted. The backend log shows the result with connector ids and counts, never a connection string:

```
Database connection strings: credentials of 2 connectors moved into the encrypted auth config (cm1…, cm2…); 1 left as is (cm3…); 0 failed
```

"Left as is" are connection strings that contain an `@` and that a save would not change either: no password in them, `{{VARIABLE}}` references, a string the parser cannot read, or a connector whose username or password is also set in its credentials. "Failed" names connectors whose stored credentials could not be read or written; they stay unchanged and the next start tries again.

---

## Auto-Generated Tools

When you create a Database connector, AnythingMCP automatically generates three tools:

### 1. Schema Introspection Tool

Lists all tables/collections with their columns/fields and data types.

```
Tool: {connector_name}_schema
Description: Get the database schema (tables, columns, types)
```

### 2. Example Queries Tool

Returns pre-built example queries that demonstrate how to query this database. These are editable static text — you can customize them in the tool editor.

```
Tool: {connector_name}_examples
Description: Show example queries for this database
```

### 3. Dynamic Query Tool

Executes arbitrary SQL queries (PostgreSQL/MySQL/MariaDB/MSSQL/Oracle/SQLite) or MongoDB operations.

```
Tool: {connector_name}_query
Description: Execute a query against the database
Parameters:
  - query (string): The SQL query or MongoDB operation to execute
```

---

## SQL Databases (PostgreSQL, MySQL, MariaDB, MSSQL, Oracle, SQLite)

### Endpoint Mapping

SQL tools use parameterized queries with `$param` interpolation:

```json
{
  "method": "query",
  "path": "SELECT * FROM users WHERE status = $status AND created_at > $since LIMIT $limit"
}
```

Parameters are safely interpolated into the query.

### Static vs Dynamic Queries

| Method | Description |
|--------|-------------|
| `query` | Dynamic — the AI provides the full SQL query |
| `static` | Static — the SQL is pre-defined, AI only provides parameter values |

Static query example:

```json
{
  "name": "get_active_users",
  "description": "Get active users created after a date",
  "parameters": {
    "type": "object",
    "properties": {
      "since": { "type": "string", "description": "Date (YYYY-MM-DD)" },
      "limit": { "type": "integer", "description": "Max results" }
    },
    "required": ["since"]
  },
  "endpointMapping": {
    "method": "static",
    "path": "SELECT id, name, email, created_at FROM users WHERE status = 'active' AND created_at > $since ORDER BY created_at DESC LIMIT $limit"
  }
}
```

---

## MongoDB

### Native MongoDB Tools

MongoDB connectors generate tools that support native MongoDB operations:

- **Aggregation pipelines** — Complex data transformations and analytics
- **CRUD operations** — Find, insert, update, delete
- **Collection queries** — Filter, sort, project, limit

### Endpoint Mapping for MongoDB

```json
{
  "method": "query",
  "path": "db.collection('users').find({ status: 'active' }).sort({ createdAt: -1 }).limit(10)"
}
```

### Example: MongoDB Aggregation

```json
{
  "name": "sales_by_category",
  "description": "Get total sales grouped by product category",
  "parameters": {
    "type": "object",
    "properties": {
      "year": { "type": "integer", "description": "Year to filter" }
    },
    "required": ["year"]
  },
  "endpointMapping": {
    "method": "query",
    "path": "db.collection('orders').aggregate([{$match: {year: $year}}, {$group: {_id: '$category', total: {$sum: '$amount'}}}, {$sort: {total: -1}}])"
  }
}
```

---

## Security Best Practices

> **Important:** Database connectors execute queries directly against your database.

1. **Use read-only credentials** — Create a dedicated database user with SELECT-only permissions. This is the only control that holds for every engine, every function and every stored procedure: AnythingMCP's own checks narrow what a query can do, but they cannot replace the database's permissions.
2. **Limit accessible tables** — Use database-level grants to restrict which tables are visible
3. **Use static queries when possible** — Pre-define queries to prevent unexpected operations
4. **Enable audit logging** — Every query executed through MCP is logged in the audit trail
5. **Use role-based access** — Create MCP roles that whitelist only specific database tools

### How read-only is enforced

A read-only query tool (the default) is checked in two layers before and while it runs:

1. **The statement text.** Only one `SELECT` (or `WITH … SELECT`) is accepted; stacked statements, `SELECT … INTO` and row locks (`FOR UPDATE`) are refused, and so is a data-changing keyword (`INSERT`, `UPDATE`, `DELETE`, `MERGE`, `DROP`, `ALTER`, `CREATE`, `TRUNCATE`, `GRANT`, …) anywhere in the statement, not only at its start: `WITH c AS (SELECT 1) DELETE FROM t` is refused. String literals, quoted identifiers and comments are ignored, read the way the engine reads them, so `updated_at`, `"delete"` or `'DELETE'` still pass. On SQL Server, where a batch needs no semicolons, `EXEC`, `COMMIT`, `ROLLBACK`, `KILL`, `DBCC`, `BULK`, `BACKUP` and similar statements are refused as well.
2. **The database session.** The text check cannot see what a function called by the `SELECT` does, so the statement also runs in a session where the database refuses or undoes writes:

| Engine | How the session is made read-only |
|---|---|
| PostgreSQL | `BEGIN TRANSACTION READ ONLY`, then rolled back |
| MySQL / MariaDB | `START TRANSACTION READ ONLY`, then rolled back (temporary tables can still be written) |
| Oracle | `SET TRANSACTION READ ONLY`, never committed (a function with an autonomous transaction can still write) |
| SAP HANA | `SET TRANSACTION READ ONLY` |
| SQLite | the file is opened read-only |
| Microsoft SQL Server | no read-only mode exists: the statement runs in a transaction that is always rolled back. Actions that leave the database (linked servers, mail, files) are not undone |
| MongoDB | the engine only runs `find` queries |

A read-only session does not cover what leaves it, so the text check also refuses these functions:

| Engine | Refused functions |
|---|---|
| PostgreSQL | `dblink`, `dblink_exec`, `dblink_connect`, `dblink_connect_u`, `dblink_send_query`, `dblink_open` (own connection); `lo_import`, `lo_export`, `lo_unlink`, `lo_create`, `lo_creat`, `lo_from_bytea`, `lo_put`, `pg_read_file`, `pg_read_binary_file`, `pg_ls_*`, `pg_stat_file`, `pg_file_write` and the other adminpack file functions (server files); `set_config` (session settings); `pg_terminate_backend`, `pg_cancel_backend`, `pg_reload_conf`, `pg_rotate_logfile`; `query_to_xml*`, `ts_stat`, `ts_rewrite`, `crosstab*` (they run SQL passed as text, which the check cannot see into) |
| MySQL / MariaDB | `LOAD_FILE()` |
| Microsoft SQL Server | `OPENROWSET`, `OPENDATASOURCE`, `OPENQUERY` |

The list cannot be complete: a function of your own database, or another extension, can still run SQL or reach outside the session. Whether that works depends only on the database user's privileges.

The exceptions above are why a database user with SELECT-only permissions, and no rights on such functions, is still the recommendation for every engine.

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| Connection timeout | Ensure the database is reachable from the AnythingMCP backend container. Check firewall rules |
| SSL required | Add `?sslmode=require` to PostgreSQL connection strings |
| `SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE` or another certificate that could not be verified (PostgreSQL) | The server uses a private CA: paste its certificate in the **CA certificate** field of the connector |
| MySQL charset issues | Add `?charset=utf8mb4` to MySQL/MariaDB connection strings |
| Oracle service name | Ensure the service name (not SID) is used in the connection string path |
| SQLite file not found | Use absolute paths: `sqlite:///absolute/path/to/db.sqlite` |
| MongoDB auth fails | Ensure `authSource=admin` is in the connection string if using admin database for auth |
| Schema introspection empty | Check that the database user has read permissions on `information_schema` (SQL) or the target database (MongoDB) |

---

[Back to README](../../README.md) | [Tool Definition Format](../tool-definition.md) | [API Reference](../api-reference.md)

---

## Denied tables

`connector.config.deniedTables` lists tables a query may not name, as glob patterns: `*` any run of characters, `?` one character, `#` one digit. A statement that mentions a denied table anywhere (FROM, JOIN, a subquery, a quoted or schema-qualified name) is refused before it reaches the database.

```json
{ "readOnly": true, "deniedTables": ["PA####", "HRP####", "salaries", "audit_*"] }
```

Every identifier is checked, not only table positions, so keep the patterns table-shaped: `PA####` blocks SAP's HR infotype tables without also blocking a column called `PARVW`. The list is defence in depth; the database user's grants remain the boundary.

## Timeouts

A statement runs for at most 60 seconds on PostgreSQL, MySQL/MariaDB, Oracle and SAP HANA (SQL Server keeps its 30-second request timeout). On SAP HANA the limit is set per connector with `statementTimeout` on the connection string.

