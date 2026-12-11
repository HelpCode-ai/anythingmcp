import { DatabaseEngine, isAzureSqlHost, mssqlTlsOptions } from './database.engine';

/**
 * SQL Server TLS: Azure SQL refuses unencrypted logins (EENCRYPT), so its
 * hosts encrypt and verify by default; the connection string's `encrypt`
 * and `trustServerCertificate` override the defaults on any host.
 */
describe('DatabaseEngine — SQL Server TLS options', () => {
  const engine = new DatabaseEngine();
  const options = (baseUrl: string) =>
    engine.buildMssqlConfig({ baseUrl, authType: 'NONE' }).options;

  it('encrypts and verifies the certificate on Azure SQL by default', () => {
    expect(options('mssql://u:p@myserver.database.windows.net:1433/archive')).toEqual({
      encrypt: true,
      trustServerCertificate: false,
    });
  });

  it('keeps the unencrypted default on other hosts', () => {
    expect(options('mssql://u:p@sql.example.com/app')).toEqual({
      encrypt: false,
      trustServerCertificate: true,
    });
  });

  it('reads encrypt from the connection string and trusts a self-signed certificate on premises', () => {
    expect(options('mssql://u:p@sql.example.com/app?encrypt=true')).toEqual({
      encrypt: true,
      trustServerCertificate: true,
    });
  });

  it('reads trustServerCertificate, with ADO.NET-style capitalisation', () => {
    expect(
      options('mssql://u:p@sql.example.com/app?Encrypt=True&TrustServerCertificate=False'),
    ).toEqual({ encrypt: true, trustServerCertificate: false });
  });

  it('lets the connection string turn encryption off on an Azure host', () => {
    expect(options('mssql://u:p@x.database.windows.net/db?encrypt=false')).toEqual({
      encrypt: false,
      trustServerCertificate: false,
    });
  });

  it('accepts encrypt=strict (TDS 8.0)', () => {
    expect(options('mssql://u:p@x.database.windows.net/db?encrypt=strict')?.encrypt).toBe('strict');
  });

  it('keeps the database name when a query string is present', () => {
    const cfg = engine.buildMssqlConfig({
      baseUrl: 'mssql://u:p@x.database.windows.net:1433/archive?encrypt=true',
      authType: 'NONE',
    });
    expect(cfg.database).toBe('archive');
    expect(cfg.server).toBe('x.database.windows.net');
  });

  it('refuses a value it cannot read', () => {
    expect(() => options('mssql://u:p@sql.example.com/app?encrypt=maybe')).toThrow(
      'encrypt must be true or false',
    );
    expect(() => mssqlTlsOptions('h', new URLSearchParams('trustServerCertificate=x'))).toThrow(
      'trustServerCertificate must be true or false',
    );
  });

  it('recognises the Azure SQL host families', () => {
    expect(isAzureSqlHost('a.database.windows.net')).toBe(true);
    expect(isAzureSqlHost('A.DATABASE.WINDOWS.NET.')).toBe(true);
    expect(isAzureSqlHost('a.database.usgovcloudapi.net')).toBe(true);
    expect(isAzureSqlHost('a.database.chinacloudapi.cn')).toBe(true);
    expect(isAzureSqlHost('ws.sql.azuresynapse.net')).toBe(true);
    expect(isAzureSqlHost('x.datawarehouse.fabric.microsoft.com')).toBe(true);
    expect(isAzureSqlHost('database.windows.net.evil.com')).toBe(false);
    expect(isAzureSqlHost('sql.example.com')).toBe(false);
  });
});
