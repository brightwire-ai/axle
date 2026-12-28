/**
 * Opt-in persona- and recipient-allowlist-scoped Gmail send (issue #2361):
 *  - Default off: sending is disabled and gmail_send is hidden from tools/list and rejected on
 *    tools/call for tenants without mailSend or with invalid tenant policy.
 *  - Strict tenant policy: mailSend requires exactly one lowercase persona, one plain mailbox,
 *    and a non-empty list of exact plain email addresses (no wildcards, no domains, no malformed
 *    addresses, no boolean mailSend: true).
 *  - Persona isolation: only the single named persona (verified via Ed25519 v2 X-Axle-Persona)
 *    sees gmail_send in tools/list and can invoke it; every other persona (or missing persona)
 *    stays strictly draft-only, with gmail_send hidden and rejected fail-closed.
 *  - Mailbox & exact recipient enforcement: mailbox must match both MAILBOXES and mailSend.mailbox;
 *    to must be non-empty; EVERY address across to, cc, and bcc must be a plain ASCII email address
 *    matching mailSend.allowedRecipients (case-insensitive exact match); display-name spoofing,
 *    comma/semicolon smuggling, header injection, subdomain/domain mismatch, plus-addressing,
 *    non-ASCII homoglyphs, and empty entries fail closed BEFORE any token or Google call.
 *  - Scope discipline: reuses existing gmail.compose token only (no gmail.send or gmail.modify).
 *  - Audit logging: every send attempt (allow and deny) emits a structured audit log without
 *    leaking message body, subject, or credentials/tokens.
 * Stubbed fetch, no network.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearTokenCache } from '../google-auth.js';
import { setFetchImpl } from '../http.js';
import { SIGNATURE_SCOPE } from '../policy.js';
import { createApp, type SendAuditEntry, TOOL_NAMES } from '../server.js';
import {
  isSendPersonaAllowed,
  parseStrictEmailAddress,
  parseTenantPolicy,
  sendGate,
} from '../tenant-policy.js';

const MAILBOX = 'sales@example.com';
const OTHER_MAILBOX = 'ops@example.com';
const ALLOWED_A = 'alice@example.com';
const ALLOWED_B = 'bob@example.com';
const AUTHORIZED_PERSONA = 'santiago-sales';
const OTHER_PERSONA = 'marcos-markets';
const COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
const READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
const ENDPOINTS = {
  GCE_METADATA_URL: 'http://metadata.example.com/token',
  GOOGLE_IAMCREDENTIALS_BASE: 'https://iam.example.com/v1',
  GOOGLE_OAUTH_TOKEN_URL: 'https://oauth.example.com/token',
  GMAIL_API_BASE: 'https://gmail.example.com/gmail/v1',
};

type Call = { url: string; method: string; body?: string; scope?: string };
let calls: Call[] = [];
let sendStatus = 200;
let sourceMessage: unknown = null;
let aliases: unknown[] = [];

function installStub(): void {
  calls = [];
  sendStatus = 200;
  sourceMessage = null;
  aliases = [];
  clearTokenCache();
  // biome-ignore lint/suspicious/noExplicitAny: stub fetch signature
  setFetchImpl(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let scope: string | undefined;
    if (url.includes('iam.example.com')) {
      scope = JSON.parse(JSON.parse(String(init.body)).payload).scope;
    }
    calls.push({ url, method, body: init?.body != null ? String(init.body) : undefined, scope });
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url.includes('metadata.example.com'))
      return json(200, {
        access_token: 'ya29.META-1111111111111111111111111111',
        expires_in: 3599,
      });
    if (url.includes('iam.example.com'))
      return json(200, { signedJwt: 'eyJhbGciOiJSUzI1NiJ9.eyJmYWtlIjoidHJ1ZSJ9.c2lnbmF0dXJl' }); // gitleaks:allow
    if (url.endsWith('/settings/sendAs')) return json(200, { sendAs: aliases });
    if (url.includes('oauth.example.com'))
      return json(200, {
        access_token: 'ya29.COMPOSE-TOKEN-22222222222222222222',
        expires_in: 3599,
      });
    const parsed = new URL(url);
    if (method === 'GET' && /^\/gmail\/v1\/users\/me\/messages\/[^/]+$/.test(parsed.pathname)) {
      return json(200, sourceMessage ?? {});
    }
    if (method === 'POST' && parsed.pathname === '/gmail/v1/users/me/messages/send') {
      if (sendStatus !== 200) {
        return json(sendStatus, { error: { code: sendStatus, message: 'upstream send error' } });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { threadId?: string };
      return json(200, {
        id: '18f9send1',
        threadId: body.threadId ?? '18f9thread1',
        labelIds: ['SENT'],
      });
    }
    if (method === 'POST' && parsed.pathname === '/gmail/v1/users/me/drafts') {
      return json(200, {
        id: 'r-draft-1',
        message: { id: '18f0a1', threadId: '18f0a1', labelIds: ['DRAFT'] },
      });
    }
    return json(404, { error: `no stub for ${method} ${url}` });
  });
}

function decodeRaw(raw: string): string {
  return Buffer.from(raw, 'base64url').toString('utf8');
}

describe('issue #2361: tenant policy mailSend parsing', () => {
  it('accepts one persona, one mailbox, and exact recipient allowlist (normalized and deduped)', () => {
    const parsed = parseTenantPolicy({
      mailDrafts: true,
      mailSend: {
        persona: AUTHORIZED_PERSONA,
        mailbox: 'Sales@Example.COM',
        allowedRecipients: ['Alice@Example.COM', 'bob@example.com', 'alice@example.com'],
      },
    });
    assert.deepEqual(parsed, {
      mailDrafts: true,
      mailSend: {
        persona: AUTHORIZED_PERSONA,
        mailbox: MAILBOX,
        allowedRecipients: [ALLOWED_A, ALLOWED_B],
      },
    });
  });

  it('fails closed on boolean mailSend, missing fields, empty allowlist, wildcards, domains, malformed addresses, and bad personas', () => {
    const badPolicies: unknown[] = [
      { mailSend: true },
      { mailSend: false },
      { mailSend: null },
      { mailSend: [] },
      { mailSend: {} },
      { mailSend: { persona: AUTHORIZED_PERSONA, mailbox: MAILBOX } },
      { mailSend: { persona: AUTHORIZED_PERSONA, allowedRecipients: [ALLOWED_A] } },
      { mailSend: { mailbox: MAILBOX, allowedRecipients: [ALLOWED_A] } },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: [],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['*@example.com'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['@example.com'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['example.com'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['"Alice" <alice@example.com>'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['alice@example.com, bob@example.com'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['alice%evil@example.com'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['evil!alice@example.com'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['alice@127.0.0.1'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: ['alice@ex\u0430mple.com'],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: 'Sales <sales@example.com>',
          allowedRecipients: [ALLOWED_A],
        },
      },
      {
        mailSend: {
          persona: '*',
          mailbox: MAILBOX,
          allowedRecipients: [ALLOWED_A],
        },
      },
      {
        mailSend: {
          persona: 'Santiago-Sales',
          mailbox: MAILBOX,
          allowedRecipients: [ALLOWED_A],
        },
      },
      {
        mailSend: {
          persona: [AUTHORIZED_PERSONA],
          mailbox: MAILBOX,
          allowedRecipients: [ALLOWED_A],
        },
      },
      {
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: [ALLOWED_A],
          allowedDomains: ['example.com'],
        },
      },
    ];
    for (const bad of badPolicies) {
      assert.throws(() => parseTenantPolicy(bad), `must reject ${JSON.stringify(bad)}`);
    }
  });
});

describe('issue #2361: opt-in gmail_send through MCP (signed persona, visibility, allowlist, audit)', () => {
  let policyDir: string;
  beforeEach(() => {
    installStub();
    policyDir = mkdtempSync(join(tmpdir(), 'gmail-send-policy-'));
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({
        mailDrafts: true,
        draftMailboxes: [MAILBOX, OTHER_MAILBOX],
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: [ALLOWED_A, ALLOWED_B],
        },
      }),
    );
    writeFileSync(
      join(policyDir, 'draftonly.json'),
      JSON.stringify({ mailDrafts: true, draftMailboxes: [MAILBOX] }),
    );
    writeFileSync(join(policyDir, 'broken.json'), '{not valid json');
  });
  afterEach(() => {
    setFetchImpl(null);
    clearTokenCache();
    rmSync(policyDir, { recursive: true, force: true });
  });

  it('registers gmail_send, hides it from unauthorized/default-off callers, enforces exact allowlist, and audit-logs safely', async () => {
    assert.ok((TOOL_NAMES as readonly string[]).includes('gmail_send'));
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const auditLogs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      auditLogs.push(args.map((a) => String(a)).join(' '));
    };

    const { app } = createApp({
      ...ENDPOINTS,
      MCP_TENANT_POLICY_DIR: policyDir,
      AXLE_TENANT_PUBLIC_KEY: pubPem,
      GMAIL__ALPHA__DWD_GSA_EMAIL: 'alpha-gmail@example-project.iam.gserviceaccount.com',
      GMAIL__ALPHA__MAILBOXES: `${MAILBOX},${OTHER_MAILBOX}`,
      GMAIL__DRAFTONLY__DWD_GSA_EMAIL: 'draftonly-gmail@example-project.iam.gserviceaccount.com',
      GMAIL__DRAFTONLY__MAILBOXES: MAILBOX,
      GMAIL__BROKEN__DWD_GSA_EMAIL: 'broken-gmail@example-project.iam.gserviceaccount.com',
      GMAIL__BROKEN__MAILBOXES: MAILBOX,
    } as NodeJS.ProcessEnv);

    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;

    let reqSeq = 0;
    const signedHeaders = (slug: string, persona?: string) => {
      const reqId = `req-${++reqSeq}`;
      const ts = Date.now();
      const payload = persona ? `${slug}\n${persona}\n${reqId}\n${ts}` : `${slug}\n${reqId}\n${ts}`;
      const ver = persona ? 'v2' : 'v1';
      const sig = `${ver}.${ts}.${sign(null, Buffer.from(payload), privateKey).toString('base64url')}`;
      return {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': slug,
        'x-axle-request-id': reqId,
        'x-axle-tenant-signature': sig,
        ...(persona ? { 'x-axle-persona': persona } : {}),
      };
    };

    const rpc = async (slug: string, body: unknown, persona?: string) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: signedHeaders(slug, persona),
        body: JSON.stringify(body),
      });

    const listTools = async (slug: string, persona?: string) =>
      (
        await rpc(slug, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, persona)
      ).text();

    const callTool = async (slug: string, name: string, args: unknown, persona?: string) =>
      (
        await rpc(
          slug,
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
          persona,
        )
      ).text();

    try {
      // 1. Default-off tenant (draftonly): gmail_send is hidden in tools/list and rejected on tools/call.
      const draftOnlyList = await listTools('draftonly', AUTHORIZED_PERSONA);
      assert.ok(!draftOnlyList.includes('"gmail_send"'), 'default-off tenant hides gmail_send');
      const draftOnlyCall = await callTool(
        'draftonly',
        'gmail_send',
        { mailbox: MAILBOX, to: [ALLOWED_A], subject: 'Hi', body: 'SECRET-BODY-1' },
        AUTHORIZED_PERSONA,
      );
      assert.match(draftOnlyCall, /disabled|error|refusing/i);

      // 2. Invalid policy tenant (broken): gmail_send hidden and rejected fail-closed.
      const brokenList = await listTools('broken', AUTHORIZED_PERSONA);
      assert.ok(!brokenList.includes('"gmail_send"'), 'invalid policy hides gmail_send');
      const brokenCall = await callTool(
        'broken',
        'gmail_send',
        { mailbox: MAILBOX, to: [ALLOWED_A], subject: 'Hi', body: 'SECRET-BODY-2' },
        AUTHORIZED_PERSONA,
      );
      assert.match(brokenCall, /disabled|error|refusing/i);

      // 3. Opted-in tenant with unauthorized persona or missing persona: hidden AND rejected; drafts still work.
      const otherList = await listTools('alpha', OTHER_PERSONA);
      assert.ok(!otherList.includes('"gmail_send"'), 'other persona cannot see gmail_send');
      assert.ok(otherList.includes('"gmail_create_draft"'), 'other persona keeps draft tools');
      const noPersonaList = await listTools('alpha');
      assert.ok(!noPersonaList.includes('"gmail_send"'), 'missing persona cannot see gmail_send');
      const otherCall = await callTool(
        'alpha',
        'gmail_send',
        { mailbox: MAILBOX, to: [ALLOWED_A], subject: 'Hi', body: 'SECRET-BODY-3' },
        OTHER_PERSONA,
      );
      assert.match(otherCall, /disabled|error|refusing/i);
      const noPersonaCall = await callTool('alpha', 'gmail_send', {
        mailbox: MAILBOX,
        to: [ALLOWED_A],
        subject: 'Hi',
        body: 'SECRET-BODY-4',
      });
      assert.match(noPersonaCall, /disabled|error|refusing/i);

      // Unauthorized persona gmail_status reports send: false and does not leak send policy.
      const otherStatus = await callTool('alpha', 'gmail_status', {}, OTHER_PERSONA);
      assert.match(otherStatus, /\\"send\\": false/);
      assert.ok(
        !otherStatus.includes(ALLOWED_A),
        'status does not leak allowlist to other personas',
      );

      // Zero Google calls so far across all denials.
      assert.equal(calls.length, 0, 'every unauthorized send refusal makes zero network calls');

      // Other persona can still create drafts.
      const otherDraft = await callTool(
        'alpha',
        'gmail_create_draft',
        { mailbox: MAILBOX, subject: 'Draft', body: 'Draft body', includeSignature: false },
        OTHER_PERSONA,
      );
      assert.match(otherDraft, /\\"draftId\\": \\"r-draft-1\\"/);
      calls = [];

      // 4. Opted-in tenant + authorized persona: gmail_send IS visible in tools/list and gmail_status.
      const authList = await listTools('alpha', AUTHORIZED_PERSONA);
      assert.ok(authList.includes('"gmail_send"'), 'authorized persona sees gmail_send');
      const authStatus = await callTool('alpha', 'gmail_status', {}, AUTHORIZED_PERSONA);
      assert.match(authStatus, /\\"send\\": true/);
      assert.match(authStatus, /alice@example\.com/);

      // 5. Wrong mailbox (even though ops@example.com is on MAILBOXES!) fails closed with zero calls.
      const wrongMailbox = await callTool(
        'alpha',
        'gmail_send',
        { mailbox: OTHER_MAILBOX, to: [ALLOWED_A], subject: 'Hi', body: 'SECRET-BODY-5' },
        AUTHORIZED_PERSONA,
      );
      assert.match(wrongMailbox, /isError|mailSend/);

      // 6. Recipient & header attacks all fail closed BEFORE any token or Google call.
      const badSendArgs: Array<{ label: string; args: Record<string, unknown> }> = [
        {
          label: 'empty to',
          args: { mailbox: MAILBOX, to: [], subject: 'S', body: 'SECRET-BODY' },
        },
        {
          label: 'same-domain non-allowlisted to',
          args: {
            mailbox: MAILBOX,
            to: ['charlie@example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'subdomain mismatch',
          args: {
            mailbox: MAILBOX,
            to: ['alice@sub.example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'plus-addressing mismatch',
          args: {
            mailbox: MAILBOX,
            to: ['alice+tag@example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'unallowlisted cc',
          args: {
            mailbox: MAILBOX,
            to: [ALLOWED_A],
            cc: ['outsider@example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'unallowlisted bcc',
          args: {
            mailbox: MAILBOX,
            to: [ALLOWED_A],
            bcc: ['outsider@example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'display-name spoofing',
          args: {
            mailbox: MAILBOX,
            to: ['"alice@example.com" <attacker@evil.example.com>'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'display name wrapping allowlisted',
          args: {
            mailbox: MAILBOX,
            to: ['Alice <alice@example.com>'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'comma smuggling',
          args: {
            mailbox: MAILBOX,
            to: ['alice@example.com, attacker@evil.example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'semicolon smuggling',
          args: {
            mailbox: MAILBOX,
            to: ['alice@example.com; attacker@evil.example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'CRLF injection in recipient',
          args: {
            mailbox: MAILBOX,
            to: ['alice@example.com\r\nBcc: attacker@evil.example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'CRLF injection in subject',
          args: {
            mailbox: MAILBOX,
            to: [ALLOWED_A],
            subject: 'Hi\r\nBcc: attacker@evil.example.com',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'empty element in to',
          args: {
            mailbox: MAILBOX,
            to: [ALLOWED_A, ''],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'non-ASCII homoglyph',
          args: {
            mailbox: MAILBOX,
            to: ['alice@ex\u0430mple.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
        {
          label: 'percent routing',
          args: {
            mailbox: MAILBOX,
            to: ['attacker%evil.example.com@example.com'],
            subject: 'S',
            body: 'SECRET-BODY',
          },
        },
      ];
      for (const { label, args } of badSendArgs) {
        const res = await callTool('alpha', 'gmail_send', args, AUTHORIZED_PERSONA);
        assert.match(res, /"isError":\s*true/, `${label} must fail closed`);
      }
      assert.equal(calls.length, 0, 'all recipient/header/mailbox denials make zero network calls');

      // 7. Happy path: authorized persona + exact allowlisted recipients (case-insensitive) + reply threading.
      clearTokenCache();
      sourceMessage = {
        id: '18c0b1',
        threadId: '18c0a0',
        payload: {
          headers: [{ name: 'Message-Id', value: '<orig-1@example.com>' }],
        },
      };
      aliases = [{ sendAsEmail: MAILBOX, signature: '<b>Sales Team</b>' }];
      const okRes = await callTool(
        'alpha',
        'gmail_send',
        {
          mailbox: 'Sales@Example.COM',
          to: ['Alice@Example.COM'],
          cc: ['BOB@example.com'],
          subject: 'CONFIDENTIAL-SUBJECT-MARKER',
          body: 'CONFIDENTIAL-BODY-MARKER',
          source_thread_id: '18c0a0',
          source_message_id: '18c0b1',
        },
        AUTHORIZED_PERSONA,
      );
      assert.doesNotMatch(okRes, /"isError":\s*true/);
      assert.match(okRes, /\\"sent\\": true/);
      assert.match(okRes, /\\"messageId\\": \\"18f9send1\\"/);
      assert.match(okRes, /\\"threadId\\": \\"18c0a0\\"/);

      const gmailCalls = calls.filter((c) => c.url.startsWith('https://gmail.example.com/'));
      assert.deepEqual(
        gmailCalls.map((c) => `${c.method} ${new URL(c.url).pathname}`),
        [
          'GET /gmail/v1/users/me/messages/18c0b1',
          'GET /gmail/v1/users/me/settings/sendAs',
          'POST /gmail/v1/users/me/messages/send',
        ],
      );
      assert.deepEqual(
        calls.filter((c) => c.scope).map((c) => c.scope),
        [READONLY, SIGNATURE_SCOPE, COMPOSE],
        'send reuses gmail.compose only; never requests gmail.send or gmail.modify',
      );
      const sendPayload = JSON.parse(gmailCalls[2]?.body ?? '{}') as {
        raw: string;
        threadId?: string;
      };
      assert.equal(sendPayload.threadId, '18c0a0');
      const rawMime = decodeRaw(sendPayload.raw);
      assert.match(
        rawMime,
        /^From: sales@example\.com\r\nTo: alice@example\.com\r\nCc: bob@example\.com\r\nSubject: CONFIDENTIAL-SUBJECT-MARKER\r\nIn-Reply-To: <orig-1@example\.com>\r\nReferences: <orig-1@example\.com>\r\n/,
      );

      // 8. Audit logs: recorded both denials and allow, and NEVER leaked body, subject, or tokens.
      const sendAudits = auditLogs
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter((e) => e && e.type === 'mcp.gmail.send');
      assert.ok(
        sendAudits.some((e) => e.decision === 'deny' && e.tenant === 'draftonly'),
        'default-off denial is audited',
      );
      assert.ok(
        sendAudits.some(
          (e) => e.decision === 'deny' && e.tenant === 'alpha' && e.persona === OTHER_PERSONA,
        ),
        'unauthorized persona denial is audited',
      );
      assert.ok(
        sendAudits.some(
          (e) =>
            e.decision === 'allow' &&
            e.tenant === 'alpha' &&
            e.persona === AUTHORIZED_PERSONA &&
            e.mailbox === MAILBOX &&
            e.messageId === '18f9send1',
        ),
        'successful send is audited',
      );
      const allAuditText = auditLogs.join('\n');
      assert.ok(!allAuditText.includes('SECRET-BODY'), 'audit logs never contain denied bodies');
      assert.ok(
        !allAuditText.includes('CONFIDENTIAL-BODY-MARKER'),
        'audit logs never contain sent bodies',
      );
      assert.ok(
        !allAuditText.includes('CONFIDENTIAL-SUBJECT-MARKER'),
        'audit logs never contain subjects',
      );
      assert.ok(!allAuditText.includes('ya29.'), 'audit logs never contain access tokens');
      assert.ok(!allAuditText.includes('eyJhbGci'), 'audit logs never contain JWTs');

      // 9. HTML-only send with allowlisted bcc + includeSignature=false succeeds.
      calls = [];
      const htmlRes = await callTool(
        'alpha',
        'gmail_send',
        {
          mailbox: MAILBOX,
          to: [ALLOWED_A],
          bcc: [ALLOWED_B],
          subject: 'HTML Send',
          bodyHtml: '<p>Hello <b>team</b></p>',
          includeSignature: false,
        },
        AUTHORIZED_PERSONA,
      );
      assert.doesNotMatch(htmlRes, /"isError":\s*true/);
      assert.match(htmlRes, /\\"sent\\": true/);
      const htmlSendCall = calls.find((c) => c.url.endsWith('/messages/send'));
      assert.ok(htmlSendCall?.body);
      const htmlRaw = decodeRaw(JSON.parse(htmlSendCall.body).raw);
      assert.match(htmlRaw, /\r\nBcc: bob@example\.com\r\n/);
      assert.match(htmlRaw, /Content-Type: multipart\/alternative/);

      // 10. Upstream Gmail 500 error returns scrubbed error and audits deny without body.
      sendStatus = 500;
      const errRes = await callTool(
        'alpha',
        'gmail_send',
        {
          mailbox: MAILBOX,
          to: [ALLOWED_A],
          subject: 'Error Subject',
          body: 'SECRET-BODY-UPSTREAM-500',
          includeSignature: false,
        },
        AUTHORIZED_PERSONA,
      );
      assert.match(errRes, /"isError":\s*true/);
      assert.match(errRes, /Gmail POST \/messages\/send.*500/);
      assert.ok(!auditLogs.join('\n').includes('SECRET-BODY-UPSTREAM-500'));

      // 11. Tampered X-Axle-Persona header is rejected with HTTP 401 before MCP.
      const tamperedHeaders = {
        ...signedHeaders('alpha', OTHER_PERSONA),
        'x-axle-persona': AUTHORIZED_PERSONA,
      };
      const tamperedRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: tamperedHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(tamperedRes.status, 401);
    } finally {
      console.log = origLog;
      srv.close();
    }
  });

  it('mailSend.mailbox narrows MAILBOXES and never widens it; strict parser rejects trailing CRLF, wildcards, dots, and zero-width chars', async () => {
    for (const bad of [
      'alice@example.com\r\n',
      '\nalice@example.com',
      'alice@example.com\0',
      'sales*@example.com',
      '.alice@example.com',
      'alice.@example.com',
      'a..b@example.com',
      'alice@example.com\u200b',
      `${'a'.repeat(65)}@example.com`,
      `${'a'.repeat(60)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}.${'f'.repeat(60)}.com`,
    ]) {
      assert.equal(parseStrictEmailAddress(bad).ok, false, `must reject ${JSON.stringify(bad)}`);
    }
    assert.deepEqual(parseStrictEmailAddress('Alice.Smith+1@Example.COM'), {
      ok: true,
      address: 'alice.smith+1@example.com',
    });

    const loaded = {
      state: 'loaded' as const,
      source: '/p/alpha.json',
      policy: parseTenantPolicy({
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: MAILBOX,
          allowedRecipients: [ALLOWED_A],
        },
      }),
    };
    assert.equal(isSendPersonaAllowed(loaded, AUTHORIZED_PERSONA), true);
    assert.equal(isSendPersonaAllowed(loaded, OTHER_PERSONA), false);
    assert.equal(isSendPersonaAllowed(loaded, null), false);
    assert.equal(
      sendGate(loaded, 'alpha', AUTHORIZED_PERSONA, MAILBOX, {
        to: [ALLOWED_A],
        cc: [],
        bcc: [],
      }),
      null,
    );
    assert.match(
      sendGate(loaded, 'alpha', OTHER_PERSONA, MAILBOX, { to: [ALLOWED_A], cc: [], bcc: [] }) ?? '',
      /not authorized/,
    );

    // Tenant policy names a mailbox NOT in int--gmail--alpha--MAILBOXES: must fail closed.
    const audits: SendAuditEntry[] = [];
    const narrowDir = mkdtempSync(join(tmpdir(), 'gmail-send-narrow-'));
    writeFileSync(
      join(narrowDir, 'alpha.json'),
      JSON.stringify({
        mailSend: {
          persona: AUTHORIZED_PERSONA,
          mailbox: 'unlisted@example.com',
          allowedRecipients: [ALLOWED_A],
        },
      }),
    );
    const { app } = createApp(
      {
        ...ENDPOINTS,
        MCP_TENANT_POLICY_DIR: narrowDir,
        GMAIL__ALPHA__DWD_GSA_EMAIL: 'alpha-gmail@example-project.iam.gserviceaccount.com',
        GMAIL__ALPHA__MAILBOXES: MAILBOX,
      } as NodeJS.ProcessEnv,
      { onSendAudit: (e) => audits.push(e) },
    );
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await (
        await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'x-axle-tenant': 'alpha',
            'x-axle-persona': AUTHORIZED_PERSONA,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'gmail_send',
              arguments: {
                mailbox: 'unlisted@example.com',
                to: [ALLOWED_A],
                subject: 'Test',
                body: 'Body',
                includeSignature: false,
              },
            },
          }),
        })
      ).text();
      assert.match(res, /not on tenant 'alpha' Gmail allowlist/);
      assert.equal(calls.length, 0);
      assert.equal(audits.length, 1);
      assert.equal(audits[0]?.decision, 'deny');
    } finally {
      srv.close();
      rmSync(narrowDir, { recursive: true, force: true });
    }
  });
});
