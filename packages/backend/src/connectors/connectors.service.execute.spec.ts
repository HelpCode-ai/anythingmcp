import { ConnectorsService } from './connectors.service';
import { encrypt } from '../common/crypto/encryption.util';

/**
 * executeConnectorCall backs the in-app "Run Test" and the install probe. It
 * must resolve {{VAR}} and refuse leftovers the same way the MCP path does,
 * or the two disagree about the same connector.
 */
describe('ConnectorsService.executeConnectorCall placeholders', () => {
  const KEY = 'k'.repeat(24) + 'Zq7!pL2@vN9#xR4$';
  const restEngine = { execute: jest.fn(), executeWithMeta: jest.fn() };
  const service = new ConnectorsService(
    {} as any,
    { get: () => KEY } as any,
    restEngine as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );

  const substack = (envVars: Record<string, string> | null) =>
    ({
      id: 'c1',
      name: 'Substack',
      type: 'REST',
      baseUrl: '{{SUBSTACK_PUBLICATION_URL}}',
      authType: 'NONE',
      authConfig: null,
      headers: null,
      specUrl: null,
      envVars,
    }) as any;

  beforeEach(() => {
    restEngine.execute.mockReset().mockResolvedValue({ ok: true });
  });

  it('names the tool and the variable instead of sending the placeholder', async () => {
    await expect(
      service.executeConnectorCall(
        substack(null),
        { method: 'GET', path: '/api/v1/posts' },
        {},
        'substack_list_posts',
      ),
    ).rejects.toThrow(
      /^The connector behind substack_list_posts is missing a value for SUBSTACK_PUBLICATION_URL\./,
    );
    expect(restEngine.execute).not.toHaveBeenCalled();
  });

  it('uses a variable filled in after install', async () => {
    await service.executeConnectorCall(
      substack({ SUBSTACK_PUBLICATION_URL: 'https://example.substack.com' }),
      { method: 'GET', path: '/api/v1/posts' },
      {},
      'substack_list_posts',
    );

    expect(restEngine.execute).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://example.substack.com' }),
      expect.objectContaining({ path: '/api/v1/posts' }),
      expect.anything(),
    );
  });

  it('passes the configured renderer through the Run Test execution path', async () => {
    const mapping = { method: 'GET', path: '/me/onenote/pages/{page_id}/content' };
    await service.executeConnectorCall(
      { ...substack(null), baseUrl: 'https://graph.microsoft.com/v1.0' },
      mapping,
      { page_id: 'page' },
      'preview',
      undefined,
      { responseMapping: { render: 'onenote-page' } },
    );
    expect(restEngine.execute).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://graph.microsoft.com/v1.0' }),
      mapping,
      { page_id: 'page' },
      { render: 'onenote-page' },
    );
  });

  describe('outbound proxy', () => {
    const before = process.env.CONNECTOR_PROXY_URL;
    afterEach(() => {
      if (before === undefined) delete process.env.CONNECTOR_PROXY_URL;
      else process.env.CONNECTOR_PROXY_URL = before;
    });
    const call = (options?: { useProxy?: boolean }) =>
      service.executeConnectorCall(
        substack({ SUBSTACK_PUBLICATION_URL: 'https://example.substack.com' }),
        { method: 'GET', path: '/api/v1/posts' },
        {},
        'substack_list_posts',
        undefined,
        options,
      );

    // 12 Oct 2026: Uzum Market answers 400 to every request from Cloud's
    // address; the setup check went direct even though the tools asked for
    // the proxy, so the setup failed where a real call would have worked.
    it('goes through the proxy when the tool asks for it', async () => {
      process.env.CONNECTOR_PROXY_URL = 'http://proxy.test:8011';
      await call({ useProxy: true });
      expect(restEngine.execute.mock.calls[0][0]).toMatchObject({ proxyUrl: 'http://proxy.test:8011' });
    });

    it('stays direct when the tool does not ask, or no proxy is configured', async () => {
      process.env.CONNECTOR_PROXY_URL = 'http://proxy.test:8011';
      await call();
      expect(restEngine.execute.mock.calls[0][0]).not.toHaveProperty('proxyUrl');
      delete process.env.CONNECTOR_PROXY_URL;
      await call({ useProxy: true });
      expect(restEngine.execute.mock.calls[1][0]).not.toHaveProperty('proxyUrl');
    });
  });

  it('names the variable when its value has no https://, instead of the SSRF error', async () => {
    // An install from before the save-time check: the bare host went straight
    // into the base URL, and every call failed with "SSRF guard: invalid URL".
    const connector = {
      ...substack({ SUBSTACK_PUBLICATION_URL: 'yourname.substack.com' }),
      baseUrl: 'yourname.substack.com',
    };

    await expect(
      service.executeConnectorCall(
        connector,
        { method: 'GET', path: '/api/v1/posts' },
        {},
        'substack_list_posts',
      ),
    ).rejects.toThrow(
      /^SUBSTACK_PUBLICATION_URL must be a full URL such as https:\/\/yourname\.substack\.com, not "yourname\.substack\.com"\. The request from the connector behind substack_list_posts was not sent/,
    );
    expect(restEngine.execute).not.toHaveBeenCalled();
  });

  it('resolves credentials in authConfig at call time too', async () => {
    const connector = {
      ...substack({ TOKEN: 'secret-token' }),
      baseUrl: 'https://api.example.com',
      authType: 'BEARER_TOKEN',
      authConfig: encrypt(JSON.stringify({ token: '{{TOKEN}}' }), KEY),
    };

    await service.executeConnectorCall(connector, { method: 'GET', path: '/me' }, {});

    expect(restEngine.execute).toHaveBeenCalledWith(
      expect.objectContaining({ authConfig: { token: 'secret-token' } }),
      expect.anything(),
      expect.anything(),
    );
  });

  // Run Test and the install probe used to skip the schema defaults the MCP
  // path fills in. A GAQL tool whose optional filter defaults to '%' then
  // sent `{}` and Google answered "unexpected end of query", while the same
  // call from Claude worked.
  describe('schema defaults', () => {
    const ads = () =>
      ({
        ...substack({ GOOGLE_ADS_LOGIN_CUSTOMER_ID: '' }),
        baseUrl: 'https://googleads.googleapis.com/v25',
      }) as any;
    const mapping = {
      method: 'POST',
      path: '/customers/{customer_id}/googleAds:search',
      bodyMapping: {
        query: "SELECT campaign.name FROM campaign WHERE campaign.name LIKE '${campaign_name}' LIMIT ${limit}",
      },
    };
    const parameters = {
      type: 'object',
      properties: {
        customer_id: { type: 'string' },
        campaign_name: { type: 'string', default: '%' },
        limit: { type: 'integer', default: 200 },
      },
    };
    const sent = () => restEngine.execute.mock.calls[0][2];

    it('fills in a default the caller left out, as a real MCP call does', async () => {
      await service.executeConnectorCall(ads(), mapping, { customer_id: '1' }, 'gads', parameters);
      expect(sent()).toMatchObject({ customer_id: '1', campaign_name: '%', limit: 200 });
    });

    it('keeps what the caller passed', async () => {
      await service.executeConnectorCall(
        ads(),
        mapping,
        { customer_id: '1', campaign_name: 'Brand%', limit: 5 },
        'gads',
        parameters,
      );
      expect(sent()).toMatchObject({ campaign_name: 'Brand%', limit: 5 });
    });

    it('lets a connector variable of the same name win over the schema default', async () => {
      const connector = { ...ads(), envVars: { limit: '50' } };
      await service.executeConnectorCall(connector, mapping, { customer_id: '1' }, 'gads', parameters);
      expect(sent()).toMatchObject({ limit: '50', campaign_name: '%' });
    });

    it('behaves as before without a schema', async () => {
      await service.executeConnectorCall(ads(), mapping, { customer_id: '1' }, 'gads');
      expect(sent()).not.toHaveProperty('campaign_name');
    });
  });

  // As on a real MCP call: a Telegram send with no chat and no default chat
  // is refused instead of reaching Telegram with an empty chat_id.
  describe('required env defaults', () => {
    const telegram = (defaultChat: string) =>
      ({
        ...substack({ TELEGRAM_DEFAULT_CHAT_ID: defaultChat }),
        baseUrl: 'https://api.telegram.org/botTOKEN',
        config: { adapterSlug: 'telegram-bot' },
      }) as any;
    const mapping = {
      method: 'POST',
      path: '/sendMessage',
      envDefaults: { chat_id: 'TELEGRAM_DEFAULT_CHAT_ID' },
      bodyMapping: { chat_id: '$chat_id', text: '$text' },
    } as any;

    it('refuses a send with no chat and no default chat', async () => {
      await expect(
        service.executeConnectorCall(telegram(''), mapping, { text: 'hi' }, 'telegram_bot_send_message'),
      ).rejects.toThrow(/TELEGRAM_DEFAULT_CHAT_ID is empty\), so no request was sent to Telegram/);
      expect(restEngine.execute).not.toHaveBeenCalled();
    });

    it('sends to the default chat when one is set', async () => {
      await service.executeConnectorCall(telegram('4242'), mapping, { text: 'hi' }, 'telegram_bot_send_message');
      expect(restEngine.execute.mock.calls[0][2]).toMatchObject({ chat_id: '4242', text: 'hi' });
    });
  });

  // As on a real MCP call: a parameter limited to a connector variable's list
  // (envAllowlist) is filled from a single value, and anything outside the
  // list is refused before a request is sent (#1963).
  describe('env allowlist', () => {
    const ga4 = (propertyIds: string) =>
      ({
        ...substack({ GA4_PROPERTY_IDS: propertyIds }),
        baseUrl: 'https://analyticsadmin.googleapis.com',
        config: { adapterSlug: 'google-analytics-4' },
      }) as any;
    const mapping = {
      method: 'GET',
      path: '/v1beta/properties/{property_id}',
      envAllowlist: { property_id: { variable: 'GA4_PROPERTY_IDS', normalize: 'digits' } },
    } as any;

    it('fills the only allowed property when the call names none', async () => {
      await service.executeConnectorCall(ga4('385356434'), mapping, {}, 'ga4_get_property_details');
      expect(restEngine.execute.mock.calls[0][2]).toMatchObject({ property_id: '385356434' });
    });

    it('refuses a property outside the list without sending a request', async () => {
      await expect(
        service.executeConnectorCall(ga4('385356434,412345678'), mapping, { property_id: '111' }, 'ga4_get_property_details'),
      ).rejects.toThrow(/Allowed: 385356434, 412345678/);
      expect(restEngine.execute).not.toHaveBeenCalled();
    });

    it('passes any property through when the setting is empty', async () => {
      await service.executeConnectorCall(ga4(''), mapping, { property_id: '999' }, 'ga4_get_property_details');
      expect(restEngine.execute.mock.calls[0][2]).toMatchObject({ property_id: '999' });
    });

    describe('list tools (envAllowlistResponse)', () => {
      const listMapping = {
        method: 'GET',
        path: '/v1beta/accountSummaries',
        envAllowlistResponse: {
          variable: 'GA4_PROPERTY_IDS',
          items: 'accountSummaries[*].propertySummaries',
          key: 'property',
          normalize: 'digits',
          dropEmptyParents: true,
        },
      } as any;
      const body = {
        accountSummaries: [
          { account: 'accounts/1', propertySummaries: [{ property: 'properties/385356434' }, { property: 'properties/1' }] },
          { account: 'accounts/2', propertySummaries: [{ property: 'properties/2' }] },
        ],
      };

      it('shows "Run test" only the allowed entries', async () => {
        restEngine.execute.mockResolvedValue(body);
        await expect(
          service.executeConnectorCall(ga4('385356434'), listMapping, {}, 'ga4_get_account_summaries'),
        ).resolves.toEqual({
          accountSummaries: [{ account: 'accounts/1', propertySummaries: [{ property: 'properties/385356434' }] }],
        });
      });

      it('returns the full list when the setting is empty', async () => {
        restEngine.execute.mockResolvedValue(body);
        await expect(
          service.executeConnectorCall(ga4(''), listMapping, {}, 'ga4_get_account_summaries'),
        ).resolves.toEqual(body);
      });
    });
  });
});
