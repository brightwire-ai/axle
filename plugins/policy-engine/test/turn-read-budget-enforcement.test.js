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

    // 1. Success via agent_end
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
    assert.equal(pe.getTurnReadBudgetSnapshot('run-1').counts.remoteReads, 0);

    // 2. Error via agent_end
    beforeRun({}, { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-2' });
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-2' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    agentEnd({ error: 'boom' }, { sessionId: 'sess-h', runId: 'run-2' });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-2').counts.remoteReads, 0);

    // 3. Aborted via agent_end
    beforeRun({}, { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-3' });
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-3' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    agentEnd({ aborted: true }, { sessionId: 'sess-h', runId: 'run-3' });
    assert.equal(pe.getTurnReadBudgetSnapshot('run-3').counts.remoteReads, 0);

    // 4. Stale unclosed turn replaced by next before_agent_run on same session
    beforeRun({}, { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-stale' });
    assert.equal(
      beforeTool(
        { toolName: 'axle__fleet_status', params: {}, runId: 'run-stale' },
        { sessionId: 'sess-h', agentId: 'maintenance-inventory' },
      ),
      undefined,
    );
    beforeRun({}, { sessionId: 'sess-h', agentId: 'maintenance-inventory', runId: 'run-next' });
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
