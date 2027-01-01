/**
 * Applies the session-tool participant patch to a copy of OPENCLAW_DIST.
 * The read-only dist is not modified. AXLE_SESSION_TOOL_FIXTURE overrides
 * the fixture path.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const fixture =
  process.env.AXLE_SESSION_TOOL_FIXTURE ||
  join(repoRoot, 'tools/isolation/five-user-session-tools.mjs');
const register = join(repoRoot, 'tools/isolation/register.mjs');
const patch = fileURLToPath(new URL('./patch.py', import.meta.url));
const unitTest = fileURLToPath(new URL('./unit.test.mjs', import.meta.url));
const PATCH_MODULE = 'axle-session-tool-isolation.mjs';

function distLooksPatched(dist) {
  return existsSync(join(dist, PATCH_MODULE));
}

function packPristineDist() {
  const packRoot = mkdtempSync(join(tmpdir(), 'axle-session-tool-pristine-'));
  const packed = spawnSync('npm', ['pack', 'openclaw@2026.10.35'], {
    cwd: packRoot,
    encoding: 'utf8',
  });
  assert.equal(packed.status, 0, packed.stderr || packed.stdout);
  const tgz = readdirSync(packRoot).find((name) => name.endsWith('.tgz'));
  assert.ok(tgz, 'npm pack did not produce a tarball');
  const untar = spawnSync('tar', ['xzf', tgz], { cwd: packRoot, encoding: 'utf8' });
  assert.equal(untar.status, 0, untar.stderr || untar.stdout);
  const extracted = join(packRoot, 'package', 'dist');
  assert.equal(existsSync(extracted), true);
  return extracted;
}

function resolveUnpatchedDist() {
  for (const candidate of [process.env.OPENCLAW_DIST_PRISTINE, process.env.OPENCLAW_DIST]) {
    if (candidate && existsSync(candidate) && !distLooksPatched(candidate)) return candidate;
  }
  return packPristineDist();
}

const sourceDist = resolveUnpatchedDist();

test('standalone unit matrix enforces machine-only main handoff boundary (#2677)', () => {
  // A nested runner that inherits NODE_TEST_CONTEXT exits 0 without reporting failures.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST')) delete env[key];
  const res = spawnSync(process.execPath, ['--test', unitTest], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
});

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function pinned(dist) {
  const helpers = readdirSync(dist).find(
    (name) => name.startsWith('sessions-helpers-') && name.endsWith('.mjs'),
  );
  const tools = readdirSync(dist).find(
    (name) => name.startsWith('openclaw-tools-') && name.endsWith('.mjs'),
  );
  assert.ok(helpers && tools, 'pinned session tool files missing');
  return {
    helpers,
    tools,
    digest: `${sha256(join(dist, helpers))} ${sha256(join(dist, tools))}`,
  };
}

function runFixture(dist, expectMode) {
  const env = { ...process.env, OPENCLAW_DIST: dist, AXLE_SESSION_TOOL_EXPECT: expectMode };
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST')) delete env[key];
  if (expectMode === 'enforced') env.AXLE_SESSION_TOOL_ISOLATION = '1';
  else delete env.AXLE_SESSION_TOOL_ISOLATION;
  delete env.AXLE_MEMORY_SESSION_ISOLATION;
  return spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--import', register, '--test', fixture],
    {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 240_000,
    },
  );
}

function reportOf(result) {
  const line = result.stdout
    .split('\n')
    .map((entry) => entry.replace(/^# /, ''))
    .find((entry) => entry.startsWith('SESSION_TOOL_ISOLATION_REPORT '));
  assert.ok(line, `missing report\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(line.slice('SESSION_TOOL_ISOLATION_REPORT '.length));
}

test('session tool flag is off by default and on only for the patched copy', {
  timeout: 560_000,
}, () => {
  assert.ok(sourceDist, 'an unpatched OpenClaw dist is required');
  const before = pinned(sourceDist);
  assert.equal(existsSync(join(sourceDist, PATCH_MODULE)), false);
  const copy = mkdtempSync(join(tmpdir(), 'axle-session-tool-dist-'));
  const copied = join(copy, 'dist');
  try {
    const cp = spawnSync('cp', ['-cRL', sourceDist, copied], { encoding: 'utf8' });
    if (cp.status !== 0) {
      const fallback = spawnSync('cp', ['-RL', sourceDist, copied], { encoding: 'utf8' });
      assert.equal(fallback.status, 0, fallback.stderr);
    }
    const sourcePkg = join(dirname(sourceDist), 'package.json');
    if (existsSync(sourcePkg)) cpSync(sourcePkg, join(copy, 'package.json'));
    const writable = spawnSync('chmod', ['-R', 'u+w', copy], { encoding: 'utf8' });
    assert.equal(writable.status, 0, writable.stderr);
    const links = spawnSync('find', [copied, '-type', 'l'], { encoding: 'utf8' });
    assert.equal(links.status, 0, links.stderr);
    assert.equal(links.stdout.trim(), '');
    assert.ok(realpathSync(copied).startsWith(realpathSync(copy)));

    const check = spawnSync('python3', [patch, '--dist', copied, '--mode', 'check'], {
      encoding: 'utf8',
    });
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
    const apply = spawnSync('python3', [patch, '--dist', copied, '--mode', 'apply'], {
      encoding: 'utf8',
    });
    assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
    const again = spawnSync('python3', [patch, '--dist', copied, '--mode', 'check'], {
      encoding: 'utf8',
    });
    assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
    assert.equal(existsSync(join(copied, 'axle-session-tool-isolation.mjs')), true);

    const preserved = runFixture(copied, 'baseline');
    assert.equal(preserved.status, 0, `${preserved.stdout}\n${preserved.stderr}`);
    const preservedReport = reportOf(preserved);
    assert.equal(preservedReport.sessionToolFlag, 'off');
    assert.equal(preservedReport.historySamePersonaReads, 8);
    assert.equal(preservedReport.historyCrossPersonaReads, 0);
    assert.equal(preservedReport.directGuardAllowsCrossUser, true);
    assert.equal(preservedReport.visibility, 'all');
    assert.equal(preservedReport.memoryFile.boundary, 'unproven');
    assert.equal(preservedReport.wholeGate, 'NO-GO');

    const enforced = runFixture(copied, 'enforced');
    assert.equal(enforced.status, 0, `${enforced.stdout}\n${enforced.stderr}`);
    const enforcedReport = reportOf(enforced);
    assert.equal(enforcedReport.sessionToolFlag, 'AXLE_SESSION_TOOL_ISOLATION=1');
    assert.equal(enforcedReport.historySamePersonaReads, 0);
    assert.equal(enforcedReport.sendSamePersonaPosts, 0);
    assert.equal(enforcedReport.ownHistoryReads, 5);
    assert.equal(enforcedReport.ownSendPosts, 5);
    assert.equal(enforcedReport.machine.spawnedPosts, 1);
    assert.equal(enforcedReport.machine.a2aOnHumanPosts, 0);
    assert.equal(enforcedReport.memoryFile.boundary, 'unproven');
    assert.equal(enforcedReport.wholeGate, 'NO-GO');
    console.log(
      'SESSION_TOOL_ISOLATION_PROOF ' +
        JSON.stringify({
          flag_off_same_persona_history_reads: preservedReport.historySamePersonaReads,
          flag_on_same_persona_history_reads: enforcedReport.historySamePersonaReads,
          flag_on_same_persona_send_posts: enforcedReport.sendSamePersonaPosts,
          own_history_reads: enforcedReport.ownHistoryReads,
          memory_file_person_boundary: 'unproven',
          whole_gate: 'NO-GO',
          proof_class:
            'five synthetic users; native session tools and mocked gateway, no human sign-in',
        }),
    );
  } finally {
    spawnSync('chmod', ['-R', 'u+w', copy], { encoding: 'utf8' });
    rmSync(copy, { recursive: true, force: true });
  }
  assert.equal(pinned(sourceDist).digest, before.digest);
  assert.equal(existsSync(join(sourceDist, PATCH_MODULE)), false);
});
