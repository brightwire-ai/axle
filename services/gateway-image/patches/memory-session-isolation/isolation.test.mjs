/**
 * Applies the memory session-search patch to a copy of OPENCLAW_DIST.
 * The read-only dist is not modified. AXLE_ISOLATION_FIXTURE overrides the
 * fixture path. AXLE_MIRROR_PLUGIN is forwarded when set.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const sourceDist = process.env.OPENCLAW_DIST ?? '';
const fixture =
  process.env.AXLE_ISOLATION_FIXTURE || join(repoRoot, 'tools/isolation/five-user-isolation.mjs');
const register = join(repoRoot, 'tools/isolation/register.mjs');
const patch = fileURLToPath(new URL('./patch.py', import.meta.url));

function runFixture(dist, expectMode, flag) {
  const env = { ...process.env, OPENCLAW_DIST: dist, AXLE_ISOLATION_EXPECT: expectMode };
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST')) delete env[key];
  if (flag) env.AXLE_MEMORY_SESSION_ISOLATION = '1';
  else delete env.AXLE_MEMORY_SESSION_ISOLATION;
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--import', register, '--test', fixture],
    {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 90_000,
    },
  );
  return result;
}

function reportOf(result) {
  const line = result.stdout
    .split('\n')
    .map((entry) => entry.replace(/^# /, ''))
    .find((entry) => entry.startsWith('FIVE_USER_ISOLATION_REPORT '));
  assert.ok(line, `missing report\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(line.slice('FIVE_USER_ISOLATION_REPORT '.length));
}

test('unpatched dist leaks; patched flag keeps the boundary and the default', {
  timeout: 180_000,
}, () => {
  assert.ok(sourceDist, 'OPENCLAW_DIST is required');
  const copy = mkdtempSync(join(tmpdir(), 'axle-iso-dist-'));
  const copied = join(copy, 'dist');
  try {
    const cp = spawnSync('cp', ['-cR', sourceDist, copied], { encoding: 'utf8' });
    if (cp.status !== 0) {
      const fallback = spawnSync('cp', ['-R', sourceDist, copied], { encoding: 'utf8' });
      assert.equal(fallback.status, 0, fallback.stderr);
    }
    const writable = spawnSync('chmod', ['-R', 'u+w', copy], { encoding: 'utf8' });
    assert.equal(writable.status, 0, writable.stderr);
    const baseline = runFixture(sourceDist, 'baseline', false);
    assert.equal(baseline.status, 0, `${baseline.stdout}\n${baseline.stderr}`);
    const baselineReport = reportOf(baseline);
    assert.equal(baselineReport.isolationFlag, 'off');
    assert.equal(baselineReport.memory.patched, false);
    assert.equal(baselineReport.memory.primaryCrossUser.length, 8);

    const check = spawnSync('python3', [patch, '--dist', copied, '--mode', 'check'], {
      encoding: 'utf8',
    });
    assert.equal(check.status, 0, check.stderr);
    const apply = spawnSync('python3', [patch, '--dist', copied, '--mode', 'apply'], {
      encoding: 'utf8',
    });
    assert.equal(apply.status, 0, apply.stderr);
    const again = spawnSync('python3', [patch, '--dist', copied, '--mode', 'check'], {
      encoding: 'utf8',
    });
    assert.equal(again.status, 0, again.stderr);

    const preserved = runFixture(copied, 'baseline', false);
    assert.equal(preserved.status, 0, `${preserved.stdout}\n${preserved.stderr}`);
    const preservedReport = reportOf(preserved);
    assert.equal(preservedReport.isolationFlag, 'off');
    assert.equal(preservedReport.memory.patched, true);
    assert.equal(preservedReport.memory.primaryCrossUser.length, 8);
    assert.equal(
      preservedReport.memory.runtimeFilter.startsWith('session-search-visibility-'),
      true,
    );

    const enforced = runFixture(copied, 'enforced', true);
    assert.equal(enforced.status, 0, `${enforced.stdout}\n${enforced.stderr}`);
    const enforcedReport = reportOf(enforced);
    assert.equal(enforcedReport.isolationFlag, 'AXLE_MEMORY_SESSION_ISOLATION=1');
    assert.equal(enforcedReport.memory.patched, true);
    assert.equal(enforcedReport.memory.runtimeModule, 'axle-memory-session-isolation.mjs');
    assert.deepEqual(enforcedReport.memory.primaryCrossUser, []);
    assert.equal(enforcedReport.memory.checkerAdmitted.length, 8);
    console.log(
      'SESSION_ISOLATION_PROOF ' +
        JSON.stringify({
          baseline_cross_user_admissions: baselineReport.memory.primaryCrossUser.length,
          flag_off_cross_user_admissions: preservedReport.memory.primaryCrossUser.length,
          enforced_cross_user_admissions: enforcedReport.memory.primaryCrossUser.length,
          generic_history_cross_user_admissions: enforcedReport.memory.checkerAdmitted.length,
          memory_file_person_boundary: 'unproven',
          proof_class:
            'five synthetic users; seeded native participants and mocked Graph, no human sign-in',
        }),
    );
  } finally {
    spawnSync('chmod', ['-R', 'u+w', copy], { encoding: 'utf8' });
    rmSync(copy, { recursive: true, force: true });
  }
});
