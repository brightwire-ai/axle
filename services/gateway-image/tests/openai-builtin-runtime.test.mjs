/**
 * ChatGPT-subscription sessions, including preflight compaction, stay on the
 * built-in harness once models.providers.openai.agentRuntime.id is "openclaw".
 *
 * Run:
 *   OPENCLAW_DIST=/path/to/openclaw@2026.9.5/dist \
 *     node --test services/gateway-image/tests/openai-builtin-runtime.test.mjs
 *
 * The dist may be pristine. The test copies it, applies compaction-reliability
 * (#880 and #887) and preflight-compaction-fallback, and checks the pin against
 * that patched runtime. It does not install @openclaw/codex.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const here = path.dirname(new URL(import.meta.url).pathname);
const patches = path.resolve(here, '../patches');
const PROFILE = 'openai:casey@example.com';

function sourceDist() {
  if (process.env.OPENCLAW_DIST) return process.env.OPENCLAW_DIST;
  const cached = '/tmp/openclaw-src/package/dist';
  assert.equal(existsSync(path.join(cached, 'compact-CiEVYdQl.mjs')), true, 'set OPENCLAW_DIST');
  return cached;
}

function ensureRuntimeDeps(packageJsonPath) {
  const root = '/tmp/openclaw-runtime-deps';
  const marker = path.join(root, 'node_modules/@openclaw/fs-safe/package.json');
  if (!existsSync(marker)) {
    mkdirSync(root, { recursive: true });
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'openclaw-runtime-deps',
        private: true,
        dependencies: pkg.dependencies,
      }),
    );
    const run = spawnSync(
      'npm',
      [
        'install',
        '--ignore-scripts',
        '--omit=dev',
        '--no-audit',
        '--no-fund',
        '--legacy-peer-deps',
      ],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
  }
  return path.join(root, 'node_modules');
}

function applyPatch(dist, name) {
  const script = path.join(patches, name, 'patch.py');
  const run = spawnSync(
    'python3',
    [script, '--dist', dist, '--root', path.dirname(dist), '--mode', 'apply'],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(run.status, 0, run.stderr || run.stdout);
}

async function stagePatched(dist) {
  const root = await mkdtemp(path.join(tmpdir(), 'openai-runtime-pin-'));
  const staged = path.join(root, 'dist');
  await cp(dist, staged, { recursive: true });
  const pkg = path.join(path.dirname(dist), 'package.json');
  assert.equal(existsSync(pkg), true, pkg);
  await cp(pkg, path.join(root, 'package.json'));
  symlinkSync(ensureRuntimeDeps(pkg), path.join(root, 'node_modules'));
  applyPatch(staged, 'compaction-reliability');
  applyPatch(staged, 'preflight-compaction-fallback');
  return { root, dist: staged };
}

function load(dist) {
  const file = (name) => import(pathToFileURL(path.join(dist, name)).href);
  return Promise.all([
    file('thinking-runtime-nyXcYFng.mjs'),
    file('compact-CiEVYdQl.mjs'),
    file('runtime-plugin-DUxV74Dd.mjs'),
    file('runtime-plugin-load-plan-l5TlnKRb.mjs'),
    file('openai-routing-CboXLi27.mjs'),
    file('availability-VyQoSBhR.mjs'),
    file('missing-configured-plugin-install.candidates-DklVxCm2.mjs'),
    file('manifest-owner-policy-BKG_j8Vn.mjs'),
    file('config-state-BxYVV2MR.mjs'),
  ]).then(
    ([thinking, compact, plugin, plan, routing, availability, candidates, policy, state]) => ({
      resolveEffectiveAgentRuntime: thinking.o,
      resolveCompactionRuntimeSelection: compact.f,
      ensureSelectedAgentHarnessPlugin: plugin.t,
      requiresAgentHarnessPluginSelection: plan.n,
      modelSelectionShouldEnsureCodexPlugin: routing.o,
      resolveAgentHarnessAvailabilityDecision: availability.t,
      collectConfiguredPluginIds: candidates.o,
      collectBlockedPluginIds: candidates.i,
      collectDownloadableInstallCandidates: candidates.t,
      resolveManifestOwnerBasePolicyBlock: policy.a,
      normalizePluginsConfig: state.l,
    }),
  );
}

function config(pin) {
  return {
    auth: { profiles: { [PROFILE]: { provider: 'openai', mode: 'oauth' } } },
    agents: {
      defaults: {
        model: { primary: 'openai/gpt-5.6-sol' },
        compaction: { model: 'litellm/gemini-2.5-flash' },
      },
    },
    plugins: { allow: ['policy-engine'] },
    models: {
      providers: {
        ...(pin ? { openai: { agentRuntime: { id: 'openclaw' } } } : {}),
        litellm: {
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:4000/v1',
          models: [{ id: 'gemini-2.5-flash' }],
        },
      },
    },
  };
}

function unlockedSession() {
  return { sessionId: 'sess-1', agentHarnessId: 'codex' };
}

function preflightRuntime(api, cfg, entry = unlockedSession()) {
  return api.resolveEffectiveAgentRuntime({
    cfg,
    provider: 'openai',
    modelId: 'gpt-5.6-sol',
    agentId: 'main',
    sessionKey: 'agent:main:mattermost:thread',
    sessionEntry: entry,
  });
}

function select(api, cfg, extra = {}) {
  return api.resolveCompactionRuntimeSelection({
    config: cfg,
    provider: 'openai',
    modelId: 'gpt-5.6-sol',
    authProfileId: PROFILE,
    ...extra,
  });
}

test('patched runtime: preflight of an unlocked openai subscription session uses openclaw', async () => {
  const staged = await stagePatched(sourceDist());
  try {
    const api = await load(staged.dist);
    const pinned = config(true);
    const bare = config(false);
    const pinnedRuntime = preflightRuntime(api, pinned);
    const bareRuntime = preflightRuntime(api, bare);
    assert.equal(pinnedRuntime, 'openclaw');
    assert.equal(bareRuntime, 'codex');

    const pinnedHop = select(api, pinned, {
      boundHarnessRuntime: pinnedRuntime,
      axleCompactionModelPinned: true,
    });
    assert.equal(pinnedHop.provider, 'openai');
    assert.equal(pinnedHop.modelId, 'gpt-5.6-sol');
    assert.equal(pinnedHop.selectedHarnessRuntime, 'openclaw');
    assert.equal(pinnedHop.attemptNativeHarnessCompaction, false);
    assert.equal(
      api.requiresAgentHarnessPluginSelection(
        {
          provider: pinnedHop.provider,
          modelId: pinnedHop.modelId,
          runtime: pinnedHop.selectedHarnessRuntime,
        },
        pinned,
      ),
      false,
    );
    await api.ensureSelectedAgentHarnessPlugin({
      config: pinned,
      provider: pinnedHop.provider,
      modelId: pinnedHop.modelId,
      agentHarnessId: pinnedRuntime,
      pluginRegistry: { agentHarnesses: [], plugins: [] },
    });

    const bareHop = select(api, bare, {
      boundHarnessRuntime: bareRuntime,
      axleCompactionModelPinned: true,
    });
    assert.equal(bareHop.provider, 'openai');
    assert.equal(bareHop.modelId, 'gpt-5.6-sol');
    assert.equal(bareHop.selectedHarnessRuntime, 'codex');
    assert.equal(
      api.requiresAgentHarnessPluginSelection(
        {
          provider: bareHop.provider,
          modelId: bareHop.modelId,
          runtime: bareHop.selectedHarnessRuntime,
        },
        bare,
      ),
      true,
    );
    await assert.rejects(
      () =>
        api.ensureSelectedAgentHarnessPlugin({
          config: bare,
          provider: bareHop.provider,
          modelId: bareHop.modelId,
          agentHarnessId: bareRuntime,
          pluginRegistry: { agentHarnesses: [], plugins: [] },
        }),
      /Agent harness runtime "codex" is unavailable/,
    );

    assert.equal(
      api.modelSelectionShouldEnsureCodexPlugin({ model: 'openai/gpt-5.6-sol', config: pinned }),
      false,
    );
    assert.equal(
      api.modelSelectionShouldEnsureCodexPlugin({ model: 'openai/gpt-5.6-sol', config: bare }),
      true,
    );

    const projected = api.resolveAgentHarnessAvailabilityDecision({
      provider: 'openai',
      modelId: 'gpt-5.6-sol',
      config: pinned,
      mode: 'projection',
    });
    assert.equal(projected.policy.runtime, 'openclaw');
    assert.equal(projected.policy.runtimeSource, 'provider');
    const bareProjection = api.resolveAgentHarnessAvailabilityDecision({
      provider: 'openai',
      modelId: 'gpt-5.6-sol',
      config: bare,
      mode: 'projection',
    });
    assert.equal(bareProjection.policy.runtime, 'codex');
    const bareExecution = api.resolveAgentHarnessAvailabilityDecision({
      provider: 'openai',
      modelId: 'gpt-5.6-sol',
      config: bare,
      mode: 'execution',
    });
    assert.equal(bareExecution.kind, 'implicit-unavailable');
    assert.equal(bareExecution.policy.runtime, 'openclaw');

    const outer = select(api, pinned, { boundHarnessRuntime: pinnedRuntime });
    assert.equal(outer.selectedHarnessRuntime, 'openclaw');
    assert.equal(outer.provider, 'litellm');
    assert.equal(outer.modelId, 'gemini-2.5-flash');

    assert.equal(
      preflightRuntime(api, pinned, {
        sessionId: 'sess-1',
        agentHarnessId: 'codex',
        modelSelectionLocked: true,
      }),
      'codex',
    );

    const memory = readFileSync(path.join(staged.dist, 'agent-runner-memory-BVP228gH.mjs'), 'utf8');
    assert.match(
      memory,
      /entry\.modelSelectionLocked === true \? resolvePersistedSessionRuntimeId\(entry\) : runtimeId/,
    );
    const runtime = readFileSync(
      path.join(staged.dist, 'agent-runner.runtime-DRp6jmuv.mjs'),
      'utf8',
    );
    assert.match(runtime, /provider: turn\.followupRun\.run\.provider/);
    assert.match(runtime, /model: turn\.followupRun\.run\.model/);
    assert.match(runtime, /axleCompactEmbeddedAgentSessionDirect/);
    const compact = readFileSync(path.join(staged.dist, 'compact-CiEVYdQl.mjs'), 'utf8');
    assert.match(compact, /axleCompactionModelPinned: true/);
    assert.match(compact, /\/\* axle preflight-compaction-fallback \*\//);
    for (const name of [
      'compact-CiEVYdQl.mjs',
      'agent-runner-memory-BVP228gH.mjs',
      'agent-runner.runtime-DRp6jmuv.mjs',
      'context-engine-maintenance-BekhJp0a.mjs',
    ]) {
      const check = spawnSync(process.execPath, ['--check', path.join(staged.dist, name)], {
        encoding: 'utf8',
      });
      assert.equal(check.status, 0, check.stderr);
    }

    const deniedPlugins = {
      allow: ['policy-engine', 'openai'],
      deny: ['codex'],
      entries: { 'policy-engine': { enabled: true } },
    };
    const codexNpm = (cfg) => {
      const configured = api.collectConfiguredPluginIds(cfg);
      const blocked = api.collectBlockedPluginIds(cfg);
      return api
        .collectDownloadableInstallCandidates({
          cfg,
          configuredPluginIds: configured,
          configuredChannelIds: new Set(),
          blockedPluginIds: blocked,
          missingPluginIds: new Set(configured),
        })
        .filter((candidate) => candidate.pluginId === 'codex')
        .map((candidate) => candidate.npmSpec);
    };
    const block = (cfg) =>
      api.resolveManifestOwnerBasePolicyBlock({
        plugin: { id: 'codex' },
        normalizedConfig: api.normalizePluginsConfig(cfg.plugins),
      });
    const denied = {
      ...pinned,
      plugins: deniedPlugins,
      agents: {
        defaults: {
          model: { primary: 'openai/gpt-5.6-sol' },
          compaction: { model: 'litellm/gemini-2.5-flash' },
        },
      },
    };
    assert.deepEqual(codexNpm(denied), []);
    assert.equal(block(denied), 'blocked-by-denylist');
    assert.deepEqual(codexNpm({ ...bare, plugins: deniedPlugins }), []);
    assert.equal(block({ ...bare, plugins: deniedPlugins }), 'blocked-by-denylist');
    const enabledEntry = {
      ...pinned,
      plugins: {
        allow: ['policy-engine', 'openai', 'codex'],
        deny: ['codex'],
        entries: { codex: { enabled: true } },
      },
    };
    assert.deepEqual(codexNpm(enabledEntry), []);
    assert.equal(block(enabledEntry), 'blocked-by-denylist');
    const modelRuntime = {
      ...pinned,
      models: {
        providers: {
          ...pinned.models.providers,
          openai: {
            agentRuntime: { id: 'openclaw' },
            models: [{ id: 'gpt-5.6-sol', agentRuntime: { id: 'codex' } }],
          },
        },
      },
      plugins: deniedPlugins,
    };
    assert.deepEqual(codexNpm(modelRuntime), []);
    assert.equal([...api.collectConfiguredPluginIds(bare)].includes('codex'), true);
    assert.deepEqual(codexNpm(bare), ['@openclaw/codex']);
  } finally {
    await rm(staged.root, { recursive: true, force: true });
  }
});
