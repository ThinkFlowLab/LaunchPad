import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveFlatSingleRoleRoute } from '../../../../dist/roles/flat-routing.js';
import { isReviewTaskRow } from '../../../../dist/tasks/classification.js';

const baseConfig = {
  revision: 1,
  controller: { role: 'manager' },
  roles: [
    { role_id: 'manager', enabled: true, kind: 'controller' },
    { role_id: 'dev', enabled: true, kind: 'writer' },
    { role_id: 'reviewer', enabled: true, kind: 'observer' },
    { role_id: 'test', enabled: true, kind: 'observer' },
    { role_id: 'ux', enabled: true, kind: 'observer' },
    { role_id: 'qa', enabled: true, kind: 'evaluator' },
  ],
};

test('resolveFlatSingleRoleRoute routes whitelisted PR/Issue reviews directly to reviewer', () => {
  const prReview = resolveFlatSingleRoleRoute({
    task: { kind: 'task.request' },
    input: { generic: true, intent: 'review', target: { type: 'pr', number: 42 } },
    contract: { endpoint: 'review' },
    config: baseConfig,
    effectiveWrites: ['review'],
    entry: 'review',
  });
  assert.deepEqual(prReview, {
    flat: true,
    role: 'reviewer',
    category: 'pr_issue_review',
    reason: 'Single-responsibility pr review routes directly to reviewer',
  });

  const issueReview = resolveFlatSingleRoleRoute({
    task: { kind: 'task.request' },
    input: { generic: true, delivery: 'review', target: { type: 'issue', number: 99 } },
    contract: { endpoint: 'review' },
    config: baseConfig,
    effectiveWrites: ['review'],
    entry: 'request',
  });
  assert.equal(issueReview.flat, true);
  assert.equal(issueReview.role, 'reviewer');
  assert.equal(issueReview.category, 'pr_issue_review');
});

test('resolveFlatSingleRoleRoute routes deterministic script fallback directly to dev or configured fallback role', () => {
  const defaultDev = resolveFlatSingleRoleRoute({
    task: { kind: 'task.request' },
    input: {
      generic: true,
      source_rule_id: 'rule_1',
      script_fallback_context: { error_code: 'runtime_error' },
    },
    contract: { endpoint: 'report' },
    config: baseConfig,
    effectiveWrites: ['github'],
  });
  assert.equal(defaultDev.flat, true);
  assert.equal(defaultDev.role, 'dev');
  assert.equal(defaultDev.category, 'script_fallback');

  const customTest = resolveFlatSingleRoleRoute({
    task: { kind: 'task.request' },
    input: {
      generic: true,
      source_rule_id: 'rule_2',
      direct_executor_role: 'test',
      script_fallback_context: { error_code: 'escalate' },
    },
    contract: { endpoint: 'report' },
    config: baseConfig,
    effectiveWrites: [],
  });
  assert.equal(customTest.flat, true);
  assert.equal(customTest.role, 'test');
  assert.equal(customTest.category, 'script_fallback');
});

test('resolveFlatSingleRoleRoute routes single-step attribution/diagnostics/test tasks to dev or test', () => {
  const actionsFail = resolveFlatSingleRoleRoute({
    task: { kind: 'task.request' },
    input: { generic: true, actions_failure: { run_id: 123 } },
    contract: { endpoint: 'report', source: { type: 'actions.run_failed' } },
    config: baseConfig,
    effectiveWrites: ['actions_rerun'],
  });
  assert.equal(actionsFail.flat, true);
  assert.equal(actionsFail.role, 'dev');
  assert.equal(actionsFail.category, 'single_step_attribution');

  const prChecks = resolveFlatSingleRoleRoute({
    task: { kind: 'task.request' },
    input: { generic: true, trigger: { kind: 'pull_request.checks_failed' } },
    contract: { endpoint: 'report' },
    config: baseConfig,
    effectiveWrites: ['github'],
  });
  assert.equal(prChecks.flat, true);
  assert.equal(prChecks.role, 'dev');

  const standaloneTest = resolveFlatSingleRoleRoute({
    task: { kind: 'task.request' },
    input: { generic: true, task_type: 'test' },
    contract: { endpoint: 'report' },
    config: baseConfig,
    effectiveWrites: [],
  });
  assert.equal(standaloneTest.flat, true);
  assert.equal(standaloneTest.role, 'test');

  const triageTask = resolveFlatSingleRoleRoute({
    task: { kind: 'task.request' },
    input: { generic: true, task_type: 'triage' },
    contract: { endpoint: 'report' },
    config: baseConfig,
    effectiveWrites: ['github'],
  });
  assert.equal(triageTask.flat, true);
  assert.equal(triageTask.role, 'dev');
});

test('development signals override review eligibility for both reservation and routing', () => {
  const task = { kind: 'task.request' };
  for (const { writes = ['review'], endpoint = 'review', fields } of [
    { writes: ['review', 'pull_request'] },
    { endpoint: 'reviewable_pull_request' },
    { fields: { intent: 'development' } },
    { fields: { task_type: 'develop' } },
  ]) {
    const input = { delivery: 'review', ...fields };
    const row = { ...task, input: JSON.stringify(input), writes: JSON.stringify(writes), contractEndpoint: endpoint };
    assert.equal(isReviewTaskRow(row), false);
    assert.deepEqual(resolveFlatSingleRoleRoute({
      task, input, contract: { endpoint }, config: baseConfig, effectiveWrites: writes,
    }), { flat: false, reason: 'development_requires_team_coordination' });
  }
});

test('a reviewer suggestion alone qualifies for a review slot without enabling flat routing', () => {
  const task = { kind: 'task.request' };
  const input = { suggested_role: 'reviewer' };
  assert.equal(isReviewTaskRow({ ...task, input }), true);
  assert.deepEqual(resolveFlatSingleRoleRoute({ task, input, config: baseConfig, effectiveWrites: [] }),
    { flat: false, reason: 'default_team_coordination' });
});

test('resolveFlatSingleRoleRoute NEVER flat-routes complex code development, child tasks, integration, or explicit team mode', () => {
  const devCases = [
    {
      name: 'pull_request write grant',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, source_rule_id: 'rule_1', script_fallback_context: { error_code: 'x' } },
        contract: { endpoint: 'report' },
        config: baseConfig,
        effectiveWrites: ['pull_request'],
      },
      reason: 'development_requires_team_coordination',
    },
    {
      name: 'reviewable_pull_request endpoint',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, intent: 'review', target: { type: 'pr', number: 12 } },
        contract: { endpoint: 'reviewable_pull_request' },
        config: baseConfig,
        effectiveWrites: ['review'],
      },
      reason: 'development_requires_team_coordination',
    },
    {
      name: 'intent development',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, intent: 'development' },
        contract: { endpoint: 'report' },
        config: baseConfig,
        effectiveWrites: [],
      },
      reason: 'development_requires_team_coordination',
    },
    {
      name: 'task_type develop',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, task_type: 'develop' },
        contract: { endpoint: 'report' },
        config: baseConfig,
        effectiveWrites: [],
      },
      reason: 'development_requires_team_coordination',
    },
    {
      name: 'legacy task.development kind',
      params: {
        task: { kind: 'task.development' },
        input: { generic: false },
        contract: { endpoint: 'reviewable_pull_request' },
        config: baseConfig,
        effectiveWrites: ['pull_request'],
      },
      reason: 'non_generic_task_kind',
    },
    {
      name: 'task with children',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, intent: 'review', target: { type: 'pr', number: 1 } },
        contract: { endpoint: 'review' },
        config: baseConfig,
        effectiveWrites: ['review'],
        hasChildren: true,
      },
      reason: 'has_child_tasks',
    },
    {
      name: 'integration task',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, integration: { version: '1.0.0' }, task_type: 'test' },
        contract: { endpoint: 'report' },
        config: baseConfig,
        effectiveWrites: [],
      },
      reason: 'integration_task',
    },
    {
      name: 'explicit flat_routing: false',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, intent: 'review', flat_routing: false, target: { type: 'pr', number: 1 } },
        contract: { endpoint: 'review' },
        config: baseConfig,
        effectiveWrites: ['review'],
      },
      reason: 'explicit_team_mode',
    },
    {
      name: 'disabled target reviewer role falls back to team coordination',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, intent: 'review', target: { type: 'pr', number: 1 } },
        contract: { endpoint: 'review' },
        config: {
          ...baseConfig,
          roles: baseConfig.roles.map(r => (r.role_id === 'reviewer' ? { ...r, enabled: false } : r)),
        },
        effectiveWrites: ['review'],
      },
      reason: 'reviewer_role_unavailable',
    },
    {
      name: 'plain open-ended Q&A request defaults to team coordination',
      params: {
        task: { kind: 'task.request' },
        input: { generic: true, request: 'Explain architecture' },
        contract: { endpoint: 'report' },
        config: baseConfig,
        effectiveWrites: [],
      },
      reason: 'default_team_coordination',
    },
  ];

  for (const c of devCases) {
    const out = resolveFlatSingleRoleRoute(c.params);
    assert.equal(out.flat, false, `${c.name}: expected flat=false`);
    assert.equal(out.reason, c.reason, `${c.name}: unexpected reason ${out.reason}`);
  }
});
