'use strict';
/**
 * Phase 0 regression tests — deployment profile gate.
 * Run: node plugins/deployment-profile/test/profile.test.js
 */
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const assert = require('assert');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');
const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log('PASS:', msg);
}

// defaults
mod._setProfileForTests(undefined);
ok(mod.getProfile() === 'managed-cloud', 'undefined → managed-cloud');
ok(mod.isManagedCloudProfile() === true, 'isManagedCloudProfile default');
ok(mod.isEnterpriseProfile() === false, 'not enterprise by default');

// invalid → fail closed
mod._setProfileForTests('enterprise');
ok(mod.getProfile() === 'managed-cloud', 'typo profile fail-closed to managed-cloud');
mod._setProfileForTests('managed-cloud ');
ok(mod.getProfile() === 'managed-cloud', 'trim managed-cloud');

// enterprise
mod._setProfileForTests('enterprise-single-tenant');
ok(mod.isEnterpriseProfile() === true, 'enterprise profile active');
ok(mod.isEnterpriseFeatureEnabled('collab') === true, 'enterprise features enabled flag');

// assertEnterpriseFeature
mod._setProfileForTests('managed-cloud');
let threw = false;
try {
  mod.assertEnterpriseFeature('bounded-collab');
} catch (e) {
  threw = true;
  ok(e.code === 'DEPLOYMENT_PROFILE_DENIED', 'deny code set');
  ok(String(e.message).includes('bounded-collab'), 'feature name in error');
}
ok(threw, 'assertEnterpriseFeature throws on managed-cloud');

mod._setProfileForTests('enterprise-single-tenant');
mod.assertEnterpriseFeature('bounded-collab');
ok(true, 'assertEnterpriseFeature allows enterprise');

// cross-spoke default deny under managed-cloud
mod._setProfileForTests('managed-cloud');
let r = mod.evaluateCrossSpokeAccess({ fromSlug: 'tenant-a-energy', toSlug: 'tenant-b' });
ok(r.allowed === false, 'managed-cloud cross-spoke denied');
ok(/managed-cloud/.test(r.reason), 'reason cites managed-cloud');

// enterprise still deny without grant (Phase 5)
mod._setProfileForTests('enterprise-single-tenant');
r = mod.evaluateCrossSpokeAccess({ fromSlug: 'finance', toSlug: 'hr' });
ok(r.allowed === false, 'enterprise without grant still denied');
ok(/grant/i.test(r.reason), 'reason cites grant requirement');

r = mod.evaluateCrossSpokeAccess({
  fromSlug: 'finance',
  toSlug: 'hr',
  grantId: 'grant-test-1',
});
ok(r.allowed === true, 'enterprise + grantId allowed (Phase 0 stub)');

// normalize helper
ok(mod.normalizeProfile('managed-cloud') === 'managed-cloud', 'normalize managed');
ok(
  mod.normalizeProfile('enterprise-single-tenant') === 'enterprise-single-tenant',
  'normalize enterprise',
);
ok(mod.normalizeProfile('nope') === 'managed-cloud', 'normalize invalid');

console.log(`\n${passed} assertions passed`);
