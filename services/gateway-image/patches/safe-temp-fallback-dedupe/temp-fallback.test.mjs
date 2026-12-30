// Run standalone (no network, no OpenClaw tarball required):
//   node --test services/gateway-image/patches/safe-temp-fallback-dedupe/temp-fallback.test.mjs
// Run against an extracted OpenClaw dist (patches a temp copy and runs live checks):
//   OPENCLAW_DIST=<openclaw/dist> node --test services/gateway-image/patches/safe-temp-fallback-dedupe/temp-fallback.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const patchPy = path.join(here, 'patch.py');
const dist = process.env.OPENCLAW_DIST;
const MARKER = '/* axle safe-temp-fallback-dedupe */';
const WARNED_KEY = Symbol.for('axle.openclaw.safeTempFallbackWarned');

const UPSTREAM_FN = `function resolvePreferredOpenClawTmpDir(options = {}) {
\tconst resolveRoot = loadResolveSecureTempRoot();
\tconst rootOptions = {
\t\t...options,
\t\tpreferredDir: options.preferredDir ?? "/tmp/openclaw",
\t\tfallbackPrefix: "openclaw",
\t\twarningPrefix: "[openclaw]",
\t\tunsafeFallbackLabel: "OpenClaw temp dir",
\t\tskipPreferredOnWindows: true
\t};
\tconst root = resolveRoot(rootOptions);
\tif (options.purpose === "coordination") return root;
\tlet rejected;
\ttry {
\t\tassertSafeTempAncestors(root, options);
\t\treturn root;
\t} catch (error) {
\t\trejected = error;
\t}
\tconst stateDir = options.stateDir ?? resolveStateDir();
\ttry {
\t\tconst fallbackRoot = resolveRoot({
\t\t\t...rootOptions,
\t\t\tpreferredDir: void 0,
\t\t\ttmpdir: () => path.join(stateDir, "tmp")
\t\t});
\t\tassertSafeTempAncestors(fallbackRoot, options);
\t\t(options.warn ?? console.warn)(\`[openclaw] \${String(rejected)} Using private state temp dir: \${fallbackRoot}\`);
\t\treturn fallbackRoot;
\t} catch (error) {
\t\tthrow new Error(\`No safe OpenClaw temp root is available. Default root: \${String(rejected)} State fallback \${JSON.stringify(stateDir)}: \${String(error)}\`, { cause: error });
\t}
}`;

function resetWarnedState() {
  delete globalThis[WARNED_KEY];
}

function withEnvTmpDir(value, fn) {
  const had = Object.hasOwn(process.env, 'TMPDIR');
  const prev = process.env.TMPDIR;
  if (value === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = value;
  }
  try {
    return fn();
  } finally {
    if (had) {
      process.env.TMPDIR = prev;
    } else {
      delete process.env.TMPDIR;
    }
  }
}

function createFixtureModuleSource(defaultPreferredDir) {
  return `import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function resolveStateDir() {
\treturn process.env.OPENCLAW_STATE_DIR;
}

function loadResolveSecureTempRoot() {
\treturn (opts) => {
\t\tconst uid = process.getuid ? process.getuid() : 0;
\t\tconst candidate = opts.preferredDir ?? path.join(opts.tmpdir ? opts.tmpdir() : os.tmpdir(), \`\${opts.fallbackPrefix ?? "openclaw"}-\${uid}\`);
\t\tlet st;
\t\ttry {
\t\t\tst = fs.lstatSync(candidate);
\t\t} catch (err) {
\t\t\tif (err && err.code === "ENOENT") {
\t\t\t\tfs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
\t\t\t\tfs.chmodSync(candidate, 0o700);
\t\t\t\tst = fs.lstatSync(candidate);
\t\t\t} else {
\t\t\t\tthrow err;
\t\t\t}
\t\t}
\t\tif (!st.isDirectory() || st.isSymbolicLink()) {
\t\t\tthrow new Error(\`Unsafe temp dir: \${candidate} is not a real directory\`);
\t\t}
\t\tif ((st.mode & 0o022) !== 0) {
\t\t\tthrow new Error(\`Unsafe temp dir: \${candidate} is group/world writable\`);
\t\t}
\t\treturn candidate;
\t};
}

function assertSafeTempAncestors(root, options) {
\tconst platform = options.platform ?? process.platform;
\tif (platform === "win32" || platform === "android") return;
\tconst lstat = options.lstatSync ?? fs.lstatSync;
\tconst canonicalRoot = options.lstatSync && options.lstatSync !== fs.lstatSync ? path.resolve(root) : fs.realpathSync.native(root);
\tfor (let directory = path.dirname(canonicalRoot);; directory = path.dirname(directory)) {
\t\tconst stat = lstat(directory);
\t\tif (stat.mode !== void 0 && (stat.mode & 18) !== 0 && (stat.mode & 512) === 0) {
\t\t\tconst quoted = \`'\${directory.replaceAll("'", "'\\\\''")}'\`;
\t\t\tthrow new Error(\`Temp workspace ancestor \${JSON.stringify(directory)} is group/world writable without sticky protection; have its owner run chmod +t \${quoted} for a shared temp directory or chmod go-w \${quoted} for a private ancestor.\`);
\t\t}
\t\tif (path.dirname(directory) === directory) return;
\t}
}

${UPSTREAM_FN}

export { resolvePreferredOpenClawTmpDir };
export const fixtureDefaultPreferred = ${JSON.stringify(defaultPreferredDir)};
`;
}

function createTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-temp-fallback-'));
  const unsafeMount = path.join(root, 'unsafe-tmp');
  const preferredDir = path.join(unsafeMount, 'openclaw');
  const stateDir = path.join(root, 'state-runtime');
  const stateTmp = path.join(stateDir, 'tmp');

  fs.mkdirSync(unsafeMount, { recursive: true });
  fs.chmodSync(unsafeMount, 0o770); // group-writable, non-sticky
  fs.mkdirSync(stateDir, { recursive: true });
  fs.chmodSync(stateDir, 0o750);
  fs.mkdirSync(stateTmp, { recursive: true });
  fs.chmodSync(stateTmp, 0o700);

  return { root, unsafeMount, preferredDir, stateDir, stateTmp };
}

function createFixtureDist(baseDir) {
  const fixtureDist = path.join(baseDir, 'dist');
  const primary = path.join(fixtureDist, 'tmp-openclaw-dir-test.mjs');
  const secondary = path.join(fixtureDist, 'infra', 'sqlite-readonly-subsystem-test.mjs');
  fs.mkdirSync(path.dirname(secondary), { recursive: true });
  const src = createFixtureModuleSource('');
  fs.writeFileSync(primary, src);
  fs.writeFileSync(secondary, src);
  return { fixtureDist, primary, secondary };
}

function runPatch(distDir, mode) {
  return spawnSync('python3', [patchPy, '--dist', distDir, '--mode', mode], { encoding: 'utf8' });
}

function listFilesWithFn(distDir) {
  const hits = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (/\.(mjs|js|cjs)$/.test(ent.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('function resolvePreferredOpenClawTmpDir(options = {})')) {
          hits.push(full);
        }
      }
    }
  };
  walk(distDir);
  return hits.sort();
}

function resolveExportedAlias(source, localName) {
  const exportBlocks = source.matchAll(/export\s*\{([^}]+)\}/g);
  for (const [, body] of exportBlocks) {
    for (const part of body.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const aliasMatch = trimmed.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (aliasMatch) {
        if (aliasMatch[1] === localName) return aliasMatch[2];
        continue;
      }
      if (trimmed === localName) return localName;
    }
  }
  return null;
}

test('resolveExportedAlias locates aliased and unaliased exports', () => {
  assert.equal(
    resolveExportedAlias(
      'export { foo as a, resolvePreferredOpenClawTmpDir as n, bar as b };',
      'resolvePreferredOpenClawTmpDir',
    ),
    'n',
  );
  assert.equal(
    resolveExportedAlias(
      'export { resolvePreferredOpenClawTmpDir as renamedFn };',
      'resolvePreferredOpenClawTmpDir',
    ),
    'renamedFn',
  );
  assert.equal(
    resolveExportedAlias(
      'export { resolvePreferredOpenClawTmpDir };',
      'resolvePreferredOpenClawTmpDir',
    ),
    'resolvePreferredOpenClawTmpDir',
  );
  assert.equal(
    resolveExportedAlias(
      'export { otherResolvePreferredOpenClawTmpDir as x };',
      'resolvePreferredOpenClawTmpDir',
    ),
    null,
  );
});

test('unpatched fixture reproduces repeated fallback warnings on group-writable non-sticky mount', async () => {
  const dirs = createTempDirs();
  try {
    const { primary } = createFixtureDist(dirs.root);
    const mod = await import(`${pathToFileURL(primary).href}?v=unpatched`);
    const warnings = [];
    const uid = process.getuid ? process.getuid() : 0;
    const expected = path.join(dirs.stateTmp, `openclaw-${uid}`);
    for (let i = 0; i < 200; i += 1) {
      const got = mod.resolvePreferredOpenClawTmpDir({
        preferredDir: dirs.preferredDir,
        stateDir: dirs.stateDir,
        warn: (msg) => warnings.push(msg),
      });
      assert.equal(got, expected);
    }
    assert.equal(warnings.length, 200);
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('patch.py check, apply, idempotence, node --check, and missing-anchor failure', () => {
  const dirs = createTempDirs();
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-temp-fallback-broken-'));
  try {
    const { fixtureDist, primary, secondary } = createFixtureDist(dirs.root);

    const checked = runPatch(fixtureDist, 'check');
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(fs.readFileSync(primary, 'utf8').includes(MARKER), false);

    const applied = runPatch(fixtureDist, 'apply');
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(fs.readFileSync(primary, 'utf8').includes(MARKER), true);
    assert.equal(fs.readFileSync(secondary, 'utf8').includes(MARKER), true);

    const reapplied = runPatch(fixtureDist, 'apply');
    assert.equal(reapplied.status, 0, reapplied.stderr);
    assert.match(reapplied.stdout, /already applied/);

    for (const file of [primary, secondary]) {
      const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(syntax.status, 0, `${file}: ${syntax.stderr}`);
    }

    // Missing anchor must fail non-zero.
    fs.writeFileSync(
      path.join(brokenDir, 'tmp-openclaw-dir-broken.mjs'),
      'function resolvePreferredOpenClawTmpDir(options = {}) { return "/tmp/openclaw"; }\n',
    );
    const broken = runPatch(brokenDir, 'check');
    assert.notEqual(broken.status, 0, 'missing anchor must fail non-zero');
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
    fs.rmSync(brokenDir, { recursive: true, force: true });
  }
});

test('patched fixture emits bounded notification (1 warning) across multiple chunks', async () => {
  resetWarnedState();
  const dirs = createTempDirs();
  try {
    const { fixtureDist, primary, secondary } = createFixtureDist(dirs.root);
    const applied = runPatch(fixtureDist, 'apply');
    assert.equal(applied.status, 0, applied.stderr);

    const modA = await import(`${pathToFileURL(primary).href}?v=dedupeA`);
    const modB = await import(`${pathToFileURL(secondary).href}?v=dedupeB`);
    const warnings = [];
    const uid = process.getuid ? process.getuid() : 0;
    const expected = path.join(dirs.stateTmp, `openclaw-${uid}`);

    for (let i = 0; i < 100; i += 1) {
      assert.equal(
        modA.resolvePreferredOpenClawTmpDir({
          preferredDir: dirs.preferredDir,
          stateDir: dirs.stateDir,
          warn: (msg) => warnings.push(msg),
        }),
        expected,
      );
      assert.equal(
        modB.resolvePreferredOpenClawTmpDir({
          preferredDir: dirs.preferredDir,
          stateDir: dirs.stateDir,
          warn: (msg) => warnings.push(msg),
        }),
        expected,
      );
    }

    assert.equal(warnings.length, 1, `expected 1 deduplicated warning, got ${warnings.length}`);
    assert.match(warnings[0], /Using private state temp dir:/);
  } finally {
    resetWarnedState();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('patched fixture honors private 0700 TMPDIR on first probe with zero warnings', async () => {
  resetWarnedState();
  const dirs = createTempDirs();
  try {
    const { fixtureDist, primary } = createFixtureDist(dirs.root);
    assert.equal(runPatch(fixtureDist, 'apply').status, 0);

    const mod = await import(`${pathToFileURL(primary).href}?v=private-tmpdir`);
    const warnings = [];
    const uid = process.getuid ? process.getuid() : 0;
    const expected = path.join(dirs.stateTmp, `openclaw-${uid}`);

    withEnvTmpDir(dirs.stateTmp, () => {
      for (let i = 0; i < 200; i += 1) {
        const got = mod.resolvePreferredOpenClawTmpDir({
          stateDir: dirs.stateDir,
          warn: (msg) => warnings.push(msg),
        });
        assert.equal(got, expected);
      }
    });

    assert.equal(warnings.length, 0);
  } finally {
    resetWarnedState();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('patched fixture falls back once when TMPDIR points at an unsafe non-sticky directory', async () => {
  resetWarnedState();
  const dirs = createTempDirs();
  try {
    const { fixtureDist, primary } = createFixtureDist(dirs.root);
    assert.equal(runPatch(fixtureDist, 'apply').status, 0);

    const mod = await import(`${pathToFileURL(primary).href}?v=unsafe-tmpdir`);
    const warnings = [];
    const uid = process.getuid ? process.getuid() : 0;
    const expected = path.join(dirs.stateTmp, `openclaw-${uid}`);

    withEnvTmpDir(dirs.unsafeMount, () => {
      for (let i = 0; i < 200; i += 1) {
        const got = mod.resolvePreferredOpenClawTmpDir({
          stateDir: dirs.stateDir,
          warn: (msg) => warnings.push(msg),
        });
        assert.equal(got, expected);
      }
    });

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Using private state temp dir:/);
  } finally {
    resetWarnedState();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('patched fixture preserves hard failure when no safe directory exists', async () => {
  resetWarnedState();
  const dirs = createTempDirs();
  try {
    const { fixtureDist, primary } = createFixtureDist(dirs.root);
    assert.equal(runPatch(fixtureDist, 'apply').status, 0);

    const mod = await import(`${pathToFileURL(primary).href}?v=no-safe`);
    const unsafeState = path.join(dirs.root, 'unsafe-state');
    const unsafeStateTmp = path.join(unsafeState, 'tmp');
    fs.mkdirSync(unsafeStateTmp, { recursive: true });
    fs.chmodSync(unsafeState, 0o770);
    fs.chmodSync(unsafeStateTmp, 0o770);

    for (let i = 0; i < 3; i += 1) {
      assert.throws(
        () =>
          mod.resolvePreferredOpenClawTmpDir({
            preferredDir: dirs.preferredDir,
            stateDir: unsafeState,
            warn: () => {},
          }),
        /No safe OpenClaw temp root is available/,
      );
    }

    // Symlink at stateDir/tmp/openclaw-<uid> must also fail closed.
    const symlinkState = path.join(dirs.root, 'symlink-state');
    const symlinkStateTmp = path.join(symlinkState, 'tmp');
    const uid = process.getuid ? process.getuid() : 0;
    fs.mkdirSync(symlinkStateTmp, { recursive: true });
    fs.chmodSync(symlinkState, 0o750);
    fs.chmodSync(symlinkStateTmp, 0o700);
    fs.symlinkSync(dirs.unsafeMount, path.join(symlinkStateTmp, `openclaw-${uid}`));

    assert.throws(
      () =>
        mod.resolvePreferredOpenClawTmpDir({
          preferredDir: dirs.preferredDir,
          stateDir: symlinkState,
          warn: () => {},
        }),
      /No safe OpenClaw temp root is available/,
    );
  } finally {
    resetWarnedState();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('patched fixture preserves coordination purpose and explicit preferredDir precedence', async () => {
  resetWarnedState();
  const dirs = createTempDirs();
  try {
    const { fixtureDist, primary } = createFixtureDist(dirs.root);
    assert.equal(runPatch(fixtureDist, 'apply').status, 0);

    const mod = await import(`${pathToFileURL(primary).href}?v=coord`);
    const warnings = [];

    withEnvTmpDir(dirs.stateTmp, () => {
      // purpose: "coordination" skips ancestor check and ignores env TMPDIR override.
      const coord = mod.resolvePreferredOpenClawTmpDir({
        preferredDir: dirs.preferredDir,
        purpose: 'coordination',
        stateDir: dirs.stateDir,
        warn: (msg) => warnings.push(msg),
      });
      assert.equal(coord, dirs.preferredDir);

      // Explicit preferredDir takes precedence over TMPDIR.
      const uid = process.getuid ? process.getuid() : 0;
      const got = mod.resolvePreferredOpenClawTmpDir({
        preferredDir: dirs.preferredDir,
        stateDir: dirs.stateDir,
        warn: (msg) => warnings.push(msg),
      });
      assert.equal(got, path.join(dirs.stateTmp, `openclaw-${uid}`));
    });

    assert.equal(warnings.length, 1);
  } finally {
    resetWarnedState();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('patched fixture falls through to validated state fallback when primary resolveRoot throws', async () => {
  resetWarnedState();
  const dirs = createTempDirs();
  try {
    const { fixtureDist, primary } = createFixtureDist(dirs.root);
    assert.equal(runPatch(fixtureDist, 'apply').status, 0);

    const mod = await import(`${pathToFileURL(primary).href}?v=primary-throw`);
    const safeParent = path.join(dirs.root, 'safe-parent');
    const symlinkPreferred = path.join(safeParent, 'openclaw');
    fs.mkdirSync(safeParent, { recursive: true });
    fs.chmodSync(safeParent, 0o700);
    fs.symlinkSync(dirs.unsafeMount, symlinkPreferred);

    const uid = process.getuid ? process.getuid() : 0;
    const expected = path.join(dirs.stateTmp, `openclaw-${uid}`);
    const warnings = [];
    for (let i = 0; i < 10; i += 1) {
      const got = mod.resolvePreferredOpenClawTmpDir({
        preferredDir: symlinkPreferred,
        stateDir: dirs.stateDir,
        warn: (msg) => warnings.push(msg),
      });
      assert.equal(got, expected);
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /is not a real directory/);
    assert.match(warnings[0], /Using private state temp dir:/);

    const unsafeState = path.join(dirs.root, 'unsafe-state-primary-throw');
    const unsafeStateTmp = path.join(unsafeState, 'tmp');
    fs.mkdirSync(unsafeStateTmp, { recursive: true });
    fs.chmodSync(unsafeState, 0o770);
    fs.chmodSync(unsafeStateTmp, 0o770);
    assert.throws(
      () =>
        mod.resolvePreferredOpenClawTmpDir({
          preferredDir: symlinkPreferred,
          stateDir: unsafeState,
          warn: () => {},
        }),
      /No safe OpenClaw temp root is available/,
    );

    assert.throws(
      () =>
        mod.resolvePreferredOpenClawTmpDir({
          preferredDir: symlinkPreferred,
          purpose: 'coordination',
          stateDir: dirs.stateDir,
          warn: () => {},
        }),
      /is not a real directory/,
    );
  } finally {
    resetWarnedState();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('OPENCLAW_DIST: all resolvePreferredOpenClawTmpDir bundles patch cleanly and pass live checks', {
  skip: !dist,
}, async () => {
  resetWarnedState();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-openclaw-temp-patch-'));
  const dirs = createTempDirs();
  try {
    const distCopy = path.join(work, 'dist');
    fs.cpSync(dist, distCopy, { recursive: true });

    const targets = listFilesWithFn(distCopy);
    assert.ok(targets.length >= 1, 'expected at least one resolvePreferredOpenClawTmpDir file');

    const checked = runPatch(distCopy, 'check');
    assert.equal(checked.status, 0, checked.stderr);

    const applied = runPatch(distCopy, 'apply');
    assert.equal(applied.status, 0, applied.stderr);

    for (const file of targets) {
      assert.equal(fs.readFileSync(file, 'utf8').includes(MARKER), true, `not patched: ${file}`);
      const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(syntax.status, 0, `${file}: ${syntax.stderr}`);
    }

    // If @openclaw/fs-safe is not installed beside OPENCLAW_DIST, stub @openclaw/fs-safe/secure-temp-root
    // in the temp copy with a real-fs implementation so the live patched module executes directly.
    const parentNodeModules = path.join(path.dirname(dist), 'node_modules');
    const realFsSafe = path.join(parentNodeModules, '@openclaw', 'fs-safe');
    if (fs.existsSync(realFsSafe)) {
      fs.symlinkSync(parentNodeModules, path.join(work, 'node_modules'));
    } else {
      const stubDir = path.join(work, 'node_modules', '@openclaw', 'fs-safe');
      fs.mkdirSync(stubDir, { recursive: true });
      fs.writeFileSync(
        path.join(stubDir, 'package.json'),
        JSON.stringify({
          name: '@openclaw/fs-safe',
          exports: { './secure-temp-root': './secure-temp-root.cjs' },
        }),
      );
      fs.writeFileSync(
        path.join(stubDir, 'secure-temp-root.cjs'),
        `const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
exports.resolveSecureTempRoot = function resolveSecureTempRoot(opts = {}) {
  const uid = process.getuid ? process.getuid() : 0;
  const candidate =
    opts.preferredDir ??
    path.join(opts.tmpdir ? opts.tmpdir() : os.tmpdir(), (opts.fallbackPrefix ?? "openclaw") + "-" + uid);
  let st;
  try {
    st = fs.lstatSync(candidate);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      fs.chmodSync(candidate, 0o700);
      st = fs.lstatSync(candidate);
    } else {
      throw err;
    }
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error("Unsafe temp dir: " + candidate + " is not a real directory");
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error("Unsafe temp dir: " + candidate + " is group/world writable");
  }
  return candidate;
};
`,
      );
    }

    const tmpDirModName = fs
      .readdirSync(distCopy)
      .find((n) => /^tmp-openclaw-dir-.*\.mjs$/.test(n));
    assert.ok(tmpDirModName, 'expected tmp-openclaw-dir-*.mjs in dist');

    const tmpDirModPath = path.join(distCopy, tmpDirModName);
    const tmpDirModSource = fs.readFileSync(tmpDirModPath, 'utf8');
    const exportName = resolveExportedAlias(tmpDirModSource, 'resolvePreferredOpenClawTmpDir');
    assert.ok(
      exportName,
      `could not find export clause for resolvePreferredOpenClawTmpDir in ${tmpDirModName}`,
    );
    const tmpDirMod = await import(pathToFileURL(tmpDirModPath).href);
    const resolvePreferred = tmpDirMod[exportName];
    assert.equal(
      typeof resolvePreferred,
      'function',
      `expected ${tmpDirModName} export ${exportName} to be a function`,
    );

    const uid = process.getuid ? process.getuid() : 0;
    const expected = path.join(dirs.stateTmp, `openclaw-${uid}`);

    // 1. Group-writable non-sticky preferredDir parent + private 0700 state fallback -> 1 warning.
    const fallbackWarnings = [];
    for (let i = 0; i < 200; i += 1) {
      const got = resolvePreferred({
        preferredDir: dirs.preferredDir,
        stateDir: dirs.stateDir,
        warn: (msg) => fallbackWarnings.push(msg),
      });
      assert.equal(got, expected);
    }
    assert.equal(fallbackWarnings.length, 1);

    // 2. Private 0700 TMPDIR -> 0 warnings on first probe.
    resetWarnedState();
    const tmpdirWarnings = [];
    withEnvTmpDir(dirs.stateTmp, () => {
      for (let i = 0; i < 200; i += 1) {
        const got = resolvePreferred({
          stateDir: dirs.stateDir,
          warn: (msg) => tmpdirWarnings.push(msg),
        });
        assert.equal(got, expected);
      }
    });
    assert.equal(tmpdirWarnings.length, 0);

    // 3. Both unsafe -> hard failure preserved.
    const unsafeState = path.join(dirs.root, 'unsafe-state-live');
    const unsafeStateTmp = path.join(unsafeState, 'tmp');
    fs.mkdirSync(unsafeStateTmp, { recursive: true });
    fs.chmodSync(unsafeState, 0o770);
    fs.chmodSync(unsafeStateTmp, 0o770);
    assert.throws(
      () =>
        resolvePreferred({
          preferredDir: dirs.preferredDir,
          stateDir: unsafeState,
          warn: () => {},
        }),
      /No safe OpenClaw temp root is available/,
    );
  } finally {
    resetWarnedState();
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
