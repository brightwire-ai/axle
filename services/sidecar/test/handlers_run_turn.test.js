// Bounded agent turn (plan C21): the `run-turn` handler runs exactly one turn through the gateway's
// own `agent` RPC on loopback (the endpoint `openclaw agent` calls), against an in-process double of
// the gateway WebSocket protocol (test/fake_gateway.js). The turn is bounded (run timeout, sidecar
// deadline + chat.abort), never delivers to a chat channel (deliver false, message tool disabled),
// re-attaches instead of starting twice on a re-dispatch, is audited, and returns no prompt text.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MANIFEST } from '../src/directives.js';
import { GatewayRpc, gatewayPerTurnToolAllowlistCapability, TURN_SCOPES } from '../src/gateway.js';
import { createHandlers, personaPackTools } from '../src/handlers.js';
import { FakeGateway } from './fake_gateway.js';

async function setup({
  runTurn = {},
  gw = new FakeGateway(),
  token = 'gw-token',
  rpcEnabled = true,
  pack = null,
  hubAgent = {},
  fetchImpl = fetch,
} = {}) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'run-turn-'));
  if (pack) {
    await fs.mkdir(join(dir, 'overlay'), { recursive: true });
    await fs.writeFile(
      join(dir, 'overlay', 'agents.local.json5'),
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      JSON.stringify(pack, null, 2) + '\n',
    );
  }
  const config = {
    stateDir: dir,
    overlayDir: join(dir, 'overlay'),
    tenantMetaPath: join(dir, 'none.json'),
    layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
    pod: { name: 'gw-1' },
    restart: { mode: 'signal', idleWaitSeconds: 1, gracePeriodSeconds: 1 },
    hubAgent,
    runTurn: { maxTimeoutSeconds: 600, graceSeconds: 0, ...runTurn },
  };
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: rpcEnabled ? token : '',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const audits = [];
  const controlApi = {
    enabled: true,
    postAudit: async (event, data, subject) => audits.push({ event, data, subject }),
  };
  const state = { paused: false };
  const handlers = createHandlers({
    config,
    gateway: { rpc: rpc.enabled ? rpc : null },
    kube: {},
    state,
    backup: null,
    controlApi,
    fetchImpl,
  });
  return { gw, handlers, state, audits };
}
const directive = (params = {}, id = 'd-run-turn-0001') => ({
  id,
  type: 'run-turn',
  reason: 'sweep NO_REPORT on C01',
  ticket: 'C01',
  requester: 'control-api',
  params: {
    agent: 'owner-persona',
    cardId: 'C01',
    boardId: 'b1',
    rule: 'NO_REPORT',
    message: 'Recover card C01.\nbw_correlation_id: sweep:canary:C01:1700000000000',
    timeoutSeconds: 120,
    model: 'litellm/default',
    tools: ['planka_get_card', 'planka_create_comment'],
    correlationId: 'sweep:canary:C01:1700000000000',
    ...params,
  },
});

test('run-turn is in the sidecar manifest', () => {
  assert.ok(MANIFEST.includes('run-turn'));
});

test('one turn over the gateway agent RPC: loopback backend identity with write+admin scopes, per-card session, run timeout, budget model, no delivery, message tool off, directive-scoped idempotency key', async () => {
  const { gw, handlers, audits } = await setup();
  const r = await handlers['run-turn'](directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));

  assert.equal(gw.connects.length, 1);
  const c = gw.connects[0];
  assert.deepEqual(
    { id: c.client.id, mode: c.client.mode, role: c.role, token: c.auth.token },
    { id: 'gateway-client', mode: 'backend', role: 'operator', token: 'gw-token' },
  );
  assert.deepEqual(c.scopes, [...TURN_SCOPES]);

  const agentReqs = gw.requests.filter((f) => f.method === 'agent');
  assert.equal(agentReqs.length, 1, 'exactly one turn');
  const p = agentReqs[0].params;
  assert.equal(p.agentId, 'owner-persona');
  assert.equal(p.sessionKey, 'agent:owner-persona:card:C01');
  assert.equal(p.timeout, 120);
  assert.equal(p.model, 'litellm/default');
  assert.equal(p.deliver, false, 'a board turn never delivers to a chat channel');
  assert.equal(p.disableMessageTool, true, 'and cannot post through the message tool');
  assert.ok(!('channel' in p) && !('to' in p) && !('replyChannel' in p) && !('replyTo' in p));
  assert.equal(p.idempotencyKey, 'run-turn-d-run-turn-0001');
  assert.match(p.message, /bw_correlation_id: sweep:canary:C01:1700000000000/);

  assert.equal(r.transport, 'gateway-rpc');
  assert.equal(r.runId, 'run-1');
  assert.equal(r.status, 'ok');
  assert.equal(r.killed, false);
  assert.equal(r.deliver, false);
  assert.equal(r.correlationId, 'sweep:canary:C01:1700000000000');
  assert.equal(r.sessionKey, 'agent:owner-persona:card:C01');
  assert.match(r.reply, /REPORT progress/);
  assert.deepEqual(r.usage, { input: 10, output: 5 });
  assert.deepEqual(r.tools, ['planka_get_card', 'planka_create_comment']);
  assert.ok(
    !('message' in r) && !JSON.stringify(r).includes('Recover card'),
    'the result carries no prompt text',
  );

  const acc = audits.find((a) => a.event === 'sidecar.run-turn.accepted');
  assert.ok(acc, 'acceptance is audited while the turn runs');
  assert.equal(acc.subject, 'd-run-turn-0001');
  assert.deepEqual(
    {
      runId: acc.data.runId,
      agent: acc.data.agent,
      cardId: acc.data.cardId,
      correlationId: acc.data.correlationId,
    },
    {
      runId: 'run-1',
      agent: 'owner-persona',
      cardId: 'C01',
      correlationId: 'sweep:canary:C01:1700000000000',
    },
  );
  assert.ok(!JSON.stringify(audits).includes('Recover card'));
});

test('model agent omits the gateway override so the persona chain runs', async () => {
  const { gw, handlers } = await setup();
  const r = await handlers['run-turn'](directive({ model: 'agent' }));
  assert.equal(r.__status, undefined, JSON.stringify(r));
  const p = gw.requests.find((f) => f.method === 'agent').params;
  assert.equal('model' in p, false, 'no model override: the gateway uses the persona chain');
  assert.equal(r.model, 'agent');
  assert.equal(r.modelOverride, false);
  const pinned = await handlers['run-turn'](
    directive({ model: 'litellm/default' }, 'd-run-turn-0002'),
  );
  assert.equal(pinned.__status, undefined, JSON.stringify(pinned));
  const pin = gw.requests.filter((f) => f.method === 'agent').at(-1).params;
  assert.equal(pin.model, 'litellm/default');
  assert.equal(pinned.modelOverride, true);
});

test('hub personas: the same path wakes main (Carlos) or reviewer (Gabriela) on the hub gateway', async () => {
  const { gw, handlers } = await setup();
  for (const agent of ['main', 'reviewer']) {
    const r = await handlers['run-turn'](
      directive({ agent, cardId: 'H42' }, `d-hub-${agent}-0001`),
    );
    assert.equal(r.__status, undefined, JSON.stringify(r));
    assert.equal(r.sessionKey, `agent:${agent}:card:H42`);
  }
  assert.deepEqual(
    gw.requests.filter((f) => f.method === 'agent').map((f) => f.params.agentId),
    ['main', 'reviewer'],
  );
});

test('the sidecar deadline aborts a run that does not finish (chat.abort on the accepted run) and fails the directive', async () => {
  const gw = new FakeGateway({ final: () => null });
  const { handlers } = await setup({ gw, runTurn: { graceSeconds: 0 } });
  const t0 = Date.now();
  const r = await handlers['run-turn'](directive({ timeoutSeconds: 1 }));
  const took = Date.now() - t0;
  assert.equal(r.__status, 'failed');
  assert.equal(r.killed, true);
  assert.match(r.error, /deadline/);
  assert.ok(took < 5000, `bounded by timeout + grace, took ${took}ms`);
  assert.deepEqual(gw.aborted, [
    { sessionKey: 'agent:owner-persona:card:C01', runId: 'run-1', agentId: 'owner-persona' },
  ]);
  assert.equal(r.abort.ok, true);
  assert.equal(r.runId, 'run-1');
});

test('gateway outcomes: timeout and error finals fail the directive; an unknown persona or a bad token fails with the gateway error; nothing is retried', async () => {
  const timeoutGw = new FakeGateway({
    final: () => ({
      status: 'timeout',
      summary: 'aborted',
      timeoutPhase: 'provider',
      result: { payloads: [], meta: {} },
    }),
  });
  const t = await (await setup({ gw: timeoutGw })).handlers['run-turn'](directive());
  assert.equal(t.__status, 'failed');
  assert.match(t.error, /timed out in the gateway \(provider\)/);

  const errGw = new FakeGateway({
    final: () => ({ status: 'error', summary: 'failed', result: { payloads: [], meta: {} } }),
  });
  const e = await (await setup({ gw: errGw })).handlers['run-turn'](directive());
  assert.equal(e.__status, 'failed');
  assert.match(e.error, /turn ended error: failed/);

  const unknown = await setup();
  const u = await unknown.handlers['run-turn'](directive({ agent: 'not-on-this-gateway' }));
  assert.equal(u.__status, 'failed');
  assert.match(u.error, /INVALID_REQUEST: invalid agent params: unknown agent id/);
  assert.equal(u.accepted, false);

  const badToken = await setup({ token: 'wrong' });
  const b = await badToken.handlers['run-turn'](directive());
  assert.equal(b.__status, 'failed');
  assert.match(b.error, /unauthorized/);
  assert.equal(badToken.gw.requests.filter((f) => f.method === 'agent').length, 0);
});

test('a re-dispatched directive (sidecar restarted mid-turn) re-attaches with agent.wait instead of starting a second turn', async () => {
  const gw = new FakeGateway();
  gw.seedInFlight('run-turn-d-run-turn-0001', { finishInMs: 20 });
  const { handlers } = await setup({ gw });
  const r = await handlers['run-turn'](directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.waited, true);
  assert.equal(r.runId, 'run-seeded');
  assert.equal(gw.requests.filter((f) => f.method === 'agent.wait').length, 1);
  assert.equal(gw.runs.size, 1, 'no second run was started');
});

// Tickets plan TK02 / PRD 3.2 step 3: params.sessionKey names a parked session; the turn runs in it
// when the gateway still has it (resumed: existing), else in the card session (resumed: fresh).
const PARKED = 'agent:owner-persona:mattermost:channel:abc123def';
const ticketTurn = (params = {}, id = 'd-tk02-resume-0001') =>
  directive(
    {
      rule: 'TICKET_RESOLVED',
      correlationId: 'ticket:t_8f3a:resume:ev-0001',
      message: '## TICKET t_8f3a resolved\nbw_correlation_id: ticket:t_8f3a:resume:ev-0001',
      ...params,
    },
    id,
  );

test('TK02 default: no override (or the card key the Control API always sends) runs in the card session, resumed fresh, no session lookup', async () => {
  for (const params of [{}, { sessionKey: 'agent:owner-persona:card:C01' }, { sessionKey: '' }]) {
    const { gw, handlers } = await setup();
    const r = await handlers['run-turn'](directive(params));
    assert.equal(r.__status, undefined, JSON.stringify(r));
    assert.equal(r.sessionKey, 'agent:owner-persona:card:C01');
    assert.equal(r.resumed, 'fresh');
    assert.equal(r.requestedSessionKey, null);
    assert.equal(r.sessionLookup, null);
    assert.equal(
      gw.requests.filter((f) => f.method === 'sessions.list').length,
      0,
      JSON.stringify(params),
    );
    assert.equal(gw.connects.length, 1, 'one gateway connection for a default turn');
  }
});

test('TK02 override, session exists: the turn is injected into the parked session and reports resumed existing', async () => {
  const gw = new FakeGateway({ sessions: [PARKED, 'agent:owner-persona:card:C01'] });
  const { handlers, audits } = await setup({ gw });
  const r = await handlers['run-turn'](ticketTurn({ sessionKey: PARKED }));
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.sessionKey, PARKED);
  assert.equal(r.requestedSessionKey, PARKED);
  assert.equal(r.resumed, 'existing');
  assert.equal(r.sessionLookup, 'found');
  assert.equal(r.rule, 'TICKET_RESOLVED');
  assert.equal(r.correlationId, 'ticket:t_8f3a:resume:ev-0001');
  const lookup = gw.requests.find((f) => f.method === 'sessions.list');
  assert.deepEqual(lookup.params, { agentId: 'owner-persona', search: PARKED, limit: 50 });
  const agentReqs = gw.requests.filter((f) => f.method === 'agent');
  assert.equal(agentReqs.length, 1, 'exactly one turn');
  assert.equal(agentReqs[0].params.sessionKey, PARKED);
  assert.equal(agentReqs[0].params.agentId, 'owner-persona');
  assert.equal(agentReqs[0].params.deliver, false, 'a resumed chat session still never delivers');
  assert.equal(agentReqs[0].params.disableMessageTool, true);
  assert.equal(agentReqs[0].params.idempotencyKey, 'run-turn-d-tk02-resume-0001');
  const acc = audits.find((a) => a.event === 'sidecar.run-turn.accepted');
  assert.equal(acc.data.sessionKey, PARKED);
  assert.equal(acc.data.resumed, 'existing');
});

test('TK02 override, session gone: falls back to the card session and reports resumed fresh', async () => {
  // Stored keys that only look like the parked one: another persona with the same tail, and a longer
  // key the substring search also returns. Neither is an exact match for this persona.
  const gw = new FakeGateway({
    sessions: ['agent:reviewer:mattermost:channel:abc123def', `${PARKED}:thread:t1`],
  });
  const { handlers } = await setup({ gw });
  const r = await handlers['run-turn'](ticketTurn({ sessionKey: PARKED }));
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.sessionKey, 'agent:owner-persona:card:C01');
  assert.equal(r.requestedSessionKey, PARKED);
  assert.equal(r.resumed, 'fresh');
  assert.equal(r.sessionLookup, 'missing');
  assert.equal(
    gw.requests.find((f) => f.method === 'agent').params.sessionKey,
    'agent:owner-persona:card:C01',
  );
});

test('TK02 override, lookup fails: falls back to the card session and records the lookup error', async () => {
  const gw = new FakeGateway({
    sessions: [PARKED],
    sessionsListError: 'session store unavailable',
  });
  const { handlers } = await setup({ gw });
  const r = await handlers['run-turn'](ticketTurn({ sessionKey: PARKED }));
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.sessionKey, 'agent:owner-persona:card:C01');
  assert.equal(r.resumed, 'fresh');
  assert.match(r.sessionLookup, /^error: session store unavailable/);
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 1);
});

test('TK02 override: the deadline aborts the run in the resumed session', async () => {
  const gw = new FakeGateway({ sessions: [PARKED], final: () => null });
  const { handlers } = await setup({ gw, runTurn: { graceSeconds: 0 } });
  const r = await handlers['run-turn'](ticketTurn({ sessionKey: PARKED, timeoutSeconds: 1 }));
  assert.equal(r.__status, 'failed');
  assert.equal(r.killed, true);
  assert.equal(r.resumed, 'existing');
  assert.deepEqual(gw.aborted, [{ sessionKey: PARKED, runId: 'run-1', agentId: 'owner-persona' }]);
});

test('TK02 override outside the persona namespace or of the wrong shape is rejected before anything reaches the gateway', async () => {
  const gw = new FakeGateway({ sessions: ['agent:reviewer:main', 'agent:main:main'] });
  const { handlers } = await setup({ gw });
  const cases = [
    ['agent:reviewer:main', /belongs to persona reviewer, not params.agent owner-persona/],
    ['agent:main:main', /belongs to persona main/],
    ['agent:owner-persona-x:main', /belongs to persona owner-persona-x/],
    ['agent:owner-persona', /sessionKey must look like/],
    ['agent:owner-persona::main', /sessionKey must look like/],
    ['agent:owner-persona:main:', /sessionKey must look like/],
    ['agent:Owner-Persona:main', /sessionKey must look like/],
    ['global', /sessionKey must look like/],
    ['agent:owner-persona:../../x', /sessionKey must look like/],
    ['agent:owner-persona:main\nagent:reviewer:main', /sessionKey must look like/],
    [`agent:owner-persona:${'a'.repeat(100)}:${'b'.repeat(100)}`, /max 200 chars/],
  ];
  for (const [sk, re] of cases) {
    const r = await handlers['run-turn'](ticketTurn({ sessionKey: sk }));
    assert.equal(r.__status, 'rejected', sk);
    assert.match(r.error, re, sk);
  }
  assert.equal(gw.requests.length, 0, 'no lookup and no turn for a rejected key');
});

test('rejected before anything runs: paused tenant, timeout over the cap, bad agent id, missing card, no gateway rpc', async () => {
  const { gw, handlers, state } = await setup();
  state.paused = true;
  const paused = await handlers['run-turn'](directive());
  assert.equal(paused.__status, 'rejected');
  assert.match(paused.error, /paused/);
  state.paused = false;

  const over = await handlers['run-turn'](directive({ timeoutSeconds: 601 }));
  assert.equal(over.__status, 'rejected');
  assert.match(over.error, /timeoutSeconds.*600/);
  const bad = await handlers['run-turn'](directive({ agent: 'not an id' }));
  assert.equal(bad.__status, 'rejected');
  assert.match(bad.error, /agent/);
  const noCard = await handlers['run-turn'](directive({ cardId: '' }));
  assert.equal(noCard.__status, 'rejected');
  assert.equal(gw.requests.length, 0, 'nothing reached the gateway for a rejected turn');

  const noRpc = await setup({ rpcEnabled: false });
  const n = await noRpc.handlers['run-turn'](directive());
  assert.equal(n.__status, 'rejected');
  assert.match(n.error, /AXLE_GATEWAY_TOKEN/);
});

test('an invalid hub agent stamp refuses the turn before the gateway', async () => {
  const { gw, handlers } = await setup();
  const bad = await handlers['run-turn'](
    directive({ hubAgent: { actor: 'hub-agent', audit: 'not an audit line' } }),
  );
  assert.equal(bad.__status, 'rejected');
  assert.match(bad.error, /hub agent stamp/);
  assert.equal(gw.requests.length, 0);
});

// Hub-started conversation turns (rule CONVERSATION, directives.js CONVERSATION_RUN_TURN_RULE): the
// turn's tool allowlist is the persona's pack allowlist as scoped on this spoke (the live overlay
// agents.local.json5 the gateway itself enforces), not the Control API's RUN_TURN_DEFAULTS list.
// Destructive tools, peer sends (tools.agentToAgent) and subagent spawning stay denied.
const PACK = {
  entries: {
    'owner-persona': {
      tools: {
        allow: [
          'planka-owner-persona/*',
          'control_api_request',
          'read',
          'planka_delete_card',
          'sessions_send',
          'sessions_spawn',
        ],
        deny: ['read'],
      },
    },
  },
};
const conversation = (params = {}, id = 'd-conv-0001') =>
  directive(
    {
      rule: 'CONVERSATION',
      message: 'Check the billing export for last week.',
      correlationId: 'conversation:brief-1',
      tools: ['planka_get_card', 'planka_create_comment'],
      ...params,
    },
    id,
  );

test('a hub-started conversation turn uses the persona pack allowlist scoped by the spoke policy, not the directive tools', async () => {
  const { gw, handlers } = await setup({ pack: PACK });
  const r = await handlers['run-turn'](conversation());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.toolsFromPack, true);
  assert.ok(
    r.tools.includes('control_api_request'),
    'a pack tool outside the run-turn defaults is granted',
  );
  assert.ok(r.tools.includes('planka-owner-persona/*'));
  assert.ok(
    !r.tools.includes('planka_delete_card'),
    'a destructive tool the pack lists stays denied',
  );
  assert.ok(
    !r.tools.includes('sessions_send') && !r.tools.includes('sessions_spawn'),
    'peer sends and subagent spawning stay denied',
  );
  assert.ok(!r.tools.includes('read'), 'tools.deny scopes the pack allowlist');
  assert.ok(
    !r.tools.includes('planka_get_card') || r.tools.includes('planka-owner-persona/*'),
    'the Planka-only directive list is not the ceiling',
  );
  const p = gw.requests.find((f) => f.method === 'agent').params;
  assert.match(p.message, /Tools you may use: .*control_api_request/);
  assert.match(p.message, /Do not call anything else\./);
  assert.match(p.message, /plain-text reply/);
  assert.ok(!p.message.includes('planka_delete_card'), 'a denied tool is not named in the message');
  assert.ok(
    !('tools' in p),
    'the gateway bound is the pack policy; the list only travels in the message',
  );
});

test('a conversation turn for a persona with no pack tool policy keeps the directive tools (fail closed, never widened)', async () => {
  for (const pack of [PACK, null]) {
    const gw = new FakeGateway({
      agents: ['main', 'reviewer', 'owner-persona', 'request-made-persona'],
    });
    const { handlers } = await setup({ pack, gw });
    const r = await handlers['run-turn'](
      conversation({ agent: 'request-made-persona' }, 'd-conv-0002'),
    );
    assert.equal(r.__status, undefined, JSON.stringify(r));
    assert.deepEqual(
      r.tools,
      ['planka_get_card', 'planka_create_comment'],
      'no pack allowlist means the directive list stands',
    );
    assert.equal(r.toolsFromPack, false);
    const p = gw.requests.find((f) => f.method === 'agent').params;
    assert.ok(
      !p.message.includes('Tools you may use'),
      'no tool line is invented for a persona without a pack policy',
    );
    assert.match(p.message, /plain-text reply/);
  }
});

test('board turns (sweep, fast path, tickets, kickback) keep the directive tool list and message even when a pack policy exists', async () => {
  const { gw, handlers } = await setup({ pack: PACK });
  const r = await handlers['run-turn'](directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.deepEqual(r.tools, ['planka_get_card', 'planka_create_comment']);
  assert.equal(r.toolsFromPack, false);
  assert.equal('toolCalls' in r, false);
  assert.deepEqual(gw.connects[0].caps ?? [], []);
  assert.ok(
    !gw.requests.find((f) => f.method === 'agent').params.message.includes('Tools you may use'),
  );
  assert.ok(
    !gw.requests.find((f) => f.method === 'agent').params.message.includes('plain-text reply'),
  );
});

test('CONVERSATION run-turn collects scrubbed tool-call evidence and returns empty array when none ran', async () => {
  const gwWithTools = new FakeGateway({
    toolEvents: [
      { name: 'delegate_to_specialist', phase: 'start' },
      {
        name: 'delegate_to_specialist',
        phase: 'result',
        result: { content: [{ type: 'text', text: 'delegated ok Bearer sk-secret-123' }] },
      },
      { name: 'outlook_list_messages', phase: 'start' },
      {
        name: 'outlook_list_messages',
        phase: 'result',
        isError: true,
        result: 'upstream 500',
      },
    ],
  });
  const withTools = await setup({ gw: gwWithTools, pack: PACK });
  const r1 = await withTools.handlers['run-turn'](conversation({}, 'd-conv-tools-1'));
  assert.equal(r1.__status, undefined, JSON.stringify(r1));
  assert.deepEqual(gwWithTools.connects[0].caps, ['tool-events']);
  assert.equal(r1.toolCalls.length, 2);
  assert.deepEqual(r1.toolCalls[0], {
    name: 'delegate_to_specialist',
    phases: ['start', 'result'],
    ok: true,
    reply: 'delegated ok Bearer [redacted]',
  });
  assert.deepEqual(r1.toolCalls[1], {
    name: 'outlook_list_messages',
    phases: ['start', 'result'],
    ok: false,
    reply: 'upstream 500',
  });

  // Model prose claiming work with no tool events must report toolCalls: [].
  const gwNoTools = new FakeGateway({
    final: () => ({
      status: 'ok',
      summary: 'completed',
      result: {
        payloads: [{ text: 'I delegated and found 42 messages.' }],
        meta: { durationMs: 5 },
      },
    }),
  });
  const noTools = await setup({ gw: gwNoTools, pack: PACK });
  const r2 = await noTools.handlers['run-turn'](conversation({}, 'd-conv-tools-2'));
  assert.equal(r2.__status, undefined, JSON.stringify(r2));
  assert.deepEqual(r2.toolCalls, []);
});

test('CONVERSATION run-turn ignores tool events from another runId', async () => {
  const gw = new FakeGateway();
  const baseAgent = gw.agent.bind(gw);
  gw.agent = (ws, id, params) => {
    const out = baseAgent(ws, id, params);
    ws.emit({
      type: 'event',
      event: 'agent',
      payload: {
        stream: 'tool',
        runId: 'other-run-999',
        data: { name: 'foreign_tool', phase: 'result', result: 'should be ignored' },
      },
    });
    ws.emit({
      type: 'event',
      event: 'agent',
      payload: {
        stream: 'tool',
        runId: 'run-1',
        data: { name: 'own_tool', phase: 'result', result: 'kept' },
      },
    });
    return out;
  };
  const { handlers } = await setup({ gw, pack: PACK });
  const r = await handlers['run-turn'](conversation({}, 'd-conv-tools-3'));
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.deepEqual(r.toolCalls, [
    { name: 'own_tool', phases: ['result'], ok: true, reply: 'kept' },
  ]);
});

test('CONVERSATION run-turn retains observed toolCalls when the turn hits the deadline', async () => {
  const gw = new FakeGateway({
    final: () => null,
    toolEvents: [{ name: 'delegate_to_specialist', phase: 'start' }],
  });
  const { handlers } = await setup({ gw, pack: PACK, runTurn: { graceSeconds: 0 } });
  const r = await handlers['run-turn'](conversation({ timeoutSeconds: 1 }, 'd-conv-tools-4'));
  assert.equal(r.__status, 'failed');
  assert.equal(r.killed, true);
  assert.deepEqual(r.toolCalls, [{ name: 'delegate_to_specialist', phases: ['start'] }]);
});

test('a conversation turn that ends on tools still relays a reply; a text payload is that reply', async () => {
  const empty = new FakeGateway({
    final: () => ({
      status: 'ok',
      summary: 'completed',
      stopReason: null,
      result: { payloads: [], meta: { agentMeta: { lastAssistantText: '' } } },
    }),
  });
  const silent = await (await setup({ gw: empty, pack: PACK })).handlers['run-turn'](
    conversation(),
  );
  assert.equal(silent.status, 'ok');
  assert.match(silent.reply, /without a text reply/);
  const spoken = new FakeGateway({
    final: () => ({
      status: 'ok',
      summary: 'completed',
      stopReason: 'stop',
      result: { payloads: [{ text: 'Filed card 1893 for a one-line dev edit.' }], meta: {} },
    }),
  });
  const said = await (await setup({ gw: spoken, pack: PACK })).handlers['run-turn'](
    conversation({}, 'd-conv-0003'),
  );
  assert.equal(said.reply, 'Filed card 1893 for a one-line dev edit.');
  const board = new FakeGateway({
    final: () => ({ status: 'ok', summary: 'completed', result: { payloads: [], meta: {} } }),
  });
  const sweep = await (await setup({ gw: board })).handlers['run-turn'](directive());
  assert.equal(sweep.reply, null);
});

test('personaPackTools: no overlay policy reads null; the scoped list is allow minus deny minus destructive and peer tools', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'pack-tools-'));
  try {
    assert.equal(
      await personaPackTools(join(dir, 'overlay'), 'owner-persona'),
      null,
      'no overlay file',
    );
    const overlay = join(dir, 'overlay');
    await fs.mkdir(overlay, { recursive: true });
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    await fs.writeFile(join(overlay, 'agents.local.json5'), JSON.stringify(PACK) + '\n');
    assert.deepEqual(await personaPackTools(overlay, 'owner-persona'), [
      'control_api_request',
      'planka-owner-persona/*',
    ]);
    assert.equal(await personaPackTools(overlay, 'not-a-seat'), null, 'no entry');
    assert.equal(await personaPackTools(overlay, ''), null);
    assert.equal(await personaPackTools('', 'owner-persona'), null);
    await fs.writeFile(join(overlay, 'agents.local.json5'), 'entries: { broken');
    assert.equal(
      await personaPackTools(overlay, 'owner-persona'),
      null,
      'an unparseable policy reads null, never a widened list',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Blocker resume (plan 4.5, unit 3): the fixed status line is posted before the turn.
// The turn stays deliver false with the message tool off. A missing thread does not fail it.
const STATUS_LINE = 'Hub request req-1: grant landed.';
const THREAD = 'mmthread0123456789012345';

function mattermostFetch(gw, { missing = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    if (gw.requests.some((req) => req.method === 'agent')) calls.push({ late: true });
    calls.push({
      url,
      method: opts.method || 'GET',
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    if (missing)
      return { ok: false, status: 404, text: async () => JSON.stringify({ message: 'not found' }) };
    if (String(url).endsWith(`/posts/${THREAD}`))
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: THREAD, channel_id: 'chan-1' }),
      };
    if (String(url).endsWith('/thread'))
      return { ok: true, status: 200, text: async () => JSON.stringify({ posts: {} }) };
    if (opts.method === 'POST')
      return { ok: true, status: 201, text: async () => JSON.stringify({ id: 'post-9' }) };
    return { ok: false, status: 500, text: async () => '' };
  };
  return { calls, fetchImpl };
}

test('blocker resume posts the fixed line into the Mattermost thread before the turn, which still does not deliver', async () => {
  const gw = new FakeGateway();
  const { calls, fetchImpl } = mattermostFetch(gw);
  const { handlers, audits } = await setup({
    gw,
    fetchImpl,
    hubAgent: { url: 'http://mattermost.test', token: 'hub-bot-token', team: 'brightwire' },
  });
  const r = await handlers['run-turn'](
    directive(
      {
        rule: 'TICKET_QUESTION',
        correlationId: 'ticket:req-1:resume:c-1',
        blockerStatus: {
          requestId: 'req-1',
          line: STATUS_LINE,
          channel: 'mattermost',
          threadId: THREAD,
        },
      },
      'd-blocker-status-1',
    ),
  );
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.posted, true);
  assert.equal(r.deliver, false);
  assert.equal(r.messageTool, false);
  const post = calls.find((call) => call.method === 'POST');
  assert.ok(post, 'the thread reply was posted');
  assert.equal(post.body.message, STATUS_LINE);
  assert.equal(post.body.root_id, THREAD);
  assert.equal(post.body.channel_id, 'chan-1');
  assert.equal(
    calls.some((call) => call.late),
    false,
    'the post happens before the agent turn',
  );
  const agent = gw.requests.find((req) => req.method === 'agent');
  assert.equal(agent.params.deliver, false);
  assert.equal(agent.params.disableMessageTool, true);
  assert.equal(
    agent.params.message.includes(STATUS_LINE),
    false,
    'the fixed line is not the model prompt',
  );
  const audit = audits.find((event) => event.event === 'blocker.resumed');
  assert.equal(audit.data.posted, true);
  assert.equal(audit.data.resumed, 'fresh');
  assert.equal(audit.data.requestId, 'req-1');
});

test('a missing Mattermost thread does not fail the blocker resume turn', async () => {
  const gw = new FakeGateway();
  const missing = mattermostFetch(gw, { missing: true });
  const posted = await setup({
    gw,
    fetchImpl: missing.fetchImpl,
    hubAgent: { url: 'http://mattermost.test', token: 'hub-bot-token' },
  });
  const gone = await posted.handlers['run-turn'](
    directive(
      {
        blockerStatus: {
          requestId: 'req-1',
          line: STATUS_LINE,
          channel: 'mattermost',
          threadId: THREAD,
        },
      },
      'd-blocker-missing-1',
    ),
  );
  assert.equal(gone.__status, undefined, JSON.stringify(gone));
  assert.equal(gone.posted, false);
  assert.equal(gone.deliver, false);
  assert.equal(gone.messageTool, false);
  assert.equal(gw.requests.filter((req) => req.method === 'agent').length, 1);
  assert.equal(posted.audits.find((event) => event.event === 'blocker.resumed').data.posted, false);

  let called = false;
  const omitted = await setup({
    gw: new FakeGateway(),
    fetchImpl: async () => {
      called = true;
      throw new Error('should not post');
    },
    hubAgent: { url: 'http://mattermost.test', token: 'hub-bot-token' },
  });
  const noThread = await omitted.handlers['run-turn'](
    directive(
      {
        blockerStatus: { requestId: 'req-1', line: STATUS_LINE, channel: 'mattermost' },
      },
      'd-blocker-missing-2',
    ),
  );
  assert.equal(noThread.__status, undefined);
  assert.equal(noThread.posted, false);
  assert.equal(noThread.deliver, false);
  assert.equal(noThread.messageTool, false);
  assert.equal(called, false, 'no thread id means no post attempt');
});

test('private Office scope is minted only on a stamped conversation run-turn and removed after it', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { hubAgentStampPath } = await import('../src/hubagentstamp.js');
  const dir = await fs.mkdtemp(join(tmpdir(), 'private-office-'));
  const previous = process.env.AXLE_HUB_AGENT_STAMP_DIR;
  process.env.AXLE_HUB_AGENT_STAMP_DIR = dir;
  const turn = '11111111-1111-4111-8111-111111111111';
  const stamp = {
    kind: 'hub-agent',
    actor: 'hub-agent',
    tenant: 'alpha',
    audit: 'Hub agent (Carlos) for Casey',
  };
  try {
    for (const [rule, correlation, granted] of [
      ['CONVERSATION', `conversation:${turn}`, true],
      ['NO_REPORT', `conversation:${turn}`, false],
      ['CONVERSATION', 'other', false],
    ]) {
      let body, file;
      const gw = new FakeGateway({
        onAgent: (p) => {
          file = hubAgentStampPath(dir, p.sessionKey);
          body = JSON.parse(readFileSync(file, 'utf8'));
        },
      });
      const { handlers } = await setup({ gw });
      const result = await handlers['run-turn'](
        directive({ rule, correlationId: correlation, cardId: turn, hubAgent: stamp }),
      );
      assert.equal(result.__status, undefined, JSON.stringify(result));
      assert.equal(Boolean(body.privateOffice), granted);
      if (granted)
        assert.deepEqual(JSON.parse(body.privateOffice), {
          tenant: 'alpha',
          turn,
          expires: Date.parse(body.expiresAt),
        });
      assert.equal(existsSync(file), false, 'stamp removed after turn');
    }
  } finally {
    if (previous === undefined) delete process.env.AXLE_HUB_AGENT_STAMP_DIR;
    else process.env.AXLE_HUB_AGENT_STAMP_DIR = previous;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('RESULT posts only into an idle recorded session; a gone session is refused and a busy one is deferred', async () => {
  const sessionKey = 'agent:owner-persona:msteams:thread-1';
  let seen = [];
  const posted = new FakeGateway({
    sessions: [{ key: sessionKey }],
    onAgent: () => {
      assert.equal(
        seen.some((row) => row.event === 'result.delivered'),
        true,
      );
    },
  });
  const postedTurn = await setup({ gw: posted });
  seen = postedTurn.audits;
  const result = await postedTurn.handlers['run-turn'](
    directive(
      {
        rule: 'RESULT',
        sessionKey,
        resultDelivery: true,
        resultRunId: 'run-1943',
        message: 'Card: C01\nState: succeeded',
      },
      'd-result-1',
    ),
  );
  assert.equal(result.__status, undefined, JSON.stringify(result));
  const agent = posted.requests.filter((f) => f.method === 'agent');
  assert.equal(agent.length, 1);
  assert.equal(agent[0].params.deliver, true);
  assert.equal(agent[0].params.disableMessageTool, true);
  assert.equal(agent[0].params.sessionKey, sessionKey);
  assert.equal(agent[0].params.idempotencyKey, 'result-run-1943');
  assert.equal(result.deliver, true);
  assert.equal(result.messageTool, false);
  assert.equal(postedTurn.audits[0]?.event, 'result.delivered');
  assert.deepEqual(postedTurn.audits[0].data, {
    runId: 'run-1943',
    cardId: 'C01',
    requesterSession: sessionKey,
  });

  const missing = new FakeGateway({ sessions: [] });
  const noSession = await setup({ gw: missing });
  const refused = await noSession.handlers['run-turn'](
    directive(
      {
        rule: 'RESULT',
        sessionKey,
        resultDelivery: true,
        resultRunId: 'run-1943',
        message: 'Card: C01\nState: succeeded',
      },
      'd-result-missing',
    ),
  );
  assert.equal(
    missing.requests.filter((f) => f.method === 'agent').length,
    0,
    'a missing requester session does not post',
  );
  assert.equal(refused.deliver, false);
  assert.equal(refused.deliveryRefused, 'session-gone');
  assert.equal(noSession.audits[0].event, 'result.delivery-refused');
  assert.deepEqual(noSession.audits[0].data, {
    runId: 'run-1943',
    cardId: 'C01',
    requesterSession: sessionKey,
    reason: 'session-gone',
  });

  const busy = new FakeGateway({ sessions: [{ key: sessionKey, hasActiveRun: true }] });
  const busyTurn = await setup({ gw: busy });
  const deferred = await busyTurn.handlers['run-turn'](
    directive(
      {
        rule: 'RESULT',
        sessionKey,
        resultDelivery: true,
        resultRunId: 'run-1943',
        message: 'Card: C01\nState: succeeded',
      },
      'd-result-busy',
    ),
  );
  assert.equal(busy.requests.filter((f) => f.method === 'agent').length, 0);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.deliver, false);
  assert.equal(
    busyTurn.audits.some(
      (row) => row.event === 'result.delivered' || row.event === 'result.delivery-refused',
    ),
    false,
  );

  const unmarked = new FakeGateway({ sessions: [{ key: sessionKey }] });
  const plain = await setup({ gw: unmarked });
  await plain.handlers['run-turn'](directive({ rule: 'NO_REPORT', sessionKey }));
  const sweep = unmarked.requests.filter((f) => f.method === 'agent');
  assert.equal(sweep.length, 1);
  assert.equal(sweep[0].params.deliver, false, 'a non-RESULT rule never posts');
  assert.equal(sweep[0].params.disableMessageTool, true);
});

test('TICKET_RESOLVED with blockerDelivery delivers into an idle recorded session, defers when busy, and stays silent when missing or unmarked', async () => {
  const sessionKey = 'agent:owner-persona:mattermost:thread-9';
  const postedLines = [];
  const fetchImpl = async (url, init) => {
    postedLines.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 201, text: async () => JSON.stringify({ id: 'p-1' }) };
  };
  const statusLine = {
    requestId: 'req-99',
    line: 'Hub request req-99: applied fix.',
    channel: 'mattermost',
    threadId: 'root-9',
  };

  // 1. Idle session with blockerDelivery: true -> deliver: true, disableMessageTool: true, run-turn idempotency key, no result.delivered audit
  const idleGw = new FakeGateway({ sessions: [{ key: sessionKey }] });
  const idleTurn = await setup({ gw: idleGw, fetchImpl });
  const idleRes = await idleTurn.handlers['run-turn'](
    directive(
      {
        rule: 'TICKET_RESOLVED',
        sessionKey,
        blockerDelivery: true,
        blockerStatus: statusLine,
        message: 'Applied fix. Continue the original ask.',
      },
      'd-blocker-idle',
    ),
  );
  assert.equal(idleRes.__status, undefined, JSON.stringify(idleRes));
  const idleAgent = idleGw.requests.filter((f) => f.method === 'agent');
  assert.equal(idleAgent.length, 1);
  assert.equal(idleAgent[0].params.deliver, true);
  assert.equal(idleAgent[0].params.disableMessageTool, true);
  assert.equal(idleAgent[0].params.sessionKey, sessionKey);
  assert.equal(idleAgent[0].params.idempotencyKey, 'run-turn-d-blocker-idle');
  assert.equal(idleRes.deliver, true);
  assert.equal(idleRes.messageTool, false);
  assert.equal(
    idleTurn.audits.some((row) => row.event === 'result.delivered'),
    false,
    'blocker delivery does not emit result.delivered',
  );

  // 2. Active session with blockerDelivery: true -> deferred without posting blockerStatus or calling agent
  const linesBeforeBusy = postedLines.length;
  const busyGw = new FakeGateway({ sessions: [{ key: sessionKey, hasActiveRun: true }] });
  const busyTurn = await setup({ gw: busyGw, fetchImpl });
  const busyRes = await busyTurn.handlers['run-turn'](
    directive(
      {
        rule: 'TICKET_RESOLVED',
        sessionKey,
        blockerDelivery: true,
        blockerStatus: statusLine,
        message: 'Applied fix. Continue the original ask.',
      },
      'd-blocker-busy',
    ),
  );
  assert.equal(busyRes.deferred, true);
  assert.equal(busyRes.deliver, false);
  assert.equal(busyGw.requests.filter((f) => f.method === 'agent').length, 0);
  assert.equal(
    postedLines.length,
    linesBeforeBusy,
    'deferred blocker does not post status line early',
  );

  // 3. Missing session with blockerDelivery: true -> falls back to card session with deliver: false
  const missingGw = new FakeGateway({ sessions: [] });
  const missingTurn = await setup({ gw: missingGw, fetchImpl });
  const missingRes = await missingTurn.handlers['run-turn'](
    directive(
      {
        rule: 'TICKET_RESOLVED',
        sessionKey,
        blockerDelivery: true,
        blockerStatus: statusLine,
        message: 'Applied fix. Continue the original ask.',
      },
      'd-blocker-missing',
    ),
  );
  const missingAgent = missingGw.requests.filter((f) => f.method === 'agent');
  assert.equal(missingAgent.length, 1);
  assert.equal(missingAgent[0].params.deliver, false);
  assert.equal(missingRes.deliver, false);
  assert.equal(missingRes.resumed, 'fresh');

  // 4. Raw TICKET_RESOLVED without blockerDelivery -> deliver: false
  const rawGw = new FakeGateway({ sessions: [{ key: sessionKey }] });
  const rawTurn = await setup({ gw: rawGw, fetchImpl });
  const rawRes = await rawTurn.handlers['run-turn'](
    directive(
      {
        rule: 'TICKET_RESOLVED',
        sessionKey,
        message: 'Raw TICKET_RESOLVED without server flag',
      },
      'd-blocker-raw',
    ),
  );
  assert.equal(rawRes.deliver, false);
  assert.equal(rawRes.deliveryMode, 'internal');
  assert.equal(rawRes.deliverySkippedReason, 'not-requested');
  assert.equal(rawGw.requests.filter((f) => f.method === 'agent')[0].params.deliver, false);
});

test('issue #2407: no-channel subagent callback resumes internally without outbound chat delivery, replay deduplicates, and expired target is handled explicitly', async () => {
  const subagentSession = 'agent:engineering:subagent:inv-2407';
  const mattermostRequired = (params) => {
    if (
      params.deliver === true &&
      (params.sessionKey.includes(':subagent:') || params.sessionKey.includes(':card:'))
    ) {
      return { code: 'INVALID_REQUEST', message: 'Mattermost delivery requires --to' };
    }
    return null;
  };
  let chatPosts = 0;
  const noPostFetch = async () => {
    chatPosts += 1;
    throw new Error('no-channel callback must never post to chat');
  };

  // 1. Active/idle subagent session with channel: 'none' (even if legacy Control API sent blockerDelivery: true)
  const gw = new FakeGateway({
    agents: ['main', 'reviewer', 'owner-persona', 'engineering'],
    sessions: [{ key: subagentSession }],
    validateAgent: mattermostRequired,
  });
  const turn = await setup({
    gw,
    fetchImpl: noPostFetch,
    hubAgent: { url: 'http://mattermost.test', token: 'hub-bot-token' },
  });
  const noChannelDirective = directive(
    {
      agent: 'engineering',
      cardId: 'req-2407',
      rule: 'TICKET_RESOLVED',
      correlationId: 'ticket:req-2407:resume:close-1765999740000',
      sessionKey: subagentSession,
      blockerDelivery: true, // defensive: even if set by an older Control API, sidecar must not infer a channel
      blockerStatus: {
        requestId: 'req-2407',
        line: 'Hub request req-2407: governed hub-repo read path enabled.',
        channel: 'none',
      },
      message: 'Governed hub-repo read path enabled.\n\ncontinue the original ask',
    },
    'd-2407-no-channel',
  );
  const res1 = await turn.handlers['run-turn'](noChannelDirective);
  assert.equal(res1.__status, undefined, JSON.stringify(res1));
  assert.equal(res1.status, 'ok');
  assert.ok(res1.runId, 'continuation run was accepted and completed');
  assert.equal(res1.deliver, false);
  assert.equal(res1.deliveryMode, 'internal');
  assert.equal(res1.deliverySkippedReason, 'no-channel');
  assert.equal(res1.targetExpired, false);
  assert.equal(res1.resumed, 'existing');
  assert.equal(res1.posted, false);
  assert.equal(res1.sessionKey, subagentSession);
  assert.equal(chatPosts, 0, 'no unsolicited Mattermost post');
  assert.equal(gw.messageActions.length, 0, 'no unsolicited gateway send');

  const agentReqs = gw.requests.filter((f) => f.method === 'agent');
  assert.equal(agentReqs.length, 1);
  assert.equal(agentReqs[0].params.deliver, false);
  assert.equal(agentReqs[0].params.disableMessageTool, true);
  assert.equal(agentReqs[0].params.sessionKey, subagentSession);
  assert.ok(
    !('channel' in agentReqs[0].params) &&
      !('to' in agentReqs[0].params) &&
      !('replyChannel' in agentReqs[0].params) &&
      !('replyTo' in agentReqs[0].params),
    'must never infer or inject outbound channel params',
  );
  const audit1 = turn.audits.find((a) => a.event === 'blocker.resumed');
  assert.ok(audit1);
  assert.equal(audit1.data.deliveryMode, 'internal');
  assert.equal(audit1.data.deliverySkippedReason, 'no-channel');
  assert.equal(audit1.data.targetExpired, false);
  assert.equal(audit1.data.posted, false);

  // 2. Replay of the same directive idempotently returns the same run without starting a duplicate continuation
  const resReplay = await turn.handlers['run-turn'](noChannelDirective);
  assert.equal(resReplay.__status, undefined, JSON.stringify(resReplay));
  assert.equal(resReplay.runId, res1.runId, 'replay reuses the same run');
  assert.equal(gw.runs.size, 1, 'exactly one continuation run executed on gateway');
  assert.equal(chatPosts, 0, 'replay still sends no unsolicited message');

  // 3. Expired no-channel subagent target (session already gone from sessions.list)
  const expiredGw = new FakeGateway({
    agents: ['main', 'reviewer', 'owner-persona', 'engineering'],
    sessions: [],
    validateAgent: mattermostRequired,
  });
  const expiredTurn = await setup({
    gw: expiredGw,
    fetchImpl: noPostFetch,
    hubAgent: { url: 'http://mattermost.test', token: 'hub-bot-token' },
  });
  const expiredRes = await expiredTurn.handlers['run-turn'](
    directive(
      {
        agent: 'engineering',
        cardId: 'req-2407',
        rule: 'TICKET_RESOLVED',
        correlationId: 'ticket:req-2407:resume:close-1765999740000',
        sessionKey: subagentSession,
        blockerStatus: {
          requestId: 'req-2407',
          line: 'Hub request req-2407: governed hub-repo read path enabled.',
          channel: 'none',
        },
        message: 'Governed hub-repo read path enabled.\n\ncontinue the original ask',
      },
      'd-2407-expired-subagent',
    ),
  );
  assert.equal(expiredRes.__status, undefined, JSON.stringify(expiredRes));
  assert.equal(expiredRes.status, 'ok');
  assert.equal(expiredRes.deliver, false);
  assert.equal(expiredRes.deliveryMode, 'internal');
  assert.equal(expiredRes.deliverySkippedReason, 'no-channel');
  assert.equal(expiredRes.targetExpired, true);
  assert.equal(expiredRes.resumed, 'fresh');
  assert.equal(expiredRes.sessionLookup, 'missing');
  assert.equal(expiredRes.sessionKey, 'agent:engineering:card:req-2407');
  assert.equal(expiredRes.requestedSessionKey, subagentSession);
  assert.equal(expiredRes.posted, false);
  assert.equal(chatPosts, 0);
  const expiredAgent = expiredGw.requests.filter((f) => f.method === 'agent');
  assert.equal(expiredAgent.length, 1);
  assert.equal(expiredAgent[0].params.deliver, false);
  assert.equal(expiredAgent[0].params.sessionKey, 'agent:engineering:card:req-2407');
  assert.match(expiredAgent[0].params.message, /expired/i);
  assert.match(expiredAgent[0].params.message, new RegExp(subagentSession));
  const expiredAudit = expiredTurn.audits.find((a) => a.event === 'blocker.resumed');
  assert.equal(expiredAudit.data.targetExpired, true);
  assert.equal(expiredAudit.data.requestedSessionKey, subagentSession);
  assert.equal(expiredAudit.data.sessionKey, 'agent:engineering:card:req-2407');
  assert.equal(expiredAudit.data.deliveryMode, 'internal');

  // 4. Expired explicitly addressed Mattermost target -> explicitly skips outbound delivery and falls back internally
  const expiredMmSession = 'agent:owner-persona:mattermost:thread-9';
  const expiredMmGw = new FakeGateway({
    sessions: [],
    validateAgent: mattermostRequired,
  });
  const expiredMmTurn = await setup({ gw: expiredMmGw });
  const expiredMmRes = await expiredMmTurn.handlers['run-turn'](
    directive(
      {
        rule: 'TICKET_RESOLVED',
        sessionKey: expiredMmSession,
        blockerDelivery: true,
        blockerStatus: {
          requestId: 'req-99',
          line: 'Hub request req-99: applied fix.',
          channel: 'mattermost',
          threadId: 'root-9',
        },
        message: 'Applied fix. Continue the original ask.',
      },
      'd-2407-expired-mm',
    ),
  );
  assert.equal(expiredMmRes.__status, undefined, JSON.stringify(expiredMmRes));
  assert.equal(expiredMmRes.deliver, false);
  assert.equal(expiredMmRes.deliveryMode, 'internal');
  assert.equal(expiredMmRes.deliverySkippedReason, 'target-expired');
  assert.equal(expiredMmRes.targetExpired, true);
  assert.equal(expiredMmRes.resumed, 'fresh');
  const expiredMmAudit = expiredMmTurn.audits.find((a) => a.event === 'blocker.resumed');
  assert.equal(expiredMmAudit.data.targetExpired, true);
  assert.equal(expiredMmAudit.data.deliverySkippedReason, 'target-expired');

  // 5. Explicitly addressed Teams callback into idle recorded session delivers to that authorized return route
  const teamsSession = 'agent:owner-persona:msteams:channel:19:abc@thread.tacv2';
  const teamsGw = new FakeGateway({
    sessions: [{ key: teamsSession }],
    validateAgent: mattermostRequired,
  });
  const teamsTurn = await setup({ gw: teamsGw });
  const teamsRes = await teamsTurn.handlers['run-turn'](
    directive(
      {
        rule: 'TICKET_RESOLVED',
        sessionKey: teamsSession,
        blockerDelivery: true,
        blockerStatus: {
          requestId: 'req-teams-1',
          line: 'Hub request req-teams-1: applied fix.',
          channel: 'teams',
          conversationId: '19:abc@thread.tacv2',
        },
        message: 'Applied fix. Continue the original ask.',
      },
      'd-2407-teams-addressed',
    ),
  );
  assert.equal(teamsRes.__status, undefined, JSON.stringify(teamsRes));
  assert.equal(teamsRes.deliver, true);
  assert.equal(teamsRes.deliveryMode, 'channel');
  assert.equal(teamsRes.targetExpired, false);
  assert.equal(teamsGw.requests.filter((f) => f.method === 'agent')[0].params.deliver, true);
});

test('issue #2580: GITHUB_EVENT run-turn enforces read-only tool ceiling, never widens to pack tools, stays non-delivering, and records real toolCalls evidence', async () => {
  const ghPack = {
    entries: {
      reviewer: {
        tools: {
          allow: [
            'github__github_get_pull',
            'github__github_get_pull_diff',
            'github__github_comment_issue',
            'control_api_request',
            'sessions_send',
            'runners_create',
          ],
          deny: [],
        },
      },
      'no-gh-persona': {
        tools: {
          allow: ['control_api_request'],
          deny: [],
        },
      },
    },
  };

  // 1. Valid GITHUB_EVENT turn narrows against pack policy (never widens!) and captures real toolCalls.
  const gwOk = new FakeGateway({
    agents: ['main', 'reviewer', 'owner-persona', 'no-gh-persona'],
    toolEvents: [
      { name: 'github__github_get_pull', phase: 'start' },
      { name: 'github__github_get_pull', phase: 'result', result: 'ok' },
    ],
  });
  const okTurn = await setup({
    gw: gwOk,
    pack: ghPack,
    runTurn: { githubEventAllowPackPolicyEnforcement: true },
  });
  const rOk = await okTurn.handlers['run-turn'](
    directive(
      {
        agent: 'reviewer',
        cardId: 'gh-1001-pr-42',
        rule: 'GITHUB_EVENT',
        correlationId: 'ghroute:0123456789abcdef01234567',
        sessionKey: 'agent:reviewer:card:gh-1001-pr-42',
        tools: [
          'github__github_get_pull',
          'github__github_get_pull_diff',
          'github__github_get_file',
        ],
        message: 'GitHub App scoped read-only spoke event wake.\nEntityNumber: 42',
      },
      'd-gh-event-1',
    ),
  );
  assert.equal(rOk.__status, undefined, JSON.stringify(rOk));
  assert.equal(rOk.deliver, false);
  assert.equal(rOk.messageTool, false);
  assert.equal(rOk.toolsFromPack, true);
  assert.equal(rOk.enforcement, 'pack-policy');
  assert.deepEqual(
    rOk.tools,
    ['github__github_get_pull', 'github__github_get_pull_diff'],
    'GITHUB_EVENT intersects with pack tools and never widens to write/peer/runner/control tools',
  );
  assert.deepEqual(gwOk.connects[0].caps, ['tool-events']);
  assert.deepEqual(rOk.toolCalls, [
    { name: 'github__github_get_pull', phases: ['start', 'result'], ok: true, reply: 'ok' },
  ]);
  const sentParams = gwOk.requests.find((f) => f.method === 'agent').params;
  assert.equal(sentParams.deliver, false);
  assert.equal(sentParams.disableMessageTool, true);
  assert.match(
    sentParams.message,
    /Read-only tool ceiling: github__github_get_pull, github__github_get_pull_diff/,
  );
  assert.ok(!sentParams.message.includes('control_api_request'));
  assert.ok(!sentParams.message.includes('github__github_comment_issue'));

  // 2. Non-read-only tool in directive params is rejected fail-closed before calling gateway.
  const gwReject = new FakeGateway({ agents: ['reviewer'] });
  const rejTurn = await setup({ gw: gwReject, pack: ghPack });
  const rBadTool = await rejTurn.handlers['run-turn'](
    directive(
      {
        agent: 'reviewer',
        cardId: 'gh-pr-42',
        rule: 'GITHUB_EVENT',
        correlationId: 'ghroute:0123456789abcdef01234567',
        tools: ['github__github_get_pull', 'github__github_comment_issue'],
      },
      'd-gh-event-bad-tool',
    ),
  );
  assert.equal(rBadTool.__status, 'rejected');
  assert.equal(rBadTool.enforcement, 'rejected');
  assert.match(rBadTool.error, /non-read-only/);
  assert.equal(gwReject.requests.length, 0);

  // 3. Empty intersection with persona pack policy rejects fail-closed.
  const rEmptyIntersect = await rejTurn.handlers['run-turn'](
    directive(
      {
        agent: 'no-gh-persona',
        cardId: 'gh-pr-42',
        rule: 'GITHUB_EVENT',
        correlationId: 'ghroute:0123456789abcdef01234567',
        tools: ['github__github_get_pull'],
      },
      'd-gh-event-no-intersect',
    ),
  );
  assert.equal(rEmptyIntersect.__status, 'rejected');
  assert.equal(rEmptyIntersect.enforcement, 'rejected');
  assert.match(rEmptyIntersect.error, /pack policy/);
  assert.equal(gwReject.requests.length, 0);

  // 4. Prose-only completion reports toolCalls: [] so Control API cannot mistake it for tool-backed proof.
  const gwProse = new FakeGateway({
    agents: ['reviewer'],
    final: () => ({
      status: 'ok',
      summary: 'completed',
      result: { payloads: [{ text: 'Looks good without calling tools.' }], meta: {} },
    }),
  });
  const proseTurn = await setup({
    gw: gwProse,
    pack: ghPack,
    runTurn: { githubEventAllowPackPolicyEnforcement: true },
  });
  const rProse = await proseTurn.handlers['run-turn'](
    directive(
      {
        agent: 'reviewer',
        cardId: 'gh-pr-42',
        rule: 'GITHUB_EVENT',
        correlationId: 'ghroute:0123456789abcdef01234567',
        tools: ['github__github_get_pull'],
      },
      'd-gh-event-prose',
    ),
  );
  assert.equal(rProse.__status, undefined, JSON.stringify(rProse));
  assert.deepEqual(rProse.toolCalls, []);
});

test('Refs #54: gatewayPerTurnToolAllowlistCapability reports unsupported', () => {
  assert.deepEqual(gatewayPerTurnToolAllowlistCapability(), {
    supported: false,
    reason: 'installed gateway does not enforce a per-turn tool allowlist',
  });
});

test('Refs #54: GITHUB_EVENT rejects missing, empty, or invalid persona pack policy even when opt-in is on', async () => {
  const ghDirective = (id) =>
    directive(
      {
        agent: 'reviewer',
        cardId: 'gh-1001-issue-7',
        rule: 'GITHUB_EVENT',
        correlationId: 'ghroute:000000000000000000000001',
        sessionKey: 'agent:reviewer:card:gh-1001-issue-7',
        tools: ['github__github_get_issue'],
        message: 'GitHub event wake for example-org/axle\nEntityNumber: 7',
      },
      id,
    );

  const cases = [
    { name: 'missing agents.local.json5', pack: null, raw: null },
    {
      name: 'missing persona entry',
      pack: { entries: { main: { tools: { allow: ['github__github_get_issue'] } } } },
      raw: null,
    },
    {
      name: 'missing tools.allow',
      pack: { entries: { reviewer: { tools: { deny: [] } } } },
      raw: null,
    },
    {
      name: 'empty tools.allow',
      pack: { entries: { reviewer: { tools: { allow: [], deny: [] } } } },
      raw: null,
    },
    { name: 'malformed json5', pack: null, raw: '{ entries: { reviewer: ' },
  ];

  for (const allowOptIn of [false, true]) {
    for (const c of cases) {
      const gw = new FakeGateway({ agents: ['reviewer'] });
      const dir = await fs.mkdtemp(join(tmpdir(), 'gh-pack-missing-'));
      try {
        if (c.raw !== null) {
          await fs.mkdir(join(dir, 'overlay'), { recursive: true });
          await fs.writeFile(join(dir, 'overlay', 'agents.local.json5'), c.raw);
        } else if (c.pack !== null) {
          await fs.mkdir(join(dir, 'overlay'), { recursive: true });
          await fs.writeFile(
            join(dir, 'overlay', 'agents.local.json5'),
            `${JSON.stringify(c.pack, null, 2)}\n`,
          );
        }
        const rpc = new GatewayRpc({
          url: 'http://127.0.0.1:3737',
          token: 'gw-token',
          WebSocketImpl: gw.socketClass(),
          timeoutMs: 2000,
        });
        const handlers = createHandlers({
          config: {
            stateDir: dir,
            overlayDir: join(dir, 'overlay'),
            tenantMetaPath: join(dir, 'none.json'),
            layers: {
              base: dir,
              policy: dir,
              skills: dir,
              plugins: dir,
              pack: join(dir, 'pack.yaml'),
            },
            pod: { name: 'gw-1' },
            restart: { mode: 'signal', idleWaitSeconds: 1, gracePeriodSeconds: 1 },
            hubAgent: {},
            runTurn: {
              maxTimeoutSeconds: 600,
              graceSeconds: 0,
              githubEventAllowPackPolicyEnforcement: allowOptIn,
            },
          },
          gateway: { rpc },
          kube: {},
          state: { paused: false },
          backup: null,
          controlApi: { enabled: false },
        });
        const res = await handlers['run-turn'](ghDirective(`d-gh-miss-${allowOptIn}`));
        assert.equal(res.__status, 'rejected', `${c.name} optIn=${allowOptIn}`);
        assert.equal(
          res.error,
          'GITHUB_EVENT run-turn requires a persona pack tool policy on this spoke',
          `${c.name} optIn=${allowOptIn}`,
        );
        assert.equal(res.enforcement, 'rejected', `${c.name} optIn=${allowOptIn}`);
        assert.equal(res.toolsFromPack, false, `${c.name} optIn=${allowOptIn}`);
        assert.equal(
          gw.requests.filter((f) => f.method === 'agent').length,
          0,
          `${c.name} optIn=${allowOptIn}`,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  }
});

test('Refs #54: GITHUB_EVENT rejects unsupported gateway when opt-in is off or non-true, and accepts pack-policy enforcement when opt-in is strictly true', async () => {
  const ghPack = {
    entries: {
      reviewer: {
        tools: {
          allow: [
            'github__github_get_pull',
            'github__github_get_pull_diff',
            'github__github_comment_issue',
            'control_api_request',
          ],
          deny: [],
        },
      },
    },
  };
  const ghDirective = (id) =>
    directive(
      {
        agent: 'reviewer',
        cardId: 'gh-1001-pr-9',
        rule: 'GITHUB_EVENT',
        correlationId: 'ghroute:000000000000000000000002',
        sessionKey: 'agent:reviewer:card:gh-1001-pr-9',
        tools: [
          'github__github_get_pull',
          'github__github_get_pull_diff',
          'github__github_get_file',
        ],
        message: 'GitHub event wake for example-org/axle\nEntityNumber: 9',
      },
      id,
    );

  // Default off via config. Unset the ambient env so a host that already
  // exported the opt-in cannot make this case pass or fail by accident.
  const prevDefaultEnv = process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT;
  delete process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT;
  let rOff;
  let gwOff;
  try {
    gwOff = new FakeGateway({ agents: ['reviewer'] });
    const offTurn = await setup({ gw: gwOff, pack: ghPack });
    rOff = await offTurn.handlers['run-turn'](ghDirective('d-gh-optin-off'));
  } finally {
    if (prevDefaultEnv === undefined)
      delete process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT;
    else process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT = prevDefaultEnv;
  }
  assert.equal(rOff.__status, 'rejected');
  assert.equal(rOff.error, 'installed gateway does not enforce a per-turn tool allowlist');
  assert.equal(rOff.enforcement, 'rejected');
  assert.equal(rOff.toolsFromPack, true);
  assert.equal(gwOff.requests.filter((f) => f.method === 'agent').length, 0);

  // Env var non-'true' values stay rejected; strict 'true' allows pack-policy
  const prevEnv = process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT;
  try {
    for (const val of ['1', 'yes', 'TRUE', ' true ', 'false', '']) {
      process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT = val;
      const gwEnvOff = new FakeGateway({ agents: ['reviewer'] });
      const envOffTurn = await setup({ gw: gwEnvOff, pack: ghPack });
      const rEnvOff = await envOffTurn.handlers['run-turn'](ghDirective(`d-gh-env-off-${val}`));
      assert.equal(rEnvOff.__status, 'rejected', `env=${JSON.stringify(val)}`);
      assert.equal(
        rEnvOff.error,
        'installed gateway does not enforce a per-turn tool allowlist',
        `env=${JSON.stringify(val)}`,
      );
      assert.equal(rEnvOff.enforcement, 'rejected', `env=${JSON.stringify(val)}`);
      assert.equal(gwEnvOff.requests.filter((f) => f.method === 'agent').length, 0);
    }

    process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT = 'true';
    const gwEnvOn = new FakeGateway({
      agents: ['reviewer'],
      toolEvents: [
        { name: 'github__github_get_pull', phase: 'start' },
        { name: 'github__github_get_pull', phase: 'result', result: 'ok' },
      ],
    });
    const envOnTurn = await setup({ gw: gwEnvOn, pack: ghPack });
    const rEnvOn = await envOnTurn.handlers['run-turn'](ghDirective('d-gh-env-on'));
    assert.equal(rEnvOn.__status, undefined, JSON.stringify(rEnvOn));
    assert.equal(rEnvOn.toolsFromPack, true);
    assert.equal(rEnvOn.enforcement, 'pack-policy');
    assert.deepEqual(rEnvOn.tools, ['github__github_get_pull', 'github__github_get_pull_diff']);
    assert.deepEqual(rEnvOn.toolCalls, [
      { name: 'github__github_get_pull', phases: ['start', 'result'], ok: true, reply: 'ok' },
    ]);
    const sent = gwEnvOn.requests.find((f) => f.method === 'agent').params;
    assert.equal('tools' in sent, false, 'no invented tools field sent to agent RPC');
    assert.equal('toolsAllow' in sent, false, 'no toolsAllow field sent to agent RPC');
    assert.equal('toolOverrides' in sent, false, 'no toolOverrides field sent to agent RPC');
    const acc = envOnTurn.audits.find((a) => a.event === 'sidecar.run-turn.accepted');
    assert.equal(acc.data.toolsFromPack, true);
    assert.equal(acc.data.enforcement, 'pack-policy');
  } finally {
    if (prevEnv === undefined) delete process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT;
    else process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT = prevEnv;
  }

  // Config flag true also enables pack-policy enforcement
  const gwCfgOn = new FakeGateway({ agents: ['reviewer'] });
  const cfgOnTurn = await setup({
    gw: gwCfgOn,
    pack: ghPack,
    runTurn: { githubEventAllowPackPolicyEnforcement: true },
  });
  const rCfgOn = await cfgOnTurn.handlers['run-turn'](ghDirective('d-gh-cfg-on'));
  assert.equal(rCfgOn.__status, undefined, JSON.stringify(rCfgOn));
  assert.equal(rCfgOn.enforcement, 'pack-policy');
  assert.equal(rCfgOn.toolsFromPack, true);
});

test('Refs #54: GITHUB_EVENT honors exact, wildcard, and group deny precedence over allow', async () => {
  const cases = [
    {
      name: 'exact deny overrides exact allow',
      allow: ['github__github_get_pull', 'github__github_get_pull_diff'],
      deny: ['github__github_get_pull_diff'],
      requested: ['github__github_get_pull', 'github__github_get_pull_diff'],
      expected: ['github__github_get_pull'],
    },
    {
      name: 'exact deny overrides wildcard allow',
      allow: ['github/*'],
      deny: ['github__github_get_pull_diff'],
      requested: ['github__github_get_pull', 'github__github_get_pull_diff'],
      expected: ['github__github_get_pull'],
    },
    {
      name: 'prefix slash wildcard deny drops matching server tools',
      allow: ['github/*', 'planka-reviewer/*'],
      deny: ['github/*'],
      requested: ['github__github_get_pull', 'planka_get_card'],
      expected: ['planka_get_card'],
    },
    {
      name: 'planka server wildcard deny drops planka tools',
      allow: ['github/*', 'planka-reviewer/*'],
      deny: ['planka-reviewer/*'],
      requested: ['github__github_get_pull', 'planka_get_card'],
      expected: ['github__github_get_pull'],
    },
    {
      name: 'glob wildcard deny (prefix and suffix) drops matching tools',
      allow: ['github/*', 'planka-reviewer/*'],
      deny: ['github__*', '*_card'],
      requested: ['github__github_get_pull', 'planka_get_card', 'planka_list_comments'],
      expected: ['planka_list_comments'],
    },
    {
      name: 'universal wildcard deny rejects when nothing remains',
      allow: ['github/*'],
      deny: ['*'],
      requested: ['github__github_get_pull'],
      expected: null,
    },
    {
      name: 'group:github deny drops github tools only',
      allow: ['github/*', 'planka-reviewer/*'],
      deny: ['group:github'],
      requested: ['github__github_get_pull', 'planka_get_card'],
      expected: ['planka_get_card'],
    },
    {
      name: 'group:mcp deny drops MCP tools',
      allow: ['github/*'],
      deny: ['group:mcp'],
      requested: ['github__github_get_pull'],
      expected: null,
    },
    {
      name: 'group:plugins deny drops tools',
      allow: ['github/*'],
      deny: ['group:plugins'],
      requested: ['github__github_get_pull'],
      expected: null,
    },
    {
      name: 'group:* deny drops tools',
      allow: ['github/*'],
      deny: ['group:*'],
      requested: ['github__github_get_pull'],
      expected: null,
    },
    {
      name: 'unrelated group:fs deny keeps github tools',
      allow: ['github__github_get_pull'],
      deny: ['group:fs'],
      requested: ['github__github_get_pull'],
      expected: ['github__github_get_pull'],
    },
  ];

  for (const c of cases) {
    const gw = new FakeGateway({ agents: ['reviewer'] });
    const turn = await setup({
      gw,
      pack: { entries: { reviewer: { tools: { allow: c.allow, deny: c.deny } } } },
      runTurn: { githubEventAllowPackPolicyEnforcement: true },
    });
    const res = await turn.handlers['run-turn'](
      directive(
        {
          agent: 'reviewer',
          cardId: 'gh-1001-pr-10',
          rule: 'GITHUB_EVENT',
          correlationId: 'ghroute:000000000000000000000003',
          tools: c.requested,
          message: 'GitHub event wake for example-org/axle',
        },
        'd-gh-deny-case',
      ),
    );
    if (c.expected === null) {
      assert.equal(res.__status, 'rejected', c.name);
      assert.equal(res.enforcement, 'rejected', c.name);
      assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0, c.name);
    } else {
      assert.equal(res.__status, undefined, `${c.name}: ${JSON.stringify(res)}`);
      assert.equal(res.enforcement, 'pack-policy', c.name);
      assert.deepEqual(res.tools, c.expected, c.name);
    }
  }
});

test('Refs #54: non-GITHUB_EVENT rules do not gain an enforcement field', async () => {
  const { handlers } = await setup({ pack: PACK });
  const rBoard = await handlers['run-turn'](directive({}, 'd-non-gh-board'));
  assert.equal(rBoard.__status, undefined, JSON.stringify(rBoard));
  assert.equal('enforcement' in rBoard, false);

  const rConv = await handlers['run-turn'](conversation({}, 'd-non-gh-conv'));
  assert.equal(rConv.__status, undefined, JSON.stringify(rConv));
  assert.equal('enforcement' in rConv, false);

  const rTicket = await handlers['run-turn'](ticketTurn({}, 'd-non-gh-ticket'));
  assert.equal(rTicket.__status, undefined, JSON.stringify(rTicket));
  assert.equal('enforcement' in rTicket, false);
});

test('Refs #54: GITHUB_EVENT rejects a present but malformed pack tools.deny', async () => {
  const ghDirective = (id) =>
    directive(
      {
        agent: 'reviewer',
        cardId: 'gh-1001-pr-11',
        rule: 'GITHUB_EVENT',
        correlationId: 'ghroute:000000000000000000000004',
        tools: ['github__github_get_pull', 'github__github_get_pull_diff'],
        message: 'GitHub event wake for example-org/axle',
      },
      id,
    );
  const cases = [
    { name: 'deny is a string', deny: 'github__github_get_pull_diff' },
    { name: 'deny array has a non-string entry', deny: ['github__github_get_pull_diff', 1] },
    { name: 'deny array has a nested array', deny: [['github__github_get_pull_diff']] },
    { name: 'deny is an object', deny: { 0: 'github__github_get_pull_diff' } },
    { name: 'deny is null', deny: null },
  ];
  for (const c of cases) {
    const gw = new FakeGateway({ agents: ['reviewer'] });
    const turn = await setup({
      gw,
      pack: {
        entries: {
          reviewer: {
            tools: {
              allow: ['github__github_get_pull', 'github__github_get_pull_diff'],
              deny: c.deny,
            },
          },
        },
      },
      runTurn: { githubEventAllowPackPolicyEnforcement: true },
    });
    const res = await turn.handlers['run-turn'](ghDirective(`d-gh-deny-malformed-${c.name}`));
    assert.equal(res.__status, 'rejected', c.name);
    assert.equal(
      res.error,
      'GITHUB_EVENT run-turn persona pack tools.deny is malformed',
      `${c.name}: ${JSON.stringify(res)}`,
    );
    assert.equal(res.enforcement, 'rejected', c.name);
    assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0, c.name);
  }

  // A missing deny list and an empty deny list stay valid (no denies).
  for (const deny of [undefined, []]) {
    const gw = new FakeGateway({ agents: ['reviewer'] });
    const tools = { allow: ['github__github_get_pull'] };
    if (deny !== undefined) tools.deny = deny;
    const turn = await setup({
      gw,
      pack: { entries: { reviewer: { tools } } },
      runTurn: { githubEventAllowPackPolicyEnforcement: true },
    });
    const res = await turn.handlers['run-turn'](ghDirective(`d-gh-deny-ok-${deny === undefined}`));
    assert.equal(res.__status, undefined, JSON.stringify(res));
    assert.deepEqual(res.tools, ['github__github_get_pull']);
  }
});

test('Refs #54: GITHUB_EVENT honors a bundle-mcp deny as deny-all for MCP tools', async () => {
  const cases = [
    {
      name: 'bundle-mcp deny drops github MCP tools and rejects when nothing remains',
      allow: ['github/*', 'planka-reviewer/*'],
      deny: ['bundle-mcp'],
      requested: ['github__github_get_pull', 'github__github_get_file'],
      expected: null,
    },
    {
      name: 'bundle-mcp deny drops MCP names and keeps unprefixed planka tools',
      allow: ['github/*', 'planka-reviewer/*'],
      deny: ['bundle-mcp'],
      requested: ['github__github_get_pull', 'planka_get_card'],
      expected: ['planka_get_card'],
    },
    {
      name: 'BUNDLE-MCP deny is case-insensitive like the gateway',
      allow: ['github/*'],
      deny: ['BUNDLE-MCP'],
      requested: ['github__github_get_pull'],
      expected: null,
    },
    {
      name: 'bundle-mcp deny does not drop a non-MCP tool that has no server prefix',
      allow: ['github__github_get_pull', 'planka_get_card'],
      deny: ['bundle-mcp'],
      requested: ['planka_get_card'],
      expected: ['planka_get_card'],
    },
  ];

  for (const c of cases) {
    const gw = new FakeGateway({ agents: ['reviewer'] });
    const turn = await setup({
      gw,
      pack: { entries: { reviewer: { tools: { allow: c.allow, deny: c.deny } } } },
      runTurn: { githubEventAllowPackPolicyEnforcement: true },
    });
    const res = await turn.handlers['run-turn'](
      directive(
        {
          agent: 'reviewer',
          cardId: 'gh-1001-pr-12',
          rule: 'GITHUB_EVENT',
          correlationId: 'ghroute:000000000000000000000005',
          tools: c.requested,
          message: 'GitHub event wake for example-org/axle',
        },
        'd-gh-bundle-mcp',
      ),
    );
    if (c.expected === null) {
      assert.equal(res.__status, 'rejected', c.name);
      assert.equal(res.enforcement, 'rejected', c.name);
      assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0, c.name);
    } else {
      assert.equal(res.__status, undefined, `${c.name}: ${JSON.stringify(res)}`);
      assert.equal(res.enforcement, 'pack-policy', c.name);
      assert.deepEqual(res.tools, c.expected, c.name);
    }
  }
});
