import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backupObjectName } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { redact } from '../src/log.js';

const base = {
  AXLE_TENANT_SLUG: 'canary',
  AXLE_CONTROL_API_URL: 'http://control-api.platform.svc:8080/',
};

test('config requires slug and control api url; derives layer paths', () => {
  const c = loadConfig(base);
  assert.equal(c.controlApiUrl, 'http://control-api.platform.svc:8080');
  assert.deepEqual(Object.keys(c.layers), ['base', 'policy', 'skills', 'plugins', 'pack']);
  assert.equal(c.layers.skills, '/axle/pack/skills');
  assert.equal(c.restart.mode, 'signal');
  assert.equal(c.hashCheckIntervalSeconds, 300);
  assert.throws(() => loadConfig({}));
  assert.throws(() => loadConfig({ ...base, AXLE_RESTART_MODE: 'reboot' }));
  assert.equal(loadConfig({ ...base, AXLE_HASH_CHECK_INTERVAL: '5' }).hashCheckIntervalSeconds, 30);
  assert.equal(c.modelAuth.autoChain.codingModel, 'litellm/default');
  assert.deepEqual(c.modelAuth.autoChain.codingAgents, ['engineering']);
  assert.deepEqual(c.modelAuth.autoChain.keepAsWritten, []);
  assert.deepEqual(
    loadConfig({ ...base, AXLE_MODEL_AUTH_CHAIN_KEEP_AS_WRITTEN: 'reviewer, builder' }).modelAuth
      .autoChain.keepAsWritten,
    ['reviewer', 'builder'],
  );
  assert.throws(() => loadConfig({ ...base, AXLE_CODING_MODEL: 'openai/gpt-5.6-sol' }));
  assert.equal(c.backup.chunkBytes, 8 * 1024 * 1024, 'resumable-upload chunk defaults to 8 MiB');
  assert.ok(
    c.controlProxy.resources.includes('source'),
    'source reads are on the default proxy list',
  );
  assert.ok(
    c.controlProxy.resources.includes('site-render'),
    'site-render is on the default proxy list',
  );
  assert.ok(
    c.controlProxy.resources.includes('specialists'),
    'specialists are on the default proxy list',
  );
  assert.ok(
    c.controlProxy.resources.includes('render'),
    'render/diagram is on the default proxy list',
  );
  const pinned = loadConfig({ ...base, AXLE_CONTROL_PROXY_RESOURCES: 'runners,reviews,requests' });
  assert.ok(
    pinned.controlProxy.resources.includes('source'),
    'a stale resources list still forwards source',
  );
  assert.ok(
    pinned.controlProxy.resources.includes('site-render'),
    'a stale resources list still forwards site-render',
  );
  assert.ok(
    pinned.controlProxy.resources.includes('specialists'),
    'a stale resources list still forwards specialists',
  );
  assert.ok(
    c.controlProxy.resources.includes('site-promote'),
    'site-promote is on the default proxy list',
  );
  assert.ok(
    pinned.controlProxy.resources.includes('site-promote'),
    'a stale resources list still forwards site-promote',
  );
  assert.ok(c.controlProxy.resources.includes('builds'), 'builds is on the default proxy list');
  assert.ok(
    c.controlProxy.resources.includes('dashboards'),
    'dashboards render and preview are on the default proxy list',
  );
  assert.ok(
    !pinned.controlProxy.resources.includes('dashboards'),
    'a spoke that lists its own resources without dashboards keeps those reads off',
  );
  assert.ok(
    c.controlProxy.resources.includes('datasets'),
    'datasets manifest reads and preview are on the default proxy list',
  );
  assert.ok(
    !pinned.controlProxy.resources.includes('datasets'),
    'a spoke that lists its own resources without datasets keeps those reads off',
  );
  assert.ok(c.controlProxy.resources.includes('pulls'), 'pulls GET is on the default proxy list');
  assert.ok(
    !pinned.controlProxy.resources.includes('pulls'),
    'a spoke that lists its own resources without pulls keeps those routes off',
  );
  assert.ok(
    pinned.controlProxy.resources.includes('render'),
    'a stale resources list still forwards render',
  );
  assert.ok(
    pinned.controlProxy.resources.includes('builds'),
    'a stale resources list still forwards builds',
  );
  assert.ok(!pinned.controlProxy.resources.includes('site-review'), 'site-review stays opt-out');
  assert.equal(
    loadConfig({ ...base, AXLE_BACKUP_CHUNK_MIB: '2' }).backup.chunkBytes,
    2 * 1024 * 1024,
  );
  assert.equal(c.mcp.personaJwtEnabled, false, 'persona JWT mode defaults off');
  assert.equal(
    loadConfig({ ...base, AXLE_MCP_PERSONA_JWT_ENABLED: 'true' }).mcp.personaJwtEnabled,
    true,
  );
  assert.equal(
    loadConfig({ ...base, AXLE_MCP_PERSONA_JWT_ENABLED: 'yes' }).mcp.personaJwtEnabled,
    false,
  );
  assert.equal(
    c.controlProxy.disableLegacyGithub,
    false,
    'legacy github disable gate defaults false',
  );
  assert.ok(
    c.controlProxy.resources.includes('hub-issue') && c.controlProxy.resources.includes('hub-repo'),
    'hub-issue and hub-repo stay in default controlProxy resources',
  );
  assert.equal(
    loadConfig({ ...base, AXLE_CONTROL_PROXY_DISABLE_LEGACY_GITHUB: 'true' }).controlProxy
      .disableLegacyGithub,
    true,
  );
  assert.equal(
    loadConfig({ ...base, AXLE_CONTROL_PROXY_DISABLE_LEGACY_GITHUB: 'yes' }).controlProxy
      .disableLegacyGithub,
    false,
  );
  const defaultOffEnv = { ...base };
  delete defaultOffEnv.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT;
  const prevAmbient = process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT;
  process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT = 'true';
  try {
    assert.equal(
      loadConfig(defaultOffEnv).runTurn.githubEventAllowPackPolicyEnforcement,
      false,
      'GITHUB_EVENT pack-policy enforcement opt-in defaults off',
    );
  } finally {
    if (prevAmbient === undefined)
      delete process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT;
    else process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT = prevAmbient;
  }
  assert.equal(
    loadConfig({ ...base, AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT: 'true' }).runTurn
      .githubEventAllowPackPolicyEnforcement,
    true,
  );
  for (const val of ['1', 'yes', 'TRUE', ' true ', 'false', '']) {
    assert.equal(
      loadConfig({ ...base, AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT: val }).runTurn
        .githubEventAllowPackPolicyEnforcement,
      false,
      `non-"true" opt-in value ${JSON.stringify(val)} stays off`,
    );
  }
});

test('redaction covers tenant tokens, bearer headers and jwts', () => {
  const out = redact({
    note: 'Bearer abcdefghijklmnopqrstuvwxyz',
    token: 'x',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    jwt: 'eyJ' + 'a'.repeat(30) + '.' + 'b'.repeat(30) + '.' + 'c'.repeat(30),
  });
  assert.doesNotMatch(out.note, /abcdefghij/);
  assert.equal(out.token, '[REDACTED]');
});

test('backup object names are per-slug and timestamped', () => {
  assert.equal(
    backupObjectName('canary', new Date('2026-09-20T06:00:00.000Z')),
    'canary/state-2026-09-20T06-00-00-000Z.tar.gz',
  );
});
