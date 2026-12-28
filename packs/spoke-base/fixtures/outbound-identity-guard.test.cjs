// outbound-identity-guard: bindings that reach the gateway through `$include` (every spoke) must resolve.
// Run: node --test spoke-base/fixtures/outbound-identity-guard.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../plugins/outbound-identity-guard/dist/index.js');

// What /axle/base/openclaw.json looks like on a spoke: accounts and bindings only as `$include`.
const RAW_BASE = {
  agents: { $include: '/home/node/.openclaw/overlay/agents.local.json5' },
  bindings: { $include: '/home/node/.openclaw/overlay/bindings.local.json5' },
  channels: {
    $include: '/home/node/.openclaw/overlay/accounts.local.json5',
    mattermost: { enabled: true },
  },
};

// The same config after OpenClaw resolved the includes (runtime.config.current()).
const RESOLVED = {
  agents: { list: [{ id: 'main' }, { id: 'tomas-it' }, { id: 'oauth-pilot' }] },
  bindings: [
    {
      type: 'route',
      agentId: 'oauth-pilot',
      match: { channel: 'mattermost', accountId: 'default', peer: { kind: 'channel', id: 'c1' } },
    },
    { type: 'route', agentId: 'tomas-it', match: { channel: 'mattermost', accountId: 'tomas_it' } },
    { type: 'route', agentId: 'main', match: { channel: 'mattermost', accountId: 'default' } },
  ],
  channels: {
    mattermost: {
      enabled: true,
      accounts: { default: { botToken: 'x' }, tomas_it: { enabled: true, botToken: 'y' } },
    },
  },
};

function send(agentId) {
  return guard.createBeforeToolCallHandler()(
    {
      toolName: 'message',
      params: {
        action: 'send',
        channel: 'mattermost',
        target: 'channel:abc',
        newRoot: true,
        message: 'hi',
      },
    },
    { agentId, sessionKey: `agent:${agentId}:main` },
  );
}

function reset() {
  guard.applyPluginConfig({});
  guard.setRuntimeConfigSource(null);
}

test('raw base file alone: no binding resolves (the 2026-10-07 spoke block)', () => {
  reset();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oig-'));
  const file = path.join(dir, 'openclaw.json');
  fs.writeFileSync(file, JSON.stringify(RAW_BASE));
  guard.applyPluginConfig({ configPath: file });
  const out = send('main');
  assert.ok(out?.block, 'a file without resolved includes blocks');
  assert.match(out.blockReason, /no channel account for agent main/);
});

test('runtime config: main resolves its bound default account', () => {
  reset();
  guard.setRuntimeConfigSource(() => RESOLVED);
  const out = send('main');
  assert.ok(out && !out.block, `main must not be blocked: ${out?.blockReason}`);
  assert.strictEqual(out.params.accountId, 'default');
  assert.strictEqual(out.params.newRoot, true, 'newRoot passes through');
});

test('runtime config: a persona account resolves through its binding', () => {
  reset();
  guard.setRuntimeConfigSource(() => RESOLVED);
  const out = send('tomas-it');
  assert.strictEqual(out.params.accountId, 'tomas_it');
});

test('runtime config: an unbound agent is still blocked', () => {
  reset();
  guard.setRuntimeConfigSource(() => RESOLVED);
  const out = send('nobody');
  assert.ok(out?.block);
});

test('register() wires runtime.config.current()', () => {
  reset();
  guard({ pluginConfig: {}, runtime: { config: { current: () => RESOLVED } }, on() {} });
  assert.strictEqual(send('main').params.accountId, 'default');
});

test('a throwing runtime source falls back to the file', () => {
  reset();
  guard.setRuntimeConfigSource(() => {
    throw new Error('not ready');
  });
  const cfg = guard.loadGatewayConfig(undefined, { force: true });
  assert.strictEqual(typeof cfg, 'object');
});

test('implicit default account (top-level botToken, no accounts.default) resolves for its bound agent', () => {
  reset();
  const cfg = {
    agents: { list: [{ id: 'main' }, { id: 'hector-finance' }] },
    bindings: [
      {
        type: 'route',
        agentId: 'hector-finance',
        match: { channel: 'mattermost', accountId: 'hector_finance' },
      },
      { type: 'route', agentId: 'main', match: { channel: 'mattermost', accountId: 'default' } },
    ],
    channels: {
      mattermost: { enabled: true, botToken: 'x', accounts: { hector_finance: { botToken: 'y' } } },
    },
  };
  guard.setRuntimeConfigSource(() => cfg);
  assert.strictEqual(send('main').params.accountId, 'default');
  assert.strictEqual(send('hector-finance').params.accountId, 'hector_finance');
  cfg.channels.mattermost.enabled = false;
  assert.ok(send('main').block, 'a disabled channel still blocks');
  delete cfg.channels.mattermost.botToken;
  cfg.channels.mattermost.enabled = true;
  assert.ok(send('main').block, 'no top-level token and no accounts.default blocks');
});
