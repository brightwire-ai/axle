/**
 * Per-persona identity in mcp-planka (plan C13): a call resolved with persona `sophia-marketing`
 * uses sophia's key and never the tenant key; an unknown persona is an error with no request made;
 * planka_status reports the persona and whether its key is configured.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildMcpServer, createApp } from '../server.js';
import { humanPlankaKeyId, loadTenantCredsFromDir, TenantResolver } from '../tenants.js';
import { FakePlanka } from './fake-planka.js';

let alpha: FakePlanka;
let resolver: TenantResolver;
let dir: string;
before(async () => {
  alpha = await new FakePlanka(['key-alpha', 'key-sophia']).start();
  dir = mkdtempSync(join(tmpdir(), 'planka-creds-'));
  writeFileSync(join(dir, 'alpha__API_KEY'), 'key-alpha');
  writeFileSync(join(dir, 'alpha__URL'), alpha.apiUrl);
  writeFileSync(join(dir, 'alpha__SOPHIA_MARKETING_API_KEY'), 'key-sophia');
  resolver = new TenantResolver(loadTenantCredsFromDir(dir, 'http://unused-{slug}/api'));
});
after(() => alpha.stop());

async function call(
  persona: string | null,
  tool: string,
  args: Record<string, unknown>,
  writes = true,
) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', resolver, writes, persona) as any;
  const r = await mcp._registeredTools[tool].handler(args, {});
  return { text: r.content?.[0]?.text ?? '', isError: r.isError === true };
}

test("a comment created as sophia-marketing uses sophia's key and never the tenant key", async () => {
  const n = alpha.seen.length;
  const r = await call('sophia-marketing', 'planka_create_comment', {
    cardId: 'c1',
    text: '## REPORT\nas sophia',
  });
  assert.equal(r.isError, false, r.text);
  const reqs = alpha.since(n);
  assert.ok(reqs.length > 0);
  for (const s of reqs) assert.equal(s.apiKey, 'key-sophia', `${s.method} ${s.path}`);
  assert.ok(!reqs.some((s) => s.apiKey === 'key-alpha'));
  const n2 = alpha.seen.length;
  const asTenant = await call(null, 'planka_list_projects', {});
  assert.equal(asTenant.isError, false);
  assert.ok(
    alpha.since(n2).every((s) => s.apiKey === 'key-alpha'),
    'no persona -> tenant key (v1 tenants unchanged)',
  );
});

test("a comment for a hub admin uses that admin's key and never the tenant key", async () => {
  const id = humanPlankaKeyId('casey@example.test');
  writeFileSync(join(dir, `alpha__${id}_API_KEY`), 'key-casey');
  alpha.apiKeys.add('key-casey');
  const local = new TenantResolver(loadTenantCredsFromDir(dir, 'http://unused-{slug}/api'));
  const mcp = buildMcpServer('alpha', local, true, null, {
    subject: 'sub-casey',
    email: 'casey@example.test',
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
  const n = alpha.seen.length;
  const r = await mcp._registeredTools.planka_create_comment.handler(
    { cardId: 'c1', text: '## REPORT\nas casey' },
    {},
  );
  assert.notEqual(r.isError, true, r.content?.[0]?.text);
  const reqs = alpha.since(n);
  assert.ok(reqs.length > 0);
  for (const s of reqs) assert.equal(s.apiKey, 'key-casey', `${s.method} ${s.path}`);
  assert.ok(!reqs.some((s) => s.apiKey === 'key-alpha'));
  const missing = buildMcpServer('alpha', local, true, null, {
    subject: 'sub-other',
    email: 'other@example.test',
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
  const n2 = alpha.seen.length;
  const denied = await missing._registeredTools.planka_create_comment.handler(
    { cardId: 'c1', text: 'nope' },
    {},
  );
  assert.equal(denied.isError, true);
  assert.match(denied.content?.[0]?.text ?? '', /nothing was modified/);
  assert.equal(alpha.seen.length, n2);
});

test('an unknown persona is an error and no request is made', async () => {
  const n = alpha.seen.length;
  for (const tool of ['planka_list_projects', 'planka_create_comment', 'planka_board_summary']) {
    const r = await call('mallory', tool, { cardId: 'c1', text: 'x', boardId: 'b1' });
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /persona 'mallory' of tenant 'alpha' not configured/);
  }
  assert.equal(alpha.seen.length, n);
});

test('planka_status reports the persona and whether its key is configured, never the key', async () => {
  const s = JSON.parse((await call('sophia-marketing', 'planka_status', {})).text);
  assert.equal(s.persona, 'sophia-marketing');
  assert.equal(s.personaConfigured, true);
  assert.equal(s.configured, true);
  const u = JSON.parse((await call('mallory', 'planka_status', {})).text);
  assert.equal(u.persona, 'mallory');
  assert.equal(u.personaConfigured, false);
  assert.ok(!JSON.stringify(s).includes('key-'), 'no key material in status');
  const t = JSON.parse((await call(null, 'planka_status', {})).text);
  assert.equal(t.persona, null);
});

test('HTTP path: a signed v2 persona header from the gateway reaches the tools; an unsigned persona is 401', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { app } = createApp({
    MCP_TENANT_CREDS_DIR: dir,
    PLANKA_URL_TEMPLATE: 'http://unused-{slug}/api',
    AXLE_TENANT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    MCP_PLANKA_ALLOW_WRITES: 'false',
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  const now = Date.now();
  const v2 = `v2.${now}.${sign(null, Buffer.from(`alpha\nsophia-marketing\nr1\n${now}`), privateKey).toString('base64url')}`;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-axle-tenant': 'alpha',
    'x-axle-request-id': 'r1',
  };
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'planka_status', arguments: {} },
  });
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'x-axle-persona': 'sophia-marketing', 'x-axle-tenant-signature': v2 },
      body,
    });
    assert.equal(ok.status, 200);
    const text = await ok.text();
    assert.match(text, /sophia-marketing/);
    assert.match(text, /personaConfigured\\?"?:\s*true/);
    const unsigned = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'x-axle-persona': 'sophia-marketing' },
      body,
    });
    assert.equal(unsigned.status, 401);
  } finally {
    srv.close();
  }
});

test('running HTTP server reloads newly projected, rotated, and removed persona keys without fallback or restart', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const liveDir = mkdtempSync(join(tmpdir(), 'planka-live-reload-'));
  const fake = await new FakePlanka([
    'key-main',
    'key-engineering',
    'key-engineering-v2',
    'key-gamma-main',
  ]).start();
  writeFileSync(join(liveDir, 'alpha__URL'), fake.apiUrl);
  writeFileSync(join(liveDir, 'alpha__MAIN_API_KEY'), 'key-main');

  const { app } = createApp({
    MCP_TENANT_CREDS_DIR: liveDir,
    PLANKA_URL_TEMPLATE: 'http://unused-{slug}/api',
    AXLE_TENANT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    MCP_PLANKA_ALLOW_WRITES: 'false',
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;

  let seq = 0;
  const callPersona = async (tenant: string, persona: string, tool: string) => {
    const rid = `req-${++seq}`;
    const now = Date.now();
    const v2 = `v2.${now}.${sign(null, Buffer.from(`${tenant}\n${persona}\n${rid}\n${now}`), privateKey).toString('base64url')}`;
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': tenant,
        'x-axle-persona': persona,
        'x-axle-request-id': rid,
        'x-axle-tenant-signature': v2,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: seq,
        method: 'tools/call',
        params: { name: tool, arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    return res.text();
  };

  try {
    // 1. Initially only main exists; engineering & reviewer are missing, gamma is missing.
    const mainStatus = await callPersona('alpha', 'main', 'planka_status');
    assert.match(mainStatus, /personaConfigured\\?"?:\s*true/);
    assert.match(mainStatus, /\\"personasConfigured\\":\[\\"MAIN\\"\]/);

    const nMissing = fake.seen.length;
    const engMissingStatus = await callPersona('alpha', 'engineering', 'planka_status');
    assert.match(engMissingStatus, /personaConfigured\\?"?:\s*false/);
    const engMissingList = await callPersona('alpha', 'engineering', 'planka_list_projects');
    assert.match(engMissingList, /"isError":true/);
    assert.match(engMissingList, /persona 'engineering' of tenant 'alpha' not configured/);
    assert.equal(fake.seen.length, nMissing, 'missing persona must never fall back to another key');

    const gammaMissing = await callPersona('gamma', 'main', 'planka_status');
    assert.match(gammaMissing, /\\"configured\\":false/);
    assert.match(gammaMissing, /personaConfigured\\?"?:\s*false/);

    // 2. Project engineering's key while the server is running (no restart).
    writeFileSync(join(liveDir, 'alpha__ENGINEERING_API_KEY'), 'key-engineering\n');
    const engLoadedStatus = await callPersona('alpha', 'engineering', 'planka_status');
    assert.match(engLoadedStatus, /personaConfigured\\?"?:\s*true/);
    assert.match(engLoadedStatus, /ENGINEERING/);
    assert.match(engLoadedStatus, /MAIN/);
    const nEng = fake.seen.length;
    const engList = await callPersona('alpha', 'engineering', 'planka_list_projects');
    assert.ok(!engList.includes('"isError":true'), engList);
    assert.ok(fake.since(nEng).length > 0);
    assert.ok(fake.since(nEng).every((s) => s.apiKey === 'key-engineering'));

    // Reviewer is still missing and must NOT fall back to engineering or main.
    const nRev = fake.seen.length;
    const revStatus = await callPersona('alpha', 'reviewer', 'planka_status');
    assert.match(revStatus, /personaConfigured\\?"?:\s*false/);
    const revList = await callPersona('alpha', 'reviewer', 'planka_list_projects');
    assert.match(revList, /"isError":true/);
    assert.equal(fake.seen.length, nRev);

    // 3. Rotate engineering's key in place and retire old key on FakePlanka.
    fake.apiKeys.delete('key-engineering');
    writeFileSync(join(liveDir, 'alpha__ENGINEERING_API_KEY'), 'key-engineering-v2\n');
    const nRot = fake.seen.length;
    const engRotated = await callPersona('alpha', 'engineering', 'planka_list_projects');
    assert.ok(!engRotated.includes('"isError":true'), engRotated);
    assert.ok(fake.since(nRot).every((s) => s.apiKey === 'key-engineering-v2'));

    // 4. Project a brand-new tenant gamma after startup (no restart).
    writeFileSync(join(liveDir, 'gamma__URL'), fake.apiUrl);
    writeFileSync(join(liveDir, 'gamma__MAIN_API_KEY'), 'key-gamma-main');
    const gammaReady = await callPersona('gamma', 'main', 'planka_status');
    assert.match(gammaReady, /\\"configured\\":true/);
    assert.match(gammaReady, /personaConfigured\\?"?:\s*true/);
    const nGamma = fake.seen.length;
    const gammaList = await callPersona('gamma', 'main', 'planka_list_projects');
    assert.ok(!gammaList.includes('"isError":true'), gammaList);
    assert.ok(fake.since(nGamma).every((s) => s.apiKey === 'key-gamma-main'));

    // 5. Remove engineering's key file; must fail closed without falling back.
    rmSync(join(liveDir, 'alpha__ENGINEERING_API_KEY'));
    const nGone = fake.seen.length;
    const engGoneStatus = await callPersona('alpha', 'engineering', 'planka_status');
    assert.match(engGoneStatus, /personaConfigured\\?"?:\s*false/);
    assert.match(engGoneStatus, /\\"personasConfigured\\":\[\\"MAIN\\"\]/);
    const engGoneList = await callPersona('alpha', 'engineering', 'planka_list_projects');
    assert.match(engGoneList, /"isError":true/);
    assert.equal(fake.seen.length, nGone);
  } finally {
    srv.close();
    await fake.stop();
    rmSync(liveDir, { recursive: true, force: true });
  }
});

test('planka_status reports tenantKeyConfigured, probes active keys, and keeps persona-only spokes healthy', async () => {
  const d = mkdtempSync(join(tmpdir(), 'planka-status-probe-'));
  const fake = await new FakePlanka([
    'key-hub-valid',
    'key-main-valid',
    'key-main-rotated',
    'key-casey-valid',
  ]).start();
  fake.fixture.me = { item: { id: 'u1' } };

  try {
    // Persona-only spoke: has MAIN_API_KEY, NO <slug>__API_KEY
    writeFileSync(join(d, 'spoke__URL'), fake.apiUrl);
    writeFileSync(join(d, 'spoke__MAIN_API_KEY'), 'key-main-valid');

    // Hub with missing hub__API_KEY (only persona key)
    writeFileSync(join(d, 'hub__URL'), fake.apiUrl);
    writeFileSync(join(d, 'hub__MAIN_API_KEY'), 'key-main-valid');

    // Stale hub tenant key
    writeFileSync(join(d, 'stalehub__URL'), fake.apiUrl);
    writeFileSync(join(d, 'stalehub__API_KEY'), 'key-stale-secret-value');

    // Direct human on a tenant with NO tenant fallback key
    const humanId = humanPlankaKeyId('casey@example.test');
    writeFileSync(join(d, 'humanonly__URL'), fake.apiUrl);
    writeFileSync(join(d, `humanonly__${humanId}_API_KEY`), 'key-casey-valid');

    const r = new TenantResolver(loadTenantCredsFromDir(d, 'http://unused-{slug}/api'), d);

    // 1. Missing hub__API_KEY on no-persona call -> tenantKeyConfigured: false, configured: false, no upstream probe
    const nMissingHub = fake.seen.length;
    // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    const hubNoKeyMcp = buildMcpServer('hub', r, false, null) as any;
    const hubNoKey = JSON.parse(
      (await hubNoKeyMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(hubNoKey.tenantKeyConfigured, false);
    assert.equal(hubNoKey.configured, false);
    assert.equal(hubNoKey.keyValid, false);
    assert.match(hubNoKey.reason, /tenant key/i);
    assert.equal(fake.seen.length, nMissingHub, 'missing tenant key makes no upstream probe');

    // 2. Persona-only spoke with NO <slug>__API_KEY and valid MAIN_API_KEY -> configured: true!
    const nSpoke = fake.seen.length;
    // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    const spokeMcp = buildMcpServer('spoke', r, false, 'main') as any;
    const spokeStatus = JSON.parse(
      (await spokeMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(spokeStatus.tenantKeyConfigured, false);
    assert.equal(spokeStatus.personaConfigured, true);
    assert.equal(spokeStatus.configured, true);
    assert.equal(spokeStatus.keyValid, true);
    assert.equal(spokeStatus.reason, null);
    assert.equal(fake.since(nSpoke).length, 1);
    assert.equal(fake.since(nSpoke)[0]?.path, '/users/me');
    assert.equal(fake.since(nSpoke)[0]?.apiKey, 'key-main-valid');

    // Repeat call uses cache (no second /users/me probe)
    const nSpokeCached = fake.seen.length;
    const spokeCached = JSON.parse(
      (await spokeMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(spokeCached.configured, true);
    assert.equal(fake.since(nSpokeCached).length, 0, 'probe result should be cached briefly');

    // Stale persona key -> configured: false, keyValid: false; rotating fixes it immediately
    writeFileSync(join(d, 'spoke__MAIN_API_KEY'), 'key-main-stale-secret');
    const spokeStaleRaw = (await spokeMcp._registeredTools.planka_status.handler({}, {})).content[0]
      .text;
    const spokeStale = JSON.parse(spokeStaleRaw);
    assert.equal(spokeStale.tenantKeyConfigured, false);
    assert.equal(spokeStale.personaConfigured, true);
    assert.equal(spokeStale.configured, false);
    assert.equal(spokeStale.keyValid, false);
    assert.match(spokeStale.reason, /401/);
    assert.equal(spokeStaleRaw.includes('key-main-stale-secret'), false);

    writeFileSync(join(d, 'spoke__MAIN_API_KEY'), 'key-main-rotated');
    const spokeRotated = JSON.parse(
      (await spokeMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(spokeRotated.tenantKeyConfigured, false);
    assert.equal(spokeRotated.personaConfigured, true);
    assert.equal(spokeRotated.configured, true);
    assert.equal(spokeRotated.keyValid, true);
    assert.equal(spokeRotated.reason, null);

    // 3. Stale hub__API_KEY returning 401 -> configured: false, keyValid: false; key rotation flips back immediately
    const nStale = fake.seen.length;
    // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    const staleMcp = buildMcpServer('stalehub', r, false, null) as any;
    const staleRaw = (await staleMcp._registeredTools.planka_status.handler({}, {})).content[0]
      .text;
    const staleStatus = JSON.parse(staleRaw);
    assert.equal(staleStatus.tenantKeyConfigured, true);
    assert.equal(staleStatus.configured, false);
    assert.equal(staleStatus.keyValid, false);
    assert.match(staleStatus.reason, /401/);
    assert.equal(staleRaw.includes('key-stale-secret-value'), false);
    assert.equal(fake.since(nStale).length, 1);

    // Cached on repeat call with same stale key
    const nStaleRepeat = fake.seen.length;
    const staleRepeat = JSON.parse(
      (await staleMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(staleRepeat.configured, false);
    assert.equal(fake.since(nStaleRepeat).length, 0);

    // Rotating stalehub__API_KEY on disk immediately invalidates cache and flips configured to true
    writeFileSync(join(d, 'stalehub__API_KEY'), 'key-hub-valid');
    const rotatedHub = JSON.parse(
      (await staleMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(rotatedHub.tenantKeyConfigured, true);
    assert.equal(rotatedHub.configured, true);
    assert.equal(rotatedHub.keyValid, true);
    assert.equal(rotatedHub.reason, null);

    // 4. Direct human call on tenant with no tenant fallback key -> probes human key, configured: true
    const humanMcp = buildMcpServer('humanonly', r, false, null, {
      subject: 'sub-casey',
      email: 'casey@example.test',
      // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    }) as any;
    const humanOk = JSON.parse(
      (await humanMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(humanOk.tenantKeyConfigured, false);
    assert.equal(humanOk.directHuman, true);
    assert.equal(humanOk.humanConfigured, true);
    assert.equal(humanOk.configured, true);
    assert.equal(humanOk.keyValid, true);
    assert.equal(humanOk.reason, null);

    // Stale human key -> configured: false, keyValid: false
    writeFileSync(join(d, `humanonly__${humanId}_API_KEY`), 'key-casey-stale');
    const humanStale = JSON.parse(
      (await humanMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(humanStale.humanConfigured, true);
    assert.equal(humanStale.configured, false);
    assert.equal(humanStale.keyValid, false);
    assert.match(humanStale.reason, /401/);

    // 5. Unconfigured tenant -> tenantKeyConfigured: false, configured: false, keyValid: false
    // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    const missingMcp = buildMcpServer('missing', r, false, null) as any;
    const missingStatus = JSON.parse(
      (await missingMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(missingStatus.tenantKeyConfigured, false);
    assert.equal(missingStatus.configured, false);
    assert.equal(missingStatus.keyValid, false);
  } finally {
    await fake.stop();
    rmSync(d, { recursive: true, force: true });
  }
});

test('planka_status handles HTTP 403 rejection, transient HTTP 503, and network errors gracefully', async () => {
  const d = mkdtempSync(join(tmpdir(), 'planka-status-err-'));
  let responseStatus = 403;
  let hits = 0;
  const stub = createServer((_req, res) => {
    hits++;
    res.writeHead(responseStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: responseStatus }));
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const port = (stub.address() as { port: number }).port;

  // Allocate and immediately close a port for deterministic ECONNREFUSED
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const closedPort = (closed.address() as { port: number }).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));

  try {
    writeFileSync(join(d, 'forbid__URL'), `http://127.0.0.1:${port}/api`);
    writeFileSync(join(d, 'forbid__API_KEY'), 'key-forbid-secret');
    writeFileSync(join(d, 'flaky__URL'), `http://127.0.0.1:${port}/api`);
    writeFileSync(join(d, 'flaky__API_KEY'), 'key-flaky-secret');
    writeFileSync(join(d, 'down__URL'), `http://127.0.0.1:${closedPort}/api`);
    writeFileSync(join(d, 'down__API_KEY'), 'key-down-secret');

    const r = new TenantResolver(loadTenantCredsFromDir(d, 'http://unused-{slug}/api'), d);

    // 403 rejected -> configured: false, keyValid: false, reason mentions 403
    // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    const forbidMcp = buildMcpServer('forbid', r, false, null) as any;
    const forbidRaw = (await forbidMcp._registeredTools.planka_status.handler({}, {})).content[0]
      .text;
    const forbidStatus = JSON.parse(forbidRaw);
    assert.equal(forbidStatus.tenantKeyConfigured, true);
    assert.equal(forbidStatus.configured, false);
    assert.equal(forbidStatus.keyValid, false);
    assert.match(forbidStatus.reason, /403/);
    assert.equal(forbidRaw.includes('key-forbid-secret'), false);

    // Transient 503 -> does not crash, keeps configured: true with keyValid: null, and is NOT cached
    responseStatus = 503;
    const hitsBefore503 = hits;
    // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    const flakyMcp = buildMcpServer('flaky', r, false, null) as any;
    const flaky503 = JSON.parse(
      (await flakyMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(flaky503.configured, true);
    assert.equal(flaky503.keyValid, null);
    assert.equal(flaky503.reason, null);
    assert.equal(hits, hitsBefore503 + 1);

    // Next call after 503 recovers immediately without waiting for TTL
    responseStatus = 200;
    const flaky200 = JSON.parse(
      (await flakyMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(flaky200.configured, true);
    assert.equal(flaky200.keyValid, true);
    assert.equal(flaky200.reason, null);
    assert.equal(hits, hitsBefore503 + 2);

    // Network error (ECONNREFUSED) -> does not crash, keeps configured: true with keyValid: null
    // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    const downMcp = buildMcpServer('down', r, false, null) as any;
    const downStatus = JSON.parse(
      (await downMcp._registeredTools.planka_status.handler({}, {})).content[0].text,
    );
    assert.equal(downStatus.configured, true);
    assert.equal(downStatus.keyValid, null);
    assert.equal(downStatus.reason, null);
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    rmSync(d, { recursive: true, force: true });
  }
});
