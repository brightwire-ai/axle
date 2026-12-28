// Regression test (#2204): spoke-base seeds entries.main.model = "litellm/default"
// so a new spoke answers on its LiteLLM key without waiting for a human subscription sign-in,
// and pack.yaml records the matching SHA-256 digest for defaults/agents.local.json5.
// Run: node --test packs/spoke-base/fixtures/main-default-model.test.cjs
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function sha256File(rel) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.join(ROOT, rel)))
    .digest('hex');
}

test('spoke-base defaults/agents.local.json5 preconfigures main with litellm/default', () => {
  const raw = readText('defaults/agents.local.json5');
  const mainMatch = raw.match(/\bmain\s*:\s*\{([\s\S]*?)\n\s{4}\},/);
  assert.ok(mainMatch, 'expected entries.main block in defaults/agents.local.json5');
  const mainBlock = mainMatch[1];
  assert.match(
    mainBlock,
    /\bmodel\s*:\s*["']litellm\/default["']/,
    'entries.main must declare model: "litellm/default"',
  );
  assert.match(
    mainBlock,
    /["']github-coordination["']/,
    'entries.main.skills must retain github-coordination',
  );
});

test('spoke-base pack.yaml files[] digest matches defaults/agents.local.json5', () => {
  const manifest = readText('pack.yaml');
  const entry = manifest.match(/- path: defaults\/agents\.local\.json5\n\s+sha256: ([0-9a-f]{64})/);
  assert.ok(entry, 'pack.yaml must list defaults/agents.local.json5 under files:');
  assert.equal(
    entry[1],
    sha256File('defaults/agents.local.json5'),
    'pack.yaml sha256 for defaults/agents.local.json5 must match disk',
  );
});
