import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evalJsonObject,
  evalTags,
  evalTaskKey,
  parseEvalSplit,
  parseEvalSource,
  toEvalTaskDetail,
  toEvalTaskSummary,
} from '../../../../dist/eval/storage.js';

test('evalTaskKey is stable, trims, and separates prompts', () => {
  assert.equal(evalTaskKey('fix the build'), evalTaskKey('fix the build'));
  assert.equal(evalTaskKey('  fix the build  '), evalTaskKey('fix the build'));
  assert.equal(evalTaskKey('line one\r\nline two'), evalTaskKey('line one\nline two'));
  assert.notEqual(evalTaskKey('fix the build'), evalTaskKey('fix the test'));
});

test('parseEvalSplit only accepts declared splits', () => {
  assert.equal(parseEvalSplit('train'), 'train');
  assert.equal(parseEvalSplit('validation'), 'validation');
  assert.equal(parseEvalSplit('test'), 'test');
  assert.throws(() => parseEvalSplit('holdout'), /eval_invalid_split/);
  assert.throws(() => parseEvalSplit(undefined), /eval_invalid_split/);
});

test('parseEvalSource only accepts declared sources', () => {
  assert.equal(parseEvalSource('task_history'), 'task_history');
  assert.equal(parseEvalSource('outcome'), 'outcome');
  assert.equal(parseEvalSource('outcome_escape'), 'outcome_escape');
  assert.throws(() => parseEvalSource('imported'), /eval_invalid_source/);
});

test('evalTags trims, dedupes and rejects malformed lists', () => {
  assert.deepEqual(evalTags([' ci ', 'ci', 'actions']), ['ci', 'actions']);
  assert.deepEqual(evalTags(undefined), []);
  assert.throws(() => evalTags('ci'), /eval_invalid_tags/);
  assert.throws(() => evalTags(['']), /eval_invalid_tags/);
  assert.throws(() => evalTags(new Array(21).fill('x')), /eval_invalid_tags/);
});

test('evalJsonObject keeps plain objects and rejects arrays or oversized payloads', () => {
  assert.deepEqual(evalJsonObject({ a: 1 }, 'context', 1024), { a: 1 });
  assert.deepEqual(evalJsonObject(undefined, 'context', 1024), {});
  assert.throws(() => evalJsonObject([1, 2], 'context', 1024), /eval_invalid_context/);
  assert.throws(() => evalJsonObject({ a: 'x'.repeat(2048) }, 'context', 1024), /eval_invalid_context/);
});

const row = {
  id: 'task-1', set_id: 'set-1', repository_id: 'repo-1', split: 'test', title: 'Fix build',
  prompt: 'Fix the build', context: '{"kind":"issue"}', expected: '{"secret":true}',
  source: 'manual', source_ref: null, tags: '["ci"]', status: 'active',
  created_at: '2026-12-02T00:00:00.000Z', created_by: 'admin',
};

test('list views never leak the private expected payload', () => {
  const summary = toEvalTaskSummary(row);
  assert.equal('expected' in summary, false);
  assert.deepEqual(summary.context, { kind: 'issue' });
  assert.deepEqual(summary.tags, ['ci']);
  assert.deepEqual(toEvalTaskDetail(row).expected, { secret: true });
});

test('malformed JSON columns degrade to empty values instead of throwing', () => {
  const summary = toEvalTaskSummary({ ...row, context: 'not-json', tags: 'not-json' });
  assert.deepEqual(summary.context, {});
  assert.deepEqual(summary.tags, []);
});
