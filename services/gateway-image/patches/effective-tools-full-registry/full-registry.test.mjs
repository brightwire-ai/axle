/**
 * Opt-in full plugin registry for tools.effective leases.
 * Run: node --test services/gateway-image/patches/effective-tools-full-registry/full-registry.test.mjs
 *
 * Behavioral cases patch a copy of the real openclaw@2026.10.35 inventory chunk,
 * extract acquireEffectiveToolInventoryRuntimeModelContext into a bounded
 * harness, and run that extracted function. Packs into the worktree .work/
 * tree when OPENCLAW_DIST is unset (avoids a 256Mi /tmp assumption).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const patchPy = path.join(here, 'patch.py');
const MARKER = '/* axle effective-tools-full-registry */';
const FLAG = 'AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY';
const FUNCTION = 'async function acquireEffectiveToolInventoryRuntimeModelContext(params)';
const OPENCLAW_VERSION = '2026.10.35';
const PINNED_INVENTORY_NAME = 'tools-effective-inventory-gaaC-9OM.mjs';
const PINNED_INVENTORY_SHA256 = 'eee0622a6fbe2d2ed301d230f0bc28ea851b42487729817451ff5ddf73f67c0a';
const CUSTOM_GRANTED = 'control_api_request';
const DENIED_PLUGIN = 'denied_plugin_tool';

const LEASE_OLD = `	const lease = await acquireReadOnlyPreparedModelRuntime({
		agentId,
		agentDir,
		config: params.cfg,
		workspaceDir,
		loadRuntimePlugins: true,
		runtimePluginSelections: [{
			provider,
			modelId,
			agentId
		}],
		allowGatewaySubagentBinding: true
	}, { catalogMode: "static" });`;

const repoRoot = path.resolve(here, '../../../../');
const packRoot = path.join(repoRoot, '.work', 'openclaw-pack');

function runPatch(dist, mode = 'apply') {
  return spawnSync('python3', [patchPy, '--dist', dist, '--root', dist, '--mode', mode], {
    encoding: 'utf8',
  });
}

function workTemp(prefix) {
  const base = path.join(repoRoot, '.work', 'effective-tools-full-registry-tests');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, prefix));
}

function distHasUnpatchedInventory(dist) {
  const sources = inventoryChunks(dist);
  return sources.length === 1 && !readFileSync(sources[0], 'utf8').includes(MARKER);
}

function resolvePinnedDist() {
  for (const candidate of [process.env.OPENCLAW_DIST_PRISTINE, process.env.OPENCLAW_DIST]) {
    if (candidate && existsSync(candidate) && distHasUnpatchedInventory(candidate)) {
      return candidate;
    }
  }
  const extracted = path.join(packRoot, 'package', 'dist');
  if (existsSync(extracted) && distHasUnpatchedInventory(extracted)) return extracted;
  mkdirSync(packRoot, { recursive: true });
  const packed = spawnSync('npm', ['pack', `openclaw@${OPENCLAW_VERSION}`], {
    cwd: packRoot,
    encoding: 'utf8',
  });
  assert.equal(packed.status, 0, packed.stderr || packed.stdout);
  const tgz = readdirSync(packRoot).find((n) => n.endsWith('.tgz'));
  assert.ok(tgz, 'npm pack did not produce a tarball');
  const untar = spawnSync('tar', ['xzf', tgz], { cwd: packRoot, encoding: 'utf8' });
  assert.equal(untar.status, 0, untar.stderr || untar.stdout);
  assert.ok(existsSync(extracted), extracted);
  return extracted;
}

function inventoryChunks(dist) {
  return readdirSync(dist)
    .filter((n) => /^tools-effective-inventory-.*\.(mjs|js)$/.test(n))
    .map((n) => path.join(dist, n))
    .filter((p) => readFileSync(p, 'utf8').includes(FUNCTION));
}

function pinnedInventoryPath() {
  const live = resolvePinnedDist();
  const sources = inventoryChunks(live);
  assert.equal(
    sources.length,
    1,
    `expected one defining chunk, got ${sources.map((p) => path.basename(p))}`,
  );
  assert.equal(path.basename(sources[0]), PINNED_INVENTORY_NAME);
  const src = readFileSync(sources[0], 'utf8');
  if (!src.includes(MARKER)) {
    const sha = createHash('sha256').update(src).digest('hex');
    assert.equal(sha, PINNED_INVENTORY_SHA256);
  }
  return sources[0];
}

function stagePinnedCopy(prefix, transform = (s) => s, name = PINNED_INVENTORY_NAME) {
  const dist = workTemp(prefix);
  const dest = path.join(dist, name);
  writeFileSync(dest, transform(readFileSync(pinnedInventoryPath(), 'utf8')));
  return { dist, file: dest };
}

function extractFn(src) {
  const start = src.indexOf(FUNCTION);
  assert.ok(start >= 0, 'function missing');
  let depth = 0;
  const brace = src.indexOf('{', src.indexOf(')', start));
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('unterminated function');
}

async function withFlag(value, fn) {
  const previous = process.env[FLAG];
  try {
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[FLAG];
    else process.env[FLAG] = previous;
  }
}

function harnessSource(patchedFnSource) {
  return `export function createHarness(options = {}) {
	const calls = { leases: [], disposeCount: 0, scopes: 0 };
	const failResolve = options.failResolve === true;
	const missingModel = options.missingModel === true;
	const DYNAMIC_MODEL = {
		id: "grok-4.7",
		provider: "xai",
		api: "openai-responses",
		compat: { toolSchemaProfile: "xai" },
		baseUrl: "https://api.x.ai/v1"
	};
	function normalizeProviderId(id) { return String(id ?? "").trim().toLowerCase(); }
	function resolveSessionAgentId() { return "main"; }
	function resolveAgentDir() { return "/agents/main"; }
	function resolveAgentWorkspaceDir() { return "/workspace/main"; }
	function resolveStaticToolInventoryRuntimeModelContext() { return options.staticContext ?? {}; }
	async function acquireReadOnlyPreparedModelRuntime(input) {
		calls.leases.push(structuredClone(input));
		const providerOnly = Array.isArray(input.runtimePluginSelections) && input.runtimePluginSelections.length > 0;
		const registry = providerOnly
			? ["read", "write", "message"]
			: ["read", "write", "message", "${CUSTOM_GRANTED}", "${DENIED_PLUGIN}"];
		return {
			snapshot: {
				registry,
				createStores() { return { authStorage: {}, modelRegistry: {} }; }
			},
			async [Symbol.asyncDispose]() { calls.disposeCount += 1; }
		};
	}
	async function resolveModelAsync(provider, modelId) {
		if (failResolve) throw new Error("resolveModelAsync failed");
		if (missingModel) return { model: null };
		return { model: { ...DYNAMIC_MODEL, id: modelId, provider } };
	}
	let activeSnapshot = null;
	function withPluginRuntimeGenerationScope(snapshot, fn) {
		calls.scopes += 1;
		const prev = activeSnapshot;
		activeSnapshot = snapshot;
		try { return fn(); } finally { activeSnapshot = prev; }
	}
	async function runInPreparedModelRuntimeLease(_lease, fn) { return fn(); }
	// Boundary stub only: not the real channel/agent policy pipeline.
	const BOUNDARY_DENY = new Set(["${DENIED_PLUGIN}"]);
${patchedFnSource}
	async function projectInventory(params) {
		const acquired = await acquireEffectiveToolInventoryRuntimeModelContext(params);
		try {
			return await acquired.run((ctx) => {
				const registry = activeSnapshot?.registry ?? [];
				return {
					modelApi: ctx.modelApi,
					runtimeModel: ctx.runtimeModel,
					tools: registry.filter((name) => !BOUNDARY_DENY.has(name))
				};
			});
		} finally {
			await acquired[Symbol.asyncDispose]();
		}
	}
	return { calls, projectInventory, acquireEffectiveToolInventoryRuntimeModelContext, DYNAMIC_MODEL };
}
`;
}

async function loadHarness(patchedFnSource, options = {}) {
  const dir = workTemp('harness-');
  const file = path.join(dir, `harness-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(file, harnessSource(patchedFnSource));
  const mod = await import(pathToFileURL(file).href);
  return { dir, ...mod.createHarness(options) };
}

function patchedFnFromPinnedCopy() {
  const { dist, file } = stagePinnedCopy('patched-fn-');
  const applied = runPatch(dist, 'apply');
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  const patchedFn = extractFn(readFileSync(file, 'utf8'));
  assert.match(patchedFn, new RegExp(MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  return { dist, patchedFn };
}

const baseParams = {
  cfg: {},
  agentId: 'main',
  agentDir: '/agents/main',
  workspaceDir: '/workspace/main',
  modelProvider: 'xai',
  modelId: 'grok-4.7',
};

test('pinned openclaw@2026.10.35 chunk: SHA, check/apply, idempotence', () => {
  const srcPath = pinnedInventoryPath();
  const { dist, file } = stagePinnedCopy('pinned-');
  try {
    const pristine = readFileSync(file, 'utf8');
    assert.equal(pristine.includes(FUNCTION), true);
    if (!pristine.includes(MARKER)) {
      assert.equal(pristine.includes(LEASE_OLD), true);
      assert.equal(
        createHash('sha256').update(readFileSync(srcPath)).digest('hex'),
        PINNED_INVENTORY_SHA256,
      );
    }

    const check = runPatch(dist, 'check');
    assert.equal(check.status, 0, check.stderr || check.stdout);
    assert.match(check.stdout, /anchor ok/);
    assert.equal(readFileSync(file, 'utf8'), pristine, 'check does not write');

    const applied = runPatch(dist, 'apply');
    assert.equal(applied.status, 0, applied.stderr || applied.stdout);
    const patched = readFileSync(file, 'utf8');
    assert.equal(patched.includes(MARKER), true);
    assert.equal(patched.includes(LEASE_OLD), false);
    assert.match(patched, /withPluginRuntimeGenerationScope\(lease\.snapshot/);
    assert.match(patched, /resolveModelAsync\(provider, modelId, agentDir/);

    const again = runPatch(dist, 'apply');
    assert.equal(again.status, 0, again.stderr || again.stdout);
    assert.match(again.stdout, /already applied/);
    assert.equal(readFileSync(file, 'utf8'), patched);

    const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test('missing or ambiguous lease anchors fail', () => {
  const missing = stagePinnedCopy('missing-', (s) =>
    s.replace(LEASE_OLD, '\tconst lease = await acquireReadOnlyPreparedModelRuntime({ agentId });'),
  );
  try {
    for (const mode of ['check', 'apply']) {
      const r = runPatch(missing.dist, mode);
      assert.notEqual(r.status, 0, mode);
      assert.match(r.stderr, /anchor not found|anchor not unique|no file matching/);
    }
  } finally {
    rmSync(missing.dist, { recursive: true, force: true });
  }

  const ambiguous = stagePinnedCopy('ambiguous-', (s) => `${s}\n${LEASE_OLD}\n`);
  try {
    for (const mode of ['check', 'apply']) {
      const r = runPatch(ambiguous.dist, mode);
      assert.notEqual(r.status, 0, mode);
      assert.match(r.stderr, /anchor not unique/);
    }
  } finally {
    rmSync(ambiguous.dist, { recursive: true, force: true });
  }
});

test('duplicate defining chunks are both patched', () => {
  const src = readFileSync(pinnedInventoryPath(), 'utf8');
  const dist = workTemp('dupes-');
  try {
    writeFileSync(path.join(dist, 'tools-effective-inventory-aaaa.mjs'), src);
    writeFileSync(path.join(dist, 'tools-effective-inventory-bbbb.mjs'), src);
    const applied = runPatch(dist, 'apply');
    assert.equal(applied.status, 0, applied.stderr || applied.stdout);
    for (const name of [
      'tools-effective-inventory-aaaa.mjs',
      'tools-effective-inventory-bbbb.mjs',
    ]) {
      const out = readFileSync(path.join(dist, name), 'utf8');
      assert.equal(out.includes(MARKER), true, name);
      assert.equal(out.includes(LEASE_OLD), false, name);
    }
    const again = runPatch(dist, 'apply');
    assert.equal(again.status, 0, again.stderr || again.stdout);
    assert.match(again.stdout, /already applied/);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test('extracted patched upstream fn: flag absent/0 keeps selection; flag 1 omits it', async () => {
  const { dist, patchedFn } = patchedFnFromPinnedCopy();
  const dirs = [dist];
  try {
    for (const flag of [undefined, '', '0', 'false']) {
      await withFlag(flag, async () => {
        const h = await loadHarness(patchedFn);
        dirs.push(h.dir);
        const projected = await h.projectInventory(baseParams);
        assert.equal(h.calls.leases.length, 1, `flag=${flag}`);
        assert.deepEqual(h.calls.leases[0].runtimePluginSelections, [
          { provider: 'xai', modelId: 'grok-4.7', agentId: 'main' },
        ]);
        assert.equal(h.calls.leases[0].loadRuntimePlugins, true);
        assert.equal(h.calls.leases[0].agentDir, '/agents/main');
        assert.equal(projected.tools.includes(CUSTOM_GRANTED), false, `flag=${flag}`);
        assert.equal(projected.modelApi, 'openai-responses');
        assert.equal(projected.runtimeModel.compat.toolSchemaProfile, 'xai');
        assert.equal(h.calls.disposeCount, 1);
        assert.equal(h.calls.scopes, 2);
      });
    }

    await withFlag('1', async () => {
      const full = await loadHarness(patchedFn);
      dirs.push(full.dir);
      const projected = await full.projectInventory(baseParams);
      assert.equal(full.calls.leases.length, 1);
      assert.equal(Object.hasOwn(full.calls.leases[0], 'runtimePluginSelections'), false);
      assert.equal(full.calls.leases[0].loadRuntimePlugins, true);
      assert.equal(projected.tools.includes(CUSTOM_GRANTED), true);
      // Boundary stub check only: harness DENY set, not the live policy pipeline.
      assert.equal(projected.tools.includes(DENIED_PLUGIN), false, 'boundary stub deny');
      assert.deepEqual(
        {
          api: projected.modelApi,
          id: projected.runtimeModel.id,
          provider: projected.runtimeModel.provider,
        },
        { api: 'openai-responses', id: 'grok-4.7', provider: 'xai' },
      );
      assert.equal(full.calls.disposeCount, 1);
    });
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('extracted patched upstream fn: disposal on resolve error and missing model', async () => {
  const { dist, patchedFn } = patchedFnFromPinnedCopy();
  const dirs = [dist];
  try {
    await withFlag('1', async () => {
      const failing = await loadHarness(patchedFn, { failResolve: true });
      dirs.push(failing.dir);
      await assert.rejects(
        () => failing.acquireEffectiveToolInventoryRuntimeModelContext(baseParams),
        /resolveModelAsync failed/,
      );
      assert.equal(failing.calls.disposeCount, 1);
      assert.equal(failing.calls.leases.length, 1);
      assert.equal(Object.hasOwn(failing.calls.leases[0], 'runtimePluginSelections'), false);

      const missing = await loadHarness(patchedFn, { missingModel: true });
      dirs.push(missing.dir);
      const acquired = await missing.acquireEffectiveToolInventoryRuntimeModelContext(baseParams);
      const empty = await acquired.run((ctx) => ctx);
      assert.deepEqual(empty, {});
      await acquired[Symbol.asyncDispose]();
      assert.equal(
        missing.calls.disposeCount,
        1,
        'lease disposed when model is missing before transfer',
      );
    });
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});
