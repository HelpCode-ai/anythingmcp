import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findBindingCollisions, importBinding, toCamelCase } from './regenerate-catalog.mjs';

test('toCamelCase joins dashes and underscores', () => {
  assert.equal(toCamelCase('shopware-6'), 'shopware6');
  assert.equal(toCamelCase('google_ads-api'), 'googleAdsApi');
});

test('findBindingCollisions reports slugs that map to the same import name', () => {
  const collisions = findBindingCollisions([
    { region: 'de', slug: 'shopware-6', file: 'shopware-6.json' },
    { region: 'intl', slug: 'shopware6', file: 'shopware6.json' },
    { region: 'intl', slug: 'todoist', file: 'todoist.json' },
  ]);
  assert.deepEqual(collisions, [
    { binding: 'shopware6', files: ['de/shopware-6.json', 'intl/shopware6.json'] },
  ]);
});

test('findBindingCollisions reports the same slug in two regions', () => {
  const collisions = findBindingCollisions([
    { region: 'de', slug: 'lexoffice', file: 'lexoffice.json' },
    { region: 'intl', slug: 'lexoffice', file: 'lexoffice.json' },
  ]);
  assert.equal(collisions.length, 1);
  assert.deepEqual(collisions[0].files, ['de/lexoffice.json', 'intl/lexoffice.json']);
});

test('findBindingCollisions is empty for distinct slugs', () => {
  assert.deepEqual(
    findBindingCollisions([
      { region: 'intl', slug: 'a-b', file: 'a-b.json' },
      { region: 'intl', slug: 'ab-c', file: 'ab-c.json' },
    ]),
    [],
  );
});

test('importBinding gives reserved-word slugs a valid import name', () => {
  for (const slug of ['switch', 'class', 'default', 'super']) {
    const binding = importBinding(slug);
    assert.equal(binding, `${slug}Adapter`);
    assert.doesNotThrow(() => new Function(`"use strict"; let ${binding};`));
  }
  assert.equal(importBinding('switch-api'), 'switchApi');
});

test('findBindingCollisions reports a reserved-word slug that meets its suffixed twin', () => {
  const collisions = findBindingCollisions([
    { region: 'intl', slug: 'switch', file: 'switch.json' },
    { region: 'intl', slug: 'switch-adapter', file: 'switch-adapter.json' },
  ]);
  assert.deepEqual(collisions, [
    { binding: 'switchAdapter', files: ['intl/switch.json', 'intl/switch-adapter.json'] },
  ]);
});
