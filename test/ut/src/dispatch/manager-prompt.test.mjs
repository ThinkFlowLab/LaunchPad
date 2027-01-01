// #1123: the built-in Manager prompt is six scenario chapters, each one sentence, one flowchart and three to five
// boundary rules, so the console's reading view shows how the bot works and the assistant can redraw one chapter at a
// time. The rules the Manager already followed must survive the regrouping word for word where something quotes them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const text = readFileSync(new URL('../../../../docs/prompts/manager-dispatch.md', import.meta.url), 'utf8');
const chapters = text.split(/^## /m).slice(1).map(chunk => {
  const [title, ...rest] = chunk.split('\n'), body = rest.join('\n').split(/^### /m)[0];
  return { title, body, blocks: body.match(/^```mermaid\n[\s\S]*?^```$/gm) ?? [], rules: body.match(/^- /gm)?.length ?? 0 };
});

test('the built-in Manager prompt is six scenario chapters of one sentence, one flowchart and three to five rules', () => {
  assert.match(text, /^# Event dispatch\n/);
  assert.deepEqual(chapters.map(chapter => chapter.title), [
    '1. Repository Q&A and research（代码仓问答与调研）',
    '2. Issue and PR daily management（Issue/PR 日常管理）',
    '3. Issue and PR review（Issue/PR 检视）',
    '4. Feature development and bug fixes（特性开发与缺陷修复）',
    '5. Branch and PR testing（分支/PR 自主测试）',
    '6. CI failures and scheduled checks（CI 失败与定时主动发现）',
  ]);
  for (const chapter of chapters) {
    const lead = chapter.body.trim().split('\n\n')[0];
    assert.match(lead, /^[A-Z][^\n]*\.$/, chapter.title + ': opens with one sentence');
    assert.equal(lead.split(/\.\s/).length, 1, chapter.title + ': the capability is a single sentence');
    assert.equal(chapter.blocks.length, 1, chapter.title + ': one flowchart');
    assert.match(chapter.blocks[0], /^```mermaid\nflowchart TD\n/, chapter.title);
    assert.ok(chapter.rules >= 3 && chapter.rules <= 5, `${chapter.title}: ${chapter.rules} rules`);
  }
});

test('the regrouped prompt keeps the rules other code and older tasks rely on', () => {
  const flat = text.replace(/\s+/g, ' ');
  // A project_rule basis quotes this sentence exactly; tasks started on it name it in their basis.
  assert.match(flat, /This is a project rule: The bot may develop an Issue on its own when the latest published review concludes ready_for_development, confirmed the problem, recommends a bounded change that is clearly better than the alternatives, leaves no question for a person and finds no conflict with an existing feature, and nobody else has claimed the Issue\./);
  assert.match(text, /^### Starting development$/m);
  for (const rule of [
    "Merging follows the project's auto-merge policy in the fixed tool rules",
    "`dev` never merges the pull request it delivers",
    'choose only labels that already exist in the repository, never create, rename or invent one',
    'A standing rule never starts development.',
    "The bot's own pull requests and its own pushes do not come here",
    'when someone else has claimed the Issue (unless handed over by label or maintainer request)',
    'when another review bot keeps asking after the bot already revised for it and no person joined, answer it instead of revising again',
    'respect `file_issues` on scheduled checks',
  ]) assert.ok(flat.includes(rule), rule);
  assert.ok(!text.includes('register_rule'), 'external event dispatch prompt must not reference retired register_rule tool');
});

test('every pull_request development goes to the Task Manager team and open bot PRs continue the same task across rounds (#1250, #1331)', () => {
  const flat = text.replace(/\s+/g, ' ');
  assert.ok(flat.includes("Every `pull_request` development task goes to the Task Manager's team: `create_task` without `role`, and the Task Manager runs `dev`, an independent `reviewer` and, when behaviour changes, `test` before QA (skipping observers only for trivial wording, comment or docs edits with `checks_note`), since nobody reviews the bot's pull request after it opens."));
  assert.ok(flat.includes("nobody reviews them once they open, so their development reviews them first (scenario 4)."));
  assert.ok(flat.includes('(`role` omitted: the Task Manager runs the team, mandatory for every `pull_request` development task)'));
  assert.ok(flat.includes('each open bot PR is one continuous multi-round development task: prioritize `continue_task` on its resumable task in `work.continue`'));
  const flow = chapters.find(chapter => chapter.title.startsWith('4.')).blocks[0];
  assert.match(flow, /basis -->\|是\| team\["Task Manager 团队开发：<br>dev 实现，按需派<br>独立 reviewer \/ test"\]/);
  assert.match(flow, /talk -->\|续接同一任务下一轮\| pr/);
});

test('built-in Manager prompt defines internal pull_request.patrol boundaries and re-evaluation on environment changes (#1316)', () => {
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    'pull_request.patrol',
    'never trigger external chat notifications',
    'facts.changes_since_last_check',
    'facts.environment_changes',
    'workflow_changes_not_confirmed',
    'unresolved `CHANGES_REQUESTED`',
    '`ignore_event` silently without commenting',
    'post one concise comment on the PR explaining the background and recommending closure only if you have not already explained it',
  ]) {
    assert.ok(flat.includes(phrase), `missing patrol contract phrase: ${phrase}`);
  }
});

test('built-in Manager prompt covers Merge Queue failures, non-bot PR check failure analysis, and edited comment/review comparison (#1427)', () => {
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    'facts.merge_group',
    'facts.merge_group_sha',
    'facts.bot_pull_request === false',
    'never modify or push to the author\'s branch (`writes: ["pull_request"]` is forbidden)',
    'trigger.edited: true',
    'trigger.previous.body',
  ]) {
    assert.ok(flat.includes(phrase), `missing #1427 contract phrase: ${phrase}`);
  }
});

test('built-in Manager prompt clarifies non-bot PR identity, github.bot_login claim checks, and list_project_tasks overlap check', () => {
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    '`facts.bot_pull_request === false` means it is never the bot\'s own PR regardless of author name or comment style—never start `writes: ["pull_request"]` on it',
    'compared against `github.bot_login`, including the Issue author self-assigning',
    'do not use other historical Issues to override the current Issue\'s claim or assignee',
    'check `list_project_tasks` (`status: "active"`) first to avoid parallel overlapping PRs',
  ]) {
    assert.ok(flat.includes(phrase), `missing Manager prompt tuning phrase: ${phrase}`);
  }
});

test('built-in Manager prompt assigns PR-Issue linkage responsibility without violating non-bot Issue close boundaries', () => {
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    'preserving any `Closes #<N>` / `Fixes #<N>` / `Refs #<N>` link on bot PRs',
    'Ensure every Issue development PR explicitly links its target Issue (`Closes #<N>` / `Fixes #<N>` when fully resolving Issue `#N`, or `Refs #<N>` for partial work; the control plane does not auto-append closing keywords)',
    'preserves that link on every `PATCH /pulls/{n}`',
    'close a bot-created Issue directly; for another author\'s Issue, never close it unilaterally—comment with the merged PR link and close only on a verified request',
  ]) {
    assert.ok(flat.includes(phrase), `missing Manager PR-Issue linkage phrase: ${phrase}`);
  }
});

test('built-in Manager prompt triggers same-head re-review when facts.bot_review_blocking is active while still ignoring pure approvals on non-blocking PRs (#429)', () => {
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    'ignoring pure approvals, thanks, or typos',
    'facts.bot_review_blocking.blocking === true',
    'pending_blockers',
    'trusted human `APPROVED` review (with or without body)',
    'same-head re-review triggers',
    'dismiss old `CHANGES_REQUESTED`, and flip `launchpad/code-review` green',
    'complementary to native GitHub Dismiss review',
  ]) {
    assert.ok(flat.includes(phrase), `missing #429 same-head blocking refresh phrase: ${phrase}`);
  }
});

test('built-in Manager prompt exercises teammate restraint under same-head blocking and ignores reflexive LaunchPad review gate checks (#458)', () => {
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    'judge like a teammate reading the thread',
    'explicit `@bot` mention',
    'human-to-human `@other` coordination, unrelated local review remarks, or thanks',
    'When `pending_blockers` wait on missing external verification evidence',
    'neither supplies that evidence nor is a human `APPROVED` review, maintainer waiver, or explicit `@bot` mention, `ignore_event` instead of re-running a full review to repeat the same gap',
    'only wraps or polls LaunchPad\'s own review verdict rather than a real build/compile/test CI failure',
    '`ignore_event` without posting a redundant report',
  ]) {
    assert.ok(flat.includes(phrase), `missing #458 Manager restraint/reflexive-gate phrase: ${phrase}`);
  }
});

test('built-in Manager prompt stays restrained on already-passed same-head PRs when other reviewers post ordinary comments (#510)', () => {
  assert.ok(Buffer.byteLength(text, 'utf8') <= 16384, 'manager-dispatch.md must stay <= 16384 bytes');
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    'when neither `facts.bot_review_blocking.blocking === true` nor `facts.bot_review_passed.passed === true` (current `head_sha` unreviewed)',
    'when `facts.bot_review_passed.passed === true` on the current `head_sha` (already reviewed cleanly with no active blockers)',
    'treat other reviewers\' ordinary comments/reviews as human-to-human collaboration and default to `ignore_event`',
    'unless there is a new commit (`pull_request.synchronize`), an explicit `@bot` mention, or a direct reply/challenge to this bot\'s review',
    'rather than re-running same-head review or flipping the passed gate on another reviewer\'s behalf',
  ]) {
    assert.ok(flat.includes(phrase), `missing #510 passed-same-head restraint phrase: ${phrase}`);
  }
});

test('built-in Manager prompt keeps routine single-Issue work 1:1 while aligning multi-Issue Closes #<N> PRs and avoiding duplicate parallel PRs (#536)', () => {
  assert.ok(Buffer.byteLength(text, 'utf8') <= 16384, 'manager-dispatch.md must stay <= 16384 bytes');
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    'Routine single-Issue work stays 1:1 without forced batching',
    'cohesive multi-Issue PRs list `Closes #<N>`/`Fixes #<N>` per resolved Issue (`Refs #<N>` if partial) and preserve all links on `PATCH /pulls/{n}`',
    'complete PR missing closing keyword holds `bot-developed`, gets one reminder (never rewrites PR body), settling only after keyword lands',
    'before developing an Issue, call `list_project_tasks` with `status: "active"` without `object_number`, inspect target-less dev task contracts via `read_project_task`, and check open bot PR bodies via `github_read` for `Closes #<N>` to avoid duplicate parallel PRs',
  ]) {
    assert.ok(flat.includes(phrase), `missing #536 multi-Issue dispatch phrase: ${phrase}`);
  }
});

test('built-in Manager prompt defaults to ignore_event on peer new/edited COMMENTED reviews when same-head PR is already blocking (#546)', () => {
  assert.ok(Buffer.byteLength(text, 'utf8') <= 16384, 'manager-dispatch.md must stay <= 16384 bytes');
  const flat = text.replace(/\s+/g, ' ');
  for (const phrase of [
    'facts.bot_review_blocking.blocking === true',
    'Default to `ignore_event` on another reviewer\'s new or edited `COMMENTED` review/inline comment (no `pull_request.synchronize`, no `@bot`, neither maintainer `APPROVED`/waiver nor new evidence addressing `pending_blockers`) and wait for the author\'s next commit.',
    'Automation rules come from admins/offline suggestions, never dispatch.',
  ]) {
    assert.ok(flat.includes(phrase), `missing #546 blocked same-head peer COMMENTED restraint phrase: ${phrase}`);
  }
});


test('built-in Manager prompt defines multi-PR continuation and partial PR budget hand-off (#288 phase 2)', () => {
  assert.ok(Buffer.byteLength(text, 'utf8') <= 16384, 'manager-dispatch.md must stay <= 16384 bytes');
  const flat = text.replace(/\s+/g, ' ');
  assert.ok(flat.includes('This is a project rule: After a partial delivery PR opens/merges or a recorded same-repo blocked_by PR merges, the bot may create a new development task to continue the open Issue\'s remaining items; never continue the older partial PR, and hand off to bot-needs-human at the consecutive partial-PR budget.'));
  assert.ok(flat.includes('On `development.continuation`, create a new `create_task` (`writes: ["pull_request"]`, never `continue_task` on the older partial PR) for the remaining items using `facts.continuation`; hand off to `bot-needs-human` at budget or complex split.'));
});
