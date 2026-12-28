'use strict';
/**
 * Builder / min-merge tests.
 * Run: node --test test/builder.test.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');

const { buildPolicyList, effectiveCaps, minOf } = require(
  path.join(__dirname, '..', 'dist', 'builder.js'),
);

describe('builder min-merge', () => {
  it('minOf picks smallest', () => {
    assert.equal(minOf([10, 50, 100]), 10);
    assert.equal(minOf([]), undefined);
  });

  it('admin 10 + agent 50 + session 100 → effective max_calls 10', () => {
    const caps = effectiveCaps({
      session: [{ type: 'tool_cap', max_calls: 100 }],
      agent: [{ type: 'tool_cap', max_calls: 50 }],
      admin: [{ type: 'tool_cap', max_calls: 10 }],
    });
    assert.equal(caps.max_calls, 10);
  });

  it('child cannot loosen parent cap (session 999 under admin 10 → 10)', () => {
    const caps = effectiveCaps({
      session: [{ type: 'tool_cap', max_calls: 999 }],
      agent: [],
      admin: [{ type: 'tool_cap', max_calls: 10 }],
    });
    assert.equal(caps.max_calls, 10);
  });

  it('only one tier present uses that value', () => {
    const caps = effectiveCaps({
      session: [{ type: 'tool_cap', max_calls: 40 }],
      agent: [],
      admin: [],
    });
    assert.equal(caps.max_calls, 40);
  });

  it('cost_budget max_cost_usd min-merges', () => {
    const caps = effectiveCaps({
      session: [{ type: 'cost_budget', max_cost_usd: 100 }],
      agent: [{ type: 'cost_budget', max_cost_usd: 25 }],
      admin: [{ type: 'cost_budget', max_cost_usd: 50 }],
    });
    assert.equal(caps.max_cost_usd, 25);
  });

  it('buildPolicyList stamps effective max_calls on all tool_cap entries', () => {
    const list = buildPolicyList({
      session: [{ type: 'tool_cap', max_calls: 100 }],
      agent: [{ type: 'tool_cap', max_calls: 50 }],
      admin: [{ type: 'tool_cap', max_calls: 10 }],
    });
    const caps = list.filter((p) => p && p.type === 'tool_cap');
    assert.ok(caps.length >= 1);
    for (const p of caps) {
      assert.equal(p.max_calls, 10, 'every tool_cap stamped with min');
    }
  });

  it('stack order is session → agent → admin', () => {
    const list = buildPolicyList({
      session: [{ type: 'approve_gate', tools: ['exec'], id: 's' }],
      agent: [{ type: 'tool_cap', max_calls: 5, id: 'a' }],
      admin: [{ type: 'cost_budget', max_cost_usd: 10, id: 'ad' }],
    });
    // After union, approve_gate tools may be rewritten but order of types preserved
    assert.equal(list[0].type, 'approve_gate');
    assert.equal(list[1].type, 'tool_cap');
    assert.equal(list[2].type, 'cost_budget');
  });

  it('approve_gate tools are unioned across tiers', () => {
    const list = buildPolicyList({
      session: [{ type: 'approve_gate', tools: ['exec'] }],
      agent: [{ type: 'approve_gate', tools: ['browser'] }],
      admin: [{ type: 'approve_gate', tools: ['exec', 'write'] }],
    });
    const gates = list.filter((p) => p.type === 'approve_gate');
    assert.ok(gates.length >= 1);
    for (const g of gates) {
      const set = new Set(g.tools);
      assert.ok(set.has('exec'));
      assert.ok(set.has('browser'));
      assert.ok(set.has('write'));
    }
  });

  it('undefined caps ignored in min-merge', () => {
    const caps = effectiveCaps({
      session: [{ type: 'tool_cap' }],
      agent: [{ type: 'tool_cap', max_calls: 20 }],
      admin: [],
    });
    assert.equal(caps.max_calls, 20);
  });
});
