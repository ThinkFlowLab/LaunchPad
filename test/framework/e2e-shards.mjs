import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function identity() {
  return { revision: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, attempt: Number(process.env.GITHUB_RUN_ATTEMPT) };
}

// Invoked once for unfiltered --list on runner 1, and for the real run on
// both runners. Playwright IDs distinguish nested suites and parametrized cases.
// No stdout, authentication state, screenshots or absolute paths in this report.
export default class CoverageReporter {
  onBegin(config, suite) {
    this.shard = config.shard;
    this.workers = config.workers;
    this.tests = suite.allTests();
  }

  onEnd(result) {
    const current = this.shard?.current ?? 0;
    const report = {
      ...identity(), current, total: this.shard?.total ?? 0, status: result.status,
      ids: this.tests.map(test => test.id),
      passed: current ? this.tests.filter(test => test.results.length === 1 && test.results[0].status === 'passed').length : 0,
    };
    // Distinguish runner differences from an uneven split. Discovery is not a timing sample.
    if (current) {
      report.cpu = cpus()[0]?.model || 'unknown';
      report.workers = this.workers;
      report.seconds = result.duration / 1000;
    }
    mkdirSync('.tmp/e2e-coverage', { recursive: true });
    writeFileSync(current ? '.tmp/e2e-coverage/shard.json' : '.tmp/e2e-coverage/plan.json', JSON.stringify(report));
  }
}

export function verifyCoverage(inputs, expected) {
  const latest = new Map(), seen = new Set();
  for (const report of inputs) {
    const { revision, runId, attempt, current, total } = report;
    assert.ok(revision && revision === expected.revision && runId && runId === expected.runId, 'different workflow or revision');
    assert.ok(Number.isSafeInteger(attempt) && attempt >= 1 && attempt <= expected.attempt, 'invalid attempt');
    assert.ok((current === 0 && total === 0) || ([1, 2].includes(current) && total === 2), 'invalid shard');
    const key = `${current}/${attempt}`;
    assert.ok(!seen.has(key), 'duplicate report');
    seen.add(key);
    if (!latest.has(current) || latest.get(current).attempt < attempt) latest.set(current, report);
  }
  assert.equal(latest.size, 3, 'need the full test list and both shards');
  const [plan, first, second] = [0, 1, 2].map(index => latest.get(index));
  assert.equal(plan.attempt, first.attempt, 'runner 1 must list and execute in the same attempt');
  for (const report of [plan, first, second]) {
    assert.equal(report.status, 'passed');
    assert.ok(Array.isArray(report.ids) && report.ids.length && report.ids.every(id => typeof id === 'string' && id), 'empty or invalid test list');
    assert.equal(new Set(report.ids).size, report.ids.length, 'duplicate test ID');
    if (report.current) assert.equal(report.passed, report.ids.length, 'not all tests passed exactly once');
  }
  const actual = first.ids.concat(second.ids);
  assert.equal(new Set(actual).size, actual.length, 'shards overlap');
  assert.deepEqual(new Set(actual), new Set(plan.ids), 'shards do not cover the full test list');
  return [first, second].map(({ current, attempt, passed }) => ({ current, attempt, passed }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2];
  const inputs = readdirSync(root, { recursive: true }).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(root, name), 'utf8')));
  console.log('Verified Playwright coverage:', verifyCoverage(inputs, identity()));
}
