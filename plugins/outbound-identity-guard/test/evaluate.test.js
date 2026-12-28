'use strict';
/**
 * Pure evaluateOutboundIdentity unit tests.
 * Run: node --test test/evaluate.test.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');

const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));

/** Brightwire-like multi-account MM config (no secrets). */
function brightwireShape(extra) {
  return {
    agents: {
      list: [
        { id: 'main', default: true, name: 'Carlos — Hub Admin' },
        { id: 'sonya_support', name: 'Sonya — Support' },
        { id: 'rafa_lifecycle', name: 'Rafa — Lifecycle' },
        { id: 'mateo_reliability', name: 'Mateo — Reliability' },
      ],
    },
    bindings: [
      {
        type: 'route',
        agentId: 'sonya_support',
        match: { channel: 'mattermost', accountId: 'sonya_support' },
      },
      {
        type: 'route',
        agentId: 'mateo_reliability',
        match: { channel: 'mattermost', accountId: 'mateo_reliability' },
      },
    ],
    channels: {
      mattermost: {
        enabled: true,
        defaultAccount: 'default',
        accounts: {
          default: { name: 'Carlos — Hub Admin', enabled: true },
          sonya_support: { name: 'Sonya — Support', enabled: true },
          mateo_reliability: { name: 'Mateo — Reliability', enabled: true },
          disabled_bot: { name: 'Disabled', enabled: false },
        },
      },
    },
    ...(extra || {}),
  };
}

describe('evaluateOutboundIdentity', () => {
  it('unbound agent → deny (no fallback to defaultAccount)', () => {
    const cfg = brightwireShape();
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'rafa_lifecycle',
      params: { action: 'send', channel: 'mattermost', message: 'hi' },
    });
    assert.equal(r.action, 'block');
    assert.match(r.reason, /no channel account for agent rafa_lifecycle/);
    assert.match(r.reason, /sessions_send/);
  });

  it('bound agent omitting accountId → rewrite to bound id', () => {
    const cfg = brightwireShape();
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'sonya_support',
      params: { action: 'send', channel: 'mattermost', message: 'hi' },
    });
    assert.equal(r.action, 'rewrite');
    assert.equal(r.params.accountId, 'sonya_support');
    assert.equal(r.params.message, 'hi');
  });

  it('bound agent with correct accountId → allow', () => {
    const cfg = brightwireShape();
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'sonya_support',
      params: {
        action: 'send',
        channel: 'mattermost',
        accountId: 'sonya_support',
        message: 'hi',
      },
    });
    assert.equal(r.action, 'allow');
  });

  it('bound agent with foreign accountId → deny', () => {
    const cfg = brightwireShape();
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'sonya_support',
      params: {
        action: 'send',
        channel: 'mattermost',
        accountId: 'default',
        message: 'hi',
      },
    });
    assert.equal(r.action, 'block');
    assert.match(r.reason, /not bound to agent sonya_support/);
  });

  it('bound agent with missing accountId key → deny', () => {
    const cfg = brightwireShape();
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'sonya_support',
      params: {
        action: 'send',
        channel: 'mattermost',
        accountId: 'does_not_exist',
        message: 'hi',
      },
    });
    assert.equal(r.action, 'block');
  });

  it('bound agent with disabled accountId → deny', () => {
    const cfg = brightwireShape();
    // Give sonya a second binding to disabled_bot for this case
    cfg.bindings.push({
      type: 'route',
      agentId: 'sonya_support',
      match: { channel: 'mattermost', accountId: 'disabled_bot' },
    });
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'sonya_support',
      params: {
        action: 'send',
        channel: 'mattermost',
        accountId: 'disabled_bot',
        message: 'hi',
      },
    });
    assert.equal(r.action, 'block');
    assert.match(r.reason, /disabled/);
  });

  it('read action is not enforced', () => {
    const cfg = brightwireShape();
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'rafa_lifecycle',
      params: { action: 'read', channel: 'mattermost' },
    });
    assert.equal(r.action, 'allow');
  });

  it('non-message channel outside allowlist → allow', () => {
    const cfg = brightwireShape();
    cfg.channels.slack = { accounts: { x: {} } };
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'rafa_lifecycle',
      params: { action: 'send', channel: 'slack', message: 'hi' },
      channelAllowlist: ['mattermost'],
    });
    assert.equal(r.action, 'allow');
  });

  it('account-key convention binds without bindings[] entry', () => {
    const cfg = brightwireShape();
    // miguel has account key but no binding in this fixture
    cfg.channels.mattermost.accounts.miguel_model_ops = {
      name: 'Miguel',
      enabled: true,
    };
    cfg.agents.list.push({ id: 'miguel_model_ops' });
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'miguel_model_ops',
      params: { action: 'send', message: 'hi' },
    });
    assert.equal(r.action, 'rewrite');
    assert.equal(r.params.accountId, 'miguel_model_ops');
  });

  it('unknown agentId → deny', () => {
    const cfg = brightwireShape();
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: undefined,
      params: { action: 'send', message: 'hi' },
    });
    assert.equal(r.action, 'block');
    assert.match(r.reason, /agent unknown/);
  });

  it('poll/react/edit are outbound', () => {
    const cfg = brightwireShape();
    for (const action of ['poll', 'react', 'edit', 'delete', 'pin']) {
      const r = mod.evaluateOutboundIdentity({
        cfg,
        agentId: 'rafa_lifecycle',
        params: { action, channel: 'mattermost' },
      });
      assert.equal(r.action, 'block', action);
    }
  });

  it('default agent claims accounts.default / defaultAccount (not a fallback for others)', () => {
    const cfg = brightwireShape();
    const r = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'main',
      params: { action: 'send', message: 'hi' },
      allowDefaultAgentPassthrough: false,
    });
    assert.equal(r.action, 'rewrite');
    assert.equal(r.params.accountId, 'default');

    // Unbound non-default still blocked (no steal of default)
    const other = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'rafa_lifecycle',
      params: { action: 'send', message: 'hi' },
    });
    assert.equal(other.action, 'block');
  });

  it('allowDefaultAgentPassthrough still helps when channel has no default account entry', () => {
    const cfg = brightwireShape();
    delete cfg.channels.mattermost.accounts.default;
    delete cfg.channels.mattermost.defaultAccount;
    const denied = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'main',
      params: { action: 'send', message: 'hi' },
      allowDefaultAgentPassthrough: false,
    });
    assert.equal(denied.action, 'block');

    const allowed = mod.evaluateOutboundIdentity({
      cfg,
      agentId: 'main',
      params: { action: 'send', message: 'hi' },
      allowDefaultAgentPassthrough: true,
    });
    assert.equal(allowed.action, 'allow');
  });
});

describe('resolve helpers', () => {
  it('parseAgentIdFromSessionKey', () => {
    assert.equal(
      mod.parseAgentIdFromSessionKey('agent:sonya_support:cron:f5b44dec:run:abc'),
      'sonya_support',
    );
    assert.equal(
      mod.parseAgentIdFromSessionKey('agent:mateo_reliability:main'),
      'mateo_reliability',
    );
    assert.equal(mod.parseAgentIdFromSessionKey('sonya_support'), 'sonya_support');
    assert.equal(mod.parseAgentIdFromSessionKey(''), undefined);
  });

  it('resolveAgentId prefers context.agentId', () => {
    assert.equal(
      mod.resolveAgentId({ sessionKey: 'agent:other:main' }, { agentId: 'sonya_support' }),
      'sonya_support',
    );
    assert.equal(
      mod.resolveAgentId({}, { sessionKey: 'agent:rafa_lifecycle:subagent:1' }),
      'rafa_lifecycle',
    );
  });

  it('resolveBoundAccountIds from bindings + account key', () => {
    const cfg = brightwireShape();
    assert.deepEqual(mod.resolveBoundAccountIds(cfg, 'sonya_support', 'mattermost'), [
      'sonya_support',
    ]);
    assert.deepEqual(mod.resolveBoundAccountIds(cfg, 'rafa_lifecycle', 'mattermost'), []);
  });
});
