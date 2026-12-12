import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  objectReviewPublishHistory,
  recordReviewPublishState,
  scheduleNewReviewTask,
  scheduleReviewContinuation,
  slideQueuedPushDebounce,
} from '../../../../dist/review/pacing.js';
import { updateTrigger } from '../../../../dist/review/queue.js';

async function makeStore(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('a1','acc','bot_account','{}','2026-12-01T00:00:00Z')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','org/repo','10','a1')");
  return store;
}

test('scheduleNewReviewTask debounces pull_request.synchronize and respects cooldown & hourly burst caps', async t => {
  const store = await makeStore(t);
  let now = Date.parse('2026-12-05T10:00:00.000Z');
  const cfg = {
    pushDebounceMs: 60_000,
    maxPushDebounceMs: 180_000,
    reviewCooldownMs: 300_000,
    maxRoundsPerHour: 4,
    burstCooldownMs: 900_000,
    now: () => now,
  };

  // Fresh PR push gets 60s debounce.
  const firstPush = await scheduleNewReviewTask(store, '101', 42, 'pull_request.synchronize', cfg);
  assert.equal(firstPush.reason, 'push_debounce');
  assert.equal(firstPush.delayMs, 60_000);
  assert.equal(firstPush.nextRunAt, now + 60_000);
  assert.equal(firstPush.debounceStartedAt, now);

  // Explicit @bot mention always runs immediately.
  const mention = await scheduleNewReviewTask(store, '101', 42, 'pull_request.mention', cfg);
  assert.equal(mention.nextRunAt, 0);
  assert.equal(mention.reason, null);

  // After 1 publish 2 minutes ago, a new review waits the remaining 3 minutes of reviewCooldownMs (5m).
  await recordReviewPublishState(store, '101', 42, 'sha-1', now - 120_000);
  const cooled = await scheduleNewReviewTask(store, '101', 42, 'pull_request.synchronize', cfg);
  assert.equal(cooled.reason, 'review_cooldown');
  assert.equal(cooled.delayMs, 180_000);

  // After 4 publishes in the last hour (latest 2 minutes ago), hourly burst stretches cooldown to 15 minutes (13m left).
  await recordReviewPublishState(store, '101', 42, 'sha-2', now - 90_000);
  await recordReviewPublishState(store, '101', 42, 'sha-3', now - 60_000);
  await recordReviewPublishState(store, '101', 42, 'sha-4', now - 30_000);
  const burst = await scheduleNewReviewTask(store, '101', 42, 'pull_request.synchronize', cfg);
  assert.equal(burst.reason, 'hourly_burst_cooldown');
  assert.equal(burst.recentHourPublishes, 4);
  assert.equal(burst.delayMs, 900_000 - 30_000);
});

test('slideQueuedPushDebounce slides consecutive pushes and caps at maxPushDebounceMs', () => {
  let now = 1_000_000;
  const cfg = {
    pushDebounceMs: 60_000,
    maxPushDebounceMs: 180_000,
    reviewCooldownMs: 300_000,
    maxRoundsPerHour: 4,
    burstCooldownMs: 900_000,
    now: () => now,
  };

  const origin = now;
  now += 40_000;
  const s1 = slideQueuedPushDebounce(origin + 60_000, origin, cfg);
  assert.deepEqual(s1, { nextRunAt: origin + 100_000, debounceStartedAt: origin });

  now = origin + 150_000;
  const s2 = slideQueuedPushDebounce(origin + 100_000, origin, cfg);
  // Capped at origin + 180_000 instead of origin + 210_000 so continuous pushing cannot starve forever.
  assert.deepEqual(s2, { nextRunAt: origin + 180_000, debounceStartedAt: origin });
});

test('scheduleReviewContinuation enforces post-review cooldown, hourly burst protection, and @bot mention bypass', async t => {
  const store = await makeStore(t);
  const now = Date.parse('2026-12-05T11:00:00.000Z');
  const cfg = {
    pushDebounceMs: 60_000,
    maxPushDebounceMs: 180_000,
    reviewCooldownMs: 300_000,
    maxRoundsPerHour: 3,
    burstCooldownMs: 900_000,
    now: () => now,
  };
  const task = { repository_id: '101', object_number: 9, updated_at: new Date(now - 60_000).toISOString() };

  // Ordinary comment 1 minute after previous publish waits 4 minutes (300s - 60s).
  await recordReviewPublishState(store, '101', 9, 'hash-a', now - 60_000);
  const s1 = await scheduleReviewContinuation(store, task, [{ data: { reason: 'comment' } }], cfg);
  assert.equal(s1.reason, 'review_cooldown');
  assert.equal(s1.delayMs, 240_000);

  // Mention bypasses cooldown completely.
  const sMention = await scheduleReviewContinuation(store, task, [{ data: { reason: 'comment' } }, { data: { reason: 'mention' } }], cfg);
  assert.equal(sMention.nextRunAt, 0);
  assert.equal(sMention.reason, null);

  // 3 publishes within the hour -> hourly burst stretches cooldown to 15m (14m remaining).
  await recordReviewPublishState(store, '101', 9, 'hash-b', now - 40_000);
  await recordReviewPublishState(store, '101', 9, 'hash-c', now - 20_000);
  const hist = await objectReviewPublishHistory(store, '101', 9, now);
  assert.equal(hist.recentCount, 3);
  assert.equal(hist.contentSha, 'hash-c');
  const sBurst = await scheduleReviewContinuation(store, task, [{ data: { reason: 'pushed' } }], cfg);
  assert.equal(sBurst.reason, 'hourly_burst_cooldown');
  assert.equal(sBurst.delayMs, 900_000 - 20_000);
});

test('updateTrigger ignores whitespace/formatting-only comment and PR body edits while keeping substantive edits', () => {
  const sender = { type: 'User', login: 'alice', id: 5 };
  const issue = { number: 7, state: 'open', title: 'Parser', body: 'Fix CRLF   parsing.\n', user: { id: 5 } };
  const wsOnlyComment = updateTrigger('issue_comment', {
    action: 'edited',
    sender,
    issue,
    comment: { id: 10, body: 'Looks  good\r\nnow. ', author_association: 'MEMBER' },
    changes: { body: { from: 'Looks good\nnow.' } },
  });
  assert.equal(wsOnlyComment, null, 'whitespace-only comment edit must be ignored');

  const realCommentEdit = updateTrigger('issue_comment', {
    action: 'edited',
    sender,
    issue,
    comment: { id: 10, body: 'Looks good, please also handle EOF.', author_association: 'MEMBER' },
    changes: { body: { from: 'Looks good.' } },
  });
  assert.equal(realCommentEdit?.trigger?.reason, 'comment_edited');
  assert.equal(realCommentEdit?.trigger?.edited, true);
});
