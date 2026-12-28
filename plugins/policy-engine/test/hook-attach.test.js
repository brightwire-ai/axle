'use strict';
/**
 * before_tool_call hook attach tests.
 * Run: node --test test/hook-attach.test.js
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');

const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));
const toolCap = require(path.join(__dirname, '..', 'dist', 'builtins', 'tool_cap.js'));

/**
 * @returns {{ api: any, hooks: Array<{event:string, handler:Function, opts:any}> }}
 */
function mockPluginApi(extra) {
  /** @type {Array<{event:string, handler:Function, opts:any}>} */
  const hooks = [];
  const api = {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    pluginConfig: (extra && extra.pluginConfig) || {},
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    runtime: (extra && extra.runtime) || {},
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    registerTool: (extra && extra.registerTool) || (() => {}),
    on(event, handler, opts) {
      hooks.push({ event, handler, opts });
    },
  };
  return { api, hooks };
}

describe('before_tool_call hook attach', () => {
  beforeEach(() => {
    toolCap.resetAll();
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('registers before_tool_call with priority 80', () => {
    const { api, hooks } = mockPluginApi({
      pluginConfig: { enabled: true, adminPolicies: [] },
    });
    mod.register(api);
    const hit = hooks.find((h) => h.event === 'before_tool_call');
    assert.ok(hit, 'before_tool_call registered');
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(hit.opts && hit.opts.priority, 80);
    assert.equal(typeof hit.handler, 'function');
  });

  it('skips when api.on missing (non-fatal)', () => {
    const runtime = {};
    // no throw
    mod.register({
      pluginConfig: { enabled: true, adminPolicies: [] },
      runtime,
      registerTool() {},
    });
    assert.ok(runtime.policyEngine);
  });

  it('tool_cap max_calls:1 → first ALLOW, second DENY block', () => {
    const { api, hooks } = mockPluginApi({
      pluginConfig: {
        enabled: true,
        adminPolicies: [{ type: 'tool_cap', max_calls: 1 }],
      },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const sid = 'hook-cap-1';

    const first = handler(
      { toolName: 'read', params: { path: '/tmp/a' } },
      { sessionId: sid, agentId: 'main' },
    );
    assert.equal(first, undefined, 'first call should ALLOW (undefined)');
    assert.equal(toolCap.getCount(sid), 1);

    const second = handler(
      { toolName: 'read', params: { path: '/tmp/b' } },
      { sessionId: sid, agentId: 'main' },
    );
    assert.ok(second && second.block === true, 'second must block');
    assert.match(String(second.blockReason || ''), /cap/i);
    // DENY does not increment
    assert.equal(toolCap.getCount(sid), 1);
  });

  it('approve_gate on exec returns requireApproval', () => {
    const { api, hooks } = mockPluginApi({
      pluginConfig: {
        enabled: true,
        adminPolicies: [{ type: 'approve_gate', tools: ['exec'], mode: 'ask' }],
      },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const sid = 'hook-ask-1';

    const r = handler(
      { toolName: 'exec', params: { command: 'echo hi' }, runId: 'r1' },
      { sessionId: sid, agentId: 'main' },
    );
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.ok(r && r.requireApproval, 'requireApproval present');
    assert.equal(r.requireApproval.severity, 'warning');
    assert.equal(r.requireApproval.timeoutMs, 120000);
    assert.equal(r.requireApproval.timeoutBehavior, 'deny');
    assert.deepEqual(r.requireApproval.allowedDecisions, ['allow-once', 'deny']);
    assert.ok(String(r.requireApproval.title).length <= 80);
    assert.ok(String(r.requireApproval.description).length <= 256);
    // ASK must not consume tool_cap (no tool_cap here — count stays 0)
    assert.equal(toolCap.getCount(sid), 0);

    // onResolution allow-once commits cap when tool_cap present is tested below
  });

  it('ASK does not consume tool_cap until approval allow', () => {
    const { api, hooks } = mockPluginApi({
      pluginConfig: {
        enabled: true,
        adminPolicies: [
          { type: 'approve_gate', tools: ['exec'] },
          { type: 'tool_cap', max_calls: 1 },
        ],
      },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const sid = 'hook-ask-cap';

    const r = handler({ toolName: 'exec', params: { command: 'true' } }, { sessionId: sid });
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.ok(r && r.requireApproval);
    assert.equal(toolCap.getCount(sid), 0, 'ASK must not consume cap');

    // deny resolution still no consume
    r.requireApproval.onResolution('deny');
    assert.equal(toolCap.getCount(sid), 0);

    // allow-once commits
    r.requireApproval.onResolution('allow-once');
    assert.equal(toolCap.getCount(sid), 1);

    // next call DENY at cap
    const blocked = handler({ toolName: 'read', params: {} }, { sessionId: sid });
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(blocked && blocked.block, true);
  });

  it('policy exception maps to DENY block (engine fail-closed)', () => {
    const { api, hooks } = mockPluginApi({
      pluginConfig: {
        enabled: true,
        adminPolicies: [
          function brokenPolicy() {
            throw new Error('boom-injected');
          },
        ],
      },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const r = handler({ toolName: 'read', params: {} }, { sessionId: 'x' });
    assert.ok(r && r.block === true);
    assert.match(String(r.blockReason || ''), /fail-closed|exception|policy/i);
  });

  it('handler-level exception returns policy-engine error fail-closed', () => {
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
    const st = mod._getState();
    Object.defineProperty(st, 'adminPolicies', {
      get() {
        throw new Error('state boom');
      },
      configurable: true,
    });

    const handler = mod.createBeforeToolCallHandler();
    const r = handler({ toolName: 'x', params: {} }, { sessionId: 's' });
    assert.deepEqual(r, {
      block: true,
      blockReason: 'policy-engine error (fail-closed)',
    });

    mod._setStateForTests({ enabled: true, adminPolicies: [] });
  });

  it('runtimeApi.noteToolAllowed increments cap', () => {
    mod._setStateForTests({ enabled: true, adminPolicies: [] });
    assert.equal(toolCap.getCount('n1'), 0);
    mod.noteToolAllowed('n1');
    assert.equal(toolCap.getCount('n1'), 1);
    assert.equal(typeof mod.api.noteToolAllowed, 'function');
  });
});
