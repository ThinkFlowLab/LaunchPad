import test from 'node:test';
import assert from 'node:assert/strict';
import { commands, commandSchema, managementTools, validate } from '../../../../dist/management/catalog.js';
import { BOARD_MANAGEMENT_COMMANDS } from '../../../../dist/public-board/config.js';

test('the management API and assistant expose the same ordered board commands and arguments', () => {
  const boardNames = names => names.filter(name => name.startsWith('board.'));
  assert.deepEqual(boardNames(commandSchema.properties.operation.enum), BOARD_MANAGEMENT_COMMANDS);

  const tool = managementTools.find(tool => tool.function.name === 'management_command');
  const variants = tool.function.parameters.anyOf.map(schema => schema.properties);
  assert.deepEqual(boardNames(variants.map(v => v.operation.enum[0])), BOARD_MANAGEMENT_COMMANDS);
  for (const name of BOARD_MANAGEMENT_COMMANDS) {
    assert.equal(commands[name].capability, 'config.write', name);
    const variant = variants.find(v => v.operation.enum[0] === name);
    assert.deepEqual(variant.arguments, commands[name].arguments, name);
  }
});

test('board extension dry runs accept a draft but reject undeclared runtime permissions', () => {
  const schema = commands['board.extension.run'].arguments;
  const input = { slug: 'metrics', mode: 'dry_run', draft: { runtime: { github_read: true } } };
  validate(schema, input);
  input.draft.runtime.github_write = true;
  assert.throws(() => validate(schema, input), { code: 'unexpected_management_field' });
});

test('board upload rules distinguish workflow events from task data file extensions', () => {
  const workflow = commands['board.oidc_rule.save'].arguments;
  const task = commands['board.task_data_rule.save'].arguments;
  validate(workflow, { events: ['push'] });
  validate(task, { allowed_extensions: ['.json'] });
  assert.throws(() => validate(workflow, { events: ['pull_request'] }), { code: 'invalid_management_arguments' });
  assert.throws(() => validate(task, { allowed_extensions: ['.js'] }), { code: 'invalid_management_arguments' });
  assert.throws(() => validate(task, { events: ['push'] }), { code: 'unexpected_management_field' });
});
