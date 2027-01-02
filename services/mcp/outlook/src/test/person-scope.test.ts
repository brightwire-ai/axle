/**
 * Opt-in personScope for Outlook mail read. Default off keeps tenant-wide reach.
 * enforce limits a verified human to their mailbox plus mapped mailboxes.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearTokenCache, setGraphFetchImpl } from '../graph.js';
import { createApp } from '../server.js';
import { parseTenantPolicy } from '../tenant-policy.js';

const USER = 'alice@example.com';
const OTHER = 'user-b@example.com';
const INTAKE = 'intake@example.test';
const MSG = 'AAMkAGMessage001';
const SECRET = 'sec-person-scope-should-never-appear';

type Call = { url: string };
let calls: Call[] = [];
let policyDir: string;
let credsDir: string;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installStub(): void {
  calls = [];
  clearTokenCache();
  setGraphFetchImpl(async (input: unknown) => {
    const url = String(input);
    calls.push({ url });
    if (url.includes('login.microsoftonline.com')) {
      return json(200, { access_token: 'tok-not-real', expires_in: 3600 });
    }
    const u = new URL(url);
    if (u.pathname === '/v1.0/users') {
      return json(200, {
        value: [
          {
            id: 'u1',
            displayName: 'Alice',
            mail: USER,
            userPrincipalName: USER,
            accountEnabled: true,
            userType: 'Member',
            assignedLicenses: [{ skuId: 'x' }],
          },
          {
            id: 'u2',
            displayName: 'User B',
            mail: OTHER,
            userPrincipalName: OTHER,
            accountEnabled: true,
            userType: 'Member',
            assignedLicenses: [{ skuId: 'x' }],
          },
        ],
      });
    }
    const folder = /\/mailFolders\/([^/]+)$/.exec(u.pathname);
    if (folder) {
      const key = decodeURIComponent(folder[1] ?? '');
      if (key === 'inbox' || key === 'AAMkF-inbox') {
        return json(200, { id: 'AAMkF-inbox', parentFolderId: 'AAMkF-root' });
      }
      if (key === 'msgfolderroot' || key === 'AAMkF-root') {
        return json(200, { id: 'AAMkF-root', parentFolderId: 'AAMkF-nonipm' });
      }
      if (key === 'conversationhistory') {
        return json(200, { id: 'AAMkF-convo', parentFolderId: 'AAMkF-root' });
      }
      return json(404, { error: { code: 'ErrorItemNotFound', message: 'not found' } });
    }
    if (u.pathname.includes('/mailFolders/inbox/messages') || u.pathname.endsWith('/messages')) {
      return json(200, {
        value: [
          {
            id: MSG,
            subject: 'Hello',
            from: { emailAddress: { name: 'Client', address: 'client@outside.test' } },
            toRecipients: [],
            receivedDateTime: '2026-09-25T10:00:00Z',
            hasAttachments: false,
            isRead: true,
            conversationId: 'AAQkConversationXYZ001',
            internetMessageId: '<abc@outside.test>',
            bodyPreview: 'Hello',
            parentFolderId: 'AAMkF-inbox',
          },
        ],
      });
    }
    if (u.pathname.endsWith(`/messages/${MSG}`)) {
      return json(200, {
        id: MSG,
        subject: 'Hello',
        body: { contentType: 'text', content: 'Hello from the mailbox.' },
        parentFolderId: 'AAMkF-inbox',
        conversationId: 'AAQkConversationXYZ001',
        internetMessageId: '<abc@outside.test>',
      });
    }
    return json(404, { error: { code: 'ErrorItemNotFound', message: url } });
  });
}

describe('outlook personScope', () => {
  beforeEach(() => {
    installStub();
    policyDir = mkdtempSync(join(tmpdir(), 'outlook-person-policy-'));
    credsDir = mkdtempSync(join(tmpdir(), 'outlook-person-creds-'));
    writeFileSync(join(credsDir, 'alpha__TENANT_ID'), 'tid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_ID'), 'cid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_SECRET'), SECRET);
  });
  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
    rmSync(policyDir, { recursive: true, force: true });
    rmSync(credsDir, { recursive: true, force: true });
  });

  async function withApp(
    headers: Record<string, string>,
    fn: (call: (name: string, args: unknown) => Promise<string>) => Promise<void>,
  ) {
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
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
          ...headers,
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

  const human = {
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'sub-alice',
    'x-axle-human-email': USER,
  };

  it('parses personScope keys and defaults to off', () => {
    assert.deepEqual(parseTenantPolicy({ mailRead: true }), { mailRead: true });
    assert.deepEqual(
      parseTenantPolicy({
        mailRead: true,
        personScope: 'enforce',
        personScopeServiceIdentities: ['Ingest'],
        personMailboxes: { 'Alice@Example.Com': ['Intake@Example.Test'] },
      }),
      {
        mailRead: true,
        personScope: 'enforce',
        personScopeServiceIdentities: ['ingest'],
        personMailboxes: { 'alice@example.com': ['intake@example.test'] },
      },
    );
    assert.throws(
      () => parseTenantPolicy({ personScope: 'on' }),
      /personScope must be off or enforce/,
    );
  });

  it('off is unchanged with or without a verified human actor', async () => {
    writeFileSync(join(policyDir, 'alpha.json'), JSON.stringify({ mailRead: true }));
    let without = '';
    await withApp({}, async (call) => {
      without = await call('outlook_list_messages', { user: OTHER });
    });
    const callsWithout = calls.length;
    installStub();
    let withHuman = '';
    await withApp(human, async (call) => {
      withHuman = await call('outlook_list_messages', { user: OTHER });
    });
    assert.equal(withHuman, without);
    assert.match(without, /Hello/);
    assert.ok(callsWithout > 0);
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ mailRead: true, personScope: 'off' }),
    );
    installStub();
    let explicitOff = '';
    await withApp(human, async (call) => {
      explicitOff = await call('outlook_list_messages', { user: OTHER });
    });
    assert.equal(explicitOff, without);
  });

  it('enforce allows the actor mailbox and a mapped mailbox, and denies another person before Graph', async () => {
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({
        mailRead: true,
        personScope: 'enforce',
        personMailboxes: { [USER]: [INTAKE] },
      }),
    );
    await withApp(human, async (call) => {
      const own = await call('outlook_list_messages', { user: USER });
      assert.match(own, /Hello/);
      assert.doesNotMatch(own, /"isError":\s*true/);
      const mapped = await call('outlook_get_message', { user: INTAKE, message_id: MSG });
      assert.match(mapped, /Hello from the mailbox/);
      calls = [];
      const denied = await call('outlook_get_message', { user: OTHER, message_id: MSG });
      assert.match(denied, /outside this person's mail scope/);
      assert.match(denied, /"isError":\s*true/);
      assert.doesNotMatch(denied, /Hello from the mailbox/);
      assert.equal(calls.length, 0, 'denied mailbox never reaches Graph');
      const listed = await call('outlook_list_mailboxes', {});
      assert.match(listed, /alice@example\.com/);
      assert.match(listed, /intake@example\.test/);
      assert.doesNotMatch(listed, /user-b@example\.com/);
    });
  });

  it('enforce lets an allowlisted service identity keep tenant-wide mail read', async () => {
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({
        mailRead: true,
        personScope: 'enforce',
        personScopeServiceIdentities: ['ingest'],
      }),
    );
    await withApp({ 'x-axle-persona': 'ingest' }, async (call) => {
      const out = await call('outlook_list_messages', { user: OTHER });
      assert.match(out, /Hello/);
      assert.doesNotMatch(out, /"isError":\s*true/);
    });
  });

  it('enforce refuses a persona turn with no verified human actor', async () => {
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ mailRead: true, personScope: 'enforce' }),
    );
    await withApp({ 'x-axle-persona': 'main', 'x-axle-actor-kind': 'autonomous' }, async (call) => {
      calls = [];
      const out = await call('outlook_get_message', { user: USER, message_id: MSG });
      assert.match(out, /no verified human actor/);
      assert.match(out, /"isError":\s*true/);
      assert.doesNotMatch(out, /Hello from the mailbox/);
      assert.equal(calls.length, 0);
    });
  });
});
