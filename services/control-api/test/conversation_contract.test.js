// D4.1: the conversation contract accepts well-formed secret-free envelopes,
// and every failure mode refuses closed with a typed code.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkGrant,
  MESSAGE_TYPES,
  publicView,
  REFUSAL_CODES,
  validateBrief,
  validateResult,
} from '../src/conversation-contract.js';

const GRANT_ID = 'grant-test-1';
const FUTURE = '2027-01-01T00:00:00.000Z';
const PAST = '2025-01-01T00:00:00.000Z';

function validBrief() {
  return {
    type: MESSAGE_TYPES.BRIEF,
    id: 'brief-1',
    actor: 'engineering',
    fromSlug: 'hub',
    fromPersona: 'engineering',
    toSlug: 'acme',
    toPersona: 'main',
    ticketId: 'card-9000000000000001048',
    grantId: GRANT_ID,
    expiresAt: FUTURE,
    message: 'Please review the queued request.',
  };
}

function validResult() {
  return {
    type: MESSAGE_TYPES.RESULT,
    id: 'result-1',
    actor: 'main',
    fromSlug: 'acme',
    fromPersona: 'main',
    toSlug: 'hub',
    toPersona: 'engineering',
    ticketId: 'card-9000000000000001048',
    grantId: GRANT_ID,
    expiresAt: FUTURE,
    briefId: 'brief-1',
    status: 'succeeded',
    summary: 'Done.',
  };
}

function validGrant() {
  return {
    id: GRANT_ID,
    actor: 'engineering',
    slug: 'hub',
    persona: 'engineering',
    expiresAt: FUTURE,
    revoked: false,
  };
}

test('a well-formed brief validates', () => {
  const out = validateBrief(validBrief());
  assert.equal(out.ok, true);
  assert.equal(out.value.type, MESSAGE_TYPES.BRIEF);
});

test('a well-formed result validates', () => {
  const out = validateResult(validResult());
  assert.equal(out.ok, true);
  assert.equal(out.value.briefId, 'brief-1');
});

test('missing required fields refuse invalid_schema', () => {
  const brief = validBrief();
  delete brief.grantId;
  assert.equal(validateBrief(brief).code, REFUSAL_CODES.INVALID_SCHEMA);
  const result = validResult();
  delete result.briefId;
  assert.equal(validateResult(result).code, REFUSAL_CODES.INVALID_SCHEMA);
});

test('wrong message type refuses', () => {
  assert.equal(validateBrief(validResult()).code, REFUSAL_CODES.INVALID_SCHEMA);
  assert.equal(
    validateBrief({ ...validBrief(), type: MESSAGE_TYPES.RESULT }).code,
    REFUSAL_CODES.INVALID_SCHEMA,
  );
});

test('secret-shaped fields refuse secret_field', () => {
  assert.equal(validateBrief({ ...validBrief(), token: 'x' }).code, REFUSAL_CODES.SECRET_FIELD);
  assert.equal(validateResult({ ...validResult(), apiKey: 'x' }).code, REFUSAL_CODES.SECRET_FIELD);
  assert.equal(
    validateBrief({ ...validBrief(), nested: { password: 'x' } }).code,
    REFUSAL_CODES.SECRET_FIELD,
  );
});

test('unknown fields refuse invalid_schema', () => {
  assert.equal(validateBrief({ ...validBrief(), extra: 1 }).code, REFUSAL_CODES.INVALID_SCHEMA);
});

test('non-object envelopes refuse invalid_schema', () => {
  assert.equal(validateBrief('nope').code, REFUSAL_CODES.INVALID_SCHEMA);
  assert.equal(validateResult(null).code, REFUSAL_CODES.INVALID_SCHEMA);
});

test('publicView keeps only whitelisted metadata', () => {
  const view = publicView({ ...validResult(), message: 'body', summary: 'hidden', extra: 'no' });
  assert.deepEqual(
    Object.keys(view).sort(),
    [
      'actor',
      'briefId',
      'expiresAt',
      'fromPersona',
      'fromSlug',
      'grantId',
      'id',
      'status',
      'ticketId',
      'toPersona',
      'toSlug',
      'type',
    ].sort(),
  );
  assert.equal(view.summary, undefined);
});

test('checkGrant passes for a bound live grant', () => {
  const out = checkGrant(validGrant(), {
    now: '2026-10-04T00:00:00.000Z',
    caller: { actor: 'engineering', slug: 'hub', persona: 'engineering' },
    killSwitch: false,
  });
  assert.equal(out.ok, true);
});

test('expired grant refuses grant_expired', () => {
  const grant = { ...validGrant(), expiresAt: PAST };
  const out = checkGrant(grant, {
    now: '2026-10-04T00:00:00.000Z',
    caller: { actor: 'engineering', slug: 'hub', persona: 'engineering' },
  });
  assert.equal(out.code, REFUSAL_CODES.GRANT_EXPIRED);
});

test('revoked grant refuses grant_revoked even before expiry', () => {
  const grant = { ...validGrant(), revoked: true };
  const out = checkGrant(grant, {
    now: '2026-10-04T00:00:00.000Z',
    caller: { actor: 'engineering', slug: 'hub', persona: 'engineering' },
  });
  assert.equal(out.code, REFUSAL_CODES.GRANT_REVOKED);
});

test('binding mismatch refuses grant_unbound', () => {
  const out = checkGrant(validGrant(), {
    now: '2026-10-04T00:00:00.000Z',
    caller: { actor: 'reviewer', slug: 'hub', persona: 'engineering' },
  });
  assert.equal(out.code, REFUSAL_CODES.GRANT_UNBOUND);
  const missing = checkGrant(validGrant(), { now: '2026-10-04T00:00:00.000Z' });
  assert.equal(missing.code, REFUSAL_CODES.GRANT_UNBOUND);
});

test('kill switch refuses kill_switch last, after grant validity', () => {
  const out = checkGrant(validGrant(), {
    now: '2026-10-04T00:00:00.000Z',
    caller: { actor: 'engineering', slug: 'hub', persona: 'engineering' },
    killSwitch: true,
  });
  assert.equal(out.code, REFUSAL_CODES.KILL_SWITCH);
  const expired = checkGrant(
    { ...validGrant(), expiresAt: PAST },
    {
      now: '2026-10-04T00:00:00.000Z',
      caller: { actor: 'engineering', slug: 'hub', persona: 'engineering' },
      killSwitch: true,
    },
  );
  assert.equal(expired.code, REFUSAL_CODES.GRANT_EXPIRED);
});
