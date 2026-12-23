import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { runRole } from '../../../../dist/roles/run.js';
import {
  liveRoleConfiguration,
  readSkillFiles,
  resolveRole,
  saveConfiguration,
} from '../../../../dist/roles/definition.js';
import { createConsoleSkill } from '../../../../dist/roles/skill-library.js';
import { materializeSkillSet, projectSkillScope } from '../../../../dist/roles/skill-store.js';
import { resolveSkillBundleFile } from '../../../../dist/roles/skill-defaults.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { scriptedHarness } from '../../../fixtures/scripted-driver.mjs';
import { rolePool } from '../../../../dist/roles/pool.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const tool = name => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true } },
});
const call = (name, args, id) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

async function setupFixture(t, pathsToRead) {
  const s = await openStore(':memory:', randomBytes(32));
  const requests = [];
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/cognition','o','a')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','r','task.request','running','review issue #1',?)", JSON.stringify({
    request: 'Review Issue #1',
    target: { type: 'issue', number: 1 },
  }));
  await new TaskRecords(s).contract('t', { goal: 'Review Issue #1', scope: ['issue #1'], criteria: ['Review complete'], endpoint: 'artifact' });

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    requests.push(body);
    const hasReadSkill = body.tools.some(item => item.function.name === 'read_skill');
    const seen = body.messages.filter(m => m.role === 'tool').length;
    const message = hasReadSkill && seen < pathsToRead.length
      ? call('read_skill', { path: pathsToRead[seen] }, `read-${seen}`)
      : call('finish', { summary: 'done' }, 'finish');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await seed(
    s,
    'INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)',
    'm', 'r', 'http://127.0.0.1:' + server.address().port + '/v1', 'fixture',
    s.secrets.seal({ value: 'fixture-key' }, 'model:m'), 'now',
  );
  await seed(s, "INSERT INTO policies(repository_id,model_id,enabled,review_enabled,development_enabled) VALUES('r','m',1,1,1)");
  await saveConfiguration(s, 'r', {
    expected_revision: 0,
    roles: rolePool.map(r => ({ role_id: r.id, harness_ref: { id: scriptedHarness } })),
  }, 'fixture');
  t.after(() => new Promise(resolve => { s.close(); server.close(resolve); server.closeAllConnections(); }));
  const task = copyGet(s, "SELECT * FROM tasks WHERE id='t'");
  return {
    s,
    requests,
    spec: {
      store: s,
      task,
      redactor: new Redactor(),
      guard: async () => {},
      system: 'Issue review execution',
      prompt: '{}',
      tools: [tool('finish')],
      finish: { name: 'finish', validate: v => v },
      maxTurns: 8,
    },
  };
}

test('reviewer reads all four new built-in skills via read_skill while qa stays unbound by default (#287)', async t => {
  const paths = [
    'defaults/project-cognition/SKILL.md',
    'defaults/issue-feature-review/SKILL.md',
    'defaults/issue-bug-triage/SKILL.md',
    'defaults/scenario-acceptance-and-refactor/SKILL.md',
  ];
  const f = await setupFixture(t, paths);
  await runRole(f.spec, 'reviewer');

  assert.ok(f.requests[0].tools.some(item => item.function.name === 'read_skill'));
  const toolMessages = f.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
  assert.deepEqual(toolMessages.map(m => m.path), paths);
  assert.match(toolMessages[0].content, /# Living Project Cognition/);
  assert.match(toolMessages[1].content, /# Feature & UX Improvement Issue Review/);
  assert.match(toolMessages[2].content, /# Defect, Outage & Regression Issue Triage/);
  assert.match(toolMessages[3].content, /# Scenario Acceptance & Refactoring Guardrails/);

  for (const path of paths) {
    assert.ok(
      copyGet(f.s, "SELECT 1 FROM task_history WHERE type='skill_read' AND json_extract(data,'$.path')=?", path),
      `task_history must record skill_read for ${path}`,
    );
  }

  // QA keeps its lightweight 1-3 turn gatekeeper role with zero default skills.
  const qaResolved = await resolveRole(f.s, 'r', 'qa', 'task.request', { persist: false });
  assert.equal(qaResolved.snapshot.skills, null);
});

test('repository .agents/skills/ overrides built-in issue-feature-review and project console skill overrides repository (defaults < repository < project) (#287)', async t => {
  const s = await openStore(':memory:', randomBytes(32));
  t.after(() => s.close());
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/override','o','a')");
  await seed(
    s,
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','https://fixture.invalid/v1','fixture',?,'now')",
    s.secrets.seal({ value: 'fixture' }, 'model:m'),
  );
  await seed(s, "INSERT INTO policies(repository_id,model_id,enabled) VALUES('r','m',1)");

  const repoOverride = {
    sha: 'a'.repeat(40),
    files: {
      '.agents/skills/issue-feature-review/SKILL.md':
        '---\nname: issue-feature-review\ndescription: Repository-specific feature review checklist.\n---\n# Repo Feature Review Override\nCheck repo-specific domain rules first.\n',
    },
  };

  // 1. defaults < repository: trusted base-branch .agents/skills/issue-feature-review overrides built-in default on materialization.
  const storeRoot = mkdtempSync(join(tmpdir(), 'cognition-override-'));
  t.after(() => rmSync(storeRoot, { recursive: true, force: true }));
  const withRepo = await resolveRole(s, 'r', 'reviewer', 'task.request', { repositorySkills: repoOverride });
  const repoFiles = await readSkillFiles(s, 'r', withRepo.snapshot.skills);
  assert.ok(repoFiles.some(file => file.path === 'defaults/issue-feature-review/SKILL.md'));
  assert.ok(repoFiles.some(file => file.path === 'repository/issue-feature-review/SKILL.md'));
  const matRepo = materializeSkillSet({ root: storeRoot, scope: projectSkillScope('r'), files: repoFiles });
  const activeRepoSkill = readFileSync(join(matRepo.hostSkillsDir, 'issue-feature-review', 'SKILL.md'), 'utf8');
  assert.match(activeRepoSkill, /# Repo Feature Review Override/);
  assert.equal(resolveSkillBundleFile(repoFiles, 'issue-feature-review/SKILL.md')?.path, 'repository/issue-feature-review/SKILL.md');

  // 2. repository < project: explicit project console skill on the same slug takes precedence over repository override.
  const consoleOverride = await createConsoleSkill(s, 'r', {
    slug: 'issue-feature-review',
    files: [{
      path: 'SKILL.md',
      content: '---\nname: issue-feature-review\ndescription: Console-specific feature review policy.\n---\n# Project Console Feature Review Override\nEnforce strict project review template.\n',
    }],
  }, 'admin');
  const current = await liveRoleConfiguration(s, 'r');
  const reviewerRefs = current.roles
    .find(r => r.role_id === 'reviewer')
    .skill_refs
    .filter(ref => ref.slug !== 'issue-feature-review')
    .map(ref => ({ skill_id: ref.skill_id, version: ref.version }));
  await saveConfiguration(s, 'r', {
    expected_revision: current.revision,
    roles: [{
      role_id: 'reviewer',
      skill_refs: [...reviewerRefs, { skill_id: consoleOverride.skill.id, version: 1 }],
    }],
  }, 'admin');

  const withProject = await resolveRole(s, 'r', 'reviewer', 'task.request', { repositorySkills: repoOverride });
  const projectFiles = await readSkillFiles(s, 'r', withProject.snapshot.skills);
  const matProject = materializeSkillSet({ root: storeRoot, scope: projectSkillScope('r'), files: projectFiles });
  const activeProjectSkill = readFileSync(join(matProject.hostSkillsDir, 'issue-feature-review', 'SKILL.md'), 'utf8');
  assert.match(activeProjectSkill, /# Project Console Feature Review Override/);
  assert.equal(resolveSkillBundleFile(projectFiles, 'issue-feature-review/SKILL.md')?.path, 'project/issue-feature-review/SKILL.md');
});

test('existing custom projects keep their explicit skill_refs untouched without forced mutation (#287)', async t => {
  const f = await setupFixture(t, ['defaults/issue-feature-review/SKILL.md']);
  const current = await liveRoleConfiguration(f.s, 'r');
  // Simulate an existing custom project whose reviewer only kept layered-ci-gates (without the new Issue #287 skills).
  const saved = await saveConfiguration(f.s, 'r', {
    expected_revision: current.revision,
    roles: [{
      role_id: 'reviewer',
      skill_refs: [{ skill_id: 'builtin:layered-ci-gates', version: 1 }],
    }],
  }, 'admin');
  assert.deepEqual(
    saved.roles.find(r => r.role_id === 'reviewer').skill_refs.map(ref => ref.slug),
    ['layered-ci-gates'],
  );

  // Re-reading live configuration preserves custom skill_refs without silently injecting new defaults.
  const reloaded = await liveRoleConfiguration(f.s, 'r');
  assert.equal(reloaded.follows_default, undefined);
  assert.deepEqual(
    reloaded.roles.find(r => r.role_id === 'reviewer').skill_refs.map(ref => ref.slug),
    ['layered-ci-gates'],
  );
  const resolved = await resolveRole(f.s, 'r', 'reviewer', 'task.request', { persist: false });
  assert.ok(!resolved.snapshot.skills.files.some(file => file.path.includes('issue-feature-review')));
});
