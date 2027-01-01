import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { saveApprovalPolicy } from '../../../../dist/approval/index.js';
import { evaluateApprovalGate } from '../../../../dist/approval/gate/service.js';
import { approvalGateMergeDecision } from '../../../../dist/approval/gate/enqueue.js';
import { runApprovalStickinessSweep } from '../../../../dist/approval/gate/sweep.js';
import { buildStickySnapshot } from '../../../../dist/approval/stickiness.js';
import { stickySweepCandidates } from '../../../../dist/approval/gate/sticky-storage.js';

/**
 * Approval stickiness against the platform's storage: the listing and the decisions the gate keeps for a head, what
 * it drops when the head moves on, the merge refusal once an approval expires or the policy changes, and the daily
 * sweep that finds both.
 */

const HEAD = 'c'.repeat(40);
const NEXT = 'd'.repeat(40);
const NOW = Date.parse('2026-12-27T00:00:00Z');
const DAY = 86_400_000;
/** A month after the approval was given: past its validity of 30 days. */
const LATER = NOW + 31 * DAY;
let clock = NOW;
const sha = char => char.repeat(40);

const POLICY = {
  definitions_version: '2026-12-approval-policy-v1',
  mode: 'enforced',
  background: 'A billing service.',
  risk_types: [{ id: 'routine', name: 'Routine change', description: 'Small change with tests.', required_approvals: 1, required_signals: [], auto_enqueue_when_green: false }],
  invariants: [],
  human_decision_triggers: [],
};

const file = (patch, blob) => ({ filename: 'src/report.ts', previous_filename: null, status: 'modified', additions: 1, deletions: 0, sha: sha(blob), patch });
const FIRST = file('@@ -1 +1 @@\n-base\n+first', 'a');
const SAME = file('@@ -1 +1 @@\n-base\n+first', 'a');
const CHANGED = file('@@ -1 +1 @@\n-base\n+first\n+second', 'b');

/** The pull request as GitHub answers the gate's reads; every check run and comment write is recorded. */
function fakeGithub() {
  const state = {
    head: HEAD,
    files: [FIRST],
    comments: [],
    gateRuns: [],
    nextId: 500,
    reviews: [{ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED', commit_id: HEAD, submitted_at: new Date(NOW - DAY).toISOString(), body: 'Looks good' }],
    headChecks: [{ name: 'unit', status: 'completed', conclusion: 'success', started_at: null, created_at: null, id: 1 }],
  };
  return {
    state,
    permissions: { checks: 'write', pull_requests: 'write', issues: 'write' },
    path: suffix => `/repos/acme/widget${suffix}`,
    async request(method, path, body) {
      if (path === '/repos/acme/widget/pulls/7') return { number: 7, state: state.closed ? 'closed' : 'open', merged: false, draft: false, title: 'Add a report', user: { login: 'author' }, head: { sha: state.head }, base: { ref: 'main' }, changed_files: 1 };
      if (path.startsWith('/repos/acme/widget/pulls/7/files?')) return state.files;
      if (path.startsWith('/repos/acme/widget/pulls/7/reviews?')) return state.reviews;
      if (path.startsWith('/repos/acme/widget/commits/') && path.includes('check-runs?')) return { check_runs: state.headChecks };
      if (method === 'POST' && path === '/repos/acme/widget/check-runs') {
        const run = { id: state.nextId++, ...body };
        state.gateRuns.push(run);
        return run;
      }
      if (method === 'POST' && path === '/repos/acme/widget/issues/7/comments') {
        state.comments.push(body);
        return { id: state.comments.length, ...body };
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
  };
}

test('approval stickiness: the gate keeps a listing and a decision per head, drops what no later evaluation reads, and refuses or sweeps what grew stale', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '201');
  await saveApprovalPolicy(h.store, '201', POLICY, 'admin');
  await h.store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref, repository_id, github_user_id, login, role)
    VALUES ('11', '201', '111', 'maint', 'write')`;

  const github = fakeGithub();
  const model = [];
  let keep = true;
  const classify = async () => async (messages) => {
    const increment = messages.user.includes('change_since_approval');
    model.push(increment ? 'increment' : 'risk');
    return increment ? JSON.stringify({ keep }) : '{"matched_risk_type_ids":["routine"]}';
  };
  const evaluate = (trigger, eventHeadSha) => evaluateApprovalGate({ store: h.store, repositoryId: '201', prNumber: 7, trigger, eventHeadSha, github, classifierFactory: classify, now: () => clock, log: () => {} });
  const snapshots = async () => (await h.store.pg.sql`SELECT head_sha, complete, fingerprint, file_count, files FROM approval_head_snapshots WHERE repository_id = '201' AND pr_number = 7 ORDER BY head_sha`);
  const decisions = async () => (await h.store.pg.sql`SELECT head_sha, reviewer, bound_sha, outcome, reason, increment_files, increment_lines, submitted_at, expires_at, initiator, policy_revision, comment_posted
    FROM approval_sticky_decisions WHERE repository_id = '201' AND pr_number = 7 ORDER BY reviewer`);
  const merge = () => approvalGateMergeDecision({ store: h.store, repositoryId: '201', prNumber: 7, headSha: github.state.head, initiator: 'console', via: 'merge', now: () => clock });

  // An approval given on the head itself counts, and is recorded with the time it stops to count.
  const first = await evaluate('pr_opened', HEAD);
  assert.equal(first.ok, true);
  assert.equal(first.record.outcome, 'satisfied');
  assert.deepEqual(model, ['risk']);
  let [kept] = await decisions();
  assert.equal(kept.head_sha, HEAD);
  assert.equal(kept.reviewer, 'id:111');
  assert.equal(kept.bound_sha, HEAD);
  assert.equal(kept.outcome, 'kept_direct');
  assert.equal(kept.reason, null);
  assert.equal(new Date(kept.submitted_at).getTime(), NOW - DAY);
  assert.equal(new Date(kept.expires_at).getTime(), NOW - DAY + 30 * DAY);
  assert.equal(kept.initiator, 'approval_check');
  assert.equal(kept.policy_revision, 1);
  assert.equal(kept.comment_posted, 0);
  let listed = await snapshots();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].head_sha, HEAD);
  assert.equal(listed[0].complete, 1);
  assert.equal(listed[0].file_count, 1);
  assert.equal(listed[0].files[0].sha, sha('a'));
  assert.equal(listed[0].files[0].patch, FIRST.patch);
  assert.equal(listed[0].fingerprint.length, 64);
  assert.deepEqual(await merge(), { allowed: true });

  // A new commit with the same content keeps the approval, and the listing of the commit it was given on.
  github.state.head = NEXT;
  github.state.files = [SAME];
  const carried = await evaluate('pr_synchronize', NEXT);
  assert.equal(carried.record.outcome, 'satisfied');
  assert.deepEqual(model, ['risk', 'risk']);
  [kept] = await decisions();
  assert.equal(kept.head_sha, NEXT);
  assert.equal(kept.outcome, 'kept_sync');
  listed = await snapshots();
  assert.deepEqual(listed.map(row => row.head_sha).sort(), [HEAD, NEXT].sort());

  // A change of content asks the second request, which here keeps the approval: the change is small and follows the review.
  github.state.files = [CHANGED];
  const reviewed = await evaluate('pr_synchronize', NEXT);
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.record.outcome, 'satisfied');
  assert.deepEqual(model, ['risk', 'risk', 'risk', 'increment']);
  [kept] = await decisions();
  assert.equal(kept.outcome, 'kept_incremental');
  assert.equal(kept.bound_sha, HEAD);
  assert.deepEqual(kept.increment_files, ['src/report.ts']);
  assert.equal(kept.increment_lines, 1);
  assert.equal(github.state.comments.length, 0);
  assert.deepEqual(await merge(), { allowed: true });

  // A policy revised after the head was evaluated makes the satisfied evaluation stale until the head is evaluated
  // again; the sweep finds the pull request, and the stored verdict spares the model the same question.
  await saveApprovalPolicy(h.store, '201', { ...POLICY, background: 'A billing service with a revised background.' }, 'admin');
  const revised = await merge();
  assert.equal(revised.allowed, false);
  assert.equal(revised.reason, 'evaluation_stale');
  assert.equal(revised.detail_code, 'policy_changed');
  assert.equal(revised.detail.includes('now r2'), true);
  assert.deepEqual(await stickySweepCandidates(h.store.pg.sql, new Date(clock).toISOString()), [{ repository_id: '201', pr_number: 7, head_sha: NEXT, trigger_source: 'pr_synchronize' }]);
  model.length = 0;
  const swept = await runApprovalStickinessSweep({ store: h.store, now: () => clock, log: () => {}, evaluate: options => evaluateApprovalGate({ ...options, github, classifierFactory: classify, now: () => clock, log: () => {} }) });
  assert.deepEqual(swept, { candidates: 1, evaluated: 1, skipped: 0, failed: 0 });
  assert.deepEqual(model, ['risk']);
  assert.equal(github.state.comments.length, 0);
  assert.deepEqual(await stickySweepCandidates(h.store.pg.sql, new Date(clock).toISOString()), []);
  assert.deepEqual(await merge(), { allowed: true });

  // A month later the approval has run out of time: the merge is refused until the head is evaluated again, and the
  // sweep evaluates it with the trigger its latest evaluation was started by.
  clock = LATER;
  const expired = await merge();
  assert.equal(expired.allowed, false);
  assert.equal(expired.reason, 'evaluation_stale');
  assert.equal(expired.detail_code, 'approval_expired');
  assert.deepEqual(await stickySweepCandidates(h.store.pg.sql, new Date(clock).toISOString()), [{ repository_id: '201', pr_number: 7, head_sha: NEXT, trigger_source: 'pr_synchronize' }]);
  model.length = 0;
  const expiredSweep = await runApprovalStickinessSweep({ store: h.store, now: () => clock, log: () => {}, evaluate: options => evaluateApprovalGate({ ...options, github, classifierFactory: classify, now: () => clock, log: () => {} }) });
  assert.deepEqual(expiredSweep, { candidates: 1, evaluated: 1, skipped: 0, failed: 0 });
  assert.deepEqual(model, ['risk']);
  [kept] = await decisions();
  assert.deepEqual([kept.outcome, kept.reason], ['invalidated', 'approval_expired']);
  assert.equal((await merge()).reason, 'blocked');
  // The enforced policy announces the invalidation on the pull request, and the listing of the bound commit, which no
  // kept approval is bound to any more, is dropped.
  assert.equal(github.state.comments.length, 1);
  assert.match(github.state.comments[0].body, /maint（批准已超过有效期）/);
  assert.deepEqual((await snapshots()).map(row => row.head_sha), [NEXT]);
  assert.deepEqual(await stickySweepCandidates(h.store.pg.sql, new Date(clock).toISOString()), []);

  // With the listing of the approved commit stored again, the second request judges the change; declined, the approval
  // stops to count, and the pull request is not told twice about the same head.
  model.length = 0;
  keep = false;
  // A fresh approval of the same earlier commit, given on the same day.
  github.state.reviews[0].submitted_at = new Date(clock - DAY).toISOString();
  const restored = buildStickySnapshot(HEAD, [FIRST], 1, 3000);
  await h.store.pg.sql`INSERT INTO approval_head_snapshots(repository_id, pr_number, head_sha, complete, fingerprint, file_count, changed_paths, files)
    VALUES ('201', 7, ${HEAD}, 1, ${restored.fingerprint}, 1, ${JSON.stringify(['src/report.ts'])}::text::jsonb, ${JSON.stringify(restored.files)}::text::jsonb)`;
  const declined = await evaluate('review_changed', NEXT);
  assert.equal(declined.ok, true);
  assert.equal(declined.record.outcome, 'pending');
  assert.equal(declined.record.missing_approvals, 1);
  assert.deepEqual(model, ['risk', 'increment']);
  [kept] = await decisions();
  assert.deepEqual([kept.outcome, kept.reason], ['invalidated', 'increment_declined']);
  assert.equal(kept.comment_posted, 1);
  assert.equal((await merge()).reason, 'blocked');
  // The decline is read back: the head is evaluated again without asking the model.
  await evaluate('checks_completed', NEXT);
  assert.deepEqual(model, ['risk', 'increment', 'risk']);
  assert.equal(github.state.comments.length, 1);
  [kept] = await decisions();
  assert.equal(kept.outcome, 'invalidated');
  assert.deepEqual((await snapshots()).map(row => row.head_sha), [NEXT]);

  // A head whose second request could not be made is swept as soon as the model answers again. The bound commit's
  // listing is stored again and the head's decisions cleared, so the second request is open once more.
  model.length = 0;
  await h.store.pg.sql`DELETE FROM approval_sticky_decisions WHERE repository_id = '201' AND pr_number = 7`;
  await h.store.pg.sql`INSERT INTO approval_head_snapshots(repository_id, pr_number, head_sha, complete, fingerprint, file_count, changed_paths, files)
    VALUES ('201', 7, ${HEAD}, 1, ${restored.fingerprint}, 1, ${JSON.stringify(['src/report.ts'])}::text::jsonb, ${JSON.stringify(restored.files)}::text::jsonb)`;
  await h.store.pg.sql`DELETE FROM approval_sticky_decisions WHERE repository_id = '201' AND pr_number = 7`;
  const unavailable = await evaluateApprovalGate({ store: h.store, repositoryId: '201', prNumber: 7, trigger: 'pr_synchronize', eventHeadSha: NEXT, github, now: () => clock, log: () => {},
    classifierFactory: async () => async messages => { if (messages.user.includes('change_since_approval')) throw new Error('503 model unavailable'); return '{"matched_risk_type_ids":["routine"]}'; } });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error_category, 'classifier_unavailable');
  assert.equal((await h.store.pg.sql`SELECT 1 FROM approval_sticky_decisions WHERE repository_id = '201'`)[0], undefined);
  assert.equal((await stickySweepCandidates(h.store.pg.sql, new Date(clock).toISOString())).length, 1);

  // A reviewer whose approval went away leaves no row behind on the head: an approval that no longer exists must not
  // refuse the head once the time it would have been valid for has passed.
  await h.store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref, repository_id, github_user_id, login, role)
    VALUES ('11', '201', '222', 'other', 'write'), ('11', '201', '333', 'late', 'write')`;
  clock = LATER + 60_000;
  const submitted = new Date(clock - DAY).toISOString();
  const opinion = (id, login, state, at) => ({ user: { login, id, type: 'User' }, state, commit_id: NEXT, submitted_at: at, body: '' });
  github.state.reviews = [opinion(111, 'maint', 'APPROVED', submitted), opinion(222, 'other', 'APPROVED', submitted)];
  assert.equal((await evaluate('review_changed', NEXT)).record.outcome, 'satisfied');
  assert.deepEqual((await decisions()).map(row => [row.reviewer, row.outcome]), [['id:111', 'kept_direct'], ['id:222', 'kept_direct']]);
  // The first reviewer's approval is dismissed; the second one still satisfies the policy.
  github.state.reviews = [opinion(111, 'maint', 'DISMISSED', new Date(clock).toISOString()), opinion(222, 'other', 'APPROVED', submitted)];
  assert.equal((await evaluate('review_changed', NEXT)).record.outcome, 'satisfied');
  assert.deepEqual((await decisions()).map(row => row.reviewer), ['id:222']);
  // A month later the second approval has run out of time and a third reviewer approves the same head.
  clock += 31 * DAY;
  github.state.reviews = [opinion(111, 'maint', 'DISMISSED', submitted), opinion(222, 'other', 'APPROVED', submitted), opinion(333, 'late', 'APPROVED', new Date(clock).toISOString())];
  assert.equal((await evaluate('review_changed', NEXT)).record.outcome, 'satisfied');
  assert.deepEqual((await decisions()).map(row => [row.reviewer, row.outcome]).sort(), [['id:222', 'invalidated'], ['id:333', 'kept_direct']]);
  assert.deepEqual(await merge(), { allowed: true });

  // A pull request the sweep finds closed is recorded and is no longer a candidate; an event that evaluates it
  // again releases it.
  clock += 31 * DAY;
  assert.deepEqual(await stickySweepCandidates(h.store.pg.sql, new Date(clock).toISOString()), [{ repository_id: '201', pr_number: 7, head_sha: NEXT, trigger_source: 'review_changed' }]);
  github.state.closed = true;
  const closedSweep = await runApprovalStickinessSweep({ store: h.store, now: () => clock, log: () => {}, evaluate: options => evaluateApprovalGate({ ...options, github, classifierFactory: classify, now: () => clock, log: () => {} }) });
  assert.deepEqual(closedSweep, { candidates: 1, evaluated: 0, skipped: 1, failed: 0 });
  assert.deepEqual(Array.from(await h.store.pg.sql`SELECT pr_number, reason FROM approval_sweep_closed_prs WHERE repository_id = '201'`), [{ pr_number: 7, reason: 'pull_request_closed' }]);
  assert.deepEqual(await stickySweepCandidates(h.store.pg.sql, new Date(clock).toISOString()), []);
  github.state.closed = false;
  assert.equal((await evaluate('review_changed', NEXT)).ok, true);
  assert.equal((await h.store.pg.sql`SELECT 1 FROM approval_sweep_closed_prs WHERE repository_id = '201'`).length, 0);
});

test('approval gate GitHub App client requests optional pull_requests:write alongside issues:write for PR invalidation comments and still connects with pull_requests:read', async (t) => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const acc = await account(admin, { type: 'github_app', app_id: '42', private_key: privateKey, token: undefined });
  await repository(admin, acc.id, '301');
  await saveApprovalPolicy(h.store, '301', POLICY, 'admin');
  await h.store.pg.sql`INSERT INTO github_repository_collaborators(installation_ref, repository_id, github_user_id, login, role)
    VALUES ('11', '301', '111', 'maint', 'write')`;

  let installPerms = { metadata: 'read', contents: 'read', checks: 'write', issues: 'write', pull_requests: 'write' };
  const minted = [];
  const comments = [];
  const tokenPermsByToken = new Map();
  let tokenSeq = 0;

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const url = new URL(req.url, 'http://gh.local');
    const p = url.pathname;
    const send = (val, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(val)); };

    if (p === '/repos/fixture/project-301/installation') {
      return send({ id: 11, account: { id: 10, login: 'fixture', type: 'Organization' }, permissions: installPerms });
    }
    if (req.method === 'POST' && p === '/app/installations/11/access_tokens') {
      const perms = body?.permissions || {};
      minted.push(perms);
      const token = `ghs_gate_${++tokenSeq}`;
      tokenPermsByToken.set(token, perms);
      return send({ token, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: perms }, 201);
    }
    if (req.method === 'DELETE' && p === '/installation/token') { res.writeHead(204); return res.end(); }
    if (p === '/repositories/301') return send({ id: 301, full_name: 'fixture/project-301', owner: { id: 10, login: 'fixture' }, default_branch: 'main' });
    if (p === '/repos/fixture/project-301/pulls/7') {
      return send({ number: 7, state: 'open', merged: false, draft: false, title: 'PR', user: { login: 'author' }, head: { sha: NEXT }, base: { ref: 'main' }, changed_files: 1 });
    }
    if (p === '/repos/fixture/project-301/pulls/7/files') return send([CHANGED]);
    if (p === '/repos/fixture/project-301/pulls/7/reviews') {
      return send([{ user: { login: 'maint', id: 111, type: 'User' }, state: 'APPROVED', commit_id: HEAD, submitted_at: new Date(NOW - DAY).toISOString(), body: 'LGTM' }]);
    }
    if (p === `/repos/fixture/project-301/commits/${NEXT}/check-runs`) return send({ check_runs: [] });
    if (req.method === 'POST' && p === '/repos/fixture/project-301/check-runs') return send({ id: 901, ...body }, 201);
    if (req.method === 'POST' && p === '/repos/fixture/project-301/issues/7/comments') {
      const auth = String(req.headers.authorization || '').replace(/^(?:Bearer|token)\s+/i, '').trim();
      const perms = tokenPermsByToken.get(auth) || {};
      if (perms.issues !== 'write' || perms.pull_requests !== 'write') {
        return send({ message: 'Resource not accessible by integration' }, 403);
      }
      comments.push(body);
      return send({ id: comments.length, ...body }, 201);
    }
    return send({ message: `Unexpected ${req.method} ${p}` }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const githubUrl = `http://127.0.0.1:${server.address().port}`;

  // Seed prior head snapshot so pushing NEXT triggers an invalidation comment.
  const firstSnap = buildStickySnapshot(HEAD, [{ ...FIRST, patch_clipped: false }], 1, 3000);
  await h.store.pg.sql`INSERT INTO approval_head_snapshots(repository_id, pr_number, head_sha, complete, fingerprint, file_count, changed_paths, files)
    VALUES ('301', 7, ${HEAD}, 1, ${firstSnap.fingerprint}, 1, ${JSON.stringify(['src/report.ts'])}::text::jsonb, ${JSON.stringify(firstSnap.files)}::text::jsonb)`;

  const resWrite = await evaluateApprovalGate({
    store: h.store,
    repositoryId: '301',
    prNumber: 7,
    trigger: 'pr_synchronize',
    eventHeadSha: NEXT,
    githubUrl,
    classifierFactory: async () => async messages => (messages.user.includes('change_since_approval') ? '{"keep":false}' : '{"matched_risk_type_ids":["routine"]}'),
    now: () => NOW,
    log: () => {},
  });
  assert.equal(resWrite.ok, true);
  const gateTokensAfterWrite = minted.filter(p => 'pull_requests' in p);
  assert.equal(gateTokensAfterWrite.length, 1);
  assert.equal(gateTokensAfterWrite[0].issues, 'write');
  assert.equal(gateTokensAfterWrite[0].pull_requests, 'write', 'GitHub App gate token must request optional pull_requests:write for PR invalidation comments');
  assert.equal(comments.length, 1, 'PR invalidation comment must succeed under strict GitHub App dual-permission enforcement');

  // When installation only grants pull_requests:read, connect still succeeds and evaluation completes.
  installPerms = { metadata: 'read', contents: 'read', checks: 'write', issues: 'read', pull_requests: 'read' };
  const resReadOnly = await evaluateApprovalGate({
    store: h.store,
    repositoryId: '301',
    prNumber: 7,
    trigger: 'pr_synchronize',
    eventHeadSha: NEXT,
    githubUrl,
    classifierFactory: async () => async () => '{"matched_risk_type_ids":["routine"]}',
    now: () => NOW,
    log: () => {},
  });
  assert.equal(resReadOnly.ok, true);
  const gateTokensAfterRead = minted.filter(p => 'pull_requests' in p);
  assert.equal(gateTokensAfterRead.length, 2);
  assert.equal(gateTokensAfterRead[1].pull_requests, 'read');
});
