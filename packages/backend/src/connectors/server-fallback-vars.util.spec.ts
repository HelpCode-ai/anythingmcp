import {
  PLATFORM_REFUSAL_ALERT_WINDOW_MS,
  PlatformCredentialRefusalAlert,
  isAllowedServerVar,
  serverFallbackCoveredVars,
  serverFallbackMappings,
  serverFallbackMissingVars,
  serverProvidedVars,
  withServerFallbackHeaders,
} from './server-fallback-vars.util';
import { getAdapter } from '../adapters/catalog';
import { computeSetupState } from './connector-setup-status.util';
import { describeAdapterEnvVars } from '../adapters/env-var-meta';

const KEY = 'platform-key-0123456789';
const ENV = { BILLBEE_PLATFORM_API_KEY: KEY };
const BILLBEE = { adapterSlug: 'billbee' };
const BASE = 'https://api.billbee.io/api/v1';

function fill(
  headers: Record<string, string> | undefined,
  envVars: Record<string, string>,
  env: Record<string, string | undefined> = ENV,
  overrides: { baseUrl?: string; connectorConfig?: unknown } = {},
) {
  return withServerFallbackHeaders(
    {
      headers,
      baseUrl: overrides.baseUrl ?? BASE,
      connectorConfig: overrides.connectorConfig ?? BILLBEE,
      envVars,
    },
    env,
  );
}

describe('serverFallbackEnvVars (Billbee application key)', () => {
  it('the Billbee adapter maps its optional key to BILLBEE_PLATFORM_API_KEY', () => {
    const adapter = getAdapter('billbee')!;
    expect(adapter.requiredEnvVars).toEqual(['BILLBEE_LOGIN_EMAIL', 'BILLBEE_API_PASSWORD']);
    expect(adapter.optionalEnvVars).toEqual(['BILLBEE_API_KEY']);
    expect(serverFallbackMappings(adapter)).toEqual([['BILLBEE_API_KEY', 'BILLBEE_PLATFORM_API_KEY']]);
  });

  it('fills the server key into an empty header, for this request only', () => {
    const stored = { 'X-Billbee-Api-Key': '', Accept: 'application/json' };
    const out = fill(stored, { BILLBEE_API_KEY: '', BILLBEE_LOGIN_EMAIL: 'shop@example.test' });
    expect(out.headers).toEqual({ 'X-Billbee-Api-Key': KEY, Accept: 'application/json' });
    expect(out.usedServerVars).toEqual(['BILLBEE_PLATFORM_API_KEY']);
    expect(out.secretValues).toEqual([KEY]);
    // The stored headers are never changed.
    expect(stored['X-Billbee-Api-Key']).toBe('');
  });

  it('fills an unresolved placeholder and a header the connector lost', () => {
    expect(fill({ 'X-Billbee-Api-Key': '{{BILLBEE_API_KEY}}' }, {}).headers).toEqual({ 'X-Billbee-Api-Key': KEY });
    expect(fill({ 'x-billbee-api-key': '' }, {}).headers).toEqual({ 'x-billbee-api-key': KEY });
    expect(fill({ Accept: 'application/json' }, {}).headers).toEqual({
      Accept: 'application/json',
      'X-Billbee-Api-Key': KEY,
    });
  });

  it("keeps the connector's own key", () => {
    const own = { 'X-Billbee-Api-Key': 'own-key', Accept: 'application/json' };
    const byVariable = fill(own, { BILLBEE_API_KEY: 'own-key' });
    expect(byVariable.headers).toBe(own);
    expect(byVariable.usedServerVars).toEqual([]);
    expect(byVariable.secretValues).toEqual([]);
    // A key stored in the header although the variable was cleared still wins.
    expect(fill(own, { BILLBEE_API_KEY: '' }).headers).toBe(own);
  });

  it('leaves the request unchanged without a server key', () => {
    const stored = { 'X-Billbee-Api-Key': '' };
    for (const env of [{}, { BILLBEE_PLATFORM_API_KEY: '' }, { BILLBEE_PLATFORM_API_KEY: '   ' }]) {
      const out = fill(stored, { BILLBEE_API_KEY: '' }, env);
      expect(out.headers).toBe(stored);
      expect(out.usedServerVars).toEqual([]);
    }
  });

  it('never sends the key to another host or for another connector', () => {
    const stored = { 'X-Billbee-Api-Key': '' };
    expect(fill(stored, {}, ENV, { baseUrl: 'https://attacker.example/api/v1' }).headers).toBe(stored);
    expect(fill(stored, {}, ENV, { baseUrl: 'http://api.billbee.io/api/v1' }).headers).toBe(stored);
    expect(fill(stored, {}, ENV, { connectorConfig: {} }).headers).toBe(stored);
    expect(fill(stored, {}, ENV, { connectorConfig: { adapterSlug: 'shopify' } }).headers).toBe(stored);
  });

  it('accepts only <SLUG>_PLATFORM_ server variables of the adapter itself', () => {
    expect(isAllowedServerVar('billbee', 'BILLBEE_PLATFORM_API_KEY')).toBe(true);
    expect(isAllowedServerVar('tiktok-shop', 'TIKTOK_SHOP_PLATFORM_APP_KEY')).toBe(true);
    expect(isAllowedServerVar('billbee', 'TIKTOK_SHOP_PLATFORM_APP_SECRET')).toBe(false);
    expect(isAllowedServerVar('billbee', 'JWT_SECRET')).toBe(false);
    expect(isAllowedServerVar('billbee', 'BILLBEE_PLATFORM_')).toBe(false);

    const rogue = {
      slug: 'rogue',
      optionalEnvVars: ['ROGUE_KEY'],
      connector: { baseUrl: 'https://rogue.example', headers: { 'X-Key': '{{ROGUE_KEY}}' } },
      serverFallbackEnvVars: { ROGUE_KEY: 'ENCRYPTION_KEY' },
    };
    const out = withServerFallbackHeaders(
      { headers: { 'X-Key': '' }, baseUrl: 'https://rogue.example', connectorConfig: { adapterSlug: 'rogue' }, envVars: {} },
      { ENCRYPTION_KEY: 'server-secret' },
      () => rogue,
    );
    expect(out.usedServerVars).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('server-secret');
  });

  it('a required variable is never filled from the server', () => {
    const adapter = {
      slug: 'demo',
      optionalEnvVars: [],
      connector: { baseUrl: 'https://demo.example', headers: { 'X-Key': '{{DEMO_KEY}}' } },
      serverFallbackEnvVars: { DEMO_KEY: 'DEMO_PLATFORM_KEY' },
    };
    expect(serverFallbackMappings(adapter)).toEqual([]);
  });

  it('names what is still missing, and what the server covers', () => {
    expect(serverFallbackMissingVars(BILLBEE, { BILLBEE_API_KEY: '' }, {})).toEqual(['BILLBEE_API_KEY']);
    expect(serverFallbackMissingVars(BILLBEE, { BILLBEE_API_KEY: '' }, ENV)).toEqual([]);
    expect(serverFallbackMissingVars(BILLBEE, { BILLBEE_API_KEY: 'own' }, {})).toEqual([]);
    expect(serverFallbackCoveredVars(BILLBEE, {}, ENV)).toEqual(['BILLBEE_API_KEY']);
    expect(serverFallbackCoveredVars(BILLBEE, {}, {})).toEqual([]);
    expect(serverProvidedVars(getAdapter('billbee'), ENV)).toEqual(new Map([['BILLBEE_API_KEY', 'BILLBEE_PLATFORM_API_KEY']]));
    expect(serverProvidedVars(getAdapter('billbee'), {}).size).toBe(0);
  });
});

describe('setup status and setup form with a server key', () => {
  const ORIGINAL = process.env.BILLBEE_PLATFORM_API_KEY;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.BILLBEE_PLATFORM_API_KEY;
    else process.env.BILLBEE_PLATFORM_API_KEY = ORIGINAL;
  });

  const connector = (envVars: Record<string, string>, header = '') => ({
    authType: 'BASIC_AUTH',
    authConfig: { username: '{{BILLBEE_LOGIN_EMAIL}}', password: '{{BILLBEE_API_PASSWORD}}' },
    baseUrl: BASE,
    headers: { 'X-Billbee-Api-Key': header },
    envVars,
    config: BILLBEE,
  });
  const login = { BILLBEE_LOGIN_EMAIL: 'shop@example.test', BILLBEE_API_PASSWORD: 'pw-123456' };

  it('login and API password are enough when the server has the key', () => {
    process.env.BILLBEE_PLATFORM_API_KEY = KEY;
    expect(computeSetupState(connector({ ...login, BILLBEE_API_KEY: '' }))).toEqual({ status: 'ready', missing: [] });
    // An install that never resolved the header is covered too.
    expect(
      computeSetupState(connector({ ...login }, '{{BILLBEE_API_KEY}}')),
    ).toEqual({ status: 'ready', missing: [] });
  });

  it('asks for the key on a server without one', () => {
    delete process.env.BILLBEE_PLATFORM_API_KEY;
    expect(computeSetupState(connector({ ...login, BILLBEE_API_KEY: '' }))).toEqual({
      status: 'needs_input',
      missing: ['BILLBEE_API_KEY'],
    });
    expect(computeSetupState(connector({ ...login, BILLBEE_API_KEY: 'own' }, 'own'))).toEqual({
      status: 'ready',
      missing: [],
    });
  });

  it('the setup form shows the key as optional when the server provides it, required otherwise', () => {
    const adapter = getAdapter('billbee')!;
    const provided = describeAdapterEnvVars(adapter, ENV).find((d) => d.name === 'BILLBEE_API_KEY')!;
    expect(provided).toMatchObject({ required: false, advanced: true, serverProvided: true });
    expect(JSON.stringify(describeAdapterEnvVars(adapter, ENV))).not.toContain(KEY);

    const notProvided = describeAdapterEnvVars(adapter, {}).find((d) => d.name === 'BILLBEE_API_KEY')!;
    expect(notProvided.required).toBe(true);
    expect(notProvided.serverProvided).toBeUndefined();
    expect(notProvided.advanced).toBeUndefined();
  });
});

describe('PlatformCredentialRefusalAlert', () => {
  function make() {
    let now = 1_000_000;
    const captured: Array<{ message: string; serverVar: string; connectors: number }> = [];
    const alert = new PlatformCredentialRefusalAlert(
      () => now,
      (message, serverVar, connectors) => captured.push({ message, serverVar, connectors }),
    );
    const errorSpy = jest.spyOn((alert as any).logger, 'error').mockImplementation(() => undefined);
    return { alert, captured, errorSpy, advance: (ms: number) => (now += ms) };
  }

  it('one connector refused again and again does not alert (a wrong password)', () => {
    const { alert, captured } = make();
    for (let i = 0; i < 20; i++) expect(alert.refused('BILLBEE_PLATFORM_API_KEY', 'c1', 'billbee')).toBe(false);
    expect(captured).toEqual([]);
  });

  it('alerts once when several connectors are refused, then at most once per hour', () => {
    const { alert, captured, errorSpy, advance } = make();
    expect(alert.refused('BILLBEE_PLATFORM_API_KEY', 'c1', 'billbee')).toBe(false);
    expect(alert.refused('BILLBEE_PLATFORM_API_KEY', 'c2', 'billbee')).toBe(true);
    for (const id of ['c3', 'c4', 'c1', 'c2']) expect(alert.refused('BILLBEE_PLATFORM_API_KEY', id, 'billbee')).toBe(false);
    expect(captured).toHaveLength(1);
    expect(captured[0].serverVar).toBe('BILLBEE_PLATFORM_API_KEY');
    expect(captured[0].message).not.toMatch(/c1|c2/);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    advance(PLATFORM_REFUSAL_ALERT_WINDOW_MS - 1);
    expect(alert.refused('BILLBEE_PLATFORM_API_KEY', 'c5', 'billbee')).toBe(false);
    advance(2);
    expect(alert.refused('BILLBEE_PLATFORM_API_KEY', 'c6', 'billbee')).toBe(true);
    expect(captured).toHaveLength(2);
  });

  it('forgets refusals older than the window', () => {
    const { alert, captured, advance } = make();
    alert.refused('BILLBEE_PLATFORM_API_KEY', 'c1');
    advance(PLATFORM_REFUSAL_ALERT_WINDOW_MS + 1);
    expect(alert.refused('BILLBEE_PLATFORM_API_KEY', 'c2')).toBe(false);
    expect(captured).toEqual([]);
  });

  it('a failing monitoring hook never throws', () => {
    const alert = new PlatformCredentialRefusalAlert(
      () => 0,
      () => {
        throw new Error('sentry down');
      },
    );
    jest.spyOn((alert as any).logger, 'error').mockImplementation(() => undefined);
    alert.refused('BILLBEE_PLATFORM_API_KEY', 'a');
    expect(() => alert.refused('BILLBEE_PLATFORM_API_KEY', 'b')).not.toThrow();
  });
});
