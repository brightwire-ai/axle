/**
 * Quotas, calendar range days, events page, body/attendee caps.
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  assertCalendarRange,
  clampEventsPage,
  DailyQuotaTracker,
  EVENT_CREATE_QUOTA,
  EVENT_UPDATE_QUOTA,
  MAIL_SEND_QUOTA,
  SafetyError,
  utcDayKey,
  validateCreateEventArgs,
  validateSendMailArgs,
} from '../policy.js';

describe('DailyQuotaTracker', () => {
  let q: DailyQuotaTracker;
  beforeEach(() => {
    q = new DailyQuotaTracker();
  });

  it('allows up to limit then refuses', () => {
    assert.equal(q.consume('alpha', EVENT_CREATE_QUOTA, 2), 1);
    assert.equal(q.consume('alpha', EVENT_CREATE_QUOTA, 2), 2);
    assert.throws(
      () => q.consume('alpha', EVENT_CREATE_QUOTA, 2),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /Daily quota exceeded/);
        assert.match((e as Error).message, /event_creates/);
        assert.match((e as Error).message, /alpha/);
        return true;
      },
    );
  });

  it('release gives back one unit of that day, never below zero', () => {
    q.consume('alpha', EVENT_UPDATE_QUOTA, 1, '2026-09-26');
    assert.throws(() => q.consume('alpha', EVENT_UPDATE_QUOTA, 1, '2026-09-26'), /quota exceeded/);
    q.release('alpha', EVENT_UPDATE_QUOTA, '2026-09-27');
    assert.equal(
      q.get('alpha', EVENT_UPDATE_QUOTA, '2026-09-26'),
      1,
      "another day's counter is untouched",
    );
    q.release('alpha', EVENT_UPDATE_QUOTA, '2026-09-26');
    q.release('alpha', EVENT_UPDATE_QUOTA, '2026-09-26');
    assert.equal(q.get('alpha', EVENT_UPDATE_QUOTA, '2026-09-26'), 0);
    assert.equal(q.consume('alpha', EVENT_UPDATE_QUOTA, 1, '2026-09-26'), 1);
  });

  it('isolates quotas per slug and kind', () => {
    q.consume('alpha', EVENT_CREATE_QUOTA, 1);
    assert.throws(() => q.consume('alpha', EVENT_CREATE_QUOTA, 1), /quota exceeded/);
    // other slug still ok
    assert.equal(q.consume('beta', EVENT_CREATE_QUOTA, 1), 1);
    // other kind still ok
    assert.equal(q.consume('alpha', EVENT_UPDATE_QUOTA, 5), 1);
    // mail send quota independent
    assert.equal(q.consume('alpha', MAIL_SEND_QUOTA, 20), 1);
  });

  it('enforces mail send daily quota', () => {
    assert.equal(q.consume('alpha', MAIL_SEND_QUOTA, 2), 1);
    assert.equal(q.consume('alpha', MAIL_SEND_QUOTA, 2), 2);
    assert.throws(
      () => q.consume('alpha', MAIL_SEND_QUOTA, 2),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /mail_sends/);
        return true;
      },
    );
  });

  it('get returns current without increment', () => {
    assert.equal(q.get('alpha', EVENT_CREATE_QUOTA), 0);
    q.consume('alpha', EVENT_CREATE_QUOTA, 10);
    assert.equal(q.get('alpha', EVENT_CREATE_QUOTA), 1);
  });

  it('buckets by UTC day', () => {
    const day = utcDayKey();
    q.set('ci', EVENT_CREATE_QUOTA, 5, day);
    assert.equal(q.get('ci', EVENT_CREATE_QUOTA, day), 5);
    assert.equal(q.get('ci', EVENT_CREATE_QUOTA, '2000-01-01'), 0);
  });
});

describe('clampEventsPage', () => {
  it('clamps to max page', () => {
    assert.equal(clampEventsPage(100, 50), 50);
    assert.equal(clampEventsPage(10, 50), 10);
    assert.equal(clampEventsPage(undefined, 50), 50);
    assert.equal(clampEventsPage(0, 50), 1);
    assert.equal(clampEventsPage(-5, 25), 1);
    assert.equal(clampEventsPage(999, 25), 25);
  });
});

describe('assertCalendarRange', () => {
  it('allows ranges within max days', () => {
    const r = assertCalendarRange('2026-08-01T00:00:00Z', '2026-08-15T00:00:00Z', 62);
    assert.ok(r.rangeDays < 62);
    assert.equal(r.start, '2026-08-01T00:00:00Z');
  });

  it('rejects range over max days', () => {
    assert.throws(
      () => assertCalendarRange('2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z', 62),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /OUTLOOK_MAX_CALENDAR_RANGE_DAYS/);
        return true;
      },
    );
  });

  it('rejects end before start', () => {
    assert.throws(
      () => assertCalendarRange('2026-08-10T00:00:00Z', '2026-08-01T00:00:00Z', 62),
      /end must be after start/,
    );
  });

  it('requires start and end', () => {
    assert.throws(
      () => assertCalendarRange(undefined, '2026-08-01T00:00:00Z', 62),
      /start is required/,
    );
    assert.throws(
      () => assertCalendarRange('2026-08-01T00:00:00Z', undefined, 62),
      /end is required/,
    );
  });
});

describe('body and attendee caps via validateCreateEventArgs', () => {
  it('enforces defaults-scale caps', () => {
    const policy = { maxBodyChars: 8000, maxAttendees: 50 };
    assert.doesNotThrow(() =>
      validateCreateEventArgs(
        {
          user: 'u@x.com',
          subject: 'ok',
          start: '2026-08-01T10:00:00Z',
          end: '2026-08-01T11:00:00Z',
          timeZone: 'UTC',
          body: 'x'.repeat(8000),
          attendees: Array.from({ length: 50 }, (_, i) => `u${i}@x.com`),
        },
        policy,
      ),
    );
    assert.throws(
      () =>
        validateCreateEventArgs(
          {
            user: 'u@x.com',
            subject: 'ok',
            start: '2026-08-01T10:00:00Z',
            end: '2026-08-01T11:00:00Z',
            timeZone: 'UTC',
            body: 'x'.repeat(8001),
          },
          policy,
        ),
      /OUTLOOK_MAX_BODY_CHARS/,
    );
    assert.throws(
      () =>
        validateCreateEventArgs(
          {
            user: 'u@x.com',
            subject: 'ok',
            start: '2026-08-01T10:00:00Z',
            end: '2026-08-01T11:00:00Z',
            timeZone: 'UTC',
            attendees: Array.from({ length: 51 }, (_, i) => `u${i}@x.com`),
          },
          policy,
        ),
      /OUTLOOK_MAX_ATTENDEES/,
    );
  });
});

describe('mail recipient/body caps via validateSendMailArgs', () => {
  it('enforces default-scale mail caps', () => {
    const policy = {
      mailSendAllowlist: ['from@x.com'],
      maxMailRecipients: 20,
      maxMailBodyChars: 20000,
      maxMailSubjectChars: 255,
    };
    assert.doesNotThrow(() =>
      validateSendMailArgs(
        {
          from: 'from@x.com',
          to: Array.from({ length: 20 }, (_, i) => `u${i}@x.com`),
          subject: 'ok',
          body: 'x'.repeat(20000),
        },
        policy,
      ),
    );
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            from: 'from@x.com',
            to: Array.from({ length: 21 }, (_, i) => `u${i}@x.com`),
            subject: 'ok',
            body: 'x',
          },
          policy,
        ),
      /OUTLOOK_MAX_MAIL_RECIPIENTS/,
    );
  });
});
