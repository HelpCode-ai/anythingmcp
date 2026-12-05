import { saveOwnUserVariables, withoutTypedValues } from './user-variable-save.util';
import { sharedFallbackEnabled, sharedFallbackValues, variablesKeptEmpty } from './user-credential.util';

const connector = {
  id: 'c1',
  name: 'weclapp',
  organizationId: 'org1',
  credentialScope: 'USER',
  config: { userVariables: ['WECLAPP_API_TOKEN'] },
};

function deps(opts: { test?: { ok: boolean; message: string; kind?: string }; enterprise?: boolean } = {}) {
  return {
    connectorsService: { testConnection: jest.fn(async () => opts.test ?? { ok: true, message: 'ok' }) },
    userCredentials: {
      storeVariables: jest.fn(async () => undefined),
      status: jest.fn(async () => ({ connected: true })),
    },
    edition: { hasEnterprise: jest.fn(async () => opts.enterprise ?? true) },
  };
}

const AUDIT = { via: 'connect_page' as const };
const saved = process.env.USER_VARIABLE_CREDENTIALS;
beforeEach(() => {
  process.env.USER_VARIABLE_CREDENTIALS = 'true';
});
afterAll(() => {
  if (saved === undefined) delete process.env.USER_VARIABLE_CREDENTIALS;
  else process.env.USER_VARIABLE_CREDENTIALS = saved;
});

describe('saveOwnUserVariables', () => {
  it("tries the values with the caller's own test, then stores them for the caller only", async () => {
    const d = deps();
    const out = await saveOwnUserVariables(d as any, connector, 'u1', { WECLAPP_API_TOKEN: ' tok-123456 ' }, AUDIT);
    expect(out).toEqual({ ok: true, status: { connected: true } });
    expect(d.connectorsService.testConnection).toHaveBeenCalledWith('c1', {
      userId: 'u1',
      userVariables: { WECLAPP_API_TOKEN: 'tok-123456' },
    });
    expect(d.userCredentials.storeVariables).toHaveBeenCalledWith(connector, 'u1', { WECLAPP_API_TOKEN: 'tok-123456' }, AUDIT);
  });

  it('stores nothing when the test fails, and never echoes the typed value', async () => {
    const d = deps({ test: { ok: false, kind: 'auth_failed', message: 'Refused token tok-123456 (401)' } });
    const out = await saveOwnUserVariables(d as any, connector, 'u1', { WECLAPP_API_TOKEN: 'tok-123456' }, AUDIT);
    expect(out).toMatchObject({ ok: false, code: 'connection_test_failed', kind: 'auth_failed' });
    expect(JSON.stringify(out)).not.toContain('tok-123456');
    expect(d.userCredentials.storeVariables).not.toHaveBeenCalled();
  });

  it('refuses names the connector does not ask for, and values with a line break, before any request', async () => {
    const d = deps();
    await expect(
      saveOwnUserVariables(d as any, connector, 'u1', { WECLAPP_API_TOKEN: 'a', OTHER: 'b' }, AUDIT),
    ).resolves.toMatchObject({ ok: false, code: 'invalid' });
    await expect(
      saveOwnUserVariables(d as any, connector, 'u1', { WECLAPP_API_TOKEN: 'a\r\nX-Evil: 1' }, AUDIT),
    ).resolves.toMatchObject({ ok: false, code: 'invalid' });
    expect(d.connectorsService.testConnection).not.toHaveBeenCalled();
  });

  it('refuses without Enterprise, with the server switch off, and on a shared connector', async () => {
    await expect(
      saveOwnUserVariables(deps({ enterprise: false }) as any, connector, 'u1', { WECLAPP_API_TOKEN: 'x' }, AUDIT),
    ).resolves.toMatchObject({ ok: false, code: 'not_licensed' });
    process.env.USER_VARIABLE_CREDENTIALS = 'false';
    await expect(
      saveOwnUserVariables(deps() as any, connector, 'u1', { WECLAPP_API_TOKEN: 'x' }, AUDIT),
    ).resolves.toMatchObject({ ok: false, code: 'disabled' });
    process.env.USER_VARIABLE_CREDENTIALS = 'true';
    await expect(
      saveOwnUserVariables(deps() as any, { ...connector, credentialScope: 'SHARED' }, 'u1', { WECLAPP_API_TOKEN: 'x' }, AUDIT),
    ).resolves.toMatchObject({ ok: false, code: 'not_per_user' });
  });
});

describe('withoutTypedValues', () => {
  it('hides each value, also URL-encoded', () => {
    expect(withoutTypedValues('bad p@ss!word and p%40ss!word', { PW: 'p@ss!word' })).toBe(
      'bad [hidden] and [hidden]',
    );
  });
});

describe('shared fallback helpers', () => {
  it('is on only when set to true explicitly', () => {
    expect(sharedFallbackEnabled({ userVariablesSharedFallback: true })).toBe(true);
    expect(sharedFallbackEnabled({ userVariablesSharedFallback: 'true' })).toBe(false);
    expect(sharedFallbackEnabled(null)).toBe(false);
  });

  it("returns the connector's values only when every per-user variable has one", () => {
    const config = { userVariablesSharedFallback: true };
    expect(sharedFallbackValues(config, { A: 'a', B: 'b', C: 'c' }, ['A', 'B'])).toEqual({ A: 'a', B: 'b' });
    expect(sharedFallbackValues(config, { A: 'a', B: '' }, ['A', 'B'])).toBeUndefined();
    expect(sharedFallbackValues({}, { A: 'a' }, ['A'])).toBeUndefined();
  });

  it('keeps per-user variables empty on the connector unless the fallback is on', () => {
    expect(variablesKeptEmpty({}, ['A'])).toEqual(['A']);
    expect(variablesKeptEmpty({ userVariablesSharedFallback: true }, ['A'])).toEqual([]);
  });
});
