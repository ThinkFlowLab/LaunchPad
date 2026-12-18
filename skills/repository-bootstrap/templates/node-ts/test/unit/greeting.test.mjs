import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatGreeting } from '../../dist/greeting.js';

test('greeting trims surrounding whitespace', () => {
  assert.equal(formatGreeting('  Ada  '), 'Hello, Ada!');
});

test('greeting falls back to world for missing or blank input', () => {
  assert.equal(formatGreeting(), 'Hello, world!');
  assert.equal(formatGreeting('  '), 'Hello, world!');
});
