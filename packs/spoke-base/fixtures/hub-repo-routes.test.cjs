// Spoke control_api_request must name the existing read-only /hub-repo routes and
// GET/POST /hub-issue. /hub-issue takes no issue number; /hub-issue/<number> returns 404.
// GET /source stays on site/** and .github/CODEOWNERS.
// Run: node --test packs/spoke-base/fixtures/hub-repo-routes.test.cjs
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN = path.join(ROOT, 'plugins/control-api');
const ROUTES = [
  '/hub-repo/tree',
  '/hub-repo/file',
  '/hub-repo/search',
  '/hub-repo/issues',
  '/hub-repo/issues/:number',
  '/hub-repo/issues/:number/comments',
  '/hub-repo/comments/:id',
  '/hub-repo/pulls/:number',
  '/hub-repo/pulls/:number/diff',
  'POST /api/tenants/<slug>/hub-issue',
  'GET /api/tenants/<slug>/hub-issue',
  '/hub-issue takes no issue number',
  'GET /api/tenants/<slug>/hub-issue lists',
  'POST /api/tenants/<slug>/hub-issue files',
  '/hub-issue/<number> returns 404',
];

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(js|mjs|cjs|json|md)$/.test(ent.name)) out.push(p);
  }
  return out;
}

function assertRoutes(text, where) {
  for (const needle of ROUTES) {
    assert.ok(text.includes(needle), `${where} missing ${needle}`);
  }
  assert.match(text, /site\/\*\*/);
  assert.match(text, /\.github\/CODEOWNERS/);
  assert.match(text, /is not widened/);
}

test('control_api_request descriptions name hub-repo and hub-issue', () => {
  const files = walk(PLUGIN).filter((f) =>
    read(path.relative(ROOT, f)).includes('control_api_request'),
  );
  assert.ok(files.length >= 1, 'expected the spoke control-api plugin description');
  for (const f of files) {
    assertRoutes(read(path.relative(ROOT, f)), path.relative(ROOT, f));
  }
});

test('coder-dispatch reads the platform repository through hub-repo', () => {
  const skill = read('skills/coder-dispatch/SKILL.md');
  assertRoutes(skill, 'skills/coder-dispatch/SKILL.md');
  assert.doesNotMatch(skill, /you read the repo \(`repo_tree`/);
});

test('hub-ticket sends a platform-repo read to hub-repo instead of a source-allowlist ticket', () => {
  const skill = read('skills/hub-ticket/SKILL.md');
  assertRoutes(skill, 'skills/hub-ticket/SKILL.md');
  assert.match(skill, /Do not file a support request to widen it/);
});
