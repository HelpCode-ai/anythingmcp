import { ContractFacts, decide, EndedWorkspace, isKept } from './workspace-retention.rule';

const NOW = new Date('2027-03-01T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const INTERNAL = ['anythingmcp.com'];

const workspace = (over: Partial<EndedWorkspace> = {}): EndedWorkspace => ({
  organizationId: 'org1',
  licenceKeys: ['K1'],
  licenceEnd: daysAgo(100),
  emails: ['a@example.com'],
  memberOfPayingWorkspace: false,
  keepUntil: null,
  hasConnectors: true,
  ...over,
});
const facts = (over: Partial<ContractFacts> = {}): ContractFacts => ({
  organizationId: 'org1',
  payment: null,
  paid: false,
  dpaAccepted: false,
  contractEndedAt: null,
  licenceExpiresAt: null,
  manualLicence: false,
  ...over,
});
const run = (w: Partial<EndedWorkspace>, f: Partial<ContractFacts> | null) =>
  decide(workspace(w), f && facts(f), NOW, INTERNAL);

describe('how long an ended workspace is kept', () => {
  it('a paid contract: 28 days from the day Stripe ended it, whatever the licence row says', () => {
    expect(run({}, { paid: true, contractEndedAt: daysAgo(27.9) })).toMatchObject({ kind: 'contract', due: false });
    expect(run({}, { paid: true, contractEndedAt: daysAgo(28) })).toMatchObject({ kind: 'contract', due: true, holds: [] });
  });

  it('an accepted DPA makes it a contract, also when nothing was ever paid', () => {
    expect(run({}, { dpaAccepted: true, contractEndedAt: daysAgo(29) })).toMatchObject({ kind: 'contract', due: true });
  });

  it('a trial: 60 days, also a card trial that was never charged', () => {
    expect(run({ licenceEnd: daysAgo(59.9) }, {})).toMatchObject({ kind: 'trial', due: false });
    expect(run({ licenceEnd: daysAgo(60) }, {})).toMatchObject({ kind: 'trial', due: true, holds: [] });
    expect(run({ licenceEnd: null }, { contractEndedAt: daysAgo(40) })).toMatchObject({ kind: 'trial', due: false });
  });

  it('a trial counts from the latest date anyone has, so an extension is not missed', () => {
    expect(run({ licenceEnd: daysAgo(70) }, { licenceExpiresAt: daysAgo(50) }).due).toBe(false);
    expect(run({ licenceEnd: daysAgo(50) }, { licenceExpiresAt: daysAgo(70) }).due).toBe(false);
  });
});

describe('what holds a workspace back', () => {
  it.each([
    ['payment', {}, { payment: 'own' }],
    ['payment_same_address', {}, { payment: 'same_address' }],
    ['payment_unclear', {}, { payment: 'unclear' }],
    ['manual_licence', {}, { manualLicence: true }],
    ['no_end_date', { licenceEnd: null }, {}],
    ['no_end_date', {}, { paid: true }],
    ['member_of_paying_workspace', { memberOfPayingWorkspace: true }, {}],
    ['internal', { emails: ['a@example.com', 'Someone@AnythingMCP.com'] }, {}],
    ['keep_list', { keepUntil: new Date('2027-03-01T00:00:00Z') }, {}],
  ] as Array<[string, Partial<EndedWorkspace>, Partial<ContractFacts>]>)('%s', (reason, w, f) => {
    expect(run(w, f)).toMatchObject({ due: true, holds: [reason] });
  });

  it('a customer who still pays, past due included, has no ended contract', () => {
    expect(run({ licenceEnd: null }, { paid: true, payment: 'own' })).toMatchObject({ due: false, holds: ['payment'] });
  });

  it('no answer from the licence site is never read as "no payment"', () => {
    expect(run({}, null)).toMatchObject({ kind: 'unknown', holds: ['site_unavailable'] });
  });

  it('a domain that only ends like an internal one is a customer', () => {
    expect(run({ emails: ['a@notanythingmcp.com', 'anythingmcp.com@example.com'] }, {}).holds).toEqual([]);
  });

  it('the last day of a keep list entry still counts, the day after does not', () => {
    const until = new Date('2027-02-28T00:00:00Z');
    expect(isKept(until, new Date('2027-02-28T23:59:59Z'))).toBe(true);
    expect(isKept(until, new Date('2027-03-01T00:00:00Z'))).toBe(false);
  });
});
