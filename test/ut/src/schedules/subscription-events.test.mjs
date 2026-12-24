import test from 'node:test';
import assert from 'node:assert/strict';
import { subscriptionSchema } from '../../../../dist/schedules/schema.js';
import { eventTypes } from '../../../../dist/schedules/types.js';
import { CHANNEL_EVENT_TYPES, DELIVERY_MODES, PROJECT_SCOPES } from '../../../../dist/channels/event-catalog.js';
import { PERSONAL_SUBSCRIPTION_EVENT_TYPES } from '../../../../dist/events/index.js';

test('subscription schema accepts all 33 unified Feishu events, dual delivery modes, project_scope, personal_filters, and filter_script while keeping alert eventTypes intact', () => {
  assert.deepEqual([...eventTypes], [
    'task.failed', 'ci.failed', 'ci.recovered', 'approval.tightened',
    'review.pruning.suggested', 'review.hotspot.concurrency',
  ]);
  assert.equal(CHANNEL_EVENT_TYPES.length, 33);
  assert.deepEqual([...CHANNEL_EVENT_TYPES], [...PERSONAL_SUBSCRIPTION_EVENT_TYPES]);
  assert.equal(subscriptionSchema.properties.events.maxItems, 33);
  for (const ev of CHANNEL_EVENT_TYPES) {
    assert.ok(subscriptionSchema.properties.events.items.enum.includes(ev), `expected ${ev} in subscriptionSchema`);
  }
  assert.deepEqual(subscriptionSchema.properties.delivery_mode.enum, [...DELIVERY_MODES]);
  assert.deepEqual(subscriptionSchema.properties.project_scope.enum, [...PROJECT_SCOPES]);
  assert.ok(subscriptionSchema.properties.personal_filters);
  assert.ok(subscriptionSchema.properties.filter_script);
  assert.ok(subscriptionSchema.properties.filters);
});
