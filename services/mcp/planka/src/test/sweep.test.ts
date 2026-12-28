/**
 * Dedicated non-human sweep credential isolation in mcp-planka (issue #1490):
 *   - SWEEP_API_KEY is its own credential namespace, never a persona key (`personasOf` excludes
 *     SWEEP, `credsFor(slug, 'sweep')` fails closed, `credsFor(slug, null)` never falls back to it,
 *     `credsFor(slug, 'main')` never reads it).
 *   - `credsForSweep(slug)` returns the sweep key only when it does not alias API_KEY, any persona
 *     key (including main), any human key, or any seat key.
 *   - Mounted SWEEP_API_KEY files are re-read live on each call without a restart.
 *   - `planka_status` reports `sweepKeyConfigured` without exposing key material.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildMcpServer } from '../server.js';
import {
  humanPlankaKeyId,
  loadTenantCreds,
  loadTenantCredsFromDir,
  TenantResolver,
} from '../tenants.js';
import { FakePlanka } from './fake-planka.js';

test('SWEEP_API_KEY is isolated from persona, tenant, human, and seat namespaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-sweep-iso-'));
  try {
    writeFileSync(join(dir, 'alpha__API_KEY'), 'key-tenant\n');
    writeFileSync(join(dir, 'alpha__MAIN_API_KEY'), 'key-main\n');
    writeFileSync(join(dir, 'alpha__SWEEP_API_KEY'), 'key-sweep\n');
    const resolver = new TenantResolver(
      loadTenantCredsFromDir(dir, 'http://planka.spoke-{slug}.svc:1337/api'),
      dir,
      'http://planka.spoke-{slug}.svc:1337/api',
    );

    assert.deepEqual(resolver.personasOf('alpha'), ['MAIN']);
    assert.equal(resolver.hasPersona('alpha', 'sweep'), false);
    assert.equal(resolver.hasSweepKey('alpha'), true);
    assert.equal(resolver.hasSweepKey('beta'), false);

    assert.throws(
      () => resolver.credsFor('alpha', 'sweep'),
      /Planka key for persona 'sweep' of tenant 'alpha' not configured/,
    );

    assert.equal(resolver.credsFor('alpha', 'main').apiKey, 'key-main');
    assert.equal(resolver.credsFor('alpha').apiKey, 'key-tenant');

    const sweep = resolver.credsForSweep('alpha');
    assert.equal(sweep.slug, 'alpha');
    assert.equal(sweep.apiKey, 'key-sweep');
    assert.equal(sweep.persona, null);
    assert.equal(sweep.sweep, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a tenant with only SWEEP_API_KEY stays closed to persona-less, main, and sweep-as-persona calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-sweep-only-'));
  const fake = await new FakePlanka(['key-sweep']).start();
  try {
    writeFileSync(join(dir, 'alpha__URL'), fake.apiUrl);
    writeFileSync(join(dir, 'alpha__SWEEP_API_KEY'), 'key-sweep\n');
    const resolver = new TenantResolver(
      loadTenantCredsFromDir(dir, 'http://unused-{slug}/api'),
      dir,
      'http://unused-{slug}/api',
    );

    assert.equal(resolver.hasCreds('alpha'), true);
    assert.equal(resolver.hasTenantKey('alpha'), false);
    assert.equal(resolver.hasSweepKey('alpha'), true);
    assert.deepEqual(resolver.personasOf('alpha'), []);

    assert.throws(
      () => resolver.credsFor('alpha'),
      /Planka tenant key for 'alpha' is not configured/,
    );
    assert.throws(
      () => resolver.credsFor('alpha', 'main'),
      /Planka key for persona 'main' of tenant 'alpha' not configured/,
    );
    assert.throws(
      () => resolver.credsFor('alpha', 'sweep'),
      /Planka key for persona 'sweep' of tenant 'alpha' not configured/,
    );
    assert.equal(resolver.credsForSweep('alpha').apiKey, 'key-sweep');

    // planka_status reports sweepKeyConfigured without leaking the key and without falling back.
    // biome-ignore lint/suspicious/noExplicitAny: test access to registered tool handler
    const mcp = buildMcpServer('alpha', resolver, false, null) as any;
    const raw = (await mcp._registeredTools.planka_status.handler({}, {})).content[0].text;
    const status = JSON.parse(raw);
    assert.equal(status.configured, false);
    assert.equal(status.tenantKeyConfigured, false);
    assert.equal(status.sweepKeyConfigured, true);
    assert.deepEqual(status.personasConfigured, []);
    assert.equal(raw.includes('key-sweep'), false);
    assert.equal(fake.seen.length, 0);
  } finally {
    await fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('credsForSweep fails closed when SWEEP_API_KEY aliases main, tenant, human, or seat keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planka-sweep-alias-'));
  try {
    const humanId = humanPlankaKeyId('admin@example.test');
    writeFileSync(join(dir, 'alpha__URL'), 'http://planka.spoke-alpha.svc:1337/api');
    writeFileSync(join(dir, 'alpha__API_KEY'), 'key-tenant');
    writeFileSync(join(dir, 'alpha__MAIN_API_KEY'), 'key-main');
    writeFileSync(join(dir, `alpha__${humanId}_API_KEY`), 'key-human');
    writeFileSync(join(dir, 'alpha__SEAT_MARKETING_API_KEY'), 'key-seat');
    const resolver = new TenantResolver(
      loadTenantCredsFromDir(dir, 'http://unused-{slug}/api'),
      dir,
      'http://unused-{slug}/api',
    );

    writeFileSync(join(dir, 'alpha__SWEEP_API_KEY'), 'key-main');
    assert.throws(() => resolver.credsForSweep('alpha'), /aliases persona 'MAIN' key/);

    writeFileSync(join(dir, 'alpha__SWEEP_API_KEY'), 'key-tenant');
    assert.throws(() => resolver.credsForSweep('alpha'), /is the tenant key/);

    writeFileSync(join(dir, 'alpha__SWEEP_API_KEY'), 'key-human');
    assert.throws(() => resolver.credsForSweep('alpha'), /aliases a human admin key/);

    writeFileSync(join(dir, 'alpha__SWEEP_API_KEY'), 'key-seat');
    assert.throws(() => resolver.credsForSweep('alpha'), /aliases seat 'MARKETING' key/);

    // Rotating to a distinct key immediately clears the failure without restart.
    writeFileSync(join(dir, 'alpha__SWEEP_API_KEY'), 'key-dedicated-sweep');
    assert.equal(resolver.credsForSweep('alpha').apiKey, 'key-dedicated-sweep');

    // Removing the file immediately fails closed.
    rmSync(join(dir, 'alpha__SWEEP_API_KEY'));
    assert.equal(resolver.hasSweepKey('alpha'), false);
    assert.throws(() => resolver.credsForSweep('alpha'), /sweep key for 'alpha' is not configured/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('env fallback PLANKA__<SLUG>__SWEEP__KEY is isolated from PERSONA__SWEEP', () => {
  const env = {
    PLANKA_URL_TEMPLATE: 'http://planka.spoke-{slug}.svc:1337/api',
    PLANKA__ALPHA__PERSONA__MAIN__KEY: 'key-main',
    PLANKA__ALPHA__PERSONA__SWEEP__KEY: 'key-spoof',
    PLANKA__ALPHA__SWEEP__KEY: 'key-sweep',
  } as unknown as NodeJS.ProcessEnv;
  const resolver = new TenantResolver(loadTenantCreds(env, ['alpha']));
  assert.deepEqual(resolver.personasOf('alpha'), ['MAIN']);
  assert.equal(resolver.hasPersona('alpha', 'sweep'), false);
  assert.equal(resolver.hasSweepKey('alpha'), true);
  assert.throws(() => resolver.credsFor('alpha', 'sweep'));
  assert.equal(resolver.credsForSweep('alpha').apiKey, 'key-sweep');
  assert.equal(resolver.credsFor('alpha', 'main').apiKey, 'key-main');

  const aliasedEnv = {
    PLANKA_URL_TEMPLATE: 'http://planka.spoke-{slug}.svc:1337/api',
    PLANKA__ALPHA__PERSONA__MAIN__KEY: 'key-main',
    PLANKA__ALPHA__SWEEP__KEY: 'key-main',
  } as unknown as NodeJS.ProcessEnv;
  const aliased = new TenantResolver(loadTenantCreds(aliasedEnv, ['alpha']));
  assert.throws(() => aliased.credsForSweep('alpha'), /aliases persona 'MAIN' key/);
});
