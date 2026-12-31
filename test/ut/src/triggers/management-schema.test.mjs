import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commands,
  commandSchema,
  describeManagementCommand,
  managementTools,
  querySchema,
  validate,
  validateManagementCommand,
} from '../../../../dist/management/catalog.js';
import {
  AUTOMATION_RULE_MANAGEMENT_COMMANDS,
  AUTOMATION_RULE_MANAGEMENT_QUERIES,
  EVENT_TRIGGER_MANAGEMENT_COMMANDS,
  EVENT_TRIGGER_MANAGEMENT_QUERIES,
  RULE_SUGGESTION_MANAGEMENT_COMMANDS,
  RULE_SUGGESTION_MANAGEMENT_QUERIES,
} from '../../../../dist/triggers/types.js';

test('the API and assistant expose the trigger commands in service order with the same arguments', () => {
  const isTrigger = name => name.startsWith('event_trigger.');
  assert.deepEqual(commandSchema.properties.operation.enum.filter(isTrigger), EVENT_TRIGGER_MANAGEMENT_COMMANDS);

  const tool = managementTools.find(tool => tool.function.name === 'management_command');
  assert.deepEqual(tool.function.parameters.properties.operation.enum.filter(isTrigger), EVENT_TRIGGER_MANAGEMENT_COMMANDS);
  for (const name of EVENT_TRIGGER_MANAGEMENT_COMMANDS) {
    assert.equal(commands[name].capability, 'schedules.manage', name);
    const described = describeManagementCommand(name);
    assert.ok(described, name);
    assert.deepEqual(described.schema.properties.arguments, commands[name].arguments, name);
  }
  assert.throws(
    () => validateManagementCommand({ operation: 'event_trigger.pause', target: { project_id: '101' }, arguments: { id: 't1', unknown: true }, expected_revision: 'rev-1' }),
    { code: 'unexpected_management_field' },
  );
});

test('a trigger may target a pull request for review or controlled pull_request writes while rejecting unknown writes', () => {
  const schema = commands['event_trigger.save'].arguments;
  const task = { instruction: 'Review the linked pull request', target_mode: 'pull_request' };
  validate(schema, { event: 'workflow_run', task: { ...task, writes: ['review'] } });
  validate(schema, { event: 'workflow_run', task: { ...task, writes: ['pull_request'] } });
  assert.throws(() => validate(schema, { event: 'workflow_run', task: { ...task, writes: ['unknown_write'] } }),
    { code: 'invalid_management_arguments' });
});

test('trigger controls require an id and reject rule edits', () => {
  for (const action of ['pause', 'resume', 'delete']) {
    const schema = commands['event_trigger.' + action].arguments;
    validate(schema, { id: 'trigger-1' });
    assert.throws(() => validate(schema, { revision: 1 }), { code: 'invalid_management_arguments' });
    assert.throws(() => validate(schema, { id: 'trigger-1', enabled: true }), { code: 'unexpected_management_field' });
  }
  validate(commands['event_trigger.rollback_script'].arguments, { id: 'trigger-1', target_script_revision: 1, reason: 'Revert' });
  assert.throws(
    () => validate(commands['event_trigger.rollback_script'].arguments, { id: 'trigger-1' }),
    { code: 'invalid_management_arguments' },
  );
  validate(commands['event_trigger.apply_script_proposal'].arguments, { id: 'trigger-1', revision_id: 'asr_2' });
});

test('event_trigger.save accepts status/check_run, action_mode, unified permissions, script config, and new management queries', () => {
  const schema = commands['event_trigger.save'].arguments;
  validate(schema, {
    event: 'workflow_run',
    filter_script: 'function filter(e) { return { decision: "match", reason: "ok" }; }',
    max_script_error_escalations_per_day: 5,
    task: { instruction: 'Analyze CI' },
  });
  validate(schema, { event: 'workflow_run', filter_script: null, task: { instruction: 'Clear script' } });
  validate(schema, {
    event: 'status',
    action_mode: 'script',
    filters: { context: 'Gate / Merge', states: ['success'], branch: 'main' },
    permissions: { github_write_tier: 'merge', capabilities: [] },
    script: {
      code: 'async function run(event, ctx) { return { outcome: "skip", summary: "ok" }; }',
      self_heal_mode: 'auto_apply',
      max_auto_heals_per_day: 3,
      fallback_role: 'dev',
    },
  });
  validate(schema, {
    event: 'check_run',
    action_mode: 'dispatch_ai',
    filters: { check_name: 'unit', conclusions: ['failure'], branch: 'feat/*' },
    permissions: { github_write_tier: 'comment', capabilities: ['review'] },
    dispatch_ai: { instruction: 'Check failing unit test.' },
  });
  validate(schema, {
    event: 'check_run',
    action_mode: 'ignore',
    filters: { check_name: 'docs-preview', conclusions: ['neutral'] },
  });
  assert.throws(
    () => validate(schema, { event: 'workflow_run', max_script_error_escalations_per_day: 25, task: { instruction: 'Bad cap' } }),
    { code: 'invalid_management_arguments' },
  );
  for (const q of EVENT_TRIGGER_MANAGEMENT_QUERIES) {
    assert.ok(querySchema.properties.operation.enum.includes(q), `querySchema should include ${q}`);
  }
  assert.ok(EVENT_TRIGGER_MANAGEMENT_QUERIES.includes('describe_event_schemas'));
  assert.ok(EVENT_TRIGGER_MANAGEMENT_QUERIES.includes('describe_automation_script_sdk'));
  assert.ok(EVENT_TRIGGER_MANAGEMENT_QUERIES.includes('preview_event_trigger_script'));
  assert.ok(EVENT_TRIGGER_MANAGEMENT_QUERIES.includes('list_event_trigger_script_revisions'));
});

test('unified M2 automation_rule.* and rule_suggestion.* management queries & commands validate cleanly', () => {
  for (const q of [...AUTOMATION_RULE_MANAGEMENT_QUERIES, ...RULE_SUGGESTION_MANAGEMENT_QUERIES]) {
    assert.ok(querySchema.properties.operation.enum.includes(q), `querySchema should include ${q}`);
  }
  for (const cmd of [...AUTOMATION_RULE_MANAGEMENT_COMMANDS, ...RULE_SUGGESTION_MANAGEMENT_COMMANDS]) {
    assert.ok(commandSchema.properties.operation.enum.includes(cmd), `commandSchema should include ${cmd}`);
    assert.equal(commands[cmd].capability, 'config.write', cmd);
  }
  validate(commands['automation_rule.save'].arguments, {
    name: 'Ignore docs label',
    event: 'issue.labeled',
    priority: 120,
    action_mode: 'ignore',
    filters: { labels_any: ['docs'] },
    reason: 'Routine docs issues ignored',
  });
  validate(commands['automation_rule.reorder'].arguments, {
    priorities: [{ id: 'rule_1', priority: 10 }, { id: 'rule_2', priority: 20 }],
  });
  validate(commands['rule_suggestion.adopt'].arguments, {
    id: 'ars_1234',
    overrides: {
      priority: 140,
      filters: { labels_any: ['docs'] },
      permissions: { github_write_tier: 'none', capabilities: [] },
    },
  });
  validate(commands['rule_suggestion.dismiss'].arguments, { id: 'ars_1234', reason: 'Not needed yet' });
  assert.throws(
    () => validate(commands['rule_suggestion.adopt'].arguments, {}),
    { code: 'invalid_management_arguments' },
  );
  assert.throws(
    () => validate(commands['automation_rule.reorder'].arguments, { priorities: [] }),
    { code: 'invalid_management_arguments' },
  );
});
