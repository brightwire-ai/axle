// Phase 3B: Sidecar in-memory TurnTokenStore, X-Axle-Turn parsing, and HubChatTurn zero-residue cleanup.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { GatewayRpc } from '../src/gateway.js';
import { HubChatTurn, validateHubChatTurnBody } from '../src/hubchat-turn.js';
import { decodeTurnTokenClaims, parseTurnHeader, TurnTokenStore } from '../src/turn-tokens.js';
import { FakeGateway } from './fake_gateway.js';

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
function fakeTurnJwt(claims = {}) {
  const header = b64url({ alg: 'EdDSA', typ: 'JWT', kid: 'k1' });
  const payload = b64url({
    iss: 'axle-control-api',
    aud: 'axle.actor.v1',
    ver: 'axle.actor.v1',
    persona: 'main',
    exp: Math.floor(Date.now() / 1000) + 900,
    ...claims,
  });
  return `${header}.${payload}.fakesig`;
}

const VALID_SESSION = 'agent:main:hubchat:0123456789abcdef:fedcba9876543210';

function makeReq(body, remoteAddress = '10.0.0.5') {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = 'POST';
  req.socket = { remoteAddress };
  req.setTimeout = () => {};
  return req;
}

function makeRes() {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = null;
  res.chunks = [];
  res.writableEnded = false;
  res.headersSent = false;
  res.destroyed = false;
  res.setTimeout = () => {};
  res.flushHeaders = () => {};
  res.writeHead = (status, headers) => {
    res.statusCode = status;
    res.headers = headers;
    res.headersSent = true;
  };
  res.write = (chunk) => {
    res.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk);
    res.writableEnded = true;
    res.emit('finish');
  };
  res.text = () => res.chunks.join('');
  return res;
}

test('TurnTokenStore stores by (persona, turnId), enforces expiry/persona/bounds, and cleans up by key or session', () => {
  let nowMs = Date.parse('2026-12-17T12:00:00Z');
  const store = new TurnTokenStore({ maxEntries: 3, now: () => nowMs });

  const tok1 = fakeTurnJwt({ persona: 'main', exp: Math.floor(nowMs / 1000) + 600 });
  assert.equal(store.set('main', 'turn-1', tok1, { sessionKey: VALID_SESSION }), true);
  assert.equal(store.get('main', 'turn-1'), tok1);
  assert.equal(store.get('other', 'turn-1'), null, 'persona mismatch returns null');
  assert.equal(store.get('main', 'turn-missing'), null);

  // Persona inside JWT must match registration persona and aud must be axle.actor.v1.
  const wrongPersonaJwt = fakeTurnJwt({ persona: 'reviewer', exp: Math.floor(nowMs / 1000) + 600 });
  assert.equal(store.set('main', 'turn-bad', wrongPersonaJwt), false);
  const missingPersonaJwt = fakeTurnJwt({
    persona: undefined,
    exp: Math.floor(nowMs / 1000) + 600,
  });
  assert.equal(store.set('main', 'turn-nopersona', missingPersonaJwt), false);
  const wrongAudJwt = fakeTurnJwt({
    aud: 'axle-governed-gateway',
    persona: 'main',
    exp: Math.floor(nowMs / 1000) + 600,
  });
  assert.equal(store.set('main', 'turn-badaud', wrongAudJwt), false);

  // Expired token is refused on set and evicted on get/sweep.
  const expiredJwt = fakeTurnJwt({ persona: 'main', exp: Math.floor(nowMs / 1000) - 5 });
  assert.equal(store.set('main', 'turn-exp', expiredJwt), false);

  // Bounded capacity evicts oldest entry.
  const tok2 = fakeTurnJwt({ persona: 'main', exp: Math.floor(nowMs / 1000) + 600 });
  const tok3 = fakeTurnJwt({ persona: 'main', exp: Math.floor(nowMs / 1000) + 600 });
  const tok4 = fakeTurnJwt({ persona: 'main', exp: Math.floor(nowMs / 1000) + 600 });
  assert.equal(store.set('main', 'turn-2', tok2, { sessionKey: VALID_SESSION }), true);
  assert.equal(store.set('main', 'turn-3', tok3, { sessionKey: 'other-session' }), true);
  assert.equal(store.size, 3);
  assert.equal(store.set('main', 'turn-4', tok4, { sessionKey: 'other-session' }), true);
  assert.equal(store.size, 3);
  assert.equal(store.get('main', 'turn-1'), null, 'oldest entry evicted at capacity');

  // deleteBySession removes matching session entries only.
  assert.equal(store.deleteBySession(VALID_SESSION), 1);
  assert.equal(store.get('main', 'turn-2'), null);
  assert.equal(store.get('main', 'turn-3'), tok3);

  // Advance clock past expiry -> get returns null and sweep clears all.
  nowMs += 601_000;
  assert.equal(store.get('main', 'turn-3'), null);
  assert.equal(store.sweep(), 1);
  assert.equal(store.size, 0);
});

test('parseTurnHeader accepts valid human turns and rejects cron, heartbeat, expired, and malformed headers', () => {
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const futureExp = nowMs + 60_000;
  const parsed = parseTurnHeader(
    `v1;via=openwebui;persona=Main;turn=hubchat:abc123;msg=m-1;exp=${futureExp}`,
    nowMs,
  );
  assert.deepEqual(parsed, {
    via: 'openwebui',
    persona: 'main',
    turn: 'hubchat:abc123',
    msg: 'm-1',
    exp: futureExp,
  });

  // Minimal valid header without msg/exp also parses cleanly.
  const minimal = parseTurnHeader('v1;via=pulse;persona=main;turn=run-9', nowMs);
  assert.deepEqual(minimal, { via: 'pulse', persona: 'main', turn: 'run-9', msg: null, exp: null });

  // Disallowed / invalid cases fail closed.
  for (const bad of [
    `v1;via=cron;persona=main;turn=run-1;exp=${futureExp}`,
    `v1;via=heartbeat;persona=main;turn=run-1;exp=${futureExp}`,
    `v1;via=unknown;persona=main;turn=run-1;exp=${futureExp}`,
    `v1;via=openwebui;persona=main;turn=run-1;exp=${nowMs - 1}`,
    `v1;via=openwebui;persona=main;turn=run-1;via=pulse`,
    'v2;via=openwebui;persona=main;turn=run-1',
    'v1;via=openwebui;persona=bad persona!;turn=run-1',
    'not-a-turn',
    '',
  ]) {
    assert.equal(parseTurnHeader(bad, nowMs), null, `should reject: ${bad}`);
  }
  assert.equal(decodeTurnTokenClaims('not-a-jwt'), null);
});

test('HubChatTurn registers turnToken before runTurn, never exposes it to gateway RPC, and leaves zero residue on done or error', async () => {
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const turnTokens = new TurnTokenStore({ now: () => nowMs });
  const turnJwt = fakeTurnJwt({ persona: 'main', exp: Math.floor(nowMs / 1000) + 900 });

  // Validation rejects malformed turnToken.
  assert.match(
    validateHubChatTurnBody({
      persona: 'main',
      sessionKey: VALID_SESSION,
      message: 'hi',
      idempotencyKey: 'hubchat:abc',
      turnToken: 'not-a-jwt',
    }).error,
    /invalid turnToken/,
  );

  // 1) Normal turn: token is present in store during runTurn (by both idempotencyKey and runId)
  //    and completely deleted in finally when done.
  let seenDuringRun = null;
  let seenRpcParams = null;
  const gw = new FakeGateway({
    onAgent: (params, run) => {
      seenRpcParams = params;
      seenDuringRun = {
        byIdempotency: turnTokens.get('main', 'hubchat:turn-ok'),
        byRunId: turnTokens.get('main', run.runId),
      };
    },
    final: () => ({
      status: 'ok',
      summary: 'completed',
      result: { payloads: [{ text: 'All clear.' }] },
    }),
  });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
  });
  const handler = new HubChatTurn({
    enabled: true,
    slug: 'hub',
    rpc,
    turnTokens,
    now: () => nowMs,
  });
  const res = makeRes();
  await handler.handle(
    makeReq({
      persona: 'main',
      sessionKey: VALID_SESSION,
      message: 'Check status',
      idempotencyKey: 'hubchat:turn-ok',
      timeoutSeconds: 60,
      turnToken: turnJwt,
    }),
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(seenDuringRun.byIdempotency, turnJwt, 'token active during turn');
  assert.equal(seenRpcParams.message, 'Check status');
  assert.equal(
    'turnToken' in seenRpcParams,
    false,
    'turnToken must never be passed to OpenClaw RPC',
  );
  assert.equal(turnTokens.size, 0, 'zero residue after normal turn completion');

  // 2) Error path: rpc.runTurn throws -> zero residue in finally.
  const failingRpc = {
    enabled: true,
    token: 'gw-token',
    async sessionActivity() {
      return 'idle';
    },
    async runTurn({ onAccepted }) {
      onAccepted?.({ runId: 'run-err-1' });
      assert.equal(turnTokens.get('main', 'hubchat:turn-err'), turnJwt);
      assert.equal(turnTokens.get('main', 'run-err-1'), turnJwt);
      throw new Error('gateway disconnected');
    },
  };
  const errHandler = new HubChatTurn({
    enabled: true,
    slug: 'hub',
    rpc: failingRpc,
    turnTokens,
    now: () => nowMs,
  });
  const resErr = makeRes();
  await errHandler.handle(
    makeReq({
      persona: 'main',
      sessionKey: VALID_SESSION,
      message: 'Trigger failure',
      idempotencyKey: 'hubchat:turn-err',
      timeoutSeconds: 60,
      turnToken: turnJwt,
    }),
    resErr,
  );
  assert.equal(resErr.statusCode, 200);
  assert.match(resErr.text(), /event: error/);
  assert.equal(resErr.text().includes(turnJwt), false);
  assert.equal(turnTokens.size, 0, 'zero residue after turn error');
});
