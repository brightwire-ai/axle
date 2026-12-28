import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAuthenticator,
  mintHubAgentToken,
  mintRunnerBootstrapToken,
  mintTenantToken,
  parseBearer,
  requireHub,
  requireTenantScope,
  safeEqual,
  sha256Hex,
} from '../src/auth.js';
import { HttpError } from '../src/http.js';

const HUB = 'h'.repeat(48);

function req(auth) {
  return { headers: auth ? { authorization: auth } : {} };
}

test('parseBearer accepts only well-formed bearer headers', () => {
  assert.equal(parseBearer('Bearer abc.def-ghi'), 'abc.def-ghi');
  assert.equal(parseBearer('bearer abc'), null);
  assert.equal(parseBearer('Basic abc'), null);
  assert.equal(parseBearer(undefined), null);
  assert.equal(parseBearer('Bearer '), null);
});

test('missing or wrong token -> 401; hub token -> hub principal', async () => {
  const auth = createAuthenticator({ hubToken: HUB, lookupTenantToken: async () => null });
  await assert.rejects(auth.authenticate(req()), (e) => e instanceof HttpError && e.status === 401);
  await assert.rejects(
    auth.authenticate(req('Bearer nope')),
    (e) => e instanceof HttpError && e.status === 401,
  );
  assert.deepEqual(await auth.authenticate(req(`Bearer ${HUB}`)), { kind: 'hub', slug: null });
});

test('tenant token resolves by sha256 hash and is scoped to its slug', async () => {
  const { token, hash } = mintTenantToken('acme');
  assert.match(token, /^axt_acme_[A-Za-z0-9_-]{40,}$/);
  assert.equal(hash, sha256Hex(token));
  const auth = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => (h === hash ? { id: 't1', slug: 'acme' } : null),
  });
  const p = await auth.authenticate(req(`Bearer ${token}`));
  assert.equal(p.kind, 'tenant');
  assert.equal(p.slug, 'acme');
  assert.throws(
    () => requireHub(p),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => requireTenantScope(p, 'acme'));
  assert.throws(
    () => requireTenantScope(p, 'other'),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => requireTenantScope({ kind: 'hub' }, 'other'));
});

test('authenticator refuses to build without a hub token (fail closed)', () => {
  assert.throws(() => createAuthenticator({ hubToken: '', lookupTenantToken: async () => null }));
});

test('safeEqual compares without throwing on length mismatch', () => {
  assert.equal(safeEqual('a', 'a'), true);
  assert.equal(safeEqual('a', 'ab'), false);
});

test('hub-agent token resolves with kind, persona, role and scopes; runner bootstrap token resolves via the runner lookup', async () => {
  const agent = mintHubAgentToken('reliability');
  assert.match(agent.token, /^axh_reliability_[A-Za-z0-9_-]{43}$/);
  const runner = mintRunnerBootstrapToken('0123456789abcdef');
  assert.match(runner.token, /^axr_01234567_[A-Za-z0-9_-]{43}$/);
  const auth = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) =>
      h === agent.hash
        ? {
            id: 'k1',
            slug: 'hub',
            kind: 'hub-agent',
            role: 'reliability',
            persona: 'reliability',
            scopes: ['telemetry:read'],
          }
        : null,
    lookupRunnerToken: async (h) =>
      h === runner.hash ? { runnerId: '0123456789abcdef', slug: 'hub' } : null,
  });
  const a = await auth.authenticate(req(`Bearer ${agent.token}`));
  assert.deepEqual(a, {
    kind: 'hub-agent',
    slug: 'hub',
    tokenId: 'k1',
    role: 'reliability',
    persona: 'reliability',
    scopes: ['telemetry:read'],
  });
  assert.throws(
    () => requireHub(a),
    (e) => e.status === 403,
  );
  assert.throws(
    () => requireTenantScope(a, 'hub'),
    (e) => e.status === 403,
    'hub-agent is not a tenant token',
  );
  const r = await auth.authenticate(req(`Bearer ${runner.token}`));
  assert.equal(r.kind, 'runner');
  assert.equal(r.runnerId, '0123456789abcdef');
  assert.throws(
    () => requireHub(r),
    (e) => e.status === 403,
  );
  await assert.rejects(auth.authenticate(req('Bearer axr_01234567_nope')), (e) => e.status === 401);
  const noRunner = createAuthenticator({ hubToken: HUB, lookupTenantToken: async () => null });
  await assert.rejects(
    noRunner.authenticate(req(`Bearer ${runner.token}`)),
    (e) => e.status === 401,
    'without a runner lookup, runner tokens are invalid',
  );
  assert.throws(() => mintHubAgentToken('Bad Persona'));
});
