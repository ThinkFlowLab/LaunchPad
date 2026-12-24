import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleResponseText } from '../../../../dist/roles/model-response-text.js';

test('chat snapshots use the first choice and join nested content with newlines', () => {
  const message = { content: [
    'first', { type: 'thinking', thinking: 'private' }, { content: [{ text: 'second' }, null] },
    { type: 'reasoning', content: 'private' }, { type: 'redacted_thinking', content: 'private' },
  ] };
  const data = { choices: [{ message, text: 'fallback' }, { text: 'other choice' }], output_text: 'other output' };
  assert.equal(visibleResponseText({ schema_version: 1, data }), 'first\nsecond');
  assert.equal(visibleResponseText({ choices: [{ text: 'legacy' }] }), 'legacy');
});

test('response output preserves message and output text order, falling back to output_text', () => {
  const output = [
    { type: 'reasoning', text: 'private' },
    { type: 'message', content: [{ text: 'first' }, { text: 'second' }] },
    { type: 'output_text', text: '!' },
  ];
  assert.equal(visibleResponseText({ output, output_text: 'fallback' }), 'first\nsecond!');
  assert.equal(visibleResponseText({ output: [], output_text: 'fallback' }), 'fallback');
  assert.equal(visibleResponseText({ output_text: 'plain' }), 'plain');
});

test('content blocks contribute only text and extraction leaves whitespace and length intact', () => {
  const long = '  ' + 'x'.repeat(1001) + '  ';
  assert.equal(visibleResponseText({ content: long }), long);
  assert.equal(visibleResponseText({ content: [
    { type: 'text', text: 'one' }, { type: 'thinking', thinking: 'private' },
    { type: 'tool_use', input: { text: 'ignored' } }, { type: 'text', text: 'two' },
  ] }), 'onetwo');
});

test('only version 1 wraps the response and absent or unsupported payloads produce no text', () => {
  for (const value of [null, 0, 'raw', {}, { schema_version: 1, data: null }, { schema_version: 2, data: { content: 'inner' } }]) {
    assert.equal(visibleResponseText(value), '');
  }
});
