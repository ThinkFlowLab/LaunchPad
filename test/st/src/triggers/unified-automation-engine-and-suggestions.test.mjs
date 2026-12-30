import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { pgStatements, seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { channelRun } from '../../../../dist/channels/repo.js';
import { configureDispatch, Dispatcher } from '../../../../dist/dispatch/worker.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { ActionsFailures } from '../../../../dist/actions/service.js';
import { saveRetention } from '../../../../dist/storage/retention.js';
import {
  controlEventTrigger,
  listEventTriggers,
  saveEventTrigger,
} from '../../../../dist/triggers/service.js';
import {
  evaluateWebhookEventTriggers,
  hasSettledWorkflowRunRule,
} from '../../../../dist/triggers/engine.js';
import {
  listAutomationRules,
  listAutomationRuns,
  reorderAutomationRules,
  saveAutomationRule,
} from '../../../../dist/triggers/automation-rules.js';
import { loadRecentTriggerSampleEnvelopes } from '../../../../dist/triggers/script-assist.js';
import { dryRunAutomationScript } from '../../../../dist/events/index.js';
import {
  adoptRuleSuggestion,
  dismissRuleSuggestion,
  getRuleSuggestion,
  listRuleSuggestions,
  mineProjectRuleSuggestions,
} from '../../../../dist/triggers/suggestions.js';
import { managementSystemPrompt } from '../../../../dist/management/agent-prompt.js';
import { groupSystemPrompt } from '../../../../dist/channels/service-prompt.js';

configureDispatch(null);

async function makeProjectFixture(t, ceiling = 'develop', accountOverrides = {}) {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin, accountOverrides);
  await repository(admin, acc.id, '101');
  await scriptedRoles(h.store, '101');
  await admin('/api/repositories/101/policy', 'PATCH', {
    enabled: true,
    capability_ceiling: ceiling,
  });
  const adminUser = copyGet(h.store, "SELECT id FROM users WHERE role='super_admin'");
  const adminActor = resolvePrincipalActor(h.store, adminUser.id);
  const query = async (operation, args = {}) =>
    (await admin('/api/management/query', 'POST', { operation, target: { project_id: '101' }, arguments: args })).value;
  const cmd = async (operation, args = {}, expectedRevision) => {
    const rev = expectedRevision ?? (await query('list_automation_rules')).revision;
    return admin('/api/management/commands', 'POST', {
      operation,
      target: { project_id: '101' },
      arguments: args,
      expected_revision: rev,
      idempotency_key: `k-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      source_conversation: 'test-m2',
      source_message: 'msg-m2',
    });
  };
  return { h, admin, adminActor, query, cmd };
}

function makeWorkflowRunPayload(overrides = {}) {
  const wfName = overrides.name ?? 'L3 Client E2E';
  const wfPath = overrides.path ?? '.github/workflows/l3-client-e2e.yml';
  return {
    action: 'completed',
    workflow: { id: 10, name: wfName, path: wfPath },
    workflow_run: {
      id: 70001,
      name: wfName,
      path: wfPath,
      workflow_id: 10,
      run_number: 12,
      run_attempt: 1,
      head_branch: 'main',
      head_sha: 'a'.repeat(40),
      event: 'push',
      status: 'completed',
      conclusion: 'failure',
      html_url: 'https://github.com/org/repo/actions/runs/70001',
      created_at: '2026-12-25T01:00:00Z',
      updated_at: '2026-12-25T01:10:00Z',
      actor: { id: 5, login: 'alice', type: 'User' },
      ...overrides,
    },
    sender: { id: 5, login: 'alice', type: 'User' },
  };
}

test('M2: Option A bidirectional policy <-> preset built-in rule projection, lossless standing_rules sync, and builtin delete protection', async t => {
  const { h, admin, adminActor } = await makeProjectFixture(t, 'develop');

  // 1. Unified list materializes all 6 built-in preset rules ordered by priority.
  const listed = await listAutomationRules(h.store, '101');
  const builtins = listed.rules.filter(r => r.rule_origin === 'builtin');
  assert.deepEqual(
    builtins.map(r => r.builtin_key),
    ['issue-opened', 'pull-request-opened', 'pull-request-push', 'issue-update', 'pull-request-update', 'actions-run-failed'],
  );
  assert.equal(builtins.find(r => r.builtin_key === 'issue-opened').enabled, true);
  assert.equal(builtins.find(r => r.builtin_key === 'actions-run-failed').enabled, false);
  // Legacy listEventTriggers stays cleanly scoped to the 5 webhook/board_data event types.
  assert.equal((await listEventTriggers(h.store, '101')).triggers.length, 0);

  // 2. Built-in rule cannot be deleted.
  const issueOpenedRule = builtins.find(r => r.builtin_key === 'issue-opened');
  await assert.rejects(
    () => controlEventTrigger(h.store, adminActor, '101', 'delete', issueOpenedRule.id, issueOpenedRule.revision),
    err => err.code === 'builtin_rule_cannot_be_deleted',
  );

  // 3. Toggling built-in rules projects back to legacy `policies` columns (and activates actions_failure_scans).
  const actionsRule = builtins.find(r => r.builtin_key === 'actions-run-failed');
  await controlEventTrigger(h.store, adminActor, '101', 'resume', actionsRule.id, actionsRule.revision);
  assert.equal((await admin('/api/repositories/101/policy')).value.policy.actions_failures_enabled, 1);
  const [scanRow] = await h.store.pg.sql`SELECT enabled_at FROM actions_failure_scans WHERE repository_id='101'`;
  assert.ok(scanRow?.enabled_at, 'enabling actions-run-failed built-in rule must activate actions_failure_scans');

  await controlEventTrigger(h.store, adminActor, '101', 'pause', issueOpenedRule.id, issueOpenedRule.revision);
  assert.equal((await admin('/api/repositories/101/policy')).value.policy.review_issues, 0);

  // 4. Legacy policy PATCH projects back onto preset built-in rules.
  await admin('/api/repositories/101/policy', 'PATCH', { review_issues: true, actions_failures_enabled: false });
  const afterPolicy = await listAutomationRules(h.store, '101');
  assert.equal(afterPolicy.rules.find(r => r.builtin_key === 'issue-opened').enabled, true);
  assert.equal(afterPolicy.rules.find(r => r.builtin_key === 'actions-run-failed').enabled, false);

  // 5. Legacy manager standing_rules save syncs custom rules into unified table while keeping policy switches intact.
  const mgr = (await admin('/api/repositories/101/manager')).value.manager;
  const saveStanding = await admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: mgr.prompt.revision,
    standing_rules: [
      { id: 'docs-ignore', event: 'issue.labeled', action: 'ignore', when: { labels_any: ['docs'] }, reason: '忽略文档标签' },
    ],
  });
  assert.equal(saveStanding.status, 200);
  const afterStanding = await listAutomationRules(h.store, '101');
  const migrated = afterStanding.rules.find(r => r.standing_rule_id === 'docs-ignore');
  assert.ok(migrated, 'custom standing rule must be synced into unified table');
  assert.equal(migrated.rule_origin, 'migrated_standing');
  assert.equal(migrated.action_mode, 'ignore');
  // Omitting issue-opened from standing_rules marks standing_bypass without turning off policies.review_issues.
  assert.equal((await admin('/api/repositories/101/policy')).value.policy.review_issues, 1);
  assert.equal(afterStanding.rules.find(r => r.builtin_key === 'issue-opened').spec.standing_bypass, true);
});

test('M2: Priority single-match deduplication eliminates duplicate workflow_run fan-out and integrates 10-min ActionsFailures sweeper', async t => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const { h, admin, adminActor } = await makeProjectFixture(t, 'develop', { type: 'github_app', app_id: '1', private_key: pem, token: undefined });
  const now = Date.parse('2026-12-26T06:00:00Z');

  // Create two overlapping workflow_run rules with explicit priorities (50 vs 120).
  const highRule = (await saveEventTrigger(h.store, adminActor, '101', {
    name: 'High Priority L3 E2E',
    event: 'workflow_run',
    priority: 50,
    actor_id: 'auto',
    filters: { workflow: 'l3-client-e2e.yml', conclusions: ['failure'] },
    guardrails: { exclude_bot_dispatched: false, cooldown_ms: 0 },
    task: { instruction: 'High priority L3 regression triage' },
  })).trigger;

  const lowRule = (await saveEventTrigger(h.store, adminActor, '101', {
    name: 'Low Priority Catch-All CI',
    event: 'workflow_run',
    priority: 120,
    actor_id: 'auto',
    filters: { workflow: 'l3-client-e2e.yml', conclusions: ['failure'] },
    guardrails: { exclude_bot_dispatched: false, cooldown_ms: 0 },
    task: { instruction: 'Generic CI failure triage' },
  })).trigger;

  // 1. Single-match deduplication: ONLY highRule fires!
  const eval1 = await evaluateWebhookEventTriggers(h.store, '101', 'workflow_run', makeWorkflowRunPayload({ id: 70001 }), 'del-1', { now });
  assert.equal(eval1.matched, 1);
  assert.equal(eval1.settled, true);
  assert.equal(eval1.settledRuleId, highRule.id);
  assert.equal(eval1.createdTaskIds.length, 1);
  const settledCheck = await hasSettledWorkflowRunRule(h.store, '101', 70001, 1);
  assert.equal(settledCheck.settled, true);
  assert.equal(settledCheck.ruleId, highRule.id);

  // 2. Reordering priorities flips which rule wins on the next run!
  await reorderAutomationRules(h.store, adminActor, '101', {
    priorities: [
      { id: lowRule.id, priority: 30 },
      { id: highRule.id, priority: 150 },
    ],
  });
  const eval2 = await evaluateWebhookEventTriggers(h.store, '101', 'workflow_run', makeWorkflowRunPayload({ id: 70002 }), 'del-2', { now: now + 1000 });
  assert.equal(eval2.matched, 1);
  assert.equal(eval2.settledRuleId, lowRule.id);

  // 3. When a higher-priority rule's filter_script returns "ignore", evaluation falls through to the next rule.
  const filterRule = (await saveEventTrigger(h.store, adminActor, '101', {
    name: 'Skip Non-Nightly Filter',
    event: 'workflow_run',
    priority: 10,
    actor_id: 'auto',
    filters: { workflow: 'l3-client-e2e.yml', conclusions: ['failure'] },
    filter_script: 'function filter(e) { return e.data.trigger_event === "schedule" ? { decision: "match", reason: "nightly" } : { decision: "ignore", reason: "not nightly" }; }',
    guardrails: { exclude_bot_dispatched: false, cooldown_ms: 0 },
    task: { instruction: 'Nightly only' },
  })).trigger;
  const eval3 = await evaluateWebhookEventTriggers(h.store, '101', 'workflow_run', makeWorkflowRunPayload({ id: 70003, event: 'push' }), 'del-3', { now: now + 2000 });
  assert.equal(eval3.settled, true);
  assert.equal(eval3.settledRuleId, lowRule.id, 'filter_script ignore must fall through to next priority rule');
  assert.ok(eval3.skipped.some(s => s.triggerId === filterRule.id && s.status === 'skipped_script'));

  // 4. ActionsFailures 10-min sweeper integration: lost webhook feeds unified engine first (no duplicate actions.run_failed),
  //    while a workflow with no custom workflow_run rule falls through to actions.run_failed.
  await controlEventTrigger(h.store, adminActor, '101', 'pause', lowRule.id, (await listAutomationRules(h.store, '101')).rules.find(r => r.id === lowRule.id).revision);
  await controlEventTrigger(h.store, adminActor, '101', 'pause', filterRule.id, (await listAutomationRules(h.store, '101')).rules.find(r => r.id === filterRule.id).revision);

  const enableActionsRes = await admin('/api/repositories/101/policy', 'PATCH', { actions_failures_enabled: true });
  assert.equal(enableActionsRes.status, 200, JSON.stringify(enableActionsRes.value));
  const recentCreatedAt = new Date(Date.now() - 30_000).toISOString();
  const recentUpdatedAt = new Date(Date.now() + 60_000).toISOString();
  const enabledAt = new Date(Date.now() - 300_000).toISOString();
  // Ensure scan enabled_at is before our mock runs and next_scan is due immediately.
  await h.store.pg.sql`UPDATE actions_failure_scans SET enabled_at=${enabledAt}, next_scan=0 WHERE repository_id='101'`;

  const runs = [
    // Run 70001: already settled by webhook rule -> sweeper must skip without creating actions.run_failed!
    { ...makeWorkflowRunPayload({ id: 70001, created_at: recentCreatedAt, updated_at: recentUpdatedAt }).workflow_run, repository: { id: 101 } },
    // Run 70004: lost webhook for l3-client-e2e.yml -> sweeper feeds unified engine -> highRule settles it, ZERO actions.run_failed!
    { ...makeWorkflowRunPayload({ id: 70004, created_at: recentCreatedAt, updated_at: recentUpdatedAt }).workflow_run, repository: { id: 101 } },
    // Run 70005: lost webhook for unrelated ci.yml -> no custom workflow_run rule matches -> falls through to actions.run_failed!
    { ...makeWorkflowRunPayload({ id: 70005, name: 'Main CI', path: '.github/workflows/ci.yml', created_at: recentCreatedAt, updated_at: recentUpdatedAt }).workflow_run, repository: { id: 101 } },
  ];
  const ghReqs = [];
  const ghServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    ghReqs.push(`${req.method} ${url.pathname}`);
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && url.pathname === '/app') return json(200, { slug: 'm2-fixture' });
    if (req.method === 'GET' && url.pathname === '/users/m2-fixture%5Bbot%5D') return json(200, { login: 'm2-fixture[bot]', id: 97 });
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-101/installation') {
      return json(200, { id: 77, account: { id: 10, login: 'fixture', type: 'Organization' }, permissions: { metadata: 'read', contents: 'read', actions: 'write', issues: 'write', pull_requests: 'read' }, events: ['workflow_run'] });
    }
    if (req.method === 'POST' && url.pathname.endsWith('/access_tokens')) return json(201, { token: 'ghs_tok', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (url.pathname === '/installation/token') return json(200, {});
    if (req.method === 'GET' && url.pathname === '/repositories/101') return json(200, { id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' });
    if (req.method === 'GET' && url.pathname === '/repos/fixture/project-101/actions/runs') return json(200, { total_count: runs.length, workflow_runs: runs });
    const runMatch = /^\/repos\/fixture\/project-101\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?$/.exec(url.pathname);
    if (req.method === 'GET' && runMatch) {
      const found = runs.find(r => r.id === Number(runMatch[1]));
      return found ? json(200, found) : json(404, {});
    }
    const jobsMatch = /^\/repos\/fixture\/project-101\/actions\/runs\/(\d+)\/attempts\/1\/jobs$/.exec(url.pathname);
    if (req.method === 'GET' && jobsMatch) {
      return json(200, { total_count: 1, jobs: [{ id: 901, run_id: Number(jobsMatch[1]), run_attempt: 1, name: 'test', conclusion: 'failure', steps: [{ number: 1, name: 'Run tests', conclusion: 'failure' }] }] });
    }
    if (req.method === 'GET' && url.pathname.endsWith('/logs')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('AssertionError: main ci failed\n');
      return;
    }
    json(200, {});
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  t.after(() => new Promise(resolve => { ghServer.close(resolve); ghServer.closeAllConnections(); }));
  const apiUrl = `http://127.0.0.1:${ghServer.address().port}`;
  const sweeper = new ActionsFailures(h.store, apiUrl);
  t.after(() => sweeper.close());

  await sweeper.tick();
  const [scanRow] = await h.store.pg.sql`SELECT * FROM actions_failure_scans WHERE repository_id='101'`;
  assert.equal(scanRow?.error ?? null, null, JSON.stringify({ scanRow, ghReqs }));

  // Verify run 70004 was settled by highRule via sweeper recovery (NO actions.run_failed dispatch event)!
  const settled70004 = await hasSettledWorkflowRunRule(h.store, '101', 70004, 1);
  assert.equal(settled70004.settled, true);
  assert.equal(settled70004.ruleId, highRule.id);

  const actionsDispatchEvents = await h.store.pg.sql`SELECT event_key FROM dispatch_events WHERE repository_id='101' AND type='actions.run_failed'`;
  assert.deepEqual(
    actionsDispatchEvents.map(r => r.event_key),
    ['101:actions.run_failed:70005:1'],
    'only the uncovered ci.yml run 70005 may emit actions.run_failed; 70001 & 70004 must never fan out twice',
  );
});

test('M2: 0-LLM offline rule suggestion miner (14d / retention clamp / thresholds / dismiss cooldown / auto-invalidation) & adoption flow', async t => {
  const { h, admin, adminActor, query, cmd } = await makeProjectFixture(t, 'comment');
  // Anchor seeded history relative to wall clock because `cmd('rule_suggestion.adopt')` runs its 7-day dry-run against `Date.now`.
  const nowMs = Date.now();

  const insertDecided = async (id, opts) => {
    const atIso = new Date(nowMs - (opts.daysAgo ?? 1) * 86_400_000).toISOString();
    await h.store.pg.sql`
      INSERT INTO dispatch_events(
        id, repository_id, event_key, type, source, object_type, object_number,
        summary, facts, options, thread_key, state, decision, reason, result, model, rule, created_at, decided_at
      ) VALUES (
        ${id}, '101', ${'ek:' + id}, ${opts.type ?? 'issue.labeled'}, 'github', 'issue', ${opts.number ?? 10},
        ${opts.summary ?? 'Labeled issue'}, ${JSON.stringify(opts.facts ?? {})}, '[]', ${'101:issue:' + (opts.number ?? 10)},
        'decided', ${opts.decision}, ${opts.reason ?? 'AI decided'}, ${JSON.stringify(opts.result ?? {})},
        ${opts.model === undefined ? 'gpt-test' : opts.model}, ${opts.rule ?? null}, ${atIso}, ${atIso}
      )
    `;
  };

  // Pattern A: 12 AI-decided ignore events on issue.labeled(docs) -> MUST suggest!
  for (let i = 1; i <= 12; i++) {
    await insertDecided(`ev-docs-${i}`, {
      daysAgo: i <= 6 ? 2 : 10,
      number: 100 + i,
      decision: 'ignore',
      facts: { label: 'docs', object: { number: 100 + i, labels: ['docs'], url: `https://github.com/org/repo/issues/${100 + i}` } },
    });
  }
  // Pattern B: 10 events on issue.labeled(triage-help) decided create(writes: ['review']) -> MUST suggest!
  for (let i = 1; i <= 10; i++) {
    await insertDecided(`ev-help-${i}`, {
      daysAgo: 3,
      number: 200 + i,
      decision: 'create',
      result: { role: 'reviewer', writes: ['review'] },
      facts: { label: 'triage-help', object: { number: 200 + i, labels: ['triage-help'], url: `https://github.com/org/repo/issues/${200 + i}` } },
    });
  }
  // Pattern C: 9 ignore + 1 development(pull_request) on issue.labeled(mixed) -> 90% < 98% -> MUST NOT suggest!
  for (let i = 1; i <= 9; i++) {
    await insertDecided(`ev-mix-${i}`, {
      daysAgo: 2,
      decision: 'ignore',
      facts: { label: 'mixed', object: { number: 300 + i, labels: ['mixed'] } },
    });
  }
  await insertDecided('ev-mix-dev', {
    daysAgo: 2,
    decision: 'create',
    result: { writes: ['pull_request'] },
    facts: { label: 'mixed', object: { number: 310, labels: ['mixed'] } },
  });
  // Pattern D: 12 development-only events -> NEVER suggest!
  for (let i = 1; i <= 12; i++) {
    await insertDecided(`ev-dev-${i}`, {
      daysAgo: 2,
      decision: 'create',
      result: { writes: ['pull_request'] },
      facts: { label: 'auto-dev', object: { number: 400 + i, labels: ['auto-dev'] } },
    });
  }
  // Pattern E: 15 rule-decided events (model=null, rule!=null) -> MUST be ignored by miner!
  for (let i = 1; i <= 15; i++) {
    await insertDecided(`ev-ruled-${i}`, {
      daysAgo: 1,
      decision: 'ignore',
      model: null,
      rule: JSON.stringify({ id: 'existing-rule', revision: 1 }),
      facts: { label: 'already-ruled', object: { number: 500 + i, labels: ['already-ruled'] } },
    });
  }

  // 1. Run 0-LLM mining over 14-day window.
  const mined = await mineProjectRuleSuggestions(h.store, '101', { nowMs });
  assert.equal(mined.window_days, 14);
  assert.equal(mined.created, 2);

  const listed = await query('list_rule_suggestions', { status: 'pending' });
  assert.equal(listed.pending_count, 2);
  const docsSug = listed.suggestions.find(s => s.pattern?.labels_any?.[0] === 'docs');
  const helpSug = listed.suggestions.find(s => s.pattern?.labels_any?.[0] === 'triage-help');
  assert.ok(docsSug && helpSug);
  assert.equal(docsSug.total_matches, 12);
  assert.equal(docsSug.consistency_ratio, 1);
  assert.equal(docsSug.estimated_ai_calls_saved, 12);
  assert.equal(docsSug.sample_events.length, 10, 'capped at 10 sample events');
  assert.match(docsSug.sample_events[0].url, /^https:\/\/github\.com\/org\/repo\/issues\/\d+$/);
  assert.ok(helpSug.permission_display.summary_zh.includes('发布正式检视（review）'));

  // 2. get_rule_suggestion returns full detail & adoptability.
  const detail = await query('get_rule_suggestion', { id: docsSug.id });
  assert.equal(detail.adoptable, true);
  assert.equal(detail.suggestion.id, docsSug.id);

  // 3. Retention window clamping: trajectory_days = 7 (< 14) clamps window_days to 7!
  //    In last 7 days, docs only has 6 events (< 10) while help still has 10 events (>= 10)!
  const adminUser = copyGet(h.store, "SELECT id FROM users WHERE role='super_admin'");
  await saveRetention(h.store, adminUser.id, { trajectory_days_by_project: { '101': 7 } });
  const minedShort = await mineProjectRuleSuggestions(h.store, '101', { nowMs });
  assert.equal(minedShort.window_days, 7);
  assert.equal(minedShort.configured_retention_days, 7);
  assert.equal(minedShort.expired, 1, 'docs suggestion drops below 10 hits in 7-day window and expires');
  // Restore full retention & re-mine so both suggestions are pending again.
  await saveRetention(h.store, adminUser.id, { trajectory_days_by_project: { '101': null } });
  await mineProjectRuleSuggestions(h.store, '101', { nowMs });
  const freshList = await listRuleSuggestions(h.store, '101', { status: 'pending' });
  const docsSug2 = freshList.suggestions.find(s => s.pattern?.labels_any?.[0] === 'docs');
  const helpSug2 = freshList.suggestions.find(s => s.pattern?.labels_any?.[0] === 'triage-help');
  assert.ok(docsSug2 && helpSug2);

  // 4. Dismiss suggestion + 7-day cooldown prevents immediate re-proposal.
  const dismissed = await dismissRuleSuggestion(h.store, adminActor, '101', { id: helpSug2.id, reason: '暂不固化' }, () => nowMs);
  assert.equal(dismissed.suggestion.status, 'dismissed');
  assert.equal(dismissed.cooldown_days, 7);
  const reminedDuringCooldown = await mineProjectRuleSuggestions(h.store, '101', { nowMs: nowMs + 3 * 86_400_000 });
  assert.equal(reminedDuringCooldown.skipped_cooldown, 1);
  assert.equal((await listRuleSuggestions(h.store, '101', { status: 'pending' })).suggestions.some(s => s.pattern?.labels_any?.[0] === 'triage-help'), false);

  // 5. Adoption enforces double-cap (project ceiling & Feishu group binding tier), forbids pull_request,
  //    and fails closed on broken 7-day dry-run filter_script!
  await assert.rejects(
    () => adoptRuleSuggestion(h.store, adminActor, '101', {
      id: docsSug2.id,
      overrides: { action_mode: 'task', dispatch_action: 'create', permissions: { github_write_tier: 'issue', capabilities: [] } },
    }, () => nowMs),
    err => err.code === 'capability_ceiling',
    'project ceiling is comment, so issue tier must be refused',
  );

  // Feishu group binding with github_write: 'read' cannot adopt a comment-tier rule even if project ceiling is comment!
  const tenantId = h.store.directory.project('101').tenant_id;
  await seed(
    h.store,
    "INSERT INTO principals(id,kind,active,project_id,tenant_id,maintenance) VALUES('pr_grp_read','service',1,NULL,?,'channel:csb_m2')",
    tenantId,
  );
  await seed(
    h.store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at) VALUES('sg_grp_m2','pr_grp_read',?,'101','project','service',?,'channel_binding','default','test','2026-12-01T00:00:00Z')",
    tenantId,
    JSON.stringify(['schedules.manage', 'config.write', 'project.read']),
  );
  await h.store.directory.refresh();
  await channelRun(
    h.store,
    `INSERT INTO channel_chats(id,provider,app_id,installation_tenant,chat_id,chat_type,connector_id,state,revision,context_revision,created_at,last_received_at)
     VALUES('oc_grp_m2','feishu','cli_1',?,'oc_grp_m2','group','conn_1','active',1,1,1,1)`,
    tenantId,
  );
  await channelRun(
    h.store,
    `INSERT INTO channel_service_bindings(id,chat_id,service_role_id,scope,principal_id,configured_by,participation,enabled,revision,created_at,updated_at,owner_id,permissions)
     VALUES('csb_m2','oc_grp_m2','svc_m2','project:101','pr_grp_read','u-admin','mention',1,1,1,1,'u-admin',?)`,
    JSON.stringify({ github_write: 'read', project_configuration: 'write' }),
  );
  const readGroupActor = resolvePrincipalActor(h.store, 'pr_grp_read', null, '101', 'service');
  await assert.rejects(
    () => adoptRuleSuggestion(h.store, readGroupActor, '101', {
      id: docsSug2.id,
      overrides: { action_mode: 'task', dispatch_action: 'create', permissions: { github_write_tier: 'comment', capabilities: ['review'] } },
    }, () => nowMs),
    err => err.code === 'event_trigger_actor_tier_insufficient',
    'double-cap must reject Feishu group binding whose own write tier is read',
  );

  await assert.rejects(
    () => adoptRuleSuggestion(h.store, adminActor, '101', {
      id: docsSug2.id,
      overrides: { action_mode: 'task', dispatch_action: 'create', permissions: { github_write_tier: 'none', capabilities: ['pull_request'] } },
    }, () => nowMs),
    err => err.code === 'standing_rule_development',
  );

  // Broken filter_script that throws during 7-day dry-run MUST block adoption!
  await assert.rejects(
    () => adoptRuleSuggestion(h.store, adminActor, '101', {
      id: docsSug2.id,
      overrides: { filter_script: 'function filter(e) { throw new Error("dry-run-boom"); }' },
    }, () => nowMs),
    err => err.code === 'rule_dry_run_failed',
  );

  // 6. Clean adoption via management_command with tweaked priority + clean filter_script succeeds!
  const adoptRes = await cmd('rule_suggestion.adopt', {
    id: docsSug2.id,
    overrides: {
      name: '忽略 docs 标签（已微调）',
      priority: 140,
      filter_script: 'function filter(e) { return { decision: "match", reason: "docs label confirmed" }; }',
    },
  });
  assert.equal(adoptRes.status, 201);
  assert.equal(adoptRes.value.state, 'succeeded');
  const adopted = adoptRes.value.result;
  assert.equal(adopted.suggestion.status, 'adopted');
  assert.equal(adopted.rule.rule_origin, 'suggested');
  assert.equal(adopted.rule.source_suggestion_id, docsSug2.id);
  assert.equal(adopted.rule.priority, 140);
  assert.ok(adopted.dry_run.scanned_events >= 6);
  assert.ok(adopted.permission_display.summary_zh.includes('只读'));

  // 7. Duplicate adoption is rejected!
  await assert.rejects(
    () => adoptRuleSuggestion(h.store, adminActor, '101', { id: docsSug2.id }, () => nowMs),
    err => err.code === 'rule_suggestion_already_adopted',
  );

  // 8. Live dispatch event matching the adopted rule settles with 0 LLM calls and appears in unified audit ledger!
  const dispatcher = new Dispatcher(h.store, async () => assert.fail('adopted rule must settle event with 0 LLM calls'));
  await admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: (await admin('/api/repositories/101/manager')).value.manager.prompt.revision,
    events: { 'issue.labels': ['docs'] },
  });
  await queueWebhook(h.store, '101', 'issues', {
    action: 'labeled',
    label: { name: 'docs' },
    issue: { number: 888, state: 'open', title: 'Update README', body: 'Docs only', user: { id: 5, login: 'alice' }, labels: [{ name: 'docs' }] },
    sender: { type: 'User', login: 'alice', id: 5 },
  }, 'deliv-docs-live');
  await dispatcher.tick();
  await dispatcher.idle();

  const liveEvent = copyGet(h.store, "SELECT * FROM dispatch_events WHERE delivery_id='deliv-docs-live'");
  assert.equal(liveEvent.decision, 'ignore');
  assert.equal(liveEvent.model, null);
  assert.equal(JSON.parse(liveEvent.rule).id, adopted.rule.id);

  // 9. Unified audit ledger (`list_automation_runs`) reflects rule runs AND AI dispatches without double counting!
  const auditAll = await listAutomationRuns(h.store, '101', { limit: 100 });
  const liveRunRows = auditAll.runs.filter(r => r.dispatch_event_id === liveEvent.id);
  assert.equal(liveRunRows.length, 1, 'linked dispatch_event must appear ONCE (no double counting)');
  assert.equal(liveRunRows[0].source_kind, 'automation_rule');
  assert.equal(liveRunRows[0].rule_id, adopted.rule.id);
  assert.equal(liveRunRows[0].outcome_category, 'ignored');
  assert.ok(auditAll.summary.dispatched_ai >= 10, 'historical AI dispatch events also appear in unified audit ledger');
  assert.ok(auditAll.summary.ignored >= 1);

  // 10. Rule/policy mutation auto-invalidates pending suggestions.
  await mineProjectRuleSuggestions(h.store, '101', { nowMs: nowMs + 8 * 86_400_000 });
  const afterCooldown = await listRuleSuggestions(h.store, '101', { status: 'pending' });
  // Trigger a fresh pending suggestion by inserting 10 events on a new label and mining.
  for (let i = 1; i <= 10; i++) {
    await insertDecided(`ev-inv-${i}`, {
      daysAgo: 1,
      number: 700 + i,
      decision: 'ignore',
      facts: { label: 'wontfix-auto', object: { number: 700 + i, labels: ['wontfix-auto'] } },
    });
  }
  await mineProjectRuleSuggestions(h.store, '101', { nowMs });
  assert.ok((await listRuleSuggestions(h.store, '101', { status: 'pending' })).pending_count >= 1);
  // Updating project policy expires all pending suggestions!
  await admin('/api/repositories/101/policy', 'PATCH', { review_pr_discussion: false });
  assert.equal((await listRuleSuggestions(h.store, '101', { status: 'pending' })).pending_count, 0);
  assert.ok(afterCooldown.total >= 0);

  // 11. Assistant prompt contracts cover unified rules, offline suggestions, and mandatory permission summary display.
  const mgmtPrompt = managementSystemPrompt({
    githubWrite: true, timer: false, media: false, attachments: false, artifacts: false,
    incoming: false, schedules: false, groupTimers: false, cardTurn: false, replyTarget: false,
    computerOffered: false, sshTargets: [], secretProjects: [], projectTools: false, skills: [],
    nativeServiceSkills: false, feedbackEnabled: false,
  });
  assert.ok(mgmtPrompt.includes('list_rule_suggestions'));
  assert.ok(mgmtPrompt.includes('rule_suggestion.adopt'));
  assert.ok(mgmtPrompt.includes('permission_display.summary_zh'));
  const grpPrompt = groupSystemPrompt({
    granted: { project_configuration: 'write', github_write: 'comment' },
    mergeProjects: [], participation: 'mention', scheduled: false, taskResult: false,
    allowSilence: false, replyTarget: false, media: false, nativeServiceSkills: false,
    skills: [], computerOffered: false, projectTools: false, sshTargets: [],
  });
  assert.ok(grpPrompt.includes('list_rule_suggestions'));
  assert.ok(grpPrompt.includes('rule_suggestion.adopt'));
  assert.ok(grpPrompt.includes('permission_display.summary_zh'));
});

test('Agent API v1 exposes unified automation rules, audit runs, reorder, and rule suggestion workflows with scope enforcement', async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  const agentFetch = async (path, token, { method = 'GET', body } = {}) => {
    const res = await fetch(`${h.admin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        Connection: 'close',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };

  const readToken = (await admin('/api/identity/tokens', 'POST', {
    name: 'M2 Read',
    scopes: ['read'],
    project_ids: ['101'],
  })).value.token;
  const configToken = (await admin('/api/identity/tokens', 'POST', {
    name: 'M2 Config',
    scopes: ['read', 'config'],
    project_ids: ['101'],
  })).value.token;

  // List unified automation rules (read scope allowed)
  const listRes = await agentFetch('/api/agent/v1/projects/101/automation-rules', readToken);
  assert.equal(listRes.status, 200);
  assert.ok(listRes.json.result.rules.some(r => r.builtin_key === 'issue-opened'));
  assert.ok(listRes.json.result.rules.some(r => r.builtin_key === 'actions-run-failed'));

  // Read token blocked from mutating unified automation rules
  const deniedSave = await agentFetch('/api/agent/v1/projects/101/automation-rules', readToken, {
    method: 'PUT',
    body: {
      name: 'Should fail read scope',
      event: 'issue.labeled',
      action_mode: 'ignore',
    },
  });
  assert.equal(deniedSave.status, 403);
  assert.equal(deniedSave.json.error, 'token_scope_forbidden');

  // Config token creates a custom unified automation rule & reorders
  const savedRes = await agentFetch('/api/agent/v1/projects/101/automation-rules', configToken, {
    method: 'PUT',
    body: {
      name: '自动忽略 duplicate 标签',
      event: 'issue.labeled',
      priority: 180,
      filters: { labels_any: ['duplicate'] },
      action_mode: 'ignore',
    },
  });
  assert.equal(savedRes.status, 200, JSON.stringify(savedRes.json));
  const createdRule = savedRes.json.result.rule;
  assert.equal(createdRule.spec.event, 'issue.labeled');
  assert.equal(createdRule.priority, 180);

  const reorderRes = await agentFetch('/api/agent/v1/projects/101/automation-rules/reorder', configToken, {
    method: 'POST',
    body: {
      priorities: [{ id: createdRule.id, priority: 120 }],
    },
  });
  assert.equal(reorderRes.status, 200, JSON.stringify(reorderRes.json));
  assert.equal(reorderRes.json.result.rules.find(r => r.id === createdRule.id).priority, 120);

  // Unified audit runs query works via REST
  const runsRes = await agentFetch('/api/agent/v1/projects/101/automation-rules/runs?limit=10', readToken);
  assert.equal(runsRes.status, 200);
  assert.ok(Array.isArray(runsRes.json.result.runs));
  assert.ok(runsRes.json.result.summary);

  // Seed 10 identical non-dev AI decisions -> mine suggestion -> list, get, adopt/dismiss via Agent API v1
  const nowMs = Date.now();
  const atIso = new Date(nowMs - 86_400_000).toISOString();
  for (let i = 1; i <= 10; i++) {
    await h.store.pg.sql`
      INSERT INTO dispatch_events(
        id, repository_id, event_key, type, source, object_type, object_number, delivery_id,
        summary, facts, options, thread_key, state, decision, reason, result, model, rule, created_at, decided_at
      ) VALUES (
        ${`ev-api-${i}`}, '101', ${`ek:api:${i}`}, 'issue.labeled', 'github', 'issue', ${900 + i}, ${`deliv-api-${i}`},
        'Labeled issue', ${JSON.stringify({ label: 'question', object: { number: 900 + i, labels: ['question'] } })},
        '[]', ${`101:issue:${900 + i}`}, 'decided', 'ignore', 'api-mine', '{}', 'gpt-test', NULL, ${atIso}, ${atIso}
      )
    `;
  }
  await mineProjectRuleSuggestions(h.store, '101', { nowMs });

  const sugList = await agentFetch('/api/agent/v1/projects/101/rule-suggestions?status=pending', readToken);
  assert.equal(sugList.status, 200);
  assert.ok(sugList.json.result.suggestions.length >= 1);
  const sugId = sugList.json.result.suggestions[0].id;
  assert.equal(sugList.json.result.suggestions[0].double_cap?.allowed, true);
  assert.equal(sugList.json.result.project_capability_ceiling, 'read');

  const sugGet = await agentFetch(`/api/agent/v1/projects/101/rule-suggestions/${sugId}`, readToken);
  assert.equal(sugGet.status, 200);
  assert.equal(sugGet.json.result.suggestion.id, sugId);
  assert.equal(sugGet.json.result.adoptable, true);
  assert.equal(sugGet.json.result.suggestion.double_cap?.allowed, true);

  // Read token cannot dismiss
  const dismissDenied = await agentFetch(`/api/agent/v1/projects/101/rule-suggestions/${sugId}/dismiss`, readToken, {
    method: 'POST',
    body: { reason: 'no scope' },
  });
  assert.equal(dismissDenied.status, 403);

  // Config token can adopt via REST with overrides (as assistant-assisted optimization does)
  const adoptRes = await agentFetch(`/api/agent/v1/projects/101/rule-suggestions/${sugId}/adopt`, configToken, {
    method: 'POST',
    body: { overrides: { priority: 130 } },
  });
  assert.equal(adoptRes.status, 200, JSON.stringify(adoptRes.json));
  assert.equal(adoptRes.json.result.suggestion.status, 'adopted');
  assert.equal(adoptRes.json.result.rule.priority, 130);

  // Anti-duplicate adoption: attempting to adopt the same suggestion again fails with 409 rule_suggestion_already_adopted!
  const dupAdopt = await agentFetch(`/api/agent/v1/projects/101/rule-suggestions/${sugId}/adopt`, configToken, {
    method: 'POST',
    body: {},
  });
  assert.equal(dupAdopt.status, 409, JSON.stringify(dupAdopt.json));
  assert.equal(dupAdopt.json.error, 'rule_suggestion_already_adopted');

  // Pause the newly adopted rule via /automation-rules/:id/:action
  const pauseRes = await agentFetch(`/api/agent/v1/projects/101/automation-rules/${adoptRes.json.result.rule.id}/pause`, configToken, {
    method: 'POST',
    body: {},
  });
  assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json));
  assert.equal(pauseRes.json.result.trigger.state, 'paused');

  // Seed another suggestion and dismiss via REST
  for (let i = 1; i <= 10; i++) {
    await h.store.pg.sql`
      INSERT INTO dispatch_events(
        id, repository_id, event_key, type, source, object_type, object_number, delivery_id,
        summary, facts, options, thread_key, state, decision, reason, result, model, rule, created_at, decided_at
      ) VALUES (
        ${`ev-api-d-${i}`}, '101', ${`ek:api-d:${i}`}, 'issue.labeled', 'github', 'issue', ${950 + i}, ${`deliv-api-d-${i}`},
        'Labeled issue', ${JSON.stringify({ label: 'invalid-auto', object: { number: 950 + i, labels: ['invalid-auto'] } })},
        '[]', ${`101:issue:${950 + i}`}, 'decided', 'ignore', 'api-dismiss', '{}', 'gpt-test', NULL, ${atIso}, ${atIso}
      )
    `;
  }
  await mineProjectRuleSuggestions(h.store, '101', { nowMs });
  const sugList2 = await agentFetch('/api/agent/v1/projects/101/rule-suggestions?status=pending', readToken);
  const dismissTarget = sugList2.json.result.suggestions.find(s => s.pattern?.labels_any?.includes('invalid-auto'));
  assert.ok(dismissTarget, JSON.stringify(sugList2.json));
  const dismissRes = await agentFetch(`/api/agent/v1/projects/101/rule-suggestions/${dismissTarget.id}/dismiss`, configToken, {
    method: 'POST',
    body: { reason: '暂不固化' },
  });
  assert.equal(dismissRes.status, 200, JSON.stringify(dismissRes.json));
  assert.equal(dismissRes.json.result.suggestion.status, 'dismissed');
});

test('M2 regressions: F1 script budget skip settles, F3 tenant_id matches directory, F4 dispatch dry-run envelope, F5 dispatch_ai instruction, F8 schedules.manage compat, F9 policy re-enable clears standing_bypass', async t => {
  const { h, admin, adminActor } = await makeProjectFixture(t, 'develop');
  const expectedTenant = h.store.directory.project('101').tenant_id;
  assert.ok(expectedTenant && expectedTenant.startsWith('github.com:'), `expected github.com:* tenant, got ${expectedTenant}`);

  // F3: Built-in rules materialize with real project tenant_id (not bare owner_id) and support script mode + pause/resume.
  const initialRules = await listAutomationRules(h.store, '101');
  const issueOpened = initialRules.rules.find(r => r.builtin_key === 'issue-opened');
  assert.equal(issueOpened.tenant_id, expectedTenant);
  const converted = await saveAutomationRule(h.store, adminActor, '101', {
    id: issueOpened.id,
    expected_revision: issueOpened.revision,
    name: issueOpened.name,
    event: 'issue.opened',
    action_mode: 'script',
    permissions: { github_write_tier: 'none', capabilities: [] },
    script: { code: 'async function run(e, ctx) { return { outcome: "done", summary: "ok" }; }' },
  });
  assert.equal(converted.rule.tenant_id, expectedTenant);
  const pausedBuiltin = await controlEventTrigger(h.store, adminActor, '101', 'pause', issueOpened.id, converted.rule.revision);
  const resumedBuiltin = await controlEventTrigger(h.store, adminActor, '101', 'resume', issueOpened.id, pausedBuiltin.trigger.revision);
  assert.equal(resumedBuiltin.trigger.state, 'active');

  // F1: Dispatch script rule hitting daily budget records skipped_budget and stops lower-priority rules & Manager AI!
  await admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: (await admin('/api/repositories/101/manager')).value.manager.prompt.revision,
    events: { 'issue.labels': ['budget-test', 'ai-hint-test'] },
  });
  const budgetScript = (await saveAutomationRule(h.store, adminActor, '101', {
    name: 'Budget-1 Script Rule',
    event: 'issue.labeled',
    priority: 20,
    filters: { labels_any: ['budget-test'] },
    action_mode: 'script',
    permissions: { github_write_tier: 'none', capabilities: [] },
    guardrails: { max_runs_per_day: 1, cooldown_ms: 0 },
    script: { code: 'async function run(e, ctx) { return { outcome: "done", summary: "script handled" }; }' },
  })).rule;
  await saveAutomationRule(h.store, adminActor, '101', {
    name: 'Lower-priority Fallback Task Rule',
    event: 'issue.labeled',
    priority: 80,
    filters: { labels_any: ['budget-test'] },
    action_mode: 'task',
    dispatch_action: 'create',
    permissions: { github_write_tier: 'none', capabilities: ['review'] },
  });

  const capturedAiFacts = [];
  const dispatcher = new Dispatcher(h.store, async (_store, ctx) => {
    capturedAiFacts.push(ctx.facts);
    return { decision: 'ignore', option_ids: [], model: 'gpt-test', reason: 'ai handled' };
  });

  // 1st event consumes the daily budget of 1 -> script_done
  await queueWebhook(h.store, '101', 'issues', {
    action: 'labeled',
    label: { name: 'budget-test' },
    issue: { number: 301, state: 'open', title: 'First', body: '', user: { id: 5, login: 'alice' }, labels: [{ name: 'budget-test' }] },
    sender: { type: 'User', login: 'alice', id: 5 },
  }, 'deliv-f1-first');
  await dispatcher.tick();
  await dispatcher.idle();

  // 2nd event exceeds daily budget -> MUST record skipped_budget and MUST NOT fall through to lower-priority task rule or Manager AI!
  await queueWebhook(h.store, '101', 'issues', {
    action: 'labeled',
    label: { name: 'budget-test' },
    issue: { number: 302, state: 'open', title: 'Second', body: '', user: { id: 5, login: 'alice' }, labels: [{ name: 'budget-test' }] },
    sender: { type: 'User', login: 'alice', id: 5 },
  }, 'deliv-f1-second');
  await dispatcher.tick();
  await dispatcher.idle();

  assert.equal(capturedAiFacts.length, 0, 'budget-exhausted script rule must never fall through to Manager AI');
  const f1Runs = await h.store.pg.sql`SELECT status FROM project_event_trigger_runs WHERE trigger_id=${budgetScript.id} ORDER BY created_at_ms ASC`;
  assert.deepEqual(f1Runs.map(r => r.status), ['script_done', 'skipped_budget']);
  const f1Tasks = await h.store.pg.sql`SELECT id FROM tasks WHERE repository_id='101' AND object_number IN (301, 302)`;
  assert.equal(f1Tasks.length, 0, 'lower-priority create rule must not fire after script rule hit skipped_budget');

  // F4: loadRecentTriggerSampleEnvelopes on dispatch events builds standard CanonicalEventEnvelope usable in dryRunAutomationScript!
  const samples = await loadRecentTriggerSampleEnvelopes(h.store, '101', 'issue.labeled', { labels_any: ['budget-test'] }, Date.now(), 10);
  assert.ok(samples.length >= 2);
  assert.equal(samples[0].envelope.project.id, '101');
  assert.ok(samples[0].envelope.project.repository);
  assert.ok(samples[0].envelope.data && typeof samples[0].envelope.data === 'object');
  const dryRunRes = await dryRunAutomationScript({
    script: 'async function run(e, ctx) { return { outcome: "done", summary: e.project.id + ":" + e.data.dispatch_event_type }; }',
    envelopes: samples.map(s => s.envelope),
    rule: {
      id: budgetScript.id,
      name: budgetScript.name,
      revision: 1,
      script_revision: 1,
      dry_run: true,
      project_id: '101',
      repository: 'fixture/project-101',
      permissions: { github_write_tier: 'none', capabilities: [] },
    },
    createHandlers: () => ({
      githubRead: async () => ({ ok: true, status: 200, data: {} }),
      githubWrite: async () => ({ ok: true, status: 200, data: {} }),
      workflowDispatch: async () => ({ ok: true, status: 200, data: {} }),
      boardWrite: async () => ({ ok: true, status: 200, data: {} }),
    }),
  });
  assert.equal(dryRunRes.counts.error, 0, JSON.stringify(dryRunRes));
  assert.ok(dryRunRes.counts.done >= 2);

  // F5: dispatch_ai rule merges spec.dispatch_ai.instruction and automation_rule into Manager context.facts!
  const dispatchAiRule = (await saveAutomationRule(h.store, adminActor, '101', {
    name: 'AI Hint Rule',
    event: 'issue.labeled',
    priority: 30,
    filters: { labels_any: ['ai-hint-test'] },
    action_mode: 'dispatch_ai',
    dispatch_ai: { instruction: '请优先核查安全与向后兼容性影响' },
  })).rule;
  await queueWebhook(h.store, '101', 'issues', {
    action: 'labeled',
    label: { name: 'ai-hint-test' },
    issue: { number: 303, state: 'open', title: 'Needs AI hint', body: '', user: { id: 5, login: 'alice' }, labels: [{ name: 'ai-hint-test' }] },
    sender: { type: 'User', login: 'alice', id: 5 },
  }, 'deliv-f5-hint');
  await dispatcher.tick();
  await dispatcher.idle();

  assert.equal(capturedAiFacts.length, 1);
  assert.equal(capturedAiFacts[0].instruction, '请优先核查安全与向后兼容性影响');
  assert.equal(capturedAiFacts[0].automation_rule?.rule_id, dispatchAiRule.id);

  // F8: Principal with ONLY schedules.manage (no config.write) can still pause/resume/delete webhook triggers,
  //     while dispatch/built-in rules still require config.write.
  const whTrigger = (await saveEventTrigger(h.store, adminActor, '101', {
    name: 'Legacy Webhook Trigger',
    event: 'workflow_run',
    actor_id: 'auto',
    filters: { workflow: 'ci.yml', conclusions: ['failure'] },
    task: { instruction: 'Analyze CI' },
  })).trigger;
  await seed(
    h.store,
    "INSERT INTO principals(id,kind,active,project_id,tenant_id,maintenance) VALUES('pr_sched_only','service',1,NULL,?,'test')",
    expectedTenant,
  );
  await seed(
    h.store,
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at) VALUES('sg_sched_only','pr_sched_only',?,'101','project','service',?,'explicit_delegation','default','test','2026-12-01T00:00:00Z')",
    expectedTenant,
    JSON.stringify(['schedules.manage', 'project.read']),
  );
  await h.store.directory.refresh();
  const schedOnlyActor = resolvePrincipalActor(h.store, 'pr_sched_only', null, '101', 'service');
  const schedPaused = await controlEventTrigger(h.store, schedOnlyActor, '101', 'pause', whTrigger.id, whTrigger.revision);
  assert.equal(schedPaused.trigger.state, 'paused');
  await assert.rejects(
    () => controlEventTrigger(h.store, schedOnlyActor, '101', 'pause', issueOpened.id, undefined),
    err => err.status === 403 || err.code === 'capability_forbidden',
    'schedules.manage-only actor must still be blocked from controlling dispatch/built-in rules',
  );

  // F9: Omitting a built-in from standing_rules sets standing_bypass; unrelated policy update keeps bypass,
  //     while explicitly toggling review_issues off -> on clears standing_bypass!
  const mgr = (await admin('/api/repositories/101/manager')).value.manager;
  await admin('/api/repositories/101/manager', 'PUT', {
    expected_revision: mgr.prompt.revision,
    standing_rules: [],
  });
  let ruleNow = (await listAutomationRules(h.store, '101')).rules.find(r => r.builtin_key === 'issue-opened');
  assert.equal(ruleNow.spec.standing_bypass, true);

  // Unrelated policy change does not clear bypass.
  await admin('/api/repositories/101/policy', 'PATCH', { review_language: 'zh' });
  ruleNow = (await listAutomationRules(h.store, '101')).rules.find(r => r.builtin_key === 'issue-opened');
  assert.equal(ruleNow.spec.standing_bypass, true);

  // Explicit toggle off -> on clears standing_bypass!
  await admin('/api/repositories/101/policy', 'PATCH', { review_issues: false });
  await admin('/api/repositories/101/policy', 'PATCH', { review_issues: true });
  ruleNow = (await listAutomationRules(h.store, '101')).rules.find(r => r.builtin_key === 'issue-opened');
  assert.equal(ruleNow.enabled, true);
  assert.equal(ruleNow.spec.standing_bypass, false);
});

test('#479 mineProjectRuleSuggestions narrows SQL projection, paginates cleanly in batches, and uses partial AI-decided index', async t => {
  const { h } = await makeProjectFixture(t, 'comment');
  const nowMs = Date.parse('2026-12-28T09:00:00Z');
  const sql = h.store.pg.sql;
  const bigBlob = 'X'.repeat(16 * 1024);

  // Seed 24 AI-decided events with heavy 16 KiB `facts` payloads sharing identical timestamps in groups (tests seq tie-breaker).
  for (let i = 1; i <= 14; i++) {
    const atIso = new Date(nowMs - Math.ceil(i / 4) * 3_600_000).toISOString();
    await sql`
      INSERT INTO dispatch_events(
        id, repository_id, event_key, type, source, object_type, object_number,
        summary, facts, options, thread_key, state, decision, reason, result, model, rule, created_at, decided_at
      ) VALUES (
        ${`ev-479-docs-${i}`}, '101', ${`ek:479:docs:${i}`}, 'issue.labeled', 'github', 'issue', ${1000 + i},
        'Labeled docs', ${JSON.stringify({ label: 'docs', object: { number: 1000 + i, labels: ['docs'], url: `https://github.com/org/repo/issues/${1000 + i}`, body_excerpt: bigBlob } })},
        '[]', ${`101:issue:${1000 + i}`}, 'decided', 'ignore', 'skip docs', '{}', 'gpt-test', NULL, ${atIso}, ${atIso}
      )
    `;
  }
  for (let i = 1; i <= 10; i++) {
    const atIso = new Date(nowMs - 2 * 86_400_000).toISOString();
    await sql`
      INSERT INTO dispatch_events(
        id, repository_id, event_key, type, source, object_type, object_number,
        summary, facts, options, thread_key, state, decision, reason, result, model, rule, created_at, decided_at
      ) VALUES (
        ${`ev-479-wf-${i}`}, '101', ${`ek:479:wf:${i}`}, 'actions.run_failed', 'github', 'branch', ${i},
        'Workflow failed', ${JSON.stringify({ run: { workflow_path: '.github/workflows/nightly.yml', url: `https://github.com/org/repo/actions/runs/${i}` }, raw_dump: bigBlob })},
        '[]', ${`101:branch:${i}`}, 'decided', 'create', 'triage nightly', ${JSON.stringify({ role: 'reviewer', writes: ['review'], extra_blob: bigBlob })},
        'gpt-test', NULL, ${atIso}, ${atIso}
      )
    `;
  }
  await sql`ANALYZE dispatch_events`;

  // Run with small batchSize=4 across 24 rows -> must execute 7 paginated queries (6 full + 1 trailing empty/partial)
  // without ever returning raw `facts` in the outer SELECT list, and with zero missed/duplicated rows across tie timestamps.
  const { result: mined, calls } = await pgStatements(h.store, () =>
    mineProjectRuleSuggestions(h.store, '101', { nowMs, batchSize: 4 }),
  );
  assert.equal(mined.scanned_events, 24);
  assert.equal(mined.truncated, false);
  assert.equal(mined.created, 2);

  const pageCalls = calls.filter(c => /FROM\s+dispatch_events/i.test(c.statement) && /WITH\s+page\s+AS/i.test(c.statement));
  assert.ok(pageCalls.length >= 6, `expected batched keyset pagination (>= 6 batches for 24 rows / batchSize=4), saw ${pageCalls.length}`);
  for (const call of pageCalls) {
    // Outer SELECT projects narrow extracted columns (`fact_label`, `fact_workflow_path`, ...), never `p.facts` or `p.result`.
    const outerSelect = call.statement.split(/FROM\s+page\s+p/i)[0].split(/\)\s*SELECT/i)[1] ?? '';
    assert.doesNotMatch(outerSelect, /\bp\.facts\b/i, outerSelect);
    assert.doesNotMatch(outerSelect, /\bp\.result\b/i, outerSelect);
    assert.match(call.statement, /type\s*<>\s*'subscription\.check'/i);
  }

  // Verify mined counts and sample URLs are 100% equivalent to unbatched full-row parsing.
  const pending = await listRuleSuggestions(h.store, '101', { status: 'pending' });
  const docsSug = pending.suggestions.find(s => s.event_type === 'issue.labeled' && s.pattern?.labels_any?.[0] === 'docs');
  const wfSug = pending.suggestions.find(s => s.event_type === 'actions.run_failed' && s.pattern?.workflow === '.github/workflows/nightly.yml');
  assert.ok(docsSug && wfSug, JSON.stringify(pending.suggestions));
  assert.equal(docsSug.total_matches, 14);
  assert.equal(docsSug.sample_events.length, 10);
  assert.match(docsSug.sample_events[0].url, /^https:\/\/github\.com\/org\/repo\/issues\/\d+$/);
  assert.equal(wfSug.total_matches, 10);
  assert.deepEqual(wfSug.suggested_writes, ['review']);
  assert.equal(wfSug.suggested_role, 'reviewer');
  assert.match(wfSug.sample_events[0].url, /^https:\/\/github\.com\/org\/repo\/actions\/runs\/\d+$/);

  // Regression: when the scan time budget stops pagination early (1 batch or partial 3 batches where
  // `docs` has partial 12/14 hits and `wf` has 0/10 hits), `mineProjectRuleSuggestions` must report
  // `truncated: true` and neither overwrite existing aggregates nor expire unseen pending suggestions.
  let clockAfterOneBatch = 0;
  const truncatedOneBatch = await mineProjectRuleSuggestions(h.store, '101', {
    nowMs: nowMs + 60_000,
    batchSize: 4,
    scanBudgetMs: 100,
    monotonicNow: () => {
      const value = clockAfterOneBatch;
      clockAfterOneBatch += 150;
      return value;
    },
  });
  assert.equal(truncatedOneBatch.truncated, true);
  assert.equal(truncatedOneBatch.scanned_events, 4);
  assert.equal(truncatedOneBatch.created, 0);
  assert.equal(truncatedOneBatch.updated, 0);
  assert.equal(truncatedOneBatch.expired, 0);

  // Stop after 3 batches (12 newest `docs` rows -> would falsely qualify `docs` with 12 instead of 14 and miss all 10 `wf` rows).
  const clockTicks = [0, 30, 60, 120];
  let tickIndex = 0;
  const truncatedPartial = await mineProjectRuleSuggestions(h.store, '101', {
    nowMs: nowMs + 120_000,
    batchSize: 4,
    scanBudgetMs: 100,
    monotonicNow: () => clockTicks[Math.min(tickIndex++, clockTicks.length - 1)],
  });
  assert.equal(truncatedPartial.truncated, true);
  assert.equal(truncatedPartial.scanned_events, 12);
  assert.equal(truncatedPartial.created, 0);
  assert.equal(truncatedPartial.updated, 0);
  assert.equal(truncatedPartial.expired, 0);

  const afterTruncated = await listRuleSuggestions(h.store, '101', { status: 'all' });
  assert.equal(afterTruncated.suggestions.filter(s => s.status === 'expired').length, 0, 'no valid pending suggestion may expire on truncated scan');
  const docsAfter = afterTruncated.suggestions.find(s => s.id === docsSug.id);
  const wfAfter = afterTruncated.suggestions.find(s => s.id === wfSug.id);
  assert.equal(docsAfter?.status, 'pending');
  assert.equal(docsAfter?.total_matches, 14, 'docs total_matches must not be rewritten from partial 12-row scan');
  assert.equal(docsAfter?.updated_at_ms, docsSug.updated_at_ms);
  assert.equal(wfAfter?.status, 'pending', 'wf suggestion must not expire when unseen due to truncation');
  assert.equal(wfAfter?.total_matches, 10);
  assert.equal(wfAfter?.updated_at_ms, wfSug.updated_at_ms);

  // Verify `maxEventsScanned` truncation: stopping at 10 of 24 matching events reports `truncated: true`
  // and preserves existing pending suggestions (neither rewriting `docs` from 14 -> 10 nor expiring `wf`).
  const capped = await mineProjectRuleSuggestions(h.store, '101', { nowMs: nowMs + 180_000, batchSize: 4, maxEventsScanned: 10 });
  assert.equal(capped.scanned_events, 10);
  assert.equal(capped.truncated, true);
  assert.equal(capped.created, 0);
  assert.equal(capped.updated, 0);
  assert.equal(capped.expired, 0);
  const afterCapped = await listRuleSuggestions(h.store, '101', { status: 'all' });
  assert.equal(afterCapped.suggestions.filter(s => s.status === 'expired').length, 0, 'row-capped scan must not expire unseen pending suggestions');
  const docsAfterCap = afterCapped.suggestions.find(s => s.id === docsSug.id);
  const wfAfterCap = afterCapped.suggestions.find(s => s.id === wfSug.id);
  assert.equal(docsAfterCap?.status, 'pending');
  assert.equal(docsAfterCap?.total_matches, 14, 'row-capped scan must not overwrite docs total_matches from 14 to 10');
  assert.equal(docsAfterCap?.updated_at_ms, docsSug.updated_at_ms);
  assert.equal(wfAfterCap?.status, 'pending');
  assert.equal(wfAfterCap?.total_matches, 10);
  assert.equal(wfAfterCap?.updated_at_ms, wfSug.updated_at_ms);

  // Verify exact-boundary completion (`maxEventsScanned: 24` over 24 rows) is NOT falsely flagged as truncated.
  const exactBoundary = await mineProjectRuleSuggestions(h.store, '101', { nowMs, batchSize: 4, maxEventsScanned: 24 });
  assert.equal(exactBoundary.scanned_events, 24);
  assert.equal(exactBoundary.truncated, false);
  assert.equal(exactBoundary.expired, 0);

  // Verify the partial index `dispatch_events_ai_decided_mine` exists and is selected by EXPLAIN.
  const [idx] = await sql`SELECT indexname FROM pg_indexes WHERE tablename='dispatch_events' AND indexname='dispatch_events_ai_decided_mine'`;
  assert.ok(idx, 'partial index dispatch_events_ai_decided_mine must exist');
  await h.store.pg.transaction(async tx => {
    await tx`SET LOCAL enable_seqscan = off`;
    const [{ 'QUERY PLAN': [plan] }] = await tx.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${pageCalls[0].statement}`, pageCalls[0].parameters);
    const collectNodes = node => [node, ...(node.Plans ?? []).flatMap(collectNodes)];
    const nodes = collectNodes(plan.Plan);
    assert.ok(
      nodes.some(n => n['Index Name'] === 'dispatch_events_ai_decided_mine'),
      `expected partial index dispatch_events_ai_decided_mine, got: ${JSON.stringify(nodes)}`,
    );
  });
});
