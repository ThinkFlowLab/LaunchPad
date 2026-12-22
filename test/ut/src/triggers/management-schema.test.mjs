import assert from 'node:assert/strict';
import test from 'node:test';
import { commands, commandSchema, managementTools, querySchema, validate } from '../../../../dist/management/catalog.js';
import { EVENT_TRIGGER_MANAGEMENT_COMMANDS, EVENT_TRIGGER_MANAGEMENT_QUERIES } from '../../../../dist/triggers/types.js';

test('the API and assistant expose the trigger commands in service order with the same arguments', () => {
  const isTrigger = name => name.startsWith('event_trigger.');
  assert.deepEqual(commandSchema.properties.operation.enum.filter(isTrigger), EVENT_TRIGGER_MANAGEMENT_COMMANDS);

  const tool = managementTools.find(tool => tool.function.name === 'management_command');
  const variants = tool.function.parameters.anyOf.map(schema => schema.properties)
    .filter(variant => isTrigger(variant.operation.enum[0]));
  assert.deepEqual(variants.map(variant => variant.operation.enum[0]), EVENT_TRIGGER_MANAGEMENT_COMMANDS);
  for (const variant of variants) {
    const name = variant.operation.enum[0];
    assert.equal(commands[name].capability, 'schedules.manage', name);
    assert.deepEqual(variant.arguments, commands[name].arguments, name);
  }
});

test('a trigger may target a pull request for review without granting pull_request writes', () => {
  const schema = commands['event_trigger.save'].arguments;
  const task = { instruction: 'Review the linked pull request', target_mode: 'pull_request' };
  validate(schema, { event: 'workflow_run', task: { ...task, writes: ['review'] } });
  assert.throws(() => validate(schema, { event: 'workflow_run', task: { ...task, writes: ['pull_request'] } }),
    { code: 'invalid_management_arguments' });
});

test('trigger controls require an id and reject rule edits', () => {
  for (const action of ['pause', 'resume', 'delete']) {
    const schema = commands['event_trigger.' + action].arguments;
    validate(schema, { id: 'trigger-1' });
    assert.throws(() => validate(schema, { revision: 1 }), { code: 'invalid_management_arguments' });
    assert.throws(() => validate(schema, { id: 'trigger-1', enabled: true }), { code: 'unexpected_management_field' });
  }
});

test('event_trigger.save accepts filter_script and script escalation cap and management queries expose schema & dry-run', () => {
  const schema = commands['event_trigger.save'].arguments;
  validate(schema, {
    event: 'workflow_run',
    filter_script: 'function filter(e) { return { decision: "match", reason: "ok" }; }',
    max_script_error_escalations_per_day: 5,
    task: { instruction: 'Analyze CI' },
  });
  validate(schema, { event: 'workflow_run', filter_script: null, task: { instruction: 'Clear script' } });
  assert.throws(
    () => validate(schema, { event: 'workflow_run', max_script_error_escalations_per_day: 25, task: { instruction: 'Bad cap' } }),
    { code: 'invalid_management_arguments' },
  );
  for (const q of EVENT_TRIGGER_MANAGEMENT_QUERIES) {
    assert.ok(querySchema.properties.operation.enum.includes(q), `querySchema should include ${q}`);
  }
  assert.ok(EVENT_TRIGGER_MANAGEMENT_QUERIES.includes('describe_event_schemas'));
  assert.ok(EVENT_TRIGGER_MANAGEMENT_QUERIES.includes('preview_event_trigger_script'));
});
