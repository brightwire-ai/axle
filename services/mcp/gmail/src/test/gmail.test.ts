/**
 * Gmail client with a stubbed fetch (no network): search mapping (list -> per-id metadata
 * get with the right headers, clamp, nextPageToken), MIME text extraction (nested
 * multipart, html fallback, entity unescape), truncation flag, attachment metadata only
 * (and the single-attachment fetch with its refusals), thread snippets, profile, error
 * surfacing, and the server-level mailbox gate.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  assertAttachmentSelector,
  collectAttachments,
  extractText,
  type GmailOptions,
  type GmailPart,
  getMessage,
  getProfile,
  getThread,
  search,
  selectAttachment,
  stripHtml,
  toFullMessage,
} from '../gmail.js';
import { clearTokenCache, GoogleApiError } from '../google-auth.js';
import { setFetchImpl } from '../http.js';
import { clampMaxResults, loadGmailPolicy, SafetyError } from '../policy.js';
import { buildMcpServer } from '../server.js';
import type { TenantCreds } from '../tenants.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  dwdGsaEmail: 'alpha-gmail@example-project.iam.gserviceaccount.com',
  mailboxes: ['ops@example.test'],
};
const MAILBOX = 'ops@example.test';
const GMAIL_TOKEN = 'ya29.GMAIL-TOKEN-must-never-appear-in-output-2222222222';
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

const ENV = {
  GCE_METADATA_URL: 'http://metadata.example.test/token',
  GOOGLE_IAMCREDENTIALS_BASE: 'https://iam.example.test/v1',
  GOOGLE_OAUTH_TOKEN_URL: 'https://oauth.example.test/token',
  GMAIL_API_BASE: 'https://gmail.example.test/gmail/v1',
  GMAIL_MAX_RESULTS: '25',
  GMAIL_MAX_BODY_CHARS: '40',
} as NodeJS.ProcessEnv;
const opts: GmailOptions = loadGmailPolicy(ENV);
const cappedOpts: GmailOptions = loadGmailPolicy({
  ...ENV,
  GMAIL_MAX_ATTACHMENT_BYTES: '100',
} as NodeJS.ProcessEnv);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const HEADERS = [
  { name: 'From', value: 'Ada <ada@example.test>' },
  { name: 'To', value: 'ops@example.test' },
  { name: 'Cc', value: 'bob@example.test' },
  { name: 'Subject', value: 'Invoice 42' },
  { name: 'Date', value: 'Mon, 21 Sep 2026 10:00:00 +0000' },
  { name: 'Message-ID', value: '<m42@example.test>' },
  { name: 'In-Reply-To', value: '<m41@example.test>' },
  { name: 'References', value: '<m40@example.test> <m41@example.test>' },
  { name: 'X-Secret-Header', value: 'should not be picked' },
];

const NESTED: GmailPart = {
  mimeType: 'multipart/mixed',
  headers: HEADERS,
  body: { size: 0 },
  parts: [
    {
      mimeType: 'multipart/alternative',
      body: { size: 0 },
      parts: [
        {
          partId: '0.0',
          mimeType: 'text/plain',
          filename: '',
          body: { size: 11, data: b64('Hello plain') },
        },
        {
          partId: '0.1',
          mimeType: 'text/html',
          filename: '',
          body: { size: 30, data: b64('<p>Hello <b>html</b></p>') },
        },
      ],
    },
    {
      partId: '1',
      mimeType: 'application/pdf',
      filename: 'invoice.pdf',
      body: { attachmentId: 'ATT-1', size: 12345 },
    },
    {
      partId: '2',
      mimeType: 'text/plain',
      filename: 'notes.txt',
      body: { attachmentId: 'ATT-2', size: 9, data: b64('attached!') },
    },
  ],
};

const HTML_ONLY: GmailPart = {
  mimeType: 'text/html',
  headers: HEADERS,
  body: {
    size: 60,
    data: b64(
      '<html><head><style>p{}</style></head><body><h1>Hi&nbsp;there</h1><p>Line &amp; one</p><script>evil()</script><p>Line two</p></body></html>',
    ),
  },
};

// Two attachments with the same filename: a {filename} selector is ambiguous.
const DUPES: GmailPart = {
  mimeType: 'multipart/mixed',
  headers: HEADERS,
  body: { size: 0 },
  parts: [
    { partId: '0', mimeType: 'text/plain', filename: '', body: { size: 5, data: b64('body ') } },
    {
      partId: '1',
      mimeType: 'text/plain',
      filename: 'dup.txt',
      body: { attachmentId: 'ATT-3', size: 4 },
    },
    {
      partId: '2',
      mimeType: 'text/plain',
      filename: 'dup.txt',
      body: { attachmentId: 'ATT-4', size: 6 },
    },
  ],
};

describe('pure MIME helpers', () => {
  it('prefers text/plain anywhere in a nested multipart tree and ignores attachment parts', () => {
    assert.deepEqual(extractText(NESTED), { text: 'Hello plain', source: 'text/plain' });
  });
  it('falls back to text/html with tags, scripts and styles stripped and entities unescaped', () => {
    const r = extractText(HTML_ONLY);
    assert.equal(r.source, 'text/html');
    assert.equal(r.text, 'Hi there\nLine & one\nLine two');
    assert.equal(r.text.includes('evil'), false);
  });
  it('uses html when the only text/plain part is empty; none when no text part', () => {
    const p: GmailPart = {
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', body: { data: b64('  ') } },
        { mimeType: 'text/html', body: { data: b64('<i>x</i>') } },
      ],
    };
    assert.deepEqual(extractText(p), { text: 'x', source: 'text/html' });
    assert.deepEqual(
      extractText({ mimeType: 'application/pdf', filename: 'a.pdf', body: { size: 1 } }),
      { text: '', source: 'none' },
    );
    assert.deepEqual(extractText(undefined), { text: '', source: 'none' });
  });
  it('stripHtml handles numeric entities and collapses whitespace', () => {
    assert.equal(stripHtml('a&#65;&#x42;   b<br>c'), 'aAB b\nc');
  });
  it('collects attachment metadata only (filename, mimeType, size), never data or attachmentId', () => {
    const atts = collectAttachments(NESTED);
    assert.deepEqual(atts, [
      { filename: 'invoice.pdf', mimeType: 'application/pdf', size: 12345 },
      { filename: 'notes.txt', mimeType: 'text/plain', size: 9 },
    ]);
    assert.equal(JSON.stringify(atts).includes('ATT-1'), false);
  });
  it('toFullMessage picks the message headers, caps text and flags truncation', () => {
    const long = {
      id: 'm1',
      threadId: 't1',
      labelIds: ['INBOX'],
      snippet: 's',
      payload: { mimeType: 'text/plain', headers: HEADERS, body: { data: b64('x'.repeat(100)) } },
    };
    const full = toFullMessage(long, 40);
    assert.equal(full.text.length, 40);
    assert.equal(full.textTruncated, true);
    assert.equal(full.textSource, 'text/plain');
    assert.deepEqual(Object.keys(full.headers).sort(), [
      'Cc',
      'Date',
      'From',
      'In-Reply-To',
      'Message-Id',
      'References',
      'Subject',
      'To',
    ]);
    assert.equal(full.headers['Message-Id'], '<m42@example.test>');
    assert.equal(JSON.stringify(full).includes('X-Secret-Header'), false);
    const short = toFullMessage(
      { ...long, payload: { ...long.payload, body: { data: b64('short') } } },
      40,
    );
    assert.equal(short.textTruncated, false);
    assert.equal(short.text, 'short');
  });
  it('clampMaxResults respects the cap', () => {
    assert.equal(clampMaxResults(undefined, 50), 20);
    assert.equal(clampMaxResults(undefined, 10), 10);
    assert.equal(clampMaxResults(999, 50), 50);
    assert.equal(clampMaxResults(0, 50), 1);
    assert.equal(clampMaxResults(7, 50), 7);
  });
  it('GMAIL_MAX_ATTACHMENT_BYTES defaults to 8 MiB and is overridable', () => {
    assert.equal(loadGmailPolicy({} as NodeJS.ProcessEnv).maxAttachmentBytes, 8 * 1024 * 1024);
    assert.equal(cappedOpts.maxAttachmentBytes, 100);
  });
  it('selectAttachment: filename must match exactly one part; index must be in range', () => {
    const one = (p: GmailPart, s: { filename?: string; index?: number }) => selectAttachment(p, s);
    assert.equal(one(NESTED, { filename: 'notes.txt' }).filename, 'notes.txt');
    assert.equal(one(NESTED, { index: 0 }).filename, 'invoice.pdf');
    assert.equal(one(NESTED, { index: 1 }).filename, 'notes.txt');
    assert.throws(() => one(NESTED, { filename: 'nope.pdf' }), /no attachment named 'nope.pdf'/);
    assert.throws(() => one(DUPES, { filename: 'dup.txt' }), /2 attachments are named 'dup.txt'/);
    assert.throws(() => one(NESTED, { index: 5 }), /out of range \(0-1\)/);
    assert.throws(
      () =>
        one({ mimeType: 'text/plain', headers: HEADERS, body: { data: b64('x') } }, { index: 0 }),
      /the message has no attachments/,
    );
  });
  it('assertAttachmentSelector: exactly one of filename or index', () => {
    assert.doesNotThrow(() => assertAttachmentSelector({ filename: 'a.pdf' }));
    assert.doesNotThrow(() => assertAttachmentSelector({ index: 0 }));
    assert.throws(() => assertAttachmentSelector({}), /exactly one/);
    assert.throws(() => assertAttachmentSelector({ filename: 'a.pdf', index: 0 }), /exactly one/);
    assert.throws(() => assertAttachmentSelector({ filename: '  ' }), /exactly one/);
  });
});

describe('gmail client (stubbed fetch)', () => {
  const calls: { url: string; auth?: string }[] = [];
  let listStatus = 200;
  let messageStatus = 200;

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    listStatus = 200;
    messageStatus = 200;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, auth: headers.Authorization ?? headers.authorization });
      if (url.includes('metadata.example.test'))
        return json(200, {
          access_token: 'ya29.META-3333333333333333333333333333',
          expires_in: 3599,
        });
      if (url.includes('iam.example.test'))
        return json(200, { signedJwt: 'eyJhbGciOiJSUzI1NiJ9.eyJmYWtlIjoidHJ1ZSJ9.c2lnbmF0dXJl' }); // gitleaks:allow
      if (url.includes('oauth.example.test'))
        return json(200, { access_token: GMAIL_TOKEN, expires_in: 3599 });
      if (!url.startsWith('https://gmail.example.test/gmail/v1/users/me/'))
        return json(404, { error: `no stub for ${url}` });
      assert.equal(
        headers.Authorization,
        `Bearer ${GMAIL_TOKEN}`,
        'gmail calls carry the exchanged token',
      );
      const u = new URL(url);
      const path = u.pathname.replace('/gmail/v1/users/me', '');
      if (path === '/messages') {
        if (listStatus !== 200)
          return json(listStatus, {
            error: {
              code: listStatus,
              message: 'Request had insufficient authentication scopes.',
              status: 'PERMISSION_DENIED',
            },
          });
        return json(200, {
          messages: [
            { id: 'm1', threadId: 't1' },
            { id: 'm2', threadId: 't1' },
            { id: 'm3', threadId: 't3' },
          ],
          nextPageToken: 'NEXT-1',
          resultSizeEstimate: 3,
        });
      }
      const mm = /^\/messages\/([^/]+)$/.exec(path);
      if (mm) {
        if (messageStatus !== 200)
          return json(messageStatus, {
            error: { code: messageStatus, message: 'Requested entity was not found.' },
          });
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const id = decodeURIComponent(mm[1]!);
        if (u.searchParams.get('format') === 'metadata') {
          return json(200, {
            id,
            threadId: id === 'm3' ? 't3' : 't1',
            labelIds: ['INBOX', 'UNREAD'],
            // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
            snippet: `snippet ${id} ` + 'y'.repeat(300),
            payload: { mimeType: 'multipart/mixed', headers: HEADERS },
          });
        }
        return json(200, {
          id,
          threadId: 't1',
          labelIds: ['INBOX'],
          snippet: 'snip',
          internalDate: '1790000000000',
          payload: id === 'm4' ? DUPES : NESTED,
        });
      }
      const am = /^\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
      if (am) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const attId = decodeURIComponent(am[2]!);
        if (attId === 'ATT-1')
          return json(200, { size: 12345, data: b64('plain pdf bytes not-a-jwt') });
        if (attId === 'ATT-3') return json(200, { size: 4, data: b64('one ') });
        return json(404, { error: { code: 404, message: 'Attachment not found.' } });
      }
      const tm = /^\/threads\/([^/]+)$/.exec(path);
      if (tm) {
        return json(200, {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          id: decodeURIComponent(tm[1]!),
          messages: [
            { id: 'm1', threadId: 't1', labelIds: ['INBOX'], snippet: 'snip1', payload: NESTED },
            {
              id: 'm2',
              threadId: 't1',
              labelIds: ['SENT'],
              snippet: 'snip2',
              payload: {
                mimeType: 'text/plain',
                headers: HEADERS,
                body: { data: b64('z'.repeat(700)) },
              },
            },
            {
              id: 'm3',
              threadId: 't1',
              labelIds: [],
              snippet: 'only snippet',
              payload: {
                mimeType: 'application/pdf',
                filename: 'x.pdf',
                headers: HEADERS,
                body: { size: 3 },
              },
            },
          ],
        });
      }
      if (path === '/profile')
        return json(200, {
          emailAddress: MAILBOX,
          messagesTotal: 1234,
          threadsTotal: 567,
          historyId: '8910',
          extra: 'dropped',
        });
      return json(404, { error: `no stub for ${path}` });
    });
  });
  afterEach(() => {
    setFetchImpl(null);
    clearTokenCache();
  });

  it('search: list with q/maxResults/pageToken, then metadata get per id with the six headers; maps rows and nextPageToken', async () => {
    const r = await search(
      creds,
      MAILBOX,
      { q: 'from:ada@example.test newer_than:7d', maxResults: 999, pageToken: 'PREV' },
      opts,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const list = calls.find((c) => /\/messages\?/.test(c.url))!;
    const lu = new URL(list.url);
    assert.equal(lu.searchParams.get('q'), 'from:ada@example.test newer_than:7d');
    assert.equal(lu.searchParams.get('maxResults'), '25', 'clamped to GMAIL_MAX_RESULTS');
    assert.equal(lu.searchParams.get('pageToken'), 'PREV');
    const gets = calls.filter((c) => /\/messages\/m\d\?/.test(c.url));
    assert.equal(gets.length, 3);
    for (const g of gets) {
      const gu = new URL(g.url);
      assert.equal(gu.searchParams.get('format'), 'metadata');
      assert.deepEqual(gu.searchParams.getAll('metadataHeaders'), [
        'From',
        'To',
        'Cc',
        'Subject',
        'Date',
        'Message-Id',
      ]);
    }
    assert.equal(r.mailbox, MAILBOX);
    assert.equal(r.nextPageToken, 'NEXT-1');
    assert.equal(r.resultSizeEstimate, 3);
    assert.equal(r.messages.length, 3);
    assert.deepEqual(
      r.messages.map((m) => m.id),
      ['m1', 'm2', 'm3'],
      'order preserved',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const m = r.messages[0]!;
    assert.equal(m.threadId, 't1');
    assert.equal(m.from, 'Ada <ada@example.test>');
    assert.equal(m.to, MAILBOX);
    assert.equal(m.cc, 'bob@example.test');
    assert.equal(m.subject, 'Invoice 42');
    assert.equal(m.date, 'Mon, 21 Sep 2026 10:00:00 +0000');
    assert.equal(m.messageId, '<m42@example.test>');
    assert.deepEqual(m.labelIds, ['INBOX', 'UNREAD']);
    assert.equal(m.snippet.length, 200);
    // One auth chain for the whole search (token cached per mailbox).
    assert.equal(calls.filter((c) => c.url.includes('iam.example.test')).length, 1);
  });

  it('getMessage: format=full, nested MIME -> plain text, truncated at GMAIL_MAX_BODY_CHARS, attachments metadata only', async () => {
    const m = await getMessage(creds, MAILBOX, 'm1', opts);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(calls.at(-1)!.url, /\/messages\/m1\?format=full$/);
    assert.equal('data' in m, false, 'without attachment there is no data field');
    if (!('data' in m)) {
      assert.equal(m.id, 'm1');
      assert.equal(m.text, 'Hello plain');
      assert.equal(m.textSource, 'text/plain');
      assert.equal(m.textTruncated, false);
      assert.equal(m.headers['In-Reply-To'], '<m41@example.test>');
      // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
      assert.equal(m.headers['References'], '<m40@example.test> <m41@example.test>');
      assert.deepEqual(
        m.attachments.map((a: { filename: string }) => a.filename),
        ['invoice.pdf', 'notes.txt'],
      );
      assert.equal(
        JSON.stringify(m).includes('attached!'),
        false,
        'attachment content never returned',
      );
      assert.equal(JSON.stringify(m).includes(GMAIL_TOKEN), false);
    }
  });

  it("getMessage with attachment: one attachment's base64 (inline data, or users.messages.attachments.get)", async () => {
    // Inline bytes in format=full: no attachments.get call.
    const inline = await getMessage(creds, MAILBOX, 'm1', opts, { filename: 'notes.txt' });
    assert.equal('text' in inline, false, 'the attachment response is not a message body');
    if ('data' in inline) {
      assert.equal(inline.id, 'm1');
      assert.equal(inline.filename, 'notes.txt');
      assert.equal(inline.mimeType, 'text/plain');
      assert.equal(inline.size, 9);
      assert.equal(Buffer.from(inline.data, 'base64').toString('utf8'), 'attached!');
    }
    assert.equal(
      calls.filter((c: { url: string }) => /\/attachments\//.test(c.url)).length,
      0,
      'inline attachment bytes need no extra call',
    );

    // attachmentId content via users.messages.attachments.get, selected by index.
    const fetched = await getMessage(creds, MAILBOX, 'm1', opts, { index: 0 });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(calls.at(-1)!.url, /\/messages\/m1\/attachments\/ATT-1$/);
    if ('data' in fetched) {
      assert.equal(fetched.filename, 'invoice.pdf');
      assert.equal(fetched.mimeType, 'application/pdf');
      assert.equal(
        Buffer.from(fetched.data, 'base64').toString('utf8'),
        'plain pdf bytes not-a-jwt',
      );
    }
  });

  it('getMessage with attachment refusals: no match, two matches, bad index, both/neither selector, over-cap', async () => {
    await assert.rejects(
      () => getMessage(creds, MAILBOX, 'm1', opts, { filename: 'nope.pdf' }),
      SafetyError,
    );
    await assert.rejects(
      () => getMessage(creds, MAILBOX, 'm4', opts, { filename: 'dup.txt' }),
      (e: unknown) =>
        e instanceof SafetyError && /2 attachments are named 'dup.txt'/.test(e.message),
    );
    await assert.rejects(() => getMessage(creds, MAILBOX, 'm1', opts, { index: 5 }), SafetyError);
    // Both or neither of filename/index: refused before any Google call.
    const before = calls.length;
    await assert.rejects(
      () => getMessage(creds, MAILBOX, 'm1', opts, { filename: 'invoice.pdf', index: 0 }),
      SafetyError,
    );
    await assert.rejects(() => getMessage(creds, MAILBOX, 'm1', opts, {}), SafetyError);
    assert.equal(calls.length, before, 'selector validation happens before the message fetch');
    // Over GMAIL_MAX_ATTACHMENT_BYTES: refused on the declared size, before attachments.get.
    await assert.rejects(
      () => getMessage(creds, MAILBOX, 'm1', cappedOpts, { index: 0 }),
      (e: unknown) =>
        e instanceof SafetyError && /over GMAIL_MAX_ATTACHMENT_BYTES \(100\)/.test(e.message),
    );
    assert.equal(
      calls.filter((c: { url: string }) => /\/attachments\//.test(c.url)).length,
      0,
      'no attachment content fetched for an over-cap attachment',
    );
  });

  it('getMessage / getThread refuse malformed ids before any network call', async () => {
    await assert.rejects(() => getMessage(creds, MAILBOX, '../profile', opts), SafetyError);
    await assert.rejects(() => getThread(creds, MAILBOX, '', opts), SafetyError);
    assert.equal(calls.length, 0);
  });

  it('getThread: compact messages with headers and a 500-char text snippet (falls back to Gmail snippet)', async () => {
    const t = await getThread(creds, MAILBOX, 't1', opts);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(calls.at(-1)!.url, /\/threads\/t1\?format=full$/);
    assert.equal(t.threadId, 't1');
    assert.equal(t.messageCount, 3);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(t.messages[0]!.snippet, 'Hello plain');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(t.messages[0]!.attachments, 2);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(t.messages[0]!.headers.Subject, 'Invoice 42');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(t.messages[1]!.snippet.length, 500);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(t.messages[2]!.snippet, 'only snippet');
    assert.equal(JSON.stringify(t).includes('attached!'), false);
  });

  it('getProfile returns only the four profile fields', async () => {
    assert.deepEqual(await getProfile(creds, MAILBOX, opts), {
      emailAddress: MAILBOX,
      messagesTotal: 1234,
      threadsTotal: 567,
      historyId: '8910',
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(calls.at(-1)!.url, /\/users\/me\/profile$/);
  });

  it('Gmail errors surface the HTTP status and message, never the bearer', async () => {
    listStatus = 403;
    await assert.rejects(
      () => search(creds, MAILBOX, { q: 'x' }, opts),
      (e: unknown) =>
        e instanceof GoogleApiError &&
        e.status === 403 &&
        /Gmail GET \/messages failed HTTP 403: .*insufficient authentication scopes/.test(
          e.message,
        ) &&
        !e.message.includes(GMAIL_TOKEN),
    );
    messageStatus = 404;
    await assert.rejects(
      () => getMessage(creds, MAILBOX, 'nope', opts),
      (e: unknown) => e instanceof GoogleApiError && e.status === 404,
    );
  });

  it('server tools: mailbox outside the allowlist is refused with no Google call; allowed mailbox flows through', async () => {
    const resolver = new TenantResolver(
      new EnvCredSource({
        GMAIL__ALPHA__DWD_GSA_EMAIL: creds.dwdGsaEmail,
        GMAIL__ALPHA__MAILBOXES: MAILBOX,
      } as NodeJS.ProcessEnv),
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const mcp = buildMcpServer('alpha', resolver, opts) as any;
    const tools = mcp._registeredTools;
    const refused = await tools.gmail_search.handler({ mailbox: 'ceo@example.test', q: 'x' });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /not on tenant 'alpha' Gmail allowlist/);
    assert.equal(calls.length, 0, 'refused before any network call');

    // The attachment path is gated the same way: no Google call for an off-list mailbox.
    const attRefused = await tools.gmail_get_message.handler({
      mailbox: 'ceo@example.test',
      id: 'm1',
      attachment: { index: 0 },
    });
    assert.equal(attRefused.isError, true);
    assert.match(attRefused.content[0].text, /not on tenant 'alpha' Gmail allowlist/);
    assert.equal(calls.length, 0, 'attachment fetch also refused before any network call');

    const okRes = await tools.gmail_get_profile.handler({ mailbox: 'OPS@example.test' });
    assert.equal(okRes.isError, undefined);
    const body = JSON.parse(okRes.content[0].text);
    assert.equal(body.emailAddress, MAILBOX);
    assert.equal(okRes.content[0].text.includes(GMAIL_TOKEN), false);

    const att = await tools.gmail_get_message.handler({
      mailbox: MAILBOX,
      id: 'm1',
      attachment: { filename: 'notes.txt' },
    });
    assert.equal(att.isError, undefined, att.content[0].text);
    const attBody = JSON.parse(att.content[0].text);
    assert.equal(attBody.filename, 'notes.txt');
    assert.equal(Buffer.from(attBody.data, 'base64').toString('utf8'), 'attached!');
    assert.equal(
      'text' in attBody,
      false,
      'the attachment response carries data, not the message body',
    );
    assert.equal(att.content[0].text.includes(GMAIL_TOKEN), false);

    const status = JSON.parse((await tools.gmail_status.handler({})).content[0].text);
    assert.equal(status.configured, true);
    assert.equal(status.mailboxCount, 1);
    assert.equal(status.dwdServiceAccount, creds.dwdGsaEmail);
    assert.equal('mailboxes' in status, false, 'status reports a count, not the list');
    assert.deepEqual(status.scopes, ['https://www.googleapis.com/auth/gmail.readonly']);

    const list = JSON.parse((await tools.gmail_list_mailboxes.handler({})).content[0].text);
    assert.deepEqual(list.mailboxes, [MAILBOX]);

    const searchRes = await tools.gmail_search.handler({
      mailbox: MAILBOX,
      q: 'invoice',
      maxResults: 2,
    });
    const sr = JSON.parse(searchRes.content[0].text);
    assert.equal(sr.nextPageToken, 'NEXT-1', 'paging token is data, not a secret');
    assert.equal(sr.messages[0].messageId, '<m42@example.test>');
  });
});
