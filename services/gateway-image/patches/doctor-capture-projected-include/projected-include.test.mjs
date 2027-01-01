// Run standalone:
//   node --test services/gateway-image/patches/doctor-capture-projected-include/projected-include.test.mjs
// Run against an extracted OpenClaw dist (runs pristine repro + patched verification):
//   OPENCLAW_DIST=<openclaw/dist> node --test services/gateway-image/patches/doctor-capture-projected-include/projected-include.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  assertObservedSymlinkContentPath,
  formatRequiredCaptureRefusalMessage,
  pinIncludeAliasIdentity,
  shouldRequirePreMigrationCapture,
} from './axle-doctor-capture-projected-include.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const patchPy = path.join(here, 'patch.py');
const dist = process.env.OPENCLAW_DIST;
const MARKER = '/* axle doctor-capture-projected-include */';
const POLICY_SECRET_SENTINEL = 'SECRET_POLICY_RULE_SENTINEL_DO_NOT_LEAK_99';

function hashConfigIncludeRaw(raw) {
  const hash = crypto.createHash('sha256');
  if (raw === null) hash.update('missing');
  else {
    hash.update('present\0');
    hash.update(raw, 'utf-8');
  }
  return hash.digest('hex');
}

function makeCaptureErrorFactory(BackupConfigCaptureError) {
  return (sourcePath, detail, cause) =>
    new BackupConfigCaptureError(
      `Cannot capture required config file ${sourcePath}: ${detail}. Fix the include graph or stop concurrent edits, then retry backup.`,
      { cause },
    );
}

class TestBackupConfigCaptureError extends Error {
  constructor(...args) {
    super(...args);
    this.name = 'BackupConfigCaptureError';
  }
}

class TestDoctorMaintenanceRefusalError extends Error {
  constructor(message, refusal, options) {
    super(message, options);
    this.name = 'DoctorMaintenanceRefusalError';
    this.refusal = refusal;
  }
}

function writeProjectedMount(mountDir, versionDirName, files) {
  fs.mkdirSync(mountDir, { recursive: true });
  const targetDir = path.join(mountDir, versionDirName);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(targetDir, name), content, { mode: 0o440 });
  }
  const dataLink = path.join(mountDir, '..data');
  if (!fs.existsSync(dataLink) && !lstatOrNull(dataLink)) {
    fs.symlinkSync(versionDirName, dataLink);
  }
  for (const name of Object.keys(files)) {
    const entryLink = path.join(mountDir, name);
    if (!lstatOrNull(entryLink)) {
      fs.symlinkSync(path.join('..data', name), entryLink);
    }
  }
  return targetDir;
}

function rotateProjectedMount(mountDir, nextVersionDirName, files, { removeOldDir = true } = {}) {
  const dataLink = path.join(mountDir, '..data');
  const oldTarget = fs.readlinkSync(dataLink);
  const nextDir = path.join(mountDir, nextVersionDirName);
  fs.mkdirSync(nextDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(nextDir, name), content, { mode: 0o440 });
  }
  const tmpLink = path.join(mountDir, `..data_tmp_${process.pid}_${Date.now()}`);
  fs.symlinkSync(nextVersionDirName, tmpLink);
  fs.renameSync(tmpLink, dataLink);
  const oldDir = path.join(mountDir, oldTarget);
  if (removeOldDir) {
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
  return { oldDir, nextDir };
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function createSyntheticSpokeLayout(rootDir, policyContent) {
  const baseDir = path.join(rootDir, 'axle', 'base');
  const policyDir = path.join(rootDir, 'axle', 'policy');
  const runtimeDir = path.join(rootDir, 'home', 'node', '.openclaw', 'runtime');
  const overlayDir = path.join(rootDir, 'home', 'node', '.openclaw', 'overlay');
  const dbDir = path.join(runtimeDir, 'agents', 'main', 'agent');
  fs.mkdirSync(overlayDir, { recursive: true });
  fs.mkdirSync(dbDir, { recursive: true });

  const policyPath = path.join(policyDir, 'policy.json');
  const baseConfigObj = {
    plugins: {
      entries: {
        'policy-engine': {
          enabled: true,
          config: { $include: policyPath },
        },
      },
    },
  };
  const baseRaw = `${JSON.stringify(baseConfigObj, null, 2)}\n`;
  writeProjectedMount(baseDir, '..2026_12_30_00_00_00.000000001', {
    'openclaw.json': baseRaw,
  });
  writeProjectedMount(policyDir, '..2026_12_30_00_00_00.000000002', {
    'policy.json': policyContent,
  });

  const dbPath = path.join(dbDir, 'openclaw-agent.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);');
  db.exec("INSERT INTO kv VALUES ('seed', 'pre-upgrade');");
  db.exec('PRAGMA user_version = 21;');
  db.close();

  return {
    baseDir,
    policyDir,
    runtimeDir,
    overlayDir,
    configPath: path.join(baseDir, 'openclaw.json'),
    policyPath,
    dbPath,
    baseConfigObj,
    baseRaw,
  };
}

function readUserVersion(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('PRAGMA user_version').get().user_version;
  } finally {
    db.close();
  }
}

function buildConfigReadForLayout(layout) {
  const baseRaw = fs.readFileSync(layout.configPath, 'utf8');
  const baseParsed = JSON.parse(baseRaw);
  const policyRaw = fs.readFileSync(layout.policyPath, 'utf8');
  const policyReal = fs.realpathSync(layout.policyPath);
  return {
    snapshot: {
      path: layout.configPath,
      exists: true,
      valid: true,
      raw: baseRaw,
      parsed: baseParsed,
      sourceConfig: baseParsed,
      includedPaths: [layout.policyPath, policyReal],
      includeProvenance: [{ path: ['plugins', 'entries', 'policy-engine', 'config'] }],
    },
    writeOptions: {
      includeFileHashesForWrite: {
        [layout.policyPath]: hashConfigIncludeRaw(policyRaw),
      },
      includeFileTargetsForWrite: {
        [layout.policyPath]: policyReal,
      },
    },
  };
}

function findUniqueFile(dir, pattern, mustContain) {
  const hits = fs
    .readdirSync(dir)
    .filter((name) => pattern.test(name))
    .map((name) => path.join(dir, name))
    .filter((filePath) => fs.readFileSync(filePath, 'utf8').includes(mustContain));
  assert.equal(hits.length, 1, `expected exactly one file matching ${pattern} in ${dir}`);
  return hits[0];
}

function extractBalancedBlock(src, startIndex, bodySearchStart = startIndex) {
  const openBrace = src.indexOf('{', bodySearchStart);
  assert.ok(openBrace >= 0, `missing opening brace from offset ${bodySearchStart}`);
  let depth = 0;
  let quote = null;
  for (let i = openBrace; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return src.slice(startIndex, i + 1);
  }
  throw new Error(`unterminated block starting at offset ${startIndex}`);
}

function loadResolveBackupConfigCapture(backupCaptureSrc, deps) {
  const classStart = backupCaptureSrc.indexOf('var BackupConfigCaptureError = class extends Error');
  assert.ok(classStart >= 0, 'BackupConfigCaptureError not found');
  const classDecl = extractBalancedBlock(backupCaptureSrc, classStart);

  const errFnStart = backupCaptureSrc.indexOf('function captureError(sourcePath, detail, cause)');
  assert.ok(errFnStart >= 0, 'captureError not found');
  const errFnDecl = extractBalancedBlock(backupCaptureSrc, errFnStart);

  const resolveSig =
    'async function resolveBackupConfigCapture({ snapshot, writeOptions }, options = {})';
  const resolveStart = backupCaptureSrc.indexOf(resolveSig);
  assert.ok(resolveStart >= 0, 'resolveBackupConfigCapture not found');
  const resolveDecl = extractBalancedBlock(
    backupCaptureSrc,
    resolveStart,
    resolveStart + resolveSig.length,
  );

  const factory = new Function(
    'deps',
    `
      const {
        fs,
        path,
        isDeepStrictEqual,
        containsConfigIncludeDirective,
        hashConfigIncludeRaw,
        withOpenClawStateDatabaseReadSnapshot,
        createConfigIO,
        axlePinIncludeAliasIdentity,
      } = deps;
      ${classDecl};
      ${errFnDecl}
      ${resolveDecl}
      return { resolveBackupConfigCapture, BackupConfigCaptureError };
    `,
  );
  return factory(deps);
}

function loadPreserveDoctorOriginalState(doctorCaptureSrc, deps) {
  const fnStart = doctorCaptureSrc.indexOf('async function preserveDoctorOriginalState(params)');
  assert.ok(fnStart >= 0, 'preserveDoctorOriginalState not found');
  const fnDecl = extractBalancedBlock(doctorCaptureSrc, fnStart);

  const factory = new Function(
    'deps',
    `
      const {
        resolvePathViaExistingAncestorSync,
        resolveStateDir,
        resolveUpdateCaptureRoot,
        readUpdateRunDriver,
        readImageActivationCapture,
        formatErrorMessage,
        hasCommandProcessCleanupError,
        DoctorMaintenanceRefusalError,
        resolveDoctorUpdateAdmission,
        captureUpdateRecoveryBaseline,
        retireExpiredStandaloneDoctorCaptures,
        randomUUID,
        fs,
        path,
        axleShouldRequirePreMigrationCapture,
        axleFormatRequiredCaptureRefusalMessage,
      } = deps;
      const IMAGE_ACTIVATION_MARKER_ENV = "OPENCLAW_IMAGE_ACTIVATION_CAPTURE_MARKER";
      const ORIGINAL_CAPTURE_TIMEOUT_MS = 6e5;
      ${fnDecl}
      return { preserveDoctorOriginalState };
    `,
  );
  return factory(deps);
}

function formatErrorWithCauses(err) {
  const parts = [];
  let cur = err;
  while (cur) {
    parts.push(cur.message ?? String(cur));
    cur = cur.cause;
  }
  return parts.join(' | ');
}

function assertNoPolicyLeak(text) {
  assert.equal(text.includes(POLICY_SECRET_SENTINEL), false, `policy content leaked in: ${text}`);
}

test('helper pins projected ..data include alias and detects concurrent rotation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'projected-include-helper-'));
  try {
    const policyDir = path.join(tmpDir, 'policy');
    const policyContent = JSON.stringify({ rule: POLICY_SECRET_SENTINEL });
    writeProjectedMount(policyDir, '..2026_12_30_00_00_01.1', { 'policy.json': policyContent });
    const sourcePath = path.join(policyDir, 'policy.json');
    const canonicalPath = await fsp.realpath(sourcePath);
    const linkStat = await fsp.lstat(sourcePath, { bigint: true });
    const stat = await fsp.stat(sourcePath, { bigint: true });
    const captureError = makeCaptureErrorFactory(TestBackupConfigCaptureError);

    const assertAlias = await pinIncludeAliasIdentity({
      sourcePath,
      canonicalPath,
      linkStat,
      stat,
      captureError,
    });
    await assertAlias();

    // Rotate ..data to a new timestamped dir while keeping the old dir AND identical bytes.
    rotateProjectedMount(
      policyDir,
      '..2026_12_30_00_00_02.2',
      { 'policy.json': policyContent },
      { removeOldDir: false },
    );

    let caught;
    try {
      await assertAlias();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof TestBackupConfigCaptureError);
    assert.match(caught.message, /include alias changed during capture/);
    assertNoPolicyLeak(formatErrorWithCauses(caught));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('helper pins settled rotated mount and rejects non-regular targets', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'projected-include-rotated-'));
  try {
    const policyDir = path.join(tmpDir, 'policy');
    writeProjectedMount(policyDir, '..2026_12_30_00_00_01.1', {
      'policy.json': JSON.stringify({ version: 1, secret: POLICY_SECRET_SENTINEL }),
    });
    rotateProjectedMount(
      policyDir,
      '..2026_12_30_00_00_02.2',
      { 'policy.json': JSON.stringify({ version: 2, secret: POLICY_SECRET_SENTINEL }) },
      { removeOldDir: true },
    );
    const sourcePath = path.join(policyDir, 'policy.json');
    const canonicalPath = await fsp.realpath(sourcePath);
    assert.ok(canonicalPath.includes('..2026_12_30_00_00_02.2'));
    const captureError = makeCaptureErrorFactory(TestBackupConfigCaptureError);

    const assertAlias = await pinIncludeAliasIdentity({
      sourcePath,
      canonicalPath,
      linkStat: await fsp.lstat(sourcePath, { bigint: true }),
      stat: await fsp.stat(sourcePath, { bigint: true }),
      captureError,
    });
    await assertAlias();

    // Non-regular target (directory) must fail closed.
    const dirTarget = path.join(tmpDir, 'dir-target');
    fs.mkdirSync(dirTarget);
    const dirLink = path.join(tmpDir, 'dir-link');
    fs.symlinkSync(dirTarget, dirLink);
    await assert.rejects(
      () =>
        pinIncludeAliasIdentity({
          sourcePath: dirLink,
          canonicalPath: fs.realpathSync(dirLink),
          linkStat: fs.lstatSync(dirLink, { bigint: true }),
          stat: fs.statSync(dirLink, { bigint: true }),
          captureError,
        }),
      /include alias cannot be represented in this archive/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('assertObservedSymlinkContentPath catches ..data rotation with unchanged readlink', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'projected-include-observed-'));
  try {
    const policyDir = path.join(tmpDir, 'policy');
    writeProjectedMount(policyDir, '..2026_12_30_00_00_01.1', {
      'policy.json': JSON.stringify({ secret: POLICY_SECRET_SENTINEL }),
    });
    const policyPath = path.join(policyDir, 'policy.json');
    const beforeReal = fs.realpathSync(policyPath);
    const beforeReadlink = fs.readlinkSync(policyPath);
    const entry = {
      kind: 'symlink',
      sourcePath: policyPath,
      target: beforeReadlink,
      contentPath: beforeReal,
    };

    await assertObservedSymlinkContentPath(policyPath, entry);

    // Rotate ..data while keeping old dir intact; readlink stays "..data/policy.json".
    rotateProjectedMount(
      policyDir,
      '..2026_12_30_00_00_02.2',
      { 'policy.json': JSON.stringify({ secret: POLICY_SECRET_SENTINEL }) },
      { removeOldDir: false },
    );
    assert.equal(fs.readlinkSync(policyPath), beforeReadlink);
    await assert.rejects(
      () => assertObservedSymlinkContentPath(policyPath, entry),
      /Original update resource link target changed during capture/,
    );

    // Dangling symlink must also fail closed.
    const dangling = path.join(tmpDir, 'dangling.json');
    fs.symlinkSync(path.join(tmpDir, 'missing.json'), dangling);
    await assert.rejects(
      () =>
        assertObservedSymlinkContentPath(dangling, {
          kind: 'symlink',
          sourcePath: dangling,
          target: 'missing.json',
          contentPath: beforeReal,
        }),
      /Original update resource link target changed during capture/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('shouldRequirePreMigrationCapture and formatRequiredCaptureRefusalMessage', () => {
  assert.equal(shouldRequirePreMigrationCapture({}), false);
  assert.equal(
    shouldRequirePreMigrationCapture({ AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: '0' }),
    false,
  );
  assert.equal(
    shouldRequirePreMigrationCapture({ AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: 'false' }),
    false,
  );
  assert.equal(shouldRequirePreMigrationCapture({ AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: '1' }), true);
  assert.equal(
    shouldRequirePreMigrationCapture({ AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: ' true ' }),
    true,
  );
  assert.equal(
    shouldRequirePreMigrationCapture({ AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: 'YES' }),
    true,
  );

  const msg = formatRequiredCaptureRefusalMessage(
    'Cannot capture required config file /axle/policy/policy.json',
  );
  assert.match(msg, /State repair has not started/);
  assert.match(msg, /state-volume snapshot/);
  assert.match(msg, /sidecar backups do not include agent SQLite databases/);
  assert.match(msg, /do not relax file identity checks/);
});

test('openclaw dist: pristine repro, patch apply/idempotence, and projected/rotated capture', async (t) => {
  if (!dist) {
    t.skip('OPENCLAW_DIST not set; skipping extracted openclaw@2026.10.35 repro and patch tests');
    return;
  }

  const backupSrcPath = findUniqueFile(
    dist,
    /^backup-config-capture-.*\.mjs$/,
    'async function resolveBackupConfigCapture({ snapshot, writeOptions }, options = {}) {',
  );
  const baselineSrcPath = findUniqueFile(
    dist,
    /^update-recovery-baseline-capture-.*\.mjs$/,
    'function captureUpdateRecoveryBaseline(params) {',
  );
  const doctorSrcPath = findUniqueFile(
    dist,
    /^doctor-original-capture-.*\.mjs$/,
    'async function preserveDoctorOriginalState(params) {',
  );

  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'projected-include-dist-'));
  const tmpBroken = fs.mkdtempSync(path.join(os.tmpdir(), 'projected-include-broken-'));
  const tmpLayout = fs.mkdtempSync(path.join(os.tmpdir(), 'projected-include-layout-'));

  try {
    const pristineBackup = fs.readFileSync(backupSrcPath, 'utf8');
    const pristineBaseline = fs.readFileSync(baselineSrcPath, 'utf8');
    const pristineDoctor = fs.readFileSync(doctorSrcPath, 'utf8');

    // Copy the 3 target chunks into tmpDist.
    const tmpBackup = path.join(tmpDist, path.basename(backupSrcPath));
    const tmpBaseline = path.join(tmpDist, path.basename(baselineSrcPath));
    const tmpDoctor = path.join(tmpDist, path.basename(doctorSrcPath));
    fs.writeFileSync(tmpBackup, pristineBackup);
    fs.writeFileSync(tmpBaseline, pristineBaseline);
    fs.writeFileSync(tmpDoctor, pristineDoctor);

    const layout = createSyntheticSpokeLayout(
      tmpLayout,
      JSON.stringify({ enabled: true, adminPolicies: [POLICY_SECRET_SENTINEL] }),
    );
    const configRead = buildConfigReadForLayout(layout);

    // 1. Pristine repro (only when input dist is unpatched).
    if (!pristineBaseline.includes(MARKER)) {
      assert.equal(pristineBaseline.includes('allowIncludeAliases: true'), false);
      const pristineResolver = loadResolveBackupConfigCapture(pristineBackup, {
        fs: fsp,
        path,
        isDeepStrictEqual,
        containsConfigIncludeDirective: () => true,
        hashConfigIncludeRaw,
        withOpenClawStateDatabaseReadSnapshot: (fn) => fn(),
        createConfigIO: () => ({ readConfigFileSnapshotForWrite: async () => configRead }),
        axlePinIncludeAliasIdentity: pinIncludeAliasIdentity,
      });

      let reproErr;
      try {
        await pristineResolver.resolveBackupConfigCapture(configRead, {
          env: {},
          pluginValidation: 'core-only',
        });
      } catch (error) {
        reproErr = error;
      }
      assert.ok(reproErr, 'pristine capture must fail on projected /axle/policy/policy.json');
      assert.match(reproErr.message, /file identity could not be pinned/);
      assert.match(
        reproErr.cause?.message ?? '',
        /include alias cannot be represented in this archive/,
      );
      assertNoPolicyLeak(formatErrorWithCauses(reproErr));

      const logs = [];
      const pristineDoctorRunner = loadPreserveDoctorOriginalState(pristineDoctor, {
        resolvePathViaExistingAncestorSync: (p) => fs.realpathSync(p),
        resolveStateDir: () => layout.runtimeDir,
        resolveUpdateCaptureRoot: (p) => `${p}.update-captures`,
        readUpdateRunDriver: () => ({ pid: process.pid }),
        readImageActivationCapture: async () => undefined,
        formatErrorMessage: (err) => err?.message ?? String(err),
        hasCommandProcessCleanupError: () => false,
        DoctorMaintenanceRefusalError: TestDoctorMaintenanceRefusalError,
        resolveDoctorUpdateAdmission: () => undefined,
        captureUpdateRecoveryBaseline: async () => {
          throw reproErr;
        },
        retireExpiredStandaloneDoctorCaptures: async () => ({ retired: [], warnings: [] }),
        randomUUID: () => '00000000-0000-4000-8000-000000000001',
        fs: fsp,
        path,
        axleShouldRequirePreMigrationCapture: shouldRequirePreMigrationCapture,
        axleFormatRequiredCaptureRefusalMessage: formatRequiredCaptureRefusalMessage,
      });
      await pristineDoctorRunner.preserveDoctorOriginalState({
        root: '/opt/openclaw',
        env: { AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: '1' },
        runtime: { log: (msg) => logs.push(msg) },
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });
      assert.ok(logs.some((line) => line.includes('Original state capture was unavailable:')));
      assert.ok(logs.some((line) => line.includes('Doctor will continue')));
    }

    // 2. Check mode writes nothing.
    const checked = spawnSync('python3', [patchPy, '--dist', tmpDist, '--mode', 'check'], {
      encoding: 'utf8',
    });
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(
      fs.existsSync(path.join(tmpDist, 'axle-doctor-capture-projected-include.mjs')),
      false,
      'check mode must not install helper module',
    );

    // 3. Apply, syntax-check, and verify idempotence.
    const applied = spawnSync('python3', [patchPy, '--dist', tmpDist, '--mode', 'apply'], {
      encoding: 'utf8',
    });
    assert.equal(applied.status, 0, applied.stderr);
    const helperPath = path.join(tmpDist, 'axle-doctor-capture-projected-include.mjs');
    assert.equal(fs.existsSync(helperPath), true);
    for (const file of [tmpBackup, tmpBaseline, tmpDoctor, helperPath]) {
      const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(syntax.status, 0, syntax.stderr);
    }

    const patchedBackup = fs.readFileSync(tmpBackup, 'utf8');
    const patchedBaseline = fs.readFileSync(tmpBaseline, 'utf8');
    const patchedDoctor = fs.readFileSync(tmpDoctor, 'utf8');
    assert.equal(patchedBackup.includes(MARKER), true);
    assert.equal(patchedBaseline.includes(MARKER), true);
    assert.equal(patchedDoctor.includes(MARKER), true);
    assert.equal(patchedBaseline.includes('allowIncludeAliases: true'), true);
    assert.equal(
      patchedBaseline.includes('axleAssertObservedSymlinkContentPath(pathname, entry);'),
      true,
    );

    const again = spawnSync('python3', [patchPy, '--dist', tmpDist, '--mode', 'apply'], {
      encoding: 'utf8',
    });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already applied/);
    assert.equal(fs.readFileSync(tmpBackup, 'utf8'), patchedBackup);
    assert.equal(fs.readFileSync(tmpBaseline, 'utf8'), patchedBaseline);
    assert.equal(fs.readFileSync(tmpDoctor, 'utf8'), patchedDoctor);

    // 4. Missing anchor fails closed.
    fs.writeFileSync(
      path.join(tmpBroken, path.basename(backupSrcPath)),
      'async function resolveBackupConfigCapture({ snapshot, writeOptions }, options = {}) {}\n',
    );
    fs.writeFileSync(path.join(tmpBroken, path.basename(baselineSrcPath)), pristineBaseline);
    fs.writeFileSync(path.join(tmpBroken, path.basename(doctorSrcPath)), pristineDoctor);
    const broken = spawnSync('python3', [patchPy, '--dist', tmpBroken, '--mode', 'apply'], {
      encoding: 'utf8',
    });
    assert.notEqual(broken.status, 0, 'missing anchor must fail closed');

    // 5. Patched resolveBackupConfigCapture behavior on projected mount.
    let dynamicRead = configRead;
    const patchedResolver = loadResolveBackupConfigCapture(patchedBackup, {
      fs: fsp,
      path,
      isDeepStrictEqual,
      containsConfigIncludeDirective: () => true,
      hashConfigIncludeRaw,
      withOpenClawStateDatabaseReadSnapshot: (fn) => fn(),
      createConfigIO: () => ({ readConfigFileSnapshotForWrite: async () => dynamicRead }),
      axlePinIncludeAliasIdentity: pinIncludeAliasIdentity,
    });

    // 5a. Projected mount succeeds with allowIncludeAliases: true.
    const cap = await patchedResolver.resolveBackupConfigCapture(configRead, {
      env: {},
      pluginValidation: 'core-only',
      allowIncludeAliases: true,
    });
    const policyCanonical = fs.realpathSync(layout.policyPath);
    const policyEntry = cap.files.find((f) => f.sourcePath === layout.policyPath);
    assert.ok(policyEntry, 'policy include alias must be captured');
    assert.equal(policyEntry.canonicalPath, policyCanonical);
    const policyStat = fs.statSync(policyCanonical, { bigint: true });
    assert.equal(policyEntry.dev, policyStat.dev);
    assert.equal(policyEntry.ino, policyStat.ino);
    assert.equal(
      policyEntry.hash,
      configRead.writeOptions.includeFileHashesForWrite[layout.policyPath],
    );
    await cap.revalidate();

    // 5b. Ordinary tar archive (allowIncludeAliases omitted) still rejects include aliases directly.
    await assert.rejects(
      () =>
        patchedResolver.resolveBackupConfigCapture(configRead, {
          env: {},
          pluginValidation: 'core-only',
        }),
      /include alias cannot be represented in this archive/,
    );

    // 5c. Settled rotated mount succeeds and pins the new canonical path and (dev, ino).
    const rotatedPolicy = JSON.stringify({
      enabled: true,
      adminPolicies: [POLICY_SECRET_SENTINEL],
      rev: 2,
    });
    rotateProjectedMount(
      layout.policyDir,
      '..2026_12_30_00_00_03.3',
      { 'policy.json': rotatedPolicy },
      { removeOldDir: true },
    );
    dynamicRead = buildConfigReadForLayout(layout);
    const rotatedCap = await patchedResolver.resolveBackupConfigCapture(dynamicRead, {
      env: {},
      pluginValidation: 'core-only',
      allowIncludeAliases: true,
    });
    const rotatedCanonical = fs.realpathSync(layout.policyPath);
    assert.ok(rotatedCanonical.includes('..2026_12_30_00_00_03.3'));
    const rotatedEntry = rotatedCap.files.find((f) => f.sourcePath === layout.policyPath);
    assert.equal(rotatedEntry.canonicalPath, rotatedCanonical);
    const rotatedStat = fs.statSync(rotatedCanonical, { bigint: true });
    assert.equal(rotatedEntry.dev, rotatedStat.dev);
    assert.equal(rotatedEntry.ino, rotatedStat.ino);
    await rotatedCap.revalidate();

    // 5d. Mid-capture ..data rotation (old dir preserved, identical bytes) fails closed in revalidate().
    rotateProjectedMount(
      layout.policyDir,
      '..2026_12_30_00_00_04.4',
      { 'policy.json': rotatedPolicy },
      { removeOldDir: false },
    );
    let midRotationErr;
    try {
      await rotatedCap.revalidate();
    } catch (error) {
      midRotationErr = error;
    }
    assert.ok(midRotationErr, 'mid-capture rotation must fail revalidate()');
    assert.match(midRotationErr.message, /include alias changed during capture/);
    assertNoPolicyLeak(formatErrorWithCauses(midRotationErr));

    // 5e. Targets mismatch fails closed.
    const badTargetsRead = buildConfigReadForLayout(layout);
    badTargetsRead.writeOptions.includeFileTargetsForWrite[layout.policyPath] = '/tmp/wrong-target';
    await assert.rejects(
      () =>
        patchedResolver.resolveBackupConfigCapture(badTargetsRead, {
          env: {},
          pluginValidation: 'core-only',
          allowIncludeAliases: true,
        }),
      /include target changed or is unavailable/,
    );

    // 6. Patched preserveDoctorOriginalState refuses when AXLE_REQUIRE_PRE_MIGRATION_CAPTURE=1,
    //    leaving the synthetic v21 DB untouched and leaking no policy contents.
    const patchedDoctorRunner = loadPreserveDoctorOriginalState(patchedDoctor, {
      resolvePathViaExistingAncestorSync: (p) => fs.realpathSync(p),
      resolveStateDir: () => layout.runtimeDir,
      resolveUpdateCaptureRoot: (p) => `${p}.update-captures`,
      readUpdateRunDriver: () => ({ pid: process.pid }),
      readImageActivationCapture: async () => undefined,
      formatErrorMessage: (err) => err?.message ?? String(err),
      hasCommandProcessCleanupError: () => false,
      DoctorMaintenanceRefusalError: TestDoctorMaintenanceRefusalError,
      resolveDoctorUpdateAdmission: () => undefined,
      captureUpdateRecoveryBaseline: async () => {
        throw midRotationErr;
      },
      retireExpiredStandaloneDoctorCaptures: async () => ({ retired: [], warnings: [] }),
      randomUUID: () => '00000000-0000-4000-8000-000000000002',
      fs: fsp,
      path,
      axleShouldRequirePreMigrationCapture: shouldRequirePreMigrationCapture,
      axleFormatRequiredCaptureRefusalMessage: formatRequiredCaptureRefusalMessage,
    });

    assert.equal(readUserVersion(layout.dbPath), 21);
    let refusal;
    try {
      await patchedDoctorRunner.preserveDoctorOriginalState({
        root: '/opt/openclaw',
        env: { AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: '1' },
        runtime: { log: () => {} },
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });
    } catch (error) {
      refusal = error;
    }
    assert.ok(refusal instanceof TestDoctorMaintenanceRefusalError);
    assert.deepEqual(refusal.refusal, { kind: 'data-at-risk', reason: 'unreadable-state' });
    assert.match(refusal.message, /Pre-migration original state capture failed:/);
    assert.match(refusal.message, /State repair has not started/);
    assertNoPolicyLeak(formatErrorWithCauses(refusal));
    assert.equal(readUserVersion(layout.dbPath), 21, 'synthetic v21 DB must remain untouched');

    // 7. Without AXLE_REQUIRE_PRE_MIGRATION_CAPTURE, upstream log-and-continue behavior holds.
    const fallbackLogs = [];
    await patchedDoctorRunner.preserveDoctorOriginalState({
      root: '/opt/openclaw',
      env: {},
      runtime: { log: (msg) => fallbackLogs.push(msg) },
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
    assert.ok(
      fallbackLogs.some((line) => line.includes('Original state capture was unavailable:')),
    );
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
    fs.rmSync(tmpBroken, { recursive: true, force: true });
    fs.rmSync(tmpLayout, { recursive: true, force: true });
  }
});
