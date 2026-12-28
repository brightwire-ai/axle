// verify-turn uses the seat's existing channel session and its tools.effective inventory.
// It does not post, does not disable the message tool, and does not substitute the Planka allowlist.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MANIFEST } from '../src/directives.js';
import { GatewayRpc, TOOL_EVENTS_CAP, TURN_SCOPES } from '../src/gateway.js';
import { createHandlers } from '../src/handlers.js';
import {
  createVerifyTurn,
  scrubText,
  selectChannelSession,
  toolCallFromEvent,
} from '../src/verifyturn.js';
import { FakeGateway } from './fake_gateway.js';

const SALES = 'agent:santiago-sales:mattermost:channel:saleschan';
const STAMP = {
  kind: 'hub-agent',
  actor: 'hub-agent',
  identity: 'hub-agent-brightwire',
  label: 'Hub agent',
  hubAgent: 'Carlos',
  onBehalfOf: 'Casey',
  audit: 'Hub agent (Carlos) for Casey',
  tenant: 'brightwire',
};
const INVENTORY = {
  groups: [
    {
      tools: [
        { name: 'sessions_send' },
        { name: 'message' },
        { name: 'planka_get_card' },
        { name: 'exec', deniedBySession: true },
      ],
    },
  ],
};

function sessions() {
  return [
    {
      key: 'agent:santiago-sales:mattermost:channel:town',
      displayName: 'town-square',
      updatedAt: 300,
    },
    { key: 'agent:santiago-sales:mattermost:dm:user1', displayName: '#sales', updatedAt: 900 },
    {
      key: 'agent:santiago-sales:mattermost:channel:other',
      displayName: 'general',
      updatedAt: 800,
    },
    { key: `${SALES}:thread:abc`, displayName: '#sales', updatedAt: 999 },
    { key: SALES, displayName: '#sales', updatedAt: 200 },
    { key: 'agent:main:mattermost:channel:saleschan', displayName: '#sales', updatedAt: 1000 },
  ];
}

async function setup({
  sessions: rows = sessions(),
  toolsEffective = INVENTORY,
  toolEvents = null,
  agents = ['santiago-sales', 'main'],
} = {}) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'verify-turn-'));
  const gw = new FakeGateway({ agents, sessions: rows, toolsEffective, toolEvents, runMs: 5 });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const audits = [];
  const seen = [];
  gw.onAgent = () => {
    seen.push('during');
  };
  const verify = createVerifyTurn({
    gateway: { rpc },
    controlApi: {
      enabled: true,
      postAudit: async (event, data, subject) => audits.push({ event, data, subject }),
    },
    state: { paused: false },
    runTurnCfg: { maxTimeoutSeconds: 600, graceSeconds: 0, maxReplyChars: 500 },
    stampDir: dir,
  });
  return { gw, verify, audits, dir };
}

const directive = (params = {}) => ({
  id: 'd-verify-aaaa',
  type: 'verify-turn',
  reason: 'Hub agent (Carlos) for Casey',
  ticket: '1113',
  requester: 'hub-agent:main',
  params: {
    agent: 'santiago-sales',
    surface: 'mattermost',
    channel: 'sales',
    message: 'PROMPT_SECRET_PHRASE call sessions_send to main',
    timeoutSeconds: 120,
    expectTool: 'sessions_send',
    correlationId: 'verify:11111111-1111-1111-1111-111111111111',
    hubAgent: STAMP,
    ...params,
  },
});

test('verify-turn is on the sidecar manifest', () => {
  assert.ok(MANIFEST.includes('verify-turn'));
});

test('selectChannelSession matches the named channel, not the persona id and not a DM', () => {
  const picked = selectChannelSession(sessions(), {
    agent: 'santiago-sales',
    surface: 'mattermost',
    channel: 'sales',
  });
  assert.equal(picked.session.key, SALES);
  assert.ok(picked.channelIds.includes('saleschan'));
  assert.equal(
    selectChannelSession(sessions(), {
      agent: 'santiago-sales',
      surface: 'msteams',
      channel: 'sales',
    }).session,
    null,
  );
  const byId = selectChannelSession(sessions(), {
    agent: 'santiago-sales',
    surface: 'mattermost',
    channel: 'saleschan',
  });
  assert.equal(byId.session.key, SALES);
});

test('a channel session with sessions_send runs there, records the call, and does not post or clamp tools', async () => {
  const { gw, verify, audits, dir } = await setup({
    toolEvents: [
      { name: 'sessions_send', phase: 'start' },
      { name: 'sessions_send', phase: 'result', result: 'SESSIONS_SEND_OK' },
    ],
  });
  const r = await verify(directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.passed, true);
  assert.equal(r.toolPolicySource, 'channel-session');
  assert.equal(r.sessionKey, SALES);
  assert.equal(r.expectToolPresent, true);
  assert.equal(r.expectToolCalled, true);
  assert.equal(r.expectToolReply, 'SESSIONS_SEND_OK');
  assert.equal(r.channelPostAttempted, false);
  assert.equal(r.deliver, false);
  assert.equal(r.messageTool, true);
  assert.deepEqual(r.toolsPresent, ['message', 'planka_get_card', 'sessions_send']);
  assert.deepEqual(r.toolsDenied, ['exec']);
  assert.ok(!JSON.stringify(r).includes('PROMPT_SECRET_PHRASE'));
  assert.equal((await fs.readdir(dir)).length, 0, 'the hub agent stamp is cleared');

  const agent = gw.requests.filter((f) => f.method === 'agent');
  assert.equal(agent.length, 1);
  assert.equal(agent[0].params.sessionKey, SALES);
  assert.equal(agent[0].params.deliver, false);
  assert.equal('disableMessageTool' in agent[0].params, false);
  assert.equal('model' in agent[0].params, false);
  assert.equal('tools' in agent[0].params, false);
  assert.equal('channel' in agent[0].params, false);
  assert.equal(agent[0].params.idempotencyKey, 'verify-turn-d-verify-aaaa');
  assert.match(agent[0].params.extraSystemPrompt, /Do not call the message tool/);
  assert.equal(
    gw.requests.some((f) => f.method === 'send'),
    false,
  );
  assert.equal(audits[0].event, 'sidecar.verify-turn.finished');
  assert.equal(audits[0].data.passed, true);
  assert.ok(!JSON.stringify(audits).includes('PROMPT_SECRET_PHRASE'));

  // U9: OpenClaw only delivers tool-events when connect caps include tool-events. Without that
  // cap the positive observation above would stay expectToolCalled=false despite real tool use.
  const turnConnect = gw.connects.find(
    (c) => Array.isArray(c.scopes) && c.scopes.includes('operator.write'),
  );
  assert.deepEqual(turnConnect.scopes, [...TURN_SCOPES]);
  assert.deepEqual(turnConnect.caps, [TOOL_EVENTS_CAP]);
  const readConnects = gw.connects.filter((c) => !c.scopes?.includes('operator.write'));
  assert.ok(readConnects.length >= 1);
  assert.ok(
    readConnects.every((c) => !('caps' in c)),
    'listSessions / tools.effective stay cap-less',
  );
});

test('tool-events are capability-gated: without connect caps the expected tool observation fails closed', async () => {
  const toolEvents = [
    { name: 'sessions_send', phase: 'start' },
    { name: 'sessions_send', phase: 'result', result: 'SESSIONS_SEND_OK' },
  ];
  const dir = await fs.mkdtemp(join(tmpdir(), 'verify-cap-'));
  const gw = new FakeGateway({
    agents: ['santiago-sales', 'main'],
    sessions: sessions(),
    toolsEffective: INVENTORY,
    toolEvents,
    runMs: 5,
  });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  // Same scopes and onEvent as verify-turn, but omit tool-events caps — mirrors pre-fix GatewayRpc.
  const observed = [];
  await rpc.session(
    async (call) => {
      await call(
        'agent',
        {
          message: 'x',
          agentId: 'santiago-sales',
          sessionKey: SALES,
          timeout: 5,
          deliver: false,
          idempotencyKey: 'cap-miss',
        },
        { expectFinal: true, timeoutMs: null },
      );
    },
    {
      scopes: [...TURN_SCOPES],
      lifetimeMs: 5000,
      onEvent: (frame) => {
        if (frame?.payload?.stream === 'tool') observed.push(frame.payload.data);
      },
    },
  );
  assert.equal('caps' in gw.connects[0], false);
  assert.deepEqual(observed, [], 'FakeGateway must not emit tool stream without tool-events cap');
  // And the real verify-turn path (which requests the cap) still observes the same fixture events.
  const verify = createVerifyTurn({
    gateway: { rpc },
    controlApi: null,
    state: { paused: false },
    runTurnCfg: { maxTimeoutSeconds: 600, graceSeconds: 0, maxReplyChars: 500 },
    stampDir: dir,
  });
  const r = await verify(
    directive({ correlationId: 'verify:22222222-2222-2222-2222-222222222222' }),
  );
  assert.equal(r.passed, true);
  assert.equal(r.expectToolCalled, true);
  assert.equal(r.expectToolReply, 'SESSIONS_SEND_OK');
});

test('a message tool call fails the check even when sessions_send was called', async () => {
  const { verify } = await setup({
    toolEvents: [
      { name: 'sessions_send', phase: 'result', result: 'SESSIONS_SEND_OK' },
      { name: 'message', phase: 'start' },
    ],
  });
  const r = await verify(directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.passed, false);
  assert.equal(r.channelPostAttempted, true);
  assert.equal(r.expectToolCalled, true);
});

test('a missing tool is reported from the channel inventory and the turn is not started', async () => {
  const { gw, verify } = await setup({
    toolsEffective: { groups: [{ tools: [{ name: 'planka_get_card' }, { name: 'message' }] }] },
  });
  const r = await verify(directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.passed, false);
  assert.equal(r.expectToolPresent, false);
  assert.equal(r.turnRan, false);
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
  assert.equal(gw.requests.filter((f) => f.method === 'tools.effective').length, 1);
});

test('no named channel session fails closed and names the missing capability', async () => {
  const { gw, verify } = await setup({
    sessions: [{ key: 'agent:santiago-sales:mattermost:dm:user1', displayName: 'pat' }],
  });
  const r = await verify(directive());
  assert.equal(r.__status, 'failed');
  assert.match(r.error, /hub ticket/);
  assert.match(r.error, /Do not ask a human to post/);
  assert.equal(r.passed, false);
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
  assert.equal(gw.requests.filter((f) => f.method === 'tools.effective').length, 0);
});

test('a live channel turn is not interrupted', async () => {
  const rows = sessions().map((row) => (row.key === SALES ? { ...row, hasActiveRun: true } : row));
  const { gw, verify } = await setup({ sessions: rows });
  const r = await verify(directive());
  assert.equal(r.__status, 'failed');
  assert.match(r.error, /live turn/);
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
});

test('the handler is wired and a paused tenant does not start a turn', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'verify-wire-'));
  const gw = new FakeGateway();
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const config = {
    stateDir: dir,
    tenantMetaPath: join(dir, 'none.json'),
    layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
    pod: { name: 'gw-1' },
    restart: { mode: 'signal', idleWaitSeconds: 1, gracePeriodSeconds: 1 },
    runTurn: { maxTimeoutSeconds: 600, graceSeconds: 0 },
  };
  const handlers = createHandlers({
    config,
    gateway: { rpc },
    kube: {},
    state: { paused: true },
    backup: null,
    controlApi: null,
  });
  assert.equal(typeof handlers['verify-turn'], 'function');
  const r = await handlers['verify-turn'](directive());
  assert.equal(r.__status, 'rejected');
  assert.match(r.error, /paused/);
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
});

test('full Teams conversation ids select the exact root, preserve ids and exclude other seats/surfaces', () => {
  const channel = '19:0123456789abcdef@thread.tacv2';
  const key = `agent:main:msteams:channel:${channel}`;
  const rows = [
    { key, updatedAt: 1 },
    { key: `${key}:thread:reply`, updatedAt: 10 },
    { key: `agent:other:msteams:channel:${channel}`, updatedAt: 20 },
    { key: `agent:main:msteams:dm:${channel}`, updatedAt: 30 },
  ];
  const selected = selectChannelSession(rows, { agent: 'main', surface: 'msteams', channel });
  assert.equal(selected.session.key, key);
  assert.deepEqual(selected.channelIds, [channel]);
  assert.equal(
    selectChannelSession(rows, { agent: 'main', surface: 'mattermost', channel }).session,
    null,
  );
  assert.equal(
    selectChannelSession(rows, {
      agent: 'main',
      surface: 'msteams',
      channel: '19:other@thread.tacv2',
    }).session,
    null,
  );
  assert.equal(
    selectChannelSession([{ key: `${key}:thread:reply` }], {
      agent: 'main',
      surface: 'msteams',
      channel,
    }).session.key,
    `${key}:thread:reply`,
  );
});

/** OpenClaw 2026.9.5 actualAgentToolResult shape (sanitized MCP/Pi tool result). */
function mcpToolResult(text, extra = {}) {
  return {
    content: [{ type: 'text', text }],
    details: { ignored: true, args: { path: '/secret' }, base64: 'AAAA' },
    ...extra,
  };
}

function toolFrame(data) {
  return { type: 'event', event: 'agent', payload: { stream: 'tool', data } };
}

test('OpenClaw MCP/Pi content[] text blocks feed expectToolReply; secrets redact; non-text stays none', async () => {
  const { verify, audits } = await setup({
    toolEvents: [
      { name: 'sessions_send', phase: 'start' },
      {
        name: 'sessions_send',
        phase: 'result',
        result: mcpToolResult('SESSIONS_SEND_OK Bearer sk-live-secret-value ghp_abcdefghij'),
      },
    ],
  });
  const r = await verify(directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.passed, true);
  assert.equal(r.expectToolCalled, true);
  assert.equal(
    r.expectToolReply,
    scrubText('SESSIONS_SEND_OK Bearer sk-live-secret-value ghp_abcdefghij'),
  );
  assert.match(r.expectToolReply, /SESSIONS_SEND_OK/);
  assert.match(r.expectToolReply, /Bearer \[redacted\]/);
  assert.ok(!r.expectToolReply.includes('sk-live-secret-value'));
  assert.ok(!r.expectToolReply.includes('ghp_abcdefghij'));
  assert.equal(r.channelPostAttempted, false);
  assert.equal(
    r.reply,
    '## REPORT progress\nrecovered',
    'final assistant reply is separate evidence, not a tool-reply fallback',
  );
  assert.ok(!JSON.stringify(audits).includes('sk-live-secret-value'));

  const okCall = toolCallFromEvent(
    toolFrame({
      name: 'sessions_send',
      phase: 'result',
      result: mcpToolResult('SESSIONS_SEND_OK'),
    }),
  );
  assert.equal(okCall.reply, 'SESSIONS_SEND_OK');
  assert.equal(okCall.ok, true);

  const errCall = toolCallFromEvent(
    toolFrame({
      name: 'control_api_request',
      phase: 'result',
      isError: true,
      result: mcpToolResult('upstream 500'),
    }),
  );
  assert.equal(errCall.ok, false);
  assert.equal(errCall.reply, 'upstream 500');

  assert.equal(
    toolCallFromEvent(
      toolFrame({
        name: 'read',
        phase: 'result',
        result: {
          content: [{ type: 'image', mimeType: 'image/png', data: 'iVBOR' }],
          details: { path: 'x' },
        },
      }),
    ).reply,
    undefined,
  );
  assert.equal(
    toolCallFromEvent(
      toolFrame({
        name: 'read',
        phase: 'result',
        result: { details: { text: 'nope' }, args: { path: '/etc' } },
      }),
    ).reply,
    undefined,
  );
  assert.equal(
    toolCallFromEvent(
      toolFrame({
        name: 'read',
        phase: 'result',
        result: { arbitrary: true, nested: { text: 'nope' } },
      }),
    ).reply,
    undefined,
  );
  assert.equal(
    toolCallFromEvent(
      toolFrame({
        name: 'read',
        phase: 'result',
        result: { content: 'not-an-array' },
      }),
    ).reply,
    undefined,
  );
  assert.equal(
    toolCallFromEvent(
      toolFrame({
        name: 'read',
        phase: 'result',
        result: { content: [{ type: 'text', text: 12 }, null, 'x', { type: 'text' }] },
      }),
    ).reply,
    undefined,
  );

  const huge = Array.from({ length: 40 }, (_, i) => ({
    type: 'text',
    text: `block-${i}-${'x'.repeat(200)}`,
  }));
  const capped = toolCallFromEvent(
    toolFrame({ name: 'read', phase: 'result', result: { content: huge } }),
  );
  assert.ok(capped.reply);
  assert.ok(capped.reply.length <= 500);
  assert.match(capped.reply, /^block-0-/);
  assert.ok(!capped.reply.includes('block-8-'), 'content[] walk stops after 8 entries');
});

test('MCP-shaped sessions_send still fails closed when the message tool is used', async () => {
  const { verify } = await setup({
    toolEvents: [
      { name: 'sessions_send', phase: 'result', result: mcpToolResult('SESSIONS_SEND_OK') },
      { name: 'message', phase: 'start' },
    ],
  });
  const r = await verify(directive());
  assert.equal(r.passed, false);
  assert.equal(r.channelPostAttempted, true);
  assert.equal(r.expectToolCalled, true);
  assert.equal(r.expectToolReply, 'SESSIONS_SEND_OK');
});

test('surface hub runs on a fresh hub-owned session without any channel session or external delivery context', async () => {
  const { gw, verify, audits, dir } = await setup({
    sessions: [],
    agents: ['main'],
    toolsEffective: {
      groups: [
        {
          tools: [
            { name: 'delegate_to_specialist' },
            { name: 'message' },
            { name: 'exec', deniedBySession: true },
          ],
        },
      ],
    },
    toolEvents: [
      { name: 'delegate_to_specialist', phase: 'start' },
      {
        name: 'delegate_to_specialist',
        phase: 'result',
        result: JSON.stringify({
          ok: true,
          mode: 'subagent',
          status: 'ok',
          specialist: 'outlook',
          runId: 'run-spec-1',
          fallback: true,
        }),
      },
    ],
  });

  const d = directive({
    agent: 'main',
    surface: 'hub',
    channel: 'hub',
    expectTool: 'delegate_to_specialist',
    message: 'PROMPT_SECRET_HUB call delegate_to_specialist for outlook',
  });
  const r = await verify(d);
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.passed, true);
  assert.equal(r.surface, 'hub');
  assert.equal(r.channel, 'hub');
  assert.equal(r.toolPolicySource, 'hub-session');
  assert.equal(r.sessionKey, 'agent:main:verify:d-verify-aaaa');
  assert.equal(r.expectToolPresent, true);
  assert.equal(r.expectToolCalled, true);
  assert.match(r.expectToolReply, /"runId":"run-spec-1"/);
  assert.equal(r.channelPostAttempted, false);
  assert.equal(r.deliver, false);
  assert.equal(r.messageTool, true);
  assert.deepEqual(r.toolsPresent, ['delegate_to_specialist', 'message']);
  assert.deepEqual(r.toolsDenied, ['exec']);
  assert.ok(!JSON.stringify(r).includes('PROMPT_SECRET_HUB'));
  assert.equal((await fs.readdir(dir)).length, 0, 'the hub agent stamp is cleared');

  assert.equal(
    gw.requests.filter((f) => f.method === 'sessions.list').length,
    0,
    'hub surface does not require listing channel sessions',
  );
  const agent = gw.requests.filter((f) => f.method === 'agent');
  assert.equal(agent.length, 1);
  assert.equal(agent[0].params.sessionKey, 'agent:main:verify:d-verify-aaaa');
  assert.equal(agent[0].params.deliver, false);
  assert.equal('channel' in agent[0].params, false);
  assert.equal('deliveryContext' in agent[0].params, false);
  assert.equal('model' in agent[0].params, false);
  assert.equal('tools' in agent[0].params, false);
  assert.equal('disableMessageTool' in agent[0].params, false);
  assert.match(agent[0].params.extraSystemPrompt, /hub-owned session/);
  assert.match(agent[0].params.extraSystemPrompt, /Do not call the message tool/);

  assert.equal(audits[0].event, 'sidecar.verify-turn.finished');
  assert.equal(audits[0].data.surface, 'hub');
  assert.equal(audits[0].data.toolPolicySource, 'hub-session');
  assert.equal(audits[0].data.passed, true);
});

test('surface hub reads tools.effective post-turn when the fresh hub session does not exist yet', async () => {
  let effectiveCalls = 0;
  let agentRan = false;
  const { gw, verify } = await setup({
    sessions: [],
    agents: ['main'],
    toolsEffective: () => {
      effectiveCalls += 1;
      if (!agentRan) {
        return {
          error: {
            code: 'INVALID_REQUEST',
            message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
          },
        };
      }
      return {
        groups: [{ tools: [{ name: 'delegate_to_specialist' }, { name: 'message' }] }],
      };
    },
    toolEvents: [
      { name: 'delegate_to_specialist', phase: 'start' },
      { name: 'delegate_to_specialist', phase: 'result', result: '{"ok":true,"status":"ok"}' },
    ],
  });
  gw.onAgent = () => {
    agentRan = true;
  };

  const r = await verify(
    directive({
      agent: 'main',
      surface: 'hub',
      channel: 'hub',
      expectTool: 'delegate_to_specialist',
    }),
  );
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(effectiveCalls, 2);
  assert.equal(r.turnRan, true);
  assert.equal(r.toolPolicySource, 'hub-session');
  assert.equal(r.expectToolPresent, true);
  assert.equal(r.expectToolCalled, true);
  assert.equal(r.passed, true);
  assert.deepEqual(r.toolsPresent, ['delegate_to_specialist', 'message']);
});

test('surface hub fails closed on zero tool calls, message tool calls, and policy RPC errors', async () => {
  // Zero tool calls with expectTool set.
  {
    const { verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: {
        groups: [{ tools: [{ name: 'delegate_to_specialist' }, { name: 'message' }] }],
      },
      toolEvents: [],
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'delegate_to_specialist',
      }),
    );
    assert.equal(r.__status, undefined, JSON.stringify(r));
    assert.equal(r.turnRan, true);
    assert.equal(r.expectToolPresent, true);
    assert.equal(r.expectToolCalled, false);
    assert.equal(r.passed, false);
  }

  // Zero tool calls without expectTool still reports passed: false.
  {
    const { verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: {
        groups: [{ tools: [{ name: 'delegate_to_specialist' }, { name: 'message' }] }],
      },
      toolEvents: [],
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: null,
      }),
    );
    assert.equal(r.__status, undefined, JSON.stringify(r));
    assert.equal(r.turnRan, true);
    assert.equal(r.passed, false);
    assert.deepEqual(r.toolCalls, []);
  }

  // Non-missing-session RPC error from tools.effective fails closed without starting a turn.
  {
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => ({ error: { code: 'UNAVAILABLE', message: 'gateway overloaded' } }),
      toolEvents: [{ name: 'delegate_to_specialist', phase: 'result', result: 'ok' }],
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'delegate_to_specialist',
      }),
    );
    assert.equal(r.__status, 'failed');
    assert.equal(r.toolPolicySource, 'hub-session');
    assert.equal(r.turnRan, false);
    assert.equal(r.passed, false);
    assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
  }

  // Missing expectTool on pre-turn tools.effective skips the turn.
  {
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: { groups: [{ tools: [{ name: 'message' }] }] },
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'delegate_to_specialist',
      }),
    );
    assert.equal(r.__status, undefined, JSON.stringify(r));
    assert.equal(r.passed, false);
    assert.equal(r.expectToolPresent, false);
    assert.equal(r.turnRan, false);
    assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
  }

  // Calling the message tool fails the hub verify turn.
  {
    const { verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: {
        groups: [{ tools: [{ name: 'delegate_to_specialist' }, { name: 'message' }] }],
      },
      toolEvents: [
        { name: 'delegate_to_specialist', phase: 'result', result: '{"ok":true}' },
        { name: 'message', phase: 'start' },
      ],
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'delegate_to_specialist',
      }),
    );
    assert.equal(r.passed, false);
    assert.equal(r.channelPostAttempted, true);
    assert.equal(r.expectToolCalled, true);
  }

  // Post-turn tools.effective failure on a fresh hub session fails closed while keeping toolCalls.
  {
    const { verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => ({
        error: {
          code: 'INVALID_REQUEST',
          message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
        },
      }),
      toolEvents: [{ name: 'delegate_to_specialist', phase: 'result', result: '{"ok":true}' }],
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'delegate_to_specialist',
      }),
    );
    assert.equal(r.__status, 'failed');
    assert.equal(r.turnRan, true);
    assert.equal(r.passed, false);
    assert.equal(r.expectToolPresent, false);
    assert.equal(r.expectToolCalled, true);
    assert.equal(r.expectToolSucceeded, true);
    assert.equal(r.inventoryStatus, 'unreadable');
    assert.equal(r.inventoryIncomplete, false);
    assert.equal(r.toolCalls.length, 1);
  }
});

test('surface hub treats post-turn provider-only omission after verified tool success as incomplete inventory (#2797)', async () => {
  let effectiveCalls = 0;
  let agentRan = false;
  const { gw, verify, audits } = await setup({
    sessions: [],
    agents: ['main'],
    toolsEffective: () => {
      effectiveCalls += 1;
      if (!agentRan) {
        return {
          error: {
            code: 'INVALID_REQUEST',
            message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
          },
        };
      }
      // Provider-only inventory omits synthetic_plugin_write with no explicit denials.
      return {
        groups: [{ tools: [{ name: 'message' }, { name: 'read' }, { name: 'sessions_send' }] }],
      };
    },
    toolEvents: [
      { name: 'synthetic_plugin_write', phase: 'start' },
      {
        name: 'synthetic_plugin_write',
        phase: 'result',
        result: mcpToolResult('{"httpStatus":201,"ok":true,"id":"handoff-42"}'),
      },
    ],
  });
  gw.onAgent = () => {
    agentRan = true;
  };

  const r = await verify(
    directive({
      agent: 'main',
      surface: 'hub',
      channel: 'hub',
      expectTool: 'synthetic_plugin_write',
      message: 'Call synthetic_plugin_write once.',
    }),
  );
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(effectiveCalls, 2);
  assert.equal(r.passed, true);
  assert.equal(r.turnRan, true);
  assert.equal(r.toolPolicySource, 'hub-session');
  assert.equal(r.expectToolPresent, false);
  assert.equal(r.expectToolDenied, false);
  assert.equal(r.expectToolCalled, true);
  assert.equal(r.expectToolSucceeded, true);
  assert.match(r.expectToolReply, /"httpStatus":201/);
  assert.equal(r.inventoryStatus, 'incomplete');
  assert.equal(r.inventoryIncomplete, true);
  assert.deepEqual(r.inventoryOmittedExecutedTools, ['synthetic_plugin_write']);
  assert.equal(r.channelPostAttempted, false);
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 1, 'no automatic retry');

  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, 'sidecar.verify-turn.finished');
  assert.equal(audits[0].data.passed, true);
  assert.equal(audits[0].data.expectToolPresent, false);
  assert.equal(audits[0].data.expectToolDenied, false);
  assert.equal(audits[0].data.expectToolCalled, true);
  assert.equal(audits[0].data.expectToolSucceeded, true);
  assert.equal(audits[0].data.inventoryStatus, 'incomplete');
  assert.equal(audits[0].data.inventoryIncomplete, true);
});

test('surface hub post-turn omission still enforces denials, tool errors, no-delivery, zero calls, and non-ok turns (#2797)', async () => {
  // Explicit denial always fails closed even when tool events report success.
  {
    let agentRan = false;
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => {
        if (!agentRan) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
            },
          };
        }
        return {
          groups: [
            {
              tools: [
                { name: 'message' },
                { name: 'synthetic_plugin_write', deniedBySession: true },
              ],
            },
          ],
        };
      },
      toolEvents: [
        { name: 'synthetic_plugin_write', phase: 'start' },
        {
          name: 'synthetic_plugin_write',
          phase: 'result',
          result: mcpToolResult('{"httpStatus":201,"ok":true}'),
        },
      ],
    });
    gw.onAgent = () => {
      agentRan = true;
    };
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.passed, false);
    assert.equal(r.expectToolPresent, false);
    assert.equal(r.expectToolDenied, true);
    assert.equal(r.inventoryStatus, 'denied');
    assert.equal(r.inventoryIncomplete, false);
    assert.equal(r.expectToolCalled, true);
    assert.equal(r.expectToolSucceeded, true);
  }

  // Errored call on omitted tool fails closed.
  {
    let agentRan = false;
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => {
        if (!agentRan) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
            },
          };
        }
        return { groups: [{ tools: [{ name: 'message' }, { name: 'read' }] }] };
      },
      toolEvents: [
        { name: 'synthetic_plugin_write', phase: 'start' },
        {
          name: 'synthetic_plugin_write',
          phase: 'result',
          isError: true,
          result: mcpToolResult('403 forbidden'),
        },
      ],
    });
    gw.onAgent = () => {
      agentRan = true;
    };
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.passed, false);
    assert.equal(r.expectToolCalled, true);
    assert.equal(r.expectToolSucceeded, false);
    assert.equal(r.expectToolReply, '403 forbidden');
    assert.equal(r.inventoryStatus, 'missing');
    assert.equal(r.inventoryIncomplete, false);
  }

  // Incomplete call (start without result) on omitted tool fails closed.
  {
    let agentRan = false;
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => {
        if (!agentRan) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
            },
          };
        }
        return { groups: [{ tools: [{ name: 'message' }, { name: 'read' }] }] };
      },
      toolEvents: [{ name: 'synthetic_plugin_write', phase: 'start' }],
    });
    gw.onAgent = () => {
      agentRan = true;
    };
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.passed, false);
    assert.equal(r.expectToolCalled, true);
    assert.equal(r.expectToolSucceeded, false);
    assert.equal(r.inventoryStatus, 'missing');
    assert.equal(r.inventoryIncomplete, false);
  }

  // No-delivery check still fails closed even when omitted tool succeeded.
  {
    let agentRan = false;
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => {
        if (!agentRan) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
            },
          };
        }
        return { groups: [{ tools: [{ name: 'message' }, { name: 'read' }] }] };
      },
      toolEvents: [
        {
          name: 'synthetic_plugin_write',
          phase: 'result',
          result: mcpToolResult('{"httpStatus":201,"ok":true}'),
        },
        { name: 'message', phase: 'start' },
      ],
    });
    gw.onAgent = () => {
      agentRan = true;
    };
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.passed, false);
    assert.equal(r.channelPostAttempted, true);
    assert.equal(r.expectToolCalled, true);
    assert.equal(r.expectToolSucceeded, true);
    assert.equal(r.inventoryStatus, 'incomplete');
    assert.equal(r.inventoryIncomplete, true);
    assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 1);
  }

  // Zero tool calls still fails closed when post-turn inventory omits expectTool.
  {
    let agentRan = false;
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => {
        if (!agentRan) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
            },
          };
        }
        return { groups: [{ tools: [{ name: 'message' }, { name: 'read' }] }] };
      },
      toolEvents: [],
    });
    gw.onAgent = () => {
      agentRan = true;
    };
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.passed, false);
    assert.equal(r.expectToolPresent, false);
    assert.equal(r.expectToolDenied, false);
    assert.equal(r.expectToolCalled, false);
    assert.equal(r.expectToolSucceeded, false);
    assert.equal(r.inventoryStatus, 'missing');
    assert.equal(r.inventoryIncomplete, false);
    assert.deepEqual(r.toolCalls, []);
  }

  // Non-ok turn status still surfaces execution evidence and does not retry.
  {
    let agentRan = false;
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => {
        if (!agentRan) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
            },
          };
        }
        return { groups: [{ tools: [{ name: 'message' }, { name: 'read' }] }] };
      },
      toolEvents: [
        { name: 'synthetic_plugin_write', phase: 'start' },
        {
          name: 'synthetic_plugin_write',
          phase: 'result',
          result: mcpToolResult('{"httpStatus":201,"ok":true}'),
        },
      ],
    });
    gw.onAgent = () => {
      agentRan = true;
    };
    gw.final = () => ({
      status: 'error',
      summary: 'model failure',
      result: { payloads: [], meta: {} },
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.__status, 'failed');
    assert.equal(r.passed, false);
    assert.equal(r.expectToolCalled, true);
    assert.equal(r.expectToolSucceeded, true);
    assert.match(r.expectToolReply, /"httpStatus":201/);
    assert.equal(r.inventoryStatus, 'incomplete');
    assert.equal(r.inventoryIncomplete, true);
    assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 1);
  }
});

test('pre-turn inventory distinguishes denied, missing, and incomplete MCP notice without starting a turn (#2797)', async () => {
  // Denied.
  {
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: {
        groups: [
          {
            tools: [{ name: 'message' }, { name: 'synthetic_plugin_write', deniedBySession: true }],
          },
        ],
      },
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.turnRan, false);
    assert.equal(r.passed, false);
    assert.equal(r.expectToolPresent, false);
    assert.equal(r.expectToolDenied, true);
    assert.equal(r.expectToolCalled, false);
    assert.equal(r.expectToolSucceeded, false);
    assert.equal(r.inventoryStatus, 'denied');
    assert.equal(r.inventoryIncomplete, false);
    assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
  }

  // Missing, no notices.
  {
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: {
        groups: [{ tools: [{ name: 'message' }] }],
      },
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.turnRan, false);
    assert.equal(r.passed, false);
    assert.equal(r.expectToolPresent, false);
    assert.equal(r.expectToolDenied, false);
    assert.equal(r.inventoryStatus, 'missing');
    assert.equal(r.inventoryIncomplete, false);
    assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
  }

  // Absent with MCP incomplete notice.
  {
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: {
        groups: [{ tools: [{ name: 'message' }] }],
        notices: [{ id: 'mcp-not-yet-listed' }],
      },
    });
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'synthetic_plugin_write',
      }),
    );
    assert.equal(r.turnRan, false);
    assert.equal(r.passed, false);
    assert.equal(r.expectToolPresent, false);
    assert.equal(r.expectToolDenied, false);
    assert.equal(r.inventoryStatus, 'incomplete');
    assert.equal(r.inventoryIncomplete, true);
    assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0);
  }
});

test('sessions_send status=error on a present tool fails closed and strips message content and session ids (#2797)', async () => {
  const { gw, verify, audits } = await setup({
    toolEvents: [
      { name: 'sessions_send', phase: 'start' },
      {
        name: 'sessions_send',
        phase: 'result',
        result: mcpToolResult(
          JSON.stringify({
            runId: 'r-err',
            status: 'error',
            error: 'No session found for agent:engineering:private:123',
            sessionKey: 'agent:engineering:private:123',
            sessionId: 'sid-secret-1',
            message: 'PRIVATE_DELEGATION_MSG',
          }),
        ),
      },
    ],
  });
  gw.final = () => ({
    status: 'ok',
    summary: 'completed',
    result: {
      payloads: [{ text: 'HOLD', mediaUrl: null }],
      meta: { durationMs: 12, agentMeta: { usage: { input: 10, output: 5 } } },
    },
  });

  const r = await verify(
    directive({
      expectTool: 'sessions_send',
      expectTarget: 'engineering',
      expectReply: 'AUDIT-PHRASE-1',
    }),
  );
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.passed, false);
  assert.equal(r.toolDiscoveryPassed, true);
  assert.equal(r.expectToolPresent, true);
  assert.equal(r.expectToolCalled, true);
  assert.equal(r.expectToolOutcome, 'error');
  assert.equal(r.expectToolSucceeded, false);
  assert.equal(r.expectTarget, 'engineering');
  assert.equal(r.expectTargetMatched, false);
  assert.equal(r.expectReplyMatched, false);
  assert.equal(r.operationalPassed, false);
  assert.equal(r.channelPostAttempted, false);

  const resultJson = JSON.stringify(r);
  const auditJson = JSON.stringify(audits);
  for (const secret of [
    'PRIVATE_DELEGATION_MSG',
    'agent:engineering:private:123',
    'sid-secret-1',
    'AUDIT-PHRASE-1',
  ]) {
    assert.ok(!resultJson.includes(secret), `result must omit ${secret}`);
    assert.ok(!auditJson.includes(secret), `audit must omit ${secret}`);
  }
});

test('rejected, pending, timeout, ambiguous, start-only, and isError tool results fail closed (#2797)', async () => {
  const cases = [
    {
      label: 'rejected status',
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(JSON.stringify({ status: 'rejected', error: 'policy denied' })),
        },
      ],
      expectOutcome: 'rejected',
    },
    {
      label: 'accepted queued pending delivery',
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(
            JSON.stringify({
              status: 'accepted',
              targetDisposition: 'queued',
              delivery: { status: 'pending', mode: 'announce' },
            }),
          ),
        },
      ],
      expectOutcome: 'pending',
    },
    {
      label: 'timeout status',
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(JSON.stringify({ status: 'timeout' })),
        },
      ],
      expectOutcome: 'pending',
    },
    {
      label: 'unknown status',
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(JSON.stringify({ status: 'unknown' })),
        },
      ],
      expectOutcome: 'ambiguous',
    },
    {
      label: 'sessions_send empty reply',
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(JSON.stringify({ status: 'ok', reply: '' })),
        },
      ],
      expectOutcome: 'ambiguous',
    },
    {
      label: 'sessions_send NO_REPLY sentinel',
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(JSON.stringify({ status: 'ok', reply: 'NO_REPLY' })),
        },
      ],
      expectOutcome: 'ambiguous',
    },
    {
      label: 'start phase without result',
      toolEvents: [{ name: 'sessions_send', phase: 'start' }],
      expectOutcome: 'pending',
    },
    {
      label: 'isError true',
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          isError: true,
          result: mcpToolResult('boom'),
        },
      ],
      expectOutcome: 'error',
    },
  ];

  for (const tc of cases) {
    const { verify } = await setup({ toolEvents: tc.toolEvents });
    const r = await verify(directive({ expectTool: 'sessions_send' }));
    assert.equal(r.passed, false, `${tc.label}: passed must be false`);
    assert.equal(r.toolDiscoveryPassed, true, `${tc.label}: discovery still passed`);
    assert.equal(r.expectToolPresent, true, `${tc.label}: tool present`);
    assert.equal(r.expectToolCalled, true, `${tc.label}: tool called`);
    assert.equal(r.expectToolSucceeded, false, `${tc.label}: succeeded must be false`);
    assert.equal(r.expectToolOutcome, tc.expectOutcome, `${tc.label}: outcome mismatch`);
    assert.equal(r.operationalPassed, false, `${tc.label}: operationalPassed must be false`);
    assert.equal(r.channelPostAttempted, false, `${tc.label}: no channel post`);
  }
});

test('sessions_send validates target and reply on a single successful call and protects receipt privacy (#2797)', async () => {
  // Control pass: matching target and reply, private fields stripped.
  {
    const { verify, audits } = await setup({
      toolEvents: [
        { name: 'sessions_send', phase: 'start' },
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(
            JSON.stringify({
              runId: 'r-ok',
              status: 'ok',
              reply: 'AUDIT-PHRASE-1',
              sessionKey: 'agent:engineering:private:999',
              sessionId: 'sid-999',
              message: 'PRIVATE_PROMPT_BODY',
            }),
          ),
        },
      ],
    });
    const r = await verify(
      directive({
        expectTool: 'sessions_send',
        expectTarget: 'engineering',
        expectReply: 'AUDIT-PHRASE-1',
      }),
    );
    assert.equal(r.passed, true);
    assert.equal(r.toolDiscoveryPassed, true);
    assert.equal(r.operationalPassed, true);
    assert.equal(r.expectToolOutcome, 'ok');
    assert.equal(r.expectToolSucceeded, true);
    assert.equal(r.expectTarget, 'engineering');
    assert.equal(r.expectTargetMatched, true);
    assert.equal(r.expectReplyMatched, true);
    assert.equal(r.channelPostAttempted, false);

    const resultJson = JSON.stringify(r);
    const auditJson = JSON.stringify(audits);
    for (const secret of ['PRIVATE_PROMPT_BODY', 'agent:engineering:private:999', 'sid-999']) {
      assert.ok(!resultJson.includes(secret), `result must omit ${secret}`);
      assert.ok(!auditJson.includes(secret), `audit must omit ${secret}`);
    }
    assert.ok(!auditJson.includes('AUDIT-PHRASE-1'), 'audit must omit expectReply phrase');
  }

  // Wrong target with matching reply fails closed.
  {
    const { verify } = await setup({
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(
            JSON.stringify({
              status: 'ok',
              reply: 'AUDIT-PHRASE-1',
              sessionKey: 'agent:reviewer:private:1',
            }),
          ),
        },
      ],
    });
    const r = await verify(
      directive({
        expectTool: 'sessions_send',
        expectTarget: 'engineering',
        expectReply: 'AUDIT-PHRASE-1',
      }),
    );
    assert.equal(r.expectToolSucceeded, true);
    assert.equal(r.expectTargetMatched, false);
    assert.equal(r.expectReplyMatched, true);
    assert.equal(r.operationalPassed, false);
    assert.equal(r.passed, false);
  }

  // Wrong reply with matching target fails closed.
  {
    const { verify } = await setup({
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(
            JSON.stringify({
              status: 'ok',
              reply: 'HOLD',
              sessionKey: 'agent:engineering:private:1',
            }),
          ),
        },
      ],
    });
    const r = await verify(
      directive({
        expectTool: 'sessions_send',
        expectTarget: 'engineering',
        expectReply: 'AUDIT-PHRASE-1',
      }),
    );
    assert.equal(r.expectToolSucceeded, true);
    assert.equal(r.expectTargetMatched, true);
    assert.equal(r.expectReplyMatched, false);
    assert.equal(r.operationalPassed, false);
    assert.equal(r.passed, false);
  }

  // Cross-call spoofing (one call hits reply, another hits target) fails closed.
  {
    const { verify } = await setup({
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(
            JSON.stringify({
              status: 'ok',
              reply: 'AUDIT-PHRASE-1',
              sessionKey: 'agent:reviewer:private:1',
            }),
          ),
        },
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(
            JSON.stringify({
              status: 'ok',
              reply: 'OTHER',
              sessionKey: 'agent:engineering:private:2',
            }),
          ),
        },
      ],
    });
    const r = await verify(
      directive({
        expectTool: 'sessions_send',
        expectTarget: 'engineering',
        expectReply: 'AUDIT-PHRASE-1',
      }),
    );
    assert.equal(r.operationalPassed, false);
    assert.equal(r.passed, false);
  }
});

test('both directions combined on fresh hub session with incomplete post-turn inventory (#2797)', async () => {
  // Omitted post-turn inventory + matching target & reply + ok outcome -> passes.
  {
    let agentRan = false;
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => {
        if (!agentRan) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
            },
          };
        }
        return { groups: [{ tools: [{ name: 'message' }, { name: 'read' }] }] };
      },
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(
            JSON.stringify({
              status: 'ok',
              reply: 'AUDIT-PHRASE-2',
              sessionKey: 'agent:engineering:private:2',
            }),
          ),
        },
      ],
    });
    gw.onAgent = () => {
      agentRan = true;
    };
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'sessions_send',
        expectTarget: 'engineering',
        expectReply: 'AUDIT-PHRASE-2',
      }),
    );
    assert.equal(r.inventoryStatus, 'incomplete');
    assert.equal(r.expectToolPresent, false);
    assert.equal(r.toolDiscoveryPassed, true);
    assert.equal(r.operationalPassed, true);
    assert.equal(r.passed, true);
  }

  // Omitted post-turn inventory + status=error -> fails closed.
  {
    let agentRan = false;
    const { gw, verify } = await setup({
      sessions: [],
      agents: ['main'],
      toolsEffective: () => {
        if (!agentRan) {
          return {
            error: {
              code: 'INVALID_REQUEST',
              message: 'unknown session key "agent:main:verify:d-verify-aaaa"',
            },
          };
        }
        return { groups: [{ tools: [{ name: 'message' }, { name: 'read' }] }] };
      },
      toolEvents: [
        {
          name: 'sessions_send',
          phase: 'result',
          result: mcpToolResult(JSON.stringify({ status: 'error', error: 'no target' })),
        },
      ],
    });
    gw.onAgent = () => {
      agentRan = true;
    };
    const r = await verify(
      directive({
        agent: 'main',
        surface: 'hub',
        channel: 'hub',
        expectTool: 'sessions_send',
      }),
    );
    assert.equal(r.passed, false);
    assert.equal(r.expectToolOutcome, 'error');
    assert.equal(r.expectToolSucceeded, false);
  }
});

test('expectTarget and expectReply reject missing expectTool, bad target, or multiline reply (#2797)', async () => {
  const { verify } = await setup();
  for (const params of [
    { expectTool: null, expectTarget: 'engineering' },
    { expectTool: null, expectReply: 'AUDIT-OK' },
    { expectTool: 'sessions_send', expectTarget: 'Bad Target!' },
    { expectTool: 'sessions_send', expectReply: 'line1\nline2' },
  ]) {
    const r = await verify(directive(params));
    assert.equal(r.__status, 'rejected', JSON.stringify(params));
  }
});
