import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { copyAll } from '../../../fixtures/identity-copies.mjs';
import { approvalProposalApi } from '../../../../dist/approval/assistant/api.js';
import { generateProposal } from '../../../../dist/approval/assistant/proposal.js';
import { REPLAY_LIMIT_MS, ReplayPullRequestsUnread } from '../../../../dist/approval/assistant/replay.js';
import { resolveActor } from '../../../../dist/identity/authorization.js';

const REPO = '201';
const policyPath = `/api/repositories/${REPO}/approval-policy`;
const path = (suffix = '') => `${policyPath}/proposals${suffix}`;
const UNKNOWN = '0'.repeat(48);
const INSTRUCTION = 'Database changes need two approvals.';

const risk = (id, overrides = {}) => ({
  id, name: id[0].toUpperCase() + id.slice(1), description: `A ${id} change.`, required_approvals: 1, ...overrides,
});
const docs = risk('docs', { required_approvals: 0, required_signals: ['ci_green'], auto_enqueue_when_green: true });
const routine = risk('routine');
const database = risk('database', { required_approvals: 2 });

/** A model's answer as the gateway returns it: the text of its single message. */
const answer = value => async () => (typeof value === 'string' ? value : JSON.stringify(value));
// Classifies by path, as a model would: a database path is a database change, documentation is documentation, the rest routine.
const classify = (policy, change) => JSON.stringify({
  matched_risk_type_ids: [change.files.some(file => file.startsWith('db/')) ? 'database'
    : change.files.some(file => /^(docs|README)/.test(file)) ? 'docs' : 'routine'],
});
const pull = (pr_number, files, reverted_by_pr_number = null) => ({
  pr_number, title: `Change ${pr_number}`, files, reverted_by_pr_number, merged_at: '2026-12-01T00:00:00.000Z',
});
const pulls = () => [
  pull(1, ['docs/a.md']), pull(2, ['src/a.ts']), pull(3, ['db/migrations/1.sql']),
  pull(4, ['db/schema.sql'], 10), pull(5, ['src/b.ts', 'docs/b.md']), pull(6, ['README.md']),
];
// The drafted list adds a type for database changes; everything else is the base.
const candidate = { risk_types: [docs, routine, database] };
const fakes = { draft: answer(candidate), classify, pulls };

const created = response => [200, 201].includes(response.status) ? response : assert.fail(JSON.stringify(response.value));
const sorted = rows => [...rows].sort();

test('proposal API: routes and permissions are enforced, and a project without a model drafts nothing', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, REPO);
  await repository(admin, acc.id, '202');

  // Anonymous callers are rejected, and a route of this API answers to no other method.
  const anonymous = h.client();
  assert.equal((await anonymous(path())).status, 401);
  assert.equal((await anonymous(path(), 'POST', { instruction: INSTRUCTION })).status, 401);
  for (const [method, suffix] of [['PUT', ''], ['POST', `/${UNKNOWN}`], ['GET', `/${UNKNOWN}/apply`]]) {
    assert.equal((await admin(path(suffix), method, method === 'GET' ? undefined : {})).status, 405, `${method} ${suffix}`);
  }
  assert.equal((await admin(path(`/${UNKNOWN}/confirm`), 'POST', {})).status, 404, 'an action the API does not have is no route of it');

  // Nothing is proposed yet, and an unknown proposal is not found.
  const listed = await admin(path());
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.value, { repository_id: REPO, proposals: [] });
  for (const [method, suffix, body] of [['GET', `/${UNKNOWN}`], ['POST', `/${UNKNOWN}/apply`, {}], ['POST', `/${UNKNOWN}/reject`, {}]]) {
    const missing = await admin(path(suffix), method, body);
    assert.equal(missing.status, 404, `${method} ${suffix}`);
    assert.equal(missing.value.error, 'approval_policy_proposal_not_found');
  }

  // The administrator of another project may not list, read, generate, apply or reject a proposal here.
  const ownPassword = testPassword(), otherPassword = testPassword();
  for (const [username, password, ids] of [['proposal201', ownPassword, [REPO]], ['proposal202', otherPassword, ['202']]]) {
    assert.equal((await admin('/api/users', 'POST', { username, password, role: 'project_admin', repository_ids: ids })).status, 201);
  }
  const own = h.client(), other = h.client();
  assert.equal((await own('/api/auth/login', 'POST', { username: 'proposal201', password: ownPassword })).status, 200);
  assert.equal((await other('/api/auth/login', 'POST', { username: 'proposal202', password: otherPassword })).status, 200);
  for (const [method, suffix, body] of [
    ['GET', ''], ['GET', `/${UNKNOWN}`], ['POST', '', { instruction: INSTRUCTION }],
    ['POST', `/${UNKNOWN}/apply`, {}], ['POST', `/${UNKNOWN}/reject`, {}],
  ]) {
    assert.equal((await other(path(suffix), method, body)).status, 403, `${method} ${suffix}`);
  }

  // Malformed requests are refused before a proposal is opened.
  assert.equal((await admin(path(), 'POST', {})).status, 400);
  assert.equal((await admin(path(), 'POST', { instruction: 'x'.repeat(2001) })).status, 400);
  assert.equal((await admin(path(), 'POST', { instruction: 'Add a risk type.', surprise: true })).status, 400);
  assert.equal((await admin(path(`/${UNKNOWN}/apply`), 'POST', { surprise: true })).status, 400);

  // Without a model the project cannot draft: each request is refused with the reason before any proposal is opened,
  // and the policy stays as it was.
  const before = await admin(policyPath);
  for (const client of [admin, own]) {
    const refused = await client(path(), 'POST', { instruction: INSTRUCTION });
    assert.equal(refused.status, 422);
    assert.equal(refused.value.error, 'approval_policy_proposal_failed');
    assert.equal(refused.value.detail.failure_category, 'draft_unavailable');
  }
  const after = await admin(policyPath);
  assert.equal(after.value.active_revision, before.value.active_revision);
  assert.deepEqual(after.value.policy, before.value.policy);
  assert.deepEqual((await admin(path())).value.proposals, []);
  await h.store.auditWritten();
  assert.deepEqual(copyAll(h.store, 'SELECT action FROM audit WHERE repository_id=? AND action LIKE ?',
    REPO, 'repository.approval_policy.proposal.%'), []);
});

test('proposal API: an instruction drafts and replays a change; applying saves it as a revision, or refuses it', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, REPO);

  // A project administrator of the repository, signed in as the console signs them in.
  const password = testPassword();
  assert.equal((await admin('/api/users', 'POST', { username: 'proposaladmin', password, role: 'project_admin', repository_ids: [REPO] })).status, 201);
  const client = h.client();
  assert.equal((await client('/api/auth/login', 'POST', { username: 'proposaladmin', password })).status, 200);
  const [user] = copyAll(h.store, 'SELECT id, username FROM users WHERE username=?', 'proposaladmin');
  const administrator = {
    id: user.id, username: user.username, role: 'project_admin', csrf: client.csrf(), repositories: [REPO],
    context: resolveActor(h.store, client.cookie().split('=')[1]),
  };

  const call = (actor, method, suffix, input = {}, deps = {}) =>
    approvalProposalApi(h.store, actor, method, new URL(`http://console.test${path(suffix)}`), input, deps);
  const refusal = async (promise, status, code) => {
    try {
      await promise;
    } catch (error) {
      assert.equal(error.status, status, `${code}: ${error.message}`);
      assert.equal(error.code, code);
      return error;
    }
    return assert.fail(`expected ${code}`);
  };
  // The active revision, the risk types it holds and how many revisions are stored.
  const policy = async () => {
    const current = created(await admin(policyPath)).value;
    const count = created(await admin(`${policyPath}/revisions`)).value.revisions.length;
    return { revision: current.active_revision, risk_types: current.policy.risk_types.map(type => type.id), revisions: count };
  };
  const generate = (instruction = INSTRUCTION, deps = fakes) => call(administrator, 'POST', '', { instruction }, deps);

  const base = { mode: 'enforced', background: 'Payments platform', risk_types: [docs, routine] };
  created(await client(policyPath, 'PUT', { document: base }));
  const saved = { revision: 1, risk_types: ['docs', 'routine'], revisions: 1 };
  assert.deepEqual(await policy(), saved);

  // Generating drafts the change and replays it, and saves nothing.
  const proposal = await generate();
  assert.equal(proposal.state, 'pending');
  assert.equal(proposal.repository_id, REPO);
  assert.equal(proposal.proposal_number, 1);
  assert.equal(proposal.base_revision, 1);
  assert.equal(proposal.source, 'console_api');
  assert.equal(proposal.requested_by, user.id);
  assert.equal(proposal.instruction_text, INSTRUCTION);
  assert.deepEqual(proposal.candidate_risk_types.map(type => type.id), ['docs', 'routine', 'database']);
  assert.deepEqual(proposal.diff, { added: ['database'], removed: [], changed: [], unchanged: 2 });
  assert.equal(proposal.replay_report.complete, true);
  assert.equal(proposal.replay_report.sample.total, 6);
  // Documentation needs nobody's approval before and after. The two database changes match no type of the base policy,
  // which counts as a failed classification and asks one approval; under the candidate they need two. The reverted
  // database change stays behind an approval.
  assert.deepEqual(proposal.replay_report.before, { zeros: 3, ones: 3, twos: 0 });
  assert.deepEqual(proposal.replay_report.after, { zeros: 3, ones: 1, twos: 2 });
  assert.deepEqual(proposal.replay_report.reverted, { total: 1, still_blocked: 1, unblocked_pr_numbers: [] });
  assert.deepEqual(proposal.replay_report.classifier_errors, { before: 2, after: 0 });
  assert.deepEqual(await policy(), saved, 'a pending proposal changes no policy');

  assert.deepEqual(await call(administrator, 'GET', `/${proposal.id}`), proposal);
  assert.deepEqual((await call(administrator, 'GET', '')).proposals.map(p => p.id), [proposal.id]);

  // While a proposal is open, a second instruction is refused and leaves the first as it is.
  const open = await refusal(generate('Make documentation need a review.'), 409, 'approval_policy_proposal_open');
  assert.equal(open.detail.proposal_id, proposal.id);
  assert.equal(open.detail.state, 'pending');
  assert.deepEqual(await policy(), saved);

  // Applying saves the candidate through the validation every saved policy passes, as the next revision.
  const applied = await call(administrator, 'POST', `/${proposal.id}/apply`, {});
  assert.equal(applied.state, 'applied');
  assert.equal(applied.applied_revision, 2);
  assert.equal(applied.decided_by, user.id);
  assert.ok(applied.decided_at);
  assert.ok(JSON.stringify(created(await admin(`${policyPath}/revisions`)).value).includes(`proposal #1: ${INSTRUCTION}`));
  const changed = { revision: 2, risk_types: ['docs', 'routine', 'database'], revisions: 2 };
  assert.deepEqual(await policy(), changed);

  // A decided proposal is neither applied nor rejected again.
  await refusal(call(administrator, 'POST', `/${proposal.id}/apply`, {}), 409, 'approval_policy_proposal_not_pending');
  await refusal(call(administrator, 'POST', `/${proposal.id}/reject`, {}), 409, 'approval_policy_proposal_not_pending');
  assert.deepEqual(await policy(), changed);

  // Undoing an applied proposal is the rollback every revision has.
  created(await client(`${policyPath}/rollback`, 'POST', { revision: 1 }));
  const rolledBack = { revision: 3, risk_types: ['docs', 'routine'], revisions: 3 };
  assert.deepEqual(await policy(), rolledBack);

  // A proposal drafted against a revision that is no longer active cannot be applied.
  const stale = await generate();
  assert.equal(stale.base_revision, 3);
  created(await client(policyPath, 'PUT', { document: { ...base, risk_types: [...base.risk_types, risk('release', { required_approvals: 2 })] } }));
  const moved = { revision: 4, risk_types: ['docs', 'routine', 'release'], revisions: 4 };
  assert.deepEqual(await policy(), moved);
  await refusal(call(administrator, 'POST', `/${stale.id}/apply`, {}), 409, 'approval_policy_proposal_stale_base_revision');
  const staleAfter = await call(administrator, 'GET', `/${stale.id}`);
  assert.equal(staleAfter.state, 'failed');
  assert.equal(staleAfter.failure_category, 'stale_base_revision');
  assert.deepEqual(await policy(), moved);

  // A proposal is open for a day; past that it is expired and is not applied.
  const late = await generate();
  assert.equal(late.base_revision, 4);
  // A day, give or take the database's rounding of the timestamps.
  assert.ok(Math.abs(Date.parse(late.expires_at) - Date.parse(late.created_at) - 24 * 60 * 60 * 1000) < 1000);
  await h.store.pg.sql.unsafe("UPDATE approval_policy_change_proposals SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id=$1", [late.id]);
  await refusal(call(administrator, 'POST', `/${late.id}/apply`, {}), 409, 'approval_policy_proposal_expired');
  assert.equal((await call(administrator, 'GET', `/${late.id}`)).state, 'expired');
  assert.deepEqual(await policy(), moved);

  // Rejecting records who decided, and keeps the policy.
  const rejected = await call(administrator, 'POST', `/${(await generate()).id}/reject`, {});
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.decided_by, user.id);
  assert.deepEqual(await policy(), moved);

  // A pending candidate that breaks the rules of a saved policy is refused when applied: no revision is appended and
  // the active revision stays where it was.
  const tampered = await generate();
  await h.store.pg.sql.unsafe('UPDATE approval_policy_change_proposals SET candidate_risk_types=$1::jsonb WHERE id=$2',
    [JSON.stringify([{ id: 'platform:workflow_change', name: 'x', description: 'x', required_approvals: 0 }]), tampered.id]);
  await refusal(call(administrator, 'POST', `/${tampered.id}/apply`, {}), 409, 'approval_policy_proposal_apply_refused');
  const refused = await call(administrator, 'GET', `/${tampered.id}`);
  assert.equal(refused.state, 'failed');
  assert.equal(refused.failure_category, 'apply_refused');
  assert.deepEqual(await policy(), moved);

  // A model answer that is no valid change, a replay that cannot read its pull requests and a project without a model
  // each fail a proposal with the reason, and leave the policy alone.
  const invalid = await refusal(generate('Do as I say.', { ...fakes, draft: answer('I cannot help with that.') }), 422, 'approval_policy_proposal_failed');
  assert.equal(invalid.detail.failure_category, 'draft_invalid');
  assert.ok(Array.isArray(invalid.detail.errors) && invalid.detail.errors.length > 0);
  const unreadable = await refusal(generate('Do as I say.', { ...fakes, pulls: async () => { throw new Error('offline'); } }), 422, 'approval_policy_proposal_failed');
  assert.equal(unreadable.detail.failure_category, 'replay_incomplete');
  const noModel = await refusal(generate('Do as I say.', { pulls }), 422, 'approval_policy_proposal_failed');
  assert.equal(noModel.detail.failure_category, 'draft_unavailable');
  assert.deepEqual(await policy(), moved);

  const final = await call(administrator, 'GET', '');
  assert.deepEqual(sorted(final.proposals.map(p => `${p.proposal_number} ${p.state}`)), [
    '1 applied', '2 failed', '3 expired', '4 rejected', '5 failed', '6 failed', '7 failed',
  ]);

  // A project administrator without the grant to configure the project may read but not generate, apply or reject;
  // an administrator from outside the project may do none of it.
  const reader = { ...administrator, context: undefined };
  assert.equal((await call(reader, 'GET', '')).proposals.length, 7);
  for (const [method, suffix] of [['POST', ''], ['POST', `/${proposal.id}/apply`], ['POST', `/${rejected.id}/reject`]]) {
    await refusal(call(reader, method, suffix, { instruction: 'Do as I say.' }), 403, 'forbidden');
  }
  const outsider = { ...administrator, id: 'someone-else', repositories: ['202'] };
  await refusal(call(outsider, 'GET', ''), 403, 'repository_forbidden');
  await refusal(call(outsider, 'POST', '', { instruction: 'Do as I say.' }), 403, 'repository_forbidden');

  // Every outcome is audited against the administrator who brought it about, a proposal that failed or ran out of
  // time when someone tried to apply it included.
  await h.store.auditWritten();
  const audit = copyAll(h.store, 'SELECT user_id, action, resource_id FROM audit WHERE repository_id=? AND action LIKE ?',
    REPO, 'repository.approval_policy.%');
  const events = audit.map(row => `${row.action} ${row.resource_id}`);
  for (const event of [
    'repository.approval_policy.proposal.created 201#1', 'repository.approval_policy.proposal.applied 201#1->2',
    'repository.approval_policy.updated 201#2', 'repository.approval_policy.proposal.created 201#2',
    'repository.approval_policy.proposal.failed 201#2', 'repository.approval_policy.proposal.expired 201#3',
    'repository.approval_policy.proposal.rejected 201#4', 'repository.approval_policy.proposal.failed 201#5',
    'repository.approval_policy.proposal.failed 201#6', 'repository.approval_policy.proposal.failed 201#7',
  ]) {
    assert.ok(events.includes(event), event);
    assert.equal(audit[events.indexOf(event)].user_id, user.id, event);
  }
  assert.equal(events.filter(event => event.includes('proposal.applied')).length, 1);
  // A proposal that failed while it was drafted and replayed was never created.
  assert.ok(!events.some(event => /^repository\.approval_policy\.proposal\.created 201#[67]$/.test(event)));
});

/** A project administrator of `REPO` who may change its approval policy, signed in as the console signs them in. */
async function policyAdministrator(h, admin, username) {
  const acc = await account(admin);
  await repository(admin, acc.id, REPO);
  const password = testPassword();
  assert.equal((await admin('/api/users', 'POST', { username, password, role: 'project_admin', repository_ids: [REPO] })).status, 201);
  const client = h.client();
  assert.equal((await client('/api/auth/login', 'POST', { username, password })).status, 200);
  return { client, session: client.cookie().split('=')[1] };
}

test('proposal API: a proposal that ran out of time frees the repository when it is listed, read, or drafted over', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const { client, session } = await policyAdministrator(h, admin, 'expiryadmin');
  const [user] = copyAll(h.store, 'SELECT id, username FROM users WHERE username=?', 'expiryadmin');
  const administrator = {
    id: user.id, username: user.username, role: 'project_admin', csrf: client.csrf(), repositories: [REPO],
    context: resolveActor(h.store, session),
  };
  const call = (method, suffix, input = {}) =>
    approvalProposalApi(h.store, administrator, method, new URL(`http://console.test${path(suffix)}`), input, fakes);
  const proposals = () => h.store.pg.sql.unsafe(
    'SELECT id, proposal_number, state, failure_category FROM approval_policy_change_proposals WHERE repository_id=$1 ORDER BY proposal_number', [REPO]);
  const states = async () => (await proposals()).map(row => `${row.proposal_number} ${row.state}`);
  // Opens a proposal; the API answers with it, or throws the refusal.
  const open = () => call('POST', '', { instruction: INSTRUCTION });
  // A day has passed since the proposal was opened, and nobody has looked at it since.
  const age = async () => h.store.pg.sql.unsafe(
    "UPDATE approval_policy_change_proposals SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE repository_id=$1 AND state='pending'", [REPO]);

  // Listing marks it expired, and the repository is free for the next one.
  await open();
  await age();
  await call('GET', '');
  assert.deepEqual(await states(), ['1 expired']);
  // Reading it on its own does the same.
  await open();
  await age();
  await call('GET', `/${(await proposals()).at(-1).id}`);
  assert.deepEqual(await states(), ['1 expired', '2 expired']);
  // Neither read nor listed: a new draft expires it first and is opened, not refused as a second open proposal.
  await open();
  await age();
  await open();
  assert.deepEqual(await states(), ['1 expired', '2 expired', '3 expired', '4 pending']);
  // An expiry nobody acted on is recorded by the proposal's state and time, not by an audit entry.
  await h.store.auditWritten();
  const expired = await h.store.pg.sql.unsafe(
    "SELECT action FROM audit WHERE repository_id=$1 AND action LIKE 'repository.approval_policy.proposal.%'", [REPO]);
  assert.equal(expired.filter(row => row.action.endsWith('.expired')).length, 0);
});

test('proposal generation: a replay it cannot read, cannot finish, or has nothing to replay fails and changes nothing', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  await policyAdministrator(h, admin, 'replayadmin');
  const [user] = copyAll(h.store, 'SELECT id, username FROM users WHERE username=?', 'replayadmin');
  const clock = { now: Date.now() };
  const generation = {
    store: h.store, repositoryId: REPO, actorId: user.id, instruction: INSTRUCTION, source: 'console_api', now: () => clock.now,
  };
  const proposals = () => h.store.pg.sql.unsafe(
    'SELECT state, failure_category, applied_revision FROM approval_policy_change_proposals WHERE repository_id=$1 ORDER BY proposal_number', [REPO]);
  let classified = 0;
  const classifyOnce = async (policy, change) => { classified += 1; return classify(policy, change); };
  const failed = async (pulls, category, note) => {
    const before = (await proposals()).length;
    clock.now = Date.now();
    await assert.rejects(generateProposal({ ...generation, draft: fakes.draft, classify: classifyOnce, pulls }), (error) => {
      assert.equal(error.status, 422);
      assert.equal(error.code, 'approval_policy_proposal_failed');
      assert.equal(error.detail.failure_category, category);
      assert.deepEqual(error.detail.errors, [note]);
      return true;
    });
    const rows = await proposals();
    assert.equal(rows.length, before + 1);
    assert.deepEqual([rows.at(-1).state, rows.at(-1).failure_category, rows.at(-1).applied_revision], ['failed', category, null]);
    // Nothing is left to apply, and nothing was applied.
    assert.ok(!rows.some(row => row.state === 'pending' || row.state === 'applied'));
  };
  // A read that failed for any reason other than a pull request GitHub no longer lists.
  await failed(async () => { throw new ReplayPullRequestsUnread('failed'); }, 'replay_incomplete', 'the pull requests to replay could not be read');
  await failed(async () => { throw new Error('GitHub is unreachable'); }, 'replay_incomplete', 'the pull requests to replay could not be read');
  // Reading used up the time limit the classification shares with it: nothing is classified.
  await failed(async () => { clock.now += REPLAY_LIMIT_MS + 1; return fakes.pulls(); }, 'replay_incomplete', 'the replay did not finish in time');
  assert.equal(classified, 0);
  // Nothing to replay is no evidence to apply a change on.
  await failed(async () => [], 'replay_no_sample', 'there is no merged pull request to replay');
  // With time left and pull requests to read, the proposal is left open for the administrator.
  assert.equal((await generateProposal({ ...generation, ...fakes, classify: classifyOnce })).state, 'pending');
  assert.ok(classified > 0);
});
