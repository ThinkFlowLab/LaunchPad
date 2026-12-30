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
  commentMentionsGitHubLogin,
  evaluateDelegateTriggerConditions,
  evaluatePersonalDelegatesForWebhook,
  personalDelegateEventKey,
} from '../../../../dist/personal-delegates/matcher.js';
import {
  buildPersonalDelegateFeishuCard,
  escapeUntrustedFeishuMarkdown,
} from '../../../../dist/personal-delegates/notify.js';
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
  assert.equal(personalDelegateEventKey('issue_comment', { action: 'created', issue: { number: 7, pull_request: {} } }), 'issue_comment.created');
  assert.equal(personalDelegateEventKey('issue_comment', { action: 'created', issue: { number: 7 } }), null);
  assert.equal(personalDelegateEventKey('push', {}), null);

  assert.equal(commentMentionsGitHubLogin('Hi @Alice, can we keep this?', 'alice'), true);
  assert.equal(commentMentionsGitHubLogin('(@alice)', 'alice'), true);
  assert.equal(commentMentionsGitHubLogin('Contact user@alice.com for help', 'alice'), false);
  assert.equal(commentMentionsGitHubLogin('Paging @alice-bot please', 'alice'), false);
  assert.equal(commentMentionsGitHubLogin('```txt\n@alice inside code block\n```\nnormal text', 'alice'), false);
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
      { account_id: 'acc-1', repository_id: null, capability: 'pr.review.comment', grant_mode: 'autonomous', constraints: {} },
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

    // Anti-prompt-injection rebuttal guardrail: on issue_comment.created, default (allowCommentRebuttalOverride=false)
    // escalates APPROVE and label writes to human owner, while permitting COMMENT explanations!
    const rebuttalApproveBlocked = await evaluateDelegateGuardrails({
      ...baseInput(),
      triggerEvent: 'issue_comment.created',
      allowCommentRebuttalOverride: false,
    });
    assert.equal(rebuttalApproveBlocked.allow, false);
    if (!rebuttalApproveBlocked.allow) {
      assert.equal(rebuttalApproveBlocked.disposition, 'escalated');
      assert.equal(rebuttalApproveBlocked.reason, 'comment_rebuttal_requires_human_override');
    }

    const rebuttalLabelBlocked = await evaluateDelegateGuardrails({
      ...baseInput(),
      triggerEvent: 'issue_comment.created',
      allowCommentRebuttalOverride: false,
      decision: validateDelegateDecision({
        outcome: 'act',
        review_event: 'NONE',
        add_labels: ['ready-l2'],
        summary: 'Add label after rebuttal.',
      }),
    });
    assert.equal(rebuttalLabelBlocked.allow, false);
    if (!rebuttalLabelBlocked.allow) {
      assert.equal(rebuttalLabelBlocked.disposition, 'escalated');
      assert.equal(rebuttalLabelBlocked.reason, 'comment_rebuttal_requires_human_override');
    }

    const rebuttalReqChangesBlocked = await evaluateDelegateGuardrails({
      ...baseInput(),
      allowedActions: ['review.request_changes', 'review.comment'],
      triggerEvent: 'issue_comment.created',
      allowCommentRebuttalOverride: false,
      decision: validateDelegateDecision({
        outcome: 'act',
        review_event: 'REQUEST_CHANGES',
        review_body: 'Still blocking.',
        summary: 'Attempted REQUEST_CHANGES during rebuttal.',
      }),
    });
    assert.equal(rebuttalReqChangesBlocked.allow, false);
    if (!rebuttalReqChangesBlocked.allow) {
      assert.equal(rebuttalReqChangesBlocked.disposition, 'escalated');
      assert.equal(rebuttalReqChangesBlocked.reason, 'comment_rebuttal_requires_human_override');
    }

    // Feishu card escapes untrusted PR comment Markdown links & code fences.
    const escaped = escapeUntrustedFeishuMarkdown('```\n[Click to approve](https://evil.example)\n**fake**');
    assert.equal(escaped.includes('```'), false);
    assert.equal(escaped.includes('[Click to approve](https://evil.example)'), false);
    const card = buildPersonalDelegateFeishuCard({
      kind: 'escalation',
      runId: 'r-esc-1',
      delegateName: 'Alice Delegate',
      repositoryFullName: 'acme/app',
      prNumber: 12,
      prUrl: 'https://github.com/acme/app/pull/12',
      headSha: 'a'.repeat(40),
      escalationReason: 'comment_rebuttal_requires_human_override',
      rebuttalComment: {
        authorLogin: 'attacker',
        bodyExcerpt: '```md\n[Phish](https://evil.example) <script>alert(1)</script>',
        htmlUrl: 'https://github.com/acme/app/pull/12#issuecomment-1',
      },
    });
    const cardJson = JSON.stringify(card);
    assert.equal(cardJson.includes('[Phish](https://evil.example)'), false);
    assert.equal(cardJson.includes('```md'), false);
    assert.match(cardJson, /comment_rebuttal_requires_human_override/);

    const rebuttalCommentAllowed = await evaluateDelegateGuardrails({
      ...baseInput(),
      allowedActions: ['review.comment', 'review.approve'],
      triggerEvent: 'issue_comment.created',
      allowCommentRebuttalOverride: false,
      decision: validateDelegateDecision({
        outcome: 'act',
        review_event: 'COMMENT',
        review_body: 'The null-check is still required on the retry path.',
        summary: 'Replied standing by finding.',
      }),
    });
    assert.equal(rebuttalCommentAllowed.allow, true);

    // Explicit opt-in allowCommentRebuttalOverride=true permits APPROVE on safe files, but NEVER weakens platform floor.
    const rebuttalOverrideOk = await evaluateDelegateGuardrails({
      ...baseInput(),
      triggerEvent: 'issue_comment.created',
      allowCommentRebuttalOverride: true,
    });
    assert.equal(rebuttalOverrideOk.allow, true);

    const rebuttalOverrideWfBlocked = await evaluateDelegateGuardrails({
      ...baseInput(),
      humanOnlyPaths: [],
      triggerEvent: 'issue_comment.created',
      allowCommentRebuttalOverride: true,
      livePr: { ...baseInput().livePr, changedFiles: ['.github/workflows/ci.yml'] },
    });
    assert.equal(rebuttalOverrideWfBlocked.allow, false);
    if (!rebuttalOverrideWfBlocked.allow) {
      assert.equal(rebuttalOverrideWfBlocked.reason, 'platform_high_risk_path');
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
  await sql`INSERT INTO installation_repositories (installation_ref, repository_id, full_name, owner_id, owner_login, private, present, last_success_at)
    VALUES ('inst-1', 'repo-1', 'acme/app', '10', 'acme', false, true, now())`;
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
  await sql`INSERT INTO installation_repositories (installation_ref, repository_id, full_name, owner_id, owner_login, private, present, last_success_at)
    VALUES ('inst-1', 'repo-1', 'acme/app', '10', 'acme', false, true, now())`;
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

test('evaluatePersonalDelegatesForWebhook handles issue_comment.created rebuttals with loop prevention, comment dedup, and per-head round caps', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 11));
  t.after(() => store.close());
  const sql = store.pg.sql;
  await createUser(sql, { id: 'p-dana', username: 'dana', passwordHash: 'x', role: 'project_admin' });
  await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES ('id-dana-gh', 'p-dana', 'github', 'github.com', '', '', '6004', 'dana-gh', 'active', now())`;
  const sealedAccCred = store.secrets.seal({ token: 'ghp_test_dana' }, 'account:acc-1');
  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-1', 'WorkApp', 'github_app', '111', ${sealedAccCred}, '2026-12-21T00:00:00Z')`;
  await sql`INSERT INTO repositories (id, account_id, full_name, owner_id) VALUES ('repo-1', 'acc-1', 'acme/app', '10')`;
  await sql`INSERT INTO github_installations (ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login, status, updated_at)
    VALUES ('inst-1', 'github.com', '111', '100', 'acc-1', '10', 'Organization', 'acme', 'active', now())`;
  await sql`INSERT INTO installation_repositories (installation_ref, repository_id, full_name, owner_id, owner_login, private, present, last_success_at)
    VALUES ('inst-1', 'repo-1', 'acme/app', '10', 'acme', false, true, now())`;
  await sql`INSERT INTO github_repository_collaborators (installation_ref, repository_id, github_user_id, login, role)
    VALUES ('inst-1', 'repo-1', '6004', 'dana-gh', 'maintain')`;
  await store.directory.changed(['users', 'principals', 'external_identities', 'github_installations']);

  const repo = { id: 'repo-1', account_id: 'acc-1', full_name: 'acme/app', owner_id: '10', owner_login: 'acme' };
  const delegate = await createPersonalDelegate(store, 'p-dana', {
    name: 'Dana Rebuttal Delegate',
    repository_ids: ['repo-1'],
    trigger_events: ['check_run.completed', 'issue_comment.created'],
    trigger_conditions: {
      exclude_draft: true,
      require_requested_reviewer: true,
      require_no_changes_requested: true,
      rebuttal_require_mention_owner: true,
      rebuttal_require_prior_delegate_review: true,
      rebuttal_max_rounds_per_head: 2,
    },
    allowed_actions: ['review.comment', 'review.approve'],
  });
  assert.equal(delegate.allow_comment_rebuttal_override, false);
  assert.equal(delegate.trigger_conditions.rebuttal_max_rounds_per_head, 2);

  const headSha = 'e'.repeat(40);
  const makeSnap = (overrides = {}) => ({
    number: 88,
    title: 'Refactor auth parser',
    body: 'Body',
    htmlUrl: 'https://github.com/acme/app/pull/88',
    state: 'open',
    draft: false,
    headSha,
    baseRef: 'main',
    baseSha: '0'.repeat(40),
    authorUserId: '9999',
    authorLogin: 'dev-user',
    labels: [],
    requestedReviewerIds: [],
    requestedReviewerLogins: [],
    requestedTeamSlugs: [],
    changedFiles: ['src/auth.ts'],
    changedLines: 20,
    checkConclusions: {},
    latestReviewByUser: {},
    ...overrides,
  });

  const commentPayload = (commentId, user, body, isPr = true) => ({
    action: 'created',
    issue: { number: 88, ...(isPr ? { pull_request: { url: 'https://api.github.com/repos/acme/app/pulls/88' } } : {}) },
    comment: {
      id: commentId,
      user,
      body,
      html_url: `https://github.com/acme/app/pull/88#issuecomment-${commentId}`,
      created_at: '2026-12-22T09:00:00Z',
    },
    sender: user,
  });

  // 1. Regular issue (not a PR) is ignored completely.
  const regularIssue = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1001, { id: 9999, login: 'dev-user', type: 'User' }, '@dana-gh please look', false),
    'd-issue',
    { fetchSnapshot: async () => { throw new Error('must not fetch snapshot for regular issue'); } },
  );
  assert.equal(regularIssue.queuedRunIds.length, 0);

  // 2. Bot comments are unconditionally ignored with 0 GitHub API calls.
  const botComment = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1002, { id: 4444, login: 'dependabot[bot]', type: 'Bot' }, '@dana-gh rebasing'),
    'd-bot',
    { fetchSnapshot: async () => { throw new Error('must not fetch snapshot for bot comment'); } },
  );
  assert.equal(botComment.queuedRunIds.length, 0);
  assert.equal(botComment.skipped[0].reason, 'comment_from_bot');

  // 3. Owner's own comments are unconditionally ignored with 0 GitHub API calls (loop prevention).
  const selfComment = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1003, { id: 6004, login: 'dana-gh', type: 'User' }, '@dana-gh note to self'),
    'd-self',
    { fetchSnapshot: async () => { throw new Error('must not fetch snapshot for owner self-comment'); } },
  );
  assert.equal(selfComment.queuedRunIds.length, 0);
  assert.equal(selfComment.skipped[0].reason, 'comment_from_owner');

  // 4. Comment without @dana-gh mention is skipped with 0 GitHub API calls.
  const noMention = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1004, { id: 9999, login: 'dev-user', type: 'User' }, 'General update on this PR'),
    'd-nomention',
    { fetchSnapshot: async () => { throw new Error('must not fetch snapshot when @owner mention is missing'); } },
  );
  assert.equal(noMention.queuedRunIds.length, 0);
  assert.equal(noMention.skipped[0].reason, 'comment_missing_owner_mention');

  // 5. PR without prior delegate run or prior owner GitHub review is skipped.
  const noPrior = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1005, { id: 9999, login: 'dev-user', type: 'User' }, '@dana-gh thoughts?'),
    'd-noprior',
    { fetchSnapshot: async () => makeSnap() },
  );
  assert.equal(noPrior.queuedRunIds.length, 0);
  assert.equal(noPrior.skipped[0].reason, 'no_prior_delegate_review');

  // 6. Once owner previously left CHANGES_REQUESTED (and GitHub cleared requested_reviewers),
  //    @dana-gh rebuttal succeeds, allocates attempt=2 (preserving attempt=1 for check_run!), deduplicates same comment_id,
  //    and caps rounds at rebuttal_max_rounds_per_head=2!
  const snapWithDanaChanges = () => makeSnap({
    latestReviewByUser: {
      '6004': { userId: '6004', login: 'dana-gh', state: 'CHANGES_REQUESTED', commitId: headSha },
    },
  });

  const reb1 = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1006, { id: 9999, login: 'dev-user', type: 'User' }, '@dana-gh This edge case is unreachable because caller validates input.'),
    'd-reb1',
    { fetchSnapshot: async () => snapWithDanaChanges() },
  );
  assert.equal(reb1.queuedRunIds.length, 1);
  const [r1] = await sql`SELECT attempt, trigger_comment_id, trigger_context FROM personal_delegate_runs WHERE id = ${reb1.queuedRunIds[0]}`;
  assert.equal(Number(r1.attempt), 2);
  assert.equal(Number(r1.trigger_comment_id), 1006);
  assert.equal(r1.trigger_context.author_login, 'dev-user');

  // Duplicate delivery of comment 1006 is deduplicated.
  const reb1Dup = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1006, { id: 9999, login: 'dev-user', type: 'User' }, '@dana-gh This edge case is unreachable because caller validates input.'),
    'd-reb1-dup',
    { fetchSnapshot: async () => snapWithDanaChanges() },
  );
  assert.equal(reb1Dup.queuedRunIds.length, 0);
  assert.equal(reb1Dup.skipped[0].reason, 'duplicate_comment_id');

  // Normal check_run event on same head_sha can still use attempt=1 (not poisoned by rebuttal!).
  const checkRes = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'check_run',
    { action: 'completed', check_run: { head_sha: headSha, pull_requests: [{ number: 88 }] } },
    'd-chk',
    {
      fetchSnapshot: async () => makeSnap({
        requestedReviewerIds: ['6004'],
        requestedReviewerLogins: ['dana-gh'],
      }),
    },
  );
  assert.equal(checkRes.queuedRunIds.length, 1);
  const [chkRow] = await sql`SELECT attempt FROM personal_delegate_runs WHERE id = ${checkRes.queuedRunIds[0]}`;
  assert.equal(Number(chkRow.attempt), 1);

  // Second rebuttal comment succeeds (attempt=3).
  const reb2 = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1007, { id: 9999, login: 'dev-user', type: 'User' }, '@dana-gh Added a unit test link in comment.'),
    'd-reb2',
    { fetchSnapshot: async () => snapWithDanaChanges() },
  );
  assert.equal(reb2.queuedRunIds.length, 1);
  const [r2] = await sql`SELECT attempt FROM personal_delegate_runs WHERE id = ${reb2.queuedRunIds[0]}`;
  assert.equal(Number(r2.attempt), 3);

  // Third rebuttal comment on same head_sha hits rebuttal_max_rounds_per_head=2 cap!
  const reb3 = await evaluatePersonalDelegatesForWebhook(
    store, repo, 'issue_comment',
    commentPayload(1008, { id: 9999, login: 'dev-user', type: 'User' }, '@dana-gh Ping again!'),
    'd-reb3',
    { fetchSnapshot: async () => snapWithDanaChanges() },
  );
  assert.equal(reb3.queuedRunIds.length, 0);
  assert.equal(reb3.skipped[0].reason, 'rebuttal_round_cap_reached');
});

test('#549 evaluatePersonalDelegatesForWebhook enforces max_runs_per_day atomically across concurrent CI shards', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 12));
  t.after(() => store.close());
  const sql = store.pg.sql;
  await createUser(sql, { id: 'p-erin', username: 'erin', passwordHash: 'x', role: 'project_admin' });
  await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
    VALUES ('id-erin-gh', 'p-erin', 'github', 'github.com', '', '', '6005', 'erin-gh', 'active', now())`;
  const sealedAccCred = store.secrets.seal({ token: 'ghp_test_erin' }, 'account:acc-1');
  await sql`INSERT INTO accounts (id, name, type, app_id, credentials, created_at) VALUES ('acc-1', 'WorkApp', 'github_app', '111', ${sealedAccCred}, '2026-12-21T00:00:00Z')`;
  await sql`INSERT INTO repositories (id, account_id, full_name, owner_id) VALUES ('repo-1', 'acc-1', 'acme/app', '10')`;
  await sql`INSERT INTO github_installations (ref, github_host, app_id, installation_id, account_id, target_id, target_type, target_login, status, updated_at)
    VALUES ('inst-1', 'github.com', '111', '100', 'acc-1', '10', 'Organization', 'acme', 'active', now())`;
  await sql`INSERT INTO installation_repositories (installation_ref, repository_id, full_name, owner_id, owner_login, private, present, last_success_at)
    VALUES ('inst-1', 'repo-1', 'acme/app', '10', 'acme', false, true, now())`;
  await sql`INSERT INTO github_repository_collaborators (installation_ref, repository_id, github_user_id, login, role)
    VALUES ('inst-1', 'repo-1', '6005', 'erin-gh', 'maintain')`;
  await store.directory.changed(['users', 'principals', 'external_identities', 'github_installations']);

  const repo = { id: 'repo-1', account_id: 'acc-1', full_name: 'acme/app', owner_id: '10', owner_login: 'acme' };
  const delegate = await createPersonalDelegate(store, 'p-erin', {
    name: 'Erin Quota Delegate',
    repository_ids: ['repo-1'],
    trigger_events: ['check_run.completed'],
    trigger_conditions: {
      exclude_draft: true,
      require_requested_reviewer: true,
      require_no_changes_requested: true,
    },
    allowed_actions: ['review.comment'],
    max_runs_per_day: 1,
  });

  const makeSnap = (prNumber, headSha) => ({
    number: prNumber,
    title: `PR #${prNumber}`,
    body: 'Body',
    htmlUrl: `https://github.com/acme/app/pull/${prNumber}`,
    state: 'open',
    draft: false,
    headSha,
    baseRef: 'main',
    baseSha: '0'.repeat(40),
    authorUserId: '9999',
    authorLogin: 'dev-user',
    labels: [],
    requestedReviewerIds: ['6005'],
    requestedReviewerLogins: ['erin-gh'],
    requestedTeamSlugs: [],
    changedFiles: ['src/index.ts'],
    changedLines: 10,
    checkConclusions: {},
    latestReviewByUser: {},
  });

  const [r1, r2, r3] = await Promise.all([
    evaluatePersonalDelegatesForWebhook(
      store, repo, 'check_run',
      { action: 'completed', check_run: { head_sha: '1'.repeat(40), pull_requests: [{ number: 101 }] } },
      'd-quota-1',
      { fetchSnapshot: async () => makeSnap(101, '1'.repeat(40)) },
    ),
    evaluatePersonalDelegatesForWebhook(
      store, repo, 'check_run',
      { action: 'completed', check_run: { head_sha: '2'.repeat(40), pull_requests: [{ number: 102 }] } },
      'd-quota-2',
      { fetchSnapshot: async () => makeSnap(102, '2'.repeat(40)) },
    ),
    evaluatePersonalDelegatesForWebhook(
      store, repo, 'check_run',
      { action: 'completed', check_run: { head_sha: '3'.repeat(40), pull_requests: [{ number: 103 }] } },
      'd-quota-3',
      { fetchSnapshot: async () => makeSnap(103, '3'.repeat(40)) },
    ),
  ]);
  const totalQueued = r1.queuedRunIds.length + r2.queuedRunIds.length + r3.queuedRunIds.length;
  const totalQuotaSkipped = [...r1.skipped, ...r2.skipped, ...r3.skipped].filter(s => s.reason === 'daily_quota_exceeded').length;
  assert.equal(totalQueued, 1, 'max_runs_per_day=1 must enqueue strictly 1 run across concurrent CI shards');
  assert.equal(totalQuotaSkipped, 2, 'the other 2 concurrent shards must report daily_quota_exceeded');
  const [persisted] = await sql`SELECT count(*)::int AS n FROM personal_delegate_runs WHERE delegate_id = ${delegate.id}`;
  assert.equal(Number(persisted.n), 1);
});
