import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createStageMessageQueue,
  stageMessage,
  stageMessageAtomic,
  stageMessageLimit,
} from '../../../../dist/service-roles/stage-messages.js';

test('createStageMessageQueue executes concurrent tasks in FIFO order and recovers after rejections', async () => {
  const queue = createStageMessageQueue();
  const order = [];
  let active = 0, maxActive = 0;

  const task = (label, delayMs, shouldFail = false) => queue(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push('start:' + label);
    await new Promise(resolve => setTimeout(resolve, delayMs));
    order.push('end:' + label);
    active--;
    if (shouldFail) throw new Error('boom:' + label);
    return 'ok:' + label;
  });

  // Deliberately give earlier calls longer delays so without serialization later calls would finish first.
  const settled = await Promise.allSettled([
    task('first', 25, false),
    task('second', 15, true),
    task('third', 5, false),
    task('fourth', 1, false),
  ]);

  assert.equal(maxActive, 1, 'queue must never overlap concurrent callers');
  assert.deepEqual(order, [
    'start:first', 'end:first',
    'start:second', 'end:second',
    'start:third', 'end:third',
    'start:fourth', 'end:fourth',
  ]);
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[0].value, 'ok:first');
  assert.equal(settled[1].status, 'rejected');
  assert.match(String(settled[1].reason?.message), /boom:second/);
  assert.equal(settled[2].status, 'fulfilled');
  assert.equal(settled[2].value, 'ok:third');
  assert.equal(settled[3].status, 'fulfilled');
  assert.equal(settled[3].value, 'ok:fourth');
});

test('stageMessageAtomic and createStageMessageQueue enforce contiguous sequences and exact limits under Promise.all', async () => {
  const queue = createStageMessageQueue();
  const persisted = [];
  const limit = 3;

  const send = (text, delayMs) => queue(() => stageMessageAtomic(
    { text },
    async redactedText => {
      const count = persisted.length;
      if (count >= limit) return { limitReached: true, sent: count };
      const sequence = (persisted.at(-1)?.sequence ?? 0) + 1;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      persisted.push({ sequence, text: redactedText });
      return { sequence, remaining: limit - (count + 1) };
    },
    value => value.replace('SECRET', '[REDACTED]'),
  ));

  const results = await Promise.all([
    send('msg-1 SECRET', 20),
    send('msg-2', 12),
    send('msg-3', 6),
    send('msg-4', 2),
    send('msg-5', 1),
  ]);

  assert.deepEqual(persisted, [
    { sequence: 1, text: 'msg-1 [REDACTED]' },
    { sequence: 2, text: 'msg-2' },
    { sequence: 3, text: 'msg-3' },
  ]);
  assert.deepEqual(results.slice(0, 3).map(r => [r.sent, r.sequence, r.remaining]), [
    [true, 1, 2],
    [true, 2, 1],
    [true, 3, 0],
  ]);
  for (const refused of results.slice(3)) {
    assert.deepEqual([refused.error, refused.sent, refused.sent_count, refused.remaining], ['stage_message_limit', false, 3, 0]);
  }
});

test('stageMessage supports both numeric counts and lazy count/limit callbacks', async () => {
  const posted = [];
  let dynamicLimit = 2;
  const send = text => stageMessage(
    { text },
    async () => posted.length,
    async (value, sequence) => { posted.push({ sequence, value }); },
    value => value,
    () => dynamicLimit,
  );
  assert.equal((await send('one')).sequence, 1);
  assert.equal((await send('two')).sequence, 2);
  assert.equal((await send('three')).error, 'stage_message_limit');
  dynamicLimit = 3;
  const third = await send('three-after-merge');
  assert.deepEqual([third.sent, third.sequence, third.remaining], [true, 3, 0]);
  assert.equal(stageMessageLimit, 10);
});
