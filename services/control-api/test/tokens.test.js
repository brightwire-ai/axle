// Hub-agent token minting (PRD 9.2, 12.2): persona + role -> scopes, hashed at
// rest, written to Secret Manager under the platform--hub-agents-- name,
// resolvable by the authenticator, revocable by id. The token value is never
// audited or logged.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { scopesForRole } from '../src/scopes.js';
import { Tokens, validateHubAgentTokenInput } from '../src/tokens.js';
import { FakeAudit, FakeGcp, MemPool } from './fakes.js';

const hub = { kind: 'hub', slug: null };
const tenants = {
  get: async (slug) => (slug === 'hub' ? { slug: 'hub', namespace: 'hub' } : null),
};

function build({ withHubTenant = true } = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  const tokens = new Tokens({
    pool,
    audit,
    gcp,
    secretTemplate: 'tenant--{slug}--CONTROL_API_TOKEN',
    tenants: withHubTenant ? tenants : { get: async () => null },
    hubSlug: 'hub',
  });
  return { pool, audit, gcp, tokens };
}

test('validation: persona pattern, role set, scope narrowing, secret name pattern', () => {
  assert.throws(
    () => validateHubAgentTokenInput({ kind: 'tenant' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateHubAgentTokenInput({ kind: 'hub-agent', persona: 'Bad', role: 'admin' }),
    /persona/,
  );
  assert.throws(
    () => validateHubAgentTokenInput({ kind: 'hub-agent', persona: 'ops', role: 'root' }),
    /role must be one of/,
  );
  assert.throws(
    () =>
      validateHubAgentTokenInput({
        kind: 'hub-agent',
        persona: 'ops',
        role: 'reviewer',
        scopes: ['runners:create'],
      }),
    /no scopes/,
  );
  assert.throws(
    () =>
      validateHubAgentTokenInput({
        kind: 'hub-agent',
        persona: 'ops',
        role: 'reviewer',
        secretName: 'bad name',
      }),
    /secretName/,
  );
  assert.throws(
    () =>
      validateHubAgentTokenInput({
        kind: 'hub-agent',
        persona: 'ops',
        role: 'reviewer',
        return: false,
        storeInSecretManager: false,
      }),
    /returned or stored/,
  );
  const ok = validateHubAgentTokenInput({
    kind: 'hub-agent',
    persona: 'reliability',
    role: 'reliability',
    scopes: ['telemetry:read', 'directives:restart'],
    secretName: 'platform--hub-agents--CONTROL_API_TOKEN_RELIABILITY',
  });
  assert.deepEqual(ok.scopes, ['telemetry:read', 'directives:restart']);
  assert.equal(ok.label, 'reliability');
});

test('mint hub-agent token: row, Secret Manager version, audit without the token, authenticator resolution, revoke', async () => {
  const { pool, audit, gcp, tokens } = build();
  const out = await tokens.mintHubAgent(
    { kind: 'hub-agent', persona: 'reliability', role: 'reliability', return: true },
    hub,
  );
  assert.match(out.token, /^axh_reliability_[A-Za-z0-9_-]{43}$/);
  assert.equal(out.kind, 'hub-agent');
  assert.equal(out.slug, 'hub');
  assert.deepEqual(out.scopes, scopesForRole('reliability'));
  assert.equal(out.secret.name, 'platform--hub-agents--CONTROL_API_TOKEN_RELIABILITY');
  assert.deepEqual(
    gcp.secrets[out.secret.name].versions,
    [out.token],
    'plaintext written to Secret Manager only',
  );
  const minted = audit.events.find((e) => e.event === 'token.minted');
  assert.equal(minted.actor, 'hub');
  assert.equal(minted.slug, 'hub');
  assert.deepEqual(minted.data.kind, 'hub-agent');
  assert.equal(minted.data.persona, 'reliability');
  assert.equal(minted.data.role, 'reliability');
  assert.equal(minted.data.storedIn, out.secret.name);
  assert.ok(!JSON.stringify(minted).includes(out.token), 'audit never carries the token');
  const row = pool.tables.tokens[0];
  assert.equal(row.token_hash, sha256Hex(out.token));
  assert.ok(!Object.values(row).includes(out.token), 'row stores the hash only');

  const auth = createAuthenticator({
    hubToken: 'H'.repeat(40),
    lookupTenantToken: (h) => tokens.lookup(h),
  });
  const p = await auth.authenticate({ headers: { authorization: `Bearer ${out.token}` } });
  assert.equal(p.kind, 'hub-agent');
  assert.equal(p.persona, 'reliability');
  assert.equal(p.role, 'reliability');
  assert.equal(p.slug, 'hub');
  assert.deepEqual(p.scopes, scopesForRole('reliability'));

  const list = await tokens.listByKind('hub-agent');
  assert.equal(list.length, 1);
  assert.equal(list[0].persona, 'reliability');
  assert.equal(list[0].token, undefined);
  assert.equal(list[0].token_hash, undefined);

  await tokens.revokeById(out.id, hub);
  await assert.rejects(
    auth.authenticate({ headers: { authorization: `Bearer ${out.token}` } }),
    (e) => e.status === 401,
  );
  await assert.rejects(tokens.revokeById(out.id, hub), (e) => e.status === 404);
  assert.ok(audit.events.some((e) => e.event === 'token.revoked' && e.data.kind === 'hub-agent'));
});

test('explicit secretName and persona with dashes; tenant tokens still resolve as kind tenant', async () => {
  const { gcp, tokens } = build();
  const out = await tokens.mintHubAgent(
    {
      kind: 'hub-agent',
      persona: 'model-ops',
      role: 'modelops',
      secretName: 'platform--hub-agents--CONTROL_API_TOKEN_MODELOPS',
    },
    hub,
  );
  assert.equal(out.token, undefined, 'not returned unless asked');
  assert.equal(out.secret.name, 'platform--hub-agents--CONTROL_API_TOKEN_MODELOPS');
  assert.equal(
    tokens.hubAgentSecretNameFor('model-ops'),
    'platform--hub-agents--CONTROL_API_TOKEN_MODEL_OPS',
  );
  assert.equal(Object.keys(gcp.secrets).length, 1);
  const t = await tokens.mint('canary', { return: true, storeInSecretManager: false }, hub);
  const found = await tokens.lookup(sha256Hex(t.token));
  assert.equal(found.kind, 'tenant');
  assert.equal(found.slug, 'canary');
});

test('grantMint: hub-only, admin-only, adds tokens:mint on top of admin', async () => {
  const { tokens } = build();
  assert.throws(
    () =>
      validateHubAgentTokenInput({
        kind: 'hub-agent',
        persona: 'ops',
        role: 'deployment',
        grantMint: true,
      }),
    /grantMint requires role admin/,
  );
  const out = await tokens.mintHubAgent(
    { kind: 'hub-agent', persona: 'carlos', role: 'admin', grantMint: true },
    hub,
  );
  assert.deepEqual(out.scopes, [...scopesForRole('admin'), 'tokens:mint']);
  const plain = await tokens.mintHubAgent(
    { kind: 'hub-agent', persona: 'ops', role: 'admin' },
    hub,
  );
  assert.ok(!plain.scopes.includes('tokens:mint'), 'admin alone never carries tokens:mint');
});

test('delegated mint: a tokens:mint holder mints within its own scopes and nothing more', async () => {
  const { gcp, audit, tokens } = build();
  const carlosRow = await tokens.mintHubAgent(
    { kind: 'hub-agent', persona: 'carlos', role: 'admin', grantMint: true },
    hub,
  );
  const carlos = {
    kind: 'hub-agent',
    persona: 'carlos',
    tokenId: carlosRow.id,
    role: 'admin',
    scopes: carlosRow.scopes,
  };

  const diego = await tokens.mintHubAgent(
    { kind: 'hub-agent', persona: 'diego', role: 'deployment' },
    carlos,
  );
  assert.deepEqual(diego.scopes, scopesForRole('deployment'));
  assert.equal(diego.secret.name, 'platform--hub-agents--CONTROL_API_TOKEN_DIEGO');
  assert.equal(diego.token, undefined);
  const ev = audit.events.filter((e) => e.event === 'token.minted').at(-1);
  assert.equal(ev.actor, 'hub-agent:carlos');

  const deny = (body, re, who = carlos) =>
    assert.rejects(
      tokens.mintHubAgent({ kind: 'hub-agent', ...body }, who),
      (e) => e.status === 403 && re.test(e.message),
    );
  await deny(
    { persona: 'x', role: 'admin', grantMint: true },
    /only the hub token grants tokens:mint/,
  );
  await deny({ persona: 'carlos', role: 'admin' }, /own persona/);
  await deny({ persona: 'x', role: 'reviewer', return: true }, /Secret Manager only/);
  await deny(
    { persona: 'x', role: 'reviewer', secretName: 'tenant--brightwire--CONTROL_API_TOKEN' },
    /secretName is hub-only/,
  );

  // A narrower minter cannot delegate what it lacks, and cannot overwrite a persona that outranks it.
  const narrow = {
    kind: 'hub-agent',
    persona: 'sonya',
    tokenId: 'n',
    role: 'deployment',
    scopes: [...scopesForRole('deployment'), 'tokens:mint'],
  };
  await deny({ persona: 'x', role: 'support' }, /do not hold: requests:approve/, narrow);
  await deny(
    { persona: 'carlos', role: 'reviewer', scopes: ['releases:read'] },
    /holds a token with scopes you do not hold/,
    narrow,
  );
  // Nor replace another minter, even one with identical scopes.
  const peer = { ...carlos, persona: 'mateo', tokenId: 'p' };
  await deny(
    { persona: 'carlos', role: 'reviewer' },
    /holds a token with scopes you do not hold/,
    peer,
  );

  // Tenant and runner principals never reach the delegated path.
  await assert.rejects(
    tokens.mintHubAgent(
      { kind: 'hub-agent', persona: 'x', role: 'reviewer' },
      { kind: 'tenant', slug: 'acme' },
    ),
    (e) => e.status === 403,
  );
  assert.equal(Object.keys(gcp.secrets).length, 2, 'refusals wrote nothing');
});

test('delegated revoke: hub-agent tokens within reach only, never its own, never tenant tokens', async () => {
  const { tokens } = build();
  const carlosRow = await tokens.mintHubAgent(
    {
      kind: 'hub-agent',
      persona: 'carlos',
      role: 'admin',
      grantMint: true,
      return: true,
      storeInSecretManager: false,
    },
    hub,
  );
  const carlos = {
    kind: 'hub-agent',
    persona: 'carlos',
    tokenId: carlosRow.id,
    role: 'admin',
    scopes: carlosRow.scopes,
  };
  const diego = await tokens.mintHubAgent(
    { kind: 'hub-agent', persona: 'diego', role: 'deployment' },
    carlos,
  );
  const mateo = await tokens.mintHubAgent(
    { kind: 'hub-agent', persona: 'mateo', role: 'admin', grantMint: true },
    hub,
  );
  const tenant = await tokens.mint('canary', { return: true, storeInSecretManager: false }, hub);

  await assert.rejects(
    tokens.revokeById(carlosRow.id, carlos),
    (e) => e.status === 403 && /own persona/.test(e.message),
  );
  await assert.rejects(
    tokens.revokeById(mateo.id, carlos),
    (e) => e.status === 403 && /hub token required/.test(e.message),
  );
  await assert.rejects(
    tokens.revokeById(tenant.id, carlos),
    (e) => e.status === 404,
    'tenant tokens are invisible to agents',
  );
  await tokens.revokeById(diego.id, carlos);
  await assert.rejects(tokens.revokeById(diego.id, carlos), (e) => e.status === 404);
});

test('minting refuses when the hub tenant row is missing (409) or Secret Manager is off (503)', async () => {
  const missing = build({ withHubTenant: false });
  await assert.rejects(
    missing.tokens.mintHubAgent(
      { kind: 'hub-agent', persona: 'ops', role: 'admin', return: true },
      hub,
    ),
    (e) => e.status === 409 && /hub tenant/.test(e.message),
  );
  const noGcp = new Tokens({
    pool: new MemPool(),
    audit: new FakeAudit(),
    gcp: null,
    secretTemplate: 't--{slug}--X',
    tenants,
    hubSlug: 'hub',
  });
  await assert.rejects(
    noGcp.mintHubAgent({ kind: 'hub-agent', persona: 'ops', role: 'admin' }, hub),
    (e) => e.status === 503,
  );
  const ok = await noGcp.mintHubAgent(
    { kind: 'hub-agent', persona: 'ops', role: 'admin', return: true, storeInSecretManager: false },
    hub,
  );
  assert.match(ok.token, /^axh_ops_/);
});
