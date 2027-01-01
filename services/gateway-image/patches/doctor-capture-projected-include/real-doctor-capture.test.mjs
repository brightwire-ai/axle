// Real patched `openclaw doctor --fix --non-interactive` against a synthetic
// projected ConfigMap layout and a v21 agent SQLite DB.
//
//   OPENCLAW_BIN=/path/to/openclaw node --test real-doctor-capture.test.mjs
//
// Skips when no patched OpenClaw binary is available, unless
// OPENCLAW_REQUIRE_REAL_CAPTURE=1 (image smoke), which fails closed.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const POLICY_SENTINEL = 'SECRET_POLICY_RULE_SENTINEL_REAL_CAPTURE';
const REQUIRE = process.env.OPENCLAW_REQUIRE_REAL_CAPTURE === '1';

function which(bin) {
  if (bin.includes(path.sep)) return fs.existsSync(bin) ? bin : null;
  const paths = (process.env.PATH ?? '').split(path.delimiter);
  for (const dir of paths) {
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

function resolveOpenclawBin() {
  if (process.env.OPENCLAW_BIN) return which(process.env.OPENCLAW_BIN);
  return which('openclaw');
}

function distHasPatch(binPath) {
  const real = fs.realpathSync(binPath);
  const candidates = [
    process.env.OPENCLAW_DIST,
    '/opt/openclaw/lib/node_modules/openclaw/dist',
    path.join(path.dirname(real), '..', 'lib', 'node_modules', 'openclaw', 'dist'),
    path.join(path.dirname(real), '..', 'node_modules', 'openclaw', 'dist'),
    path.join(path.dirname(real), 'dist'),
  ].filter(Boolean);
  for (const dist of candidates) {
    const helper = path.join(dist, 'axle-doctor-capture-projected-include.mjs');
    if (fs.existsSync(helper)) return dist;
  }
  return null;
}

function writeProjectedMount(mountDir, versionDirName, files) {
  fs.mkdirSync(mountDir, { recursive: true });
  const targetDir = path.join(mountDir, versionDirName);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(targetDir, name), content, { mode: 0o440 });
  }
  const dataLink = path.join(mountDir, '..data');
  if (fs.existsSync(dataLink) || lstatOrNull(dataLink)) {
    const tmpLink = path.join(mountDir, `..data_tmp_${process.pid}_${Date.now()}`);
    fs.symlinkSync(versionDirName, tmpLink);
    fs.renameSync(tmpLink, dataLink);
  } else {
    fs.symlinkSync(versionDirName, dataLink);
  }
  for (const name of Object.keys(files)) {
    const entryLink = path.join(mountDir, name);
    if (!lstatOrNull(entryLink)) fs.symlinkSync(path.join('..data', name), entryLink);
  }
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function makeV21Db(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);');
  db.exec("INSERT INTO kv VALUES ('seed', 'pre-upgrade');");
  db.exec('PRAGMA user_version = 21;');
  db.close();
}

function readUserVersion(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('PRAGMA user_version').get().user_version;
  } finally {
    db.close();
  }
}

function setupLayout({ captureMode = 0o700, policyRev = 'v1', rotateSettled = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'real-doctor-capture-'));
  const home = path.join(root, 'home', 'node');
  const ocDir = path.join(home, '.openclaw');
  const runtimeDir = path.join(ocDir, 'runtime');
  const captureRoot = path.join(ocDir, 'runtime.update-captures');
  const overlayDir = path.join(ocDir, 'overlay');
  const baseDir = path.join(root, 'axle', 'base');
  const policyDir = path.join(root, 'axle', 'policy');
  fs.mkdirSync(path.join(runtimeDir, 'agents', 'main', 'agent'), { recursive: true });
  fs.mkdirSync(path.join(runtimeDir, 'state'), { recursive: true });
  fs.mkdirSync(overlayDir, { recursive: true });
  fs.mkdirSync(captureRoot, { recursive: true, mode: captureMode });
  fs.chmodSync(captureRoot, captureMode);

  const dbPath = path.join(runtimeDir, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
  makeV21Db(dbPath);

  const policyPath = path.join(policyDir, 'policy.json');
  const config = {
    plugins: {
      entries: {
        'policy-engine': {
          enabled: true,
          config: { $include: policyPath },
        },
      },
    },
  };
  writeProjectedMount(baseDir, '..2026_12_30_00_00_00.1', {
    'openclaw.json': `${JSON.stringify(config, null, 2)}\n`,
  });
  writeProjectedMount(policyDir, '..2026_12_30_00_00_01.1', {
    'policy.json': `${JSON.stringify({ enabled: true, adminPolicies: [POLICY_SENTINEL], rev: 'v1' })}\n`,
  });
  if (rotateSettled) {
    writeProjectedMount(policyDir, '..2026_12_30_00_00_02.2', {
      'policy.json': `${JSON.stringify({ enabled: true, adminPolicies: [POLICY_SENTINEL], rev: policyRev })}\n`,
    });
    fs.rmSync(path.join(policyDir, '..2026_12_30_00_00_01.1'), { recursive: true, force: true });
  }

  // Parent image directory is read-only; runtime and capture stay writable subPath mounts.
  fs.chmodSync(ocDir, 0o555);
  fs.chmodSync(runtimeDir, 0o750);

  return {
    root,
    home,
    ocDir,
    runtimeDir,
    captureRoot,
    overlayDir,
    baseDir,
    policyDir,
    policyPath,
    dbPath,
    configPath: path.join(baseDir, 'openclaw.json'),
  };
}

function runDoctor(bin, layout) {
  const env = {
    ...process.env,
    HOME: layout.home,
    OPENCLAW_STATE_DIR: layout.runtimeDir,
    OPENCLAW_CONFIG_PATH: layout.configPath,
    OPENCLAW_CONFIG_READONLY: '1',
    OPENCLAW_INCLUDE_ROOTS: `${layout.overlayDir}:${layout.policyDir}`,
    OPENCLAW_NO_AUTO_UPDATE: '1',
    XDG_CACHE_HOME: layout.runtimeDir,
    AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: '1',
  };
  return spawnSync(bin, ['doctor', '--fix', '--non-interactive'], {
    encoding: 'utf8',
    env,
    timeout: 180000,
  });
}

function combinedOutput(result) {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

function sealedManifests(captureRoot) {
  if (!fs.existsSync(captureRoot)) return [];
  return fs
    .readdirSync(captureRoot)
    .filter((name) => name.startsWith('doctor-'))
    .map((name) => path.join(captureRoot, name))
    .filter((dir) => fs.existsSync(path.join(dir, 'manifest.json')))
    .filter((dir) => !fs.existsSync(path.join(dir, 'manifest.json.partial')));
}

function assertNoPolicyLeak(text) {
  assert.equal(text.includes(POLICY_SENTINEL), false, 'policy contents leaked into doctor output');
}

function assertSealedCapture(layout, { rotated = false } = {}) {
  const manifests = sealedManifests(layout.captureRoot);
  assert.equal(
    manifests.length,
    1,
    `expected one sealed doctor capture, got ${manifests.join(', ')}`,
  );
  const runDir = manifests[0];
  assert.match(path.basename(runDir), /^doctor-[0-9a-f-]{36}$/);
  const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
  const policyEntry = (manifest.entries ?? []).find(
    (entry) => entry.sourcePath === layout.policyPath,
  );
  assert.ok(policyEntry, 'manifest must record the policy include alias');
  assert.equal(policyEntry.kind, 'symlink');
  assert.equal(policyEntry.target, '..data/policy.json');
  const expectedStamp = rotated ? '..2026_12_30_00_00_02.2' : '..2026_12_30_00_00_01.1';
  assert.equal(policyEntry.contentPath, path.join(layout.policyDir, expectedStamp, 'policy.json'));

  const dbEntry = (manifest.entries ?? []).find((entry) => entry.sourcePath === layout.dbPath);
  assert.ok(dbEntry, 'manifest must record the agent SQLite DB');
  assert.equal(dbEntry.kind, 'file');
  assert.equal(dbEntry.sqlite, true);
  const snapshot = path.join(runDir, dbEntry.archivePath);
  assert.equal(fs.existsSync(snapshot), true, `missing DB snapshot ${snapshot}`);
  assert.equal(fs.statSync(snapshot).size, fs.statSync(layout.dbPath).size);
  assert.equal(readUserVersion(snapshot), 21);
}

const openclawBin = resolveOpenclawBin();
const patchedDist = openclawBin ? distHasPatch(openclawBin) : null;

test('real openclaw doctor seals projected capture, rotated mount, and untrusted root', async (t) => {
  if (!openclawBin || !patchedDist) {
    if (REQUIRE) {
      assert.fail('patched openclaw binary is required for the real capture path test');
    }
    t.skip('patched openclaw binary not available; skipping real doctor capture path');
    return;
  }

  await t.test(
    'projected layout seals doctor-<uuid>/manifest.json with policy symlink and DB snapshot',
    () => {
      const layout = setupLayout();
      try {
        const result = runDoctor(openclawBin, layout);
        const output = combinedOutput(result);
        assertNoPolicyLeak(output);
        assert.match(output, /Pre-repair state retained for manual recovery/);
        assert.equal(output.includes('Original state capture was unavailable'), false, output);
        assertSealedCapture(layout);
        // Synthetic v21 DBs lack OpenClaw schema ownership, so doctor may exit 1
        // after a successful capture. Capture seal is the assertion here.
        assert.equal(readUserVersion(layout.dbPath) >= 21, true);
      } finally {
        fs.chmodSync(layout.ocDir, 0o755);
        fs.rmSync(layout.root, { recursive: true, force: true });
      }
    },
  );

  await t.test('settled rotated projected mount seals the new policy canonical path', () => {
    const layout = setupLayout({ rotateSettled: true, policyRev: 'v2' });
    try {
      const result = runDoctor(openclawBin, layout);
      const output = combinedOutput(result);
      assertNoPolicyLeak(output);
      assert.match(output, /Pre-repair state retained for manual recovery/);
      assertSealedCapture(layout, { rotated: true });
    } finally {
      fs.chmodSync(layout.ocDir, 0o755);
      fs.rmSync(layout.root, { recursive: true, force: true });
    }
  });

  await t.test(
    'world-writable capture root fails the trusted-root check before DB mutation',
    () => {
      const layout = setupLayout({ captureMode: 0o777 });
      try {
        const result = runDoctor(openclawBin, layout);
        const output = combinedOutput(result);
        assertNoPolicyLeak(output);
        assert.notEqual(result.status, 0);
        assert.match(output, /Pre-migration original state capture failed:/);
        assert.match(
          output,
          /Private SQLite staging root must be owned by the current user and not writable by other users/,
        );
        assert.match(output, /state-volume snapshot/);
        assert.equal(sealedManifests(layout.captureRoot).length, 0);
        assert.equal(readUserVersion(layout.dbPath), 21);
      } finally {
        fs.chmodSync(layout.ocDir, 0o755);
        fs.chmodSync(layout.captureRoot, 0o700);
        fs.rmSync(layout.root, { recursive: true, force: true });
      }
    },
  );
});
