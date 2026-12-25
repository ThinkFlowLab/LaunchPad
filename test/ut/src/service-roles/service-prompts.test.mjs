import test from 'node:test';
import assert from 'node:assert/strict';
import { groupSystemPrompt } from '../../../../dist/channels/service-prompt.js';
import { callbackReplyTargetInstructions, replyTargetInstructions } from '../../../../dist/channels/reply-target.js';
import { credentialSafetyInstructions, scheduledStageMessageInstructions, stageMessageInstructions } from '../../../../dist/service-roles/stage-messages.js';
import { managementSystemPrompt } from '../../../../dist/management/agent-prompt.js';
import { consoleTurn, groupTurn } from '../../../fixtures/service-prompt-turns.mjs';

const managementPrompt = managementSystemPrompt(consoleTurn);
const groupPrompt = groupSystemPrompt(groupTurn);

test('group feedback guidance is optional and precedes the maintainer instructions', () => {
  const turn = { ...groupTurn, maintainerPrompt: 'Group rules' };
  const without = groupSystemPrompt(turn);
  const withFeedback = groupSystemPrompt({ ...turn, feedbackGuidance: 'Feedback rules' });
  assert.ok(without.endsWith('Group rules'));
  assert.equal(withFeedback, groupPrompt + '\n\nFeedback rules' + without.slice(groupPrompt.length));
});

test('group GitHub write instructions follow the grant even when the repository list is empty', () => {
  const mergeProjects = [{ full_name: 'team/example', policy: 'disallow' }];
  const scoped = groupSystemPrompt({ ...groupTurn, mergeProjects });
  const readOnly = groupSystemPrompt({ ...groupTurn, mergeProjects, granted: { github_write: 'read' } });
  assert.match(groupPrompt, /github_write writes directly/);
  assert.match(scoped, /team\/example: disallow/);
  assert.doesNotMatch(readOnly, /github_write writes directly|team\/example/);
});

test('group task callbacks omit send_message while group timers offer multi-message result guidance and omit reply targeting', () => {
  const callback = groupSystemPrompt({ ...groupTurn, taskResult: true });
  const timer = groupSystemPrompt({ ...groupTurn, scheduled: true, replyTarget: false });
  assert.ok(groupPrompt.includes(stageMessageInstructions));
  assert.ok(groupPrompt.includes(replyTargetInstructions));
  for (const prompt of [callback, timer]) {
    assert.ok(prompt.includes(credentialSafetyInstructions));
    assert.ok(!prompt.includes(stageMessageInstructions));
    assert.ok(!prompt.includes(replyTargetInstructions));
  }
  assert.ok(timer.includes(scheduledStageMessageInstructions));
  assert.ok(!callback.includes(scheduledStageMessageInstructions));
  assert.ok(callback.includes(callbackReplyTargetInstructions));
  assert.ok(!timer.includes(callbackReplyTargetInstructions));
});

test('Feishu attachment access and GitHub media posting are independent in a private chat', () => {
  const privateChat = { ...consoleTurn, media: true, incoming: true, cardTurn: true, replyTarget: true };
  const withoutWrite = managementSystemPrompt({ ...privateChat, githubWrite: false });
  const withWrite = managementSystemPrompt({ ...privateChat, githubWrite: true });
  for (const prompt of [withoutWrite, withWrite]) {
    assert.match(prompt, /This Feishu message may contain real attachments: call list_message_resources/);
  }
  assert.doesNotMatch(withoutWrite, /When using github_write on Markdown routes/);
  assert.match(withWrite, /When using github_write on Markdown routes.*top-level media array.*never body\.media/);
});

test('management instructions follow the tools offered for this turn and keep administrator guidance last', () => {
  const timer = managementSystemPrompt({
    ...consoleTurn, timer: true, githubWrite: false, schedules: true, cardTurn: true,
    skills: [{ slug: 'feishu-cards' }], administratorPrompt: 'Report only new failures.',
  });
  assert.doesNotMatch(timer, /When using github_write on Markdown routes/);
  assert.match(timer, /conversation_schedules manages the timers of this private chat/);
  assert.match(timer, /no progress-message channel in a timer turn/);
  assert.match(timer, /Read feishu-cards\/SKILL\.md via read_skill/);
  assert.ok(timer.endsWith('Additional instructions from the platform administrator (they never widen your tools or permissions):\nReport only new failures.'));
  assert.doesNotMatch(managementPrompt, /no progress-message channel in a timer turn|Read feishu-cards\/SKILL\.md|Additional instructions from the platform administrator/);
});
