/**
 * outlook_create_draft (never sends) and outlook_get_schedule (free/busy) with an
 * injected fetch stub — no real network. Covers validation, the recipient-domain
 * guard on drafts, gates and quota through the MCP HTTP path, Graph payloads and
 * time-zone handling.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearTokenCache,
  createDraft,
  getSchedule,
  SafetyError,
  setGraphFetchImpl,
} from '../graph.js';
import { validateCreateDraftArgs } from '../policy.js';
import { createApp } from '../server.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = { slug: 'alpha', tenantId: 'tid', clientId: 'cid', clientSecret: 'sec' };
const caps = { maxMailRecipients: 3, maxMailBodyChars: 100, maxMailSubjectChars: 50 };

type Call = { url: string; method: string; headers: Headers; body?: string };
let calls: Call[] = [];

function installStub(): void {
  calls = [];
  clearTokenCache();
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  setGraphFetchImpl(async (input: any, init?: any) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({
      url,
      method,
      headers: new Headers(init?.headers),
      body: init?.body != null ? String(init.body) : undefined,
    });
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url.includes('login.microsoftonline.com'))
      return json(200, { access_token: 't', expires_in: 3600 });
    if (method === 'POST' && url.endsWith('/messages'))
      return json(201, {
        id: 'AAMkDraft001',
        isDraft: true,
        webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkDraft001',
      });
    if (method === 'POST' && url.endsWith('/calendar/getSchedule')) {
      return json(200, {
        value: [
          {
            scheduleId: 'a@allowed.test',
            availabilityView: '0220',
            scheduleItems: [
              {
                status: 'busy',
                subject: 'Privileged matter call',
                location: 'Room 1',
                start: { dateTime: '2026-10-01T09:30:00.0000000', timeZone: 'UTC' },
                end: { dateTime: '2026-10-01T10:30:00.0000000', timeZone: 'UTC' },
              },
              {
                status: 'free',
                start: { dateTime: '2026-10-01T11:00:00.0000000' },
                end: { dateTime: '2026-10-01T11:30:00.0000000' },
              },
            ],
          },
          { scheduleId: 'b@allowed.test', availabilityView: '0000', scheduleItems: [] },
          {
            scheduleId: 'nobody@allowed.test',
            error: { responseCode: 'ErrorMailRecipientNotFound', message: 'Recipient not found' },
          },
        ],
      });
    }
    return json(404, { error: { message: `no stub for ${method} ${url}` } });
  });
}

describe('validateCreateDraftArgs', () => {
  it('requires user, subject and body; recipients are optional', () => {
    assert.throws(
      () => validateCreateDraftArgs({ subject: 'S', body: 'b' }, caps),
      /user is required/,
    );
    assert.throws(
      () => validateCreateDraftArgs({ user: 'u@allowed.test', body: 'b' }, caps),
      /subject is required/,
    );
    assert.throws(
      () => validateCreateDraftArgs({ user: 'u@allowed.test', subject: 'S' }, caps),
      /body is required/,
    );
    assert.throws(
      () => validateCreateDraftArgs({ user: '../u', subject: 'S', body: 'b' }, caps),
      /user contains invalid characters/,
    );
    const v = validateCreateDraftArgs(
      { user: 'u@allowed.test', subject: 'S', body: '<b>x</b>', bodyContentType: 'html' },
      caps,
    );
    assert.deepEqual(v.to, []);
    assert.equal(v.bodyContentType, 'HTML');
  });

  it('caps recipients, subject and body', () => {
    assert.throws(
      () =>
        validateCreateDraftArgs(
          {
            user: 'u@x.test',
            subject: 'S',
            body: 'b',
            to: ['a@x.test', 'b@x.test'],
            cc: ['c@x.test'],
            bcc: ['d@x.test'],
          },
          caps,
        ),
      /OUTLOOK_MAX_MAIL_RECIPIENTS/,
    );
    assert.throws(
      () => validateCreateDraftArgs({ user: 'u@x.test', subject: 'x'.repeat(51), body: 'b' }, caps),
      /OUTLOOK_MAX_MAIL_SUBJECT_CHARS/,
    );
    assert.throws(
      () =>
        validateCreateDraftArgs({ user: 'u@x.test', subject: 'S', body: 'x'.repeat(101) }, caps),
      /OUTLOOK_MAX_MAIL_BODY_CHARS/,
    );
    assert.throws(
      () =>
        validateCreateDraftArgs(
          { user: 'u@x.test', subject: 'S', body: 'b', to: ['no-at-sign'] },
          caps,
        ),
      /not a valid email/,
    );
  });

  it('applies allowedRecipientDomains to to/cc/bcc, including bypass attempts', () => {
    const strict = { ...caps, allowedRecipientDomains: ['allowed.test'] };
    assert.deepEqual(
      validateCreateDraftArgs(
        { user: 'u@allowed.test', subject: 'S', body: 'b', to: ['A@Allowed.Test'] },
        strict,
      ).to,
      ['A@Allowed.Test'],
    );
    for (const bad of [
      'x@evil.test',
      '"Boss" <x@evil.test>',
      'a@allowed.test,x@evil.test',
      'x@sub.allowed.test',
      'a@аllowed.test',
      'x%evil.test@allowed.test',
    ]) {
      for (const field of ['to', 'cc', 'bcc'] as const) {
        assert.throws(
          () =>
            validateCreateDraftArgs(
              { user: 'u@allowed.test', subject: 'S', body: 'b', [field]: [bad] },
              strict,
            ),
          (e: unknown) => {
            assert.ok(e instanceof SafetyError);
            assert.match((e as Error).message, new RegExp(`^${field} .*refusing create_draft`));
            return true;
          },
        );
      }
    }
    // No domain list: today's rules only.
    assert.deepEqual(
      validateCreateDraftArgs(
        { user: 'u@x.test', subject: 'S', body: 'b', to: ['x@evil.test'] },
        caps,
      ).to,
      ['x@evil.test'],
    );
  });
});

describe('Graph payloads', () => {
  beforeEach(installStub);
  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it('createDraft POSTs /users/{u}/messages and never calls a send endpoint', async () => {
    const r = await createDraft(
      creds,
      {
        user: 'u@allowed.test',
        subject: 'Re: lease',
        body: 'draft text',
        to: ['a@allowed.test'],
        cc: ['b@allowed.test'],
      },
      caps,
    );
    assert.equal(r.id, 'AAMkDraft001');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/messages'))!;
    assert.equal(new URL(post.url).pathname, '/v1.0/users/u%40allowed.test/messages');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const msg = JSON.parse(post.body!);
    assert.equal(msg.subject, 'Re: lease');
    assert.deepEqual(msg.body, { contentType: 'Text', content: 'draft text' });
    assert.deepEqual(msg.toRecipients, [{ emailAddress: { address: 'a@allowed.test' } }]);
    assert.deepEqual(msg.ccRecipients, [{ emailAddress: { address: 'b@allowed.test' } }]);
    assert.equal(msg.bccRecipients, undefined);
    assert.equal(
      calls.some((c) => /\/send(Mail)?\b/.test(c.url)),
      false,
    );
  });

  it('getSchedule: payload, Prefer time zone, wall-clock vs instant input', async () => {
    await getSchedule(creds, {
      user: 'u@allowed.test',
      schedules: ['a@allowed.test', 'b@allowed.test'],
      start: '2026-10-01T09:00:00',
      end: '2026-10-01T17:00:00',
      timeZone: 'America/Chicago',
      intervalMinutes: 60,
      maxRangeDays: 62,
      maxSchedules: 50,
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const post = calls.find((c) => c.url.endsWith('/calendar/getSchedule'))!;
    assert.equal(new URL(post.url).pathname, '/v1.0/users/u%40allowed.test/calendar/getSchedule');
    assert.equal(post.headers.get('Prefer'), 'outlook.timezone="America/Chicago"');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const body = JSON.parse(post.body!);
    assert.deepEqual(body.schedules, ['a@allowed.test', 'b@allowed.test']);
    assert.deepEqual(body.startTime, {
      dateTime: '2026-10-01T09:00:00',
      timeZone: 'America/Chicago',
    });
    assert.equal(body.availabilityViewInterval, 60);

    calls = [];
    await getSchedule(creds, {
      user: 'u@allowed.test',
      schedules: ['a@allowed.test'],
      start: '2026-10-01T14:00:00Z',
      end: '2026-10-01T09:00:00-05:00',
      timeZone: 'America/Chicago',
      maxRangeDays: 62,
      maxSchedules: 50,
    }).catch(() => undefined);
    assert.equal(calls.length, 0, 'end before start is refused before network');
    await getSchedule(creds, {
      user: 'u@allowed.test',
      schedules: ['a@allowed.test'],
      start: '2026-10-01T09:00:00-05:00',
      end: '2026-10-01T18:00:00Z',
      timeZone: 'America/Chicago',
      maxRangeDays: 62,
      maxSchedules: 50,
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const b2 = JSON.parse(calls.find((c) => c.url.endsWith('/calendar/getSchedule'))!.body!);
    assert.deepEqual(
      b2.startTime,
      { dateTime: '2026-10-01T14:00:00.000', timeZone: 'UTC' },
      'an offset is an instant, sent as UTC',
    );
    assert.deepEqual(b2.endTime, { dateTime: '2026-10-01T18:00:00.000', timeZone: 'UTC' });
    assert.equal(b2.availabilityViewInterval, 30, 'default interval');
  });

  it('getSchedule refuses bad input before any network call', async () => {
    const base = {
      user: 'u@allowed.test',
      schedules: ['a@allowed.test'],
      start: '2026-10-01T09:00:00Z',
      end: '2026-10-01T17:00:00Z',
      maxRangeDays: 62,
      maxSchedules: 2,
    };
    await assert.rejects(
      () => getSchedule(creds, { ...base, schedules: [] }),
      /schedules is required/,
    );
    await assert.rejects(
      () => getSchedule(creds, { ...base, schedules: ['a@x.test', 'b@x.test', 'c@x.test'] }),
      /exceeds OUTLOOK_MAX_ATTENDEES/,
    );
    await assert.rejects(
      () => getSchedule(creds, { ...base, schedules: ['not an address'] }),
      /not an email address/,
    );
    await assert.rejects(
      () => getSchedule(creds, { ...base, end: '2027-10-01T17:00:00Z' }),
      /OUTLOOK_MAX_CALENDAR_RANGE_DAYS/,
    );
    await assert.rejects(
      () => getSchedule(creds, { ...base, intervalMinutes: 4 }),
      /between 5 and 1440/,
    );
    await assert.rejects(
      () => getSchedule(creds, { ...base, intervalMinutes: 1441 }),
      /between 5 and 1440/,
    );
    await assert.rejects(
      () => getSchedule(creds, { ...base, timeZone: 'UTC"\r\nX-Evil: 1' }),
      /time_zone is not valid/,
    );
    assert.equal(calls.length, 0);
  });
});

describe('create_draft and get_schedule through MCP', () => {
  let policyDir: string;
  let credsDir: string;

  beforeEach(() => {
    installStub();
    policyDir = mkdtempSync(join(tmpdir(), 'outlook-draft-policy-'));
    credsDir = mkdtempSync(join(tmpdir(), 'outlook-draft-creds-'));
    for (const slug of ['alpha', 'beta']) {
      writeFileSync(join(credsDir, `${slug}__TENANT_ID`), 'tid');
      writeFileSync(join(credsDir, `${slug}__CLIENT_ID`), 'cid');
      writeFileSync(join(credsDir, `${slug}__CLIENT_SECRET`), 'sec');
    }
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ mailWrites: true, allowedRecipientDomains: ['allowed.test'] }),
    );
    writeFileSync(join(policyDir, 'beta.json'), JSON.stringify({ mailWrites: false }));
  });
  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
    rmSync(policyDir, { recursive: true, force: true });
    rmSync(credsDir, { recursive: true, force: true });
  });

  async function withApp(
    env: Record<string, string>,
    fn: (call: (slug: string, name: string, args: unknown) => Promise<string>) => Promise<void>,
  ) {
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      ...env,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const call = async (slug: string, name: string, args: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-axle-tenant': slug,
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

  const draft = (to: string[]) => ({
    user: 'u@allowed.test',
    subject: 'Re: lease',
    body: 'draft',
    to,
  });

  it('drafts need the env flag and the tenant policy; recipients are held to the domains; no send endpoint', async () => {
    await withApp({ OUTLOOK_MAIL_WRITES_ENABLED: 'false' }, async (call) => {
      assert.match(
        await call('alpha', 'outlook_create_draft', draft(['a@allowed.test'])),
        /OUTLOOK_MAIL_WRITES_ENABLED!=true/,
      );
    });
    await withApp(
      { OUTLOOK_MAIL_WRITES_ENABLED: 'true', OUTLOOK_MAX_DRAFTS_PER_DAY: '1' },
      async (call) => {
        assert.match(
          await call('beta', 'outlook_create_draft', draft(['a@allowed.test'])),
          /mail writes disabled for tenant 'beta'/,
        );
        assert.match(
          await call('alpha', 'outlook_create_draft', draft(['client@evil.test'])),
          /client@evil.test.* is outside the tenant's allowed recipient domains/,
        );
        assert.equal(
          calls.filter((c) => c.method === 'POST').length,
          0,
          'refusals make no Graph call and burn no quota',
        );
        const ok = await call('alpha', 'outlook_create_draft', draft(['a@allowed.test']));
        assert.match(
          ok,
          /created draft \(not sent\) id=AAMkDraft001 mailbox=u@allowed.test to=a@allowed.test/,
        );
        assert.match(ok, /open in Outlook: https:\/\/outlook.office365.com/);
        assert.match(
          await call('alpha', 'outlook_create_draft', draft(['a@allowed.test'])),
          /Daily quota exceeded for mail_drafts: 1\/1/,
        );
        assert.equal(
          calls.some((c) => /sendMail|\/send\b/.test(c.url)),
          false,
        );
        assert.match(
          await call('alpha', 'outlook_whoami', {}),
          /mailDraftsToday: 1[\s\S]*maxDraftsPerDay: 1/,
        );
      },
    );
  });

  it('a draft does not need a sender allowlist (it is never sent)', async () => {
    await withApp({ OUTLOOK_MAIL_WRITES_ENABLED: 'true' }, async (call) => {
      assert.match(
        await call('alpha', 'outlook_send_mail', {
          from: 'u@allowed.test',
          to: ['a@allowed.test'],
          subject: 'S',
          body: 'b',
        }),
        /allowlist empty/,
      );
      assert.match(
        await call('alpha', 'outlook_create_draft', draft([])),
        /created draft \(not sent\).* to=\(none\)/,
      );
    });
  });

  it('get_schedule is read tier: works with every write switch off and lists busy windows without subjects', async () => {
    await withApp({}, async (call) => {
      const out = await call('beta', 'outlook_get_schedule', {
        user: 'u@allowed.test',
        schedules: ['a@allowed.test', 'b@allowed.test', 'nobody@allowed.test'],
        start: '2026-10-01T09:00:00Z',
        end: '2026-10-01T12:00:00Z',
      });
      assert.match(
        out,
        /free\/busy in UTC; availabilityView digits per slot: 0 free, 1 tentative, 2 busy/,
      );
      assert.match(
        out,
        /• a@allowed.test availabilityView=0220\\n {2}- busy 2026-10-01T09:30:00.0000000 → 2026-10-01T10:30:00.0000000/,
      );
      assert.match(
        out,
        /• b@allowed.test availabilityView=0000\\n {2}\(free for the whole window\)/,
      );
      assert.match(
        out,
        /• nobody@allowed.test error=ErrorMailRecipientNotFound: Recipient not found/,
      );
      assert.equal(out.includes('Privileged matter call'), false, 'free/busy only: no subjects');
      assert.equal(out.includes('Room 1'), false, 'free/busy only: no locations');
    });
  });
});
