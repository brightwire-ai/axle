'use strict';
/**
 * Builtin policy tests.
 * Run: node --test test/builtins.test.js
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');

const { VERDICT } = require(path.join(__dirname, '..', 'dist', 'types.js'));
const approveGate = require(path.join(__dirname, '..', 'dist', 'builtins', 'approve_gate.js'));
const toolCap = require(path.join(__dirname, '..', 'dist', 'builtins', 'tool_cap.js'));
const costBudget = require(path.join(__dirname, '..', 'dist', 'builtins', 'cost_budget.js'));
const { evaluate } = require(path.join(__dirname, '..', 'dist', 'engine.js'));

describe('approve_gate', () => {
  it('ASK for listed tool', () => {
    const fn = approveGate({ tools: ['exec', 'browser'], reason: 'shell/browser need approve' });
    const r = fn({ toolName: 'exec', phase: 'before_tool' });
    assert.equal(r.verdict, VERDICT.ASK);
    assert.match(r.reason || '', /approve/);
  });

  it('ALLOW for unlisted tool', () => {
    const fn = approveGate({ tools: ['exec'] });
    const r = fn({ toolName: 'read', phase: 'before_tool' });
    assert.equal(r.verdict, VERDICT.ALLOW);
  });

  it('DENY mode blocks listed tool', () => {
    const fn = approveGate({ tools: ['exec'], mode: 'deny', reason: 'exec banned' });
    const r = fn({ toolName: 'exec' });
    assert.equal(r.verdict, VERDICT.DENY);
  });
});

describe('tool_cap', () => {
  beforeEach(() => {
    toolCap.resetAll();
  });

  it('allows up to max_calls then DENY on N+1', () => {
    const fn = toolCap({ max_calls: 3 });
    const sid = 'sess-cap-1';
    for (let i = 0; i < 3; i++) {
      const r = fn({ sessionId: sid, phase: 'before_tool', toolName: 'x' });
      assert.equal(r.verdict, VERDICT.ALLOW, `call ${i + 1} should ALLOW`);
    }
    const blocked = fn({ sessionId: sid, phase: 'before_tool', toolName: 'x' });
    assert.equal(blocked.verdict, VERDICT.DENY, 'N+1 must DENY');
    assert.match(blocked.reason || '', /cap/i);
  });

  it('counters are scoped per session id', () => {
    const fn = toolCap({ max_calls: 1 });
    assert.equal(
      fn({ sessionId: 'a', phase: 'before_tool', toolName: 't' }).verdict,
      VERDICT.ALLOW,
    );
    assert.equal(fn({ sessionId: 'a', phase: 'before_tool', toolName: 't' }).verdict, VERDICT.DENY);
    assert.equal(
      fn({ sessionId: 'b', phase: 'before_tool', toolName: 't' }).verdict,
      VERDICT.ALLOW,
    );
  });

  it('invalid max_calls fail-closed DENY', () => {
    const fn = toolCap({ max_calls: 'nope' });
    const r = fn({ sessionId: 's', phase: 'before_tool', toolName: 't' });
    assert.equal(r.verdict, VERDICT.DENY);
  });

  it('non-tool phase does not increment', () => {
    const fn = toolCap({ max_calls: 1 });
    const r = fn({ sessionId: 's', phase: 'before_turn' });
    assert.equal(r.verdict, VERDICT.ALLOW);
    assert.equal(toolCap.getCount('s'), 0);
  });
});

describe('cost_budget', () => {
  it('P1 evaluate always ALLOW and exposes thresholds', () => {
    const fn = costBudget({
      ask_thresholds_usd: [25, 5],
      max_cost_usd: 50,
    });
    const r = fn({ phase: 'after_usage' });
    assert.equal(r.verdict, VERDICT.ALLOW);
    assert.ok(r.data);
    assert.deepEqual(r.data.ask_thresholds_usd, [5, 25]);
    assert.equal(r.data.max_cost_usd, 50);
    assert.equal(r.data.hardStop, false);
  });

  it('invalid shape → DENY fail-closed', () => {
    const fn = costBudget({ max_cost_usd: -1 });
    const r = fn({});
    assert.equal(r.verdict, VERDICT.DENY);
  });

  it('validateConfig helper rejects bad arrays', () => {
    const v = costBudget.validateConfig({ ask_thresholds_usd: ['x'] });
    assert.equal(v.ok, false);
  });
});

describe('builtins via engine declarative resolve', () => {
  beforeEach(() => {
    toolCap.resetAll();
  });

  it('engine resolves approve_gate + tool_cap builtins', () => {
    const builtins = {
      approve_gate: approveGate,
      tool_cap: toolCap,
    };
    const r = evaluate(
      [
        { type: 'approve_gate', tools: ['exec'] },
        { type: 'tool_cap', max_calls: 5 },
      ],
      { toolName: 'exec', sessionId: 'e1', phase: 'before_tool' },
      { builtins },
    );
    // ASK from approve_gate; tool_cap still ran and counted (ASK continues)
    assert.equal(r.verdict, VERDICT.ASK);
    assert.equal(toolCap.getCount('e1'), 1);
  });
});
