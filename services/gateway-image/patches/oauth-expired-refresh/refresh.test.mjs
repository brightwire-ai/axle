// node --test refresh.test.mjs  (OPENCLAW_DIST=<openclaw dist, pristine or already patched>)
// Unit-tests the refresh gate, and applies patch.py to a copy of embedded-agent-*.mjs
// (the given dist is never written).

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
assert.ok(dist, 'OPENCLAW_DIST is required');
const MARKER = '/* axle oauth-expired-refresh */';

const gateUrl = pathToFileURL(path.join(here, 'axle-oauth-expired-refresh.mjs')).href;
const { shouldForceOAuthRefresh, createForcedRefreshGate, FORCED_REFRESH_INTERVAL_MS } =
  await import(gateUrl);

const EXPIRED = '401: Your authentication token has expired. Please try refreshing it.';
const INVALIDATED = '401: Encountered invalidated oauth token for user, failing request';

test('expired-token 401 and invalidated oauth token are refreshable; a revoked refresh token is not', () => {
  assert.equal(shouldForceOAuthRefresh(EXPIRED), true);
  assert.equal(shouldForceOAuthRefresh('HTTP 401 access token has expired'), true);
  assert.equal(shouldForceOAuthRefresh('401 token has expired'), true);
  assert.equal(shouldForceOAuthRefresh(INVALIDATED), true);
  assert.equal(shouldForceOAuthRefresh('401 refresh token has been revoked'), false);
  assert.equal(shouldForceOAuthRefresh('401 refresh token was invalidated'), false);
  assert.equal(shouldForceOAuthRefresh('401 the oauth token was invalidated'), false);
  assert.equal(shouldForceOAuthRefresh('403 authentication token has expired'), false);
  assert.equal(shouldForceOAuthRefresh('401 unauthorized'), false);
  assert.equal(shouldForceOAuthRefresh('401 session expired'), false);
  assert.equal(shouldForceOAuthRefresh(''), false);
});

test('one in-flight refresh per profile, then one per 10 minutes', async () => {
  let now = 1_000_000;
  const gate = createForcedRefreshGate({ now: () => now });
  let calls = 0;
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const task = () => {
    calls += 1;
    return blocked.then(() => ({ apiKey: 'ACCESS-TOKEN-SHOULD-NOT-LEAK' }));
  };
  const first = gate.run('openai:default', task);
  const second = gate.run('openai:default', task);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 'ok');
  assert.equal(b.status, 'ok');
  assert.equal(a.value.apiKey, b.value.apiKey);
  assert.equal(calls, 1, 'the joined caller does not start a second refresh');
  const skipped = await gate.run('openai:default', task);
  assert.deepEqual(skipped, { status: 'skipped', reason: 'interval' });
  assert.equal(calls, 1);
  now += FORCED_REFRESH_INTERVAL_MS;
  const again = await gate.run('openai:default', task);
  assert.equal(again.status, 'ok');
  assert.equal(calls, 2);
  const other = await gate.run('openai:other', async () => 'other');
  assert.equal(other.status, 'ok');
});

test('a failing refresh is one failure and does not throw or echo the error', async () => {
  const gate = createForcedRefreshGate({ now: () => 0 });
  const outcome = await gate.run('openai:default', async () => {
    throw new Error('refresh failed for token ACCESS-TOKEN-SHOULD-NOT-LEAK');
  });
  assert.deepEqual(outcome, { status: 'failed' });
  assert.equal(JSON.stringify(outcome).includes('ACCESS-TOKEN'), false);
  const skipped = await gate.run('openai:default', async () => 'nope');
  assert.equal(skipped.reason, 'interval');
});

function copyDist() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-expired-refresh-'));
  const names = fs
    .readdirSync(dist)
    .filter((n) => /^(embedded-agent|oauth|profiles)-.*\.mjs$/.test(n));
  assert.ok(
    names.some((n) => n.startsWith('embedded-agent-')),
    'embedded-agent module',
  );
  assert.ok(
    names.some((n) => n.startsWith('oauth-')),
    'oauth module',
  );
  assert.ok(
    names.some((n) => n.startsWith('profiles-')),
    'profiles module',
  );
  for (const name of names) fs.copyFileSync(path.join(dist, name), path.join(dir, name));
  return dir;
}
const run = (dir, mode = 'apply') =>
  spawnSync('python3', [patchPy, '--dist', dir, '--mode', mode], { encoding: 'utf8' });

function findEmbeddedAgent(dir) {
  const hit = fs
    .readdirSync(dir)
    .find(
      (n) =>
        n.startsWith('embedded-agent-') &&
        fs
          .readFileSync(path.join(dir, n), 'utf8')
          .includes('const maybeRefreshRuntimeAuthForAuthError'),
    );
  assert.ok(hit, 'embedded-agent module with maybeRefreshRuntimeAuthForAuthError');
  return path.join(dir, hit);
}

test('check passes on a pristine copy and apply installs the hook once', () => {
  const dir = copyDist();
  const file = findEmbeddedAgent(dir);
  const pristine = !fs.readFileSync(file, 'utf8').includes(MARKER);
  if (pristine) assert.equal(run(dir, 'check').status, 0, 'check on pristine copy');
  const applied = run(dir);
  assert.equal(applied.status, 0, applied.stderr);
  const out = fs.readFileSync(file, 'utf8');
  assert.ok(out.includes(MARKER));
  assert.match(out, /forceRefresh: true/);
  assert.match(
    out,
    /axleUpsertAuthProfileWithLock\(\{ profileId, credential: merged, agentDir: params\.agentDir \}\)/,
  );
  assert.match(out, /savedProfile\?\.type === "oauth"/);
  assert.match(out, /axleShouldForceOAuthRefresh\(errorText\)/);
  assert.match(out, /axleResolveApiKeyForProfile/);
  assert.match(out, /from "\.\/profiles-/);
  const hook = out.slice(
    out.indexOf('const maybeRefreshRuntimeAuthForAuthError'),
    out.indexOf('return {\n\t\tapplyAuthProfileCandidate'),
  );
  assert.match(hook, /if \(!retried && axleShouldForceOAuthRefresh\(errorText\)\)/);
  assert.match(hook, /typeof cred\.refresh === "string" && cred\.refresh\.trim\(\)/);
  assert.equal(hook.split('reason: "auth_permanent"').length - 1, 1);
  const failedAt = hook.indexOf('outcome.status === "failed"');
  const reasonAt = hook.indexOf('reason: "auth_permanent"');
  assert.ok(
    failedAt >= 0 && reasonAt > failedAt,
    'auth_permanent is only the failed-refresh branch',
  );
  assert.ok(
    hook.indexOf('return true;') < failedAt,
    'a persisted refresh retries once and does not mark auth_permanent',
  );
  assert.doesNotMatch(hook, /ACCESS-TOKEN|refresh_token=|sk-|eyJ/);
  assert.match(hook, /oauth access token refreshed after 401; retrying once/);
  assert.doesNotMatch(hook, /\$\{(?:errorText|outcome\.value|cred\.refresh|resolved\.credential)/);
  assert.ok(fs.existsSync(path.join(dir, 'axle-oauth-expired-refresh.mjs')));
  const again = run(dir);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already applied/);
  assert.equal(fs.readFileSync(file, 'utf8'), out, 'idempotent');
  const checked = spawnSync('node', ['--check', file], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  const moduleChecked = spawnSync(
    'node',
    ['--check', path.join(dir, 'axle-oauth-expired-refresh.mjs')],
    { encoding: 'utf8' },
  );
  assert.equal(moduleChecked.status, 0, moduleChecked.stderr);
});

test('a missing anchor fails loudly', () => {
  const dir = copyDist();
  const file = findEmbeddedAgent(dir);
  if (fs.readFileSync(file, 'utf8').includes(MARKER)) return;
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, 'utf8')
      .replace(
        'const maybeRefreshRuntimeAuthForAuthError = async (errorText, retried) => {\n',
        'const maybeRefreshRuntimeAuthForAuthError = async (errorText) => {\n',
      ),
  );
  const r = run(dir, 'check');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /anchor count 0|anchor not found|ERROR/);
});
