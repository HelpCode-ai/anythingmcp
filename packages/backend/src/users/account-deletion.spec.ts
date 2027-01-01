import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'generated' ? [] : sources(path);
    return e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') ? [path] : [];
  });
}

// A new path that deletes the row on its own would leave the person's name and
// address in the records nothing cascades to.
it('account-deletion.ts is the only place that deletes an account', () => {
  const places = sources(SRC)
    .filter((path) => /\buser\s*\.\s*delete(Many)?\s*\(/.test(readFileSync(path, 'utf8')))
    .map((path) => relative(SRC, path));
  expect(places).toEqual([join('users', 'account-deletion.ts')]);
});
