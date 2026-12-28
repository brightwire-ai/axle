import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfirmationStore } from '../src/confirmations.js';

const action = {
  subject: 'sub-1',
  action: 'request.approve',
  payloadHash: 'abc',
  resource: 'request:1',
};

test('a confirmation is one use and bound to the person and payload', () => {
  const clock = 1_000;
  const store = new ConfirmationStore({ now: () => clock, ttlMs: 50 });
  const created = store.create(action);
  assert.throws(() => store.consume({ id: created.id, ...action }), /not been accepted/);
  store.accept({ id: created.id, subject: action.subject });
  assert.equal(store.consume({ id: created.id, ...action }).subject, 'sub-1');
  assert.throws(() => store.consume({ id: created.id, ...action }), /already used/);
  const other = store.create(action);
  assert.throws(
    () => store.consume({ id: other.id, ...action, subject: 'sub-2' }),
    /does not match/,
  );
  assert.throws(
    () => store.consume({ id: other.id, ...action, payloadHash: 'zzz' }),
    /does not match/,
  );
});

test('an expired confirmation cannot be reused by waiting', () => {
  let clock = 1_000;
  const store = new ConfirmationStore({ now: () => clock, ttlMs: 10 });
  const created = store.create(action);
  clock = 1_011;
  assert.throws(() => store.consume({ id: created.id, ...action }), /expired/);
});

// WR05: a publisher confirmation (subject publisher:<slug>) is proven by the ID token nonce, not a browser accept.
test('a nonce-bound publisher confirmation is consumed once with the right nonce and never accepted in the browser', () => {
  let clock = 1_000;
  const store = new ConfirmationStore({ now: () => clock, ttlMs: 50 });
  const pub = {
    subject: 'publisher:acme',
    action: 'site-publish.pulse',
    payloadHash: 'h1',
    resource: 'request:1',
  };
  const created = store.create({ ...pub, nonce: 'n-1-0123456789abcdef' });
  assert.equal(created.nonce, 'n-1-0123456789abcdef');
  assert.throws(
    () => store.accept({ id: created.id, subject: 'publisher:acme' }),
    /ID token nonce/,
  );
  assert.throws(() => store.consume({ id: created.id, ...pub }), /not been accepted/);
  const { payloadHash, ...bind } = pub;
  assert.throws(
    () => store.consumeWithNonce({ id: created.id, ...bind, nonce: 'n-2-0123456789abcdef' }),
    (e) => e.status === 403 && /nonce/.test(e.message),
  );
  assert.throws(
    () =>
      store.consumeWithNonce({
        id: created.id,
        ...bind,
        subject: 'publisher:other',
        nonce: 'n-1-0123456789abcdef',
      }),
    /does not match/,
  );
  assert.throws(
    () =>
      store.consumeWithNonce({
        id: created.id,
        ...bind,
        action: 'request.approve',
        nonce: 'n-1-0123456789abcdef',
      }),
    /does not match/,
  );
  const used = store.consumeWithNonce({ id: created.id, ...bind, nonce: 'n-1-0123456789abcdef' });
  assert.equal(used.payloadHash, payloadHash);
  assert.throws(
    () => store.consumeWithNonce({ id: created.id, ...bind, nonce: 'n-1-0123456789abcdef' }),
    /already used/,
  );
  // a human confirmation carries no nonce and cannot be consumed by nonce
  const human = store.create(action);
  assert.throws(
    () =>
      store.consumeWithNonce({
        id: human.id,
        subject: action.subject,
        action: action.action,
        resource: action.resource,
        nonce: 'x',
      }),
    /nonce/,
  );
  const late = store.create({ ...pub, nonce: 'n-3-0123456789abcdef' });
  clock = 1_051;
  assert.throws(
    () => store.consumeWithNonce({ id: late.id, ...bind, nonce: 'n-3-0123456789abcdef' }),
    /expired/,
  );
});
