/**
 * Housekeeping model calls follow the agent's configured fallback chain.
 * Run: node --test services/gateway-image/patches/housekeeping-fallback-coverage/housekeeping-fallback.test.mjs
 *
 * The pinned dist (OPENCLAW_DIST, or a packed openclaw@2026.10.35 tarball when
 * the env is unset) is copied and the enabled patches are applied to the copy.
 * A dist that already carries them is used as it is. The import closure of the
 * fallback runner, the failover classifier, the title generator and the
 * transcript summary is loaded in a child process. Only the provider call
 * (runIsolatedCompletion), the provider plugin registry and the logger are
 * replaced. Third-party packages are stubs.
 *
 * Rows: compaction and plugin completion are baselines (their real call-site
 * options run against the real runner). Titles and transcript summaries are
 * the rows the housekeeping-fallback-coverage patch changes.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CHILD_ENV = 'AXLE_HOUSEKEEPING_FALLBACK_CHILD';
const self = fileURLToPath(import.meta.url);
const here = path.dirname(self);
const patchPy = path.join(here, 'patch.py');
const applySh = path.resolve(here, '..', 'apply.sh');
const PATCH_TAG = 'axle housekeeping-fallback-coverage';
const MARKERS = [
  'label-attempts',
  'label-catch',
  'label-chain',
  'summary-models',
  'summary-unusable',
  'summary-chain',
].map((site) => `/* ${PATCH_TAG}: ${site} */`);
const HELPER = 'axle-housekeeping-fallback.mjs';
const SITES = 'axle-housekeeping-test-sites.json';
const BARE = 'axle-housekeeping-test-bare.json';

// Text that must never reach a log line or a surfaced failure.
const PROMPT_CANARY = 'canary-prompt-7f3a';
const PROVIDER_CANARY = 'canary-provider-body-91c2';
const HOP_LINE =
  /^\[housekeeping\] model_fallback_hop callKind=[a-z-]+ reason=[a-z_]+ from=[\w.:/-]+$/;

const TITLE_CALLS = ['conversation-label:alpha/a-small', 'conversation-label:alpha/a-large'];
const SUMMARY_CALLS = ['transcript-summary:alpha/a-small', 'transcript-summary:alpha/a-large'];

// ---------------------------------------------------------------------------
// Parent: stage the patched dist, slice it, run cases in child processes.
// ---------------------------------------------------------------------------

async function ensureOpenclawDist() {
  if (process.env.OPENCLAW_DIST) return process.env.OPENCLAW_DIST;
  const cached = '/tmp/openclaw-2026.10.35-package/package/dist';
  if (existsSync(cached) && readdirSync(cached).some((n) => /^failover-error-.*\.mjs$/.test(n))) {
    return cached;
  }
  const packDir = '/tmp/openclaw-2026.10.35-package';
  await rm(packDir, { recursive: true, force: true });
  await mkdir(packDir, { recursive: true });
  const packed = spawnSync('npm', ['pack', 'openclaw@2026.10.35'], {
    cwd: packDir,
    encoding: 'utf8',
  });
  assert.equal(packed.status, 0, packed.stderr || packed.stdout);
  const tarball = (await readdir(packDir)).find((name) => name.endsWith('.tgz'));
  assert.ok(tarball, 'openclaw tarball');
  const extracted = spawnSync('tar', ['xzf', tarball], { cwd: packDir, encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr || extracted.stdout);
  assert.equal(
    readdirSync(cached).some((n) => /^failover-error-.*\.mjs$/.test(n)),
    true,
  );
  return cached;
}

function findDistFile(dist, re, mustContain) {
  const hits = readdirSync(dist).filter(
    (name) =>
      re.test(name) &&
      (mustContain === undefined ||
        readFileSync(path.join(dist, name), 'utf8').includes(mustContain)),
  );
  assert.equal(hits.length, 1, `one module matching ${re} (${hits.join(', ')})`);
  return hits[0];
}

function distFiles(dist) {
  return {
    label: findDistFile(
      dist,
      /^conversation-label-generator-.*\.mjs$/,
      'function runLabelAttempts',
    ),
    summary: findDistFile(
      dist,
      /^capture-summary-.*\.mjs$/,
      'function summarizeTranscriptsWithModel',
    ),
    runner: findDistFile(
      dist,
      /^model-fallback-runner-.*\.mjs$/,
      'export { runWithModelFallback };',
    ),
    failover: findDistFile(dist, /^failover-error-.*\.mjs$/, 'function coerceToFailoverError('),
    errorClass: findDistFile(dist, /^error-.*\.mjs$/, 'var FailoverError = class'),
    authority: findDistFile(
      dist,
      /^admitted-run-context-.*\.mjs$/,
      'function createAdmittedRunOperatorAuthority(',
    ),
    compact: findDistFile(
      dist,
      /^compact-.*\.mjs$/,
      'function resolveCompactionFallbacksOverride(',
    ),
    plugins: findDistFile(dist, /^server-plugins-.*\.mjs$/, 'purpose: "plugin-completion"'),
  };
}

function exportAlias(src, name) {
  const match = src.match(new RegExp(`\\b${name} as ([A-Za-z_$][\\w$]*)`));
  assert.ok(match, `export alias for ${name}`);
  return match[1];
}

// The text from the brace at `open` to its matching close brace.
function balanced(src, open) {
  assert.equal(src[open], '{');
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1);
  }
  throw new Error('unbalanced braces');
}

function sliceAfter(src, anchor) {
  const at = src.indexOf(anchor);
  assert.ok(at >= 0, `anchor ${anchor}`);
  assert.equal(src.indexOf(anchor, at + 1), -1, `anchor is unique: ${anchor}`);
  return balanced(src, at + anchor.length - 1);
}

// The real options objects the two baselines hand to runWithModelFallback.
function extractCallSites(dist, files) {
  const compact = readFileSync(path.join(dist, files.compact), 'utf8');
  const plugins = readFileSync(path.join(dist, files.plugins), 'utf8');
  const overrideAt = compact.indexOf('function resolveCompactionFallbacksOverride(params) {');
  assert.ok(overrideAt >= 0, 'resolveCompactionFallbacksOverride');
  const compactionOptions = sliceAfter(compact, 'return (await runWithModelFallback({');
  const pluginOptions = sliceAfter(plugins, 'execution.run(() => runWithModelFallback({');
  // An empty override skips the runner: compaction runs once on the selected model.
  assert.ok(
    compact.includes(
      '(resolveCompactionFallbacksOverride(params) ?? resolveAgentModelFallbackValues(params.config?.agents?.defaults?.model)).length === 0)',
    ),
    'compaction strict gate',
  );
  assert.match(compactionOptions, /classifyResult: \(\{ result, provider, model \}\) =>/);
  assert.match(compactionOptions, /compactEmbeddedAgentSessionDirectOnce\(/);
  assert.match(pluginOptions, /purpose: "plugin-completion"/);
  assert.match(pluginOptions, /explicitOverride \? \{ fallbacksOverride: \[\] \} : \{\}/);
  return {
    compactionOverride: `function resolveCompactionFallbacksOverride(params) ${balanced(
      compact,
      compact.indexOf('{', overrideAt),
    )}`,
    compactionOptions,
    pluginOptions,
  };
}

const RELATIVE_IMPORT = /(?:import|export)\s*(?:[^'";()]*?from\s*)?["'](\.[^"']+)["']/g;
const PACKAGE_IMPORT = /import\s*([^;'"]*?)\s*from\s*["']([^."'/][^"']*)["']/g;
const CUTS = [/^isolated-completion-(?!route)/, /^provider-hook-runtime-/, /^subsystem-/];

// Copy the static import closure of `entries`. A cut module keeps its export
// names and forwards every call to globalThis.__axleHousekeepingStub.
function buildSlice(dist, dest, entries) {
  const seen = new Set();
  const queue = [...entries];
  const bare = {};
  while (queue.length) {
    const rel = queue.pop();
    if (seen.has(rel)) continue;
    const srcPath = path.join(dist, rel);
    if (!existsSync(srcPath)) continue;
    seen.add(rel);
    const src = readFileSync(srcPath, 'utf8');
    const out = path.join(dest, rel);
    mkdirSync(path.dirname(out), { recursive: true });
    if (CUTS.some((cut) => cut.test(rel))) {
      const exported = src.match(/export \{([^}]*)\};?\s*$/);
      assert.ok(exported, `export list of ${rel}`);
      const stubs = exported[1]
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => part.split(/\s+as\s+/))
        .map(
          ([name, alias]) =>
            `export const ${alias ?? name} = (...args) => globalThis.__axleHousekeepingStub(${JSON.stringify(rel)}, ${JSON.stringify(name)}, ...args);`,
        );
      writeFileSync(out, `${stubs.join('\n')}\n`);
      continue;
    }
    writeFileSync(out, src);
    for (const match of src.matchAll(RELATIVE_IMPORT)) {
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), match[1])));
    }
    for (const match of src.matchAll(PACKAGE_IMPORT)) {
      if (match[2].startsWith('node:')) continue;
      bare[match[2]] ??= [];
      const braces = match[1].match(/\{([^}]*)\}/);
      for (const part of braces ? braces[1].split(',') : []) {
        const name = part
          .trim()
          .split(/\s+as\s+/)[0]
          .trim();
        if (name && !bare[match[2]].includes(name)) bare[match[2]].push(name);
      }
    }
  }
  writeFileSync(path.join(dest, BARE), JSON.stringify(bare));
  return seen.size;
}

let work;
let stagedPromise;
function stage() {
  stagedPromise ??= stageOnce();
  return stagedPromise;
}

async function stageOnce() {
  const dist = await ensureOpenclawDist();
  const upstreamFiles = distFiles(dist);
  const upstream = {
    label: readFileSync(path.join(dist, upstreamFiles.label), 'utf8'),
    summary: readFileSync(path.join(dist, upstreamFiles.summary), 'utf8'),
  };
  // A tree that already carries this patch (Cloud Build runs this test on the
  // applied copy) cannot show the unpatched behavior or a missing anchor.
  const pristine = !upstream.label.includes(PATCH_TAG) && !upstream.summary.includes(PATCH_TAG);

  work = mkdtempSync(path.join(tmpdir(), 'housekeeping-fallback-'));
  // A pristine tree is copied and patched the way the image build does. A tree
  // that already carries the enabled patches is read as it is: apply.sh is not
  // re-run, because not every enabled patch tolerates a second apply.
  let applied = dist;
  if (pristine) {
    const root = path.join(work, 'applied');
    applied = path.join(root, 'dist');
    mkdirSync(root);
    cpSync(dist, applied, { recursive: true });
    const run = spawnSync('bash', [applySh], {
      encoding: 'utf8',
      env: { ...process.env, OPENCLAW_DIST: applied, OPENCLAW_ROOT: root },
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /\[patches\] apply housekeeping-fallback-coverage/);
  }

  const files = distFiles(applied);
  const entries = [
    files.runner,
    files.failover,
    files.errorClass,
    files.label,
    files.summary,
    files.authority,
    'summary-model.runtime.js',
    HELPER,
  ];
  const sites = {
    ...extractCallSites(applied, files),
    files,
    coerceAlias: exportAlias(
      readFileSync(path.join(applied, files.failover), 'utf8'),
      'coerceToFailoverError',
    ),
    failoverErrorAlias: exportAlias(
      readFileSync(path.join(applied, files.errorClass), 'utf8'),
      'FailoverError',
    ),
    authorityAlias: exportAlias(
      readFileSync(path.join(applied, files.authority), 'utf8'),
      'createAdmittedRunOperatorAuthority',
    ),
  };
  const slice = path.join(work, 'slice');
  const copied = buildSlice(applied, slice, entries);
  assert.ok(copied > 100, 'runtime closure');
  writeFileSync(path.join(slice, SITES), JSON.stringify(sites));

  let upstreamSlice;
  if (pristine) {
    upstreamSlice = path.join(work, 'upstream-slice');
    cpSync(slice, upstreamSlice, { recursive: true });
    writeFileSync(path.join(upstreamSlice, files.label), upstream.label);
    writeFileSync(path.join(upstreamSlice, files.summary), upstream.summary);
    rmSync(path.join(upstreamSlice, HELPER));
  }
  return { dist, applied, files, slice, upstreamSlice, pristine };
}

after(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

let childSeq = 0;
function runChild(slice, cases, cooldownFile) {
  const home = path.join(work, `child-${++childSeq}`);
  mkdirSync(path.join(home, 'state'), { recursive: true });
  const resultFile = path.join(home, 'result.json');
  const child = spawnSync(process.execPath, [self], {
    encoding: 'utf8',
    env: {
      ...process.env,
      [CHILD_ENV]: JSON.stringify({ slice, cases, cooldownFile, resultFile }),
      HOME: home,
      OPENCLAW_HOME: home,
      OPENCLAW_STATE_DIR: path.join(home, 'state'),
    },
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return JSON.parse(readFileSync(resultFile, 'utf8'));
}

const RATE_LIMITED = { alpha: 'rate_limit' };
const ALL_RATE_LIMITED = { alpha: 'rate_limit', beta: 'rate_limit', gamma: 'rate_limit' };
const ROWS = ['compaction', 'plugin', 'title', 'summary'];

const EMPTY_CASES = [
  {
    id: 'title:regular-empty',
    row: 'title',
    plan: { 'alpha/a-small': 'rate_limit', 'alpha/a-large': 'empty' },
  },
  {
    id: 'title:utility-empty',
    row: 'title',
    plan: { 'alpha/a-small': 'empty', 'alpha/a-large': 'rate_limit' },
  },
];

const LIVE_CASES = [
  ...ROWS.map((row) => ({ id: `${row}:hop`, row, plan: RATE_LIMITED, persistCooldown: true })),
  ...ROWS.map((row) => ({ id: `${row}:exhausted`, row, plan: ALL_RATE_LIMITED })),
  { id: 'title:auto-hop', row: 'title', variant: 'auto', plan: RATE_LIMITED },
  { id: 'title:cooldown-sentence', row: 'title', plan: { alpha: 'cooldown_sentence' } },
  { id: 'summary:cooldown-sentence', row: 'summary', plan: { alpha: 'cooldown_sentence' } },
  { id: 'title:utility-answers', row: 'title', plan: {} },
  { id: 'title:regular-answers', row: 'title', plan: { 'alpha/a-small': 'rate_limit' } },
  { id: 'summary:utility-answers', row: 'summary', plan: {} },
  // The utility and regular model are the same model: one call, then the chain.
  { id: 'title:same-model', row: 'title', variant: 'sameModel', plan: RATE_LIMITED },
  // A model that answers with empty or unusable text did not fail over.
  ...EMPTY_CASES,
  {
    id: 'summary:regular-malformed',
    row: 'summary',
    plan: { 'alpha/a-small': 'rate_limit', 'alpha/a-large': 'malformed' },
  },
  {
    id: 'summary:utility-malformed',
    row: 'summary',
    plan: { 'alpha/a-small': 'malformed', 'alpha/a-large': 'rate_limit' },
  },
  // The operator's model policy does not allow beta: the runner leaves it out.
  { id: 'title:policy', row: 'title', variant: 'policy', plan: RATE_LIMITED },
  { id: 'title:policy-none', row: 'title', variant: 'policyNone', plan: RATE_LIMITED },
  // Explicit override: no hop.
  { id: 'compaction:locked', row: 'compaction', variant: 'locked', plan: RATE_LIMITED },
  {
    id: 'compaction:empty-override',
    row: 'compaction',
    variant: 'emptyOverride',
    plan: RATE_LIMITED,
  },
  { id: 'plugin:explicit', row: 'plugin', variant: 'explicit', plan: RATE_LIMITED },
  { id: 'title:explicit', row: 'title', variant: 'explicit', plan: RATE_LIMITED },
  { id: 'title:utility-only', row: 'title', variant: 'utilityOnly', plan: RATE_LIMITED },
  { id: 'title:agent-strict', row: 'title', cfg: 'agentStrict', plan: RATE_LIMITED },
  { id: 'summary:agent-strict', row: 'summary', cfg: 'agentStrict', plan: RATE_LIMITED },
  // Errors that are the same on every rung, or are not provider errors.
  ...['bad_request', 'context_overflow', 'unclassified'].flatMap((kind) =>
    ROWS.map((row) => ({ id: `${row}:${kind}`, row, plan: { alpha: kind } })),
  ),
  {
    id: 'title:mixed',
    row: 'title',
    plan: { 'alpha/a-small': 'rate_limit', 'alpha/a-large': 'bad_request' },
  },
  { id: 'summary:malformed', row: 'summary', plan: { alpha: 'malformed' } },
  {
    id: 'title:fallback-bad-request',
    row: 'title',
    plan: { alpha: 'rate_limit', beta: 'bad_request' },
  },
];

const RESTART_CASES = ROWS.map((row) => ({ id: `${row}:restart`, row, plan: {} }));
const UPSTREAM_CASES = [
  ...['title', 'summary'].map((row) => ({ id: `${row}:hop`, row, plan: RATE_LIMITED })),
  ...EMPTY_CASES,
];
// Upstream results for a rate-limited model beside one that answers with
// empty text. The patched modules must give the same results.
const EMPTY_ERRORS = {
  'title:regular-empty': 'conversation label generation failed (utility)',
  'title:utility-empty': 'conversation label generation failed (primary fallback)',
};

let livePromise;
function live() {
  livePromise ??= (async () => {
    const staged = await stage();
    const cooldownFile = path.join(work, 'cooldowns.json');
    const records = runChild(staged.slice, LIVE_CASES, cooldownFile);
    return { staged, cooldownFile, records };
  })();
  return livePromise;
}

function assertNoLeak(record) {
  const text = JSON.stringify([record.error, record.warns, record.logs]);
  assert.equal(text.includes(PROMPT_CANARY), false, `${record.id}: prompt text leaked`);
  assert.equal(text.includes(PROVIDER_CANARY), false, `${record.id}: provider text leaked`);
}

function hop(callKind, from, reason = 'rate_limit') {
  return `[housekeeping] model_fallback_hop callKind=${callKind} reason=${reason} from=${from}`;
}

function defineTests() {
  test('upstream titles and summaries stop after the utility and regular model', async (t) => {
    const staged = await stage();
    if (!staged.pristine) {
      t.skip('OPENCLAW_DIST already carries housekeeping-fallback-coverage');
      return;
    }
    const records = runChild(staged.upstreamSlice, UPSTREAM_CASES);
    const title = records['title:hop'];
    assert.deepEqual(title.calls, TITLE_CALLS, 'no configured fallback rung is called');
    assert.equal(title.error, 'conversation label generation failed (utility, primary fallback)');
    const summary = records['summary:hop'];
    assert.deepEqual(summary.calls, SUMMARY_CALLS, 'no configured fallback rung is called');
    assert.equal(summary.value.source, 'heuristic');
    for (const [id, error] of Object.entries(EMPTY_ERRORS)) {
      assert.deepEqual(records[id].calls, TITLE_CALLS, id);
      assert.equal(records[id].error, error, id);
    }
  });

  test('check and apply on the pinned modules, then every marker is idempotent', async () => {
    const staged = await stage();
    const dir = stagePatchInputs(staged);
    const snapshot = () =>
      [staged.files.label, staged.files.summary].map((name) =>
        readFileSync(path.join(dir, name), 'utf8'),
      );
    // A tree that already carries the patch starts at the second apply.
    if (staged.pristine) {
      const before = snapshot();
      const check = runPatch(dir, 'check');
      assert.equal(check.status, 0, check.stderr || check.stdout);
      assert.equal(check.stdout.split('anchor ok:').length - 1, MARKERS.length);
      assert.deepEqual(snapshot(), before, 'check does not write');
      assert.equal(existsSync(path.join(dir, HELPER)), false, 'check does not install');

      const applied = runPatch(dir, 'apply');
      assert.equal(applied.status, 0, applied.stderr || applied.stdout);
      assert.equal(applied.stdout.split('patched:').length - 1, MARKERS.length);
      assert.match(applied.stdout, /installed: axle-housekeeping-fallback\.mjs/);
    }
    const patched = snapshot();
    const joined = patched.join('\n');
    for (const marker of MARKERS) assert.equal(joined.split(marker).length - 1, 1, marker);
    const helper = readFileSync(path.join(dir, HELPER), 'utf8');
    assert.ok(helper.includes(`import("./${staged.files.runner}")`));
    assert.ok(helper.includes(`import("./${staged.files.failover}")`));
    assert.doesNotMatch(helper, /__[A-Z]+__/);

    const again = runPatch(dir, 'apply');
    assert.equal(again.status, 0, again.stderr || again.stdout);
    assert.equal(again.stdout.split('already applied:').length - 1, MARKERS.length);
    assert.deepEqual(snapshot(), patched, 'second apply is a no-op');
    assert.equal(readFileSync(path.join(dir, HELPER), 'utf8'), helper, 'same helper');
    const recheck = runPatch(dir, 'check');
    assert.equal(recheck.status, 0, recheck.stderr || recheck.stdout);
    assert.equal(recheck.stdout.split('already applied:').length - 1, MARKERS.length);

    for (const name of [staged.files.label, staged.files.summary, HELPER]) {
      const syntax = spawnSync(process.execPath, ['--check', path.join(dir, name)], {
        encoding: 'utf8',
      });
      assert.equal(syntax.status, 0, syntax.stderr);
    }
  });

  test('a missing or repeated anchor fails check', async (t) => {
    const staged = await stage();
    if (!staged.pristine) {
      t.skip('OPENCLAW_DIST already carries housekeeping-fallback-coverage');
      return;
    }
    const edits = [
      ['label', '\tconst failures = [];\n', '\tconst failures = new Array();\n'],
      [
        'label',
        '\t\t} catch {\n\t\t\tassertCurrent();\n',
        '\t\t} catch (err) {\n\t\t\tassertCurrent();\n',
      ],
      ['label', '\treturn null;\n}', '\treturn void 0;\n}'],
      ['summary', '}), primary].filter(', '}), primary].filter(Boolean).filter('],
      ['summary', '\t\t\t} catch {}\n', '\t\t\t} catch (err) {}\n'],
    ];
    for (const [key, old, replacement] of edits) {
      const dir = stagePatchInputs(staged);
      const file = path.join(dir, staged.files[key]);
      const src = readFileSync(file, 'utf8');
      assert.equal(src.split(old).length - 1, 1, `edit anchor ${JSON.stringify(old)}`);
      writeFileSync(file, src.replace(old, replacement));
      const check = runPatch(dir, 'check');
      assert.notEqual(check.status, 0, `missing ${key} anchor`);
      assert.match(check.stderr, /anchor not found/);
    }
    const repeats = [
      [
        'label',
        '\t\t\tif (label) return label;\n\t\t} catch {\n\t\t\tassertCurrent();\n\t\t\tfailures.push(attempt.phase);\n',
      ],
      [
        'summary',
        '\t\t\t} catch {}\n\t\t}\n\t};\n\ttry {\n\t\ttimer = setTimeout(() => abort.abort(), timeoutMs);\n',
      ],
    ];
    for (const [key, block] of repeats) {
      const dir = stagePatchInputs(staged);
      const file = path.join(dir, staged.files[key]);
      const src = readFileSync(file, 'utf8');
      assert.equal(src.split(block).length - 1, 1);
      writeFileSync(file, `${src}\n/*\n${block}*/\n`);
      const check = runPatch(dir, 'check');
      assert.notEqual(check.status, 0, `repeated ${key} anchor`);
      assert.match(check.stderr, /anchor not unique \(2x\)/);
    }
    for (const key of ['runner', 'failover']) {
      const dir = stagePatchInputs(staged);
      rmSync(path.join(dir, staged.files[key]));
      const check = runPatch(dir, 'check');
      assert.notEqual(check.status, 0, `missing ${key} module`);
      assert.match(check.stderr, /no file matching/);
    }
  });

  test('primary rate limit: the next configured rung answers', async () => {
    const { records } = await live();
    const compaction = records['compaction:hop'];
    assert.deepEqual(compaction.calls, ['compaction:alpha/a-large', 'compaction:beta/b-large']);
    assert.deepEqual(compaction.value, { ok: true, provider: 'beta', model: 'b-large' });

    const plugin = records['plugin:hop'];
    assert.deepEqual(plugin.calls, [
      'plugin-completion:alpha/a-large',
      'plugin-completion:beta/b-large',
    ]);
    assert.equal(plugin.value.provider, 'beta');

    const title = records['title:hop'];
    assert.deepEqual(title.calls, [...TITLE_CALLS, 'conversation-label:beta/b-large']);
    assert.equal(title.value, 'Title from beta/b-large');
    assert.deepEqual(title.warns, [hop('conversation-label', 'alpha/a-large')]);

    const auto = records['title:auto-hop'];
    assert.deepEqual(auto.calls, [...TITLE_CALLS, 'conversation-label:beta/b-large']);
    assert.equal(auto.value, 'Title from beta/b-large');

    const summary = records['summary:hop'];
    assert.deepEqual(summary.calls, [...SUMMARY_CALLS, 'transcript-summary:beta/b-large']);
    assert.equal(summary.value.source, 'model');
    assert.equal(summary.value.model, 'beta/b-large');
    assert.deepEqual(summary.warns, [hop('transcript-summary', 'alpha/a-large')]);
  });

  test('an unclassified auth-profile cooldown sentence is a rate limit', async () => {
    const { records } = await live();
    const title = records['title:cooldown-sentence'];
    assert.deepEqual(title.calls, [...TITLE_CALLS, 'conversation-label:beta/b-large']);
    assert.equal(title.value, 'Title from beta/b-large');
    assert.deepEqual(title.warns, [hop('conversation-label', 'alpha/a-large')]);
    const summary = records['summary:cooldown-sentence'];
    assert.equal(summary.value.model, 'beta/b-large');
    assert.deepEqual(summary.warns, [hop('transcript-summary', 'alpha/a-large')]);
  });

  test('the utility-then-regular order is kept and a healthy call never hops', async () => {
    const { records } = await live();
    const utility = records['title:utility-answers'];
    assert.deepEqual(utility.calls, ['conversation-label:alpha/a-small']);
    assert.equal(utility.value, 'Title from alpha/a-small');
    assert.deepEqual(utility.warns, []);
    const regular = records['title:regular-answers'];
    assert.deepEqual(regular.calls, TITLE_CALLS);
    assert.equal(regular.value, 'Title from alpha/a-large');
    assert.deepEqual(regular.warns, []);
    const summary = records['summary:utility-answers'];
    assert.deepEqual(summary.calls, ['transcript-summary:alpha/a-small']);
    assert.equal(summary.value.model, 'alpha/a-small');
    assert.deepEqual(summary.warns, []);
  });

  test('a model that answers with empty or unusable text is not called again and starts no chain', async () => {
    const { records } = await live();
    // Utility 429, then the regular model returns empty text without throwing.
    for (const [id, error] of Object.entries(EMPTY_ERRORS)) {
      const title = records[id];
      assert.deepEqual(title.calls, TITLE_CALLS, `${id}: each model once, no configured rung`);
      assert.equal(title.error, error, `${id}: same failure as upstream`);
      assert.equal(title.value, undefined, id);
      assert.deepEqual(title.warns, [], id);
    }
    for (const id of ['summary:regular-malformed', 'summary:utility-malformed']) {
      const summary = records[id];
      assert.deepEqual(summary.calls, SUMMARY_CALLS, id);
      assert.equal(summary.value.source, 'heuristic', id);
      assert.deepEqual(summary.warns, [], id);
    }
  });

  test('utility and regular are the same model: one call, then the configured chain', async () => {
    const { records } = await live();
    const title = records['title:same-model'];
    assert.deepEqual(title.calls, [
      'conversation-label:alpha/a-large',
      'conversation-label:beta/b-large',
    ]);
    assert.equal(title.value, 'Title from beta/b-large');
    assert.deepEqual(title.warns, [hop('conversation-label', 'alpha/a-large')]);
  });

  test('a rung the operator model policy does not allow is left out, the next one answers', async () => {
    const { records } = await live();
    const title = records['title:policy'];
    assert.deepEqual(title.calls, [...TITLE_CALLS, 'conversation-label:gamma/g-large']);
    assert.equal(title.value, 'Title from gamma/g-large');
    assert.deepEqual(title.warns, [hop('conversation-label', 'alpha/a-large')]);
    // No configured rung is allowed: the title fails as it does upstream.
    const none = records['title:policy-none'];
    assert.deepEqual(none.calls, TITLE_CALLS);
    assert.equal(none.error, 'conversation label generation failed (utility, primary fallback)');
    assert.equal(JSON.stringify(none).includes('operator role'), false);
  });

  test('every rung fails: one failure, each rung called once', async () => {
    const { records } = await live();
    const rungs = ['alpha/a-large', 'beta/b-large', 'gamma/g-large'];

    const compaction = records['compaction:exhausted'];
    assert.deepEqual(
      compaction.calls,
      rungs.map((rung) => `compaction:${rung}`),
    );
    assert.match(compaction.error, /^All models failed \(3\)/);

    const plugin = records['plugin:exhausted'];
    assert.deepEqual(
      plugin.calls,
      rungs.map((rung) => `plugin-completion:${rung}`),
    );
    assert.match(plugin.error, /^All models failed \(3\)/);

    const title = records['title:exhausted'];
    assert.deepEqual(title.calls, [
      'conversation-label:alpha/a-small',
      ...rungs.map((rung) => `conversation-label:${rung}`),
    ]);
    assert.equal(
      title.error,
      'conversation label generation failed (utility, primary fallback, configured fallback)',
    );
    assert.deepEqual(title.warns, [
      hop('conversation-label', 'alpha/a-large'),
      hop('conversation-label', 'beta/b-large'),
    ]);

    const summary = records['summary:exhausted'];
    assert.deepEqual(summary.calls, [
      'transcript-summary:alpha/a-small',
      ...rungs.map((rung) => `transcript-summary:${rung}`),
    ]);
    assert.equal(summary.error, undefined, 'the deterministic notes are written instead');
    assert.equal(summary.value.source, 'heuristic');
    assert.deepEqual(summary.warns, [
      hop('transcript-summary', 'alpha/a-large'),
      hop('transcript-summary', 'beta/b-large'),
    ]);
  });

  test('restart: a fresh process with the primary still in cooldown starts on the next rung', async () => {
    const { staged, cooldownFile } = await live();
    const persisted = JSON.parse(readFileSync(cooldownFile, 'utf8'));
    assert.deepEqual(Object.keys(persisted), ['alpha'], 'the first process persisted the cooldown');
    assert.ok(persisted.alpha > Date.now());
    const records = runChild(staged.slice, RESTART_CASES, cooldownFile);

    const compaction = records['compaction:restart'];
    assert.deepEqual(compaction.rejected, ['compaction:alpha/a-large']);
    assert.deepEqual(compaction.calls, ['compaction:beta/b-large']);
    assert.deepEqual(compaction.value, { ok: true, provider: 'beta', model: 'b-large' });

    const plugin = records['plugin:restart'];
    assert.deepEqual(plugin.rejected, ['plugin-completion:alpha/a-large']);
    assert.deepEqual(plugin.calls, ['plugin-completion:beta/b-large']);
    assert.equal(plugin.value.provider, 'beta');

    const title = records['title:restart'];
    assert.deepEqual(title.rejected, TITLE_CALLS);
    assert.deepEqual(title.calls, ['conversation-label:beta/b-large']);
    assert.equal(title.value, 'Title from beta/b-large');
    assert.deepEqual(title.warns, [hop('conversation-label', 'alpha/a-large')]);

    const summary = records['summary:restart'];
    assert.deepEqual(summary.rejected, SUMMARY_CALLS);
    assert.deepEqual(summary.calls, ['transcript-summary:beta/b-large']);
    assert.equal(summary.value.model, 'beta/b-large');
    assert.deepEqual(summary.warns, [hop('transcript-summary', 'alpha/a-large')]);
    for (const record of Object.values(records)) assertNoLeak(record);
  });

  test('explicit model override: no hop', async () => {
    const { records } = await live();
    for (const id of ['compaction:locked', 'compaction:empty-override']) {
      const compaction = records[id];
      assert.deepEqual(compaction.calls, ['compaction:alpha/a-large'], id);
      assert.equal(compaction.value.ok, false, id);
      assert.deepEqual(compaction.warns, [], id);
    }
    const plugin = records['plugin:explicit'];
    assert.deepEqual(plugin.calls, ['plugin-completion:alpha/a-large']);
    assert.ok(plugin.error);

    const explicit = records['title:explicit'];
    assert.deepEqual(explicit.calls, ['conversation-label:alpha/a-large']);
    assert.equal(explicit.error, 'conversation label generation failed (primary fallback)');
    assert.deepEqual(explicit.warns, []);

    const utilityOnly = records['title:utility-only'];
    assert.deepEqual(utilityOnly.calls, ['conversation-label:alpha/a-small']);
    assert.equal(utilityOnly.error, 'conversation label generation failed (utility)');
    assert.deepEqual(utilityOnly.warns, []);

    // An agent whose own model entry lists no fallbacks has no chain to walk.
    const strictTitle = records['title:agent-strict'];
    assert.deepEqual(strictTitle.calls, TITLE_CALLS);
    assert.equal(
      strictTitle.error,
      'conversation label generation failed (utility, primary fallback)',
    );
    assert.deepEqual(strictTitle.warns, []);
    const strictSummary = records['summary:agent-strict'];
    assert.deepEqual(strictSummary.calls, SUMMARY_CALLS);
    assert.equal(strictSummary.value.source, 'heuristic');
    assert.deepEqual(strictSummary.warns, []);
  });

  test('bad request, context overflow and unclassified errors: titles and summaries do not hop', async () => {
    const { records } = await live();
    for (const kind of ['bad_request', 'context_overflow', 'unclassified']) {
      const title = records[`title:${kind}`];
      assert.deepEqual(title.calls, TITLE_CALLS, kind);
      assert.equal(
        title.error,
        'conversation label generation failed (utility, primary fallback)',
        kind,
      );
      assert.deepEqual(title.warns, [], kind);
      const summary = records[`summary:${kind}`];
      assert.deepEqual(summary.calls, SUMMARY_CALLS, kind);
      assert.equal(summary.value.source, 'heuristic', kind);
      assert.deepEqual(summary.warns, [], kind);
    }
    // Both attempts must fail with a failover-classified error.
    const mixed = records['title:mixed'];
    assert.deepEqual(mixed.calls, TITLE_CALLS);
    assert.deepEqual(mixed.warns, []);
    // Output that is not the requested JSON is not a provider failure.
    const malformed = records['summary:malformed'];
    assert.deepEqual(malformed.calls, SUMMARY_CALLS);
    assert.equal(malformed.value.source, 'heuristic');
    assert.deepEqual(malformed.warns, []);
    // A bad request on a fallback rung ends the chain there.
    const stopped = records['title:fallback-bad-request'];
    assert.deepEqual(stopped.calls, [...TITLE_CALLS, 'conversation-label:beta/b-large']);
    assert.equal(
      stopped.error,
      'conversation label generation failed (utility, primary fallback, configured fallback)',
    );
    assert.deepEqual(stopped.warns, [hop('conversation-label', 'alpha/a-large')]);
  });

  test('baselines: the shared runner on bad request, context overflow and unclassified errors', async () => {
    // Upstream behavior on 2026.10.35, recorded so a pin move shows a change.
    // This patch does not alter either baseline.
    const { records } = await live();
    const hopped = (row, purpose, kind) => {
      const record = records[`${row}:${kind}`];
      assert.deepEqual(
        record.calls,
        [`${purpose}:alpha/a-large`, `${purpose}:beta/b-large`],
        `${row} ${kind}`,
      );
    };
    // A plugin completion hops on any thrown error while a rung remains.
    for (const kind of ['bad_request', 'context_overflow', 'unclassified']) {
      hopped('plugin', 'plugin-completion', kind);
    }
    // Compaction hops only on a result the shared classifier recognizes.
    hopped('compaction', 'compaction', 'bad_request');
    hopped('compaction', 'compaction', 'context_overflow');
    const unclassified = records['compaction:unclassified'];
    assert.deepEqual(unclassified.calls, ['compaction:alpha/a-large']);
    assert.equal(unclassified.value.ok, false);
  });

  test('hop logs carry callKind, reason and from only; failures carry no provider or prompt text', async () => {
    const { records } = await live();
    let hops = 0;
    for (const record of Object.values(records)) {
      for (const line of record.warns) {
        if (!line.startsWith('[housekeeping]')) continue;
        assert.match(line, HOP_LINE, record.id);
        hops += 1;
      }
      if (record.row === 'title' || record.row === 'summary') assertNoLeak(record);
    }
    assert.ok(hops >= 8, 'hop lines were observed');
  });
}

function stagePatchInputs(staged) {
  const dir = mkdtempSync(path.join(work, 'patch-'));
  for (const key of ['label', 'summary', 'runner', 'failover']) {
    cpSync(path.join(staged.dist, staged.files[key]), path.join(dir, staged.files[key]));
  }
  if (!staged.pristine) cpSync(path.join(staged.dist, HELPER), path.join(dir, HELPER));
  return dir;
}

function runPatch(dist, mode) {
  return spawnSync('python3', [patchPy, '--dist', dist, '--root', dist, '--mode', mode], {
    encoding: 'utf8',
  });
}

// ---------------------------------------------------------------------------
// Child: load the slice and drive each row with a mocked provider.
// ---------------------------------------------------------------------------

// Third-party packages resolve to generated stubs: a capitalized export is an
// inert proxy, any other export is a function that returns undefined.
const LOADER = [
  "import { builtinModules } from 'node:module';",
  'let bare = {};',
  'export function initialize(data) { bare = data.bare; }',
  'const PRELUDE = [',
  "  'const mk = () => new Proxy(function () {}, {',",
  '  \'  get: (t, k) => k in t ? t[k] : k === "then" ? undefined : k === Symbol.iterator ? function* () {} : typeof k === "symbol" ? undefined : k === "anyOf" ? [] : mk(),\',',
  "  '  apply: () => mk(),',",
  "  '  construct: () => mk(),',",
  "  '});',",
  "].join('\\n');",
  'const SPECIAL = {',
  '  Type: \'export const Type = new Proxy({}, { get: (_t, k) => k === "Object" ? (p) => ({ properties: p ?? {}, anyOf: [] }) : k === "Union" ? (a) => ({ anyOf: a ?? [], properties: {} }) : () => ({ properties: {}, anyOf: [] }) });\',',
  "  Logger: 'export class Logger { constructor() {} getSubLogger() { return this; } }',",
  "  matchesContextOverflowMessage: 'export function matchesContextOverflowMessage() { return false; }',",
  "  inspectTlsCertificateError: 'export function inspectTlsCertificateError() { return null; }',",
  "  isTransientNetworkError: 'export function isTransientNetworkError() { return false; }',",
  "  hasRetryableConnectionErrorCode: 'export function hasRetryableConnectionErrorCode() { return false; }',",
  '  hasNodeErrorCode: \'export function hasNodeErrorCode(err, code) { return Boolean(err) && typeof err === "object" && err.code === code; }\',',
  '  isNodeError: \'export function isNodeError(err) { return err instanceof Error && typeof err.code === "string"; }\',',
  '  isNotFoundPathError: \'export function isNotFoundPathError(err) { return Boolean(err) && typeof err === "object" && (err.code === "ENOENT" || err.code === "ENOTDIR"); }\',',
  '};',
  'export async function resolve(specifier, context, nextResolve) {',
  "  if (specifier.startsWith('axle-stub:')) return { url: specifier, shortCircuit: true };",
  '  if (!/^(\\.|\\/|file:|node:|data:)/.test(specifier) && !builtinModules.includes(specifier)) {',
  "    return { url: 'axle-stub:' + specifier, shortCircuit: true };",
  '  }',
  '  return nextResolve(specifier, context);',
  '}',
  'export async function load(url, context, nextLoad) {',
  "  if (!url.startsWith('axle-stub:')) return nextLoad(url, context);",
  '  const lines = [PRELUDE];',
  "  for (const name of bare[url.slice('axle-stub:'.length)] ?? []) {",
  "    if (name === 'default') continue;",
  '    if (SPECIAL[name]) lines.push(SPECIAL[name]);',
  "    else if (/^[A-Z].*Error$/.test(name)) lines.push('export class ' + name + ' extends Error {}');",
  "    else if (/^[A-Z]/.test(name)) lines.push('export const ' + name + ' = mk();');",
  "    else lines.push('export function ' + name + '() { return undefined; }');",
  '  }',
  "  lines.push('export default mk();');",
  "  return { format: 'module', source: lines.join('\\n'), shortCircuit: true };",
  '}',
].join('\n');

const CONFIGS = {
  default: {
    agents: {
      defaults: {
        model: { primary: 'alpha/a-large', fallbacks: ['beta/b-large', 'gamma/g-large'] },
        utilityModel: 'alpha/a-small',
      },
    },
  },
  agentStrict: {
    agents: {
      defaults: {
        model: { primary: 'alpha/a-large', fallbacks: ['beta/b-large', 'gamma/g-large'] },
        utilityModel: 'alpha/a-small',
      },
      list: [{ id: 'main', default: true, model: { primary: 'alpha/a-large', fallbacks: [] } }],
    },
  },
};

async function childMain(opts) {
  const { slice, cases, cooldownFile, resultFile } = opts;
  const bare = JSON.parse(readFileSync(path.join(slice, BARE), 'utf8'));
  const sites = JSON.parse(readFileSync(path.join(slice, SITES), 'utf8'));
  register(`data:text/javascript,${encodeURIComponent(LOADER)}`, { data: { bare } });

  const current = { calls: [], rejected: [], warns: [], logs: [], plan: {}, persist: false };
  console.warn = (...args) => {
    current.warns.push(args.map(String).join(' '));
  };
  const logger = (subsystem) =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === 'isEnabled') return () => false;
          if (key === 'child') return () => logger(subsystem);
          if (key === 'subsystem') return subsystem;
          return (...args) => {
            current.logs.push(`${String(key)} [${subsystem}] ${args.map(String).join(' ')}`);
          };
        },
      },
    );

  let FailoverError;
  // Cooldowns persisted by an earlier process. A cooldown this process
  // persists is read by the next one.
  const cooldowns =
    cooldownFile && existsSync(cooldownFile) ? JSON.parse(readFileSync(cooldownFile, 'utf8')) : {};
  // The provider. A cooled provider is refused before any request, the way
  // the runtime's auth preparation refuses a cooled profile.
  const provider = async (params) => {
    const ref = `${params.purpose}:${params.provider}/${params.model}`;
    if ((cooldowns[params.provider] ?? 0) > Date.now()) {
      current.rejected.push(ref);
      throw new FailoverError(
        `Auth profile "${params.provider}:default" is temporarily unavailable for ${params.provider}/${params.model}.`,
        { reason: 'rate_limit', status: 429, provider: params.provider, model: params.model },
      );
    }
    current.calls.push(ref);
    const kind =
      current.plan[`${params.provider}/${params.model}`] ?? current.plan[params.provider] ?? 'ok';
    const body = `${PROVIDER_CANARY} request ${String(params.prompt).slice(0, 40)}`;
    if (kind === 'rate_limit') {
      if (current.persist && cooldownFile) {
        writeFileSync(
          cooldownFile,
          JSON.stringify({ ...cooldowns, [params.provider]: Date.now() + 3600_000 }),
        );
      }
      throw Object.assign(new Error(`rate limit exceeded: ${body}`), { status: 429 });
    }
    if (kind === 'cooldown_sentence') {
      throw new Error(
        `Auth profile "${params.provider}:default" is temporarily unavailable for ${params.provider}/${params.model}.`,
      );
    }
    if (kind === 'bad_request') {
      throw Object.assign(new Error(`Bad request: invalid parameter: ${body}`), { status: 400 });
    }
    if (kind === 'context_overflow') {
      throw Object.assign(
        new Error(`prompt is too long: 210000 tokens > 200000 maximum: ${body}`),
        { status: 400 },
      );
    }
    if (kind === 'unclassified') throw new Error(`the widget exploded: ${body}`);
    const text =
      kind === 'empty'
        ? ''
        : kind === 'malformed'
          ? 'Here are the notes you asked for.'
          : params.purpose === 'transcript-summary'
            ? JSON.stringify({
                overview: `Notes from ${params.provider}/${params.model}`,
                decisions: [],
                actionItems: [],
                risks: [],
              })
            : `Title from ${params.provider}/${params.model}`;
    return { text, provider: params.provider, model: params.model };
  };

  globalThis.__axleHousekeepingStub = (file, name, ...args) => {
    if (file.startsWith('subsystem-')) {
      return name === 'createSubsystemLogger' ? logger(args[0]) : undefined;
    }
    if (file.startsWith('isolated-completion-') && name === 'runIsolatedCompletion') {
      return provider(args[0]);
    }
    return undefined;
  };

  const load = (name) => import(pathToFileURL(path.join(slice, name)).href);
  FailoverError = (await load(sites.files.errorClass))[sites.failoverErrorAlias];
  const { runWithModelFallback } = await load(sites.files.runner);
  const coerceToFailoverError = (await load(sites.files.failover))[sites.coerceAlias];
  const createOperatorAuthority = (await load(sites.files.authority))[sites.authorityAlias];
  assert.equal(typeof createOperatorAuthority, 'function');
  const labels = await load(sites.files.label);
  const summaries = await load(sites.files.summary);
  assert.equal(typeof FailoverError, 'function');
  assert.equal(typeof runWithModelFallback, 'function');
  assert.equal(typeof coerceToFailoverError, 'function');

  const evaluate = (source, scope) =>
    new Function(...Object.keys(scope), `return (${source});`)(...Object.values(scope));

  const rows = {
    // The compaction call site's own options, with one compaction attempt
    // replaced by the provider. A thrown provider error becomes the failed
    // result compaction returns.
    compaction: async (cfg, variant) => {
      const params = {
        config: cfg,
        provider: 'alpha',
        model: 'a-large',
        sessionKey: 'agent:main:housekeeping-test',
        ...(variant === 'locked' ? { modelSelectionLocked: true } : {}),
        ...(variant === 'emptyOverride' ? { modelFallbacksOverride: [] } : {}),
      };
      const resolveOverride = evaluate(sites.compactionOverride, {
        resolveRunModelFallbacksOverride: () => undefined,
      });
      const fallbackContext = {
        cfg,
        agentId: 'main',
        provider: 'alpha',
        model: 'a-large',
        requestedRouteResolution: 'resolved',
        fallbacksOverride: resolveOverride(params),
      };
      const once = async (attempt) => {
        try {
          await provider({
            purpose: 'compaction',
            provider: attempt.provider,
            model: attempt.model,
          });
          return { ok: true, compacted: true, provider: attempt.provider, model: attempt.model };
        } catch (err) {
          return {
            ok: false,
            compacted: false,
            reason: err.message,
            failure: { rawError: err.message, status: err.status, code: err.code },
          };
        }
      };
      // The strict gate ahead of the runner (asserted in extractCallSites).
      if (fallbackContext.fallbacksOverride?.length === 0) {
        const result = await once(params);
        return { ok: result.ok, provider: result.provider, model: result.model };
      }
      const options = evaluate(sites.compactionOptions, {
        fallbackContext,
        params,
        fallbackSessionKey: params.sessionKey,
        fallbackAgentId: 'main',
        preparedModelRuntime: {},
        ensureSelectedAgentHarnessPlugin: async () => {},
        coerceToFailoverError,
        resolvedPrimaryCandidate: { provider: 'alpha', model: 'a-large' },
        primaryAuthProviders: new Set(['alpha']),
        resolveAuthProvider: (id) => id,
        compactEmbeddedAgentSessionDirectOnce: once,
      });
      // The auth-profile store is SQLite and is not part of this slice.
      const { result } = await runWithModelFallback({ ...options, skipAuthProfileRuntime: true });
      return { ok: result.ok, provider: result.provider, model: result.model };
    },
    // The plugin completion call site's own options.
    plugin: async (cfg, variant) => {
      const options = evaluate(sites.pluginOptions, {
        cfg,
        agentId: 'main',
        selection: { provider: 'alpha', modelId: 'a-large' },
        execution: {},
        runSignal: new AbortController().signal,
        explicitOverride: variant === 'explicit',
        assertCurrent: () => {},
        assertOperatorModelAllowed: () => {},
        runIsolatedCompletion: provider,
        params: { message: `plugin prompt ${PROMPT_CANARY}`, extraSystemPrompt: '' },
        timeoutMs: 30_000,
      });
      const { result } = await runWithModelFallback(options);
      return { provider: result.provider, model: result.model, text: result.text };
    },
    title: async (cfg, variant) => {
      const base = {
        cfg,
        agentId: 'main',
        userMessage: `How do I rotate the staging certificates? ${PROMPT_CANARY}`,
        prompt: 'Write a short title.',
      };
      if (variant === 'auto') return await labels.t(base);
      if (variant === 'explicit') return await labels.t({ ...base, modelRef: 'alpha/a-large' });
      // A host-issued authority, as the dashboard title caller passes.
      const denied = { policy: ['beta'], policyNone: ['beta', 'gamma'] }[variant];
      const operatorAuthority = denied
        ? createOperatorAuthority({
            assertCurrent: () => {},
            scopes: [],
            modelPolicy: { allows: (ref) => !denied.includes(ref.provider) },
          })
        : undefined;
      return await labels.n({
        ...base,
        ...(operatorAuthority ? { operatorAuthority } : {}),
        utilityModelRef: variant === 'sameModel' ? 'alpha/a-large' : 'alpha/a-small',
        regularModelRef: 'alpha/a-large',
        ...(variant === 'utilityOnly' ? { utilityOnly: true } : {}),
      });
    },
    summary: async (cfg, _variant, id) => {
      const session = {
        sessionId: `session-${id}`,
        startedAt: '2026-01-01T00:00:00.000Z',
        source: { providerId: 'test' },
        metadata: { agentId: 'main' },
      };
      let written;
      await summaries.r({
        cfg,
        config: { maxUtterances: 100 },
        stateDir: process.env.OPENCLAW_STATE_DIR,
        session,
        store: {
          summaryScope: () => session.sessionId,
          readSummarySnapshot: async () => ({
            utterances: [
              {
                text: `We decided to ship on Friday. ${PROMPT_CANARY}`,
                speaker: { label: 'Speaker 1' },
              },
            ],
            inputRevision: 1,
            nextSequence: 2,
            summaryRevision: 0,
          }),
          writeSummary: async (summary) => {
            written = summary;
            return 'summary.md';
          },
        },
      });
      return { source: written.source, model: written.model, overview: written.overview };
    },
  };
  assert.equal(typeof labels.t, 'function');
  assert.equal(typeof labels.n, 'function');
  assert.equal(typeof summaries.r, 'function');

  const records = {};
  for (const testCase of cases) {
    Object.assign(current, {
      calls: [],
      rejected: [],
      warns: [],
      logs: [],
      plan: testCase.plan ?? {},
      persist: testCase.persistCooldown === true,
    });
    const record = { id: testCase.id, row: testCase.row };
    try {
      record.value = await rows[testCase.row](
        CONFIGS[testCase.cfg ?? 'default'],
        testCase.variant,
        testCase.id,
      );
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
      record.errorName = err?.name;
    }
    records[testCase.id] = {
      ...record,
      calls: current.calls,
      rejected: current.rejected,
      warns: current.warns,
      logs: current.logs,
    };
  }
  writeFileSync(resultFile, JSON.stringify(records));
  process.exit(0);
}

if (process.env[CHILD_ENV]) await childMain(JSON.parse(process.env[CHILD_ENV]));
else defineTests();
