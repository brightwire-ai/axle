/**
 * Graph helpers with injected fetch stub — no real network.
 * Covers calendarView range/page, createEvent payload, cancel DELETE path,
 * resolveUser filter/search, getEvent.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  calendarView,
  cancelEvent,
  clearTokenCache,
  createEvent,
  getEvent,
  getToken,
  listCalendars,
  resolveUser,
  SafetyError,
  sendMail,
  setGraphFetchImpl,
  updateEvent,
} from '../graph.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  tenantId: 'tid-ci',
  clientId: 'cid-ci',
  clientSecret: 'sec-ci-should-not-appear-in-errors',
};

const USER = 'user@example.test';
const EVENT_ID = 'AAMkAGEventId001';

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function emptyResponse(status: number): Response {
  return new Response(null, { status });
}

describe('graph stub — calendar helpers', () => {
  const calls: { url: string; method: string; body?: string }[] = [];

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });

      // Token endpoint
      if (url.includes('login.microsoftonline.com') && url.includes('/token')) {
        assert.ok(body?.includes('client_secret'));
        // Ensure secret is not logged via url
        assert.equal(url.includes('sec-ci-should-not-appear'), false);
        return jsonResponse(200, {
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }

      if (url.includes('/v1.0/users') && method === 'GET' && url.includes('$filter')) {
        return jsonResponse(200, {
          value: [
            {
              id: 'uid-1',
              displayName: 'User',
              userPrincipalName: USER,
              mail: USER,
            },
          ],
        });
      }

      if (url.includes('/v1.0/users') && method === 'GET' && url.includes('$search')) {
        return jsonResponse(200, {
          value: [
            {
              id: 'uid-2',
              displayName: 'Sender Admin',
              userPrincipalName: 'sender@example.test',
            },
          ],
        });
      }

      if (url.includes('/calendars') && method === 'GET') {
        return jsonResponse(200, {
          value: [{ id: 'cal-default', name: 'Calendar', isDefaultCalendar: true, canEdit: true }],
        });
      }

      if (url.includes('/calendarView') && method === 'GET') {
        return jsonResponse(200, {
          value: [
            {
              id: EVENT_ID,
              subject: 'Standup',
              start: { dateTime: '2026-08-01T15:00:00.0000000', timeZone: 'UTC' },
              end: { dateTime: '2026-08-01T15:30:00.0000000', timeZone: 'UTC' },
            },
          ],
        });
      }

      if (url.includes('/events/') && method === 'GET') {
        return jsonResponse(200, {
          id: EVENT_ID,
          subject: 'Standup',
          body: { contentType: 'text', content: 'notes' },
          start: { dateTime: '2026-08-01T15:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: '2026-08-01T15:30:00.0000000', timeZone: 'UTC' },
        });
      }

      if (url.includes('/events') && method === 'POST' && !url.includes('/events/')) {
        const parsed = body ? JSON.parse(body) : {};
        return jsonResponse(201, {
          id: 'new-event-id',
          subject: parsed.subject,
          start: parsed.start,
          end: parsed.end,
        });
      }

      if (url.includes('/events/') && method === 'PATCH') {
        return emptyResponse(200);
      }

      if (url.includes('/events/') && method === 'DELETE') {
        return emptyResponse(204);
      }

      if (url.includes('/sendMail') && method === 'POST') {
        return emptyResponse(202);
      }

      return jsonResponse(404, { error: { message: `no stub for ${method} ${url}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it('getToken caches access token', async () => {
    const t1 = await getToken(creds);
    const t2 = await getToken(creds);
    assert.equal(t1, t2);
    assert.equal(calls.filter((c) => c.url.includes('/token')).length, 1);
    for (const c of calls) {
      assert.equal(c.url.includes('sec-ci-should-not-appear'), false);
    }
  });

  it('token cache is keyed by the secret too: a rotated or wrong secret never reuses a cached token', async () => {
    await getToken(creds);
    await getToken({ ...creds, clientSecret: 'sec-ci-rotated' });
    assert.equal(
      calls.filter((c) => c.url.includes('/token')).length,
      2,
      'rotation: new token request with the new secret',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const rotatedBody = calls.filter((c) => c.url.includes('/token'))[1]!.body!;
    assert.ok(rotatedBody.includes('client_secret=sec-ci-rotated'));
    // Another slug whose files copy this tenant's ids with a wrong secret must prove its own secret.
    await getToken({ ...creds, slug: 'beta', clientSecret: 'wrong' });
    assert.equal(calls.filter((c) => c.url.includes('/token')).length, 3);
    // Same slug, same credentials: cached.
    await getToken(creds);
    assert.equal(calls.filter((c) => c.url.includes('/token')).length, 3);
  });

  it('resolveUser uses $filter for email-like query', async () => {
    const users = await resolveUser(creds, USER);
    assert.equal(users.length, 1);
    assert.equal(users[0].userPrincipalName, USER);
    const call = calls.find((c) => c.url.includes('$filter') || c.url.includes('%24filter'));
    assert.ok(call);
  });

  it('resolveUser uses $search for display name', async () => {
    const users = await resolveUser(creds, 'Sender');
    assert.equal(users.length, 1);
    assert.match(users[0].displayName ?? '', /Sender/);
    const call = calls.find((c) => c.url.includes('$search') || c.url.includes('%24search'));
    assert.ok(call);
  });

  it('listCalendars returns stubbed calendars', async () => {
    const cals = await listCalendars(creds, USER);
    assert.equal(cals.length, 1);
    assert.equal(cals[0].isDefaultCalendar, true);
  });

  it('calendarView enforces range and clamps $top', async () => {
    const { events } = await calendarView(creds, {
      user: USER,
      start: '2026-08-01T00:00:00Z',
      end: '2026-08-07T00:00:00Z',
      top: 999,
      maxRangeDays: 62,
      maxPage: 50,
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].subject, 'Standup');
    const viewCall = calls.find((c) => c.url.includes('calendarView'));
    assert.ok(viewCall);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(viewCall!.url, /(?:\$|%24)top=50/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.doesNotMatch(viewCall!.url, /(?:\$|%24)top=999/);
  });

  it('calendarView rejects over-range before network', async () => {
    await assert.rejects(
      () =>
        calendarView(creds, {
          user: USER,
          start: '2026-01-01T00:00:00Z',
          end: '2026-12-01T00:00:00Z',
          maxRangeDays: 62,
          maxPage: 50,
        }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /OUTLOOK_MAX_CALENDAR_RANGE_DAYS/);
        return true;
      },
    );
    assert.equal(calls.filter((c) => c.url.includes('calendarView')).length, 0);
  });

  it('getEvent returns event json', async () => {
    const ev = await getEvent(creds, USER, EVENT_ID);
    assert.equal(ev.id, EVENT_ID);
    assert.equal(ev.subject, 'Standup');
  });

  it('createEvent posts subject/start/end/timeZone', async () => {
    const ev = await createEvent(
      creds,
      {
        user: USER,
        subject: '[mcp-outlook-probe] test',
        start: '2026-08-01T16:00:00Z',
        end: '2026-08-01T17:00:00Z',
        timeZone: 'UTC',
        body: 'hello',
        attendees: ['other@example.com'],
        isOnlineMeeting: true,
      },
      { maxBodyChars: 8000, maxAttendees: 50 },
    );
    assert.equal(ev.id, 'new-event-id');
    const post = calls.find((c) => c.method === 'POST' && c.url.includes('/events'));
    assert.ok(post);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const parsed = JSON.parse(post!.body!);
    assert.equal(parsed.subject, '[mcp-outlook-probe] test');
    assert.equal(parsed.start.timeZone, 'UTC');
    assert.equal(parsed.end.timeZone, 'UTC');
    assert.equal(parsed.isOnlineMeeting, true);
    assert.equal(parsed.onlineMeetingProvider, 'teamsForBusiness');
    assert.equal(parsed.attendees.length, 1);
    assert.equal(parsed.body.content, 'hello');
    // dateTime should not keep trailing Z when timeZone set
    assert.equal(String(parsed.start.dateTime).endsWith('Z'), false);
  });

  it('createEvent requires subject/timeZone before network', async () => {
    await assert.rejects(
      () =>
        createEvent(
          creds,
          {
            user: USER,
            start: '2026-08-01T16:00:00Z',
            end: '2026-08-01T17:00:00Z',
            timeZone: 'UTC',
          },
          { maxBodyChars: 8000, maxAttendees: 50 },
        ),
      /subject is required/,
    );
    assert.equal(calls.filter((c) => c.method === 'POST' && c.url.includes('/events')).length, 0);
  });

  it('updateEvent PATCHes safe fields', async () => {
    await updateEvent(
      creds,
      {
        user: USER,
        eventId: EVENT_ID,
        subject: 'Renamed',
      },
      { maxBodyChars: 8000, maxAttendees: 50 },
    );
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.includes('/events/'));
    assert.ok(patch);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const parsed = JSON.parse(patch!.body!);
    assert.equal(parsed.subject, 'Renamed');
  });

  it('cancelEvent uses DELETE /users/{u}/events/{id}', async () => {
    await cancelEvent(creds, { user: USER, eventId: EVENT_ID });
    const del = calls.find((c) => c.method === 'DELETE' && c.url.includes('/events/'));
    assert.ok(del);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(del!.url, /\/users\/.*\/events\//);
    // Must NOT be a mail send endpoint
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.doesNotMatch(del!.url, /sendMail|messages/);
  });

  it('sendMail POSTs /users/{from}/sendMail with message + saveToSentItems', async () => {
    const mailPolicy = {
      mailSendAllowlist: ['sender@example.test', 'contact@example.test'],
      maxMailRecipients: 20,
      maxMailBodyChars: 20000,
      maxMailSubjectChars: 255,
    };
    const result = await sendMail(
      creds,
      {
        from: 'sender@example.test',
        to: ['contact@example.test'],
        cc: ['other@example.com'],
        subject: '[mcp-outlook-mail-probe] stub',
        body: 'hello body',
        bodyContentType: 'text',
        saveToSentItems: true,
      },
      mailPolicy,
    );
    assert.equal(result.status, 202);
    assert.equal(result.from, 'sender@example.test');
    const post = calls.find((c) => c.method === 'POST' && c.url.includes('/sendMail'));
    assert.ok(post);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(post!.url, /\/users\/.*sendMail/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const parsed = JSON.parse(post!.body!);
    assert.equal(parsed.saveToSentItems, true);
    assert.equal(parsed.message.subject, '[mcp-outlook-mail-probe] stub');
    assert.equal(parsed.message.body.contentType, 'Text');
    assert.equal(parsed.message.body.content, 'hello body');
    assert.equal(parsed.message.toRecipients.length, 1);
    assert.equal(parsed.message.toRecipients[0].emailAddress.address, 'contact@example.test');
    assert.equal(parsed.message.ccRecipients.length, 1);
    // Must not leak client secret in request body
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(post!.body!.includes('sec-ci-should-not-appear'), false);
  });

  it('sendMail refuses non-allowlisted from before network', async () => {
    await assert.rejects(
      () =>
        sendMail(
          creds,
          {
            from: 'evil@example.test',
            to: ['contact@example.test'],
            subject: 'nope',
            body: 'x',
          },
          {
            mailSendAllowlist: ['sender@example.test'],
            maxMailRecipients: 20,
            maxMailBodyChars: 20000,
            maxMailSubjectChars: 255,
          },
        ),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /not on OUTLOOK_MAIL_SEND_ALLOWLIST/);
        return true;
      },
    );
    assert.equal(calls.filter((c) => c.url.includes('sendMail')).length, 0);
  });

  it('calendar helpers still work when sendMail is available (non-regression)', async () => {
    const { events } = await calendarView(creds, {
      user: USER,
      start: '2026-08-01T00:00:00Z',
      end: '2026-08-02T00:00:00Z',
      maxRangeDays: 62,
      maxPage: 50,
    });
    assert.equal(events.length, 1);
    await cancelEvent(creds, { user: USER, eventId: EVENT_ID });
    assert.ok(calls.some((c) => c.url.includes('calendarView')));
    assert.ok(calls.some((c) => c.method === 'DELETE'));
  });
});
