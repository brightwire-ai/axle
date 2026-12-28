import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

function readWorkflow(name) {
  return readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8');
}

test('build-images fails loudly on main when AXLE_PUBLISH_ENABLED is not true (#1697)', () => {
  const yaml = readWorkflow('build-images.yml');
  assert.match(yaml, /require publish gate on main/);
  assert.match(yaml, /::error::AXLE_PUBLISH_ENABLED is not true/);
  assert.match(yaml, /exit 1/);
});

test('install-test fails loudly on v* tag pushes when required config is missing (#1696)', () => {
  const yaml = readWorkflow('install-test.yml');
  assert.match(yaml, /if \[ "\$EVENT" = push \]; then[\s\S]*::error::[\s\S]*exit 1/);
  // workflow_dispatch still keeps the no-op path while unprovisioned
  assert.match(yaml, /no "\$msg"/);
});

test('release fails loudly instead of silently skipping when AXLE_DIST_REGISTRY is unset', () => {
  const yaml = readWorkflow('release.yml');
  assert.doesNotMatch(yaml, /^\s*if:\s*vars\.AXLE_DIST_REGISTRY\s*!=\s*''\s*$/m);
  assert.match(yaml, /::error::AXLE_DIST_REGISTRY is unset/);
  assert.match(yaml, /exit 1/);
});
