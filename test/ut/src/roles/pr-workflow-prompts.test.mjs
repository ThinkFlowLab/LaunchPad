import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
// Load the group prompt first so store and role fixtures cannot mask circular initialization.
import { groupSystemPrompt } from '../../../../dist/channels/service-prompt.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { resolveRole } from '../../../../dist/roles/definition.js';
import { actionsFailurePrompt } from '../../../../dist/actions/analysis.js';
import { systemInstructions, rolePrompts, acceptanceInstructions } from '../../../../dist/roles/pool.js';
import { pullRequestMediaSchema, commentMediaSchema } from '../../../../dist/github/pull-request-media.js';
import { githubWriteTool, grantedGithubWriteTool, scopedGithubWriteTool, githubWriteInstructions } from '../../../../dist/github/write.js';
import { managementSystemPrompt } from '../../../../dist/management/agent-prompt.js';
import { pushBotBranchTool } from '../../../../dist/github/git-push.js';
import { nominationSchema } from '../../../../dist/roles/catalog.js';
import { continuationContext, developmentContinuationContext } from '../../../../dist/review/continuation.js';
import { milestoneTool } from '../../../../dist/review/progress.js';
import { workspaceProfile } from '../../../../dist/agent/profiles.js';
import { resolveRules } from '../../../../dist/rules/service.js';
import { prReviewRoundNote, updateMessages } from '../../../../dist/tasks/request.js';
import { builtinSkillFiles } from '../../../../dist/roles/builtin-skills.js';
import { consoleTurn, groupTurn } from '../../../fixtures/service-prompt-turns.mjs';

const issueDevPrompt = readFileSync(new URL('../../../../docs/prompts/issue-development.md', import.meta.url), 'utf8');
const managerDispatchPrompt = readFileSync(new URL('../../../../docs/prompts/manager-dispatch.md', import.meta.url), 'utf8');
const feishuGithubMediaSkill = builtinSkillFiles('feishu-github-and-media').find(f => f.path === 'SKILL.md').content;
const managementPrompt = managementSystemPrompt(consoleTurn);
const groupPrompt = groupSystemPrompt({ ...groupTurn, skills: [{ slug: 'feishu-github-and-media' }] });

test('universal bot-owned Issue/PR body maintenance rule is present across all agent prompts and github_write descriptions', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  for (const [label, content] of [
    ['pool.systemInstructions', systemInstructions],
    ['pool.dev', rolePrompts.dev],
    ['pool.manager', rolePrompts.manager],
    ['docs/prompts/issue-development.md', issueDevPrompt],
    ['docs/prompts/manager-dispatch.md', managerDispatchPrompt],
    ['githubWriteTool', githubWriteTool.function.description],
    ['grantedGithubWriteTool', grantedGithubWriteTool.function.description],
    ['scopedGithubWriteTool', scopedGithubWriteTool.function.description],
    ['githubWriteInstructions', githubWriteInstructions('require_request')],
    ['managementSystemPrompt', managementPrompt],
    ['feishu-github-and-media/SKILL.md', feishuGithubMediaSkill],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /latest complete state/i, `${label}: must require keeping bot-owned PR/Issue body updated to latest complete state`);
  }
  assert.match(flat(groupPrompt), /maintaining bot-owned Issue\/PR bodies.*feishu-github-and-media\/SKILL\.md/i);
});

test('media hosting flexibility and unpushed local SHA rules are explicitly documented in runtime prompts and tool schemas', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  for (const [label, content] of [
    ['pool.systemInstructions', systemInstructions],
    ['pool.dev', rolePrompts.dev],
    ['docs/prompts/issue-development.md', issueDevPrompt],
    ['githubWriteTool', githubWriteTool.function.description],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /platform-hosted media/i, `${label}: must state default platform-hosted media`);
    assert.match(normalized, /maintainer(?:'s explicit request| explicitly (?:requests|asks))/i, `${label}: must allow following maintainer explicit media location request`);
    assert.match(normalized, /unpushed local commit SHAs|unpushed local SHAs/i, `${label}: must forbid citing unpushed local commit SHAs`);
  }
  assert.match(flat(pushBotBranchTool.function.description), /unpushed local commit SHAs/i);
  assert.match(flat(pushBotBranchTool.function.description), /confirmed `remote_sha`/i);
  assert.match(flat(managementPrompt), /default to platform-hosted media/i);
  assert.match(flat(feishuGithubMediaSkill), /default, attach screenshots or recordings.*platform-hosted media/i);
  assert.match(flat(groupPrompt), /uploading platform-hosted media.*feishu-github-and-media\/SKILL\.md/i);
});

test('issue-development prompt respects onboarding size and content invariants', () => {
  assert.ok(Buffer.byteLength(issueDevPrompt, 'utf8') <= 16384, 'issue-development.md must stay <= 16384 bytes');
  assert.doesNotMatch(issueDevPrompt, /modify the working tree/i);
  assert.doesNotMatch(issueDevPrompt, /PPMA|ScienceDiscovery|agent-CI-Infra/);
});

test('assignees follow a request or a rule from any instruction in every flow, and the bot\'s own assignment is no claim (#1446)', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const issueReviewPrompt = flat(readFileSync(new URL('../../../../docs/prompts/issue-review.md', import.meta.url), 'utf8'));
  const prReviewPrompt = flat(readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8'));
  // Every holder of github_write learns the route and when to use it, whichever variant of the tool it gets: a request in
  // the body, a comment or a conversation, or a rule in any instruction it follows, no source singled out.
  for (const [label, content] of [
    ['githubWriteTool', githubWriteTool.function.description],
    ['grantedGithubWriteTool', grantedGithubWriteTool.function.description],
    ['scopedGithubWriteTool', scopedGithubWriteTool.function.description],
  ]) {
    assert.ok(content.includes('POST or DELETE /issues/12/assignees {assignees} adds or removes assignees'), `${label}: names the assignee route`);
    assert.ok(content.includes('set or change them when a person asks for it (in the Issue or pull request body, a comment or a conversation), or when an instruction you follow (a role or Manager prompt, project instructions, a platform or repository skill, repository docs) gives a rule that determines the assignee, and cite that request or rule; otherwise leave assignees as they are'), `${label}: says when to assign`);
  }
  // The task variant tells a review or pull_request holder that it may change its own object's assignees.
  assert.ok(grantedGithubWriteTool.function.description.includes("without full github write, calls may change the assignees of this task's own Issue or pull request (POST or DELETE /issues/{n}/assignees)"));
  assert.ok(githubWriteInstructions('disallow').includes("an assignee on a person's request or a rule in an instruction you follow that determines it"));
  // The Manager assigns on a request or a rule it cites, and tells the bot's own assignments from a person's claim; on the
  // REST events route the one who assigned is `assigner`, while `actor` there is the assignee.
  const manager = flat(managerDispatchPrompt);
  for (const phrase of [
    'Set or change assignees on such a request (body or comment) or a rule naming the assignee in any instruction you follow (prompts, project instructions, skills, repository docs), and name it in your reason; else leave them alone.',
    'claiming in a comment counts as claimed, except an assignment the bot made on its own, unasked (`by_bot` in `facts.development.claims.assignees`, else `assigner` (not `actor`) of the latest `assigned` in `/issues/{n}/events`; an unattributed one is a person\'s);',
  ]) assert.ok(manager.includes(phrase), phrase);
  assert.ok(!manager.includes('else the latest `assigned` event in `/issues/{n}/events`'));
  // Assistants follow the same rule (group assistant routes detailed assignee rules to feishu-github-and-media/SKILL.md).
  for (const [label, src, who] of [['feishu-github-and-media/SKILL.md', feishuGithubMediaSkill, 'someone here'], ['management agent', managementPrompt, 'the user']])
    assert.ok(flat(src).includes(`Set or change assignees when ${who} asks for it, when the Issue or PR author or a maintainer asks for it in its body or comments, or when an instruction you follow (your role prompt, the project's instructions, a platform or repository skill, repository docs) gives a rule that determines the assignee; cite that request or rule.`), label);
  assert.match(flat(groupPrompt), /assignees.*feishu-github-and-media\/SKILL\.md/i);
  // Reviews set assignees on the author's or a maintainer's request in the body or a comment, or on a rule, instead of
  // leaving them to a person, and read who made each assignment from their claim facts.
  for (const [label, prompt] of [['issue-review.md', issueReviewPrompt], ['pr-review.md', prReviewPrompt]]) {
    assert.ok(prompt.includes('to assign or unassign someone: follow **Assignees**'), `${label}: the trust rules make the exception`);
    assert.ok(prompt.includes('/issues/{n}/assignees`) when its author or a maintainer asks for it in the'), `${label}: assigns on a request`);
    assert.ok(prompt.includes('or when an instruction you follow (your role prompt, project instructions, a platform or repository skill, the repository\'s contributor docs) gives a rule that determines the assignee'), `${label}: assigns on a rule`);
  }
  assert.ok(!issueReviewPrompt.includes('claim, assign, close'));
  assert.ok(issueReviewPrompt.includes('Never implement, claim, close, merge or push while reviewing'));
  assert.ok(issueReviewPrompt.includes('a person assigned them (an assignment this bot made on its own, `by_bot` with no request from a person in the discussion, is no claim; one it made because a person asked, or one you cannot attribute, is a person\'s)'));
  assert.ok(issueReviewPrompt.includes('(`assigned_by`, null when it could not be read; `by_bot` when this bot made it)'));
  // One-shot Issue review & triage via post_review (labels + remove_labels + non-overwriting assignees).
  assert.match(issueReviewPrompt, /post_review.*remove_labels.*assignees|remove_labels.*assignees.*post_review/i);
  assert.match(issueReviewPrompt, /never overwrite existing assignees/i);
  assert.match(flat(rolePrompts.reviewer), /One-shot Issue triage via `post_review`.*remove_labels.*assignees/i);
  assert.match(flat(rolePrompts.reviewer), /never overwrite existing assignees/i);
  assert.match(flat(rolePrompts.manager), /post_review.*remove_labels.*assignees/i);
  assert.match(manager, /remove_labels.*non-overwriting `assignees`.*post_review/i);
});

test('human-first duplicate PR convergence and Event Dispatch Manager task tools are reflected in prompts', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const prReviewPrompt = readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8');
  const dispatchManagerSrc = readFileSync(new URL('../../../../src/dispatch/manager.ts', import.meta.url), 'utf8');
  for (const [label, content] of [
    ['docs/prompts/manager-dispatch.md', managerDispatchPrompt],
    ['src/dispatch/manager.ts', dispatchManagerSrc],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /issue\.linked_pull_request/, `${label}: must document issue.linked_pull_request handling`);
    assert.match(normalized, /manage_task/, `${label}: must document Event Dispatch Manager manage_task tool`);
    assert.match(normalized, /PATCH \/pulls\/<bot_pr>/, `${label}: must instruct closing duplicate bot PR once verified no net-new changes remain`);
  }
  assert.doesNotMatch(rolePrompts.manager, /## Event dispatch|issue\.linked_pull_request/, 'Task Manager role prompt must remain decoupled from Event dispatch rules');
  for (const [label, content] of [
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /repository_active_work/, `${label}: must document repository_active_work awareness`);
    assert.match(normalized, /overlapping_work/, `${label}: must document post_review.overlapping_work handoff`);
  }
});

test('resolved team role system prompts scope repo doc reading to trusted base checkouts, keep untrusted checkouts data-only, bound PR scope, and check recent commits in actionsFailurePrompt', async t => {
  const flat = text => text.replace(/\s+/g, ' ');
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')", store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");

  for (const roleId of ['dev', 'manager', 'test']) {
    const resolved = await resolveRole(store, 'r', roleId, 'task.request', { persist: false });
    const normalized = flat(resolved.system);
    assert.match(normalized, /trusted base-branch checkout/i, `resolveRole(${roleId}).system: must scope repo doc reading to trusted base-branch checkouts`);
    assert.match(normalized, /AGENTS\.md.*CLAUDE\.md.*CONTRIBUTING\.md/, `resolveRole(${roleId}).system: must direct reading root repository convention docs on trusted checkouts`);
    assert.match(normalized, /\.github\/workflows\//, `resolveRole(${roleId}).system: must direct inspecting relevant CI gate workflows`);
    assert.match(normalized, /untrusted .*platform-supplied trusted base-branch instructions.*untrusted data only/i, `resolveRole(${roleId}).system: must treat untrusted checkout copies as data only and rely on platform-supplied trusted instructions`);
    assert.match(normalized, /narrow local unit test|narrow unit test/i, `resolveRole(${roleId}).system: must warn against skipping required repository gates after only a narrow unit test`);
  }
  const resolvedDev = flat((await resolveRole(store, 'r', 'dev', 'task.request', { persist: false })).system);
  assert.match(resolvedDev, /never fold unassigned sibling Issues or unrelated fixes into the same PR/i);
  assert.match(flat(actionsFailurePrompt), /check recent commits and newer runs on the target branch to verify whether a subsequent commit has already fixed the failure/i);
});

test('Manager, Dev, delivery tools, and continuation prompts consistently enforce PR-Issue linkage without legacy auto-append myths', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const teamSrc = readFileSync(new URL('../../../../src/roles/team.ts', import.meta.url), 'utf8');
  const requestSrc = readFileSync(new URL('../../../../src/tasks/request.ts', import.meta.url), 'utf8');
  const gitPushSrc = readFileSync(new URL('../../../../src/tasks/git-push.ts', import.meta.url), 'utf8');
  const dispatchManagerSrc = readFileSync(new URL('../../../../src/dispatch/manager.ts', import.meta.url), 'utf8');
  const continuation = developmentContinuationContext({ round: 2, pr_number: 42 }, 'a'.repeat(40), false);

  // Task Manager owns PR-Issue linkage: explicit Closes/Fixes vs partial Refs, no omitting, verify before nominate_delivery, preserve on PATCH.
  const manager = flat(rolePrompts.manager);
  assert.match(manager, /PR-Issue linkage \(Manager responsibility\)/);
  assert.match(manager, /control plane does NOT auto-append `Closes #<N>`/i);
  assert.match(manager, /do NOT omit it or instruct `dev` to omit `Closes`\/`Fixes`/i);
  assert.match(manager, /Refs #<N>/);
  assert.match(manager, /verify before `nominate_delivery`.*live PR body contains it/i);
  assert.match(manager, /PATCH \/pulls\/\{n\}.*preserve the existing `Closes #<N>`/i);

  // Every runtime surface across dispatch, dev, tools, and prompts must require Closes/Fixes (or Refs) and PATCH preservation.
  for (const [label, content] of [
    ['pool.dev', rolePrompts.dev],
    ['docs/prompts/issue-development.md', issueDevPrompt],
    ['docs/prompts/manager-dispatch.md', managerDispatchPrompt],
    ['pushBotBranchTool', pushBotBranchTool.function.description],
    ['githubWriteTool', githubWriteTool.function.description],
    ['grantedGithubWriteTool', grantedGithubWriteTool.function.description],
    ['githubWriteInstructions', githubWriteInstructions('require_request')],
    ['nominationSchema.delivery', nominationSchema.properties.delivery.description],
    ['src/roles/team.ts nominate_delivery', teamSrc],
    ['src/tasks/request.ts', requestSrc],
    ['src/tasks/git-push.ts', gitPushSrc],
    ['src/dispatch/manager.ts', dispatchManagerSrc],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /Closes #<N>|Closes #\$\{targetIssueNum\}/, `${label}: must mention Closes #<N>`);
    assert.match(normalized, /Refs #<N>|Refs #\$\{targetIssueNum\}/, `${label}: must distinguish partial work with Refs #<N>`);
    assert.match(normalized, /PATCH \/pulls\/\{n\}|PATCH \/pulls\/\$\{/, `${label}: must mention preserving Issue link on PATCH /pulls/{n}`);
  }

  // System instructions, assistant scoped github_write, and continuation guidance must preserve existing Issue links on PATCH.
  for (const [label, content] of [
    ['pool.systemInstructions', systemInstructions],
    ['scopedGithubWriteTool', scopedGithubWriteTool.function.description],
    ['developmentContinuationContext', continuation.instruction],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /preserving any(?: existing)? .*Closes #<N>.*Fixes #<N>.*Refs #<N>/i, `${label}: must preserve existing Issue links on PATCH`);
  }

  // Assistants still never open pull requests, so scopedGithubWriteTool must not tell them to call POST /pulls.
  assert.doesNotMatch(flat(scopedGithubWriteTool.function.description), /When opening a bot PR via POST \/pulls/);

  // Legacy misleading wording claiming the control plane auto-appends Closes/Fixes or creates PRs via create_pull_request is gone from issue-development.md & milestoneTool.
  assert.doesNotMatch(issueDevPrompt, /\bcreate_pull_request\b/);
  assert.doesNotMatch(issueDevPrompt, /the platform appends the Issue link|no Closes\/Fixes/i);
  assert.doesNotMatch(milestoneTool.function.description, /\bcreate_pull_request\b/);
  assert.match(milestoneTool.function.description, /adds the pull request link to this Issue status comment/);
});

test('UI visual evidence authenticity red lines, independent visual review, and QA visual gatekeeper checks are enforced across prompts and media schemas', async t => {
  const flat = text => text.replace(/\s+/g, ' ');
  const prReviewPrompt = readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8');
  assert.ok(Buffer.byteLength(issueDevPrompt, 'utf8') <= 16384, 'issue-development.md must stay <= 16384 bytes');
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');

  for (const [label, content] of [
    ['pool.systemInstructions', systemInstructions],
    ['pool.dev', rolePrompts.dev],
    ['pool.manager', rolePrompts.manager],
    ['pool.reviewer', rolePrompts.reviewer],
    ['pool.ux', rolePrompts.ux],
    ['pool.qa', acceptanceInstructions],
    ['docs/prompts/issue-development.md', issueDevPrompt],
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pullRequestMediaSchema', pullRequestMediaSchema.description],
    ['commentMediaSchema', commentMediaSchema.description],
    ['githubWriteTool.media', githubWriteTool.function.parameters.properties.media.description],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /renderToStaticMarkup.*file:\/\/\*\.html.*page\.setContent/i, `${label}: must forbid static HTML rendering screenshots`);
    assert.match(normalized, /single-component.*(?:fake outer|hand-written outer) (?:layout )?CSS/i, `${label}: must forbid fake-CSS single-component harnesses`);
    assert.match(normalized, /page\.route.*addStyleTag/i, `${label}: must forbid faking before screenshots via page.route/addStyleTag`);
    assert.match(normalized, /reus(?:e|ed|ing) (?:stale|historical).*screenshots|stale screenshots reused/i, `${label}: must forbid reusing stale PR screenshots`);
    assert.match(normalized, /real `?base`?.*real `?head`?/i, `${label}: must require real base and real head captures`);
    assert.match(normalized, /full-page context.*focused (?:local )?detail/i, `${label}: must require full-page context and focused detail`);
    assert.match(normalized, /human (?:for )?real-device verification|real-device human verification/i, `${label}: must require honest blocker and human real-device verification when real UI cannot run`);
  }

  for (const [label, content] of [
    ['pool.manager', rolePrompts.manager],
    ['pool.reviewer', rolePrompts.reviewer],
    ['pool.ux', rolePrompts.ux],
    ['pool.qa', acceptanceInstructions],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /provenance authenticity/i, `${label}: must require screenshot provenance authenticity audit`);
    assert.match(normalized, /read_task_history.*read_evidence/i, `${label}: must point visual auditors at execution traces/history`);
    assert.match(normalized, /overlap.*occlu|occlu.*clip/i, `${label}: must check for overlapping/occluded/clipped UI elements`);
    assert.match(normalized, /silently hidden(?:\/| or )(?:removed|missing) existing labels/i, `${label}: must catch silently hidden or removed labels/controls`);
  }

  const manager = flat(rolePrompts.manager);
  assert.match(manager, /delegate an independent visual review \(`ux` or explicit visual audit by `reviewer`\)/i);
  assert.match(flat(acceptanceInstructions), /four failure classes/i);
  assert.match(flat(acceptanceInstructions), /never waive fabricated\/distorted UI screenshots or obvious severe visual regressions.*as "style details"/i);
  assert.match(flat(prReviewPrompt), /visible UI layout breakage, occluded\/hidden controls, and fabricated screenshots above are real defects, not style nitpicks/i);

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')", store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");
  for (const roleId of ['manager', 'dev', 'reviewer', 'ux', 'qa']) {
    const resolved = await resolveRole(store, 'r', roleId, 'task.request', { persist: false });
    assert.match(flat(resolved.system), /renderToStaticMarkup.*page\.setContent/i, `resolveRole(${roleId}).system must carry UI screenshot integrity rules`);
  }
});

test('thin prompt bases wire living project cognition, typed issue review routing, graceful skill fallback, and scenario acceptance within 16 KiB budgets (#287)', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const issueReviewRaw = readFileSync(new URL('../../../../docs/prompts/issue-review.md', import.meta.url), 'utf8');
  const prReviewRaw = readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8');
  const issueReview = flat(issueReviewRaw);
  const issueDev = flat(issueDevPrompt);
  const prReview = flat(prReviewRaw);

  for (const [name, raw] of [
    ['issue-review.md', issueReviewRaw],
    ['issue-development.md', issueDevPrompt],
    ['pr-review.md', prReviewRaw],
  ]) {
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 16384, `${name} must remain <= 16384 bytes`);
  }

  // issue-review.md routes by Issue type, locates cognition in LaunchPad Project Knowledge outside the repo,
  // references read_skill + 4 built-in skills, and keeps fallback guidance if unbound.
  for (const pattern of [
    /LaunchPad Project Knowledge/i,
    /outside the Git repository/i,
    /never search inside the repository code directory/i,
    /product-profile\.md.*feature-map\.md.*decisions-and-lessons\.md/,
    /ref:\s*<path>/,
    /Classify Issue type first/i,
    /read_skill/,
    /if a skill is not bound/i,
    /issue-feature-review/,
    /issue-bug-triage/,
    /scenario-acceptance-and-refactor/,
    /project-cognition/,
    /Simple question \/ trivial typo/i,
    /never dump a blank questionnaire/i,
    /never run product questionnaires on bugs/i,
  ]) {
    assert.match(issueReview, pattern, `issue-review.md missing routing/fallback contract: ${pattern}`);
  }

  // issue-development.md and pr-review.md carry LaunchPad Project Knowledge location, user scenarios,
  // 5-second cognitive-tax audit, and managed: -> ref: demotion.
  for (const [label, text] of [['issue-development.md', issueDev], ['pr-review.md', prReview]]) {
    for (const pattern of [
      /LaunchPad Project Knowledge/i,
      /outside the Git repository/i,
      /product-profile\.md.*feature-map\.md.*decisions-and-lessons\.md/,
      /scenario-acceptance-and-refactor/,
      /project-cognition/,
      /5-second/i,
      /managed:.*ref:/i,
    ]) {
      assert.match(text, pattern, `${label} missing cognition/scenario contract: ${pattern}`);
    }
  }

  // Management assistant with project-cognition bound routes LaunchPad Project Knowledge through management_query/management_command, never ../notes/ on disk.
  const mgmtWithCognition = managementSystemPrompt({
    ...consoleTurn,
    skills: [{ slug: 'project-cognition' }],
    nativeServiceSkills: false,
  });
  assert.match(mgmtWithCognition, /read project-cognition\/SKILL\.md via read_skill/);
  assert.match(mgmtWithCognition, /LaunchPad Project Knowledge/);
  assert.match(mgmtWithCognition, /management_query \(`search_knowledge`, `read_knowledge`, `knowledge_versions`\)/);
  assert.match(mgmtWithCognition, /management_command \(`knowledge\.revise`\)/);
  assert.match(mgmtWithCognition, /never search for `\.\.\/notes\/`/i);
  const mgmtNativeCognition = managementSystemPrompt({
    ...consoleTurn,
    skills: [{ slug: 'project-cognition' }],
    nativeServiceSkills: true,
  });
  assert.match(mgmtNativeCognition, /consult the natively loaded project-cognition skill/);
  assert.doesNotMatch(managementPrompt, /project-cognition\/SKILL\.md/);
});

test('high-signal PR and Issue review prompts enforce must-fix threshold, allow scarce non-blocking suggestions, and ban 5-section boilerplate (#290, #458)', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const prReviewPrompt = readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8');
  const issueReviewPrompt = readFileSync(new URL('../../../../docs/prompts/issue-review.md', import.meta.url), 'utf8');
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');
  assert.ok(Buffer.byteLength(issueReviewPrompt, 'utf8') <= 16384, 'issue-review.md must stay <= 16384 bytes');

  for (const [label, content] of [
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /must-fix/i, `${label}: must focus on must-fix defects`);
    assert.match(normalized, /Do not report.*hardening gaps/i, `${label}: must reject defensive hardening-gap nits`);
    assert.match(normalized, /actionable:\s*false/i, `${label}: must empower AI to classify non-blocking suggestions as actionable: false`);
    assert.match(normalized, /2-4 direct sentences/i, `${label}: must require concise 2-4 sentence findings`);
    assert.match(normalized, /Where \/ Problem \/ Conditions \/ Impact \/ Fix/i, `${label}: must explicitly ban the 5-section boilerplate`);
    assert.doesNotMatch(content, /- \*\*Where:\*\*/i, `${label}: must not prescribe the old - **Where:** template`);
    assert.match(normalized, /empty (?:`?findings`? )?list.*1-2/i, `${label}: must instruct brief 1-2 sentence clean PR pass`);
  }
  assert.doesNotMatch(flat(prReviewPrompt), /worth knowing, not worth another round/i);
  assert.doesNotMatch(flat(prReviewPrompt), /non-blocking \(`actionable: false`\) finding/i, 'blocking human-decision findings must not be contradicted as actionable: false');
  assert.match(flat(prReviewPrompt), /human decision.*`actionable: true`/i);
  for (const kind of ['review.pr', 'review.issue']) {
    const profileSystem = flat(workspaceProfile(kind, {}).system);
    assert.match(profileSystem, /actionable=true.*actionable=false/i, `workspaceProfile(${kind}) must distinguish blocking actionable=true from non-blocking actionable=false`);
    assert.match(profileSystem, /do not pad with nitpick floods/i, `workspaceProfile(${kind}) must keep nitpick flood restraint`);
  }
  assert.match(flat(issueReviewPrompt), /do not split minor observations into a pile of low-value `discussion` findings|rather than splitting every minor observation into separate low-value entries/i);
  assert.match(flat(issueReviewPrompt), /single collapsible section without nested details/i);
});

test('PR review prompts, tool schemas, and continuation context empower blocking/non-blocking grading, comment_id thread reuse, and restrained Dismiss review guidance (#458)', async () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const prReviewPrompt = readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8');
  const { postReviewTool } = await import('../../../../dist/review/post-review-input.js');
  const { tools } = await import('../../../../dist/agent/model.js');
  const finishReviewTool = tools({ workspaceWrite: false, completion: 'review' }).find(t => t.function.name === 'finish_review');

  for (const [label, content] of [
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /senior teammate/i, `${label}: must frame judgment like a senior teammate`);
    assert.match(normalized, /actionable:\s*true.*actionable:\s*false/i, `${label}: must explicitly distinguish actionable: true vs actionable: false`);
    assert.match(normalized, /REQUEST_CHANGES.*Check Run|Check Run.*REQUEST_CHANGES/i, `${label}: must note non-blocking suggestions never trigger REQUEST_CHANGES or a failing Check Run`);
    assert.match(normalized, /Independent technical review boundary/i, `${label}: must state independent technical review boundary`);
    assert.match(normalized, /sign-offs.*approval counts.*ADR.*merge ordering/i, `${label}: must forbid blocking on repo-owned sign-offs, approval counts, ADR status, or merge ordering`);
    assert.match(normalized, /neutrally in `summary` only/i, `${label}: must restrict repo process gate notes to neutral summary mentions only`);
    assert.match(normalized, /mixes unrelated features\/topics or is too broad.*recommend splitting it with clear boundaries right in round 1/i, `${label}: must recommend splitting oversized or mixed PRs right in round 1`);
    assert.match(normalized, /bot_inline_comments.*review_comments\.json/i, `${label}: must point reviewer to bot_inline_comments / review_comments.json`);
    assert.match(normalized, /comment_id.*repost|keep the original thread untouched/i, `${label}: must require passing comment_id to avoid reposting duplicate inline comments`);
    assert.match(normalized, /title.*rule_id|rule_id.*title/i, `${label}: must encourage clear title and applicable rule_id on every finding`);
    assert.match(normalized, /Dismiss review/i, `${label}: must allow restrained mention of GitHub native Dismiss review on trade-offs`);
    assert.match(normalized, /canned boilerplate/i, `${label}: must keep Dismiss review mention restrained without boilerplate spam`);
  }
  const reviewProfileSystem = flat(workspaceProfile('review.pr', {}).system);
  assert.match(reviewProfileSystem, /never block \(actionable=true\) on repo-owned process gates.*sign-offs.*approval counts.*ADR.*merge ordering/i);
  assert.match(reviewProfileSystem, /mixes unrelated features or is too broad.*recommend splitting it with clear boundaries right in round 1/i);

  const postProps = postReviewTool.function.parameters.properties.findings.items.properties;
  assert.match(postProps.actionable.description, /blocks merge/i);
  assert.match(postProps.actionable.description, /non-blocking/i);
  assert.match(postProps.comment_id.description, /bot_inline_comments/i);
  assert.match(postProps.comment_id.description, /without|instead of reposting/i);
  assert.match(postProps.title.description, /recommended on every finding/i);
  assert.match(postProps.rule_id.description, /recommended on every finding/i);

  const finishProps = finishReviewTool.function.parameters.properties.findings.items.properties;
  assert.match(finishProps.actionable.description, /non-blocking/i);
  assert.match(finishProps.comment_id.description, /bot_inline_comments/i);

  const prContinuation = continuationContext({ round: 2, previous_result: { reviewed_sha: 'a'.repeat(40) } }, 'a'.repeat(40), true, false);
  assert.match(prContinuation.instruction, /bot_inline_comments/i);
  assert.match(prContinuation.instruction, /numeric comment_id/i);
  assert.match(prContinuation.instruction, /resolved_comments/i);
});

test('PR review, reviewer role, and labels prompts align on developer-assistant perspective, self-contained plain language, deduplication, and finding granularity (#384)', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const prReviewPrompt = readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8');
  const labelsPrompt = readFileSync(new URL('../../../../docs/prompts/labels.md', import.meta.url), 'utf8');
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');
  assert.ok(Buffer.byteLength(labelsPrompt, 'utf8') <= 16384, 'labels.md must stay <= 16384 bytes');

  for (const [label, content] of [
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /developer's assistant/i, `${label}: must adopt a developer's assistant perspective`);
    assert.match(normalized, /first-time reader|opening the comment for the first time/i, `${label}: must require self-contained rounds for first-time readers`);
    assert.match(normalized, /option A.*F3|F3.*veto/i, `${label}: must warn against unexplained shorthand/jargon`);
    assert.match(normalized, /40-char full (?:commit )?SHAs.*GitHub review IDs/i, `${label}: must ban audit noise in summary`);
    assert.match(normalized, /walkthrough\.impact/i, `${label}: must avoid repeating action items across summary/human_action/walkthrough.impact`);
    assert.match(normalized, /split independent blockers.*different owners/i, `${label}: must split independent blockers by owner/nature`);
    assert.match(normalized, /comment_id.*partially resolved.*title.*human_action/i, `${label}: must narrow carried title and human_action to remaining unresolved items`);
    assert.match(normalized, /do not output a forced English `Earlier findings:` prefix|no forced English `Earlier findings:`/i, `${label}: must not prescribe forced English Earlier findings prefix`);
    assert.doesNotMatch(normalized, /`F3: fixed/i, `${label}: must remove legacy F3: fixed summary format`);
  }

  const normalizedLabels = flat(labelsPrompt);
  assert.match(normalizedLabels, /Do \*\*not\*\* append a `Labels: \.\.\.` line/i, 'labels.md must stop forcing Labels: line in review summary');
  assert.doesNotMatch(labelsPrompt, /^Labels: type\/bug/m, 'labels.md must remove legacy Labels: example block');
  assert.doesNotMatch(labelsPrompt, /write "no discussion label in this repository"/i, 'labels.md must not force an English boilerplate phrase in summary');
});

test('PR review prompt and reviewer instructions enforce verify-dont-trust rebuttals, same-commit resolution, and trusted_participants human final authority (#389)', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const prReviewPrompt = readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8');
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');

  for (const [label, content] of [
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /verify, don't trust/i, `${label}: must require verifying author rebuttals against code/tests`);
    assert.match(normalized, /resolved_comments.*same commit|same-commit/i, `${label}: must document same-commit thread resolution via resolved_comments`);
    assert.match(normalized, /trusted_participants\.json/i, `${label}: must reference control-plane trusted_participants.json`);
    assert.match(normalized, /waived_findings/i, `${label}: must cover prior waived_findings context`);
    assert.match(normalized, /author_association.*CODEOWNERS|CODEOWNERS.*author_association/i, `${label}: must reject untrusted author_association and PR checkout CODEOWNERS`);
    assert.match(normalized, /one specific colleague/i, `${label}: must forbid locking approval to a single specific colleague`);
  }
  assert.match(flat(prReviewPrompt), /same-head `APPROVED` review signing off human-decision blockers/i);
});

test('PR review prompts, reviewer role, continuation context, and task request enforce first-round full sweep and follow-up convergence without drip-feeding (#430)', async t => {
  const flat = text => text.replace(/\s+/g, ' ');
  const prReviewPrompt = resolveRules({}, {}).files.find(file => file.path === '.bot/rules/pr-review.md')?.effective ?? '';
  assert.ok(prReviewPrompt.length > 0, 'resolveRules must load docs/prompts/pr-review.md');
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');

  // Keep model-facing prose in pr-review.md consistent English (mermaid node labels are for the console reading view).
  const prReviewProse = prReviewPrompt.replace(/```mermaid[\s\S]*?```/g, '');
  assert.equal(/[\u4e00-\u9fff]/.test(prReviewProse), false, 'docs/prompts/pr-review.md model prose must stay consistent English');

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')", store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");
  const resolvedReviewer = await resolveRole(store, 'r', 'reviewer', 'task.request', { persist: false });

  for (const [label, content] of [
    ['resolveRules(.bot/rules/pr-review.md)', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
    ['resolveRole(reviewer).system', resolvedReviewer.system],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /first-round full sweep/i, `${label}: must require a first-round full sweep`);
    assert.match(normalized, /entire diff.*linked Issues.*trusted base-branch.*evidence/i, `${label}: must check full diff, linked Issues, trusted rules, and submitted evidence together`);
    assert.match(normalized, /negative\/counterexample/i, `${label}: must check for missing negative/counterexample tests`);
    assert.match(normalized, /safe-area\/overlap/i, `${label}: must check UI screenshots/recordings for layout/safe-area/overlap defects`);
    assert.match(normalized, /surface every discoverable `must-fix` defect and missing-evidence blocker together in round 1/i, `${label}: must require surfacing all blockers together in round 1`);
    assert.match(normalized, /1[–-]2 most obvious issues/i, `${label}: must warn against stopping after 1-2 obvious issues`);
    assert.match(normalized, /rigid fill-in-the-blank template/i, `${label}: must avoid forcing a rigid fill-in-the-blank template`);
    assert.match(normalized, /prioritize verifying and closing each blocker raised in the prior round first/i, `${label}: must prioritize verifying and closing prior blockers on follow-up rounds`);
    assert.match(normalized, /do not re-litigate or nitpick untouched older code or evidence across rounds/i, `${label}: must forbid nitpicking untouched older code across rounds`);
    assert.match(normalized, /acknowledge\/apologize for the oversight and surface every remaining missed blocker at once/i, `${label}: must require acknowledging missed high-severity defects and surfacing remaining blockers at once`);
    assert.match(normalized, /drip-feeding/i, `${label}: must explicitly warn against drip-feeding blockers across rounds`);
  }

  // Legacy/workspace PR profile carries the same round-1 sweep and follow-up convergence rules.
  const reviewProfile = flat(workspaceProfile('review.pr', {}).system);
  assert.match(reviewProfile, /first review of a pull request.*full diff.*linked Issues.*submitted evidence/i);
  assert.match(reviewProfile, /without drip-feeding.*follow-up rounds.*prioritize verifying and closing prior blockers/i);

  // Follow-up PR continuation context reinforces convergence and no drip-feeding; Issue continuation omits PR-commit wording.
  const prContinuation = continuationContext({ round: 2, previous_result: { reviewed_sha: 'a'.repeat(40) } }, 'b'.repeat(40), true, false);
  assert.match(prContinuation.instruction, /Prioritize verifying and closing each blocker raised in the prior round first/i);
  assert.match(prContinuation.instruction, /do not re-litigate or nitpick untouched older code or evidence across rounds/i);
  assert.match(prContinuation.instruction, /acknowledge\/apologize for the oversight.*drip-feeding/i);

  const issueContinuation = continuationContext({ round: 2, previous_result: {} }, 'b'.repeat(40), false, false);
  assert.doesNotMatch(issueContinuation.instruction, /untouched older code/i);

  // Runtime request note builders carry round-aware PR review guidance and mid-run head-change convergence.
  const round1Note = prReviewRoundNote(1);
  const round2Note = prReviewRoundNote(2);
  const [headChangedMsg] = updateMessages(
    [{ reason: 'pull_request_head_changed', previous_head: 'a'.repeat(40), current_head: 'b'.repeat(40) }],
    { number: 7 },
    'b'.repeat(40),
  );
  const headChangedPayload = JSON.parse(headChangedMsg);
  assert.match(round1Note, /first review round of this pull request.*complete diff.*linked Issues.*negative\/counterexample.*safe-area\/overlap/i);
  assert.match(round1Note, /first review round of this pull request.*mixes unrelated features or is too broad.*recommend splitting it with clear boundaries right in round 1/i);
  assert.match(round2Note, /follow-up review round 2.*prioritize verifying and closing each blocker raised in the prior round first/i);
  assert.match(headChangedPayload.instruction, /verify each earlier blocking finding against the new head first.*without re-litigating untouched older code.*drip-feeding/i);
});

test('PR review prompts, reviewer role, continuation context, and task request builders scope base-branch merges, avoid re-running CI-covered suites (running or passed), and batch parallel read-only calls (#491, #519)', async t => {
  const flat = text => text.replace(/\s+/g, ' ');
  const loadedRule = resolveRules({}, {}).files.find(file => file.path === '.bot/rules/pr-review.md');
  assert.equal(loadedRule?.source, 'builtin');
  const prReviewPrompt = loadedRule?.effective ?? '';
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');

  const prReviewProse = prReviewPrompt.replace(/```mermaid[\s\S]*?```/g, '');
  assert.equal(/[\u4e00-\u9fff]/.test(prReviewProse), false, 'docs/prompts/pr-review.md model prose must stay consistent English');

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')", store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");
  const resolvedReviewer = await resolveRole(store, 'r', 'reviewer', 'task.request', { persist: false });

  for (const [label, content] of [
    ['resolveRules(.bot/rules/pr-review.md)', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
    ['resolveRole(reviewer).system', resolvedReviewer.system],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /only merge or rebase the base branch.*resolve merge conflicts.*conflict-resolution files.*replayed changes.*affected call sites/i, `${label}: must scope pure base-branch merge/conflict commits to conflict surface and affected call sites`);
    assert.match(normalized, /do not re-scan unaffected older files or re-run full test suites for unchanged modules/i, `${label}: must forbid re-scanning unaffected older files or re-running full suites for unchanged modules`);
    assert.match(normalized, /repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed.*do NOT run those full suites locally/i, `${label}: must skip full repo-wide CI-covered suites whether CI is running or passed`);
    assert.match(normalized, /only run relevant targeted test files or narrow reproduction checks when needed.*verifying this round's specific changes.*reproducing suspected defects.*missing negative\/counterexample cases.*CI does not cover or failed/i, `${label}: must allow and focus local runs on relevant targeted tests, suspected defects, negative cases, or uncovered/failed CI checks`);
    assert.match(normalized, /verify disputed claims and UI screenshot authenticity rigorously/i, `${label}: must preserve claim and UI screenshot verification rigor`);
    assert.match(normalized, /batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i, `${label}: must guide parallel batching of independent read-only exploration calls`);
  }

  // Legacy/workspace PR profile carries the same incremental merge-conflict, CI-gate-aware testing, and parallel read-only guidance.
  const reviewProfile = flat(workspaceProfile('review.pr', {}).system);
  assert.match(reviewProfile, /only merge or rebase the base branch or resolve merge conflicts.*conflict-resolution files.*affected call sites.*unchanged modules/i);
  assert.match(reviewProfile, /repository-wide test, lint, typecheck, build, or E2E suites are already covered by official CI on this head \(whether CI is still running or has already passed\), do NOT run those full suites locally/i);
  assert.match(reviewProfile, /batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);

  // Moved-head PR continuation includes changed_since merge/conflict scoping, CI-gate-aware testing, and parallel read-only calls.
  const movedPrContinuation = continuationContext({ round: 2, previous_result: { reviewed_sha: 'a'.repeat(40) } }, 'b'.repeat(40), true, false);
  assert.ok(movedPrContinuation.changed_since, 'moved PR continuation must include changed_since');
  assert.match(movedPrContinuation.instruction, /new commits in changed_since only merge or rebase the base branch.*resolve merge conflicts.*conflict-resolution files.*affected call sites.*open prior blockers/i);
  assert.match(movedPrContinuation.instruction, /do not re-scan unaffected older files or re-run full test suites for unchanged modules/i);
  assert.match(movedPrContinuation.instruction, /repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed.*do NOT run those full suites locally.*only run relevant targeted test files or narrow reproduction checks when needed/i);
  assert.match(movedPrContinuation.instruction, /batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);

  // Same-head PR continuation omits changed_since wording while keeping CI-gate-aware targeted local testing and parallel read-only calls.
  const sameHeadPrContinuation = continuationContext({ round: 2, previous_result: { reviewed_sha: 'a'.repeat(40) } }, 'a'.repeat(40), true, false);
  assert.equal(sameHeadPrContinuation.changed_since, undefined);
  assert.doesNotMatch(sameHeadPrContinuation.instruction, /changed_since/i);
  assert.match(sameHeadPrContinuation.instruction, /repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed.*do NOT run those full suites locally/i);
  assert.match(sameHeadPrContinuation.instruction, /batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);

  // Issue continuation omits PR-only merge-conflict and CI-suite wording.
  const issueContinuation = continuationContext({ round: 2, previous_result: {} }, 'b'.repeat(40), false, false);
  assert.doesNotMatch(issueContinuation.instruction, /merge or rebase the base branch/i);
  assert.doesNotMatch(issueContinuation.instruction, /official CI/i);

  // Exported runtime builders assemble round-1 CI/parallel guidance, round-2+ merge/conflict scoping, and mid-run head-change instructions.
  const round1Note = prReviewRoundNote(1);
  assert.match(round1Note, /first review round of this pull request.*repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed.*do NOT run those full suites locally.*only run relevant targeted test files or narrow reproduction checks when needed/i);
  assert.match(round1Note, /batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);
  assert.doesNotMatch(round1Note, /only merge or rebase the base branch/i);

  const round3Note = prReviewRoundNote(3);
  assert.match(round3Note, /follow-up review round 3.*only merge or rebase the base branch.*resolve merge conflicts.*conflict-resolution files.*unchanged modules.*repository-wide test, lint, typecheck, build, or E2E suites.*covered by official CI on this head.*still running or has already passed/i);
  assert.match(round3Note, /batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);

  const [headChangedMsg, commentMsg] = updateMessages(
    [
      { reason: 'pull_request_head_changed', previous_head: 'a'.repeat(40), current_head: 'b'.repeat(40) },
      { reason: 'comment', actor: 'alice', body: 'Please re-check' },
    ],
    { number: 7 },
    'b'.repeat(40),
  );
  const headChangedPayload = JSON.parse(headChangedMsg);
  const commentPayload = JSON.parse(commentMsg);
  assert.match(headChangedPayload.instruction, /verify each earlier blocking finding against the new head first.*only merge or rebase the base branch or resolve merge conflicts.*repository-wide test, lint, typecheck, build, or E2E suites are already covered by official CI on this head \(whether CI is still running or has already passed\), do NOT run those full suites locally.*batch independent read-only tool calls \(file reads, searches, git inspection, and GitHub read queries\) in parallel in a single turn/i);
  assert.doesNotMatch(commentPayload.instruction, /only merge or rebase the base branch/i);
});

test('PR review prompts, reviewer role, continuation context, and task request notes establish same-reviewer chronological APPROVED authority and a high bar against flipping already-passed same-head PRs (#510)', async t => {
  const flat = text => text.replace(/\s+/g, ' ');
  const loadedRule = resolveRules({}, {}).files.find(file => file.path === '.bot/rules/pr-review.md');
  assert.equal(loadedRule?.source, 'builtin');
  const prReviewPrompt = loadedRule?.effective ?? '';
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');

  const prReviewProse = prReviewPrompt.replace(/```mermaid[\s\S]*?```/g, '');
  assert.equal(/[\u4e00-\u9fff]/.test(prReviewProse), false, 'docs/prompts/pr-review.md model prose must stay consistent English');

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')", store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");
  const resolvedReviewer = await resolveRole(store, 'r', 'reviewer', 'task.request', { persist: false });

  for (const [label, content] of [
    ['resolveRules(.bot/rules/pr-review.md)', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
    ['resolveRole(reviewer).system', resolvedReviewer.system],
    ['workspaceProfile(review.pr)', workspaceProfile('review.pr', {}).system],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /later same-head `?APPROVED`?.*(?:same verified maintainer|matching Code Owner).*supersed(?:e|es|ing) their own earlier `?COMMENTED`?.*\*?-bot/i, `${label}: must establish same-reviewer later APPROVED chronological authority over earlier COMMENTED/*-bot remarks`);
    assert.match(normalized, /already passed.*unchanged code.*(?:maintainer approval|downstream gates).*never flip.*other reviewers' ordinary comments.*missing edge(?:-case unit)? tests \(`?medium`?\).*deferrable optimizations/i, `${label}: must set a high bar against flipping already-passed same-head PRs over ordinary comments or medium test gaps`);
    assert.match(normalized, /genuinely missed, unwaived `?high`?(?:-severity hard)? defect.*security.*data loss\/corruption.*deterministic crash.*core (?:functional )?breakage/i, `${label}: must limit same-head passed flips strictly to missed unwaived high-severity hard defects`);
  }

  // Same-head PR continuation includes both chronological APPROVED authority and unchanged-code already-passed flip bar.
  const sameHeadPr = continuationContext({ round: 2, previous_result: { reviewed_sha: 'a'.repeat(40) } }, 'a'.repeat(40), true, false);
  assert.match(sameHeadPr.instruction, /later same-head APPROVED review.*same verified maintainer or matching Code Owner.*superseding their own earlier COMMENTED.*\*?-bot/i);
  assert.match(sameHeadPr.instruction, /already passed cleanly with unchanged code.*never flip it back to blocking over other reviewers' ordinary comments.*missing edge-case unit tests \(medium\).*deferrable optimizations/i);
  assert.match(sameHeadPr.instruction, /genuinely missed, unwaived high-severity hard defect.*security.*data loss\/corruption.*deterministic crash.*core breakage/i);

  // Moved-head PR continuation keeps chronological APPROVED authority while omitting unchanged-code flip wording.
  const movedHeadPr = continuationContext({ round: 2, previous_result: { reviewed_sha: 'a'.repeat(40) } }, 'b'.repeat(40), true, false);
  assert.match(movedHeadPr.instruction, /later same-head APPROVED review.*superseding their own earlier COMMENTED/i);
  assert.doesNotMatch(movedHeadPr.instruction, /already passed cleanly with unchanged code/i);

  // Issue continuation omits PR-only chronological APPROVED and passed-head wording.
  const issueCont = continuationContext({ round: 2, previous_result: {} }, 'a'.repeat(40), false, false);
  assert.doesNotMatch(issueCont.instruction, /later same-head APPROVED/i);
  assert.doesNotMatch(issueCont.instruction, /already passed cleanly with unchanged code/i);

  // Round-aware PR review guidance keeps round 1 focused on chronological authority and round 2+ on both rules.
  const round1Note = prReviewRoundNote(1);
  assert.match(round1Note, /later same-head APPROVED review.*superseding their own earlier COMMENTED/i);
  assert.doesNotMatch(round1Note, /already passed cleanly with unchanged code/i);

  const round2Note = prReviewRoundNote(2);
  assert.match(round2Note, /later same-head APPROVED review.*superseding their own earlier COMMENTED/i);
  assert.match(round2Note, /already passed cleanly with unchanged code.*never flip it back to blocking over other reviewers' ordinary comments.*missing edge-case unit tests \(medium\)/i);
});

test('multi-issue cohesive PR batching guidance is shared across management/group assistants, tool catalogs, and dev/review/dispatch prompts (#536)', async t => {
  const flat = text => text.replace(/\s+/g, ' ');
  const { commands } = await import('../../../../dist/management/catalog.js');
  const { serviceTools } = await import('../../../../dist/channels/service-tool-catalog.js');
  const { AGENT_TOOL_CATALOG } = await import('../../../../dist/agent-api/catalog.js');
  const { multiIssueBatchingGuidance } = await import('../../../../dist/tasks/guidance.js');

  // 1. Shared single source of truth in src/tasks/guidance.ts stays consistent English.
  const sharedGuidance = multiIssueBatchingGuidance('management_command task.create');
  assert.equal(/[\u4e00-\u9fff]/.test(sharedGuidance), false, 'multiIssueBatchingGuidance must stay consistent English');

  // 2. Management assistant (normal turn) keeps the full batching guidance inline, while the slimmed delegating Feishu
  //    group assistant routes multi-Issue batching to feishu-github-and-media/SKILL.md (which retains the full contract);
  //    strict read-only event subscriptions and non-delegating read-only groups omit it.
  const delegatingGroupPrompt = groupSystemPrompt({
    ...groupTurn,
    granted: { ...groupTurn.granted, delegation: 'allow' },
    skills: [{ slug: 'feishu-github-and-media' }],
  });
  const readOnlyMgmtPrompt = managementSystemPrompt({ ...consoleTurn, eventSubscription: true });
  const readOnlyGroupPrompt = groupSystemPrompt({
    ...groupTurn,
    granted: { ...groupTurn.granted, delegation: 'allow' },
    eventSubscription: true,
    skills: [{ slug: 'feishu-github-and-media' }],
  });
  const nonDelegatingReadOnlyGroup = groupSystemPrompt({
    ...groupTurn,
    granted: { github_write: 'read' },
    skills: [{ slug: 'feishu-github-and-media' }],
  });

  for (const [label, content, expectedTool] of [
    ['managementSystemPrompt', managementPrompt, 'management_command task.create'],
    ['feishu-github-and-media/SKILL.md', feishuGithubMediaSkill, 'create_project_task'],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /Multi-Issue PR batching/i, `${label}: must include multi-Issue PR batching section`);
    assert.match(normalized, /do NOT force batching for routine single-Issue work, independent features, or unrelated bugs/i, `${label}: must not force batching for routine single-Issue work`);
    assert.match(normalized, /target:\s*\{\s*type:\s*"issue",\s*number\s*\}/i, `${label}: must preserve 1:1 target binding for routine single Issues`);
    assert.match(normalized, /group them by module or shared files into a few cohesive development tasks/i, `${label}: must group closely related small Issues by module or shared files`);
    assert.match(normalized, /Closes #<N>`? \/ `?Fixes #<N>`? for every resolved Issue.*Refs #<N>/i, `${label}: must require explicit Closes/Fixes per resolved Issue and Refs for partial work`);
    assert.match(normalized, /Never bundle unrelated subsystems or high-risk large changes into a giant PR/i, `${label}: must forbid bundling unrelated or high-risk changes into giant PRs`);
    assert.match(normalized, /exceed roughly 5 parallel PRs.*confirmation/i, `${label}: must guide confirming grouping when 1:1 fan-out exceeds ~5 parallel PRs`);
    assert.match(normalized, /omit the single-Issue `?target`?.*request`?, `?contract\.goal`?, `?contract\.scope`?, and `?contract\.criteria/i, `${label}: must instruct omitting single-Issue target and listing all Issue details in request/contract`);
    assert.ok(normalized.includes(expectedTool), `${label}: must name ${expectedTool}`);
  }
  assert.match(flat(delegatingGroupPrompt), /batching closely related multi-Issue PRs via create_project_task.*feishu-github-and-media\/SKILL\.md/i);
  assert.doesNotMatch(readOnlyMgmtPrompt, /Multi-Issue PR batching/i, 'read-only management event subscription must omit task batching instructions');
  assert.doesNotMatch(nonDelegatingReadOnlyGroup, /feishu-github-and-media\/SKILL\.md|Multi-Issue PR batching/i, 'non-delegating read-only group assistant must omit write/batching routing');
  assert.doesNotMatch(readOnlyGroupPrompt, /feishu-github-and-media\/SKILL\.md|Multi-Issue PR batching/i, 'read-only group event subscription must omit task batching instructions');

  // 3. Task creation tool catalogs all document omitting target for cohesive multi-Issue PRs.
  assert.match(commands['task.create'].description, /多个相关 Issue.*省略 target.*Closes #<N>/);
  const groupCreateTaskTool = serviceTools.find(tool => tool.function.name === 'create_project_task');
  assert.ok(groupCreateTaskTool, 'create_project_task must exist in group service tool catalog');
  assert.match(flat(groupCreateTaskTool.function.description), /multiple closely related Issues into one cohesive PR, omit target.*Closes #<N>/i);
  const agentCreateTaskTool = AGENT_TOOL_CATALOG.find(tool => tool.name === 'task_create');
  assert.ok(agentCreateTaskTool, 'task_create must exist in Agent API tool catalog');
  assert.match(flat(agentCreateTaskTool.description), /omit target.*multiple closely related Issues.*Closes #<N>/i);

  // 4. Development & delivery prompts align on listing one Closes #<N> / Fixes #<N> per resolved Issue and preserving all links on PATCH /pulls/{n}.
  const requestSrc = readFileSync(new URL('../../../../src/tasks/request.ts', import.meta.url), 'utf8');
  const deliveryContextSrc = readFileSync(new URL('../../../../src/tasks/delivery-context.ts', import.meta.url), 'utf8');
  const gitPushSrc = readFileSync(new URL('../../../../src/tasks/git-push.ts', import.meta.url), 'utf8');
  const dispatchManagerSrc = readFileSync(new URL('../../../../src/dispatch/manager.ts', import.meta.url), 'utf8');

  for (const [label, content] of [
    ['docs/prompts/issue-development.md', issueDevPrompt],
    ['pool.dev', rolePrompts.dev],
    ['pool.manager', rolePrompts.manager],
    ['src/tasks/request.ts', requestSrc],
    ['src/tasks/delivery-context.ts', deliveryContextSrc],
    ['src/tasks/git-push.ts', gitPushSrc],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /multiple related Issues/i, `${label}: must cover cohesive PRs resolving multiple related Issues`);
    assert.match(normalized, /Closes #<N>.*Fixes #<N>|Closes #<N>.*or.*Fixes #<N>/i, `${label}: must mention Closes #<N> / Fixes #<N>`);
    assert.match(normalized, /PATCH \/pulls\/\{n\}/i, `${label}: must preserve all Issue links on PATCH /pulls/{n}`);
  }
  assert.match(flat(dispatchManagerSrc), /one or more Issues.*Closes #<N> \/ Fixes #<N> for every resolved Issue.*PATCH \/pulls\/\{n\}/i);
  assert.match(flat(dispatchManagerSrc), /omit object_number when checking for target-less multi-issue development tasks.*read_project_task/i);
  assert.match(flat(dispatchManagerSrc), /call list_project_tasks with status:"active" and NO object_number filter.*read_project_task.*github_read \(path: "\/pulls\?state=open"\)/i);

  // 5. PR review prompts accept cohesive multi-issue PRs in the same module/shared files without demanding forced splits.
  const prReviewPrompt = resolveRules({}, {}).files.find(file => file.path === '.bot/rules/pr-review.md')?.effective ?? '';
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');
  assert.ok(Buffer.byteLength(issueDevPrompt, 'utf8') <= 16384, 'issue-development.md must stay <= 16384 bytes');
  assert.ok(Buffer.byteLength(managerDispatchPrompt, 'utf8') <= 16384, 'manager-dispatch.md must stay <= 16384 bytes');
  assert.equal(/[\u4e00-\u9fff]/.test(prReviewPrompt.replace(/```mermaid[\s\S]*?```/g, '')), false, 'pr-review.md prose must stay consistent English');

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')", store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");
  const resolvedReviewer = await resolveRole(store, 'r', 'reviewer', 'task.request', { persist: false });

  for (const [label, content] of [
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
    ['resolveRole(reviewer).system', resolvedReviewer.system],
    ['workspaceProfile(review.pr)', workspaceProfile('review.pr', {}).system],
    ['prReviewRoundNote(1)', prReviewRoundNote(1)],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /cohesive PR.*multiple (?:tightly|closely) related Issues in the same module or shared files/i, `${label}: must recognize cohesive multi-Issue PRs in same module/shared files`);
    assert.match(normalized, /do not reject or demand splitting solely because one PR links multiple Issues/i, `${label}: must forbid rejecting or demanding split solely for multiple linked Issues`);
    assert.match(normalized, /verify (?:that )?every claimed `?Closes #<N>`? \/ `?Fixes #<N>`? Issue is actually satisfied/i, `${label}: must verify every claimed closed Issue is satisfied`);
  }
});

test('PR review prompts, continuation context, reviewer role, and post_review schema forbid duplicating peer inline comments while holding the gate only for unblocked verified high defects (#546)', async t => {
  const flat = text => text.replace(/\s+/g, ' ');
  const { postReviewTool } = await import('../../../../dist/review/post-review-input.js');
  const loadedRule = resolveRules({}, {}).files.find(file => file.path === '.bot/rules/pr-review.md');
  assert.equal(loadedRule?.source, 'builtin');
  const prReviewPrompt = loadedRule?.effective ?? '';
  assert.ok(Buffer.byteLength(prReviewPrompt, 'utf8') <= 16384, 'pr-review.md must stay <= 16384 bytes');
  assert.equal(/[\u4e00-\u9fff]/.test(prReviewPrompt.replace(/```mermaid[\s\S]*?```/g, '')), false, 'pr-review.md prose must stay consistent English');

  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  await seed(store, "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')", store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  await seed(store, "INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");
  const resolvedReviewer = await resolveRole(store, 'r', 'reviewer', 'task.request', { persist: false });

  for (const [label, content] of [
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
    ['resolveRole(reviewer).system', resolvedReviewer.system],
    ['workspaceProfile(review.pr)', workspaceProfile('review.pr', {}).system],
    ['prReviewRoundNote(1)', prReviewRoundNote(1)],
    ['prReviewRoundNote(2)', prReviewRoundNote(2)],
    ['continuationContext(pr, sameHead)', continuationContext({ round: 2, previous_result: { reviewed_sha: 'a'.repeat(40) } }, 'a'.repeat(40), true, false).instruction],
    ['continuationContext(pr, movedHead)', continuationContext({ round: 2, previous_result: { reviewed_sha: 'a'.repeat(40) } }, 'b'.repeat(40), true, false).instruction],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /never copy issues already raised by (?:another reviewer|other reviewers).*\*?-bot.*new `?format: "inline"`? comments/i, `${label}: must forbid copying peer reviewer issues into new inline comments`);
    assert.match(normalized, /reserve (?:`?format: "inline"`?|inline comments) (?:solely|strictly) for (?:code )?defects LaunchPad (?:found|discovered) independently/i, `${label}: must reserve inline comments for LaunchPad independent defects`);
    assert.match(normalized, /REQUEST_CHANGES.*medium.*low.*do not duplicate|do not duplicate blockers when a peer already submitted REQUEST_CHANGES or only raised medium\/low suggestions/i, `${label}: must not duplicate blockers when peer already sent REQUEST_CHANGES or only raised medium/low suggestions`);
    assert.match(normalized, /COMMENTED.*(?:verif(?:y|ies|ied|ication)|confirms).*unfixed.*unwaived `?high`?.*hold `?launchpad\/code-review`?.*`?verdict: "veto"`?.*consolidated `?format: "discussion"`? `?actionable: true`?/i, `${label}: must hold merge gate only for unblocked peer COMMENTED verified high defects via veto or one consolidated discussion item`);
    assert.match(normalized, /credit(?:ing)? the source reviewer.*(?:original review link|link(?:ing)?(?: to)? their(?: original)? review)/i, `${label}: must attribute source reviewer and link their review in summary`);
  }

  // Issue continuation omits PR-only peer-review inline deduplication wording.
  const issueCont = continuationContext({ round: 2, previous_result: {} }, 'a'.repeat(40), false, false);
  assert.doesNotMatch(issueCont.instruction, /never copy issues already raised by other reviewers/i);

  // post_review verdict tool description documents holding the merge gate without duplicating inline comments.
  assert.match(flat(postReviewTool.function.parameters.properties.verdict.description), /holding the merge gate.*peer-raised defect without duplicating inline comments/i);

  // Guard against trimming away trust-boundary clauses in docs/prompts/pr-review.md.
  const flatPrReview = flat(prReviewPrompt);
  assert.match(flatPrReview, /Never run newly added PR scripts\/binaries/i);
  assert.match(flatPrReview, /never turning repo-owned process gates into blockers or trusting PR-edited gate rules/i);
});
