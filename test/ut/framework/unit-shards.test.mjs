import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve, join } from 'node:path';
import { parse } from 'yaml';
import { defaultTestFiles, discoverSets, planShards, loadWeights } from '../../framework/test-plan.mjs';
import { unitGatePlan, mergeReports, candidateWeights, summarizeReports, writeResults, readReports } from '../../framework/unit-shards.mjs';

function fixture(t) {
  mkdirSync('.tmp', { recursive: true });
  const dir = mkdtempSync(resolve('.tmp/shard-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['a', 'b', 'c', 'd', 'e'].map(name => {
    const file = join(dir, `${name}.test.mjs`);
    writeFileSync(file, `${['a', 'b'].includes(name) ? '// test-set: shared one resource must remain serial\n' : ''}import { test } from 'node:test'; test('fixture', () => {});\n`);
    return file;
  });
  const weights = { shared: 8, c: 7, d: 4, e: 3 }, sets = discoverSets(files);
  return { dir, files, weights, sets, plan: planShards(sets, 2, weights) };
}

function reports(plan, attempt = 1) {
  return plan.shards.map(shard => ({ version: 1, planHash: plan.hash, corpusHash: plan.corpusHash,
    revision: 'source', runId: 'run', attempt, shard: { index: shard.index, total: plan.shards.length }, jobs: 4,
    seconds: shard.index === 1 ? 10 : 12, startedAt: shard.index * 1000, endedAt: shard.index * 1000 + (shard.index === 1 ? 10 : 12) * 1000,
    machine: { cpu: 'fixture', parallelism: 4, node: 'v22', image: 'test' },
    sets: shard.sets.map(set => ({ name: set.name, files: set.files, ok: true, seconds: set.weight,
      counts: { tests: set.files.length, pass: set.files.length, fail: 0, cancelled: 0, skipped: 0, todo: 0 } })) }));
}

test('weighted planning is deterministic, disjoint and keeps named test sets intact', t => {
  const f = fixture(t), reverse = planShards(discoverSets([...f.files].reverse()), 2, f.weights);
  assert.equal(reverse.hash, f.plan.hash);
  assert.deepEqual(f.plan.shards.map(shard => shard.weight), [11, 11]);
  const selected = f.plan.shards.flatMap(shard => shard.sets.flatMap(set => set.files));
  assert.deepEqual([...selected].sort(), [...f.files].sort());
  assert.equal(new Set(selected).size, selected.length);
  assert.equal(f.plan.shards.flatMap(shard => shard.sets).find(set => set.name === 'shared').files.length, 2);
  assert.throws(() => discoverSets([f.files[0], f.files[0]]), /duplicate/);
  assert.throws(() => discoverSets(['test/service.live.test.mjs']), /real external/);
  assert.throws(() => planShards(f.sets, 0, f.weights), /shard count/);
  assert.throws(() => planShards(f.sets, 5, f.weights), /shard count/);
});

test('new tests get finite estimates and a source edit invalidates old reports', t => {
  const f = fixture(t), file = join(f.dir, 'constructor.test.mjs');
  writeFileSync(file, 'export {};\n');
  const plan = planShards(discoverSets([...f.files, file]), 2, f.weights);
  assert.ok(Number.isFinite(plan.shards.flatMap(shard => shard.sets).find(set => set.name === 'constructor').weight));
  writeFileSync(f.files[0], readFileSync(f.files[0], 'utf8') + '// changed\n');
  const changed = planShards(discoverSets(f.files), 2, f.weights);
  assert.notEqual(changed.corpusHash, f.plan.corpusHash);
  assert.throws(() => mergeReports(changed, reports(f.plan)), /different corpus/);
  const weights = join(f.dir, 'weights.json'); writeFileSync(weights, '{"c":0}');
  assert.throws(() => loadWeights(weights), /positive finite/);
});

test('fan-in sums exact coverage and reports the slower shard and idle tail', t => {
  const { plan } = fixture(t), result = mergeReports(plan, reports(plan), { revision: 'source', runId: 'run', attempt: 1 });
  assert.equal(result.counts.tests, 5); assert.equal(result.counts.pass, 5);
  assert.deepEqual(result.shards.map(shard => shard.sets), [2, 2]);
  assert.equal(result.balance.maximumSeconds, 12);
  assert.equal(result.balance.ratio, 1.2);
  assert.ok(Math.abs(result.balance.idleFraction - 1 / 12) < 1e-12);
});

test('fan-in rejects missing, duplicated, failed, partial and foreign reports', t => {
  const { plan } = fixture(t), good = reports(plan);
  assert.throws(() => mergeReports(plan, good.slice(0, 1)), /missing shard/);
  assert.throws(() => mergeReports(plan, [...good, good[0]]), /duplicate shard/);
  for (const [edit, message] of [
    [r => { r[0].sets.pop(); }, /missing or extra/],
    [r => { r[0].sets[1] = structuredClone(r[0].sets[0]); }, /duplicate test set/],
    [r => { r[0].sets[0].files.push('test/unrun.test.mjs'); }, /membership/],
    [r => { r[0].sets[0].ok = false; }, /failed test set/],
    [r => { delete r[0].sets[0].counts.fail; }, /missing TAP fail/],
    [r => { r[0].sets[0].counts.tests++; }, /inconsistent TAP/],
    [r => { r[0].jobs = 8; }, /worker count/],
    [r => { r[0].revision = 'another'; }, /different runs or revisions/],
    [r => { r[0].planHash = 'another'; }, /different corpus or weights/],
  ]) {
    const changed = structuredClone(good); edit(changed);
    assert.throws(() => mergeReports(plan, changed), message);
  }
  assert.throws(() => mergeReports(plan, good, { revision: 'other' }), /wrong revision/);
  assert.throws(() => mergeReports(plan, good, { runId: 'other' }), /wrong workflow/);
});

test('a failed-only rerun carries a successful old shard but uses the latest attempt of each shard', t => {
  const { plan } = fixture(t), first = reports(plan), second = reports(plan, 2);
  first[1].sets[0].ok = false;
  const result = mergeReports(plan, [...first, second[1]], { attempt: 2 });
  assert.deepEqual(result.shards.map(shard => shard.attempt), [1, 2]);
  second[1].sets[0].ok = false;
  assert.throws(() => mergeReports(plan, [...first, second[1]]), /failed test set/);
  assert.throws(() => mergeReports(plan, reports(plan, 3), { attempt: 2 }), /invalid attempt/);
});

test('failed sets still write accurate Nightly metrics before the gate rejects them', t => {
  const f = fixture(t), rows = reports(f.plan);
  writeResults(f.plan, rows, {}, f.dir);
  assert.ok(existsSync(join(f.dir, 'unit-balance.json')));
  rows[0].sets[0].ok = false;
  rows[0].sets[0].counts.pass--; rows[0].sets[0].counts.fail++;
  assert.throws(() => writeResults(f.plan, rows, {}, f.dir), /failed test set/);
  assert.equal(existsSync(join(f.dir, 'unit-balance.json')), false, 'a previous successful balance report must not survive a failed gate');
  const summary = JSON.parse(readFileSync(join(f.dir, 'unit-summary.json'), 'utf8'));
  const values = Object.fromEntries(summary.metrics.map(metric => [metric.name, metric.value]));
  assert.equal(summary.complete, true);
  assert.equal(values.tests, 5); assert.equal(values.pass, 4); assert.equal(values.fail, 1); assert.equal(values['failed sets'], 1);
  assert.equal(values.duration, 13, 'whole pool spans from 1000 to 14000, not just the 12s slowest shard');
  assert.equal(values['pool duration max'], 12);
});

test('partial and invalid reports expose gaps without inventing unseen test counts', t => {
  const f = fixture(t), rows = reports(f.plan);
  assert.throws(() => writeResults(f.plan, rows.slice(0, 1), {}, f.dir), /missing shard/);
  const summary = JSON.parse(readFileSync(join(f.dir, 'unit-summary.json'), 'utf8'));
  const values = Object.fromEntries(summary.metrics.map(metric => [metric.name, metric.value]));
  assert.equal(summary.complete, false); assert.equal(values.tests, 3); assert.equal(values['missing sets'], 2); assert.equal(values['failed sets'], 2);
  assert.ok(!Object.hasOwn(values, 'duration'));
  const foreign = structuredClone(rows); foreign[0].planHash = 'foreign';
  assert.ok(summarizeReports(f.plan, foreign).errors.length > 0);
  assert.throws(() => mergeReports(f.plan, foreign), /different corpus/);
  const empty = summarizeReports(f.plan, []);
  assert.equal(empty.metrics.find(metric => metric.name === 'missing sets').value, 4);
  const carried = reports(f.plan); carried[1].attempt = 2;
  assert.ok(!summarizeReports(f.plan, carried).metrics.some(metric => metric.name === 'duration'));
});

test('a truncated artifact still preserves metrics from the readable shard and fails the gate', t => {
  const f = fixture(t), rows = reports(f.plan), directory = join(f.dir, 'artifacts');
  mkdirSync(directory); writeFileSync(join(directory, 'unit-shard-1.json'), JSON.stringify(rows[0]));
  writeFileSync(join(directory, 'unit-shard-2.json'), '{');
  const input = readReports(directory);
  assert.throws(() => writeResults(f.plan, input, {}, f.dir), /unsupported shard report/);
  const summary = JSON.parse(readFileSync(join(f.dir, 'unit-summary.json'), 'utf8'));
  assert.equal(summary.metrics.find(metric => metric.name === 'tests').value, 3);
  assert.equal(summary.metrics.find(metric => metric.name === 'missing sets').value, 2);
  assert.match(summary.errors.join(' '), /unit-shard-2.json/);
  assert.deepEqual(readReports(join(directory, 'missing')), []);
});

test('weight candidates need three complete runs and normalize whole-runner slowdowns', t => {
  let id = 0;
  const f = fixture(t), sample = speed => {
    const rows = reports(f.plan);
    id++;
    for (const row of rows) { row.runId = `run-${id}`; for (const set of row.sets) set.seconds *= speed; }
    return mergeReports(f.plan, rows);
  };
  assert.throws(() => candidateWeights(f.plan, [sample(1), sample(1)], f.weights), /at least three/);
  const updated = candidateWeights(f.plan, [sample(1), sample(2), sample(0.5)], f.weights);
  assert.deepEqual(updated, { c: 7, d: 4, e: 3, shared: 8 });
  const repeated = sample(1);
  assert.throws(() => candidateWeights(f.plan, [repeated, repeated, repeated], f.weights), /distinct workflow/);
  const broken = sample(1); broken.reports[0].sets.pop();
  assert.throws(() => candidateWeights(f.plan, [sample(1), sample(1), broken], f.weights), /missing or extra/);
});

async function run(args, env, cwd) {
  const child = spawn(process.execPath, [resolve('test/framework/test-sets.mjs'), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = []; child.stdout.on('data', data => chunks.push(data)); child.stderr.on('data', data => chunks.push(data));
  const code = await new Promise((done, reject) => { child.on('error', reject); child.on('close', done); });
  return { code, output: Buffer.concat(chunks).toString() };
}

test('a failed exclusive measurement runs alone, stays in the report and leaves the parallel pool intact', async t => {
  const { dir, files } = fixture(t);
  const [a, b, c, d] = files;
  writeFileSync(b, '// test-set-exclusive:   \n');
  assert.throws(() => discoverSets([b]), /test-set-exclusive/);
  // One member marks the entire named set. Its failure must not stop the two other sets.
  writeFileSync(b, "// test-set: shared one resource must remain serial\n// test-set-exclusive: measure wall time\n"
    + "import { test } from 'node:test'; test('benchmark', () => { throw new Error('over budget'); });\n");
  const env = { ...process.env, BOT_TEST_REPORT: join(dir, 'report.json') };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'BOT_TEST_SHARD', 'BOT_TEST_SUMMARY']) delete env[key];
  const result = await run(['--jobs', '4', c, d, a, b], env, dir);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /3 of 3 test sets ran, at most 2 at the same time/);
  const report = JSON.parse(readFileSync(env.BOT_TEST_REPORT, 'utf8'));
  assert.equal(report.jobs, 4);
  assert.deepEqual(report.sets[0].files, [a, b]);
  assert.equal(report.sets[0].counts.fail, 1);
  assert.deepEqual(report.sets.filter(s => s.ok).map(s => s.name).sort(), ['c', 'd']);
  assert.throws(() => mergeReports(planShards(discoverSets([c, d, a, b]), 1), [report]), /failed test set/);
});

test('the real runner executes both shards, reports exact coverage and rejects malformed shard arguments', async t => {
  const f = fixture(t), env = { ...process.env, BOT_TEST_JOBS: '4' };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'BOT_TEST_SHARD', 'BOT_TEST_REPORT', 'BOT_TEST_SUMMARY']) delete env[key];
  const rows = [];
  for (const index of [1, 2]) {
    const path = join(f.dir, `report-${index}.json`), result = await run([...f.files, '--shard', `${index}/2`], { ...env, BOT_TEST_REPORT: path });
    assert.equal(result.code, 0, result.output);
    rows.push(JSON.parse(readFileSync(path, 'utf8')));
  }
  const actual = planShards(f.sets);
  assert.equal(mergeReports(actual, rows).counts.pass, 5);
  for (const value of ['0/2', '3/2', '1/0', '1/99', 'bad', '']) {
    const result = await run([...f.files, '--shard', value], env);
    assert.equal(result.code, 2, result.output);
  }
  const missing = await run([...f.files, '--shard'], env); assert.equal(missing.code, 2);
  // Exercise an actual failed node:test process, not only a hand-written failed report.
  writeFileSync(f.files[0], "// test-set: shared one resource must remain serial\nimport {test} from 'node:test'; test('expected failure',()=>{throw new Error('fixture failure');});\n");
  const failedRows = [];
  for (const index of [1, 2]) {
    const path = join(f.dir, `failed-${index}.json`);
    const result = await run([...f.files, '--shard', `${index}/2`], { ...env, BOT_TEST_REPORT: path });
    const report = JSON.parse(readFileSync(path, 'utf8')); failedRows.push(report);
    assert.equal(result.code, report.sets.some(set => !set.ok) ? 1 : 0, result.output);
  }
  assert.throws(() => writeResults(planShards(discoverSets(f.files)), failedRows, {}, f.dir), /failed test set/);
  const summary = JSON.parse(readFileSync(join(f.dir, 'unit-summary.json'), 'utf8'));
  assert.equal(summary.metrics.find(metric => metric.name === 'fail').value, 1);
  assert.equal(summary.metrics.find(metric => metric.name === 'pass').value, 4);
});

test('the gate requires the planned number of complete reports even if fewer cover all files', t => {
  const { sets, files } = fixture(t);
  const gate = (shards, jobs = '4') => unitGatePlan(sets, { BOT_UNIT_SHARDS: shards, BOT_UNIT_JOBS: jobs });
  const nightly = gate('2').plan, pr = gate('4').plan;
  assert.equal(nightly.shards.length, 2);
  assert.equal(pr.shards.length, 4);
  // A plan job that failed leaves its outputs empty.
  for (const values of [['', ''], ['2', ''], ['', '4'], ['0', '4'], ['two', '4']]) assert.throws(() => gate(...values), /positive integers/);
  // The worker count is part of the plan too.
  assert.equal(gate('2', '24').jobs, 24);
  assert.throws(() => mergeReports(nightly, reports(nightly), { jobs: 24 }), /wrong worker count/);
  const full = reports(pr);
  assert.equal(mergeReports(pr, full).counts.pass, files.length);
  assert.equal(mergeReports(nightly, reports(nightly)).counts.pass, files.length);
  assert.throws(() => mergeReports(pr, reports(nightly)), /different corpus or weights/);
  assert.throws(() => mergeReports(nightly, full), /different corpus or weights/);
  for (const missing of full) {
    const partial = full.filter(row => row !== missing);
    assert.throws(() => mergeReports(pr, partial), /missing shard reports/);
    assert.equal(summarizeReports(pr, partial).complete, false);
  }
  const replacement = reports(pr, 2)[3];
  assert.deepEqual(mergeReports(pr, [...full, replacement]).shards.map(shard => shard.attempt), [1, 1, 1, 2]);
});

test('the workflow keeps the unit gate dependent on the static checks and all planned shards and preserves failure evidence', () => {
  const workflow = parse(readFileSync(new URL('../../../.github/workflows/checks.yml', import.meta.url), 'utf8'));
  for (const event of ['pull_request', 'merge_group', 'workflow_call']) assert.ok(Object.hasOwn(workflow.on, event));
  const shard = workflow.jobs['unit-shards'], gate = workflow.jobs.unit;
  assert.deepEqual(shard.needs, ['plan', 'build']);
  assert.ok(shard.if.includes("needs.plan.outputs.run-unit == 'true'"));
  assert.equal(shard.strategy.matrix.shard, '${{ fromJSON(needs.plan.outputs.unit-shards) }}');
  assert.equal(shard.strategy['fail-fast'], false);
  assert.equal(shard.name, 'unit shard ${{ matrix.shard }} / ${{ strategy.job-total }}');
  assert.ok(shard.steps.find(step => step.id === 'relay').run.includes('planShards(discoverSets(), ${{ strategy.job-total }})'));
  assert.equal(workflow.jobs.static.steps.filter(step => step.run === 'npm run check').length, 1);
  const cache = shard.steps.find(step => step.id === 'relay-cache');
  assert.equal(cache.if, "steps.relay.outputs.owner == matrix.shard && runner.arch == 'X64'");
  assert.equal(cache.with.path, '.tmp/go-relay-build');
  const save = shard.steps.find(step => step.uses?.startsWith('actions/cache/save@') && step.with.path === cache.with.path);
  assert.ok(save.if.includes('steps.relay.outputs.owner == matrix.shard') && save.if.includes("github.ref == 'refs/heads/main'"));
  assert.ok(save.if.includes("github.event_name == 'schedule'") && save.if.includes("github.event_name == 'workflow_dispatch'"));
  assert.equal(save.with.key, '${{ steps.relay-cache.outputs.cache-primary-key }}');
  const step = shard.steps.find(step => step.run?.includes('npm test'));
  assert.equal(step.env.BOT_TEST_JOBS, '${{ needs.plan.outputs.unit-jobs }}'); assert.equal(step.env.BOT_REQUIRE_PI, '1');
  assert.equal(step.env.BOT_TEST_SHARD, '${{ matrix.shard }}/${{ strategy.job-total }}');
  assert.equal(gate.name, 'unit'); assert.deepEqual(gate.needs, ['plan', 'static', 'unit-shards']); assert.match(gate.if, /always\(\)/);
  // The gate checks the reports against the plan job's numbers, so every part needs its upload.
  const merge = gate.steps.find(step => step.run === 'node test/framework/unit-shards.mjs merge .tmp/unit-shards');
  assert.ok(merge.if.includes('always()') && merge.if.includes("needs.plan.outputs.run-unit == 'true'"));
  assert.deepEqual(merge.env, { BOT_UNIT_SHARDS: '${{ needs.plan.outputs.unit-total }}', BOT_UNIT_JOBS: '${{ needs.plan.outputs.unit-jobs }}' });
  assert.equal(step.env.BOT_TEST_REPORT, '.tmp/unit-shards/unit-shard-${{ matrix.shard }}.json');
  const upload = shard.steps.find(item => item.with?.path === step.env.BOT_TEST_REPORT);
  assert.equal(upload['continue-on-error'], undefined);
  const results = gate.steps.find(step => step.env?.SHARD_RESULT);
  assert.equal(results.env.PLAN_RESULT, '${{ needs.plan.result }}');
  assert.equal(results.env.STATIC_RESULT, '${{ needs.static.result }}');
  assert.equal(results.env.SHARD_RESULT, '${{ needs.unit-shards.result }}');
  assert.equal(results.env.RUN_UNIT, '${{ needs.plan.outputs.run-unit }}');
  assert.ok(results.run.includes('test "$STATIC_RESULT" = success') && results.run.includes('test "$SHARD_RESULT" = success'));
  assert.ok(shard.steps.some(step => step.if === 'always()' && step.with?.name?.includes('github.run_attempt')));
  assert.ok(gate.steps.some(step => step.with?.name === 'unit-summary'));
  const uploads = [...shard.steps, ...gate.steps].filter(step => step.uses?.startsWith('actions/upload-artifact@') && step.with?.path?.startsWith('.tmp/unit-'));
  assert.equal(uploads.length, 3, 'individual shard reports, the balance report and the Nightly summary must be configured');
  for (const step of uploads) assert.equal(step.with['include-hidden-files'], true, 'the explicit JSON reports under .tmp must upload');
});

test('recursive discovery scans nested ut and st tiers, skips live/docker/acceptance, preserves weights and rejects duplicate basenames', t => {
  mkdirSync('.tmp', { recursive: true });
  const root = mkdtempSync('.tmp/nested-discovery-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const sub of ['ut/src/board', 'st/src/tasks', 'live/tasks', 'docker/projects', 'acceptance'])
    mkdirSync(join(root, sub), { recursive: true });
  writeFileSync(join(root, 'ut/src/board/board.test.mjs'), "import { test } from 'node:test'; test('ut', () => {});\n");
  writeFileSync(join(root, 'st/src/tasks/tasks.test.mjs'), "import { test } from 'node:test'; test('st', () => {});\n");
  writeFileSync(join(root, 'ut/src/board/skip.live.test.mjs'), "import { test } from 'node:test'; test('live', () => {});\n");
  writeFileSync(join(root, 'live/tasks/probe.test.mjs'), "import { test } from 'node:test'; test('outside', () => {});\n");
  const discovered = defaultTestFiles(root);
  assert.deepEqual(discovered, [
    `${root}/st/src/tasks/tasks.test.mjs`,
    `${root}/ut/src/board/board.test.mjs`,
  ]);
  const sets = discoverSets(discovered);
  assert.deepEqual(sets.map(set => set.name), ['tasks', 'board']);
  const planned = planShards(sets, 2, { board: 7, tasks: 21 });
  writeFileSync(join(root, 'stray.test.mjs'), "import { test } from 'node:test'; test('stray', () => {});\n");
  assert.throws(() => defaultTestFiles(root), /place \*\.test\.mjs files under/);
  rmSync(join(root, 'stray.test.mjs'));
  assert.equal(planned.shards.flatMap(s => s.sets).find(s => s.name === 'board').weight, 7);
  assert.equal(planned.shards.flatMap(s => s.sets).find(s => s.name === 'tasks').weight, 21);

  writeFileSync(join(root, 'st/src/tasks/board.test.mjs'), "import { test } from 'node:test'; test('collision', () => {});\n");
  assert.throws(() => discoverSets(defaultTestFiles(root)), /duplicate test-set name "board"/);
});

test('unsharded fresh runs sort by checked-in weights, cap default jobs at 12, and disable GitHub pacing sleeps by default', async t => {
  mkdirSync('.tmp', { recursive: true });
  const dir = mkdtempSync(resolve('.tmp/runner-order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Pick the heaviest and lightest checked-in sets dynamically and pad the light file with comments so checked-in
  // weight order contradicts byte size even if individual sets are later split or renamed.
  const sortedWeights = Object.entries(loadWeights()).sort((a, b) => b[1] - a[1]);
  const [heavyName] = sortedWeights[0];
  const [lightName] = sortedWeights.at(-1);
  const orderFile = join(dir, 'order.log');
  const heavy = join(dir, `${heavyName}.test.mjs`);
  const paddedLight = join(dir, `${lightName}.test.mjs`);
  writeFileSync(heavy, `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
test('heavy', () => {
  assert.equal(process.env.BOT_GITHUB_PACING_DISABLED, '1');
  appendFileSync(${JSON.stringify(orderFile)}, ${JSON.stringify(heavyName + '\n')});
});
`);
  writeFileSync(paddedLight, `import { test } from 'node:test';
import { appendFileSync } from 'node:fs';
// ${'x'.repeat(80_000)}
test('light', () => { appendFileSync(${JSON.stringify(orderFile)}, ${JSON.stringify(lightName + '\n')}); });
`);
  const cleanEnv = { ...process.env };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'BOT_TEST_SHARD', 'BOT_TEST_REPORT', 'BOT_TEST_SUMMARY', 'BOT_TEST_JOBS', 'BOT_GITHUB_PACING_DISABLED']) {
    delete cleanEnv[key];
  }
  const runInDir = (args, env) => new Promise((done, reject) => {
    const child = spawn(process.execPath, [resolve('test/framework/test-sets.mjs'), ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', d => chunks.push(d));
    child.stderr.on('data', d => chunks.push(d));
    child.on('error', reject);
    child.on('close', code => done({ code, output: Buffer.concat(chunks).toString() }));
  });
  // Run with --jobs 1 in a fresh cwd (no .tmp/test-set-durations.json) and no --shard: heavy set MUST run first.
  const ordered = await runInDir(['--jobs', '1', paddedLight, heavy], cleanEnv);
  assert.equal(ordered.code, 0, ordered.output);
  assert.deepEqual(readFileSync(orderFile, 'utf8').trim().split('\n'), [heavyName, lightName]);

  // Default jobs without BOT_TEST_JOBS / --jobs is capped at Math.min(availableParallelism(), 12).
  const expectedCap = Math.min(availableParallelism(), 12);
  const capped = await runInDir([heavy], cleanEnv);
  assert.equal(capped.code, 0, capped.output);
  assert.match(capped.output, new RegExp(`^# 1 test sets, up to ${expectedCap} at a time, in `, 'm'));
});

test('Playwright config caps default workers at 4, disables GitHub pacing sleeps, and isolates/cleans E2E TMPDIR under .tmp/e2e-tmp', async t => {
  mkdirSync('.tmp', { recursive: true });
  const dir = mkdtempSync(resolve('.tmp/e2e-config-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cleanEnv = { ...process.env };
  for (const key of ['BOT_E2E_WORKERS', 'BOT_E2E_TMPDIR', 'BOT_E2E_TMPDIR_OWNED', 'BOT_GITHUB_PACING_DISABLED', 'TMPDIR', 'TMP', 'TEMP']) {
    delete cleanEnv[key];
  }
  const script = `
    import { existsSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import config from ${JSON.stringify(new URL('../../e2e/playwright.config.mjs', import.meta.url).href)};
    import teardown from ${JSON.stringify(new URL('../../e2e/global-teardown.mjs', import.meta.url).href)};
    const runTmp = process.env.BOT_E2E_TMPDIR;
    const before = {
      workers: config.workers,
      pacingDisabled: process.env.BOT_GITHUB_PACING_DISABLED,
      tmpdir: tmpdir(),
      runTmp,
      existsBefore: existsSync(runTmp),
    };
    await teardown();
    console.log(JSON.stringify({ ...before, existsAfter: existsSync(runTmp) }));
  `;
  const result = await new Promise((done, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('error', reject);
    child.on('close', code => done({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() }));
  });
  assert.equal(result.code, 0, result.err);
  const info = JSON.parse(result.out.trim());
  assert.equal(info.workers, Math.min(availableParallelism(), 4));
  assert.equal(info.pacingDisabled, '1');
  assert.equal(info.tmpdir, info.runTmp);
  assert.ok(info.runTmp.startsWith(join(dir, '.tmp', 'e2e-tmp', 'run-')), info.runTmp);
  assert.equal(info.existsBefore, true);
  assert.equal(info.existsAfter, false);
});

test('E2E specs do not use fixed waitForTimeout sleeps', () => {
  const e2eRoot = resolve('test/e2e');
  const violations = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.mjs')) {
        const text = readFileSync(full, 'utf8');
        if (/\bwaitForTimeout\s*\(/.test(text)) violations.push(full.slice(e2eRoot.length + 1));
      }
    }
  };
  walk(e2eRoot);
  assert.deepEqual(violations, []);
});

test('pure UT batching preserves exact per-set TAP counts, report schema, failure isolation and network-guard attribution', async t => {
  mkdirSync('.tmp', { recursive: true });
  const dir = mkdtempSync(resolve('.tmp/ut-batch-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test', 'ut'), { recursive: true });
  const passA = 'test/ut/batch-pass-a.test.mjs';
  const passB = 'test/ut/batch-pass-b.test.mjs';
  const failC = 'test/ut/batch-fail-c.test.mjs';
  const netD = 'test/ut/batch-net-d.test.mjs';
  writeFileSync(join(dir, passA), `import { test } from 'node:test';
import assert from 'node:assert/strict';
test('a1', () => { assert.equal(1 + 1, 2); });
test('a2', async t => { await t.test('sub', () => { assert.ok(true); }); });
`);
  writeFileSync(join(dir, passB), `import { test } from 'node:test';
test('b1', () => {});
test('b2', { skip: true }, () => {});
`);
  writeFileSync(join(dir, failC), `import { test } from 'node:test';
import assert from 'node:assert/strict';
test('c-fail', () => { assert.equal(1, 2); });
`);
  writeFileSync(join(dir, netD), `import { test } from 'node:test';
import net from 'node:net';
test('d-net', async () => {
  await new Promise(resolve => {
    const s = net.connect(443, '198.51.100.1');
    s.on('error', () => resolve());
  });
});
`);
  const cleanEnv = { ...process.env, BOT_TEST_JOBS: '4' };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'BOT_TEST_SHARD', 'BOT_TEST_REPORT', 'BOT_TEST_SUMMARY', 'BOT_TEST_NO_UT_BATCH']) {
    delete cleanEnv[key];
  }
  const runInDir = (args, env) => new Promise((done, reject) => {
    const child = spawn(process.execPath, [resolve('test/framework/test-sets.mjs'), ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', d => chunks.push(d));
    child.stderr.on('data', d => chunks.push(d));
    child.on('error', reject);
    child.on('close', code => done({ code, output: Buffer.concat(chunks).toString() }));
  });

  // 1) Passing batch produces exact mergeReports-compatible BOT_TEST_REPORT with per-set counts.
  const passReport = join(dir, 'pass-report.json');
  const passed = await runInDir([passA, passB], { ...cleanEnv, BOT_TEST_REPORT: passReport });
  assert.equal(passed.code, 0, passed.output);
  const report = JSON.parse(readFileSync(passReport, 'utf8'));
  const byName = new Map(report.sets.map(s => [s.name, s]));
  assert.equal(report.version, 1);
  assert.equal(report.jobs, 4);
  assert.equal(report.sets.length, 2);
  assert.deepEqual(byName.get('batch-pass-a').files, [passA]);
  assert.deepEqual(byName.get('batch-pass-b').files, [passB]);
  assert.deepEqual(byName.get('batch-pass-a').counts, { tests: 3, pass: 3, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
  assert.deepEqual(byName.get('batch-pass-b').counts, { tests: 2, pass: 1, fail: 0, cancelled: 0, skipped: 1, todo: 0 });
  assert.ok(Number.isFinite(byName.get('batch-pass-a').seconds) && byName.get('batch-pass-a').seconds >= 0);

  // Verify the batch report passes unit-shards mergeReports unchanged.
  const mergedCheck = await new Promise((done, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { discoverSets, planShards } from ${JSON.stringify(new URL('../../framework/test-plan.mjs', import.meta.url).href)};
      import { mergeReports } from ${JSON.stringify(new URL('../../framework/unit-shards.mjs', import.meta.url).href)};
      const report = JSON.parse(readFileSync(${JSON.stringify(passReport)}, 'utf8'));
      const plan = planShards(discoverSets([${JSON.stringify(passA)}, ${JSON.stringify(passB)}]), 1);
      const merged = mergeReports(plan, [report]);
      console.log(JSON.stringify(merged.counts));
    `], { cwd: dir, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('error', reject);
    child.on('close', code => done({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() }));
  });
  assert.equal(mergedCheck.code, 0, mergedCheck.err);
  assert.deepEqual(JSON.parse(mergedCheck.out.trim()), { tests: 5, pass: 4, fail: 0, cancelled: 0, skipped: 1, todo: 0 });

  // 2) Failure in one file only fails that set while sibling sets in the same batch still report passed.
  const failReport = join(dir, 'fail-report.json');
  const failed = await runInDir([passA, failC], { ...cleanEnv, BOT_TEST_REPORT: failReport });
  assert.equal(failed.code, 1, failed.output);
  const failedByName = new Map(JSON.parse(readFileSync(failReport, 'utf8')).sets.map(s => [s.name, s]));
  assert.equal(failedByName.get('batch-pass-a').ok, true);
  assert.equal(failedByName.get('batch-fail-c').ok, false);
  assert.equal(failedByName.get('batch-fail-c').counts.fail, 1);

  // 3) Out-of-loopback connection inside a batched UT file is caught and attributed to that set.
  const netReport = join(dir, 'net-report.json');
  const blocked = await runInDir([passA, netD], { ...cleanEnv, BOT_TEST_REPORT: netReport });
  assert.equal(blocked.code, 1, blocked.output);
  const netByName = new Map(JSON.parse(readFileSync(netReport, 'utf8')).sets.map(s => [s.name, s]));
  assert.equal(netByName.get('batch-pass-a').ok, true);
  assert.equal(netByName.get('batch-net-d').ok, false);
  assert.match(blocked.output, /batch-net-d.*failed \(connected outside loopback\)/);

  // 4) Files that mutate prototypes run solo so prototype patches never leak into sibling pure UTs.
  const protoE = 'test/ut/batch-proto-e.test.mjs', checkF = 'test/ut/batch-check-f.test.mjs';
  writeFileSync(join(dir, protoE), `import { test } from 'node:test';
test('mutates prototype', () => { Object.defineProperty(Object.prototype, '__batchLeakTest', { configurable: true, get() { return 1; } }); });
`);
  writeFileSync(join(dir, checkF), `import { test } from 'node:test';
import assert from 'node:assert/strict';
test('clean prototype', () => { const obj = {}; Object.assign(obj, { __batchLeakTest: 2 }); assert.equal(obj.__batchLeakTest, 2); });
`);
  const protoReport = join(dir, 'proto-report.json');
  const isolated = await runInDir([protoE, checkF, passA], { ...cleanEnv, BOT_TEST_REPORT: protoReport });
  assert.equal(isolated.code, 0, isolated.output);
  const protoSets = new Map(JSON.parse(readFileSync(protoReport, 'utf8')).sets.map(s => [s.name, s]));
  assert.equal(protoSets.get('batch-proto-e').ok, true);
  assert.equal(protoSets.get('batch-check-f').ok, true);
  assert.equal(protoSets.get('batch-pass-a').ok, true);
});
