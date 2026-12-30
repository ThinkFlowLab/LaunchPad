import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { verifyCoverage } from '../../framework/e2e-shards.mjs';

const run = { runId: '512', revision: 'abc', attempt: 2 };
const sample = () => [
  { ...run, current: 0, total: 0, ids: ['a', 'b', 'c'], status: 'passed' },
  { ...run, current: 1, total: 2, ids: ['a', 'c'], status: 'passed', passed: 2 },
  { ...run, current: 2, total: 2, ids: ['b'], status: 'passed', passed: 1 },
];

test('browser coverage verifies the whole plan and reports the original attempt of reused successes', () => {
  const reports = sample();
  reports[2].attempt = 1;
  reports.unshift({ ...reports[1], attempt: 1, status: 'failed' });
  assert.deepEqual(verifyCoverage(reports, run), [
    { current: 1, attempt: 2, passed: 2 },
    { current: 2, attempt: 1, passed: 1 },
  ]);
});

test('browser coverage rejects incomplete, duplicate, stale, failed and skipped results', () => {
  const [plan, first, second] = sample();
  for (const invalid of [
    [first, second], [plan, first], [plan, first, second, second],
    [plan, first, { ...second, ids: ['a'] }],
    [plan, first, { ...second, ids: ['extra'] }],
    [plan, first, { ...second, ids: [], passed: 0 }],
    [plan, { ...first, ids: ['a', 'a', 'c'], passed: 3 }, second],
    [{ ...plan, ids: ['a', 'b', 'c', 'd'] }, first, second],
    [{ ...plan, attempt: 1 }, first, second],
  ]) assert.throws(() => verifyCoverage(invalid, run));
  for (const change of [
    { revision: 'def' }, { runId: 'other' }, { attempt: 3 }, { total: 1 },
    { passed: 0 }, { status: 'failed' }, { status: 'interrupted' },
  ]) assert.throws(() => verifyCoverage([plan, first, { ...second, ...change }], run));
});

test('the e2e gate requires both Playwright shards when the run is split, and Nightly still produces one JUnit artifact', () => {
  const { jobs } = parse(readFileSync(new URL('../../../.github/workflows/checks.yml', import.meta.url), 'utf8'));
  const shards = jobs['e2e-shards'], gate = jobs.e2e;
  assert.equal(shards.strategy['fail-fast'], false);
  assert.deepEqual(shards.needs, ['plan', 'build']);
  assert.ok(shards.if.includes("needs.plan.outputs.run-e2e == 'true'"));
  assert.equal(shards.strategy.matrix.shard, '${{ fromJSON(needs.plan.outputs.e2e-shards) }}');
  const command = shards.steps.find(step => step.run?.endsWith('npm run test:e2e'));
  assert.equal(command.env.BOT_E2E_SHARD, '${{ matrix.shard }}/${{ strategy.job-total }}');
  assert.ok(shards.steps.some(step => step.run?.includes('--list') && step.if === 'strategy.job-total == 2 && matrix.shard == 1'));
  const upload = shards.steps.find(step => step.with?.name?.startsWith('e2e-coverage-'));
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.equal(upload.with['include-hidden-files'], true);
  assert.ok(shards.steps.some(step => step.with?.name === 'e2e-junit' && step.with.path === command.env.PLAYWRIGHT_JUNIT));
  assert.deepEqual(gate.needs, ['plan', 'static', 'e2e-shards']);
  assert.match(gate.if, /always\(\)/);
  assert.equal(gate.name, 'e2e');
  assert.ok(gate.steps.some(step => step.env?.SHARD_RESULT === '${{ needs.e2e-shards.result }}' && step.run.includes('= success')));
  assert.ok(gate.steps.some(step => step.run === 'node test/framework/e2e-shards.mjs .tmp/e2e-shards'
    && step.if === "needs.plan.outputs.run-e2e == 'true' && needs.plan.outputs.e2e-total == '2'"));
});
