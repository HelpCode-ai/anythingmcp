import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UsageAnalyticsEngine } from './usage-analytics.engine';
import { UsageReportController } from './usage-report.controller';
import { toCsv } from './usage-report.csv';
import { UsageReportExportDto, UsageReportQueryDto } from './usage-report.dto';
import { USAGE_REPORT_EXPORT_MAX_ROWS, UsageReportService } from './usage-report.service';

describe('toCsv', () => {
  const cells = (value: string, separator: ',' | ';' = ',') => toCsv(['h'], [[value]], separator).split('\r\n').slice(1, -1).join('\r\n');

  it('writes a byte order mark, a header and one line per row', () => {
    expect(toCsv(['name', 'calls'], [['Zoë', 3], [null, 0]], ';')).toBe('\uFEFFname;calls\r\nZoë;3\r\n;0\r\n');
  });

  it.each([
    ['=HYPERLINK("https://example.invalid")', `"'=HYPERLINK(""https://example.invalid"")"`],
    ['+1', "'+1"],
    ['-1', "'-1"],
    ['@SUM(A1)', "'@SUM(A1)"],
    [' =1+1', "' =1+1"],
    ['\t=1', `"'\t'=1"`],
    ['＝1', "'＝1"],
  ])('does not let a spreadsheet run %j', (value, expected) => {
    expect(cells(value)).toBe(expected);
  });

  it('quotes separators and quotes, so a name cannot add a column', () => {
    expect(cells('Doe, Jane')).toBe('"Doe, Jane"');
    expect(cells('Doe;Jane', ';')).toBe('"Doe;Jane"');
    expect(cells('a"b')).toBe('"a""b"');
  });

  it('makes a line break a space, so a name cannot start a row', () => {
    expect(cells('a\r\n=1')).toBe('a =1');
    expect(cells('\r=1')).toBe("' =1");
    expect(cells('a\u2028\v\fb')).toBe('a b');
  });

  it.each([',', ';'] as const)('written with "%s", has no formula either when it is opened with another separator', (separator) => {
    for (const name of ['Sales;=1+1;x', 'Sales,+1', 'Sales\t@SUM(A1)', 'Sales; "=1+1";x', 'Sales;\n-1', 'a;;=1', 'Sales;＝1']) {
      const line = cells(name, separator);
      for (const other of [',', ';', '\t']) {
        // The simplest reader: splits at every separator and drops quotes and spaces.
        for (const field of line.split(other)) expect(field.replace(/^[\s"]+/, '')).not.toMatch(/^[=+\-@＝]/);
      }
    }
    expect(cells('R&D; north, west', separator)).toBe('"R&D; north, west"');
  });
});

describe('usage report parameters', () => {
  const parse = <T extends object>(dto: new () => T, query: Record<string, unknown>) => {
    const value = plainToInstance(dto, query);
    return { value, errors: validateSync(value, { whitelist: true, forbidNonWhitelisted: true }).map((e) => e.property) };
  };

  it('reads lists from one or several parameters', () => {
    const { value, errors } = parse(UsageReportQueryDto, { people: 'a,b', connectors: ['c', 'd,e'], limit: '20', offset: '40', view: 'detail' });
    expect(errors).toEqual([]);
    expect(value).toMatchObject({ people: ['a', 'b'], connectors: ['c', 'd', 'e'], limit: 20, offset: 40 });
    expect(parse(UsageReportQueryDto, { people: '' }).value.people).toEqual([]);
    expect(parse(UsageReportQueryDto, {}).errors).toEqual([]);
  });

  it.each([
    [{ from: '1.11.2026' }, 'from'],
    [{ to: ['2026-11-01', 'x'] }, 'to'],
    [{ view: 'raw' }, 'view'],
    [{ limit: '201' }, 'limit'],
    [{ limit: '0' }, 'limit'],
    [{ offset: '-1' }, 'offset'],
    [{ people: { not: 'a' } }, 'people'],
    [{ people: Array.from({ length: 101 }, (_, i) => `u${i}`).join(',') }, 'people'],
    [{ connectors: 'x'.repeat(65) }, 'connectors'],
  ])('refuses %j', (query, property) => {
    expect(parse(UsageReportQueryDto, query).errors).toEqual([property]);
  });

  it('refuses another separator', () => {
    expect(parse(UsageReportExportDto, { separator: '|' }).errors).toEqual(['separator']);
  });
});

describe('UsageReportController', () => {
  const file = { fileName: 'f.csv', csv: 'x', log: { from: 'a', to: 'b', view: 'person', names: true, rows: 2 } };
  const reports = {
    report: jest.fn().mockResolvedValue({ rows: [], view: 'person', names: true, period: { from: 'a', to: 'b', days: 1 } }),
    options: jest.fn().mockResolvedValue({ names: false, period: { from: 'a', to: 'b' } }),
    export: jest.fn().mockResolvedValue(file),
  };
  const events = { log: jest.fn().mockResolvedValue(true) };
  const res = { setHeader: jest.fn() };
  const controller = new UsageReportController(reports as never, events as never);
  const req = (role: string) => ({ user: { sub: 'u1', role, organizationId: 'org' }, ip: '192.0.2.1', headers: { 'user-agent': 'test' } });
  beforeEach(() => jest.clearAllMocks());

  it.each(['EDITOR', 'VIEWER', ''])('refuses a workspace role "%s"', async (role) => {
    await expect(controller.report(req(role), {}, res as never)).rejects.toThrow(ForbiddenException);
    await expect(controller.options(req(role), {}, res as never)).rejects.toThrow(ForbiddenException);
    await expect(controller.export(req(role), {}, res as never)).rejects.toThrow(ForbiddenException);
    for (const mock of [...Object.values(reports), events.log]) expect(mock).not.toHaveBeenCalled();
  });

  it('answers for the workspace of the administrator, and is never cached', async () => {
    await controller.report(req('ADMIN'), { view: 'person' }, res as never);
    await controller.options(req('ADMIN'), {}, res as never);
    expect(reports.report).toHaveBeenCalledWith(expect.objectContaining({ sub: 'u1', organizationId: 'org' }), { view: 'person' });
    expect(reports.options).toHaveBeenCalledWith(expect.objectContaining({ sub: 'u1', organizationId: 'org' }), {});
    expect(res.setHeader.mock.calls).toEqual([['Cache-Control', 'no-store'], ['Cache-Control', 'no-store']]);
  });

  it('records who read the page, once an hour', async () => {
    const own = new UsageReportController(reports as never, events as never);
    const at = jest.spyOn(Date, 'now').mockReturnValue(0);
    try {
      reports.report.mockRejectedValueOnce(new Error('off'));
      await expect(own.report(req('ADMIN'), {}, res as never)).rejects.toThrow('off');
      expect(events.log).not.toHaveBeenCalled();
      for (let i = 0; i < 3; i++) await own.report(req('ADMIN'), {}, res as never);
      expect(events.log).toHaveBeenCalledTimes(1);
      expect(events.log).toHaveBeenCalledWith(expect.objectContaining({
        event: 'USAGE_REPORT_VIEWED', organizationId: 'org', actorUserId: 'u1', metadata: { from: 'a', to: 'b', view: 'person', names: true },
      }));
      at.mockReturnValue(3_600_000);
      await own.report(req('ADMIN'), {}, res as never);
      expect(events.log).toHaveBeenCalledTimes(2);
    } finally {
      at.mockRestore();
    }
  });

  it('records a view with names also when one without names came first, and the list of people as well', async () => {
    const own = new UsageReportController(reports as never, events as never);
    const report = (names: boolean) => ({ rows: [], view: 'connector', names, period: { from: 'a', to: 'b', days: 1 } });
    const logged = () => events.log.mock.calls.map(([e]) => [e.metadata.view, e.metadata.names]);
    reports.report.mockResolvedValueOnce(report(false)).mockResolvedValueOnce(report(false));
    await own.report(req('ADMIN'), {}, res as never);
    await own.report(req('ADMIN'), {}, res as never);
    await own.options(req('ADMIN'), {}, res as never);
    expect(logged()).toEqual([['connector', false]]);
    reports.options.mockResolvedValueOnce({ names: true, period: { from: 'a', to: 'b' }, people: [] });
    await own.options(req('ADMIN'), {}, res as never);
    await own.report(req('ADMIN'), {}, res as never);
    expect(logged()).toEqual([['connector', false], ['filters', true]]);
  });

  it('tries again to record a view that could not be stored', async () => {
    const own = new UsageReportController(reports as never, events as never);
    events.log.mockResolvedValueOnce(false);
    for (let i = 0; i < 3; i++) await own.report(req('ADMIN'), {}, res as never);
    expect(events.log).toHaveBeenCalledTimes(2);
  });

  it('gives out no file when the export could not be recorded', async () => {
    events.log.mockResolvedValueOnce(false);
    await expect(controller.export(req('ADMIN'), {}, res as never)).rejects.toMatchObject({ status: 503 });
    expect(res.setHeader).not.toHaveBeenCalled();
  });

  it('records an export, without the names of the people it was limited to', async () => {
    expect(await controller.export(req('ADMIN'), { people: ['u7'], connectors: ['c1', 'c2'] }, res as never)).toBe('x');
    expect(events.log).toHaveBeenCalledWith({
      event: 'USAGE_REPORT_EXPORTED', actorType: 'USER', organizationId: 'org', actorUserId: 'u1',
      metadata: { ...file.log, people: 1, connectors: 2, groups: 0 }, ip: '192.0.2.1', userAgent: 'test',
    });
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="f.csv"');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  it('records nothing when there is no file', async () => {
    reports.export.mockRejectedValueOnce(new Error('off'));
    await expect(controller.export(req('ADMIN'), {}, res as never)).rejects.toThrow('off');
    expect(events.log).not.toHaveBeenCalled();
  });
});

describe('UsageReportService', () => {
  const settings = { get: jest.fn().mockResolvedValue({ enabled: true, names: true }) };
  const engine = { query: jest.fn(), people: jest.fn().mockResolvedValue(new Map()), guarded: UsageAnalyticsEngine.prototype.guarded, logger: { error: jest.fn() } };
  const roles = { isWorkspaceAdmin: jest.fn().mockResolvedValue(true) };
  const none = { findMany: jest.fn().mockResolvedValue([]) };
  const groups = { memberGroup: none, memberGroupAssignment: none };
  const service = new UsageReportService(groups as never, engine as never, settings as never, roles as never);
  const reader = { sub: 'u1', organizationId: 'org' };
  beforeEach(() => settings.get.mockReset().mockResolvedValue({ enabled: true, names: true }));

  it('refuses an export that would be cut', async () => {
    engine.query.mockResolvedValue([{ user_id: 'u', calls: 1, errors: 0, total_rows: USAGE_REPORT_EXPORT_MAX_ROWS + 1 }]);
    await expect(service.export(reader, { from: '2026-11-01', to: '2026-11-30' })).rejects.toThrow(/50001 rows.*shorter period/);
  });

  it('refuses a period that is not one', async () => {
    await expect(service.report(reader, { from: '2026-02-31', to: '2026-03-01' })).rejects.toMatchObject({ status: 400 });
    await expect(service.report(reader, { from: '2025-01-01', to: '2026-12-01' })).rejects.toMatchObject({ status: 400 });
  });

  it('answers 400 for a year PostgreSQL refuses, and 503 without the words of the database', async () => {
    await expect(service.report(reader, { from: '0001-01-01', to: '0001-01-02' })).rejects.toMatchObject({ status: 400 });
    engine.query.mockRejectedValue(new Error('column "secret_column" does not exist'));
    const failure = await service.report(reader, { from: '2026-11-01', to: '2026-11-30' }).catch((e) => e);
    expect(failure.status).toBe(503);
    expect(JSON.stringify(failure.getResponse())).not.toContain('secret_column');
  });

  it('hides an e-mail address in a connector name while user names are off', async () => {
    settings.get.mockResolvedValue({ enabled: true, names: false });
    engine.query.mockResolvedValue([{ user_id: null, connector_id: 'c', connector_name: 'CRM jane@example.com', calls: 1, errors: 0, active_users: 1, total_rows: 1 }]);
    const { csv } = await service.export(reader, { view: 'connector', from: '2026-11-01', to: '2026-11-30' });
    expect(csv).toContain('CRM (e-mail address)');
    const prisma = { ...groups, connector: { findMany: jest.fn().mockResolvedValue([{ id: 'c', name: 'CRM jane@example.com' }]) } };
    const options = await new UsageReportService(prisma as never, engine as never, settings as never, roles as never).options(reader, {});
    expect(options).toMatchObject({ names: false, connectors: [{ id: 'c', name: 'CRM (e-mail address)' }], people: [] });
  });

  it('what changes while a report is computed applies to it', async () => {
    const people = new Map([['u', { id: 'u', name: 'Jane', email: 'jane@example.invalid', status: 'active' }]]);
    engine.query.mockReset().mockResolvedValue([{ user_id: 'u', calls: 1, errors: 0, active_days: 1, total_rows: 1 }]);
    engine.people.mockResolvedValue(people);
    const read = () => service.export(reader, { from: '2026-11-02', to: '2026-11-03' });
    expect((await read()).csv).toContain('Jane');

    const on = { enabled: true, names: true };
    settings.get.mockResolvedValueOnce(on).mockResolvedValueOnce({ enabled: true, names: false });
    await expect(read()).rejects.toMatchObject({ status: 503 });
    settings.get.mockResolvedValueOnce(on).mockResolvedValueOnce({ enabled: false, names: false });
    await expect(read()).rejects.toMatchObject({ status: 409 });
    roles.isWorkspaceAdmin.mockResolvedValueOnce(false);
    await expect(read()).rejects.toMatchObject({ status: 403 });
    expect(roles.isWorkspaceAdmin).toHaveBeenLastCalledWith('u1', 'org');
  });

  it('refuses a period that ends later than tomorrow', async () => {
    await expect(service.report(reader, { from: '9999-12-01', to: '9999-12-31' })).rejects.toMatchObject({ status: 400 });
  });
});
