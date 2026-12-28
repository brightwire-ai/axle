/**
 * Calendar read (GW09) with a stubbed fetch: the calendar token is requested with the calendar scope only and is
 * separate from the Gmail token; list uses the primary calendar, singleEvents, the window and the clamp; event
 * mapping (all-day, attendees without rooms, Meet link, private events, cancelled dropped); get caps the description;
 * window and id validation; a missing calendar grant surfaces the calendar scope hint while Gmail keeps working;
 * the mailbox gate and read-only scope guard at server level.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  assertEventId,
  type CalendarOptions,
  eventWindow,
  getEvent,
  listEvents,
  parseTime,
} from '../calendar.js';
import { getProfile } from '../gmail.js';
import { clearTokenCache } from '../google-auth.js';
import { setFetchImpl } from '../http.js';
import { loadGmailPolicy, parseCalendarScopes } from '../policy.js';
import { createApp } from '../server.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  dwdGsaEmail: 'gmail-alpha@example-project.iam.gserviceaccount.com',
  mailboxes: ['ops@example.test'],
};
const MAILBOX = 'ops@example.test';
const NOW = Date.parse('2026-09-27T12:00:00Z');
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const CAL_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
const opts: CalendarOptions = {
  ...loadGmailPolicy({
    GCE_METADATA_URL: 'http://metadata.example.test/token',
    GOOGLE_IAMCREDENTIALS_BASE: 'https://iam.example.test/v1',
    GOOGLE_OAUTH_TOKEN_URL: 'https://oauth.example.test/token',
    GMAIL_API_BASE: 'https://gmail.example.test/gmail/v1',
    GCAL_API_BASE: 'https://cal.example.test/calendar/v3',
    GCAL_MAX_RESULTS: '10',
    GMAIL_MAX_BODY_CHARS: '40',
  } as NodeJS.ProcessEnv),
  now: () => NOW,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const EVENTS = [
  {
    id: 'ev1',
    status: 'confirmed',
    summary: 'Acme renewal call',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    description: '<b>Agenda</b>: pricing, ' + 'x'.repeat(400),
    location: 'Room 4',
    htmlLink: 'https://calendar.example.test/ev1',
    hangoutLink: 'https://meet.example.test/abc-defg-hij',
    start: { dateTime: '2026-09-28T10:00:00-05:00' },
    end: { dateTime: '2026-09-28T10:30:00-05:00' },
    organizer: { email: 'ops@example.test' },
    attendees: [
      { email: 'ops@example.test', responseStatus: 'accepted' },
      {
        email: 'buyer@acme.test',
        displayName: 'Buyer',
        responseStatus: 'needsAction',
        optional: true,
      },
      { email: 'room4@resource.example.test', resource: true, responseStatus: 'accepted' },
    ],
  },
  {
    id: 'ev2',
    status: 'confirmed',
    visibility: 'private',
    start: { date: '2026-09-29' },
    end: { date: '2026-09-30' },
    recurringEventId: 'base2',
  },
  {
    id: 'ev3',
    status: 'cancelled',
    summary: 'Dropped',
    start: { dateTime: '2026-09-29T09:00:00Z' },
    end: { dateTime: '2026-09-29T09:30:00Z' },
  },
];

describe('calendar client (stubbed fetch)', () => {
  const calls: { url: string; auth?: string }[] = [];
  const signed: string[] = [];
  let exchangeFailsFor: string | null = null;

  beforeEach(() => {
    calls.length = 0;
    signed.length = 0;
    exchangeFailsFor = null;
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, auth: headers.Authorization });
      if (url.includes('metadata.example.test'))
        return json(200, {
          access_token: 'ya29.META-4444444444444444444444444444',
          expires_in: 3599,
        });
      if (url.includes('iam.example.test')) {
        const scope = JSON.parse(JSON.parse(init.body).payload).scope as string;
        signed.push(scope);
        return json(200, { signedJwt: `fake.${Buffer.from(scope).toString('base64url')}.sig` });
      }
      if (url.includes('oauth.example.test')) {
        const scope = Buffer.from(
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          String(new URLSearchParams(init.body).get('assertion')).split('.')[1]!,
          'base64url',
        ).toString();
        if (scope === exchangeFailsFor)
          return json(401, {
            error: 'unauthorized_client',
            error_description:
              'Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.',
          });
        return json(200, {
          access_token:
            scope === CAL_SCOPE
              ? 'ya29.CAL-TOKEN-55555555555555555555'
              : 'ya29.GMAIL-TOKEN-6666666666666666666',
          expires_in: 3599,
        });
      }
      if (url.startsWith('https://gmail.example.test/'))
        return json(200, {
          emailAddress: MAILBOX,
          messagesTotal: 1,
          threadsTotal: 1,
          historyId: '1',
        });
      if (!url.startsWith('https://cal.example.test/calendar/v3/calendars/primary/events'))
        return json(404, { error: `no stub for ${url}` });
      assert.equal(
        headers.Authorization,
        'Bearer ya29.CAL-TOKEN-55555555555555555555',
        'calendar calls carry the calendar-scoped token',
      );
      const u = new URL(url);
      const one = /\/events\/([^/?]+)$/.exec(u.pathname);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (one) return json(200, EVENTS.find((e) => e.id === decodeURIComponent(one[1]!)) ?? {});
      return json(200, { timeZone: 'America/Chicago', items: EVENTS, nextPageToken: 'N2' });
    });
  });
  afterEach(() => {
    setFetchImpl(null);
    clearTokenCache();
  });

  it('list: primary calendar, expanded recurrences, default 7-day window from now, clamp; token with the calendar scope only', async () => {
    const r = await listEvents(creds, MAILBOX, { maxResults: 999, q: 'Acme' }, opts);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const u = new URL(calls.find((c) => c.url.startsWith('https://cal.example.test'))!.url);
    assert.equal(u.pathname, '/calendar/v3/calendars/primary/events');
    assert.equal(u.searchParams.get('singleEvents'), 'true');
    assert.equal(u.searchParams.get('orderBy'), 'startTime');
    assert.equal(u.searchParams.get('timeMin'), '2026-09-27T12:00:00.000Z');
    assert.equal(u.searchParams.get('timeMax'), '2026-10-04T12:00:00.000Z');
    assert.equal(u.searchParams.get('maxResults'), '10', 'clamped to GCAL_MAX_RESULTS');
    assert.equal(u.searchParams.get('q'), 'Acme');
    assert.deepEqual(
      signed,
      [CAL_SCOPE],
      'the calendar token asks for the calendar scope and nothing else',
    );
    assert.equal(r.timeZone, 'America/Chicago');
    assert.equal(r.truncated, true);
    assert.deepEqual(
      r.events.map((e) => e.id),
      ['ev1', 'ev2'],
      'cancelled events are dropped',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const e1 = r.events[0]!;
    assert.equal(e1.meetLink, 'https://meet.example.test/abc-defg-hij');
    assert.deepEqual(
      e1.attendees.map((a) => a.email),
      ['ops@example.test', 'buyer@acme.test'],
      'rooms are not attendees',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(e1.attendees[1]!.optional, true);
    assert.equal(e1.description.startsWith('Agenda : pricing'), true, 'tags stripped');
    assert.equal(e1.description.length, 300);
    assert.equal(e1.descriptionTruncated, true);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const e2 = r.events[1]!;
    assert.equal(e2.allDay, true);
    assert.equal(e2.start, '2026-09-29');
    assert.equal(e2.summary, '(private event)');
    assert.equal(e2.recurring, true);
    assert.equal(JSON.stringify(r).includes('ya29.'), false, 'no token in output');
  });

  it('Gmail and Calendar tokens are separate: a missing calendar grant fails calendar with its own hint and Gmail still works', async () => {
    exchangeFailsFor = CAL_SCOPE;
    await assert.rejects(
      listEvents(creds, MAILBOX, {}, opts),
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (e: any) => /calendar\.readonly/.test(e.message) && !/scope gmail\.readonly/.test(e.message),
    );
    const p = await getProfile(creds, MAILBOX, opts);
    assert.equal(p.emailAddress, MAILBOX);
    assert.deepEqual(signed, [CAL_SCOPE, GMAIL_SCOPE]);
  });

  it('get: full description capped at GMAIL_MAX_BODY_CHARS; id validated before any call', async () => {
    const r = await getEvent(creds, MAILBOX, 'ev1', opts);
    assert.equal(r.event.summary, 'Acme renewal call');
    assert.equal(r.event.description.length, 40);
    calls.length = 0;
    await assert.rejects(getEvent(creds, MAILBOX, '../../users', opts), /invalid characters/);
    assert.equal(calls.length, 0);
  });
});

describe('calendar validation (pure)', () => {
  it('times: RFC 3339 or a date; the window is ordered and at most 366 days', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(parseTime('2026-09-28', 't')!.toISOString(), '2026-09-28T00:00:00.000Z');
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      parseTime('2026-09-28T09:00:00-05:00', 't')!.toISOString(),
      '2026-09-28T14:00:00.000Z',
    );
    assert.equal(parseTime(undefined, 't'), undefined);
    for (const bad of ['tomorrow', '2026-9-28', '2026-09-28 09:00', '2026-13-45'])
      assert.throws(() => parseTime(bad, 't'), /RFC 3339|not a valid time/, bad);
    assert.throws(() => eventWindow('2026-09-28', '2026-09-27', NOW), /after timeMin/);
    assert.throws(() => eventWindow('2026-01-01', '2027-06-01', NOW), /366 days/);
    const w = eventWindow('2026-09-28', undefined, NOW);
    assert.equal(w.max.toISOString(), '2026-10-05T00:00:00.000Z');
  });
  it('event ids and calendar scopes', () => {
    assert.equal(assertEventId('abc123_20260928T150000Z'), 'abc123_20260928T150000Z');
    assert.throws(() => assertEventId(''), /required/);
    assert.deepEqual(parseCalendarScopes(undefined), [CAL_SCOPE]);
    assert.throws(
      () => parseCalendarScopes('https://www.googleapis.com/auth/calendar'),
      /read-only/,
    );
    assert.throws(
      () =>
        createApp({
          GCAL_SCOPES: 'https://www.googleapis.com/auth/calendar.events',
        } as NodeJS.ProcessEnv),
      /read-only/,
      'the server refuses to start with a calendar write scope',
    );
  });
});

describe('calendar tools through MCP', () => {
  it('a mailbox off the tenant list is refused before any Google call', async () => {
    const hits: string[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setFetchImpl(async (input: any) => {
      hits.push(String(input));
      return json(500, {});
    });
    const { app } = createApp({
      GMAIL__ALPHA__DWD_GSA_EMAIL: creds.dwdGsaEmail,
      GMAIL__ALPHA__MAILBOXES: MAILBOX,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
      const port = (srv.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-axle-tenant': 'alpha',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'gcal_list_events', arguments: { mailbox: 'ceo@example.test' } },
        }),
      });
      const text = await res.text();
      assert.match(text, /"isError":\s*true/);
      assert.match(text, /not on|allowlist|not allowed/i);
      assert.deepEqual(hits, []);
    } finally {
      srv.close();
      setFetchImpl(null);
    }
  });
});
