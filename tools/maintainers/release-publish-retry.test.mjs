import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);
const SCRIPT = join(ROOT, '.github/scripts/release_publish.sh');
const DIGEST = `sha256:${'a'.repeat(64)}`;
const BUNDLE = `sha256:${'b'.repeat(64)}`;

function setupMockEnv(work, { failVerifyCount }) {
  const bin = join(work, 'bin');
  const frags = join(work, 'frags');
  const runnerTemp = join(work, 'runner-temp');
  const state = join(work, 'verify-count');
  const summary = join(work, 'summary.txt');

  spawnSync('mkdir', ['-p', bin, frags, runnerTemp]);
  writeFileSync(state, '0');
  writeFileSync(
    join(frags, 'chart-demo.json'),
    JSON.stringify({
      kind: 'charts',
      entry: {
        name: 'axle-hub',
        version: '0.0.0-dev.20261208120000',
        repository: 'example.test/org/axle/charts/axle-hub',
        digest: DIGEST,
        commit: '1'.repeat(40),
        signature: `example.test/org/axle/charts/axle-hub@${BUNDLE}`,
      },
    }),
  );

  const mkExec = (name, body) => {
    const p = join(bin, name);
    writeFileSync(p, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(p, 0o755);
  };

  mkExec(
    'crane',
    `
case "$1" in
  auth) exit 0 ;;
  digest)
    if [[ "$2" == *":main" ]]; then echo "MANIFEST_UNKNOWN" >&2; exit 1; fi
    echo "${DIGEST}"
    ;;
  tag) exit 0 ;;
  *) exit 0 ;;
esac
`,
  );

  mkExec('oras', 'exit 0');

  mkExec(
    'cosign',
    `
case "$1" in
  sign) echo "Signing artifact..."; exit 0 ;;
  verify)
    n=$(cat "${state}")
    n=$((n + 1))
    echo "$n" > "${state}"
    if [ "$n" -le "${failVerifyCount}" ]; then
      echo "Error: no signatures found" >&2
      exit 10
    fi
    echo "verified"
    exit 0
    ;;
  *) exit 0 ;;
esac
`,
  );

  return {
    frags,
    state,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      DIST: 'example.test/org/axle',
      KEY: 'test-key',
      VERSION: '0.0.0-dev.20261208120000',
      RUNNER_TEMP: runnerTemp,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_SHA: '1'.repeat(40),
      GITHUB_REPOSITORY: 'example-org/axle',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_WORKFLOW_REF: 'example-org/axle/.github/workflows/publish-charts.yml@refs/heads/main',
      GITHUB_RUN_ID: '42',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_SERVER_URL: 'https://github.com',
      VERIFY_ATTEMPTS: '3',
      VERIFY_DELAY: '0',
    },
  };
}

test('release_publish.sh retries transient cosign verify failures (#1699)', () => {
  const work = mkdtempSync(join(tmpdir(), 'axle-rel-retry-'));
  try {
    const { frags, state, env } = setupMockEnv(work, { failVerifyCount: 1 });
    const res = spawnSync('bash', [SCRIPT, frags], { env, encoding: 'utf8' });
    assert.equal(res.status, 0, `expected retry recovery, got stderr: ${res.stderr}`);
    assert.equal(readFileSync(state, 'utf8').trim(), '2');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('release_publish.sh emits ref and digest on persistent cosign verify failure (#1699)', () => {
  const work = mkdtempSync(join(tmpdir(), 'axle-rel-fail-'));
  try {
    const { frags, state, env } = setupMockEnv(work, { failVerifyCount: 99 });
    const res = spawnSync('bash', [SCRIPT, frags], { env, encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.equal(readFileSync(state, 'utf8').trim(), '3');
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.match(combined, new RegExp(`::error::cosign verify failed for .*${DIGEST}`));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
