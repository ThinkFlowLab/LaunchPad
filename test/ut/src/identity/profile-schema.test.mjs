import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyProfilePatch, parseProfile, parseProfilePatch, validateTimezone, parseQuietHours, profileDefaults,
} from '../../../../dist/identity/profile/schema.js';

const errorCode = (fn, code) => assert.throws(fn, error => {
  assert.equal(error.code, code, JSON.stringify({ message: error.message, code: error.code }));
  return true;
});

test('profile schema defaults and strict validation', () => {
  assert.deepEqual(profileDefaults(), { language: 'zh-CN', timezone: 'Asia/Shanghai', reporting: { detail: 'standard' }, quiet_hours: [], focus: { topics: [], repository_ids: [] } });
  assert.equal(validateTimezone('Asia/Shanghai'), 'Asia/Shanghai');
  assert.equal(validateTimezone('  Asia/Shanghai  '), 'Asia/Shanghai');
  // UTC offsets and unknown zones are rejected with the profile code; aliases normalize to the canonical name.
  for (const bad of ['+08:00', '-05:00', 'UTC+8', 'GMT+8', 'Etc/GMT+8', 'Mars/Olympus', '', 123, null, {}, '  ']) {
    errorCode(() => validateTimezone(bad), 'profile_timezone_invalid');
  }
  assert.equal(validateTimezone('UTC'), 'UTC');
  assert.equal(validateTimezone('Asia/Calcutta'), 'Asia/Kolkata');
  // Control and format characters and non-NFC text: NFC is applied, control/format characters rejected.
  const patch = parseProfilePatch({
    language: 'en', timezone: 'America/New_York', address: '  Cafe\u0301  ', background: '  Systems engineer  ',
    reporting: { detail: 'thorough' }, focus: { topics: [' launchpad ', 'launchpad', '研究'] },
  });
  assert.deepEqual(patch.focus.topics, ['launchpad', '研究']);
  assert.equal(patch.address, 'Caf\u00e9');
  assert.equal(patch.background, 'Systems engineer');
  for (const bad of [{ address: 'a\nb' }, { address: 'a\u200bb' }, { address: '' }, { background: 'x'.repeat(201) },
    { address: 'x'.repeat(41) }, { language: 'fr' }, { reporting: { detail: 'tiny' } }, { unknown: true },
    { __proto__: { language: 'en' } }, { focus: { topics: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'] } },
    { focus: { repository_ids: [1] } }, { reporting: { x: 1 } }]) {
    errorCode(() => parseProfilePatch(bad), 'profile_invalid');
  }
  // Repository IDs are deduplicated preserving order and limited to ten unique entries.
  assert.deepEqual(parseProfilePatch({ focus: { repository_ids: ['101', '102', '101'] } }).focus.repository_ids, ['101', '102']);
  // A quiet_hours violation carries its dedicated code.
  for (const bad of [
    [{ start: '22:00', end: '22:00', days: [1] }],
    [{ start: '25:00', end: '08:00', days: [1] }],
    [{ start: '22:00', end: '08:00', days: [] }],
    [{ start: '22:00', end: '08:00', days: [0] }],
    [{ start: '22:00', end: '08:00', days: [2, 1, 2] }],
    Array.from({ length: 8 }, (_, i) => ({ start: `${String(i).padStart(2, '0')}:00`, end: `${String(i + 1).padStart(2, '0')}:00`, days: [1] })),
    // Every minute of the week is covered by overlapping windows.
    ...Array.from({ length: 7 }, (_, d) => [{ start: '00:00', end: '00:00', days: [d + 1] }]),
  ]) {
    errorCode(() => parseQuietHours(bad), 'profile_quiet_hours_invalid');
  }
  assert.equal(parseProfilePatch({ reporting: null }).reporting, null);
  assert.equal(parseProfilePatch({ focus: { topics: null } }).focus.topics, null);
  assert.deepEqual(parseProfilePatch({ focus: { topics: [] } }).focus.topics, []);
});

test('profile patch merges, clears, removes and reports changed fields; path prototype keys are rejected', () => {
  const current = parseProfile({
    language: 'en', address: 'Alex', reporting: { detail: 'concise' },
    quiet_hours: [{ start: '22:00', end: '08:00', days: [1, 2] }], focus: { topics: ['a'], repository_ids: ['101'] },
  });
  // Nested objects merge field by field; arrays replace whole; null clears one nested field; other fields stay.
  const merged = applyProfilePatch(current, { reporting: { detail: 'thorough' }, focus: { topics: ['b', 'c'] }, background: 'Engineer' });
  assert.deepEqual(merged.profile, {
    language: 'en', address: 'Alex', background: 'Engineer', reporting: { detail: 'thorough' },
    quiet_hours: [{ start: '22:00', end: '08:00', days: [1, 2] }], focus: { topics: ['b', 'c'], repository_ids: ['101'] },
  });
  assert.deepEqual([...merged.changed].sort(), ['background', 'focus', 'reporting']);
  assert.deepEqual(merged.removed, []);
  // Clearing reporting entirely and focus topics removes them; clearing absent fields changes nothing.
  const cleared = applyProfilePatch(merged.profile, { reporting: null, focus: { topics: null }, background: null });
  assert.deepEqual(cleared.profile, { language: 'en', address: 'Alex', focus: { repository_ids: ['101'] }, quiet_hours: [{ start: '22:00', end: '08:00', days: [1, 2] }] });
  assert.deepEqual([...cleared.changed].sort(), ['background', 'focus', 'reporting']);
  assert.deepEqual([...cleared.removed].sort(), ['background', 'focus', 'reporting']);
  const noop = applyProfilePatch(cleared.profile, { language: 'en', focus: { repository_ids: ['101'] }, background: null });
  assert.deepEqual(noop.changed, []);
  assert.deepEqual(noop.profile, cleared.profile);
  // Removing the last field yields an empty object (stored as NULL by the repository).
  const empty = applyProfilePatch({ language: 'en' }, { language: null });
  assert.deepEqual(empty.profile, {});
  assert.deepEqual(empty.removed, ['language']);
  // Explicit empty array is a value, not a removal.
  const explicit = applyProfilePatch({ focus: { topics: ['a'] } }, { focus: { topics: [] } });
  assert.deepEqual(explicit.profile, { focus: { topics: [] } });
  assert.deepEqual(explicit.changed, ['focus']);
  // Prototype-pollution keys are refused at any depth.
  for (const raw of ['{"__proto__":{"x":1}}', '{"focus":{"constructor":{"prototype":{"x":1}}}}', '{"focus":{"prototype":{"x":1}}}']) {
    errorCode(() => parseProfilePatch(JSON.parse(raw)), 'profile_invalid');
  }
  for (const bad of [null, [], 'x', {}, { language: undefined }]) errorCode(() => parseProfilePatch(bad), 'profile_invalid');
});

test('quiet hours validation normalizes ordering and rejects full-week coverage', () => {
  const parsed = parseQuietHours([
    { start: '22:00', end: '08:00', days: [5, 1, 3] },
    { start: '12:00', end: '13:30', days: [7] },
  ]);
  assert.deepEqual(parsed, [
    { start: '12:00', end: '13:30', days: [7] },
    { start: '22:00', end: '08:00', days: [1, 3, 5] },
  ]);
  // Seven days each 00:00-23:59 is not full coverage, while overlapping windows covering every minute are rejected.
  errorCode(() => parseQuietHours([
    { start: '00:00', end: '12:00', days: [1, 2, 3, 4, 5, 6, 7] },
    { start: '12:00', end: '00:00', days: [1, 2, 3, 4, 5, 6, 7] },
  ]), 'profile_quiet_hours_invalid');
  // A window list with null is rejected as invalid, not silently ignored.
  errorCode(() => parseQuietHours(null), 'profile_quiet_hours_invalid');
});
