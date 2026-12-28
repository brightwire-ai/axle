import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { GatewayRpc } from '../src/gateway.js';
import {
  HubChatTurn,
  translateGatewayEvent,
  validateHubChatTurnBody,
} from '../src/hubchat-turn.js';
import { FakeGateway } from './fake_gateway.js';

const VALID_SESSION = 'agent:main:hubchat:0123456789abcdef:fedcba9876543210';
const VALID_BODY = {
  persona: 'main',
  sessionKey: VALID_SESSION,
  message: 'Check hub health',
  idempotencyKey: 'hubchat-reply-1',
  timeoutSeconds: 60,
};

function makeReq({ method = 'POST', body = VALID_BODY, remoteAddress = '10.0.0.5' } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw, 'utf8')]);
  req.method = method;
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
  res.json = () => JSON.parse(res.text());
  return res;
}

function parseSse(text) {
  const events = [];
  for (const block of text.split(/\n\n+/)) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length) {
      events.push({ event, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return events;
}

test('sidecar config defaults hubChat.enabled to false and parses explicit opt-in', () => {
  const base = { AXLE_TENANT_SLUG: 'hub', AXLE_CONTROL_API_URL: 'http://control-api:8080' };
  assert.equal(loadConfig(base).hubChat.enabled, false);
  assert.equal(loadConfig(base).hubChat.maxTimeoutSeconds, 600);
  const on = loadConfig({
    ...base,
    AXLE_HUB_CHAT_ENABLED: 'true',
    AXLE_HUB_CHAT_MAX_TIMEOUT_SECONDS: '300',
  });
  assert.equal(on.hubChat.enabled, true);
  assert.equal(on.hubChat.maxTimeoutSeconds, 300);
});

test('refuses non-POST, loopback callers, disabled flag, and non-hub slugs', async () => {
  const gw = new FakeGateway();
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
  });

  // Wrong method -> 405
  {
    const h = new HubChatTurn({ enabled: true, slug: 'hub', rpc });
    const res = makeRes();
    await h.handle(makeReq({ method: 'GET' }), res);
    assert.equal(res.statusCode, 405);
  }
  // Loopback caller -> 403
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const h = new HubChatTurn({ enabled: true, slug: 'hub', rpc });
    const res = makeRes();
    await h.handle(makeReq({ remoteAddress: addr }), res);
    assert.equal(res.statusCode, 403);
  }
  // Flag off -> 404
  {
    const h = new HubChatTurn({ enabled: false, slug: 'hub', rpc });
    const res = makeRes();
    await h.handle(makeReq(), res);
    assert.equal(res.statusCode, 404);
  }
  // Non-hub spoke slug -> 404 even if flag is true
  {
    const h = new HubChatTurn({ enabled: true, slug: 'example', rpc });
    assert.equal(h.active, false);
    const res = makeRes();
    await h.handle(makeReq(), res);
    assert.equal(res.statusCode, 404);
  }
});

test('validates body fields, persona/sessionKey match, and timeout bounds', () => {
  assert.equal(validateHubChatTurnBody(VALID_BODY).persona, 'main');
  assert.match(validateHubChatTurnBody({ ...VALID_BODY, extra: 1 }).error, /unexpected field/);
  assert.match(
    validateHubChatTurnBody({
      ...VALID_BODY,
      sessionKey: 'agent:other:hubchat:0123456789abcdef:fedcba9876543210',
    }).error,
    /belongs to persona other/,
  );
  assert.match(
    validateHubChatTurnBody({ ...VALID_BODY, sessionKey: 'agent:main:card:123' }).error,
    /invalid hubchat sessionKey/,
  );
  assert.match(
    validateHubChatTurnBody({ ...VALID_BODY, message: '   ' }).error,
    /message is required/,
  );
  assert.match(
    validateHubChatTurnBody({ ...VALID_BODY, timeoutSeconds: 901 }, 600).error,
    /timeoutSeconds/,
  );
});

test('returns 409 session_busy when a turn is already active on the session', async () => {
  const gw = new FakeGateway({
    sessions: [{ key: VALID_SESSION, hasActiveRun: true }],
  });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
  });
  const h = new HubChatTurn({ enabled: true, slug: 'hub', rpc });
  const res = makeRes();
  await h.handle(makeReq(), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().reason, 'session_busy');
});

test('streams status, tool events, assistant deltas, and done with deliver:false, disableMessageTool:true, and operator.write only', async () => {
  const gw = new FakeGateway({
    token: 'gw-secret-token',
    toolEvents: [
      { name: 'fleet_status', phase: 'start' },
      { name: 'fleet_status', phase: 'end' },
    ],
    onAgent: (params, run) => {
      // Emit assistant streaming delta frames before final payload.
      gw.lastSocket.emit({
        type: 'event',
        event: 'agent',
        payload: {
          stream: 'assistant',
          sessionKey: params.sessionKey,
          runId: run.runId,
          data: { delta: 'All hubs ' },
        },
      });
      gw.lastSocket.emit({
        type: 'event',
        event: 'agent',
        payload: {
          stream: 'assistant',
          sessionKey: params.sessionKey,
          runId: run.runId,
          data: { delta: 'healthy (token gw-secret-token).' },
        },
      });
    },
    final: () => ({
      status: 'ok',
      summary: 'completed',
      result: {
        payloads: [{ text: 'All hubs healthy (token gw-secret-token).', mediaUrl: null }],
        meta: { durationMs: 42, agentMeta: { usage: { input: 12, output: 8 } } },
      },
    }),
  });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-secret-token',
    WebSocketImpl: gw.socketClass(),
  });
  const h = new HubChatTurn({ enabled: true, slug: 'hub', rpc, keepaliveMs: 5000 });
  const res = makeRes();
  await h.handle(makeReq(), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(res.text().includes('gw-secret-token'), false, 'gateway token must be scrubbed');

  // Verify RPC connect scopes and agent params.
  const agentConnect = gw.connects.at(-1);
  assert.deepEqual(agentConnect.scopes, ['operator.write']);
  assert.deepEqual(agentConnect.caps, ['tool-events']);
  const agentReq = gw.requests.find((r) => r.method === 'agent');
  assert.equal(agentReq.params.deliver, false);
  assert.equal(agentReq.params.disableMessageTool, true);
  assert.equal(agentReq.params.sessionKey, VALID_SESSION);
  assert.equal(agentReq.params.agentId, 'main');
  assert.equal('model' in agentReq.params, false);

  const events = parseSse(res.text());
  assert.equal(events[0].event, 'status');
  assert.equal(events[0].data.phase, 'accepted');
  assert.ok(
    events.some(
      (e) =>
        e.event === 'status' && e.data.phase === 'tool_start' && e.data.tool === 'fleet_status',
    ),
  );
  assert.ok(
    events.some(
      (e) => e.event === 'status' && e.data.phase === 'tool_end' && e.data.tool === 'fleet_status',
    ),
  );
  const deltas = events
    .filter((e) => e.event === 'delta')
    .map((e) => e.data.text)
    .join('');
  assert.equal(deltas, 'All hubs healthy (token [redacted]).');
  const done = events.at(-1);
  assert.equal(done.event, 'done');
  assert.equal(done.data.text, 'All hubs healthy (token [redacted]).');
  assert.equal(done.data.aborted, false);
  assert.deepEqual(done.data.usage, { input: 12, output: 8 });
});

test('aborts in-flight gateway turn via chat.abort when HTTP client disconnects', async () => {
  let acceptedResolve;
  const acceptedReady = new Promise((r) => {
    acceptedResolve = r;
  });
  const gw = new FakeGateway({
    final: () => null, // stays open until chat.abort
    onAgent: () => acceptedResolve(),
  });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
  });
  const h = new HubChatTurn({ enabled: true, slug: 'hub', rpc, keepaliveMs: 5000 });
  const req = makeReq();
  const res = makeRes();

  const handlePromise = h.handle(req, res);
  await acceptedReady;
  // Simulate client closing the connection mid-stream.
  res.emit('close');
  await handlePromise;

  assert.equal(gw.aborted.length, 1);
  assert.equal(gw.aborted[0].sessionKey, VALID_SESSION);
  assert.equal(h.stats.aborted, 1);
});

test('translateGatewayEvent handles cumulative text snapshots without duplicating emitted prefix', () => {
  const first = translateGatewayEvent(
    {
      type: 'event',
      event: 'agent',
      payload: { stream: 'assistant', sessionKey: VALID_SESSION, data: { text: 'Hello' } },
    },
    { sessionKey: VALID_SESSION, emittedText: '' },
  );
  assert.deepEqual(first, { event: 'delta', data: { text: 'Hello' } });
  const second = translateGatewayEvent(
    {
      type: 'event',
      event: 'agent',
      payload: { stream: 'assistant', sessionKey: VALID_SESSION, data: { text: 'Hello world' } },
    },
    { sessionKey: VALID_SESSION, emittedText: 'Hello' },
  );
  assert.deepEqual(second, { event: 'delta', data: { text: ' world' } });
  const unrelated = translateGatewayEvent(
    {
      type: 'event',
      event: 'agent',
      payload: {
        stream: 'assistant',
        sessionKey: 'agent:main:hubchat:aaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbb',
        data: { delta: 'leak' },
      },
    },
    { sessionKey: VALID_SESSION, emittedText: '' },
  );
  assert.equal(unrelated, null);
});

test('concurrent turns on the same sessionKey return 409 session_busy and release slot on completion', async () => {
  let releaseFirst;
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });
  let firstStartedResolve;
  const firstStarted = new Promise((r) => {
    firstStartedResolve = r;
  });
  let runCalls = 0;
  const rpc = {
    enabled: true,
    token: 'tok',
    sessionActivity: async () => 'idle',
    runTurn: async () => {
      runCalls += 1;
      firstStartedResolve();
      await firstGate;
      return { payload: { status: 'ok', result: { payloads: [{ text: 'done' }] } } };
    },
  };
  const h = new HubChatTurn({ enabled: true, slug: 'hub', rpc, keepaliveMs: 5000 });
  const res1 = makeRes();
  const res2 = makeRes();

  const p1 = h.handle(makeReq(), res1);
  await firstStarted;
  await h.handle(makeReq({ body: { ...VALID_BODY, idempotencyKey: 'hubchat:turn-2' } }), res2);

  assert.equal(res2.statusCode, 409);
  assert.equal(JSON.parse(res2.text()).reason, 'session_busy');
  assert.equal(runCalls, 1);

  releaseFirst();
  await p1;
  assert.equal(res1.statusCode, 200);
  assert.equal(h.inFlightSessions.size, 0);
});
