// Tests for scripts/ci-plan.mjs, scripts/build.mjs, and the plan/build/gate wiring of .github/workflows/checks.yml.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { parse } from 'yaml';
import {
  MAX_FASTPATH_FILES,
  classifyFiles,
  isDocsOnlyFile,
  isNonBrowserFile,
  planChecks,
  resolveChangedFiles,
} from '../../../scripts/ci-plan.mjs';
import { verifyPrebuiltDist, writeBuildManifest } from '../../../scripts/build.mjs';

const workflow = parse(readFileSync('.github/workflows/checks.yml', 'utf8'));
const { jobs } = workflow;
const planStep = jobs.plan.steps.find(item => item.id === 'plan');

function runPlanStep(t, env, cwd = process.cwd()) {
  const root = mkdtempSync(join(tmpdir(), 'checks-plan-'));
  const output = join(root, 'output');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync('bash', ['-e', '-c', planStep.run], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .trim()
      .split('\n')
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeRepoFile(repoDir, rel, content) {
  const full = join(repoDir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
}

function makeTempGitRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'ci-plan-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-b', 'main');
  git(origin, 'config', 'user.email', 'ci-test@example.invalid');
  git(origin, 'config', 'user.name', 'CI Test');
  writeRepoFile(origin, 'README.md', '# launchpad\n');
  writeRepoFile(origin, 'docs/prompts/issue-review.md', '# prompt\n');
  writeRepoFile(origin, 'src/main.ts', 'export const ok = true;\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'initial');
  return { root, origin, baseSha: git(origin, 'rev-parse', 'HEAD') };
}

test('planChecks matches checks.yml plan outputs and selects 3+2 arm64 shards for repo gates, 4+2 for forks/fallback, and 2+1 full for Nightly', () => {
  const armFull = planChecks({ eventName: 'pull_request', isFork: false, arm64Var: '', files: ['src/server.ts'] });
  assert.deepEqual(Object.keys(armFull).sort(), Object.keys(jobs.plan.outputs).sort());
  assert.equal(armFull.runner, 'ubuntu-2604-arm64');
  assert.equal(armFull.shell, 'runuser -u ci -- env HOME=/home/ci bash -e {0}');
  assert.equal(armFull['unit-shards'], '[1,2,3]');
  assert.equal(armFull['unit-total'], '3');
  assert.equal(armFull['unit-jobs'], '16');
  assert.equal(armFull['e2e-shards'], '[1,2]');
  assert.equal(armFull['e2e-total'], '2');
  assert.equal(armFull['e2e-workers'], '12');
  assert.equal(armFull['run-unit'], 'true');
  assert.equal(armFull['run-e2e'], 'true');
  assert.equal(armFull['run-build'], 'true');
  assert.equal(armFull.tier, 'full');

  for (const variant of [
    planChecks({ eventName: 'pull_request', isFork: true, arm64Var: '', files: ['src/server.ts'] }),
    planChecks({ eventName: 'pull_request', isFork: false, arm64Var: 'off', files: ['src/server.ts'] }),
    planChecks({ eventName: 'merge_group', isFork: false, arm64Var: 'off', files: ['src/server.ts'] }),
  ]) {
    assert.equal(variant.runner, 'ubuntu-latest');
    assert.equal(variant.shell, 'bash -e {0}');
    assert.equal(variant['unit-shards'], '[1,2,3,4]');
    assert.equal(variant['unit-total'], '4');
    assert.equal(variant['unit-jobs'], '4');
    assert.equal(variant['e2e-shards'], '[1,2]');
    assert.equal(variant['e2e-total'], '2');
    assert.equal(variant['e2e-workers'], '4');
    assert.equal(variant['run-build'], 'true');
  }

  // Nightly (workflow_call / schedule / workflow_dispatch) ALWAYS runs full on amd64 even for docs-only diffs.
  for (const eventName of ['workflow_call', 'schedule', 'workflow_dispatch', '']) {
    const nightly = planChecks({ eventName, isFork: false, arm64Var: '', files: ['README.md'] });
    assert.equal(nightly.runner, 'ubuntu-latest', eventName);
    assert.equal(nightly['unit-shards'], '[1,2]', eventName);
    assert.equal(nightly['unit-total'], '2', eventName);
    assert.equal(nightly['unit-jobs'], '4', eventName);
    assert.equal(nightly['e2e-shards'], '[1]', eventName);
    assert.equal(nightly['e2e-total'], '1', eventName);
    assert.equal(nightly['e2e-workers'], '4', eventName);
    assert.equal(nightly['run-unit'], 'true', eventName);
    assert.equal(nightly['run-e2e'], 'true', eventName);
    assert.equal(nightly['run-build'], 'false', eventName);
    assert.equal(nightly.tier, 'full', eventName);
  }

  assert.equal(planStep.env.FORK, "${{ github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository }}");
  assert.equal(planStep.env.ARM64, '${{ vars.CI_ARM64 }}');
});

test('classifyFiles enforces strict positive whitelists and fail-closed fallbacks', () => {
  // Tier 1: pure static docs and PR/issue templates skip unit-shards and e2e-shards.
  for (const docsSet of [
    ['README.md'],
    ['README.zh-CN.md', 'AGENTS.md', 'CONTRIBUTING.md'],
    ['docs/README.md', 'docs/features/console-and-workspace.md'],
    ['docs/images/console-nav-desktop.png', '.github/pull_request_template.md', '.github/ISSUE_TEMPLATE/bug.yml'],
  ]) {
    const result = classifyFiles(docsSet);
    assert.equal(result.tier, 'docs-only', JSON.stringify(docsSet));
    assert.equal(result.runUnit, false);
    assert.equal(result.runE2e, false);
    const planned = planChecks({ eventName: 'pull_request', files: docsSet });
    assert.equal(planned['run-unit'], 'false');
    assert.equal(planned['run-e2e'], 'false');
    assert.equal(planned['run-build'], 'false');
  }

  // Tier 2: design docs (asserted by storage-docs-consistency.test.mjs), UT/ST-enforced feature docs,
  // unit/ST tests, relay, agent-skill, and repo .agents/ skills run full unit and skip e2e.
  for (const nonBrowserSet of [
    ['docs/design/README.md'],
    ['docs/design/agent-and-harness-runtime.md'],
    ['docs/design/external-and-public-board.md'],
    ['docs/design/dispatch-and-tasks.md'],
    ['docs/design/schedules-and-events.md'],
    ['docs/design/storage-and-knowledge.md'],
    ['docs/design/assistants-and-channels.md'],
    ['docs/design/architecture.md'],
    ['docs/features/assistants-and-channels.md'],
    ['docs/features/deployment-and-operations.md'],
    ['docs/agent-api.md'],
    ['agent-skill/launchpad/SKILL.md', 'agent-skill/launchpad/scripts/launchpad.py'],
    ['.agents/skills/merge-queue/SKILL.md'],
    ['relay/main.go', 'relay/go.mod'],
    ['test/ut/workflows/checks-plan.test.mjs', 'README.md'],
    ['test/st/src/channels/channel-setup.test.mjs'],
    ['test/docker/deploy/deploy-recovery-docker.mjs'],
    ['test/live/tasks/roadmap.live.test.mjs'],
  ]) {
    const result = classifyFiles(nonBrowserSet);
    assert.equal(result.tier, 'no-e2e', JSON.stringify(nonBrowserSet));
    assert.equal(result.runUnit, true);
    assert.equal(result.runE2e, false);
    const planned = planChecks({ eventName: 'pull_request', files: nonBrowserSet });
    assert.equal(planned['run-unit'], 'true');
    assert.equal(planned['run-e2e'], 'false');
    assert.equal(planned['run-build'], 'true');
  }

  // Never-skip paths MUST always run full unit + e2e.
  for (const fullFile of [
    'docs/prompts/manager-dispatch.md',
    'docs/prompts/pr-review.md',
    'docs/prompts/README.md',
    'skills/bundles.json',
    'skills/roadmap-decomposition/SKILL.md',
    '.github/workflows/checks.yml',
    '.github/workflows/release.yml',
    '.github/actions/bare-runner/action.yml',
    'package.json',
    'package-lock.json',
    'runner/package.json',
    'runner/package-lock.json',
    'tsconfig.json',
    'test/framework/test-sets.mjs',
    'test/fixtures/helpers.mjs',
    'test/e2e/console/console-shell.spec.mjs',
    'scripts/check-runtime.mjs',
    'scripts/ci-plan.mjs',
    'scripts/build.mjs',
    'src/server.ts',
    'static/app.js',
    'public-board/single-repo/static/app.js',
    'manager/projects.mjs',
    'runner/runner.mjs',
    'db/migrations/control/0001_init.sql',
    'docker/compose.yaml',
    'unknown-top-level.txt',
    'docs/design/../../src/server.ts',
    '/etc/passwd',
  ]) {
    const result = classifyFiles(['README.md', fullFile]);
    assert.equal(result.tier, 'full', fullFile);
    assert.equal(result.runUnit, true, fullFile);
    assert.equal(result.runE2e, true, fullFile);
  }

  // Fail-closed: empty, missing, diff error, or oversized file list always falls back to full.
  assert.equal(classifyFiles([]).tier, 'full');
  assert.equal(classifyFiles(null).tier, 'full');
  assert.equal(classifyFiles(undefined).tier, 'full');
  assert.equal(
    planChecks({ eventName: 'pull_request', files: ['README.md'], diffError: 'git fetch failed' }).tier,
    'full',
  );
  const tooManyDocs = Array.from({ length: MAX_FASTPATH_FILES + 1 }, (_, i) => `docs/features/doc-${i}.md`);
  assert.equal(classifyFiles(tooManyDocs).tier, 'full');
});

test('resolveChangedFiles handles shallow pull_request merges, renames, multi-commit merge_group fetches, and fail-closed errors', t => {
  const { root, origin, baseSha } = makeTempGitRepo(t);

  // 1. Docs-only PR checked out as a depth=2 merge commit -> docs-only.
  git(origin, 'checkout', '-b', 'docs-pr');
  writeRepoFile(origin, 'docs/features/note.md', '# note\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'docs change');
  git(origin, 'checkout', 'main');
  git(origin, 'merge', '--no-ff', 'docs-pr', '-m', 'Merge docs-pr');
  const docsMergeSha = git(origin, 'rev-parse', 'HEAD');

  const prCheckout = join(root, 'pr-checkout');
  mkdirSync(prCheckout);
  git(prCheckout, 'init');
  git(prCheckout, 'remote', 'add', 'origin', `file://${origin}`);
  git(prCheckout, 'fetch', '--depth=2', 'origin', docsMergeSha);
  git(prCheckout, 'checkout', '--detach', 'FETCH_HEAD');
  const prDiff = resolveChangedFiles({ eventName: 'pull_request', baseSha, headSha: docsMergeSha, cwd: prCheckout });
  assert.equal(prDiff.error, null);
  assert.deepEqual(prDiff.files, ['docs/features/note.md']);
  assert.equal(classifyFiles(prDiff.files).tier, 'docs-only');

  // 2. Rename from runtime prompt -> docs/features/ MUST report both paths (--no-renames) and stay full.
  git(origin, 'reset', '--hard', baseSha);
  git(origin, 'checkout', '-b', 'rename-pr');
  mkdirSync(join(origin, 'docs/features'), { recursive: true });
  git(origin, 'mv', 'docs/prompts/issue-review.md', 'docs/features/renamed-prompt.md');
  git(origin, 'commit', '-m', 'rename prompt');
  git(origin, 'checkout', 'main');
  git(origin, 'merge', '--no-ff', 'rename-pr', '-m', 'Merge rename-pr');
  const renameMergeSha = git(origin, 'rev-parse', 'HEAD');

  const renameCheckout = join(root, 'rename-checkout');
  mkdirSync(renameCheckout);
  git(renameCheckout, 'init');
  git(renameCheckout, 'remote', 'add', 'origin', `file://${origin}`);
  git(renameCheckout, 'fetch', '--depth=2', 'origin', renameMergeSha);
  git(renameCheckout, 'checkout', '--detach', 'FETCH_HEAD');
  const renameDiff = resolveChangedFiles({ eventName: 'pull_request', baseSha, headSha: renameMergeSha, cwd: renameCheckout });
  assert.equal(renameDiff.error, null);
  assert.deepEqual(renameDiff.files.sort(), ['docs/features/renamed-prompt.md', 'docs/prompts/issue-review.md']);
  assert.equal(classifyFiles(renameDiff.files).tier, 'full');

  // 3. Design-doc change on merge_group MUST stay in no-e2e (runs unit-shards) rather than docs-only.
  git(origin, 'reset', '--hard', baseSha);
  git(origin, 'checkout', '-b', 'design-doc-mg');
  writeRepoFile(origin, 'docs/design/schedules-and-events.md', '# schedules\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'edit design doc');
  const designMgHeadSha = git(origin, 'rev-parse', 'HEAD');

  const designMgCheckout = join(root, 'design-mg-checkout');
  mkdirSync(designMgCheckout);
  git(designMgCheckout, 'init');
  git(designMgCheckout, 'remote', 'add', 'origin', `file://${origin}`);
  git(designMgCheckout, 'fetch', '--depth=1', 'origin', designMgHeadSha);
  git(designMgCheckout, 'checkout', '--detach', 'FETCH_HEAD');
  const designMgDiff = resolveChangedFiles({ eventName: 'merge_group', baseSha, headSha: designMgHeadSha, cwd: designMgCheckout });
  assert.equal(designMgDiff.error, null);
  assert.deepEqual(designMgDiff.files, ['docs/design/schedules-and-events.md']);
  const designPlan = planChecks({ eventName: 'merge_group', files: designMgDiff.files });
  assert.equal(designPlan.tier, 'no-e2e');
  assert.equal(designPlan['run-unit'], 'true');
  assert.equal(designPlan['run-e2e'], 'false');

  // 4. Multi-commit merge_group checked out at depth=1 fetches baseSha on demand and sees all commits.
  git(origin, 'reset', '--hard', baseSha);
  git(origin, 'checkout', '-b', 'mg-branch');
  writeRepoFile(origin, 'src/main.ts', 'export const ok = false;\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'code commit');
  writeRepoFile(origin, 'README.md', '# updated\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'doc commit');
  const mgHeadSha = git(origin, 'rev-parse', 'HEAD');

  const mgCheckout = join(root, 'mg-checkout');
  mkdirSync(mgCheckout);
  git(mgCheckout, 'init');
  git(mgCheckout, 'remote', 'add', 'origin', `file://${origin}`);
  git(mgCheckout, 'fetch', '--depth=1', 'origin', mgHeadSha);
  git(mgCheckout, 'checkout', '--detach', 'FETCH_HEAD');
  const mgDiff = resolveChangedFiles({ eventName: 'merge_group', baseSha, headSha: mgHeadSha, cwd: mgCheckout });
  assert.equal(mgDiff.error, null);
  assert.deepEqual(mgDiff.files.sort(), ['README.md', 'src/main.ts']);
  assert.equal(classifyFiles(mgDiff.files).tier, 'full');

  // 4. Mismatched HEAD SHA or missing base SHA fails closed.
  const badHead = resolveChangedFiles({ eventName: 'merge_group', baseSha, headSha: '0'.repeat(40), cwd: mgCheckout });
  assert.ok(badHead.error);
  const badBase = resolveChangedFiles({ eventName: 'merge_group', baseSha: '', headSha: mgHeadSha, cwd: mgCheckout });
  assert.ok(badBase.error);

  // 5. Running the actual checks.yml plan step on workflow_call succeeds and outputs Nightly plan.
  const stepOut = runPlanStep(t, { EVENT_NAME: 'workflow_call', FORK: 'false', ARM64: '', BASE_SHA: '', HEAD_SHA: '' });
  assert.equal(stepOut.runner, 'ubuntu-latest');
  assert.equal(stepOut['run-unit'], 'true');
  assert.equal(stepOut['run-e2e'], 'true');
  assert.equal(stepOut['run-build'], 'false');
  assert.equal(stepOut.tier, 'full');
});

test('static guard: every quoted repo docs/ path in runtime or tests (regardless of read helper) is excluded from docs-only, and test/e2e stays isolated from no-e2e paths', () => {
  function walk(dir, acc = []) {
    if (!existsSync(dir)) return acc;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', '.git', '.tmp'].includes(entry.name)) continue;
      const rel = posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel, acc);
      else if (entry.isFile() && /\.(?:[cm]?js|ts)$/.test(entry.name)) acc.push(rel);
    }
    return acc;
  }

  // Verified synthetic fixture strings (not reading repo files from disk).
  const FIXTURE_ONLY_DOC_REFS = new Set([
    'test/ut/src/caretaking/caretaking-storage-scoring.test.mjs::docs/README.md',
    'test/ut/static/overview-radar.test.mjs::docs/README.md',
    'test/e2e/projects/project-caretaking-overview.spec.mjs::docs/README.md',
  ]);
  const SKIP_SELF = new Set(['scripts/ci-plan.mjs', 'test/ut/workflows/checks-plan.test.mjs']);
  const docLiteralRe = /['"`](?:\.\.\/)*(docs\/[A-Za-z0-9_./-]+\.(?:md|png|jpe?g|webp|gif|svg))['"`]/gi;

  function findViolations(checkDocsOnly, checkNonBrowser) {
    const violations = [];
    for (const dir of ['src', 'manager', 'runner', 'scripts', 'test/ut', 'test/st', 'test/e2e']) {
      for (const file of walk(dir)) {
        if (SKIP_SELF.has(file)) continue;
        const lines = readFileSync(file, 'utf8').split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
          for (const match of line.matchAll(docLiteralRe)) {
            const docPath = match[1];
            if (!existsSync(docPath)) continue;
            if (FIXTURE_ONLY_DOC_REFS.has(`${file}::${docPath}`)) continue;
            if (checkDocsOnly(docPath)) {
              violations.push(`${file} references ${docPath}, which is currently classified as docs-only`);
            }
            if (file.startsWith('test/e2e/') && checkNonBrowser(docPath)) {
              violations.push(`${file} references ${docPath}, which is currently classified as no-e2e`);
            }
          }
        }
      }
    }
    return violations;
  }

  // Self-check: if docs/design/*.md were mistakenly in docs-only, the guard MUST catch storage-docs-consistency.test.mjs.
  const simulated = findViolations(p => isDocsOnlyFile(p) || /^docs\/design\/.+\.md$/.test(p), isNonBrowserFile);
  assert.ok(
    simulated.some(msg => msg.includes('storage-docs-consistency.test.mjs') && msg.includes('docs/design/schedules-and-events.md')),
    `static guard must catch helper-based doc reads in storage-docs-consistency.test.mjs, got: ${simulated.join('; ')}`,
  );

  // Real check against current scripts/ci-plan.mjs whitelists.
  assert.deepEqual(findViolations(isDocsOnlyFile, isNonBrowserFile), []);

  // Verify test/e2e/ never imports from test/ut/, test/st/, test/docker/, or test/live/.
  const forbiddenImportRe = /from\s+['"][^'"]*(?:\/(?:ut|st|docker|live)\/)[^'"]*['"]/;
  for (const file of walk('test/e2e')) {
    const content = readFileSync(file, 'utf8');
    assert.doesNotMatch(content, forbiddenImportRe, `${file} must not import non-e2e test suites if no-e2e skips e2e`);
  }
});

test('checks.yml keeps only test shards off GitHub runners, wires prebuilt dist before bare-runner, and enforces fail-closed gates and arch-isolated Playwright cache', () => {
  for (const [id, job] of Object.entries(jobs)) {
    if (!['unit-shards', 'e2e-shards'].includes(id)) {
      assert.equal(job['runs-on'], 'ubuntu-latest', id);
      continue;
    }
    assert.equal(job['runs-on'], '${{ needs.plan.outputs.runner }}', id);
    assert.equal(job.defaults.run.shell, '${{ needs.plan.outputs.shell }}', id);
    assert.deepEqual(job.needs, ['plan', 'build'], id);
    assert.match(job.if, /needs\.plan\.result == 'success'/, id);
    assert.match(job.if, /needs\.build\.result == 'success'/, id);
    const download = job.steps.findIndex(item => item.uses?.startsWith('actions/download-artifact@') && item.with?.name === 'zz-ci-build');
    const prepare = job.steps.findIndex(item => item.uses === './.github/actions/bare-runner');
    assert.ok(download >= 0 && prepare > download, `${id}: zz-ci-build must download before bare-runner chown`);
    assert.equal(job.steps[download]['continue-on-error'], true, `${id}: zz-ci-build download must allow local build fallback if expired`);
    assert.equal(job.steps[prepare].if, "runner.environment == 'self-hosted'", id);
    assert.ok(prepare < job.steps.findIndex(item => item.run === 'npm ci'), id);
    // The unprivileged user cannot write the runner's own files.
    for (const item of job.steps) {
      if (/GITHUB_(?:OUTPUT|ENV|PATH)/.test(item.run ?? '')) assert.equal(item.shell, 'bash', `${id}: ${item.id || item.name}`);
    }
  }

  // Build job runs only on gate runs that need shards (never on Nightly).
  assert.equal(jobs.build.needs, 'plan');
  assert.equal(jobs.build.if, "needs.plan.outputs.run-build == 'true'");

  // Playwright cache is arch-isolated, skips preinstalled runner images, saves only on main Nightly, and checks ldd dynamically.
  const e2eSteps = jobs['e2e-shards'].steps;
  const restore = e2eSteps.find(item => item.id === 'browsers');
  assert.equal(restore.if, "steps.playwright.outputs.preinstalled != 'true'");
  assert.match(restore.with.key, /\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}/);
  const save = e2eSteps.find(item => item.uses?.startsWith('actions/cache/save@'));
  assert.ok(save.if.includes("github.ref == 'refs/heads/main'"));
  assert.ok(save.if.includes("github.event_name == 'schedule'"));
  const cacheHitStep = e2eSteps.find(item => item.if?.includes("steps.browsers.outputs.cache-hit == 'true'"));
  assert.equal(cacheHitStep.shell, 'bash');
  assert.doesNotMatch(cacheHitStep.run, /chrome-headless-shell-linux64/);
  assert.match(cacheHitStep.run, /PLAYWRIGHT_EXECUTABLE/);

  // Both required gates fail closed on plan failure or unexpected run-* values.
  const unitGate = jobs.unit.steps.find(item => item.env?.RUN_UNIT);
  assert.match(unitGate.run, /test "\$PLAN_RESULT" = success/);
  assert.match(unitGate.run, /test "\$STATIC_RESULT" = success/);
  assert.match(unitGate.run, /test "\$SHARD_RESULT" = skipped/);
  assert.match(unitGate.run, /exit 1/);

  const e2eGate = jobs.e2e.steps.find(item => item.env?.RUN_E2E);
  assert.match(e2eGate.run, /test "\$PLAN_RESULT" = success/);
  assert.match(e2eGate.run, /test "\$STATIC_RESULT" = success/);
  assert.match(e2eGate.run, /test "\$SHARD_RESULT" = skipped/);
  assert.match(e2eGate.run, /exit 1/);
});

test('scripts/build.mjs verifies prebuilt dist manifest and fails closed on any mismatch', t => {
  const dir = mkdtempSync(join(tmpdir(), 'build-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = 'a'.repeat(40);
  writeRepoFile(dir, 'dist/main.js', 'console.log("ok");\n');
  writeRepoFile(dir, 'public-board/dashboard/dist/index.html', '<!doctype html>\n');

  const manifest = writeBuildManifest(dir, sha);
  assert.equal(manifest.version, 1);
  assert.equal(verifyPrebuiltDist(dir, sha).ok, true);
  assert.equal(verifyPrebuiltDist(dir, 'b'.repeat(40)).ok, false);
  assert.equal(verifyPrebuiltDist(dir, '').ok, false);

  // Mutating compiled output invalidates the digest.
  writeRepoFile(dir, 'dist/main.js', 'console.log("tampered");\n');
  assert.equal(verifyPrebuiltDist(dir, sha).ok, false);

  // Adding an unexpected file invalidates the directory count.
  writeRepoFile(dir, 'dist/main.js', 'console.log("ok");\n');
  assert.equal(verifyPrebuiltDist(dir, sha).ok, true);
  writeRepoFile(dir, 'dist/extra.js', 'export {};\n');
  assert.equal(verifyPrebuiltDist(dir, sha).ok, false);
});
