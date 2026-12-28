import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AdaptersController } from './adapters.controller';

function buildController() {
  const adaptersService = {
    importAdapter: jest
      .fn()
      .mockResolvedValue({ connectorId: 'c1', toolsCreated: 3 }),
  };
  const licenseGuard = {
    checkCanCreateConnector: jest.fn().mockResolvedValue(undefined),
    getUsage: jest.fn().mockResolvedValue({
      plan: 'trial',
      connectors: { current: 0, max: 2, isOver: false },
      mcpServers: { current: 0, max: 2, isOver: false },
      users: { current: 1, max: 1, isOver: false },
      isOverAny: false,
    }),
  };
  const mcpServers = {
    attachToDefaultServer: jest
      .fn()
      .mockResolvedValue({ id: 's1', name: 'Default' }),
  };
  const productEvents = { log: jest.fn().mockResolvedValue(undefined) };
  const controller = new AdaptersController(
    adaptersService as any,
    licenseGuard as any,
    mcpServers as any,
    productEvents as any,
  );
  return { controller, adaptersService, licenseGuard, mcpServers, productEvents };
}

const req = (role: string) => ({
  user: { sub: 'u1', organizationId: 'org1', role },
});

describe('AdaptersController role enforcement', () => {
  describe('POST /api/adapters/:slug/import (importAdapter)', () => {
    it('rejects VIEWER before importing the adapter', async () => {
      const { controller, adaptersService, licenseGuard } = buildController();

      await expect(
        controller.importAdapter(req('VIEWER'), 'some-slug', {}),
      ).rejects.toThrow(ForbiddenException);

      expect(licenseGuard.checkCanCreateConnector).not.toHaveBeenCalled();
      expect(adaptersService.importAdapter).not.toHaveBeenCalled();
    });

    it.each(['EDITOR', 'ADMIN'])('allows %s to import an adapter', async (role) => {
      const { controller, adaptersService } = buildController();

      await controller.importAdapter(req(role), 'some-slug', {});

      expect(adaptersService.importAdapter).toHaveBeenCalledTimes(1);
    });

    it('puts the imported connector on the default server and says which', async () => {
      const { controller, mcpServers } = buildController();

      const result = await controller.importAdapter(req('ADMIN'), 'some-slug', {});

      expect(mcpServers.attachToDefaultServer).toHaveBeenCalledWith('u1', 'org1', 'c1');
      expect(result.attachedToServer).toEqual({ id: 's1', name: 'Default' });
    });

    it('reports no server when there was none to attach to', async () => {
      const { controller, mcpServers } = buildController();
      mcpServers.attachToDefaultServer.mockResolvedValue(null);

      const result = await controller.importAdapter(req('ADMIN'), 'some-slug', {});

      expect(result.attachedToServer).toBeNull();
    });
  });
});

describe('AdaptersController — import response', () => {
  it('passes the install-time test call on to the page', async () => {
    const { controller, adaptersService } = buildController();
    const probe = { ok: true, toolName: 't', durationMs: 5, sample: {} };
    adaptersService.importAdapter.mockResolvedValue({ connectorId: 'c1', toolsCreated: 3, probe });
    const result = await controller.importAdapter(req('ADMIN'), 'some-slug', {});
    expect(result.probe).toEqual(probe);
  });
});

describe('AdaptersController — starter pack', () => {
  const pack = [
    { slug: 'agent-skills', installed: false },
    { slug: 'hackernews', installed: true },
    { slug: 'nominatim', installed: false },
  ];

  function withPack() {
    const built = buildController();
    (built.adaptersService as any).starterPack = jest.fn().mockResolvedValue(pack);
    built.adaptersService.importAdapter.mockImplementation(async (slug: string) => ({
      connectorId: `c-${slug}`,
      toolsCreated: 4,
      probe: { ok: true },
    }));
    return built;
  }

  it('serves the pack plus the plan connector allowance for the caller workspace', async () => {
    const { controller, adaptersService } = withPack();
    await expect(controller.starterPack(req('ADMIN'))).resolves.toEqual({
      items: pack,
      connectors: { current: 0, max: 2, remaining: 2 },
    });
    // No member visibility service in this unit: every connector counts.
    expect((adaptersService as any).starterPack).toHaveBeenCalledWith('org1', {});
  });

  it('reports an uncapped plan as unlimited remaining', async () => {
    const { controller, licenseGuard } = withPack();
    licenseGuard.getUsage.mockResolvedValueOnce({
      plan: 'business',
      connectors: { current: 3, max: null, isOver: false },
      mcpServers: { current: 1, max: null, isOver: false },
      users: { current: 1, max: 10, isOver: false },
      isOverAny: false,
    });
    const res = await controller.starterPack(req('ADMIN'));
    expect(res.connectors).toEqual({ current: 3, max: null, remaining: null });
  });

  it('rejects a VIEWER before installing anything', async () => {
    const { controller, adaptersService } = withPack();
    await expect(
      controller.installStarterPack(req('VIEWER'), { slugs: ['agent-skills'] }),
    ).rejects.toThrow(ForbiddenException);
    expect(adaptersService.importAdapter).not.toHaveBeenCalled();
  });

  it.each([[undefined], [[]], ['agent-skills'], [[1]], [Array(11).fill('agent-skills')]])(
    'rejects a malformed selection %#',
    async (slugs) => {
      const { controller, adaptersService } = withPack();
      await expect(controller.installStarterPack(req('ADMIN'), { slugs })).rejects.toThrow(
        BadRequestException,
      );
      expect(adaptersService.importAdapter).not.toHaveBeenCalled();
    },
  );

  it('installs only what the pack offers', async () => {
    const { controller, adaptersService } = withPack();
    await expect(
      controller.installStarterPack(req('ADMIN'), { slugs: ['agent-skills', 'github'] }),
    ).rejects.toThrow('Not in the starter pack: github');
    expect(adaptersService.importAdapter).not.toHaveBeenCalled();
  });

  it('installs, skips what is there, reports a failure and carries on', async () => {
    const { controller, adaptersService, licenseGuard, mcpServers, productEvents } = withPack();
    licenseGuard.checkCanCreateConnector
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Trial limit reached (2 connectors).'));

    const out = await controller.installStarterPack(req('ADMIN'), {
      slugs: ['agent-skills', 'hackernews', 'nominatim', 'agent-skills'],
    });

    expect(out.results).toEqual([
      { slug: 'agent-skills', status: 'installed', connectorId: 'c-agent-skills', toolsCreated: 4, probeOk: true },
      { slug: 'hackernews', status: 'already_installed' },
      { slug: 'nominatim', status: 'failed', error: 'Trial limit reached (2 connectors).' },
    ]);
    expect(adaptersService.importAdapter).toHaveBeenCalledTimes(1);
    expect(mcpServers.attachToDefaultServer).toHaveBeenCalledWith('u1', 'org1', 'c-agent-skills');
    expect(out.server).toEqual({ id: 's1', name: 'Default' });
    expect(productEvents.log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'starter_pack_installed',
        organizationId: 'org1',
        metadata: { adapterSlug: 'agent-skills', serverId: 's1' },
      }),
    );
  });

  it('records no install event when nothing was installed', async () => {
    const { controller, productEvents } = withPack();
    const out = await controller.installStarterPack(req('ADMIN'), { slugs: ['hackernews'] });
    expect(out.results).toEqual([{ slug: 'hackernews', status: 'already_installed' }]);
    expect(productEvents.log).not.toHaveBeenCalled();
  });
});

describe('POST /api/adapters/:slug/verify — failures are recorded with the provider message', () => {
  it('logs the kind, status and a scrubbed message, never the entered key', async () => {
    const { controller, adaptersService, productEvents } = buildController();
    (adaptersService as any).verifyCredentials = jest.fn().mockResolvedValue({
      ok: false,
      kind: 'auth_failed',
      status: 401,
      toolName: 'acme_ping',
      message: 'Key k-secret-999 was refused',
    });
    await controller.verify(req('ADMIN'), 'acme', { credentials: { ACME_KEY: 'k-secret-999' } });
    expect(productEvents.log).toHaveBeenCalledWith({
      event: 'setup_verify_failed',
      userId: 'u1',
      organizationId: 'org1',
      metadata: { adapterSlug: 'acme', kind: 'auth_failed', status: 401, toolName: 'acme_ping', error: 'Key *** was refused' },
    });
  });

  it("keeps the provider's error code apart from the message, which is cut after our hint", async () => {
    const { controller, adaptersService, productEvents } = buildController();
    const hint = 'The app is not installed on this store yet. '.repeat(12);
    (adaptersService as any).verifyCredentials = jest.fn().mockResolvedValue({
      ok: false,
      kind: 'bad_request',
      status: 400,
      toolName: 'shopify_get_shop',
      message: `${hint}(Request failed with status code 400: {"error":"app_not_installed","error_description":"The application is not installed on this shop."})`,
    });
    await controller.verify(req('ADMIN'), 'shopify', { credentials: { SHOPIFY_STORE: 'acme-shop' } });
    const { metadata } = (productEvents.log as jest.Mock).mock.calls[0][0];
    expect(metadata.code).toBe('app_not_installed');
    // What made the code necessary: the stored message ends before Shopify's words.
    expect(metadata.error).not.toContain('app_not_installed');
  });

  it("takes the code the check itself read (SHEIN's numbered ones)", async () => {
    const { controller, adaptersService, productEvents } = buildController();
    (adaptersService as any).verifyCredentials = jest.fn().mockResolvedValue({
      ok: false,
      kind: 'auth_failed',
      status: 403,
      code: 'openapi00002',
      message: 'Not on the IP whitelist',
    });
    await controller.verify(req('ADMIN'), 'shein', { credentials: { SHEIN_APP_ID: '11B8B9DE9C3B' } });
    expect((productEvents.log as jest.Mock).mock.calls[0][0].metadata.code).toBe('openapi00002');
  });

  it('never keeps as a code something the user just entered', async () => {
    const { controller, adaptersService, productEvents } = buildController();
    (adaptersService as any).verifyCredentials = jest.fn().mockResolvedValue({
      ok: false,
      kind: 'auth_failed',
      status: 401,
      message: 'Refused ({"error":"MySecretPassword"})',
    });
    await controller.verify(req('ADMIN'), 'acme', { credentials: { ACME_KEY: 'MySecretPassword' } });
    const { metadata } = (productEvents.log as jest.Mock).mock.calls[0][0];
    expect(metadata).not.toHaveProperty('code');
    expect(JSON.stringify(metadata)).not.toContain('MySecretPassword');
  });

  it('records an app waiting for the provider approval, with the connector it finishes', async () => {
    const { controller, adaptersService, productEvents } = buildController();
    (adaptersService as any).verifyCredentials = jest.fn().mockResolvedValue({
      ok: false,
      kind: 'auth_failed',
      status: 403,
      message: 'Etsy does not accept these app keys yet.',
      appPending: true,
    });
    await controller.verify(req('ADMIN'), 'etsy', { credentials: {}, connectorId: 'c9' });
    expect(productEvents.log).toHaveBeenCalledWith({
      event: 'etsy_app_pending_seen',
      userId: 'u1',
      organizationId: 'org1',
      metadata: { adapterSlug: 'etsy', via: 'setup', connectorId: 'c9' },
    });
  });

  it('logs nothing when the check passed', async () => {
    const { controller, adaptersService, productEvents } = buildController();
    (adaptersService as any).verifyCredentials = jest.fn().mockResolvedValue({ ok: true, toolName: 't', durationMs: 1, sample: '' });
    await controller.verify(req('ADMIN'), 'acme', { credentials: {} });
    expect(productEvents.log).not.toHaveBeenCalled();
  });
});
