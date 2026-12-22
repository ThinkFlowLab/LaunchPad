import test from 'node:test';
import assert from 'node:assert/strict';
import { classificationLabels, planRemovableIssueLabels, pullRequestLabels } from '../../../../dist/review/labels.js';
import { tools } from '../../../../dist/agent/model.js';

// #845: pull request labels follow the classification label rules; no repository is special.
const available = [{ name: 'release:fix' }, { name: 'release:feature' }, { name: 'type/bug' }, { name: 'agent/ok' }, { name: 'priority/critical' }, { name: 'blocker' }, { name: 'bot-develop' }];

test('pull request labels must exist in the repository and be neither reserved nor the bot\'s own', () => {
  assert.deepEqual(pullRequestLabels(['Release:Fix', 'type/bug', 'release:fix'], available, ['bot-develop']), { labels: ['release:fix', 'type/bug'], refused: [] });
  assert.deepEqual(pullRequestLabels(['release:made-up', 'agent/ok', 'priority/critical', 'blocker', 'bot-develop'], available, ['bot-develop']).refused,
    [{ name: 'release:made-up', reason: 'not_in_repository' }, { name: 'agent/ok', reason: 'reserved' }, { name: 'priority/critical', reason: 'reserved' },
      { name: 'blocker', reason: 'reserved' }, { name: 'bot-develop', reason: 'reserved' }]);
  const statusLabel = [{ name: 'Bot-Developed' }];
  assert.deepEqual(pullRequestLabels(['bot-developed'], statusLabel, []).refused, [{ name: 'Bot-Developed', reason: 'reserved' }]);
  assert.deepEqual(classificationLabels(['bot-developed'], statusLabel, [], []), []);
  const many = Array.from({ length: 10 }, (_, i) => ({ name: 'area/' + i }));
  assert.deepEqual(pullRequestLabels(many.map(l => l.name), many, []).refused.map(r => r.reason), ['too_many', 'too_many']);
});

test('planRemovableIssueLabels blocks platform-managed, reserved, and co-added labels while keeping removable ones', () => {
  const current = [{ name: 'priority:P2' }, { name: 'priority:P1' }, { name: 'bot-reviewed' }, { name: 'gate/hold' }];
  const plan = planRemovableIssueLabels(
    ['PRIORITY:P2', 'priority:p2', 'priority:p1', 'bot-reviewed', 'bot-develop', 'bot-developing', 'bot-needs-human', 'bot-developed', 'gate/hold', 'priority/critical', 'missing-old'],
    current,
    ['priority:P1'],
    ['bot-reviewed', 'bot-develop', 'bot-developing', 'bot-needs-human'],
  );
  assert.deepEqual(plan.removable, ['priority:P2', 'missing-old']);
  assert.deepEqual(plan.skipped, [
    { name: 'priority:P1', reason: 'in_added_labels' },
    { name: 'bot-reviewed', reason: 'protected' },
    { name: 'bot-develop', reason: 'protected' },
    { name: 'bot-developing', reason: 'protected' },
    { name: 'bot-needs-human', reason: 'protected' },
    { name: 'bot-developed', reason: 'protected' },
    { name: 'gate/hold', reason: 'protected' },
    { name: 'priority/critical', reason: 'protected' },
  ]);
});

test('create_pull_request offers labels without naming any repository', () => {
  const create = tools({ workspaceWrite: true, completion: 'publication' }).find(tool => tool.function.name === 'create_pull_request');
  const { labels, ...rest } = create.function.parameters.properties;
  assert.equal(labels.type, 'array'); assert.ok(!create.function.parameters.required.includes('labels'));
  assert.ok(!('release_label' in rest));
  assert.doesNotMatch(JSON.stringify(create), /sciencediscovery/i);
});
