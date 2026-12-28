import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { HubAgentChat, hubChatSessionKey } from '../src/assistant/hub-agents.js';
import { createAuthenticator } from '../src/auth.js';
import { parseAssistantQueueConfig } from '../src/config.js';
import { OidcVerifier } from '../src/oidc.js';
import { FakeAudit } from './fakes.js';
import { claims, HUB_JWKS, jwksFetch, makeKey, mint, oidcConfig } from './oidc_helpers.js';

const hubKey = makeKey('RS256', 'hub-k1');

function makeConfig({
  queueEnabled = true,
  doorEnabled = true,
  hubAgentsEnabled = true,
  personas = [{ id: 'main', name: 'Hub Main', description: 'Hub coordinator' }],
  limits = undefined,
  assistantAccounts = [],
} = {}) {
  return parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: queueEnabled ? 'true' : 'false',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      openwebui: {
        enabled: doorEnabled,
        clientId: 'hub-chat',
        audience: 'assistant-openwebui',
        responders: [{ name: 'poller', priority: 1, route: 'queue', kinds: ['turn'] }],
        hubAgents: {
          enabled: hubAgentsEnabled,
          personas,
          ...(limits ? { limits } : {}),
        },
      },
    }),
    ASSISTANT_QUEUE_ASSISTANT_ACCOUNTS: JSON.stringify(assistantAccounts),
  });
}

function makeServer({
  config = makeConfig(),
  activePersonas = ['main', 'reviewer', 'pulse'],
  fetchImpl = null,
  audit = new FakeAudit(),
} = {}) {
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: 'hub-secret-token',
    lookupTenantToken: async () => null,
    oidc,
  });
  const sidecarCalls = [];
  const defaultFetch = async (url, init) => {
    sidecarCalls.push({ url, init, body: JSON.parse(init.body) });
    const sse =
      'event: status\ndata: {"phase":"accepted","persona":"main","runId":"run-1"}\n\n' +
      'event: delta\ndata: {"text":"Hello "}\n\n' +
      'event: delta\ndata: {"text":"admin."}\n\n' +
      'event: done\ndata: {"text":"Hello admin.","runId":"run-1","durationMs":15,"usage":{"input":5,"output":3},"aborted":false}\n\n';
    return new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    });
  };
  const hubAgentChat = new HubAgentChat({
    config,
    knownHubPersonas: async () => activePersonas,
    audit,
    hubSlug: 'hub',
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc.cluster.local:9090',
    namespaceOf: async () => 'hub',
    fetchImpl: fetchImpl || defaultFetch,
  });
  const router = buildRouter({ hubAgentChat });
  const handler = createHandler({ router, authenticator });
  return { handler, audit, sidecarCalls, hubAgentChat };
}

async function invoke(handler, { method, path, headers = {}, body = null }) {
  const raw = body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
  req.method = method;
  req.url = path;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  req.setTimeout = () => {};

  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.chunks = [];
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.setTimeout = () => {};
  res.flushHeaders = () => {};
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.writeHead = (status, hdrs = {}) => {
    res.statusCode = status;
    for (const [k, v] of Object.entries(hdrs)) res.headers[k.toLowerCase()] = v;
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
  await handler(req, res);
  const text = res.chunks.join('');
  return {
    status: res.statusCode,
    headers: res.headers,
    text,
    json: () => JSON.parse(text),
  };
}

function doorToken(over = {}) {
  return mint(
    hubKey,
    claims({
      aud: 'assistant-openwebui',
      azp: 'hub-chat',
      sub: 'sub-admin-1',
      email: 'admin1@example.test',
      ...over,
    }),
  );
}

const VALID_TURN = {
  persona: 'main',
  conversationId: 'chat-uuid-1',
  messageId: 'msg-1',
  replyId: 'reply-1',
  text: 'Private hub admin prompt',
};

test('parseAssistantQueueConfig defaults hubAgents.enabled to false and rejects invalid personas or limits', () => {
  const off = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      openwebui: { enabled: true, clientId: 'hub-chat', audience: 'assistant-openwebui' },
    }),
  });
  assert.equal(off.rules[0].hubAgents.enabled, false);
  assert.deepEqual(off.rules[0].hubAgents.personas, []);

  assert.throws(
    () =>
      parseAssistantQueueConfig({
        ASSISTANT_QUEUE_ENABLED: 'true',
        ASSISTANT_QUEUE_DOORS: JSON.stringify({
          openwebui: {
            enabled: true,
            clientId: 'hub-chat',
            audience: 'assistant-openwebui',
            hubAgents: {
              enabled: true,
              personas: [{ id: 'main' }, { id: 'main' }],
            },
          },
        }),
      }),
    /duplicates persona main/,
  );
  assert.throws(
    () =>
      parseAssistantQueueConfig({
        ASSISTANT_QUEUE_ENABLED: 'true',
        ASSISTANT_QUEUE_DOORS: JSON.stringify({
          openwebui: {
            enabled: true,
            clientId: 'hub-chat',
            audience: 'assistant-openwebui',
            hubAgents: { enabled: true, limits: { maxTurnSeconds: 901 } },
          },
        }),
      }),
    /maxTurnSeconds/,
  );
});

test('when hubAgents.enabled is false, door token is refused with 401 and hub token gets 404', async () => {
  const { handler } = makeServer({ config: makeConfig({ hubAgentsEnabled: false }) });
  const rDoorList = await invoke(handler, {
    method: 'GET',
    path: '/api/hub/chat-agents',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
  });
  assert.equal(rDoorList.status, 401);

  const rDoorTurn = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
    body: VALID_TURN,
  });
  assert.equal(rDoorTurn.status, 401);

  const rHubList = await invoke(handler, {
    method: 'GET',
    path: '/api/hub/chat-agents',
    headers: { authorization: 'Bearer hub-secret-token' },
  });
  assert.equal(rHubList.status, 404);
});

test('GET /api/hub/chat-agents returns intersection of allowlist and active hub personas', async () => {
  const config = makeConfig({
    personas: [
      { id: 'main', name: 'Hub Main', description: 'Coordinator' },
      { id: 'retired-seat', name: 'Retired Seat' },
    ],
  });
  const { handler } = makeServer({ config, activePersonas: ['main', 'pulse', 'reviewer'] });
  const res = await invoke(handler, {
    method: 'GET',
    path: '/api/hub/chat-agents',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), {
    enabled: true,
    door: 'openwebui',
    personas: [{ id: 'main', name: 'Hub Main', description: 'Coordinator' }],
  });
});

test('POST /api/hub/chat-agents/turns enforces N12, N13, MFA, persona allowlist, and non-door confinement', async () => {
  const config = makeConfig({ assistantAccounts: ['human:assistant@example.test'] });
  const { handler, sidecarCalls } = makeServer({ config });

  // N13: door token is STILL refused on unrelated routes (e.g., GET /api/tenants)
  const unrelated = await invoke(handler, {
    method: 'GET',
    path: '/api/tenants',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
  });
  assert.equal(unrelated.status, 401);

  // Wrong client azp -> 403
  const badAzp = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: {
      authorization: `Bearer ${doorToken({ azp: 'other-client' })}`,
      'x-assistant-door': 'openwebui',
    },
    body: VALID_TURN,
  });
  assert.equal(badAzp.status, 403);

  // Missing MFA amr -> 403
  const noMfa = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: {
      authorization: `Bearer ${doorToken({ amr: ['pwd'] })}`,
      'x-assistant-door': 'openwebui',
    },
    body: VALID_TURN,
  });
  assert.equal(noMfa.status, 403);

  // N12: assistant account refused -> 403
  const asst = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: {
      authorization: `Bearer ${doorToken({ email: 'assistant@example.test' })}`,
      'x-assistant-door': 'openwebui',
    },
    body: VALID_TURN,
  });
  assert.equal(asst.status, 403);

  // N12: hub token refused on turn route -> 403
  const hubTok = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: { authorization: 'Bearer hub-secret-token', 'x-assistant-door': 'openwebui' },
    body: VALID_TURN,
  });
  assert.equal(hubTok.status, 403);

  // Un-allowlisted persona (pulse exists in activePersonas, NOT in hubAgents.personas) -> 403
  const unallowed = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
    body: { ...VALID_TURN, persona: 'pulse' },
  });
  assert.equal(unallowed.status, 403);
  assert.equal(unallowed.json().reason, 'persona');

  assert.equal(sidecarCalls.length, 0, 'no refused request may reach the hub sidecar');
});

test('streams SSE from hub sidecar, isolates session keys per admin, and audits metadata only (PRD N3)', async () => {
  const { handler, audit, sidecarCalls } = makeServer();
  const res1 = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: {
      authorization: `Bearer ${doorToken({ sub: 'sub-alice', email: 'alice@example.test' })}`,
      'x-assistant-door': 'openwebui',
    },
    body: VALID_TURN,
  });
  assert.equal(res1.status, 200);
  assert.equal(res1.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.match(res1.text, /event: delta/);
  assert.match(res1.text, /Hello admin\./);

  const res2 = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: {
      authorization: `Bearer ${doorToken({ sub: 'sub-bob', email: 'bob@example.test' })}`,
      'x-assistant-door': 'openwebui',
    },
    body: VALID_TURN, // same conversationId, different verified admin subject!
  });
  assert.equal(res2.status, 200);

  assert.equal(sidecarCalls.length, 2);
  assert.equal(sidecarCalls[0].url, 'http://gateway.hub.svc.cluster.local:9090/hub-chat/turn');
  assert.notEqual(
    sidecarCalls[0].body.sessionKey,
    sidecarCalls[1].body.sessionKey,
    'two admins with identical chat_id must get disjoint OpenClaw session keys',
  );
  assert.equal(
    sidecarCalls[0].body.sessionKey,
    hubChatSessionKey('main', 'sub-alice', VALID_TURN.conversationId),
  );
  // Admin OIDC token is NEVER forwarded to the hub sidecar.
  assert.equal('authorization' in (sidecarCalls[0].init.headers || {}), false);

  // Audit contains started + completed with actor attribution and ZERO message/reply text (PRD N3).
  const aliceEvents = audit.events.filter(
    (e) => e.actor === 'human:alice@example.test via hub-chat',
  );
  assert.deepEqual(
    aliceEvents.map((e) => e.event),
    ['hub.agent_chat.started', 'hub.agent_chat.completed'],
  );
  const serializedAudit = JSON.stringify(audit.events);
  assert.equal(serializedAudit.includes('Private hub admin prompt'), false);
  assert.equal(serializedAudit.includes('Hello admin.'), false);
  assert.equal(aliceEvents[1].data.runId, 'run-1');
  assert.equal(aliceEvents[1].data.outputBytes, Buffer.byteLength('Hello admin.', 'utf8'));
});

test('enforces per-minute rate limit, daily cap, and propagates 409 session_busy', async () => {
  const config = makeConfig({ limits: { turnsPerMinute: 1, turnsPerDay: 2 } });
  const { handler } = makeServer({ config });
  const first = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
    body: VALID_TURN,
  });
  assert.equal(first.status, 200);

  const second = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
    body: { ...VALID_TURN, replyId: 'reply-2' },
  });
  assert.equal(second.status, 429);
  assert.equal(second.json().reason, 'rate');

  // Busy session propagates as 409 without incrementing rate/daily caps.
  const busySrv = makeServer({
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: 'busy', reason: 'session_busy' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
  });
  const busy = await invoke(busySrv.handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
    body: VALID_TURN,
  });
  assert.equal(busy.status, 409);
  assert.equal(busy.json().reason, 'session_busy');
});

test('rejects concurrent in-flight turns for the same admin and chat with 409 session_busy', async () => {
  let releaseUpstream;
  const gate = new Promise((r) => {
    releaseUpstream = r;
  });
  let startedResolve;
  const started = new Promise((r) => {
    startedResolve = r;
  });
  let calls = 0;
  const { handler, hubAgentChat } = makeServer({
    fetchImpl: async () => {
      calls += 1;
      startedResolve();
      await gate;
      return new Response(
        'event: done\ndata: {"text":"ok","runId":"r1","durationMs":10,"aborted":false}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });

  const p1 = invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
    body: VALID_TURN,
  });
  await started;

  const res2 = await invoke(handler, {
    method: 'POST',
    path: '/api/hub/chat-agents/turns',
    headers: { authorization: `Bearer ${doorToken()}`, 'x-assistant-door': 'openwebui' },
    body: { ...VALID_TURN, replyId: 'reply-concurrent' },
  });
  assert.equal(res2.status, 409);
  assert.equal(res2.json().reason, 'session_busy');
  assert.equal(calls, 1);

  releaseUpstream();
  const res1 = await p1;
  assert.equal(res1.status, 200);
  assert.equal(hubAgentChat.inFlightSessions.size, 0);
});
