// Subscription model chains (MS10): the reconciler puts signed-in subscription models at the front of
// each eligible seat's chain and restores the seat's LiteLLM model on sign-out, through one overlay
// merge-patch while the gateway is idle. Fake OpenClaw gateway over the WebSocket RPC; agents.list is
// computed from the overlay file on disk, so a write is "reloaded" the way hybrid reload does it.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Gateway, GatewayRpc } from '../src/gateway.js';
import { parseJson5 } from '../src/json5.js';
import { ModelAuthReporter, readEnabledProviderPlugins } from '../src/modelauth.js';
import {
  chainShape,
  countEffectiveTools,
  deadProviders,
  ModelChainReconciler,
  mcpIncomplete,
  modelChainBusyReason,
  STATE_FILE,
  signedInProviders,
} from '../src/modelchain.js';
import { FakeGateway } from './fake_gateway.js';

const XAI = 'xai/grok-4.7';
const OPENAI = 'openai/gpt-5.6-sol';
const DEFAULTS = { primary: 'litellm/Auto', fallbacks: ['litellm/claude-opus-5-high'] };

const oauth = (provider, over = {}) => ({
  provider,
  authProvider: provider,
  status: 'ok',
  profiles: [
    { profileId: `${provider}:owner`, type: 'oauth', status: 'ok', logoutSupported: true, ...over },
  ],
});
const apiKeyOnly = (provider) => ({
  provider,
  authProvider: provider,
  status: 'static',
  profiles: [{ profileId: `${provider}:key`, type: 'api_key', status: 'static' }],
});

class ChainGateway extends FakeGateway {
  constructor({
    overlayDir,
    providers = [],
    toolCounts = {},
    sessionsByAgent = {},
    busy = false,
    activitySessions = null,
    runningTasks = 0,
    queuedTasks = 0,
    defaults = DEFAULTS,
  } = {}) {
    super({});
    this.defaults = defaults;
    this.overlayDir = overlayDir;
    this.providers = providers; // shared auth store: every seat sees main's sign-ins
    this.toolCounts = toolCounts;
    this.sessionsByAgent = sessionsByAgent;
    this.busy = busy;
    this.activitySessions = activitySessions;
    this.runningTasks = runningTasks;
    this.queuedTasks = queuedTasks;
    this.agentsListCalls = 0;
  }

  async entries() {
    try {
      return (
        parseJson5(await fs.readFile(join(this.overlayDir, 'agents.local.json5'), 'utf8'))
          .entries || {}
      );
    } catch {
      return {};
    }
  }

  effective(model) {
    const d = this.defaults;
    if (model === undefined) return { ...d };
    if (typeof model === 'string') return { primary: model, fallbacks: d.fallbacks };
    return {
      primary: model.primary,
      fallbacks: Array.isArray(model.fallbacks) ? model.fallbacks : d.fallbacks,
    };
  }

  handle(ws, f) {
    const { id, method, params } = f;
    if (method === 'agents.list') {
      this.agentsListCalls++;
      this.entries().then((e) =>
        ws.res(id, true, {
          defaultId: 'main',
          agents: Object.entries(e).map(([aid, entry]) => ({
            id: aid,
            model: this.effective(entry.model),
          })),
        }),
      );
      return undefined;
    }
    if (method === 'models.authStatus')
      return ws.res(id, true, {
        ts: 1,
        providers: [...this.providers, { provider: 'litellm', status: 'static', profiles: [] }],
      });
    if (method === 'sessions.list') {
      if (params?.agentId)
        return ws.res(id, true, {
          sessions: (this.sessionsByAgent[params.agentId] || []).map((key) => ({ key })),
        });
      const sessions =
        this.activitySessions ??
        (this.busy ? [{ key: 'agent:main:msteams:dm:x', hasActiveRun: true }] : []);
      return ws.res(id, true, { sessions });
    }
    if (method === 'status')
      return ws.res(id, true, {
        tasks: { byStatus: { running: this.runningTasks, queued: this.queuedTasks } },
      });
    if (method === 'tools.effective') {
      // toolCounts[agent]: a number for every session, or { sessionKey: number | 'cold' } (cold = MCP not listed yet).
      const spec = this.toolCounts[params.agentId] ?? 10;
      const per = typeof spec === 'object' ? spec[params.sessionKey] : spec;
      if (per === 'cold')
        return ws.res(id, true, {
          agentId: params.agentId,
          profile: 'full',
          groups: [
            {
              id: 'core',
              label: 'Built-in tools',
              source: 'core',
              tools: [{ id: 'read', source: 'core' }],
            },
          ],
          notices: [{ id: 'mcp-stale-catalog', severity: 'info', servers: ['planka'] }],
        });
      const n = per ?? 10;
      return ws.res(id, true, {
        agentId: params.agentId,
        profile: 'full',
        groups: [
          {
            id: 'mcp',
            label: 'MCP',
            source: 'mcp',
            tools: Array.from({ length: n }, (_, i) => ({
              id: `t${i}`,
              label: `t${i}`,
              description: '',
              rawDescription: '',
              source: 'mcp',
            })),
          },
        ],
      });
    }
    // Set `modelsList` on the gateway to answer models.list (capability report).
    if (method === 'models.list' && this.modelsList)
      return ws.res(id, true, { models: this.modelsList });
    // Set `pluginsList` on the gateway to answer plugins.list (capability report).
    if (method === 'plugins.list' && this.pluginsList)
      return ws.res(id, true, { plugins: this.pluginsList });
    return super.handle(ws, f);
  }
}

class FakeControlApi {
  constructor() {
    this.enabled = true;
    this.puts = [];
    this.audits = [];
    this.config = null;
  }
  async putModelAuthStatus(body) {
    this.puts.push(body);
  }
  async postAudit(event, data) {
    this.audits.push({ event, data });
  }
  async getModelAuthConfig() {
    return this.config;
  }
}

async function setup({
  entries,
  base = {},
  reconcilerOptions = {},
  defaults = DEFAULTS,
  ...gwOpts
}) {
  const dir = await mkdtemp(join(tmpdir(), 'ms10-'));
  const overlayDir = join(dir, 'overlay');
  const baseDir = join(dir, 'base');
  await fs.mkdir(overlayDir);
  await fs.mkdir(baseDir);
  await fs.writeFile(
    join(overlayDir, 'agents.local.json5'),
    `// seed\n${JSON.stringify({ entries }, null, 2)}\n`,
  );
  await fs.writeFile(
    join(baseDir, 'openclaw.json'),
    JSON.stringify({ agents: { ownership: 'explicit', defaults: { model: defaults } }, ...base }),
  );
  const gw = new ChainGateway({ overlayDir, defaults, ...gwOpts });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'openclaw gateway',
    rpc,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  const api = new FakeControlApi();
  const make = (over = {}) =>
    new ModelChainReconciler({
      rpc,
      gateway,
      controlApi: api,
      overlayDir,
      baseDir,
      idleWaitSeconds: 0,
      idlePollMs: 1,
      reloadWaitSeconds: 2,
      reloadPollMs: 5,
      dropAfterTicks: 1,
      toolMonitorSeconds: 0,
      sleep: async () => {},
      ...reconcilerOptions,
      ...over,
    });
  const chainer = make();
  const reporter = new ModelAuthReporter({ rpc, controlApi: api, chainer });
  const overlay = async () =>
    parseJson5(await fs.readFile(join(overlayDir, 'agents.local.json5'), 'utf8')).entries;
  const raw = () => fs.readFile(join(overlayDir, 'agents.local.json5'), 'utf8');
  return {
    dir,
    overlayDir,
    gw,
    rpc,
    api,
    chainer,
    reporter,
    overlay,
    raw,
    make,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function captureLogs() {
  const lines = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    const s = String(chunk);
    if (s.startsWith('{"ts"')) {
      lines.push(JSON.parse(s));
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

const SPOKE = {
  main: {
    name: 'Main',
    model: 'litellm/default',
    subagents: { allowAgents: ['ops'], model: 'litellm/default' },
    tools: { allow: ['read'] },
  },
  ops: { name: 'Ops', model: { primary: 'litellm/kimi-k3', fallbacks: ['litellm/default'] } },
  pinned: { name: 'Pinned', model: 'openai-codex/gpt-5.5' },
  bare: { name: 'Bare' },
};

test('helpers: signed-in rule, chain shape, tool count', () => {
  const now = 1_000;
  assert.deepEqual(
    [
      ...signedInProviders(
        { providers: [oauth('xai'), oauth('openai-codex', { status: 'expiring' })] },
        now,
      ),
    ].sort(),
    ['openai', 'xai'],
  );
  assert.equal(signedInProviders({ providers: [oauth('xai', { status: 'expired' })] }).size, 0);
  assert.equal(
    signedInProviders({ providers: [apiKeyOnly('xai')] }).size,
    0,
    'an API key is not a subscription sign-in',
  );
  assert.equal(
    signedInProviders({
      providers: [oauth('xai', { health: { disabledReason: 'auth_permanent' } })],
    }).size,
    0,
  );
  assert.equal(
    signedInProviders(
      { providers: [oauth('xai', { health: { disabledReason: 'auth', disabledUntil: now - 1 } })] },
      now,
    ).size,
    1,
    'an auth disable that ended counts again',
  );
  assert.equal(
    signedInProviders(
      {
        providers: [
          oauth('xai', {
            health: {
              cooldownUntil: now + 9e6,
              disabledReason: 'billing',
              disabledUntil: now + 9e6,
            },
          }),
        ],
      },
      now,
    ).size,
    1,
    'billing cooldown keeps the provider',
  );
  assert.deepEqual(chainShape([XAI, OPENAI, 'litellm/default'], [XAI, OPENAI]), {
    prefix: [XAI, OPENAI],
    tail: ['litellm/default'],
  });
  assert.equal(chainShape([XAI], [XAI, OPENAI]), null, 'a bare subscription pin is not ours');
  assert.equal(chainShape(['litellm/default', XAI], [XAI, OPENAI]), null);
  assert.equal(chainShape(['openai-codex/gpt-5.5', 'litellm/default'], [XAI, OPENAI]), null);
  assert.equal(
    countEffectiveTools({
      groups: [
        { tools: [{ id: 'a' }, { id: 'b', deniedBySession: true }] },
        { tools: [{ id: 'c' }] },
      ],
    }),
    2,
  );
});

test('sign-in puts the model at the front of every eligible seat in one write; pinned and bare-worker models untouched; PUT carries the new chain', async () => {
  const s = await setup({ entries: SPOKE, providers: [oauth('xai')] });
  const cap = captureLogs();
  try {
    await s.reporter.tick();
  } finally {
    cap.restore();
  }
  const e = await s.overlay();
  assert.deepEqual(
    e.main.model,
    { primary: XAI, fallbacks: ['litellm/default', 'litellm/claude-opus-5-high'] },
    'base keeps what the seat ran (inherited default fallbacks included)',
  );
  assert.deepEqual(e.ops.model, {
    primary: XAI,
    fallbacks: ['litellm/kimi-k3', 'litellm/default'],
  });
  assert.deepEqual(e.bare.model, {
    primary: XAI,
    fallbacks: ['litellm/Auto', 'litellm/claude-opus-5-high'],
  });
  assert.equal(e.pinned.model, 'openai-codex/gpt-5.5', 'a non-LiteLLM pin is never touched');
  assert.deepEqual(
    e.main.subagents,
    {
      allowAgents: ['ops'],
      model: { primary: XAI, fallbacks: ['litellm/default', 'litellm/claude-opus-5-high'] },
    },
    'a spawned agent inherits the subscription chain',
  );
  assert.deepEqual(e.main.tools, { allow: ['read'] });
  assert.equal(s.chainer.last.status, 'applied');
  const applied = cap.lines.filter((l) => l.msg === 'model-chain applied');
  assert.deepEqual(
    applied
      .filter((l) => l.key === 'model')
      .map((l) => l.agentId)
      .sort(),
    ['bare', 'main', 'ops'],
  );
  assert.deepEqual(
    applied.filter((l) => l.key === 'subagents.model').map((l) => l.agentId),
    ['main', 'ops', 'bare'],
  );
  for (const l of applied)
    assert.deepEqual(Object.keys(l).sort(), ['agentId', 'from', 'key', 'level', 'msg', 'to', 'ts']);
  assert.equal(
    s.api.audits.filter((a) => a.event === 'sidecar.model-chain.applied').length,
    1,
    'one apply, one audit',
  );
  const main = s.api.puts[0].agents.find((a) => a.agentId === 'main');
  assert.deepEqual(main.chain, [XAI, 'litellm/default', 'litellm/claude-opus-5-high']);
  await s.cleanup();
});

test('second provider: openai first gives [openai, base], then xai joins in front of it', async () => {
  const s = await setup({ entries: { ops: SPOKE.ops }, providers: [oauth('openai')] });
  await s.chainer.reconcile(await snap(s));
  assert.deepEqual((await s.overlay()).ops.model, {
    primary: OPENAI,
    fallbacks: ['litellm/kimi-k3', 'litellm/default'],
  });
  s.gw.providers = [oauth('openai'), oauth('xai')];
  await s.chainer.reconcile(await snap(s));
  assert.deepEqual((await s.overlay()).ops.model, {
    primary: XAI,
    fallbacks: [OPENAI, 'litellm/kimi-k3', 'litellm/default'],
  });
  await s.cleanup();
});

async function snap(s) {
  return s.rpc.session((call) => s.reporter.snapshot(call), {
    scopes: ['operator.admin'],
    lifetimeMs: 10_000,
  });
}

test('sign-out restores the exact base: string, object, and an absent model', async () => {
  const s = await setup({
    entries: { main: SPOKE.main, ops: SPOKE.ops, bare: SPOKE.bare },
    providers: [oauth('xai'), oauth('openai')],
  });
  await s.chainer.reconcile(await snap(s));
  assert.equal((await s.overlay()).main.model.primary, XAI);
  s.gw.providers = [];
  const r = await s.chainer.reconcile(await snap(s));
  assert.equal(r.status, 'applied');
  const e = await s.overlay();
  assert.equal(e.main.model, 'litellm/default');
  assert.deepEqual(e.ops.model, SPOKE.ops.model);
  assert.ok(!('model' in e.bare), 'a seat that inherited the default inherits it again');
  assert.equal(
    (await s.chainer.reconcile(await snap(s))).status,
    'noop',
    'restored state is stable',
  );
  await s.cleanup();
});

test('auth_permanent removes the provider; a billing cooldown does not (no write, no reload)', async () => {
  const s = await setup({
    entries: { ops: SPOKE.ops },
    providers: [oauth('xai'), oauth('openai')],
  });
  await s.chainer.reconcile(await snap(s));
  const before = await s.raw();
  s.gw.providers = [
    oauth('xai', {
      health: {
        cooldownUntil: Date.now() + 3_600_000,
        disabledUntil: Date.now() + 3_600_000,
        disabledReason: 'billing',
      },
    }),
    oauth('openai', {
      health: { cooldownUntil: Date.now() + 60_000, disabledReason: 'rate_limit' },
    }),
  ];
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  assert.equal(await s.raw(), before);
  s.gw.providers = [
    oauth('xai', { health: { disabledReason: 'auth_permanent' } }),
    oauth('openai'),
  ];
  await s.chainer.reconcile(await snap(s));
  assert.deepEqual((await s.overlay()).ops.model, {
    primary: OPENAI,
    fallbacks: ['litellm/kimi-k3', 'litellm/default'],
  });
  await s.cleanup();
});

test('xAI tool cap: a seat over the cap skips xai (openai still applies); a byProvider clamp or the unknown-count setting decide otherwise', async () => {
  const entries = {
    main: SPOKE.main,
    ops: SPOKE.ops,
    fresh: { name: 'Fresh', model: 'litellm/default' },
  };
  const sessionsByAgent = { main: ['agent:main:msteams:dm:a'], ops: ['agent:ops:main'] };
  const s = await setup({
    entries,
    providers: [oauth('xai'), oauth('openai')],
    toolCounts: { main: 120, ops: 351 },
    sessionsByAgent,
    reconcilerOptions: { xaiWhenToolsUnknown: 'exclude' },
  });
  await s.chainer.reconcile(await snap(s));
  const e = await s.overlay();
  assert.equal(e.main.model.primary, XAI);
  assert.deepEqual(
    e.ops.model,
    { primary: OPENAI, fallbacks: ['litellm/kimi-k3', 'litellm/default'] },
    '351 tools > 350: no xai',
  );
  assert.equal(e.fresh.model.primary, OPENAI, 'no session yet + exclude: no xai');
  const state = JSON.parse(await fs.readFile(join(s.overlayDir, STATE_FILE), 'utf8'));
  assert.equal(state.seats.ops.xaiTools.count, 351);
  assert.equal(state.seats.ops.xaiTools.allowed, false);
  await s.cleanup();

  const c = await setup({
    entries: { ops: SPOKE.ops },
    base: { tools: { byProvider: { [XAI]: { allow: ['read', 'web_fetch'] } } } },
    providers: [oauth('xai')],
    toolCounts: { ops: 900 },
    sessionsByAgent,
  });
  await c.chainer.reconcile(await snap(c));
  assert.equal((await c.overlay()).ops.model.primary, XAI, 'an operator clamp for xai keeps it');
  assert.ok(
    !c.gw.requests.some((r) => r.method === 'tools.effective'),
    'no count needed under a clamp',
  );
  await c.cleanup();
});

test('engineering and spawned agents inherit the subscription; a foreign spawn pin does not', async () => {
  const chain = { primary: XAI, fallbacks: [OPENAI, 'litellm/default'] };
  const entries = {
    main: {
      name: 'CI',
      model: chain,
      subagents: { allowAgents: ['engineering'], model: 'litellm/gemini-2.5-pro' },
    },
    engineering: { name: 'Eng', model: 'litellm/claude-opus-5-high', subagents: { model: chain } },
  };
  const s = await setup({
    entries,
    providers: [oauth('xai'), oauth('openai')],
    sessionsByAgent: { main: ['agent:main:main'], engineering: ['agent:engineering:main'] },
  });
  await s.reporter.tick();
  const e = await s.overlay();
  assert.deepEqual(e.main.model, chain, 'a planning seat keeps the subscription chain');
  assert.deepEqual(
    e.main.subagents.model,
    chain,
    'a spawned agent inherits the subscription instead of a foreign LiteLLM pin',
  );
  assert.deepEqual(e.main.subagents.allowAgents, ['engineering']);
  assert.deepEqual(e.engineering.model, {
    primary: XAI,
    fallbacks: [OPENAI, 'litellm/claude-opus-5-high'],
  });
  assert.deepEqual(e.engineering.subagents.model, e.engineering.model);
  const listsAfter = s.gw.agentsListCalls;
  const stateAfter = await fs.readFile(join(s.overlayDir, STATE_FILE), 'utf8');
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  assert.equal(
    await fs.readFile(join(s.overlayDir, STATE_FILE), 'utf8'),
    stateAfter,
    'no state rewrite on a steady tick',
  );
  assert.equal(s.gw.agentsListCalls - listsAfter, 1, 'only the snapshot read: no reload wait');
  // Sign-out restores each seat's LiteLLM tail and drops the spawn subscription.
  s.gw.providers = [];
  await s.chainer.reconcile(await snap(s));
  const signedOut = await s.overlay();
  assert.deepEqual(signedOut.main.model, { primary: 'litellm/default', fallbacks: [] });
  assert.equal(signedOut.main.subagents.model, undefined);
  assert.equal(signedOut.engineering.model, 'litellm/claude-opus-5-high');
  assert.equal(signedOut.engineering.subagents, undefined);
  s.gw.providers = [oauth('xai'), oauth('openai')];
  await s.chainer.reconcile(await snap(s));
  const back = await s.overlay();
  assert.deepEqual(back.main.model, chain);
  assert.deepEqual(back.main.subagents.model, chain);
  assert.equal(back.engineering.model.primary, XAI);
  await s.cleanup();
});

test('hub shape: seats without their own model inherit the chain from agents.defaults.model: no-op; sign-out writes the LiteLLM tail', async () => {
  const defaults = { primary: XAI, fallbacks: [OPENAI, 'litellm/default'] };
  const s = await setup({
    entries: { main: { name: 'Carlos' }, reviewer: { name: 'Gabriela' } },
    defaults,
    providers: [oauth('xai'), oauth('openai')],
    sessionsByAgent: { main: ['agent:main:main'], reviewer: ['agent:reviewer:main'] },
  });
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied');
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  assert.deepEqual((await s.overlay()).main.model, undefined);
  assert.deepEqual((await s.overlay()).main.subagents.model, defaults);
  assert.deepEqual((await s.overlay()).reviewer.subagents.model, defaults);
  s.gw.providers = [oauth('openai')];
  await s.chainer.reconcile(await snap(s));
  assert.deepEqual((await s.overlay()).main.model, {
    primary: OPENAI,
    fallbacks: ['litellm/default'],
  });
  s.gw.providers = [oauth('xai'), oauth('openai')];
  await s.chainer.reconcile(await snap(s));
  assert.deepEqual((await s.overlay()).main.model, defaults);
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  await s.cleanup();
});

test('busy gateway: the change is deferred (nothing written) and applied on a later idle tick', async () => {
  const s = await setup({ entries: { ops: SPOKE.ops }, providers: [oauth('xai')], busy: true });
  const before = await s.raw();
  const r = await s.chainer.reconcile(await snap(s));
  assert.equal(r.status, 'deferred');
  assert.equal(await s.raw(), before);
  s.gw.busy = false;
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied');
  assert.equal((await s.overlay()).ops.model.primary, XAI);
  await s.cleanup();
});

test('restart persistence: a new reconciler (sidecar restart) restores the base recorded before it', async () => {
  const s = await setup({ entries: { main: SPOKE.main }, providers: [oauth('xai')] });
  await s.chainer.reconcile(await snap(s));
  assert.deepEqual((await s.overlay()).main.model, {
    primary: XAI,
    fallbacks: ['litellm/default', 'litellm/claude-opus-5-high'],
  });
  s.gw.providers = [];
  const restarted = s.make();
  await restarted.reconcile(await snap(s));
  // Without the state file the adopted tail would come back as an object; the recorded base is the string.
  assert.equal((await s.overlay()).main.model, 'litellm/default');
  await s.cleanup();
});

test('a human change to a managed seat wins: a new LiteLLM model becomes the base; a new pin is left alone', async () => {
  const s = await setup({
    entries: { ops: SPOKE.ops, main: SPOKE.main },
    providers: [oauth('xai')],
  });
  await s.chainer.reconcile(await snap(s));
  const doc = parseJson5(await s.raw());
  doc.entries.ops.model = 'litellm/glm-5.3';
  doc.entries.main.model = 'gemini/gemini-2.5-pro';
  await fs.writeFile(join(s.overlayDir, 'agents.local.json5'), JSON.stringify(doc));
  await s.chainer.reconcile(await snap(s));
  const e = await s.overlay();
  assert.deepEqual(e.ops.model, {
    primary: XAI,
    fallbacks: ['litellm/glm-5.3', 'litellm/claude-opus-5-high'],
  });
  assert.equal(e.main.model, 'gemini/gemini-2.5-pro');
  s.gw.providers = [];
  await s.chainer.reconcile(await snap(s));
  assert.equal((await s.overlay()).ops.model, 'litellm/glm-5.3');
  await s.cleanup();
});

test('disabled: AXLE_MODEL_AUTH_AUTO_CHAIN=false leaves the overlay alone and the reporter still PUTs', async () => {
  const s = await setup({
    entries: { ops: SPOKE.ops },
    providers: [oauth('xai')],
    reconcilerOptions: { enabled: false },
  });
  const before = await s.raw();
  await s.reporter.tick();
  assert.equal(await s.raw(), before);
  assert.equal(s.api.puts.length, 1);
  await s.cleanup();
});

test('MS10.2 cold tool counts: an answer without MCP tools is not a count; the highest warm count wins', async () => {
  const sessionsByAgent = {
    main: ['agent:main:cron:a', 'agent:main:msteams:dm:b'],
    ops: ['agent:ops:cron:c'],
  };
  const toolCounts = {
    main: { 'agent:main:cron:a': 'cold', 'agent:main:msteams:dm:b': 388 },
    ops: { 'agent:ops:cron:c': 'cold' },
  };
  const s = await setup({
    entries: { main: SPOKE.main, ops: SPOKE.ops },
    providers: [oauth('xai'), oauth('openai')],
    toolCounts,
    sessionsByAgent,
    reconcilerOptions: { xaiWhenToolsUnknown: 'exclude' },
  });
  await s.chainer.reconcile(await snap(s));
  const e = await s.overlay();
  assert.equal(e.main.model.primary, OPENAI, '388 tools from the warm session: no xai');
  assert.equal(e.ops.model.primary, OPENAI, 'only a cold session: unknown, and exclude decides');
  const state = JSON.parse(await fs.readFile(join(s.overlayDir, STATE_FILE), 'utf8'));
  assert.equal(state.seats.main.xaiTools.count, 388);
  assert.equal(state.seats.ops.xaiTools, undefined, 'a cold answer is never recorded as a count');
  assert.equal(mcpIncomplete({ notices: [{ id: 'mcp-not-yet-connected' }] }), true);
  assert.equal(mcpIncomplete({ notices: [{ id: 'something-else' }] }), false);
  await s.cleanup();
});

test('MS10.2 debounce: one empty status answer does not flip the chain; three in a row do; auth_permanent drops at once', async () => {
  const s = await setup({
    entries: { ops: SPOKE.ops },
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { dropAfterTicks: 3 },
  });
  await s.chainer.reconcile(await snap(s));
  const chain = { primary: XAI, fallbacks: [OPENAI, 'litellm/kimi-k3', 'litellm/default'] };
  assert.deepEqual((await s.overlay()).ops.model, chain);
  s.gw.providers = [];
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop', 'first miss: kept');
  s.gw.providers = [oauth('xai'), oauth('openai')];
  assert.equal(
    (await s.chainer.reconcile(await snap(s))).status,
    'noop',
    'back: the miss count resets',
  );
  s.gw.providers = [];
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  assert.deepEqual((await s.overlay()).ops.model, chain, 'two misses in a row: still kept');
  assert.equal(
    (await s.chainer.reconcile(await snap(s))).status,
    'applied',
    'third miss in a row: removed',
  );
  assert.deepEqual((await s.overlay()).ops.model, SPOKE.ops.model);
  s.gw.providers = [oauth('xai'), oauth('openai')];
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied', 'adding is immediate');
  s.gw.providers = [
    oauth('xai', { health: { disabledReason: 'auth_permanent' } }),
    oauth('openai'),
  ];
  assert.equal(
    (await s.chainer.reconcile(await snap(s))).status,
    'applied',
    'an explicit auth disable is not debounced',
  );
  assert.deepEqual((await s.overlay()).ops.model, {
    primary: OPENAI,
    fallbacks: ['litellm/kimi-k3', 'litellm/default'],
  });
  assert.deepEqual(
    [
      ...deadProviders({
        providers: [oauth('xai', { health: { disabledReason: 'auth' } }), oauth('openai')],
      }),
    ],
    ['xai'],
  );
  await s.cleanup();
});

test('pack boot model litellm/default is led by signed-in subscription models, litellm last', async () => {
  const s = await setup({
    entries: { main: { name: 'EC', model: 'litellm/default' } },
    defaults: { primary: 'litellm/default', fallbacks: [] },
    providers: [oauth('xai'), oauth('openai')],
  });
  const r = await s.chainer.reconcile(await snap(s));
  assert.equal(r.status, 'applied');
  assert.deepEqual((await s.overlay()).main.model, {
    primary: XAI,
    fallbacks: [OPENAI, 'litellm/default'],
  });
  await s.cleanup();
});

test('stale running status, cron rows, and stuck task counts do not defer the chain restore', async () => {
  const s = await setup({
    entries: { main: { name: 'EC', model: 'litellm/default' } },
    defaults: { primary: 'litellm/default', fallbacks: [] },
    providers: [oauth('xai'), oauth('openai')],
    activitySessions: [
      { key: 'agent:main:card:1', hasActiveRun: false, status: 'running', updatedAt: Date.now() },
      { key: 'agent:main:cron:hourly', status: 'running', updatedAt: Date.now() },
    ],
    runningTasks: 4,
    queuedTasks: 2,
  });
  const r = await s.chainer.reconcile(await snap(s));
  assert.equal(r.status, 'applied');
  assert.deepEqual((await s.overlay()).main.model, {
    primary: XAI,
    fallbacks: [OPENAI, 'litellm/default'],
  });
  await s.cleanup();
});

test('a live controller still defers; health-only idle and a failed reload do not restart the deferral budget', async () => {
  assert.equal(
    modelChainBusyReason({ idle: false, source: 'sessions.list', activity: { activeRuns: 1 } }),
    'live-session',
  );
  assert.equal(
    modelChainBusyReason({ idle: true, source: 'health-only', rpcError: 'timeout' }),
    null,
  );
  assert.equal(
    modelChainBusyReason({
      idle: false,
      source: 'sessions.list',
      activity: { activeRuns: 0, runningTasks: 3, queuedTasks: 1 },
    }),
    null,
  );
  assert.equal(
    modelChainBusyReason({ idle: false, source: 'health-only', health: 'down' }),
    'gateway-down',
  );

  const s = await setup({
    entries: { main: { name: 'EC', model: 'litellm/default' } },
    defaults: { primary: 'litellm/default', fallbacks: [] },
    providers: [oauth('openai')],
    activitySessions: [{ key: 'agent:main:card:live', hasActiveRun: true }],
    reconcilerOptions: { maxDeferrals: 1 },
  });
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'deferred');
  assert.equal(s.chainer.deferrals, 1);
  s.chainer.waitReload = async () => null;
  const failed = await s.chainer.reconcile(await snap(s));
  assert.equal(failed.status, 'failed');
  assert.equal(s.chainer.deferrals, 1, 'a failed reload keeps the spent budget');
  assert.equal(
    (await s.overlay()).main.model,
    'litellm/default',
    'the previous overlay is restored',
  );
  s.chainer.waitReload = ModelChainReconciler.prototype.waitReload.bind(s.chainer);
  s.gw.activitySessions = [
    { key: 'agent:main:card:1', hasActiveRun: false, status: 'running' },
    { key: 'agent:main:cron:hourly', status: 'running' },
  ];
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied');
  assert.deepEqual((await s.overlay()).main.model, {
    primary: OPENAI,
    fallbacks: ['litellm/default'],
  });
  assert.equal(s.chainer.deferrals, 0);

  const healthOnly = await setup({
    entries: { ops: SPOKE.ops },
    providers: [oauth('xai')],
  });
  healthOnly.chainer.gateway = {
    waitForIdle: async () => ({ idle: true, source: 'health-only', rpcError: 'timeout' }),
  };
  assert.equal((await healthOnly.chainer.reconcile(await snap(healthOnly))).status, 'applied');
  assert.equal((await healthOnly.overlay()).ops.model.primary, XAI);
  await s.cleanup();
  await healthOnly.cleanup();
});

test('MS10.2 busy gateway: after maxDeferrals busy ticks the hot-reload patch is applied anyway', async () => {
  const s = await setup({
    entries: { ops: SPOKE.ops },
    providers: [oauth('xai')],
    busy: true,
    reconcilerOptions: { maxDeferrals: 2 },
  });
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'deferred');
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'deferred');
  assert.equal(
    (await s.chainer.reconcile(await snap(s))).status,
    'applied',
    'third busy tick applies',
  );
  assert.equal((await s.overlay()).ops.model.primary, XAI);
  assert.equal(s.chainer.deferrals, 0, 'the counter resets after an apply');
  await s.cleanup();
});

test('MS10.2 tool-cap monitor: every seat counted hourly regardless of xAI; one audit when a seat goes over, again only after it comes back under', async () => {
  const sessionsByAgent = { main: ['agent:main:main'], ops: ['agent:ops:main'] };
  const s = await setup({
    entries: { main: SPOKE.main, ops: SPOKE.ops },
    providers: [oauth('openai')],
    toolCounts: { main: 120, ops: 388 },
    sessionsByAgent,
  });
  let t = 1_000_000;
  const c = s.make({ toolMonitorSeconds: 3600, now: () => t });
  const cap = captureLogs();
  try {
    await c.reconcile(await snap(s));
    t += 60_000;
    await c.reconcile(await snap(s));
  } finally {
    cap.restore();
  }
  const overs = s.api.audits.filter((a) => a.event === 'sidecar.tools.over-cap');
  assert.equal(overs.length, 1, 'one audit, not one per tick');
  assert.deepEqual(overs[0].data, { agentId: 'ops', count: 388, cap: 350 });
  assert.equal(cap.lines.filter((l) => l.msg === 'model-chain seat over the tool cap').length, 1);
  assert.equal(
    s.gw.requests.filter((r) => r.method === 'tools.effective').length,
    2,
    'no xAI sign-in, yet both seats counted once; the second tick inside the hour reads nothing',
  );
  assert.equal(c.toolMonitor.get('main').over, false);
  s.gw.toolCounts = { main: 120, ops: 200 };
  t += 3_600_001;
  await c.reconcile(await snap(s));
  s.gw.toolCounts = { main: 120, ops: 400 };
  t += 3_600_001;
  await c.reconcile(await snap(s));
  assert.equal(
    s.api.audits.filter((a) => a.event === 'sidecar.tools.over-cap').length,
    2,
    'back under, then over again: a second audit',
  );
  await s.cleanup();
});

test('a subscription specialist and an ordinary seat both lead subagents.model with the subscription', async () => {
  const s = await setup({
    entries: {
      main: SPOKE.main,
      marketing: {
        name: 'Marketing',
        model: 'litellm/default',
        subagents: { allowAgents: [], model: 'litellm/default' },
      },
    },
    providers: [oauth('xai')],
  });
  await fs.writeFile(
    join(s.overlayDir, 'specialists.local.json5'),
    `${JSON.stringify({
      version: 1,
      specialists: {
        marketing: { status: 'active', modelTier: 'subscription', modelTail: 'litellm/default' },
      },
    })}\n`,
  );
  await s.chainer.reconcile(await snap(s));
  const e = await s.overlay();
  assert.equal(e.marketing.model.primary, XAI);
  assert.equal(e.marketing.subagents.model.primary, XAI);
  assert.deepEqual(e.marketing.subagents.allowAgents, []);
  assert.equal(e.main.subagents.model.primary, XAI);
  await s.cleanup();
});

test('a coding-tier specialist is pinned to the tail on both model and subagents.model', async () => {
  const s = await setup({
    entries: {
      accounting: { name: 'Accounting', model: XAI, subagents: { allowAgents: [], model: XAI } },
    },
    providers: [oauth('xai'), oauth('openai')],
  });
  await fs.writeFile(
    join(s.overlayDir, 'specialists.local.json5'),
    `${JSON.stringify({
      version: 1,
      specialists: {
        accounting: { status: 'active', modelTier: 'coding', modelTail: 'litellm/default' },
      },
    })}\n`,
  );
  await s.chainer.reconcile(await snap(s));
  const e = await s.overlay();
  assert.equal(e.accounting.model, 'litellm/default');
  assert.equal(e.accounting.subagents.model, 'litellm/default');
  await s.cleanup();
});

test('a plan-lane specialist is led like a subscription seat, and a review seat stays on the review model', async () => {
  const plan = await setup({
    entries: {
      campaigns: {
        name: 'Campaigns',
        model: 'litellm/default',
        subagents: { allowAgents: [], model: 'litellm/default' },
      },
    },
    providers: [oauth('xai')],
  });
  await fs.writeFile(
    join(plan.overlayDir, 'specialists.local.json5'),
    `${JSON.stringify({
      version: 1,
      specialists: {
        campaigns: { status: 'active', modelTier: 'plan', modelTail: 'litellm/default' },
      },
    })}\n`,
  );
  await plan.chainer.reconcile(await snap(plan));
  const planEntries = await plan.overlay();
  assert.equal(planEntries.campaigns.model.primary, XAI);
  assert.equal(planEntries.campaigns.subagents.model.primary, XAI);
  await plan.cleanup();

  const review = await setup({
    entries: {
      counsel: { name: 'Counsel', model: XAI, subagents: { allowAgents: [], model: XAI } },
    },
    providers: [oauth('xai'), oauth('openai')],
  });
  await fs.writeFile(
    join(review.overlayDir, 'specialists.local.json5'),
    `${JSON.stringify({
      version: 1,
      specialists: {
        counsel: {
          status: 'active',
          modelTier: 'review',
          modelTail: 'litellm/default',
          laneModel: 'litellm/reviewer',
        },
      },
    })}\n`,
  );
  await review.chainer.reconcile(await snap(review));
  const reviewEntries = await review.overlay();
  assert.equal(reviewEntries.counsel.model, 'litellm/reviewer');
  assert.equal(reviewEntries.counsel.subagents.model, 'litellm/reviewer');
  await review.cleanup();
});

test('a max specialist stays on litellm/max when xAI and OpenAI are signed in', async () => {
  const s = await setup({
    entries: {
      counsel: {
        name: 'Counsel',
        model: XAI,
        subagents: { allowAgents: [], model: 'openai/gpt-5.6-sol' },
      },
    },
    providers: [oauth('xai'), oauth('openai')],
  });
  await fs.writeFile(
    join(s.overlayDir, 'specialists.local.json5'),
    `${JSON.stringify({
      version: 1,
      specialists: {
        counsel: {
          status: 'active',
          modelTier: 'max',
          modelTail: 'litellm/default',
          laneModel: 'litellm/max',
        },
      },
    })}\n`,
  );
  await s.chainer.reconcile(await snap(s));
  const e = await s.overlay();
  assert.equal(e.counsel.model, 'litellm/max');
  assert.equal(e.counsel.subagents.model, 'litellm/max');
  await s.cleanup();
});

test('keepAsWritten: a named LiteLLM-only seat is not written and no reload is asked', async () => {
  const reviewer = { name: 'Reviewer', model: 'litellm/gemini-2.5-pro' };
  const s = await setup({
    entries: { reviewer },
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { keepAsWritten: ['reviewer'] },
  });
  const before = await s.raw();
  const lists = s.gw.agentsListCalls;
  const r = await s.chainer.reconcile(await snap(s));
  assert.equal(r.status, 'noop');
  assert.equal(await s.raw(), before, 'the named seat stays exactly as written');
  assert.equal(s.gw.agentsListCalls - lists, 1, 'snapshot only: no reload');
  const statePath = join(s.overlayDir, STATE_FILE);
  await assert.rejects(fs.access(statePath), 'a seat left as written gets no chain record');
  await s.cleanup();
});

test('keepAsWritten: an unnamed planning seat still gets the subscription rung', async () => {
  const s = await setup({
    entries: {
      reviewer: { name: 'Reviewer', model: 'litellm/gemini-2.5-pro' },
      ops: SPOKE.ops,
    },
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { keepAsWritten: ['reviewer'] },
  });
  const r = await s.chainer.reconcile(await snap(s));
  assert.equal(r.status, 'applied');
  const e = await s.overlay();
  assert.equal(e.reviewer.model, 'litellm/gemini-2.5-pro', 'the named seat is not written');
  assert.deepEqual(e.ops.model, {
    primary: XAI,
    fallbacks: [OPENAI, 'litellm/kimi-k3', 'litellm/default'],
  });
  assert.ok(
    !r.changes.some((c) => c.agentId === 'reviewer'),
    'the reload is for the unnamed seat only',
  );
  await s.cleanup();
});

test('keepAsWritten: a previously rewritten named seat is restored once, then left alone', async () => {
  const reviewer = { name: 'Reviewer', model: 'litellm/gemini-2.5-pro' };
  const s = await setup({
    entries: { reviewer, ops: SPOKE.ops },
    providers: [oauth('xai'), oauth('openai')],
  });
  await s.chainer.reconcile(await snap(s));
  assert.equal((await s.overlay()).reviewer.model.primary, XAI, 'the reconciler wrote the rung');
  const opted = s.make({ keepAsWritten: ['reviewer'] });
  const restored = await opted.reconcile(await snap(s));
  assert.equal(restored.status, 'applied');
  const e = await s.overlay();
  assert.equal(e.reviewer.model, 'litellm/gemini-2.5-pro', 'the recorded base comes back exactly');
  assert.equal(e.ops.model.primary, XAI, 'an unnamed planning seat keeps its rung');
  const state = JSON.parse(await fs.readFile(join(s.overlayDir, STATE_FILE), 'utf8'));
  assert.equal(state.seats.reviewer, undefined, 'the record for the named seat is dropped');
  assert.ok(state.seats.ops, 'the unnamed seat record stays');
  const lists = s.gw.agentsListCalls;
  const again = await opted.reconcile(await snap(s));
  assert.equal(again.status, 'noop');
  assert.equal((await s.overlay()).reviewer.model, 'litellm/gemini-2.5-pro');
  assert.equal(s.gw.agentsListCalls - lists, 1, 'left alone: no reload');
  const stateAfter = await fs.readFile(join(s.overlayDir, STATE_FILE), 'utf8');
  assert.equal(JSON.parse(stateAfter).seats.reviewer, undefined);
  await s.cleanup();
});

test('keepAsWritten does not change a coding seat or a runtime specialist tier', async () => {
  const s = await setup({
    entries: {
      engineering: { name: 'Eng', model: 'litellm/claude-opus-5-high' },
      counsel: { name: 'Counsel', model: XAI, subagents: { allowAgents: [], model: XAI } },
    },
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { keepAsWritten: ['engineering', 'counsel'] },
  });
  await fs.writeFile(
    join(s.overlayDir, 'specialists.local.json5'),
    `${JSON.stringify({
      version: 1,
      specialists: {
        counsel: {
          status: 'active',
          modelTier: 'review',
          modelTail: 'litellm/default',
          laneModel: 'litellm/reviewer',
        },
      },
    })}\n`,
  );
  await s.chainer.reconcile(await snap(s));
  const e = await s.overlay();
  assert.equal(e.engineering.model, 'litellm/claude-opus-5-high');
  assert.equal(e.counsel.model, 'litellm/reviewer');
  assert.equal(e.counsel.subagents.model, 'litellm/reviewer');
  await s.cleanup();
});

test('setProviderOrder reorders OpenAI ahead of xAI and hot-reloads existing chains without losing litellm tail', async () => {
  const s = await setup({
    entries: { main: { name: 'EC', model: 'litellm/default' } },
    defaults: { primary: 'litellm/default', fallbacks: [] },
    providers: [oauth('xai'), oauth('openai')],
  });
  // Default order: xai -> openai -> litellm/default
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied');
  assert.deepEqual((await s.overlay()).main.model, {
    primary: XAI,
    fallbacks: [OPENAI, 'litellm/default'],
  });

  // Switch order to openai -> xai via dynamic config update
  s.chainer.setProviderOrder(['openai', 'xai']);
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied');
  assert.deepEqual((await s.overlay()).main.model, {
    primary: OPENAI,
    fallbacks: [XAI, 'litellm/default'],
  });
  await s.cleanup();
});

test('a never-connected spoke reports the served families with the egress probe, and each seat policy', async () => {
  const s = await setup({
    entries: {
      main: { name: 'Main', model: 'litellm/default' },
      engineering: { name: 'Eng', model: 'litellm/default' },
      pinned: { name: 'Pinned', model: 'openai-codex/gpt-5.5' },
      bare: { name: 'Bare' },
      reviewer: { name: 'Rev', model: 'litellm/reviewer' },
    },
    providers: [],
    reconcilerOptions: { keepAsWritten: ['reviewer'] },
  });
  s.gw.modelsList = [
    { provider: 'openai', id: 'gpt-5.6-sol' },
    { provider: 'litellm', id: 'default' },
  ];
  const probed = [];
  const reporter = new ModelAuthReporter({
    rpc: s.rpc,
    controlApi: s.api,
    chainer: s.chainer,
    egressProxyUrl: 'http://egress-proxy.spoke-a.svc.cluster.local:3128',
    probe: async (url, families) => {
      probed.push([url, families]);
      return {
        openai: {
          checkedAt: '2026-12-10T21:00:00.000Z',
          hosts: [
            { host: 'auth.openai.com', ok: false, reason: 'denied' },
            { host: 'chatgpt.com', ok: false, reason: 'denied' },
          ],
        },
      };
    },
  });
  await reporter.tick();
  const body = s.api.puts.at(-1);
  // Only LiteLLM is authenticated: no OpenAI provider row exists, which is why the hub needs `capabilities`.
  assert.deepEqual(
    body.agents.flatMap((a) => a.providers),
    [],
  );
  assert.deepEqual(body.capabilities, [
    {
      family: 'openai',
      egress: {
        checkedAt: '2026-12-10T21:00:00.000Z',
        hosts: [
          { host: 'auth.openai.com', ok: false, reason: 'denied' },
          { host: 'chatgpt.com', ok: false, reason: 'denied' },
        ],
      },
    },
  ]);
  assert.deepEqual(probed, [['http://egress-proxy.spoke-a.svc.cluster.local:3128', ['openai']]]);
  assert.deepEqual(Object.fromEntries(body.seats.map((seat) => [seat.agentId, seat.policy])), {
    main: 'subscription',
    engineering: 'subscription',
    pinned: 'pinned',
    bare: 'subscription',
    reviewer: 'kept',
  });
  assert.equal(body.seats.find((seat) => seat.agentId === 'pinned').model, 'openai-codex/gpt-5.5');
  // Reading the policies writes nothing.
  assert.equal((await s.overlay()).main.model, 'litellm/default');

  // No proxy configured: the family is still reported, with no egress fact. An unreadable model list claims nothing.
  const plain = new ModelAuthReporter({ rpc: s.rpc, controlApi: s.api, chainer: s.chainer });
  assert.deepEqual(
    await plain.capabilities({ openai: { ids: ['openai/gpt-5.6-sol'] }, xai: { ids: [] } }),
    [{ family: 'openai' }],
  );
  assert.equal(
    await plain.capabilities({ openai: { error: 'not-readable' }, xai: { error: 'not-readable' } }),
    null,
  );
  // A probe that throws does not fail the report.
  const broken = new ModelAuthReporter({
    rpc: s.rpc,
    controlApi: s.api,
    egressProxyUrl: 'http://proxy.example:3128',
    probe: async () => {
      throw new Error('boom');
    },
  });
  assert.deepEqual(await broken.capabilities({ openai: { ids: ['openai/a'] } }), [
    { family: 'openai' },
  ]);
  assert.equal(await broken.seats({ agents: [] }), null, 'no chain reconciler: no seat policies');
  // A roster id the Control API would not store, or an over-long model, never rides the report.
  const odd = new ModelAuthReporter({
    rpc: s.rpc,
    controlApi: s.api,
    chainer: {
      enabled: true,
      seatPolicies: async () => [
        { agentId: 'Research.Lead', policy: 'kept', model: 'litellm/default' },
        { agentId: 'main', policy: 'subscription', model: 'x'.repeat(161) },
        { agentId: 'engineering', policy: 'coding', model: 'litellm/coding' },
      ],
    },
  });
  assert.deepEqual(await odd.seats({ agents: [] }), [
    { agentId: 'main', policy: 'subscription' },
    { agentId: 'engineering', policy: 'coding', model: 'litellm/coding' },
  ]);
  await s.cleanup();
});

test('a never-signed-in spoke reports families whose provider plugin is enabled', async () => {
  const s = await setup({
    entries: { main: { name: 'Main', model: 'litellm/oss-max' } },
    providers: [],
  });
  // Never signed in: models.list names only LiteLLM models, because a subscription provider adds its
  // models to the catalogue only once it has a credential.
  s.gw.modelsList = [
    { provider: 'litellm', id: 'oss-max' },
    { provider: 'litellm', id: 'default' },
  ];
  // Shape from a live gateway's plugins.list (runtime state is not required: enabled but unloaded counts).
  s.gw.pluginsList = [
    {
      id: 'litellm',
      installed: true,
      enabled: true,
      state: 'enabled',
      runtime: { state: 'unloaded' },
    },
    {
      id: 'openai',
      installed: true,
      enabled: true,
      state: 'enabled',
      runtime: { state: 'active' },
    },
    { id: 'xai', installed: true, enabled: true, state: 'enabled', runtime: { state: 'unloaded' } },
  ];
  const reporter = new ModelAuthReporter({ rpc: s.rpc, controlApi: s.api, chainer: s.chainer });
  await reporter.tick();
  assert.deepEqual(s.api.puts.at(-1).capabilities, [{ family: 'openai' }, { family: 'xai' }]);

  const plain = new ModelAuthReporter({ rpc: s.rpc, controlApi: s.api, chainer: s.chainer });
  const litellmOnly = {
    openai: { ids: [], subscription: { ids: [] } },
    xai: { ids: [], subscription: { ids: [] } },
  };
  const unreadable = { openai: { error: 'not-readable' }, xai: { error: 'not-readable' } };
  // A plugin that is disabled, not installed or not enabled is not claimed.
  assert.deepEqual(
    await readEnabledProviderPlugins(async () => ({
      plugins: [
        { id: 'openai', installed: true, enabled: false, state: 'disabled' },
        { id: 'xai', installed: false, enabled: true, state: 'enabled' },
      ],
    })),
    [],
  );
  assert.deepEqual(
    await readEnabledProviderPlugins(async () => ({
      plugins: [{ id: 'openai', installed: true, enabled: true, state: 'not-loaded' }],
    })),
    [],
  );
  assert.deepEqual(
    await readEnabledProviderPlugins(async () => ({
      plugins: [{ id: 'xai', installed: true, enabled: true, state: 'enabled' }],
    })),
    ['xai'],
  );
  // An unreadable plugin list is null, not an empty claim.
  assert.equal(
    await readEnabledProviderPlugins(async () => {
      throw new Error('unknown method: plugins.list');
    }),
    null,
  );
  assert.equal(await readEnabledProviderPlugins(async () => ({ nope: true })), null);

  // Plugin list says neither family is loaded: nothing is claimed, even though it is readable.
  assert.deepEqual(await plain.capabilities(litellmOnly, []), []);
  // models.list stays an additional signal: a listed family counts even if the plugin list omits it.
  assert.deepEqual(
    await plain.capabilities({ openai: { ids: ['openai/gpt-5.6-sol'] }, xai: { ids: [] } }, []),
    [{ family: 'openai' }],
  );
  // Union without duplicates, in PROVIDERS order.
  assert.deepEqual(
    await plain.capabilities({ openai: { ids: ['openai/gpt-5.6-sol'] }, xai: { ids: [] } }, [
      'xai',
      'openai',
    ]),
    [{ family: 'openai' }, { family: 'xai' }],
  );
  // One readable source is enough; neither readable claims nothing either way.
  assert.deepEqual(await plain.capabilities(unreadable, ['openai']), [{ family: 'openai' }]);
  assert.equal(await plain.capabilities(unreadable, null), null);
  assert.deepEqual(await plain.capabilities(unreadable, []), []);
  await s.cleanup();
});

test('a subscription default change survives restart and leads new main, reviewer, engineering, and spawned chains', async () => {
  const terra = 'openai/gpt-5.6-terra';
  const s = await setup({
    entries: {
      main: { name: 'Main', model: 'litellm/default' },
      reviewer: { name: 'Rev', model: 'litellm/reviewer' },
      engineering: { name: 'Eng', model: 'litellm/default' },
    },
    providers: [oauth('openai')],
    sessionsByAgent: {
      main: ['agent:main:main'],
      reviewer: ['agent:reviewer:main'],
      engineering: ['agent:engineering:main'],
    },
  });
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied');
  for (const id of ['main', 'reviewer', 'engineering']) {
    assert.equal((await s.overlay())[id].model.primary, OPENAI);
    assert.equal((await s.overlay())[id].subagents.model.primary, OPENAI);
  }
  const restarted = s.make({ models: { xai: XAI, openai: terra } });
  assert.equal((await restarted.reconcile(await snap(s))).status, 'applied');
  const e = await s.overlay();
  for (const id of ['main', 'reviewer', 'engineering']) {
    assert.equal(e[id].model.primary, terra, `${id} follows the new default after restart`);
    assert.equal(e[id].subagents.model.primary, terra, `${id} spawn follows the new default`);
    assert.ok(
      refsOfModel(e[id].model).some((r) => r.startsWith('litellm/')),
      `${id} keeps its LiteLLM tail`,
    );
  }
  const cleared = s.make({ models: { xai: XAI, openai: terra }, roleModels: {} });
  assert.equal((await cleared.reconcile(await snap(s))).status, 'noop');
  await s.cleanup();
});

test('a role override survives a default change and a restart, and clearing it restores inheritance', async () => {
  const terra = 'openai/gpt-5.6-terra';
  const luna = 'openai/gpt-5.6-luna';
  const s = await setup({
    entries: {
      main: { name: 'Main', model: 'litellm/default' },
      reviewer: { name: 'Rev', model: 'litellm/default' },
      engineering: { name: 'Eng', model: 'litellm/default' },
    },
    providers: [oauth('openai')],
    reconcilerOptions: { roleModels: { engineering: [terra] } },
  });
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied');
  assert.equal((await s.overlay()).engineering.model.primary, terra);
  assert.equal((await s.overlay()).main.model.primary, OPENAI);
  assert.equal((await s.overlay()).reviewer.model.primary, OPENAI);
  const restarted = s.make({
    models: { xai: XAI, openai: luna },
    roleModels: { engineering: [terra] },
  });
  assert.equal((await restarted.reconcile(await snap(s))).status, 'applied');
  const e = await s.overlay();
  assert.equal(
    e.engineering.model.primary,
    terra,
    'the override survives the new default and the restart',
  );
  assert.equal(e.main.model.primary, luna);
  assert.equal(e.reviewer.model.primary, luna);
  restarted.setRoleModels({});
  assert.equal((await restarted.reconcile(await snap(s))).status, 'applied');
  assert.equal(
    (await s.overlay()).engineering.model.primary,
    luna,
    'clearing the override restores inheritance',
  );
  await s.cleanup();
});

test('the status tick loads role models, and coding is not a seat', async () => {
  const terra = 'openai/gpt-5.6-terra';
  const s = await setup({
    entries: {
      main: { name: 'Main', model: 'litellm/default' },
      engineering: { name: 'Eng', model: 'litellm/default' },
    },
    providers: [oauth('openai')],
  });
  s.api.config = {
    failoverOrder: ['openai', 'xai'],
    roleModels: { engineering: terra, coding: terra },
  };
  await s.reporter.tick();
  const e = await s.overlay();
  assert.equal(e.engineering.model.primary, terra);
  assert.equal(e.main.model.primary, OPENAI);
  assert.equal(e.coding, undefined);
  await s.cleanup();
});

test('a role model replaces the inherited subscription ref and clearing it restores the default', async () => {
  const terra = 'openai/gpt-5.6-terra';
  const s = await setup({
    entries: {
      main: { name: 'Main', model: 'litellm/default' },
      engineering: { name: 'Eng', model: 'litellm/default' },
    },
    providers: [oauth('openai')],
  });
  const overridden = s.make({ roleModels: { engineering: [terra] } });
  assert.equal((await overridden.reconcile(await snap(s))).status, 'applied');
  const e = await s.overlay();
  assert.equal(e.main.model.primary, OPENAI, 'an unnamed seat inherits the gateway default');
  assert.equal(e.engineering.model.primary, terra, 'the named seat uses its role model');
  const inherited = s.make({ roleModels: {} });
  assert.equal((await inherited.reconcile(await snap(s))).status, 'applied');
  assert.equal((await s.overlay()).engineering.model.primary, OPENAI);
  const rejected = s.make({
    roleModels: { engineering: ['openai/', 'xai/../foo', 'not-a-ref'] },
  });
  assert.deepEqual(rejected.roleModels, {});
  assert.equal((await rejected.reconcile(await snap(s))).status, 'noop');
  assert.equal((await s.overlay()).engineering.model.primary, OPENAI);
  const mixed = s.make({
    roleModels: { engineering: ['openai/', terra, 'xai/../foo'] },
  });
  assert.deepEqual(mixed.roleModels.engineering, [terra]);
  await s.cleanup();
});

test('a pinned seat stays on its LiteLLM tail when that family is down, even if the other family is healthy', async () => {
  const terra = 'openai/gpt-5.6-terra';
  const s = await setup({
    entries: {
      main: { name: 'Main', model: 'litellm/default' },
      engineering: { name: 'Eng', model: 'litellm/default' },
    },
    providers: [oauth('openai'), oauth('xai')],
  });
  const pinned = s.make({ roleModels: { engineering: [terra] } });
  assert.equal((await pinned.reconcile(await snap(s))).status, 'applied');
  assert.equal((await s.overlay()).engineering.model.primary, terra);
  s.gw.providers = [oauth('xai')];
  assert.equal((await pinned.reconcile(await snap(s))).status, 'applied');
  const e = await s.overlay();
  assert.equal(e.main.model.primary, XAI, 'an inherited seat follows the healthy family');
  assert.deepEqual(
    refsOfModel(e.engineering.model),
    ['litellm/default'],
    'the pinned seat keeps its LiteLLM tail and does not take the other family',
  );
  await s.cleanup();
});

test('a chain naming the previous OpenAI subscription model stays managed across a default change', async () => {
  const previous = 'openai/gpt-5.5';
  const next = 'openai/gpt-5.6-terra';
  const later = 'openai/gpt-5.6-luna';
  const s = await setup({
    entries: {
      main: {
        name: 'Main',
        model: { primary: XAI, fallbacks: [previous, 'litellm/default'] },
      },
      ops: {
        name: 'Ops',
        model: { primary: XAI, fallbacks: [previous, 'litellm/default'] },
      },
    },
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { models: { xai: XAI, openai: next } },
  });
  await fs.writeFile(
    join(s.overlayDir, STATE_FILE),
    JSON.stringify(
      {
        version: 1,
        seats: {
          main: {
            model: {
              base: { value: 'litellm/default', refs: ['litellm/default'] },
              written: { primary: previous, fallbacks: ['litellm/default'] },
            },
          },
        },
      },
      null,
      2,
    ),
  );
  const beforeSnap = await snap(s);
  const policies = Object.fromEntries(
    (await s.chainer.seatPolicies(beforeSnap.list)).map((p) => [p.agentId, p.policy]),
  );
  assert.deepEqual(policies, { main: 'subscription', ops: 'subscription' });

  const first = await s.chainer.reconcile(beforeSnap);
  assert.equal(first.status, 'applied');
  const e = await s.overlay();
  const want = { primary: XAI, fallbacks: [next, 'litellm/default'] };
  assert.deepEqual(e.main.model, want);
  assert.deepEqual(e.ops.model, want);
  assert.deepEqual(e.main.subagents.model, want);
  const statePath = join(s.overlayDir, STATE_FILE);
  const stateRaw = await fs.readFile(statePath, 'utf8');
  const state = JSON.parse(stateRaw);
  for (const ref of [XAI, previous, next]) {
    assert.ok(
      state.knownSubscriptionRefs?.includes(ref),
      `expected ${ref} in persisted knownSubscriptionRefs`,
    );
  }

  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  assert.equal(
    await fs.readFile(statePath, 'utf8'),
    stateRaw,
    'steady tick must not rewrite the state file',
  );

  // Move default again and reset ops to the older model even though no seat's `written` names it.
  const doc = parseJson5(await s.raw());
  doc.entries.ops.model = { primary: XAI, fallbacks: [previous, 'litellm/default'] };
  await fs.writeFile(join(s.overlayDir, 'agents.local.json5'), JSON.stringify(doc));
  const secondChainer = s.make({ models: { xai: XAI, openai: later } });
  assert.equal((await secondChainer.reconcile(await snap(s))).status, 'applied');
  assert.deepEqual((await s.overlay()).ops.model, {
    primary: XAI,
    fallbacks: [later, 'litellm/default'],
  });

  // Sign-out restores main's exact recorded string base.
  s.gw.providers = [];
  assert.equal((await secondChainer.reconcile(await snap(s))).status, 'applied');
  assert.equal((await s.overlay()).main.model, 'litellm/default');
  await s.cleanup();
});

test('foreign pins stay untouched across a subscription default change', async () => {
  const previous = 'openai/gpt-5.5';
  const next = 'openai/gpt-5.6-terra';
  const entries = {
    codexPin: {
      name: 'CodexPin',
      model: { primary: 'openai-codex/gpt-5.5', fallbacks: ['litellm/default'] },
    },
    geminiPin: {
      name: 'GeminiPin',
      model: { primary: 'gemini/gemini-2.5-pro', fallbacks: ['litellm/default'] },
    },
    unrelatedOpenai: {
      name: 'UnrelatedOpenai',
      model: { primary: XAI, fallbacks: ['openai/gpt-4.1', 'litellm/default'] },
    },
    bareSubPin: { name: 'BareSubPin', model: previous },
    managed: {
      name: 'Managed',
      model: { primary: XAI, fallbacks: [previous, 'litellm/default'] },
    },
  };
  const s = await setup({
    entries,
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { models: { xai: XAI, openai: next } },
  });
  await fs.writeFile(
    join(s.overlayDir, STATE_FILE),
    JSON.stringify(
      {
        version: 1,
        seats: {
          managed: {
            model: {
              base: { value: 'litellm/default', refs: ['litellm/default'] },
              written: { primary: previous, fallbacks: ['litellm/default'] },
            },
          },
        },
      },
      null,
      2,
    ),
  );
  const beforeSnap = await snap(s);
  const policies = Object.fromEntries(
    (await s.chainer.seatPolicies(beforeSnap.list)).map((p) => [p.agentId, p.policy]),
  );
  assert.deepEqual(policies, {
    codexPin: 'pinned',
    geminiPin: 'pinned',
    unrelatedOpenai: 'pinned',
    bareSubPin: 'pinned',
    managed: 'subscription',
  });

  const r = await s.chainer.reconcile(beforeSnap);
  assert.equal(r.status, 'applied');
  const e = await s.overlay();
  assert.deepEqual(e.managed.model, { primary: XAI, fallbacks: [next, 'litellm/default'] });
  assert.deepEqual(e.codexPin.model, entries.codexPin.model);
  assert.deepEqual(e.geminiPin.model, entries.geminiPin.model);
  assert.deepEqual(e.unrelatedOpenai.model, entries.unrelatedOpenai.model);
  assert.equal(e.bareSubPin.model, entries.bareSubPin.model);
  await s.cleanup();
});

test('unchanged defaults keep existing behavior, and a stateless registry default is recognized', async () => {
  const s = await setup({
    entries: {
      main: { name: 'Main', model: 'litellm/default' },
      chained: { name: 'Chained', model: { primary: XAI, fallbacks: [OPENAI, 'litellm/default'] } },
      unrelated: {
        name: 'Unrelated',
        model: { primary: XAI, fallbacks: ['openai/gpt-4.1', 'litellm/default'] },
      },
    },
    defaults: { primary: 'litellm/default', fallbacks: [] },
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { models: { xai: XAI, openai: OPENAI } },
  });
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'applied');
  const e = await s.overlay();
  const want = { primary: XAI, fallbacks: [OPENAI, 'litellm/default'] };
  assert.deepEqual(e.main.model, want);
  assert.deepEqual(e.chained.model, want);
  assert.deepEqual(e.unrelated.model, {
    primary: XAI,
    fallbacks: ['openai/gpt-4.1', 'litellm/default'],
  });
  const statePath = join(s.overlayDir, STATE_FILE);
  const stateRaw = await fs.readFile(statePath, 'utf8');
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  assert.equal(await fs.readFile(statePath, 'utf8'), stateRaw);
  await s.cleanup();

  // No prior state file: a chain holding the canonical registry default is still recognized.
  const next = 'openai/gpt-5.6-terra';
  const fresh = await setup({
    entries: {
      seeded: { name: 'Seeded', model: { primary: XAI, fallbacks: [OPENAI, 'litellm/default'] } },
      unrelated: {
        name: 'Unrelated',
        model: { primary: XAI, fallbacks: ['openai/gpt-4.1', 'litellm/default'] },
      },
    },
    defaults: { primary: 'litellm/default', fallbacks: [] },
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { models: { xai: XAI, openai: next } },
  });
  assert.equal((await fresh.chainer.reconcile(await snap(fresh))).status, 'applied');
  const fe = await fresh.overlay();
  assert.deepEqual(fe.seeded.model, { primary: XAI, fallbacks: [next, 'litellm/default'] });
  assert.deepEqual(fe.unrelated.model, {
    primary: XAI,
    fallbacks: ['openai/gpt-4.1', 'litellm/default'],
  });
  await fresh.cleanup();
});

test('subscription default changes while no seats are tracked persist history for later seats', async () => {
  const terra = 'openai/gpt-5.6-terra';
  const later = 'openai/gpt-5.6-luna';
  const s = await setup({
    entries: {},
    providers: [oauth('xai'), oauth('openai')],
    reconcilerOptions: { models: { xai: XAI, openai: OPENAI } },
  });
  const statePath = join(s.overlayDir, STATE_FILE);

  // Fresh overlay with no tracked seats and only registry defaults must not write state.
  assert.equal((await s.chainer.reconcile(await snap(s))).status, 'noop');
  await assert.rejects(fs.access(statePath), 'registry defaults alone should not create state');

  // Move to an intermediate non-registry default with no tracked seats: history must persist.
  const firstChange = s.make({ models: { xai: XAI, openai: terra } });
  assert.equal((await firstChange.reconcile(await snap(s))).status, 'noop');
  const firstRaw = await fs.readFile(statePath, 'utf8');
  const firstState = JSON.parse(firstRaw);
  assert.deepEqual(firstState.seats, {});
  for (const ref of [XAI, terra]) {
    assert.ok(
      firstState.knownSubscriptionRefs?.includes(ref),
      `expected ${ref} in persisted knownSubscriptionRefs`,
    );
  }

  // Steady tick with the intermediate default must not rewrite the state file.
  assert.equal((await firstChange.reconcile(await snap(s))).status, 'noop');
  assert.equal(
    await fs.readFile(statePath, 'utf8'),
    firstRaw,
    'steady tick must not rewrite the state file',
  );

  // Move default again while still having no tracked seats: accumulated history must persist.
  const secondChange = s.make({ models: { xai: XAI, openai: later } });
  assert.equal((await secondChange.reconcile(await snap(s))).status, 'noop');
  const secondRaw = await fs.readFile(statePath, 'utf8');
  const secondState = JSON.parse(secondRaw);
  assert.deepEqual(secondState.seats, {});
  for (const ref of [XAI, terra, later]) {
    assert.ok(
      secondState.knownSubscriptionRefs?.includes(ref),
      `expected ${ref} in persisted knownSubscriptionRefs`,
    );
  }

  // Steady tick with the new default must not rewrite the state file.
  assert.equal((await secondChange.reconcile(await snap(s))).status, 'noop');
  assert.equal(
    await fs.readFile(statePath, 'utf8'),
    secondRaw,
    'steady tick must not rewrite the state file',
  );

  // Later seats appear: ops names the intermediate default and must be managed; pinned stays untouched.
  const pinnedModel = { primary: XAI, fallbacks: ['openai/gpt-4.1', 'litellm/default'] };
  await fs.writeFile(
    join(s.overlayDir, 'agents.local.json5'),
    JSON.stringify({
      entries: {
        ops: { name: 'Ops', model: { primary: XAI, fallbacks: [terra, 'litellm/default'] } },
        pinned: { name: 'Pinned', model: pinnedModel },
      },
    }),
  );
  const appeared = await snap(s);
  const policies = Object.fromEntries(
    (await secondChange.seatPolicies(appeared.list)).map((p) => [p.agentId, p.policy]),
  );
  assert.deepEqual(policies, { ops: 'subscription', pinned: 'pinned' });

  const applied = await secondChange.reconcile(appeared);
  assert.equal(applied.status, 'applied');
  const e = await s.overlay();
  assert.deepEqual(e.ops.model, { primary: XAI, fallbacks: [later, 'litellm/default'] });
  assert.deepEqual(e.pinned.model, pinnedModel);
  await s.cleanup();
});

function refsOfModel(value) {
  if (typeof value === 'string') return [value];
  return [value?.primary, ...(value?.fallbacks || [])].filter(Boolean);
}
