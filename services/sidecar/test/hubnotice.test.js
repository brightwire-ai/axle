// hub-notice (PRD v0.3 H7 / D4, plan HA08): one plain-text note as the spoke's own bot through the gateway
// `send` RPC (OpenClaw 2026.9.5: { to, message, channel, idempotencyKey },
// method scope operator.write), against the in-process gateway double (test/fake_gateway.js).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MANIFEST } from '../src/directives.js';
import { GatewayRpc, MESSAGE_SCOPES } from '../src/gateway.js';
import { createHandlers } from '../src/handlers.js';
import { createHubNotice, sentMessageId } from '../src/hubnotice.js';
import { FakeGateway } from './fake_gateway.js';

const TARGET = 'conversation:19:abcDEF123@thread.tacv2';
const MESSAGE =
  'Hub request (hub admin casey@brightwire.ai via the assistant) to main: Check the sync.\nOutcome: Sync is healthy.';

function setup({ gw = new FakeGateway(), token = 'gw-token', paused = false, timeoutMs } = {}) {
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token,
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const state = { paused };
  const notice = createHubNotice({
    gateway: { rpc: rpc.enabled ? rpc : null },
    state,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  return { gw, notice, state };
}
const directive = (params = {}, id = 'd-hub-notice-0001') => ({
  id,
  type: 'hub-notice',
  reason: 'Teams hub notice',
  ticket: 'conv-1',
  requester: 'human:casey@brightwire.ai via cursor',
  params: {
    channel: 'msteams',
    target: TARGET,
    message: MESSAGE,
    correlationId: 'conversation:conv-1',
    ...params,
  },
});

test('hub-notice is in the sidecar manifest and has a handler', () => {
  assert.ok(MANIFEST.includes('hub-notice'));
  const handlers = createHandlers({
    config: { hubAgent: {} },
    gateway: { rpc: null },
    kube: {},
    state: { paused: false },
    backup: null,
  });
  assert.equal(typeof handlers['hub-notice'], 'function');
});

test('one gateway send on a write-scoped loopback session: channel, target, message, directive-scoped idempotency key', async () => {
  const { gw, notice } = setup();
  const r = await notice(directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(gw.connects.length, 1);
  const c = gw.connects[0];
  assert.deepEqual(
    { id: c.client.id, mode: c.client.mode, role: c.role },
    { id: 'gateway-client', mode: 'backend', role: 'operator' },
  );
  assert.deepEqual(c.scopes, [...MESSAGE_SCOPES]);
  assert.deepEqual(c.scopes, ['operator.write'], 'no operator.admin for a channel send');
  assert.equal(gw.messageActions.length, 1);
  assert.deepEqual(gw.messageActions[0], {
    to: TARGET,
    message: MESSAGE,
    channel: 'msteams',
    idempotencyKey: 'hub-notice-d-hub-notice-0001',
  });
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 0, 'no agent turn runs');
  assert.deepEqual(r, {
    posted: true,
    channel: 'msteams',
    target: TARGET,
    idempotencyKey: 'hub-notice-d-hub-notice-0001',
    transport: 'gateway-rpc',
    method: 'send',
    messageId: 'msg-1',
  });
});

test('a gateway refusal or a failed delivery is a failed directive with a clear error; nothing claims it posted', async () => {
  const refused = setup({
    gw: new FakeGateway({
      messageAction: () => ({
        error: { code: 'INVALID_REQUEST', message: 'unsupported channel: msteams' },
      }),
    }),
  });
  const r1 = await refused.notice(directive());
  assert.equal(r1.__status, 'failed');
  assert.equal(r1.posted, false);
  assert.equal(r1.target, TARGET);
  assert.match(r1.error, /gateway send INVALID_REQUEST: unsupported channel: msteams/);

  const undelivered = setup({
    gw: new FakeGateway({
      messageAction: () => ({ payload: { ok: false, error: 'conversation not found' } }),
    }),
  });
  const r2 = await undelivered.notice(directive());
  assert.equal(r2.__status, 'failed');
  assert.match(r2.error, /conversation not found/);

  const silent = setup({ gw: new FakeGateway({ messageAction: () => null }), timeoutMs: 50 });
  const r3 = await silent.notice(directive());
  assert.equal(r3.__status, 'failed');
  assert.match(r3.error, /timeout/);

  const badToken = setup({ gw: new FakeGateway({ token: 'other' }) });
  const r4 = await badToken.notice(directive());
  assert.equal(r4.__status, 'failed');
  assert.equal(badToken.gw.messageActions.length, 0);
});

test('bad params, a paused tenant or no gateway RPC are rejected before anything is sent', async () => {
  const { gw, notice, state } = setup();
  for (const params of [
    { channel: 'slack' },
    { target: '' },
    { target: 'conversation:19 abc' },
    { target: `conversation:${'a'.repeat(200)}` },
    { message: '  ' },
    { message: 'x'.repeat(2001) },
    { message: 'a\0b' },
  ]) {
    const r = await notice(directive(params));
    assert.equal(r.__status, 'rejected', JSON.stringify(params));
    assert.equal(r.posted, false);
  }
  state.paused = true;
  assert.match((await notice(directive())).error, /paused/);
  assert.equal(gw.connects.length + gw.messageActions.length, 0);

  const off = setup({ token: '' });
  const r = await off.notice(directive());
  assert.equal(r.__status, 'rejected');
  assert.match(r.error, /gateway rpc is not configured/);
});

test('message ids are read from the send payload shapes the gateway returns', () => {
  assert.equal(sentMessageId({ ok: true, messageId: 'm1' }), 'm1');
  assert.equal(sentMessageId({ result: { messageId: 'm2' } }), 'm2');
  assert.equal(sentMessageId({ results: [{ channel: 'msteams', messageId: 'm3' }] }), 'm3');
  assert.equal(sentMessageId({ messageIds: ['m4'] }), 'm4');
  assert.equal(sentMessageId({ receipt: { platformMessageIds: ['m5'] } }), 'm5');
  assert.equal(sentMessageId({ ok: true }), null);
  assert.equal(sentMessageId(null), null);
});
