'use strict';
/**
 * End-to-end stacking tests: builder + engine + builtins.
 * Run: node --test test/stacking.test.js
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');

const { VERDICT } = require(path.join(__dirname, '..', 'dist', 'types.js'));
const { buildEngine, effectiveCaps } = require(path.join(__dirname, '..', 'dist', 'builder.js'));
const engine = require(path.join(__dirname, '..', 'dist', 'engine.js'));
const approveGate = require(path.join(__dirname, '..', 'dist', 'builtins', 'approve_gate.js'));
const toolCap = require(path.join(__dirname, '..', 'dist', 'builtins', 'tool_cap.js'));
const costBudget = require(path.join(__dirname, '..', 'dist', 'builtins', 'cost_budget.js'));
const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));

const builtins = {
  approve_gate: approveGate,
  tool_cap: toolCap,
  cost_budget: costBudget,
};

describe('tier stacking', () => {
  beforeEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('min-merge admin 10 + agent 50 + session 100 → effective 10 enforced', () => {
    const caps = effectiveCaps({
      session: [{ type: 'tool_cap', max_calls: 100 }],
      agent: [{ type: 'tool_cap', max_calls: 50 }],
      admin: [{ type: 'tool_cap', max_calls: 10 }],
    });
    assert.equal(caps.max_calls, 10);

    const eng = buildEngine(
      {
        session: [{ type: 'tool_cap', max_calls: 100 }],
        agent: [{ type: 'tool_cap', max_calls: 50 }],
        admin: [{ type: 'tool_cap', max_calls: 10 }],
        builtins,
      },
      engine,
    );

    const sid = 'stack-10';
    for (let i = 0; i < 10; i++) {
      const r = eng.evaluate({ sessionId: sid, phase: 'before_tool', toolName: 'x' });
      assert.equal(r.verdict, VERDICT.ALLOW, `call ${i + 1}`);
    }
    const blocked = eng.evaluate({ sessionId: sid, phase: 'before_tool', toolName: 'x' });
    assert.equal(blocked.verdict, VERDICT.DENY, '11th call denied at effective cap 10');
  });

  it('child cannot loosen parent — session 999 under admin 10 still caps at 10', () => {
    const eng = buildEngine(
      {
        session: [{ type: 'tool_cap', max_calls: 999 }],
        agent: [],
        admin: [{ type: 'tool_cap', max_calls: 10 }],
        builtins,
      },
      engine,
    );
    const sid = 'no-loosen';
    for (let i = 0; i < 10; i++) {
      assert.equal(
        eng.evaluate({ sessionId: sid, phase: 'before_tool', toolName: 't' }).verdict,
        VERDICT.ALLOW,
      );
    }
    assert.equal(
      eng.evaluate({ sessionId: sid, phase: 'before_tool', toolName: 't' }).verdict,
      VERDICT.DENY,
    );
  });

  it('session ASK + admin DENY → DENY', () => {
    const eng = buildEngine(
      {
        session: [{ type: 'approve_gate', tools: ['exec'], mode: 'ask' }],
        agent: [],
        admin: [{ type: 'approve_gate', tools: ['exec'], mode: 'deny', reason: 'admin bans exec' }],
        builtins,
      },
      engine,
    );
    // After union, tools list is shared; mode is per-entry. First matching
    // approve_gate may ASK, later may DENY — DENY must win.
    const r = eng.evaluate({ toolName: 'exec', phase: 'before_tool' });
    assert.equal(r.verdict, VERDICT.DENY);
  });

  it('plugin register exposes runtime api + status tool', () => {
    const runtime = {};
    let registeredTool = null;
    mod.register({
      pluginConfig: {
        enabled: true,
        adminPolicies: [{ type: 'tool_cap', max_calls: 7 }],
      },
      runtime,
      registerTool(t) {
        registeredTool = t;
      },
    });
    assert.ok(runtime.policyEngine);
    assert.equal(typeof runtime.policyEngine.evaluate, 'function');
    assert.equal(typeof runtime.policyEngine.buildEngine, 'function');
    assert.ok(runtime.policyEngine.builtins.tool_cap);
    const status = runtime.policyEngine.getStatus();
    assert.equal(status.enabled, true);
    assert.equal(status.adminPolicyCount, 1);
    assert.ok(registeredTool);
    assert.equal(registeredTool.name, 'policy_engine_status');
  });

  it('evaluateStacked uses adminPolicies from state', () => {
    mod._setStateForTests({
      enabled: true,
      adminPolicies: [{ type: 'tool_cap', max_calls: 2 }],
    });
    const sid = 'stacked-state';
    assert.equal(
      mod.evaluateStacked({
        ctx: { sessionId: sid, phase: 'before_tool', toolName: 'a' },
      }).verdict,
      VERDICT.ALLOW,
    );
    assert.equal(
      mod.evaluateStacked({
        ctx: { sessionId: sid, phase: 'before_tool', toolName: 'a' },
      }).verdict,
      VERDICT.ALLOW,
    );
    assert.equal(
      mod.evaluateStacked({
        ctx: { sessionId: sid, phase: 'before_tool', toolName: 'a' },
      }).verdict,
      VERDICT.DENY,
    );
  });

  it('disabled engine is no-op ALLOW', () => {
    mod._setStateForTests({ enabled: false, adminPolicies: [{ type: 'tool_cap', max_calls: 0 }] });
    const r = mod.evaluateStacked({
      ctx: { sessionId: 'd', phase: 'before_tool', toolName: 'x' },
    });
    assert.equal(r.verdict, VERDICT.ALLOW);
  });

  it('cost_budget shape survives stack build', () => {
    const eng = buildEngine(
      {
        session: [],
        agent: [{ type: 'cost_budget', ask_thresholds_usd: [5], max_cost_usd: 100 }],
        admin: [{ type: 'cost_budget', max_cost_usd: 40 }],
        builtins,
      },
      engine,
    );
    const r = eng.evaluate({ phase: 'after_usage' });
    assert.equal(r.verdict, VERDICT.ALLOW);
    // min-merge stamps 40 onto cost_budget entries
    const caps = effectiveCaps({
      agent: [{ type: 'cost_budget', max_cost_usd: 100 }],
      admin: [{ type: 'cost_budget', max_cost_usd: 40 }],
    });
    assert.equal(caps.max_cost_usd, 40);
  });
});
