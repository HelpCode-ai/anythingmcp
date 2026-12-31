import { ForbiddenException } from '@nestjs/common';
import { FIRST_MONTH, GroupHistory, MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, groupName, monthsOf, parseGroupImport } from './usage-groups';
import { UsageGroupsController } from './usage-groups.controller';
import { UsageAnalyticsInputError } from './usage-period';

describe('parseGroupImport', () => {
  it.each([
    ['commas and a header', 'email,group\nana@example.com,Sales\nbo@example.com,IT\n'],
    ['semicolons without a header', 'ana@example.com;Sales\r\nbo@example.com;IT'],
    ['a byte order mark, quotes, spaces, capitals and empty lines', '\uFEFF"E-Mail";"Abteilung"\r\n\r\n" Ana@Example.com ";"Sales"\r\n;\r\nbo@example.com; IT \r\n'],
    ['more columns', 'email,group,note\nana@example.com,Sales,x\nbo@example.com,IT,"y, z"'],
  ])('reads %s', (_label, csv) => {
    expect(parseGroupImport(csv).rows).toEqual([{ email: 'ana@example.com', group: 'Sales' }, { email: 'bo@example.com', group: 'IT' }]);
  });

  it('says which first line it skipped: it may be a person with a wrong address', () => {
    expect(parseGroupImport(' email , group\nana@example.com,Sales').header).toBe('email, group');
    expect(parseGroupImport('ana.example.com;Sales\nbo@example.com;IT')).toEqual({ header: 'ana.example.com, Sales', rows: [{ email: 'bo@example.com', group: 'IT' }] });
    expect(parseGroupImport('ana@example.com,Sales').header).toBeNull();
    expect(parseGroupImport(`${'x'.repeat(900)},y\nana@example.com,Sales`).header).toHaveLength(200);
  });

  it('takes an empty group as none, one spelling per group, and a repeated line once', () => {
    expect(parseGroupImport('a@example.com,"R&D ""core"", one"\nb@example.com,\nc@example.com,Sales\nd@example.com,SALES\nc@example.com,sales').rows).toEqual([
      { email: 'a@example.com', group: 'R&D "core", one' },
      { email: 'b@example.com', group: null },
      { email: 'c@example.com', group: 'Sales' },
      { email: 'd@example.com', group: 'Sales' },
    ]);
  });

  it.each([
    ['', /no rows/],
    ['email,group\n', /no rows/],
    ['email,group\nana@example.com', /^Line 2: two columns/],
    ['email,group\nana@example.com,Sales\nana,Sales', /^Line 3: the first column is not an e-mail address/],
    ['a@example.com,Sales\n\nA@example.com,IT', /^Line 3: this address is in line 1 with another group/],
    [`a@example.com,${'x'.repeat(81)}`, /^Line 1: .*at most 80/],
    ['a@example.com,"Sales', /^Line 1: a quotation mark/],
    [`${'a@example.com,Sales\n'.repeat(MAX_IMPORT_ROWS + 1)}`, /5001 rows/],
    ['x'.repeat(MAX_IMPORT_CHARS + 1), /at most 1000000 characters/],
    [{ length: 1e9 } as unknown as string, /must be text/],
  ])('refuses the whole file for %#', (csv, message) => {
    expect(() => parseGroupImport(csv)).toThrow(message);
    expect(() => parseGroupImport(csv)).toThrow(UsageAnalyticsInputError);
  });
});

describe('groupName', () => {
  it('is one line without spaces around it', () => {
    expect(groupName('  Sales \n\t North ')).toBe('Sales North');
    for (const bad of ['', ' \n ', 'a\u0000b', 'x'.repeat(81)]) expect(() => groupName(bad)).toThrow(UsageAnalyticsInputError);
  });
});

describe('GroupHistory', () => {
  const history = new GroupHistory([{ id: 's', name: 'Sales' }, { id: 'i', name: 'IT' }], [
    { userId: 'moved', groupId: 'i', startMonth: '2026-11' },
    { userId: 'moved', groupId: 's', startMonth: '2026-08' },
    { userId: 'out', groupId: 's', startMonth: FIRST_MONTH },
    { userId: 'out', groupId: null, startMonth: '2026-10' },
    { userId: 'always', groupId: 'i', startMonth: FIRST_MONTH },
  ]);

  it('knows the group of each month', () => {
    expect(['2026-07', '2026-08', '2026-10', '2026-11', '2027-03'].map((m) => history.name(history.at('moved', m)))).toEqual([null, 'Sales', 'Sales', 'IT', 'IT']);
    expect(history.at('out', '2026-09')).toBe('s');
    expect(history.at('out', '2026-10')).toBeNull();
    expect(history.at('unknown', '2026-10')).toBeNull();
  });

  it('knows whether a group applies to every month', () => {
    expect(history.isAlways('always', 'i')).toBe(true);
    expect(history.isAlways('always', 's')).toBe(false);
    expect(history.isAlways('moved', 'i')).toBe(false);
    expect(history.isAlways('out', null)).toBe(false);
    expect(history.isAlways('unknown', null)).toBe(true);
    expect(history.isAlways('unknown', 'i')).toBe(false);
  });

  it('gives a query spans that follow each other', () => {
    const { spans } = history.filter(['s']);
    expect(spans.users.map((u, i) => [u, spans.from[i], spans.until[i], spans.groups[i]])).toEqual(expect.arrayContaining([
      ['moved', '2026-08-01', '2026-11-01', 's'],
      ['moved', '2026-11-01', 'infinity', 'i'],
      ['out', '2000-01-01', '2026-10-01', 's'],
      ['always', '2000-01-01', 'infinity', 'i'],
    ]));
    expect(spans.users).toHaveLength(4);
  });
});

describe('monthsOf', () => {
  it('cuts the first and the last month to the period', () => {
    expect(monthsOf({ from: '2026-11-20', to: '2027-01-05' }).map((m) => [m.month, m.from.toISOString().slice(0, 10), m.until.toISOString().slice(0, 10)])).toEqual([
      ['2026-11', '2026-11-20', '2026-12-01'],
      ['2026-12', '2026-12-01', '2027-01-01'],
      ['2027-01', '2027-01-01', '2027-01-06'],
    ]);
    expect(monthsOf({ from: '2026-11-05', to: '2026-11-05' })).toHaveLength(1);
  });
});

describe('UsageGroupsController', () => {
  const groups = {
    list: jest.fn().mockResolvedValue({ groups: [], members: [] }),
    create: jest.fn().mockResolvedValue({ id: 'g', name: 'Sales' }),
    rename: jest.fn().mockResolvedValue({ id: 'g', name: 'Verkauf', before: 'Sales' }),
    remove: jest.fn().mockResolvedValue({ name: 'Sales', people: 3 }),
    assign: jest.fn().mockResolvedValue({ people: 2 }),
    import: jest.fn(),
  };
  const events = { log: jest.fn().mockResolvedValue(true) };
  const controller = new UsageGroupsController(groups as never, events as never);
  const req = (role: string) => ({ user: { sub: 'u1', role, organizationId: 'org' }, ip: '192.0.2.1', headers: { 'user-agent': 'test' } });
  const logged = () => events.log.mock.calls.map(([e]) => e.metadata);
  const result = { applied: true, newGroups: ['IT'], changes: [{ email: 'ana@example.com', from: null, to: 'IT' }], unchanged: 1, unknown: ['x@example.com'] };
  beforeEach(() => jest.clearAllMocks());

  it.each(['EDITOR', 'VIEWER', ''])('refuses a workspace role "%s"', async (role) => {
    const r = req(role);
    for (const call of [
      () => controller.list(r), () => controller.create(r, { name: 'x' }), () => controller.rename(r, 'g', { name: 'x' }), () => controller.remove(r, 'g'),
      () => controller.assign(r, { userIds: ['u'], groupId: 'g' }), () => controller.import(r, { csv: 'a@example.com,x', apply: true }),
    ]) await expect(call()).rejects.toThrow(ForbiddenException);
    for (const mock of [...Object.values(groups), events.log]) expect(mock).not.toHaveBeenCalled();
  });

  it('writes every change to the security log, and how many people it was, without a name of a group or a person', async () => {
    const admin = req('ADMIN');
    await controller.create(admin, { name: 'Sales' });
    expect(await controller.rename(admin, 'g', { name: 'Verkauf' })).toEqual({ id: 'g', name: 'Verkauf' });
    await controller.remove(admin, 'g');
    await controller.assign(admin, { userIds: ['u7', 'u8'], groupId: 'g', earlierMonths: true });
    groups.import.mockResolvedValue(result);
    await controller.import(admin, { csv: 'x', apply: true });
    expect(logged()).toEqual([
      { action: 'created', groupId: 'g' },
      { action: 'renamed', groupId: 'g' },
      { action: 'deleted', groupId: 'g', people: 3 },
      { action: 'assigned', groupId: 'g', people: 2, earlierMonths: true },
      { action: 'imported', people: 1, earlierMonths: false },
    ]);
    expect(events.log).toHaveBeenCalledWith(expect.objectContaining({ event: 'USAGE_GROUPS_CHANGED', organizationId: 'org', actorUserId: 'u1', ip: '192.0.2.1' }));
  });

  it('writes nothing for a preview or a change of nothing', async () => {
    const admin = req('ADMIN');
    groups.import.mockResolvedValueOnce({ ...result, applied: false }).mockResolvedValueOnce({ ...result, changes: [] });
    await controller.import(admin, { csv: 'x' });
    expect(groups.import).toHaveBeenLastCalledWith('org', { csv: 'x', apply: false, earlierMonths: false });
    await controller.import(admin, { csv: 'x', apply: true });
    groups.assign.mockResolvedValueOnce({ people: 0 });
    await controller.assign(admin, { userIds: ['u7'], groupId: null });
    groups.rename.mockResolvedValueOnce({ id: 'g', name: 'Sales', before: 'Sales' });
    await controller.rename(admin, 'g', { name: 'Sales' });
    expect(events.log).not.toHaveBeenCalled();
  });

  it('answers 400 for what the caller can correct', async () => {
    groups.import.mockRejectedValueOnce(new UsageAnalyticsInputError('Line 2: two columns are needed.'));
    await expect(controller.import(req('ADMIN'), { csv: 'x' })).rejects.toMatchObject({ status: 400, message: 'Line 2: two columns are needed.' });
  });
});
