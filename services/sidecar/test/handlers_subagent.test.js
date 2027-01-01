// Card-built sub-agent (section 4.4): one gateway agent turn, no sessions_spawn, spend from the child.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MANIFEST } from '../src/directives.js';
import { GatewayRpc } from '../src/gateway.js';
import { createHandlers, omitRunnerDispatch } from '../src/handlers.js';
import { FakeGateway } from './fake_gateway.js';

async function setup(gw) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'subagent-'));
  const config = {
    stateDir: dir,
    overlayDir: join(dir, 'overlay'),
    tenantMetaPath: join(dir, 'none.json'),
    layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
    pod: { name: 'gw-1' },
    restart: { mode: 'signal', idleWaitSeconds: 1, gracePeriodSeconds: 1 },
    runTurn: { maxTimeoutSeconds: 600, graceSeconds: 0 },
  };
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const handlers = createHandlers({
    config,
    gateway: { rpc },
    kube: {},
    state: { paused: false },
    backup: null,
    controlApi: { enabled: false },
  });
  return handlers;
}

// biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
const directive = (gw) => ({
  id: 'd-sub-1',
  type: 'run-subagent',
  reason: 'dispatched from card 15',
  ticket: '',
  requester: 'hub-agent:engineering',
  params: {
    runId: '11111111-1111-4111-8111-111111111111',
    agent: 'owner-persona',
    cardId: '15',
    task: '## BRIEF\nWrite the release note for the card.\n\n## BUDGET\nbudget_usd: 8\nrunner: subagent\n',
    timeoutSeconds: 120,
  },
});

test('run-subagent is on the sidecar manifest', () => {
  assert.ok(MANIFEST.includes('run-subagent'));
});

test('the child turn is the card task, does not deliver, and records the child cost', async () => {
  const gw = new FakeGateway({
    final: () => ({
      status: 'ok',
      summary: 'completed',
      result: { payloads: [{ text: 'done' }], meta: { agentMeta: { usage: { cost: 0.42 } } } },
    }),
  });
  const handlers = await setup(gw);
  const result = await handlers['run-subagent'](directive());
  assert.equal(result.status, 'succeeded');
  assert.equal(result.spendUsd, 0.42);
  assert.equal(result.cardId, '15');
  const agent = gw.requests.find((c) => c.method === 'agent');
  assert.ok(agent, 'gateway agent RPC');
  assert.match(agent.params.message, /## BRIEF/);
  assert.equal(agent.params.deliver, false);
  assert.equal(agent.params.disableMessageTool, true);
  assert.equal(agent.params.agentId, 'owner-persona');
  assert.equal(JSON.stringify(agent.params).includes('sessions_spawn'), false);
  assert.equal(agent.params.model, undefined);
  assert.equal(
    result.model,
    'agent',
    'no card tier: the seat chain, recorded as the run-turn sentinel',
  );
  assert.equal(result.modelTier, null);
  assert.equal(result.reply, 'done', 'the child reply is kept: no parent session receives it');
  assert.equal(result.omitted, undefined, 'flag off does not change the tool list');
});

test('F2: a child turn tool list omits runner dispatch', async () => {
  assert.deepEqual(
    omitRunnerDispatch([
      'planka_get_card',
      'runners_create',
      'POST /api/runners',
      'POST /api/tenants/hub/runners',
      'control_api_request',
    ]),
    ['planka_get_card', 'control_api_request'],
  );
  const gw = new FakeGateway({
    final: () => ({ status: 'ok', result: { payloads: [{ text: 'done' }] } }),
  });
  const dir = await fs.mkdtemp(join(tmpdir(), 'subagent-child-'));
  const overlayDir = join(dir, 'overlay');
  await fs.mkdir(overlayDir, { recursive: true });
  await fs.writeFile(
    join(overlayDir, 'agents.local.json5'),
    `{ entries: { "owner-persona": { tools: { allow: ["planka_get_card", "runners_create", "control_api_request"] } } } }\n`,
  );
  const config = {
    stateDir: dir,
    overlayDir,
    tenantMetaPath: join(dir, 'none.json'),
    layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
    pod: { name: 'gw-1' },
    restart: { mode: 'signal', idleWaitSeconds: 1, gracePeriodSeconds: 1 },
    runTurn: { maxTimeoutSeconds: 600, graceSeconds: 0 },
  };
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const childHandlers = createHandlers({
    config,
    gateway: { rpc },
    kube: {},
    state: { paused: false },
    backup: null,
    controlApi: { enabled: false },
  });
  const result = await childHandlers['run-subagent']({
    ...directive(),
    params: { ...directive().params, omitRunnerDispatch: true },
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.tools, ['control_api_request', 'planka_get_card']);
  assert.deepEqual(result.omitted, [
    'POST /api/runners',
    'POST /api/tenants/:slug/runners',
    'runners_create',
  ]);
  const agent = gw.requests.filter((c) => c.method === 'agent').at(-1);
  assert.match(agent.params.message, /Tools you may use: control_api_request, planka_get_card/);
  assert.doesNotMatch(agent.params.message, /runners_create/);
});

test('the kept child reply is bounded', async () => {
  const gw = new FakeGateway({
    final: () => ({ status: 'ok', result: { payloads: [{ text: 'x'.repeat(9000) }] } }),
  });
  const handlers = await setup(gw);
  const result = await handlers['run-subagent'](directive());
  assert.equal(result.reply.length, 4000);
});

test('a max card pins litellm/max; a model without a tier is rejected; an absent tier leaves the model unset', async () => {
  const gw = new FakeGateway({
    final: () => ({
      status: 'ok',
      result: { payloads: [{ text: 'done' }], meta: { agentMeta: { usage: { cost: 0.1 } } } },
    }),
  });
  const handlers = await setup(gw);
  const pinned = await handlers['run-subagent']({
    ...directive(),
    params: { ...directive().params, model: 'litellm/max', modelTier: 'max' },
  });
  assert.equal(pinned.status, 'succeeded');
  assert.equal(gw.requests.find((c) => c.method === 'agent').params.model, 'litellm/max');
  assert.equal(
    pinned.model,
    'litellm/max',
    'the directive result names the pinned model for the audit row',
  );
  assert.equal(pinned.modelTier, 'max');

  const bare = await handlers['run-subagent']({
    ...directive(),
    id: 'd-sub-2',
    params: { ...directive().params, model: 'litellm/max' },
  });
  assert.equal(bare.__status, 'rejected');
  assert.match(bare.error, /params.model requires params.modelTier/);

  const unknown = await handlers['run-subagent']({
    ...directive(),
    id: 'd-sub-3',
    params: { ...directive().params, modelTier: 'banana' },
  });
  assert.equal(unknown.__status, 'rejected');
  assert.match(unknown.error, /unknown model tier banana/);
});

test('a pull URL in the child reply is the report pr, including sha when the reply names one', async () => {
  const gw = new FakeGateway({
    final: () => ({
      status: 'ok',
      result: {
        payloads: [
          { text: 'Opened https://github.com/example-org/fleet/pull/8\nsha: abcdef1234567890' },
        ],
        meta: { agentMeta: { usage: { cost: 0.1 } } },
      },
    }),
  });
  const handlers = await setup(gw);
  const result = await handlers['run-subagent'](directive());
  assert.deepEqual(result.pr, {
    url: 'https://github.com/example-org/fleet/pull/8',
    number: 8,
    sha: 'abcdef1234567890',
  });
});

test('run-subagent aborts an active gateway turn when the directive is cancelled', async () => {
  const gw = new FakeGateway({
    runMs: 4000,
    final: () => ({ status: 'ok', result: { payloads: [{ text: 'late' }] } }),
  });
  const dir = await fs.mkdtemp(join(tmpdir(), 'subagent-cancel-'));
  const config = {
    stateDir: dir,
    overlayDir: join(dir, 'overlay'),
    tenantMetaPath: join(dir, 'none.json'),
    layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
    pod: { name: 'gw-1' },
    restart: { mode: 'signal', idleWaitSeconds: 1, gracePeriodSeconds: 1 },
    runTurn: { maxTimeoutSeconds: 600, graceSeconds: 0 },
  };
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  let reads = 0;
  const handlers = createHandlers({
    config,
    gateway: { rpc },
    kube: {},
    state: { paused: false },
    backup: null,
    controlApi: {
      enabled: true,
      async getDirective() {
        reads += 1;
        if (reads === 1) return { id: 'd-sub-1', status: 'running' };
        return {
          id: 'd-sub-1',
          status: 'failed',
          result: { cancelled: true },
          params: { cancelRequested: true },
        };
      },
    },
  });
  const result = await handlers['run-subagent'](directive());
  assert.equal(result.status, 'failed');
  assert.match(result.error, /cancelled/);
  assert.ok(gw.aborted.length >= 1, 'the active gateway turn is aborted');
});
