import test from 'node:test';
import assert from 'node:assert/strict';
import { subscriptionSchema } from '../../../../dist/schedules/schema.js';
import { eventTypes } from '../../../../dist/schedules/types.js';
import { CHANNEL_EVENT_TYPES, DELIVERY_MODES } from '../../../../dist/channels/event-catalog.js';

test('subscription schema accepts all 22 unified Feishu events, dual delivery modes, and filter_script while keeping alert eventTypes intact', () => {
  assert.deepEqual([...eventTypes], [
    'task.failed', 'ci.failed', 'ci.recovered', 'approval.tightened',
    'review.pruning.suggested', 'review.hotspot.concurrency',
  ]);
  assert.equal(CHANNEL_EVENT_TYPES.length, 22);
  assert.equal(subscriptionSchema.properties.events.maxItems, 22);
  for (const ev of CHANNEL_EVENT_TYPES) {
    assert.ok(subscriptionSchema.properties.events.items.enum.includes(ev), `expected ${ev} in subscriptionSchema`);
  }
  assert.deepEqual(subscriptionSchema.properties.delivery_mode.enum, [...DELIVERY_MODES]);
  assert.ok(subscriptionSchema.properties.filter_script);
  assert.ok(subscriptionSchema.properties.filters);
});
