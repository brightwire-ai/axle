import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditObjectName, bucketFor } from '../src/audit.js';
import { Router } from '../src/http.js';
import { redact } from '../src/log.js';
import { canTransition, validateRequestInput } from '../src/requests.js';
import { evaluateDrift, validateTelemetryInput } from '../src/telemetry.js';
import { parseRoster, validateTenantInput } from '../src/tenants.js';

test('redaction hides bearer tokens, minted tokens and secret-named keys', () => {
  const out = redact({
    msg: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123',
    token: 'x',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    nested: { note: 'axt_acme_' + 'a'.repeat(43) },
  });
  assert.equal(out.token, '[REDACTED]');
  assert.doesNotMatch(out.msg, /abcdefghij/);
  assert.equal(out.nested.note, '[REDACTED]');
  const callback = redact(
    'start https://example.logic.azure.com/workflows/x/triggers/request/paths/invoke?sig=super-secret-callback',
  );
  assert.doesNotMatch(callback, /super-secret-callback/);
  assert.doesNotMatch(callback, /logic\.azure\.com/);
});

test('router matches params and distinguishes 404 from 405', () => {
  const r = new Router().add('GET', '/api/tenants/:slug/directives/:id', () => {});
  const m = r.match('GET', '/api/tenants/acme/directives/abc-1');
  assert.deepEqual(m.params, { slug: 'acme', id: 'abc-1' });
  assert.equal(r.match('POST', '/api/tenants/acme/directives/abc-1').pathMatched, true);
  assert.equal(r.match('GET', '/nope').pathMatched, false);
});

test('audit objects are date-partitioned and buckets come from the template', () => {
  const name = auditObjectName('2026-09-20T12:34:56.789Z', 'id1');
  assert.equal(name, 'audit/2026/09/20/2026-09-20T12-34-56-789Z-id1.jsonl');
  assert.equal(
    bucketFor('proj-{slug}-audit', 'acme'),
    'gs://proj-acme-audit',
    'a bare bucket template is a gs:// prefix',
  );
  assert.equal(bucketFor('az://stax1hub/{slug}-audit', 'acme'), 'az://stax1hub/acme-audit');
  assert.equal(bucketFor('', 'acme'), null);
  // U17: the hub's own events go to the hub container when AUDIT_HUB_BUCKET is set; tenants keep the template.
  assert.equal(
    bucketFor('az://stax1hub/{slug}-audit', 'hub', 'az://stax1hub/audit'),
    'az://stax1hub/audit',
  );
  assert.equal(
    bucketFor('az://stax1hub/{slug}-audit', 'acme', 'az://stax1hub/audit'),
    'az://stax1hub/acme-audit',
  );
  assert.equal(bucketFor('az://stax1hub/{slug}-audit', 'hub'), 'az://stax1hub/hub-audit');
});

test('roster parsing accepts the fleet roster shape and a tenants list', () => {
  assert.deepEqual(
    parseRoster('canary: canary\norder:\n  - canary\n  - acme\nsoakMinutes: 60\n').map(
      (t) => t.slug,
    ),
    ['canary', 'acme'],
  );
  const t = parseRoster('tenants:\n  - slug: acme\n    profile: lite\n    displayName: "Acme"\n');
  assert.deepEqual(t, [{ slug: 'acme', profile: 'lite', displayName: 'Acme' }]);
  assert.equal(validateTenantInput(t[0]).profile, 'lite');
  assert.throws(
    () => validateTenantInput({ slug: 'Bad Slug' }),
    (e) => e.status === 400,
  );
});

test('drift evaluation and telemetry validation', () => {
  const h = 'a'.repeat(64);
  assert.deepEqual(evaluateDrift({ base: h }, { base: h }), { drift: false, mismatched: [] });
  assert.deepEqual(evaluateDrift({ base: h, skills: h }, { base: 'b'.repeat(64) }), {
    drift: true,
    mismatched: ['base', 'skills'],
  });
  assert.equal(evaluateDrift(null, {}).drift, null);
  assert.throws(
    () => validateTelemetryInput({ health: 'meh' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateTelemetryInput({ hashes: { base: 'zz' } }),
    (e) => e.status === 400,
  );
  assert.equal(
    validateTelemetryInput({ health: 'ok', drift: true, hashes: { base: h } }).drift,
    true,
  );
});

test('request state machine', () => {
  assert.equal(canTransition('open', 'approved'), true);
  assert.equal(canTransition('approved', 'applied'), true);
  assert.equal(canTransition('needs-human', 'applied'), true);
  assert.equal(canTransition('rejected', 'approved'), false);
  assert.equal(canTransition('open', 'applied'), false);
  assert.throws(
    () => validateRequestInput({ kind: 'root-access', summary: 'give me' }),
    (e) => e.status === 400,
  );
});

test('redaction covers hub-agent and runner token prefixes; tenant namespace override is validated', () => {
  const out = redact({
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    a: 'axh_reliability_' + 'b'.repeat(43),
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    b: 'axr_01234567_' + 'c'.repeat(43),
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    c: 'ghs_' + 'd'.repeat(36),
  });
  assert.equal(out.a, '[REDACTED]');
  assert.equal(out.b, '[REDACTED]');
  assert.equal(out.c, '[REDACTED]');
  assert.equal(validateTenantInput({ slug: 'hub', namespace: 'hub' }).namespace, 'hub');
  assert.equal(validateTenantInput({ slug: 'acme' }).namespace, '');
  assert.throws(
    () => validateTenantInput({ slug: 'acme', namespace: 'Bad_NS' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateTenantInput({ slug: 'acme', namespace: 'a'.repeat(64) }),
    (e) => e.status === 400,
  );
  const roster = parseRoster(
    'tenants:\n  - slug: hub\n    profile: standard\n    namespace: "hub"\n  - slug: canary\n',
  );
  assert.deepEqual(
    roster.map((t) => [t.slug, t.namespace]),
    [
      ['hub', 'hub'],
      ['canary', undefined],
    ],
  );
});
