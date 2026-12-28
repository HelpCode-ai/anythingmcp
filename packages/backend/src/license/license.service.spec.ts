import axios from 'axios';
import { LicenseService, isLivePaidLicence, periodEndCheckDue } from './license.service';

type MockLicense = {
  id: string;
  licenseKey: string;
  plan: string;
  status: string;
  features: Record<string, unknown> | null;
  expiresAt: Date | null;
  lastVerifiedAt: Date | null;
  instanceId: string | null;
  activatedAt: Date | null;
  organizationId: string | null;
  createdAt: Date;
  billing?: unknown;
};

function mkLicense(p: Partial<MockLicense>): MockLicense {
  return {
    id: p.id || 'id-' + Math.random().toString(36).slice(2, 8),
    licenseKey: p.licenseKey || 'AMCP-0000-0000-0000-0000',
    plan: p.plan || 'starter',
    status: p.status || 'active',
    features: p.features ?? null,
    expiresAt: p.expiresAt ?? null,
    lastVerifiedAt: p.lastVerifiedAt ?? null,
    instanceId: p.instanceId ?? 'instance-1',
    activatedAt: p.activatedAt ?? null,
    organizationId: p.organizationId ?? null,
    createdAt: p.createdAt ?? new Date(),
    billing: p.billing ?? null,
  };
}

function makeService({ isCloud, licenses, settings }: {
  isCloud: boolean;
  licenses: MockLicense[];
  settings?: Record<string, string>;
}) {
  const settingsStore: Record<string, string> = { ...(settings || {}) };
  const prisma = {
    license: {
      findFirst: jest.fn(async ({ where, orderBy: _orderBy }: any) => {
        const matches = licenses.filter((l) => {
          if (where?.organizationId !== undefined && l.organizationId !== where.organizationId) return false;
          if (where?.status && l.status !== where.status) return false;
          return true;
        });
        return matches[0] || null;
      }),
      findUnique: jest.fn(async ({ where }: any) =>
        licenses.find((l) => l.licenseKey === where.licenseKey) || null,
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const lic = licenses.find((l) => l.id === where.id);
        if (lic) Object.assign(lic, data);
        return lic;
      }),
    },
  };
  const siteSettings = {
    get: jest.fn(async (key: string) => settingsStore[key] ?? null),
    set: jest.fn(async (key: string, value: string) => { settingsStore[key] = value; }),
  };
  const deployment = { isCloud: () => isCloud, isSelfHosted: () => !isCloud, mode: isCloud ? 'cloud' : 'self-hosted' };
  const svc = new LicenseService(prisma as any, siteSettings as any, deployment as any);
  return { svc, prisma, siteSettings, settingsStore };
}

describe('LicenseService — tenant scoping', () => {
  describe('getCurrentLicense (cloud)', () => {
    it('returns the license that belongs to the calling org', async () => {
      const orgALicense = mkLicense({ licenseKey: 'AMCP-A', organizationId: 'org-a', plan: 'starter' });
      const { svc } = makeService({
        isCloud: true,
        licenses: [orgALicense],
        settings: { license_key: 'AMCP-A' },
      });
      const result = await svc.getCurrentLicense('org-a');
      expect(result?.licenseKey).toBe('AMCP-A');
    });

    it('returns null for an org that has no license, even if the global pointer is set', async () => {
      // The scenario from a user bug report:
      // org B has no license of its own but site_settings.license_key still
      // points at org A's key. Pre-fix the lookup would resolve to A's key.
      const orgALicense = mkLicense({ licenseKey: 'AMCP-A', organizationId: 'org-a', plan: 'starter' });
      const { svc } = makeService({
        isCloud: true,
        licenses: [orgALicense],
        settings: { license_key: 'AMCP-A' },
      });
      const result = await svc.getCurrentLicense('org-b');
      expect(result).toBeNull();
    });

    it('does not auto-bind an unassigned license to a requesting org', async () => {
      const orphan = mkLicense({ licenseKey: 'AMCP-ORPH', organizationId: null, plan: 'enterprise' });
      const { svc, prisma } = makeService({
        isCloud: true,
        licenses: [orphan],
        settings: {},
      });
      const result = await svc.getCurrentLicense('org-x');
      expect(result).toBeNull();
      expect(prisma.license.update).not.toHaveBeenCalled();
      expect(orphan.organizationId).toBeNull();
    });
  });

  describe('getCurrentLicense (self-hosted)', () => {
    it('still falls back to the site_settings global key for single-tenant installs', async () => {
      const global = mkLicense({ licenseKey: 'AMCP-SH', organizationId: null, plan: 'business' });
      const { svc } = makeService({
        isCloud: false,
        licenses: [global],
        settings: { license_key: 'AMCP-SH' },
      });
      const result = await svc.getCurrentLicense();
      expect(result?.licenseKey).toBe('AMCP-SH');
    });

    it('auto-binds an orphan license to the calling org on first request', async () => {
      const orphan = mkLicense({ licenseKey: 'AMCP-ORPH', organizationId: null });
      const { svc, prisma } = makeService({
        isCloud: false,
        licenses: [orphan],
        settings: { license_key: 'AMCP-ORPH' },
      });
      await svc.getCurrentLicense('org-y');
      expect(prisma.license.update).toHaveBeenCalled();
      expect(orphan.organizationId).toBe('org-y');
    });
  });

  describe('verifyOnStartup', () => {
    it('is a no-op in cloud mode (per-org verification happens elsewhere)', async () => {
      const { svc, siteSettings } = makeService({ isCloud: true, licenses: [] });
      await svc.verifyOnStartup();
      expect(siteSettings.get).not.toHaveBeenCalledWith('license_key');
    });
  });
});

describe('LicenseService — a licence key stays with its workspace', () => {
  const KEY = 'AMCP-1111-2222-3333-4444';

  function withUpsert(ctx: ReturnType<typeof makeService>, licenses: MockLicense[]) {
    const upsert = jest.fn(async ({ where, update, create }: any) => {
      const lic = licenses.find((l) => l.licenseKey === where.licenseKey);
      if (lic) return Object.assign(lic, update);
      const created = mkLicense({ ...create });
      licenses.push(created);
      return created;
    });
    (ctx.prisma.license as any).upsert = upsert;
    // Remote verification answers "valid"; activation is fire-and-forget.
    jest.spyOn(ctx.svc, 'verifyLicense').mockResolvedValue({ valid: true, plan: 'team' } as any);
    jest.spyOn(ctx.svc, 'activateLicense').mockResolvedValue(true);
    jest.spyOn(ctx.svc as any, 'getInstanceId').mockResolvedValue('instance-1');
    return upsert;
  }

  it('refuses to move a paying workspace’s key into another workspace (cloud)', async () => {
    const licenses = [mkLicense({ licenseKey: KEY, plan: 'team', organizationId: 'org-paying' })];
    const ctx = makeService({ isCloud: true, licenses });
    const upsert = withUpsert(ctx, licenses);

    await expect(ctx.svc.setLicenseKey(KEY, 'org-attacker')).rejects.toThrow(/already active in another workspace/);
    expect(upsert).not.toHaveBeenCalled();
    expect(ctx.svc.verifyLicense).not.toHaveBeenCalled();
    // The paying workspace still holds its licence.
    expect(licenses[0].organizationId).toBe('org-paying');
    expect(await ctx.svc.getCurrentLicense('org-paying')).toMatchObject({ licenseKey: KEY, plan: 'team' });
    expect(await ctx.svc.getCurrentLicense('org-attacker')).toBeNull();
  });

  it('still lets the owning workspace re-enter its own key', async () => {
    const licenses = [mkLicense({ licenseKey: KEY, organizationId: 'org-paying' })];
    const ctx = makeService({ isCloud: true, licenses });
    const upsert = withUpsert(ctx, licenses);

    await expect(ctx.svc.setLicenseKey(KEY, 'org-paying')).resolves.toMatchObject({ licenseKey: KEY });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('binds a fresh key — bought on the website, never activated — to the first workspace', async () => {
    const licenses: MockLicense[] = [];
    const ctx = makeService({ isCloud: true, licenses });
    withUpsert(ctx, licenses);

    await expect(ctx.svc.setLicenseKey(KEY, 'org-new')).resolves.toMatchObject({ licenseKey: KEY });
    expect(licenses[0].organizationId).toBe('org-new');
  });

  it('stores the billing snapshot when a key is bound for the first time (cloud)', async () => {
    const licenses: MockLicense[] = [];
    const ctx = makeService({ isCloud: true, licenses });
    const upsert = withUpsert(ctx, licenses);
    (ctx.svc.verifyLicense as jest.Mock).mockResolvedValue({
      valid: true,
      plan: 'starter',
      billing: { status: 'trialing', interval: 'month', trialEnd: '2026-11-16T00:00:00.000Z', cancelling: false },
    });

    await ctx.svc.setLicenseKey(KEY, 'org-new');
    const arg = upsert.mock.calls[0][0];
    expect(arg.create.billing).toMatchObject({ status: 'trialing', interval: 'month' });
    expect(arg.update.billing).toMatchObject({ status: 'trialing' });
  });

  it('leaves billing alone when the site sends none', async () => {
    const licenses: MockLicense[] = [];
    const ctx = makeService({ isCloud: true, licenses });
    const upsert = withUpsert(ctx, licenses);

    await ctx.svc.setLicenseKey(KEY, 'org-new');
    const arg = upsert.mock.calls[0][0];
    expect(arg.create).not.toHaveProperty('billing');
    expect(arg.update).not.toHaveProperty('billing');
  });

  it.each(['community', 'trial'])('refuses a %s key on Cloud with a clear message, storing nothing', async (plan) => {
    const licenses: MockLicense[] = [];
    const ctx = makeService({ isCloud: true, licenses });
    const upsert = withUpsert(ctx, licenses);
    (ctx.svc.verifyLicense as jest.Mock).mockResolvedValue({ valid: true, plan });

    await expect(ctx.svc.setLicenseKey(KEY, 'org-new')).rejects.toThrow('This licence is for self-hosted installations');
    expect(upsert).not.toHaveBeenCalled();
    expect(ctx.svc.activateLicense).not.toHaveBeenCalled();
    expect(licenses).toHaveLength(0);
  });

  it('refuses a Cloud key whose answer names no plan (it would be stored as community)', async () => {
    const licenses: MockLicense[] = [];
    const ctx = makeService({ isCloud: true, licenses });
    const upsert = withUpsert(ctx, licenses);
    (ctx.svc.verifyLicense as jest.Mock).mockResolvedValue({ valid: true });

    await expect(ctx.svc.setLicenseKey(KEY, 'org-new')).rejects.toThrow('This licence is for self-hosted installations');
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(['community', 'trial'])('still activates a %s key on self-hosted', async (plan) => {
    const licenses: MockLicense[] = [];
    const ctx = makeService({ isCloud: false, licenses });
    const upsert = withUpsert(ctx, licenses);
    (ctx.svc.verifyLicense as jest.Mock).mockResolvedValue({ valid: true, plan });

    await expect(ctx.svc.setLicenseKey(KEY, 'org-a')).resolves.toMatchObject({ licenseKey: KEY, plan });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('does not apply to self-hosted, where one admin owns every workspace', async () => {
    const licenses = [mkLicense({ licenseKey: KEY, organizationId: 'org-a' })];
    const ctx = makeService({ isCloud: false, licenses });
    const upsert = withUpsert(ctx, licenses);

    await expect(ctx.svc.setLicenseKey(KEY, 'org-b')).resolves.toMatchObject({ licenseKey: KEY });
    expect(upsert).toHaveBeenCalledTimes(1);
  });
});

describe('LicenseService — bindings are reported to the licence site', () => {
  const KEY = 'AMCP-1111-2222-3333-4444';
  const OLD = process.env.LICENSE_SERVICE_TOKEN;
  const axios = require('axios');
  beforeEach(() => {
    process.env.LICENSE_SERVICE_TOKEN = 'svc-token-0123456789abcdef';
  });
  afterEach(() => {
    process.env.LICENSE_SERVICE_TOKEN = OLD;
    jest.restoreAllMocks();
  });

  it('tells the licence site which workspace a key was activated in (cloud), as this server', async () => {
    const licenses = [mkLicense({ licenseKey: KEY, organizationId: 'org-1' })];
    const { svc, prisma } = makeService({ isCloud: true, licenses, settings: { instance_id: 'cloud-1' } });
    (prisma.license.update as jest.Mock).mockResolvedValue({});
    const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { activated: true } });

    await expect(svc.activateLicense(KEY, 'org-1')).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/license\/activate$/),
      { licenseKey: KEY, instanceId: 'cloud-1', organizationId: 'org-1' },
      expect.objectContaining({ headers: { 'x-amcp-service-token': 'svc-token-0123456789abcdef' } }),
    );
  });

  it('sends no workspace from a self-hosted instance', async () => {
    const { svc, prisma } = makeService({ isCloud: false, licenses: [], settings: { instance_id: 'inst-1' } });
    (prisma.license.update as jest.Mock).mockResolvedValue({});
    const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { activated: true } });

    await svc.activateLicense(KEY, 'org-1');
    expect(post.mock.calls[0][1]).toEqual({ licenseKey: KEY, instanceId: 'inst-1' });
  });

  it('reports a refused move with both workspaces, and still refuses it', async () => {
    const licenses = [mkLicense({ licenseKey: KEY, plan: 'team', organizationId: 'org-paying' })];
    const { svc } = makeService({ isCloud: true, licenses });
    const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { reported: true } });

    await expect(svc.setLicenseKey(KEY, 'org-other')).rejects.toThrow(/already active in another workspace/);
    await new Promise((r) => setImmediate(r));
    expect(post).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/license\/rebind-attempt$/),
      { licenseKey: KEY, organizationId: 'org-other', boundOrganizationId: 'org-paying' },
      expect.objectContaining({ headers: { 'x-amcp-service-token': 'svc-token-0123456789abcdef' } }),
    );
    expect(licenses[0].organizationId).toBe('org-paying');
  });

  it('refuses the move even when the report cannot be delivered', async () => {
    const licenses = [mkLicense({ licenseKey: KEY, organizationId: 'org-paying' })];
    const { svc } = makeService({ isCloud: true, licenses });
    jest.spyOn(axios, 'post').mockRejectedValue(new Error('down'));

    await expect(svc.setLicenseKey(KEY, 'org-other')).rejects.toThrow(/already active in another workspace/);
  });

  it('reports nothing without a service token (self-hosted has none)', async () => {
    delete process.env.LICENSE_SERVICE_TOKEN;
    const { svc } = makeService({ isCloud: true, licenses: [] });
    const post = jest.spyOn(axios, 'post');
    await svc.reportRebindAttempt(KEY, 'org-b', 'org-a');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('LicenseService — billing portal', () => {
  const OLD = process.env.LICENSE_SERVICE_TOKEN;
  afterEach(() => {
    process.env.LICENSE_SERVICE_TOKEN = OLD;
    jest.restoreAllMocks();
  });

  it('presents the service token, because a licence key alone no longer opens a portal', async () => {
    process.env.LICENSE_SERVICE_TOKEN = 'svc-token-0123456789abcdef';
    const licenses = [mkLicense({ licenseKey: 'AMCP-AAAA-BBBB-CCCC-DDDD', organizationId: 'org-1' })];
    const { svc } = makeService({ isCloud: true, licenses });
    const axios = require('axios');
    const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { url: 'https://billing.stripe.com/p/session/x' } });

    await expect(svc.createBillingPortalSession('org-1')).resolves.toEqual({ url: 'https://billing.stripe.com/p/session/x' });
    expect(post).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/billing\/portal$/),
      expect.objectContaining({ licenseKey: 'AMCP-AAAA-BBBB-CCCC-DDDD' }),
      expect.objectContaining({ headers: { 'x-amcp-service-token': 'svc-token-0123456789abcdef' } }),
    );
  });

  // A card trial whose first charge was declined: the licence is revoked while
  // Stripe retries the subscription. "Update card" must still reach it.
  const declined = (over: Partial<MockLicense> = {}) =>
    mkLicense({
      licenseKey: 'AMCP-DECL-INED-0000-0001',
      organizationId: 'org-1',
      status: 'revoked',
      billing: { status: 'past_due', cancelling: false },
      ...over,
    });

  it('opens the payment-method page for a licence stopped on a declined card', async () => {
    const { svc } = makeService({ isCloud: true, licenses: [declined()] });
    const axios = require('axios');
    const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { url: 'https://billing.stripe.com/p/session/y' } });

    await svc.createBillingPortalSession('org-1', 'https://cloud.anythingmcp.com/', 'payment_method_update');
    expect(post).toHaveBeenCalledWith(
      expect.any(String),
      { licenseKey: 'AMCP-DECL-INED-0000-0001', returnUrl: 'https://cloud.anythingmcp.com/', flow: 'payment_method_update' },
      expect.any(Object),
    );
  });

  it('finds no payment-failed licence once the subscription is cancelled, or on a live licence', async () => {
    const cancelled = makeService({
      isCloud: true,
      licenses: [declined({ billing: { status: 'canceled', cancelling: false } })],
    });
    await expect(cancelled.svc.getPaymentFailedLicense('org-1')).resolves.toBeNull();
    const ending = makeService({ isCloud: true, licenses: [declined({ billing: { status: 'past_due', cancelling: true } })] });
    await expect(ending.svc.getPaymentFailedLicense('org-1')).resolves.toBeNull();
    const live = makeService({ isCloud: true, licenses: [declined({ status: 'active' })] });
    await expect(live.svc.getPaymentFailedLicense('org-1')).resolves.toBeNull();
    const found = makeService({ isCloud: true, licenses: [declined()] });
    await expect(found.svc.getPaymentFailedLicense('org-1')).resolves.toMatchObject({
      licenseKey: 'AMCP-DECL-INED-0000-0001',
      billing: { status: 'past_due' },
    });
  });

  it('still finds the licence, marked as processing, while the bank processes the payment', async () => {
    const { svc } = makeService({
      isCloud: true,
      licenses: [declined({ billing: { status: 'past_due', cancelling: false, paymentProcessing: true } })],
    });
    await expect(svc.getPaymentFailedLicense('org-1')).resolves.toMatchObject({
      licenseKey: 'AMCP-DECL-INED-0000-0001',
      billing: { status: 'past_due', paymentProcessing: true },
    });
  });
});

describe('LicenseService — cancellation carries the workspace\'s use', () => {
  const axios = require('axios');
  const cloudLicence = () => [mkLicense({ licenseKey: 'AMCP-AAAA-BBBB-CCCC-DDDD', organizationId: 'org-1' })];
  let post: jest.SpyInstance;
  beforeEach(() => {
    post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { url: 'https://billing.stripe.com/p/session/c' } });
  });
  afterEach(() => jest.restoreAllMocks());

  function withUsage(
    made: ReturnType<typeof makeService>,
    {
      stored,
      firstCall,
      members = [],
    }: {
      stored?: string | null;
      firstCall?: Date | null;
      /** Members with their first-success stamp and when they joined. */
      members?: Array<{ joinedAt: Date; firstSuccessfulInvocationAt: Date }>;
    },
  ) {
    const prisma = made.prisma as any;
    prisma.orgSettings = {
      findUnique: jest.fn(async () => (stored ? { value: stored } : null)),
    };
    prisma.toolInvocation = {
      findFirst: jest.fn(async () => (firstCall ? { createdAt: firstCall } : null)),
    };
    prisma.organizationMember = {
      findMany: jest.fn(async () =>
        members.map((m) => ({ joinedAt: m.joinedAt, user: { firstSuccessfulInvocationAt: m.firstSuccessfulInvocationAt } })),
      ),
    };
    return prisma;
  }
  const sentBody = () => post.mock.calls[0][1];

  it('sends the recorded first successful call', async () => {
    const made = makeService({ isCloud: true, licenses: cloudLicence() });
    const prisma = withUsage(made, { stored: '2026-10-01T10:00:00.000Z' });
    await made.svc.createBillingPortalSession('org-1', undefined, 'cancel');
    expect(sentBody()).toEqual({
      licenseKey: 'AMCP-AAAA-BBBB-CCCC-DDDD',
      flow: 'cancel',
      usage: { firstSuccessfulCallAt: '2026-10-01T10:00:00.000Z' },
    });
    expect(prisma.orgSettings.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId_key: { organizationId: 'org-1', key: 'first_successful_call_at' } } }),
    );
    expect(prisma.toolInvocation.findFirst).not.toHaveBeenCalled();
  });

  it('falls back to the earliest successful invocation of the workspace', async () => {
    const made = makeService({ isCloud: true, licenses: cloudLicence() });
    const prisma = withUsage(made, { firstCall: new Date('2026-09-20T08:00:00Z') });
    await made.svc.createBillingPortalSession('org-1', undefined, 'cancel');
    expect(sentBody().usage).toEqual({ firstSuccessfulCallAt: '2026-09-20T08:00:00.000Z' });
    expect(prisma.toolInvocation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org-1', status: 'SUCCESS' } }),
    );
  });

  it("uses the members' first-success stamps once the old rows were deleted by the retention", async () => {
    const made = makeService({ isCloud: true, licenses: cloudLicence() });
    // The oldest row left is recent; a member's stamp keeps the real first call.
    const prisma = withUsage(made, {
      firstCall: new Date('2026-11-10T08:00:00Z'),
      members: [
        { joinedAt: new Date('2026-06-01T00:00:00Z'), firstSuccessfulInvocationAt: new Date('2026-08-15T09:00:00Z') },
        { joinedAt: new Date('2026-06-01T00:00:00Z'), firstSuccessfulInvocationAt: new Date('2026-07-02T09:00:00Z') },
      ],
    });
    await made.svc.createBillingPortalSession('org-1', undefined, 'cancel');
    expect(sentBody().usage).toEqual({ firstSuccessfulCallAt: '2026-07-02T09:00:00.000Z' });
    expect(prisma.organizationMember.findMany.mock.calls[0][0].where).toMatchObject({ organizationId: 'org-1' });
  });

  it('counts a member stamp even when no row is left at all', async () => {
    const made = makeService({ isCloud: true, licenses: cloudLicence() });
    withUsage(made, {
      members: [{ joinedAt: new Date('2026-06-01T00:00:00Z'), firstSuccessfulInvocationAt: new Date('2026-07-02T09:00:00Z') }],
    });
    await made.svc.createBillingPortalSession('org-1', undefined, 'cancel');
    expect(sentBody().usage).toEqual({ firstSuccessfulCallAt: '2026-07-02T09:00:00.000Z' });
  });

  it('ignores a member stamp older than the membership (a call made in another workspace)', async () => {
    const made = makeService({ isCloud: true, licenses: cloudLicence() });
    withUsage(made, {
      members: [{ joinedAt: new Date('2026-09-01T00:00:00Z'), firstSuccessfulInvocationAt: new Date('2026-07-02T09:00:00Z') }],
    });
    await made.svc.createBillingPortalSession('org-1', undefined, 'cancel');
    expect(sentBody().usage).toEqual({ firstSuccessfulCallAt: null });
  });

  it('says so when the workspace never made a successful call', async () => {
    const made = makeService({ isCloud: true, licenses: cloudLicence() });
    withUsage(made, {});
    await made.svc.createBillingPortalSession('org-1', undefined, 'cancel');
    expect(sentBody().usage).toEqual({ firstSuccessfulCallAt: null });
  });

  it('still opens the cancellation when the lookup fails, without usage', async () => {
    const made = makeService({ isCloud: true, licenses: cloudLicence() });
    const prisma = withUsage(made, {});
    prisma.orgSettings.findUnique.mockRejectedValue(new Error('db down'));
    await expect(made.svc.createBillingPortalSession('org-1', undefined, 'cancel')).resolves.toEqual({
      url: 'https://billing.stripe.com/p/session/c',
    });
    expect(sentBody()).not.toHaveProperty('usage');
  });

  it('sends no usage for the other portal flows, nor on self-hosted', async () => {
    const made = makeService({ isCloud: true, licenses: cloudLicence() });
    const prisma = withUsage(made, { stored: '2026-10-01T10:00:00.000Z' });
    await made.svc.createBillingPortalSession('org-1', undefined, 'payment_method_update');
    await made.svc.createBillingPortalSession('org-1');
    expect(post.mock.calls.map((c) => c[1])).toEqual([
      expect.not.objectContaining({ usage: expect.anything() }),
      expect.not.objectContaining({ usage: expect.anything() }),
    ]);
    expect(prisma.orgSettings.findUnique).not.toHaveBeenCalled();

    const selfHosted = makeService({ isCloud: false, licenses: cloudLicence() });
    const shPrisma = withUsage(selfHosted, { stored: '2026-10-01T10:00:00.000Z' });
    await selfHosted.svc.createBillingPortalSession('org-1', undefined, 'cancel');
    expect(post.mock.calls[2][1]).not.toHaveProperty('usage');
    expect(shPrisma.orgSettings.findUnique).not.toHaveBeenCalled();
  });
});

describe('LicenseService — paid licences are re-verified', () => {
  // A paid licence used to be verified once, at activation. A subscription
  // cancelled or left unpaid on Stripe then stayed `active` in the cloud for
  // good: on 24 Sep 2026 one workspace was still calling tools two days after
  // its renewal failed.
  const axios = require('axios');
  let get: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    get = jest.spyOn(axios, 'get');
  });
  afterEach(() => {
    jest.useRealTimers();
    get.mockRestore();
  });

  function make(rows: Array<{ licenseKey: string; organizationId: string; status?: string }>) {
    const updates: any[] = [];
    const prisma = {
      license: {
        findMany: jest.fn().mockResolvedValue(rows.map((r) => ({ status: 'active', ...r }))),
        update: jest.fn(async (args: any) => {
          updates.push(args);
          return {};
        }),
      },
    };
    const deployment = { isCloud: () => true };
    const svc = new LicenseService(prisma as any, {} as any, deployment as any);
    return { svc, prisma, updates };
  }

  async function run(svc: LicenseService) {
    const p = svc.reverifyPaidLicenses();
    await jest.runAllTimersAsync();
    return p;
  }

  it('asks only for live paid licences not verified in the last 20 hours', async () => {
    const { svc, prisma } = make([]);
    await run(svc);
    const where = prisma.license.findMany.mock.calls[0][0].where;
    expect(where.plan).toEqual({ not: 'trial' });
    const [live, due] = where.AND;
    expect(live.OR[0]).toEqual({ status: 'active' });
    // Stopped on a declined card, subscription still retried by Stripe.
    expect(live.OR).toContainEqual({
      status: { in: ['revoked', 'expired'] },
      billing: { path: ['status'], equals: 'past_due' },
    });
    expect(live.OR).not.toContainEqual(expect.objectContaining({ billing: { path: ['status'], equals: 'canceled' } }));
    expect(due.OR[0]).toEqual({ lastVerifiedAt: null });
  });

  it('brings back a licence whose declined card went through, and stores the billing of one still declined', async () => {
    const { svc, updates } = make([
      { licenseKey: 'AMCP-FFFF-0000-0000-0006', organizationId: 'o6', status: 'revoked' },
      { licenseKey: 'AMCP-GGGG-0000-0000-0007', organizationId: 'o7', status: 'revoked' },
    ]);
    get
      .mockResolvedValueOnce({ data: { valid: true, plan: 'starter', billing: { status: 'active', cancelling: false } } })
      .mockResolvedValueOnce({
        data: { valid: false, error: 'License has been revoked', billing: { status: 'past_due', cancelling: false } },
      });

    // Neither counts as deactivated: one is back, the other was already off.
    await expect(run(svc)).resolves.toEqual({ checked: 2, deactivated: 0, inGrace: 0, unreachable: 0 });
    expect(updates[0].data).toMatchObject({ status: 'active' });
    expect(updates[1].data).toMatchObject({ status: 'revoked', billing: { status: 'past_due' } });
  });

  it('deactivates a revoked licence and marks an expired one expired', async () => {
    const { svc, updates } = make([
      { licenseKey: 'AMCP-AAAA-0000-0000-0001', organizationId: 'o1' },
      { licenseKey: 'AMCP-BBBB-0000-0000-0002', organizationId: 'o2' },
    ]);
    get
      .mockResolvedValueOnce({ data: { valid: false, error: 'License has been revoked' } })
      .mockResolvedValueOnce({ data: { valid: false, error: 'License has expired' } });

    await expect(run(svc)).resolves.toEqual({ checked: 2, deactivated: 2, inGrace: 0, unreachable: 0 });
    expect(updates.map((u) => [u.where.licenseKey, u.data.status])).toEqual([
      ['AMCP-AAAA-0000-0000-0001', 'revoked'],
      ['AMCP-BBBB-0000-0000-0002', 'expired'],
    ]);
  });

  it('keeps a licence in its payment grace period active, until the date it was given', async () => {
    const { svc, updates } = make([{ licenseKey: 'AMCP-CCCC-0000-0000-0003', organizationId: 'o3' }]);
    get.mockResolvedValueOnce({
      data: {
        valid: true,
        plan: 'team',
        expiresAt: '2026-09-29T09:00:00.000Z',
        paymentIssue: true,
        graceUntil: '2026-09-29T09:00:00.000Z',
      },
    });

    await expect(run(svc)).resolves.toMatchObject({ checked: 1, inGrace: 1, deactivated: 0 });
    expect(updates[0].data).toMatchObject({
      status: 'active',
      plan: 'team',
      expiresAt: new Date('2026-09-29T09:00:00.000Z'),
    });
  });

  it('changes nothing when the licence server cannot be reached', async () => {
    const { svc, updates } = make([{ licenseKey: 'AMCP-DDDD-0000-0000-0004', organizationId: 'o4' }]);
    get.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));

    await expect(run(svc)).resolves.toMatchObject({ checked: 1, unreachable: 1, deactivated: 0 });
    expect(updates).toHaveLength(0);
  });

  it('presents the service token so the daily sweep is not rate limited as the public', async () => {
    process.env.LICENSE_SERVICE_TOKEN = 'test-service-token-0123456789';
    const { svc } = make([{ licenseKey: 'AMCP-EEEE-0000-0000-0005', organizationId: 'o5' }]);
    get.mockResolvedValueOnce({ data: { valid: true, plan: 'starter' } });
    await run(svc);
    expect(get.mock.calls[0][1].headers).toEqual({ 'x-amcp-service-token': 'test-service-token-0123456789' });
    delete process.env.LICENSE_SERVICE_TOKEN;
  });

  describe('at the end of a trial or billing period', () => {
    // 22 Oct 2026: six card trials that were cancelled, or whose first charge
    // was declined, kept working 6 to 18 hours after the licence site revoked
    // them, until the daily re-verification reached them.
    const NOW = new Date('2026-10-22T12:00:00.000Z');
    const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
    const billing = (over: Record<string, unknown>) => ({
      status: 'trialing',
      cancelling: false,
      endsAt: null,
      currentPeriodEnd: null,
      trialEnd: null,
      ...over,
    });

    it('is due once the period end is 15 minutes old, until a check 2 hours after it', () => {
      const trialEnded = billing({ trialEnd: ago(30).toISOString(), currentPeriodEnd: ago(30).toISOString() });
      expect(periodEndCheckDue(trialEnded, ago(60 * 20), NOW)).toBe(true);
      expect(periodEndCheckDue(trialEnded, null, NOW)).toBe(true);
      // Checked 10 minutes after the end: Stripe may not have charged yet.
      expect(periodEndCheckDue(trialEnded, ago(20), NOW)).toBe(true);

      const ended3hAgo = billing({ currentPeriodEnd: ago(180).toISOString() });
      // Checked 1 h after the end: once more.
      expect(periodEndCheckDue(ended3hAgo, ago(120), NOW)).toBe(true);
      // Checked 2.5 h after the end: settled.
      expect(periodEndCheckDue(ended3hAgo, ago(30), NOW)).toBe(false);
    });

    it('waits 15 minutes, leaves ends older than a day to the daily check, and ignores missing billing', () => {
      expect(periodEndCheckDue(billing({ trialEnd: ago(5).toISOString() }), null, NOW)).toBe(false);
      expect(periodEndCheckDue(billing({ currentPeriodEnd: ago(60 * 25).toISOString() }), null, NOW)).toBe(false);
      expect(periodEndCheckDue(billing({ currentPeriodEnd: new Date(NOW.getTime() + 86_400_000).toISOString() }), null, NOW)).toBe(false);
      expect(periodEndCheckDue(null, null, NOW)).toBe(false);
      expect(periodEndCheckDue({ nonsense: true }, null, NOW)).toBe(false);
    });

    it('counts a subscription set to end (cancel_at) as a period end', () => {
      expect(periodEndCheckDue(billing({ status: 'active', cancelling: true, endsAt: ago(40).toISOString() }), ago(600), NOW)).toBe(
        true,
      );
    });

    it('checks an active licence whose card trial just ended first, even if verified today', async () => {
      jest.setSystemTime(NOW);
      const updates: any[] = [];
      const findMany = jest
        .fn()
        // The daily query: one licence not verified for a day.
        .mockResolvedValueOnce([{ licenseKey: 'AMCP-DAIL-Y000-0000-0001', organizationId: 'o1', status: 'active' }])
        // Every active paid licence with billing.
        .mockResolvedValueOnce([
          {
            licenseKey: 'AMCP-TRIA-L000-0000-0002',
            organizationId: 'o2',
            status: 'active',
            lastVerifiedAt: ago(60 * 6),
            billing: billing({ trialEnd: ago(45).toISOString(), currentPeriodEnd: ago(45).toISOString() }),
          },
          {
            licenseKey: 'AMCP-RENE-W000-0000-0003',
            organizationId: 'o3',
            status: 'active',
            lastVerifiedAt: ago(60 * 6),
            billing: billing({ status: 'active', currentPeriodEnd: new Date(NOW.getTime() + 20 * 86_400_000).toISOString() }),
          },
        ]);
      const prisma = {
        license: {
          findMany,
          update: jest.fn(async (args: any) => {
            updates.push(args);
            return {};
          }),
        },
      };
      const svc = new LicenseService(prisma as any, {} as any, { isCloud: () => true } as any);
      get
        .mockResolvedValueOnce({ data: { valid: false, error: 'License has been revoked' } })
        .mockResolvedValueOnce({ data: { valid: true, plan: 'starter' } });

      await expect(run(svc)).resolves.toEqual({ checked: 2, deactivated: 1, inGrace: 0, unreachable: 0 });
      expect(get.mock.calls.map((c: any[]) => c[1].params.key)).toEqual([
        'AMCP-TRIA-L000-0000-0002',
        'AMCP-DAIL-Y000-0000-0001',
      ]);
      expect(updates[0]).toMatchObject({ where: { licenseKey: 'AMCP-TRIA-L000-0000-0002' }, data: { status: 'revoked' } });
      const activeWhere = findMany.mock.calls[1][0].where;
      expect(activeWhere).toMatchObject({ plan: { not: 'trial' }, status: 'active' });
    });

    it('keeps a renewal that failed in its grace period: the licence site decides, not the timing', async () => {
      jest.setSystemTime(NOW);
      const updates: any[] = [];
      const prisma = {
        license: {
          findMany: jest
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
              {
                licenseKey: 'AMCP-PAID-0000-0000-0004',
                organizationId: 'o4',
                status: 'active',
                lastVerifiedAt: ago(60 * 3),
                billing: billing({ status: 'active', currentPeriodEnd: ago(90).toISOString() }),
              },
            ]),
          update: jest.fn(async (args: any) => {
            updates.push(args);
            return {};
          }),
        },
      };
      const svc = new LicenseService(prisma as any, {} as any, { isCloud: () => true } as any);
      get.mockResolvedValueOnce({
        data: {
          valid: true,
          plan: 'team',
          expiresAt: '2026-10-29T10:30:00.000Z',
          paymentIssue: true,
          graceUntil: '2026-10-29T10:30:00.000Z',
          billing: { status: 'past_due', cancelling: false },
        },
      });

      await expect(run(svc)).resolves.toEqual({ checked: 1, deactivated: 0, inGrace: 1, unreachable: 0 });
      expect(updates[0].data).toMatchObject({ status: 'active', expiresAt: new Date('2026-10-29T10:30:00.000Z') });
    });
  });

  it('does nothing on a self-hosted instance', async () => {
    const prisma = { license: { findMany: jest.fn() } };
    const svc = new LicenseService(prisma as any, {} as any, { isCloud: () => false } as any);
    await expect(svc.reverifyPaidLicenses()).resolves.toEqual({
      checked: 0,
      deactivated: 0,
      inGrace: 0,
      unreachable: 0,
    });
    expect(prisma.license.findMany).not.toHaveBeenCalled();
  });
});

describe('LicenseService — the subscription state reaches the app', () => {
  // The app only knew "active" or not, so a card-trial customer never saw when
  // the first charge comes, and a customer who cancelled never saw when the
  // plan ends. The licence site now reports the subscription's state.
  const axios = require('axios');
  let get: jest.SpyInstance;
  beforeEach(() => {
    get = jest.spyOn(axios, 'get');
  });
  afterEach(() => get.mockRestore());

  const BILLING = {
    status: 'active',
    cancelling: true,
    endsAt: '2026-11-01T00:00:00.000Z',
    currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    trialEnd: null,
    amount: 4900,
    currency: 'eur',
    interval: 'month',
  };

  function make(isCloud = true) {
    const updates: any[] = [];
    const rows = [{ licenseKey: 'AMCP-EEEE-0000-0000-0005' }];
    const prisma = {
      license: {
        findFirst: jest.fn().mockResolvedValue(rows[0]),
        update: jest.fn(async (args: any) => {
          updates.push(args);
          return {};
        }),
      },
    };
    const deployment = { isCloud: () => isCloud };
    const svc = new LicenseService(prisma as any, {} as any, deployment as any);
    return { svc, prisma, updates };
  }

  it('asks the licence site for billing on cloud and stores it', async () => {
    const { svc, updates } = make();
    get.mockResolvedValueOnce({ data: { valid: true, plan: 'team', billing: BILLING } });
    await svc.verifyLicense('AMCP-EEEE-0000-0000-0005');
    expect(get.mock.calls[0][1].params).toEqual({ key: 'AMCP-EEEE-0000-0000-0005', billing: '1' });
    expect(updates[0].data.billing).toEqual(BILLING);
  });

  it('does not ask for billing on self-hosted', async () => {
    const { svc } = make(false);
    get.mockResolvedValueOnce({ data: { valid: true, plan: 'team' } });
    await svc.verifyLicense('AMCP-EEEE-0000-0000-0005');
    expect(get.mock.calls[0][1].params).toEqual({ key: 'AMCP-EEEE-0000-0000-0005' });
  });

  it('stores nothing usable from a malformed billing block', async () => {
    const { svc, updates } = make();
    get.mockResolvedValueOnce({ data: { valid: true, plan: 'team', billing: { status: 42 } } });
    await svc.verifyLicense('AMCP-EEEE-0000-0000-0005');
    expect(updates[0].data.billing).not.toEqual(expect.objectContaining({ status: 42 }));
  });

  it('refreshes at most once a minute per workspace', async () => {
    const { svc } = make();
    get.mockResolvedValue({ data: { valid: true, plan: 'team', billing: BILLING } });
    await expect(svc.refreshLicense('org-1')).resolves.toBe(true);
    await expect(svc.refreshLicense('org-1')).resolves.toBe(false);
    await expect(svc.refreshLicense('org-2')).resolves.toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  // 6 Nov 2026: an admin opened the licence page (refresh), upgraded in the
  // portal and was back within the minute; the refresh was skipped and the
  // workspace kept the old plan.
  it('refreshes on the return from the billing portal even inside the minute', async () => {
    const { svc } = make();
    get.mockResolvedValue({ data: { valid: true, plan: 'team', billing: BILLING } });
    jest.spyOn(axios, 'post').mockResolvedValueOnce({ data: { url: 'https://billing.stripe.com/p/session/z' } });
    (svc as any).getCurrentLicense = jest.fn(async () => ({ licenseKey: 'AMCP-EEEE-0000-0000-0005', plan: 'starter' }));
    await expect(svc.refreshLicense('org-1')).resolves.toBe(true);
    await svc.createBillingPortalSession('org-1');
    await expect(svc.refreshLicense('org-1')).resolves.toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('LicenseService — the licence site reports a change', () => {
  const axios = require('axios');
  let get: jest.SpyInstance;
  beforeEach(() => {
    get = jest.spyOn(axios, 'get');
  });
  afterEach(() => get.mockRestore());

  it('re-verifies a licence bound to a workspace, naming that workspace', async () => {
    const licenses = [mkLicense({ licenseKey: 'AMCP-AAAA-BBBB-CCCC-DDDD', organizationId: 'org-1', plan: 'starter' })];
    const { svc, prisma } = makeService({ isCloud: true, licenses });
    get.mockResolvedValue({ data: { valid: true, plan: 'team', features: { maxMcpServers: 10 } } });
    await expect(svc.syncFromSite('AMCP-AAAA-BBBB-CCCC-DDDD')).resolves.toBe(true);
    expect(get.mock.calls[0][1].params).toMatchObject({ key: 'AMCP-AAAA-BBBB-CCCC-DDDD', organizationId: 'org-1' });
    expect(prisma.license.update).toHaveBeenCalledWith({
      where: { licenseKey: 'AMCP-AAAA-BBBB-CCCC-DDDD' },
      data: expect.objectContaining({ plan: 'team', features: { maxMcpServers: 10 }, status: 'active' }),
    });
  });

  it('does nothing for a key that is unknown or not bound here, or on self-hosted', async () => {
    const unbound = makeService({ isCloud: true, licenses: [mkLicense({ licenseKey: 'AMCP-1111-1111-1111-1111' })] });
    await expect(unbound.svc.syncFromSite('AMCP-1111-1111-1111-1111')).resolves.toBe(false);
    await expect(unbound.svc.syncFromSite('AMCP-9999-9999-9999-9999')).resolves.toBe(false);
    const selfHosted = makeService({
      isCloud: false,
      licenses: [mkLicense({ licenseKey: 'AMCP-2222-2222-2222-2222', organizationId: 'org-1' })],
    });
    await expect(selfHosted.svc.syncFromSite('AMCP-2222-2222-2222-2222')).resolves.toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it('verifies once for a burst of events about the same licence', async () => {
    const licenses = [mkLicense({ licenseKey: 'AMCP-AAAA-BBBB-CCCC-DDDD', organizationId: 'org-1' })];
    const { svc } = makeService({ isCloud: true, licenses });
    get.mockResolvedValue({ data: { valid: true, plan: 'team' } });
    await Promise.all([svc.syncFromSite('AMCP-AAAA-BBBB-CCCC-DDDD'), svc.syncFromSite('AMCP-AAAA-BBBB-CCCC-DDDD')]);
    expect(get).toHaveBeenCalledTimes(1);
    await svc.syncFromSite('AMCP-AAAA-BBBB-CCCC-DDDD');
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('parseLicenseBilling', () => {
  const { parseLicenseBilling } = require('./license.service');
  it('keeps a well-formed block and drops junk fields', () => {
    expect(
      parseLicenseBilling({
        status: 'trialing',
        cancelling: false,
        trialEnd: '2026-10-08T09:00:00.000Z',
        endsAt: 'not a date',
        amount: 1900,
        currency: 'eur',
        interval: 'fortnight',
        extra: 'x',
      }),
    ).toEqual({
      status: 'trialing',
      cancelling: false,
      endsAt: null,
      currentPeriodEnd: null,
      trialEnd: '2026-10-08T09:00:00.000Z',
      amount: 1900,
      currency: 'eur',
      interval: null,
    });
  });
  it('returns null without a status', () => {
    expect(parseLicenseBilling({ cancelling: true })).toBeNull();
    expect(parseLicenseBilling(null)).toBeNull();
  });
  it('keeps paymentProcessing only when it is true', () => {
    expect(parseLicenseBilling({ status: 'past_due', paymentProcessing: true })).toMatchObject({ paymentProcessing: true });
    for (const paymentProcessing of [undefined, false, 'true', 1]) {
      expect(parseLicenseBilling({ status: 'past_due', paymentProcessing })).not.toHaveProperty('paymentProcessing');
    }
  });
});

describe('isPaymentFailedBilling', () => {
  const { isPaymentFailedBilling, isPaymentOpenBilling, parseLicenseBilling } = require('./license.service');
  it('is a failed payment for past_due and unpaid, as before, when the site sends no paymentProcessing', () => {
    for (const status of ['past_due', 'unpaid']) {
      expect(isPaymentFailedBilling(parseLicenseBilling({ status }))).toBe(true);
    }
    expect(isPaymentFailedBilling(parseLicenseBilling({ status: 'active' }))).toBe(false);
    expect(isPaymentFailedBilling(parseLicenseBilling({ status: 'past_due', cancelling: true }))).toBe(false);
    expect(isPaymentFailedBilling(null)).toBe(false);
  });
  it('is not a failed payment while the bank processes it, but the payment is still open', () => {
    const billing = parseLicenseBilling({ status: 'past_due', paymentProcessing: true });
    expect(isPaymentFailedBilling(billing)).toBe(false);
    expect(isPaymentOpenBilling(billing)).toBe(true);
  });
});

describe('LicenseService — subscription history (Cloud win-back)', () => {
  const OLD = process.env.LICENSE_SERVICE_TOKEN;
  const axios = require('axios');
  beforeEach(() => {
    process.env.LICENSE_SERVICE_TOKEN = 'svc-token-0123456789abcdef';
  });
  afterEach(() => {
    if (OLD === undefined) delete process.env.LICENSE_SERVICE_TOKEN;
    else process.env.LICENSE_SERVICE_TOKEN = OLD;
    jest.restoreAllMocks();
  });

  it('asks the licence site as this server, with lower-cased addresses, and returns its answer', async () => {
    const { svc } = makeService({ isCloud: true, licenses: [] });
    const post = jest
      .spyOn(axios, 'post')
      .mockResolvedValue({ data: { results: { 'ada@gmail.com': true, 'bob@example.com': false } } });

    const out = await svc.subscriptionHistory(['Ada@Gmail.com', 'bob@example.com', 'ada@gmail.com']);

    expect(post).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/license\/subscription-history$/),
      { emails: ['ada@gmail.com', 'bob@example.com'] },
      expect.objectContaining({ headers: { 'x-amcp-service-token': 'svc-token-0123456789abcdef' } }),
    );
    expect(out).toEqual(new Map([['ada@gmail.com', true], ['bob@example.com', false]]));
  });

  it('sends at most 20 addresses per call', async () => {
    const { svc } = makeService({ isCloud: true, licenses: [] });
    const emails = Array.from({ length: 25 }, (_, i) => `u${i}@example.com`);
    const post = jest.spyOn(axios, 'post').mockImplementation(async (_url: any, body: any) => ({
      data: { results: Object.fromEntries(body.emails.map((e: string) => [e, false])) },
    }));

    const out = await svc.subscriptionHistory(emails);

    expect(post).toHaveBeenCalledTimes(2);
    expect((post.mock.calls[0][1] as any).emails).toHaveLength(20);
    expect((post.mock.calls[1][1] as any).emails).toHaveLength(5);
    expect(out?.size).toBe(25);
  });

  it('returns null when the site fails, leaves an address out or answers something else', async () => {
    const { svc } = makeService({ isCloud: true, licenses: [] });
    for (const reply of [
      () => Promise.reject(new Error('down')),
      () => Promise.resolve({ data: {} }),
      () => Promise.resolve({ data: { results: [] } }),
      () => Promise.resolve({ data: { results: { 'ada@gmail.com': true } } }),
      () => Promise.resolve({ data: { results: { 'ada@gmail.com': true, 'bob@example.com': 'no' } } }),
    ]) {
      jest.spyOn(axios, 'post').mockImplementationOnce(reply);
      await expect(svc.subscriptionHistory(['ada@gmail.com', 'bob@example.com'])).resolves.toBeNull();
    }
  });

  it('returns null without a service token, and asks nothing', async () => {
    delete process.env.LICENSE_SERVICE_TOKEN;
    const { svc } = makeService({ isCloud: true, licenses: [] });
    const post = jest.spyOn(axios, 'post');
    await expect(svc.subscriptionHistory(['ada@gmail.com'])).resolves.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('isLivePaidLicence', () => {
  const NOW = new Date('2026-10-15T10:00:00Z');
  const lic = (p: Partial<{ plan: string; status: string; expiresAt: Date | null; billing: unknown }>) => ({
    plan: 'starter',
    status: 'active',
    expiresAt: null,
    billing: null,
    ...p,
  });

  it('counts an active paid plan and a card trial', () => {
    expect(isLivePaidLicence(lic({ billing: { status: 'active' } }), NOW)).toBe(true);
    expect(isLivePaidLicence(lic({ billing: { status: 'trialing', trialEnd: '2026-10-17T07:49:00Z' } }), NOW)).toBe(true);
    expect(isLivePaidLicence(lic({ plan: 'team', billing: { status: 'trialing', cancelling: true } }), NOW)).toBe(true);
  });

  it('counts a declined card Stripe still retries, as the app does (#1098)', () => {
    expect(isLivePaidLicence(lic({ status: 'revoked', billing: { status: 'past_due' } }), NOW)).toBe(true);
    expect(isLivePaidLicence(lic({ status: 'expired', billing: { status: 'unpaid' } }), NOW)).toBe(true);
    expect(isLivePaidLicence(lic({ status: 'expired', billing: { status: 'past_due', paymentProcessing: true } }), NOW)).toBe(true);
  });

  it('does not count a free trial, an ended plan, or a stopped licence with an old snapshot', () => {
    expect(isLivePaidLicence(lic({ plan: 'trial' }), NOW)).toBe(false);
    expect(isLivePaidLicence(lic({ plan: 'community' }), NOW)).toBe(false);
    expect(isLivePaidLicence(lic({ status: 'revoked', billing: { status: 'canceled' } }), NOW)).toBe(false);
    expect(isLivePaidLicence(lic({ status: 'revoked', billing: { status: 'past_due', cancelling: true } }), NOW)).toBe(false);
    expect(isLivePaidLicence(lic({ status: 'revoked', billing: null }), NOW)).toBe(false);
    // Taken while the card trial still ran; the site has revoked it since.
    expect(isLivePaidLicence(lic({ status: 'revoked', billing: { status: 'trialing' } }), NOW)).toBe(false);
    expect(isLivePaidLicence(lic({ expiresAt: new Date('2026-10-14T00:00:00Z') }), NOW)).toBe(false);
  });
});

describe('LicenseService — workspaces that already pay (trial emails)', () => {
  const axios = require('axios');
  const NOW = new Date('2026-10-15T10:00:00Z');
  let post: jest.SpyInstance;
  const savedToken = process.env.LICENSE_SERVICE_TOKEN;

  beforeEach(() => {
    process.env.LICENSE_SERVICE_TOKEN = 'svc-token-0123456789abcdef';
    post = jest.spyOn(axios, 'post');
  });
  afterEach(() => {
    post.mockRestore();
    if (savedToken === undefined) delete process.env.LICENSE_SERVICE_TOKEN;
    else process.env.LICENSE_SERVICE_TOKEN = savedToken;
  });

  function make(rows: Array<{ organizationId: string; plan: string; status: string; billing?: unknown }>) {
    const prisma = {
      license: {
        findMany: jest.fn(async ({ where }: any) =>
          rows
            .filter((r) => where.organizationId.in.includes(r.organizationId) && r.plan !== where.plan.not)
            .map((r) => ({ expiresAt: null, billing: null, ...r })),
        ),
      },
    };
    const deployment = { isCloud: () => true, isSelfHosted: () => false, mode: 'cloud' };
    return { svc: new LicenseService(prisma as any, {} as any, deployment as any), prisma };
  }

  it('settles workspaces with a live paid licence locally and asks the licence site about the rest only', async () => {
    const { svc } = make([
      { organizationId: 'org-card-trial', plan: 'starter', status: 'active', billing: { status: 'trialing' } },
      { organizationId: 'org-declined', plan: 'starter', status: 'revoked', billing: { status: 'past_due' } },
      { organizationId: 'org-cancelled', plan: 'starter', status: 'revoked', billing: { status: 'canceled' } },
    ]);
    post.mockResolvedValue({
      data: { results: { 'ra@example.com': true, 'free@example.com': false, 'gone@example.com': false } },
    });

    const out = await svc.workspacesWithPaidPlan(
      [
        { organizationId: 'org-card-trial', adminEmails: ['a@example.com'] },
        { organizationId: 'org-declined', adminEmails: ['b@example.com'] },
        // A card trial whose licence never reached the Cloud (14 Oct 2026).
        { organizationId: 'org-unbound', adminEmails: ['RA@example.com'] },
        { organizationId: 'org-free', adminEmails: ['free@example.com'] },
        { organizationId: 'org-cancelled', adminEmails: ['gone@example.com'] },
      ],
      NOW,
    );

    expect([...out.paid].sort()).toEqual(['org-card-trial', 'org-declined', 'org-unbound']);
    expect(out.unknown.size).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toEqual({ emails: ['ra@example.com', 'free@example.com', 'gone@example.com'] });
  });

  it('a single admin with a subscription makes the workspace a paying one', async () => {
    const { svc } = make([]);
    post.mockResolvedValue({ data: { results: { 'a@example.com': false, 'b@example.com': true } } });
    const out = await svc.workspacesWithPaidPlan(
      [{ organizationId: 'org-1', adminEmails: ['a@example.com', 'b@example.com'] }],
      NOW,
    );
    expect([...out.paid]).toEqual(['org-1']);
  });

  it('returns the workspaces it could not settle as unknown when the licence site fails', async () => {
    const { svc } = make([{ organizationId: 'org-paid', plan: 'team', status: 'active' }]);
    post.mockRejectedValue(new Error('timeout'));
    const out = await svc.workspacesWithPaidPlan(
      [
        { organizationId: 'org-paid', adminEmails: ['a@example.com'] },
        { organizationId: 'org-free', adminEmails: ['b@example.com'] },
      ],
      NOW,
    );
    expect([...out.paid]).toEqual(['org-paid']);
    expect([...out.unknown]).toEqual(['org-free']);
  });

  it('asks nothing when every workspace is settled locally, or there are none', async () => {
    const { svc, prisma } = make([{ organizationId: 'org-paid', plan: 'starter', status: 'active' }]);
    await svc.workspacesWithPaidPlan([{ organizationId: 'org-paid', adminEmails: ['a@example.com'] }], NOW);
    await expect(svc.workspacesWithPaidPlan([], NOW)).resolves.toEqual({ paid: new Set(), unknown: new Set() });
    expect(post).not.toHaveBeenCalled();
    expect(prisma.license.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('LicenseService — DPA link', () => {
  const OLD = process.env.LICENSE_SERVICE_TOKEN;
  afterEach(() => {
    process.env.LICENSE_SERVICE_TOKEN = OLD;
    jest.restoreAllMocks();
  });

  function withPeople(made: ReturnType<typeof makeService>) {
    (made.prisma as any).organization = {
      findUnique: jest.fn(async () => ({ name: 'Default (JVD)' })),
    };
    (made.prisma as any).user = {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'user-1' ? { email: 'admin@example.be', name: 'Ada Admin' } : null,
      ),
    };
    return made;
  }

  it('asks the licence site with the service token, for the workspace key and the signed-in admin', async () => {
    process.env.LICENSE_SERVICE_TOKEN = 'svc-token-0123456789abcdef';
    const licenses = [mkLicense({ licenseKey: 'AMCP-TEAM-0000-0000-0001', organizationId: 'org-1', plan: 'team' })];
    const { svc } = withPeople(makeService({ isCloud: true, licenses }));
    const axios = require('axios');
    const post = jest
      .spyOn(axios, 'post')
      .mockResolvedValue({ data: { url: 'https://anythingmcp.com/dpa#session=x' } });

    await expect(svc.createDpaLink('org-1', 'user-1', 'de')).resolves.toEqual({
      url: 'https://anythingmcp.com/dpa#session=x',
    });
    expect(post).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/dpa\/session$/),
      {
        licenseKey: 'AMCP-TEAM-0000-0000-0001',
        organizationId: 'org-1',
        workspaceName: 'Default (JVD)',
        email: 'admin@example.be',
        name: 'Ada Admin',
        locale: 'de',
      },
      expect.objectContaining({ headers: { 'x-amcp-service-token': 'svc-token-0123456789abcdef' } }),
    );
  });

  it('refuses a trial without calling the licence site', async () => {
    const licenses = [mkLicense({ organizationId: 'org-1', plan: 'trial' })];
    const { svc } = withPeople(makeService({ isCloud: true, licenses }));
    const axios = require('axios');
    const post = jest.spyOn(axios, 'post');

    await expect(svc.createDpaLink('org-1', 'user-1')).rejects.toThrow(/paid plans/);
    expect(post).not.toHaveBeenCalled();
  });

  it("passes on the licence site's reason when it says no", async () => {
    const licenses = [mkLicense({ organizationId: 'org-1', plan: 'starter' })];
    const { svc } = withPeople(makeService({ isCloud: true, licenses }));
    const axios = require('axios');
    jest.spyOn(axios, 'post').mockRejectedValue({ response: { status: 404, data: { error: 'no paid plan' } } });

    await expect(svc.createDpaLink('org-1', 'user-1')).rejects.toThrow('no paid plan');
  });
});

describe('LicenseService — plan changes are announced (Cloud)', () => {
  let get: jest.SpyInstance;
  beforeEach(() => {
    get = jest.spyOn(axios, 'get');
  });
  afterEach(() => get.mockRestore());

  function make(cloud = true) {
    const row: any = { licenseKey: 'AMCP-T', organizationId: 'org-1', plan: 'trial', status: 'active', createdAt: new Date() };
    const prisma = {
      license: {
        findFirst: jest.fn(async ({ where }: any) =>
          where?.organizationId === 'org-1' && (!where.status || row.status === where.status) ? { ...row } : null,
        ),
        update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
      },
    };
    const svc = new LicenseService(prisma as any, {} as any, { isCloud: () => cloud } as any);
    return { svc, row };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  it('tells listeners when a verification changes the plan', async () => {
    const { svc } = make();
    const seen: any[] = [];
    svc.onPlanChange((c) => {
      seen.push(c);
    });
    get.mockResolvedValue({ data: { valid: true, plan: 'starter', features: {} } });
    await svc.verifyLicense('AMCP-T', 'org-1');
    await flush();
    expect(seen).toEqual([{ organizationId: 'org-1', from: 'trial', to: 'starter' }]);
  });

  it('stays quiet when the plan is the same, and a failing listener never fails the write', async () => {
    const { svc } = make();
    const listener = jest.fn().mockRejectedValue(new Error('boom'));
    svc.onPlanChange(listener);
    get.mockResolvedValue({ data: { valid: true, plan: 'trial', features: {} } });
    await expect(svc.verifyLicense('AMCP-T', 'org-1')).resolves.toMatchObject({ valid: true });
    await flush();
    expect(listener).not.toHaveBeenCalled();

    get.mockResolvedValue({ data: { valid: true, plan: 'team', features: {} } });
    await expect(svc.verifyLicense('AMCP-T', 'org-1')).resolves.toMatchObject({ valid: true });
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('announces nothing on self-hosted', async () => {
    const { svc } = make(false);
    const listener = jest.fn();
    svc.onPlanChange(listener);
    get.mockResolvedValue({ data: { valid: true, plan: 'starter', features: {} } });
    await svc.verifyLicense('AMCP-T', 'org-1');
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });
});
