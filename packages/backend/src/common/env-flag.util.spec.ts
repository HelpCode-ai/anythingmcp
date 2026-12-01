import { envFlag } from './env-flag.util';

describe('envFlag', () => {
  it('reads on and off spellings and keeps the default otherwise', () => {
    for (const v of ['on', 'TRUE', '1', 'yes', ' On ']) expect(envFlag(v, false)).toBe(true);
    for (const v of ['off', 'False', '0', 'no']) expect(envFlag(v, true)).toBe(false);
    for (const v of [undefined, null, '', 'maybe']) {
      expect(envFlag(v, true)).toBe(true);
      expect(envFlag(v, false)).toBe(false);
    }
  });
});
