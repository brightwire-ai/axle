// Repro & contract tests for brightwire-ai/axle#2583 in Control API:
// Telemetry ingest/read and FleetStatus expose observed gateway OpenClaw version and chart
// declaration separately, report "unknown" when unobserved (never silently substituting the chart
// value), handle image-only pin upgrades and rollbacks, and remain backward-compatible with legacy
// sidecar telemetry rows.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FLEET_STATUS_COLUMNS, FleetStatus } from '../src/fleetstatus.js';
import { Telemetry, validateTelemetryInput } from '../src/telemetry.js';
import { FakeAudit } from './fakes.js';

const NOW = Date.parse('2026-12-20T15:00:00Z');

function makeTelemetryRig(rowsBySlug) {
  const tenants = {
    list: async () => [
      {
        slug: 'canary',
        profile: 'standard',
        status: 'active',
        packName: 'spoke-base',
        packVersion: '0.4.25',
      },
      {
        slug: 'legacy',
        profile: 'standard',
        status: 'active',
        packName: 'spoke-base',
        packVersion: '0.4.25',
      },
      {
        slug: 'missing',
        profile: 'standard',
        status: 'active',
        packName: 'spoke-base',
        packVersion: '0.4.25',
      },
      {
        slug: 'rollback',
        profile: 'standard',
        status: 'active',
        packName: 'spoke-base',
        packVersion: '0.4.25',
      },
    ],
  };
  const telemetry = {
    latest: async (slug) => rowsBySlug[slug] || { latest: null, history: [], expected: null },
  };
  return new FleetStatus({
    tenants,
    telemetry,
    docs: null,
    diagnostics: null,
    llmproxy: null,
    config: { hubSlug: 'hub', namespacePrefix: 'spoke-' },
    now: () => NOW,
  });
}

test('validateTelemetryInput keeps observed and chart versions separate and never substitutes chart for missing observed', () => {
  // Image-only pin change: gateway 2026.10.35, chart 2026.9.5.
  const pinned = validateTelemetryInput({
    health: 'ok',
    observedOpenclawVersion: '2026.10.35',
    chartOpenclawVersion: '2026.9.5',
    openclawVersionSource: 'gateway-rpc',
  });
  assert.equal(pinned.openclawVersion, '2026.10.35');
  assert.equal(pinned.body.openclawVersion, '2026.10.35');
  assert.equal(pinned.body.observedOpenclawVersion, '2026.10.35');
  assert.equal(pinned.body.chartOpenclawVersion, '2026.9.5');
  assert.equal(pinned.body.openclawVersionSource, 'gateway-rpc');

  // Missing observed version when chart is present -> explicitly unknown, never 2026.9.5.
  const missing = validateTelemetryInput({
    health: 'ok',
    openclawVersion: '2026.9.5',
    chartOpenclawVersion: '2026.9.5',
  });
  assert.equal(missing.openclawVersion, 'unknown');
  assert.equal(missing.body.openclawVersion, 'unknown');
  assert.equal(missing.body.observedOpenclawVersion, 'unknown');
  assert.equal(missing.body.chartOpenclawVersion, '2026.9.5');
  assert.equal(missing.body.openclawVersionSource, 'unknown');

  // Legacy sidecar payload (only openclawVersion, no separated fields) remains backward-compatible.
  const legacy = validateTelemetryInput({
    health: 'ok',
    openclawVersion: '2026.9.5',
  });
  assert.equal(legacy.openclawVersion, '2026.9.5');
  assert.equal('observedOpenclawVersion' in legacy.body, false);
});

test('Telemetry.report and Telemetry.latest preserve observed vs chart versions across pin change and rollback', async () => {
  const inserted = [];
  const pool = {
    query: async (sql, params) => {
      if (sql.includes('FROM expected_hashes')) return { rows: [] };
      if (sql.includes('SELECT drift FROM telemetry')) return { rows: [] };
      if (sql.includes('INSERT INTO telemetry')) {
        inserted.unshift({
          id: inserted.length + 1,
          reportedAt: new Date(NOW + inserted.length * 1000).toISOString(),
          health: params[1],
          drift: params[2],
          hashes: JSON.parse(params[3]),
          packVersion: params[4],
          openclawVersion: params[5],
          body: JSON.parse(params[6]),
        });
        return { rows: [] };
      }
      if (sql.includes('SELECT id, reported_at')) return { rows: inserted.slice(0, params[1]) };
      return { rows: [] };
    },
  };
  const svc = new Telemetry({ pool, audit: new FakeAudit() });
  await svc.report(
    'canary',
    validateTelemetryInput({
      health: 'ok',
      observedOpenclawVersion: '2026.10.35',
      chartOpenclawVersion: '2026.9.5',
      openclawVersionSource: 'gateway-rpc',
    }),
    { kind: 'tenant', slug: 'canary' },
  );
  const up = await svc.latest('canary');
  assert.equal(up.latest.openclawVersion, '2026.10.35');
  assert.equal(up.latest.observedOpenclawVersion, '2026.10.35');
  assert.equal(up.latest.chartOpenclawVersion, '2026.9.5');
  assert.equal(up.latest.openclawVersionSource, 'gateway-rpc');

  // Rollback to 2026.9.5 while chart declares 2026.10.35.
  await svc.report(
    'canary',
    validateTelemetryInput({
      health: 'ok',
      observedOpenclawVersion: '2026.9.5',
      chartOpenclawVersion: '2026.10.35',
      openclawVersionSource: 'gateway-package',
    }),
    { kind: 'tenant', slug: 'canary' },
  );
  const rolled = await svc.latest('canary');
  assert.equal(rolled.latest.openclawVersion, '2026.9.5');
  assert.equal(rolled.latest.observedOpenclawVersion, '2026.9.5');
  assert.equal(rolled.latest.chartOpenclawVersion, '2026.10.35');
  assert.equal(rolled.latest.openclawVersionSource, 'gateway-package');
});

test('FleetStatus surfaces observed vs chart OpenClaw version, unknown when unobserved, rollback, and legacy compatibility', async () => {
  const svc = makeTelemetryRig({
    canary: {
      latest: {
        reportedAt: new Date(NOW - 30_000),
        health: 'ok',
        drift: false,
        hashes: {},
        packVersion: '0.4.25',
        openclawVersion: '2026.10.35',
        body: {
          observedOpenclawVersion: '2026.10.35',
          chartOpenclawVersion: '2026.9.5',
          openclawVersionSource: 'gateway-rpc',
          sidecarVersion: '0.5.0',
        },
      },
      expected: null,
    },
    missing: {
      latest: {
        reportedAt: new Date(NOW - 30_000),
        health: 'ok',
        drift: false,
        hashes: {},
        packVersion: '0.4.25',
        openclawVersion: 'unknown',
        body: {
          observedOpenclawVersion: 'unknown',
          chartOpenclawVersion: '2026.9.5',
          openclawVersionSource: 'unknown',
        },
      },
      expected: null,
    },
    rollback: {
      latest: {
        reportedAt: new Date(NOW - 30_000),
        health: 'ok',
        drift: false,
        hashes: {},
        packVersion: '0.4.25',
        openclawVersion: '2026.9.5',
        body: {
          observedOpenclawVersion: '2026.9.5',
          chartOpenclawVersion: '2026.10.35',
          openclawVersionSource: 'gateway-rpc',
        },
      },
      expected: null,
    },
    legacy: {
      latest: {
        reportedAt: new Date(NOW - 30_000),
        health: 'ok',
        drift: false,
        hashes: {},
        packVersion: '0.4.25',
        openclawVersion: '2026.9.5',
        body: { sidecarVersion: '0.4.0' },
      },
      expected: null,
    },
  });

  const out = await svc.status();
  const bySlug = Object.fromEntries(out.tenants.map((t) => [t.slug, t]));

  assert.equal(bySlug.canary.openclawVersion, '2026.10.35');
  assert.equal(bySlug.canary.observedOpenclawVersion, '2026.10.35');
  assert.equal(bySlug.canary.chartOpenclawVersion, '2026.9.5');
  assert.equal(bySlug.canary.openclawVersionSource, 'gateway-rpc');

  assert.equal(bySlug.missing.openclawVersion, 'unknown');
  assert.equal(bySlug.missing.observedOpenclawVersion, 'unknown');
  assert.equal(bySlug.missing.chartOpenclawVersion, '2026.9.5');
  assert.equal(bySlug.missing.openclawVersionSource, 'unknown');

  assert.equal(bySlug.rollback.openclawVersion, '2026.9.5');
  assert.equal(bySlug.rollback.observedOpenclawVersion, '2026.9.5');
  assert.equal(bySlug.rollback.chartOpenclawVersion, '2026.10.35');

  // Legacy sidecar keeps openclawVersion for backward compatibility, while observedOpenclawVersion is explicitly unknown.
  assert.equal(bySlug.legacy.openclawVersion, '2026.9.5');
  assert.equal(bySlug.legacy.observedOpenclawVersion, 'unknown');
  assert.equal(bySlug.legacy.chartOpenclawVersion, null);

  // shape=rows keeps exact FLEET_STATUS_COLUMNS and exposes observed/unknown in openclaw_version.
  const rows = svc.rows(out);
  for (const r of rows) assert.deepEqual(Object.keys(r), [...FLEET_STATUS_COLUMNS]);
  assert.equal(rows.find((r) => r.slug === 'canary').openclaw_version, '2026.10.35');
  assert.equal(rows.find((r) => r.slug === 'missing').openclaw_version, 'unknown');
  assert.equal(rows.find((r) => r.slug === 'rollback').openclaw_version, '2026.9.5');
});
