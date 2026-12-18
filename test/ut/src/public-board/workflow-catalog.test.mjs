import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  describeCronCst,
  parseWorkflowYaml,
  collectWorkflowDefs,
} from '../../../../public-board/scripts/workflow-catalog.mjs';
import { GitHubClient } from '../../../../public-board/scripts/lib/github.mjs';

test('describeCronCst converts UTC cron patterns to Asia/Shanghai labels and expected gaps', () => {
  assert.deepEqual(describeCronCst('0 18 * * *'), {
    cron: '0 18 * * *',
    cst_label: '每日 02:00',
    interval_hours: 24,
    max_gap_hours: 24,
  });

  assert.deepEqual(describeCronCst('30 19 * * *'), {
    cron: '30 19 * * *',
    cst_label: '每日 03:30',
    interval_hours: 24,
    max_gap_hours: 24,
  });

  assert.deepEqual(describeCronCst('0 2,14 * * *'), {
    cron: '0 2,14 * * *',
    cst_label: '每日 10:00 / 22:00',
    interval_hours: 12,
    max_gap_hours: 12,
  });

  assert.deepEqual(describeCronCst('0 */6 * * *'), {
    cron: '0 */6 * * *',
    cst_label: '每 6 小时',
    interval_hours: 6,
    max_gap_hours: 6,
  });

  assert.deepEqual(describeCronCst('*/15 * * * *'), {
    cron: '*/15 * * * *',
    cst_label: '每 15 分钟',
    interval_hours: 0.25,
    max_gap_hours: 0.25,
  });

  // Sunday 18:00 UTC wraps across midnight to Monday 02:00 CST.
  assert.deepEqual(describeCronCst('0 18 * * 0'), {
    cron: '0 18 * * 0',
    cst_label: '每周一 02:00',
    interval_hours: 168,
    max_gap_hours: 168,
  });

  // Mon-Fri 01:00 UTC -> Mon-Fri 09:00 CST; weekend gap is 72h.
  assert.deepEqual(describeCronCst('0 1 * * 1-5'), {
    cron: '0 1 * * 1-5',
    cst_label: '周一至周五 09:00',
    interval_hours: 33.6,
    max_gap_hours: 72,
  });

  // Monthly 1st 18:00 UTC -> 2nd 02:00 CST.
  const monthly = describeCronCst('0 18 1 * *');
  assert.equal(monthly.cst_label, '每月 2 日 02:00');
  assert.equal(monthly.max_gap_hours, 744);

  // Malformed cron degrades gracefully without throwing.
  const bad = describeCronCst('not a cron');
  assert.equal(bad.interval_hours, null);
  assert.equal(bad.max_gap_hours, null);
  assert.equal(bad.cst_label, 'not a cron (UTC)');
});

test('parseWorkflowYaml parses string, array and mapping `on:` triggers, reusable calls, workflow_run and isolates invalid YAML', () => {
  // 1. String `on:`
  const strWf = parseWorkflowYaml('name: Lint\non: push\njobs:\n  lint:\n    runs-on: ubuntu-latest\n', {
    path: '.github/workflows/lint.yml',
    sha: '1111',
  });
  assert.equal(strWf.parse_error, null);
  assert.equal(strWf.name, 'Lint');
  assert.deepEqual(strWf.triggers, [{ event: 'push' }]);
  assert.equal(strWf.is_reusable, false);
  assert.equal(strWf.reusable_only, false);

  // 2. Array `on:`
  const arrWf = parseWorkflowYaml('on: [push, pull_request]\njobs:\n  build:\n    runs-on: ubuntu-latest\n', {
    path: '.github/workflows/build.yml',
  });
  assert.equal(arrWf.parse_error, null);
  assert.equal(arrWf.name, null);
  assert.deepEqual(arrWf.triggers, [{ event: 'push' }, { event: 'pull_request' }]);

  // 3. Rich mapping `on:` with branches, ignore, tags, paths, schedule, workflow_run, local & external uses
  const richYaml = `name: Release & Nightly
on:
  pull_request:
    branches: [main, release/*]
    branches-ignore: [experimental/*]
    paths: ['src/**', 'public-board/**']
  push:
    tags: ['v*']
    paths-ignore: ['docs/**']
  schedule:
    - cron: '0 18 * * *'
  workflow_dispatch:
  workflow_run:
    workflows: ['CI Checks', 'Build']
    types: [completed]
jobs:
  unit:
    name: Unit Tests
    uses: ./.github/workflows/_reusable-unit.yml
  external-sec:
    uses: org/shared/.github/workflows/sec.yml@v1
  e2e:
    name: E2E Suite
    needs: [unit, external-sec]
    runs-on: ubuntu-latest
    steps:
      - run: npm run test:e2e
`;
  const rich = parseWorkflowYaml(richYaml, { path: '.github/workflows/rich.yml', sha: 'abcd' });
  assert.equal(rich.parse_error, null);
  assert.equal(rich.name, 'Release & Nightly');
  assert.deepEqual(rich.declared_branches, ['main', 'release/*']);
  assert.deepEqual(rich.declared_tags, ['v*']);
  assert.deepEqual(rich.declared_paths, ['src/**', 'public-board/**']);
  assert.deepEqual(rich.workflow_run_sources, ['CI Checks', 'Build']);
  const prTrigger = rich.triggers.find((t) => t.event === 'pull_request');
  assert.deepEqual(prTrigger.branches_ignore, ['experimental/*']);
  const pushTrigger = rich.triggers.find((t) => t.event === 'push');
  assert.deepEqual(pushTrigger.paths_ignore, ['docs/**']);
  const schedTrigger = rich.triggers.find((t) => t.event === 'schedule');
  assert.equal(schedTrigger.schedules[0].cst_label, '每日 02:00');
  // Only local reusable workflow calls are captured in `calls`.
  assert.deepEqual(rich.calls, [
    { job_id: 'unit', path: '.github/workflows/_reusable-unit.yml', raw_uses: './.github/workflows/_reusable-unit.yml' },
  ]);
  assert.deepEqual(rich.jobs.find((j) => j.id === 'e2e'), {
    id: 'e2e',
    name: 'E2E Suite',
    needs: ['unit', 'external-sec'],
    uses: null,
  });

  // 4. Pure reusable workflow (`workflow_call` only)
  const reusable = parseWorkflowYaml('on:\n  workflow_call:\njobs:\n  run:\n    runs-on: ubuntu-latest\n', {
    path: '.github/workflows/_reusable-unit.yml',
  });
  assert.equal(reusable.is_reusable, true);
  assert.equal(reusable.reusable_only, true);

  // 5. Invalid YAML, empty file and non-mapping root isolate cleanly with `parse_error`.
  const broken = parseWorkflowYaml('name: Bad\non: [push\n  bad: : yaml', { path: '.github/workflows/broken.yml' });
  assert.ok(broken.parse_error && broken.parse_error.length > 0);
  assert.deepEqual(broken.triggers, []);

  const empty = parseWorkflowYaml('   \n', { path: '.github/workflows/empty.yml' });
  assert.match(empty.parse_error, /empty/i);

  const listRoot = parseWorkflowYaml('- item1\n- item2\n', { path: '.github/workflows/list.yml' });
  assert.match(listRoot.parse_error, /mapping/i);
});

test('collectWorkflowDefs caches parsed YAML by Git blob SHA, isolates broken files and handles missing directories', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'wf-catalog-'));
  t.after(() => rm(work, { recursive: true, force: true }));

  const files = {
    'checks.yml': 'name: CI Checks\non:\n  pull_request:\n    branches: [main]\njobs:\n  unit:\n    runs-on: ubuntu-latest\n',
    'broken.yml': 'name: Broken\non: [unclosed\n',
  };
  let requiredChecksStatus = 200;
  let requiredChecks = ['unit'];
  let missingDir = false;
  const requests = [];

  const shaOf = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push(`${url.pathname}${url.search}`);
    const sendJson = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/repos/octo/hello') {
      return sendJson(200, { default_branch: 'main', html_url: 'https://github.com/octo/hello' });
    }
    if (url.pathname === '/repos/octo/hello/contents/.github/workflows') {
      if (missingDir) return sendJson(404, { message: 'Not Found' });
      return sendJson(200, Object.entries(files).map(([name, content]) => ({
        name,
        path: `.github/workflows/${name}`,
        sha: shaOf(content),
        type: 'file',
        html_url: `https://github.com/octo/hello/blob/main/.github/workflows/${name}`,
      })));
    }
    const fileMatch = /^\/repos\/octo\/hello\/contents\/\.github\/workflows\/([^/]+)$/.exec(url.pathname);
    if (fileMatch && Object.hasOwn(files, fileMatch[1])) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(files[fileMatch[1]]);
    }
    if (url.pathname === '/repos/octo/hello/branches/main/protection/required_status_checks') {
      if (requiredChecksStatus !== 200) return sendJson(requiredChecksStatus, { message: 'Forbidden' });
      return sendJson(200, { contexts: requiredChecks });
    }
    return sendJson(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));

  const client = new GitHubClient({ token: 't', apiBase: `http://127.0.0.1:${server.address().port}`, maxWaitMs: 0 });

  // Run 1: fetches both blobs; broken.yml records parse_error without aborting checks.yml.
  const r1 = await collectWorkflowDefs({ fullName: 'octo/hello', stateDir: work, client });
  assert.equal(r1.blobsFetched, 2);
  assert.equal(r1.blobsReused, 0);
  const defs1 = JSON.parse(await readFile(join(work, '.sync/workflow-defs.json'), 'utf8'));
  const checksSha1 = defs1.files['.github/workflows/checks.yml'].sha;
  const brokenSha = defs1.files['.github/workflows/broken.yml'].sha;
  assert.equal(defs1.blobs[checksSha1].name, 'CI Checks');
  assert.equal(defs1.blobs[checksSha1].parse_error, null);
  assert.ok(defs1.blobs[brokenSha].parse_error, 'broken YAML is isolated with parse_error');
  assert.deepEqual(defs1.required_checks, ['unit']);

  // Run 2: unchanged SHAs -> ZERO file content fetches!
  requests.length = 0;
  requiredChecksStatus = 403; // optional 403 does not fail or clear previously known checks
  const r2 = await collectWorkflowDefs({ fullName: 'octo/hello', stateDir: work, client });
  assert.equal(r2.blobsFetched, 0);
  assert.equal(r2.blobsReused, 2);
  assert.ok(!requests.some((p) => p.includes('/contents/.github/workflows/')), `expected zero content fetches: ${JSON.stringify(requests)}`);

  // Run 3: mutate only checks.yml -> fetches ONLY checks.yml and prunes old checksSha1 from blob cache.
  files['checks.yml'] = 'name: CI Checks v2\non:\n  pull_request:\n    branches: [main, release/*]\njobs:\n  unit:\n    runs-on: ubuntu-latest\n';
  requests.length = 0;
  const r3 = await collectWorkflowDefs({ fullName: 'octo/hello', stateDir: work, client });
  assert.equal(r3.blobsFetched, 1);
  assert.equal(r3.blobsReused, 1);
  const defs3 = JSON.parse(await readFile(join(work, '.sync/workflow-defs.json'), 'utf8'));
  const checksSha3 = defs3.files['.github/workflows/checks.yml'].sha;
  assert.equal(defs3.blobs[checksSha3].name, 'CI Checks v2');
  assert.equal(defs3.blobs[checksSha1], undefined, 'stale blob SHA is pruned from cache');

  // Run 4: missing .github/workflows (404) succeeds with empty files map.
  missingDir = true;
  const r4 = await collectWorkflowDefs({ fullName: 'octo/hello', stateDir: work, client });
  assert.equal(Object.keys(r4.output.files).length, 0);
  assert.equal(Object.keys(r4.output.blobs).length, 0);
});

test('collectWorkflowDefs extracts GitHub Rulesets required_status_checks and merges with classic branch protection', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'wf-rulesets-'));
  t.after(() => rm(work, { recursive: true, force: true }));

  let classicStatus = 404;
  let rulesStatus = 200;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const sendJson = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/repos/octo/rules') {
      return sendJson(200, { default_branch: 'main', html_url: 'https://github.com/octo/rules' });
    }
    if (url.pathname === '/repos/octo/rules/contents/.github/workflows') {
      return sendJson(200, []);
    }
    if (url.pathname === '/repos/octo/rules/branches/main/protection/required_status_checks') {
      if (classicStatus !== 200) return sendJson(classicStatus, { message: 'Not Found' });
      return sendJson(200, { contexts: ['classic-lint', 'unit'] });
    }
    if (url.pathname === '/repos/octo/rules/rules/branches/main') {
      if (rulesStatus !== 200) return sendJson(rulesStatus, { message: 'Forbidden' });
      return sendJson(200, [
        { type: 'merge_queue', parameters: {} },
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'unit', integration_id: 15368 },
              { context: 'e2e', integration_id: 15368 },
            ],
          },
        },
      ]);
    }
    return sendJson(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));

  const client = new GitHubClient({ token: 't', apiBase: `http://127.0.0.1:${server.address().port}`, maxWaitMs: 0 });

  // 1. Rulesets only (classic protection 404) -> picks up unit + e2e.
  const r1 = await collectWorkflowDefs({ fullName: 'octo/rules', stateDir: work, client });
  assert.deepEqual(r1.output.required_checks, ['unit', 'e2e']);

  // 2. Both classic protection and Rulesets -> merges & deduplicates.
  classicStatus = 200;
  const r2 = await collectWorkflowDefs({ fullName: 'octo/rules', stateDir: work, client });
  assert.deepEqual(r2.output.required_checks, ['classic-lint', 'unit', 'e2e']);

  // 3. Partial transient failure (classic 200, rulesets 500) -> retains cached rulesets checks without wiping them (F3).
  classicStatus = 200;
  rulesStatus = 500;
  const r3 = await collectWorkflowDefs({ fullName: 'octo/rules', stateDir: work, client });
  assert.deepEqual(r3.output.required_checks, ['classic-lint', 'unit', 'e2e']);

  // 4. Reverse partial failure (classic 403, rulesets 200) -> retains cached classic checks too!
  classicStatus = 403;
  rulesStatus = 200;
  const r4 = await collectWorkflowDefs({ fullName: 'octo/rules', stateDir: work, client });
  assert.deepEqual(r4.output.required_checks, ['classic-lint', 'unit', 'e2e']);

  // 5. Both 403 -> preserves previously cached required_checks cleanly.
  classicStatus = 403;
  rulesStatus = 403;
  const r5 = await collectWorkflowDefs({ fullName: 'octo/rules', stateDir: work, client });
  assert.deepEqual(r5.output.required_checks, ['classic-lint', 'unit', 'e2e']);
});
