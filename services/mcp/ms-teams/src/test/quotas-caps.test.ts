/**
 * Quotas, message page caps, transcript byte caps.
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  assertTranscriptByteCap,
  CHANNEL_CREATE_QUOTA,
  clampMessagePages,
  clampMessagesPage,
  DailyQuotaTracker,
  SafetyError,
  TEAM_CREATE_QUOTA,
  utcDayKey,
} from '../policy.js';

describe('DailyQuotaTracker', () => {
  let q: DailyQuotaTracker;
  beforeEach(() => {
    q = new DailyQuotaTracker();
  });

  it('allows up to limit then refuses', () => {
    assert.equal(q.consume('alpha', TEAM_CREATE_QUOTA, 2), 1);
    assert.equal(q.consume('alpha', TEAM_CREATE_QUOTA, 2), 2);
    assert.throws(
      () => q.consume('alpha', TEAM_CREATE_QUOTA, 2),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /Daily quota exceeded/);
        assert.match((e as Error).message, /team_creates/);
        assert.match((e as Error).message, /alpha/);
        return true;
      },
    );
  });

  it('isolates quotas per slug and kind', () => {
    q.consume('alpha', TEAM_CREATE_QUOTA, 1);
    assert.throws(() => q.consume('alpha', TEAM_CREATE_QUOTA, 1), /quota exceeded/);
    // other slug still ok
    assert.equal(q.consume('beta', TEAM_CREATE_QUOTA, 1), 1);
    // other kind still ok
    assert.equal(q.consume('alpha', CHANNEL_CREATE_QUOTA, 5), 1);
  });

  it('get returns current without increment', () => {
    assert.equal(q.get('alpha', TEAM_CREATE_QUOTA), 0);
    q.consume('alpha', TEAM_CREATE_QUOTA, 10);
    assert.equal(q.get('alpha', TEAM_CREATE_QUOTA), 1);
  });

  it('buckets by UTC day', () => {
    const day = utcDayKey();
    q.set('ci', TEAM_CREATE_QUOTA, 5, day);
    assert.equal(q.get('ci', TEAM_CREATE_QUOTA, day), 5);
    assert.equal(q.get('ci', TEAM_CREATE_QUOTA, '2000-01-01'), 0);
  });
});

describe('clampMessagesPage', () => {
  it('clamps to max page', () => {
    assert.equal(clampMessagesPage(100, 50), 50);
    assert.equal(clampMessagesPage(10, 50), 10);
    assert.equal(clampMessagesPage(undefined, 50), 50);
    assert.equal(clampMessagesPage(0, 50), 1);
    assert.equal(clampMessagesPage(-5, 25), 1);
    assert.equal(clampMessagesPage(999, 25), 25);
  });
});

describe('clampMessagePages', () => {
  it('defaults to one page and clamps to the cap', () => {
    assert.equal(clampMessagePages(undefined, 5), 1);
    assert.equal(clampMessagePages(3, 5), 3);
    assert.equal(clampMessagePages(99, 5), 5);
    assert.equal(clampMessagePages(0, 5), 1);
    assert.equal(clampMessagePages(2.9, 5), 2);
    assert.equal(clampMessagePages(4, 0), 1);
  });
});

describe('assertTranscriptByteCap', () => {
  it('allows under cap', () => {
    assert.doesNotThrow(() => assertTranscriptByteCap(100, 1024));
    assert.doesNotThrow(() => assertTranscriptByteCap(1024, 1024));
  });

  it('rejects over cap', () => {
    assert.throws(
      () => assertTranscriptByteCap(2048, 1024),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /TEAMS_MAX_TRANSCRIPT_BYTES/);
        assert.match((e as Error).message, /2048/);
        return true;
      },
    );
  });
});
