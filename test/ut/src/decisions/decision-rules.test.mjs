// The pure rules of the decision queue (#55, slice 2): what makes a decision a new one, when it is due, and the cursor
// and list parameters of its read model. Every one is a function of its arguments, so these tests need no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionFingerprint } from '../../../../dist/decisions/sources.js';
import { decisionDueAt, decisionSlaHours, isOverdue } from '../../../../dist/decisions/projection.js';
import { decodeDecisionCursor, encodeDecisionCursor, parseDecisionQuery } from '../../../../dist/decisions/queries.js';

const card = (overrides = {}) => ({
  kind: 'decision',
  question: 'Which retry backoff should the pacer use?',
  context: 'A fixed delay overloads the upstream during spikes.',
  options: [
    { id: 'B', title: 'Fixed 30s', summary: 'Simple', pros: 'Cheap', cons: 'Bursts together' },
    { id: 'A', title: 'Exponential with jitter', recommended: true },
  ],
  missing_items: ['a trace', 'a trace '],
  resume_hint: 'The pacer is updated once a person answers.',
  source_url: 'https://github.com/fixture/project-101/issues/7',
  ...overrides,
});
const print = (decision, task_id = 'task-1', decision_revision = '3') => decisionFingerprint({ decision, task_id, decision_revision });
const invalid = (run, field) => assert.throws(run, error => error.status === 400 && error.code === 'decision_invalid' && error.field === field);

test('refreshing a card is not a new decision; a new question, option, missing item, task or record revision is (#55 §3.2)', () => {
  const base = print(card());
  assert.match(base, /^[a-f0-9]{64}$/);
  // Metadata: wording, spacing, the order and the prose of the options, the kind, the context, the hint and the link.
  assert.equal(print(card({ question: '  Which   retry backoff\nshould the pacer use? ' })), base);
  assert.equal(print(card({ options: [card().options[1], { ...card().options[0], summary: 'Simpler', pros: 'Cheaper', cons: 'Worse' }] })), base);
  assert.equal(print(card({ context: 'Something else entirely.', resume_hint: 'Another hint.', source_url: null, kind: 'escalation' })), base);
  assert.equal(print(card({ missing_items: ['a trace'] })), base);
  // A new question about the same source.
  assert.notEqual(print(card({ question: 'Which retry backoff should the webhook sender use?' })), base);
  assert.notEqual(print(card({ options: [{ id: 'B', title: 'Fixed 30s' }, { id: 'A', title: 'Exponential with jitter' }] })), base, 'a recommendation is part of the choice');
  assert.notEqual(print(card({ options: [{ id: 'B', title: 'Fixed 60s' }, card().options[1]] })), base);
  assert.notEqual(print(card({ options: [card().options[1]] })), base);
  assert.notEqual(print(card({ options: [card().options[0], card().options[1], { id: 'C', title: 'No retry' }] })), base);
  assert.notEqual(print(card({ missing_items: ['a trace', 'the Node version'] })), base);
  assert.notEqual(print(card({ missing_items: [] })), base);
  // The task that carries it and that task's record revision.
  assert.notEqual(print(card(), 'task-2', '3'), base);
  assert.notEqual(print(card(), 'task-1', '4'), base);
  assert.notEqual(print(card(), null, null), base);
  assert.equal(print(card(), null, null), decisionFingerprint({ decision: card(), task_id: null, decision_revision: null }));
  assert.equal(print(card({ options: undefined, missing_items: undefined })), decisionFingerprint({ decision: card({ options: [], missing_items: [] }), task_id: 'task-1', decision_revision: '3' }));
});

test('a decision is due after its priority\'s continuous hours, and being late never approves anything (#55 §3.4)', () => {
  const seen = new Date('2026-12-18T10:00:00.000Z');
  assert.deepEqual(decisionSlaHours, { P0: 24, P1: 72, P2: 120, P3: 168 });
  assert.equal(decisionDueAt(seen, 'P0').toISOString(), '2026-12-19T10:00:00.000Z');
  assert.equal(decisionDueAt(seen, 'P1').toISOString(), '2026-12-21T10:00:00.000Z');
  assert.equal(decisionDueAt(seen, 'P2').toISOString(), '2026-12-23T10:00:00.000Z');
  assert.equal(decisionDueAt(seen, 'P3').toISOString(), '2026-12-25T10:00:00.000Z');
  // An unknown priority waits as long as P2, and the hours do not stop at a weekend or a month end.
  assert.equal(decisionDueAt(seen, '').toISOString(), decisionDueAt(seen, 'P2').toISOString());
  assert.equal(decisionDueAt(seen, 'p0').toISOString(), decisionDueAt(seen, 'P2').toISOString());
  assert.equal(decisionDueAt(new Date('2026-12-31T23:00:00.000Z'), 'P0').toISOString(), '2027-01-01T23:00:00.000Z');
  // Overdue is derived on every read: at the deadline and after it, never before it.
  const due = decisionDueAt(seen, 'P0');
  assert.equal(isOverdue(due, new Date('2026-12-19T09:59:59.999Z')), false);
  assert.equal(isOverdue(due, new Date('2026-12-19T10:00:00.000Z')), true);
  assert.equal(isOverdue(due, new Date('2026-12-20T10:00:00.000Z')), true);
});

test('a cursor is versioned, strictly validated and of the kind its list uses (#55 §4)', () => {
  const item = { kind: 'item', first_seen_at: new Date('2026-12-18T10:00:00.000Z'), id: 'Ab_3-9' };
  const encoded = encodeDecisionCursor(item);
  assert.match(encoded, /^v1\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeDecisionCursor(encoded, 'item'), item);
  assert.deepEqual(decodeDecisionCursor(encodeDecisionCursor({ kind: 'event', seq: '9007199254740993' }), 'event'), { kind: 'event', seq: '9007199254740993' });
  // The two kinds are not interchangeable: an item cursor is not a place in the history.
  invalid(() => decodeDecisionCursor(encoded, 'event'), 'before');
  invalid(() => decodeDecisionCursor(encodeDecisionCursor({ kind: 'event', seq: '7' }), 'item'), 'before');
  // Anything that is not exactly what the server writes is refused, never ignored.
  for (const raw of [undefined, null, 7, {}, '', 'v1.', 'v2.' + encoded.slice(3), encoded.slice(3), 'v1.!!!!', 'v1.' + 'A'.repeat(600), 'v1.' + Buffer.from('{"a":1}').toString('base64url')]) {
    invalid(() => decodeDecisionCursor(raw, 'item'), 'before');
  }
  const forge = value => 'v1.' + Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  for (const value of [['i', '2026-12-18T10:00:00.000Z'], ['i', '2026-12-18T10:00:00.000Z', 'x', 'extra'], ['i', '2026-12-18', 'x'], ['i', '2026-12-18T10:00:00+00:00', 'x'],
    ['i', '2026-12-18T10:00:00.000Z', 'has space'], ['i', '2026-12-18T10:00:00.000Z', ''], ['i', '2026-12-18T10:00:00.000Z', 7], ['i', 7, 'x'], ['e', '0'], ['e', '-1'], ['e', '1.5'], ['e', 7], ['e', '7', 'x'], ['x', '7']]) {
    invalid(() => decodeDecisionCursor(forge(value), value[0] === 'e' ? 'event' : 'item'), 'before');
  }
});

test('the list parameters are bounded and refused when they are not what the read model writes (#55 §4)', () => {
  const query = (search, backlog = false) => parseDecisionQuery(new URL('http://local/api/decisions' + search), { backlog });
  const mine = query('');
  assert.deepEqual(mine, { status: 'live', limit: 20, before: null, repositoryId: null, componentId: null, assignedTo: null, unassigned: false });
  assert.equal(query('?status=active').status, 'active');
  assert.equal(query('?status=overdue&limit=100').limit, 100);
  assert.equal(query('?status=history&limit=1').status, 'history');
  assert.equal(query('?repository_id=101').repositoryId, '101');
  assert.equal(query('?before=').before, null);
  assert.equal(query('?status=').status, 'live', 'an empty parameter is the default');
  // A page of the backlog may be narrowed by component, by person and to what nobody answers for; the personal queue may not.
  const backlog = query('?component_id=c:1&principal_id=p_2&unassigned=1', true);
  assert.deepEqual([backlog.componentId, backlog.assignedTo, backlog.unassigned, backlog.repositoryId], ['c:1', 'p_2', true, null]);
  assert.deepEqual([mine.componentId, mine.assignedTo, mine.unassigned], [null, null, false]);
  for (const search of ['?limit=0', '?limit=101', '?limit=-1', '?limit=1.5', '?limit=abc', '?limit=1e1', '?limit=020', '?status=live', '?status=all', '?repository_id=has space', '?repository_id=' + 'a'.repeat(65)]) {
    invalid(() => query(search), search.startsWith('?limit') ? 'limit' : search.startsWith('?status') ? 'status' : 'repository_id');
  }
  invalid(() => query('?component_id=' + 'a'.repeat(65), true), 'component_id');
  invalid(() => query('?principal_id=%20', true), 'principal_id');
  // A cursor of the other kind, or one that was tampered with, is refused by the list that reads it.
  const item = encodeDecisionCursor({ kind: 'item', first_seen_at: new Date('2026-12-18T10:00:00.000Z'), id: 'i1' });
  invalid(() => query('?status=history&before=' + item), 'before');
  invalid(() => query('?before=' + encodeDecisionCursor({ kind: 'event', seq: '5' })), 'before');
  invalid(() => query('?before=v1.zzzz'), 'before');
  assert.equal(query('?before=' + item).before.kind, 'item');
});
