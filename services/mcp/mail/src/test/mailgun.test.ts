/**
 * Mailgun client with a mocked fetch (no network): URL, Basic auth from the
 * platform key, form fields and h:* headers, response parsing, error mapping
 * that never leaks the key, and key loading from env / file.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildForm,
  createMailgunFromEnv,
  MailgunClient,
  MailgunError,
  type OutgoingMessage,
} from '../mailgun.js';

const KEY = 'key-00000000000000000000000000000000';
const msg: OutgoingMessage = {
  from: 'Agents <agents@alpha.axle.example.test>',
  to: ['one@example.test', 'two@example.test'],
  cc: ['three@example.test'],
  subject: 'Re: Hello',
  text: 'Body',
  html: '<p>Body</p>',
  inReplyTo: '<in@example.test>',
  references: '<root@example.test> <in@example.test>',
  autoSubmitted: 'auto-replied',
  tenant: 'alpha',
};

function stub(status: number, body: string, capture: { url?: string; init?: RequestInit } = {}) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    capture.url = String(url);
    capture.init = init;
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

describe('buildForm', () => {
  it('emits every Mailgun field, repeatable to, cc, thread headers, loop stamps and tag', () => {
    const f = buildForm(msg);
    assert.equal(f.get('from'), msg.from);
    assert.deepEqual(f.getAll('to'), ['one@example.test', 'two@example.test']);
    assert.deepEqual(f.getAll('cc'), ['three@example.test']);
    assert.equal(f.get('subject'), 'Re: Hello');
    assert.equal(f.get('text'), 'Body');
    assert.equal(f.get('html'), '<p>Body</p>');
    assert.equal(f.get('h:In-Reply-To'), '<in@example.test>');
    assert.equal(f.get('h:References'), '<root@example.test> <in@example.test>');
    assert.equal(f.get('h:X-Axle-Agent-Email'), '1');
    assert.equal(f.get('h:X-Axle-Agent-Tenant'), 'alpha');
    assert.equal(f.get('h:Auto-Submitted'), 'auto-replied');
    assert.equal(f.get('o:tag'), 'axle-mail');
  });
  it('omits optional fields when absent', () => {
    const f = buildForm({
      from: 'a@example.test',
      to: ['b@example.test'],
      subject: 's',
      text: 't',
      autoSubmitted: 'auto-generated',
      tenant: 'beta',
    });
    assert.equal(f.has('cc'), false);
    assert.equal(f.has('html'), false);
    assert.equal(f.has('h:In-Reply-To'), false);
    assert.equal(f.has('h:References'), false);
    assert.equal(f.get('h:Auto-Submitted'), 'auto-generated');
  });
});

describe('MailgunClient.send', () => {
  it('posts urlencoded form to /v3/<domain>/messages with Basic api:<key>', async () => {
    const cap: { url?: string; init?: RequestInit } = {};
    const c = new MailgunClient({
      apiBase: 'https://api.mailgun.net/',
      apiKey: KEY,
      fetchImpl: stub(
        200,
        JSON.stringify({ id: '<x@alpha.axle.example.test>', message: 'Queued. Thank you.' }),
        cap,
      ),
    });
    const r = await c.send('alpha.axle.example.test', msg);
    assert.deepEqual(r, { id: '<x@alpha.axle.example.test>', message: 'Queued. Thank you.' });
    assert.equal(cap.url, 'https://api.mailgun.net/v3/alpha.axle.example.test/messages');
    assert.equal(cap.init?.method, 'POST');
    const h = cap.init?.headers as Record<string, string>;
    assert.equal(h.authorization, `Basic ${Buffer.from(`api:${KEY}`).toString('base64')}`);
    assert.equal(h['content-type'], 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(String(cap.init?.body));
    assert.deepEqual(form.getAll('to'), msg.to);
    assert.equal(form.get('h:X-Axle-Agent-Tenant'), 'alpha');
  });
  it('uses a regional API base', async () => {
    const cap: { url?: string } = {};
    const c = new MailgunClient({
      apiBase: 'https://api.eu.mailgun.net',
      apiKey: KEY,
      fetchImpl: stub(200, '{}', cap),
    });
    await c.send('beta.axle.example.test', msg);
    assert.equal(cap.url, 'https://api.eu.mailgun.net/v3/beta.axle.example.test/messages');
  });
  it('refuses a malformed domain before any request', async () => {
    let called = false;
    const c = new MailgunClient({
      apiBase: 'https://api.mailgun.net',
      apiKey: KEY,
      fetchImpl: (async () => {
        called = true;
        return new Response('{}');
      }) as unknown as typeof fetch,
    });
    await assert.rejects(c.send('bad domain/../x', msg), /invalid sending domain/);
    assert.equal(called, false);
  });
  it('maps 401/404/429/500 to clear messages and never echoes the key or the Basic header', async () => {
    const auth = Buffer.from(`api:${KEY}`).toString('base64');
    const cases: [number, RegExp][] = [
      [401, /rejected the platform API key \(HTTP 401\)/],
      [404, /domain 'alpha\.axle\.example\.test' is not found or not verified/],
      [429, /rate limit reached/],
      [500, /failed HTTP 500/],
    ];
    for (const [status, re] of cases) {
      const c = new MailgunClient({
        apiBase: 'https://api.mailgun.net',
        apiKey: KEY,
        fetchImpl: stub(status, JSON.stringify({ message: `Forbidden for ${KEY} Basic ${auth}` })),
      });
      const e = await c.send('alpha.axle.example.test', msg).catch((x: unknown) => x);
      assert.ok(e instanceof MailgunError);
      assert.equal(e.status, status);
      assert.match(e.message, re);
      assert.equal(e.message.includes(KEY), false, 'key leaked');
      assert.equal(e.message.includes(auth), false, 'basic header leaked');
    }
  });
  it('wraps transport errors without the key', async () => {
    const c = new MailgunClient({
      apiBase: 'https://api.mailgun.net',
      apiKey: KEY,
      fetchImpl: (async () => {
        throw new Error(`ECONNRESET while sending ${KEY}`);
      }) as unknown as typeof fetch,
    });
    const e = await c.send('alpha.axle.example.test', msg).catch((x: unknown) => x);
    assert.ok(e instanceof MailgunError);
    assert.match(e.message, /Mailgun request failed: ECONNRESET/);
    assert.equal(e.message.includes(KEY), false);
  });
  it('never serializes the key', () => {
    const c = new MailgunClient({ apiBase: 'https://api.mailgun.net', apiKey: KEY });
    assert.equal(JSON.stringify(c).includes(KEY), false);
  });
});

describe('createMailgunFromEnv', () => {
  it('returns null (fail closed) when neither MAILGUN_API_KEY nor MAILGUN_API_KEY_FILE yields a key', () => {
    assert.equal(createMailgunFromEnv({}, 'https://api.mailgun.net'), null);
    assert.equal(createMailgunFromEnv({ MAILGUN_API_KEY: '  ' }, 'https://api.mailgun.net'), null);
    assert.equal(
      createMailgunFromEnv({ MAILGUN_API_KEY_FILE: '/nonexistent/key' }, 'https://api.mailgun.net'),
      null,
    );
  });
  it('reads the key from env or from the mounted file', () => {
    assert.ok(
      createMailgunFromEnv({ MAILGUN_API_KEY: KEY }, 'https://api.mailgun.net') instanceof
        MailgunClient,
    );
    const dir = mkdtempSync(join(tmpdir(), 'mailgun-key-'));
    writeFileSync(join(dir, 'key'), `${KEY}\n`);
    assert.ok(
      createMailgunFromEnv(
        { MAILGUN_API_KEY_FILE: join(dir, 'key') },
        'https://api.mailgun.net',
      ) instanceof MailgunClient,
    );
  });
});
