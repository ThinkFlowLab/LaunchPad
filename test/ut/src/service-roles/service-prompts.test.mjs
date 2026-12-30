import test from 'node:test';
import assert from 'node:assert/strict';
import { groupSystemPrompt } from '../../../../dist/channels/service-prompt.js';
import { callbackReplyTargetInstructions, replyTargetInstructions, replyTargetTool } from '../../../../dist/channels/reply-target.js';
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

test('group prompt guides parallel first-turn read-only batching, parallel set_reply_target, and isolated automated session semantics (#537)', () => {
  // Interactive turn: persistent Pi session + parallel read-only batching + parallel first-turn set_reply_target without auto-attach.
  assert.match(groupPrompt, /batch those independent read-only tool calls in parallel in your first turn/i);
  assert.doesNotMatch(groupPrompt, /list_open_pull_requests/);
  assert.match(groupPrompt, /Your Pi session persists across turns in this group/);
  assert.match(replyTargetInstructions, /never automatically attaches your replies/i);
  assert.match(replyTargetInstructions, /call set_reply_target in parallel with your first batch of read-only tool calls/i);
  assert.match(replyTargetTool.function.description, /The platform NEVER auto-attaches a reply target or thread/);
  assert.match(replyTargetTool.function.description, /call this tool in parallel with your first batch of read-only tool calls/i);
  assert.match(callbackReplyTargetInstructions, /call it in parallel with any first-turn read-only calls/i);

  // With pull_requests read permission, groupSystemPrompt includes the list_open_pull_requests hint.
  const withPrRead = groupSystemPrompt({ ...groupTurn, granted: { ...groupTurn.granted, github_pull_requests: 'read' } });
  assert.match(withPrRead, /batch those independent read-only tool calls in parallel in your first turn/i);
  assert.match(withPrRead, /prefer a single list_open_pull_requests call/i);

  // Group timers and read-only event subscriptions declare isolated fresh cold_start sessions backed by the shared ledger,
  // and never tell the model that human chat messages arrive mid-turn.
  const timer = groupSystemPrompt({ ...groupTurn, scheduled: true, replyTarget: false });
  const eventSub = groupSystemPrompt({ ...groupTurn, eventSubscription: true, replyTarget: false });
  for (const prompt of [timer, eventSub]) {
    assert.match(prompt, /isolated fresh session seeded with session_mode="cold_start"/);
    assert.doesNotMatch(prompt, /Your Pi session persists across turns in this group/);
    assert.doesNotMatch(prompt, /Messages that arrive in this group while you work/);
  }
  assert.match(timer, /scheduled_timers/);
  assert.doesNotMatch(timer, /or group member requests join this turn/);
  assert.doesNotMatch(eventSub, /incoming_during_turn/);
  const taskCb = groupSystemPrompt({ ...groupTurn, taskResult: true });
  assert.match(taskCb, /Your Pi session persists across turns in this group/);
  assert.match(taskCb, /Messages that arrive in this group while you work/);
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
