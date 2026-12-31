/**
 * A deleted Cloud workspace's licence must end on the licence site too.
 *
 * Until this existed the site never heard of a deletion: trials went on
 * receiving reminder and win-back emails, and card trials went on to their
 * first charge, for workspaces that were gone.
 */
import axios from 'axios';
import { LicenseReleaseService } from './license-release.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

function httpError(status?: number, error?: string) {
  return {
    response: status === undefined ? undefined : { status, data: error ? { error } : {} },
    message: `HTTP ${status}`,
  };
}

function makeService(opts: { isCloud?: boolean; orphans?: any[]; paid?: any[]; accounts?: string[] } = {}) {
  const isCloud = opts.isCloud ?? true;
  const pending: Array<{ key: string; value: string }> = [];
  const prisma = {
    siteSettings: {
      findMany: jest.fn(async () => [...pending]),
      deleteMany: jest.fn(async ({ where }: any) => {
        const at = pending.findIndex((r) => r.key === where.key);
        if (at >= 0) pending.splice(at, 1);
        return { count: at >= 0 ? 1 : 0 };
      }),
    },
    user: { findMany: jest.fn(async () => (opts.accounts ?? []).map((email, i) => ({ id: `u${i}`, email }))) },
    license: {
      findMany: jest.fn(async (args: any) =>
        args?.where?.organizationId === null ? (opts.orphans ?? []) : (opts.paid ?? []),
      ),
      deleteMany: jest.fn(async () => ({ count: 1 })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    organization: {
      findMany: jest.fn(async (args: any) =>
        (args?.where?.id?.in ?? []).map((id: string) => ({ id, name: `Workspace ${id}` })),
      ),
    },
  };
  const siteSettings = { get: jest.fn(async (k: string) => (k === 'instance_id' ? 'cloud-1' : null)) };
  const deployment = { isCloud: () => isCloud, isSelfHosted: () => !isCloud };
  const svc = new LicenseReleaseService(prisma as any, deployment as any, siteSettings as any);
  return { svc, prisma, pending };
}

const orphan = (n: number) => ({ id: `lic-${n}`, licenseKey: `AMCP-0000-0000-0000-000${n}`, plan: 'trial' });

describe('LicenseReleaseService', () => {
  const originalToken = process.env.LICENSE_SERVICE_TOKEN;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.LICENSE_SERVICE_TOKEN = 'service-token-for-tests-0123456789';
  });

  afterAll(() => {
    if (originalToken === undefined) delete process.env.LICENSE_SERVICE_TOKEN;
    else process.env.LICENSE_SERVICE_TOKEN = originalToken;
  });

  it('looks only at licences left without a workspace that the site may still treat as live', async () => {
    const { svc, prisma } = makeService();
    await svc.releaseOrphanedLicenses();
    const where = (prisma.license.findMany.mock.calls[0] as any[])[0].where;
    expect(where.organizationId).toBeNull();
    expect(where.status).toEqual({ in: ['active', 'expired'] });
  });

  it('releases each orphan with the service token, then drops the local row', async () => {
    mockedAxios.post.mockResolvedValue({ data: { released: true, subscription: 'cancelled' } });
    const { svc, prisma } = makeService({ orphans: [orphan(1), orphan(2)] });

    const out = await svc.releaseOrphanedLicenses();

    expect(out).toEqual({ examined: 2, released: 2, refused: 0, failed: 0 });
    const [url, body, config] = mockedAxios.post.mock.calls[0] as any[];
    expect(url).toMatch(/\/api\/license\/release$/);
    expect(body).toEqual({ licenseKey: 'AMCP-0000-0000-0000-0001', instanceId: 'cloud-1' });
    expect(config.headers['x-amcp-service-token']).toBe(process.env.LICENSE_SERVICE_TOKEN);
    // Only a row that is still an orphan is removed.
    expect(prisma.license.deleteMany).toHaveBeenCalledWith({ where: { id: 'lic-1', organizationId: null } });
    expect(prisma.license.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('a key the site does not know counts as released', async () => {
    mockedAxios.post.mockRejectedValue(httpError(404, 'License not found'));
    const { svc, prisma } = makeService({ orphans: [orphan(1)] });

    const out = await svc.releaseOrphanedLicenses();

    expect(out.released).toBe(1);
    expect(prisma.license.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('keeps the row for the next run when the site fails or cannot be reached', async () => {
    // A 404 without the route's answer is a site that does not have the route yet.
    for (const err of [httpError(500), httpError(429), httpError(403), httpError(404), httpError(undefined)]) {
      mockedAxios.post.mockRejectedValueOnce(err);
      const { svc, prisma } = makeService({ orphans: [orphan(1)] });

      const out = await svc.releaseOrphanedLicenses();

      expect(out.failed).toBe(1);
      expect(prisma.license.deleteMany).not.toHaveBeenCalled();
      expect(prisma.license.updateMany).not.toHaveBeenCalled();
    }
  });

  it('a refusal takes the row out of later passes without deleting it', async () => {
    mockedAxios.post.mockRejectedValue(httpError(409, 'Self-hosted licences are not released by the Cloud'));
    const { svc, prisma } = makeService({ orphans: [orphan(1)] });

    const out = await svc.releaseOrphanedLicenses();

    expect(out.refused).toBe(1);
    expect(prisma.license.deleteMany).not.toHaveBeenCalled();
    expect(prisma.license.updateMany).toHaveBeenCalledWith({
      where: { id: 'lic-1', organizationId: null },
      data: { status: 'invalid' },
    });
  });

  it('does nothing on a self-hosted install, where licences without a workspace are normal', async () => {
    const { svc, prisma } = makeService({ isCloud: false, orphans: [orphan(1)] });

    svc.releaseInBackground();
    const out = await svc.releaseOrphanedLicenses();

    expect(out.examined).toBe(0);
    expect(prisma.license.findMany).not.toHaveBeenCalled();
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('does nothing without the service token, which the site requires', async () => {
    delete process.env.LICENSE_SERVICE_TOKEN;
    const { svc, prisma } = makeService({ orphans: [orphan(1)] });

    const out = await svc.releaseOrphanedLicenses();

    expect(out.examined).toBe(0);
    expect(prisma.license.findMany).not.toHaveBeenCalled();
  });

  it('runs one pass at a time', async () => {
    let resolvePost: (v: any) => void = () => undefined;
    mockedAxios.post.mockReturnValue(new Promise((r) => (resolvePost = r)) as any);
    const { svc, prisma } = makeService({ orphans: [orphan(1)] });

    const a = svc.releaseOrphanedLicenses();
    const b = svc.releaseOrphanedLicenses();
    expect(a).toBe(b);
    await new Promise((r) => setImmediate(r));
    resolvePost({ data: { released: true } });
    await a;

    expect(prisma.license.findMany).toHaveBeenCalledTimes(1);
  });

  describe('deleted accounts', () => {
    const originalKey = process.env.ENCRYPTION_KEY;
    const ADDRESS = 'ann@example.com';
    beforeEach(() => (process.env.ENCRYPTION_KEY = 'account-erasure-spec-key-0123456789'));
    afterAll(() => {
      if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = originalKey;
    });

    const queued = (opts: Parameters<typeof makeService>[0] = {}) => {
      const made = makeService(opts);
      made.pending.push(made.svc.accountErasureRequest(ADDRESS)!);
      return made;
    };

    it('keeps the address encrypted until the site has confirmed, then drops the request', async () => {
      mockedAxios.post.mockResolvedValue({ data: { erased: true } });
      const { svc, pending } = queued();
      expect(pending[0].key).toMatch(/^account_erasure:/);
      expect(JSON.stringify(pending[0])).not.toContain('ann');

      await svc.releaseOrphanedLicenses();

      const [url, body, config] = mockedAxios.post.mock.calls[0] as any[];
      expect(url).toMatch(/\/api\/account\/erase$/);
      expect(body).toEqual({ email: ADDRESS });
      expect(config.headers['x-amcp-service-token']).toBe(process.env.LICENSE_SERVICE_TOKEN);
      expect(pending).toEqual([]);
    });

    it('asks again in the next pass after a failure, also when the site does not have the route yet', async () => {
      for (const err of [httpError(500), httpError(503), httpError(429), httpError(403), httpError(404), httpError(undefined)]) {
        mockedAxios.post.mockRejectedValueOnce(err);
        const { svc, pending } = queued();
        await svc.releaseOrphanedLicenses();
        expect(pending).toHaveLength(1);
        mockedAxios.post.mockResolvedValueOnce({ data: { erased: true } });
        await svc.releaseOrphanedLicenses();
        expect(pending).toEqual([]);
      }
    });

    it('never asks for someone who has an account again', async () => {
      const { svc, pending } = queued({ accounts: ['Ann@example.com'] });
      await svc.releaseOrphanedLicenses();
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(pending).toEqual([]);
    });

    it('drops a request that can never succeed', async () => {
      mockedAxios.post.mockRejectedValueOnce(httpError(400));
      const refused = queued();
      await refused.svc.releaseOrphanedLicenses();
      expect(refused.pending).toEqual([]);

      const unreadable = queued();
      process.env.ENCRYPTION_KEY = 'another-key-after-a-rotation-0123456789';
      mockedAxios.post.mockClear();
      await unreadable.svc.releaseOrphanedLicenses();
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(unreadable.pending).toEqual([]);
    });

    it('a failure here does not hide what was released', async () => {
      mockedAxios.post.mockResolvedValue({ data: { released: true } });
      const { svc, prisma } = makeService({ orphans: [orphan(1)] });
      prisma.siteSettings.findMany.mockRejectedValue(new Error('database gone'));
      expect((await svc.releaseOrphanedLicenses()).released).toBe(1);
    });

    it('does nothing on a self-hosted install', () => {
      expect(makeService({ isCloud: false }).svc.accountErasureRequest(ADDRESS)).toBeNull();
    });
  });

  describe('assertNoLiveSubscription', () => {
    const paid = [{ licenseKey: 'AMCP-PAID-0000-0000-0001', billing: null, organizationId: 'org-1', status: 'active' }];
    const verified = (billing: any, valid = true) => ({ data: { valid, billing } });

    it('refuses while Stripe would charge again: trialing, active, past due', async () => {
      for (const status of ['trialing', 'active', 'past_due', 'unpaid']) {
        mockedAxios.get.mockResolvedValueOnce(verified({ status, cancelling: false }));
        const { svc } = makeService({ paid });
        await expect(svc.assertNoLiveSubscription(['org-1'])).rejects.toThrow(/active subscription/);
      }
    });

    it('asks the licence site for the current state, with the service token', async () => {
      mockedAxios.get.mockResolvedValueOnce(verified({ status: 'active', cancelling: false }));
      const { svc, prisma } = makeService({ paid });
      await expect(svc.assertNoLiveSubscription(['org-1'])).rejects.toThrow();
      const where = (prisma.license.findMany.mock.calls[0] as any[])[0].where;
      expect(where).toEqual({ organizationId: { in: ['org-1'] }, plan: { not: 'trial' } });
      const [url, config] = mockedAxios.get.mock.calls[0] as any[];
      expect(url).toMatch(/\/api\/license\/verify$/);
      expect(config.params).toEqual({ key: 'AMCP-PAID-0000-0000-0001', billing: '1', organizationId: 'org-1' });
      expect(config.headers['x-amcp-service-token']).toBe(process.env.LICENSE_SERVICE_TOKEN);
    });

    it('refuses a declined card trial that the site already answers as revoked while Stripe retries', async () => {
      // 10 Nov 2026: the licence was "revoked" here, the deletion went through,
      // and Stripe's retry charged the deleted workspace four days later.
      for (const status of ['past_due', 'unpaid', 'incomplete']) {
        mockedAxios.get.mockResolvedValueOnce({
          data: { valid: false, error: 'License has been revoked', billing: { status, cancelling: false } },
        });
        const { svc } = makeService({ paid: [{ ...paid[0], status: 'revoked' }] });
        await expect(svc.assertNoLiveSubscription(['org-1'])).rejects.toThrow(/active subscription/);
      }
    });

    it('names the workspaces to cancel, with a code the app can act on', async () => {
      mockedAxios.get
        .mockResolvedValueOnce(verified({ status: 'past_due', cancelling: false }, false))
        .mockResolvedValueOnce(verified({ status: 'canceled', cancelling: false }, false));
      const { svc } = makeService({
        paid: [paid[0], { ...paid[0], licenseKey: 'AMCP-PAID-0000-0000-0002', organizationId: 'org-2', status: 'revoked' }],
      });
      const err: any = await svc.assertNoLiveSubscription(['org-1', 'org-2']).catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({
        code: 'active_subscription',
        organizations: [{ id: 'org-1', name: 'Workspace org-1' }],
      });
    });

    it('lets the workspace go once the customer has cancelled in Stripe, or the licence has ended', async () => {
      const cases = [
        verified({ status: 'active', cancelling: true }),
        verified({ status: 'canceled', cancelling: false }),
        verified(null),
        verified(null, false),
      ];
      for (const answer of cases) {
        mockedAxios.get.mockResolvedValueOnce(answer);
        const { svc } = makeService({ paid });
        await expect(svc.assertNoLiveSubscription(['org-1'])).resolves.toBeUndefined();
      }
    });

    it('does not block a workspace on a trial (no paid licence)', async () => {
      const { svc } = makeService({ paid: [] });
      await expect(svc.assertNoLiveSubscription(['org-1'])).resolves.toBeUndefined();
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('when the site cannot be reached, decides from the last known state or refuses', async () => {
      mockedAxios.get.mockRejectedValueOnce(httpError(undefined));
      const known = makeService({ paid: [{ ...paid[0], billing: { status: 'trialing', cancelling: false } }] });
      await expect(known.svc.assertNoLiveSubscription(['org-1'])).rejects.toThrow(/active subscription/);

      mockedAxios.get.mockRejectedValueOnce(httpError(undefined));
      const unknown = makeService({ paid });
      await expect(unknown.svc.assertNoLiveSubscription(['org-1'])).rejects.toThrow(/try again/);
    });

    it('when the site cannot be reached, a stopped licence with no known state does not block', async () => {
      mockedAxios.get.mockRejectedValueOnce(httpError(undefined));
      const stopped = makeService({ paid: [{ ...paid[0], status: 'expired' }] });
      await expect(stopped.svc.assertNoLiveSubscription(['org-1'])).resolves.toBeUndefined();

      mockedAxios.get.mockRejectedValueOnce(httpError(undefined));
      const retried = makeService({
        paid: [{ ...paid[0], status: 'revoked', billing: { status: 'past_due', cancelling: false } }],
      });
      await expect(retried.svc.assertNoLiveSubscription(['org-1'])).rejects.toThrow(/active subscription/);
    });

    it('checks nothing on a self-hosted install', async () => {
      const { svc, prisma } = makeService({ isCloud: false, paid });
      await svc.assertNoLiveSubscription(['org-1']);
      expect(prisma.license.findMany).not.toHaveBeenCalled();
    });
  });
});
