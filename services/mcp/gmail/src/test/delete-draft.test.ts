/**
 * Opt-in draft-only deletion (gmail_delete_draft, SC01 / docs/prd/gmail-delete-draft-prd.md) and
 * optional allowedDraftRecipientDomains for mcp-gmail.
 *
 * Verifies:
 *  - mailDraftDeletes defaults to false and fails closed before any token or Google call.
 *  - Pre-delete GET /users/me/drafts/{id}?format=metadata verifies the draft exists before DELETE.
 *  - Malformed/path-traversal draft_id fails closed with no network call; 404 aborts before DELETE.
 *  - DELETE uses only the gmail.compose token and strictly targets /users/me/drafts/{id}.
 *  - allowedDraftRecipientDomains restricts to/cc/bcc on create/update (unset = unrestricted).
 * Stubbed fetch, no network.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearTokenCache } from '../google-auth.js';
import { setFetchImpl } from '../http.js';
import { createApp, TOOL_NAMES } from '../server.js';
import { parseTenantPolicy } from '../tenant-policy.js';

const MAILBOX = 'owner@example.test';
const COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
const ENDPOINTS = {
  GCE_METADATA_URL: 'http://metadata.example.test/token',
  GOOGLE_IAMCREDENTIALS_BASE: 'https://iam.example.test/v1',
  GOOGLE_OAUTH_TOKEN_URL: 'https://oauth.example.test/token',
  GMAIL_API_BASE: 'https://gmail.example.test/gmail/v1',
};

type Call = { url: string; method: string; body?: string; scope?: string };
let calls: Call[] = [];
let draftMetaResponse: { status: number; body: unknown } = {
  status: 200,
  body: {
    id: 'r-del-1',
    message: {
      id: '18f0d1',
      threadId: '18f0t1',
      payload: {
        headers: [
          { name: 'Subject', value: 'Old draft subject' },
          { name: 'To', value: 'alice@example.test, bob@example.test' },
        ],
      },
    },
  },
};
let deleteStatus = 204;

function installStub(): void {
  calls = [];
  deleteStatus = 204;
  draftMetaResponse = {
    status: 200,
    body: {
      id: 'r-del-1',
      message: {
        id: '18f0d1',
        threadId: '18f0t1',
        payload: {
          headers: [
            { name: 'Subject', value: 'Old draft subject' },
            { name: 'To', value: 'alice@example.test, bob@example.test' },
          ],
        },
      },
    },
  };
  clearTokenCache();
  // biome-ignore lint/suspicious/noExplicitAny: stub fetch signature
  setFetchImpl(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let scope: string | undefined;
    if (url.includes('iam.example.test')) {
      scope = JSON.parse(JSON.parse(String(init.body)).payload).scope;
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
    if (url.includes('oauth.example.test'))
      return json(200, {
        access_token: 'ya29.DRAFT-TOKEN-4444444444444444444444',
        expires_in: 3599,
      });
    const parsed = new URL(url);
    if (method === 'GET' && /^\/gmail\/v1\/users\/me\/drafts\/[^/]+$/.test(parsed.pathname)) {
      return json(draftMetaResponse.status, draftMetaResponse.body);
    }
    if (method === 'DELETE' && /^\/gmail\/v1\/users\/me\/drafts\/[^/]+$/.test(parsed.pathname)) {
      return new Response(null, { status: deleteStatus });
    }
    if (method === 'POST' && parsed.pathname === '/gmail/v1/users/me/drafts') {
      return json(200, {
        id: 'r-new-1',
        message: { id: '18f0a1', threadId: '18f0a1', labelIds: ['DRAFT'] },
      });
    }
    return json(404, { error: `no stub for ${method} ${url}` });
  });
}

describe('SC01: tenant policy mailDraftDeletes and allowedDraftRecipientDomains', () => {
  it('parses mailDraftDeletes and allowedDraftRecipientDomains and rejects invalid values', () => {
    const parsed = parseTenantPolicy({
      mailDrafts: true,
      mailDraftDeletes: true,
      draftMailboxes: ['Owner@Example.Test'],
      allowedDraftRecipientDomains: ['Example.Test', 'sub.example.co.uk', 'example.test'],
    });
    assert.deepEqual(parsed, {
      mailDrafts: true,
      mailDraftDeletes: true,
      draftMailboxes: ['owner@example.test'],
      allowedDraftRecipientDomains: ['example.test', 'sub.example.co.uk'],
    });
    assert.throws(() => parseTenantPolicy({ mailDraftDeletes: 'true' }), /mailDraftDeletes/);
    assert.throws(
      () => parseTenantPolicy({ allowedDraftRecipientDomains: [] }),
      /allowedDraftRecipientDomains/,
    );
    assert.throws(
      () => parseTenantPolicy({ allowedDraftRecipientDomains: ['*.example.test'] }),
      /allowedDraftRecipientDomains/,
    );
    assert.throws(
      () => parseTenantPolicy({ allowedDraftRecipientDomains: ['127.0.0.1'] }),
      /allowedDraftRecipientDomains/,
    );
  });
});

describe('SC01: gmail_delete_draft and allowedDraftRecipientDomains through MCP', () => {
  let policyDir: string;
  beforeEach(() => {
    installStub();
    policyDir = mkdtempSync(join(tmpdir(), 'gmail-delete-draft-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({
        mailDrafts: true,
        mailDraftDeletes: true,
        draftMailboxes: [MAILBOX],
        allowedDraftRecipientDomains: ['example.test'],
      }),
    );
    writeFileSync(
      join(policyDir, 'nodel.json'),
      JSON.stringify({ mailDrafts: true, draftMailboxes: [MAILBOX] }),
    );
    writeFileSync(
      join(policyDir, 'nodrafts.json'),
      JSON.stringify({ mailDrafts: false, mailDraftDeletes: true }),
    );
  });
  afterEach(() => {
    setFetchImpl(null);
    clearTokenCache();
    rmSync(policyDir, { recursive: true, force: true });
  });

  it('registers gmail_delete_draft, enforces fail-closed gates, verifies metadata before DELETE, and enforces allowedDraftRecipientDomains', async () => {
    assert.ok((TOOL_NAMES as readonly string[]).includes('gmail_delete_draft'));
    const { app } = createApp({
      ...ENDPOINTS,
      MCP_TENANT_POLICY_DIR: policyDir,
      GMAIL__ALPHA__DWD_GSA_EMAIL: 'alpha-gmail@example-project.iam.gserviceaccount.com',
      GMAIL__ALPHA__MAILBOXES: `${MAILBOX},ops@example.test`,
      GMAIL__NODEL__DWD_GSA_EMAIL: 'nodel-gmail@example-project.iam.gserviceaccount.com',
      GMAIL__NODEL__MAILBOXES: MAILBOX,
      GMAIL__NODRAFTS__DWD_GSA_EMAIL: 'nodrafts-gmail@example-project.iam.gserviceaccount.com',
      GMAIL__NODRAFTS__MAILBOXES: MAILBOX,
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

    try {
      // 1. Default off: mailDraftDeletes omitted fails closed with zero Google calls.
      assert.match(
        await call('nodel', 'gmail_delete_draft', { mailbox: MAILBOX, draft_id: 'r-del-1' }),
        /mailDraftDeletes is not true/,
      );
      // 2. mailDraftDeletes=true without mailDrafts=true fails closed.
      assert.match(
        await call('nodrafts', 'gmail_delete_draft', { mailbox: MAILBOX, draft_id: 'r-del-1' }),
        /mailDrafts is not true/,
      );
      // 3. Mailbox outside draftMailboxes fails closed.
      assert.match(
        await call('alpha', 'gmail_delete_draft', {
          mailbox: 'ops@example.test',
          draft_id: 'r-del-1',
        }),
        /not in tenant 'alpha' draftMailboxes/,
      );
      // 4. Malformed / path-traversal draft_id fails closed before any token or Google call.
      assert.match(
        await call('alpha', 'gmail_delete_draft', {
          mailbox: MAILBOX,
          draft_id: '../messages/18f0a1',
        }),
        /invalid characters/,
      );
      // 5. allowedDraftRecipientDomains blocks external recipient before any Google call.
      assert.match(
        await call('alpha', 'gmail_create_draft', {
          mailbox: MAILBOX,
          subject: 'External test',
          body: 'hello',
          includeSignature: false,
          to: ['outsider@evil.test'],
        }),
        /allowedDraftRecipientDomains/,
      );
      assert.equal(calls.length, 0, 'all policy and input refusals make zero network calls');

      // 6. 404 on pre-delete GET aborts before DELETE.
      draftMetaResponse = { status: 404, body: { error: { code: 404, message: 'Not Found' } } };
      assert.match(
        await call('alpha', 'gmail_delete_draft', { mailbox: MAILBOX, draft_id: 'r-missing' }),
        /not found/i,
      );
      assert.equal(
        calls.some((c) => c.method === 'DELETE'),
        false,
        '404 on pre-delete metadata GET must not issue DELETE',
      );

      // 7. Happy path: GET metadata -> DELETE /users/me/drafts/r-del-1 on gmail.compose only.
      calls = [];
      draftMetaResponse = {
        status: 200,
        body: {
          id: 'r-del-1',
          message: {
            id: '18f0d1',
            threadId: '18f0t1',
            payload: {
              headers: [
                { name: 'Subject', value: 'Old draft subject' },
                { name: 'To', value: 'alice@example.test, bob@example.test' },
              ],
            },
          },
        },
      };
      const deleted = await call('alpha', 'gmail_delete_draft', {
        mailbox: MAILBOX,
        draft_id: 'r-del-1',
      });
      assert.match(deleted, /\\"deleted\\": true/);
      assert.match(deleted, /\\"draftId\\": \\"r-del-1\\"/);
      assert.match(deleted, /\\"threadId\\": \\"18f0t1\\"/);
      assert.match(deleted, /\\"subject\\": \\"Old draft subject\\"/);
      assert.match(deleted, /alice@example\.test/);

      const gmailCalls = calls.filter((c) => c.url.startsWith('https://gmail.example.test/'));
      assert.equal(gmailCalls.length, 2);
      assert.equal(gmailCalls[0]?.method, 'GET');
      assert.equal(new URL(gmailCalls[0]?.url ?? '').pathname, '/gmail/v1/users/me/drafts/r-del-1');
      assert.equal(new URL(gmailCalls[0]?.url ?? '').searchParams.get('format'), 'metadata');
      assert.equal(gmailCalls[1]?.method, 'DELETE');
      assert.equal(new URL(gmailCalls[1]?.url ?? '').pathname, '/gmail/v1/users/me/drafts/r-del-1');
      for (const c of calls.filter((x) => x.scope)) {
        assert.equal(c.scope, COMPOSE, 'deleteDraft only requests gmail.compose');
      }

      // 8. Allowed recipient domain passes on gmail_create_draft; update_draft rejects disallowed cc/bcc.
      const created = await call('alpha', 'gmail_create_draft', {
        mailbox: MAILBOX,
        subject: 'Internal test',
        body: 'hello',
        includeSignature: false,
        to: ['alice@example.test'],
      });
      assert.match(created, /\\"draftId\\": \\"r-new-1\\"/);
      assert.match(
        await call('alpha', 'gmail_update_draft', {
          mailbox: MAILBOX,
          draft_id: 'r-new-1',
          subject: 'Internal test',
          body: 'hello',
          includeSignature: false,
          cc: ['outsider@evil.test'],
        }),
        /allowedDraftRecipientDomains/,
      );

      // 9. DELETE HTTP error surfaces scrubbed GoogleApiError.
      deleteStatus = 500;
      assert.match(
        await call('alpha', 'gmail_delete_draft', { mailbox: MAILBOX, draft_id: 'r-del-1' }),
        /Gmail DELETE \/drafts\/\{id\}.*500/,
      );

      // 10. gmail_status reports deletesEnabled and allowedDraftRecipientDomains.
      const status = await call('alpha', 'gmail_status', {});
      assert.match(status, /\\"deletesEnabled\\": true/);
      assert.match(status, /\\"allowedDraftRecipientDomains\\"/);
    } finally {
      srv.close();
    }
  });
});
