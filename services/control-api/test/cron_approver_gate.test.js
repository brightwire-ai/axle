import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cronsDigestOf as sidecarCronsDigest,
  normalizeTemplateCrons as sidecarNormalizeCrons,
} from '../../sidecar/src/templates.js';
import {
  CRON_SIDE_EFFECT_CLASSES,
  cronsDigestOf,
  normalizeTemplateCrons,
} from '../src/specialist-templates.js';
import {
  cleanCrons,
  normalizeSpecialist,
  CRON_SIDE_EFFECT_CLASSES as SPECIALIST_SIDE_EFFECT_CLASSES,
} from '../src/specialists.js';

const BASE_CRON = {
  name: 'weekly-notice',
  cron: '0 9 * * 1',
  message: 'Send the weekly summary to the approved distribution list.',
};

const VALID_APPROVAL = {
  approver: 'spoke-admin@example.com',
  cap: 10,
  expiresAt: '2027-06-30T23:59:59Z',
};

function specialistBody(crons) {
  return {
    id: 'ops-helper',
    name: 'Ops Helper',
    description: 'Send ops digests. Do not send legal correspondence.',
    delegate: 'Send ops tasks. Do not send contracts.',
    requestedBy: 'Requester',
    instructions: 'Run scheduled operations checks and keep concise status logs.',
    crons,
  };
}

test('sideEffectClass constants match across control-api and sidecar', () => {
  assert.deepEqual(SPECIALIST_SIDE_EFFECT_CLASSES, ['read', 'internal_write', 'send', 'delete']);
  assert.deepEqual(CRON_SIDE_EFFECT_CLASSES, SPECIALIST_SIDE_EFFECT_CLASSES);
});

test('legacy crons omitting sideEffectClass stay backward compatible and keep identical digests', () => {
  const cleaned = cleanCrons([BASE_CRON], 'ops-helper');
  assert.equal(cleaned.length, 1);
  assert.equal('sideEffectClass' in cleaned[0], false);
  assert.equal('approver' in cleaned[0], false);
  assert.equal('cap' in cleaned[0], false);
  assert.equal('expiresAt' in cleaned[0], false);

  const normalized = normalizeSpecialist(specialistBody([BASE_CRON]));
  assert.equal(normalized.crons.length, 1);
  assert.deepEqual(normalizeTemplateCrons([BASE_CRON]), sidecarNormalizeCrons([BASE_CRON]));
  assert.equal(cronsDigestOf(cleaned), sidecarCronsDigest([BASE_CRON]));
});

test('read and internal_write crons do not require approver, cap, or expiresAt', () => {
  for (const sideEffectClass of ['read', 'internal_write']) {
    const job = { ...BASE_CRON, sideEffectClass };
    const cleaned = cleanCrons([job], 'ops-helper');
    assert.equal(cleaned[0].sideEffectClass, sideEffectClass);
    assert.equal('approver' in cleaned[0], false);
    assert.equal('cap' in cleaned[0], false);
    assert.equal('expiresAt' in cleaned[0], false);

    assert.deepEqual(normalizeTemplateCrons([job]), sidecarNormalizeCrons([job]));
    assert.equal(cronsDigestOf(cleaned), sidecarCronsDigest([job]));
  }
});

test('send and delete crons succeed with valid approver, positive integer cap, and ISO-8601 expiresAt', () => {
  for (const sideEffectClass of ['send', 'delete']) {
    const job = { ...BASE_CRON, sideEffectClass, ...VALID_APPROVAL };
    const cleaned = cleanCrons([job], 'ops-helper');
    assert.equal(cleaned[0].sideEffectClass, sideEffectClass);
    assert.equal(cleaned[0].approver, 'spoke-admin@example.com');
    assert.equal(cleaned[0].cap, 10);
    assert.equal(cleaned[0].expiresAt, '2027-06-30T23:59:59Z');

    // Control API and sidecar template normalizers agree and match cleanCrons digest.
    assert.deepEqual(normalizeTemplateCrons([job]), sidecarNormalizeCrons([job]));
    assert.equal(cronsDigestOf(cleaned), sidecarCronsDigest([job]));

    // Explicit timezone offset is also accepted.
    const withOffset = { ...job, expiresAt: '2027-06-30T18:00:00-05:00' };
    assert.equal(cleanCrons([withOffset], 'ops-helper')[0].expiresAt, '2027-06-30T18:00:00-05:00');
    assert.deepEqual(normalizeTemplateCrons([withOffset]), sidecarNormalizeCrons([withOffset]));
  }
});

test('send and delete crons without approver, cap, or expiresAt are refused naming the missing field', () => {
  for (const sideEffectClass of ['send', 'delete']) {
    const missingApprover = {
      ...BASE_CRON,
      sideEffectClass,
      cap: VALID_APPROVAL.cap,
      expiresAt: VALID_APPROVAL.expiresAt,
    };
    assert.throws(
      () => cleanCrons([missingApprover], 'ops-helper'),
      (err) => err.status === 400 && /cron\.approver/.test(err.message),
    );
    assert.throws(() => normalizeTemplateCrons([missingApprover]), /cron\.approver/);
    assert.throws(() => sidecarNormalizeCrons([missingApprover]), /cron\.approver/);

    const missingCap = {
      ...BASE_CRON,
      sideEffectClass,
      approver: VALID_APPROVAL.approver,
      expiresAt: VALID_APPROVAL.expiresAt,
    };
    assert.throws(
      () => cleanCrons([missingCap], 'ops-helper'),
      (err) => err.status === 400 && /cron\.cap/.test(err.message),
    );
    assert.throws(() => normalizeTemplateCrons([missingCap]), /cron\.cap/);
    assert.throws(() => sidecarNormalizeCrons([missingCap]), /cron\.cap/);

    const missingExpires = {
      ...BASE_CRON,
      sideEffectClass,
      approver: VALID_APPROVAL.approver,
      cap: VALID_APPROVAL.cap,
    };
    assert.throws(
      () => cleanCrons([missingExpires], 'ops-helper'),
      (err) => err.status === 400 && /cron\.expiresAt/.test(err.message),
    );
    assert.throws(() => normalizeTemplateCrons([missingExpires]), /cron\.expiresAt/);
    assert.throws(() => sidecarNormalizeCrons([missingExpires]), /cron\.expiresAt/);
  }
});

test('malformed sideEffectClass, approver, cap, or expiresAt fail closed identically in all validators', () => {
  const cases = [
    [{ ...BASE_CRON, sideEffectClass: 'external' }, /cron\.sideEffectClass/],
    [{ ...BASE_CRON, sideEffectClass: '' }, /cron\.sideEffectClass/],
    [{ ...BASE_CRON, sideEffectClass: 42 }, /cron\.sideEffectClass/],
    [{ ...BASE_CRON, sideEffectClass: 'send', ...VALID_APPROVAL, approver: '' }, /cron\.approver/],
    [
      { ...BASE_CRON, sideEffectClass: 'send', ...VALID_APPROVAL, approver: '   ' },
      /cron\.approver/,
    ],
    [
      { ...BASE_CRON, sideEffectClass: 'send', ...VALID_APPROVAL, approver: 'bad\u0007approver' },
      /cron\.approver/,
    ],
    [{ ...BASE_CRON, sideEffectClass: 'send', ...VALID_APPROVAL, cap: 0 }, /cron\.cap/],
    [{ ...BASE_CRON, sideEffectClass: 'send', ...VALID_APPROVAL, cap: -5 }, /cron\.cap/],
    [{ ...BASE_CRON, sideEffectClass: 'send', ...VALID_APPROVAL, cap: 1.5 }, /cron\.cap/],
    [{ ...BASE_CRON, sideEffectClass: 'send', ...VALID_APPROVAL, cap: '5' }, /cron\.cap/],
    [{ ...BASE_CRON, sideEffectClass: 'send', ...VALID_APPROVAL, cap: true }, /cron\.cap/],
    [
      { ...BASE_CRON, sideEffectClass: 'delete', ...VALID_APPROVAL, expiresAt: 'tomorrow' },
      /cron\.expiresAt/,
    ],
    [
      { ...BASE_CRON, sideEffectClass: 'delete', ...VALID_APPROVAL, expiresAt: '2027-06-30' },
      /cron\.expiresAt/,
    ],
    [
      {
        ...BASE_CRON,
        sideEffectClass: 'delete',
        ...VALID_APPROVAL,
        expiresAt: '2027-06-30T12:00:00',
      },
      /cron\.expiresAt/,
    ],
    [
      {
        ...BASE_CRON,
        sideEffectClass: 'delete',
        ...VALID_APPROVAL,
        expiresAt: '2026-02-30T00:00:00Z',
      },
      /cron\.expiresAt/,
    ],
  ];

  for (const [job, pattern] of cases) {
    assert.throws(
      () => cleanCrons([job], 'ops-helper'),
      (err) => err.status === 400 && pattern.test(err.message),
      `cleanCrons should reject ${JSON.stringify(job)}`,
    );
    assert.throws(
      () => normalizeTemplateCrons([job]),
      pattern,
      `control-api normalizeTemplateCrons should reject ${JSON.stringify(job)}`,
    );
    assert.throws(
      () => sidecarNormalizeCrons([job]),
      pattern,
      `sidecar normalizeTemplateCrons should reject ${JSON.stringify(job)}`,
    );
  }
});
