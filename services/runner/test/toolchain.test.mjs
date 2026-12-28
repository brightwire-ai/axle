import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  assertPackageMirrors,
  mirrorBypassDecision,
  mirrorClass,
} from '../src/package-mirrors.mjs';

const BASE =
  'node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f';
const MIRRORS = [
  'registry.npmjs.org',
  'registry.yarnpkg.org',
  'pypi.org',
  'files.pythonhosted.org',
];

function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

test('the runner image base is a digest, including the build manifests', () => {
  const dockerfile = read('../Dockerfile');
  const arg = dockerfile.match(/^ARG NODE_IMAGE=(.+)$/m);
  assert.ok(arg, 'Dockerfile declares ARG NODE_IMAGE');
  assert.equal(arg[1], BASE);
  assert.match(arg[1], /@sha256:[0-9a-f]{64}$/);
  const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1]);
  assert.deepEqual(froms, [`\${NODE_IMAGE}`, `\${NODE_IMAGE}`]);
  assert.doesNotMatch(dockerfile, /node:24-bookworm-slim(?!@sha256:)/);
  for (const rel of ['../build.yaml', '../cloudbuild.yaml']) {
    const text = read(rel);
    assert.equal(text.includes(BASE), true, rel);
    assert.doesNotMatch(text, /node:24-bookworm-slim(?!@sha256:)/, rel);
  }
});

test('default public runner image excludes @anthropic-ai/claude-code and declares Apache-2.0 AND MIT license', () => {
  const dockerfile = read('../Dockerfile');
  assert.match(
    dockerfile,
    /org\.opencontainers\.image\.licenses="Apache-2\.0 AND MIT"/,
    'Dockerfile declares Apache-2.0 AND MIT license label',
  );
  assert.doesNotMatch(
    dockerfile,
    /@anthropic-ai\/claude-code/,
    'Dockerfile does not default to @anthropic-ai/claude-code',
  );
  assert.match(
    dockerfile,
    /^ARG CODER_NPM_PACKAGE=""$/m,
    'Dockerfile CODER_NPM_PACKAGE build arg is empty by default',
  );
  assert.match(
    dockerfile,
    /if \[ -n "\$\{CODER_NPM_PACKAGE\}" \]; then command -v claude >\/dev\/null; fi/,
    'Dockerfile verifies claude CLI only when CODER_NPM_PACKAGE is non-empty',
  );
  assert.doesNotMatch(
    dockerfile,
    /&&\s+command -v claude/,
    'Dockerfile does not require claude CLI unconditionally in default build',
  );

  const buildYaml = read('../build.yaml');
  assert.doesNotMatch(buildYaml, /@anthropic-ai\/claude-code/, '../build.yaml');
  assert.match(buildYaml, /^\s*CODER_NPM_PACKAGE:\s*""\s*$/m, '../build.yaml');
  const buildAbsentCheck =
    'if command -v claude >/dev/null 2>&1; then echo "claude must not ship in the default image" >&2; exit 1; fi';
  assert.equal(
    buildYaml.includes(buildAbsentCheck),
    true,
    '../build.yaml fails closed if claude is present',
  );
  assert.doesNotMatch(buildYaml, /^\s*!?\s*command -v claude/m, '../build.yaml');

  const cloudbuildYaml = read('../cloudbuild.yaml');
  assert.doesNotMatch(cloudbuildYaml, /@anthropic-ai\/claude-code/, '../cloudbuild.yaml');
  assert.match(cloudbuildYaml, /^\s*_CODER_NPM_PACKAGE:\s*""\s*$/m, '../cloudbuild.yaml');
  const cloudbuildVar = `\${_CODER_NPM_PACKAGE}`;
  const cloudbuildAbsentCheck = `if [ -n "${cloudbuildVar}" ]; then command -v claude >/dev/null; elif command -v claude >/dev/null 2>&1; then echo "claude must not ship in the default image" >&2; exit 1; fi`;
  assert.equal(
    cloudbuildYaml.includes(cloudbuildAbsentCheck),
    true,
    '../cloudbuild.yaml fails closed if claude is present when _CODER_NPM_PACKAGE is empty',
  );
  assert.doesNotMatch(cloudbuildYaml, /^\s*!?\s*command -v claude/m, '../cloudbuild.yaml');

  // Exercise both smoke assertions under POSIX `sh -ec` with a trailing command to prove `set -e`
  // actually aborts non-zero when a stub `claude` binary exists on PATH (not bypassed by `!`).
  const tmpBin = mkdtempSync(path.join(os.tmpdir(), 'axle-smoke-bin-'));
  const emptyBin = mkdtempSync(path.join(os.tmpdir(), 'axle-smoke-empty-'));
  try {
    const stubClaude = path.join(tmpBin, 'claude');
    writeFileSync(stubClaude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(stubClaude, 0o755);
    const expandedCloudbuild = cloudbuildAbsentCheck.replace(cloudbuildVar, '');
    for (const [label, snippet] of [
      ['build.yaml', buildAbsentCheck],
      ['cloudbuild.yaml', expandedCloudbuild],
    ]) {
      const failRun = spawnSync('sh', ['-ec', `${snippet}\necho continued`], {
        env: { PATH: `${tmpBin}:/usr/bin:/bin` },
        encoding: 'utf8',
      });
      assert.equal(failRun.status, 1, `${label} smoke must exit 1 when claude is on PATH`);
      assert.doesNotMatch(failRun.stdout, /continued/, `${label} smoke must not continue`);
      assert.match(failRun.stderr, /claude must not ship in the default image/);

      const okRun = spawnSync('sh', ['-ec', `${snippet}\necho continued`], {
        env: { PATH: `${emptyBin}:/usr/bin:/bin` },
        encoding: 'utf8',
      });
      assert.equal(okRun.status, 0, `${label} smoke must pass when claude is absent`);
      assert.match(okRun.stdout, /continued/);
    }
  } finally {
    rmSync(tmpBin, { recursive: true, force: true });
    rmSync(emptyBin, { recursive: true, force: true });
  }

  for (const rel of ['../build.yaml', '../cloudbuild.yaml']) {
    const text = read(rel);
    assert.match(text, /resolveCoderEngine\(\{\}\)\s*!==\s*\\?"openclaw\\?"/, rel);
    assert.match(text, /defaultCoderCommand\(\)/, rel);
    assert.match(text, /startsWith\(\\?"openclaw \\?"\)/, rel);
    assert.doesNotMatch(text, /resolveCoderEngine\(\{\}\)\s*!==\s*\\?"claude\\?"/, rel);
  }
});

test('runner.mjs checks the configured coder binary before cloning for llm tasks', () => {
  const runnerSrc = read('../src/runner.mjs');
  const assertIdx = runnerSrc.indexOf('assertCoderBinary(CODER_COMMAND');
  const cloneIdx = runnerSrc.indexOf('branchState = cloneAndBranch(c)');
  assert.ok(assertIdx > 0, 'runner.mjs calls assertCoderBinary');
  assert.ok(cloneIdx > assertIdx, 'assertCoderBinary runs before cloneAndBranch');
});

test('flag off does not treat a package host as a mirror bypass', () => {
  const decision = mirrorBypassDecision('registry.npmmirror.com', {
    enabled: false,
    mirrors: MIRRORS,
  });
  assert.equal(decision.deny, false);
  assert.equal(decision.reason, 'flag-off');
  const env = {
    NPM_CONFIG_REGISTRY: 'https://registry.npmmirror.com/',
    RUNNER_PACKAGE_MIRROR_ONLY: 'false',
  };
  assert.deepEqual(assertPackageMirrors(env), { denied: 0 });
});

test('flag on refuses a package registry that is not a configured mirror', () => {
  assert.equal(mirrorClass('registry.npmmirror.com'), 'npm');
  assert.equal(mirrorClass('github.com'), '');
  const allowed = mirrorBypassDecision('registry.npmjs.org', { enabled: true, mirrors: MIRRORS });
  assert.equal(allowed.deny, false);
  assert.equal(allowed.reason, 'mirror');
  const source = mirrorBypassDecision('github.com', { enabled: true, mirrors: MIRRORS });
  assert.equal(source.deny, false);
  assert.equal(source.reason, 'not-package');
  const denied = mirrorBypassDecision('registry.npmmirror.com', {
    enabled: true,
    mirrors: MIRRORS,
  });
  assert.equal(denied.deny, true);
  assert.equal(denied.reason, 'off-mirror');
  const env = {
    RUNNER_PACKAGE_MIRROR_ONLY: 'true',
    RUNNER_PACKAGE_MIRRORS: MIRRORS.join(','),
    NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/',
    YARN_REGISTRY: 'https://registry.yarnpkg.org',
    PIP_INDEX_URL: 'https://pypi.org/simple',
  };
  assert.deepEqual(assertPackageMirrors(env), { denied: 0 });
  assert.throws(
    () =>
      assertPackageMirrors({
        ...env,
        NPM_CONFIG_REGISTRY: 'https://registry.npmmirror.com/',
      }),
    (err) => err.code === 'mirror-bypass' && err.mirrorBypassDenied === 1,
  );
});
