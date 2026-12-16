import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
// Load the pool before any runtime module can initialize its prompt dependencies.
import { rolePool, systemInstructions } from '../../../../dist/roles/pool.js';
import { priorityInstructions, scopeInstructions } from '../../../../dist/tasks/guidance.js';
import { projectToolsPriorityGuidance } from '../../../../dist/projects/tools-guidance.js';

test('the standalone role pool builds versioned prompts with the intended guidance', () => {
  assert.ok(systemInstructions.includes(projectToolsPriorityGuidance));
  assert.ok(rolePool.some(role => role.id === 'manager'));
  assert.ok(rolePool.some(role => role.id === 'qa'));
  for (const { id, prompt, version } of rolePool) {
    assert.equal(prompt.includes(priorityInstructions), id === 'manager', id);
    assert.equal(prompt.split(scopeInstructions).length - 1, 1, id);
    assert.equal(version, createHash('sha256').update(prompt).digest('hex'), id);
  }
});
