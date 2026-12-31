// Independent reviewer verification uses the existing read-only pull routes.
// An isolated exact-head rerun is not offered: the coding runner Job keeps
// outbound HTTPS and coding claims mint repository write credentials.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runnerGithubPermissions } from '../src/runners.js';
import { scopesForRole } from '../src/scopes.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function readRepo(rel) {
  return readFileSync(join(repoRoot, rel), 'utf8');
}

test('reviewer persona holds repos:read and the supported pull read routes stay registered', () => {
  assert.ok(scopesForRole('reviewer').includes('repos:read'));
  const app = readRepo('services/control-api/src/app.js');
  for (const route of [
    "r.add('GET', '/api/repos/:repo/pulls/:number'",
    "r.add('GET', '/api/repos/:repo/pulls/:number/files'",
    "r.add('GET', '/api/repos/:repo/pulls/:number/diff'",
    "r.add('GET', '/api/repos/:repo/pulls/:number/reviews'",
  ]) {
    assert.ok(app.includes(route), `missing supported read route ${route}`);
  }
  assert.match(app, /headSha: query\.get\('headSha'\) \|\| query\.get\('sha'\)/);
});

test('no isolated verification rerun route is registered', () => {
  const app = readRepo('services/control-api/src/app.js');
  const openapi = readRepo('services/control-api/openapi.yaml');
  for (const needle of [
    '/verification',
    '/verify-head',
    '/exact-head',
    'independent-verification-run',
  ]) {
    assert.equal(app.includes(needle), false, `app.js registers ${needle}`);
    assert.equal(openapi.includes(needle), false, `openapi.yaml registers ${needle}`);
  }
  assert.equal(app.includes("r.add('POST', '/api/repos/:repo/pulls/:number/verify'"), false);
});

test('existing runner sandbox cannot isolate an untrusted test rerun', () => {
  const job = readRepo('charts/axle-hub/templates/_helpers.tpl');
  const net = readRepo('charts/axle-hub/templates/runners/networkpolicies.yaml');
  assert.match(job, /"drop" \(list "ALL"\)/);
  assert.match(job, /readOnlyRootFilesystem" true/);
  assert.match(net, /egress-runner-internet/);
  assert.match(net, /port: 443/);
  const perms = runnerGithubPermissions({ kind: 'llm' }, null, []);
  assert.equal(perms.contents, 'write');
  assert.equal(perms.pull_requests, 'write');
});

test('reviewer docs name the supported exact-head route and refuse an isolated rerun', () => {
  const docs = readRepo('docs/maintainers/spoke/reviewer.md');
  assert.match(docs, /Supported verification route/);
  assert.match(docs, /immutable head SHA/);
  assert.match(docs, /GET \/api\/repos\/:repo\/pulls\/:number/);
  assert.match(docs, /headSha/);
  assert.match(docs, /Isolated rerun/);
  assert.match(docs, /outbound HTTPS/);
  assert.match(docs, /write credentials/);
  assert.match(docs, /merge and release/);
  assert.match(docs, /content repositor/);
});
