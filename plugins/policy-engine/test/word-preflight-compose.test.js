'use strict';
/**
 * Compose policy-engine Word preflight with artifact-outbox through a
 * before_tool_call chain that mirrors OpenClaw 2026.10.35:
 * higher priority first, each handler sees the original event, last params win,
 * and block=true stops the remaining handlers.
 *
 * Run: node --test test/word-preflight-compose.test.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const policyEngine = require(path.join(__dirname, '..', 'dist', 'index.js'));
const toolCap = require(path.join(__dirname, '..', 'dist', 'builtins', 'tool_cap.js'));
const artifactOutbox = require(
  path.join(__dirname, '..', '..', 'artifact-outbox', 'dist', 'index.js'),
);
const { solidPng } = require(path.join(__dirname, '..', '..', 'artifact-outbox', 'dist', 'png.js'));
const store = require(path.join(__dirname, '..', '..', 'artifact-outbox', 'dist', 'store.js'));

const CHANNEL_SESSION = 'agent:main:msteams:channel:19:room@thread.tacv2';
const DIRECT_OID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const DIRECT_SESSION = `agent:main:msteams:direct:${DIRECT_OID}`;
const DEFAULT_NEUTRAL = 'Please continue this request in a private chat with the assistant.';
const CANDIDATE = 'Draft: Halvern Fasteners agreed to a 12.5% discount.';

function enabledPolicy() {
  return {
    enabled: true,
    adminPolicies: [],
    wordRequestPreflight: {
      enabled: true,
      channelAudienceGuard: true,
      requiredSaveFields: ['workReference', 'reviewer'],
    },
  };
}

function collectHooks(plugin, pluginConfig) {
  const hooks = [];
  plugin.register({
    pluginConfig,
    runtime: {},
    registerTool() {},
    on(event, handler, opts) {
      hooks.push({
        event,
        handler,
        priority: opts && typeof opts.priority === 'number' ? opts.priority : 0,
      });
    },
  });
  return hooks.filter((hook) => hook.event === 'before_tool_call');
}

function cloneEvent(event) {
  return structuredClone(event);
}

/**
 * Mirror runBeforeToolCall in openclaw@2026.10.35:
 * isolateEventPerHandler, params = next.params ?? acc?.params, shouldStop on block.
 */
async function runBeforeToolCallChain(hooks, event, context) {
  const ordered = [...hooks].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  let result;
  for (const hook of ordered) {
    const handlerEvent = cloneEvent(event);
    const next = await hook.handler(handlerEvent, context);
    if (next === undefined || next === null) continue;
    if (result?.block === true) break;
    const params = next.params ?? result?.params;
    result = {
      params,
      block: Boolean(result?.block || next.block),
      blockReason: next.blockReason ?? result?.blockReason,
    };
    if (result.block === true) break;
  }
  return result;
}

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-word-compose-'));
  const state = path.join(root, 'state');
  const main = path.join(root, 'workspace');
  fs.mkdirSync(path.join(main, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(state, 'media', 'outbound'), { recursive: true });
  const png = solidPng(64, 64);
  const tile = path.join(main, 'notes', 'tile.png');
  fs.writeFileSync(tile, png);
  return { root, state, main, tile, png };
}

describe('word preflight composes with artifact-outbox hook merge', () => {
  let env;
  let prevState;
  let hooks;

  beforeEach(async () => {
    toolCap.resetAll();
    env = tree();
    prevState = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = env.state;
    const overlay = path.join(env.root, 'agents.local.json5');
    fs.writeFileSync(
      overlay,
      `{ entries: { main: { workspace: ${JSON.stringify(env.main)} } } }\n`,
    );
    artifactOutbox._setOverlayForTests(overlay);
    artifactOutbox._setEnabledForTests(true);
    policyEngine._setStateForTests({ enabled: true, adminPolicies: [] });

    hooks = [
      ...collectHooks(policyEngine, enabledPolicy()),
      ...collectHooks(artifactOutbox, { enabled: true }),
    ];
  });

  afterEach(() => {
    artifactOutbox._setOverlayForTests(null);
    if (prevState === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prevState;
    fs.rmSync(env.root, { recursive: true, force: true });
  });

  it('passing save with preflight keeps the embedded image and drops preflight', async () => {
    const published = await store.publishFile({
      sourcePath: env.tile,
      agentId: 'main',
      workspaceDir: env.main,
      workspaces: { main: env.main },
      stateDir: env.state,
      now: Date.now(),
    });
    const event = {
      toolName: 'office_document_save',
      params: {
        format: 'docx',
        name: 'Memo.docx',
        content: `# Memo\n\n!image ${published.handle}\n`,
        site_id: 'site-1',
        drive_id: 'drive-1',
        preflight: {
          fields: {
            workReference: {
              value: 'WR-0042 secret reference',
              checked: true,
              stale: false,
              contextId: DIRECT_SESSION,
            },
            reviewer: {
              value: 'Rowan Example',
              checked: true,
              stale: false,
              contextId: DIRECT_SESSION,
            },
          },
        },
      },
    };
    const result = await runBeforeToolCallChain(hooks, event, {
      sessionKey: DIRECT_SESSION,
      agentId: 'main',
      workspaceDir: env.main,
    });
    const params = result?.params ?? event.params;
    assert.notEqual(result?.block, true);
    assert.equal(Object.hasOwn(params, 'preflight'), false);
    assert.equal(String(params.content).includes('axle-artifact:'), false);
    assert.match(String(params.content), /!image diagrams\/art-[0-9a-f]{32}\.png/);
    assert.equal(JSON.stringify(params).includes('WR-0042'), false);
  });

  it('unverified channel reply stays blocked even when the message is an artifact handle', async () => {
    const published = await store.publishFile({
      sourcePath: env.tile,
      agentId: 'main',
      workspaceDir: env.main,
      workspaces: { main: env.main },
      stateDir: env.state,
      now: Date.now(),
    });
    const event = {
      toolName: 'message',
      params: {
        action: 'send',
        channel: 'msteams',
        message: published.handle,
        media: published.handle,
      },
    };
    const result = await runBeforeToolCallChain(hooks, event, {
      sessionKey: CHANNEL_SESSION,
      agentId: 'main',
      workspaceDir: env.main,
    });
    assert.ok(result && result.block === true, 'unverified channel reply is blocked');
    const reason = String(result.blockReason || '');
    assert.equal(reason, DEFAULT_NEUTRAL);
    assert.equal(reason.includes(published.handle), false);
    assert.equal(reason.includes(CANDIDATE), false);
    assert.equal(reason.includes('Halvern'), false);
    if (result.params) {
      const serialized = JSON.stringify(result.params);
      assert.equal(serialized.includes(CANDIDATE), false);
      assert.notEqual(result.params.message, published.handle);
    }
  });
});
