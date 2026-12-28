import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadProfile, repoRoot } from '../lib/manifest.mjs';
import { checks, expandVerify, knownVerifyId } from '../lib/registry.mjs';
import { resultSchema, validateResult } from '../lib/schema.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const checkDir = path.join(here, '..', 'checks');

const AZURE = {
  'p0-preflight': 'azure-preflight',
  'p1-staged-apply': 'azure-terraform-plan',
  'p1-cost-tags': 'azure-cost-tags',
  'p2-install': 'gateway-health',
  'p2-spoke': 'spoke-health',
  'p3-sso': 'sso-login',
  'p3-teams': 'chat-roundtrip',
  'p3-mail': 'mail-roundtrip',
  'p3-control-api': 'control-api-issue',
  'p4-e2e': 'e2e-standard',
  'p5-conformance': 'azure-conformance',
};

const GCP = {
  'p1-terraform': 'gcp-terraform-plan',
  'p1-cost-tags': 'gcp-cost-tags',
  'p2-platform': 'gateway-health',
  'p2-spokes': 'spoke-health',
  'p3-sso': 'sso-login',
  'p3-chat': 'chat-roundtrip',
  'p3-mail': 'mail-roundtrip',
  'p3-control-api': 'control-api-issue',
  'p4-e2e': 'e2e-standard',
};

test('every manifest verify id has a check, and every check file is registered', () => {
  for (const [profile, expected] of [
    ['azure-customer', AZURE],
    ['gcp-hub', GCP],
  ]) {
    const manifest = loadProfile(profile);
    const found = {};
    for (const card of manifest.cards) {
      if (!card.verify) continue;
      found[card.key] = card.verify;
      assert.equal(knownVerifyId(card.verify), true, `${profile} ${card.key} ${card.verify}`);
      for (const id of expandVerify(card.verify, profile)) {
        assert.equal(typeof checks.get(id)?.run, 'function', id);
      }
    }
    assert.deepEqual(found, expected);
  }
  const files = readdirSync(checkDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort();
  const registered = [...checks.keys(), 'e2e-standard'].sort();
  assert.deepEqual(
    files,
    registered.map((id) => `${id}.mjs`),
  );
});

test('e2e-standard expands to the install checklist and one cost check', () => {
  const common = [
    'sso-login',
    'chat-roundtrip',
    'model-call',
    'planka-reachability',
    'control-api-issue',
    'mail-roundtrip',
    'backup-dr',
  ];
  assert.deepEqual(expandVerify('e2e-standard', 'azure-customer'), [...common, 'azure-cost-tags']);
  assert.deepEqual(expandVerify('e2e-standard', 'gcp-hub'), [...common, 'gcp-cost-tags']);
});

test('the image copy of each install manifest matches deploy/templates', () => {
  for (const name of [
    'azure-customer.yaml',
    'gcp-hub.yaml',
    'spoke-deployment.yaml',
    'install-manifest.schema.json',
  ]) {
    const canonical = readFileSync(path.join(repoRoot, 'deploy', 'templates', name), 'utf8');
    const image = readFileSync(
      path.join(repoRoot, 'services', 'mcp', 'planka', 'templates', name),
      'utf8',
    );
    assert.equal(image, canonical, name);
  }
});

test('result schema requires the result fields and rejects a bad document', () => {
  assert.deepEqual(resultSchema.required, [
    'checkId',
    'status',
    'timestamp',
    'evidence',
    'cardKey',
  ]);
  const good = {
    checkId: 'sso-login',
    status: 'pass',
    timestamp: '2026-11-20T15:00:00.000Z',
    evidence: [{ kind: 'note', text: 'login host returned 302' }],
    cardKey: 'p3-sso',
  };
  assert.deepEqual(validateResult(good), []);
  assert.ok(validateResult({ ...good, status: 'error' }).length);
  assert.ok(validateResult({ ...good, extra: true }).length);
  const { cardKey, ...rest } = good;
  assert.ok(validateResult(rest).length);
  assert.ok(validateResult({ ...good, status: 'skip' }).length);
  assert.deepEqual(
    validateResult({ ...good, status: 'skip', reason: 'AXLE_SSO_URL is not set' }),
    [],
  );
  assert.ok(validateResult({ ...good, evidence: [{ kind: 'note', text: '' }] }).length);
});
