import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOneShotTime } from '../../../../dist/schedules/time.js';

const NOW = Date.UTC(2026, 0, 15, 6, 0, 0); // 2026-01-15T06:00:00Z (14:00 Asia/Shanghai)

test('parseOneShotTime accepts future epoch ms, explicit-offset ISO 8601, and naive local wall-clock strings', () => {
  const plusOneHour = NOW + 3600_000;
  assert.equal(parseOneShotTime(plusOneHour, 'Asia/Shanghai', NOW), plusOneHour);
  assert.equal(parseOneShotTime('2026-01-15T07:00:00Z', 'UTC', NOW), plusOneHour);
  assert.equal(parseOneShotTime('2026-01-15T15:00:00+08:00', 'Asia/Shanghai', NOW), plusOneHour);
  assert.equal(parseOneShotTime('2026-01-15T15:00+0800', 'UTC', NOW), plusOneHour);
  assert.equal(parseOneShotTime('2026-01-15 07:00:00.25z', 'UTC', NOW), plusOneHour + 250);
  // Naive local wall-clock strings resolve in the supplied IANA timezone.
  assert.equal(parseOneShotTime('2026-01-15T15:00', 'Asia/Shanghai', NOW), plusOneHour);
  assert.equal(parseOneShotTime('2026-01-15 15:00:30', 'Asia/Shanghai', NOW), plusOneHour + 30_000);
  assert.equal(parseOneShotTime('2026-01-15T02:00', 'America/New_York', NOW), plusOneHour);
  // Valid leap day.
  assert.equal(parseOneShotTime('2028-02-29T12:00:00+08:00', 'Asia/Shanghai', NOW), Date.UTC(2028, 1, 29, 4, 0, 0));
});

test('parseOneShotTime applies DST gap rejection and earliest-fold selection consistently with nextTime', () => {
  // 2026-03-08 02:00 -> 03:00 spring-forward gap in America/New_York does not exist.
  assert.throws(() => parseOneShotTime('2026-03-08T02:30', 'America/New_York', NOW), { code: 'channel_schedule_run_at_invalid' });
  // 2026-11-01 01:30 occurs twice in America/New_York (EDT UTC-4 at 05:30Z, EST UTC-5 at 06:30Z); earliest wins.
  assert.equal(parseOneShotTime('2026-11-01T01:30', 'America/New_York', NOW), Date.UTC(2026, 10, 1, 5, 30, 0));
  assert.equal(parseOneShotTime('2026-11-01T01:30:15', 'America/New_York', NOW), Date.UTC(2026, 10, 1, 5, 30, 15));
});

test('parseOneShotTime rejects past timestamps, invalid calendar dates, malformed inputs, and invalid timezones', () => {
  assert.throws(() => parseOneShotTime(NOW, 'Asia/Shanghai', NOW), { code: 'channel_schedule_run_at_past' });
  assert.throws(() => parseOneShotTime(NOW - 1000, 'Asia/Shanghai', NOW), { code: 'channel_schedule_run_at_past' });
  assert.throws(() => parseOneShotTime('2026-01-15T14:00:00+08:00', 'Asia/Shanghai', NOW), { code: 'channel_schedule_run_at_past' });
  assert.throws(() => parseOneShotTime('2026-01-15T13:59', 'Asia/Shanghai', NOW), { code: 'channel_schedule_run_at_past' });
  // Seconds-scale epoch timestamps (year 1970 in ms) are rejected as past.
  assert.throws(() => parseOneShotTime(Math.floor((NOW + 3600_000) / 1000), 'UTC', NOW), { code: 'channel_schedule_run_at_past' });
  // Microseconds-scale timestamps exceed the horizon and are rejected as invalid.
  assert.throws(() => parseOneShotTime((NOW + 3600_000) * 1000, 'UTC', NOW), { code: 'channel_schedule_run_at_invalid' });
  // Impossible calendar dates and malformed strings.
  for (const bad of ['2026-02-30T10:00:00Z', '2027-02-29T10:00:00Z', '2026-04-31T10:00', '2026-12-16', '2026-12-16T24:00:00Z', '2026-12-16T10:00:00+25:00', 'tomorrow', '', 0, -5, 1.5, NaN, true, {}]) {
    assert.throws(() => parseOneShotTime(bad, 'Asia/Shanghai', NOW), { code: 'channel_schedule_run_at_invalid' }, String(bad));
  }
  assert.throws(() => parseOneShotTime(NOW + 60_000, 'Mars/Olympus', NOW), { code: 'invalid_schedule_timezone' });
});
