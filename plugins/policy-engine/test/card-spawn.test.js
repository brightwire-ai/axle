'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { decideSubagentSpawn } = require(path.join(__dirname, '..', 'dist', 'card-spawn.js'));
const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));

const ROUTE = /control_api_request POST \/api\/tenants\/<slug>\/runners \{"cardId": "<id>"\}/;
const HUB_ROUTE = /POST \/api\/runners \{"cardId": "<id>"\}/;

describe('card-first sessions_spawn', () => {
  it('refuses an inline task with no card and names both spoke and hub-agent card routes', () => {
    const decision = decideSubagentSpawn('sessions_spawn', { task: 'fix the runbook' });
    assert.equal(decision.allow, false);
    assert.match(decision.reason, /^dispatch requires a card/);
    assert.match(decision.reason, ROUTE);
    assert.match(decision.reason, HUB_ROUTE);
  });

  it('refuses an inline task even when a card is also passed', () => {
    const decision = decideSubagentSpawn('sessions_spawn', {
      task: 'fix the runbook',
      card: 'https://boards.example.test/cards/15',
    });
    assert.equal(decision.allow, false);
    assert.match(decision.reason, /dispatched from its card/);
    assert.match(decision.reason, ROUTE);
    assert.match(decision.reason, HUB_ROUTE);
  });

  it('allows a channel-post spawn with no task brief', () => {
    const decision = decideSubagentSpawn('sessions_spawn', { channelPost: true });
    assert.equal(decision.allow, true);
    assert.equal(decision.kind, 'channel-post');
  });

  it('does not treat other tools as spawns', () => {
    assert.equal(decideSubagentSpawn('sessions_send', { task: 'hello' }).allow, true);
    assert.equal(decideSubagentSpawn('control_api_request', { model_tier: 'max' }).allow, true);
  });

  it('refuses a model tier on spawn or send: neither reads it, the card dispatch does', () => {
    for (const tool of ['sessions_spawn', 'sessions_send']) {
      for (const params of [
        { model_tier: 'max', cardId: '15' },
        { modelTier: 'review', agentId: 'reviewer' },
      ]) {
        const decision = decideSubagentSpawn(tool, params);
        assert.equal(decision.allow, false, `${tool} ${JSON.stringify(params)}`);
        assert.match(decision.reason, new RegExp(`^${tool} does not read a model tier`));
        assert.match(decision.reason, ROUTE);
        assert.match(decision.reason, HUB_ROUTE);
      }
    }
  });

  it('refuses max and its chain as a spawn or send model; other models keep current behavior', () => {
    for (const model of [
      'max',
      'litellm/max',
      'litellm/gpt-6-astra-xhigh',
      'claude-fable-5',
      'litellm/claude-opus-5-max',
    ]) {
      const decision = decideSubagentSpawn('sessions_spawn', { model, channelPost: true });
      assert.equal(decision.allow, false, model);
      assert.match(decision.reason, /^max is opt-in and runs only from a card/);
      assert.match(decision.reason, ROUTE);
      assert.match(decision.reason, HUB_ROUTE);
    }
    assert.equal(
      decideSubagentSpawn('sessions_send', { model: 'litellm/max', message: 'hi' }).allow,
      false,
    );
    assert.equal(
      decideSubagentSpawn('sessions_spawn', { model: 'litellm/default', channelPost: true }).allow,
      true,
    );
    assert.equal(
      decideSubagentSpawn('sessions_spawn', {
        model: 'litellm/claude-opus-5-high',
        channelPost: true,
      }).allow,
      true,
    );
    assert.equal(
      decideSubagentSpawn('sessions_send', { model: 'litellm/leaf', message: 'hi' }).allow,
      true,
    );
  });

  it('blocks the tool call before any other policy, including when the engine is disabled', () => {
    const hooks = [];
    mod.register({
      pluginConfig: { enabled: false, adminPolicies: [] },
      runtime: {},
      registerTool() {},
      on(event, handler, opts) {
        hooks.push({ event, handler, opts });
      },
    });
    const handler = hooks.find((h) => h.event === 'before_tool_call').handler;
    const blocked = handler(
      { toolName: 'sessions_spawn', params: { task: 'fix it' } },
      { sessionId: 's' },
    );
    assert.equal(blocked.block, true);
    assert.match(blocked.blockReason, /^dispatch requires a card/);
    assert.match(blocked.blockReason, HUB_ROUTE);
    const tiered = handler(
      { toolName: 'sessions_spawn', params: { model_tier: 'max', agentId: 'reviewer' } },
      { sessionId: 's' },
    );
    assert.equal(tiered.block, true);
    assert.match(tiered.blockReason, ROUTE);
    assert.match(tiered.blockReason, HUB_ROUTE);
    const channel = handler(
      { toolName: 'sessions_spawn', params: { channelPost: true } },
      { sessionId: 's' },
    );
    assert.equal(channel, undefined);
  });
});
