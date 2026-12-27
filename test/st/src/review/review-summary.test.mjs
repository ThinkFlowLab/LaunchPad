import test from 'node:test';
import assert from 'node:assert/strict';
import { credentialExamples, maskedExamples } from '../../../fixtures/public-credentials.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { enqueue } from '../../../../dist/review/queue.js';
import { GitHub } from '../../../../dist/github/client.js';
import { Publisher } from '../../../../dist/github/publisher.js';
import { findingMarkerId } from '../../../../dist/github/inline-comment.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { validateReview } from '../../../../dist/review/findings.js';
import { reviewFooter, reviewLanguage, summaryComment, promptedBy, humanItems, reviewText } from '../../../../dist/github/text.js';
import { appGaps } from '../../../../dist/app/access.js';
import { tools } from '../../../../dist/agent/model.js';
import { postReviewTool, validateReviewDelivery } from '../../../../dist/tasks/github-write.js';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
// A fake GitHub for one pull request (#7): conversation comments that can be edited, reviews with inline comments, and the
// GraphQL review threads those comments start. `deny` makes GraphQL refuse the way GitHub does for a missing permission.
async function fixture(t) {
  const state = { comments: [], reviewComments: [], reviews: [], threads: [], requests: [], mutations: [], tokens: [], revoked: [], failPatch: false, deny: false, grant: true, next: 100 };
  const repo = '/repos/fixture/project-101';
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {}, path = new URL(req.url, 'http://fixture').pathname;
    state.requests.push(`${req.method} ${path}`);
    const auth = String(req.headers.authorization || '').replace('Bearer ', '');
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const comment = /^\/repos\/fixture\/project-101\/issues\/comments\/(\d+)$/.exec(path);
    if (path === repo + '/issues/7/comments') {
      if (req.method === 'POST') { const value = { id: state.next++, body: body.body, user: { id: 999 }, html_url: `https://github.invalid/pull/7#issuecomment-${state.next}` }; state.comments.push(value); return send(value, 201); }
      return send(state.comments);
    }
    if (comment) {
      const found = state.comments.find(c => String(c.id) === comment[1]); if (!found) return send({ message: 'Not Found' }, 404);
      if (req.method === 'PATCH') {
        if (state.failPatch) return send({ message: 'Write not confirmed' }, 503);
        found.body = body.body;
      }
      return send(found);
    }
    if (path === repo + '/pulls/7/reviews' && req.method === 'POST') {
      const review = { id: state.next++, user: { id: 999 }, commit_id: body.commit_id, body: body.body, html_url: 'https://github.invalid/pull/7#review' };
      state.reviews.push(review);
      for (const c of body.comments) {
        const id = state.next++, value = { id, body: c.body, path: c.path, line: c.line, user: { id: 999 }, in_reply_to_id: null, commit_id: body.commit_id, original_commit_id: body.commit_id,
          pull_request_review_id: review.id, html_url: `https://github.invalid/pull/7#discussion_r${id}` };
        state.reviewComments.push(value); state.threads.push({ id: 'thread-' + id, isResolved: false, first: id });
      }
      return send(review);
    }
    if (path === repo + '/pulls/7/reviews') return send(state.reviews);
    const reviewComments = /^\/repos\/fixture\/project-101\/pulls\/7\/reviews\/(\d+)\/comments$/.exec(path);
    if (reviewComments) return send(state.reviewComments.filter(c => String(c.pull_request_review_id) === reviewComments[1]));
    if (path === repo + '/pulls/7/comments') return send(state.reviewComments);
    // The App mints a token for one installation; GitHub refuses permissions the installation was not granted.
    if (path === '/app/installations/55/access_tokens') {
      if (!state.grant) return send({ message: 'The permissions requested are not granted to this installation.' }, 422);
      state.tokens.push(body); return send({ token: 'ghs_scoped_' + state.tokens.length }, 201);
    }
    if (path === '/installation/token' && req.method === 'DELETE') { state.revoked.push(auth); res.writeHead(204); return res.end(); }
    if (path === '/graphql') {
      if (state.deny) return send({ data: null, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
      if (body.query.startsWith('mutation')) { state.mutations.push(auth); const thread = state.threads.find(th => th.id === body.variables.id); thread.isResolved = true; return send({ data: { resolveReviewThread: { thread } } }); }
      return send({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null },
        nodes: state.threads.map(th => ({ id: th.id, isResolved: th.isResolved, comments: { nodes: [{ databaseId: th.first }] } })) } } } } });
    }
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  const logs = [];
  // Each review is its own task at its own head, as the engine queues them; `round` publishes a later round of task `id` (#770).
  const review = async (head, result, options = { language: 'zh' }, app = true, next = null) => {
    if (next) await seed(h.store, "UPDATE tasks SET head_sha=?,input=json_set(input,'$.round',?) WHERE id=?", head.repeat(40), next.round, next.id);
    const id = next?.id ?? await enqueue(h.store, '101', 'review.pr', 7, head.repeat(40), { number: 7 }), task = copyGet(h.store, 'SELECT * FROM tasks WHERE id=?', id);
    const github = new GitHub(h.store, copyGet(h.store, "SELECT * FROM repositories WHERE id='101'"), new Redactor(), async () => {}, 'http://127.0.0.1:' + server.address().port);
    // An App account keeps its JWT and installation from connect, which the fixture skips.
    Object.assign(github, { token: 'ghs_fixture', fullName: 'fixture/project-101', actorId: '999' }, app ? { jwt: 'eyJfixture', jwtAt: Date.now(), installationId: '55' } : {});
    const outputs = await new Publisher(h.store, github, task, async () => {}, undefined, entry => logs.push(entry)).review(
      { findings: [], coverage: ['all files'], ...result, reviewed_sha: head.repeat(40) }, options.files ?? files, options);
    await seed(h.store, "UPDATE tasks SET status='succeeded' WHERE id=?", id);
    return { id, outputs };
  };
  return { h, state, review, logs };
}
const files = [{ filename: 'src/parse.js', patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+const b = a + 1;\n const c = 3;' }];
const inlineFinding = { id: 'f-inline', body: 'Off by one: `b` should be `a`.', format: 'inline', selection_reason: 'line', path: 'src/parse.js', line: 2, side: 'RIGHT', requires_human_decision: false };
const decision = { id: 'f-decision', body: 'Whether the old parser stays as a fallback is not decided.\n\nKeeping it doubles the test matrix.', format: 'discussion', selection_reason: 'design',
  requires_human_decision: true, human_action: '决定旧解析器是否保留为回退路径' };

test('review publication masks only credential spans in both the summary and inline findings', async t => {
  const f = await fixture(t);
  const code = 'token = "my_custom_identifier_12345"\n-----BEGIN CERTIFICATE-----';
  const branch = 'bot/task-'+'a'.repeat(40), modelKey = 'sk-'+'M'.repeat(20);
  const value = code+'\nbefore ghp_'+'Z'.repeat(30)+' after\n'+branch+' ('+modelKey+')\nexamples: '+credentialExamples+'.';
  await f.review('a', {summary:'Summary\n'+value,findings:[{...inlineFinding,body:'Inline\n'+value}]});
  for (const text of [f.state.comments[0].body,f.state.reviewComments[0].body]) {
    assert.ok(text.includes(code)); assert.ok(text.includes('before [REDACTED] after')); assert.ok(!text.includes('ghp_'));
    assert.ok(text.includes(branch+' ([REDACTED])')); assert.ok(!text.includes(modelKey));
    assert.ok(text.includes('examples: '+maskedExamples+'.'));
  }
});

test('needs a person are named once at the top without a repeated closing list; later reviews edit the first summary comment and resolve fixed threads', async t => {
  const f = await fixture(t);
  // The first review: an inline finding and one a maintainer has to decide.
  await f.review('a', { summary: '检视了解析器改动，发现两个问题。', findings: [inlineFinding, decision] });
  assert.equal(f.state.comments.length, 1);
  const first = f.state.comments[0].body, [top] = first.split('\n\n');
  assert.equal(top, '> [!IMPORTANT]\n> 需要人工处理 1 项：决定旧解析器是否保留为回退路径。');
  assert.ok(!first.includes('汇总见文末'), first);
  assert.ok(!first.includes('### 需要人工处理'), first);
  assert.ok(first.indexOf('检视了解析器改动，发现两个问题。') < first.indexOf('<details open>'), first);
  // Items that end in their own punctuation run together in the alert without it.
  assert.match(summaryComment({ language: 'zh', overview: 'o', discussion: [], coverage: 'c', resolved: [], human: [{ text: '确认比例。' }, { text: '确认叠加规则；' }] }),
    /^> \[!IMPORTANT\]\n> 需要人工处理 2 项：确认比例；确认叠加规则。\n\no/);
  assert.match(first, /\*\*\[需要人工处理\]\*\* Whether the old parser stays/);
  assert.match(first, /\*检视提交 `aaaaaaa` · 覆盖 all files\*\n\n<!-- dept-bot:[a-f0-9]+ -->$/);
  assert.ok(!first.includes('Reviewed commit:'), first);
  assert.ok(!first.includes('第 1 次检视'));

  // The author pushes a fix and replies; the second review edits the same comment, names whom it answers and resolves the thread.
  const inline = f.state.reviewComments[0];
  const second = await f.review('b', { summary: '修复已确认。', resolved_comments: [inline.id], findings: [decision] }, { language: 'zh', trigger: { actor: 'alice', url: 'https://github.invalid/c/1' } });
  assert.equal(f.state.comments.length, 1, 'no second summary comment');
  assert.ok(f.state.requests.includes(`PATCH /repos/fixture/project-101/issues/comments/${f.state.comments[0].id}`));
  const edited = f.state.comments[0].body;
  assert.match(edited, /^\*第 2 次检视，更新于 \d{4}-\d\d-\d\d \d\d:\d\d UTC，检视提交 bbbbbbb；回应 @alice 的\[评论\]\(https:\/\/github\.invalid\/c\/1\)\*\n\n> \[!IMPORTANT\]/);
  assert.ok(edited.includes('<summary><strong>自上次检视后已解决（1）</strong></summary>'));
  assert.ok(edited.includes(`[Off by one: \`b\` should be \`a\`.](${inline.html_url})`), edited);
  assert.equal(f.state.threads[0].isResolved, true);
  // Resolving takes contents: write, which the review token lacks: a token for this repository is made for it and revoked.
  assert.deepEqual(f.state.tokens, [{ repository_ids: [101], permissions: { contents: 'write', pull_requests: 'write' } }]);
  assert.deepEqual([f.state.mutations, f.state.revoked], [['ghs_scoped_1'], ['ghs_scoped_1']]);
  assert.deepEqual(second.outputs.at(-1).resolved_threads, [inline.id]);
  assert.deepEqual(f.logs.filter(l => l.type === 'review_threads_resolved').map(l => l.comments), [[inline.id]]);
});

test('only the bot\'s own top-level comments are resolved (including on the same commit); a refused permission leaves threads open', async t => {
  const f = await fixture(t);
  await f.review('a', { summary: 'first', findings: [inlineFinding] }, { language: 'en' });
  const own = f.state.reviewComments[0];
  // A person's comment (501) and a reply (502) are never resolved, whereas the bot's own top-level comment on the
  // same commit (503) IS resolved so clarified false positives or maintainer decisions can close threads without a new push.
  f.state.reviewComments.push({ ...own, id: 501, user: { id: 5 } }, { ...own, id: 502, in_reply_to_id: own.id }, { ...own, id: 503, original_commit_id: 'c'.repeat(40) });
  f.state.threads.push(...[501, 502, 503].map(id => ({ id: 'thread-' + id, isResolved: false, first: id })));
  const sameCommitRes = await f.review('c', { summary: 'second', resolved_comments: [501, 502, 503] }, { language: 'en' });
  assert.equal(f.state.threads.find(th => th.first === 501).isResolved, false);
  assert.equal(f.state.threads.find(th => th.first === 502).isResolved, false);
  assert.equal(f.state.threads.find(th => th.first === 503).isResolved, true);
  assert.deepEqual(sameCommitRes.outputs.at(-1).resolved_threads, [503]);
  assert.equal(f.state.mutations.length, 1);
  // An installation that does not grant contents: write: the review is published anyway and the task log says why.
  f.state.grant = false;
  const { outputs } = await f.review('d', { summary: 'third', resolved_comments: [own.id] }, { language: 'en' });
  assert.equal(f.state.threads[0].isResolved, false); assert.equal(outputs.at(-1).resolved_threads, undefined);
  assert.deepEqual(f.logs.filter(l => l.type === 'review_threads_unresolved').map(l => l.code), ['github_http_422']);
  assert.match(f.state.comments[0].body, /^\*Review 3, updated .* UTC, reviewed commit ddddddd\*\n\nthird/);
  // A Token account resolves with its own token; GitHub refusing the mutation is logged the same way.
  f.state.deny = true;
  await f.review('e', { summary: 'fourth', resolved_comments: [own.id] }, { language: 'en' }, false);
  assert.deepEqual(f.logs.filter(l => l.type === 'review_threads_unresolved').map(l => l.code), ['github_http_422', 'github_permission_graphql']);
  assert.equal(f.state.comments.length, 1);
});

test('a finding that is an earlier inline comment still applying is not posted again; the summary links to it', async t => {
  const f = await fixture(t);
  await f.review('a', { summary: '第一次检视。', findings: [{ ...inlineFinding, requires_human_decision: true, human_action: '决定边界是否包含 10' }] });
  const earlier = f.state.reviewComments[0];
  assert.match(earlier.body, /^\*\*\[需要人工处理\]\*\* Off by one/);
  // The model copies the earlier body, mark included, and names the comment it repeats.
  await f.review('b', { summary: '仍有一个问题。', findings: [{ ...inlineFinding, id: 'f-again', body: earlier.body.split('\n\n<!--')[0], requires_human_decision: true, human_action: '决定边界是否包含 10', comment_id: earlier.id }] });
  assert.equal(f.state.reviewComments.length, 1, 'no second inline comment'); assert.equal(f.state.reviews.length, 1);
  const body = f.state.comments[0].body;
  assert.ok(body.includes('待处理问题（1）'), body);
  assert.ok(body.includes('上轮遗留'), body);
  assert.ok(body.includes(`[决定边界是否包含 10](${earlier.html_url})`), body);
  assert.ok(body.includes(`需要人工处理 1 项：决定边界是否包含 10（[行内意见](${earlier.html_url})）。`), body);
  assert.ok(!body.includes('### 需要人工处理'), body);
  assert.ok(!body.includes('Off by one'), 'the finding stays in its inline comment');
  // A comment that is not the bot's is posted as a new inline comment instead.
  f.state.reviewComments.push({ ...earlier, id: 700, user: { id: 5 } });
  await f.review('c', { summary: 'third', findings: [{ ...inlineFinding, id: 'f-other', comment_id: 700 }] });
  assert.equal(f.state.reviewComments.filter(c => c.user.id === 999).length, 2);
  assert.ok(!f.state.reviewComments.at(-1).body.startsWith('**[需要人工处理]** **['));
});

test('a summary comment someone deleted is posted again, and later reviews edit the new one', async t => {
  const f = await fixture(t);
  await f.review('a', { summary: 'first' }, { language: 'en' });
  const gone = f.state.comments.pop();
  await f.review('b', { summary: 'second' }, { language: 'en' });
  assert.equal(f.state.comments.length, 1); assert.notEqual(f.state.comments[0].id, gone.id);
  assert.equal((await f.h.store.pg.sql`SELECT comment_id FROM review_summaries`)[0].comment_id, String(f.state.comments[0].id));
  await f.review('c', { summary: 'third' }, { language: 'en' });
  assert.equal(f.state.comments.length, 1); assert.match(f.state.comments[0].body, /^\*Review 3,.*\n\nthird/);
});

test('a later round of the same review publishes anew and edits the summary comment, counted as another review', async t => {
  const f = await fixture(t);
  const { id } = await f.review('a', { summary: 'first', findings: [inlineFinding] }, { language: 'en' });
  // Round 2 of the same task, on a new head: its writes have keys of their own, so the inline review is posted rather than
  // answered from round 1's receipt, and the one summary comment is edited.
  await f.review('b', { summary: 'second', findings: [{ ...inlineFinding, id: 'f-round-2', body: 'Still off by one.' }] }, { language: 'en' }, true, { id, round: 2 });
  assert.equal(f.state.comments.length, 1); assert.match(f.state.comments[0].body, /^\*Review 2,.*reviewed commit bbbbbbb.*\n\nsecond/);
  assert.deepEqual(f.state.reviews.map(r => r.commit_id), ['a'.repeat(40), 'b'.repeat(40)]);
  assert.equal(copyGet(f.h.store, "SELECT count(*) n FROM github_effects WHERE task_id=? AND kind='comment' AND state='sent'", id).n, 2);
  // Publishing the same round again is answered from its receipt; another review task counts as the next review.
  await f.review('b', { summary: 'second', findings: [{ ...inlineFinding, id: 'f-round-2', body: 'Still off by one.' }] }, { language: 'en' }, true, { id, round: 2 });
  assert.equal(f.state.reviews.length, 2);
  await f.review('c', { summary: 'third' }, { language: 'en' });
  assert.equal(f.state.comments.length, 1); assert.match(f.state.comments[0].body, /^\*Review 3,.*\n\nthird/);
});

test('an object reviewed before summaries were recorded keeps its earliest summary comment', async t => {
  const f = await fixture(t);
  // Reviews published before review_summaries existed left only their own publication records.
  await f.review('a', { summary: 'oldest' }, { language: 'en' });
  const earliest = f.state.comments[0].id;
  f.state.comments.push({ id: 900, body: 'a later comment of an older review', user: { id: 999 } });
  await f.h.store.pg.sql`DELETE FROM review_summaries`;
  await f.review('b', { summary: 'newest' }, { language: 'en' });
  assert.deepEqual(f.state.comments.map(c => c.id), [earliest, 900]);
  assert.match(f.state.comments[0].body, /^\*Review 2,.*\n\nnewest/);
});

test('the summary comment speaks the review language; findings validate their new fields', () => {
  assert.deepEqual([reviewLanguage('zh', 'x'), reviewLanguage('en', '中文'), reviewLanguage('auto', '修复已确认'), reviewLanguage('auto', 'Looks good')], ['zh', 'en', 'zh', 'en']);
  const body = summaryComment({ language: 'en', overview: 'Looks good.', discussion: [], coverage: 'Reviewed commit: x', resolved: [],
    human: [{ text: 'Decide whether the old parser stays', url: 'https://github.invalid/r/1' }, { text: 'Grant the App the workflows permission' }] });
  assert.equal(body, '> [!IMPORTANT]\n> Needs a person (2): Decide whether the old parser stays ([inline comment](https://github.invalid/r/1)); Grant the App the workflows permission.\n\nLooks good.\n\nReviewed commit: x');
  assert.ok(!body.includes('Summary at the end') && !body.includes('### Needs a person'));
  // Nothing for a person: no alert and no closing list.
  assert.equal(summaryComment({ language: 'zh', overview: '没有问题。', discussion: [], coverage: 'c', resolved: [], human: [] }), '没有问题。\n\nc');
  const valid = { summary: 's', findings: [], requires_code_change: false, issue_requests_code: false, clarification_required: false, implementation_goal: '', request_quote: '' };
  assert.doesNotThrow(() => validateReview({ ...valid, resolved_comments: [12], findings: [{ ...decision, human_action: 'Decide' }] }));
  assert.throws(() => validateReview({ ...valid, resolved_comments: ['12'] }), /model_review_invalid/);
  assert.throws(() => validateReview({ ...valid, findings: [{ ...decision, human_action: 3 }] }), /model_finding_invalid/);
  // An Issue review's conclusion (#1026) is one of four values, and optional.
  for (const conclusion of ['ready_for_development', 'needs_information', 'human_decision_required', 'no_code_change'])
    assert.equal(validateReview({ ...valid, conclusion }).conclusion, conclusion);
  for (const conclusion of ['ready', 'Ready for development', 1, null])
    assert.throws(() => validateReview({ ...valid, conclusion }), /model_review_invalid/, JSON.stringify(conclusion));
});

test('the first line names what the person did, and nothing says what development waits for (#815)', () => {
  const base = { overview: 'Ready for development.', discussion: [], coverage: 'Reviewed commit: x', resolved: [], human: [] };
  const header = (language, what, url = 'https://github.invalid/u/1') => summaryComment({ ...base, language, review: { count: 2, at: '2026-11-06 00:10 UTC', sha: 'a'.repeat(40), actor: 'alice', url, what } }).split('\n')[0];
  assert.equal(header('en', 'edit', null), "*Review 2, updated 2026-11-06 00:10 UTC, reviewed commit aaaaaaa; responding to @alice's edit*");
  assert.equal(header('en', 'review'), "*Review 2, updated 2026-11-06 00:10 UTC, reviewed commit aaaaaaa; responding to @alice's [review](https://github.invalid/u/1)*");
  assert.equal(header('en', 'review_comment'), "*Review 2, updated 2026-11-06 00:10 UTC, reviewed commit aaaaaaa; responding to @alice's [inline comment](https://github.invalid/u/1)*");
  assert.equal(header('en', 'label', null), '*Review 2, updated 2026-11-06 00:10 UTC, reviewed commit aaaaaaa; responding to the label @alice added*');
  assert.equal(header('zh', 'edit', null), '*第 2 次检视，更新于 2026-11-06 00:10 UTC，检视提交 aaaaaaa；回应 @alice 的修改*');
  assert.equal(header('zh', 'comment'), '*第 2 次检视，更新于 2026-11-06 00:10 UTC，检视提交 aaaaaaa；回应 @alice 的[评论](https://github.invalid/u/1)*');
  assert.deepEqual(['issue_edited', 'pull_request_edited', 'review_submitted', 'review_reply', 'review_comment', 'labeled', 'comment', 'mention'].map(promptedBy),
    ['edit', 'edit', 'review', 'review_comment', 'review_comment', 'label', 'comment', 'comment']);
  // #815: the summary no longer says what development waits for; whether to develop is the Manager's decision.
  assert.equal(summaryComment({ ...base, language: 'en' }).split('\n\n')[1], 'Reviewed commit: x');
});

test('an installation with contents: read reports that fixed review threads are not closed', () => {
  const granted = { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write', statuses: 'write', actions: 'write', checks: 'write', workflows: 'write' };
  const contents = appGaps(granted, ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'workflow_run']).find(gap => gap.name === 'contents');
  assert.deepEqual(contents, { kind: 'permission', name: 'contents', required: 'write', current: 'read', features: ['review_threads', 'development', 'release', 'ci_changes'] });
});

test('what a person must do keeps identifiers as written: underscores and code spans stay, emphasis and heading marks go', () => {
  const finding = (human_action, body = 'x') => ({ id: 'f', body, requires_human_decision: true, ...(human_action ? { human_action } : {}) });
  const items = humanItems('en', { findings: [
    finding('Decide whether total_value should skip SKUs missing from prices'),
    finding('Decide whether `low_stock` and `__init__.py` change'),
    finding('', '## **[Needs a person]** Decide on `max_revisions`\nDetails follow.'),
    finding('> Confirm the **release** checklist'),
  ] }, new Map());
  assert.deepEqual(items.map(item => item.text), ['Decide whether total_value should skip SKUs missing from prices', 'Decide whether `low_stock` and `__init__.py` change',
    '[Needs a person] Decide on `max_revisions`', 'Confirm the release checklist']);
  // The alert keeps full behavior_changes lists even beyond 500 chars and still closes a code span cut on ordinary items.
  const manyBehaviorFiles = Array.from({ length: 18 }, (_, i) => `.agents/skills/skill-${i}/SKILL.md`);
  const behaviorHuman = humanItems('en', { findings: [], behavior_changes: manyBehaviorFiles }, new Map());
  assert.ok(behaviorHuman[0].text.length > 500, 'fixture must exceed 500 chars');
  const behaviorSummary = summaryComment({ language: 'en', overview: 'o', discussion: [], coverage: 'c', resolved: [], human: behaviorHuman });
  for (const file of manyBehaviorFiles) assert.ok(behaviorSummary.includes(file), `behavior_changes file must not be truncated: ${file}`);
  const body = summaryComment({ language: 'en', overview: 'o', discussion: [], coverage: 'c', resolved: [], human: [{ text: 'Decide ' + 'x'.repeat(490) + ' `a_very_long_identifier_name` now' }] });
  const alert = body.split('\n')[1];
  assert.equal((alert.match(/`/g) || []).length % 2, 0);
  assert.match(alert, /`…/);
});

test('PR summary groups pending, resolved and explicitly skipped items with counts and reliable severity badges (#81)', async t => {
  const f = await fixture(t);
  const carriedFinding = { id: 'f-carried', title: '触屏按钮的点击区域过小', severity: 'medium', body: '触屏按钮命中区域过小，容易点不中。', format: 'inline', selection_reason: 'line', path: 'src/parse.js', line: 2, side: 'RIGHT', actionable: false, requires_human_decision: false };
  const resolvedFinding = { id: 'f-resolved', title: '状态标签在窄屏下被截断', severity: 'low', body: '状态标签文字被截断。', format: 'inline', selection_reason: 'line', path: 'src/parse.js', line: 3, side: 'RIGHT', actionable: false, requires_human_decision: false };
  await f.review('a', { summary: '初次检视，发现两个问题。', findings: [carriedFinding, resolvedFinding] });
  const [carriedComment, resolvedComment] = f.state.reviewComments;
  const firstBody = f.state.comments[0].body;
  assert.ok(firstBody.indexOf('初次检视') < firstBody.indexOf('<details open>'), 'first-round conclusion comes before the pending group');
  assert.match(firstBody, /<details open>\n<summary><strong>待处理问题（2）<\/strong><\/summary>/);
  assert.equal((firstBody.match(/本轮新增/g) || []).length, 2, 'both first-round inline findings are new this round');
  assert.ok(firstBody.includes(`[触屏按钮的点击区域过小](${carriedComment.html_url})`), firstBody);
  assert.ok(firstBody.includes(`[状态标签在窄屏下被截断](${resolvedComment.html_url})`), firstBody);
  assert.ok(!firstBody.includes('自上次检视后已解决'), 'no empty resolved group on a first review');
  assert.ok(!firstBody.includes('未检视文件'), 'no inferred skipped group on a first review');
  const newFinding = { id: 'f-new', title: '任务预览遮挡操作按钮', severity: 'high', body: '窄屏下任务预览会遮住操作按钮。', format: 'inline', selection_reason: 'line', path: 'src/parse.js', line: 2, side: 'RIGHT', actionable: true, requires_human_decision: false };
  const filesWithSkipped = [...files, { filename: 'assets/generated.css', patch: '@@ -1 +1 @@\n-old\n+new' }];
  await f.review('b', {
    summary: '仍有一个旧问题、一个新增必须修复问题，一个已解决。',
    findings: [
      { ...carriedFinding, id: 'f-carried-again', comment_id: carriedComment.id },
      newFinding,
      // The same issue repeated as a discussion finding is counted only once and not posted twice.
      { ...newFinding, id: 'f-new-dup', format: 'discussion', path: undefined, line: undefined, side: undefined },
    ],
    resolved_comments: [resolvedComment.id],
    skipped_files: [{ path: 'assets/generated.css', reason: '自动生成，本轮已跳过' }],
  }, { language: 'zh', files: filesWithSkipped });
  const body = f.state.comments[0].body;
  assert.ok(body.indexOf('仍有一个旧问题') < body.indexOf('<details open>'), 'text conclusion comes before the pending group');
  assert.match(body, /<details open>\n<summary><strong>待处理问题（2）<\/strong><\/summary>/);
  assert.match(body, /<summary><strong>自上次检视后已解决（1）<\/strong><\/summary>/);
  assert.match(body, /<summary><strong>未检视文件（1）<\/strong><\/summary>/);
  // Must-fix (actionable) is shown before the carried issue, with reliable severity badges and links to both discussions.
  const newLine = body.indexOf('任务预览遮挡操作按钮'), carriedLine = body.indexOf('触屏按钮的点击区域过小');
  assert.ok(newLine > 0 && carriedLine > 0 && newLine < carriedLine, body);
  assert.match(body, /`高` \*\*\[任务预览遮挡操作按钮\]\(https:\/\/github\.invalid\/pull\/7#discussion_r\d+\)\*\* · 本轮新增/);
  assert.ok(body.includes(`\`中\` **[触屏按钮的点击区域过小](${carriedComment.html_url})** · 上轮遗留`), body);
  assert.ok(body.includes(`\`低\` **[状态标签在窄屏下被截断](${resolvedComment.html_url})**`), body);
  assert.match(body, /- `assets\/generated\.css` · 自动生成，本轮已跳过/);
  assert.equal(f.state.comments.length, 1, 'the same summary comment is edited in place');
  assert.equal(f.state.reviewComments.filter(c => c.user.id === 999).length, 3, 'carried and resolved comments are not posted again');
});

test('inline review comment links map by exact finding marker id, not a prefix of another id (#81)', async t => {
  const f = await fixture(t);
  const first = { id: 'F1', title: 'First issue', severity: 'high', body: 'First inline body.', format: 'inline', selection_reason: 'line', path: 'src/parse.js', line: 2, side: 'RIGHT', actionable: true, requires_human_decision: true, human_action: 'Handle first issue' };
  const tenth = { id: 'F10', title: 'Tenth issue', severity: 'medium', body: 'Tenth inline body.', format: 'inline', selection_reason: 'line', path: 'src/parse.js', line: 3, side: 'RIGHT', actionable: false, requires_human_decision: false };
  const { outputs } = await f.review('a', { summary: 'Found two issues.', findings: [first, tenth] }, { language: 'en' });
  const [firstComment, tenthComment] = f.state.reviewComments;
  assert.deepEqual(outputs[0].inline_comments.map(c => [c.finding_id, c.html_url]), [['F1', firstComment.html_url], ['F10', tenthComment.html_url]]);
  const body = f.state.comments[0].body;
  assert.ok(body.includes(`\`high\` **[First issue](${firstComment.html_url})** · new this round`), body);
  assert.ok(body.includes(`\`medium\` **[Tenth issue](${tenthComment.html_url})** · new this round`), body);
  assert.ok(body.includes(`Needs a person (1): Handle first issue ([inline comment](${firstComment.html_url})).`), body);
  assert.ok(!body.includes('### Needs a person'), body);
});

test('two findings referring to the same earlier inline comment count once in pending (#81)', async t => {
  const f = await fixture(t);
  await f.review('a', { summary: 'first', findings: [inlineFinding] }, { language: 'en' });
  const earlier = f.state.reviewComments[0];
  await f.review('b', { summary: 'still open', findings: [
    { ...inlineFinding, id: 'f-a', title: 'First title', body: 'First carried body.', comment_id: earlier.id },
    { ...inlineFinding, id: 'f-b', title: 'Second title', body: 'Second carried body.', comment_id: earlier.id },
  ] }, { language: 'en' });
  const body = f.state.comments[0].body;
  assert.match(body, /<summary><strong>Pending issues \(1\)<\/strong><\/summary>/);
  assert.ok(body.includes(`[First title](${earlier.html_url})`), body);
  assert.ok(!body.includes('Second title'), body);
  assert.equal(f.state.reviewComments.length, 1, 'the earlier inline comment is not posted again');
});

test('a non-inline finding embedded verbatim in the summary is not repeated in pending while its human notice stays (#81)', async t => {
  const f = await fixture(t);
  const embedded = { id: 'f-embed', title: 'Embedded issue', body: 'The summary already states this verbatim.', format: 'discussion', selection_reason: 'note', requires_human_decision: true, human_action: 'Decide about the embedded issue' };
  await f.review('a', { summary: 'I reviewed the change. The summary already states this verbatim.', findings: [embedded] }, { language: 'en' });
  const body = f.state.comments[0].body;
  assert.match(body, /> \[!IMPORTANT\]\n> Needs a person \(1\): Decide about the embedded issue/);
  assert.equal((body.match(/The summary already states this verbatim\./g) || []).length, 1, body);
  assert.ok(!body.includes('Pending issues'), 'the embedded finding is not listed twice');
  assert.ok(body.includes('Decide about the embedded issue'));
  const text = reviewText('I reviewed the change. The summary already states this verbatim.', [{ ...embedded, body: '**[Needs a person]** The summary already states this verbatim.' }], new Set());
  assert.ok(text.embedded.has('f-embed'));
  assert.deepEqual(text.discussion, []);
});

test('without comparison evidence the summary does not guess new/carried/resolved and never infers skipped files (#81)', async t => {
  const f = await fixture(t);
  await f.review('a', { summary: 'first', findings: [inlineFinding] }, { language: 'en' });
  const firstComment = f.state.reviewComments[0];
  // The thread is already resolved, so a repeated resolved_comments reference is not confirmed closed this round.
  f.state.threads[0].isResolved = true;
  const twoFiles = [...files, { filename: 'unrelated.js', patch: '@@ -1 +1 @@\n-old\n+new' }];
  await f.review('b', {
    summary: 'Still reviewing.',
    findings: [{ id: 'f-discussion', title: 'A discussion issue', body: 'Details that expand here.', format: 'discussion', selection_reason: 'note' }],
    resolved_comments: [firstComment.id],
  }, { language: 'en', files: twoFiles });
  const body = f.state.comments[0].body;
  assert.match(body, /<summary><strong>Pending issues \(1\)<\/strong><\/summary>/);
  assert.match(body, /\*\*A discussion issue\*\*/);
  assert.ok(body.includes('Details that expand here.'), 'non-inline finding details are expandable in this comment');
  assert.ok(!body.includes('new this round') && !body.includes('still open from earlier review'), 'no guessed status');
  assert.ok(!body.includes('Resolved since last review'), 'unconfirmed closure is not reported resolved');
  assert.ok(!body.includes('Unreviewed files'), 'skipped files are never inferred from missing inline comments');
});

test('zero findings and old incomplete summary inputs stay readable in both languages (#81)', () => {
  const zeroZh = summaryComment({ language: 'zh', kind: 'pr', overview: '没有发现问题。', discussion: [], coverage: 'Coverage: all files', resolved: [], human: [] });
  assert.equal(zeroZh, '没有发现问题。\n\nCoverage: all files');
  assert.ok(!zeroZh.includes('<details'));
  const old = summaryComment({ language: 'en', overview: 'Old summary.', discussion: ['Legacy discussion body.'], coverage: 'c', resolved: [{ path: 'src/a.js', line: 4, html_url: 'https://github.invalid/r/4' }], human: [] });
  assert.match(old, /Legacy discussion body\./);
  assert.match(old, /src\/a\.js:4/);
  assert.ok(!old.includes('undefined'));
  const en = summaryComment({ language: 'en', kind: 'pr', overview: 'One issue.', discussion: [], coverage: 'c', human: [],
    pending: [{ id: 'f1', title: 'A problem', body: 'Body', actionable: true, status: 'new', url: 'https://github.invalid/r/1' }],
    resolved: [{ path: 'src/a.js', line: 1, html_url: 'https://github.invalid/r/2', title: 'Fixed', severity: 'medium' }],
    skipped: [{ path: 'dist/a.js', reason: 'generated' }] });
  assert.match(en, /<summary><strong>Pending issues \(1\)<\/strong><\/summary>/);
  assert.match(en, /- \*\*\[A problem\]\(https:\/\/github\.invalid\/r\/1\)\*\* · new this round/); // no invented severity badge
  assert.match(en, /- `medium` \*\*\[Fixed\]\(https:\/\/github\.invalid\/r\/2\)\*\*/);
  assert.match(en, /Resolved since last review \(1\)/);
  assert.match(en, /Unreviewed files \(1\)/);
  assert.match(en, /· new this round/);
});

test('Issue summary replies show conclusion, brief, auto-development and human guidance for direct, missing-info and decision cases (#81)', () => {
  const base = { language: 'zh', kind: 'issue', discussion: [], coverage: 'Coverage: Issue #5', resolved: [] };
  const direct = summaryComment({ ...base, conclusion: 'no_code_change', overview: '可以按当前行为使用。', recommendation: '无需改代码。', human: [],
    pending: [{ id: 'f1', title: '已确认行为', body: '当前实现按第一个等号切分。' }] });
  assert.match(direct, /^\*\*自动开发状态\*\*：无需改代码/);
  assert.match(direct, /\*\*建议下一步\*\*：无需改代码。/);
  assert.match(direct, /<details>\n<summary><strong>已确认依据（1）<\/strong><\/summary>/);
  assert.equal((direct.match(/<details/g) || []).length, 1, 'Issue confirmed basis uses a single <details> layer without nested details');
  assert.ok(!direct.includes('<summary>详情</summary>'), direct);
  assert.ok(!direct.includes('待补充') && !direct.includes('<details open>'));
  const missing = summaryComment({ ...base, conclusion: 'needs_information', overview: '目前只能确认窄屏下可能遮挡按钮。', recommendation: '请补充窗口宽度后重新检视。',
    human: [{ text: '补充复现输入' }], humanDecision: { kind: 'missing_info', question: '出现遮挡时窗口宽度是多少像素？', missing_items: ['窗口宽度'] },
    pending: [{ id: 'f1', body: '请补充复现输入', requires_human_decision: true, human_action: '补充复现输入' }, { id: 'f2', title: '两列内容相互挤压', body: '已确认。' }] });
  assert.match(missing, /^\*\*自动开发状态\*\*：暂不可开发（需补充信息）/);
  assert.match(missing, /> \[!IMPORTANT\]\n> 需要人工处理 1 项：补充复现输入。/);
  assert.ok(!missing.includes('汇总见文末') && !missing.includes('### 需要人工处理'), missing);
  assert.ok(missing.includes('出现遮挡时窗口宽度是多少像素？'));
  assert.ok(missing.indexOf('出现遮挡时窗口宽度是多少像素？') < missing.indexOf('<details open>'), 'key question is visible without expanding');
  assert.ok(missing.indexOf('请补充窗口宽度后重新检视。') < missing.indexOf('<details open>'), 'next step is visible without expanding');
  assert.match(missing, /<details open>\n<summary><strong>待补充（2）<\/strong><\/summary>[\s\S]*窗口宽度[\s\S]*补充复现输入/);
  assert.match(missing, /<details>\n<summary><strong>已确认依据（1）<\/strong><\/summary>[\s\S]*两列内容相互挤压/);
  assert.equal((missing.match(/<details/g) || []).length, 2, 'Issue missing and confirmed sections never nest inner <details>');
  assert.ok(!missing.includes('<summary>详情</summary>'), missing);
  const deduped = summaryComment({ ...base, conclusion: 'needs_information', overview: '需要补充窗口宽度。', recommendation: '请补充窗口宽度。',
    human: [{ text: '补充窗口宽度' }], humanDecision: { kind: 'missing_info', question: '窗口宽度是多少？', missing_items: ['窗口宽度？'] },
    pending: [{ id: 'f1', title: '窗口宽度', body: '请补充出现遮挡时的窗口宽度。', requires_human_decision: true, human_action: '补充窗口宽度' }] });
  assert.match(deduped, /<details open>\n<summary><strong>待补充（1）<\/strong><\/summary>[\s\S]*窗口宽度[\s\S]*请补充出现遮挡时的窗口宽度/);
  assert.ok(!deduped.includes('待补充（2）'), 'missing_items and a finding describing the same item count once');
  const shortWords = summaryComment({ ...base, conclusion: 'needs_information', overview: '需要补充多项信息。', recommendation: '请逐项补充。', human: [],
    humanDecision: { kind: 'missing_info', question: '请补充下列信息。', missing_items: ['配置', '配置文件示例', '截图', 'URL', 'URL 有效期', 'id', 'width', 'X'] } });
  assert.match(shortWords, /<details open>\n<summary><strong>待补充（8）<\/strong><\/summary>/);
  for (const item of ['配置', '配置文件示例', '截图', 'URL', 'URL 有效期', 'id', 'width', 'X']) assert.ok(shortWords.includes(`- ${item}`), item);
  const mergedInfo = summaryComment({ ...base, conclusion: 'needs_information', overview: '需要补充配置信息。', recommendation: '请补充配置。',
    human: [{ text: '补充配置' }], humanDecision: { kind: 'missing_info', question: '配置在哪里？', missing_items: ['配置'] },
    pending: [
      { id: 'f1', title: '配置', body: '需要提供配置文件路径。', requires_human_decision: true, human_action: '补充配置' },
      { id: 'f2', title: '配置', body: '同时请说明配置文件示例。', requires_human_decision: true, human_action: '补充配置' },
    ] });
  assert.match(mergedInfo, /<details open>\n<summary><strong>待补充（1）<\/strong><\/summary>/);
  assert.ok(mergedInfo.includes('需要提供配置文件路径。') && mergedInfo.includes('同时请说明配置文件示例。'), 'merged finding details stay visible');
  assert.ok(!mergedInfo.includes('待补充（2）'), 'equivalent missing entries count once');
  const sharedAction = summaryComment({ ...base, conclusion: 'needs_information', overview: '需要补充两项信息。', recommendation: '请分别补充。',
    human: [{ text: '补充信息' }], humanDecision: { kind: 'missing_info', question: '请补充下列信息。', missing_items: ['窗口宽度', '浏览器版本'] },
    pending: [
      { id: 'f1', title: '窗口宽度', body: '请提供出现遮挡时的窗口宽度。', requires_human_decision: true, human_action: '补充信息' },
      { id: 'f2', title: '浏览器版本', body: '请提供浏览器的完整版本号。', requires_human_decision: true, human_action: '补充信息' },
    ] });
  assert.match(sharedAction, /<details open>\n<summary><strong>待补充（2）<\/strong><\/summary>/);
  assert.ok(sharedAction.includes('窗口宽度') && sharedAction.includes('浏览器版本'), 'distinct titles stay distinct despite shared human_action');
  assert.ok(sharedAction.includes('请提供出现遮挡时的窗口宽度。') && sharedAction.includes('请提供浏览器的完整版本号。'), 'both finding bodies stay visible');
  const actionFallback = summaryComment({ ...base, conclusion: 'needs_information', overview: '需要补充信息。', recommendation: '请补充。', human: [{ text: '补充信息' }],
    humanDecision: { kind: 'missing_info', question: '请补充。' },
    pending: [{ id: 'f1', body: '', requires_human_decision: true, human_action: '补充信息' }] });
  assert.match(actionFallback, /<details open>\n<summary><strong>待补充（1）<\/strong><\/summary>[\s\S]*补充信息/);
  const decision = summaryComment({ ...base, language: 'en', conclusion: 'human_decision_required', overview: 'Two options affect existing callers.', recommendation: 'Pick option A or B.',
    human: [{ text: 'Decide whether to keep the old parser' }], humanDecision: { kind: 'decision', question: 'Should the old parser stay as a fallback?', context: 'Callers depend on it.',
      options: [{ id: 'A', title: 'Keep fallback', pros: 'Compatible', cons: 'Larger test matrix', recommended: true }] },
    pending: [{ id: 'f1', title: 'Decision background', body: 'Keeping it doubles the test matrix.', requires_human_decision: true, human_action: 'Decide whether to keep the old parser' }] });
  assert.match(decision, /^\*\*Auto-development status\*\*: Not ready — human decision required/);
  assert.match(decision, /> \[!IMPORTANT\]\n> Needs a person \(1\)/);
  assert.ok(decision.includes('Should the old parser stay as a fallback?'));
  assert.ok(decision.includes('Pick option A or B.'));
  assert.match(decision, /Confirmed basis \(3\)/);
  assert.match(decision, /A\. Keep fallback \(Recommended\)/);
  assert.equal((decision.match(/<details/g) || []).length, 1, 'Issue decision basis uses a single <details> layer');
  assert.ok(!decision.includes('<summary>Details</summary>') && !decision.includes('### Needs a person') && !decision.includes('Summary at the end'), decision);
  const zhDecision = summaryComment({ ...base, conclusion: 'human_decision_required', overview: '旧解析器是否保留需要决定。', recommendation: '建议保留回退路径。',
    human: [{ text: '决定是否保留旧解析器' }], humanDecision: { kind: 'decision', question: '旧解析器是否保留为回退路径？',
      options: [{ id: 'A', title: '保留回退路径', pros: '兼容现有调用方', cons: '测试矩阵翻倍', recommended: true }, { id: 'B', title: '移除回退路径' }] } });
  assert.ok(zhDecision.includes('A. 保留回退路径（推荐）'), zhDecision);
  assert.ok(zhDecision.includes('B. 移除回退路径') && !zhDecision.includes('B. 移除回退路径（推荐）'), zhDecision);
  assert.ok(!zhDecision.includes('A. 保留回退路径 (推荐)'), 'Chinese recommended badge has no ASCII space or parentheses');
});

test('review delivery schema and validation preserve titles, severities and skipped files without changing development decisions (#81)', () => {
  const task = { id: 't', kind: 'task.request', object_number: 7, input: JSON.stringify({ target: { type: 'pr', number: 7 } }) };
  const prFiles = [{ filename: 'src/parse.js', patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+const b = a + 1;\n const c = 3;' }, { filename: 'assets/generated.css' }];
  const checked = validateReviewDelivery(task, {
    summary: 'Review.',
    findings: [{ id: 'F1', format: 'inline', path: 'src/parse.js', line: 2, body: 'Issue body', title: 'Short title', severity: 'high', actionable: true, within_goal: true, selection_reason: 'changed line' }, { id: 'F2', format: 'discussion', body: 'Other', severity: 'low' }],
    skipped_files: [{ path: 'assets/generated.css', reason: 'generated' }],
  }, prFiles);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.value.findings[0], { id: 'F1', format: 'inline', path: 'src/parse.js', line: 2, side: 'RIGHT', body: 'Issue body', title: 'Short title', severity: 'high', actionable: true, requires_human_decision: false });
  assert.equal('within_goal' in checked.value.findings[0], false, 'presentation validation must not inject development decision fields');
  assert.equal('selection_reason' in checked.value.findings[0], false, 'presentation validation keeps the minimal normalized finding shape');
  assert.deepEqual(checked.value.skipped_files, [{ path: 'assets/generated.css', reason: 'generated' }]);
  for (const [bad, pattern] of [
    [{ findings: [{ body: 'b', format: 'discussion', title: 'two\nlines' }] }, /title/],
    [{ findings: [{ body: 'b', format: 'discussion', title: 'x'.repeat(161) }] }, /title/],
    [{ findings: [{ body: 'b', format: 'discussion', severity: 'critical' }] }, /severity/],
    [{ skipped_files: [{ path: 'assets/generated.css' }] }, /reason/],
    [{ skipped_files: [{ path: 'not-in-diff.css', reason: 'generated' }] }, /not a changed file/],
  ]) assert.equal(validateReviewDelivery(task, { summary: 's', ...bad }, prFiles).ok, false, JSON.stringify(bad));
  const valid = { summary: 's', findings: [], requires_code_change: false, issue_requests_code: false, clarification_required: false, implementation_goal: '', request_quote: '' };
  const review = validateReview({ ...valid, skipped_files: [{ path: 'a.css', reason: 'generated' }], findings: [{ body: 'b', format: 'discussion', selection_reason: 'x', title: 'Short', severity: 'medium' }] });
  assert.equal(review.findings[0].title, 'Short');
  assert.equal(review.findings[0].severity, 'medium');
  assert.deepEqual(review.skipped_files, [{ path: 'a.css', reason: 'generated' }]);
  assert.throws(() => validateReview({ ...valid, findings: [{ body: 'b', format: 'discussion', selection_reason: 'x', title: 'a\nb' }] }), /model_finding_invalid/);
  assert.throws(() => validateReview({ ...valid, skipped_files: [{ path: 'a.css', reason: '' }] }), /model_review_invalid/);
  const reviewTool = tools({ workspaceWrite: false, completion: 'review' }).find(tool => tool.function.name === 'finish_review');
  const finishProps = reviewTool.function.parameters.properties;
  assert.ok(finishProps.skipped_files);
  assert.ok(finishProps.findings.items.properties.title);
  assert.deepEqual(finishProps.findings.items.properties.severity.enum, ['low', 'medium', 'high']);
  const postProps = postReviewTool.function.parameters.properties;
  assert.ok(postProps.skipped_files && postProps.findings.items.properties.title && postProps.findings.items.properties.severity);
});

test('Issue review summaryComment renders localized auto-development status header when conclusion is provided (#1215)', () => {
  const base = { overview: 'Summary.', discussion: [], coverage: 'Reviewed commit: x', resolved: [], human: [] };
  assert.match(summaryComment({ ...base, language: 'zh', conclusion: 'ready_for_development' }), /^\*\*自动开发状态\*\*：可开发/);
  assert.match(summaryComment({ ...base, language: 'zh', conclusion: 'needs_information' }), /^\*\*自动开发状态\*\*：暂不可开发（需补充信息）/);
  assert.match(summaryComment({ ...base, language: 'zh', conclusion: 'human_decision_required' }), /^\*\*自动开发状态\*\*：暂不可开发（需人工决定）/);
  assert.match(summaryComment({ ...base, language: 'zh', conclusion: 'no_code_change' }), /^\*\*自动开发状态\*\*：无需改代码/);
  assert.match(summaryComment({ ...base, language: 'en', conclusion: 'needs_information' }), /^\*\*Auto-development status\*\*: Not ready — needs more information/);
  assert.match(summaryComment({ ...base, language: 'en', conclusion: 'human_decision_required' }), /^\*\*Auto-development status\*\*: Not ready — human decision required/);
  // Without conclusion (PR reviews), no status header is prepended.
  assert.equal(summaryComment({ ...base, language: 'en' }).startsWith('Summary.'), true);
});


test('an unconfirmed summary PATCH can be replayed against its existing anchor', async t => {
  const f = await fixture(t);
  await f.review('a', { summary: 'first review' });
  const anchor = f.state.comments[0].id;
  f.state.failPatch = true;
  await assert.rejects(f.review('b', { summary: 'second review' }), error => error.code === 'github_response_unknown');
  const [receipt] = await f.h.store.pg.sql`SELECT task_id,state FROM github_effects WHERE state='unknown' AND kind='comment'`;
  f.state.failPatch = false;
  await f.review('b', { summary: 'second review' }, undefined, true, { id: receipt.task_id, round: 1 });
  assert.deepEqual(f.state.comments.map(c => c.id), [anchor]);
  assert.match(f.state.comments[0].body, /second review/);
});

test('an unconfirmed summary replay recovers the remote comment and rebuilds its index', async t => {
  const f = await fixture(t);
  const { id } = await f.review('a', { summary: 'one review' }, { language: 'en' });
  const commentId = String(f.state.comments[0].id), writes = f.state.requests.length;
  await f.h.store.pg.sql`UPDATE github_effects SET state='unknown',response=NULL WHERE task_id=${id} AND kind='comment'`;
  await f.h.store.pg.sql`DELETE FROM review_summaries`;
  await f.review('a', { summary: 'one review' }, { language: 'en' }, true, { id, round: 1 });
  assert.equal(f.state.comments.length, 1);
  assert.ok(f.state.requests.slice(writes).some(request => request === 'GET /repos/fixture/project-101/issues/7/comments'));
  assert.equal((await f.h.store.pg.sql`SELECT comment_id FROM review_summaries`)[0].comment_id, commentId);
});

test('reviewFooter formats compact single-line localized metadata and carried comment_id narrows title and human_action (#384)', async t => {
  const sha1 = '1234567890abcdef1234567890abcdef12345678';
  const sha2 = 'abcdef1234567890abcdef1234567890abcdef12';
  const sha3 = 'fedcba9876543210fedcba9876543210fedcba98';
  assert.equal(
    reviewFooter({ language: 'zh', reviewedSha: sha1, coverage: ['PR #42（3 个文件）'] }),
    '*检视提交 `1234567` · 覆盖 PR #42（3 个文件）*',
  );
  assert.equal(
    reviewFooter({ language: 'zh', reviewedSha: sha2, earlierHeads: [sha1, sha2, sha3, sha1], coverage: ['PR #42（3 个文件）'] }),
    '*检视提交 `abcdef1` · 含前序提交 `1234567`、`fedcba9` · 覆盖 PR #42（3 个文件）*',
  );
  assert.equal(
    reviewFooter({ language: 'en', reviewedSha: sha1, coverage: ['PR #42 (1 file)'] }),
    '*Reviewed commit `1234567` · Coverage: PR #42 (1 file)*',
  );
  assert.equal(
    reviewFooter({ language: 'en', reviewedSha: sha2, earlierHeads: [sha1, sha2], coverage: ['PR #42 (3 files)'] }),
    '*Reviewed commit `abcdef1` · Earlier heads: `1234567` · Coverage: PR #42 (3 files)*',
  );
  assert.equal(
    reviewFooter({ language: 'zh', reviewedSha: 'HEAD', coverage: ['Issue #9'] }),
    '*检视提交 `HEAD` · 覆盖 Issue #9*',
  );
  assert.equal(reviewFooter({ language: 'zh' }), '');

  const f = await fixture(t);
  await f.review('a', {
    summary: '发现一处多子项问题。',
    coverage: ['PR #7（1 个文件）'],
    findings: [{
      ...inlineFinding,
      title: '旧标题：缺空值检查且需确认兼容策略',
      requires_human_decision: true,
      human_action: '修复空值检查并确认兼容策略',
    }],
  }, { language: 'zh' });
  const firstInline = f.state.reviewComments[0];
  assert.match(f.state.reviews[0].body, /^\*检视提交 `aaaaaaa` · 覆盖 PR #7（1 个文件）\*\n\n<!-- dept-bot:/);
  assert.match(f.state.comments[0].body, /\*检视提交 `aaaaaaa` · 覆盖 PR #7（1 个文件）\*\n\n<!-- dept-bot:/);

  // Follow-up round: the code bug part is fixed, so carrying comment_id narrows title and human_action to the remaining open decision.
  await f.review('b', {
    summary: '空值检查已修复，剩余兼容策略待确认。',
    reviewed_heads: ['a'.repeat(40), 'b'.repeat(40)],
    coverage: ['PR #7（1 个文件）'],
    findings: [{
      ...inlineFinding,
      id: 'f-carried-narrowed',
      comment_id: firstInline.id,
      title: '确认是否保留旧接口兼容行为',
      requires_human_decision: true,
      human_action: '确认是否保留旧接口兼容行为',
    }],
  }, { language: 'zh' });
  const updated = f.state.comments[0].body;
  assert.ok(updated.includes(`[确认是否保留旧接口兼容行为](${firstInline.html_url})`), updated);
  assert.ok(!updated.includes('旧标题：缺空值检查且需确认兼容策略'), updated);
  assert.ok(updated.includes('需要人工处理 1 项：确认是否保留旧接口兼容行为'), updated);
  assert.match(updated, /\*检视提交 `bbbbbbb` · 含前序提交 `aaaaaaa` · 覆盖 PR #7（1 个文件）\*\n\n<!-- dept-bot:/);
  assert.equal(f.state.reviewComments.length, 1, 'carried inline comment is not re-posted');
});

test('an inline finding with a suggested replacement posts a commit-suggestion block, and degrades fenced when unanchorable', async t => {
  const f = await fixture(t);
  // Anchored on the diff: the suggestion renders as a GitHub-native suggestion block inside the inline review comment.
  await f.review('b', { summary: 'Summary', findings: [{ ...inlineFinding, suggested_replacement: 'const b = a;' }] });
  const posted = f.state.reviewComments[0].body;
  assert.ok(posted.includes('Off by one: `b` should be `a`.\n\n```suggestion\nconst b = a;\n```\n\n<!-- dept-bot-finding:f-inline -->'), JSON.stringify(posted));
  assert.equal(findingMarkerId(posted), 'f-inline');
  // No anchor in the live diff: the finding is not posted as a review comment; the block degrades into the summary
  // comment's pending details, fenced (indented by the renderer) but not clickable.
  await f.review('c', { summary: 'Degrade', findings: [{ ...inlineFinding, suggested_replacement: 'const b = a;' }] }, { language: 'zh', files: [{ filename: 'other.js', patch: '@@ -1 +1 @@\n+x' }] });
  assert.equal(f.state.reviewComments.length, 1);
  const summary = f.state.comments[0].body;
  assert.ok(summary.includes('```suggestion'), JSON.stringify(summary));
  assert.ok(summary.includes('const b = a;'), JSON.stringify(summary));
});

test('non-blocking suggestions (actionable: false) are clearly labeled in both inline comments and summary without duplicating prefixes (#458)', async t => {
  const f = await fixture(t);
  await f.review('a', {
    summary: '整体改动清晰，附一条非阻塞建议。',
    findings: [
      {
        id: 'F1',
        title: '空指针保护缺失',
        severity: 'high',
        body: '入参为空时会直接抛错。',
        format: 'inline',
        path: 'src/parse.js',
        line: 2,
        side: 'RIGHT',
        actionable: true,
        requires_human_decision: false,
      },
      {
        id: 'F2',
        title: '可选简化注释措辞',
        severity: 'low',
        body: '可将注释中的缩写展开，便于首次阅读。',
        format: 'inline',
        path: 'src/parse.js',
        line: 3,
        side: 'RIGHT',
        actionable: false,
        requires_human_decision: false,
      },
    ],
  }, { language: 'zh' });
  const [blockingInline, nonBlockingInline] = f.state.reviewComments;
  assert.ok(!blockingInline.body.startsWith('**[非阻塞建议]**'), blockingInline.body);
  assert.ok(nonBlockingInline.body.startsWith('**[非阻塞建议]** 可将注释中的缩写展开'), nonBlockingInline.body);
  const zhSummary = f.state.comments[0].body;
  assert.match(zhSummary, /`高` \*\*\[空指针保护缺失\]\([^)]+\)\*\* · 本轮新增(?! · 非阻塞建议)/);
  assert.match(zhSummary, /`低` \*\*\[可选简化注释措辞\]\([^)]+\)\*\* · 本轮新增 · 非阻塞建议/);

  // English rendering + idempotent prefixing when body already starts with **[Non-blocking]**.
  await f.review('b', {
    summary: 'Clean change with one optional suggestion.',
    findings: [
      {
        id: 'F3',
        title: 'Clarify option name',
        severity: 'low',
        body: '**[Non-blocking]** Consider renaming opt to retryLimit.',
        format: 'inline',
        path: 'src/parse.js',
        line: 2,
        side: 'RIGHT',
        actionable: false,
        requires_human_decision: false,
      },
    ],
  }, { language: 'en' });
  const enInline = f.state.reviewComments.at(-1);
  assert.ok(enInline.body.startsWith('**[Non-blocking]** Consider renaming'), enInline.body);
  assert.ok(!enInline.body.startsWith('**[Non-blocking]** **[Non-blocking]**'), enInline.body);
  const enSummary = f.state.comments[0].body;
  assert.match(enSummary, /`low` \*\*\[Clarify option name\]\([^)]+\)\*\* · new this round · non-blocking/);
});
