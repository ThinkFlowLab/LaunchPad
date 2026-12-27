import test from 'node:test';
import assert from 'node:assert/strict';
import * as tools from '../../../../dist/github/write-tools.js';
import { autoMergePolicies, mergeBoundary } from '../../../../dist/github/merge-policy.js';

test('github_write variants share methods and only the scoped tool asks for a repository', () => {
  const { githubWriteTool, grantedGithubWriteTool, scopedGithubWriteTool, writeMethods } = tools;
  for (const tool of [githubWriteTool, grantedGithubWriteTool, scopedGithubWriteTool]) {
    const { properties, required } = tool.function.parameters;
    assert.deepEqual(properties.method.enum, writeMethods);
    assert.equal(Object.hasOwn(properties, 'repository'), tool === scopedGithubWriteTool);
    assert.equal(required.includes('repository'), tool === scopedGithubWriteTool);
  }
});

test('the write entry point preserves the same definitions across project policies', async () => {
  const write = await import('../../../../dist/github/write.js');
  for (const name of ['writeMethods', 'githubWriteTool', 'grantedGithubWriteTool', 'scopedGithubWriteTool', 'githubWriteInstructions', 'withMergePolicy']) {
    assert.equal(write[name], tools[name], name);
  }
  const tool = tools.grantedGithubWriteTool;
  const original = tool.function.description;
  for (const policy of autoMergePolicies) {
    const [configured] = tools.withMergePolicy([tool], policy);
    assert.equal(configured.function.description, original + ' ' + mergeBoundary(policy));
    assert.equal(tool.function.description, original);
  }
});
