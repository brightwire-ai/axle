import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cronMatches, minuteKey, parseCron } from '../src/cron.js';

test('every 6 hours matches only at :00 of hours divisible by 6', () => {
  const s = parseCron('0 */6 * * *');
  assert.equal(cronMatches(s, new Date('2026-09-20T06:00:00Z')), true);
  assert.equal(cronMatches(s, new Date('2026-09-20T18:00:30Z')), true);
  assert.equal(cronMatches(s, new Date('2026-09-20T07:00:00Z')), false);
  assert.equal(cronMatches(s, new Date('2026-09-20T06:01:00Z')), false);
});

test('ranges, lists, steps and dow 7 == sunday', () => {
  const s = parseCron('15,45 9-17/4 1 * 7');
  assert.equal(cronMatches(s, new Date('2026-11-01T09:15:00Z')), true); // Nov 1 2026 is a Sunday
  assert.equal(cronMatches(s, new Date('2026-11-01T13:45:00Z')), true);
  assert.equal(cronMatches(s, new Date('2026-11-01T10:15:00Z')), false);
  assert.throws(() => parseCron('* * *'));
  assert.throws(() => parseCron('60 * * * *'));
});

test('minute key dedupes runs within one minute', () => {
  assert.equal(
    minuteKey(new Date('2026-09-20T06:00:05Z')),
    minuteKey(new Date('2026-09-20T06:00:59Z')),
  );
  assert.notEqual(
    minuteKey(new Date('2026-09-20T06:00:59Z')),
    minuteKey(new Date('2026-09-20T06:01:00Z')),
  );
});
