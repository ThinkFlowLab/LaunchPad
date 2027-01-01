import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { seed } from '../../../fixtures/store.mjs';

// A pull_request delivery writes the Issue's linked pull request projection (#61), and the Issue detail serves it:
// closing keywords only, state kept on close, an edit removing the link it dropped.

const PR_HEADERS = { 'X-GitHub-Event': 'pull_request' };

test('the Issue detail lists the human PRs whose closing keywords link it, with CI and merge state', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',7,'被人类 PR 关联的 Issue','open',0,'2026-12-01T00:00:00Z')`);

  const pr = (overrides = {}) => ({
    number: 12,
    title: 'fix: 登录',
    state: 'open',
    draft: false,
    merged: false,
    body: 'Closes #7',
    user: { login: 'alice' },
    additions: 9,
    deletions: 3,
    changed_files: 2,
    head: { sha: 'a'.repeat(40), ref: 'fix-login' },
    base: { ref: 'main' },
    mergeable: true,
    mergeable_state: 'clean',
    html_url: 'https://github.com/acme/widgets/pull/12',
    ...overrides,
  });
  const hook = (delivery, payload) => h.hook(a.path, a.secret, delivery, {
    repository: { id: 101, full_name: 'acme/widgets' }, ...payload,
  }, PR_HEADERS);

  await hook('pr-link-open', { action: 'opened', pull_request: pr() });
  await seed(h.store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
    VALUES('101',?,'check:unit','unit','completed','success',NULL,'2026-12-02T01:00:00Z')`, 'a'.repeat(40));

  let detail = await admin('/api/board/issues/101/7');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.linked_pull_requests_total, 1);
  const [card] = detail.value.linked_pull_requests;
  assert.equal(card.number, 12);
  assert.equal(card.author, 'alice');
  assert.equal(card.state, 'open');
  assert.equal(card.mergeable, true);
  assert.deepEqual(card.checks, { total: 1, passed: 1, failed: 0, running: 0 });
  assert.equal(card.linked_by, 'closing_keyword');

  await hook('pr-link-close', { action: 'closed', pull_request: pr({ state: 'closed', merged: true, merged_at: '2026-12-03T00:00:00Z' }) });
  detail = await admin('/api/board/issues/101/7');
  assert.equal(detail.value.linked_pull_requests[0].state, 'merged');

  await hook('pr-link-edit', { action: 'edited', pull_request: pr({ state: 'closed', merged: true, body: 'Refs #7 only' }) });
  detail = await admin('/api/board/issues/101/7');
  assert.equal(detail.value.linked_pull_requests_total, 0, 'the body no longer closes the Issue');
  assert.deepEqual(detail.value.linked_pull_requests, []);
});

test('a PR that closes another repository Issue is not linked to this repository\'s same-numbered Issue', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',9,'本地 Issue','open',0,'2026-12-01T00:00:00Z')`);

  await h.hook(a.path, a.secret, 'pr-cross-repo', {
    repository: { id: 101, full_name: 'acme/widgets' },
    action: 'opened',
    pull_request: { number: 20, title: 'other repo', state: 'open', body: 'Closes other/repo#9', user: { login: 'bob' } },
  }, PR_HEADERS);

  const detail = await admin('/api/board/issues/101/9');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.linked_pull_requests_total, 0);
});

test('the Issue detail also lists bot PRs from bot_pull_requests without duplicating closing-keyword links (#608)', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await seed(h.store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',3,'出库数量超过库存时库存会变成负数','open',0,'2026-12-01T00:00:00Z')`);
  await seed(h.store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','pr',10,'fix: clamp outgoing stock','open',0,'2026-12-02T00:00:00Z')`);
  await seed(h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at)
    VALUES('t-dev-3','101','development.issue','pr_opened','开发 Issue #3','{}',?,3,'2026-12-01T00:00:00Z','2026-12-02T00:00:00Z')`,
    JSON.stringify({ pr_number: 10, pr_url: 'https://github.com/acme/widgets/pull/10' }));
  await seed(h.store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
    VALUES('101',10,'pr-10','999','101','bot/issue-3',?,'t-dev-3',1)`, 'b'.repeat(40));
  await seed(h.store, `INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at)
    VALUES('101',?,'status:gate','gate','completed','success',NULL,'2026-12-02T01:00:00Z')`, 'b'.repeat(40));

  // Even without a pull_request_links row (e.g., partial PR using Refs #3), the Issue detail includes PR #10.
  let detail = await admin('/api/board/issues/101/3');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.issue.pr.number, 10);
  assert.equal(detail.value.linked_pull_requests_total, 1);
  assert.equal(detail.value.linked_pull_requests[0].number, 10);
  assert.equal(detail.value.linked_pull_requests[0].linked_by, 'bot_source_issue');
  assert.equal(detail.value.linked_pull_requests[0].is_bot_pr, true);
  assert.deepEqual(detail.value.linked_pull_requests[0].checks, { total: 1, passed: 1, failed: 0, running: 0 });

  // Once a closing-keyword webhook arrives for the same PR #10, it is deduplicated into a single row.
  await h.hook(a.path, a.secret, 'pr-bot-close-kw', {
    repository: { id: 101, full_name: 'acme/widgets' },
    action: 'opened',
    pull_request: {
      number: 10, title: 'fix: clamp outgoing stock', state: 'open', draft: false, merged: false,
      body: 'Closes #3', user: { login: 'launchpad-bot' }, additions: 12, deletions: 4, changed_files: 2,
      head: { sha: 'b'.repeat(40), ref: 'bot/issue-3' }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean',
      html_url: 'https://github.com/acme/widgets/pull/10',
    },
  }, PR_HEADERS);
  detail = await admin('/api/board/issues/101/3');
  assert.equal(detail.status, 200);
  assert.equal(detail.value.linked_pull_requests_total, 1);
  assert.equal(detail.value.linked_pull_requests[0].linked_by, 'closing_keyword');
  assert.equal(detail.value.linked_pull_requests[0].additions, 12);

  // A reopened bot PR with historical closed_at in pr_lifecycle_metrics stays 'open' in linked_pull_requests.
  await seed(h.store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','issue',4,'重开 Bot PR 的 Issue','open',0,'2026-12-01T00:00:00Z')`);
  await seed(h.store, `INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen)
    VALUES('101','pr',11,'fix: reopened bot PR','open',0,'2026-12-02T00:00:00Z')`);
  await seed(h.store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,result,object_number,created_at,updated_at)
    VALUES('t-dev-4','101','development.issue','pr_opened','开发 Issue #4','{}',?,4,'2026-12-01T00:00:00Z','2026-12-02T00:00:00Z')`,
    JSON.stringify({ pr_number: 11, pr_url: 'https://github.com/acme/widgets/pull/11' }));
  await seed(h.store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
    VALUES('101',11,'pr-11','999','101','bot/issue-4',?,'t-dev-4',0)`, 'c'.repeat(40));
  await h.store.pg.sql`INSERT INTO pr_lifecycle_metrics(repository_id,pr_number,title,state,is_draft,is_bot_pr,author_login,base_ref,head_ref,head_sha,mergeable_state,created_at,merged_at,closed_at,updated_at)
    VALUES('101',11,'fix: reopened bot PR','open',0,1,'launchpad-bot','main','bot/issue-4',${'c'.repeat(40)},'clean','2026-12-01T00:00:00Z',NULL,'2026-12-01T12:00:00Z','2026-12-02T00:00:00Z')`;
  const detailReopened = await admin('/api/board/issues/101/4');
  assert.equal(detailReopened.status, 200);
  assert.equal(detailReopened.value.linked_pull_requests_total, 1);
  assert.equal(detailReopened.value.linked_pull_requests[0].state, 'open');
});
