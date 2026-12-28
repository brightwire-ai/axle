/** Mailgun signature verification: valid, invalid, skew, replay. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeSignature, ReplayCache, verifySignature } from '../signature.js';

const KEY = 'test-signing-key';
const NOW = 1_700_000_000_000;
const ts = String(Math.floor(NOW / 1000));

function signed(token = 'tok-1', timestamp = ts, key = KEY) {
  return { timestamp, token, signature: computeSignature(key, timestamp, token) };
}

describe('verifySignature', () => {
  const opts = { key: KEY, skewSeconds: 300, nowMs: () => NOW };

  it('accepts a valid signature', () => {
    assert.deepEqual(verifySignature(signed(), opts), { ok: true });
  });

  it('rejects a signature computed with another key', () => {
    assert.deepEqual(verifySignature(signed('tok', ts, 'other-key'), opts), {
      ok: false,
      reason: 'mismatch',
    });
  });

  it('rejects tampered fields and malformed hex', () => {
    const s = signed();
    assert.equal(verifySignature({ ...s, token: 'tok-2' }, opts).ok, false);
    assert.deepEqual(verifySignature({ ...s, signature: 'zz' }, opts), {
      ok: false,
      reason: 'mismatch',
    });
    assert.deepEqual(verifySignature({ ...s, signature: s.signature.slice(2) }, opts), {
      ok: false,
      reason: 'mismatch',
    });
  });

  it('requires all three fields', () => {
    assert.deepEqual(verifySignature({ token: 't', signature: 's' }, opts), {
      ok: false,
      reason: 'missing',
    });
    assert.deepEqual(verifySignature({}, opts), { ok: false, reason: 'missing' });
    assert.deepEqual(verifySignature({ timestamp: ts, token: 123, signature: 's' }, opts), {
      ok: false,
      reason: 'missing',
    });
  });

  it('rejects timestamps outside the skew window (both directions)', () => {
    const old = String(Math.floor(NOW / 1000) - 301);
    const future = String(Math.floor(NOW / 1000) + 301);
    assert.deepEqual(verifySignature(signed('t', old), opts), { ok: false, reason: 'skew' });
    assert.deepEqual(verifySignature(signed('t', future), opts), { ok: false, reason: 'skew' });
    assert.deepEqual(verifySignature(signed('t', String(Math.floor(NOW / 1000) - 299)), opts), {
      ok: true,
    });
    assert.deepEqual(verifySignature(signed('t', 'not-a-number'), opts), {
      ok: false,
      reason: 'timestamp',
    });
  });

  it('rejects a replayed token but accepts distinct tokens', () => {
    const replay = new ReplayCache();
    const o = { ...opts, replay };
    assert.deepEqual(verifySignature(signed('once'), o), { ok: true });
    assert.deepEqual(verifySignature(signed('once'), o), { ok: false, reason: 'replay' });
    assert.deepEqual(verifySignature(signed('twice'), o), { ok: true });
  });

  it('does not record tokens from failed verifications', () => {
    const replay = new ReplayCache();
    const o = { ...opts, replay };
    assert.equal(verifySignature(signed('x', ts, 'wrong'), o).ok, false);
    assert.deepEqual(verifySignature(signed('x'), o), { ok: true });
  });
});

describe('ReplayCache', () => {
  it('expires entries after the TTL', () => {
    const c = new ReplayCache(1000, 100);
    assert.equal(c.checkAndRecord('a', 0), false);
    assert.equal(c.checkAndRecord('a', 500), true);
    assert.equal(c.checkAndRecord('a', 1001), false);
  });
  it('evicts the oldest entries beyond max', () => {
    const c = new ReplayCache(60_000, 3);
    for (const k of ['a', 'b', 'c', 'd']) c.checkAndRecord(k, 0);
    assert.equal(c.size, 3);
    assert.equal(c.checkAndRecord('a', 1), false, 'a was evicted so it is new again');
    assert.equal(c.checkAndRecord('d', 1), true);
  });
});
