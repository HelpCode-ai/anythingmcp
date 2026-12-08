import {
  allowedValues,
  applyEnvAllowlist,
  applyEnvAllowlistResponse,
  EnvAllowlistError,
  parseItemsPath,
  readAllowlistRule,
  readResponseAllowlistRule,
} from './env-allowlist.util';

describe('applyEnvAllowlist', () => {
  const mapping = {
    method: 'GET',
    path: '/v1beta/properties/{property_id}',
    envAllowlist: { property_id: { variable: 'GA4_PROPERTY_IDS', normalize: 'digits' } },
  };
  const refusal = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e as EnvAllowlistError;
    }
    throw new Error('expected a refusal');
  };

  it('keeps today\'s behaviour when the variable is empty or not set', () => {
    for (const env of [{}, { GA4_PROPERTY_IDS: '' }, { GA4_PROPERTY_IDS: ' , ' }, null]) {
      expect(applyEnvAllowlist(mapping, { property_id: '999' }, env)).toEqual({ property_id: '999' });
    }
  });

  it('fills the single allowed value when the call leaves the parameter out', () => {
    const env = { GA4_PROPERTY_IDS: ' 385356434 ' };
    for (const given of [undefined, null, '', '  ']) {
      expect(applyEnvAllowlist(mapping, { property_id: given, limit: 5 }, env)).toEqual({ property_id: '385356434', limit: 5 });
    }
    expect(applyEnvAllowlist(mapping, {}, env)).toEqual({ property_id: '385356434' });
  });

  it('accepts a listed value and sends it normalised', () => {
    const env = { GA4_PROPERTY_IDS: '385356434,412345678' };
    expect(applyEnvAllowlist(mapping, { property_id: '412345678' }, env).property_id).toBe('412345678');
    expect(applyEnvAllowlist(mapping, { property_id: 'properties/385356434' }, env).property_id).toBe('385356434');
    expect(applyEnvAllowlist(mapping, { property_id: 385356434 }, env).property_id).toBe('385356434');
  });

  it('refuses a value outside the list and names the allowed values', () => {
    const e = refusal(() => applyEnvAllowlist(mapping, { property_id: '111' }, { GA4_PROPERTY_IDS: '385356434,412345678' }));
    expect(e).toBeInstanceOf(EnvAllowlistError);
    expect(e.code).toBe('ARGUMENT_NOT_ALLOWED');
    expect(e.param).toBe('property_id');
    expect(e.message).toMatch(/385356434, 412345678/);
    expect(e.message).toMatch(/GA4_PROPERTY_IDS/);
    expect(e.message).toMatch(/No request was sent/);
  });

  it('matches whole values only', () => {
    const env = { GA4_PROPERTY_IDS: '385356434' };
    for (const near of ['38535643', '3853564340', '1385356434']) {
      expect(refusal(() => applyEnvAllowlist(mapping, { property_id: near }, env)).code).toBe('ARGUMENT_NOT_ALLOWED');
    }
  });

  it('refuses a value that is not a string or number', () => {
    const env = { GA4_PROPERTY_IDS: '385356434' };
    for (const odd of [['385356434'], { id: '385356434' }, true]) {
      expect(refusal(() => applyEnvAllowlist(mapping, { property_id: odd }, env)).code).toBe('ARGUMENT_NOT_ALLOWED');
    }
  });

  it('asks for the parameter when several values are allowed and none was passed', () => {
    const e = refusal(() => applyEnvAllowlist(mapping, {}, { GA4_PROPERTY_IDS: '385356434,412345678' }));
    expect(e.code).toBe('MISSING_ARGUMENT');
    expect(e.message).toMatch(/Pass one of them/);
  });

  it('asks for the parameter when it is left out and no default is set', () => {
    const e = refusal(() => applyEnvAllowlist(mapping, {}, {}));
    expect(e.code).toBe('MISSING_ARGUMENT');
    expect(e.message).toMatch(/"property_id" is required/);
  });

  it('never fills a write target from a single allowed value when fill is false', () => {
    const m = { envAllowlist: { site_url: { variable: 'GSC_SITE_URLS', fill: false } } };
    const env = { GSC_SITE_URLS: 'sc-domain:example.org' };
    const e = refusal(() => applyEnvAllowlist(m, {}, env));
    expect(e.code).toBe('MISSING_ARGUMENT');
    expect(e.message).toMatch(/"site_url" is required/);
    expect(applyEnvAllowlist(m, { site_url: 'sc-domain:example.org' }, env).site_url).toBe('sc-domain:example.org');
    expect(refusal(() => applyEnvAllowlist(m, { site_url: 'sc-domain:other.org' }, env)).code).toBe('ARGUMENT_NOT_ALLOWED');
  });

  it('compares exactly (after trimming) without a normalisation', () => {
    const m = { envAllowlist: { site_url: 'GSC_SITE_URLS' } };
    const env = { GSC_SITE_URLS: 'https://www.example.com/, sc-domain:example.org' };
    expect(applyEnvAllowlist(m, { site_url: ' sc-domain:example.org ' }, env).site_url).toBe('sc-domain:example.org');
    expect(refusal(() => applyEnvAllowlist(m, { site_url: 'https://www.example.com' }, env)).code).toBe('ARGUMENT_NOT_ALLOWED');
  });

  it('reads only the named variable: no other one, and nothing inherited', () => {
    const m = { envAllowlist: { property_id: 'toString' } };
    expect(refusal(() => applyEnvAllowlist(m, {}, {})).code).toBe('MISSING_ARGUMENT');
    expect(applyEnvAllowlist(m, { property_id: 'x' }, {})).toEqual({ property_id: 'x' });
  });

  it.each([undefined, null, {}, { envAllowlist: null }, { envAllowlist: ['property_id'] }, { envAllowlist: { property_id: 7 } }])(
    'does nothing for mapping %p',
    (m) => {
      expect(applyEnvAllowlist(m, { property_id: '1' }, { GA4_PROPERTY_IDS: '2' })).toEqual({ property_id: '1' });
    },
  );

  it('does not mutate the caller object', () => {
    const params = { property_id: 'properties/385356434' };
    applyEnvAllowlist(mapping, params, { GA4_PROPERTY_IDS: '385356434' });
    expect(params).toEqual({ property_id: 'properties/385356434' });
  });
});

describe('readAllowlistRule and allowedValues', () => {
  it('accepts a variable name or { variable, normalize }', () => {
    expect(readAllowlistRule('GA4_PROPERTY_IDS')).toEqual({ variable: 'GA4_PROPERTY_IDS' });
    expect(readAllowlistRule({ variable: 'X', normalize: 'digits' })).toEqual({ variable: 'X', normalize: 'digits' });
    expect(readAllowlistRule({ variable: 'X', fill: false })).toEqual({ variable: 'X', fill: false });
    expect(readAllowlistRule({ variable: 'X', fill: true })).toEqual({ variable: 'X' });
    for (const bad of ['', '  ', 7, null, [], { variable: '' }, { variable: 'X', normalize: 'lowercase' }, { variable: 'X', fill: 'no' }]) {
      expect(readAllowlistRule(bad)).toBeUndefined();
    }
  });

  it('splits, trims, normalises and de-duplicates the list', () => {
    expect(allowedValues(' 123-456-7890 , 1234567890,,9876543210 ', 'digits')).toEqual(['1234567890', '9876543210']);
    expect(allowedValues(undefined)).toEqual([]);
  });
});

describe('applyEnvAllowlistResponse', () => {
  const sites = {
    siteEntry: [
      { siteUrl: 'https://www.example.com/', permissionLevel: 'siteOwner' },
      { siteUrl: 'sc-domain:example.org', permissionLevel: 'siteFullUser' },
      { siteUrl: 'https://other-client.com/', permissionLevel: 'siteOwner' },
    ],
  };
  const gscRule = { envAllowlistResponse: { variable: 'GSC_SITE_URLS', items: 'siteEntry', key: 'siteUrl' } };

  it('returns the response itself when the variable is empty or not set', () => {
    for (const env of [{}, { GSC_SITE_URLS: '' }, { GSC_SITE_URLS: ' , ' }, null]) {
      expect(applyEnvAllowlistResponse(gscRule, sites, env)).toBe(sites);
    }
  });

  it('returns the response itself when the mapping has no rule', () => {
    expect(applyEnvAllowlistResponse({ method: 'GET' }, sites, { GSC_SITE_URLS: 'x' })).toBe(sites);
    expect(applyEnvAllowlistResponse(undefined, sites, { GSC_SITE_URLS: 'x' })).toBe(sites);
  });

  it('keeps only the listed entries, whole values, without touching the input', () => {
    const before = JSON.stringify(sites);
    const out = applyEnvAllowlistResponse(gscRule, sites, {
      GSC_SITE_URLS: 'https://www.example.com/, sc-domain:example.org, https://www.example.com',
    }) as typeof sites;
    expect(out.siteEntry.map((s) => s.siteUrl)).toEqual(['https://www.example.com/', 'sc-domain:example.org']);
    expect(JSON.stringify(sites)).toBe(before);
  });

  it('compares the item itself when there is no key, after normalisation', () => {
    const mapping = {
      envAllowlistResponse: { variable: 'GOOGLE_ADS_CUSTOMER_IDS', items: 'resourceNames', normalize: 'digits' },
    };
    const body = { resourceNames: ['customers/1234567890', 'customers/9876543210', 'customers/5555555555'] };
    const out = applyEnvAllowlistResponse(mapping, body, { GOOGLE_ADS_CUSTOMER_IDS: '123-456-7890,5555555555' });
    expect(out).toEqual({ resourceNames: ['customers/1234567890', 'customers/5555555555'] });
  });

  it('reads a nested key', () => {
    const mapping = {
      envAllowlistResponse: {
        variable: 'GOOGLE_ADS_CUSTOMER_IDS',
        items: 'results',
        key: 'customerClient.id',
        normalize: 'digits',
      },
    };
    const body = {
      results: [
        { customerClient: { id: '1234567890', level: '0' } },
        { customerClient: { id: 9876543210, level: '1' } },
        { customerClient: { id: '1111111111', level: '1' } },
      ],
      fieldMask: 'customerClient.id',
    };
    const out = applyEnvAllowlistResponse(mapping, body, { GOOGLE_ADS_CUSTOMER_IDS: '1234567890,9876543210' }) as typeof body;
    expect(out.results.map((r) => r.customerClient.id)).toEqual(['1234567890', 9876543210]);
    expect(out.fieldMask).toBe('customerClient.id');
  });

  it('leaves the response as it is and warns when an item has no key (an API change)', () => {
    const mapping = {
      envAllowlistResponse: { variable: 'GOOGLE_ADS_CUSTOMER_IDS', items: 'results', key: 'customerClient.id' },
    };
    const body = { results: [{ customerClient: { id: '1234567890' } }, { customerClient: { level: '1' } }] };
    const warnings: string[] = [];
    const out = applyEnvAllowlistResponse(mapping, body, { GOOGLE_ADS_CUSTOMER_IDS: '1234567890' }, (m) =>
      warnings.push(m),
    );
    expect(out).toBe(body);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/GOOGLE_ADS_CUSTOMER_IDS/);
    expect(warnings[0]).toMatch(/customerClient\.id/);
  });

  describe('GA4 account summaries', () => {
    const mapping = {
      envAllowlistResponse: {
        variable: 'GA4_PROPERTY_IDS',
        items: 'accountSummaries[*].propertySummaries',
        key: 'property',
        normalize: 'digits',
        dropEmptyParents: true,
      },
    };
    const body = {
      accountSummaries: [
        {
          account: 'accounts/1',
          displayName: 'Client A',
          propertySummaries: [
            { property: 'properties/385356434', displayName: 'A web' },
            { property: 'properties/111111111', displayName: 'A old' },
          ],
        },
        {
          account: 'accounts/2',
          displayName: 'Client B',
          propertySummaries: [{ property: 'properties/222222222', displayName: 'B web' }],
        },
        { account: 'accounts/3', displayName: 'Client C' },
      ],
      nextPageToken: 'abc',
    };

    it('keeps the allowed properties and removes accounts left with none', () => {
      const out = applyEnvAllowlistResponse(mapping, body, { GA4_PROPERTY_IDS: '385356434' }) as typeof body;
      expect(out.accountSummaries).toEqual([
        {
          account: 'accounts/1',
          displayName: 'Client A',
          propertySummaries: [{ property: 'properties/385356434', displayName: 'A web' }],
        },
      ]);
      expect(out.nextPageToken).toBe('abc');
    });

    it('keeps an account with no allowed property without dropEmptyParents', () => {
      const keepParents = { envAllowlistResponse: { ...mapping.envAllowlistResponse, dropEmptyParents: false } };
      const out = applyEnvAllowlistResponse(keepParents, body, { GA4_PROPERTY_IDS: '385356434' }) as typeof body;
      expect(out.accountSummaries.map((a) => a.account)).toEqual(['accounts/1', 'accounts/2', 'accounts/3']);
      expect(out.accountSummaries[1].propertySummaries).toEqual([]);
    });

    it('can leave a page empty', () => {
      const out = applyEnvAllowlistResponse(mapping, body, { GA4_PROPERTY_IDS: '999999999' }) as typeof body;
      expect(out).toEqual({ accountSummaries: [], nextPageToken: 'abc' });
    });
  });

  it('leaves a response without the items path as it is and warns', () => {
    const env = { GSC_SITE_URLS: 'sc-domain:example.org' };
    for (const body of [{}, { siteEntry: 'nope' }, 'text', null, [1, 2]]) {
      const warnings: string[] = [];
      expect(applyEnvAllowlistResponse(gscRule, body, env, (m) => warnings.push(m))).toBe(body);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/siteEntry/);
    }
  });

  it('does not warn when the variable is empty', () => {
    const warnings: string[] = [];
    applyEnvAllowlistResponse(gscRule, {}, {}, (m) => warnings.push(m));
    expect(warnings).toEqual([]);
  });

  it('applies a list of rules in order', () => {
    const mapping = {
      envAllowlistResponse: [
        { variable: 'A', items: 'a' },
        { variable: 'B', items: 'b' },
      ],
    };
    expect(applyEnvAllowlistResponse(mapping, { a: ['1', '2'], b: ['x', 'y'] }, { A: '2', B: 'x' })).toEqual({
      a: ['2'],
      b: ['x'],
    });
  });
});

describe('readResponseAllowlistRule', () => {
  it('reads a valid rule', () => {
    expect(
      readResponseAllowlistRule({ variable: 'V', items: 'a[*].b', key: 'c.d', normalize: 'digits', dropEmptyParents: true }),
    ).toEqual({ variable: 'V', items: 'a[*].b', key: 'c.d', normalize: 'digits', dropEmptyParents: true });
    expect(readResponseAllowlistRule({ variable: 'V', items: 'a' })).toEqual({ variable: 'V', items: 'a' });
  });

  it.each([
    ['a string', 'V'],
    ['no variable', { items: 'a' }],
    ['no items', { variable: 'V' }],
    ['items ending in [*]', { variable: 'V', items: 'a[*]' }],
    ['an empty step', { variable: 'V', items: 'a..b' }],
    ['a bracket in the key', { variable: 'V', items: 'a', key: 'b[0]' }],
    ['an unknown normalize', { variable: 'V', items: 'a', normalize: 'lower' }],
    ['a non-boolean dropEmptyParents', { variable: 'V', items: 'a', dropEmptyParents: 'yes' }],
  ])('refuses %s', (_label, raw) => {
    expect(readResponseAllowlistRule(raw)).toBeUndefined();
  });

  it('parses items paths', () => {
    expect(parseItemsPath('accountSummaries[*].propertySummaries')).toEqual([
      { key: 'accountSummaries', each: true },
      { key: 'propertySummaries', each: false },
    ]);
    expect(parseItemsPath('')).toBeUndefined();
  });
});
