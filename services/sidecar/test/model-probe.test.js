// Subscription model probe (docs/plan/openai-subscription-model-probe-plan.md OP01): one bounded,
// tool-less, no-deliver turn through the gateway `agent` RPC on the provider's configured
// subscription model, over a stubbed gateway. Covers served / served-on-fallback / timeout (with
// abort) / idempotency / failure classification, that the turn's own bounds hold (separate session,
// exact model override, deliver false, no message tool, bounded timeout), and that no reply text,
// account email, URL, token or secret ever leaves the sidecar.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { GatewayRpc } from '../src/gateway.js';
import { createModelAuthLane, MODEL_AUTH_MANIFEST } from '../src/modelauth.js';
import {
  classifyFailureReason,
  classifyRpcFailure,
  ModelProbeRunner,
  PROBE_PROMPT,
  probeSessionKey,
  runModelProbe,
  sameModel,
  servingModelOf,
} from '../src/modelprobe.js';
import { FakeGateway } from './fake_gateway.js';

const EMAIL = 'casey.owner@example.com';
const URL = 'https://auth.openai.com/device?code=leak';
const TOKEN = 'sk-leak-token-value-tests-only';
const REPLY = '## REPORT progress\nrecovered';
const OPENAI = 'openai/gpt-5.6-sol';

const okFinal =
  (model, text = REPLY) =>
  () => ({
    status: 'ok',
    summary: 'completed',
    result: {
      payloads: [{ text }],
      meta: {
        durationMs: 9,
        agentMeta: {
          usage: { input: 10, output: 5 },
          ...(model ? { axleServed: { provider: String(model).split('/')[0], model } } : {}),
        },
      },
    },
  });

function rpcOf(gw) {
  return new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 1000,
  });
}

function captureLogs() {
  const lines = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    const s = String(chunk);
    if (s.startsWith('{"ts"')) {
      lines.push(s);
      return true;
    }
    return orig(chunk, ...rest);
  };
  return {
    lines,
    restore: () => {
      process.stdout.write = orig;
    },
  };
}

// Everything the probe touches that could carry gateway text or identity: the record, the directive
// result, the ConfigMap record, the audit payload and the logs.
function assertNothingLeaks(parts, { reply = true } = {}) {
  const text = parts.filter(Boolean).join('\n');
  for (const secret of [EMAIL, URL, 'auth.openai.com', TOKEN, 'leak'])
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  if (reply) assert.ok(!text.includes(REPLY), 'leaked reply text');
}

test('helpers: session key, serving model, model match, failure classification', () => {
  assert.equal(probeSessionKey('main', 'ma-0001-aaaa'), 'agent:main:model-auth-probe:ma-0001-aaaa');
  assert.throws(() => probeSessionKey('Main', 'x'), /agentId/);
  assert.throws(() => probeSessionKey('main', ''), /segment/);
  // The segment is sanitized to the gateway session-key charset.
  assert.equal(probeSessionKey('main', 'a/b c*d'), 'agent:main:model-auth-probe:abcd');
  assert.equal(
    servingModelOf({ meta: { agentMeta: { axleServed: { provider: 'openai', model: OPENAI } } } }),
    OPENAI,
  );
  assert.equal(servingModelOf({ meta: { agentMeta: { model: OPENAI } } }), null);
  assert.equal(
    servingModelOf({ meta: { agentMeta: { lastAssistant: { model: 'litellm/default' } } } }),
    null,
  );
  assert.equal(servingModelOf({ model: 'gpt-5.6-sol' }), null);
  assert.equal(servingModelOf({ result: { payloads: [{ text: 'ready' }] } }), null);
  assert.equal(sameModel(OPENAI, 'openai/gpt-5.6-sol'), true);
  assert.equal(sameModel(OPENAI, 'gpt-5.6-sol'), true);
  assert.equal(sameModel(OPENAI, 'openai/gpt-5.6-astra'), false);
  assert.equal(sameModel(OPENAI, 'litellm/default'), false);
  // The exact sentences the gateway patches classify (xai-usage-failover, subscription-quota-cooldown).
  assert.equal(classifyFailureReason('401 invalidated oauth token'), 'auth');
  assert.equal(classifyFailureReason('unauthorized: gateway token mismatch'), 'auth');
  assert.equal(
    classifyFailureReason('billing: payment required on the subscription plan'),
    'billing',
  );
  assert.equal(
    classifyFailureReason(
      "You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window. Upgrade to a Grok subscription to continue.",
    ),
    'rate_limit',
  );
  assert.equal(classifyFailureReason('rate limit exceeded (429 too many requests)'), 'rate_limit');
  assert.equal(classifyFailureReason('the run timed out'), 'timeout');
  assert.equal(classifyFailureReason('gateway exploded'), null);
  assert.equal(classifyRpcFailure({ code: 'AUTH', message: 'x' }), 'auth');
  assert.equal(classifyRpcFailure(new Error('gateway websocket closed')), 'rpc');
});

test('config: AXLE_MODEL_AUTH_PROBE_* defaults, overrides, bounds', () => {
  const base = {
    AXLE_TENANT_SLUG: 'canary',
    AXLE_CONTROL_API_URL: 'http://control-api.platform.svc:8080/',
  };
  const c = loadConfig(base).modelAuth.probe;
  assert.deepEqual(c, {
    enabled: false,
    timeoutSeconds: 120,
    minIntervalSeconds: 3600,
    validityHours: 12,
  });
  assert.equal(
    loadConfig({ ...base, AXLE_MODEL_AUTH_PROBE_ENABLED: 'true' }).modelAuth.probe.enabled,
    true,
  );
  const over = loadConfig({
    ...base,
    AXLE_MODEL_AUTH_PROBE_ENABLED: 'false',
    AXLE_MODEL_AUTH_PROBE_TIMEOUT_SECONDS: '60',
    AXLE_MODEL_AUTH_PROBE_MIN_INTERVAL_SECONDS: '7200',
    AXLE_MODEL_AUTH_PROBE_VALIDITY_HOURS: '24',
  }).modelAuth.probe;
  assert.deepEqual(over, {
    enabled: false,
    timeoutSeconds: 60,
    minIntervalSeconds: 7200,
    validityHours: 24,
  });
  // Clamped to the same bounds the chart schema enforces.
  assert.deepEqual(
    [
      loadConfig({ ...base, AXLE_MODEL_AUTH_PROBE_TIMEOUT_SECONDS: '5' }),
      loadConfig({ ...base, AXLE_MODEL_AUTH_PROBE_TIMEOUT_SECONDS: '9999' }),
    ].map((x) => x.modelAuth.probe.timeoutSeconds),
    [10, 600],
  );
  assert.equal(
    loadConfig({ ...base, AXLE_MODEL_AUTH_PROBE_MIN_INTERVAL_SECONDS: '1' }).modelAuth.probe
      .minIntervalSeconds,
    60,
  );
  assert.equal(
    loadConfig({ ...base, AXLE_MODEL_AUTH_PROBE_VALIDITY_HOURS: '0' }).modelAuth.probe
      .validityHours,
    1,
  );
  assert.throws(
    () => loadConfig({ ...base, AXLE_MODEL_AUTH_PROBE_TIMEOUT_SECONDS: 'soon' }),
    /integer/,
  );
});

test('served: fixed prompt, own session, exact model override, deliver false, no message tool, bounded timeout; no reply text in the record', async () => {
  const gw = new FakeGateway({ agents: ['main'], runMs: 5, final: okFinal(OPENAI) });
  const cap = captureLogs();
  let record;
  try {
    record = await runModelProbe({
      rpc: rpcOf(gw),
      agentId: 'main',
      model: OPENAI,
      segment: 'ma-0001-aaaa',
      timeoutSeconds: 30,
    });
  } finally {
    cap.restore();
  }
  assert.equal(record.outcome, 'served');
  assert.ok(Number.isFinite(record.latencyMs) && record.latencyMs >= 0);
  assert.ok(Date.parse(record.at));
  assert.equal(record.sessionKey, 'agent:main:model-auth-probe:ma-0001-aaaa');
  assert.equal(record.servedModel, OPENAI);
  assert.equal(record.runId, 'run-1');
  assertNothingLeaks([JSON.stringify(record), cap.lines.join('\n')]);
  // The turn the gateway actually received.
  const turn = gw.requests.find((f) => f.method === 'agent');
  assert.deepEqual(
    Object.fromEntries(Object.entries(turn.params).filter(([k]) => k !== 'idempotencyKey')),
    {
      message: PROBE_PROMPT,
      agentId: 'main',
      sessionKey: 'agent:main:model-auth-probe:ma-0001-aaaa',
      model: OPENAI,
      timeout: 30,
      deliver: false,
      disableMessageTool: true,
    },
  );
  assert.equal(turn.params.idempotencyKey, 'model-auth-probe-ma-0001-aaaa');
  assert.ok(
    gw.connects.every(
      (c) => c.scopes.includes('operator.admin') && c.scopes.includes('operator.write'),
    ),
    'a model override needs the admin scope',
  );
});

test('served-on-fallback: the turn completed but a different model served', async () => {
  const gw = new FakeGateway({ agents: ['main'], runMs: 5, final: okFinal('litellm/default') });
  const record = await runModelProbe({
    rpc: rpcOf(gw),
    agentId: 'main',
    model: OPENAI,
    segment: 'ma-0002-bbbb',
    timeoutSeconds: 30,
  });
  assert.equal(record.outcome, 'served-on-fallback');
  assert.equal(record.servedModel, 'litellm/default');
  // No axleServed stamp (unpatched or rolled-back gateway): unknown, never served.
  const bare = new FakeGateway({ agents: ['main'], runMs: 5, final: okFinal(null) });
  assert.equal(
    (
      await runModelProbe({
        rpc: rpcOf(bare),
        agentId: 'main',
        model: OPENAI,
        segment: 'ma-0003-cccc',
        timeoutSeconds: 30,
      })
    ).outcome,
    'unknown',
  );
});

test('timeout: the sidecar deadline aborts the run (chat.abort) and the outcome is failed:timeout', async () => {
  const gw = new FakeGateway({ agents: ['main'], runMs: 60_000, final: () => null }); // never finishes on its own
  const record = await runModelProbe({
    rpc: rpcOf(gw),
    agentId: 'main',
    model: OPENAI,
    segment: 'ma-0004-dddd',
    timeoutSeconds: 1,
    graceSeconds: 0.25,
  });
  assert.equal(record.outcome, 'failed:timeout');
  assert.equal(record.aborted, true);
  assert.equal(record.note, 'turn aborted at the deadline (1s + 0.25s grace)');
  assert.equal(gw.aborted.length, 1);
  assert.equal(gw.aborted[0].sessionKey, 'agent:main:model-auth-probe:ma-0004-dddd');
  assert.equal(gw.aborted[0].runId, 'run-1');
  // The gateway's own timeout status classifies the same way.
  const slow = new FakeGateway({
    agents: ['main'],
    runMs: 5,
    final: () => ({
      status: 'timeout',
      summary: 'aborted',
      stopReason: 'aborted',
      result: { payloads: [], meta: {} },
    }),
  });
  const timedOut = await runModelProbe({
    rpc: rpcOf(slow),
    agentId: 'main',
    model: OPENAI,
    segment: 'ma-0005-eeee',
    timeoutSeconds: 30,
  });
  assert.equal(timedOut.outcome, 'failed:timeout');
  assert.equal(timedOut.aborted, undefined);
});

test('idempotency: the same segment re-attaches to the in-flight run instead of starting a second turn', async () => {
  const gw = new FakeGateway({ agents: ['main'], runMs: 80, final: okFinal(OPENAI) });
  const rpc = rpcOf(gw);
  const [a, b] = await Promise.all([
    runModelProbe({
      rpc,
      agentId: 'main',
      model: OPENAI,
      segment: 'ma-0006-ffff',
      timeoutSeconds: 30,
    }),
    runModelProbe({
      rpc,
      agentId: 'main',
      model: OPENAI,
      segment: 'ma-0006-ffff',
      timeoutSeconds: 30,
    }),
  ]);
  // The owner of the final agent response sees axleServed. The duplicate only
  // gets agent.wait, which does not carry the stamp, so it stays unknown.
  assert.deepEqual([a.outcome, b.outcome].sort(), ['served', 'unknown']);
  assert.equal(gw.runs.size, 1, 'one turn started, not two');
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 2);
  assert.ok(
    gw.requests.some((f) => f.method === 'agent.wait'),
    'the duplicate awaited the in-flight run',
  );
});

test('failure classification and scrubbing: auth, billing, rate_limit, rpc; gateway text never echoed', async () => {
  const cases = [
    [
      {
        status: 'error',
        summary: `401 invalidated oauth token for ${EMAIL} at ${URL} bearer ${TOKEN}`,
        stopReason: 'error',
        result: { payloads: [], meta: {} },
      },
      'failed:auth',
    ],
    [
      {
        status: 'error',
        summary: `billing: payment required, card expired (${EMAIL})`,
        stopReason: 'error',
        result: { payloads: [], meta: {} },
      },
      'failed:billing',
    ],
    [
      {
        status: 'error',
        summary:
          "You've used all the included free usage for this model. Usage resets over a rolling window.",
        stopReason: 'error',
        result: { payloads: [], meta: {} },
      },
      'failed:rate_limit',
    ],
    [
      {
        status: 'error',
        summary: 'the provider rejected the turn',
        stopReason: 'error',
        result: { payloads: [], meta: {} },
      },
      'failed:rpc',
    ],
  ];
  for (const [final, outcome] of cases) {
    const gw = new FakeGateway({ agents: ['main'], runMs: 5, final: () => final });
    const cap = captureLogs();
    let record;
    try {
      record = await runModelProbe({
        rpc: rpcOf(gw),
        agentId: 'main',
        model: OPENAI,
        segment: 'ma-0007-gggg',
        timeoutSeconds: 30,
      });
    } finally {
      cap.restore();
    }
    assert.equal(record.outcome, outcome);
    assert.equal(record.note, undefined, 'no gateway text in the record');
    assertNothingLeaks([JSON.stringify(record), cap.lines.join('\n')]);
  }
  // A rejected RPC call classifies from the code and message, and echoes nothing of them.
  const gw = new FakeGateway({ agents: ['main'], runMs: 5, final: okFinal(OPENAI) });
  const rejected = await runModelProbe({
    rpc: rpcOf(gw),
    agentId: 'ghost',
    model: OPENAI,
    segment: 'ma-0008-hhhh',
    timeoutSeconds: 30,
  });
  assert.equal(rejected.outcome, 'failed:rpc');
  assert.equal(rejected.runId, null);
  assert.ok(
    !JSON.stringify(rejected).includes('unknown agent id'),
    'the gateway error message is not echoed',
  );
  // Not configured at all.
  const none = await runModelProbe({
    rpc: { enabled: false },
    agentId: 'main',
    model: OPENAI,
    segment: 'ma-0009-iiii',
    timeoutSeconds: 30,
  });
  assert.equal(none.outcome, 'failed:rpc');
  assert.equal(none.note, 'gateway rpc not configured');
  await assert.rejects(
    () =>
      runModelProbe({
        rpc: rpcOf(gw),
        agentId: 'main',
        model: OPENAI,
        segment: 'x',
        timeoutSeconds: 0,
      }),
    /positive/,
  );
});

test('ModelProbeRunner: records, bounds, and the automatic after-sign-in path (openai only)', async () => {
  const calls = [];
  let clock = 1_000_000;
  const rpc = {
    enabled: true,
    runTurn: async ({ params, waitMs }) => {
      calls.push({ params, waitMs });
      return {
        accepted: { runId: 'r-1', sessionKey: params.sessionKey, agentId: params.agentId },
        payload: {
          runId: 'r-1',
          status: 'ok',
          summary: 'completed',
          result: {
            payloads: [],
            meta: { agentMeta: { axleServed: { provider: 'openai', model: params.model } } },
          },
        },
      };
    },
  };
  const runner = new ModelProbeRunner({
    rpc,
    models: { openai: OPENAI, xai: 'xai/grok-4.7', litellm: 'litellm/default' },
    minIntervalSeconds: 3600,
    validityHours: 12,
    now: () => clock,
  });

  assert.equal(runner.enabled, true);
  assert.equal(runner.modelFor('openai'), OPENAI);
  assert.equal(runner.modelFor('litellm'), null, 'not a subscription family');
  assert.equal(runner.modelFor('xai'), 'xai/grok-4.7');
  assert.equal(runner.recordFor('openai'), null);

  // Trigger 1: right after a successful sign-in; a sidecar-minted segment.
  const first = await runner.afterLogin('openai', 'main');
  assert.equal(first.outcome, 'served');
  assert.match(first.sessionKey, /^agent:main:model-auth-probe:[0-9a-f-]{36}$/);
  assert.match(calls[0].params.idempotencyKey, /^model-auth-probe-[0-9a-f-]{36}$/);
  assert.equal(calls[0].waitMs, (120 + 30) * 1000, 'the default timeout + grace bound the wait');
  assert.deepEqual(runner.recordFor('openai'), {
    outcome: 'served',
    at: first.at,
    latencyMs: first.latencyMs,
    servedModel: OPENAI,
  });
  assert.equal(runner.freshServed('openai'), true);
  assert.equal(runner.withinMinInterval('openai'), true);

  // The min-interval floor and a fresh served record both skip the next auto probe; xAI never auto-probes.
  assert.equal(await runner.afterLogin('openai', 'main'), null);
  clock += 2 * 3600_000; // past minIntervalSeconds, record still fresh (validity 12h)
  assert.equal(await runner.afterLogin('openai', 'main'), null);
  clock += 11 * 3600_000; // record now stale too
  const second = await runner.afterLogin('openai', 'main');
  assert.equal(second.outcome, 'served');
  assert.equal(calls.length, 2);
  assert.equal(
    await runner.afterLogin('xai', 'main'),
    null,
    'the xAI rung keeps its tool-cap gate, no auto probe',
  );
  assert.equal(calls.length, 2);

  // An on-demand run with an explicit segment keeps the directive id as the idempotency segment.
  const onDemand = await runner.run('xai', { agentId: 'ops', segment: 'ma-0010-jjjj' });
  assert.equal(onDemand.outcome, 'served');
  assert.equal(onDemand.sessionKey, 'agent:ops:model-auth-probe:ma-0010-jjjj');
  assert.equal(calls.at(-1).params.model, 'xai/grok-4.7');
  // No model configured for the family / unknown provider: thrown before any turn.
  await assert.rejects(() => runner.run('litellm'), /unsupported provider/);
  await assert.rejects(() => runner.run('anthropic'), /unsupported provider/);
  const bare = new ModelProbeRunner({ rpc, models: { xai: 'grok-4.7' }, now: () => clock });
  await assert.rejects(() => bare.run('xai'), /no subscription model configured/);

  // Disabled (AXLE_MODEL_AUTH_PROBE_ENABLED=false) or no rpc: nothing runs.
  const off = new ModelProbeRunner({
    rpc,
    models: { openai: OPENAI },
    enabled: false,
    now: () => clock,
  });
  assert.equal(off.enabled, false);
  assert.equal(await off.afterLogin('openai', 'main'), null);
  const noRpc = new ModelProbeRunner({
    rpc: { enabled: false },
    models: { openai: OPENAI },
    now: () => clock,
  });
  assert.equal(noRpc.enabled, false);

  // The default agent comes from agents.list when the caller names none.
  const listRpc = {
    enabled: true,
    runTurn: rpc.runTurn,
    session: async (fn) => fn(async () => ({ defaultId: 'ops', agents: [{ id: 'ops' }] })),
  };
  const withDefault = new ModelProbeRunner({
    rpc: listRpc,
    models: { openai: OPENAI },
    now: () => clock,
  });
  const rec = await withDefault.run('openai', {});
  assert.equal(rec.sessionKey.startsWith('agent:ops:model-auth-probe:'), true);
});

// ---------------------------------------------------------------------------
// Lane registration (modelauth.js): the on-demand directive and the auto path after sign-in.

class ProbeLaneGateway extends FakeGateway {
  constructor({ script = [], status = null, ...rest } = {}) {
    super({ agents: ['main', 'ops'], runMs: 5, ...rest });
    this.script = script;
    this.statusByAgent = status || {
      main: {
        ts: 1,
        providers: [
          {
            provider: 'openai-codex',
            authProvider: 'openai',
            status: 'ok',
            profiles: [
              {
                profileId: `openai-codex:${EMAIL}`,
                type: 'oauth',
                status: 'ok',
                logoutSupported: true,
                email: EMAIL,
              },
            ],
          },
        ],
      },
    };
    this.login = null;
    this.wizardSteps = 0;
  }

  handle(ws, f) {
    const { id, method, params } = f;
    const admin = () => ws.scopes.includes('operator.admin');
    if (method === 'agents.list')
      return ws.res(id, true, {
        defaultId: 'main',
        mainKey: 'main',
        scope: 'per-sender',
        agents: [
          { id: 'main', model: { primary: OPENAI, fallbacks: ['litellm/default'] } },
          { id: 'ops', model: { primary: 'litellm/default' } },
        ],
      });
    if (method === 'models.authStatus')
      return ws.res(id, true, this.statusByAgent[params.agentId] || { ts: 1, providers: [] });
    if (method === 'models.authLogin') {
      if (!admin())
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: 'Provider login requires an administrator connection.',
        });
      this.login = { params, ws, idx: 0 };
      return ws.res(id, true, { sessionId: params.sessionId, done: false, status: 'running' });
    }
    if (method === 'wizard.next') {
      this.wizardSteps++;
      const item = this.login ? this.script[this.login.idx++] : undefined;
      if (!item) return ws.res(id, true, { done: true, status: 'done' });
      return ws.res(id, true, { done: false, step: item, status: 'running' });
    }
    if (method === 'wizard.cancel') return ws.res(id, true, { status: 'cancelled' });
    return super.handle(ws, f);
  }
}

class FakeKube {
  constructor(ann = {}) {
    this.cm = { metadata: { annotations: ann }, data: {} };
  }
  async getConfigMap() {
    return this.cm;
  }
  async patchConfigMap(_n, patch) {
    Object.assign(this.cm.metadata.annotations, patch.metadata?.annotations || {});
    Object.assign(this.cm.data, patch.data || {});
  }
}

class FakeControlApi {
  constructor() {
    this.enabled = true;
    this.progress = [];
    this.results = [];
    this.audits = [];
  }
  async postDirectiveProgress(id, progress) {
    this.progress.push({ id, progress });
    return { ok: true };
  }
  async postDirectiveResult(id, status, result) {
    this.results.push({ id, status, result });
  }
  async postAudit(event, data, subject) {
    this.audits.push({ event, data, subject });
  }
}

const laneCfg = {
  directivesConfigMap: 'axle-directives',
  directiveAnnotation: 'axle.dev/directive',
  resultAnnotation: 'axle.dev/directive-result',
  directivePollSeconds: 0,
  pod: { name: 'gw-1' },
  modelAuth: {
    enabled: true,
    directiveAnnotation: 'axle.dev/model-auth-directive',
    resultAnnotation: 'axle.dev/model-auth-directive-result',
    statusSeconds: 300,
    loginTimeoutSeconds: 900,
    autoChain: { models: { openai: OPENAI, xai: 'xai/grok-4.7' } },
    probe: { enabled: true, timeoutSeconds: 30, minIntervalSeconds: 3600, validityHours: 12 },
  },
};

const directive = (type, params, id = 'ma-0020-aaaa') =>
  JSON.stringify({
    id,
    type,
    reason: 'probe',
    ticket: '',
    requester: 'casey@brightwire.ai',
    params,
  });

function setupLane({
  gw,
  type = 'model-auth-probe',
  params = { provider: 'openai' },
  id = 'ma-0020-aaaa',
  probe = laneCfg.modelAuth.probe,
} = {}) {
  const api = new FakeControlApi();
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 1000,
  });
  const kube = new FakeKube({
    [laneCfg.modelAuth.directiveAnnotation]: directive(type, params, id),
  });
  const lane = createModelAuthLane({
    kube,
    controlApi: api,
    config: { ...laneCfg, modelAuth: { ...laneCfg.modelAuth, probe } },
    rpc,
    reporter: { tick: async () => ({}) },
    sleep: async () => {},
    handlerOptions: { annotationPollMs: 10, heartbeatMs: 10 },
  });
  return { api, kube, lane, rpc, gw };
}

test('lane: model-auth-probe is in the manifest and runs on demand with the configured model', async () => {
  assert.ok(MODEL_AUTH_MANIFEST.includes('model-auth-probe'));
  const gw = new ProbeLaneGateway({ final: okFinal(OPENAI) });
  const cap = captureLogs();
  const { api, kube, lane } = setupLane({ gw });
  let laneRecord;
  try {
    await lane.pollOnce();
    laneRecord = lane.history[0];
  } finally {
    cap.restore();
  }
  assert.equal(api.results[0].status, 'done');
  const r = api.results[0].result;
  assert.equal(r.provider, 'openai');
  assert.equal(r.outcome, 'served');
  assert.ok(Date.parse(r.at));
  assert.ok(Number.isFinite(r.latencyMs));
  assert.equal(r.servedModel, OPENAI);
  assert.equal(r.sessionKey, undefined, 'the session key stays internal');
  // The directive id is the idempotency segment; the turn ran in its own probe session.
  const turn = gw.requests.find((f) => f.method === 'agent');
  assert.equal(turn.params.idempotencyKey, 'model-auth-probe-ma-0020-aaaa');
  assert.equal(turn.params.sessionKey, 'agent:main:model-auth-probe:ma-0020-aaaa');
  assert.equal(turn.params.model, OPENAI);
  assert.equal(turn.params.agentId, 'main', 'no agentId named: the gateway default agent');
  assert.equal(turn.params.deliver, false);
  assert.equal(turn.params.disableMessageTool, true);
  assert.equal(turn.params.timeout, 30);
  // No reply text or identity in the ConfigMap record, the audit or the logs.
  assertNothingLeaks([
    JSON.stringify(kube.cm.data),
    JSON.stringify(kube.cm.metadata.annotations),
    JSON.stringify(api.audits),
    JSON.stringify(api.results),
    cap.lines.join('\n'),
  ]);
  assert.equal(laneRecord.status, 'done');
  assert.equal(laneRecord.result.outcome, 'served');
});

test('lane: invalid probe directives are rejected without a turn; a disabled probe fails cleanly', async () => {
  const bad = setupLane({ gw: new ProbeLaneGateway(), params: { provider: 'anthropic' } });
  await bad.lane.pollOnce();
  assert.equal(bad.api.results[0].status, 'rejected');
  assert.equal(bad.api.results[0].result.error, 'unsupported provider');
  const badAgent = setupLane({
    gw: new ProbeLaneGateway(),
    params: { provider: 'openai', agentId: 'Main!' },
  });
  await badAgent.lane.pollOnce();
  assert.equal(badAgent.api.results[0].status, 'rejected');
  const off = setupLane({
    gw: new ProbeLaneGateway(),
    probe: { ...laneCfg.modelAuth.probe, enabled: false },
  });
  await off.lane.pollOnce();
  assert.equal(off.api.results[0].status, 'failed');
  assert.equal(off.api.results[0].result.code, 'gateway-error');
  assert.match(off.api.results[0].result.error, /AXLE_MODEL_AUTH_PROBE_ENABLED/);
  for (const s of [bad, badAgent, off])
    assert.deepEqual(
      s.gw.requests.filter((f) => f.method === 'agent'),
      [],
      'no turn started',
    );
});

test('lane: a successful openai sign-in runs one probe (trigger 1) before the reporter tick; the min interval holds the second', async () => {
  const gw = new ProbeLaneGateway({ final: okFinal(OPENAI) });
  const api = new FakeControlApi();
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 1000,
  });
  const kube = new FakeKube({
    [laneCfg.modelAuth.directiveAnnotation]: directive(
      'model-auth-login',
      { agentId: 'main', authChoice: 'openai/openai-device-code' },
      'ma-0030-bbbb',
    ),
  });
  const ticks = [];
  const lane = createModelAuthLane({
    kube,
    controlApi: api,
    config: laneCfg,
    rpc,
    reporter: {
      tick: async () => {
        ticks.push(gw.requests.filter((f) => f.method === 'agent').length);
      },
    },
    sleep: async () => {},
    handlerOptions: { annotationPollMs: 10, heartbeatMs: 10 },
  });
  const cap = captureLogs();
  try {
    await lane.pollOnce();
  } finally {
    cap.restore();
  }
  assert.equal(api.results[0].status, 'done');
  assert.equal(api.results[0].result.provider, 'openai');
  const turns = gw.requests.filter((f) => f.method === 'agent');
  assert.equal(turns.length, 1, 'one probe turn after sign-in');
  assert.match(turns[0].params.sessionKey, /^agent:main:model-auth-probe:[0-9a-f-]{36}$/);
  assert.equal(turns[0].params.model, OPENAI);
  assert.deepEqual(ticks, [1], 'the probe ran before the reporter tick');
  // A second sign-in inside the min interval does not probe again.
  kube.cm.metadata.annotations[laneCfg.modelAuth.directiveAnnotation] = directive(
    'model-auth-login',
    { agentId: 'main', authChoice: 'openai/openai-device-code' },
    'ma-0031-cccc',
  );
  await lane.pollOnce();
  assert.equal(gw.requests.filter((f) => f.method === 'agent').length, 1);
  assert.equal(api.results.filter((r) => r.id === 'ma-0031-cccc')[0].status, 'done');
  // No reply text or identity left the sidecar through the probe: the ConfigMap record, the audit
  // and the logs stay clean. (The sign-in result endpoint keeps its accountEmail, unchanged login
  // behavior; the probe never sees or adds one.)
  assertNothingLeaks([
    JSON.stringify(kube.cm.data),
    JSON.stringify(api.audits),
    cap.lines.join('\n'),
  ]);
  assert.ok(!JSON.stringify(api.results).includes(REPLY), 'leaked reply text');
  // The probe log line carries the outcome and the session key only.
  assert.ok(
    cap.lines.some((l) => l.includes('"outcome":"served"') && l.includes('model-auth-probe')),
  );
});
