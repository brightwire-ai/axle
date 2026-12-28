// Chart shape for a hub content-repo runner policy (HP-D1, HP-D2, HP-D8).
// values.yaml and the provisioner constant are the same object. No repo name, no readyPaths.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { TENANT_ROUTINE_PATHS } from '../src/automerge.js';
import { HUB_POLICY_DEFAULTS } from '../src/hub-policy-defaults.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const values = parse(readFileSync(join(root, 'charts/axle-hub/values.yaml'), 'utf8'));

test('runners.hubPolicyDefaults matches the provisioner constant and names no repository', () => {
  const shape = values.runners.hubPolicyDefaults;
  assert.deepEqual(shape, {
    paths: [...HUB_POLICY_DEFAULTS.paths],
    ops: [...HUB_POLICY_DEFAULTS.ops],
    principals: [...HUB_POLICY_DEFAULTS.principals],
    draft: HUB_POLICY_DEFAULTS.draft,
    requireSources: HUB_POLICY_DEFAULTS.requireSources,
  });
  assert.deepEqual(shape.principals, ['human', 'hub-agent', 'hub']);
  assert.deepEqual(shape.paths, ['**', '.github/workflows/**']);
  assert.equal(shape.draft, true);
  assert.equal(shape.requireSources, true);
  assert.equal(Object.hasOwn(shape, 'readyPaths'), false);
  const blob = JSON.stringify(shape);
  assert.equal(blob.includes('brightwire'), false);
  assert.equal(
    /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/.test(blob.replace('.github/workflows/**', '')),
    false,
  );
  assert.deepEqual(values.runners.allowedRepos, []);
  assert.deepEqual(values.runners.repoPolicies, {});
});

test('auto-merge paths and the mention router stay as they are', () => {
  assert.deepEqual(
    [...TENANT_ROUTINE_PATHS],
    ['wiki/**', 'datasets/**', 'dashboards/**', 'content/**'],
  );
  assert.deepEqual(values.controlApi.reviewer.tenantRoutinePaths, [...TENANT_ROUTINE_PATHS]);
  assert.deepEqual(values.controlApi.reviewer.tenantAutoMerge.paths, [...TENANT_ROUTINE_PATHS]);
  assert.deepEqual(values.controlApi.reviewer.autoMerge, {});
  assert.equal(values.mentionRouter.enabled, false);
  const joined = JSON.stringify(values.controlApi.reviewer);
  assert.equal(joined.includes('.github'), false);
});
