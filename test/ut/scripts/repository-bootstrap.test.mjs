import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const script = fileURLToPath(new URL('../../../skills/repository-bootstrap/scripts/scaffold.mjs', import.meta.url));
const run = (name, output, ...flags) => spawnSync(process.execPath, [
  script, '--name', name, '--to', output, ...flags,
], { encoding: 'utf8' });

test('scaffold previews without writes and produces a complete Node.js project', t => {
  const root = mkdtempSync(join(tmpdir(), 'repository-bootstrap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, 'test project');

  const invalid = run('../invalid', output);
  assert.equal(invalid.status, 1);
  assert.equal(existsSync(output), false);

  const preview = run('test-project', output, '--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Would create test-project/);
  assert.equal(existsSync(output), false);

  const generated = run('test-project', output);
  assert.equal(generated.status, 0, generated.stderr);
  const read = file => readFileSync(join(output, file), 'utf8');
  for (const path of [
    'AGENTS.md', 'CONTRIBUTING.md', 'docs/README.md', 'docs/design/greeting.md', 'docs/design/ci.md',
    'docs/verification/greeting.md', '.gitignore', '.github/pull_request_template.md',
    'src/cli.ts', 'test/unit/greeting.test.mjs', 'test/integration/cli.test.mjs',
  ]) assert.notEqual(read(path).trim(), '', path);
  const agents = read('AGENTS.md');
  for (const name of ['development', 'bug-fix', 'verification', 'review', 'documentation', 'ci']) {
    const path = `docs/workflows/${name}.md`;
    assert.ok(agents.includes(`](${path})`), `AGENTS.md links to ${path}`);
    assert.notEqual(read(path).trim(), '', path);
  }
  assert.match(read('README.md'), /^# test-project\n/);
  assert.equal(JSON.parse(read('package.json')).name, 'test-project');
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.name, 'test-project');
  assert.equal(lock.packages[''].name, 'test-project');

  const workflows = file => parse(read(`.github/workflows/${file}.yml`));
  const checks = workflows('checks');
  assert.deepEqual(checks.on, {
    pull_request: null, merge_group: null, push: { branches: ['main'] }, workflow_dispatch: null,
  });
  assert.equal(checks.jobs.checks.name, 'checks');
  assert.equal(checks.jobs.checks.needs, 'validate');
  assert.equal(checks.jobs.checks.if, 'always()');
  assert.equal(checks.jobs.checks.steps[0].run, 'test "$VALIDATION" = success');
  assert.equal(checks.jobs.validate.uses, './.github/workflows/validate.yml');
  assert.equal(checks.jobs.validate.with.integration, "${{ github.event_name != 'pull_request' }}");

  const validation = workflows('validate');
  const steps = validation.jobs.validate.steps;
  const commands = steps.flatMap(step => step.run ? [step.run] : []);
  const contributing = read('CONTRIBUTING.md');
  assert.deepEqual(commands, ['npm ci', 'npm run check', 'npm test', 'npm run test:integration']);
  assert.equal(steps.find(step => step.run === 'npm run test:integration').if, 'inputs.integration || inputs.compatibility');
  for (const command of commands) assert.ok(contributing.includes(command));

  const nightly = workflows('nightly');
  assert.ok(nightly.on.schedule.length);
  assert.ok(Object.hasOwn(nightly.on, 'workflow_dispatch'));
  assert.equal(nightly.jobs.compatibility.uses, './.github/workflows/validate.yml');
  assert.equal(nightly.jobs.compatibility.with.compatibility, true);

  const release = workflows('release');
  assert.deepEqual(release.on.push.tags, ['v*']);
  assert.equal(release.jobs.validate.needs, 'version');
  assert.equal(release.jobs.validate.uses, './.github/workflows/validate.yml');
  assert.equal(release.jobs.validate.with.compatibility, true);
  assert.equal(release.jobs.package.needs, 'validate');

  const checkTestLayout = () => spawnSync(process.execPath, ['scripts/check-test-layout.mjs'], {
    cwd: output, encoding: 'utf8',
  });
  const collected = checkTestLayout();
  assert.equal(collected.status, 0, collected.stderr);
  writeFileSync(join(output, 'test', 'orphan.test.mjs'), '');
  const uncollected = checkTestLayout();
  assert.equal(uncollected.status, 1);
  assert.match(uncollected.stderr, /Uncollected test: test\/orphan\.test\.mjs/);

  writeFileSync(join(output, 'README.md'), '# Maintainer changes\n');
  const repeat = run('test-project', output);
  assert.equal(repeat.status, 1);
  assert.match(repeat.stderr, /Destination already exists/);
  assert.equal(read('README.md'), '# Maintainer changes\n');
});
