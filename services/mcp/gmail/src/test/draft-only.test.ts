/**
 * Gmail drafts only (hub request 5af2bd62): gmail_create_draft / gmail_update_draft call
 * users.drafts.create / users.drafts.update and nothing else; they need the tenant policy mailDrafts
 * (and draftMailboxes when set) plus the allowlist; the draft token asks for gmail.compose only while the
 * read token keeps gmail.readonly; and no source file contains a send/modify Gmail endpoint.
 * Reply drafts (support request e43aa2da): optional source_thread_id + source_message_id resolve the
 * source message on the read-only token, must match its thread, and put a derived In-Reply-To /
 * deduplicated References plus message.threadId in the draft payload; unthreaded calls are unchanged.
 * Stubbed fetch, no network.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildRawMessage,
  buildThreading,
  createDraft,
  MAX_REFERENCE_IDS,
  parseReferences,
  updateDraft,
  validateDraftArgs,
  validateMsgId,
} from '../drafts.js';
import { clearTokenCache } from '../google-auth.js';
import { setFetchImpl } from '../http.js';
import { loadGmailPolicy, parseDraftScopes, SIGNATURE_SCOPE } from '../policy.js';
import { createApp, TOOL_NAMES } from '../server.js';
import { DirTenantPolicySource, draftsGate, parseTenantPolicy } from '../tenant-policy.js';
import type { TenantCreds } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const creds: TenantCreds = {
  slug: 'alpha',
  dwdGsaEmail: 'alpha-gmail@example-project.iam.gserviceaccount.com',
  mailboxes: ['owner@example.test', 'ops@example.test'],
};
const MAILBOX = 'owner@example.test';
const COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
const READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
const ENDPOINTS = {
  GCE_METADATA_URL: 'http://metadata.example.test/token',
  GOOGLE_IAMCREDENTIALS_BASE: 'https://iam.example.test/v1',
  GOOGLE_OAUTH_TOKEN_URL: 'https://oauth.example.test/token',
  GMAIL_API_BASE: 'https://gmail.example.test/gmail/v1',
};
const opts = loadGmailPolicy({
  ...ENDPOINTS,
  GMAIL_MAX_DRAFT_RECIPIENTS: '3',
  GMAIL_MAX_DRAFT_BODY_CHARS: '200',
} as NodeJS.ProcessEnv);

/**
 * Any Gmail call that sends, imports, inserts, modifies, labels or deletes. A per-message call is
 * only ever a read-only GET (source resolution for reply drafts); a non-GET /messages call would be
 * a send or write and is forbidden.
 */
const FORBIDDEN =
  /\/(send|import|insert|modify|batchModify|batchDelete|trash|untrash|labels)(\b|$)|\/drafts\/[^/?]+\/send/;
const forbiddenCall = (c: Call) =>
  FORBIDDEN.test(new URL(c.url).pathname) ||
  (c.method !== 'GET' && /\/messages(\/|$)/.test(new URL(c.url).pathname)) ||
  (c.method === 'DELETE' &&
    !/^\/gmail\/v1\/users\/me\/drafts\/[^/]+$/.test(new URL(c.url).pathname));

type Call = { url: string; method: string; body?: string; scope?: string };
let calls: Call[] = [];
let aliases: unknown[] = [];
let settingsStatus = 200;
let denySettingsToken = false;
let signingScope = '';
/** What GET users/me/messages/{id} (format=metadata) returns: the message a reply draft answers. */
let sourceMessage: unknown;

function installStub(): void {
  calls = [];
  aliases = [];
  settingsStatus = 200;
  denySettingsToken = false;
  signingScope = '';
  sourceMessage = null;
  clearTokenCache();
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  setFetchImpl(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let scope: string | undefined;
    if (url.includes('iam.example.test')) {
      scope = JSON.parse(JSON.parse(String(init.body)).payload).scope;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      signingScope = scope!;
    }
    calls.push({ url, method, body: init?.body != null ? String(init.body) : undefined, scope });
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url.includes('metadata.example.test'))
      return json(200, {
        access_token: 'ya29.META-3333333333333333333333333333',
        expires_in: 3599,
      });
    if (url.includes('iam.example.test'))
      return json(200, { signedJwt: 'eyJhbGciOiJSUzI1NiJ9.eyJmYWtlIjoidHJ1ZSJ9.c2lnbmF0dXJl' }); // gitleaks:allow
    if (url.includes('oauth.example.test') && denySettingsToken && signingScope === SIGNATURE_SCOPE)
      return json(400, { error: 'unauthorized_client' });
    if (url.endsWith('/settings/sendAs')) return json(settingsStatus, { sendAs: aliases });
    if (url.includes('oauth.example.test'))
      return json(200, {
        access_token: 'ya29.DRAFT-TOKEN-4444444444444444444444',
        expires_in: 3599,
      });
    const path = new URL(url).pathname;
    if (method === 'GET' && /^\/gmail\/v1\/users\/me\/messages\/[^/]+$/.test(path))
      return json(200, sourceMessage ?? {});
    if (method === 'POST' && path === '/gmail/v1/users/me/drafts') {
      const body = JSON.parse(String(init.body ?? '{}')) as { message?: { threadId?: string } };
      return json(200, {
        id: 'r-123',
        message: {
          id: '18f0a1',
          threadId: body?.message?.threadId ?? '18f0a1',
          labelIds: ['DRAFT'],
        },
      });
    }
    if (method === 'PUT' && /^\/gmail\/v1\/users\/me\/drafts\/[^/]+$/.test(path)) {
      const body = JSON.parse(String(init.body ?? '{}')) as { message?: { threadId?: string } };
      return json(200, {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        id: decodeURIComponent(path.split('/').pop()!),
        message: { id: '18f0a2', threadId: body?.message?.threadId ?? '18f0a1' },
      });
    }
    return json(404, { error: `no stub for ${method} ${url}` });
  });
}

function decodeRaw(raw: string): string {
  return Buffer.from(raw, 'base64url').toString('utf8');
}

/** Decode each MIME alternative independently, including folded base64. */
function mimeBodies(raw: string): { text?: string; html?: string } {
  const mime = decodeRaw(raw);
  const result: { text?: string; html?: string } = {};
  for (const m of mime.matchAll(
    /Content-Type: text\/(plain|html);[^\r]+\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]*)/g,
  )) {
    result[m[1] === 'plain' ? 'text' : 'html'] = Buffer.from(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      m[2]!.replace(/\s/g, ''),
      'base64',
    ).toString('utf8');
  }
  return result;
}

function lastDraftBodies() {
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const call = calls
    .filter((c) => (c.method === 'POST' && c.url.endsWith('/drafts')) || c.method === 'PUT')
    .at(-1)!;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return mimeBodies(JSON.parse(call.body!).message.raw);
}

describe('draft scope and validation', () => {
  it('the draft token accepts gmail.compose only; the read token stays read-only', () => {
    assert.deepEqual(parseDraftScopes(undefined), [COMPOSE]);
    for (const bad of [
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/gmail.modify',
      'https://mail.google.com/',
      `${COMPOSE} https://www.googleapis.com/auth/gmail.send`,
    ]) {
      assert.throws(() => parseDraftScopes(bad), /drafts only accept/);
      assert.throws(
        () => createApp({ GMAIL_DRAFT_SCOPES: bad } as NodeJS.ProcessEnv),
        /drafts only accept/,
      );
    }
    assert.throws(
      () => createApp({ GMAIL_SCOPES: COMPOSE } as NodeJS.ProcessEnv),
      /read-only by design/,
      'compose can never ride on the read token',
    );
    assert.deepEqual(opts.scopes, [READONLY]);
  });

  it('validates addresses, subject, body and caps before any call', () => {
    assert.throws(() => validateDraftArgs({ body: 'b' }, opts), /subject is required/);
    assert.throws(() => validateDraftArgs({ subject: 'S' }, opts), /body is required/);
    assert.throws(
      () => validateDraftArgs({ subject: 'S\r\nBcc: x@evil.test', body: 'b' }, opts),
      /single line/,
    );
    for (const bad of [
      '"Boss" <x@evil.test>',
      'a@example.test,b@evil.test',
      'a@example.test\r\nBcc: x@evil.test',
      'no-at',
    ]) {
      assert.throws(
        () => validateDraftArgs({ subject: 'S', body: 'b', to: [bad] }, opts),
        /not one plain email address/,
      );
    }
    assert.throws(
      () =>
        validateDraftArgs(
          {
            subject: 'S',
            body: 'b',
            to: ['a@x.test', 'b@x.test'],
            cc: ['c@x.test'],
            bcc: ['d@x.test'],
          },
          opts,
        ),
      /GMAIL_MAX_DRAFT_RECIPIENTS/,
    );
    assert.throws(
      () => validateDraftArgs({ subject: 'S', body: 'x'.repeat(201) }, opts),
      /GMAIL_MAX_DRAFT_BODY_CHARS/,
    );
    assert.deepEqual(
      validateDraftArgs({ subject: 'S', body: 'b' }, opts).to,
      [],
      'recipients are optional',
    );
  });

  it('builds an RFC 5322 draft from the mailbox with encoded subject and base64 body', () => {
    const raw = buildRawMessage(
      MAILBOX,
      validateDraftArgs(
        {
          subject: 'Propuesta — revisión',
          body: 'Hola\nmundo',
          to: ['a@example.test'],
          cc: ['c@example.test'],
          bodyContentType: 'html',
        },
        opts,
      ),
    );
    const text = decodeRaw(raw);
    assert.match(
      text,
      /^From: owner@example\.test\r\nTo: a@example\.test\r\nCc: c@example\.test\r\nSubject: =\?UTF-8\?B\?/,
    );
    assert.match(
      text,
      /Content-Type: text\/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n/,
    );
    assert.deepEqual(mimeBodies(raw), { text: 'Hola mundo', html: 'Hola\nmundo' });
    assert.doesNotMatch(
      text,
      /In-Reply-To|References/,
      'an unthreaded draft carries no threading headers',
    );
  });

  it('derives a deduplicated References chain and rejects malformed message ids (injection-safe)', () => {
    const t = buildThreading(
      '18c0a0',
      '<orig-1@example.test>',
      '<older-2@example.test>\r\n\t<orig-1@example.test> <older-1@example.test>',
    );
    assert.deepEqual(t, {
      threadId: '18c0a0',
      inReplyTo: '<orig-1@example.test>',
      references: ['<older-2@example.test>', '<orig-1@example.test>', '<older-1@example.test>'],
    });
    assert.equal(
      buildThreading('t', '<only@example.test>', '').references.length,
      1,
      'a source without References starts a chain from its own Message-Id',
    );
    assert.equal(
      validateMsgId('  <ok@example.test>\t', 'f'),
      '<ok@example.test>',
      'surrounding whitespace is trimmed',
    );
    assert.equal(
      validateMsgId('<a@x>', 'source Message-Id'),
      '<a@x>',
      'a single-label domain is a valid RFC 5322 msg-id and cannot inject a header',
    );
    for (const bad of [
      '',
      'orig-1@example.test',
      '<a@x@test> <b@y.test>',
      '<a@x.test>\r\nBcc: x@evil.test',
      '< a@x.test>',
      'x'.repeat(501),
      '<a@x@y.test>',
    ]) {
      assert.throws(
        () => validateMsgId(bad, 'source Message-Id'),
        /empty or longer|not a well-formed/,
        bad,
      );
    }
    assert.throws(
      () => parseReferences('<a@x.test> b@y.test'),
      /source References is not a well-formed/,
    );
    const many = Array.from(
      { length: MAX_REFERENCE_IDS + 1 },
      (_, i) => `<m-${i}@example.test>`,
    ).join(' ');
    assert.throws(
      () => buildThreading('18c0a0', '<orig-1@example.test>', many),
      new RegExp(`over the cap of ${MAX_REFERENCE_IDS}`),
    );
  });
});

describe('tenant policy gate', () => {
  it('mailDrafts is an opt-in; draftMailboxes narrows; invalid or unknown keys fail closed', () => {
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      draftsGate({ state: 'none', source: 'none', policy: {} }, 'alpha', MAILBOX, 'create_draft')!,
      /mailDrafts is a tenant opt-in/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      draftsGate(
        { state: 'missing', source: '/p/alpha.json', policy: {} },
        'alpha',
        MAILBOX,
        'create_draft',
      )!,
      /no tenant policy for 'alpha'/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      draftsGate(
        { state: 'loaded', source: '/p/alpha.json', policy: { mailDrafts: false } },
        'alpha',
        MAILBOX,
        'update_draft',
      )!,
      /mailDrafts is not true/,
    );
    assert.equal(
      draftsGate(
        { state: 'loaded', source: '/p', policy: { mailDrafts: true } },
        'alpha',
        MAILBOX,
        'create_draft',
      ),
      null,
    );
    assert.equal(
      draftsGate(
        { state: 'loaded', source: '/p', policy: { mailDrafts: true, draftMailboxes: [MAILBOX] } },
        'alpha',
        MAILBOX,
        'create_draft',
      ),
      null,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      draftsGate(
        { state: 'loaded', source: '/p', policy: { mailDrafts: true, draftMailboxes: [MAILBOX] } },
        'alpha',
        'ops@example.test',
        'create_draft',
      )!,
      /not in tenant 'alpha' draftMailboxes/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      draftsGate(
        { state: 'invalid', source: '/p', policy: {}, error: 'x' },
        'alpha',
        MAILBOX,
        'create_draft',
      )!,
      /fail closed/,
    );
    assert.throws(
      () => parseTenantPolicy({ mailDrafts: true, mailSend: true }),
      /mailSend must be a JSON object/,
    );
    assert.throws(
      () => parseTenantPolicy({ mailDrafts: true, unknownKey: true }),
      /unknown key\(s\) unknownKey/,
    );
    assert.throws(() => parseTenantPolicy({ mailDrafts: 'true' }), /boolean/);
    assert.throws(
      () => parseTenantPolicy({ draftMailboxes: ['Boss <b@x.test>'] }),
      /not a plain address/,
    );
    assert.deepEqual(
      parseTenantPolicy({ mailDrafts: true, draftMailboxes: ['Owner@Example.test'] }),
      { mailDrafts: true, draftMailboxes: ['owner@example.test'] },
    );
  });
});

describe('Google calls', () => {
  beforeEach(installStub);
  afterEach(() => {
    setFetchImpl(null);
    clearTokenCache();
  });

  it('create: one POST users/me/drafts with a compose-only token; update: one PUT users/me/drafts/{id}', async () => {
    const c = await createDraft(
      creds,
      MAILBOX,
      { subject: 'S', body: 'b', to: ['a@example.test'], includeSignature: false },
      opts,
    );
    assert.equal(c.draftId, 'r-123');
    const u = await updateDraft(
      creds,
      MAILBOX,
      'r-123',
      { subject: 'S2', body: 'b2', includeSignature: false },
      opts,
    );
    assert.equal(u.draftId, 'r-123');
    const gmail = calls.filter((x) => x.url.startsWith('https://gmail.example.test/'));
    assert.deepEqual(
      gmail.map((x) => `${x.method} ${new URL(x.url).pathname}`),
      ['POST /gmail/v1/users/me/drafts', 'PUT /gmail/v1/users/me/drafts/r-123'],
    );
    assert.deepEqual(
      calls.filter((x) => x.scope).map((x) => x.scope),
      [COMPOSE],
      'the draft token is compose only (cached for the update)',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const sentRaw = JSON.parse(gmail[0]!.body!).message.raw;
    assert.match(decodeRaw(sentRaw), /^From: owner@example\.test\r\nTo: a@example\.test\r\n/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(JSON.parse(gmail[1]!.body!).id, 'r-123');
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      'threadId' in JSON.parse(gmail[0]!.body!).message,
      false,
      'unthreaded drafts keep the legacy payload',
    );
    assert.equal(
      calls.some((x) => forbiddenCall(x)),
      false,
    );
  });

  it('HTML-only and explicit alternatives preserve Unicode, blocks, links and entities', async () => {
    const html =
      '<p>Hola &amp; café</p><p><a href="https://example.test">Details</a></p><script>bad()</script>';
    await createDraft(
      creds,
      MAILBOX,
      { subject: 'S', bodyHtml: html, includeSignature: false },
      opts,
    );
    assert.deepEqual(lastDraftBodies(), {
      html,
      text: 'Hola & café\n\nDetails [https://example.test]',
    });
    await updateDraft(
      creds,
      MAILBOX,
      'r-123',
      { subject: 'S', body: 'Custom fallback', bodyHtml: '<b>Rich</b>', includeSignature: false },
      opts,
    );
    assert.deepEqual(lastDraftBodies(), { text: 'Custom fallback', html: '<b>Rich</b>' });
    assert.throws(
      () => validateDraftArgs({ subject: 'S', bodyHtml: 'x'.repeat(201) }, opts),
      /GMAIL_MAX_DRAFT_BODY_CHARS/,
    );
    assert.throws(
      () =>
        validateDraftArgs({ subject: 'S', bodyHtml: '<p>x</p>', bodyContentType: 'html' }, opts),
      /do not combine/,
    );
  });

  it('uses the From identity signature, preserving HTML and escaping a plain body', async () => {
    aliases = [
      { isDefault: true, signature: 'Wrong identity' },
      { sendAsEmail: MAILBOX.toUpperCase(), signature: '<b>Casey &amp; Team</b>' },
    ];
    const result = await createDraft(
      creds,
      MAILBOX,
      { subject: 'S', body: 'Hi <team> & all' },
      opts,
    );
    assert.equal(result.signatureNote, undefined);
    assert.deepEqual(lastDraftBodies(), {
      text: 'Hi <team> & all\n\nCasey & Team',
      html: 'Hi &lt;team&gt; &amp; all<br><br><div class="gmail_signature"><b>Casey &amp; Team</b></div>',
    });
    assert.deepEqual(
      calls.filter((c) => c.scope).map((c) => c.scope),
      [SIGNATURE_SCOPE, COMPOSE],
    );
    const signed = lastDraftBodies();
    await updateDraft(
      creds,
      MAILBOX,
      'r-123',
      { subject: 'S', body: signed.text, bodyHtml: signed.html },
      opts,
    );
    assert.deepEqual(lastDraftBodies(), signed, 'round trip does not duplicate either alternative');
    await updateDraft(creds, MAILBOX, 'r-123', { subject: 'S', body: 'Replacement' }, opts);
    assert.equal(lastDraftBodies().text, 'Replacement\n\nCasey & Team');
  });

  it('falls back to default, inserts inside HTML body, and handles empty and image signatures', async () => {
    aliases = [{ isDefault: true, signature: '<img src="https://example.test/logo.png">' }];
    await createDraft(
      creds,
      MAILBOX,
      { subject: 'S', bodyHtml: '<html><body>Hello</body></html>' },
      opts,
    );
    const signed = lastDraftBodies();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(signed.html!, /gmail_signature.*<\/div><\/body><\/html>$/);
    await updateDraft(creds, MAILBOX, 'r-123', { subject: 'S', bodyHtml: signed.html }, opts);
    assert.deepEqual(lastDraftBodies(), signed);
    aliases = [
      { sendAsEmail: MAILBOX, signature: '' },
      { isDefault: true, signature: 'Other' },
    ];
    await createDraft(creds, MAILBOX, { subject: 'S', body: 'Hello' }, opts);
    assert.deepEqual(
      lastDraftBodies(),
      { text: 'Hello' },
      'empty signature on From identity does not borrow another identity',
    );
  });

  it('opt out skips settings entirely and preserves an existing caller signature', async () => {
    aliases = [{ isDefault: true, signature: 'Signature' }];
    await createDraft(
      creds,
      MAILBOX,
      { subject: 'S', body: 'Hello\n\nSignature', includeSignature: false },
      opts,
    );
    assert.deepEqual(lastDraftBodies(), { text: 'Hello\n\nSignature' });
    assert.equal(
      calls.some((c) => c.url.endsWith('/settings/sendAs') || c.scope === SIGNATURE_SCOPE),
      false,
    );
  });

  it('denied settings API or DWD token still saves with a clear note and compose-only token', async () => {
    for (const tokenDenied of [false, true]) {
      installStub();
      settingsStatus = 403;
      denySettingsToken = tokenDenied;
      const result = await createDraft(creds, MAILBOX, { subject: 'S', body: 'Hello' }, opts);
      assert.equal(result.draftId, 'r-123');
      assert.match(
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        result.signatureNote!,
        /signature lookup unavailable.*gmail.settings.basic.*DWD/,
      );
      assert.deepEqual(lastDraftBodies(), { text: 'Hello' });
      assert.ok(calls.some((c) => c.scope === COMPOSE));
    }
  });

  it('caps the final signed body before writing', async () => {
    aliases = [{ isDefault: true, signature: 'x'.repeat(201) }];
    await assert.rejects(
      () => createDraft(creds, MAILBOX, { subject: 'S', body: 'Hi' }, opts),
      /GMAIL_MAX_DRAFT_BODY_CHARS/,
    );
    assert.equal(
      calls.some((c) => c.url.endsWith('/drafts')),
      false,
    );
  });

  it('a bad draft id or bad content makes no call at all', async () => {
    await assert.rejects(
      () => updateDraft(creds, MAILBOX, 'r-1/send', { subject: 'S', body: 'b' }, opts),
      /draft_id contains invalid characters/,
    );
    await assert.rejects(
      () =>
        createDraft(
          creds,
          MAILBOX,
          { subject: 'S', body: 'b', bcc: ['x@evil.test, y@evil.test'] },
          opts,
        ),
      /not one plain email address/,
    );
    assert.equal(calls.length, 0);
  });

  it('reply drafts: the payload carries the source threadId and raw In-Reply-To/References derived from the source message', async () => {
    sourceMessage = {
      id: '18c0b1',
      threadId: '18c0a0',
      labelIds: ['INBOX'],
      payload: {
        headers: [
          { name: 'Message-Id', value: '<orig-1@example.test>' },
          { name: 'References', value: '<older-1@example.test>\t<orig-1@example.test>' },
        ],
      },
    };
    const r = await createDraft(
      creds,
      MAILBOX,
      {
        subject: 'Re: Hello',
        body: 'Reply',
        to: ['client@example.test'],
        includeSignature: false,
        sourceThreadId: '18c0a0',
        sourceMessageId: '18c0b1',
      },
      opts,
    );
    assert.equal(r.threadId, '18c0a0');
    const gmail = calls.filter((x) => x.url.startsWith('https://gmail.example.test/'));
    assert.deepEqual(
      gmail.map((x) => `${x.method} ${new URL(x.url).pathname}`),
      ['GET /gmail/v1/users/me/messages/18c0b1', 'POST /gmail/v1/users/me/drafts'],
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const create = JSON.parse(gmail[1]!.body!).message;
    assert.equal(create.threadId, '18c0a0');
    assert.match(
      decodeRaw(create.raw),
      /\r\nIn-Reply-To: <orig-1@example\.test>\r\nReferences: <older-1@example\.test> <orig-1@example\.test>\r\n/,
      'In-Reply-To is the source Message-Id; References continues its chain, deduplicated',
    );
    assert.deepEqual(
      calls.filter((c) => c.scope).map((c) => c.scope),
      [READONLY, COMPOSE],
      'the source is read on the read-only token; the draft token stays compose-only',
    );
    const u = await updateDraft(
      creds,
      MAILBOX,
      'r-123',
      {
        subject: 'Re: Hello',
        body: 'Reply v2',
        includeSignature: false,
        sourceThreadId: '18c0a0',
        sourceMessageId: '18c0b1',
      },
      opts,
    );
    assert.equal(u.threadId, '18c0a0');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const put = JSON.parse(calls.filter((c) => c.method === 'PUT').at(-1)!.body!);
    assert.equal(put.id, 'r-123');
    assert.equal(put.message.threadId, '18c0a0');
    assert.match(
      decodeRaw(put.message.raw),
      /\r\nIn-Reply-To: <orig-1@example\.test>\r\nReferences: <older-1@example\.test> <orig-1@example\.test>\r\n/,
    );
    assert.equal(
      calls.some((c) => c.scope === SIGNATURE_SCOPE),
      false,
      'includeSignature=false keeps the reply flow to two tokens',
    );
    assert.equal(
      calls.some((c) => forbiddenCall(c)),
      false,
    );
  });

  it('a thread mismatch, half-supplied ids, malformed ids or malformed derived headers fail before any draft write', async () => {
    sourceMessage = {
      id: '18c0b1',
      threadId: '18c0a0',
      payload: {
        headers: [
          { name: 'Message-Id', value: '<orig-1@example.test>' },
          { name: 'References', value: '<older-1@example.test>' },
        ],
      },
    };
    await assert.rejects(
      () =>
        createDraft(
          creds,
          MAILBOX,
          { subject: 'S', body: 'b', sourceThreadId: '18c0ff', sourceMessageId: '18c0b1' },
          opts,
        ),
      /is in thread 18c0a0, not the supplied source_thread_id 18c0ff/,
    );
    await assert.rejects(
      () =>
        updateDraft(
          creds,
          MAILBOX,
          'r-123',
          { subject: 'S', body: 'b', sourceMessageId: '18c0b1' },
          opts,
        ),
      /must be supplied together/,
    );
    await assert.rejects(
      () =>
        createDraft(
          creds,
          MAILBOX,
          { subject: 'S', body: 'b', sourceThreadId: '18c0a0/send', sourceMessageId: '18c0b1' },
          opts,
        ),
      /source_thread_id contains invalid characters/,
    );
    sourceMessage = {
      id: '18c0b1',
      threadId: '18c0a0',
      payload: { headers: [{ name: 'Message-Id', value: 'orig-1@example.test' }] },
    };
    await assert.rejects(
      () =>
        createDraft(
          creds,
          MAILBOX,
          { subject: 'S', body: 'b', sourceThreadId: '18c0a0', sourceMessageId: '18c0b1' },
          opts,
        ),
      /source Message-Id is not a well-formed/,
    );
    sourceMessage = {
      id: '18c0b1',
      threadId: '18c0a0',
      payload: {
        headers: [
          { name: 'Message-Id', value: '<orig-1@example.test>' },
          { name: 'References', value: '<older-1@example.test>\r\nBcc: x@evil.test' },
        ],
      },
    };
    await assert.rejects(
      () =>
        createDraft(
          creds,
          MAILBOX,
          { subject: 'S', body: 'b', sourceThreadId: '18c0a0', sourceMessageId: '18c0b1' },
          opts,
        ),
      /source References is not a well-formed/,
    );
    assert.equal(
      calls.some(
        (c) =>
          c.url.startsWith('https://gmail.example.test/') &&
          (c.method === 'POST' || c.method === 'PUT'),
      ),
      false,
      'no draft was ever written',
    );
    assert.equal(
      calls.some((c) => c.url.endsWith('/drafts')),
      false,
    );
    assert.equal(
      calls.some((c) => forbiddenCall(c)),
      false,
      'only the read-only source GET was made',
    );
  });
});

describe('endpoint and manifest safety boundaries', () => {
  const srcDir = join(here, '..', '..', 'src');
  const sources = readdirSync(srcDir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ f, text: readFileSync(join(srcDir, f), 'utf8') }));

  it('no Gmail import, insert, modify, trash or label endpoint appears in any source file; DELETE is strictly scoped to drafts.ts /users/me/drafts/; /messages/send is strictly scoped to mail-send.ts', () => {
    const hits: string[] = [];
    let deleteCountInDrafts = 0;
    let sendCountInMailSend = 0;
    for (const { f, text } of sources) {
      for (const m of text.matchAll(
        /[`'"][^`'"\n]*\/(import|insert|modify|batchModify|batchDelete|trash|untrash|labels)\b[^`'"\n]*[`'"]/g,
      ))
        hits.push(`${f}: ${m[0]}`);
      for (const m of text.matchAll(/[`'"][^`'"\n]*\/send\b[^`'"\n]*[`'"]/g)) {
        if (f !== 'mail-send.ts') {
          hits.push(`${f}: unexpected /send outside mail-send.ts (${m[0]})`);
        } else if (m[0].includes('/users/me/messages/send')) {
          sendCountInMailSend++;
        } else if (!m[0].includes('Gmail POST /messages/send')) {
          hits.push(`${f}: unexpected /send literal (${m[0]})`);
        }
      }
      for (const m of text.matchAll(/\bdrafts\.send\b|method:\s*['"]PATCH['"]/g)) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (!/^\s*(\*|\/\/)/.test(text.slice(text.lastIndexOf('\n', m.index!) + 1, m.index!)))
          hits.push(`${f}: ${m[0]}`);
      }
      for (const m of text.matchAll(/method:\s*['"]DELETE['"]/g)) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (/^\s*(\*|\/\/)/.test(text.slice(text.lastIndexOf('\n', m.index!) + 1, m.index!)))
          continue;
        if (f !== 'drafts.ts') {
          hits.push(`${f}: unexpected DELETE outside drafts.ts`);
        } else {
          deleteCountInDrafts++;
          // Verify the DELETE call targets strictly /users/me/drafts/${encodedId}.
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const window = text.slice(Math.max(0, m.index! - 160), m.index! + 40);
          if (!/\/users\/me\/drafts\/\$\{encodedId\}/.test(window)) {
            hits.push(`${f}: DELETE does not target /users/me/drafts/\${encodedId}`);
          }
        }
      }
    }
    assert.deepEqual(hits, []);
    assert.equal(deleteCountInDrafts, 1, 'exactly one draft-only DELETE call in drafts.ts');
    assert.equal(
      sendCountInMailSend,
      1,
      'exactly one scoped /users/me/messages/send call in mail-send.ts',
    );
  });

  it('only the four mutating tools are non-read tier; no label, trash, modify, forward or message-delete tool exists', () => {
    const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
    const tools = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((m) => ({
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      name: m[1]!,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      tier: m[2]!,
    }));
    assert.deepEqual(
      tools.filter((t) => /reply|forward|modify|label|trash/i.test(t.name)),
      [],
    );
    assert.deepEqual(
      tools.filter((t) => /send/i.test(t.name)).map((t) => t.name),
      ['gmail_send'],
    );
    assert.deepEqual(
      tools.filter((t) => /delete/i.test(t.name)).map((t) => t.name),
      ['gmail_delete_draft'],
    );
    assert.deepEqual(
      tools
        .filter((t) => t.tier !== 'read')
        .map((t) => `${t.name}:${t.tier}`)
        .sort(),
      [
        'gmail_create_draft:write',
        'gmail_delete_draft:destructive',
        'gmail_send:write',
        'gmail_update_draft:write',
      ],
    );
    assert.ok((TOOL_NAMES as readonly string[]).includes('gmail_update_draft'));
    assert.ok((TOOL_NAMES as readonly string[]).includes('gmail_delete_draft'));
    assert.ok((TOOL_NAMES as readonly string[]).includes('gmail_send'));
  });
});

describe('through MCP', () => {
  let policyDir: string;
  beforeEach(() => {
    installStub();
    policyDir = mkdtempSync(join(tmpdir(), 'gmail-draft-policy-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ mailDrafts: true, draftMailboxes: [MAILBOX] }),
    );
    writeFileSync(join(policyDir, 'beta.json'), JSON.stringify({ mailDrafts: false }));
  });
  afterEach(() => {
    setFetchImpl(null);
    clearTokenCache();
    rmSync(policyDir, { recursive: true, force: true });
  });

  it('gates on the allowlist, mailDrafts and draftMailboxes before any Google call; the happy path never sends', async () => {
    const { app } = createApp({
      ...ENDPOINTS,
      MCP_TENANT_POLICY_DIR: policyDir,
      GMAIL__ALPHA__DWD_GSA_EMAIL: creds.dwdGsaEmail,
      GMAIL__ALPHA__MAILBOXES: creds.mailboxes.join(','),
      GMAIL__BETA__DWD_GSA_EMAIL: 'beta-gmail@example-project.iam.gserviceaccount.com',
      GMAIL__BETA__MAILBOXES: 'owner@beta.test',
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const call = async (slug: string, name: string, args: unknown) =>
      (
        await fetch(`http://127.0.0.1:${port}/mcp`, {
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
        })
      ).text();
    const draft = { subject: 'Follow-up', body: 'Draft text', to: ['client@example.test'] };
    try {
      assert.match(
        await call('beta', 'gmail_create_draft', { mailbox: 'owner@beta.test', ...draft }),
        /mailDrafts is not true/,
      );
      assert.match(
        await call('alpha', 'gmail_create_draft', { mailbox: 'stranger@example.test', ...draft }),
        /not on tenant 'alpha' Gmail allowlist/,
      );
      assert.match(
        await call('alpha', 'gmail_create_draft', { mailbox: 'ops@example.test', ...draft }),
        /not in tenant 'alpha' draftMailboxes/,
      );
      assert.equal(calls.length, 0, 'refusals make no token or Google call');
      const ok = await call('alpha', 'gmail_create_draft', { mailbox: MAILBOX, ...draft });
      assert.match(ok, /\\"draftId\\": \\"r-123\\"/);
      assert.match(ok, /\\"sent\\": false/);
      assert.match(
        await call('alpha', 'gmail_update_draft', {
          mailbox: MAILBOX,
          draft_id: 'r-123',
          ...draft,
          body: 'v2',
        }),
        /draft updated/,
      );
      assert.match(
        await call('alpha', 'gmail_create_draft', {
          mailbox: MAILBOX,
          subject: 'HTML only',
          bodyHtml: '<p>Hello</p>',
          includeSignature: false,
        }),
        /draft saved/,
      );
      assert.match(
        await call('alpha', 'gmail_update_draft', {
          mailbox: MAILBOX,
          draft_id: 'r-123',
          subject: 'HTML update',
          bodyHtml: '<p>Updated</p>',
          includeSignature: false,
        }),
        /draft updated/,
      );
      sourceMessage = {
        id: '18c0b1',
        threadId: '18c0a0',
        payload: {
          headers: [
            { name: 'Message-Id', value: '<orig-1@example.test>' },
            { name: 'References', value: '<older-1@example.test>' },
          ],
        },
      };
      const threaded = await call('alpha', 'gmail_create_draft', {
        mailbox: MAILBOX,
        subject: 'Re: Follow-up',
        body: 'Reply text',
        includeSignature: false,
        source_thread_id: '18c0a0',
        source_message_id: '18c0b1',
      });
      assert.match(threaded, /\\"draftId\\": \\"r-123\\"/);
      assert.match(
        threaded,
        /\\"threadId\\": \\"18c0a0\\"/,
        'the reply draft reports the thread it was saved in',
      );
      assert.ok(
        calls.some(
          (c) => c.method === 'GET' && /\/messages\/18c0b1$/.test(new URL(c.url).pathname),
        ),
        'the source message was resolved read-only',
      );
      await call('alpha', 'gmail_update_draft', {
        mailbox: MAILBOX,
        draft_id: 'r-123',
        subject: 'Re: Follow-up',
        body: 'Reply v2',
        includeSignature: false,
        source_thread_id: '18c0a0',
        source_message_id: '18c0b1',
      });
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const put = JSON.parse(calls.filter((c) => c.method === 'PUT').at(-1)!.body!);
      assert.equal(put.message.threadId, '18c0a0');
      assert.match(decodeRaw(put.message.raw), /In-Reply-To: <orig-1@example\.test>/);
      settingsStatus = 403;
      const withoutSettings = await call('alpha', 'gmail_update_draft', {
        mailbox: MAILBOX,
        draft_id: 'r-123',
        ...draft,
      });
      assert.match(withoutSettings, /signatureNote/);
      assert.match(withoutSettings, /gmail.settings.basic/);
      assert.match(withoutSettings, /draft updated/);
      const status = await call('alpha', 'gmail_status', {});
      assert.match(status, /\\"send\\": false/);
      assert.match(status, /\\"enabled\\": true/);
      assert.equal(
        calls.some((x) => forbiddenCall(x)),
        false,
        'no send-like Gmail endpoint was called',
      );
      assert.deepEqual(
        [
          ...new Set(
            calls
              .filter((x) => x.url.startsWith('https://gmail.example.test/'))
              .map((x) => x.method),
          ),
        ].sort(),
        ['GET', 'POST', 'PUT'],
      );
    } finally {
      srv.close();
    }
  });

  it('an invalid policy file refuses drafts (fail closed) and leaves reads alone', () => {
    writeFileSync(join(policyDir, 'alpha.json'), '{not json');
    const st = new DirTenantPolicySource(policyDir).load('alpha');
    assert.equal(st.state, 'invalid');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(draftsGate(st, 'alpha', MAILBOX, 'create_draft')!, /invalid.*fail closed/);
  });
});
