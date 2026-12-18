import test from 'node:test';
import assert from 'node:assert/strict';
import { isQuietAt, nextAllowedTime } from '../../../../dist/identity/profile/quiet-hours.js';

const at = (iso) => Date.parse(iso);
const policy = (timezone, quiet_hours, subscription = null) => ({ timezone, quiet_hours, subscription });

test('quiet hours cover ordinary, cross-midnight and weekend windows in the local timezone', () => {
  // Monday 2026-01-12 22:00 Asia/Shanghai is 14:00Z; Tuesday 08:00 is 00:00Z.
  const p = policy('Asia/Shanghai', [{ start: '22:00', end: '08:00', days: [1] }]);
  assert.equal(isQuietAt(at('2026-01-12T13:59:59Z'), 'Asia/Shanghai', p.quiet_hours), false);
  assert.equal(isQuietAt(at('2026-01-12T14:00:00Z'), 'Asia/Shanghai', p.quiet_hours), true);
  assert.equal(isQuietAt(at('2026-01-12T23:59:00Z'), 'Asia/Shanghai', p.quiet_hours), true); // Tue 07:59 local
  assert.equal(isQuietAt(at('2026-01-13T00:00:00Z'), 'Asia/Shanghai', p.quiet_hours), false); // Tue 08:00 local
  // Tuesday night is not covered again (the start day Monday owns the window).
  assert.equal(isQuietAt(at('2026-01-13T14:30:00Z'), 'Asia/Shanghai', p.quiet_hours), false);
  assert.equal(nextAllowedTime(at('2026-01-12T15:30:00Z'), p), at('2026-01-13T00:00:00Z'));
  // A weekend-only window Friday 22:00 -> Saturday 08:00 in UTC.
  const weekend = policy('UTC', [{ start: '22:00', end: '08:00', days: [5] }]);
  // 2026-01-16 is Friday, 17 Saturday.
  assert.equal(nextAllowedTime(at('2026-01-16T23:00:00Z'), weekend), at('2026-01-17T08:00:00Z'));
  assert.equal(isQuietAt(at('2026-01-17T07:59:00Z'), 'UTC', weekend.quiet_hours), true);
  assert.equal(isQuietAt(at('2026-01-17T08:00:00Z'), 'UTC', weekend.quiet_hours), false);
  // Overlapping windows collapse to their union; next allowed time jumps past both.
  const overlap = policy('UTC', [
    { start: '10:00', end: '13:00', days: [1] },
    { start: '11:00', end: '12:00', days: [1] },
    { start: '12:30', end: '14:00', days: [1] },
  ]);
  assert.equal(nextAllowedTime(at('2026-01-12T11:30:00Z'), overlap), at('2026-01-12T14:00:00Z'));
  assert.equal(isQuietAt(at('2026-01-12T13:30:00Z'), 'UTC', overlap.quiet_hours), true);
});

test('DST spring gap skips missing minutes and fall fold restricts both repeated local hours', () => {
  // America/New_York springs forward 2026-03-08 02:00 -> 03:00. Quiet 01:00-04:00 Sunday.
  const spring = policy('America/New_York', [{ start: '01:00', end: '04:00', days: [7] }]);
  // 2026-03-08 06:30Z is 01:30 EST (quiet).
  assert.equal(isQuietAt(at('2026-03-08T06:30:00Z'), 'America/New_York', spring.quiet_hours), true);
  // 03:00 EDT is 07:00Z (quiet until 04:00 EDT = 08:00Z). 02:xx does not exist; stepping UTC minutes skips it.
  assert.equal(nextAllowedTime(at('2026-03-08T06:30:00Z'), spring), at('2026-03-08T08:00:00Z'));
  // Fall back 2026-11-01 02:00 -> 01:00: 01:30 occurs twice (05:30Z EDT and 06:30Z EST); both are quiet.
  const fall = policy('America/New_York', [{ start: '01:00', end: '02:00', days: [7] }]);
  assert.equal(isQuietAt(at('2026-11-01T05:30:00Z'), 'America/New_York', fall.quiet_hours), true);
  assert.equal(isQuietAt(at('2026-11-01T06:30:00Z'), 'America/New_York', fall.quiet_hours), true);
  assert.equal(isQuietAt(at('2026-11-01T05:59:00Z'), 'America/New_York', fall.quiet_hours), true);
  assert.equal(isQuietAt(at('2026-11-01T06:00:00Z'), 'America/New_York', fall.quiet_hours), true); // 01:00 EST (second fold)
  assert.equal(nextAllowedTime(at('2026-11-01T05:30:00Z'), fall), at('2026-11-01T07:00:00Z'));
});

test('personal and subscription policies are combined as a union in their own timezones; no common window is reported', () => {
  // Personal quiet 22:00-08:00 Asia/Shanghai; subscription quiet 09:00-10:00 UTC (daily).
  // Start at 2026-01-12 07:00Z (15:00 Shanghai, 07:00 UTC) - allowed.
  const combined = policy('Asia/Shanghai', [{ start: '22:00', end: '08:00', days: [1] }], { timezone: 'UTC', quiet_start: '09:00', quiet_end: '10:00' });
  assert.equal(nextAllowedTime(at('2026-01-12T07:00:00Z'), combined), at('2026-01-12T07:00:00Z'));
  // At 09:30 UTC personal allows (17:30 Shanghai) but subscription defers to 10:00 UTC.
  assert.equal(nextAllowedTime(at('2026-01-12T09:30:00Z'), combined), at('2026-01-12T10:00:00Z'));
  // At 14:30Z (22:30 Shanghai Monday) personal defers to Tuesday 08:00 Shanghai = 00:00Z Tuesday.
  assert.equal(nextAllowedTime(at('2026-01-12T14:30:00Z'), combined), at('2026-01-13T00:00:00Z'));
  // Complementary daily windows that never allow a common minute return null (re-evaluate 24h later).
  const impossible = policy('UTC', [{ start: '00:00', end: '12:00', days: [1, 2, 3, 4, 5, 6, 7] }], { timezone: 'UTC', quiet_start: '12:00', quiet_end: '00:00' });
  assert.equal(nextAllowedTime(at('2026-01-12T05:00:00Z'), impossible), null);
  // Same start and end in a subscription quiet window means it imposes no restriction here.
  const neutral = policy('UTC', [], { timezone: 'UTC', quiet_start: '00:00', quiet_end: '00:00' });
  assert.equal(nextAllowedTime(at('2026-01-12T05:00:00Z'), neutral), at('2026-01-12T05:00:00Z'));
  // Only a 24h deferral beyond the 8 day search horizon returns null.
  const horizon = policy('UTC', [{ start: '00:00', end: '12:00', days: [1, 2, 3, 4, 5, 6, 7] }], { timezone: 'UTC', quiet_start: '12:00', quiet_end: '00:00' });
  assert.equal(nextAllowedTime(at('2026-01-12T01:00:00Z'), horizon), null);
});
