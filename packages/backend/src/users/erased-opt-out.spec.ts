import { createHmac } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import { hashApiKey } from '../common/crypto/api-key-hash.util';
import type { PrismaService } from '../common/prisma.service';
import { ERASED_OPT_OUT_PREFIX, erasedOptOutKey, optOutToKeep, rememberedOptOut } from './erased-opt-out';

const SECRET = 's'.repeat(32);
const ADDRESS = 'ann@example.com';

describe('erasedOptOutKey', () => {
  it('is the same for every spelling of an address and does not contain it', () => {
    const key = erasedOptOutKey(ADDRESS, SECRET);
    expect(key).toMatch(new RegExp(`^${ERASED_OPT_OUT_PREFIX}[0-9a-f]{64}$`));
    expect(erasedOptOutKey(' Ann@Example.COM ', SECRET)).toBe(key);
    expect(erasedOptOutKey('bob@example.com', SECRET)).not.toBe(key);
  });

  it('uses a key of its own, not the server secret and not the one of another purpose', () => {
    const hash = erasedOptOutKey(ADDRESS, SECRET).slice(ERASED_OPT_OUT_PREFIX.length);
    expect(hash).not.toBe(createHmac('sha256', SECRET).update(ADDRESS).digest('hex'));
    const before = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = SECRET;
    expect(hash).not.toBe(hashApiKey(ADDRESS));
    process.env.ENCRYPTION_KEY = before;
    expect(erasedOptOutKey(ADDRESS, 't'.repeat(32))).not.toBe(ERASED_OPT_OUT_PREFIX + hash);
  });
});

it('a self-hosted server keeps and looks up nothing', async () => {
  const mode = process.env.DEPLOYMENT_MODE;
  delete process.env.DEPLOYMENT_MODE;
  const untouched = {} as PrismaService; // any query would throw
  expect(await rememberedOptOut(untouched, ADDRESS)).toEqual({});
  expect(await optOutToKeep(untouched, { id: 'u', email: ADDRESS })).toEqual([]);
  if (mode !== undefined) process.env.DEPLOYMENT_MODE = mode;
});

// An account created without the lookup would start with the emails on.
it('every place that creates an account on Cloud looks the address up', () => {
  const src = join(__dirname, '..');
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return e.name === 'generated' ? [] : files(path);
      return e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') ? [path] : [];
    });
  const without = files(src)
    .filter((path) => {
      const text = readFileSync(path, 'utf8');
      const creates = text.match(/\buser\s*\.\s*(create|createMany|upsert)\s*\(/g)?.length ?? 0;
      return creates > (text.match(/await rememberedOptOut\(/g)?.length ?? 0);
    })
    .map((path) => relative(src, path))
    .sort();
  // SSO and SCIM exist on self-hosted servers only.
  expect(without).toEqual([
    join('identity-providers', 'scim', 'scim-users.service.ts'),
    join('identity-providers', 'sso.service.ts'),
  ]);
});
