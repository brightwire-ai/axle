import assert from 'node:assert/strict';
import test from 'node:test';
import { assertTenant, bearer, loadPublicKeys, RenderAuth } from '../src/auth.js';
import { keys, otherKeys, renderToken } from './helpers.js';

const pem = (k) => k.publicKey.export({ type: 'spki', format: 'pem' });
const auth = new RenderAuth({ keys: [keys.publicKey] });
const code = (fn) => {
  try {
    fn();
  } catch (err) {
    return `${err.status} ${err.code}`;
  }
  return 'ok';
};

test('a Control API render token verifies to its tenant, caller class and actor', () => {
  const id = auth.verify(renderToken());
  assert.deepEqual(
    { slug: id.slug, caller: id.caller, actor: id.actor },
    { slug: 'acme', caller: 'agent', actor: 'hub-agent:elena' },
  );
});

test('signature, issuer, audience, subject, caller class and expiry are all enforced', () => {
  assert.equal(
    code(() => auth.verify(renderToken({}, { privateKey: otherKeys.privateKey }))),
    '401 unauthorized',
  );
  assert.equal(
    code(() => auth.verify(renderToken({ iss: 'someone-else' }))),
    '401 unauthorized',
  );
  // The governed gateway's audience is not ours, and ours is not the gateway's (gateway jwt.ts checks aud too).
  assert.equal(
    code(() => auth.verify(renderToken({ aud: 'axle-governed-gateway' }))),
    '401 unauthorized',
  );
  assert.equal(
    code(() => auth.verify(renderToken({ sub: 'tenant:other' }))),
    '401 unauthorized',
  );
  assert.equal(
    code(() => auth.verify(renderToken({ caller: 'hub' }))),
    '401 unauthorized',
  );
  assert.equal(
    code(() => auth.verify(renderToken({ slug: 'Bad_Slug', sub: 'tenant:Bad_Slug' }))),
    '401 unauthorized',
  );
  const past = Date.now() - 3_600_000;
  assert.equal(
    code(() => auth.verify(renderToken({}, { now: past }))),
    '401 unauthorized',
  );
  assert.equal(
    code(() => auth.verify(renderToken({}, { header: { alg: 'none' } }))),
    '401 unauthorized',
  );
  assert.equal(
    code(() => auth.verify('not.a.jwt')),
    '401 unauthorized',
  );
  assert.equal(
    code(() => auth.verify('')),
    '401 unauthorized',
  );
});

test('an agent token may live minutes, a module credential days, neither longer than its class maximum', () => {
  const t = Math.floor(Date.now() / 1000);
  assert.equal(
    code(() => auth.verify(renderToken({ iat: t, exp: t + 3600 }))),
    '401 unauthorized',
  );
  assert.equal(
    code(() => auth.verify(renderToken({ caller: 'module', iat: t, exp: t + 30 * 86_400 }))),
    'ok',
  );
  assert.equal(
    code(() => auth.verify(renderToken({ caller: 'module', iat: t, exp: t + 400 * 86_400 }))),
    '401 unauthorized',
  );
});

test('a leaked module credential renders only as the tenant it was minted for', () => {
  const id = auth.verify(renderToken({ caller: 'module', slug: 'acme' }));
  assert.doesNotThrow(() => assertTenant(id, 'acme'));
  assert.equal(
    code(() => assertTenant(id, 'globex')),
    '403 tenant_mismatch',
  );
  assert.equal(
    code(() => assertTenant(id, undefined)),
    '400 invalid_request',
  );
});

test('keys load from PEM, several at once for rotation, Ed25519 only', () => {
  const both = loadPublicKeys(`${pem(keys)}\n${pem(otherKeys)}`);
  assert.equal(both.length, 2);
  const rotating = new RenderAuth({ keys: both });
  assert.equal(rotating.verify(renderToken({}, { privateKey: otherKeys.privateKey })).slug, 'acme');
  assert.throws(() => loadPublicKeys('nothing here'), /no PEM/);
});

test('bearer() reads only the Bearer scheme', () => {
  assert.equal(bearer('Bearer abc'), 'abc');
  assert.equal(bearer('Basic abc'), '');
  assert.equal(bearer(undefined), '');
});
