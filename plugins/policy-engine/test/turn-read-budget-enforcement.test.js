'use strict';
/**
 * Integration tests for per-turn read budget enforcement in policy-engine.
 * Exercises an intercepted observer across hooks, runtime turn guards,
 * declarative stacking, cleanup paths, payload purity, and side-effect locks.
 * Run: node --test test/turn-read-budget-enforcement.test.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));
const toolCap = require(path.join(__dirname, '..', 'dist', 'builtins', 'tool_cap.js'));
const builder = require(path.join(__dirname, '..', 'dist', 'builder.js'));
const { classifyToolCall } = require(
  path.join(__dirname, '..', 'dist', 'turn-read-budget-enforcer.js'),
);
const gatewayMessageReceived = require('./fixtures/openclaw-2026.10.35-message-received.json');

const NO_ACTIONS = { handoff: false, message: false, write: false };

function mockPluginApi(pluginConfig) {
  const hooks = [];
  const runtime = {};
  const api = {
    pluginConfig,
    runtime,
    registerTool() {},
    on(event, handler, opts) {
      hooks.push({ event, handler, opts });
    },
  };
  return {
    api,
    runtime,
    hooks,
    hook(name) {
      const hit = hooks.find((h) => h.event === name);
      assert.ok(hit, `expected hook ${name} to be registered`);
      return hit.handler;
    },
  };
}

function createInterceptedObserver(fn) {
  const calls = [];
  return {
    calls,
    get count() {
      return calls.length;
    },
    async send(toolName, params) {
      calls.push({ toolName, params });
      if (fn) return fn(toolName, params, calls.length);
      return { ok: true, seq: calls.length };
    },
  };
}

function baseBudgetConfig(extra) {
  return {
    enabled: true,
    limitsByRole: {
      'maintenance-inventory': { maxReads: 3, maxDiscovery: 2 },
      'authorized-review': { maxReads: 12, maxDiscovery: 4 },
    },
    ...extra,
  };
}

describe('turn read budget enforcement: default-off safety', () => {
  beforeEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  afterEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('leaves tool calls unaffected when turnReadBudget is omitted or disabled', () => {
    for (const pluginConfig of [
      { enabled: true, adminPolicies: [] },
      { enabled: true, adminPolicies: [], turnReadBudget: { enabled: false } },
    ]) {
      const mock = mockPluginApi(pluginConfig);
      mod.register(mock.api);
      const beforeTool = mock.hook('before_tool_call');
      const res = beforeTool(
        { toolName: 'axle__fleet_status', params: {} },
        { sessionId: 'sess-off', agentId: 'maintenance-inventory', runId: 'turn-off' },
      );
      assert.equal(res, undefined);
      assert.equal(mod.getStatus().turnReadBudget.enabled, false);
    }
  });
});

describe('turn read budget enforcement: intercepted observer scenarios', () => {
  beforeEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  afterEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('runs a successful short pass with discovery, nested remote reads, and local read', async () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig(),
    });
    mod.register(mock.api);
    const observer = createInterceptedObserver();

    const summary = await mock.runtime.policyEngine.runTurn(
      { turnId: 'turn-short', sessionId: 'sess-short', role: 'maintenance-inventory' },
      async (turn) => {
        const d1 = await turn.invoke({ toolName: 'axle__repos_list', params: { page: 1 } }, () =>
          observer.send('axle__repos_list', { page: 1 }),
        );
        assert.equal(d1.ok, true);

        const local = await turn.invoke(
          { toolName: 'memory_get', params: { key: 'notes' } },
          async () => ({ text: 'local note' }),
        );
        assert.equal(local.ok, true);
        assert.equal(local.decision.reason, 'local');

        const r1 = await turn.codeMode('cm-1', async (cm) => {
          const a = await cm.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
            observer.send('axle__fleet_status', {}),
          );
          const b = await cm.invoke(
            { toolName: 'axle__diagnostics_pods', params: { page: 1 } },
            () => observer.send('axle__diagnostics_pods', { page: 1 }),
          );
          return { a, b };
        });
        assert.equal(r1.a.ok, true);
        assert.equal(r1.b.ok, true);
        return turn.snapshot();
      },
    );

    assert.equal(observer.count, 3);
    assert.deepEqual(summary.counts, {
      remoteReads: 2,
      discovery: 1,
      nestedReads: 2,
      invocations: 1,
      refused: 0,
    });
    assert.deepEqual(summary.limits, { maxReads: 3, maxDiscovery: 2 });
    // Guaranteed cleanup after success
    assert.deepEqual(mock.runtime.policyEngine.getTurnReadBudgetSnapshot('turn-short'), {
      counts: { remoteReads: 0, discovery: 0, nestedReads: 0, invocations: 0, refused: 0 },
      limits: null,
    });
  });

  it('refuses exhausted concurrent nested requests before sending to observer', async () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: { 'maintenance-inventory': { maxReads: 3, maxDiscovery: 0 } },
      }),
    });
    mod.register(mock.api);
    const observer = createInterceptedObserver(async (_name, params) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { ok: true, id: params.id };
    });

    const results = await mock.runtime.policyEngine.runTurn(
      { turnId: 'turn-concurrent', sessionId: 'sess-conc', role: 'maintenance-inventory' },
      async (turn) =>
        turn.codeMode('cm-conc', async (cm) => {
          const calls = Array.from({ length: 8 }, async (_, i) => {
            await null;
            return cm.invoke({ toolName: 'axle__fleet_status', params: { id: i } }, () =>
              observer.send('axle__fleet_status', { id: i }),
            );
          });
          return Promise.all(calls);
        }),
    );

    const allowed = results.filter((r) => r.ok && !r.blocked);
    const blocked = results.filter((r) => !r.ok && r.blocked);
    assert.equal(allowed.length, 3);
    assert.equal(blocked.length, 5);
    assert.equal(observer.count, 3, 'observer must never receive refused requests');
    assert.equal(blocked.filter((r) => r.decision.reason === 'read_budget_exhausted').length, 1);
    assert.equal(blocked.filter((r) => r.decision.reason === 'turn_on_hold').length, 4);
    for (const item of blocked) {
      assert.equal(item.decision.hold, true);
      assert.equal(item.decision.partialCoverage, true);
      assert.deepEqual(item.decision.actions, NO_ACTIONS);
      assert.match(item.blockReason, /partial_coverage=true/);
      assert.match(item.blockReason, /hold=true/);
      assert.match(item.blockReason, /actions=none/);
    }
    assert.equal(
      mock.runtime.policyEngine.getTurnReadBudgetSnapshot('turn-concurrent').counts.remoteReads,
      0,
      'endTurn cleanup must clear counts',
    );
  });

  it('refuses a repeated page before reaching observer and distinguishes different repos', async () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: { 'maintenance-inventory': { maxReads: 5, maxDiscovery: 0 } },
      }),
    });
    mod.register(mock.api);
    const observer = createInterceptedObserver();

    await mock.runtime.policyEngine.runTurn(
      { turnId: 'turn-page', sessionId: 'sess-page', role: 'maintenance-inventory' },
      async (turn) => {
        const repoA = await turn.invoke(
          { toolName: 'axle__repos_issues', params: { repo: 'org/alpha', page: 1 } },
          () => observer.send('axle__repos_issues', { repo: 'org/alpha', page: 1 }),
        );
        const repoB = await turn.invoke(
          { toolName: 'axle__repos_issues', params: { repo: 'org/beta', page: 1 } },
          () => observer.send('axle__repos_issues', { repo: 'org/beta', page: 1 }),
        );
        const page2 = await turn.invoke(
          { toolName: 'axle__repos_issues', params: { repo: 'org/alpha', page: 2 } },
          () => observer.send('axle__repos_issues', { repo: 'org/alpha', page: 2 }),
        );
        assert.equal(repoA.ok, true);
        assert.equal(repoB.ok, true);
        assert.equal(page2.ok, true);

        // Repeat page 2 with reordered object keys -> blocked before send
        const repeat = await turn.invoke(
          { toolName: 'axle__repos_issues', params: { page: 2, repo: 'org/alpha' } },
          () => observer.send('axle__repos_issues', { page: 2, repo: 'org/alpha' }),
        );
        assert.equal(repeat.blocked, true);
        assert.equal(repeat.decision.reason, 'repeated_page');
        assert.equal(repeat.decision.hold, true);
        assert.equal(repeat.decision.partialCoverage, true);
        assert.equal(repeat.decision.counts.remoteReads, 3);
        assert.equal(repeat.decision.counts.refused, 1);

        // Subsequent explicit pageKey is also refused because turn is on hold
        const afterHold = await turn.invoke(
          { toolName: 'axle__repos_issues', params: { repo: 'org/gamma' }, pageKey: 'gamma:p1' },
          () => observer.send('axle__repos_issues', { repo: 'org/gamma' }),
        );
        assert.equal(afterHold.blocked, true);
        assert.equal(afterHold.decision.reason, 'turn_on_hold');
      },
    );

    assert.equal(observer.count, 3);
  });

  it('shares budget across a second Code Mode invocation and blocks code_mode once held', async () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: { 'maintenance-inventory': { maxReads: 3, maxDiscovery: 0 } },
      }),
    });
    mod.register(mock.api);
    const observer = createInterceptedObserver();

    await mock.runtime.policyEngine.runTurn(
      { turnId: 'turn-cm2', sessionId: 'sess-cm2', role: 'maintenance-inventory' },
      async (turn) => {
        const first = await turn.codeMode('cm-1', async (cm) => {
          const r1 = await cm.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
            observer.send('axle__fleet_status', {}),
          );
          const r2 = await cm.invoke({ toolName: 'axle__diagnostics_pods', params: {} }, () =>
            observer.send('axle__diagnostics_pods', {}),
          );
          return [r1, r2];
        });
        assert.equal(
          first.every((r) => r.ok),
          true,
        );

        const second = await turn.codeMode('cm-2', async (cm) => {
          const r3 = await cm.invoke({ toolName: 'axle__releases_list', params: {} }, () =>
            observer.send('axle__releases_list', {}),
          );
          const r4 = await cm.invoke({ toolName: 'axle__diagnostics_events', params: {} }, () =>
            observer.send('axle__diagnostics_events', {}),
          );
          const r5 = await cm.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
            observer.send('axle__fleet_status', {}),
          );
          return { r3, r4, r5 };
        });
        assert.equal(second.r3.ok, true);
        assert.equal(second.r3.decision.counts.invocations, 2);
        assert.equal(second.r4.blocked, true);
        assert.equal(second.r4.decision.reason, 'read_budget_exhausted');
        assert.equal(second.r5.blocked, true);
        assert.equal(second.r5.decision.reason, 'turn_on_hold');

        let thirdRan = false;
        const third = await turn.codeMode('cm-3', async () => {
          thirdRan = true;
          return 'should-not-run';
        });
        assert.equal(thirdRan, false);
        assert.equal(third.blocked, true);
        assert.equal(third.decision.reason, 'turn_on_hold');
      },
    );

    assert.equal(observer.count, 3);
  });

  it('counts a failed remote request and charges its retry again', async () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: { 'maintenance-inventory': { maxReads: 2, maxDiscovery: 0 } },
      }),
    });
    mod.register(mock.api);
    const observer = createInterceptedObserver(async (_name, _params, seq) => {
      if (seq === 1) throw new Error('upstream timeout');
      return { ok: true, seq };
    });

    await mock.runtime.policyEngine.runTurn(
      { turnId: 'turn-fail', sessionId: 'sess-fail', role: 'maintenance-inventory' },
      async (turn) => {
        await assert.rejects(
          () =>
            turn.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
              observer.send('axle__fleet_status', {}),
            ),
          /upstream timeout/,
        );
        assert.equal(turn.snapshot().counts.remoteReads, 1);

        // Retry of the non-paginated read is admitted and consumes slot 2
        const retry = await turn.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
          observer.send('axle__fleet_status', {}),
        );
        assert.equal(retry.ok, true);
        assert.equal(retry.decision.counts.remoteReads, 2);

        // Third attempt refused before reaching observer
        const exhausted = await turn.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
          observer.send('axle__fleet_status', {}),
        );
        assert.equal(exhausted.blocked, true);
        assert.equal(exhausted.decision.reason, 'read_budget_exhausted');
        assert.equal(exhausted.decision.hold, true);
        assert.equal(exhausted.decision.partialCoverage, true);
      },
    );

    assert.equal(observer.count, 2);
  });
});

describe('turn read budget enforcement: guaranteed endTurn cleanup', () => {
  beforeEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  afterEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('cleans up after async rejection, sync throw, and abort/cancellation in runTurn', async () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: { 'maintenance-inventory': { maxReads: 1, maxDiscovery: 0 } },
      }),
    });
    mod.register(mock.api);
    const observer = createInterceptedObserver();
    const pe = mock.runtime.policyEngine;

    // Async rejection after exhausting budget
    await assert.rejects(
      () =>
        pe.runTurn(
          { turnId: 'turn-err-async', sessionId: 'sess-clean', role: 'maintenance-inventory' },
          async (turn) => {
            await turn.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
              observer.send('axle__fleet_status', {}),
            );
            const blocked = await turn.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
              observer.send('axle__fleet_status', {}),
            );
            assert.equal(blocked.blocked, true);
            throw new Error('async failure');
          },
        ),
      /async failure/,
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('turn-err-async').counts.remoteReads, 0);
    assert.equal(pe.getTurnReadBudgetSnapshot('turn-err-async').limits, null);

    // Sync throw
    await assert.rejects(
      () =>
        pe.runTurn(
          { turnId: 'turn-err-sync', sessionId: 'sess-clean', role: 'maintenance-inventory' },
          () => {
            throw new Error('sync failure');
          },
        ),
      /sync failure/,
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('turn-err-sync').limits, null);

    // Already-aborted signal prevents observer call and cleans up
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        pe.runTurn(
          {
            turnId: 'turn-pre-abort',
            sessionId: 'sess-clean',
            role: 'maintenance-inventory',
            signal: preAborted.signal,
          },
          async (turn) =>
            turn.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
              observer.send('axle__fleet_status', {}),
            ),
        ),
      { name: 'AbortError' },
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('turn-pre-abort').limits, null);

    // Mid-turn abort prevents later remote call and cleans up
    const midAbort = new AbortController();
    await assert.rejects(
      () =>
        pe.runTurn(
          {
            turnId: 'turn-mid-abort',
            sessionId: 'sess-clean',
            role: 'maintenance-inventory',
            signal: midAbort.signal,
          },
          async (turn) => {
            await turn.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
              observer.send('axle__fleet_status', {}),
            );
            midAbort.abort();
            return turn.invoke({ toolName: 'axle__diagnostics_pods', params: {} }, () =>
              observer.send('axle__diagnostics_pods', {}),
            );
          },
        ),
      { name: 'AbortError' },
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('turn-mid-abort').counts.remoteReads, 0);

    // Fresh retry turn starts with clean budget and no hold
    const retryCount = await pe.runTurn(
      { turnId: 'turn-retry-fresh', sessionId: 'sess-clean', role: 'maintenance-inventory' },
      async (turn) => {
        const res = await turn.invoke({ toolName: 'axle__fleet_status', params: {} }, () =>
          observer.send('axle__fleet_status', {}),
        );
        assert.equal(res.ok, true);
        return turn.snapshot().counts.remoteReads;
      },
    );
    assert.equal(retryCount, 1);
    assert.equal(observer.count, 3);
  });

  it('cleans up via agent_end (success, error, abort), stale before_agent_run, and gateway_stop', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: { 'maintenance-inventory': { maxReads: 1, maxDiscovery: 0 } },
      }),
    });
    mod.register(mock.api);
    const beforeRun = mock.hook('before_agent_run');
    const beforeTool = mock.hook('before_tool_call');
    const agentEnd = mock.hook('agent_end');
    const gatewayStop = mock.hook('gateway_stop');
    const pe = mock.runtime.policyEngine;

    // 1. Held turn stays carried across agent_end until a genuine new user turn;
    //    a clean non-held turn frees immediately on agent_end.
    beforeRun({}, { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-1' });
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-1' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    const blocked = beforeTool(
      { toolName: 'axle__fleet_status', params: {}, runId: 'run-1' },
      { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
    );
    assert.equal(blocked.block, true);
    assert.match(blocked.blockReason, /read_budget_exhausted/);
    assert.match(blocked.blockReason, /partial_coverage=true/);
    assert.match(blocked.blockReason, /hold=true/);

    agentEnd({}, { sessionId: 'sess-h', runId: 'run-1' });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-1').counts.remoteReads, 1);

    // Clean non-held turn after a new user message frees immediately on agent_end.
    mock.hook('message_received')({ messageId: 'msg-clean' }, { sessionId: 'sess-h' });
    beforeRun(
      { prompt: 'clean task' },
      {
        sessionId: 'sess-h',
        agentId: 'maintenance-inventory',
        runId: 'run-clean',
        trigger: 'user',
      },
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('run-1').counts.remoteReads, 0);
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-clean' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    agentEnd({}, { sessionId: 'sess-h', runId: 'run-clean' });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-clean').counts.remoteReads, 0);

    // 2. Error via agent_end carries turn state across retries until a genuine new user turn
    beforeRun(
      { prompt: 'first task' },
      { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-2', trigger: 'user' },
    );
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-2' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    agentEnd({ error: 'boom' }, { sessionId: 'sess-h', runId: 'run-2' });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-2').counts.remoteReads, 1);
    mock.hook('message_received')({ messageId: 'msg-after-err' }, { sessionId: 'sess-h' });
    beforeRun(
      { prompt: 'next task' },
      { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-3', trigger: 'user' },
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('run-2').counts.remoteReads, 0);

    // 3. Aborted via agent_end also carries state until a genuine new user turn
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-3' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    agentEnd({ aborted: true }, { sessionId: 'sess-h', runId: 'run-3' });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-3').counts.remoteReads, 1);
    mock.hook('message_received')({ messageId: 'msg-after-abort' }, { sessionId: 'sess-h' });
    beforeRun(
      { prompt: 'fresh task' },
      {
        sessionId: 'sess-h',
        agentId: 'maintenance-inventory',
        runId: 'run-stale',
        trigger: 'user',
      },
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('run-3').counts.remoteReads, 0);

    // 4. Unclosed turn: retry carries state; genuine new user turn replaces it
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-stale' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    // Retry with new runId carries the count (budget is 1, so next read exhausts).
    beforeRun(
      { trigger: 'retry' },
      { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-stale-retry' },
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('run-stale-retry').counts.remoteReads, 1);
    const retryExhausted = beforeTool(
      { toolName: 'axle__fleet_status', params: {}, runId: 'run-stale-retry' },
      { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
    );
    assert.equal(retryExhausted.block, true);
    assert.match(retryExhausted.blockReason, /read_budget_exhausted/);

    // Genuine new user message with a distinct prompt starts a fresh turn.
    mock.hook('message_received')(
      { messageId: 'msg-new-turn', senderId: 'user-1' },
      { sessionId: 'sess-h' },
    );
    beforeRun(
      { prompt: 'brand new request' },
      { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-next', trigger: 'user' },
    );
    assert.equal(pe.getTurnReadBudgetSnapshot('run-stale').counts.remoteReads, 0);
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-next' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );

    // 5. gateway_stop clears remaining active turns
    gatewayStop({}, {});
    assert.equal(pe.getTurnReadBudgetSnapshot('run-next').counts.remoteReads, 0);
  });
});

describe('turn read budget enforcement: config, stacking, purity, side-effect lock', () => {
  beforeEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  afterEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('supports larger configurable limits for authorized reviews and fails closed on missing/invalid limits', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: {
          'maintenance-inventory': { maxReads: 1, maxDiscovery: 0 },
          'authorized-review': { maxReads: 10, maxDiscovery: 3 },
          broken: { maxReads: -1, maxDiscovery: 0 },
        },
      }),
    });
    mod.register(mock.api);
    const beforeTool = mock.hook('before_tool_call');

    for (let i = 0; i < 10; i++) {
      assert.equal(
        beforeTool(
          { toolName: 'axle__fleet_status', params: {}, runId: 'review-1' },
          { sessionId: 'sess-rev', agentId: 'authorized-review' },
        ),
        undefined,
      );
    }
    const eleventh = beforeTool(
      { toolName: 'axle__fleet_status', params: {}, runId: 'review-1' },
      { sessionId: 'sess-rev', agentId: 'authorized-review' },
    );
    assert.equal(eleventh.block, true);
    assert.match(eleventh.blockReason, /10\/10/);

    const unknown = beforeTool(
      { toolName: 'axle__fleet_status', params: {}, runId: 'unk-1' },
      { sessionId: 'sess-unk', agentId: 'unlisted-role' },
    );
    assert.equal(unknown.block, true);
    assert.match(unknown.blockReason, /invalid_limits/);

    const broken = beforeTool(
      { toolName: 'axle__fleet_status', params: {}, runId: 'brk-1' },
      { sessionId: 'sess-brk', agentId: 'broken' },
    );
    assert.equal(broken.block, true);
    assert.match(broken.blockReason, /invalid_limits/);
  });

  it('enforces declarative turn_read_budget in adminPolicies without double-counting and min-merges tiers', () => {
    const merged = builder.buildPolicyList({
      session: [
        {
          type: 'turn_read_budget',
          limitsByRole: { 'maintenance-inventory': { maxReads: 100, maxDiscovery: 50 } },
          defaultLimits: { maxReads: 50, maxDiscovery: 20 },
        },
      ],
      agent: [
        {
          type: 'turn_read_budget',
          limitsByRole: { 'maintenance-inventory': { maxReads: 5, maxDiscovery: 10 } },
        },
      ],
      admin: [
        {
          type: 'turn_read_budget',
          limitsByRole: { 'maintenance-inventory': { maxReads: 2, maxDiscovery: 1 } },
          defaultLimits: { maxReads: 4, maxDiscovery: 2 },
        },
      ],
    });
    const budgetPolicies = merged.filter((p) => p && p.type === 'turn_read_budget');
    assert.equal(budgetPolicies.length, 1);
    assert.deepEqual(budgetPolicies[0].limitsByRole['maintenance-inventory'], {
      maxReads: 2,
      maxDiscovery: 1,
    });
    assert.deepEqual(budgetPolicies[0].defaultLimits, { maxReads: 4, maxDiscovery: 2 });

    // Hook path with declarative adminPolicy must NOT double-count (allows 2, blocks 3rd)
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [
        {
          type: 'turn_read_budget',
          limitsByRole: { 'maintenance-inventory': { maxReads: 2, maxDiscovery: 1 } },
        },
      ],
    });
    mod.register(mock.api);
    const beforeTool = mock.hook('before_tool_call');

    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'decl-1' },
        { sessionId: 'sess-decl', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    assert.equal(
      beforeTool(
        { toolName: 'axle__diagnostics_pods', params: {}, runId: 'decl-1' },
        { sessionId: 'sess-decl', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    const third = beforeTool(
      { toolName: 'axle__releases_list', params: {}, runId: 'decl-1' },
      { sessionId: 'sess-decl', agentId: 'maintenance-inventory' },
    );
    assert.equal(third.block, true);
    assert.match(third.blockReason, /read_budget_exhausted/);
    assert.match(third.blockReason, /2\/2/);
  });

  it('prevents handoffs, messages, and writes once exhausted and never leaks payload data', () => {
    const secret = 'synthetic-sensitive-payload-marker-991';
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: { 'maintenance-inventory': { maxReads: 1, maxDiscovery: 0 } },
      }),
    });
    mod.register(mock.api);
    const beforeTool = mock.hook('before_tool_call');
    const pe = mock.runtime.policyEngine;

    // First read succeeds
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: { note: secret, page: 1 }, runId: 'lock-1' },
        { sessionId: 'sess-lock', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    // Second read exhausts budget and puts turn on hold
    const exhausted = beforeTool(
      { toolName: 'axle__fleet_status', params: { note: secret, page: 2 }, runId: 'lock-1' },
      { sessionId: 'sess-lock', agentId: 'maintenance-inventory' },
    );
    assert.equal(exhausted.block, true);
    assert.match(exhausted.blockReason, /read_budget_exhausted/);
    assert.equal(exhausted.blockReason.includes(secret), false);

    const sideEffects = [
      ['axle__maintainer_handoff_create', { summary: secret }, 'handoff'],
      ['delegate_to_specialist', { specialist: 'ops', objective: secret }, 'handoff'],
      ['sessions_spawn', { channelPost: true }, 'handoff'],
      ['sessions_send', { message: secret }, 'handoff'],
      ['message', { text: secret }, 'message'],
      ['outlook__outlook_send_mail', { body: secret }, 'message'],
      ['write', { path: 'a.txt', content: secret }, 'write'],
      ['edit', { path: 'a.txt', newText: secret }, 'write'],
      ['axle__repos_issue_create', { title: secret }, 'write'],
      ['control_api_request', { method: 'POST', path: '/api/cards', body: secret }, 'write'],
    ];
    for (const [toolName, params, kind] of sideEffects) {
      const decision = pe.admitTurnRead(
        { toolName, params, runId: 'lock-1' },
        { sessionId: 'sess-lock', agentId: 'maintenance-inventory' },
      );
      assert.equal(decision.allow, false, `${toolName} must be refused on held turn`);
      assert.equal(decision.hold, true);
      assert.equal(decision.partialCoverage, true);
      assert.equal(decision.blockedAction, kind, `${toolName} blockedAction`);
      assert.deepEqual(decision.actions, NO_ACTIONS);
      assert.equal(JSON.stringify(decision).includes(secret), false);

      const hookRes = beforeTool(
        { toolName, params, runId: 'lock-1' },
        { sessionId: 'sess-lock', agentId: 'maintenance-inventory' },
      );
      assert.equal(hookRes.block, true, `hook must block ${toolName} on held turn`);
      assert.match(hookRes.blockReason, /actions=none/);
      assert.equal(hookRes.blockReason.includes(secret), false);
    }

    // Local reads remain allowed on a held turn and consume nothing
    for (const localTool of ['read', 'memory_get', 'policy_engine_status']) {
      assert.equal(
        beforeTool(
          { toolName: localTool, params: { query: secret }, runId: 'lock-1' },
          { sessionId: 'sess-lock', agentId: 'maintenance-inventory' },
        ),
        undefined,
      );
    }

    const snap = pe.getTurnReadBudgetSnapshot('lock-1');
    assert.equal(snap.counts.remoteReads, 1);
    assert.equal(JSON.stringify(snap).includes(secret), false);
    assert.equal(JSON.stringify(mod.getStatus()).includes(secret), false);
  });

  it('tracks nested calls from tool_call parent IDs and refuses invalid missing turnId', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: baseBudgetConfig({
        limitsByRole: { 'maintenance-inventory': { maxReads: 3, maxDiscovery: 0 } },
      }),
    });
    mod.register(mock.api);
    const beforeTool = mock.hook('before_tool_call');
    const pe = mock.runtime.policyEngine;

    const missingTurn = pe.admitTurnRead(
      { toolName: 'axle__fleet_status', params: {} },
      { agentId: 'maintenance-inventory' },
    );
    assert.equal(missingTurn.allow, false);
    assert.equal(missingTurn.reason, 'invalid_request');

    assert.equal(
      beforeTool(
        {
          toolName: 'axle__fleet_status',
          params: {},
          toolCallId: 'tool_call:parent-cm-1:axle__fleet_status:1',
          runId: 'nested-hook-1',
        },
        { sessionId: 'sess-nh', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    const snap = pe.getTurnReadBudgetSnapshot('nested-hook-1');
    assert.equal(snap.counts.remoteReads, 1);
    assert.equal(snap.counts.nestedReads, 1);
    assert.equal(snap.counts.invocations, 1);
  });
});

// Pinned OpenClaw Gateway hook fixture:
// - before_agent_run carries runId, agentId, sessionKey, sessionId, trigger, channelId on context.
// - before_tool_call carries sessionKey, sessionId, toolCallId, channelId on context and NO runId
//   (and may omit agentId).
// - message_received matches openclaw@2026.10.35 PluginHookMessageReceivedEvent /
//   PluginHookMessageContext: event { from, content, senderId?, messageId?, sessionKey? }
//   and context { channelId, sessionKey?, senderId?, messageId? }. sessionKey may be absent.
function createGatewayHookDriver(mock) {
  const beforeRun = mock.hook('before_agent_run');
  const beforeTool = mock.hook('before_tool_call');
  const afterTool = mock.hook('after_tool_call');
  const messageReceived = mock.hook('message_received');
  const agentEnd = mock.hook('agent_end');
  const gatewayStop = mock.hook('gateway_stop');
  return {
    messageReceived(sessionKey, extra = {}) {
      const senderId = extra.senderId || 'user-1';
      const event = {
        from: extra.from || `msteams:${senderId}`,
        content: extra.content || 'inbound',
        senderId,
      };
      if (extra.messageId) event.messageId = extra.messageId;
      if (sessionKey) event.sessionKey = sessionKey;
      const ctx = { channelId: extra.channelId || 'msteams', senderId };
      if (sessionKey) ctx.sessionKey = sessionKey;
      if (extra.sessionId) ctx.sessionId = extra.sessionId;
      if (extra.messageId) ctx.messageId = extra.messageId;
      return messageReceived(event, ctx);
    },
    startRun(sessionKey, runId, eventExtra = {}, ctxExtra = {}) {
      return beforeRun(
        { prompt: 'check status', messages: [], ...eventExtra },
        {
          runId,
          agentId: 'main',
          sessionKey,
          sessionId: 'opaque-sess-1',
          trigger: 'user',
          channelId: 'chan-1',
          ...ctxExtra,
        },
      );
    },
    toolCall(sessionKey, toolCallId, toolName, params = {}, ctxExtra = {}) {
      return beforeTool(
        { toolName, params, toolCallId },
        {
          toolName,
          sessionKey,
          sessionId: 'opaque-sess-1',
          toolCallId,
          channelId: 'chan-1',
          ...ctxExtra,
        },
      );
    },
    toolResult(sessionKey, toolCallId, toolName, eventExtra = {}) {
      return afterTool(
        { toolName, toolCallId, ...eventExtra },
        { toolName, sessionKey, sessionId: 'opaque-sess-1', toolCallId },
      );
    },
    endRun(sessionKey, runId, eventExtra = {}, ctxExtra = {}) {
      return agentEnd(
        { ...eventExtra },
        { sessionKey, sessionId: 'opaque-sess-1', runId, ...ctxExtra },
      );
    },
    stop() {
      return gatewayStop({}, {});
    },
  };
}

describe('turn read budget enforcement: cross-review regressions', () => {
  beforeEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  afterEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('B1: keys by sessionKey when before_tool_call omits runId and agentId and cleans up cleanly', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 2, maxDiscovery: 1 },
        limitsByRole: { main: { maxReads: 2, maxDiscovery: 1 } },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const sk = 'agent:main:msteams:direct:user-1';

    gw.startRun(sk, 'run-b1-1');
    // No runId and no agentId on before_tool_call.
    assert.equal(gw.toolCall(sk, 'tc-local', 'read', { path: 'README.md' }), undefined);
    assert.equal(gw.toolCall(sk, 'tc-r1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-r2', 'axle__diagnostics_pods', {}), undefined);

    const third = gw.toolCall(sk, 'tc-r3', 'axle__releases_list', {});
    assert.equal(third.block, true);
    assert.match(third.blockReason, /read_budget_exhausted/);
    assert.equal(pe.getTurnReadBudgetSnapshot('run-b1-1').counts.remoteReads, 2);
    assert.equal(pe.getTurnReadBudgetSnapshot('session:opaque-sess-1').counts.remoteReads, 0);

    // Even if agentId IS present on tool context, sessionKey still binds to run-b1-1 (not session:<sessionId>).
    const stillHeld = gw.toolCall(sk, 'tc-r4', 'axle__releases_list', {}, { agentId: 'main' });
    assert.equal(stillHeld.block, true);
    assert.match(stillHeld.blockReason, /turn_on_hold/);
    assert.equal(pe.getTurnReadBudgetSnapshot('session:opaque-sess-1').counts.remoteReads, 0);

    // Genuine new turn after agent_end clears the hold cleanly without leaking session:<sessionId>.
    gw.endRun(sk, 'run-b1-1');
    gw.messageReceived(sk, { messageId: 'm-b1-2' });
    gw.startRun(sk, 'run-b1-2', { prompt: 'new question' });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-b1-1').counts.remoteReads, 0);
    assert.equal(gw.toolCall(sk, 'tc-r5', 'axle__fleet_status', {}), undefined);

    // Clean non-held turn is freed immediately on agent_end.
    gw.endRun(sk, 'run-b1-2');
    assert.equal(pe.getTurnReadBudgetSnapshot('run-b1-2').counts.remoteReads, 0);
  });

  it('B2: charges approve_gate ASK verdicts fail-closed and releases repeatKey only on deny', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [{ type: 'approve_gate', tools: ['web_fetch'], mode: 'ask' }],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const sk = 'agent:main:msteams:direct:user-1';

    gw.startRun(sk, 'run-b2-1');
    const first = gw.toolCall(sk, 'tc-ask-1', 'web_fetch', { url: 'https://example.com', page: 1 });
    assert.ok(first?.requireApproval, 'first ASK returns requireApproval');
    assert.equal(pe.getTurnReadBudgetSnapshot('run-b2-1').counts.remoteReads, 1);

    const second = gw.toolCall(sk, 'tc-ask-2', 'web_fetch', {
      url: 'https://example.com',
      page: 2,
    });
    assert.equal(second.block, true);
    assert.match(second.blockReason, /read_budget_exhausted/);

    const third = gw.toolCall(sk, 'tc-ask-3', 'web_fetch', { url: 'https://example.com', page: 3 });
    assert.equal(third.block, true);
    assert.match(third.blockReason, /turn_on_hold/);

    // Verify onResolution('deny') releases repeatKey while keeping the consumed budget slot.
    const mock2 = mockPluginApi({
      enabled: true,
      adminPolicies: [{ type: 'approve_gate', tools: ['web_fetch'], mode: 'ask' }],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 2, maxDiscovery: 0 },
      },
    });
    mod.register(mock2.api);
    const gw2 = createGatewayHookDriver(mock2);
    const pe2 = mock2.runtime.policyEngine;

    gw2.startRun(sk, 'run-b2-2');
    const ask1 = gw2.toolCall(sk, 'tc-deny-1', 'web_fetch', {
      url: 'https://example.com',
      page: 1,
    });
    assert.ok(ask1?.requireApproval);
    assert.equal(pe2.getTurnReadBudgetSnapshot('run-b2-2').counts.remoteReads, 1);
    ask1.requireApproval.onResolution('deny');
    assert.equal(pe2.getTurnReadBudgetSnapshot('run-b2-2').counts.remoteReads, 1);

    // Retry of the same page is charged as slot 2 (not repeated_page).
    const ask2 = gw2.toolCall(sk, 'tc-deny-2', 'web_fetch', {
      url: 'https://example.com',
      page: 1,
    });
    assert.ok(ask2?.requireApproval);
    assert.equal(pe2.getTurnReadBudgetSnapshot('run-b2-2').counts.remoteReads, 2);
  });

  it('B3: carries budget and hold across retries/failovers while resetting on genuine new turns', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const sk = 'agent:main:msteams:direct:user-1';

    // Exhaust run-a and hold it.
    gw.startRun(sk, 'run-a', { prompt: 'audit fleet' });
    assert.equal(gw.toolCall(sk, 'tc-1', 'axle__fleet_status', {}), undefined);
    const held = gw.toolCall(sk, 'tc-2', 'axle__diagnostics_pods', {});
    assert.equal(held.block, true);
    assert.match(held.blockReason, /read_budget_exhausted/);

    // Retry with a new runId and no agent_end must carry hold and block reads, message, and handoff.
    gw.startRun(sk, 'run-a-retry', { prompt: 'audit fleet' });
    assert.equal(gw.toolCall(sk, 'tc-3', 'axle__fleet_status', {}).block, true);
    assert.equal(gw.toolCall(sk, 'tc-4', 'message', { text: 'done' }).block, true);
    assert.equal(gw.toolCall(sk, 'tc-5', 'axle__maintainer_handoff_create', {}).block, true);
    assert.equal(pe.getTurnReadBudgetSnapshot('run-a-retry').counts.remoteReads, 1);

    // Retry after agent_end({ error }) with empty event or explicit trigger: 'retry' still carries hold.
    gw.endRun(sk, 'run-a-retry', { error: 'upstream 503' });
    gw.startRun(sk, 'run-a-failover', { prompt: '' }, { trigger: 'retry' });
    assert.equal(gw.toolCall(sk, 'tc-6', 'axle__fleet_status', {}).block, true);
    assert.equal(gw.toolCall(sk, 'tc-7', 'message', { text: 'done' }).block, true);

    // Retry after plain agent_end({}) with same prompt still carries hold.
    gw.endRun(sk, 'run-a-failover');
    gw.startRun(sk, 'run-a-same', { prompt: 'audit fleet' });
    assert.equal(gw.toolCall(sk, 'tc-8', 'axle__fleet_status', {}).block, true);

    // Genuine new user turn via idle message_received + before_agent_run resets cleanly.
    gw.endRun(sk, 'run-a-same');
    gw.messageReceived(sk, { messageId: 'msg-u2' });
    gw.startRun(sk, 'run-user-2', { prompt: 'audit fleet' });
    assert.equal(gw.toolCall(sk, 'tc-9', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-10', 'axle__diagnostics_pods', {}).block, true);

    // trigger: 'user' plus a distinct prompt is not proof of a new requesting turn.
    gw.endRun(sk, 'run-user-2');
    gw.startRun(sk, 'run-user-3', { prompt: 'different request' }, { trigger: 'user' });
    assert.equal(gw.toolCall(sk, 'tc-11', 'axle__fleet_status', {}).block, true);
    assert.equal(gw.toolCall(sk, 'tc-12', 'message', { text: 'done' }).block, true);

    // Distinct inter_session provenance must not reset an un-ended held turn.
    gw.startRun(
      sk,
      'run-delegated-1',
      { prompt: 'delegated brief' },
      {
        trigger: 'user',
        inputProvenance: {
          kind: 'inter_session',
          sourceTool: 'sessions_send',
          sourceSessionKey: 'agent:main:main',
          runId: 'caller-run-99',
        },
      },
    );
    assert.equal(gw.toolCall(sk, 'tc-13', 'axle__fleet_status', {}).block, true);
    assert.equal(gw.toolCall(sk, 'tc-14', 'message', { text: 'done' }).block, true);
  });

  it('I1: meters exec, bash, process, sessions_spawn, delegate_to_specialist, and sessions_send before hold', () => {
    const tools = [
      ['exec', 'write'],
      ['bash', 'write'],
      ['process', 'write'],
      ['sessions_spawn', 'handoff'],
      ['delegate_to_specialist', 'handoff'],
      ['sessions_send', 'handoff'],
    ];
    for (const [toolName, expectedAction] of tools) {
      const mock = mockPluginApi({
        enabled: true,
        adminPolicies: [],
        turnReadBudget: {
          enabled: true,
          defaultLimits: { maxReads: 1, maxDiscovery: 0 },
        },
      });
      mod.register(mock.api);
      const pe = mock.runtime.policyEngine;
      const turnId = `metered-${toolName}`;
      const first = pe.admitTurnRead(
        { toolName, params: {}, turnId },
        { sessionKey: 'agent:main:main', agentId: 'main' },
      );
      assert.equal(first.allow, true, `${toolName} 1st call allowed`);
      assert.equal(first.counts.remoteReads, 1, `${toolName} must consume a read slot`);

      const second = pe.admitTurnRead(
        { toolName, params: {}, turnId },
        { sessionKey: 'agent:main:main', agentId: 'main' },
      );
      assert.equal(second.allow, false, `${toolName} 2nd call blocked`);
      assert.equal(second.reason, 'read_budget_exhausted');
      assert.equal(second.blockedAction, expectedAction);
      assert.equal(second.hold, true);

      const third = pe.admitTurnRead(
        { toolName, params: {}, turnId },
        { sessionKey: 'agent:main:main', agentId: 'main' },
      );
      assert.equal(third.allow, false);
      assert.equal(third.reason, 'turn_on_hold');
      assert.equal(third.blockedAction, expectedAction);
    }
  });

  it('I2: fails closed on reads AND writes/messages/handoffs when limits are missing, and honors defaultLimits', () => {
    const mockNoDefault = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        limitsByRole: { main: { maxReads: 2, maxDiscovery: 0 } },
      },
    });
    mod.register(mockNoDefault.api);
    const beforeTool = mockNoDefault.hook('before_tool_call');

    for (const toolName of ['read', 'write', 'message', 'axle__maintainer_handoff_create']) {
      const res = beforeTool(
        { toolName, params: {}, toolCallId: `tc-${toolName}` },
        { sessionKey: 'agent:unlisted:main', agentId: 'unlisted' },
      );
      assert.equal(res.block, true, `${toolName} must fail closed for unlisted role`);
      assert.match(res.blockReason, /invalid_limits/);
    }

    const mockWithDefault = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 2, maxDiscovery: 0 },
        limitsByRole: { main: { maxReads: 5, maxDiscovery: 0 } },
      },
    });
    mod.register(mockWithDefault.api);
    const beforeTool2 = mockWithDefault.hook('before_tool_call');
    assert.equal(
      beforeTool2(
        { toolName: 'read', params: {}, toolCallId: 'tc-def-read' },
        { sessionKey: 'agent:unlisted:main', agentId: 'unlisted' },
      ),
      undefined,
    );
    assert.equal(
      beforeTool2(
        { toolName: 'write', params: {}, toolCallId: 'tc-def-write' },
        { sessionKey: 'agent:unlisted:main', agentId: 'unlisted' },
      ),
      undefined,
    );
  });

  it('I3: enforces nested Tool Search / Code Mode calls over hooks with real tool_call:<parent> IDs', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 10, maxDiscovery: 2 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const sk = 'agent:main:msteams:direct:user-1';

    gw.startRun(sk, 'run-nested-hooks');
    // Outer dispatch_action boundary consumes nothing.
    assert.equal(gw.toolCall(sk, 'outer-1', 'dispatch_action', {}), undefined);
    // 6 nested calls under outer-1 (including scoped format).
    for (let i = 1; i <= 5; i++) {
      assert.equal(
        gw.toolCall(sk, `tool_call:outer-1:axle__fleet_status:${i}`, 'axle__fleet_status', {}),
        undefined,
      );
    }
    assert.equal(
      gw.toolCall(
        sk,
        'tool_call:outer-1:scopeA:axle__diagnostics_pods:6',
        'axle__diagnostics_pods',
        {},
      ),
      undefined,
    );

    // Second outer invocation using code_execution and bounded parent-sha256 ID format.
    assert.equal(gw.toolCall(sk, 'parent-sha256_abc123', 'code_execution', {}), undefined);
    for (let i = 1; i <= 4; i++) {
      assert.equal(
        gw.toolCall(
          sk,
          `tool_call:parent-sha256_abc123:axle__releases_list:${i}`,
          'axle__releases_list',
          {},
        ),
        undefined,
      );
    }

    // 11th nested read hits maxReads=10 and holds the turn.
    const eleventh = gw.toolCall(
      sk,
      'tool_call:parent-sha256_abc123:axle__releases_list:5',
      'axle__releases_list',
      {},
    );
    assert.equal(eleventh.block, true);
    assert.match(eleventh.blockReason, /read_budget_exhausted/);
    assert.match(eleventh.blockReason, /10\/10/);

    // Subsequent dispatch_action / code_execution boundary is blocked while held.
    const nextOuter = gw.toolCall(sk, 'outer-3', 'dispatch_action', {});
    assert.equal(nextOuter.block, true);
    assert.match(nextOuter.blockReason, /turn_on_hold/);

    const snap = pe.getTurnReadBudgetSnapshot('run-nested-hooks');
    assert.equal(snap.counts.remoteReads, 10);
    assert.equal(snap.counts.nestedReads, 10);
    assert.equal(snap.counts.invocations, 2);
  });

  it('I4: prevents child tier from raising limits above parent default or adding permissive tools', () => {
    const merged = builder.buildPolicyList({
      admin: [
        {
          type: 'turn_read_budget',
          defaultLimits: { maxReads: 10, maxDiscovery: 5 },
          localTools: ['read'],
        },
      ],
      session: [
        {
          type: 'turn_read_budget',
          limitsByRole: { inv: { maxReads: 1000, maxDiscovery: 1000 } },
          localTools: ['read', 'web_fetch'],
          codeModeTools: ['web_fetch'],
        },
      ],
    });
    const budget = merged.find((p) => p && p.type === 'turn_read_budget');
    assert.deepEqual(budget.limitsByRole.inv, { maxReads: 10, maxDiscovery: 5 });
    assert.deepEqual(budget.localTools, ['read']);
    assert.equal(budget.codeModeTools, undefined);

    // Parent without defaultLimits denies child introducing defaultLimits or a new role.
    const closedMerged = builder.buildPolicyList({
      admin: [
        {
          type: 'turn_read_budget',
          limitsByRole: { main: { maxReads: 5, maxDiscovery: 2 } },
        },
      ],
      session: [
        {
          type: 'turn_read_budget',
          defaultLimits: { maxReads: 50, maxDiscovery: 50 },
          limitsByRole: { inv: { maxReads: 50, maxDiscovery: 50 } },
        },
      ],
    });
    const closed = closedMerged.find((p) => p && p.type === 'turn_read_budget');
    assert.equal(closed.defaultLimits, undefined);
    assert.equal(closed.limitsByRole.inv, null);
    assert.deepEqual(closed.limitsByRole.main, { maxReads: 5, maxDiscovery: 2 });
  });

  it('I5: pins role at beginTurn and maps real OpenClaw cron/subagent/heartbeat session kinds', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 10, maxDiscovery: 5 },
        limitsByRole: {
          main: { maxReads: 1, maxDiscovery: 0 },
          admin: { maxReads: 50, maxDiscovery: 10 },
          'cron:maintenance-inventory': { maxReads: 2, maxDiscovery: 1 },
        },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;

    // Nested call presenting agentId: 'admin' cannot widen a turn pinned to 'main'.
    const dmKey = 'agent:main:msteams:direct:user-1';
    gw.startRun(dmKey, 'run-pin', {}, { agentId: 'main' });
    assert.equal(
      gw.toolCall(dmKey, 'tc-1', 'axle__fleet_status', {}, { agentId: 'admin' }),
      undefined,
    );
    const widenedAttempt = gw.toolCall(
      dmKey,
      'tc-2',
      'axle__diagnostics_pods',
      {},
      { agentId: 'admin' },
    );
    assert.equal(widenedAttempt.block, true);
    assert.match(widenedAttempt.blockReason, /1\/1/);

    // Cron session key resolves to cron:maintenance-inventory limits.
    const cronKey = 'agent:main:cron:maintenance-inventory:run:1';
    gw.startRun(cronKey, 'run-cron-1', {}, { agentId: 'main', sessionKey: cronKey });
    assert.equal(gw.toolCall(cronKey, 'tc-c1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(cronKey, 'tc-c2', 'axle__diagnostics_pods', {}), undefined);
    const cronThird = gw.toolCall(cronKey, 'tc-c3', 'axle__releases_list', {});
    assert.equal(cronThird.block, true);
    assert.match(cronThird.blockReason, /2\/2/);
    assert.deepEqual(pe.getTurnReadBudgetSnapshot('run-cron-1').limits, {
      maxReads: 2,
      maxDiscovery: 1,
    });
  });

  it('Minor: allows charged retry after failed paginated read via after_tool_call and guardCall', async () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 3, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const sk = 'agent:main:msteams:direct:user-1';

    gw.startRun(sk, 'run-page-retry');
    assert.equal(
      gw.toolCall(sk, 'tc-p1', 'axle__repos_issues', { repo: 'org/alpha', page: 1 }),
      undefined,
    );
    // Remote failure releases repeat key while keeping slot 1 charged.
    gw.toolResult(sk, 'tc-p1', 'axle__repos_issues', { error: 'upstream timeout' });
    assert.equal(
      gw.toolCall(sk, 'tc-p2', 'axle__repos_issues', { repo: 'org/alpha', page: 1 }),
      undefined,
    );
    // Success keeps repeat key locked.
    gw.toolResult(sk, 'tc-p2', 'axle__repos_issues', {});
    assert.equal(pe.getTurnReadBudgetSnapshot('run-page-retry').counts.remoteReads, 2);

    const repeated = gw.toolCall(sk, 'tc-p3', 'axle__repos_issues', { repo: 'org/alpha', page: 1 });
    assert.equal(repeated.block, true);
    assert.match(repeated.blockReason, /repeated_page/);

    // Same behavior through guardCall when remoteFn throws.
    let attempts = 0;
    await pe.runTurn(
      { turnId: 'run-guard-page', sessionKey: 'agent:main:main', role: 'main' },
      async (turn) => {
        await assert.rejects(
          () =>
            turn.invoke(
              { toolName: 'axle__repos_issues', params: { repo: 'org/alpha', page: 1 } },
              async () => {
                attempts += 1;
                throw new Error('502 bad gateway');
              },
            ),
          /502 bad gateway/,
        );
        const ok = await turn.invoke(
          { toolName: 'axle__repos_issues', params: { repo: 'org/alpha', page: 1 } },
          async () => {
            attempts += 1;
            return { items: [] };
          },
        );
        assert.equal(ok.ok, true);
        assert.equal(ok.decision.counts.remoteReads, 2);
      },
    );
    assert.equal(attempts, 2);
  });

  it('Minor: prunes expired and overflow turns cleanly', () => {
    const enforcer = mod.createTurnReadBudgetEnforcer(
      { defaultLimits: { maxReads: 2, maxDiscovery: 0 } },
      { turnTtlMs: 1000, maxTrackedTurns: 2 },
    );
    enforcer.beginTurn({ turnId: 't1', sessionKey: 'agent:main:s1', now: 1000 });
    enforcer.admitToolCall(
      { toolName: 'axle__fleet_status', params: {}, turnId: 't1', now: 1000 },
      { sessionKey: 'agent:main:s1' },
    );
    // Expired by TTL
    enforcer.beginTurn({ turnId: 't2', sessionKey: 'agent:main:s2', now: 3000 });
    assert.equal(enforcer.snapshot('t1').counts.remoteReads, 0);

    // Overflow beyond maxTrackedTurns=2 evicts oldest (t2).
    enforcer.beginTurn({ turnId: 't3', sessionKey: 'agent:main:s3', now: 3100 });
    enforcer.admitToolCall(
      { toolName: 'axle__fleet_status', params: {}, turnId: 't2', now: 3050 },
      { sessionKey: 'agent:main:s2' },
    );
    enforcer.beginTurn({ turnId: 't4', sessionKey: 'agent:main:s4', now: 3200 });
    assert.equal(enforcer.snapshot('t2').counts.remoteReads, 0);
  });

  it('N1: genuine new turns are not stranded when message_received omits sessionKey', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const sk = 'agent:main:msteams:direct:user-1';

    gw.startRun(sk, 'run-n1-1', { prompt: 'audit fleet' });
    assert.equal(gw.toolCall(sk, 'tc-n1-1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-n1-2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(sk, 'run-n1-1');

    // Pinned fixture allows sessionKey to be absent; sessionId alias from before_agent_run binds it.
    mock.hook('message_received')(
      { senderId: 'user-1', messageId: 'msg-n1-resend' },
      { sessionId: 'opaque-sess-1', channelContext: { sender: { aadObjectId: 'user-1' } } },
    );
    gw.startRun(sk, 'run-n1-2', { prompt: 'audit fleet' });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-n1-1').counts.remoteReads, 0);
    assert.equal(gw.toolCall(sk, 'tc-n1-3', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-n1-4', 'message', { text: 'done' }), undefined);
  });

  it('N1: retries after agent_end keep the hold, including denied-call TTL refresh', () => {
    const enforcer = mod.createTurnReadBudgetEnforcer(
      { defaultLimits: { maxReads: 1, maxDiscovery: 0 } },
      { turnTtlMs: 30 * 60 * 1000 },
    );
    const sk = 'agent:main:msteams:direct:user-1';
    enforcer.beginTurn({
      turnId: 'run-hold',
      sessionKey: sk,
      prompt: 'audit fleet',
      trigger: 'user',
      now: 1_000,
    });
    assert.equal(
      enforcer.admitToolCall(
        { toolName: 'axle__fleet_status', params: {}, turnId: 'run-hold', now: 1_000 },
        { sessionKey: sk },
      ).allow,
      true,
    );
    const exhausted = enforcer.admitToolCall(
      { toolName: 'axle__diagnostics_pods', params: {}, turnId: 'run-hold', now: 1_100 },
      { sessionKey: sk },
    );
    assert.equal(exhausted.allow, false);
    enforcer.endAgentRun({ now: 1_200 }, { sessionKey: sk, runId: 'run-hold' });

    // Denied retries refresh activity so a 30-minute idle TTL cannot free a session that keeps retrying.
    enforcer.beginTurn({
      turnId: 'run-hold-retry',
      sessionKey: sk,
      prompt: 'audit fleet',
      trigger: 'retry',
      now: 1_200 + 20 * 60 * 1000,
    });
    const denied = enforcer.admitToolCall(
      { toolName: 'axle__fleet_status', params: {}, now: 1_200 + 20 * 60 * 1000 },
      { sessionKey: sk },
    );
    assert.equal(denied.allow, false);
    enforcer.beginTurn({
      turnId: 'run-hold-retry-2',
      sessionKey: sk,
      prompt: 'audit fleet',
      trigger: 'retry',
      now: 1_200 + 40 * 60 * 1000,
    });
    const stillHeld = enforcer.admitToolCall(
      { toolName: 'message', params: { text: 'done' }, now: 1_200 + 40 * 60 * 1000 },
      { sessionKey: sk },
    );
    assert.equal(stillHeld.allow, false);
    assert.equal(stillHeld.reason, 'turn_on_hold');
  });

  it('N1: per-run cron keys isolate scheduled invocations; fixed cron/heartbeat keys carry retries only', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;

    // Evidence: litellm tests use agent:<id>:cron:<job>:run:<runId>, so each schedule is a new session.
    const cronRun1 = 'agent:main:cron:maintenance-inventory:run:1';
    gw.startRun(cronRun1, 'cron-run-1', { prompt: 'inventory' }, { trigger: 'cron' });
    assert.equal(gw.toolCall(cronRun1, 'tc-c1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(cronRun1, 'tc-c2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(cronRun1, 'cron-run-1');
    const cronRun2 = 'agent:main:cron:maintenance-inventory:run:2';
    gw.startRun(cronRun2, 'cron-run-2', { prompt: 'inventory' }, { trigger: 'cron' });
    assert.equal(gw.toolCall(cronRun2, 'tc-c3', 'axle__fleet_status', {}), undefined);

    // Evidence: sidecar and control-api also use fixed keys such as agent:main:cron:hourly
    // and agent:ops-c:heartbeat:tick. A retry on the same key keeps the hold; a later
    // non-retry scheduled run after agent_end starts a new turn.
    const fixedCron = 'agent:main:cron:hourly';
    gw.startRun(fixedCron, 'hourly-1', { prompt: 'hourly sweep' }, { trigger: 'cron' });
    assert.equal(gw.toolCall(fixedCron, 'tc-h1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(fixedCron, 'tc-h2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(fixedCron, 'hourly-1');
    gw.startRun(fixedCron, 'hourly-1-retry', { prompt: 'hourly sweep' }, { trigger: 'retry' });
    assert.equal(gw.toolCall(fixedCron, 'tc-h3', 'axle__fleet_status', {}).block, true);
    gw.endRun(fixedCron, 'hourly-1-retry');
    gw.startRun(fixedCron, 'hourly-2', { prompt: 'hourly sweep' }, { trigger: 'cron' });
    assert.equal(pe.getTurnReadBudgetSnapshot('hourly-1').counts.remoteReads, 0);
    assert.equal(gw.toolCall(fixedCron, 'tc-h4', 'axle__fleet_status', {}), undefined);

    const heartbeat = 'agent:main:heartbeat:tick';
    gw.startRun(heartbeat, 'hb-1', { prompt: 'heartbeat' }, { trigger: 'heartbeat' });
    assert.equal(gw.toolCall(heartbeat, 'tc-hb1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(heartbeat, 'tc-hb2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(heartbeat, 'hb-1');
    gw.startRun(heartbeat, 'hb-1-retry', { prompt: 'heartbeat' }, { trigger: 'retry' });
    assert.equal(gw.toolCall(heartbeat, 'tc-hb3', 'message', { text: 'later' }).block, true);
    gw.endRun(heartbeat, 'hb-1-retry');
    gw.startRun(heartbeat, 'hb-2', { prompt: 'heartbeat' }, { trigger: 'heartbeat' });
    assert.equal(gw.toolCall(heartbeat, 'tc-hb4', 'axle__fleet_status', {}), undefined);
  });

  it('N2: mid-run inbound messages, peer provenance, and trigger user cannot reset a hold', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const sk = 'agent:main:msteams:channel:room';

    gw.messageReceived(sk, { senderId: 'user-1', messageId: 'msg-owner' });
    gw.startRun(sk, 'run-n2-1', { prompt: 'audit fleet' });
    assert.equal(gw.toolCall(sk, 'tc-n2-1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-n2-2', 'axle__diagnostics_pods', {}).block, true);

    // Another participant speaking during the run must not make the next retry a new turn.
    gw.messageReceived(sk, { senderId: 'user-2', messageId: 'msg-other' });
    gw.startRun(sk, 'run-n2-retry', { prompt: 'audit fleet' }, { trigger: 'retry' });
    assert.equal(gw.toolCall(sk, 'tc-n2-3', 'axle__fleet_status', {}).block, true);
    assert.equal(gw.toolCall(sk, 'tc-n2-4', 'message', { text: 'done' }).block, true);

    gw.endRun(sk, 'run-n2-retry');
    gw.startRun(
      sk,
      'run-n2-peer',
      { prompt: 'peer reply' },
      {
        trigger: 'user',
        inputProvenance: {
          kind: 'inter_session',
          sourceTool: 'sessions_send',
          sourceSessionKey: 'agent:other:main',
          runId: 'peer-run-1',
        },
      },
    );
    assert.equal(gw.toolCall(sk, 'tc-n2-5', 'axle__fleet_status', {}).block, true);

    // After the previous turn finished, a legitimate idle user message still starts fresh.
    gw.endRun(sk, 'run-n2-peer');
    gw.messageReceived(sk, { senderId: 'user-1', messageId: 'msg-next' });
    gw.startRun(sk, 'run-n2-next', { prompt: 'new question' });
    assert.equal(gw.toolCall(sk, 'tc-n2-6', 'axle__fleet_status', {}), undefined);
  });

  it('N4: sideEffectTools cannot reclassify remote reads, discovery, or metered shell tools', () => {
    assert.deepEqual(
      classifyToolCall('web_fetch', { url: 'https://example.com' }, {}).category,
      'remote_read',
    );
    assert.equal(
      classifyToolCall(
        'web_fetch',
        { url: 'https://example.com' },
        { sideEffectTools: ['web_fetch'] },
      ).category,
      'remote_read',
    );
    assert.equal(
      classifyToolCall('tool_search', { query: 'pods' }, { sideEffectTools: ['tool_search'] })
        .category,
      'discovery',
    );
    assert.equal(
      classifyToolCall('exec', {}, { sideEffectTools: ['exec'] }).category,
      'metered_side_effect',
    );
    assert.equal(
      classifyToolCall('read', { path: 'README.md' }, { sideEffectTools: ['read'] }).category,
      'side_effect',
    );
    assert.equal(
      classifyToolCall('write', { path: 'out.txt' }, { sideEffectTools: ['write'] }).category,
      'side_effect',
    );

    const merged = builder.buildPolicyList({
      admin: [
        {
          type: 'turn_read_budget',
          defaultLimits: { maxReads: 1, maxDiscovery: 0 },
        },
      ],
      session: [
        {
          type: 'turn_read_budget',
          sideEffectTools: ['web_fetch'],
        },
      ],
    });
    const budget = merged.find((p) => p && p.type === 'turn_read_budget');
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [budget],
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const sk = 'agent:main:msteams:direct:user-1';
    gw.startRun(sk, 'run-n4');
    assert.equal(
      gw.toolCall(sk, 'tc-n4-1', 'web_fetch', { url: 'https://example.com' }),
      undefined,
    );
    const second = gw.toolCall(sk, 'tc-n4-2', 'web_fetch', { url: 'https://example.com/2' });
    assert.equal(second.block, true);
    assert.match(second.blockReason, /read_budget_exhausted/);
    assert.equal(pe.getTurnReadBudgetSnapshot('run-n4').counts.remoteReads, 1);
  });

  it('parses the bundled gateway message_received payload and records the inbound turn', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const fixture = gatewayMessageReceived.withSession;
    const sk = fixture.event.sessionKey;

    gw.startRun(sk, 'run-shape-1', { prompt: 'audit fleet' });
    assert.equal(gw.toolCall(sk, 'tc-shape-1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-shape-2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(sk, 'run-shape-1');

    mock.hook('message_received')(fixture.event, fixture.context);
    gw.startRun(sk, 'run-shape-2', { prompt: fixture.event.content });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-shape-1').counts.remoteReads, 0);
    assert.equal(gw.toolCall(sk, 'tc-shape-3', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-shape-4', 'message', { text: 'done' }), undefined);
  });

  it('parses message_received when sessionKey is only on the event', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const fixture = gatewayMessageReceived.withSession;
    const sk = fixture.event.sessionKey;
    const context = { ...fixture.context };
    delete context.sessionKey;

    gw.startRun(sk, 'run-shape-event-1', { prompt: 'audit fleet' });
    assert.equal(gw.toolCall(sk, 'tc-shape-e1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-shape-e2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(sk, 'run-shape-event-1');

    mock.hook('message_received')(fixture.event, context);
    gw.startRun(sk, 'run-shape-event-2', { prompt: 'please audit the fleet' });
    assert.equal(gw.toolCall(sk, 'tc-shape-e3', 'axle__fleet_status', {}), undefined);
  });

  it('releases a hold when a later participant message starts a genuine new turn', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const first = gatewayMessageReceived.withSession;
    const later = gatewayMessageReceived.laterParticipant;
    const sk = first.event.sessionKey;

    mock.hook('message_received')(first.event, first.context);
    gw.startRun(sk, 'run-later-1', { prompt: first.event.content });
    assert.equal(gw.toolCall(sk, 'tc-later-1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-later-2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(sk, 'run-later-1');

    mock.hook('message_received')(later.event, later.context);
    gw.startRun(sk, 'run-later-2', { prompt: later.event.content });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-later-1').counts.remoteReads, 0);
    assert.equal(gw.toolCall(sk, 'tc-later-3', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-later-4', 'message', { text: 'done' }), undefined);
  });

  it('releases a hold when a queued message becomes the next genuine turn', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const first = gatewayMessageReceived.withSession;
    const queued = gatewayMessageReceived.laterParticipant;
    const sk = first.event.sessionKey;

    mock.hook('message_received')(first.event, first.context);
    gw.startRun(sk, 'run-queued-1', { prompt: first.event.content });
    assert.equal(gw.toolCall(sk, 'tc-queued-1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-queued-2', 'axle__diagnostics_pods', {}).block, true);

    // Arrives while the held run is still active, then becomes the next turn.
    mock.hook('message_received')(queued.event, queued.context);
    gw.startRun(sk, 'run-queued-retry', { prompt: first.event.content }, { trigger: 'retry' });
    assert.equal(gw.toolCall(sk, 'tc-queued-3', 'axle__fleet_status', {}).block, true);
    gw.endRun(sk, 'run-queued-retry');

    gw.startRun(sk, 'run-queued-2', { prompt: queued.event.content });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-queued-1').counts.remoteReads, 0);
    assert.equal(gw.toolCall(sk, 'tc-queued-4', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-queued-5', 'message', { text: 'done' }), undefined);
  });

  it('releases a hold when a later message_received omits every session identifier', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const pe = mock.runtime.policyEngine;
    const first = gatewayMessageReceived.withSession;
    const unbound = gatewayMessageReceived.withoutSession;
    const sk = first.event.sessionKey;

    mock.hook('message_received')(first.event, first.context);
    gw.startRun(sk, 'run-unbound-1', { prompt: first.event.content });
    assert.equal(gw.toolCall(sk, 'tc-unbound-1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-unbound-2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(sk, 'run-unbound-1');

    mock.hook('message_received')(unbound.event, unbound.context);
    gw.startRun(sk, 'run-unbound-2', { prompt: unbound.event.content });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-unbound-1').counts.remoteReads, 0);
    assert.equal(gw.toolCall(sk, 'tc-unbound-3', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(sk, 'tc-unbound-4', 'message', { text: 'done' }), undefined);
  });

  it('does not leak an unbound inbound message onto a second held session', () => {
    const mock = mockPluginApi({
      enabled: true,
      adminPolicies: [],
      turnReadBudget: {
        enabled: true,
        defaultLimits: { maxReads: 1, maxDiscovery: 0 },
      },
    });
    mod.register(mock.api);
    const gw = createGatewayHookDriver(mock);
    const unbound = gatewayMessageReceived.withoutSession;
    const skA = 'agent:main:msteams:channel:room-a';
    const skB = 'agent:main:msteams:channel:room-b';

    gw.startRun(skA, 'run-leak-a', { prompt: 'audit a' });
    assert.equal(gw.toolCall(skA, 'tc-leak-a1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(skA, 'tc-leak-a2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(skA, 'run-leak-a');

    gw.startRun(skB, 'run-leak-b', { prompt: 'audit b' });
    assert.equal(gw.toolCall(skB, 'tc-leak-b1', 'axle__fleet_status', {}), undefined);
    assert.equal(gw.toolCall(skB, 'tc-leak-b2', 'axle__diagnostics_pods', {}).block, true);
    gw.endRun(skB, 'run-leak-b');

    mock.hook('message_received')(unbound.event, unbound.context);
    gw.startRun(skA, 'run-leak-a2', { prompt: 'retry a' });
    assert.equal(gw.toolCall(skA, 'tc-leak-a3', 'axle__fleet_status', {}).block, true);
    gw.startRun(skB, 'run-leak-b2', { prompt: 'retry b' });
    assert.equal(gw.toolCall(skB, 'tc-leak-b3', 'axle__fleet_status', {}).block, true);
  });
});
