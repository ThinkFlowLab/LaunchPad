import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyManagementResumeOrigin, messageSourceKind } from '../../../../dist/management/agent.js';

test('classifyManagementResumeOrigin resumes server-recorded web/project origins regardless of source_message prefix', () => {
  for (const origin of ['web_private', 'project_private']) {
    for (const source of ['web-uuid-1', 'feishu:spoofed', 'schedule:spoofed', 'event_sub:spoofed', '']) {
      assert.equal(
        classifyManagementResumeOrigin(origin, source),
        'resume_web',
        `expected ${origin} (${source}) to resume as web`,
      );
    }
  }
});

test('classifyManagementResumeOrigin compatibly resumes legacy_unknown web console rows and defers known channel prefixes', () => {
  for (const origin of ['legacy_unknown', null, undefined]) {
    assert.equal(classifyManagementResumeOrigin(origin, 'legacy-web-1'), 'resume_web');
    assert.equal(classifyManagementResumeOrigin(origin, ''), 'resume_web');
    assert.equal(classifyManagementResumeOrigin(origin, 'feishu:inbox-1'), 'defer_channel');
    assert.equal(classifyManagementResumeOrigin(origin, 'schedule:run-1'), 'defer_channel');
    assert.equal(classifyManagementResumeOrigin(origin, 'event_sub:delivery-1'), 'defer_channel');
  }
});

test('classifyManagementResumeOrigin defers known async channel origin_kind values to their channel recovery paths', () => {
  assert.equal(classifyManagementResumeOrigin('feishu_private', 'feishu:inbox-1'), 'defer_channel');
  assert.equal(classifyManagementResumeOrigin('feishu_private', 'non-prefixed'), 'defer_channel');
  assert.equal(classifyManagementResumeOrigin('timer', 'schedule:run-1'), 'defer_channel');
  assert.equal(classifyManagementResumeOrigin('timer', 'non-prefixed'), 'defer_channel');
  assert.equal(classifyManagementResumeOrigin('event_subscription', 'event_sub:del-1'), 'defer_channel');
  assert.equal(classifyManagementResumeOrigin('event_subscription', 'non-prefixed'), 'defer_channel');
});

test('classifyManagementResumeOrigin marks non-web, non-channel orphan origin_kind values as unclaimed', () => {
  for (const origin of ['title', 'own_task', 'diagnostic', 'group', 'project_role', 'subagent', 'future_unknown_origin', '']) {
    for (const source of ['orphan-1', 'feishu:fake', 'schedule:fake', 'event_sub:fake']) {
      assert.equal(
        classifyManagementResumeOrigin(origin, source),
        'unclaimed',
        `expected orphan origin_kind=${JSON.stringify(origin)} source=${source} to be unclaimed`,
      );
    }
  }
});

test('messageSourceKind classifies known transport prefixes and defaults to web_console', () => {
  assert.equal(messageSourceKind('feishu:abc'), 'feishu_private_chat');
  assert.equal(messageSourceKind('schedule:abc'), 'timer');
  assert.equal(messageSourceKind('event_sub:abc'), 'event_subscription');
  assert.equal(messageSourceKind('550e8400-e29b-41d4-a716-446655440000'), 'web_console');
  assert.equal(messageSourceKind(null), 'web_console');
});
