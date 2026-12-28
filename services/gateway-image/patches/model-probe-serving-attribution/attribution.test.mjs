/**
 * The embedded agent's settle path stamps the serving provider/model onto
 * agentMeta, and the stamp does not disturb the anchors usage-oauth-record
 * applies to the same block later (apply.sh sorts names: m < u).
 *
 * The script-invocation subtests need python3 (the patch script) and skip
 * without it; the always-on subtests extract the patch's own anchors from
 * patch.py, apply them in JS, and cover the same behavior, so the check also
 * passes in environments without python3. Wire this file into ci.yml's
 * gateway-image-patches job and cloudbuild.yaml's check-patches when the
 * patch is enabled (named on the card; both files were outside that card's
 * OWNS).
 * Run: node --test services/gateway-image/patches/model-probe-serving-attribution/attribution.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// Pristine openclaw@2026.10.35 excerpt: the embedded-agent settle path around
// markEmbeddedRunAuthProfileSuccess (anchor quoted verbatim by
// usage-oauth-record/patch.py, machine-checked against the pristine package).
// Two nesting levels before the call site, the depth the anchor quotes.
const EMBEDDED_UPSTREAM = `function markEmbeddedRunAuthProfileSuccess(params) {
	return params;
}
function settleEmbeddedRun(input) {
	try {
		markEmbeddedRunAuthProfileSuccess({
			authProfileStateMode: input.runParams.authProfileStateMode,
			profileId: input.authProfileId,
			profileStore: input.profileFailureStore,
			provider: input.provider,
			modelId: input.modelId,
			agentDir: input.runParams.agentDir,
			runId: input.runParams.runId,
			sessionId: input.runParams.sessionId
		});
	} finally {}
	return input.agentMeta ?? null;
}
export { settleEmbeddedRun, markEmbeddedRunAuthProfileSuccess };
`;

// usage-oauth-record's own anchor on the same block, quoted verbatim from its
// patch.py. It must still match exactly once after this patch applies.
const UOR_OLD_BLOCK =
  '\t\tmarkEmbeddedRunAuthProfileSuccess({\n' +
  '\t\t\tauthProfileStateMode: input.runParams.authProfileStateMode,\n' +
  '\t\t\tprofileId: input.authProfileId,\n' +
  '\t\t\tprofileStore: input.profileFailureStore,\n' +
  '\t\t\tprovider: input.provider,\n' +
  '\t\t\tmodelId: input.modelId,\n' +
  '\t\t\tagentDir: input.runParams.agentDir,\n' +
  '\t\t\trunId: input.runParams.runId,\n' +
  '\t\t\tsessionId: input.runParams.sessionId\n' +
  '\t\t});\n';

const MARKER = '/* axle model-probe-serving-attribution */';
const HAS_PYTHON3 = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
const APPLY_NOTE =
  'python3 unavailable in this environment: the script-invocation subtests need it (see the README Verify section)';

function runPatch(dist, mode) {
  const script = path.resolve(import.meta.dirname, 'patch.py');
  return spawnSync('python3', [script, '--dist', dist, '--root', dist, '--mode', mode], {
    encoding: 'utf8',
  });
}

async function writeDist() {
  const dist = await mkdtemp(path.join(tmpdir(), 'serving-attribution-'));
  await writeFile(path.join(dist, 'embedded-agent-fixture.mjs'), EMBEDDED_UPSTREAM);
  return dist;
}

test('upstream settle path returns agentMeta without any serving attribution', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'serving-attribution-before-'));
  try {
    const file = path.join(dir, 'embedded-agent-fixture.mjs');
    await writeFile(file, EMBEDDED_UPSTREAM);
    const { settleEmbeddedRun } = await import(pathToFileURL(file).href);
    const agentMeta = { usage: { input: 10, output: 5 } };
    const settled = settleEmbeddedRun({
      runParams: {
        authProfileStateMode: 'read-write',
        agentDir: '/a',
        runId: 'r1',
        sessionId: 's1',
      },
      authProfileId: 'openai:casey@example.com',
      profileFailureStore: {},
      provider: 'openai',
      modelId: 'gpt-5.6-sol',
      agentMeta,
    });
    assert.deepEqual(settled, agentMeta);
    assert.equal(Object.hasOwn(settled, 'axleServed'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function pyLiterals(region) {
  return [...region.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
    .map((m) =>
      m[1].replace(/\\t/g, '\t').replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
    )
    .join('');
}

// The patch's OLD/NEW anchors, extracted from patch.py itself so the test and
// the script cannot drift apart.
async function patchAnchors() {
  const patchPy = await readFile(path.resolve(import.meta.dirname, 'patch.py'), 'utf8');
  const oldM = patchPy.match(/OLD_SUCCESS_HOOK = \(\n((?:\s*"(?:[^"\\]|\\.)*"\n)+)\)/);
  const newM = patchPy.match(
    /NEW_SUCCESS_HOOK = \(\n((?:\s*"(?:[^"\\]|\\.)*"\n)+)\) \+ OLD_SUCCESS_HOOK/,
  );
  assert.ok(oldM, 'OLD_SUCCESS_HOOK literals not found in patch.py');
  assert.ok(
    newM,
    'NEW_SUCCESS_HOOK literals not found in patch.py (the block must be re-emitted by reference)',
  );
  // NEW_SUCCESS_HOOK = <stamp literals> + OLD_SUCCESS_HOOK, per the source.
  return { OLD: pyLiterals(oldM[1]), NEW: pyLiterals(newM[1]) + pyLiterals(oldM[1]) };
}

test('patch.py anchors on the exact usage-oauth-record block and re-emits it unchanged', async () => {
  const { OLD, NEW } = await patchAnchors();
  assert.equal(
    OLD,
    UOR_OLD_BLOCK,
    "the OLD anchor must be usage-oauth-record's block byte-for-byte",
  );
  assert.equal(NEW.endsWith(OLD), true, 'NEW_SUCCESS_HOOK must append the OLD block verbatim');
  assert.equal(NEW.includes(MARKER), true);
});

test('the stamped settle path names the model that served (simulated apply, no python3 needed)', async () => {
  const { OLD, NEW } = await patchAnchors();
  // _lib.replace_once semantics: the anchor must occur exactly once upstream.
  assert.equal(
    EMBEDDED_UPSTREAM.split(OLD).length - 1,
    1,
    'anchor occurs once in the upstream fixture',
  );
  const patched = EMBEDDED_UPSTREAM.replace(OLD, NEW);
  const dir = await mkdtemp(path.join(tmpdir(), 'serving-attribution-js-'));
  try {
    const file = path.join(dir, 'embedded-agent-fixture.mjs');
    await writeFile(file, patched);
    const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
    assert.match(patched, /axle model-probe-serving-attribution/);

    const { settleEmbeddedRun } = await import(pathToFileURL(file).href);
    const served = { usage: { input: 10, output: 5 } };
    settleEmbeddedRun({
      runParams: {
        authProfileStateMode: 'read-write',
        agentDir: '/a',
        runId: 'r1',
        sessionId: 's1',
      },
      authProfileId: 'openai:casey@example.com',
      profileFailureStore: {},
      provider: 'openai',
      modelId: 'gpt-5.6-sol',
      agentMeta: served,
    });
    assert.deepEqual(served.axleServed, { provider: 'openai', model: 'gpt-5.6-sol' });

    // The fallback that actually served is the one stamped (the probe's
    // served-on-fallback case): the settle path runs for the settled attempt.
    const onFallback = {};
    settleEmbeddedRun({
      runParams: {
        authProfileStateMode: 'read-write',
        agentDir: '/a',
        runId: 'r1',
        sessionId: 's1',
      },
      authProfileId: 'litellm:tenant',
      profileFailureStore: {},
      provider: 'litellm',
      modelId: 'default',
      agentMeta: onFallback,
    });
    assert.deepEqual(onFallback.axleServed, { provider: 'litellm', model: 'default' });

    // No agentMeta on the input: the guard keeps the settle path unchanged.
    assert.doesNotThrow(() => settleEmbeddedRun({ runParams: {}, profileFailureStore: {} }));

    // usage-oauth-record (applied after this patch, m < u) still finds its
    // anchor exactly once, and the stamp sits before the call, not inside it.
    assert.equal(patched.split(UOR_OLD_BLOCK).length - 1, 1, 'usage-oauth-record anchor count');
    assert.equal(patched.indexOf('axleServed') < patched.indexOf(UOR_OLD_BLOCK), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('patched settle path stamps the serving provider and model on agentMeta', {
  skip: !HAS_PYTHON3 && APPLY_NOTE,
}, async () => {
  const dist = await writeDist();
  try {
    const applied = runPatch(dist, 'apply');
    assert.equal(applied.status, 0, applied.stderr || applied.stdout);
    const patched = await readFile(path.join(dist, 'embedded-agent-fixture.mjs'), 'utf8');
    assert.match(patched, /axle model-probe-serving-attribution/);

    const { settleEmbeddedRun } = await import(
      pathToFileURL(path.join(dist, 'embedded-agent-fixture.mjs')).href
    );
    const served = { usage: { input: 10, output: 5 } };
    settleEmbeddedRun({
      runParams: {
        authProfileStateMode: 'read-write',
        agentDir: '/a',
        runId: 'r1',
        sessionId: 's1',
      },
      authProfileId: 'openai:casey@example.com',
      profileFailureStore: {},
      provider: 'openai',
      modelId: 'gpt-5.6-sol',
      agentMeta: served,
    });
    assert.deepEqual(served.axleServed, { provider: 'openai', model: 'gpt-5.6-sol' });

    // The fallback that actually served is the one stamped (the probe's
    // served-on-fallback case): the settle path runs for the settled attempt.
    const onFallback = {};
    settleEmbeddedRun({
      runParams: {
        authProfileStateMode: 'read-write',
        agentDir: '/a',
        runId: 'r1',
        sessionId: 's1',
      },
      authProfileId: 'litellm:tenant',
      profileFailureStore: {},
      provider: 'litellm',
      modelId: 'default',
      agentMeta: onFallback,
    });
    assert.deepEqual(onFallback.axleServed, { provider: 'litellm', model: 'default' });

    // No agentMeta on the input: the guard keeps the settle path unchanged.
    assert.doesNotThrow(() => settleEmbeddedRun({ runParams: {}, profileFailureStore: {} }));
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('usage-oauth-record anchors on the same block still match after this patch (apply order m < u)', {
  skip: !HAS_PYTHON3 && APPLY_NOTE,
}, async () => {
  const dist = await writeDist();
  try {
    const applied = runPatch(dist, 'apply');
    assert.equal(applied.status, 0, applied.stderr || applied.stdout);
    const patched = await readFile(path.join(dist, 'embedded-agent-fixture.mjs'), 'utf8');
    assert.equal(patched.includes('function markEmbeddedRunAuthProfileSuccess'), true);
    assert.equal(patched.split(UOR_OLD_BLOCK).length - 1, 1, 'usage-oauth-record anchor count');
    // The stamp lands before the success bookkeeping, not inside its call.
    const stampAt = patched.indexOf('axleServed');
    const blockAt = patched.indexOf(UOR_OLD_BLOCK);
    assert.equal(stampAt > -1 && stampAt < blockAt, true);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('check mode verifies the anchor and fails when it is missing', {
  skip: !HAS_PYTHON3 && APPLY_NOTE,
}, async () => {
  const dist = await writeDist();
  try {
    const checked = runPatch(dist, 'check');
    assert.equal(checked.status, 0, checked.stderr || checked.stdout);
    assert.match(checked.stdout, /anchor ok/);

    const broken = await mkdtemp(path.join(tmpdir(), 'serving-attribution-broken-'));
    try {
      await writeFile(path.join(broken, 'embedded-agent-fixture.mjs'), 'export {};\n');
      const failed = runPatch(broken, 'check');
      assert.notEqual(failed.status, 0, 'a missing anchor must fail the build');
    } finally {
      await rm(broken, { recursive: true, force: true });
    }
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('the marker is the smoke grep target in build.yaml', async () => {
  const build = await readFile(path.resolve(import.meta.dirname, '../../build.yaml'), 'utf8');
  assert.match(
    build,
    /grep -F 'axle model-probe-serving-attribution' \/opt\/openclaw\/lib\/node_modules\/openclaw\/dist\/embedded-agent-\*\.mjs/,
  );
});
