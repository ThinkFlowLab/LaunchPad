import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

test('the CLI trims the supplied name', () => {
  assert.equal(execFileSync(process.execPath, [cli, '  Ada  '], { encoding: 'utf8' }).trim(), 'Hello, Ada!');
});

test('the CLI uses world when the name is missing or blank', () => {
  for (const args of [[], ['  ']]) {
    assert.equal(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' }).trim(), 'Hello, world!');
  }
});
