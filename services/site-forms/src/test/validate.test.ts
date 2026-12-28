import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseSubmission } from '../validate.js';

const ok = { name: 'Ada', email: 'ada@example.test', message: 'Hello' };

describe('parseSubmission', () => {
  it('accepts one @ and drops unknown keys', () => {
    const parsed = parseSubmission({ ...ok, phone: '+1 (555) 010-0100', extra: 'nope' });
    assert.equal(parsed.kind, 'ok');
    if (parsed.kind !== 'ok') return;
    assert.equal(parsed.value.email, 'ada@example.test');
    assert.equal(parsed.value.phone, '+1 (555) 010-0100');
    assert.equal('extra' in parsed.value, false);
  });

  it('rejects a missing @, a second @, and whitespace in the email', () => {
    assert.deepEqual(parseSubmission({ ...ok, email: 'not-an-email' }), {
      kind: 'invalid',
      reason: 'invalid-email',
    });
    assert.deepEqual(parseSubmission({ ...ok, email: 'a@b@c.test' }), {
      kind: 'invalid',
      reason: 'invalid-email',
    });
    assert.deepEqual(parseSubmission({ ...ok, email: 'a b@c.test' }), {
      kind: 'invalid',
      reason: 'invalid-email',
    });
  });

  it('treats a non-empty honeypot as a drop, including when the email is invalid', () => {
    assert.equal(
      parseSubmission({ ...ok, company_website: 'https://spam.example' }).kind,
      'honeypot',
    );
    assert.equal(parseSubmission({ company_website: 'x', email: 'not-an-email' }).kind, 'honeypot');
    assert.equal(parseSubmission({ ...ok, company_website: '' }).kind, 'ok');
  });

  it('strips control characters and rejects a non-phone character', () => {
    const parsed = parseSubmission({ ...ok, name: 'A\u0000da' });
    assert.equal(parsed.kind, 'ok');
    if (parsed.kind !== 'ok') return;
    assert.equal(parsed.value.name, 'Ada');
    assert.equal(parseSubmission({ ...ok, phone: '555-0100x' }).kind, 'invalid');
  });
});
