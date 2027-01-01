// Model-auth lane (MS02): device-code sign-in over a fake OpenClaw gateway WebSocket, logout,
// status reporting, and that no code, verification URL, email or token reaches the logs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DirectiveLoop } from '../src/directives.js';
import { GatewayRpc } from '../src/gateway.js';
import {
  createModelAuthHandlers,
  createModelAuthLane,
  isAuthStatusNotReadyError,
  isKeepCurrentPrompt,
  logoutPlansForAgent,
  MODEL_AUTH_MANIFEST,
  ModelAuthReporter,
  mapProviderStatus,
  normalizeLogoutRequest,
  profileBelongsToProvider,
  providerFamily,
  scrub,
  targetAgents,
  trustedVerificationUrl,
} from '../src/modelauth.js';
import { FakeGateway } from './fake_gateway.js';

const ADMIN = 'admin.owner@example.com';
const CODE = 'WXYZ-9876';
const VERIFY_URL = `https://accounts.x.ai/device?user_code=${CODE}`;
const EMAIL = 'casey.owner@example.com';
const TOKEN = 'fake-refresh-token-value-for-tests-only';

const deviceStep = (over = {}) => ({
  id: 'p-2',
  type: 'progress',
  executor: 'gateway',
  title: 'xAI OAuth',
  message: `Enter this one-time code.\n${VERIFY_URL}\nCode: ${CODE}`,
  externalUrl: VERIFY_URL,
  deviceCode: { code: CODE, expiresInMinutes: 15 },
  ...over,
});
const keepPrompt = {
  id: 's-keep',
  type: 'select',
  executor: 'client',
  message: 'Your current model restrictions may hide xAI models. Choose which models to show.',
  initialValue: 'keep',
  options: [
    { value: 'all', label: 'Show all xAI models' },
    { value: 'keep', label: 'Keep current restrictions' },
  ],
};

const xaiStatus = (over = {}) => ({
  ts: 1,
  providers: [
    {
      provider: 'xai',
      authProvider: 'xai',
      displayName: 'xAI',
      status: 'ok',
      expiry: { at: Date.parse('2026-11-01T00:00:00Z'), remainingMs: 1, label: '24d' },
      profiles: [
        {
          profileId: `xai:${EMAIL}`,
          type: 'oauth',
          status: 'ok',
          source: 'saved',
          email: EMAIL,
          logoutSupported: true,
          health: {
            cooldownUntil: 1700000000000,
            disabledUntil: 1800000000000,
            disabledReason: 'billing',
          },
        },
        {
          profileId: 'xai:apikey',
          type: 'api_key',
          status: 'static',
          source: 'saved',
          logoutSupported: true,
        },
      ],
      usage: {
        providerId: 'xai',
        windows: [{ label: 'week', usedPercent: 100 }],
        plan: 'SuperGrok',
        accountEmail: EMAIL,
      },
    },
    { provider: 'litellm', authProvider: 'litellm', status: 'static', profiles: [] },
  ],
  ...over,
});

class AuthGateway extends FakeGateway {
  constructor({ script = [], status = { main: xaiStatus() }, agentsList = null, ...rest } = {}) {
    super(rest);
    this.script = script;
    this.statusByAgent = status;
    this.agentsList = agentsList || {
      defaultId: 'main',
      mainKey: 'main',
      scope: 'per-sender',
      agents: [
        { id: 'main', model: { primary: 'xai/grok-4.7', fallbacks: ['litellm/default'] } },
        { id: 'ops', model: { primary: 'litellm/default' } },
        { id: 'eng', model: { primary: 'openai-codex/gpt-5.5' } },
      ],
    };
    this.login = null;
    this.answers = [];
    this.cancels = 0;
    this.logouts = [];
    this.statusCalls = [];
    this.pendingNext = null;
    this.pendingRelease = false;
  }

  handle(ws, f) {
    const { id, method, params } = f;
    const admin = () => ws.scopes.includes('operator.admin');
    if (method === 'agents.list') return ws.res(id, true, this.agentsList);
    if (method === 'models.authStatus') {
      this.statusCalls.push(params);
      const entry = this.statusByAgent[params.agentId];
      const st = typeof entry === 'function' ? entry(this.statusCalls.length, params) : entry;
      if (!st)
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: `unknown agent id "${params.agentId}"`,
        });
      if (st.__rpcError) return ws.res(id, false, undefined, st.__rpcError);
      return ws.res(id, true, st);
    }
    if (method === 'models.authLogin') {
      if (!admin())
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: 'Provider login requires an administrator connection.',
        });
      this.login = { params, ws, idx: 0, status: 'running' };
      return ws.res(id, true, { sessionId: params.sessionId, done: false, status: 'running' });
    }
    if (method === 'wizard.next') {
      if (params.sessionId !== this.login?.params.sessionId || ws !== this.login.ws)
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: 'wizard not found',
        });
      if (params.answer) this.answers.push(params.answer);
      return this.serve(ws, id);
    }
    if (method === 'wizard.cancel') {
      this.cancels++;
      if (this.login?.status === 'running') this.login.status = 'cancelled';
      if (this.pendingNext) {
        const p = this.pendingNext;
        this.pendingNext = null;
        p.ws.res(p.id, true, { done: true, status: 'cancelled', error: 'cancelled' });
      }
      return ws.res(id, true, { status: this.login?.status || 'cancelled' });
    }
    if (method === 'models.authLogout') {
      if (!admin())
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: 'missing scope: operator.admin',
        });
      this.logouts.push(params);
      return ws.res(id, true, {
        provider: params.provider,
        removedProfiles: params.profileIds || ['all'],
        abortedRunIds: [],
      });
    }
    return super.handle(ws, f);
  }

  serve(ws, id) {
    const l = this.login;
    if (l.status !== 'running') return ws.res(id, true, { done: true, status: l.status });
    const item = this.script[l.idx++];
    if (!item) {
      l.status = 'done';
      return ws.res(id, true, { done: true, status: 'done' });
    }
    if (item.hold) {
      this.pendingNext = { ws, id };
      if (this.pendingRelease) this.release();
      return undefined;
    }
    if (item.drop) {
      ws.closed = true;
      setTimeout(() => ws.onclose?.(), 0);
      return undefined;
    }
    if (item.error) {
      l.status = 'error';
      return ws.res(id, true, { done: true, status: 'error', error: item.error });
    }
    return ws.res(id, true, { done: false, step: item, status: 'running' });
  }

  release() {
    const p = this.pendingNext;
    this.pendingNext = null;
    if (p) {
      this.pendingRelease = false;
      this.serve(p.ws, p.id);
      return;
    }
    // A release that arrives before wizard.next holds must still complete the
    // later hold. Otherwise a loaded suite waits out the login timeout.
    this.pendingRelease = true;
  }
}

class FakeKube {
  constructor(ann = {}) {
    this.cm = { metadata: { annotations: ann }, data: {} };
    this.patches = [];
  }
  async getConfigMap() {
    return this.cm;
  }
  async patchConfigMap(_n, patch) {
    this.patches.push(patch);
    Object.assign(this.cm.metadata.annotations, patch.metadata?.annotations || {});
    Object.assign(this.cm.data, patch.data || {});
  }
}

class FakeControlApi {
  constructor({ progressStatus = () => 200, putStatus = 200 } = {}) {
    this.enabled = true;
    this.progress = [];
    this.results = [];
    this.audits = [];
    this.puts = [];
    this.progressStatus = progressStatus;
    this.putStatus = putStatus;
  }
  async postDirectiveProgress(id, progress) {
    this.progress.push({ id, progress });
    const s = this.progressStatus(this.progress.length, progress);
    if (s !== 200) {
      const e = new Error(`control api POST /progress -> ${s}`);
      e.status = s;
      throw e;
    }
    return { ok: true };
  }
  async putModelAuthStatus(body) {
    if (this.putStatus !== 200) {
      const e = new Error(`control api PUT -> ${this.putStatus}`);
      e.status = this.putStatus;
      throw e;
    }
    this.puts.push(body);
    return { ok: true };
  }
  async postDirectiveResult(id, status, result) {
    this.results.push({ id, status, result });
  }
  async postAudit(event, data, subject) {
    this.audits.push({ event, data, subject });
  }
}

const cfg = {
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
  },
};

const directive = (type, params, id = 'ma-0001-aaaa') =>
  JSON.stringify({
    id,
    type,
    reason: 'sign in',
    ticket: '',
    requester: 'casey@brightwire.ai',
    params,
  });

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

function setup({
  gw,
  api = new FakeControlApi(),
  handlerOptions = {},
  params = { agentId: 'main', authChoice: 'xai/xai-oauth' },
  type = 'model-auth-login',
} = {}) {
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const reporter = new ModelAuthReporter({ rpc, controlApi: api });
  const kube = new FakeKube({ [cfg.modelAuth.directiveAnnotation]: directive(type, params) });
  const lane = createModelAuthLane({
    kube,
    controlApi: api,
    config: cfg,
    rpc,
    reporter,
    sleep: async () => {},
    handlerOptions: {
      heartbeatMs: 20,
      annotationPollMs: 20,
      loginTimeoutMs: 5_000,
      ...handlerOptions,
    },
  });
  return { rpc, reporter, kube, lane, api };
}

function assertNoSecrets(lines) {
  const text = lines.join('\n');
  for (const s of [CODE, VERIFY_URL, 'accounts.x.ai', EMAIL, TOKEN])
    assert.ok(!text.includes(s), `log leaked ${s}`);
}

async function waitFor(predicate, label, timeoutMs = 2_000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setImmediate(r));
  }
}

async function waitForHold(gw) {
  await waitFor(() => gw.pendingNext, 'wizard hold');
}

test('manifest and helpers', () => {
  assert.deepEqual(
    [...MODEL_AUTH_MANIFEST],
    [
      'model-auth-login',
      'model-auth-logout',
      'model-auth-refresh',
      'model-auth-clear-cooldown',
      'model-auth-probe',
    ],
  );
  assert.equal(providerFamily('openai-codex'), 'openai');
  assert.equal(providerFamily('xai'), 'xai');
  assert.equal(providerFamily('litellm'), null);
  assert.equal(isKeepCurrentPrompt(keepPrompt), true);
  assert.equal(
    isKeepCurrentPrompt({
      ...keepPrompt,
      options: [...keepPrompt.options, { value: 'set-default', label: 'Make default' }],
    }),
    false,
  );
  assert.equal(isKeepCurrentPrompt({ type: 'confirm', message: 'Keep current model?' }), false);
  for (const ok of [
    VERIFY_URL,
    'https://auth.openai.com/codex/device',
    'https://chatgpt.com/device',
    'https://x.ai/d',
  ])
    assert.ok(trustedVerificationUrl(ok), ok);
  for (const bad of [
    'http://auth.openai.com/codex/device',
    'https://evil-openai.com/x',
    'https://x.ai.evil.com/',
    'https://user:pw@auth.x.ai/',
    'javascript:alert(1)',
    42,
  ])
    assert.equal(trustedVerificationUrl(bad), undefined, String(bad));
  const s = scrub(`failed for ${EMAIL} at ${VERIFY_URL} code ${CODE}`, [CODE]);
  assert.ok(!s.includes(EMAIL) && !s.includes('accounts.x.ai') && !s.includes(CODE));
});

test('login happy path: device code posted as progress, note acked, keep-restrictions answered, done with status; email only in the result endpoint', async () => {
  const gw = new AuthGateway({
    script: [
      { id: 'p-1', type: 'progress', executor: 'gateway', message: 'Starting xAI OAuth...' },
      deviceStep(),
      {
        id: 'n-1',
        type: 'note',
        executor: 'client',
        title: 'Provider notes',
        message: 'xAI may label the consent app as Grok Build.',
      },
      keepPrompt,
    ],
  });
  const { lane, api, kube } = setup({ gw });
  const cap = captureLogs();
  try {
    const p = await lane.pollOnce();
    assert.equal(p.action, 'execute');
  } finally {
    cap.restore();
  }
  // Admin session, login params, answers.
  assert.ok(gw.connects.every((c) => c.scopes.includes('operator.admin')));
  assert.equal(gw.login.params.agentId, 'main');
  assert.equal(gw.login.params.authChoice, 'xai/xai-oauth');
  assert.match(gw.login.params.sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(gw.answers, [{ stepId: 'n-1' }, { stepId: 's-keep', value: 'keep' }]);
  assert.equal(gw.cancels, 0);
  // Progress.
  const stages = api.progress.map((x) => x.progress.stage);
  assert.equal(stages[0], 'starting');
  assert.equal(stages.at(-1), 'saving');
  const dc = api.progress.find((x) => x.progress.stage === 'device-code').progress;
  assert.equal(dc.userCode, CODE);
  assert.equal(dc.verificationUrl, VERIFY_URL);
  assert.ok(Date.parse(dc.expiresAt) > Date.now() + 14 * 60_000);
  // Result endpoint has the email, the local record and audit do not.
  const r = api.results[0];
  assert.equal(r.status, 'done');
  assert.deepEqual(r.result, {
    provider: 'xai',
    status: 'ok',
    expiresAt: '2026-11-01T00:00:00.000Z',
    accountEmail: EMAIL,
  });
  const ann = JSON.parse(kube.cm.metadata.annotations['axle.dev/model-auth-directive-result']);
  assert.equal(ann.status, 'done');
  assert.equal(ann.result.accountEmail, undefined);
  assert.ok(kube.cm.data['last-model-auth-result']);
  assert.equal(kube.cm.data['last-result'], undefined, 'serial lane record untouched');
  assert.ok(!JSON.stringify(api.audits).includes(EMAIL));
  assert.ok(!JSON.stringify(lane.history).includes(EMAIL));
  // Status PUT after the directive.
  assert.equal(api.puts.length, 1);
  assertNoSecrets(cap.lines);
  assert.ok(cap.lines.some((l) => l.includes('"stage":"device-code"')));
});

test('code expiry: the wizard is cancelled and the directive fails with reason expired', async () => {
  const gw = new AuthGateway({
    script: [deviceStep({ deviceCode: { code: CODE, expiresInMinutes: 1 } }), { hold: true }],
  });
  const { lane, api } = setup({ gw, handlerOptions: { minuteMs: 60 } });
  const cap = captureLogs();
  try {
    await lane.pollOnce();
  } finally {
    cap.restore();
  }
  assert.equal(gw.cancels, 1);
  assert.equal(api.results[0].status, 'failed');
  assert.equal(api.results[0].result.code, 'expired');
  assert.match(api.results[0].result.error, /code expired/);
  assertNoSecrets(cap.lines);
});

test('overall timeout before any code: cancelled, reason timeout', async () => {
  const gw = new AuthGateway({ script: [{ hold: true }] });
  const { lane, api } = setup({ gw, handlerOptions: { loginTimeoutMs: 80 } });
  await lane.pollOnce();
  assert.equal(gw.cancels, 1);
  assert.equal(api.results[0].result.code, 'timeout');
});

test('hub-side cancel: progress answers 409 while waiting -> wizard.cancel, failed reason cancelled', async () => {
  const gw = new AuthGateway({ script: [deviceStep(), { hold: true }] });
  const api = new FakeControlApi({ progressStatus: (n) => (n >= 3 ? 409 : 200) });
  const { lane } = setup({ gw, api });
  await lane.pollOnce();
  assert.equal(gw.cancels, 1);
  assert.equal(api.results[0].status, 'failed');
  assert.equal(api.results[0].result.code, 'cancelled');
});

test('hub cancel clears the lane annotation: wizard.cancel, no further progress, late 409 on the result is quiet', async () => {
  const gw = new AuthGateway({ script: [deviceStep(), { hold: true }] });
  const api = new FakeControlApi();
  const { lane, kube } = setup({ gw, api, handlerOptions: { heartbeatMs: 10_000 } });
  api.postDirectiveResult = async (id, status, result) => {
    api.results.push({ id, status, result });
    const e = new Error('control api POST result -> 409');
    e.status = 409;
    throw e;
  };
  const run = lane.pollOnce();
  await waitForHold(gw);
  assert.ok(api.progress.some((x) => x.progress.stage === 'device-code'));
  const posted = api.progress.length;
  delete kube.cm.metadata.annotations['axle.dev/model-auth-directive'];
  const cap = captureLogs();
  try {
    await run;
  } finally {
    cap.restore();
  }
  assert.equal(gw.cancels, 1);
  assert.equal(api.progress.length, posted, 'no progress after the cancel');
  assert.deepEqual(api.results[0].result, {
    provider: 'xai',
    error: 'sign-in cancelled',
    code: 'cancelled',
    cancelled: true,
  });
  assert.ok(
    !cap.lines.some((l) => l.includes('"level":"warn"') && l.includes('result report failed')),
  );
  // A different id in the annotation counts as cancel too.
  const gw2 = new AuthGateway({ script: [deviceStep(), { hold: true }] });
  const s2 = setup({ gw: gw2 });
  const run2 = s2.lane.pollOnce();
  await waitForHold(gw2);
  s2.kube.cm.metadata.annotations['axle.dev/model-auth-directive'] = directive(
    'model-auth-refresh',
    {},
    'ma-0002-bbbb',
  );
  await run2;
  assert.equal(gw2.cancels, 1);
  assert.equal(s2.api.results[0].result.code, 'cancelled');
});

test('an untrusted verification URL is not forwarded (code still is)', async () => {
  const gw = new AuthGateway({
    script: [deviceStep({ externalUrl: `https://phish.example.com/device?c=${CODE}` })],
  });
  const { lane, api } = setup({ gw });
  await lane.pollOnce();
  const dc = api.progress.find((x) => x.progress.stage === 'device-code').progress;
  assert.equal(dc.verificationUrl, undefined);
  assert.equal(dc.userCode, CODE);
  assert.equal(api.results[0].status, 'done');
});

test('gateway-side cancel (wizard reports cancelled) fails the directive as cancelled', async () => {
  const gw = new AuthGateway({ script: [deviceStep(), { hold: true }] });
  const { lane, api } = setup({ gw });
  const run = lane.pollOnce();
  await waitForHold(gw);
  gw.login.status = 'cancelled';
  gw.release();
  await run;
  assert.equal(api.results[0].result.code, 'cancelled');
});

test('a prompt needing real input (set default model) is never answered: cancel + failed input-required', async () => {
  const gw = new AuthGateway({
    script: [
      deviceStep(),
      {
        id: 'c-1',
        type: 'confirm',
        executor: 'client',
        message: 'Set xai/grok-4.7 as the default model?',
        initialValue: true,
      },
    ],
  });
  const { lane, api } = setup({ gw });
  await lane.pollOnce();
  assert.equal(gw.cancels, 1);
  assert.deepEqual(gw.answers, []);
  assert.equal(api.results[0].status, 'failed');
  assert.equal(api.results[0].result.code, 'input-required');
  // A select that is not the keep-restrictions prompt is refused too.
  const gw2 = new AuthGateway({
    script: [
      {
        id: 's-1',
        type: 'select',
        executor: 'client',
        message: 'Default model',
        options: [
          { value: 'xai/grok-4.7', label: 'grok' },
          { value: 'keep', label: 'Keep current' },
        ],
      },
    ],
  });
  const s2 = setup({ gw: gw2 });
  await s2.lane.pollOnce();
  assert.deepEqual(gw2.answers, []);
  assert.equal(s2.api.results[0].result.code, 'input-required');
});

test('connection drop mid sign-in: failed reason connection-lost, sidecar keeps running', async () => {
  const gw = new AuthGateway({ script: [deviceStep(), { drop: true }] });
  const { lane, api } = setup({ gw });
  await lane.pollOnce();
  assert.equal(api.results[0].status, 'failed');
  assert.equal(api.results[0].result.code, 'connection-lost');
});

test('gateway wizard error text is scrubbed of code, URL and email', async () => {
  const gw = new AuthGateway({
    script: [
      deviceStep(),
      { error: `token exchange failed for ${EMAIL} (${CODE}) see ${VERIFY_URL}` },
    ],
  });
  const { lane, api } = setup({ gw });
  const cap = captureLogs();
  try {
    await lane.pollOnce();
  } finally {
    cap.restore();
  }
  const r = api.results[0].result;
  assert.equal(r.code, 'gateway-error');
  for (const s of [EMAIL, CODE, 'accounts.x.ai']) assert.ok(!r.error.includes(s), r.error);
  assertNoSecrets(cap.lines);
});

test('invalid params are rejected without touching the gateway', async () => {
  const gw = new AuthGateway();
  const { lane, api } = setup({ gw, params: { agentId: 'Main!', authChoice: 'xai/xai-oauth' } });
  await lane.pollOnce();
  assert.equal(api.results[0].status, 'rejected');
  assert.equal(gw.connects.length, 0);
  const s2 = setup({
    gw: new AuthGateway(),
    params: { agentId: 'main', authChoice: 'anthropic/claude-cli' },
  });
  await s2.lane.pollOnce();
  assert.equal(s2.api.results[0].status, 'rejected');
  const s3 = setup({ gw: new AuthGateway(), type: 'restart', params: {} });
  await s3.lane.pollOnce();
  assert.equal(
    s3.api.results[0].status,
    'rejected',
    'serial types are not in the model-auth manifest',
  );
});

function openaiStatus(profileIds, { provider = 'openai' } = {}) {
  return {
    ts: 1,
    providers: [
      {
        provider,
        authProvider: provider,
        status: 'ok',
        profiles: [
          ...profileIds.map((profileId) => ({
            profileId,
            type: 'oauth',
            status: 'ok',
            logoutSupported: true,
          })),
          {
            profileId: `${provider}:apikey`,
            type: 'api_key',
            status: 'static',
            logoutSupported: true,
          },
        ],
      },
    ],
  };
}

test('logout request validation: profile ids must belong to the provider; * is every agent', () => {
  assert.deepEqual(normalizeLogoutRequest({ agentId: 'main', provider: 'openai' }), {
    agentId: 'main',
    provider: 'openai',
    profileIds: null,
  });
  assert.deepEqual(
    normalizeLogoutRequest({
      agentId: '*',
      provider: 'openai',
      profileIds: [`openai:${EMAIL}`, `openai-codex:${ADMIN}`],
    }),
    {
      agentId: '*',
      provider: 'openai',
      profileIds: [`openai:${EMAIL}`, `openai-codex:${ADMIN}`],
    },
  );
  assert.equal(
    normalizeLogoutRequest({ agentId: 'Main', provider: 'openai' }).error,
    'invalid agentId',
  );
  assert.equal(
    normalizeLogoutRequest({ agentId: '*', provider: 'anthropic' }).error,
    'unsupported provider',
  );
  for (const profileIds of [
    [],
    [`xai:${EMAIL}`],
    [`openai:${EMAIL}`, `openai:${EMAIL}`],
    ['openai:'],
    [`openai:${'a'.repeat(201)}`],
    'openai:x',
  ]) {
    assert.equal(
      normalizeLogoutRequest({ agentId: 'main', provider: 'openai', profileIds }).error,
      'invalid profileIds',
      JSON.stringify(profileIds),
    );
  }
  assert.equal(profileBelongsToProvider(`openai-codex:${EMAIL}`, 'openai'), true);
  assert.equal(profileBelongsToProvider(`xai:${EMAIL}`, 'openai'), false);
  const st = {
    providers: [
      {
        provider: 'openai-codex',
        authProvider: 'openai',
        profiles: [
          { profileId: `openai-codex:${EMAIL}`, type: 'oauth', logoutSupported: true },
          { profileId: `openai-codex:${ADMIN}`, type: 'token', logoutSupported: true },
          { profileId: 'openai-codex:key', type: 'api_key', logoutSupported: true },
          {
            profileId: 'openai-codex:ext',
            type: 'oauth',
            logoutSupported: true,
            externallyManaged: true,
          },
        ],
      },
    ],
  };
  assert.deepEqual(logoutPlansForAgent(st, 'openai', [`openai-codex:${EMAIL}`]), {
    plans: [{ provider: 'openai-codex', profileIds: [`openai-codex:${EMAIL}`] }],
    found: [`openai-codex:${EMAIL}`],
  });
  assert.deepEqual(logoutPlansForAgent(st, 'openai', null).plans[0].profileIds, [
    `openai-codex:${EMAIL}`,
    `openai-codex:${ADMIN}`,
  ]);
  assert.deepEqual(
    logoutPlansForAgent(st, 'openai', ['openai-codex:key', 'openai-codex:ext']).found,
    [],
  );
});

test('logout removes only the provider OAuth profiles (API key kept), then reports status', async () => {
  const gw = new AuthGateway();
  const { lane, api } = setup({
    gw,
    type: 'model-auth-logout',
    params: { agentId: 'main', provider: 'xai' },
  });
  const cap = captureLogs();
  try {
    await lane.pollOnce();
  } finally {
    cap.restore();
  }
  assert.deepEqual(gw.logouts, [
    { agentId: 'main', provider: 'xai', profileIds: [`xai:${EMAIL}`] },
  ]);
  assert.equal(api.results[0].status, 'done');
  assert.deepEqual(api.results[0].result, { provider: 'xai', status: 'signed-out' });
  assert.equal(api.puts.length, 1);
  assertNoSecrets(cap.lines);
  // Nothing signed in for openai: no logout call.
  const gw2 = new AuthGateway();
  const s2 = setup({
    gw: gw2,
    type: 'model-auth-logout',
    params: { agentId: 'main', provider: 'openai' },
  });
  await s2.lane.pollOnce();
  assert.deepEqual(gw2.logouts, []);
  assert.equal(s2.api.results[0].result.status, 'not-signed-in');
});

test('logout profileIds removes only those sign-ins and rejects an id that is not removable there', async () => {
  const drop = `openai:${EMAIL}`;
  const keep = `openai:${ADMIN}`;
  const gw = new AuthGateway({ status: { main: openaiStatus([drop, keep]) } });
  const { lane, api } = setup({
    gw,
    type: 'model-auth-logout',
    params: { agentId: 'main', provider: 'openai', profileIds: [drop] },
  });
  const cap = captureLogs();
  try {
    await lane.pollOnce();
  } finally {
    cap.restore();
  }
  assert.deepEqual(gw.logouts, [{ agentId: 'main', provider: 'openai', profileIds: [drop] }]);
  assert.equal(api.results[0].result.status, 'signed-out');
  assertNoSecrets(cap.lines);
  assert.ok(!cap.lines.join('\n').includes(ADMIN));
  // Named id is an API key on this agent: nothing is removed.
  const gwKey = new AuthGateway({ status: { main: openaiStatus([keep]) } });
  const bad = setup({
    gw: gwKey,
    type: 'model-auth-logout',
    params: { agentId: 'main', provider: 'openai', profileIds: ['openai:apikey'] },
  });
  await bad.lane.pollOnce();
  assert.equal(bad.api.results[0].status, 'rejected');
  assert.deepEqual(gwKey.logouts, []);
  // The profile exists on eng, not on main.
  const gwOther = new AuthGateway({
    agentsList: { defaultId: 'main', agents: [{ id: 'main' }, { id: 'eng' }] },
    status: { main: openaiStatus([keep]), eng: openaiStatus([drop]) },
  });
  const other = setup({
    gw: gwOther,
    type: 'model-auth-logout',
    params: { agentId: 'main', provider: 'openai', profileIds: [drop] },
  });
  await other.lane.pollOnce();
  assert.equal(other.api.results[0].status, 'rejected');
  assert.deepEqual(gwOther.logouts, []);
  // Shape failures never open a gateway session.
  const gwShape = new AuthGateway();
  const shape = setup({
    gw: gwShape,
    type: 'model-auth-logout',
    params: { agentId: 'main', provider: 'openai', profileIds: [`xai:${EMAIL}`] },
  });
  await shape.lane.pollOnce();
  assert.equal(shape.api.results[0].status, 'rejected');
  assert.equal(gwShape.connects.length, 0);
});

test('logout agentId * removes the named profile on every agent that has it, and nowhere else', async () => {
  const drop = `openai:${EMAIL}`;
  const keep = `openai:${ADMIN}`;
  const gw = new AuthGateway({
    agentsList: { defaultId: 'main', agents: [{ id: 'main' }, { id: 'eng' }, { id: 'ops' }] },
    status: {
      main: openaiStatus([drop, keep]),
      eng: openaiStatus([drop]),
      ops: { ts: 1, providers: [{ provider: 'litellm', status: 'static', profiles: [] }] },
    },
  });
  const { lane, api } = setup({
    gw,
    type: 'model-auth-logout',
    params: { agentId: '*', provider: 'openai', profileIds: [drop] },
  });
  const cap = captureLogs();
  try {
    await lane.pollOnce();
  } finally {
    cap.restore();
  }
  assert.deepEqual(gw.logouts, [
    { agentId: 'main', provider: 'openai', profileIds: [drop] },
    { agentId: 'eng', provider: 'openai', profileIds: [drop] },
  ]);
  assert.equal(api.results[0].result.status, 'signed-out');
  assertNoSecrets(cap.lines);
  // No profileIds: every removable sign-in on every agent, API keys kept.
  const gwAll = new AuthGateway({
    agentsList: { defaultId: 'main', agents: [{ id: 'main' }, { id: 'eng' }] },
    status: { main: openaiStatus([drop, keep]), eng: openaiStatus([keep]) },
  });
  const all = setup({
    gw: gwAll,
    type: 'model-auth-logout',
    params: { agentId: '*', provider: 'openai' },
  });
  await all.lane.pollOnce();
  assert.deepEqual(gwAll.logouts, [
    { agentId: 'main', provider: 'openai', profileIds: [drop, keep] },
    { agentId: 'eng', provider: 'openai', profileIds: [keep] },
  ]);
  const missing = setup({
    gw: new AuthGateway({
      agentsList: { defaultId: 'main', agents: [{ id: 'main' }] },
      status: { main: openaiStatus([keep]) },
    }),
    type: 'model-auth-logout',
    params: { agentId: '*', provider: 'openai', profileIds: [drop] },
  });
  await missing.lane.pollOnce();
  assert.equal(missing.api.results[0].status, 'rejected');
  assert.equal(
    missing.api.results[0].result.error,
    'profileIds must name removable sign-in profiles for this provider',
  );
});

test('status mapping: agents with openai/xai chains + default; contract PUT shape incl. health; refresh directive', async () => {
  assert.deepEqual(
    targetAgents({
      defaultId: 'ops',
      agents: [
        { id: 'main', model: { primary: 'xai/grok-4.7' } },
        { id: 'ops', model: { primary: 'litellm/default' } },
        { id: 'x', model: { primary: 'litellm/a', fallbacks: ['openai/gpt-5.5'] } },
        { id: 'y' },
      ],
    }).map((t) => t.agentId),
    ['main', 'ops', 'x'],
  );
  const mapped = mapProviderStatus(xaiStatus().providers[0]);
  assert.deepEqual(mapped, {
    provider: 'xai',
    status: 'ok',
    expiresAt: '2026-11-01T00:00:00.000Z',
    health: {
      cooldownUntil: 1700000000000,
      disabledUntil: 1800000000000,
      disabledReason: 'billing',
    },
    accountEmail: EMAIL,
    usage: { plan: 'SuperGrok', windows: [{ label: 'week', usedPercent: 100 }] },
  });
  assert.equal(
    mapProviderStatus({
      provider: 'openai',
      status: 'expired',
      profiles: [{ type: 'oauth', status: 'expired', reasonCode: 'refresh_failed' }],
    }).reasonCode,
    'refresh_failed',
  );
  // Two profiles, one healthy: no provider health.
  assert.equal(
    mapProviderStatus({
      provider: 'xai',
      status: 'ok',
      profiles: [{ type: 'oauth', health: { disabledUntil: 5 } }, { type: 'oauth' }],
    }).health,
    undefined,
  );
  const shared = {
    provider: 'openai-codex',
    status: 'ok',
    usage: { plan: 'plus', windows: [{ label: '5h', usedPercent: 40, resetAt: 99 }] },
    profiles: [
      {
        type: 'oauth',
        usageRecord: {
          fallbacks: 2,
          tokensByAgent: [
            { agentId: 'main', prompt: 10, completion: 1, total: 11 },
            { agentId: 'research', prompt: 3, completion: 1, total: 4 },
          ],
          windows: [{ label: '5h', usedPercent: 30 }],
        },
      },
      {
        type: 'oauth',
        usageRecord: {
          fallbacks: 5,
          tokensByAgent: [{ agentId: 'main', prompt: 8, completion: 2, total: 9 }],
          windows: [{ label: '5h', usedPercent: 88, resetAt: 100 }],
          exhausted: true,
        },
      },
    ],
  };
  const rolled = mapProviderStatus(shared);
  assert.equal(rolled.usage.plan, 'plus');
  assert.equal(rolled.usage.fallbacks, 5);
  assert.equal(rolled.usage.exhausted, true);
  assert.equal(rolled.usage.windows[0].usedPercent, 88);
  assert.equal(rolled.usage.windows[0].resetAt, 100);
  assert.deepEqual(rolled.usage.tokensByAgent, [
    { agentId: 'main', prompt: 10, completion: 2, total: 11 },
    { agentId: 'research', prompt: 3, completion: 1, total: 4 },
  ]);
  assert.ok(!JSON.stringify(rolled).includes('access'));

  const gw = new AuthGateway({
    status: {
      main: xaiStatus(),
      eng: {
        ts: 1,
        providers: [
          { provider: 'openai-codex', authProvider: 'openai', status: 'missing', profiles: [] },
        ],
      },
    },
  });
  const { lane, api } = setup({ gw, type: 'model-auth-refresh', params: { agentId: 'main' } });
  await lane.pollOnce();
  assert.equal(api.results[0].status, 'done');
  assert.deepEqual(api.results[0].result, { status: 'reported' });
  const body = api.puts[0];
  assert.ok(Date.parse(body.reportedAt));
  assert.deepEqual(
    body.agents.map((a) => a.agentId),
    ['main', 'eng'],
  );
  assert.deepEqual(body.agents[0].chain, ['xai/grok-4.7', 'litellm/default']);
  assert.deepEqual(
    body.agents[0].providers.map((p) => p.provider),
    ['xai'],
    'non-subscription providers are not reported',
  );
  assert.deepEqual(body.agents[1].providers, [{ provider: 'openai-codex', status: 'missing' }]);
  assert.deepEqual(
    gw.statusCalls.find((c) => c.agentId === 'main'),
    { agentId: 'main', refresh: true },
  );
  assert.deepEqual(
    gw.statusCalls.find((c) => c.agentId === 'eng'),
    { agentId: 'eng' },
  );
  assert.ok(!JSON.stringify(body).includes(TOKEN));
});

test('reporter tick never throws: PUT failure and gateway failure are logged and retried next tick', async () => {
  const gw = new AuthGateway();
  const api = new FakeControlApi({ putStatus: 503 });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 500,
  });
  const reporter = new ModelAuthReporter({ rpc, controlApi: api });
  const cap = captureLogs();
  try {
    assert.equal(await reporter.tick(), null);
    assert.equal(reporter.lastError.status, 503);
    const bad = new ModelAuthReporter({
      rpc: new GatewayRpc({
        url: 'http://127.0.0.1:3737',
        token: 'wrong',
        WebSocketImpl: gw.socketClass(),
        timeoutMs: 500,
      }),
      controlApi: new FakeControlApi(),
    });
    assert.equal(await bad.tick(), null);
    assert.ok(bad.lastError);
    api.putStatus = 200;
    // `eng` has no status on this gateway: that agent is skipped and logged, the rest is reported.
    assert.equal((await reporter.tick()).agents, 1);
    assert.deepEqual(
      api.puts[0].agents.map((a) => a.agentId),
      ['main'],
    );
  } finally {
    cap.restore();
  }
  assertNoSecrets(cap.lines);
});

test('lanes are independent: a serial directive completes while a sign-in waits for its code to be entered', async () => {
  const gw = new AuthGateway({ script: [deviceStep(), { hold: true }] });
  const { lane, api, kube } = setup({ gw });
  kube.cm.metadata.annotations['axle.dev/directive'] = JSON.stringify({
    id: 'serial-0001-aaaa',
    type: 'run-diagnostic',
    params: {},
  });
  const serial = new DirectiveLoop({
    kube,
    controlApi: api,
    config: cfg,
    handlers: { 'run-diagnostic': async () => ({ ok: true }) },
  });
  const login = lane.pollOnce();
  await waitForHold(gw);
  assert.equal(lane.current?.type, 'model-auth-login');
  await serial.pollOnce();
  assert.equal(api.results.find((r) => r.id === 'serial-0001-aaaa')?.status, 'done');
  assert.equal(
    api.results.find((r) => r.id === 'ma-0001-aaaa'),
    undefined,
    'login still running',
  );
  gw.release(); // script exhausted -> done
  await login;
  assert.equal(api.results.find((r) => r.id === 'ma-0001-aaaa').status, 'done');
  assert.ok(
    kube.cm.metadata.annotations['axle.dev/directive-result'] &&
      kube.cm.metadata.annotations['axle.dev/model-auth-directive-result'],
  );
});

test('release before the wizard hold still completes the waiting sign-in', async () => {
  const gw = new AuthGateway({ script: [deviceStep(), { hold: true }] });
  const { lane, api } = setup({ gw });
  const login = lane.pollOnce();
  // Full-suite load can delay the fake socket past a fixed sleep. Releasing
  // before the hold is recorded must not leave wizard.next waiting until the
  // login timeout.
  gw.release();
  await login;
  assert.equal(api.results[0].status, 'done');
});

test('GatewayRpc long-lived session forwards event frames and keeps request correlation', async () => {
  const gw = new AuthGateway();
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 500,
  });
  await assert.rejects(
    rpc.longSession(async () => 1, { scopes: ['operator.admin'] }),
    /explicit lifetimeMs/,
  );
  const events = [];
  const out = await rpc.longSession(
    async (call) => {
      gw.lastSocket.emit({ type: 'event', event: 'tick', payload: { n: 1 } });
      const [a, b] = await Promise.all([
        call('agents.list', {}),
        call('models.authStatus', { agentId: 'main' }),
      ]);
      await waitFor(() => events.includes('tick'), 'gateway event');
      return { a: a.defaultId, b: b.providers[0].provider };
    },
    { scopes: ['operator.admin'], lifetimeMs: 5000, onEvent: (f) => events.push(f.event) },
  );
  assert.deepEqual(out, { a: 'main', b: 'xai' });
  assert.deepEqual(events, ['tick']);
  assert.equal('caps' in gw.connects[0], false, 'longSession does not auto-request tool-events');
});

test('clear-cooldown asks the gateway to clear one profile and does not log the id', async () => {
  const profileId = 'xai:admin@brightwire.ai';
  const calls = [];
  const rpc = {
    enabled: true,
    async longSession(fn, opts) {
      assert.deepEqual(opts.scopes, ['operator.admin']);
      return fn(async (method, params) => {
        calls.push({ method, params });
        return { cleared: true };
      });
    },
  };
  const handlers = createModelAuthHandlers({ rpc, reporter: { tick: async () => {} } });
  const cap = captureLogs();
  let result;
  try {
    result = await handlers['model-auth-clear-cooldown']({
      id: 'ma-clear',
      params: { agentId: 'main', profileId },
    });
  } finally {
    cap.restore();
  }
  assert.deepEqual(calls, [
    { method: 'models.authClearCooldown', params: { agentId: 'main', profileId } },
  ]);
  assert.deepEqual(result, { provider: 'xai', status: 'cleared' });
  assert.ok(!cap.lines.join('\n').includes(profileId));
  assert.ok(!cap.lines.join('\n').includes('admin@brightwire.ai'));
  const quiet = await handlers['model-auth-clear-cooldown']({
    id: 'ma-clear-2',
    params: { agentId: 'main', profileId },
  });
  assert.equal(quiet.status, 'cleared');
  rpc.longSession = async (fn) => fn(async () => ({ cleared: false }));
  assert.equal(
    (
      await handlers['model-auth-clear-cooldown']({
        id: 'ma-clear-3',
        params: { agentId: 'main', profileId },
      })
    ).status,
    'already-clear',
  );
  assert.equal(
    (
      await handlers['model-auth-clear-cooldown']({
        id: 'ma-clear-4',
        params: { agentId: 'Bad', profileId },
      })
    ).code,
    'invalid-params',
  );
  const boom = Object.assign(new Error(`missing ${profileId}`), {});
  rpc.longSession = async () => {
    throw boom;
  };
  const failed = await handlers['model-auth-clear-cooldown']({
    id: 'ma-clear-5',
    params: { agentId: 'main', profileId },
  });
  assert.equal(failed.code, 'gateway-error');
  assert.ok(!failed.error.includes(profileId));
  assert.ok(!failed.error.includes('admin@brightwire.ai'));
});

test('xai login succeeds when OpenClaw reports OPENCLAW_CONFIG_READONLY after saving healthy credentials', async () => {
  const readonlyErr =
    'Credentials saved, but provider settings could not be applied: Config is externally managed (`OPENCLAW_CONFIG_READONLY=1`), so OpenClaw treats openclaw.json as immutable.';
  const gwOk = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
  });
  const { lane: laneOk, api: apiOk } = setup({
    gw: gwOk,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
  });
  await laneOk.pollOnce();
  assert.equal(apiOk.results[0].status, 'done');
  assert.equal(apiOk.results[0].result.provider, 'xai');
  assert.equal(apiOk.results[0].result.status, 'ok');

  // If models.authStatus does NOT confirm a healthy credential, still fail cleanly.
  const gwBad = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
    status: {
      main: { providers: [{ provider: 'xai', status: 'missing', profiles: [] }] },
    },
  });
  const { lane: laneBad, api: apiBad } = setup({
    gw: gwBad,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
  });
  await laneBad.pollOnce();
  assert.equal(apiBad.results[0].status, 'failed');
  assert.equal(apiBad.results[0].result.code, 'gateway-error');
});

test('readonly login fallback retries models.authStatus when provider list is empty or missing provider during catalog reload', async () => {
  const readonlyErr =
    'Credentials saved, but provider settings could not be applied: Config is externally managed (`OPENCLAW_CONFIG_READONLY=1`), so OpenClaw treats openclaw.json as immutable.';
  let mainCalls = 0;
  const gw = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
    status: {
      main: () => {
        mainCalls++;
        if (mainCalls === 1) return { providers: [] };
        if (mainCalls === 2)
          return { providers: [{ provider: 'litellm', status: 'static', profiles: [] }] };
        return xaiStatus();
      },
    },
  });
  const delays = [];
  const { lane, api } = setup({
    gw,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      sleep: async (ms) => {
        delays.push(ms);
      },
      readonlyStatusMaxAttempts: 5,
      readonlyStatusInitialDelayMs: 10,
      readonlyStatusMaxDelayMs: 40,
      readonlyStatusMaxWaitMs: 1000,
    },
  });
  const cap = captureLogs();
  try {
    await lane.pollOnce();
  } finally {
    cap.restore();
  }
  assert.equal(api.results[0].status, 'done');
  assert.equal(api.results[0].result.provider, 'xai');
  assert.equal(api.results[0].result.status, 'ok');
  assert.deepEqual(delays, [10, 20]);
  assertNoSecrets(cap.lines);
});

test('readonly login fallback retries models.authStatus on catalog-not-ready and reloading errors', async () => {
  const readonlyErr =
    'Credentials saved, but provider settings could not be applied: Config is externally managed (`OPENCLAW_CONFIG_READONLY=1`), so OpenClaw treats openclaw.json as immutable.';
  let mainCalls = 0;
  const gw = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
    status: {
      main: () => {
        mainCalls++;
        if (mainCalls === 1)
          return { __rpcError: { code: 'UNAVAILABLE', message: 'Model catalog is not ready' } };
        if (mainCalls === 2)
          return { __rpcError: { code: 'INTERNAL', message: 'gateway catalog is reloading' } };
        return xaiStatus();
      },
    },
  });
  const delays = [];
  const { lane, api } = setup({
    gw,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      sleep: async (ms) => {
        delays.push(ms);
      },
      readonlyStatusMaxAttempts: 5,
      readonlyStatusInitialDelayMs: 10,
      readonlyStatusMaxDelayMs: 40,
      readonlyStatusMaxWaitMs: 1000,
    },
  });
  await lane.pollOnce();
  assert.equal(api.results[0].status, 'done');
  assert.equal(api.results[0].result.provider, 'xai');
  assert.equal(api.results[0].result.status, 'ok');
  assert.deepEqual(delays, [10, 20]);
});

test('readonly login fallback fails closed after bounded retries and notes credential-saved state', async () => {
  const readonlyErr =
    'Credentials saved, but provider settings could not be applied: Config is externally managed (`OPENCLAW_CONFIG_READONLY=1`), so OpenClaw treats openclaw.json as immutable.';

  // (1) Bounded by maxAttempts when provider never appears.
  const gwEmpty = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
    status: { main: { providers: [] } },
  });
  const emptyDelays = [];
  const { lane: laneEmpty, api: apiEmpty } = setup({
    gw: gwEmpty,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      sleep: async (ms) => {
        emptyDelays.push(ms);
      },
      readonlyStatusMaxAttempts: 4,
      readonlyStatusInitialDelayMs: 10,
      readonlyStatusMaxDelayMs: 25,
      readonlyStatusMaxWaitMs: 1000,
    },
  });
  await laneEmpty.pollOnce();
  assert.equal(apiEmpty.results[0].status, 'failed');
  assert.equal(apiEmpty.results[0].result.code, 'gateway-error');
  assert.deepEqual(emptyDelays, [10, 20, 25]);
  assert.match(apiEmpty.results[0].result.error, /credential was saved/i);
  assert.match(apiEmpty.results[0].result.error, /did not report xai after 4 attempts/i);

  // (2) Bounded by maxWaitMs time budget when catalog stays not ready.
  let fakeNow = 10_000;
  const gwNotReady = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
    status: {
      main: () => ({ __rpcError: { code: 'UNAVAILABLE', message: 'Model catalog is not ready' } }),
    },
  });
  const budgetDelays = [];
  const { lane: laneBudget, api: apiBudget } = setup({
    gw: gwNotReady,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      now: () => fakeNow,
      sleep: async (ms) => {
        budgetDelays.push(ms);
        fakeNow += ms;
      },
      readonlyStatusMaxAttempts: 10,
      readonlyStatusInitialDelayMs: 1_000,
      readonlyStatusMaxDelayMs: 8_000,
      readonlyStatusMaxWaitMs: 5_000,
    },
  });
  await laneBudget.pollOnce();
  assert.equal(apiBudget.results[0].status, 'failed');
  assert.equal(apiBudget.results[0].result.code, 'gateway-error');
  assert.deepEqual(budgetDelays, [1_000, 2_000, 2_000]);
  assert.equal(fakeNow - 10_000, 5_000);
  assert.match(apiBudget.results[0].result.error, /credential was saved/i);
  assert.match(apiBudget.results[0].result.error, /Model catalog is not ready/i);
});

test('readonly login fallback fast-path success and non-retryable failures add no delay', async () => {
  const readonlyErr =
    'Credentials saved, but provider settings could not be applied: Config is externally managed (`OPENCLAW_CONFIG_READONLY=1`), so OpenClaw treats openclaw.json as immutable.';

  // (1) Fast-path success on first models.authStatus call.
  const okDelays = [];
  const gwOk = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
  });
  const { lane: laneOk, api: apiOk } = setup({
    gw: gwOk,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      sleep: async (ms) => {
        okDelays.push(ms);
      },
    },
  });
  await laneOk.pollOnce();
  assert.equal(apiOk.results[0].status, 'done');
  assert.equal(apiOk.results[0].result.status, 'ok');
  assert.deepEqual(okDelays, []);

  // (2) Non-retryable explicit missing status from ready catalog fails without retrying.
  const missingDelays = [];
  const gwMissing = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
    status: {
      main: { providers: [{ provider: 'xai', status: 'missing', profiles: [] }] },
    },
  });
  const { lane: laneMissing, api: apiMissing } = setup({
    gw: gwMissing,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      sleep: async (ms) => {
        missingDelays.push(ms);
      },
    },
  });
  await laneMissing.pollOnce();
  assert.equal(apiMissing.results[0].status, 'failed');
  assert.equal(apiMissing.results[0].result.code, 'gateway-error');
  assert.deepEqual(missingDelays, []);
  assert.match(apiMissing.results[0].result.error, /missing/i);
  assert.match(apiMissing.results[0].result.error, /credential not saved/i);

  // (3) Non-retryable RPC error fails without retrying.
  const errDelays = [];
  const gwRpcErr = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
    status: {
      main: () => ({ __rpcError: { code: 'INVALID_REQUEST', message: 'unknown agent id "main"' } }),
    },
  });
  const { lane: laneRpcErr, api: apiRpcErr } = setup({
    gw: gwRpcErr,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      sleep: async (ms) => {
        errDelays.push(ms);
      },
    },
  });
  await laneRpcErr.pollOnce();
  assert.equal(apiRpcErr.results[0].status, 'failed');
  assert.equal(apiRpcErr.results[0].result.code, 'gateway-error');
  assert.deepEqual(errDelays, []);
  assert.match(apiRpcErr.results[0].result.error, /credential was saved/i);
  assert.match(apiRpcErr.results[0].result.error, /unknown agent id/i);

  // (4) Normal (non-readonly) login does not retry or delay on empty authStatus.
  const normalDelays = [];
  const gwNormal = new AuthGateway({
    script: [deviceStep()],
    status: { main: { providers: [] } },
  });
  const { lane: laneNormal, api: apiNormal } = setup({
    gw: gwNormal,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      sleep: async (ms) => {
        normalDelays.push(ms);
      },
    },
  });
  await laneNormal.pollOnce();
  assert.equal(apiNormal.results[0].status, 'done');
  assert.equal(apiNormal.results[0].result.status, 'unknown');
  assert.deepEqual(normalDelays, []);
});

test('isAuthStatusNotReadyError classifies catalog reload errors vs hard failures and default backoff is bounded', async () => {
  assert.equal(isAuthStatusNotReadyError(new Error('Model catalog is not ready')), true);
  assert.equal(isAuthStatusNotReadyError(new Error('gateway catalog is reloading')), true);
  assert.equal(isAuthStatusNotReadyError(new Error('model catalog loading')), true);
  assert.equal(
    isAuthStatusNotReadyError(Object.assign(new Error('busy'), { code: 'UNAVAILABLE' })),
    true,
  );
  assert.equal(
    isAuthStatusNotReadyError(Object.assign(new Error('busy'), { code: 'CATALOG_NOT_READY' })),
    true,
  );
  assert.equal(isAuthStatusNotReadyError(new Error('gateway websocket closed')), false);
  assert.equal(
    isAuthStatusNotReadyError(
      Object.assign(new Error('gateway websocket error'), { code: 'UNAVAILABLE' }),
    ),
    false,
  );
  assert.equal(
    isAuthStatusNotReadyError(
      Object.assign(new Error('unknown agent id "main"'), { code: 'INVALID_REQUEST' }),
    ),
    false,
  );
  assert.equal(isAuthStatusNotReadyError(null), false);
  assert.equal(isAuthStatusNotReadyError(''), false);

  // Production defaults stay bounded (~23s of backoff across 6 attempts, <= 25s maxWaitMs).
  const readonlyErr =
    'Credentials saved, but provider settings could not be applied: Config is externally managed (`OPENCLAW_CONFIG_READONLY=1`), so OpenClaw treats openclaw.json as immutable.';
  let fakeNow = 100_000;
  const delays = [];
  const gw = new AuthGateway({
    script: [deviceStep(), { done: true, status: 'error', error: readonlyErr }],
    status: { main: { providers: [] } },
  });
  const { lane, api } = setup({
    gw,
    params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    handlerOptions: {
      now: () => fakeNow,
      sleep: async (ms) => {
        delays.push(ms);
        fakeNow += ms;
      },
    },
  });
  await lane.pollOnce();
  assert.equal(api.results[0].status, 'failed');
  assert.equal(api.results[0].result.code, 'gateway-error');
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 8_000]);
  assert.equal(fakeNow - 100_000, 23_000);
});

test('capabilities that cannot be read are omitted and logged once per state change', async () => {
  const lines = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return orig(chunk, ...rest);
  };
  const reporter = new ModelAuthReporter({ rpc: null, controlApi: null });
  const readable = { openai: { ids: ['openai/gpt-5.6-sol'] } };
  const omitted = () => lines.filter((line) => line.includes('capabilities omitted'));
  const restored = () => lines.filter((line) => line.includes('capabilities reported again'));
  try {
    assert.deepEqual(await reporter.capabilities(readable, null), [{ family: 'openai' }]);
    assert.equal(omitted().length, 0, 'a readable list logs nothing');

    assert.equal(await reporter.capabilities(null, null), null);
    assert.equal(await reporter.capabilities({ openai: { error: 'not-readable' } }, null), null);
    assert.equal(await reporter.capabilities(null, null), null);
    assert.equal(omitted().length, 1, 'three unreadable reports log once');
    const entry = JSON.parse(omitted()[0]);
    assert.equal(entry.level, 'warn');
    assert.match(entry.reason, /could not be read/);
    assert.equal(
      ModelAuthReporter.body([], new Map(), { capabilities: null }).capabilities,
      undefined,
      'the PUT body carries no capabilities field',
    );

    // An enabled plugin list is a readable source, including an empty one.
    assert.deepEqual(await reporter.capabilities(null, []), []);
    assert.deepEqual(await reporter.capabilities(readable, null), [{ family: 'openai' }]);
    assert.equal(restored().length, 1, 'the recovery logs once');

    assert.equal(await reporter.capabilities(null, null), null);
    assert.equal(omitted().length, 2, 'a second outage logs again');
  } finally {
    process.stdout.write = orig;
  }
});
