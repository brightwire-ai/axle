// node --test health.test.mjs  (OPENCLAW_DIST=<openclaw dist, pristine or already patched>)
// Copies dist/models-auth-status-*.mjs into a temp dir, applies patch.py there (never the given dist),
// and runs the patched mapProvider with stubbed imports to check the per-profile `health` field.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const patchPy = path.join(here, 'patch.py');
const dist = process.env.OPENCLAW_DIST;
assert.ok(dist, 'OPENCLAW_DIST is required');
const MARKER = '/* axle auth-status-health */';

const source = fs
  .readdirSync(dist)
  .filter((n) => /^models-auth-status-.*\.mjs$/.test(n))
  .map((n) => path.join(dist, n))
  .filter((p) =>
    fs
      .readFileSync(p, 'utf8')
      .includes('function readModelAuthStatusFacts(snapshot, refresh, now) {'),
  );
assert.equal(
  source.length,
  1,
  'exactly one models-auth-status-*.mjs with readModelAuthStatusFacts',
);

function copyDist(transform = (s) => s) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-status-health-'));
  const file = path.join(dir, path.basename(source[0]));
  fs.writeFileSync(file, transform(fs.readFileSync(source[0], 'utf8')));
  return { dir, file };
}
const run = (dir, mode = 'apply') =>
  spawnSync('python3', [patchPy, '--dist', dir, '--mode', mode], { encoding: 'utf8' });

const fnSrc = (src, name) => {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  let depth = 0;
  const j = src.indexOf('{', src.indexOf(')', i));
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1);
  }
  throw new Error(`unterminated ${name}`);
};

const profileMapperSrc = (src) => {
  const anchor = 'profiles: prov.profiles.map((prof) => {';
  const i = src.indexOf(anchor);
  assert.ok(i >= 0, 'profiles.map callback');
  const start = i + 'profiles: prov.profiles.map('.length;
  let depth = 0;
  const j = src.indexOf('{', start);
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}' && --depth === 0) return src.slice(start, k + 1);
  }
  throw new Error('unterminated profiles.map callback');
};

// Free identifiers the profile mapper uses from its enclosing scope, stubbed to the minimum.
const STUBS = {
  buildExpiry: () => undefined,
  resolveAuthProfileMetadata: () => ({}),
  // usage-oauth-record calls this inside profiles.map. This eval does not load that module.
  axleProjectProfile: () => ({}),
};

function loadMapProvider(src) {
  const helper = src.includes(MARKER) ? fnSrc(src, 'axleProfileHealth') : '';
  const mapper = profileMapperSrc(src);
  const body = `
    ${helper}
    return function mapProvider(prov, cfg, store, configBoundProfileIds, externalProfileIds, localProfileIds, logoutProfileIds, includeProfileIdentity) {
      return {
        provider: prov.provider,
        profiles: prov.profiles.map(${mapper}),
      };
    };
  `;
  return new Function(...Object.keys(STUBS), body)(...Object.values(STUBS));
}

function callMap(mapProvider, usageStats) {
  const prov = {
    provider: 'xai',
    profiles: [
      { profileId: 'xai:default', type: 'oauth', status: 'ok' },
      { profileId: 'xai:other', type: 'oauth', status: 'ok' },
    ],
  };
  const store = {
    order: {},
    profiles: {
      'xai:default': {
        type: 'oauth',
        provider: 'xai',
        access: 'SECRET-ACCESS',
        refresh: 'SECRET-REFRESH',
      },
      'xai:other': { type: 'oauth', provider: 'xai' },
    },
    usageStats,
  };
  const empty = new Set();
  return mapProvider(prov, {}, store, empty, empty, empty, empty, true);
}

test('check passes on the pristine dist and apply adds the helper + profile spread once', () => {
  const { dir, file } = copyDist();
  const pristine = !fs.readFileSync(file, 'utf8').includes(MARKER);
  if (pristine) assert.equal(run(dir, 'check').status, 0, 'check on pristine copy');
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  const out = fs.readFileSync(file, 'utf8');
  assert.equal(out.split(MARKER).length - 1, 2, 'two hunks');
  assert.match(
    out,
    /Object\.assign\(profile, axleProfileHealth\(store\.usageStats\?\.\[prof\.profileId\]\)\);/,
  );
  const again = run(dir);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already applied/);
  assert.equal(fs.readFileSync(file, 'utf8'), out, 'idempotent');
});

test('a missing anchor fails loudly', () => {
  const { dir } = copyDist((s) =>
    s.replace(
      'if (logoutProfileIds.has(prof.profileId)) profile.logoutSupported = true;\n',
      '// removed\n',
    ),
  );
  for (const mode of ['check', 'apply']) {
    const r = run(dir, mode);
    if (r.stdout.includes('already applied')) return; // OPENCLAW_DIST was already patched; anchor test needs pristine input
    assert.notEqual(r.status, 0, mode);
    assert.match(r.stderr, /anchor count 0/);
  }
});

test('patched mapProvider reports health from usageStats; nothing secret, unset stays absent', () => {
  const { dir, file } = copyDist();
  assert.equal(run(dir).status, 0);
  const mapProvider = loadMapProvider(fs.readFileSync(file, 'utf8'));
  const now = Date.now();
  const out = callMap(mapProvider, {
    'xai:default': {
      cooldownUntil: now + 6e4,
      disabledUntil: now + 864e5,
      disabledReason: 'billing',
      lastUsed: now - 1000,
      errorCount: 3,
      axleCredentialStamp: 'oauth:1:2',
    },
  });
  const [a, b] = out.profiles;
  assert.deepEqual(a.health, {
    cooldownUntil: now + 6e4,
    disabledUntil: now + 864e5,
    disabledReason: 'billing',
  });
  assert.equal(a.logoutSupported, undefined);
  assert.equal(b.health, undefined, 'profile without usage state has no health');
  const text = JSON.stringify(out);
  assert.ok(!text.includes('SECRET'), 'no credential material');
  assert.ok(
    !text.includes('axleCredentialStamp') && !text.includes('errorCount'),
    'only the three health fields',
  );
  // Partial state: only a disable reason.
  const only = callMap(mapProvider, { 'xai:other': { disabledReason: 'auth_permanent' } });
  assert.deepEqual(only.profiles[1].health, { disabledReason: 'auth_permanent' });
  const authCool = callMap(mapProvider, {
    'xai:default': { cooldownUntil: now + 6e4, cooldownReason: 'auth', errorCount: 1 },
  });
  assert.equal(authCool.profiles[0].health.disabledReason, 'auth');
  assert.equal(authCool.profiles[0].health.cooldownUntil, now + 6e4);
  assert.ok(!JSON.stringify(authCool).includes('cooldownReason'));
  const authPast = callMap(mapProvider, {
    'xai:default': { cooldownUntil: now - 1, cooldownReason: 'auth' },
  });
  assert.equal(authPast.profiles[0].health.disabledReason, undefined);
  const rate = callMap(mapProvider, {
    'xai:default': { cooldownUntil: now + 6e4, cooldownReason: 'rate_limit' },
  });
  assert.equal(rate.profiles[0].health.disabledReason, undefined);
  const billingWins = callMap(mapProvider, {
    'xai:default': { cooldownUntil: now + 6e4, cooldownReason: 'auth', disabledReason: 'billing' },
  });
  assert.equal(billingWins.profiles[0].health.disabledReason, 'billing');
  // Garbage values are dropped.
  const junk = callMap(mapProvider, {
    'xai:default': { cooldownUntil: 'soon', disabledUntil: NaN, disabledReason: '' },
  });
  assert.equal(junk.profiles[0].health, undefined);
  assert.equal(callMap(mapProvider, undefined).profiles[0].health, undefined);
});

test('unpatched mapProvider (control) has no health field', () => {
  const src = fs.readFileSync(source[0], 'utf8');
  if (src.includes(MARKER)) return;
  const out = callMap(loadMapProvider(src), { 'xai:default': { cooldownUntil: Date.now() + 6e4 } });
  assert.equal(out.profiles[0].health, undefined);
});
