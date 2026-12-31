import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {builtinSkillFiles, builtinSkillSummary} from '../../../../dist/roles/builtin-skills.js';

// Every built-in skill under skills/ is a self-contained bundle an agent can load: its front matter names it, its sources
// and license are recorded, and every link inside it reaches a file the bundle actually serves.
const root = new URL('../../../../skills/', import.meta.url);
const ids = readdirSync(root).filter(name => statSync(new URL(name, root)).isDirectory()).sort();
// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens.
const anchor = heading => heading.trim().toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-');

test('built-in skills carry front matter, sources and a license', () => {
  assert.ok(ids.includes('layered-ci-gates'));
  for (const id of ids) {
    const {name, description} = builtinSkillSummary(id);
    // The constraints the Pi resource loader enforces, so a native session discovers the skill instead of skipping it.
    assert.equal(name, id, id);assert.match(name, /^[a-z0-9-]{1,64}$/, id);
    assert.ok(description.length > 40 && description.length <= 1024, id + ' description');
    const sources = JSON.parse(readFileSync(new URL(id + '/SOURCES.json', root), 'utf8'));
    assert.match(sources.repository, /^https:\/\/github\.com\/[^/]+\/[^/]+$/, id);
    assert.match(sources.revision, /^[0-9a-f]{40}$/, id);
    assert.ok(sources.license && sources.adaptation && sources.references.length, id);
    assert.ok(readFileSync(new URL(id + '/LICENSE', root), 'utf8').includes(sources.license === 'Apache-2.0' ? 'Apache License' : 'MIT License'), id + ' license text');
  }
});

test('a bundle serves SKILL.md, SOURCES.json and its references, and every relative link resolves inside it', () => {
  for (const id of ids) {
    const files = builtinSkillFiles(id), paths = files.map(f => f.path), byPath = new Map(files.map(f => [f.path, f.content]));
    assert.deepEqual(paths.slice(0, 2), ['SKILL.md', 'SOURCES.json'], id);
    const references = existsSync(new URL(id + '/references/', root)) ? readdirSync(new URL(id + '/references/', root)).filter(n => n.endsWith('.md')).sort().map(n => 'references/' + n) : [];
    assert.deepEqual(paths.slice(2), references, id);
    for (const file of files) assert.equal(file.bytes, Buffer.byteLength(file.content), file.path);
    for (const [path, content] of byPath) {
      if (!path.endsWith('.md')) continue;
      for (const [, target] of content.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/.test(target)) continue;
        const [file, hash] = target.split('#'), base = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
        const resolved = file ? new URL(file, 'file:///' + base).pathname.slice(1) : path;
        assert.ok(byPath.has(resolved), `${id}/${path} links to ${target}, which the bundle does not serve`);
        if (hash) assert.ok(byPath.get(resolved).split('\n').some(line => /^#+ /.test(line) && anchor(line.replace(/^#+ /, '')) === hash), `${id}/${path} links to a missing heading #${hash}`);
      }
    }
  }
});

test('the CI gate skill states the rules its users rely on', () => {
  const skill = builtinSkillFiles('layered-ci-gates').find(f => f.path === 'SKILL.md').content;
  for (const rule of [/Start with L1 \+ L2/, /Never weaken an existing gate without a person's explicit decision/, /An empty layer is "not set up", not "passing"/,
    /Preserve pre-merge blockers.*post-merge.*daily.*who receives the signal/, /When a layer has no script, propose creating one/,
    /Every workflow change goes through a bot pull request/,
    /only needs its latest run .*group per workflow and branch, `cancel-in-progress: false`, and no `queue: max`.*recommend removing it from periodic test or report workflows/]) assert.match(skill, rule);
  assert.ok(skill.includes('(references/pr-flow.md)'), 'the CI entry point links to the PR decision guide');
  assert.deepEqual(builtinSkillFiles('layered-ci-gates').map(f => f.path).filter(p => p.startsWith('references/')),
    ['references/catalog.md', 'references/example-sciencediscovery.md', 'references/github-setup.md', 'references/layers.md', 'references/pr-flow.md', 'references/report.md', 'references/stacks.md']);
});

test('living project cognition, typed issue review, and scenario acceptance skills state their core contracts', () => {
  const readMd = id => builtinSkillFiles(id).find(f => f.path === 'SKILL.md').content;

  const cognition = readMd('project-cognition');
  for (const rule of [
    /LaunchPad Project Knowledge/i,
    /outside the Git repository/i,
    /never inside the repository checkout directory/i,
    /\/workspace\/project-notes\//,
    /always use `\/workspace\/project-notes\/`/i,
    /never `\.\.\/notes\/`.*worktree-bound/i,
    /management_query.*search_knowledge.*read_knowledge/i,
    /management_command.*knowledge\.revise/i,
    /list_project_notes/,
    /product-profile\.md/,
    /feature-map\.md/,
    /decisions-and-lessons\.md/,
    /20–60 capability-level nodes/,
    /confirmed/,
    /unverified/,
    /ref:\s*<relative-repo-path>/,
    /managed:/,
    /\[inferred\]/,
    /Never copy-paste full prose/i,
    /demote|shrink.*`ref:/i,
    /prune stale entries|anti-append-only/i,
  ]) assert.match(cognition, rule, `project-cognition missing ${rule}`);
  assert.doesNotMatch(cognition, /^Use `\.\.\/notes\/`/m, 'project-cognition must not open with bare relative path Use ../notes/');

  const featureReview = readMd('issue-feature-review');
  for (const rule of [
    /LaunchPad Project Knowledge/i,
    /outside the Git repository/i,
    /Do \*\*not\*\* search the repository code directory/i,
    /5-Step User-Perspective Thinking Chain/i,
    /Non-Goals/i,
    /Requirement Provenance/i,
    /parallel mechanisms/i,
    /works smoothly/i,
    /Cognitive-Tax Audit/i,
    /NEVER dump a blank questionnaire/i,
    /1–3 focused decision questions/i,
    /human_decision_required/,
    /needs_information/,
    /Do \*\*not\*\* rush to `ready_for_development`/i,
  ]) assert.match(featureReview, rule, `issue-feature-review missing ${rule}`);

  const bugTriage = readMd('issue-bug-triage');
  for (const rule of [
    /LaunchPad Project Knowledge/i,
    /never search the repository code directory/i,
    /Never.*subject a bug reporter to product-positioning/i,
    /feature-map\.md/,
    /confirmed/,
    /unverified/,
    /mktemp -d/,
    /path:line/,
    /ready_for_development/,
  ]) assert.match(bugTriage, rule, `issue-bug-triage missing ${rule}`);

  const acceptance = readMd('scenario-acceptance-and-refactor');
  for (const rule of [
    /LaunchPad Project Knowledge/i,
    /do not search inside the code directory/i,
    /Mode A: Refactoring & Tech-Debt Issue Review/i,
    /Backward Compatibility & Migration Safety/i,
    /Stale-Cleanup Scope/i,
    /Mode B: End-to-End Scenario Acceptance/i,
    /5-second/i,
    /cognitive tax/i,
    /Adjacent Feature-Map Guardrails/i,
    /demote that `managed:` block to `ref:/i,
  ]) assert.match(acceptance, rule, `scenario-acceptance-and-refactor missing ${rule}`);
});

test('group assistant built-in service skills preserve migrated SOP contracts (#576)', () => {
  const readFile = (id, path = 'SKILL.md') => builtinSkillFiles(id).find(f => f.path === path)?.content ?? '';

  const automation = readFile('automation-rules');
  for (const rule of [
    /23 unified project automation event types/i,
    /list_automation_rules/,
    /list_rule_suggestions/,
    /get_rule_suggestion/,
    /rule_suggestion\.adopt/,
    /rule_suggestion\.dismiss/,
    /describe_event_schemas/,
    /describe_automation_script_sdk/,
    /preview_event_trigger_script/,
    /permission_display\.summary_zh/,
    /self_heal_notification/,
    /GithubPermissionGrant/,
    /#\/projects\/<id>\/automation/,
    /preflight\.warnings/,
    /workflow_job_webhook_missing/,
    /get_actions_schedule_guard/,
    /event_branch_mismatch_jobs/,
    /\(references\/late-schedules\.md\)/,
  ]) assert.match(automation, rule, `automation-rules/SKILL.md missing ${rule}`);

  const lateRef = readFile('automation-rules', 'references/late-schedules.md');
  assert.equal(
    lateRef,
    readFileSync(new URL('../../../../docs/prompts/late-schedules.md', import.meta.url), 'utf8').replaceAll('`github_write`', '`platform_call` (`github/write`)'),
    'automation-rules/references/late-schedules.md must stay synced with docs/prompts/late-schedules.md (with github_write adapted to platform_call github/write for group assistants)',
  );
  for (const rule of [
    /# Late scheduled workflow runs/,
    /Recommend once per repository/,
    /cancel-in-progress: false/,
    /queue: max/,
    /recommend it, never push it/i,
  ]) assert.match(lateRef, rule, `automation-rules/references/late-schedules.md missing ${rule}`);

  const schedules = readFile('feishu-schedules-and-events');
  for (const rule of [
    /feishu\/schedules/,
    /always use `run_at` directly/i,
    /Actions Schedule Guard/,
    /scheduled_timers/,
    /feishu\/subscriptions/,
    /33 GitHub and LaunchPad platform\/alert events/i,
    /pull_request_review_comment\.created/,
    /review\.hotspot\.concurrency/,
    /delivery_mode="direct_template"/,
    /delivery_mode="assistant_readonly"/,
    /QuickJS WASM sandbox/i,
    /describe_schema/,
    /preview_dry_run/,
    /feishu\/script_assist/,
  ]) assert.match(schedules, rule, `feishu-schedules-and-events/SKILL.md missing ${rule}`);

  const ghMedia = readFile('feishu-github-and-media');
  for (const rule of [
    /list_message_resources/,
    /media\/import_resource/,
    /view_workspace_image/,
    /media\/attach_resource/,
    /platform-hosted media/i,
    /never.*body\.media/i,
    /!\[Screenshot\]\(resource:<resource_id>\)/,
    /!\[Screenshot\]\(workspace:<path>\)/,
    /\[Recording\]\(resource:<resource_id>\)/,
    /\[Recording\]\(workspace:<path>\)/,
    /Python Pillow or ImageMagick/,
    /latest complete state/i,
    /Set or change assignees when someone here asks for it/,
    /PUT \/pulls\/\{n\}\/merge/,
    /\.github\/workflows\//,
    /write that moves the default branch without a pull request/i,
    /Multi-Issue PR batching/i,
    /Closes #<N>/,
    /Refs #<N>/,
  ]) assert.match(ghMedia, rule, `feishu-github-and-media/SKILL.md missing ${rule}`);
  assert.doesNotMatch(ghMedia, /\]\(https:\/\/\.\.\.\)/, 'feishu-github-and-media must not teach https://... placeholder links refused by planMarkdownMedia');

  const cards = readFile('feishu-cards');
  assert.match(cards, /\{ clear: true \}/);
  assert.match(cards, /reply_to_message_id/);
  assert.match(cards, /feishu\/card/);
  assert.match(cards, /feishu\/reply_target/);
});
