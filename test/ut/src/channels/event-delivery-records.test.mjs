import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBatchEvents, renderAssistantDelivery, renderOutboxDelivery } from '../../../../dist/channels/event-delivery-records.js';

const directory = { project: id => id === 'p' ? { full_name: 'org/current' } : undefined };
const row = { id: 'd', project_id: 'p', created_at: '10', updated_at: '30' };

test('direct history takes the last event, prefers its evidence and respects all deferrals', () => {
  const payload = JSON.stringify({ events: [
    { type: 'first', evidence: { title: 'old' } },
    { type: 'last', evidence: { repository: 'org/original', display_title: 'latest', console_url: 'link' },
      match_reasons: ['mentions_me', false], script_tags: '["ci",1]' },
  ] });
  const delivery = renderOutboxDelivery(directory, {
    ...row, payload, next_attempt: '20', profile_deferred_until: '60', policy_deferred_until: '50',
    remote_message_id: 'm', sent_at: '70',
  });
  assert.equal(delivery.repository, 'org/original');
  assert.equal(delivery.event_type, 'last');
  assert.equal(delivery.title, 'latest');
  assert.equal(delivery.html_url, 'link');
  assert.deepEqual(delivery.match_reasons, ['mentions_me']);
  assert.deepEqual(delivery.script_tags, ['ci']);
  assert.equal(delivery.deliver_after, 60);
  assert.equal(delivery.updated_at, 70);
  assert.equal(delivery.message_id, 'm');
  assert.equal(delivery.outbox_id, 'd');
});

test('outbox history distinguishes an error from a retryable delivery even with invalid payloads', () => {
  for (const state of ['pending', 'dead', 'unknown', 'failed', 'blocked']) {
    const delivery = renderOutboxDelivery(directory, { ...row, state, payload: '{', last_error: 'reason' });
    assert.equal(delivery.repository, 'org/current');
    assert.equal(delivery.event_type, 'notification');
    assert.equal(delivery.reason, 'reason');
    assert.equal(delivery.error, state === 'pending' ? null : 'reason');
    assert.equal(delivery.can_retry, state === 'dead' || state === 'unknown');
    assert.equal(delivery.updated_at, 10);
  }
});

test('assistant history projects event metadata and diagnostics without exposing the raw payload', () => {
  const delivery = renderAssistantDelivery(directory, {
    ...row, event_payload: '{"workflow_run_name":"build","extra":"detail"}', batch_id: 'batch',
    script_error_line: '0', script_error_fingerprint: 'fp', script_tags: ['test', 3], match_reasons: 'invalid',
  });
  assert.equal(delivery.batch_id, 'batch');
  assert.equal(delivery.title, 'build');
  assert.equal(delivery.updated_at, 30);
  assert.equal(delivery.script_error_line, 0);
  assert.equal(delivery.script_error_fingerprint, 'fp');
  assert.deepEqual(delivery.script_tags, ['test']);
  assert.deepEqual(delivery.match_reasons, []);
  assert.ok(!('payload' in delivery || 'event_payload' in delivery || 'extra' in delivery));
});

test('assistant callbacks keep batch order, full evidence and only nonempty match reasons', () => {
  const events = parseBatchEvents(directory, [
    { ...row, dedup_key: 'a', event_payload: '{"detail":1}', match_reasons: '["mentions_me",null]' },
    { ...row, dedup_key: 'b', project_id: 'missing', event_payload: '{', match_reasons: '[]' },
  ]);
  assert.deepEqual(events.map(event => event.dedup_key), ['a', 'b']);
  assert.equal(events[0].repository, 'org/current');
  assert.deepEqual(events[0].payload, { detail: 1 });
  assert.deepEqual(events[0].match_reasons, ['mentions_me']);
  assert.equal(events[1].repository, 'missing');
  assert.deepEqual(events[1].payload, {});
  assert.ok(!('match_reasons' in events[1]));
});
