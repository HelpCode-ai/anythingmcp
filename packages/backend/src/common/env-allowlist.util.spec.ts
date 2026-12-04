import { allowedValues, applyEnvAllowlist, EnvAllowlistError, readAllowlistRule } from './env-allowlist.util';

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
