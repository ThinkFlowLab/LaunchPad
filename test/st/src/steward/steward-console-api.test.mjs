import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { usersChanged } from '../../../../dist/identity/users.js';
import { isStewardPullRequestPaused, pauseStewardPullRequest } from '../../../../dist/steward/authorizations.js';
import { STEWARD_BREAKER_PAUSED_BY, STEWARD_BUDGETS } from '../../../../dist/steward/limits.js';
import { insertTask } from '../../../../dist/tasks/repo/tasks.js';

// #47: the steward panels of the console, through the API. A pull request's pause, budget and recent actions are read by
// the author of the pull request and by the project's administrators, and by nobody else: a person who is neither is
// refused alike whether the pull request is paused or not, so the refusal tells nothing about it.

const PULL_REQUEST = '/api/repositories/301/steward/pull-requests/';
const RESUME = pr => `${PULL_REQUEST}${pr}/resume`;
const PROJECT = '/api/repositories/301/steward';
const REFUSED = { error: 'steward_pull_request_forbidden' };

async function fixture(t) {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '301');
  await repository(admin, acc.id, '302');
  const sql = h.store.pg.sql;
  const signIn = async (username, { repository_ids = [], reader = false, identity = null } = {}) => {
    const password = testPassword();
    assert.equal((await admin('/api/users', 'POST', { username, password, role: 'project_admin', repository_ids })).status, 201);
    const client = h.client();
    assert.equal((await client('/api/auth/login', 'POST', { username, password })).status, 200);
    const principal = (await admin('/api/users')).value.users.find(user => user.username === username);
    // A read-only member of the project: no grant beyond reading it.
    if (reader) {
      assert.equal((await admin('/api/identity/grants', 'POST', {
        principal_id: principal.id, tenant_id: 'github.com:10', project_id: '301', capabilities: ['tasks.read'],
      })).status, 201);
    }
    if (identity) {
      await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
        VALUES (${'gh-' + username}, ${principal.id}, 'github', 'github.com', '', '', ${identity}, ${username}, 'active', now())`;
      await usersChanged(h.store);
      await h.store.directory.changed(['users', 'principals', 'external_identities']);
    }
    return { client, principal };
  };
  // One ledger row, written `minutesAgo`. The ledger is the steward's own record of what it did about a pull request.
  const ledger = (pr, githubUserId, result, reason, minutesAgo, writeKind = null) => sql`INSERT INTO steward_actions
    (repository_id, pr_number, kind, github_user_id, result, reason, write_kind, created_at)
    VALUES ('301', ${pr}, 'ci_failure_watch', ${githubUserId}, ${result}, ${reason}, ${writeKind}, now() - ${minutesAgo} * interval '1 minute')`;
  return { h, admin, sql, signIn, ledger };
}

test('the author of a pull request reads its pause, budget and actions through the panel, and resumes it once', async t => {
  const { h, admin, sql, signIn, ledger } = await fixture(t);
  const author = await signIn('panel-author', { reader: true, identity: '60601' });
  await ledger(7, '60601', 'pushed', null, 40, 'push');
  await ledger(7, '60601', 'denied', 'steward_disabled', 35);
  await ledger(7, '60601', 'failed', null, 30);
  await ledger(7, '60601', 'failed', null, 20);
  await ledger(7, '60601', 'failed', null, 10);
  await ledger(7, '60601', 'denied', 'failure_breaker_tripped', 5);
  await ledger(8, '60999', 'pushed', null, 3, 'push');
  await pauseStewardPullRequest(sql, { repository_id: '301', pr_number: 7, paused_by: STEWARD_BREAKER_PAUSED_BY, now: new Date('2027-01-01T04:00:00Z') });
  const ledgerRows = async pr => (await sql`SELECT id FROM steward_actions WHERE repository_id='301' AND pr_number=${pr}`).length;

  const panel = await author.client(`${PULL_REQUEST}7`);
  assert.equal(panel.status, 200);
  assert.deepEqual({ ...panel.value, actions: panel.value.actions.map(action => [action.result, action.reason]) }, {
    repository_id: '301', pr_number: 7,
    pause: { paused_by: STEWARD_BREAKER_PAUSED_BY, paused_at: '2027-01-01T04:00:00.000Z', kind: 'failure_breaker' },
    can_resume: true,
    // The author reads this pull request's day and run of failures, and not the project's hour.
    budgets: {
      pull_request_actions: { used: 4, limit: STEWARD_BUDGETS.pull_request_actions_per_day, exhausted: false },
      // The run of failures starts over after the row that says the steward stopped for that reason, which is the newest row.
      consecutive_failures: { used: 0, limit: STEWARD_BUDGETS.consecutive_failures, exhausted: false },
    },
    // Newest first. The two gates read as one on the panel, as they do on the pull request.
    actions: [
      ['denied', 'failure_breaker_tripped'], ['failed', null], ['failed', null], ['failed', null], ['denied', 'steward_unauthorized'], ['pushed', null],
    ],
  });

  const resumed = await author.client(RESUME(7), 'POST', {});
  // A write through the project routes answers 201, like the other project routes.
  assert.deepEqual([resumed.status, resumed.value], [201, { repository_id: '301', pr_number: 7, resumed: true }]);
  assert.equal(await isStewardPullRequestPaused(sql, { repository_id: '301', pr_number: 7 }), false);
  // Resuming ends the pause and touches nothing else: the ledger keeps every row, and the audit says who resumed.
  assert.equal(await ledgerRows(7), 6);
  await h.store.auditWritten();
  assert.deepEqual((await sql`SELECT user_id, action, resource_id, repository_id FROM audit WHERE action='steward_pause.resume'`)
    .map(row => [row.user_id, row.action, row.resource_id, row.repository_id]), [[author.principal.id, 'steward_pause.resume', '301#7', '301']]);
  const after = await author.client(`${PULL_REQUEST}7`);
  assert.deepEqual([after.value.pause, after.value.can_resume, after.value.budgets.pull_request_actions.used], [null, false, 4]);

  // A repeated resume is harmless and says that it did nothing.
  assert.deepEqual((await author.client(RESUME(7), 'POST', {})).value, { repository_id: '301', pr_number: 7, resumed: false });
  // The resume takes an empty body, and the panel is read, not written.
  const unknown = await author.client(RESUME(7), 'POST', { paused_by: 'nobody' });
  assert.deepEqual([unknown.status, unknown.value.error], [400, 'unknown_field']);
  // The panel is read, never written, and the resume is a POST alone.
  for (const [path, method] of [[`${PULL_REQUEST}7`, 'PUT'], [`${PULL_REQUEST}7`, 'DELETE'], [RESUME(7), 'DELETE'], [RESUME(7), 'PUT'], [PROJECT, 'POST']]) {
    const refused = await admin(path, method, {});
    assert.deepEqual([refused.status, refused.value.error], [405, 'method_not_allowed'], `${method} ${path}`);
  }
});

test('a person who is neither the author nor a project administrator is refused alike whether the pull request is paused or not', async t => {
  const { h, sql, signIn, ledger } = await fixture(t);
  const member = await signIn('panel-member', { reader: true, identity: '60999' });
  const withoutIdentity = await signIn('panel-noidentity', { reader: true });
  const outsider = await signIn('panel-outsider', { repository_ids: ['302'] });
  await ledger(7, '60601', 'failed', null, 10);
  await ledger(9, '60601', 'failed', null, 10);
  await pauseStewardPullRequest(sql, { repository_id: '301', pr_number: 7, paused_by: STEWARD_BREAKER_PAUSED_BY });
  // Pull request 7 is paused, 9 is not, and 11 has no ledger row at all.
  for (const client of [member.client, withoutIdentity.client, outsider.client]) {
    for (const pr of [7, 9, 11]) {
      const read = await client(`${PULL_REQUEST}${pr}`);
      const resume = await client(RESUME(pr), 'POST', {});
      // The same status, error and body for a paused pull request and for one that is not paused, on both endpoints.
      assert.equal(read.status, 403);
      assert.deepEqual(read.value, outsider.client === client ? { error: 'repository_forbidden' } : REFUSED);
      assert.deepEqual([resume.status, resume.value], [read.status, read.value], `resume ${pr}`);
    }
  }
  assert.equal(JSON.stringify((await member.client(`${PULL_REQUEST}7`)).value).includes('paused'), false);
  // Nobody's refusal ended the pause.
  assert.equal(await isStewardPullRequestPaused(sql, { repository_id: '301', pr_number: 7 }), true);
  // A project the reader does not belong to and an anonymous request are refused before the panel is read.
  assert.equal((await h.client()(PROJECT)).status, 401);
  assert.equal((await h.client()(`${PULL_REQUEST}7`)).status, 401);
  assert.equal((await h.client()(RESUME(7), 'POST', {})).status, 401);
});

test('a project administrator and a platform administrator read any pull request with the project hour, and the project section', async t => {
  const { admin, sql, signIn, ledger } = await fixture(t);
  const administrator = await signIn('panel-admin', { repository_ids: ['301'] });
  const author = await signIn('panel-author', { reader: true, identity: '60601' });
  const member = await signIn('panel-member', { reader: true });
  await ledger(7, '60601', 'denied', 'steward_disabled', 35);
  await ledger(7, '60601', 'pushed', null, 30, 'push');
  await ledger(8, '60222', 'pushed', null, 20, 'push');
  await ledger(8, '60222', 'suggested', 'fork_pull_request', 15, 'comment');
  await pauseStewardPullRequest(sql, { repository_id: '301', pr_number: 7, paused_by: STEWARD_BREAKER_PAUSED_BY, now: new Date('2027-01-01T04:00:00Z') });
  await pauseStewardPullRequest(sql, { repository_id: '301', pr_number: 8, paused_by: 'administrator', now: new Date('2027-01-01T03:00:00Z') });

  // An administrator reads which gate was missing, and the project's hour on the panel.
  for (const client of [administrator.client, admin]) {
    const panel = await client(`${PULL_REQUEST}7`);
    assert.equal(panel.status, 200);
    assert.deepEqual([panel.value.actions.map(action => action.reason), panel.value.budgets], [
      [null, 'steward_disabled'],
      {
        pull_request_actions: { used: 1, limit: STEWARD_BUDGETS.pull_request_actions_per_day, exhausted: false },
        consecutive_failures: { used: 0, limit: STEWARD_BUDGETS.consecutive_failures, exhausted: false },
        // Both pushes of the hour count, on either pull request.
        repository_pushes: { used: 2, limit: STEWARD_BUDGETS.repository_pushes_per_hour, exhausted: false },
      },
    ]);
    const section = await client(PROJECT);
    assert.equal(section.status, 200);
    assert.deepEqual({ ...section.value, actions: section.value.actions.map(action => [action.result, action.reason, action.pr_number]) }, {
      repository_id: '301', steward_enabled: false,
      budgets: { repository_pushes: { used: 2, limit: STEWARD_BUDGETS.repository_pushes_per_hour, exhausted: false } },
      paused: [
        { pr_number: 7, paused_by: STEWARD_BREAKER_PAUSED_BY, paused_at: '2027-01-01T04:00:00.000Z', kind: 'failure_breaker' },
        { pr_number: 8, paused_by: 'administrator', paused_at: '2027-01-01T03:00:00.000Z', kind: 'manual' },
      ],
      // The project's actions, newest first, with the reason as it was recorded.
      actions: [['suggested', 'fork_pull_request', 8], ['pushed', null, 8], ['pushed', null, 7], ['denied', 'steward_disabled', 7]],
    });
    assert.deepEqual(Object.keys(section.value.actions[0]).sort(), ['created_at', 'id', 'kind', 'pr_number', 'reason', 'result', 'write_kind', 'write_replayed']);
    assert.deepEqual([typeof section.value.actions[0].id, typeof section.value.actions[0].created_at, section.value.actions[0].write_kind], ['number', 'string', 'comment']);
  }
  // The switch is read from the project's policy.
  await sql`UPDATE policies SET steward_enabled=1 WHERE repository_id='301'`;
  assert.equal((await administrator.client(PROJECT)).value.steward_enabled, true);

  // Only administrators read the project section: the author and a read-only member do not.
  for (const refused of [author.client, member.client]) {
    assert.deepEqual([(await refused(PROJECT)).status, (await refused(PROJECT)).value.error], [403, 'capability_forbidden']);
  }
  assert.equal((await administrator.client(PROJECT, 'POST', {})).status, 405);
  // An administrator resumes a pull request paused by its failures.
  assert.deepEqual((await administrator.client(RESUME(7), 'POST', {})).value, { repository_id: '301', pr_number: 7, resumed: true });
});

test('a paused pull request that the ledger has no row for is reached by administrators only', async t => {
  const { admin, sql, signIn } = await fixture(t);
  const author = await signIn('panel-author', { reader: true, identity: '60601' });
  const administrator = await signIn('panel-admin', { repository_ids: ['301'] });
  await pauseStewardPullRequest(sql, { repository_id: '301', pr_number: 8, paused_by: 'administrator' });
  // There is no row that says who the author of pull request 8 is, so the author cannot be matched.
  const refused = await author.client(`${PULL_REQUEST}8`);
  assert.deepEqual([refused.status, refused.value], [403, REFUSED]);
  assert.deepEqual((await author.client(RESUME(8), 'POST', {})).value, REFUSED);
  for (const client of [administrator.client, admin]) {
    assert.deepEqual((await client(`${PULL_REQUEST}8`)).value.pause, {
      paused_by: 'administrator', paused_at: (await client(`${PULL_REQUEST}8`)).value.pause.paused_at, kind: 'manual',
    });
  }
  assert.deepEqual((await admin(RESUME(8), 'POST', {})).value, { repository_id: '301', pr_number: 8, resumed: true });
  assert.equal(await isStewardPullRequestPaused(sql, { repository_id: '301', pr_number: 8 }), false);
});

test('the detail of a steward task names the capability it is about, and no other answer carries it', async t => {
  const { h, signIn } = await fixture(t);
  const member = await signIn('task-reader', { reader: true });
  await insertTask(h.store, { id: 'steward-detail-1', repository_id: '301', kind: 'task.request', status: 'queued', summary: 'steward', object_number: 7,
    input: { prompt: 'the private words of the request', object_type: 'pull_request', steward: { capability: 'ci_failure_watch' } } }, { steward: true });
  await insertTask(h.store, { id: 'steward-detail-2', repository_id: '301', kind: 'task.request', status: 'queued', summary: 'plain', object_number: 9, input: { prompt: 'x' } });
  const steward = await member.client('/api/tasks/steward-detail-1');
  assert.equal(steward.status, 200);
  assert.equal(steward.value.steward?.capability, 'ci_failure_watch');
  assert.equal(JSON.stringify(steward.value).includes('the private words of the request'), false, 'the input the marker was read from is not part of the detail');
  const plain = await member.client('/api/tasks/steward-detail-2');
  assert.equal(plain.status, 200);
  assert.equal(plain.value.steward, null);
  const list = await member.client('/api/tasks');
  assert.equal(list.status, 200);
  assert.ok(list.value.tasks.length >= 2);
  assert.ok(list.value.tasks.every(task => !('steward' in task)), 'the list does not carry it');
});
