/**
 * Scheduled automation send/delete approver gate tests (Spoke Build Lane Phase 4, L404/L405).
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { sha256Hex } from '../auth.js';
import {
  classifyAutomationTool,
  decideAutomationGate,
  parseAutomationIsoTimestamp,
  parseCronTurn,
} from '../guards.js';
import { createGateway } from '../server.js';
import type { AuditRecord, PolicyDocument } from '../types.js';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const FUTURE_ISO = '2027-01-15T00:00:00Z';
const PAST_ISO = '2026-12-15T11:59:59Z';

const TOKEN_DEFAULT = ['EXAMPLE', 'cron', 'default', '0123456789'].join('-');
const TOKEN_PERMISSIVE = ['EXAMPLE', 'cron', 'permissive', '0123456789'].join('-');
const TOKEN_GUARDED = ['EXAMPLE', 'cron', 'guarded', '0123456789'].join('-');

test('parseAutomationIsoTimestamp accepts strict RFC 3339 timestamps and rejects bad dates', () => {
  assert.equal(
    parseAutomationIsoTimestamp('2027-01-15T00:00:00Z'),
    Date.parse('2027-01-15T00:00:00Z'),
  );
  assert.equal(
    parseAutomationIsoTimestamp('2027-01-15T00:00:00.250-05:00'),
    Date.parse('2027-01-15T00:00:00.250-05:00'),
  );
  for (const bad of [
    '',
    'not-a-date',
    '2027-01-15',
    '2027-01-15T00:00:00',
    '2026-02-30T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-01-01T25:00:00Z',
    '2026-01-01T00:00:00+25:00',
  ]) {
    assert.equal(parseAutomationIsoTimestamp(bad), null, `expected null for ${bad}`);
  }
});

test('parseCronTurn distinguishes cron from interactive turns and fails closed on malformed cron headers', () => {
  assert.equal(parseCronTurn(undefined), null);
  assert.equal(parseCronTurn(''), null);
  assert.equal(parseCronTurn('v1;via=channel;persona=main;turn=r1;msg=m1;exp=1800000000000'), null);
  assert.equal(
    parseCronTurn('v1;via=delegated;persona=marketing;turn=r1;msg=m1;exp=1800000000000'),
    null,
  );

  const bare = parseCronTurn('v1;via=cron;persona=ops;turn=cron-1');
  assert.ok(bare);
  assert.equal(bare.malformed, false);
  assert.equal(bare.approverPresent, false);
  assert.equal(bare.approver, null);
  assert.equal(bare.turn, 'cron-1');

  const approved = parseCronTurn(
    `v1;via=cron;persona=ops;turn=cron-2;approver=admin@example.com;cap=5;expiresAt=${FUTURE_ISO}`,
  );
  assert.ok(approved);
  assert.equal(approved.malformed, false);
  assert.equal(approved.approverPresent, true);
  assert.equal(approved.approverValid, true);
  assert.equal(approved.approver, 'admin@example.com');
  assert.equal(approved.capRaw, '5');
  assert.equal(approved.expiresAtRaw, FUTURE_ISO);

  // Duplicate keys, malformed segment, unknown version, oversized header, or array claiming cron fail closed.
  assert.equal(
    parseCronTurn('v1;via=cron;approver=a@example.com;approver=b@example.com')?.malformed,
    true,
  );
  assert.equal(parseCronTurn('v1;via=cron;broken-segment;approver=a@example.com')?.malformed, true);
  assert.equal(parseCronTurn('v2;via=cron;approver=a@example.com')?.malformed, true);
  assert.equal(
    parseCronTurn(`v1;via=cron;approver=a@example.com;pad=${'x'.repeat(600)}`)?.malformed,
    true,
  );
  assert.equal(parseCronTurn(['v1;via=cron', 'v1;via=channel'])?.malformed, true);
  assert.equal(parseCronTurn('v1;VIA=cron;approver=a@example.com')?.malformed, true);
  assert.equal(parseCronTurn('v1; via=cron;approver=a@example.com')?.malformed, true);
});

test('classifyAutomationTool identifies send, delete, destructive, and recipient-effect tools', () => {
  // Send tools
  for (const name of [
    'outlook_send_mail',
    'outlook_send',
    'gmail_send',
    'email_send',
    'mail_send',
    'mail_send_reply',
    'send_email',
    'sendMail',
  ]) {
    assert.equal(classifyAutomationTool(name, 'write'), 'send', name);
  }
  assert.equal(classifyAutomationTool('custom_notify', 'send'), 'send');
  assert.equal(classifyAutomationTool('custom_webhook', 'external_send'), 'send');
  assert.equal(
    classifyAutomationTool('outlook_create_event', 'write', { recipients: ['attendees'] }),
    'send',
  );

  // Delete / destructive tools
  for (const name of [
    'sharepoint_delete_item',
    'planka_delete_card',
    'delete_record',
    'deleteItem',
    'sharepoint_excel_insert_delete',
  ]) {
    assert.equal(classifyAutomationTool(name, 'write'), 'delete', name);
  }
  assert.equal(classifyAutomationTool('outlook_cancel_event', 'destructive'), 'delete');
  assert.equal(classifyAutomationTool('custom_purge', 'delete'), 'delete');

  // Read and non-send/non-delete internal writes stay unaffected
  assert.equal(classifyAutomationTool('planka_list_projects', 'read'), null);
  assert.equal(classifyAutomationTool('get_sender', 'read'), null);
  assert.equal(classifyAutomationTool('outlook_create_draft', 'write'), null);
  assert.equal(classifyAutomationTool('planka_create_card', 'write'), null);
  assert.equal(classifyAutomationTool('sharepoint_upload_file', 'write'), null);
});

test('decideAutomationGate pure checks cover missing/invalid/expired/cap cases', () => {
  const doc: PolicyDocument = {
    servers: {
      mail: {
        upstream: 'http://127.0.0.1:9999',
        tools: { mail_send: 'write', mail_status: 'read' },
        effects: { mail_send: { recipients: ['to'] } },
      },
    },
    policySets: {},
    tenants: {},
  };
  const call = [{ id: 1, tool: 'mail_send', arguments: { to: 'a@example.com' } }];

  const noApprover = decideAutomationGate(doc, 'mail', call, parseCronTurn('v1;via=cron'), NOW);
  assert.equal(noApprover.denial?.code, 'missing-approver');

  const emptyApprover = decideAutomationGate(
    doc,
    'mail',
    call,
    parseCronTurn('v1;via=cron;approver='),
    NOW,
  );
  assert.equal(emptyApprover.denial?.code, 'invalid-approver');

  const expired = decideAutomationGate(
    doc,
    'mail',
    call,
    parseCronTurn(`v1;via=cron;approver=admin@example.com;expiresAt=${PAST_ISO}`),
    NOW,
  );
  assert.equal(expired.denial?.code, 'approval-expired');

  const badCap = decideAutomationGate(
    doc,
    'mail',
    call,
    parseCronTurn(`v1;via=cron;approver=admin@example.com;cap=0;expiresAt=${FUTURE_ISO}`),
    NOW,
  );
  assert.equal(badCap.denial?.code, 'invalid-cap');

  const overCap = decideAutomationGate(
    doc,
    'mail',
    call,
    parseCronTurn(`v1;via=cron;approver=admin@example.com;cap=2;expiresAt=${FUTURE_ISO}`),
    NOW,
    2,
  );
  assert.equal(overCap.denial?.code, 'cap-exceeded');

  const ok = decideAutomationGate(
    doc,
    'mail',
    call,
    parseCronTurn(`v1;via=cron;turn=t1;approver=admin@example.com;cap=2;expiresAt=${FUTURE_ISO}`),
    NOW,
    1,
  );
  assert.equal(ok.denial, null);
  assert.equal(ok.fact?.decision, 'allow');
  assert.equal(ok.fact?.used, 2);
});

// ---- End-to-end HTTP handler tests ----

let upstream: http.Server;
let gateway: http.Server;
let upstreamPort = 0;
let gatewayPort = 0;
let upstreamHits = 0;
const audits: AuditRecord[] = [];
let clockMs = NOW;

before(async () => {
  upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true, echoed: body.length } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upstreamPort = (upstream.address() as { port: number }).port;

  const policy: PolicyDocument = {
    servers: {
      outlook: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: {
          outlook_send_mail: 'write',
          outlook_create_draft: 'write',
          outlook_cancel_event: 'destructive',
        },
        effects: {
          outlook_send_mail: { recipients: ['to', 'cc', 'bcc'], from: 'from' },
        },
      },
      planka: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: {
          planka_list_projects: 'read',
          planka_create_card: 'write',
          planka_delete_card: 'destructive',
        },
      },
      sharepoint: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: {
          sharepoint_upload_file: 'write',
          sharepoint_delete_item: 'write',
        },
      },
    },
    policySets: {
      default: {
        defaultDecision: 'deny',
        tiers: {
          read: { decision: 'allow' },
          write: { decision: 'allow' },
          destructive: { decision: 'require-approval' },
        },
      },
      permissive: {
        defaultDecision: 'deny',
        tiers: {
          read: { decision: 'allow' },
          write: { decision: 'allow' },
          destructive: { decision: 'allow' },
        },
      },
      guarded: {
        defaultDecision: 'deny',
        tiers: {
          read: { decision: 'allow' },
          write: { decision: 'allow' },
        },
        guards: {
          mode: 'enforce',
          rules: [{ id: 'internal-recipients', type: 'recipients-in-tenant-domains' }],
        },
      },
    },
    tenants: {
      'tenant-default': {
        policySet: 'default',
        servers: ['outlook', 'planka', 'sharepoint'],
        rateLimitPerMinute: 1000,
      },
      'tenant-permissive': {
        policySet: 'permissive',
        servers: ['outlook', 'planka', 'sharepoint'],
        rateLimitPerMinute: 1000,
      },
      'tenant-guarded': {
        policySet: 'guarded',
        servers: ['outlook'],
        rateLimitPerMinute: 1000,
        orgDomains: ['acme.test'],
      },
    },
  };

  const handle = createGateway({
    policy: () => policy,
    tokens: () => ({
      'tenant-default': { sha256: sha256Hex(TOKEN_DEFAULT) },
      'tenant-permissive': { sha256: sha256Hex(TOKEN_PERMISSIVE) },
      'tenant-guarded': { sha256: sha256Hex(TOKEN_GUARDED) },
    }),
    audit: { write: (r) => audits.push(r) },
    now: () => clockMs,
  });
  gateway = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()));
  gatewayPort = (gateway.address() as { port: number }).port;
});

after(() => {
  upstream.close();
  gateway.close();
});

async function callMcp(
  server: string,
  body: unknown,
  token: string,
  extraHeaders: Record<string, string> = {},
) {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp/${server}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: JSON.parse(await res.text()) };
}

const toolCall = (name: string, args: Record<string, unknown> = {}, id = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

test('cron turn calling send/delete without approver -> 403 automation_approver_required, upstream never called', async () => {
  audits.length = 0;
  upstreamHits = 0;
  const rSend = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'user@example.com' }),
    TOKEN_DEFAULT,
    { 'x-axle-turn': 'v1;via=cron;turn=job-1' },
  );
  assert.equal(rSend.status, 403);
  assert.equal(rSend.json.error.data.type, 'automation_approver_required');
  assert.equal(rSend.json.error.data.sideEffectClass, 'send');
  assert.equal(rSend.json.error.data.code, 'missing-approver');
  assert.equal(upstreamHits, 0);
  assert.equal(audits.at(-1)?.decision, 'deny:automation-approver-required');
  assert.equal(audits.at(-1)?.automation?.decision, 'deny');
  assert.equal(audits.at(-1)?.automation?.approverPresent, false);

  // Even when a policy set explicitly allows destructive tier, an unapproved cron delete is refused.
  const rDel = await callMcp('planka', toolCall('planka_delete_card'), TOKEN_PERMISSIVE, {
    'x-axle-turn': 'v1;via=cron;turn=job-2',
  });
  assert.equal(rDel.status, 403);
  assert.equal(rDel.json.error.data.type, 'automation_approver_required');
  assert.equal(rDel.json.error.data.sideEffectClass, 'delete');
  assert.equal(upstreamHits, 0);

  // Write-tier delete tool (sharepoint_delete_item) is also refused on an unapproved cron turn.
  const rSpDel = await callMcp('sharepoint', toolCall('sharepoint_delete_item'), TOKEN_DEFAULT, {
    'x-axle-turn': 'v1;via=cron;turn=job-3',
  });
  assert.equal(rSpDel.status, 403);
  assert.equal(rSpDel.json.error.data.type, 'automation_approver_required');
  assert.equal(rSpDel.json.error.data.sideEffectClass, 'delete');
  assert.equal(upstreamHits, 0);
});

test('cron turn with expired approval or malformed turn header -> 403 automation_approver_required', async () => {
  upstreamHits = 0;
  clockMs = NOW;
  const expired = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'user@example.com' }),
    TOKEN_DEFAULT,
    {
      'x-axle-turn': `v1;via=cron;turn=job-exp;approver=admin@example.com;cap=5;expiresAt=${PAST_ISO}`,
    },
  );
  assert.equal(expired.status, 403);
  assert.equal(expired.json.error.data.type, 'automation_approver_required');
  assert.equal(expired.json.error.data.code, 'approval-expired');
  assert.equal(upstreamHits, 0);

  const malformed = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'user@example.com' }),
    TOKEN_DEFAULT,
    {
      'x-axle-turn': 'v1;via=cron;approver=a@example.com;approver=b@example.com',
    },
  );
  assert.equal(malformed.status, 403);
  assert.equal(malformed.json.error.data.type, 'automation_approver_required');
  assert.equal(malformed.json.error.data.code, 'malformed-turn');
  assert.equal(upstreamHits, 0);
});

test('cron turn with valid approver passes automation gate and enforces cap across calls and batches', async () => {
  audits.length = 0;
  upstreamHits = 0;
  clockMs = NOW;
  const header = `v1;via=cron;turn=job-capped-1;approver=admin@example.com;cap=2;expiresAt=${FUTURE_ISO}`;

  const first = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'user@example.com' }),
    TOKEN_DEFAULT,
    { 'x-axle-turn': header },
  );
  assert.equal(first.status, 200);
  assert.equal(upstreamHits, 1);
  assert.equal(audits.at(-1)?.decision, 'allow');
  assert.equal(audits.at(-1)?.automation?.decision, 'allow');
  assert.equal(audits.at(-1)?.automation?.approver, 'admin@example.com');
  assert.equal(audits.at(-1)?.automation?.used, 1);

  const second = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'user@example.com' }),
    TOKEN_DEFAULT,
    { 'x-axle-turn': header },
  );
  assert.equal(second.status, 200);
  assert.equal(upstreamHits, 2);
  assert.equal(audits.at(-1)?.automation?.used, 2);

  // Third call in the same cron run exceeds cap=2.
  const third = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'user@example.com' }),
    TOKEN_DEFAULT,
    { 'x-axle-turn': header },
  );
  assert.equal(third.status, 403);
  assert.equal(third.json.error.data.type, 'automation_approver_required');
  assert.equal(third.json.error.data.code, 'cap-exceeded');
  assert.equal(upstreamHits, 2);

  // Batch exceeding cap in a single request is refused atomically without calling upstream.
  const overBatch = await callMcp(
    'outlook',
    [
      toolCall('outlook_send_mail', { to: 'a@example.com' }, 1),
      toolCall('outlook_send_mail', { to: 'b@example.com' }, 2),
    ],
    TOKEN_DEFAULT,
    {
      'x-axle-turn': `v1;via=cron;turn=job-batch-cap;approver=admin@example.com;cap=1;expiresAt=${FUTURE_ISO}`,
    },
  );
  assert.equal(overBatch.status, 403);
  assert.equal(overBatch.json.error.data.type, 'automation_approver_required');
  assert.equal(overBatch.json.error.data.code, 'cap-exceeded');
  assert.equal(upstreamHits, 2);
});

test('approved cron turn remains subject to existing gateway tier policy and argument guards', async () => {
  upstreamHits = 0;
  clockMs = NOW;
  const approvedHeader = `v1;via=cron;turn=job-tier;approver=admin@example.com;cap=5;expiresAt=${FUTURE_ISO}`;

  // Destructive tool on default policySet still hits tier approval_required after passing automation gate.
  const tierBlocked = await callMcp('planka', toolCall('planka_delete_card'), TOKEN_DEFAULT, {
    'x-axle-turn': approvedHeader,
  });
  assert.equal(tierBlocked.status, 403);
  assert.equal(tierBlocked.json.error.data.type, 'approval_required');
  assert.equal(upstreamHits, 0);

  // Destructive tool on permissive policySet succeeds once automation approver gate passes.
  const tierAllowed = await callMcp('planka', toolCall('planka_delete_card'), TOKEN_PERMISSIVE, {
    'x-axle-turn': approvedHeader,
  });
  assert.equal(tierAllowed.status, 200);
  assert.equal(upstreamHits, 1);

  // External recipient on guarded tenant still hits guard_denied even with valid cron approver.
  const guardBlocked = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'external@other.example' }),
    TOKEN_GUARDED,
    { 'x-axle-turn': approvedHeader },
  );
  assert.equal(guardBlocked.status, 403);
  assert.equal(guardBlocked.json.error.data.type, 'guard_denied');
  assert.equal(upstreamHits, 1);
});

test('interactive turns and cron read/non-send-write turns remain unchanged', async () => {
  upstreamHits = 0;
  // Interactive turn calling send/delete write tools with no cron header: allowed as before.
  const interactiveSend = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'user@example.com' }),
    TOKEN_DEFAULT,
  );
  assert.equal(interactiveSend.status, 200);

  const channelSend = await callMcp(
    'outlook',
    toolCall('outlook_send_mail', { to: 'user@example.com' }),
    TOKEN_DEFAULT,
    { 'x-axle-turn': 'v1;via=channel;persona=main;turn=r1;msg=m1;exp=1800000000000' },
  );
  assert.equal(channelSend.status, 200);

  // Cron turn calling read or in-tenant non-send/non-delete writes without approver: allowed.
  const cronRead = await callMcp('planka', toolCall('planka_list_projects'), TOKEN_DEFAULT, {
    'x-axle-turn': 'v1;via=cron;turn=job-read',
  });
  assert.equal(cronRead.status, 200);

  const cronDraft = await callMcp('outlook', toolCall('outlook_create_draft'), TOKEN_DEFAULT, {
    'x-axle-turn': 'v1;via=cron;turn=job-draft',
  });
  assert.equal(cronDraft.status, 200);

  const cronCard = await callMcp('planka', toolCall('planka_create_card'), TOKEN_DEFAULT, {
    'x-axle-turn': 'v1;via=cron;turn=job-card',
  });
  assert.equal(cronCard.status, 200);

  assert.equal(upstreamHits, 5);
});
