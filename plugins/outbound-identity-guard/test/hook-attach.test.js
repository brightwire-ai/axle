'use strict';
/**
 * before_tool_call hook attach + integration-style tests.
 * Run: node --test test/hook-attach.test.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const fs = require('fs');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const os = require('os');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');

const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));

function mockPluginApi(extra) {
  /** @type {Array<{event:string, handler:Function, opts:any}>} */
  const hooks = [];
  const api = {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    pluginConfig: (extra && extra.pluginConfig) || {},
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    runtime: (extra && extra.runtime) || {},
    on(event, handler, opts) {
      hooks.push({ event, handler, opts });
    },
  };
  return { api, hooks };
}

function writeTempConfig(cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oig-'));
  const p = path.join(dir, 'openclaw.json');
  fs.writeFileSync(p, JSON.stringify(cfg), 'utf8');
  return p;
}

const SAMPLE_CFG = {
  agents: {
    list: [{ id: 'main', default: true }, { id: 'sonya_support' }, { id: 'rafa_lifecycle' }],
  },
  bindings: [
    {
      type: 'route',
      agentId: 'sonya_support',
      match: { channel: 'mattermost', accountId: 'sonya_support' },
    },
  ],
  channels: {
    mattermost: {
      defaultAccount: 'default',
      accounts: {
        default: { enabled: true },
        sonya_support: { enabled: true },
      },
    },
  },
};

describe('before_tool_call hook attach', () => {
  /** @type {string[]} */
  let tempFiles = [];

  afterEach(() => {
    mod.clearConfigCache();
    for (const p of tempFiles) {
      try {
        fs.rmSync(path.dirname(p), { recursive: true, force: true });
      } catch (_) {}
    }
    tempFiles = [];
  });

  beforeEach(() => {
    mod.clearConfigCache();
  });

  it('registers before_tool_call with priority 85', () => {
    const { api, hooks } = mockPluginApi({
      pluginConfig: { enabled: true },
    });
    mod.register(api);
    const hit = hooks.find((h) => h.event === 'before_tool_call');
    assert.ok(hit, 'before_tool_call registered');
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.equal(hit.opts && hit.opts.priority, 85);
    assert.equal(typeof hit.handler, 'function');
    assert.ok(api.runtime.outboundIdentityGuard);
  });

  it('ignores non-message tools', () => {
    const cfgPath = writeTempConfig(SAMPLE_CFG);
    tempFiles.push(cfgPath);
    const { api, hooks } = mockPluginApi({
      pluginConfig: { enabled: true, configPath: cfgPath, configTtlMs: 0 },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const r = handler(
      { toolName: 'exec', params: { command: 'true' } },
      { agentId: 'rafa_lifecycle', sessionKey: 'agent:rafa_lifecycle:main' },
    );
    assert.equal(r, undefined);
  });

  it('unbound agent message send → block', () => {
    const cfgPath = writeTempConfig(SAMPLE_CFG);
    tempFiles.push(cfgPath);
    const { api, hooks } = mockPluginApi({
      pluginConfig: { enabled: true, configPath: cfgPath, configTtlMs: 0 },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const r = handler(
      {
        toolName: 'message',
        params: { action: 'send', channel: 'mattermost', message: 'x' },
      },
      { sessionKey: 'agent:rafa_lifecycle:cron:abc' },
    );
    assert.ok(r && r.block === true);
    assert.match(String(r.blockReason), /no channel account for agent rafa_lifecycle/);
  });

  it('bound agent omit accountId → params rewrite', () => {
    const cfgPath = writeTempConfig(SAMPLE_CFG);
    tempFiles.push(cfgPath);
    const { api, hooks } = mockPluginApi({
      pluginConfig: { enabled: true, configPath: cfgPath, configTtlMs: 0 },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const r = handler(
      {
        toolName: 'message',
        params: { action: 'send', channel: 'mattermost', message: 'hello' },
      },
      { agentId: 'sonya_support', sessionKey: 'agent:sonya_support:main' },
    );
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    assert.ok(r && r.params, 'params rewrite expected');
    assert.equal(r.params.accountId, 'sonya_support');
    assert.equal(r.params.message, 'hello');
    assert.equal(r.block, undefined);
  });

  it('bad accountId → block', () => {
    const cfgPath = writeTempConfig(SAMPLE_CFG);
    tempFiles.push(cfgPath);
    const { api, hooks } = mockPluginApi({
      pluginConfig: { enabled: true, configPath: cfgPath, configTtlMs: 0 },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const r = handler(
      {
        toolName: 'message',
        params: {
          action: 'send',
          channel: 'mattermost',
          accountId: 'default',
          message: 'nope',
        },
      },
      { agentId: 'sonya_support' },
    );
    assert.ok(r && r.block === true);
    assert.match(String(r.blockReason), /not bound/);
  });

  it('handler exception → fail-closed block', () => {
    const handler = mod.createBeforeToolCallHandler({
      loadGatewayConfig() {
        throw new Error('boom-config');
      },
    });
    mod._setStateForTests({ enabled: true });
    const r = handler(
      { toolName: 'message', params: { action: 'send', message: 'x' } },
      { agentId: 'sonya_support' },
    );
    assert.equal(r.block, true);
    assert.match(String(r.blockReason), /fail-closed/);
  });

  it('disabled plugin is no-op', () => {
    const cfgPath = writeTempConfig(SAMPLE_CFG);
    tempFiles.push(cfgPath);
    const { api, hooks } = mockPluginApi({
      pluginConfig: { enabled: false, configPath: cfgPath },
    });
    mod.register(api);
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const r = handler(
      {
        toolName: 'message',
        params: { action: 'send', message: 'x' },
      },
      { agentId: 'rafa_lifecycle' },
    );
    assert.equal(r, undefined);
  });
});
