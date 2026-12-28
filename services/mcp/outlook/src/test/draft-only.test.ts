/**
 * Draft-only Outlook (hub requests 3399be53 / 5af2bd62): tenant policy `mailDrafts` turns on
 * outlook_create_draft and outlook_update_draft and never outlook_send_mail; update_draft edits
 * only a message whose isDraft is true; and no code path in this server reaches a Graph send,
 * reply or forward endpoint other than outlook_send_mail's own POST /users/{from}/sendMail.
 * Injected fetch stub, no real network.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  clearTokenCache,
  createDraft,
  SafetyError,
  setGraphFetchImpl,
  updateDraft,
} from '../graph.js';
import { loadOutlookPolicy, validateUpdateDraftArgs } from '../policy.js';
import { createApp, TOOL_NAMES } from '../server.js';
import {
  draftMailboxGate,
  effectiveOutlookPolicy,
  mailDraftsGate,
  mailWritesGate,
  parseTenantPolicy,
} from '../tenant-policy.js';
import type { TenantCreds } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
const creds: TenantCreds = { slug: 'alpha', tenantId: 'tid', clientId: 'cid', clientSecret: 'sec' };
const caps = { maxMailRecipients: 3, maxMailBodyChars: 100, maxMailSubjectChars: 50 };

/** Any Graph endpoint that sends or turns a message into an outgoing one. */
const SEND_LIKE =
  /\/(send|sendMail|reply|replyAll|forward|createReply|createReplyAll|createForward)(\?|\/|$)/i;

type Call = { url: string; method: string; body?: string };
let calls: Call[] = [];
let isDraft = true;

function installStub(): void {
  calls = [];
  isDraft = true;
  clearTokenCache();
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  setGraphFetchImpl(async (input: any, init?: any) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method, body: init?.body != null ? String(init.body) : undefined });
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url.includes('login.microsoftonline.com'))
      return json(200, { access_token: 't', expires_in: 3600 });
    const path = new URL(url).pathname;
    if (method === 'POST' && path.endsWith('/messages'))
      return json(201, {
        id: 'AAMkDraft001',
        isDraft: true,
        webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkDraft001',
      });
    if (method === 'GET' && /\/messages\/[^/]+$/.test(path))
      return json(200, { id: 'AAMkDraft001', isDraft });
    if (method === 'PATCH' && /\/messages\/[^/]+$/.test(path))
      return json(200, {
        id: 'AAMkDraft001',
        isDraft: true,
        webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkDraft001',
      });
    return json(404, { error: { message: `no stub for ${method} ${url}` } });
  });
}

describe('tenant policy mailDrafts', () => {
  const global = loadOutlookPolicy({
    OUTLOOK_MAIL_WRITES_ENABLED: 'true',
    OUTLOOK_MAIL_SEND_ALLOWLIST: 'u@allowed.test',
  } as NodeJS.ProcessEnv);
  const loaded = (policy: Record<string, unknown>) => ({
    state: 'loaded' as const,
    source: '/p/alpha.json',
    policy: parseTenantPolicy(policy),
  });

  it('is a known key and enables drafts without enabling send_mail, even with a sender allowlist', () => {
    const p = effectiveOutlookPolicy(global, loaded({ mailDrafts: true }));
    assert.equal(p.mailDraftsEnabled, true);
    assert.equal(p.mailWritesEnabled, false);
    assert.equal(mailDraftsGate(p, 'alpha', 'create_draft'), null);
    assert.equal(mailDraftsGate(p, 'alpha', 'update_draft'), null);
    assert.match(
      mailWritesGate(p, 'alpha', 'send_mail', true) ?? '',
      /mail writes disabled for tenant 'alpha'.*mailWrites is not true/,
    );
  });

  it('stays off when the env kill switch is off, and when the key is false or absent', () => {
    const off = loadOutlookPolicy({ OUTLOOK_MAIL_WRITES_ENABLED: 'false' } as NodeJS.ProcessEnv);
    assert.match(
      mailDraftsGate(
        effectiveOutlookPolicy(off, loaded({ mailDrafts: true })),
        'alpha',
        'create_draft',
      ) ?? '',
      /OUTLOOK_MAIL_WRITES_ENABLED!=true/,
    );
    assert.match(
      mailDraftsGate(
        effectiveOutlookPolicy(global, loaded({ mailDrafts: false })),
        'alpha',
        'create_draft',
      ) ?? '',
      /mailDrafts or mailWrites/,
    );
    assert.match(
      mailDraftsGate(
        effectiveOutlookPolicy(global, loaded({ mailRead: true })),
        'alpha',
        'update_draft',
      ) ?? '',
      /mailDrafts or mailWrites/,
    );
  });

  it('rejects a non-boolean value (fail closed)', () => {
    assert.throws(() => parseTenantPolicy({ mailDrafts: 'yes' }));
  });
});

describe('validateUpdateDraftArgs', () => {
  it('needs user, message_id and at least one field', () => {
    assert.throws(
      () => validateUpdateDraftArgs({ messageId: 'm', subject: 'S' }, caps),
      /user is required/,
    );
    assert.throws(
      () => validateUpdateDraftArgs({ user: 'u@allowed.test', subject: 'S' }, caps),
      /message_id is required/,
    );
    assert.throws(
      () => validateUpdateDraftArgs({ user: 'u@allowed.test', messageId: 'm' }, caps),
      /at least one of subject, body, to, cc, bcc/,
    );
    assert.throws(
      () =>
        validateUpdateDraftArgs(
          { user: 'u@allowed.test', messageId: '../send', subject: 'S' },
          caps,
        ),
      /message_id contains invalid characters/,
    );
    assert.throws(
      () =>
        validateUpdateDraftArgs({ user: 'u@allowed.test', messageId: 'a b', subject: 'S' }, caps),
      /message_id contains invalid characters/,
    );
    assert.throws(
      () => validateUpdateDraftArgs({ user: 'u@allowed.test', messageId: 'm', subject: ' ' }, caps),
      /subject must not be empty/,
    );
  });

  it('applies caps and allowedRecipientDomains like create_draft', () => {
    const strict = { ...caps, allowedRecipientDomains: ['allowed.test'] };
    assert.throws(
      () =>
        validateUpdateDraftArgs(
          { user: 'u@allowed.test', messageId: 'm', to: ['x@evil.test'] },
          strict,
        ),
      /refusing update_draft/,
    );
    assert.throws(
      () =>
        validateUpdateDraftArgs(
          { user: 'u@allowed.test', messageId: 'm', body: 'x'.repeat(101) },
          strict,
        ),
      /OUTLOOK_MAX_MAIL_BODY_CHARS/,
    );
    assert.throws(
      () =>
        validateUpdateDraftArgs(
          {
            user: 'u@allowed.test',
            messageId: 'm',
            to: ['a@allowed.test', 'b@allowed.test'],
            cc: ['c@allowed.test', 'd@allowed.test'],
          },
          strict,
        ),
      /OUTLOOK_MAX_MAIL_RECIPIENTS/,
    );
    const v = validateUpdateDraftArgs({ user: 'u@allowed.test', messageId: 'm', to: [] }, strict);
    assert.deepEqual(v.to, [], 'an empty list clears that list');
    assert.equal(v.cc, undefined, 'an omitted list is left alone');
  });
});

describe('updateDraft / createDraft Graph calls', () => {
  beforeEach(installStub);
  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it('checks isDraft, then PATCHes only the given fields on the message; no send-like endpoint', async () => {
    const r = await updateDraft(
      creds,
      {
        user: 'u@allowed.test',
        messageId: 'AAMk/Draft+001=',
        subject: 'New',
        to: ['a@allowed.test'],
      },
      caps,
    );
    assert.deepEqual(r.changed, ['subject', 'to']);
    const graph = calls.filter((c) => !c.url.includes('login.microsoftonline.com'));
    assert.deepEqual(
      graph.map((c) => c.method),
      ['GET', 'PATCH'],
    );
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      new URL(graph[0]!.url).pathname,
      '/v1.0/users/u%40allowed.test/messages/AAMk%2FDraft%2B001%3D',
      'the id is one encoded path segment',
    );
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      new URL(graph[1]!.url).pathname,
      '/v1.0/users/u%40allowed.test/messages/AAMk%2FDraft%2B001%3D',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(graph[1]!.body!), {
      subject: 'New',
      toRecipients: [{ emailAddress: { address: 'a@allowed.test' } }],
    });
    assert.equal(
      calls.some((c) => SEND_LIKE.test(new URL(c.url).pathname)),
      false,
    );
  });

  it('refuses a message that is not a draft without any PATCH', async () => {
    isDraft = false;
    await assert.rejects(
      () =>
        updateDraft(
          creds,
          { user: 'u@allowed.test', messageId: 'AAMkReceived', body: 'overwrite' },
          caps,
        ),
      (e: unknown) => e instanceof SafetyError && /not a draft/.test((e as Error).message),
    );
    assert.equal(
      calls.some((c) => c.method === 'PATCH'),
      false,
    );
  });

  it('an id crafted to look like a send path stays inside the message segment', async () => {
    await updateDraft(
      creds,
      { user: 'u@allowed.test', messageId: 'AAMk/send', subject: 'S' },
      caps,
    );
    for (const c of calls.filter((c) => !c.url.includes('login.microsoftonline.com'))) {
      assert.equal(SEND_LIKE.test(new URL(c.url).pathname), false, `${c.method} ${c.url}`);
    }
  });

  it('createDraft only POSTs /users/{u}/messages', async () => {
    await createDraft(
      creds,
      { user: 'u@allowed.test', subject: 'S', body: 'b', to: ['a@allowed.test'] },
      caps,
    );
    const graph = calls.filter((c) => !c.url.includes('login.microsoftonline.com'));
    assert.deepEqual(
      graph.map((c) => `${c.method} ${new URL(c.url).pathname}`),
      ['POST /v1.0/users/u%40allowed.test/messages'],
    );
  });
});

describe('no send path besides outlook_send_mail (source and manifest)', () => {
  const srcDir = join(here, '..', '..', 'src');
  const sources = readdirSync(srcDir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ f, text: readFileSync(join(srcDir, f), 'utf8') }));

  it('the only send endpoint in the server source is sendMail, used once in graph.ts', () => {
    const hits: string[] = [];
    for (const { f, text } of sources) {
      for (const m of text.matchAll(
        /[`'"][^`'"\n]*\/(send|reply|replyAll|forward|createReply|createReplyAll|createForward)\b[^`'"\n]*[`'"]/g,
      ))
        hits.push(`${f}: ${m[0]}`);
    }
    assert.deepEqual(hits, [], 'no /send, /reply, /forward or /createReply* path literal');
    const sendMailPaths = sources.flatMap(({ f, text }) =>
      [...text.matchAll(/`\/users\/\$\{[^}]+\}\/sendMail`/g)].map(() => f),
    );
    assert.deepEqual(sendMailPaths, ['graph.ts']);
  });

  it('outlook_send_mail is the only tool that can send; both draft tools are write tier', () => {
    const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
    const tools = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((m) => ({
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      name: m[1]!,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      tier: m[2]!,
    }));
    assert.deepEqual(
      tools.filter((t) => /send|reply|forward/i.test(t.name)).map((t) => t.name),
      ['outlook_send_mail'],
    );
    assert.equal(tools.find((t) => t.name === 'outlook_create_draft')?.tier, 'write');
    assert.equal(tools.find((t) => t.name === 'outlook_update_draft')?.tier, 'write');
    assert.ok((TOOL_NAMES as readonly string[]).includes('outlook_update_draft'));
  });
});

describe('draft-only tenant through MCP', () => {
  let policyDir: string;
  let credsDir: string;

  beforeEach(() => {
    installStub();
    policyDir = mkdtempSync(join(tmpdir(), 'outlook-draftonly-policy-'));
    credsDir = mkdtempSync(join(tmpdir(), 'outlook-draftonly-creds-'));
    writeFileSync(join(credsDir, 'alpha__TENANT_ID'), 'tid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_ID'), 'cid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_SECRET'), 'sec');
    // Draft-only, with a sendAs list present: send_mail must still be refused.
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({
        mailDrafts: true,
        sendAs: ['u@allowed.test'],
        allowedRecipientDomains: ['allowed.test'],
      }),
    );
  });
  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
    rmSync(policyDir, { recursive: true, force: true });
    rmSync(credsDir, { recursive: true, force: true });
  });

  it('create and update draft work; send_mail is refused before any Graph call', async () => {
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      OUTLOOK_MAIL_WRITES_ENABLED: 'true',
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const call = async (name: string, args: unknown) =>
      (
        await fetch(`http://127.0.0.1:${port}/mcp`, {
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
        })
      ).text();
    try {
      assert.match(
        await call('outlook_send_mail', {
          from: 'u@allowed.test',
          to: ['a@allowed.test'],
          subject: 'S',
          body: 'b',
        }),
        /mail writes disabled for tenant 'alpha'/,
      );
      assert.equal(calls.length, 0, 'send_mail refused without a token or Graph call');
      assert.match(
        await call('outlook_create_draft', {
          user: 'u@allowed.test',
          subject: 'S',
          body: 'b',
          to: ['a@allowed.test'],
        }),
        /created draft \(not sent\) id=AAMkDraft001/,
      );
      assert.match(
        await call('outlook_update_draft', {
          user: 'u@allowed.test',
          message_id: 'AAMkDraft001',
          body: 'v2',
        }),
        /updated draft \(not sent\) id=AAMkDraft001 mailbox=u@allowed.test changed=body/,
      );
      isDraft = false;
      assert.match(
        await call('outlook_update_draft', {
          user: 'u@allowed.test',
          message_id: 'AAMkSent',
          body: 'v3',
        }),
        /not a draft; refusing update_draft/,
      );
      assert.match(
        await call('outlook_update_draft', {
          user: 'u@allowed.test',
          message_id: 'AAMkDraft001',
          to: ['x@evil.test'],
        }),
        /refusing update_draft/,
      );
      assert.match(
        await call('outlook_whoami', {}),
        /mailDrafts=true[\s\S]*draftMailboxes=unset[\s\S]*mailDraftsEnabled: true/,
      );
      assert.equal(
        calls.some((c) => SEND_LIKE.test(new URL(c.url).pathname)),
        false,
        'no send-like Graph endpoint was called',
      );
    } finally {
      srv.close();
    }
  });
});

describe('draftMailboxes narrows create and update draft', () => {
  let policyDir: string;
  let credsDir: string;

  beforeEach(() => {
    installStub();
    policyDir = mkdtempSync(join(tmpdir(), 'outlook-draftboxes-policy-'));
    credsDir = mkdtempSync(join(tmpdir(), 'outlook-draftboxes-creds-'));
    writeFileSync(join(credsDir, 'alpha__TENANT_ID'), 'tid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_ID'), 'cid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_SECRET'), 'sec');
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({
        mailDrafts: true,
        draftMailboxes: ['Agent@Allowed.Test'],
        allowedRecipientDomains: ['allowed.test'],
      }),
    );
  });
  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
    rmSync(policyDir, { recursive: true, force: true });
    rmSync(credsDir, { recursive: true, force: true });
  });

  it('refuses a mailbox outside the list before any token or Graph call; an allowed mailbox works', async () => {
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      OUTLOOK_MAIL_WRITES_ENABLED: 'true',
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const call = async (name: string, args: unknown) =>
      (
        await fetch(`http://127.0.0.1:${port}/mcp`, {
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
        })
      ).text();
    try {
      for (const user of [
        'other@allowed.test',
        '00000000-0000-0000-0000-000000000001',
        'Boss <agent@allowed.test>',
      ]) {
        assert.match(
          await call('outlook_create_draft', {
            user,
            subject: 'S',
            body: 'b',
            to: ['a@allowed.test'],
          }),
          /draftMailboxes/,
          user,
        );
        assert.match(
          await call('outlook_update_draft', { user, message_id: 'AAMkDraft001', body: 'v2' }),
          /draftMailboxes/,
          user,
        );
      }
      assert.equal(
        calls.length,
        0,
        'a mailbox outside draftMailboxes is refused with no token and no Graph call',
      );
      assert.match(
        await call('outlook_whoami', {}),
        /draftMailboxes=1 entries[\s\S]*mailWritesEnabled: false[\s\S]*mailDraftsEnabled: true/,
      );
      assert.equal(calls.length, 0, 'whoami does not call Graph');
      assert.match(
        await call('outlook_create_draft', {
          user: 'AGENT@allowed.test',
          subject: 'S',
          body: 'b',
          to: ['a@allowed.test'],
        }),
        /created draft \(not sent\) id=AAMkDraft001 mailbox=AGENT@allowed.test/,
      );
      assert.match(
        await call('outlook_update_draft', {
          user: 'agent@ALLOWED.test',
          message_id: 'AAMkDraft001',
          body: 'v2',
        }),
        /updated draft \(not sent\) id=AAMkDraft001 mailbox=agent@ALLOWED.test changed=body/,
      );
      assert.ok(
        calls.some((c) => c.url.includes('login.microsoftonline.com')),
        'an allowed mailbox may acquire a token',
      );
      assert.equal(
        calls.some((c) => SEND_LIKE.test(new URL(c.url).pathname)),
        false,
      );
      const loaded = effectiveOutlookPolicy(
        loadOutlookPolicy({ OUTLOOK_MAIL_WRITES_ENABLED: 'true' } as NodeJS.ProcessEnv),
        {
          state: 'loaded',
          source: join(policyDir, 'alpha.json'),
          policy: parseTenantPolicy({ mailDrafts: true, draftMailboxes: ['Agent@Allowed.Test'] }),
        },
      );
      assert.equal(draftMailboxGate(loaded, 'alpha', 'agent@allowed.test', 'create_draft'), null);
    } finally {
      srv.close();
    }
  });

  it('a bad draftMailboxes shape fails closed for that tenant (no token, no Graph)', async () => {
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ mailDrafts: true, draftMailboxes: ['Boss <agent@allowed.test>'] }),
    );
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      OUTLOOK_MAIL_WRITES_ENABLED: 'true',
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const call = async (name: string, args: unknown) =>
      (
        await fetch(`http://127.0.0.1:${port}/mcp`, {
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
        })
      ).text();
    try {
      assert.match(
        await call('outlook_create_draft', { user: 'agent@allowed.test', subject: 'S', body: 'b' }),
        /tenant policy for 'alpha' is invalid/,
      );
      assert.match(
        await call('outlook_update_draft', {
          user: 'agent@allowed.test',
          message_id: 'AAMkDraft001',
          body: 'v2',
        }),
        /tenant policy for 'alpha' is invalid/,
      );
      assert.equal(calls.length, 0);
    } finally {
      srv.close();
    }
  });
});
