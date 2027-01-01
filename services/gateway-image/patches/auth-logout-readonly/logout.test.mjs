// node --test logout.test.mjs  (OPENCLAW_DIST=<openclaw dist, pristine or already patched>)
// Copies auth-logout-*.mjs and models-auth-order-*.mjs into a temp dir, applies patch.py there
// (never the given dist), node --check's the result, and runs the two inserted predicates.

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
const LOGOUT_MARKER = '/* axle auth-logout-readonly */';
const ORDER_MARKER = '/* axle auth-order-omit */';

function one(re, must) {
  const hits = fs
    .readdirSync(dist)
    .filter((n) => re.test(n))
    .map((n) => path.join(dist, n))
    .filter((p) => fs.readFileSync(p, 'utf8').includes(must));
  assert.equal(hits.length, 1, `exactly one ${re}`);
  return hits[0];
}

const logoutSrc = one(/^auth-logout-.*\.mjs$/, 'async function removeModelAuthCredentials(params)');
const orderSrc = one(
  /^models-auth-order-.*\.mjs$/,
  'const modelsAuthOrderHandlers = { "models.authOrderSet":',
);

function copyDist(transformLogout = (s) => s, transformOrder = (s) => s) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-logout-readonly-'));
  const logout = path.join(dir, path.basename(logoutSrc));
  const order = path.join(dir, path.basename(orderSrc));
  fs.writeFileSync(logout, transformLogout(fs.readFileSync(logoutSrc, 'utf8')));
  fs.writeFileSync(order, transformOrder(fs.readFileSync(orderSrc, 'utf8')));
  return { dir, logout, order };
}

const run = (dir, mode = 'apply') =>
  spawnSync('python3', [patchPy, '--dist', dir, '--mode', mode], { encoding: 'utf8' });

function fnSrc(src, name) {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  let depth = 0;
  const j = src.indexOf('{', src.indexOf(')', i));
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function loadFn(src, name) {
  const body = `${fnSrc(src, name)}\nreturn ${name};`;
  return new Function(body)();
}

const READONLY = { OPENCLAW_CONFIG_READONLY: '1' };
const NIX = { OPENCLAW_NIX_MODE: '1' };
const ID = 'openai:ada@example.com';
const OTHER = 'openai:other@example.com';

test('check, apply, idempotence, and node --check', () => {
  const { dir, logout, order } = copyDist();
  const pristine = !fs.readFileSync(logout, 'utf8').includes(LOGOUT_MARKER);
  const checked = run(dir, 'check');
  assert.equal(checked.status, 0, checked.stderr);
  if (pristine) assert.match(checked.stdout, /anchor ok/);
  const applied = run(dir);
  assert.equal(applied.status, 0, applied.stderr);
  const logoutOut = fs.readFileSync(logout, 'utf8');
  const orderOut = fs.readFileSync(order, 'utf8');
  assert.equal(logoutOut.includes(LOGOUT_MARKER), true);
  assert.equal(orderOut.includes(ORDER_MARKER), true);
  assert.equal(orderOut.includes('must include every available profile'), false);
  const before = logoutOut.indexOf('const beforeRemove = async (profileIds, scopes = [])');
  const write = logoutOut.indexOf(
    'await updateConfig(async (current, { runtimeConfig }) => {',
    before,
  );
  const between = logoutOut.slice(before, write);
  assert.match(
    between,
    /axleAuthLogoutSkipsConfigWrite\(process\.env, params\.cfg, profileIds, apiKeyProvider\)/,
  );
  for (const file of [logout, order]) {
    const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
  const again = run(dir);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already applied/);
  assert.equal(fs.readFileSync(logout, 'utf8'), logoutOut);
  assert.equal(fs.readFileSync(order, 'utf8'), orderOut);
});

test('a missing anchor fails loudly', () => {
  const { dir } = copyDist((s) =>
    s.replace(
      '\tconst beforeRemove = async (profileIds, scopes = []) => {\n\t\tawait updateConfig(async (current, { runtimeConfig }) => {',
      '\tconst beforeRemove = async (profileIds, scopes = []) => {\n\t\tawait updateConfig(async (current) => {',
    ),
  );
  for (const mode of ['check', 'apply']) {
    const r = run(dir, mode);
    if (r.stdout.includes('already applied')) return;
    assert.notEqual(r.status, 0, mode);
    assert.match(r.stderr, /anchor count 0/);
  }
});

test('read-only logout skips the config write only when the profile is not referenced', () => {
  const { dir, logout } = copyDist();
  assert.equal(run(dir).status, 0);
  const skip = loadFn(fs.readFileSync(logout, 'utf8'), 'axleAuthLogoutSkipsConfigWrite');
  const beforeRemove = (env, cfg, profileIds, apiKeyProvider) => {
    let wrote = false;
    const runOne = async () => {
      if (skip(env, cfg, profileIds, apiKeyProvider)) return;
      wrote = true;
      if (env && (env.OPENCLAW_CONFIG_READONLY === '1' || env.OPENCLAW_NIX_MODE === '1')) {
        const err = new Error(
          'Config is externally managed (`OPENCLAW_CONFIG_READONLY=1`), so OpenClaw treats openclaw.json as immutable.',
        );
        err.name = 'ConfigReadOnlyError';
        err.code = 'OPENCLAW_CONFIG_READONLY';
        throw err;
      }
    };
    return runOne().then(
      () => ({ wrote, thrown: null }),
      (thrown) => ({ wrote, thrown }),
    );
  };

  const unreferenced = {};
  return Promise.all([
    beforeRemove(READONLY, unreferenced, [ID], undefined).then((r) => {
      assert.equal(r.wrote, false, 'no config reference: write skipped');
      assert.equal(r.thrown, null);
    }),
    beforeRemove(
      READONLY,
      { auth: { profiles: { [ID]: { provider: 'openai', mode: 'oauth' } } } },
      [ID],
      undefined,
    ).then((r) => {
      assert.equal(r.wrote, true);
      assert.equal(r.thrown?.name, 'ConfigReadOnlyError');
    }),
    beforeRemove(READONLY, { auth: { order: { openai: [OTHER, ID] } } }, [ID], undefined).then(
      (r) => {
        assert.equal(r.wrote, true, 'order pin still writes');
        assert.equal(r.thrown?.code, 'OPENCLAW_CONFIG_READONLY');
      },
    ),
    beforeRemove(
      READONLY,
      { models: { providers: { openai: { apiKey: ID } } } },
      [ID],
      undefined,
    ).then((r) => {
      assert.equal(r.wrote, true, 'apiKey equal to the profile id still writes');
    }),
    beforeRemove(
      READONLY,
      {
        models: { providers: { openai: { apiKey: 'not-the-profile-id' } } },
        auth: { profiles: { [OTHER]: {} } },
      },
      [ID],
      undefined,
    ).then((r) => {
      assert.equal(
        r.wrote,
        false,
        'a different profile and a literal key that is not this id do not force a write',
      );
    }),
    beforeRemove(READONLY, unreferenced, [ID], 'openai').then((r) => {
      assert.equal(
        r.wrote,
        true,
        'api-key removal can strip a literal provider key, so it still writes',
      );
      assert.equal(r.thrown?.name, 'ConfigReadOnlyError');
    }),
    beforeRemove({}, unreferenced, [ID], undefined).then((r) => {
      assert.equal(r.wrote, true, 'writable config keeps the updateConfig call');
      assert.equal(r.thrown, null);
    }),
    beforeRemove(NIX, unreferenced, [ID], undefined).then((r) => {
      assert.equal(r.wrote, false, 'nix mode is read-only too, and a no-op write is skipped');
    }),
    beforeRemove(NIX, { auth: { order: { openai: [ID] } } }, [ID], undefined).then((r) => {
      assert.equal(r.thrown?.name, 'ConfigReadOnlyError');
    }),
    beforeRemove(READONLY, unreferenced, [], undefined).then((r) => {
      assert.equal(r.wrote, true, 'an empty id list does not skip');
    }),
    beforeRemove(READONLY, null, [ID], undefined).then((r) => {
      assert.equal(r.wrote, true, 'missing config does not skip');
    }),
    beforeRemove(READONLY, { auth: { order: { openai: 'not-a-list' } } }, [ID], undefined).then(
      (r) => {
        assert.equal(r.wrote, false);
        assert.equal(r.thrown, null);
      },
    ),
  ]);
});

test('authOrderSet accepts an order that omits profiles and still refuses an empty list', () => {
  const { dir, order } = copyDist();
  assert.equal(run(dir).status, 0);
  const omission = loadFn(fs.readFileSync(order, 'utf8'), 'axleAuthOrderOmissionError');
  assert.equal(omission([ID], 2), null, 'omitting a profile is allowed');
  assert.equal(omission([ID, OTHER], 2), null);
  assert.equal(omission(null, 2), null, 'null still means clear the store order');
  assert.equal(omission(undefined, 2), null);
  assert.equal(omission([], 0), null, 'nothing saved: empty matches the old length check');
  assert.equal(omission([], 2), 'profileIds must name the profiles to try');
  const src = fs.readFileSync(orderSrc, 'utf8');
  if (!src.includes(ORDER_MARKER))
    assert.match(src, /profileIds must include every available profile/);
});
