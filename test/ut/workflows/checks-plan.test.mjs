// The plan job of checks.yml decides where the suites run and in how many parts. These tests run its script the way
// Actions does and check what the jobs that depend on it make of the outputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const { jobs } = parse(readFileSync('.github/workflows/checks.yml', 'utf8'));
const step = jobs.plan.steps.find(item => item.id === 'plan');

function plan(t, env) {
  const root = mkdtempSync(join(tmpdir(), 'checks-plan-')), output = join(root, 'output');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync('bash', ['-e', '-c', step.run], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env } });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

const amd64 = { runner: 'ubuntu-latest', shell: 'bash -e {0}', 'unit-jobs': '4', 'e2e-workers': '4' };
const split = { ...amd64, 'unit-shards': '[1,2,3,4]', 'unit-total': '4', 'e2e-shards': '[1,2]', 'e2e-total': '2' };

test('pull requests of this repository and the merge queue run each suite whole on one arm64 pod', t => {
  const outputs = plan(t, { GATE: 'true', FORK: 'false', ARM64: '' });
  assert.equal(outputs.runner, 'ubuntu-2604-arm64');
  assert.match(outputs.shell, /^runuser -u ci -- env HOME=\/home\/ci bash -e \{0\}$/, 'the suites do not run as root');
  assert.equal(outputs['unit-shards'], '[1]');
  assert.equal(outputs['e2e-shards'], '[1]');
  // The scale set runs at most five pods at a time: a pull request and the merge queue must fit next to each other.
  assert.ok(2 * (Number(outputs['unit-total']) + Number(outputs['e2e-total'])) <= 5, JSON.stringify(outputs));
  assert.deepEqual(Object.keys(outputs).sort(), Object.keys(jobs.plan.outputs).sort());
});

test('forks and a disabled scale set fall back to GitHub machines, and Nightly always uses them', t => {
  assert.deepEqual(plan(t, { GATE: 'true', FORK: 'true', ARM64: '' }), split);
  assert.deepEqual(plan(t, { GATE: 'true', FORK: 'false', ARM64: 'off' }), split);
  // The public board reads one full JUnit report from Nightly.
  assert.deepEqual(plan(t, { GATE: 'false', FORK: 'false', ARM64: '' }),
    { ...amd64, 'unit-shards': '[1,2]', 'unit-total': '2', 'e2e-shards': '[1]', 'e2e-total': '1' });
  assert.equal(step.env.FORK, "${{ github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository }}");
  assert.equal(step.env.ARM64, '${{ vars.CI_ARM64 }}');
});

test('only the test jobs leave GitHub machines, and prepare the bare runner before npm ci', () => {
  for (const [id, job] of Object.entries(jobs)) {
    if (!['unit-shards', 'e2e-shards'].includes(id)) { assert.equal(job['runs-on'], 'ubuntu-latest', id); continue; }
    assert.equal(job['runs-on'], '${{ needs.plan.outputs.runner }}', id);
    assert.equal(job.defaults.run.shell, '${{ needs.plan.outputs.shell }}', id);
    const prepare = job.steps.findIndex(item => item.uses === './.github/actions/bare-runner');
    assert.equal(job.steps[prepare].if, "runner.environment == 'self-hosted'", id);
    assert.ok(prepare < job.steps.findIndex(item => item.run === 'npm ci'), id);
    // The unprivileged user cannot write the runner's own files.
    for (const item of job.steps) if (/GITHUB_(?:OUTPUT|ENV|PATH)/.test(item.run ?? '')) assert.equal(item.shell, 'bash', `${id}: ${item.id}`);
  }
});
