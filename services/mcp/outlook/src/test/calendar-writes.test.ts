/**
 * Calendar writes on an allowlist, internal attendees by default, Teams join URL on create.
 * No real network: Graph fetch is stubbed.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearTokenCache, setGraphFetchImpl } from '../graph.js';
import { loadOutlookPolicy } from '../policy.js';
import { createApp } from '../server.js';
import {
  calendarAttendeeDomains,
  calendarMailboxGate,
  effectiveOutlookPolicy,
  parseTenantPolicy,
} from '../tenant-policy.js';

const OWNER = 'owner@allowed.test';

function loaded(policy: Record<string, unknown>) {
  return {
    state: 'loaded' as const,
    source: '/etc/mcp/tenant-policy/alpha.json',
    policy: parseTenantPolicy(policy),
  };
}

describe('calendar mailbox allowlist and attendee policy', () => {
  const envOn = loadOutlookPolicy({
    OUTLOOK_CALENDAR_WRITES_ENABLED: 'true',
    OUTLOOK_MAIL_WRITES_ENABLED: 'true',
  });

  it('parses calendarMailboxes and allowExternalAttendees, and refuses a bad entry', () => {
    assert.deepEqual(
      parseTenantPolicy({
        calendarMailboxes: ['Owner@Allowed.Test', 'owner@allowed.test'],
        allowExternalAttendees: false,
      }),
      {
        calendarMailboxes: ['owner@allowed.test'],
        allowExternalAttendees: false,
      },
    );
    assert.throws(
      () => parseTenantPolicy({ calendarMailboxes: ['Boss <owner@allowed.test>'] }),
      /calendarMailboxes entry/,
    );
    assert.throws(
      () => parseTenantPolicy({ allowExternalAttendees: 'true' }),
      /allowExternalAttendees must be true or false/,
    );
    assert.throws(
      () => parseTenantPolicy({ calendarMailbox: ['a@allowed.test'] }),
      /unknown key\(s\) calendarMailbox/,
    );
  });

  it('with tenant policies, calendar writes need calendarMailboxes; without them, any mailbox stays allowed', () => {
    const listed = effectiveOutlookPolicy(
      envOn,
      loaded({ calendarWrites: true, calendarMailboxes: [OWNER] }),
    );
    assert.equal(calendarMailboxGate(listed, 'alpha', 'Owner@Allowed.Test', 'create_event'), null);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calendarMailboxGate(listed, 'alpha', 'other@allowed.test', 'update_event')!,
      /calendarMailboxes/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calendarMailboxGate(listed, 'alpha', '00000000-0000-0000-0000-0000000000a1', 'cancel_event')!,
      /calendarMailboxes/,
    );

    const unset = effectiveOutlookPolicy(envOn, loaded({ calendarWrites: true }));
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calendarMailboxGate(unset, 'alpha', OWNER, 'create_event')!,
      /calendarMailboxes is not set/,
    );

    const empty = effectiveOutlookPolicy(
      envOn,
      loaded({ calendarWrites: true, calendarMailboxes: [] }),
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calendarMailboxGate(empty, 'alpha', OWNER, 'create_event')!,
      /calendarMailboxes is empty/,
    );

    const legacy = effectiveOutlookPolicy(envOn);
    assert.equal(calendarMailboxGate(legacy, 'alpha', 'anyone@evil.test', 'create_event'), null);
  });

  it('attendees stay inside allowedRecipientDomains unless allowExternalAttendees is true', () => {
    const internal = effectiveOutlookPolicy(
      envOn,
      loaded({ calendarWrites: true, allowedRecipientDomains: ['allowed.test'] }),
    );
    assert.deepEqual(calendarAttendeeDomains(internal), ['allowed.test']);
    const open = effectiveOutlookPolicy(
      envOn,
      loaded({
        calendarWrites: true,
        allowedRecipientDomains: ['allowed.test'],
        allowExternalAttendees: true,
      }),
    );
    assert.equal(calendarAttendeeDomains(open), null);
    const noDomains = effectiveOutlookPolicy(envOn, loaded({ calendarWrites: true }));
    assert.deepEqual(calendarAttendeeDomains(noDomains), []);
    assert.equal(calendarAttendeeDomains(effectiveOutlookPolicy(envOn)), null);
  });
});

describe('HTTP: allowlisted calendars, invites, Teams link, cancel', () => {
  let dir: string;
  let credsDir: string;
  let graphCalls: { url: string; method: string; body?: string }[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'outlook-cal-'));
    credsDir = mkdtempSync(join(tmpdir(), 'outlook-cal-creds-'));
    writeFileSync(join(credsDir, 'alpha__TENANT_ID'), 'tid-alpha');
    writeFileSync(join(credsDir, 'alpha__CLIENT_ID'), 'cid-alpha');
    writeFileSync(join(credsDir, 'alpha__CLIENT_SECRET'), 'sec-alpha');
    writePolicy({
      calendarWrites: true,
      mailWrites: true,
      sendAs: ['assistant@allowed.test'],
      allowedRecipientDomains: ['allowed.test'],
      calendarMailboxes: [OWNER],
    });
    graphCalls = [];
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      graphCalls.push({ url, method, body: init?.body != null ? String(init.body) : undefined });
      if (url.includes('/token')) {
        return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'GET' && url.includes('/events/')) {
        const missing = url.includes('e-missing');
        if (missing)
          return new Response(JSON.stringify({ error: { message: 'not found' } }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        const outside = url.includes('e-outside');
        const attendees = outside ? ['a@allowed.test', 'client@evil.test'] : ['a@allowed.test'];
        return new Response(
          JSON.stringify({
            id: outside ? 'e-outside' : 'e-inside',
            attendees: attendees.map((address) => ({ emailAddress: { address } })),
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (method === 'POST' && url.includes('/events') && !url.includes('/events/')) {
        const parsed = init?.body ? JSON.parse(String(init.body)) : {};
        return new Response(
          JSON.stringify({
            id: 'new-event-id',
            subject: parsed.subject,
            start: parsed.start,
            end: parsed.end,
            isOnlineMeeting: parsed.isOnlineMeeting === true,
            onlineMeeting: parsed.isOnlineMeeting
              ? { joinUrl: 'https://teams.microsoft.com/l/meetup-join/abc' }
              : undefined,
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PATCH') return new Response(null, { status: 200 });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (url.includes('/sendMail')) return new Response(null, { status: 202 });
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
    rmSync(dir, { recursive: true, force: true });
    rmSync(credsDir, { recursive: true, force: true });
  });

  function writePolicy(policy: unknown) {
    writeFileSync(join(dir, 'alpha.json'), JSON.stringify(policy));
  }

  async function withApp(
    env: Record<string, string>,
    fn: (call: (name: string, args: unknown) => Promise<string>) => Promise<void>,
  ) {
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: dir,
      ...env,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const call = async (name: string, args: unknown) => {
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
          params: { name, arguments: args },
        }),
      });
      return res.text();
    };
    try {
      await fn(call);
    } finally {
      srv.close();
    }
  }

  const meeting = (over: Record<string, unknown> = {}) => ({
    user: OWNER,
    subject: 'Standup',
    start: '2026-10-09T15:00:00Z',
    end: '2026-10-09T15:30:00Z',
    time_zone: 'America/Chicago',
    ...over,
  });

  it('refuses a mailbox that is not on calendarMailboxes, and an object id, before any token or Graph call', async () => {
    await withApp({ OUTLOOK_CALENDAR_WRITES_ENABLED: 'true' }, async (call) => {
      for (const user of ['other@allowed.test', '00000000-0000-0000-0000-0000000000a1']) {
        const out = await call('outlook_create_event', meeting({ user }));
        assert.match(out, /calendarMailboxes/);
        assert.match(out, /"isError":\s*true/);
      }
      assert.equal(graphCalls.length, 0);
      const moved = await call('outlook_update_event', {
        user: 'other@allowed.test',
        event_id: 'e-inside',
        start: '2026-10-09T16:00:00Z',
        end: '2026-10-09T16:30:00Z',
        time_zone: 'UTC',
      });
      assert.match(moved, /calendarMailboxes/);
      const cancelled = await call('outlook_cancel_event', {
        user: 'other@allowed.test',
        event_id: 'e-inside',
      });
      assert.match(cancelled, /calendarMailboxes/);
      assert.equal(graphCalls.length, 0);
    });
  });

  it('refuses every calendar write when tenant policies are in use and calendarMailboxes is unset', async () => {
    writePolicy({ calendarWrites: true, allowedRecipientDomains: ['allowed.test'] });
    await withApp({ OUTLOOK_CALENDAR_WRITES_ENABLED: 'true' }, async (call) => {
      const out = await call('outlook_create_event', meeting());
      assert.match(out, /calendarMailboxes is not set/);
      assert.equal(graphCalls.length, 0);
      assert.match(
        await call('outlook_whoami', {}),
        /calendarMailboxes: unset \(calendar writes refused until calendarMailboxes is set\)/,
      );
    });
  });

  it('creates on an allowlisted calendar with a Teams join URL, reschedules, and keeps external attendees out', async () => {
    await withApp(
      { OUTLOOK_CALENDAR_WRITES_ENABLED: 'true', OUTLOOK_MAIL_WRITES_ENABLED: 'true' },
      async (call) => {
        const refused = await call(
          'outlook_create_event',
          meeting({ attendees: ['client@evil.test'], is_online_meeting: true }),
        );
        assert.match(refused, /client@evil.test/);
        assert.match(refused, /outside the tenant's allowed recipient domains/);
        assert.equal(
          graphCalls.filter((c) => c.method === 'POST' && c.url.includes('/events')).length,
          0,
        );

        const created = await call(
          'outlook_create_event',
          meeting({ attendees: ['Colleague@Allowed.Test'], is_online_meeting: true }),
        );
        assert.match(created, /created event/);
        assert.match(created, /teams=https:\/\/teams\.microsoft\.com\/l\/meetup-join\/abc/);
        assert.doesNotMatch(created, /sec-alpha/);
        const post = graphCalls.find((c) => c.method === 'POST' && c.url.includes('/events'));
        assert.ok(post);
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        assert.match(post!.url, /\/users\/owner%40allowed\.test\/events/);
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const body = JSON.parse(post!.body!);
        assert.equal(body.isOnlineMeeting, true);
        assert.equal(body.onlineMeetingProvider, 'teamsForBusiness');
        assert.equal(body.attendees[0].emailAddress.address, 'Colleague@Allowed.Test');

        const moved = await call('outlook_update_event', {
          user: 'Owner@Allowed.Test',
          event_id: 'e-inside',
          start: '2026-10-09T16:00:00Z',
          end: '2026-10-09T16:30:00Z',
          time_zone: 'America/Chicago',
        });
        assert.match(moved, /updated event id=e-inside/);
        const patch = graphCalls.find((c) => c.method === 'PATCH');
        assert.ok(patch);
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        assert.equal(JSON.parse(patch!.body!).start.timeZone, 'America/Chicago');

        assert.match(await call('outlook_whoami', {}), /allowExternalAttendees: false/);
        assert.match(await call('outlook_whoami', {}), /calendarMailboxes: owner@allowed\.test/);
      },
    );
  });

  it('allowExternalAttendees lets a calendar invite leave the internal domain and does not open mail send', async () => {
    writePolicy({
      calendarWrites: true,
      mailWrites: true,
      sendAs: ['assistant@allowed.test'],
      allowedRecipientDomains: ['allowed.test'],
      calendarMailboxes: [OWNER],
      allowExternalAttendees: true,
    });
    await withApp(
      { OUTLOOK_CALENDAR_WRITES_ENABLED: 'true', OUTLOOK_MAIL_WRITES_ENABLED: 'true' },
      async (call) => {
        const created = await call(
          'outlook_create_event',
          meeting({ attendees: ['client@evil.test'] }),
        );
        assert.match(created, /created event/);
        const post = graphCalls.find((c) => c.method === 'POST' && c.url.includes('/events'));
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        assert.equal(JSON.parse(post!.body!).attendees[0].emailAddress.address, 'client@evil.test');
        const mail = await call('outlook_send_mail', {
          from: 'assistant@allowed.test',
          to: ['client@evil.test'],
          subject: 'Hi',
          body: 'hello',
        });
        assert.match(mail, /outside the tenant's allowed recipient domains/);
        assert.equal(graphCalls.filter((c) => c.url.includes('/sendMail')).length, 0);
      },
    );
  });

  it('with no recipient domains and external attendees off, an invite is refused and a meeting with no attendees is created', async () => {
    writePolicy({ calendarWrites: true, calendarMailboxes: [OWNER] });
    await withApp({ OUTLOOK_CALENDAR_WRITES_ENABLED: 'true' }, async (call) => {
      assert.match(
        await call('outlook_create_event', meeting({ attendees: ['a@allowed.test'] })),
        /outside the tenant's allowed recipient domains \(none\)/,
      );
      assert.match(await call('outlook_create_event', meeting()), /created event/);
    });
  });

  it('cancel checks attendees already on the event, deletes an internal one, and treats a missing event as cancelled', async () => {
    await withApp({ OUTLOOK_CALENDAR_WRITES_ENABLED: 'true' }, async (call) => {
      const blocked = await call('outlook_cancel_event', { user: OWNER, event_id: 'e-outside' });
      assert.match(blocked, /already has attendees outside/);
      assert.equal(graphCalls.filter((c) => c.method === 'DELETE').length, 0);
      assert.match(
        await call('outlook_cancel_event', { user: OWNER, event_id: 'e-inside' }),
        /cancelled/,
      );
      assert.equal(graphCalls.filter((c) => c.method === 'DELETE').length, 1);
      const before = graphCalls.filter((c) => c.method === 'DELETE').length;
      assert.match(
        await call('outlook_cancel_event', { user: OWNER, event_id: 'e-missing' }),
        /cancelled/,
      );
      assert.equal(graphCalls.filter((c) => c.method === 'DELETE').length, before);
    });
  });

  it('when create omits the Teams join URL, one follow-up read supplies it and a failed read still returns the event', async () => {
    let mode: 'fail-read' | 'read' | 'on-create' = 'fail-read';
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      graphCalls.push({ url, method, body: init?.body != null ? String(init.body) : undefined });
      if (url.includes('/token')) {
        return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST' && url.includes('/events') && !url.includes('/events/')) {
        const onlineMeeting =
          mode === 'on-create'
            ? { joinUrl: 'https://teams.microsoft.com/l/meetup-join/on-create' }
            : {};
        return new Response(
          JSON.stringify({
            id: 'new-event-id',
            subject: 'Standup',
            isOnlineMeeting: true,
            onlineMeeting,
          }),
          {
            status: 201,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (method === 'GET' && url.includes('/events/')) {
        if (mode === 'fail-read') return new Response('no', { status: 500 });
        return new Response(
          JSON.stringify({
            id: 'new-event-id',
            isOnlineMeeting: true,
            onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/on-read' },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    });
    await withApp({ OUTLOOK_CALENDAR_WRITES_ENABLED: 'true' }, async (call) => {
      const failed = await call('outlook_create_event', meeting({ is_online_meeting: true }));
      assert.match(failed, /created event/);
      assert.doesNotMatch(failed, /teams=/);
      mode = 'read';
      const created = await call('outlook_create_event', meeting({ is_online_meeting: true }));
      assert.match(created, /teams=https:\/\/teams\.microsoft\.com\/l\/meetup-join\/on-read/);
      mode = 'on-create';
      const direct = await call('outlook_create_event', meeting({ is_online_meeting: true }));
      assert.match(direct, /teams=https:\/\/teams\.microsoft\.com\/l\/meetup-join\/on-create/);
      assert.equal(
        graphCalls.filter(
          (c) => c.method === 'GET' && c.url.includes('$select=id,isOnlineMeeting,onlineMeeting'),
        ).length,
        2,
      );
    });
  });

  it('no tenant policies: calendar writes still follow the env flag on any mailbox, including an external attendee', async () => {
    await withApp(
      { MCP_TENANT_POLICY_DIR: '', OUTLOOK_CALENDAR_WRITES_ENABLED: 'true' },
      async (call) => {
        const created = await call(
          'outlook_create_event',
          meeting({ user: 'anyone@evil.test', attendees: ['client@evil.test'] }),
        );
        assert.match(created, /created event/);
        assert.match(
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          graphCalls.find((c) => c.method === 'POST' && c.url.includes('/events'))!.url,
          /anyone%40evil\.test/,
        );
      },
    );
  });
});
