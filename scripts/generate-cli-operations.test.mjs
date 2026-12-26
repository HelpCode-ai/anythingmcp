import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const generator = fileURLToPath(new URL('./generate-cli-operations.mjs', import.meta.url));

// Thai collation skips punctuation, and Czech puts "ch" after "h".
for (const locale of ['en_US.UTF-8', 'th_TH.UTF-8', 'cs_CZ.UTF-8']) {
  test(`the checked-in catalogue is up to date under ${locale}`, () => {
    const result = spawnSync(process.execPath, [generator, '--check'], {
      env: { ...process.env, LANG: locale, LC_ALL: locale },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  });
}
