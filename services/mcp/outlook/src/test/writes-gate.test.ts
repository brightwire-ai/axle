/**
 * Write-gate and create/update/send_mail validation tests for mcp-outlook.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isFromAllowlisted,
  loadOutlookPolicy,
  mailWritesGateMessage,
  parseMailSendAllowlist,
  SafetyError,
  validateCreateEventArgs,
  validateSendMailArgs,
  validateUpdateEventArgs,
  writesGateMessage,
} from '../policy.js';

describe('writesGateMessage', () => {
  it('returns error when calendar writes disabled', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGateMessage(false, 'create_event')!, /writes disabled/);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      writesGateMessage(false, 'update_event')!,
      /refusing update_event without calling Graph/,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGateMessage(false, 'cancel_event')!, /OUTLOOK_CALENDAR_WRITES_ENABLED/);
  });

  it('allows when writes enabled', () => {
    assert.equal(writesGateMessage(true, 'create_event'), null);
    assert.equal(writesGateMessage(true, 'cancel_event'), null);
  });

  it('OUTLOOK_CALENDAR_WRITES_ENABLED unset is falsey', () => {
    const enabled = process.env.OUTLOOK_CALENDAR_WRITES_ENABLED === 'true';
    assert.equal(
      writesGateMessage(process.env.OUTLOOK_CALENDAR_WRITES_ENABLED === 'true', 'create_event') ==
        null,
      enabled,
    );
  });
});

describe('loadOutlookPolicy defaults', () => {
  it('defaults calendar writes off and sane quotas/caps', () => {
    const p = loadOutlookPolicy({});
    assert.equal(p.calendarWritesEnabled, false);
    assert.equal(p.maxEventCreatesPerDay, 40);
    assert.equal(p.maxEventUpdatesPerDay, 80);
    assert.equal(p.maxCalendarRangeDays, 62);
    assert.equal(p.maxEventsPage, 50);
    assert.equal(p.maxBodyChars, 8000);
    assert.equal(p.maxAttendees, 50);
    assert.equal(p.mailWritesEnabled, false);
    assert.deepEqual(p.mailSendAllowlist, []);
    assert.equal(p.maxMailSendsPerDay, 20);
    assert.equal(p.maxMailRecipients, 20);
    assert.equal(p.maxMailBodyChars, 20000);
    assert.equal(p.maxMailSubjectChars, 255);
  });

  it('parses env overrides', () => {
    const p = loadOutlookPolicy({
      OUTLOOK_CALENDAR_WRITES_ENABLED: 'true',
      OUTLOOK_MAX_EVENT_CREATES_PER_DAY: '10',
      OUTLOOK_MAX_EVENT_UPDATES_PER_DAY: '20',
      OUTLOOK_MAX_CALENDAR_RANGE_DAYS: '14',
      OUTLOOK_MAX_EVENTS_PAGE: '25',
      OUTLOOK_MAX_BODY_CHARS: '1000',
      OUTLOOK_MAX_ATTENDEES: '5',
      OUTLOOK_MAIL_WRITES_ENABLED: 'true',
      OUTLOOK_MAIL_SEND_ALLOWLIST: 'Sender@example.test, contact@example.test',
      OUTLOOK_MAX_MAIL_SENDS_PER_DAY: '7',
      OUTLOOK_MAX_MAIL_RECIPIENTS: '4',
      OUTLOOK_MAX_MAIL_BODY_CHARS: '500',
      OUTLOOK_MAX_MAIL_SUBJECT_CHARS: '100',
    });
    assert.equal(p.calendarWritesEnabled, true);
    assert.equal(p.maxEventCreatesPerDay, 10);
    assert.equal(p.maxEventUpdatesPerDay, 20);
    assert.equal(p.maxCalendarRangeDays, 14);
    assert.equal(p.maxEventsPage, 25);
    assert.equal(p.maxBodyChars, 1000);
    assert.equal(p.maxAttendees, 5);
    assert.equal(p.mailWritesEnabled, true);
    assert.deepEqual(p.mailSendAllowlist, ['sender@example.test', 'contact@example.test']);
    assert.equal(p.maxMailSendsPerDay, 7);
    assert.equal(p.maxMailRecipients, 4);
    assert.equal(p.maxMailBodyChars, 500);
    assert.equal(p.maxMailSubjectChars, 100);
  });

  it('mail and calendar write flags are independent', () => {
    const calOnly = loadOutlookPolicy({
      OUTLOOK_CALENDAR_WRITES_ENABLED: 'true',
      OUTLOOK_MAIL_WRITES_ENABLED: 'false',
    });
    assert.equal(calOnly.calendarWritesEnabled, true);
    assert.equal(calOnly.mailWritesEnabled, false);

    const mailOnly = loadOutlookPolicy({
      OUTLOOK_CALENDAR_WRITES_ENABLED: 'false',
      OUTLOOK_MAIL_WRITES_ENABLED: 'true',
      OUTLOOK_MAIL_SEND_ALLOWLIST: 'a@b.com',
    });
    assert.equal(mailOnly.calendarWritesEnabled, false);
    assert.equal(mailOnly.mailWritesEnabled, true);
  });
});

describe('mailWritesGateMessage', () => {
  const allow = ['sender@example.test', 'contact@example.test'];

  it('refuses when mail writes disabled even if allowlist set', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(mailWritesGateMessage(false, allow, 'send_mail')!, /OUTLOOK_MAIL_WRITES_ENABLED/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(mailWritesGateMessage(false, allow)!, /refusing send_mail without calling Graph/);
  });

  it('fail closed when mail writes on but allowlist empty', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(mailWritesGateMessage(true, [], 'send_mail')!, /allowlist empty/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(mailWritesGateMessage(true, [])!, /fail closed/);
  });

  it('allows when mail writes on and allowlist non-empty', () => {
    assert.equal(mailWritesGateMessage(true, allow, 'send_mail'), null);
  });

  it('calendar gate unaffected by mail flag state (smoke)', () => {
    // Calendar gate only looks at calendar flag
    assert.equal(writesGateMessage(true, 'create_event'), null);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGateMessage(false, 'create_event')!, /CALENDAR_WRITES/);
  });
});

describe('parseMailSendAllowlist / isFromAllowlisted', () => {
  it('parses CSV case-insensitively and dedupes', () => {
    assert.deepEqual(parseMailSendAllowlist('Sender@X.com, sender@x.com, other@y.com'), [
      'sender@x.com',
      'other@y.com',
    ]);
    assert.deepEqual(parseMailSendAllowlist(''), []);
    assert.deepEqual(parseMailSendAllowlist(undefined), []);
  });

  it('matches from case-insensitively', () => {
    const al = parseMailSendAllowlist('sender@example.test');
    assert.equal(isFromAllowlisted('Sender@Example.Test', al), true);
    assert.equal(isFromAllowlisted('evil@example.test', al), false);
    assert.equal(isFromAllowlisted('', al), false);
  });
});

describe('validateSendMailArgs', () => {
  const policy = {
    mailSendAllowlist: ['sender@example.test', 'contact@example.test'],
    maxMailRecipients: 3,
    maxMailBodyChars: 50,
    maxMailSubjectChars: 20,
  };

  it('requires from, to, subject, body', () => {
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            to: ['a@b.com'],
            subject: 'Hi',
            body: 'x',
          },
          policy,
        ),
      /from is required/,
    );
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            from: 'sender@example.test',
            subject: 'Hi',
            body: 'x',
          },
          policy,
        ),
      /to is required/,
    );
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            from: 'sender@example.test',
            to: ['a@b.com'],
            body: 'x',
          },
          policy,
        ),
      /subject is required/,
    );
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            from: 'sender@example.test',
            to: ['a@b.com'],
            subject: 'Hi',
          },
          policy,
        ),
      /body is required/,
    );
  });

  it('fail closed unknown from even when on-looking domain', () => {
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            from: 'not-on-list@example.test',
            to: ['a@b.com'],
            subject: 'Hi',
            body: 'x',
          },
          policy,
        ),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /not on OUTLOOK_MAIL_SEND_ALLOWLIST/);
        return true;
      },
    );
  });

  it('accepts allowlisted from case-insensitively; defaults text + saveToSentItems', () => {
    const v = validateSendMailArgs(
      {
        from: 'Sender@Example.Test',
        to: ['contact@example.test'],
        subject: 'Probe',
        body: 'hello',
      },
      policy,
    );
    assert.equal(v.from, 'Sender@Example.Test');
    assert.equal(v.bodyContentType, 'Text');
    assert.equal(v.saveToSentItems, true);
    assert.deepEqual(v.to, ['contact@example.test']);
  });

  it('caps total recipients including cc/bcc', () => {
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            from: 'sender@example.test',
            to: ['a@x.com', 'b@x.com'],
            cc: ['c@x.com'],
            bcc: ['d@x.com'],
            subject: 'Hi',
            body: 'x',
          },
          policy,
        ),
      /OUTLOOK_MAX_MAIL_RECIPIENTS/,
    );
  });

  it('caps body and subject chars', () => {
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            from: 'sender@example.test',
            to: ['a@x.com'],
            subject: 'x'.repeat(21),
            body: 'ok',
          },
          policy,
        ),
      /OUTLOOK_MAX_MAIL_SUBJECT_CHARS/,
    );
    assert.throws(
      () =>
        validateSendMailArgs(
          {
            from: 'sender@example.test',
            to: ['a@x.com'],
            subject: 'Hi',
            body: 'x'.repeat(51),
          },
          policy,
        ),
      /OUTLOOK_MAX_MAIL_BODY_CHARS/,
    );
  });

  it('accepts html body_content_type and save_to_sent_items false', () => {
    const v = validateSendMailArgs(
      {
        from: 'contact@example.test',
        to: ['a@x.com'],
        subject: 'Hi',
        body: '<b>x</b>',
        bodyContentType: 'html',
        saveToSentItems: false,
      },
      policy,
    );
    assert.equal(v.bodyContentType, 'HTML');
    assert.equal(v.saveToSentItems, false);
  });
});

describe('validateCreateEventArgs', () => {
  const caps = { maxBodyChars: 100, maxAttendees: 3 };

  it('requires user, subject, start, end, timeZone', () => {
    assert.throws(
      () =>
        validateCreateEventArgs(
          {
            subject: 'Meet',
            start: '2026-08-01T10:00:00',
            end: '2026-08-01T11:00:00',
            timeZone: 'UTC',
          },
          caps,
        ),
      /user is required/,
    );
    assert.throws(
      () =>
        validateCreateEventArgs(
          {
            user: 'a@b.com',
            start: '2026-08-01T10:00:00',
            end: '2026-08-01T11:00:00',
            timeZone: 'UTC',
          },
          caps,
        ),
      /subject is required/,
    );
    assert.throws(
      () =>
        validateCreateEventArgs(
          {
            user: 'a@b.com',
            subject: 'Meet',
            start: '2026-08-01T10:00:00',
            end: '2026-08-01T11:00:00',
          },
          caps,
        ),
      /timeZone is required/,
    );
  });

  it('accepts valid create args', () => {
    const v = validateCreateEventArgs(
      {
        user: 'user@example.test',
        subject: 'Probe',
        start: '2026-08-01T15:00:00Z',
        end: '2026-08-01T16:00:00Z',
        timeZone: 'UTC',
        attendees: ['other@example.com'],
      },
      caps,
    );
    assert.equal(v.user, 'user@example.test');
    assert.equal(v.subject, 'Probe');
    assert.equal(v.timeZone, 'UTC');
    assert.deepEqual(v.attendees, ['other@example.com']);
  });

  it('rejects end before start', () => {
    assert.throws(
      () =>
        validateCreateEventArgs(
          {
            user: 'a@b.com',
            subject: 'X',
            start: '2026-08-01T12:00:00Z',
            end: '2026-08-01T11:00:00Z',
            timeZone: 'UTC',
          },
          caps,
        ),
      /end must be after start/,
    );
  });

  it('rejects body over maxBodyChars', () => {
    assert.throws(
      () =>
        validateCreateEventArgs(
          {
            user: 'a@b.com',
            subject: 'X',
            start: '2026-08-01T10:00:00Z',
            end: '2026-08-01T11:00:00Z',
            timeZone: 'UTC',
            body: 'x'.repeat(101),
          },
          caps,
        ),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /OUTLOOK_MAX_BODY_CHARS/);
        return true;
      },
    );
  });

  it('rejects too many attendees', () => {
    assert.throws(
      () =>
        validateCreateEventArgs(
          {
            user: 'a@b.com',
            subject: 'X',
            start: '2026-08-01T10:00:00Z',
            end: '2026-08-01T11:00:00Z',
            timeZone: 'UTC',
            attendees: ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com'],
          },
          caps,
        ),
      /OUTLOOK_MAX_ATTENDEES/,
    );
  });
});

describe('validateUpdateEventArgs', () => {
  const caps = { maxBodyChars: 50, maxAttendees: 2 };

  it('requires user and eventId and at least one patch field', () => {
    assert.throws(
      () => validateUpdateEventArgs({ eventId: 'e1', subject: 'x' }, caps),
      /user is required/,
    );
    assert.throws(
      () => validateUpdateEventArgs({ user: 'a@b.com', subject: 'x' }, caps),
      /eventId is required/,
    );
    assert.throws(
      () => validateUpdateEventArgs({ user: 'a@b.com', eventId: 'e1' }, caps),
      /at least one of/,
    );
  });

  it('accepts subject-only patch', () => {
    const v = validateUpdateEventArgs(
      { user: 'a@b.com', eventId: 'ev-1', subject: 'New title' },
      caps,
    );
    assert.equal(v.patch.subject, 'New title');
  });
});
