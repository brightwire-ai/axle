// Tenant JWT rotation to the tokens tree and the loopback MCP proxy.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ControlApiClient } from '../src/controlapi.js';
import { clearHubAgentStamp, writeHubAgentStamp } from '../src/hubagentstamp.js';
import { McpProxy, PersonaJwtCache, TenantJwtRotator } from '../src/mcpjwt.js';
import { TurnTokenStore } from '../src/turn-tokens.js';

test('rotator writes the token atomically (0600), exposes expiry, retries after a failed mint', async () => {
  const dir = join(await fs.mkdtemp(join(tmpdir(), 'tok-')), 'tokens');
  let n = 0;
  const api = {
    enabled: true,
    async mintMcpToken() {
      n++;
      if (n === 2) {
        const e = new Error('503');
        e.status = 503;
        throw e;
      }
      return {
        token: `jwt-${n}`,
        jti: `j${n}`,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
    },
  };
  const waits = [];
  const rot = new TenantJwtRotator({
    controlApi: api,
    tokensDir: dir,
    refreshSeconds: 3000,
    retrySeconds: 60,
    sleep: async (ms) => {
      waits.push(ms);
      if (waits.length >= 3) rot.stop();
    },
  });
  await rot.run();
  assert.deepEqual(waits, [3000_000, 60_000, 3000_000], 'normal, retry after failure, normal');
  assert.equal(await fs.readFile(join(dir, 'mcp-token.jwt'), 'utf8'), 'jwt-3');
  assert.equal((await fs.stat(join(dir, 'mcp-token.jwt'))).mode & 0o777, 0o600);
  assert.equal(rot.token(), 'jwt-3');
  assert.equal(rot.status.jti, 'j3');
  assert.equal((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp')).length, 0);
  const stale = new TenantJwtRotator({
    controlApi: api,
    tokensDir: dir,
    now: () => Date.now() + 7200_000,
  });
  stale.current = rot.current;
  assert.equal(stale.token(), null, 'expired token is never handed out');
});

test('proxy injects the current JWT, strips caller auth and X-Axle headers, 503 without a token, loopback only path prefix', async () => {
  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push({
      url: req.url,
      auth: req.headers.authorization,
      tenant: req.headers['x-axle-tenant'],
      persona: req.headers['x-axle-persona'],
      actor: req.headers['x-axle-actor'],
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  let token = null;
  const proxy = new McpProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    tokenSource: () => token,
  });
  const addr = await proxy.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  let res = await fetch(`${base}/mcp/planka`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 503);
  token = 'jwt-live';
  res = await fetch(`${base}/mcp/planka`, {
    method: 'POST',
    body: '{"jsonrpc":"2.0"}',
    headers: {
      authorization: 'Bearer caller',
      'x-axle-tenant': 'other',
      'content-type': 'application/json',
    },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen[0], {
    url: '/mcp/planka',
    auth: 'Bearer jwt-live',
    tenant: undefined,
    persona: undefined,
    actor: undefined,
  });
  // Persona (plan C13): the one caller header that travels, sanitised; tenant/signature headers still stripped.
  res = await fetch(`${base}/mcp/planka`, {
    method: 'POST',
    body: '{"jsonrpc":"2.0"}',
    headers: {
      'x-axle-persona': 'Sophia-Marketing',
      'x-axle-tenant': 'other',
      'x-axle-tenant-signature': 'v2.forged',
      'content-type': 'application/json',
    },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen[1], {
    url: '/mcp/planka',
    auth: 'Bearer jwt-live',
    tenant: undefined,
    persona: 'sophia-marketing',
    actor: undefined,
  });
  res = await fetch(`${base}/mcp/planka`, {
    method: 'POST',
    body: '{}',
    headers: { 'x-axle-persona': 'bad persona!', 'content-type': 'application/json' },
  });
  assert.equal(seen[2].persona, undefined, 'a malformed persona is dropped, not forwarded');
  res = await fetch(`${base}/mcp/planka`, {
    method: 'POST',
    body: '{}',
    headers: {
      'x-axle-actor': '00000000-0000-0000-0000-0000000000A1',
      'x-axle-actor-signature': 'a1.forged',
    },
  });
  assert.equal(res.status, 200);
  assert.equal(seen[3].actor, '00000000-0000-0000-0000-0000000000a1');
  res = await fetch(`${base}/mcp/planka`, {
    method: 'POST',
    body: '{}',
    headers: { 'x-axle-actor': 'not-a-user' },
  });
  assert.equal(seen[4].actor, undefined, 'a non-guid actor is dropped');
  res = await fetch(`${base}/mcp/planka`, {
    method: 'POST',
    body: '{}',
    headers: { 'x-axle-actor': 'Hub-Agent' },
  });
  assert.equal(seen[5].actor, 'hub-agent', 'the exact hub-agent actor is forwarded');
  res = await fetch(`${base}/mcp/planka`, {
    method: 'POST',
    body: '{}',
    headers: { 'x-axle-actor': 'hub-agent-evil' },
  });
  assert.equal(seen[6].actor, undefined, 'a spoke-qualified or lookalike actor is dropped');
  res = await fetch(`${base}/mcp/planka`, {
    method: 'POST',
    body: '{}',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(
    seen[7].actor,
    undefined,
    'a request without an actor header carries none; the proxy never fills one in',
  );
  assert.equal((await fetch(`${base}/other`)).status, 404);
  assert.equal(proxy.stats.forwarded, 8);
  await proxy.close();
  upstream.close();
});

test('proxy forwards a well-formed P10 turn binding and spawn origin, drops anything else', async () => {
  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push({ turn: req.headers['x-axle-turn'], origin: req.headers['x-axle-origin-persona'] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = new McpProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    tokenSource: () => 'jwt',
  });
  const base = `http://127.0.0.1:${(await proxy.listen()).port}`;
  const good = 'v1;via=delegated;persona=marketing;turn=run-1;msg=m-1;exp=1800000000000';
  await fetch(`${base}/mcp/sharepoint`, {
    method: 'POST',
    body: '{}',
    headers: { 'x-axle-turn': good, 'x-axle-origin-persona': 'Marketing' },
  });
  assert.deepEqual(seen[0], { turn: good, origin: 'marketing' });
  await fetch(`${base}/mcp/sharepoint`, {
    method: 'POST',
    body: '{}',
    headers: {
      'x-axle-turn': 'v1;persona=marketing;turn=a b',
      'x-axle-origin-persona': 'bad persona',
    },
  });
  assert.deepEqual(seen[1], { turn: undefined, origin: undefined });
  await fetch(`${base}/mcp/sharepoint`, {
    method: 'POST',
    body: '{}',
    headers: { 'x-axle-turn': 'v2;persona=marketing' },
  });
  assert.equal(seen[2].turn, undefined);
  await proxy.close();
  upstream.close();
});

test('private Office transport requires this sidecar active stamp, tenant, audit and SharePoint route', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'office-proxy-'));
  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push(req.headers);
    res.end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const options = {
    port: 0,
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    tokenSource: () => 'EXAMPLE-jwt',
  };
  const proxy = new McpProxy({ ...options, slug: 'alpha' });
  const other = new McpProxy({ ...options, slug: 'beta' });
  const base = `http://127.0.0.1:${(await proxy.listen()).port}`;
  const otherBase = `http://127.0.0.1:${(await other.listen()).port}`;
  const audit = 'Hub agent (Fixture) for Operator';
  const turn = '11111111-1111-4111-8111-111111111111';
  const stamp = { kind: 'hub-agent', actor: 'hub-agent', tenant: 'alpha', audit };
  const session = `agent:main:conversation:${turn}`;
  let file;
  async function call(office, changes = {}, route = '/mcp/sharepoint', url = base) {
    const response = await fetch(url + route, {
      method: 'POST',
      body: '{}',
      headers: {
        'x-axle-actor': 'hub-agent',
        'x-axle-hub-agent-audit': audit,
        'x-axle-private-office': office,
        'x-axle-tenant': 'forged',
        'x-axle-actor-signature': 'a4.forged',
        ...changes,
      },
    });
    assert.equal(response.status, 200);
    await response.text();
    return seen.at(-1);
  }
  try {
    const forged = JSON.stringify({ tenant: 'alpha', turn, expires: Date.now() + 60000 });
    assert.equal(
      (await call(forged))['x-axle-private-office'],
      undefined,
      'shape alone is no grant',
    );
    file = await writeHubAgentStamp(dir, session, stamp, Date.now(), turn);
    const office = JSON.parse(await fs.readFile(file, 'utf8')).privateOffice;
    const accepted = await call(office);
    assert.equal(accepted['x-axle-private-office'], office);
    assert.equal(accepted['x-axle-hub-agent-audit'], audit);
    assert.equal(accepted.authorization, 'Bearer EXAMPLE-jwt');
    assert.equal(accepted['x-axle-tenant'], undefined);
    assert.equal(accepted['x-axle-actor-signature'], undefined);
    assert.equal(
      (await call(office, { 'x-axle-hub-agent-audit': 'Hub agent (Fixture) for Other' }))[
        'x-axle-private-office'
      ],
      undefined,
    );
    assert.equal(
      (await call(office, { 'x-axle-hub-agent-audit': 'bad' }))['x-axle-hub-agent-audit'],
      undefined,
    );
    const human = await call(office, { 'x-axle-actor': turn });
    assert.equal(human['x-axle-private-office'], undefined);
    assert.equal(human['x-axle-hub-agent-audit'], undefined);
    assert.equal((await call(office, {}, '/mcp/planka'))['x-axle-private-office'], undefined);
    assert.equal(
      (await call(office, {}, '/mcp/sharepoint', otherBase))['x-axle-private-office'],
      undefined,
    );
    await clearHubAgentStamp(file);
    assert.equal(
      (await call(office))['x-axle-private-office'],
      undefined,
      'completed turn revoked',
    );
    file = await writeHubAgentStamp(dir, session, stamp, Date.now(), turn);
    const replaced = JSON.parse(await fs.readFile(file, 'utf8')).privateOffice;
    await writeHubAgentStamp(dir, session, stamp);
    assert.equal(
      (await call(replaced))['x-axle-private-office'],
      undefined,
      'unscoped replacement revoked',
    );
    file = await writeHubAgentStamp(dir, session, stamp, Date.now() - 7200001, turn);
    const expired = JSON.parse(await fs.readFile(file, 'utf8')).privateOffice;
    assert.equal((await call(expired))['x-axle-private-office'], undefined, 'expired turn refused');
  } finally {
    await clearHubAgentStamp(file);
    await proxy.close();
    await other.close();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ControlApiClient.mintMcpToken passes optional persona and ttlSeconds while preserving legacy empty body', async () => {
  const sent = [];
  const client = new ControlApiClient({
    baseUrl: 'http://control-api.test',
    token: 'axt_alpha_testtoken',
    slug: 'alpha',
    fetchImpl: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ token: 'jwt-ok' }), { status: 201 });
    },
  });
  await client.mintMcpToken();
  await client.mintMcpToken({ persona: 'engineering', ttlSeconds: 1800 });
  assert.deepEqual(sent, [
    { url: 'http://control-api.test/api/tenants/alpha/mcp-token', body: {} },
    {
      url: 'http://control-api.test/api/tenants/alpha/mcp-token',
      body: { persona: 'engineering', ttlSeconds: 1800 },
    },
  ]);
});

test('PersonaJwtCache deduplicates inflight mints, eagerly refreshes at 75% TTL, bounds <= 64 entries, negative-caches 403s for 30s, and stays memory-only', async () => {
  let clock = 1_800_000_000_000;
  let seq = 0;
  const calls = [];
  let releaseFirst;
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });
  const controlApi = {
    enabled: true,
    async mintMcpToken({ persona, ttlSeconds }) {
      calls.push({ persona, ttlSeconds, at: clock });
      if (persona === 'engineering' && calls.length === 1) await firstGate;
      if (persona === 'forbidden') {
        const err = new Error('persona not in tenant roster');
        err.status = 403;
        throw err;
      }
      if (persona === 'flaky' && calls.filter((c) => c.persona === 'flaky').length === 1) {
        const err = new Error('control api unavailable');
        err.status = 503;
        throw err;
      }
      seq++;
      return {
        token: `pjwt-${persona}-${seq}`,
        jti: `j-${seq}`,
        issuedAt: new Date(clock).toISOString(),
        expiresAt: new Date(clock + ttlSeconds * 1000).toISOString(),
      };
    },
  };

  const cache = new PersonaJwtCache({
    controlApi,
    ttlSeconds: 1800,
    maxEntries: 3,
    negativeTtlMs: 30_000,
    now: () => clock,
  });

  // 1. Concurrent callers for the same persona share one inflight mint.
  const p1 = cache.get('Engineering');
  const p2 = cache.get('engineering');
  releaseFirst();
  const [t1, t2] = await Promise.all([p1, p2]);
  assert.equal(t1, 'pjwt-engineering-1');
  assert.equal(t2, 'pjwt-engineering-1');
  assert.equal(calls.length, 1);

  // 2. Cache hit before 75% TTL (1350s) does not re-mint.
  clock += 1000 * 1000;
  assert.equal(await cache.get('engineering'), 'pjwt-engineering-1');
  assert.equal(calls.length, 1);

  // 3. At 75% TTL (1350s), returns cached token immediately and triggers background eager refresh.
  clock += 350 * 1000;
  assert.equal(await cache.get('engineering'), 'pjwt-engineering-1');
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2, 'eager refresh fired in background');
  assert.equal(await cache.get('engineering'), 'pjwt-engineering-2');

  // 4. After expiry, synchronous fetch replaces expired token.
  clock += 2000 * 1000;
  assert.equal(await cache.get('engineering'), 'pjwt-engineering-3');
  assert.equal(calls.length, 3);

  // 5. Negative cache on 403 lasts 30s without re-hitting Control API, then retries.
  await assert.rejects(
    () => cache.get('forbidden'),
    (e) => e.status === 403,
  );
  const callsAfter403 = calls.length;
  await assert.rejects(
    () => cache.get('forbidden'),
    (e) => e.status === 403,
  );
  assert.equal(calls.length, callsAfter403, '403 negative cache prevented storm');
  clock += 30_001;
  await assert.rejects(
    () => cache.get('forbidden'),
    (e) => e.status === 403,
  );
  assert.equal(calls.length, callsAfter403 + 1, '403 negative cache expired after 30s');

  // 6. Transient 503 is NOT negative-cached.
  await assert.rejects(
    () => cache.get('flaky'),
    (e) => e.status === 503,
  );
  assert.match(await cache.get('flaky'), /^pjwt-flaky-/);

  // 7. Cache is bounded (maxEntries = 3).
  await cache.get('seat-a');
  await cache.get('seat-b');
  await cache.get('seat-c');
  await cache.get('seat-d');
  assert.equal(cache.status.cached, 3);
  assert.equal(cache.cache.has('seat-a'), false, 'oldest entry evicted');
  assert.equal(cache.cache.has('seat-d'), true);

  // 8. Invalid persona fails with 400.
  await assert.rejects(
    () => cache.get('bad persona!'),
    (e) => e.status === 400,
  );
});

test('McpProxy with personaJwtEnabled uses persona JWT, preserves POST body, keeps legacy for header-less calls, and fails closed on denial/errors', async () => {
  const seen = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.push({
      url: req.url,
      auth: req.headers.authorization,
      persona: req.headers['x-axle-persona'],
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

  const controlApi = {
    enabled: true,
    async mintMcpToken({ persona }) {
      await new Promise((r) => setTimeout(r, 15)); // async delay to verify body stream pause/pipe
      if (persona === 'denied-seat') {
        const err = new Error('persona not in tenant roster');
        err.status = 403;
        throw err;
      }
      if (persona === 'outage-seat') {
        const err = new Error('control api unavailable');
        err.status = 503;
        throw err;
      }
      return {
        token: `persona-jwt-${persona}`,
        jti: `j-${persona}`,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 1800_000).toISOString(),
      };
    },
  };
  const personaJwtCache = new PersonaJwtCache({ controlApi });
  const proxy = new McpProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    tokenSource: () => 'legacy-tenant-jwt',
    personaJwtCache,
    personaJwtEnabled: true,
  });
  const base = `http://127.0.0.1:${(await proxy.listen()).port}`;

  try {
    // 1. Persona header -> resolves persona JWT and preserves POST body across async mint.
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
    const ok = await fetch(`${base}/mcp/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-axle-persona': 'Engineering' },
      body: rpc,
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(seen[0], {
      url: '/mcp/github',
      auth: 'Bearer persona-jwt-engineering',
      persona: 'engineering',
      body: rpc,
    });

    // 2. Header-less call still uses TenantJwtRotator (tokenSource).
    const legacy = await fetch(`${base}/mcp/planka`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: rpc,
    });
    assert.equal(legacy.status, 200);
    assert.deepEqual(seen[1], {
      url: '/mcp/planka',
      auth: 'Bearer legacy-tenant-jwt',
      persona: undefined,
      body: rpc,
    });

    // 3. 403 denial fails closed (403) and NEVER falls back to legacy-tenant-jwt.
    const countBefore = seen.length;
    const denied = await fetch(`${base}/mcp/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-axle-persona': 'denied-seat' },
      body: rpc,
    });
    assert.equal(denied.status, 403);
    assert.equal(seen.length, countBefore, 'denied persona never reaches upstream');

    // 4. 503 outage fails closed (503) and NEVER falls back to legacy-tenant-jwt.
    const outage = await fetch(`${base}/mcp/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-axle-persona': 'outage-seat' },
      body: rpc,
    });
    assert.equal(outage.status, 503);
    assert.equal(seen.length, countBefore, 'outage never falls back to legacy tenant JWT');

    // 5. Malformed X-Axle-Persona fails closed (403) when personaJwtEnabled=true.
    const bad = await fetch(`${base}/mcp/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-axle-persona': 'bad persona!' },
      body: rpc,
    });
    assert.equal(bad.status, 403);
    assert.equal(seen.length, countBefore);

    assert.equal(proxy.stats.personaForwarded, 1);
    assert.equal(proxy.stats.personaDenied, 2);
    assert.equal(proxy.stats.personaErrors, 1);
  } finally {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('proxy strips caller-forged X-Axle-Turn-Token, attaches TurnTokenStore token only on valid non-spawned non-cron turns, and preserves X-Axle-Actor/X-Axle-Turn (D5)', async () => {
  const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  let nowMs = Date.parse('2026-12-17T12:00:00Z');
  const makeJwt = (persona, expSec) =>
    `${b64url({ alg: 'EdDSA', typ: 'JWT', kid: 'k1' })}.${b64url({
      iss: 'axle-control-api',
      aud: 'axle.actor.v1',
      ver: 'axle.actor.v1',
      persona,
      exp: expSec,
    })}.sig`;

  const turnTokens = new TurnTokenStore({ now: () => nowMs });
  const liveJwt = makeJwt('main', Math.floor(nowMs / 1000) + 600);
  turnTokens.set('main', 'turn-live-1', liveJwt, { sessionKey: 'agent:main:hubchat:aaaa:bbbb' });

  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push({
      persona: req.headers['x-axle-persona'],
      actor: req.headers['x-axle-actor'],
      turn: req.headers['x-axle-turn'],
      origin: req.headers['x-axle-origin-persona'],
      turnToken: req.headers['x-axle-turn-token'],
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = new McpProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    tokenSource: () => 'tenant-jwt',
    turnTokens,
    now: () => nowMs,
  });
  const base = `http://127.0.0.1:${(await proxy.listen()).port}`;
  const futureExp = nowMs + 300_000;
  const actorUuid = '00000000-0000-0000-0000-0000000000a1';

  const send = async (headers) => {
    const res = await fetch(`${base}/mcp/github`, { method: 'POST', body: '{}', headers });
    assert.equal(res.status, 200);
    await res.text();
    return seen.at(-1);
  };

  try {
    // 1) Caller-forged X-Axle-Turn-Token without a matching store entry is ALWAYS stripped.
    const forgedOnly = await send({
      'x-axle-persona': 'main',
      'x-axle-turn-token': 'forged.jwt.token',
    });
    assert.equal(forgedOnly.turnToken, undefined);

    // 2) Valid human turn attaches store token (ignoring caller-forged value) AND keeps X-Axle-Actor + X-Axle-Turn (D5).
    const validTurn = `v1;via=openwebui;persona=main;turn=turn-live-1;msg=m-1;exp=${futureExp}`;
    const ok = await send({
      'x-axle-persona': 'main',
      'x-axle-actor': actorUuid,
      'x-axle-turn': validTurn,
      'x-axle-turn-token': 'caller.forged.value',
    });
    assert.equal(ok.turnToken, liveJwt);
    assert.equal(ok.actor, actorUuid);
    assert.equal(ok.turn, validTurn);

    // 3) Spawned worker (X-Axle-Origin-Persona present) -> NO turn token (runs autonomous).
    const spawned = await send({
      'x-axle-persona': 'main',
      'x-axle-turn': validTurn,
      'x-axle-origin-persona': 'coordinator',
    });
    assert.equal(spawned.turnToken, undefined);
    assert.equal(spawned.origin, 'coordinator');

    // 4) Malformed X-Axle-Origin-Persona still fails closed (no bypass).
    const badOrigin = await send({
      'x-axle-persona': 'main',
      'x-axle-turn': validTurn,
      'x-axle-origin-persona': 'bad persona!',
    });
    assert.equal(badOrigin.turnToken, undefined);

    // 5) via=cron and via=heartbeat -> NO turn token.
    for (const via of ['cron', 'heartbeat']) {
      const sched = await send({
        'x-axle-persona': 'main',
        'x-axle-turn': `v1;via=${via};persona=main;turn=turn-live-1;msg=m-1;exp=${futureExp}`,
      });
      assert.equal(sched.turnToken, undefined, `via=${via} must not receive turn token`);
    }

    // 6) Persona mismatch or malformed X-Axle-Persona -> NO turn token.
    const personaMismatch = await send({
      'x-axle-persona': 'reviewer',
      'x-axle-turn': validTurn,
    });
    assert.equal(personaMismatch.turnToken, undefined);
    const malformedPersona = await send({
      'x-axle-persona': 'bad persona!',
      'x-axle-turn': validTurn,
    });
    assert.equal(malformedPersona.turnToken, undefined);

    // 7) Expired X-Axle-Turn header -> NO turn token.
    const expiredHeader = await send({
      'x-axle-persona': 'main',
      'x-axle-turn': `v1;via=openwebui;persona=main;turn=turn-live-1;msg=m-1;exp=${nowMs - 10}`,
    });
    assert.equal(expiredHeader.turnToken, undefined);

    // 8) Expired TurnTokenStore entry -> NO turn token.
    nowMs += 601_000;
    const expiredStore = await send({
      'x-axle-persona': 'main',
      'x-axle-turn': `v1;via=openwebui;persona=main;turn=turn-live-1;msg=m-1;exp=${nowMs + 60_000}`,
    });
    assert.equal(expiredStore.turnToken, undefined);

    // 9) After delete(), zero residue.
    const freshJwt = makeJwt('main', Math.floor(nowMs / 1000) + 600);
    turnTokens.set('main', 'turn-live-2', freshJwt);
    const freshTurn = `v1;via=pulse;persona=main;turn=turn-live-2;msg=m-2;exp=${nowMs + 60_000}`;
    assert.equal(
      (await send({ 'x-axle-persona': 'main', 'x-axle-turn': freshTurn })).turnToken,
      freshJwt,
    );
    turnTokens.delete('main', 'turn-live-2');
    assert.equal(
      (await send({ 'x-axle-persona': 'main', 'x-axle-turn': freshTurn })).turnToken,
      undefined,
    );
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});
