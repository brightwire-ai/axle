/**
 * End-to-end through the handler with a fake upstream MCP server: token ->
 * tenant, caller-supplied tenant header overwritten, tier gating, audit shape.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { sha256Hex } from '../auth.js';
import { createGateway } from '../server.js';
import type { AuditRecord, PolicyDocument } from '../types.js';

const TOKEN = 'EXAMPLE-token-canary-0123456789';
const PLAIN_TOKEN = 'EXAMPLE-token-plain-0123456789';
const FIRM_TOKEN = 'EXAMPLE-token-firm-0123456789';
const WATCH_TOKEN = 'EXAMPLE-token-watch-0123456789';
const NEWER_TOKEN = 'EXAMPLE-token-newer-0123456789';
const TIGHT_TOKEN = 'EXAMPLE-token-tight-0123456789';
const PASS_TOKEN = 'EXAMPLE-token-pass-0123456789';
let upstream: http.Server;
let gateway: http.Server;
let upstreamPort = 0;
let gatewayPort = 0;
let lastUpstreamHeaders: http.IncomingHttpHeaders = {};
let lastUpstreamBody = '';
const audits: AuditRecord[] = [];
const runtimeIds: string[] = [];
const { privateKey, publicKey } = generateKeyPairSync('ed25519');

before(async () => {
  upstream = http.createServer((req, res) => {
    lastUpstreamHeaders = req.headers;
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      lastUpstreamBody = b;
      if (req.headers.accept?.includes('text/event-stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tenant":"${req.headers['x-axle-tenant']}"}}\n\n`,
        );
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { tenant: req.headers['x-axle-tenant'] },
          }),
        );
      }
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upstreamPort = (upstream.address() as { port: number }).port;

  const outlook = {
    upstream: `http://127.0.0.1:${upstreamPort}`,
    tools: { outlook_send_mail: 'write' },
    effects: { outlook_send_mail: { recipients: ['to', 'cc', 'bcc'], from: 'from' } },
  };
  const internalOnly = (mode: 'shadow' | 'enforce') => ({
    defaultDecision: 'deny' as const,
    tiers: { read: { decision: 'allow' as const }, write: { decision: 'allow' as const } },
    guards: {
      mode,
      rules: [{ id: 'internal-recipients', type: 'recipients-in-tenant-domains' as const }],
    },
  });
  const policy: PolicyDocument = {
    servers: {
      sharepoint: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: { sharepoint_list_folder: 'read' },
      },
      sign: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: { sign_create_document: 'read' },
      },
      planka: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: { planka_list_projects: 'read', planka_delete_card: 'destructive' },
      },
      outlook,
    },
    policySets: {
      default: {
        defaultDecision: 'deny',
        tiers: { read: { decision: 'allow' }, destructive: { decision: 'require-approval' } },
      },
      'internal-enforce': internalOnly('enforce'),
      'internal-shadow': internalOnly('shadow'),
      // What validatePolicy leaves for a set whose guards this image cannot read.
      'internal-newer': {
        ...internalOnly('shadow'),
        guardsError:
          "policy: policy set 'internal-newer' has a guard rule without an id or with a type this gateway does not know",
      },
    },
    tenants: {
      canary: {
        policySet: 'default',
        servers: ['planka', 'outlook', 'sign', 'sharepoint'],
        rateLimitPerMinute: 1000,
        personas: ['sophia-marketing', 'francisco-finance'],
      },
      plain: { policySet: 'default', servers: ['planka'], rateLimitPerMinute: 1000 },
      tight: { policySet: 'default', servers: ['planka'], rateLimitPerMinute: 2 },
      pass: {
        policySet: 'default',
        servers: ['planka'],
        rateLimitPerMinute: 1000,
        personas: ['main'],
        actorPassthrough: true,
      },
      firm: {
        policySet: 'internal-enforce',
        servers: ['outlook'],
        rateLimitPerMinute: 1000,
        orgDomains: ['acme.test'],
      },
      watch: {
        policySet: 'internal-shadow',
        servers: ['outlook'],
        rateLimitPerMinute: 1000,
        orgDomains: ['acme.test'],
      },
      newer: {
        policySet: 'internal-newer',
        servers: ['outlook'],
        rateLimitPerMinute: 1000,
        orgDomains: ['acme.test'],
      },
    },
  };
  const { TenantSigner } = await import('../signing.js');
  const handle = createGateway({
    policy: () => policy,
    tokens: () => ({
      canary: { sha256: sha256Hex(TOKEN) },
      plain: { sha256: sha256Hex(PLAIN_TOKEN) },
      firm: { sha256: sha256Hex(FIRM_TOKEN) },
      watch: { sha256: sha256Hex(WATCH_TOKEN) },
      newer: { sha256: sha256Hex(NEWER_TOKEN) },
      tight: { sha256: sha256Hex(TIGHT_TOKEN) },
      pass: { sha256: sha256Hex(PASS_TOKEN) },
    }),
    audit: { write: (r) => audits.push(r) },
    signer: new TenantSigner(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string),
    runtimePersonas: (tenant) => (tenant === 'canary' || tenant === 'pass' ? runtimeIds : []),
  });
  gateway = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()));
  gatewayPort = (gateway.address() as { port: number }).port;
});

after(() => {
  upstream.close();
  gateway.close();
});

async function call(path: string, init: RequestInit & { token?: string | null } = {}) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(init.headers as Record<string, string>),
  };
  if (init.token !== null) headers.authorization = `Bearer ${init.token ?? TOKEN}`;
  const res = await fetch(`http://127.0.0.1:${gatewayPort}${path}`, { ...init, headers });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

const rpc = (method: string, name?: string) =>
  JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: name ? { name, arguments: {} } : {} });

test('no token -> 401 and an audit line', async () => {
  audits.length = 0;
  const r = await call('/mcp/planka', { method: 'POST', body: rpc('tools/list'), token: null });
  assert.equal(r.status, 401);
  assert.equal(audits[0]?.decision, 'deny:unauthenticated');
  assert.equal(audits[0]?.tenant, null);
});

test('read tool proxies to the upstream with X-Axle-Tenant from the token and no Authorization', async () => {
  audits.length = 0;
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
  });
  assert.equal(r.status, 200);
  assert.match(r.text, /"tenant":"canary"/);
  assert.equal(lastUpstreamHeaders['x-axle-tenant'], 'canary');
  assert.equal(lastUpstreamHeaders.authorization, undefined);
  assert.ok(lastUpstreamHeaders['x-axle-request-id']);
  const sig = String(lastUpstreamHeaders['x-axle-tenant-signature']);
  const [v, ts, b64] = sig.split('.');
  assert.equal(v, 'v1');
  const msg = Buffer.from(`canary\n${lastUpstreamHeaders['x-axle-request-id']}\n${ts}`);
  assert.ok(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    verify(null, msg, publicKey, Buffer.from(b64!, 'base64url')),
    'signature verifies with the public key',
  );
  assert.match(lastUpstreamBody, /planka_list_projects/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const a = audits[0]!;
  assert.equal(a.decision, 'allow');
  assert.equal(a.tier, 'read');
  assert.equal(a.tool, 'planka_list_projects');
  assert.equal(a.tenant, 'canary');
  assert.equal(a.tenantHeaderIgnored, false);
  assert.ok(!JSON.stringify(a).includes('arguments'), 'audit carries no arguments');
});

test('caller-supplied X-Axle-Tenant is ignored and overwritten from the token', async () => {
  audits.length = 0;
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-tenant': 'other', 'x-axle-tenant-signature': 'forged' },
  });
  assert.equal(r.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-tenant'], 'canary');
  assert.notEqual(lastUpstreamHeaders['x-axle-tenant-signature'], 'forged');
  assert.equal(audits[0]?.tenant, 'canary');
  assert.equal(audits[0]?.tenantHeaderIgnored, true);
});

test('destructive tool without approval -> 403 approval_required, upstream not called', async () => {
  audits.length = 0;
  lastUpstreamBody = '';
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_delete_card'),
  });
  assert.equal(r.status, 403);
  const body = JSON.parse(r.text);
  assert.equal(body.error.data.type, 'approval_required');
  assert.equal(body.error.data.tier, 'destructive');
  assert.equal(body.error.data.tenant, 'canary');
  assert.equal(lastUpstreamBody, '');
  assert.equal(audits[0]?.decision, 'deny:approval-required');
  assert.equal(audits[0]?.tier, 'destructive');
});

test('unknown server -> 403 (not enabled for tenant); unknown route -> 404', async () => {
  const r = await call('/mcp/ghost', { method: 'POST', body: rpc('tools/list') });
  assert.equal(r.status, 403);
  const n = await call('/nope', { method: 'GET' });
  assert.equal(n.status, 404);
});

test('SSE responses stream through', async () => {
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('initialize'),
    headers: { accept: 'text/event-stream' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/event-stream');
  assert.match(r.text, /"tenant":"canary"/);
});

test('invalid JSON -> 400; oversize -> 413', async () => {
  const bad = await call('/mcp/planka', { method: 'POST', body: '{not json' });
  assert.equal(bad.status, 400);
  const big = await call('/mcp/planka', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) });
  assert.equal(big.status, 413);
});

// ---- Per-persona identity (plan C13): X-Axle-Persona validated against the tenant policy, forwarded and
// signed as v2; requests without a persona keep the v1 signature (tenants without personas unchanged).

test('an active runtime specialist is accepted when the roster says so, and refused when it does not', async () => {
  audits.length = 0;
  runtimeIds.length = 0;
  const denied = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-persona': 'marketing' },
  });
  assert.equal(denied.status, 403);
  runtimeIds.push('marketing');
  const allowed = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-persona': 'marketing' },
  });
  assert.equal(allowed.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-persona'], 'marketing');
  runtimeIds.length = 0;
});

test('persona not in the tenant policy -> 403 persona_denied, upstream not called, audit deny:persona', async () => {
  audits.length = 0;
  lastUpstreamBody = '';
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-persona': 'mallory' },
  });
  assert.equal(r.status, 403);
  const body = JSON.parse(r.text);
  assert.equal(body.error.data.type, 'persona_denied');
  assert.equal(body.error.data.persona, 'mallory');
  assert.equal(lastUpstreamBody, '');
  assert.equal(audits[0]?.decision, 'deny:persona');
  assert.equal(audits[0]?.persona, 'mallory');
});

test('persona in the policy -> forwarded with a v2 signature over tenant, persona, request id and time', async () => {
  audits.length = 0;
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-persona': 'Sophia-Marketing' },
  });
  assert.equal(r.status, 200);
  assert.equal(
    lastUpstreamHeaders['x-axle-persona'],
    'sophia-marketing',
    'persona forwarded, lower-cased',
  );
  assert.equal(lastUpstreamHeaders['x-axle-tenant'], 'canary');
  const sig = String(lastUpstreamHeaders['x-axle-tenant-signature']);
  const [v, ts, b64] = sig.split('.');
  assert.equal(v, 'v2');
  const msg = Buffer.from(
    `canary\nsophia-marketing\n${lastUpstreamHeaders['x-axle-request-id']}\n${ts}`,
  );
  assert.ok(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    verify(null, msg, publicKey, Buffer.from(b64!, 'base64url')),
    'v2 signature verifies over tenant+persona',
  );
  const v1msg = Buffer.from(`canary\n${lastUpstreamHeaders['x-axle-request-id']}\n${ts}`);
  assert.ok(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    !verify(null, v1msg, publicKey, Buffer.from(b64!, 'base64url')),
    'a v2 signature is not a valid v1 signature',
  );
  assert.equal(audits[0]?.persona, 'sophia-marketing');
  assert.equal(audits[0]?.decision, 'allow');
});

test('no persona header -> v1 signature and no persona upstream (unchanged path)', async () => {
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
  });
  assert.equal(r.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-persona'], undefined);
  assert.equal(String(lastUpstreamHeaders['x-axle-tenant-signature']).split('.')[0], 'v1');
});

test('malformed persona -> 403; a tenant without personas in policy refuses any persona', async () => {
  lastUpstreamBody = '';
  const bad = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-persona': 'Bad Persona!' },
  });
  assert.equal(bad.status, 403);
  assert.equal(JSON.parse(bad.text).error.data.type, 'persona_denied');
  const plain = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    token: PLAIN_TOKEN,
    headers: { 'x-axle-persona': 'sophia-marketing' },
  });
  assert.equal(plain.status, 403);
  assert.equal(JSON.parse(plain.text).error.data.type, 'persona_denied');
  assert.equal(lastUpstreamBody, '');
  const plainOk = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    token: PLAIN_TOKEN,
  });
  assert.equal(plainOk.status, 200);
  assert.equal(String(lastUpstreamHeaders['x-axle-tenant-signature']).split('.')[0], 'v1');
});

test('persona applies to protocol calls too (tools/list) and a forged upstream persona header is overwritten', async () => {
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/list'),
    headers: { 'x-axle-persona': 'francisco-finance' },
  });
  assert.equal(r.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-persona'], 'francisco-finance');
  const forged = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/list'),
    headers: { 'x-axle-tenant-signature': 'v2.1.forged' },
  });
  assert.equal(forged.status, 200);
  assert.notEqual(lastUpstreamHeaders['x-axle-tenant-signature'], 'v2.1.forged');
  assert.equal(lastUpstreamHeaders['x-axle-persona'], undefined);
});

// ---- Argument guards (D7): the tenant's policy set decides; tenants without guards are unchanged.

const sendMail = (args: Record<string, unknown>) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'outlook_send_mail', arguments: args },
  });
const MAIL = { from: 'desk@acme.test', subject: 's', body: 'b' };

test('guard enforce: an outside recipient -> 403 guard_denied with a plain message, upstream not called, audit facts without addresses', async () => {
  audits.length = 0;
  lastUpstreamBody = '';
  const r = await call('/mcp/outlook', {
    method: 'POST',
    body: sendMail({ ...MAIL, to: ['ann@acme.test'], cc: ['Pat <pat@evil.test>'] }),
    token: FIRM_TOKEN,
  });
  assert.equal(r.status, 403);
  const body = JSON.parse(r.text);
  assert.equal(body.id, 9);
  assert.equal(body.error.code, -32012);
  assert.match(
    body.error.message,
    /only to addresses at acme\.test\. Refused: 1 address at evil\.test\. The call was not made\./,
  );
  assert.equal(body.error.data.type, 'guard_denied');
  assert.equal(body.error.data.guard, 'internal-recipients');
  assert.equal(body.error.data.guardType, 'recipients-in-tenant-domains');
  assert.deepEqual(body.error.data.fields, ['cc']);
  assert.deepEqual(body.error.data.domains, ['evil.test']);
  assert.ok(!r.text.includes('pat@'), 'the refusal never echoes an address');
  assert.equal(lastUpstreamBody, '');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const a = audits[0]!;
  assert.equal(a.decision, 'deny:guard');
  assert.equal(a.status, 403);
  assert.equal(a.tier, 'write');
  assert.deepEqual(a.guards, [
    {
      guard: 'internal-recipients',
      type: 'recipients-in-tenant-domains',
      mode: 'enforce',
      decision: 'deny',
      tool: 'outlook_send_mail',
      count: 2,
      outside: 1,
      malformed: 0,
      fields: ['cc'],
      domains: ['evil.test'],
    },
  ]);
  assert.ok(
    !JSON.stringify(a).match(/ann@|pat@|arguments/),
    'audit carries no addresses or arguments',
  );
});

test('guard enforce: internal recipients are forwarded byte-for-byte; the audit line records the pass', async () => {
  audits.length = 0;
  const payload = sendMail({ ...MAIL, to: ['Ann <ann@ACME.test>'], bcc: 'bob@acme.test' });
  const r = await call('/mcp/outlook', { method: 'POST', body: payload, token: FIRM_TOKEN });
  assert.equal(r.status, 200);
  assert.equal(lastUpstreamBody, payload);
  assert.equal(lastUpstreamHeaders['x-axle-tenant'], 'firm');
  assert.equal(audits[0]?.decision, 'allow');
  assert.equal(audits[0]?.guards?.[0]?.decision, 'pass');
  assert.equal(audits[0]?.guards?.[0]?.count, 2);
});

test('guard shadow: a would-deny is forwarded and logged as allow:guard-shadow', async () => {
  audits.length = 0;
  lastUpstreamBody = '';
  const r = await call('/mcp/outlook', {
    method: 'POST',
    body: sendMail({ ...MAIL, to: ['x@evil.test'] }),
    token: WATCH_TOKEN,
  });
  assert.equal(r.status, 200);
  assert.match(lastUpstreamBody, /outlook_send_mail/);
  assert.equal(audits[0]?.decision, 'allow:guard-shadow');
  assert.equal(audits[0]?.guards?.[0]?.decision, 'would-deny');
  assert.deepEqual(audits[0]?.guards?.[0]?.domains, ['evil.test']);
});

test("no guards in the tenant's policy set: the same outside send is forwarded and the audit line has no guard facts (unchanged)", async () => {
  audits.length = 0;
  const r = await call('/mcp/outlook', {
    method: 'POST',
    body: sendMail({ ...MAIL, to: ['x@evil.test'] }),
  });
  assert.equal(r.status, 200);
  assert.equal(audits[0]?.decision, 'allow');
  assert.equal(audits[0]?.tenant, 'canary');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.ok(!('guards' in audits[0]!), 'no guards key at all');
});

test('guards run after tool policy and only for tools/call: tools/list passes, a batch with one outside send is refused', async () => {
  const list = await call('/mcp/outlook', {
    method: 'POST',
    body: rpc('tools/list'),
    token: FIRM_TOKEN,
  });
  assert.equal(list.status, 200);
  audits.length = 0;
  lastUpstreamBody = '';
  const batch = JSON.stringify([
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'outlook_send_mail', arguments: { ...MAIL, to: ['ann@acme.test'] } },
    },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'outlook_send_mail',
        arguments: { ...MAIL, to: '["ann@acme.test","x@evil.test"]' },
      },
    },
  ]);
  const r = await call('/mcp/outlook', { method: 'POST', body: batch, token: FIRM_TOKEN });
  assert.equal(r.status, 403);
  assert.equal(JSON.parse(r.text).id, 2);
  assert.equal(lastUpstreamBody, '');
  assert.equal(audits[0]?.guards?.length, 1, 'one fact per (guard, tool)');
  assert.equal(audits[0]?.guards?.[0]?.calls, 2);
  assert.equal(audits[0]?.guards?.[0]?.decision, 'deny');
});

test('a 1 MiB batch of shadow would-deny sends keeps the whole audit line well under the log entry limit', async () => {
  audits.length = 0;
  const one = (i: number) => ({
    jsonrpc: '2.0',
    id: i,
    method: 'tools/call',
    params: { name: 'outlook_send_mail', arguments: { to: `a@d${i}.cc` } },
  });
  const items = [];
  let size = 2;
  for (let i = 0; size < 1024 * 1024 - 200; i++) {
    const s = JSON.stringify(one(i));
    items.push(one(i));
    size += s.length + 1;
  }
  const r = await call('/mcp/outlook', {
    method: 'POST',
    body: JSON.stringify(items),
    token: WATCH_TOKEN,
  });
  assert.equal(r.status, 200, 'shadow forwards');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const a = audits[0]!;
  assert.equal(a.decision, 'allow:guard-shadow');
  assert.equal(a.guards?.[0]?.calls, items.length);
  assert.equal(a.guards?.[0]?.outside, items.length);
  assert.match(a.tool ?? '', new RegExp(`,\\+${items.length - 50} more$`));
  const line = JSON.stringify(a).length;
  assert.ok(items.length > 5_000 && line < 8_000, `${items.length} calls -> ${line} bytes`);
});

test("guards this gateway cannot read: that tenant's people-reaching tools get 403 guard_denied; /readyz counts it", async () => {
  audits.length = 0;
  lastUpstreamBody = '';
  const r = await call('/mcp/outlook', {
    method: 'POST',
    body: sendMail({ ...MAIL, to: ['ann@acme.test'] }),
    token: NEWER_TOKEN,
  });
  assert.equal(r.status, 403);
  const body = JSON.parse(r.text);
  assert.equal(body.error.code, -32012);
  assert.equal(body.error.data.guard, 'guard-configuration');
  assert.equal(body.error.data.guardType, 'unreadable-configuration');
  assert.match(body.error.message, /guard configuration could not be read/);
  assert.equal(lastUpstreamBody, '');
  assert.equal(audits[0]?.decision, 'deny:guard');
  const ready = await fetch(`http://127.0.0.1:${gatewayPort}/readyz`);
  assert.equal(ready.status, 200, 'the rest of the policy is served');
  assert.equal((await ready.json()).guardErrors, 1);
});

test('actor guid is forwarded and signed; a non-guid is dropped', async () => {
  const actor = '00000000-0000-0000-0000-0000000000a1';
  const r = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-actor': actor.toUpperCase() },
  });
  assert.equal(r.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-actor'], actor);
  const sig = String(lastUpstreamHeaders['x-axle-actor-signature']);
  const [ver, ts, raw] = sig.split('.');
  assert.equal(ver, 'a1');
  assert.ok(ts && raw);
  const msg = Buffer.from(`canary\n${actor}\n${lastUpstreamHeaders['x-axle-request-id']}\n${ts}`);
  assert.equal(verify(null, msg, publicKey, Buffer.from(raw, 'base64url')), true);
  assert.equal(String(lastUpstreamHeaders['x-axle-tenant-signature']).startsWith('v1.'), true);
  const dropped = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-actor': 'cynthia' },
  });
  assert.equal(dropped.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-actor'], undefined);
  const hubAgent = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-actor': 'Hub-Agent' },
  });
  assert.equal(hubAgent.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-actor'], 'hub-agent');
  const hubSig = String(lastUpstreamHeaders['x-axle-actor-signature']);
  const [hubVer, hubTs, hubRaw] = hubSig.split('.');
  assert.equal(hubVer, 'a1');
  const hubMsg = Buffer.from(
    `canary\nhub-agent\n${lastUpstreamHeaders['x-axle-request-id']}\n${hubTs}`,
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(verify(null, hubMsg, publicKey, Buffer.from(hubRaw!, 'base64url')), true);
  const named = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: { 'x-axle-actor': 'hub-agent-evil' },
  });
  assert.equal(named.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-actor'], undefined);
});

test('a hub-agent fetch grant is forwarded and signed; a url or a human actor drops it', async () => {
  const line = 'Hub agent (Carlos) for Casey';
  const grant = JSON.stringify([
    { drive_id: 'b!drive', item_id: 'item-photo', path: 'site/media/team/photo.png' },
  ]);
  const ok = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: {
      'x-axle-actor': 'hub-agent',
      'x-axle-hub-agent-audit': line,
      'x-axle-hub-agent-fetch': grant,
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-hub-agent-audit'], line);
  assert.equal(lastUpstreamHeaders['x-axle-hub-agent-fetch'], grant);
  const sig = String(lastUpstreamHeaders['x-axle-actor-signature']);
  const [ver, ts, raw] = sig.split('.');
  assert.equal(ver, 'a2');
  const msg = Buffer.from(
    `canary\nhub-agent\n${lastUpstreamHeaders['x-axle-request-id']}\n${ts}\n${line}\n${grant}`,
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(verify(null, msg, publicKey, Buffer.from(raw!, 'base64url')), true);
  const urlGrant = JSON.stringify([
    {
      drive_id: 'https://contoso.sharepoint.com/x',
      item_id: 'item-photo',
      path: 'site/media/team/photo.png',
    },
  ]);
  const dropped = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: {
      'x-axle-actor': 'hub-agent',
      'x-axle-hub-agent-audit': line,
      'x-axle-hub-agent-fetch': urlGrant,
    },
  });
  assert.equal(dropped.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-hub-agent-audit'], line);
  assert.equal(lastUpstreamHeaders['x-axle-hub-agent-fetch'], undefined);
  assert.equal(String(lastUpstreamHeaders['x-axle-actor-signature']).split('.')[0], 'a2');
  const human = '00000000-0000-0000-0000-0000000000a1';
  const person = await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: {
      'x-axle-actor': human,
      'x-axle-hub-agent-audit': line,
      'x-axle-hub-agent-fetch': grant,
    },
  });
  assert.equal(person.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-actor'], human);
  assert.equal(lastUpstreamHeaders['x-axle-hub-agent-audit'], undefined);
  assert.equal(lastUpstreamHeaders['x-axle-hub-agent-fetch'], undefined);
  assert.equal(String(lastUpstreamHeaders['x-axle-actor-signature']).split('.')[0], 'a1');
});

test("MCP handshakes draw from their own bucket and never spend the tenant's tool-call budget", async () => {
  audits.length = 0;
  const t = { token: TIGHT_TOKEN };
  const tool = () =>
    call('/mcp/planka', { ...t, method: 'POST', body: rpc('tools/call', 'planka_list_projects') });
  assert.equal((await tool()).status, 200);
  assert.equal((await tool()).status, 200);
  const over = await tool();
  assert.equal(over.status, 429, 'third tool call in the minute exceeds 2/min');
  assert.equal(over.headers.get('retry-after'), '10');
  assert.equal(audits.at(-1)?.decision, 'deny:rate-limited');
  // Budget spent, yet a persona can still open its clients: 2 x 10 handshake requests fit.
  for (let i = 0; i < 5; i++) {
    assert.equal(
      (await call('/mcp/planka', { ...t, method: 'POST', body: rpc('initialize') })).status,
      200,
      `initialize ${i}`,
    );
    const n = await call('/mcp/planka', {
      ...t,
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.notEqual(n.status, 429, `notification ${i}`);
    assert.equal(
      (await call('/mcp/planka', { ...t, method: 'POST', body: rpc('tools/list') })).status,
      200,
      `tools/list ${i}`,
    );
    assert.notEqual((await call('/mcp/planka', { ...t, method: 'GET' })).status, 429, `GET ${i}`);
  }
  // A batch that carries a tools/call is work, not a handshake.
  const batch = JSON.stringify([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'planka_list_projects', arguments: {} },
    },
  ]);
  assert.equal((await call('/mcp/planka', { ...t, method: 'POST', body: batch })).status, 429);
  // The handshake bucket is bounded too (20 used above).
  assert.equal(
    (await call('/mcp/planka', { ...t, method: 'POST', body: rpc('initialize') })).status,
    429,
  );
});

// ---- Runtime specialist identity passthrough (PRD website-module P10, D12). ----

const CYNTHIA = '00000000-0000-0000-0000-0000000000a1';
const turnHeader = (
  o: Partial<{ via: string; persona: string; turn: string; msg: string; exp: number }> = {},
) =>
  `v1;via=${o.via ?? 'channel'};persona=${o.persona ?? 'marketing'};turn=${o.turn ?? 'run-1'};msg=${o.msg ?? 'msg-1'};exp=${o.exp ?? Date.now() + 60_000}`;
const listProjects = (token: string, headers: Record<string, string>) =>
  call('/mcp/planka', {
    method: 'POST',
    token,
    body: rpc('tools/call', 'planka_list_projects'),
    headers,
  });

test("P10 default off: a runtime specialist's actor is dropped and audited; main's actor is unchanged", async () => {
  runtimeIds.length = 0;
  runtimeIds.push('marketing');
  audits.length = 0;
  const r = await listProjects(TOKEN, {
    'x-axle-persona': 'marketing',
    'x-axle-actor': CYNTHIA,
    'x-axle-turn': turnHeader(),
  });
  assert.equal(r.status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-actor'], undefined);
  assert.equal(lastUpstreamHeaders['x-axle-actor-signature'], undefined);
  assert.deepEqual(audits.at(-1)?.actorDropped, {
    specialist: 'marketing',
    reason: 'passthrough-off',
  });
  // The tenant's fleet persona keeps its actor with or without a binding.
  await listProjects(TOKEN, { 'x-axle-persona': 'sophia-marketing', 'x-axle-actor': CYNTHIA });
  assert.equal(lastUpstreamHeaders['x-axle-actor'], CYNTHIA);
  assert.equal(String(lastUpstreamHeaders['x-axle-actor-signature']).split('.')[0], 'a1');
  // No persona and a main session binding: unchanged.
  await listProjects(TOKEN, {
    'x-axle-actor': CYNTHIA,
    'x-axle-turn': turnHeader({ persona: 'main' }),
  });
  assert.equal(lastUpstreamHeaders['x-axle-actor'], CYNTHIA);
  // A specialist session on the persona-less client is still recognised by its binding.
  await listProjects(TOKEN, { 'x-axle-actor': CYNTHIA, 'x-axle-turn': turnHeader() });
  assert.equal(lastUpstreamHeaders['x-axle-actor'], undefined);
  runtimeIds.length = 0;
});

test('P10 on: a bound turn keeps the actor, signed a3 over specialist, via, turn and message', async () => {
  runtimeIds.length = 0;
  runtimeIds.push('marketing');
  audits.length = 0;
  const r = await listProjects(PASS_TOKEN, {
    'x-axle-persona': 'marketing',
    'x-axle-actor': CYNTHIA,
    'x-axle-turn': turnHeader({ via: 'delegated', turn: 'run-7', msg: 'm-42' }),
  });
  assert.equal(r.status, 200);
  const h = lastUpstreamHeaders;
  assert.equal(h['x-axle-actor'], CYNTHIA);
  assert.equal(h['x-axle-actor-specialist'], 'marketing');
  assert.equal(h['x-axle-actor-via'], 'delegated');
  assert.equal(h['x-axle-turn-id'], 'run-7');
  assert.equal(h['x-axle-source-message'], 'm-42');
  const [v, ts, sig] = String(h['x-axle-actor-signature']).split('.');
  assert.equal(v, 'a3');
  const msg = Buffer.from(
    `pass\n${CYNTHIA}\n${h['x-axle-request-id']}\n${ts}\nmarketing\ndelegated\nrun-7\nm-42`,
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(verify(null, msg, publicKey, Buffer.from(sig!, 'base64url')), true);
  assert.deepEqual(audits.at(-1)?.passthrough, {
    specialist: 'marketing',
    via: 'delegated',
    turn: 'run-7',
    sourceMessage: 'm-42',
  });
  runtimeIds.length = 0;
});

test('P10 on: every broken condition fails closed to no actor', async () => {
  runtimeIds.length = 0;
  runtimeIds.push('marketing');
  const cases: Array<[Record<string, string>, string]> = [
    [{ 'x-axle-persona': 'marketing' }, 'no-turn-binding'],
    [
      { 'x-axle-persona': 'marketing', 'x-axle-turn': 'v1;via=channel;persona=marketing' },
      'no-turn-binding',
    ],
    [
      { 'x-axle-persona': 'marketing', 'x-axle-turn': turnHeader({ exp: Date.now() - 1 }) },
      'expired',
    ],
    [
      {
        'x-axle-persona': 'marketing',
        'x-axle-turn': turnHeader({ exp: Date.now() + 3 * 60 * 60_000 }),
      },
      'ttl-too-long',
    ],
    [
      { 'x-axle-persona': 'marketing', 'x-axle-turn': turnHeader({ via: 'cron' }) },
      'no-turn-binding',
    ],
    [{ 'x-axle-persona': 'main', 'x-axle-turn': turnHeader() }, 'persona-mismatch'],
    [
      {
        'x-axle-persona': 'marketing',
        'x-axle-turn': turnHeader(),
        'x-axle-origin-persona': 'marketing',
      },
      'spawned-worker',
    ],
    [{ 'x-axle-persona': 'main', 'x-axle-origin-persona': 'marketing' }, 'spawned-worker'],
  ];
  for (const [headers, reason] of cases) {
    audits.length = 0;
    const r = await listProjects(PASS_TOKEN, { ...headers, 'x-axle-actor': CYNTHIA });
    assert.equal(r.status, 200, reason);
    assert.equal(lastUpstreamHeaders['x-axle-actor'], undefined, reason);
    assert.equal(lastUpstreamHeaders['x-axle-actor-signature'], undefined, reason);
    assert.equal(audits.at(-1)?.actorDropped?.reason, reason);
  }
  // Main's own turn on the same tenant: unchanged, a1.
  await listProjects(PASS_TOKEN, { 'x-axle-persona': 'main', 'x-axle-actor': CYNTHIA });
  assert.equal(lastUpstreamHeaders['x-axle-actor'], CYNTHIA);
  assert.equal(String(lastUpstreamHeaders['x-axle-actor-signature']).split('.')[0], 'a1');
  runtimeIds.length = 0;
});

test('P10: a specialist that is no longer active is not a specialist; persona header refused as before', async () => {
  runtimeIds.length = 0;
  const r = await listProjects(PASS_TOKEN, {
    'x-axle-persona': 'marketing',
    'x-axle-actor': CYNTHIA,
    'x-axle-turn': turnHeader(),
  });
  assert.equal(r.status, 403);
});

// Large PDFs must traverse the actual gateway path; other integrations keep the 1 MB cap.
test('Sign upload larger than 1 MB reaches upstream; over 15 MB is rejected', async () => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'sign_create_document', arguments: { pdfBase64: 'A'.repeat(2 * 1024 * 1024) } },
  });
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp/sign`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body,
  });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(lastUpstreamBody, body);
  const tooBig = await fetch(`http://127.0.0.1:${gatewayPort}/mcp/sign`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: 'x'.repeat(15 * 1024 * 1024 + 1),
  });
  assert.equal(tooBig.status, 413);
  await tooBig.text();
});

test('private Office scope is tenant-bound, audited and covered by a4', async () => {
  const audit = 'Hub agent (Carlos) for Casey';
  const raw = JSON.stringify({
    tenant: 'canary',
    turn: '11111111-1111-4111-8111-111111111111',
    expires: Date.now() + 60000,
  });
  const invoke = async (office: string, actor = 'hub-agent', line = audit) =>
    call('/mcp/sharepoint', {
      method: 'POST',
      body: rpc('tools/call', 'sharepoint_list_folder'),
      headers: {
        'x-axle-actor': actor,
        'x-axle-hub-agent-audit': line,
        'x-axle-private-office': office,
      },
    });
  assert.equal((await invoke(raw)).status, 200);
  assert.equal(lastUpstreamHeaders['x-axle-private-office'], raw);
  const [v, ts, sig] = String(lastUpstreamHeaders['x-axle-actor-signature']).split('.');
  assert.equal(v, 'a4');
  assert.equal(
    verify(
      null,
      Buffer.from(
        `canary\nhub-agent\n${lastUpstreamHeaders['x-axle-request-id']}\n${ts}\n${audit}\n\n${raw}`,
      ),
      publicKey,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      Buffer.from(sig!, 'base64url'),
    ),
    true,
  );
  for (const bad of [
    raw.replace('canary', 'other'),
    raw.replace(/"expires":\d+/, '"expires":1'),
    '{"write":true}',
  ]) {
    await invoke(bad);
    assert.equal(lastUpstreamHeaders['x-axle-private-office'], undefined);
  }
  await invoke(raw, '00000000-0000-0000-0000-0000000000a1');
  assert.equal(lastUpstreamHeaders['x-axle-private-office'], undefined);
  await invoke(raw, 'hub-agent', '');
  assert.equal(lastUpstreamHeaders['x-axle-private-office'], undefined);
  await call('/mcp/planka', {
    method: 'POST',
    body: rpc('tools/call', 'planka_list_projects'),
    headers: {
      'x-axle-actor': 'hub-agent',
      'x-axle-hub-agent-audit': audit,
      'x-axle-private-office': raw,
    },
  });
  assert.equal(
    lastUpstreamHeaders['x-axle-private-office'],
    undefined,
    'other connectors never receive Office scope or a4',
  );
  assert.equal(String(lastUpstreamHeaders['x-axle-actor-signature']).split('.')[0], 'a2');
});
