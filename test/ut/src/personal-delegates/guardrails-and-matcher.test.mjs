import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../../../dist/storage/database.js';
import { createUser } from '../../../../dist/identity/users.js';
import { upsertGitHubTeamMembers } from '../../../../dist/identity/codeowners.js';
import { savePersonalGitHubPermissions } from '../../../../dist/personal-delegates/permissions.js';
import {
  evaluateDelegateGuardrails,
  findMatchingPaths,
  matchesPathPattern,
  normalizeAllowedActions,
  validateDelegateDecision,
} from '../../../../dist/personal-delegates/guardrails.js';
import {
  evaluateDelegateTriggerConditions,
  evaluatePersonalDelegatesForWebhook,
  personalDelegateEventKey,
} from '../../../../dist/personal-delegates/matcher.js';
import { createPersonalDelegate, defaultTriggerConditions } from '../../../../dist/personal-delegates/service.js';
import { openStore } from '../../../fixtures/store.mjs';
import { closeEventFilterSandbox } from '../../../../dist/events/index.js';

test('path pattern matching, allowed_actions validation, and decision validation enforce safety bounds', () => {
  assert.equal(matchesPathPattern('.github/workflows/**', '.github/workflows/ci.yml'), true);
  assert.equal(matchesPathPattern('.github/workflows/**', '.github/workflows/sub/l2.yml'), true);
  assert.equal(matchesPathPattern('.github/CODEOWNERS', '.github/CODEOWNERS'), true);
  assert.equal(matchesPathPattern('src/api/', 'src/api/users.ts'), true);
  assert.equal(matchesPathPattern('src/api/*', 'src/api/nested/users.ts'), false);
  assert.equal(matchesPathPattern('src/api/**', 'src/api/nested/users.ts'), true);
  assert.deepEqual(
    findMatchingPaths(['.github/workflows/**', 'infra/**'], ['src/a.ts', '.github/workflows/lint.yml', 'infra/main.tf']),
    ['.github/workflows/lint.yml', 'infra/main.tf'],
  );

  // Allowed actions accept arbitrary user-defined labels and forbid pr.merge / wildcards.
  assert.deepEqual(
    normalizeAllowedActions(['review.approve', 'label.add:ready-for-qa', 'label.remove:wip', 'review.approve']),
    ['review.approve', 'label.add:ready-for-qa', 'label.remove:wip'],
  );
  assert.throws(() => normalizeAllowedActions(['pr.merge']), /invalid_allowed_actions/);
  assert.throws(() => normalizeAllowedActions(['label.add:*']), /invalid_allowed_actions/);
  assert.throws(() => normalizeAllowedActions(['merge']), /invalid_allowed_actions/);

  // Decision validator requires summary and body for REQUEST_CHANGES / reason for escalate.
  assert.throws(() => validateDelegateDecision({ outcome: 'act', summary: '' }), /invalid_delegate_decision/);
  assert.throws(() => validateDelegateDecision({ outcome: 'act', review_event: 'REQUEST_CHANGES', summary: 'x' }), /invalid_delegate_decision/);
  assert.throws(() => validateDelegateDecision({ outcome: 'escalate', summary: 'x' }), /invalid_delegate_decision/);
  const okDecision = validateDelegateDecision({
    outcome: 'act',
    review_event: 'APPROVE',
    review_body: 'Looks good.',
    add_labels: ['custom-ready'],
    summary: 'Approved after checks passed.',
  });
  assert.equal(okDecision.review_event, 'APPROVE');
  assert.deepEqual(okDecision.add_labels, ['custom-ready']);

  assert.equal(personalDelegateEventKey('pull_request', { action: 'review_requested' }), 'pull_request.review_requested');
  assert.equal(personalDelegateEventKey('check_run', { action: 'completed' }), 'check_run.completed');
  assert.equal(personalDelegateEventKey('push', {}), null);
});

test('evaluateDelegateGuardrails enforces all five control-plane guardrails in strict order', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  const sql = store.pg.sql;
  await createUser(sql, { id: 'p-alice', username: 'alice', passwordHash: 'x', role: 'project_admin' });
  const sealedAccCred = store.secrets.seal({ token: 'ghp_test_carol' }, 'account:acc-1');
  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-1', 'WorkApp', 'github_app', '111', ${sealedAccCred}, '2026-12-21T00:00:00Z')`;
  await sql`INSERT INTO repositories (id, account_id, full_name, owner_id) VALUES ('repo-1', 'acc-1', 'acme/app', '10')`;

    await savePersonalGitHubPermissions(store, 'p-alice', [
      { account_id: 'acc-1', repository_id: null, capability: 'pr.review.approve', grant_mode: 'autonomous', constraints: {} },
      { account_id: 'acc-1', repository_id: null, capability: 'pr.label.write', grant_mode: 'autonomous', constraints: { label_allowlist: ['ready-l2'] } },
    ], 'p-alice');

    const baseInput = () => ({
      store,
      ownerPrincipalId: 'p-alice',
      ownerGitHubUserId: '5001',
      accountId: 'acc-1',
      repositoryId: 'repo-1',
      reviewedHeadSha: 'a'.repeat(40),
      livePr: {
        state: 'open',
        draft: false,
        headSha: 'a'.repeat(40),
        authorUserId: '9999',
        changedFiles: ['src/app.ts'],
        changedLines: 45,
      },
      liveNativeRole: 'maintain',
      delegationReady: true,
      allowedActions: ['review.approve', 'label.add:ready-l2'],
      humanOnlyPaths: ['deploy/**'],
      maxChangedLines: 500,
      decision: validateDelegateDecision({
        outcome: 'act',
        review_event: 'APPROVE',
        review_body: 'LGTM',
        add_labels: ['ready-l2'],
        summary: 'All checks passed.',
      }),
    });

    // Happy path: all 5 guardrails pass.
    const pass = await evaluateDelegateGuardrails(baseInput());
    assert.equal(pass.allow, true);
    if (pass.allow) {
      assert.equal(pass.actions.reviewEvent, 'APPROVE');
      assert.deepEqual(pass.actions.addLabels, ['ready-l2']);
    }

    // Guardrail 1: TOCTOU head_sha drift.
    const drifted = await evaluateDelegateGuardrails({
      ...baseInput(),
      livePr: { ...baseInput().livePr, headSha: 'b'.repeat(40) },
    });
    assert.equal(drifted.allow, false);
    if (!drifted.allow) {
      assert.equal(drifted.disposition, 'skipped');
      assert.equal(drifted.reason, 'head_sha_drifted');
    }

    // Guardrail 4a: Platform high-risk floor (.github/workflows/** & CODEOWNERS) cannot be overridden.
    const wfBlocked = await evaluateDelegateGuardrails({
      ...baseInput(),
      humanOnlyPaths: [],
      livePr: { ...baseInput().livePr, changedFiles: ['src/a.ts', '.github/workflows/release.yml'] },
    });
    assert.equal(wfBlocked.allow, false);
    if (!wfBlocked.allow) {
      assert.equal(wfBlocked.disposition, 'escalated');
      assert.equal(wfBlocked.reason, 'platform_high_risk_path');
    }

    const coBlocked = await evaluateDelegateGuardrails({
      ...baseInput(),
      humanOnlyPaths: [],
      livePr: { ...baseInput().livePr, changedFiles: ['.github/CODEOWNERS'] },
    });
    assert.equal(coBlocked.allow, false);
    if (!coBlocked.allow) assert.equal(coBlocked.reason, 'platform_high_risk_path');

    // Guardrail 4b: User human_only_paths & max_changed_lines.
    const userPathBlocked = await evaluateDelegateGuardrails({
      ...baseInput(),
      livePr: { ...baseInput().livePr, changedFiles: ['deploy/prod.yaml'] },
    });
    assert.equal(userPathBlocked.allow, false);
    if (!userPathBlocked.allow) assert.equal(userPathBlocked.reason, 'human_only_path');

    const linesBlocked = await evaluateDelegateGuardrails({
      ...baseInput(),
      livePr: { ...baseInput().livePr, changedLines: 900 },
    });
    assert.equal(linesBlocked.allow, false);
    if (!linesBlocked.allow) assert.equal(linesBlocked.reason, 'max_changed_lines_exceeded');

    // Guardrail 3: Self-PR protection.
    const selfPr = await evaluateDelegateGuardrails({
      ...baseInput(),
      livePr: { ...baseInput().livePr, authorUserId: '5001' },
    });
    assert.equal(selfPr.allow, false);
    if (!selfPr.allow) {
      assert.equal(selfPr.disposition, 'skipped');
      assert.equal(selfPr.reason, 'skipped_self_pr');
    }

    // Guardrail 2: Missing working-App delegation escalates with accountId for one-click auth DM.
    const noDeleg = await evaluateDelegateGuardrails({
      ...baseInput(),
      delegationReady: false,
      delegationError: 'personal_delegation_not_found',
    });
    assert.equal(noDeleg.allow, false);
    if (!noDeleg.allow) {
      assert.equal(noDeleg.disposition, 'escalated');
      assert.equal(noDeleg.reason, 'missing_personal_delegation');
      assert.equal(noDeleg.missingDelegationAccountId, 'acc-1');
    }

    // Guardrail 5: Label outside personal_github_permissions label_allowlist is blocked even if delegate allows it.
    const labelDenied = await evaluateDelegateGuardrails({
      ...baseInput(),
      allowedActions: ['review.approve', 'label.add:other-tag'],
      decision: validateDelegateDecision({
        outcome: 'act',
        review_event: 'NONE',
        add_labels: ['other-tag'],
        summary: 'Add other tag.',
      }),
    });
    assert.equal(labelDenied.allow, false);
    if (!labelDenied.allow) {
      assert.equal(labelDenied.disposition, 'escalated');
      assert.match(labelDenied.reason, /personal_permission_/);
    }
});

test('evaluateDelegateTriggerConditions evaluates roles, team requested reviewers, checks, labels, and paths deterministically', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 8));
  t.after(() => store.close());
  const sql = store.pg.sql;
  await createUser(sql, { id: 'p-bob', username: 'bob', passwordHash: 'x', role: 'project_admin' });
  await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES ('id-bob', 'p-bob', 'github', 'github.com', '', '', '6002', 'bob-gh', 'active', now())`;
  const sealedAccCred = store.secrets.seal({ token: 'ghp_test_carol' }, 'account:acc-1');
  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-1', 'WorkApp', 'github_app', '111', ${sealedAccCred}, '2026-12-21T00:00:00Z')`;
  await sql`INSERT INTO repositories (id, account_id, full_name, owner_id) VALUES ('repo-1', 'acc-1', 'acme/app', '10')`;
  await sql`INSERT INTO github_installations (ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login, status, updated_at)
    VALUES ('inst-1', 'github.com', '111', '100', 'acc-1', '10', 'Organization', 'acme', 'active', now())`;
  await sql`INSERT INTO github_repository_collaborators (installation_ref, repository_id, github_user_id, login, role)
    VALUES ('inst-1', 'repo-1', '6002', 'bob-gh', 'maintain')`;
  await store.directory.changed(['users', 'principals', 'external_identities', 'github_installations']);
  await upsertGitHubTeamMembers(store, 'inst-1', '10', 'backend-owners', [
    { github_user_id: '6002', github_login: 'bob-gh' },
  ]);

    const repo = { id: 'repo-1', account_id: 'acc-1', full_name: 'acme/app', owner_id: '10', owner_login: 'acme' };
    const delegate = {
      id: 'del-1',
      owner_principal_id: 'p-bob',
      name: 'Bob Delegate',
      enabled: true,
      mode: 'shadow',
      repository_ids: ['repo-1'],
      skill_ids: [],
      instruction: '',
      model_override: null,
      trigger_events: ['pull_request.review_requested', 'check_run.completed'],
      trigger_conditions: {
        ...defaultTriggerConditions(),
        exclude_draft: true,
        require_requested_reviewer: true,
        required_github_roles: ['maintain', 'admin'],
        required_checks_green: ['launchpad/code-review'],
        required_labels_all: ['backend'],
        required_labels_none: ['do-not-merge'],
        require_no_changes_requested: true,
        changed_paths_any: ['src/backend/**'],
      },
      allowed_actions: ['review.approve'],
      human_only_paths: [],
      max_changed_lines: null,
      notify_mode: 'escalations_only',
      max_runs_per_day: 50,
      revision: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const baseSnap = () => ({
      number: 42,
      title: 'Fix backend cache',
      body: 'Details',
      htmlUrl: 'https://github.com/acme/app/pull/42',
      state: 'open',
      draft: false,
      headSha: 'c'.repeat(40),
      baseRef: 'main',
      baseSha: 'd'.repeat(40),
      authorUserId: '9999',
      authorLogin: 'contrib',
      labels: ['backend'],
      requestedReviewerIds: [],
      requestedReviewerLogins: [],
      requestedTeamSlugs: ['backend-owners'],
      changedFiles: ['src/backend/cache.ts'],
      changedLines: 20,
      checkConclusions: { 'launchpad/code-review': 'success' },
      latestReviewByUser: {},
    });

    // Matches via team membership + all conditions green.
    const ok = await evaluateDelegateTriggerConditions(store, delegate, repo, baseSnap());
    assert.deepEqual(ok, { matched: true });

    // Fails when check run is not yet green.
    const red = await evaluateDelegateTriggerConditions(store, delegate, repo, {
      ...baseSnap(),
      checkConclusions: { 'launchpad/code-review': 'failure' },
    });
    assert.equal(red.matched, false);
    if (!red.matched) assert.equal(red.reason, 'check_not_green:launchpad/code-review');

    // Fails when excluded label is present.
    const excl = await evaluateDelegateTriggerConditions(store, delegate, repo, {
      ...baseSnap(),
      labels: ['backend', 'do-not-merge'],
    });
    assert.equal(excl.matched, false);
    if (!excl.matched) assert.equal(excl.reason, 'excluded_label_present:do-not-merge');

    // Fails when an unresolved CHANGES_REQUESTED exists.
    const blocked = await evaluateDelegateTriggerConditions(store, delegate, repo, {
      ...baseSnap(),
      latestReviewByUser: { '7001': { userId: '7001', login: 'rev', state: 'CHANGES_REQUESTED', commitId: 'c'.repeat(40) } },
    });
    assert.equal(blocked.matched, false);
    if (!blocked.matched) assert.equal(blocked.reason, 'changes_requested_present');
});

test('evaluatePersonalDelegatesForWebhook runs filter_script four-state routing without poisoning head_sha on ignore and enforces folding/circuit breaker', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(() => store.close());
  t.after(() => closeEventFilterSandbox());
  const sql = store.pg.sql;
  await createUser(sql, { id: 'p-carol', username: 'carol', passwordHash: 'x', role: 'project_admin' });
  await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES ('id-carol-gh', 'p-carol', 'github', 'github.com', '', '', '6003', 'carol-gh', 'active', now()),
           ('id-carol-fs', 'p-carol', 'feishu', 'open.feishu.cn', 'c1:cli_c', 't1', 'ou_carol', 'Carol', 'active', now())`;
  const sealedAccCred = store.secrets.seal({ token: 'ghp_test_carol' }, 'account:acc-1');
  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-1', 'WorkApp', 'github_app', '111', ${sealedAccCred}, '2026-12-21T00:00:00Z')`;
  await sql`INSERT INTO repositories (id, account_id, full_name, owner_id) VALUES ('repo-1', 'acc-1', 'acme/app', '10')`;
  await sql`INSERT INTO github_installations (ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login, status, updated_at)
    VALUES ('inst-1', 'github.com', '111', '100', 'acc-1', '10', 'Organization', 'acme', 'active', now())`;
  await sql`INSERT INTO github_repository_collaborators (installation_ref, repository_id, github_user_id, login, role)
    VALUES ('inst-1', 'repo-1', '6003', 'carol-gh', 'maintain')`;
  await store.directory.changed(['users', 'principals', 'external_identities', 'github_installations']);

  const repo = { id: 'repo-1', account_id: 'acc-1', full_name: 'acme/app', owner_id: '10', owner_login: 'acme' };
  const script = [
    'function filter(event, helpers) {',
    '  const labels = helpers.arr(event.data.labels);',
    '  if (helpers.hasLabel(labels, "wip")) return { decision: "ignore", reason: "wip PR" };',
    '  if (helpers.hasLabel(labels, "ready")) return { decision: "match", reason: "ready for delegate", tags: ["ready"] };',
    '  if (helpers.hasLabel(labels, "err-a")) throw new Error("boom_a");',
    '  if (helpers.hasLabel(labels, "err-b")) {',
    '    throw new Error("boom_b");',
    '  }',
    '  return { decision: "unknown", reason: "ambiguous labels" };',
    '}',
  ].join('\n');

  const delegate = await createPersonalDelegate(store, 'p-carol', {
    name: 'Carol Scripted Delegate',
    repository_ids: ['repo-1'],
    trigger_events: ['pull_request.review_requested', 'pull_request.labeled'],
    filter_script: script,
    max_script_error_escalations_per_day: 1,
    allowed_actions: ['review.comment'],
    notify_mode: 'escalations_only',
  });
  assert.equal(delegate.filter_script, script);
  assert.equal(delegate.max_script_error_escalations_per_day, 1);

  const now = Date.parse('2026-12-22T09:00:00Z');
  const sentCards = [];
  const makeSnap = (overrides = {}) => ({
    number: 55,
    title: 'Feature PR',
    body: 'Body',
    htmlUrl: 'https://github.com/acme/app/pull/55',
    state: 'open',
    draft: false,
    headSha: 'a'.repeat(40),
    baseRef: 'main',
    baseSha: 'b'.repeat(40),
    authorUserId: '9999',
    authorLogin: 'contrib',
    labels: [],
    requestedReviewerIds: ['6003'],
    requestedReviewerLogins: ['carol-gh'],
    requestedTeamSlugs: [],
    changedFiles: ['src/app.ts'],
    changedLines: 15,
    checkConclusions: {},
    latestReviewByUser: {},
    ...overrides,
  });

  // 1. ignore on headSha='aaa...' -> skipped_script and MUST NOT poison headSha!
  const ign = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'pull_request', { action: 'review_requested', pull_request: { number: 55 } }, 'd-ign',
    { now, fetchSnapshot: async () => makeSnap({ labels: ['wip'] }) },
  );
  assert.equal(ign.queuedRunIds.length, 0);
  assert.equal(ign.skipped[0].reason, 'skipped_script');

  // 2. Later labeled event on the SAME headSha='aaa...' now matches -> queues run with script_decision='match'!
  const mat = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'pull_request', { action: 'labeled', label: { name: 'ready' }, pull_request: { number: 55 } }, 'd-mat',
    { now: now + 1000, fetchSnapshot: async () => makeSnap({ labels: ['ready'] }) },
  );
  assert.equal(mat.queuedRunIds.length, 1);
  const [matRow] = await sql`SELECT script_decision, script_reason, script_tags FROM personal_delegate_runs WHERE id = ${mat.queuedRunIds[0]}`;
  assert.equal(matRow.script_decision, 'match');
  assert.equal(matRow.script_reason, 'ready for delegate');

  // 3. error escalates once (line 5), folds same fingerprint, trips circuit breaker on distinct error + sends 1 Feishu DM!
  const err1 = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'pull_request', { action: 'labeled', label: { name: 'err-a' }, pull_request: { number: 55 } }, 'd-err1',
    { now: now + 2000, fetchSnapshot: async () => makeSnap({ headSha: '1'.repeat(40), labels: ['err-a'] }), sendFeishuCard: async c => { sentCards.push(c); } },
  );
  assert.equal(err1.queuedRunIds.length, 1);
  const [errRow] = await sql`SELECT script_decision, script_error_code, script_error_line FROM personal_delegate_runs WHERE id = ${err1.queuedRunIds[0]}`;
  assert.equal(errRow.script_decision, 'error');
  assert.equal(errRow.script_error_code, 'runtime_error');
  assert.equal(errRow.script_error_line, 5);

  const errFold = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'pull_request', { action: 'labeled', label: { name: 'err-a' }, pull_request: { number: 55 } }, 'd-err2',
    { now: now + 3000, fetchSnapshot: async () => makeSnap({ headSha: '2'.repeat(40), labels: ['err-a'] }), sendFeishuCard: async c => { sentCards.push(c); } },
  );
  assert.equal(errFold.queuedRunIds.length, 0);
  assert.equal(errFold.skipped[0].reason, 'script_error_folded');
  assert.equal(sentCards.length, 0);

  const errTrip = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'pull_request', { action: 'labeled', label: { name: 'err-b' }, pull_request: { number: 55 } }, 'd-err3',
    { now: now + 4000, fetchSnapshot: async () => makeSnap({ headSha: '3'.repeat(40), labels: ['err-b'] }), sendFeishuCard: async c => { sentCards.push(c); } },
  );
  assert.equal(errTrip.queuedRunIds.length, 0);
  assert.equal(errTrip.skipped[0].reason, 'script_error_circuit_open');
  assert.equal(sentCards.length, 1);
  assert.match(JSON.stringify(sentCards[0].card), /熔断/);
});
