// LiteLLM webhook (shared secret, tenant resolution, audit mapping, chat post)
// and tenant JWT minting/verification.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { createLitellmHook, LITELLM_EVENT_MAP, resolveTenantFromLitellm } from '../src/hooks.js';
import { TenantJwtSigner, verifyTenantJwt } from '../src/jwt.js';
import { FakeAudit } from './fakes.js';

const SECRET = 's'.repeat(40);
const posts = [];
const chat = { enabled: true, post: async (m, p) => posts.push({ m, p }) };
const tenants = { get: async (s) => (s === 'canary' ? { slug: s } : null) };
const q = (o = {}) => new URLSearchParams(o);

test('tenant resolves from tenant-<slug> key alias, tags or slug-shaped user id; never from free text', () => {
  assert.equal(resolveTenantFromLitellm({ key_alias: 'tenant-canary' }), 'canary');
  assert.equal(resolveTenantFromLitellm({ tags: ['tenant:canary'] }), 'canary');
  assert.equal(resolveTenantFromLitellm({ user_id: 'canary' }), 'canary');
  assert.equal(resolveTenantFromLitellm({ event_message: 'canary is over budget' }), null);
  assert.equal(resolveTenantFromLitellm({ key_alias: 'Tenant Canary' }), null);
});

test('webhook: secret required (query or header), events mapped, audit on the tenant stream, chat post on alerts', async () => {
  const audit = new FakeAudit();
  const hook = createLitellmHook({ secret: SECRET, audit, chat, tenants });
  const body = {
    event: 'budget_crossed',
    event_group: 'key',
    event_message: 'Budget has been exceeded! Key=tenant-canary',
    spend: 0.0000776,
    max_budget: 0.00001,
    key_alias: 'tenant-canary',
    token: 'abc123hash',
  };
  await assert.rejects(hook({ body, query: q(), headers: {} }), /invalid webhook secret/);
  await assert.rejects(
    hook({ body, query: q({ secret: 'wrong' }), headers: {} }),
    /invalid webhook secret/,
  );
  const out = await hook({ body, query: q({ secret: SECRET }), headers: {} });
  assert.equal(out.status, 202);
  assert.equal(out.body.event, 'budget.exceeded');
  assert.equal(out.body.slug, 'canary');
  const ev = audit.events.find((e) => e.event === 'budget.exceeded');
  assert.equal(ev.slug, 'canary');
  assert.equal(ev.actor, 'llm-proxy');
  assert.equal(ev.data.maxBudget, 0.00001);
  assert.equal(posts.length, 1);
  assert.match(posts[0].m, /budget.exceeded.*canary/);
  const out2 = await hook({
    body: { ...body, event: 'threshold_crossed', key_alias: 'tenant-unknown' },
    query: q(),
    headers: { 'x-axle-webhook-secret': SECRET },
  });
  assert.equal(out2.body.event, 'budget.alert');
  assert.equal(out2.body.slug, null, 'unknown tenant is not invented');
  assert.equal(audit.events.at(-1).slug, 'hub');
  assert.equal(LITELLM_EVENT_MAP.spend_tracked, 'budget.spend');
  const unconfigured = createLitellmHook({ secret: '', audit });
  await assert.rejects(unconfigured({ body, query: q(), headers: {} }), /not configured/);
});

test('webhook: team events (budget reconcile teams) resolve the spoke from team_id / team_alias; every event and group recorded with soft budget and team', async () => {
  assert.equal(
    resolveTenantFromLitellm({ team_id: 'axle-tenant-canary', key_alias: 'tenant-other' }),
    'canary',
    'the team wins over a key alias',
  );
  assert.equal(resolveTenantFromLitellm({ team_alias: 'tenant-canary' }), 'canary');
  assert.equal(resolveTenantFromLitellm({ team_id: 'team-random-uuid' }), null);
  const audit = new FakeAudit();
  const sent = [];
  const hook = createLitellmHook({
    secret: SECRET,
    audit,
    chat: { enabled: true, post: async (m) => sent.push(m) },
    tenants,
  });
  const team = {
    event: 'budget_crossed',
    event_group: 'team',
    event_message: 'Team Budget: Budget Crossed',
    spend: 501.2,
    max_budget: 500,
    team_id: 'axle-tenant-canary',
    team_alias: 'tenant-canary',
    token: 'hashed-token-value',
  };
  const out = await hook({ body: team, query: q({ secret: SECRET }), headers: {} });
  assert.deepEqual(
    { event: out.body.event, slug: out.body.slug },
    { event: 'budget.exceeded', slug: 'canary' },
  );
  const ev = audit.events.at(-1);
  assert.deepEqual(
    {
      group: ev.data.eventGroup,
      teamId: ev.data.teamId,
      teamAlias: ev.data.teamAlias,
      keyAlias: ev.data.keyAlias,
    },
    { group: 'team', teamId: 'axle-tenant-canary', teamAlias: 'tenant-canary', keyAlias: null },
  );
  assert.match(sent[0], /budget\.exceeded\*\* for tenant \*\*canary\*\* \(team\)/);
  const soft = {
    event: 'soft_budget_crossed',
    event_group: 'key',
    event_message: 'Soft Budget Crossed: Total Soft Budget:`48`',
    spend: 48.5,
    max_budget: 60,
    soft_budget: 48,
    key_alias: 'hub-miguel',
    team_id: 'axle-hub',
    team_alias: 'hub',
    projected_spend: 70.1,
  };
  const out2 = await hook({ body: soft, query: q({ secret: SECRET }), headers: {} });
  assert.equal(out2.body.event, 'budget.alert');
  const ev2 = audit.events.at(-1);
  assert.equal(ev2.slug, 'hub', 'hub persona keys land on the hub stream');
  assert.deepEqual(
    { soft: ev2.data.softBudget, projected: ev2.data.projectedSpend },
    { soft: 48, projected: 70.1 },
  );
  assert.match(sent[1], /\(key hub-miguel\).*soft 48/);
  const projected = await hook({
    body: { ...soft, event: 'projected_limit_exceeded' },
    query: q({ secret: SECRET }),
    headers: {},
  });
  assert.equal(projected.body.event, 'budget.alert');
  const other = await hook({
    body: { ...soft, event: 'some_future_event' },
    query: q({ secret: SECRET }),
    headers: {},
  });
  assert.equal(other.body.event, 'budget.event', 'an unknown event is still recorded');
});

test('tenant JWT: EdDSA, 1h, slug-bound; expired and foreign-key tokens fail verification', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const t = Date.parse('2026-09-21T00:00:00Z');
  const signer = new TenantJwtSigner({ privateKeyPem: pem, ttlSeconds: 3600, now: () => t });
  const minted = signer.mint('canary');
  assert.equal(minted.expiresAt, '2026-09-21T01:00:00.000Z');
  const v = verifyTenantJwt(minted.token, signer.publicKeyPem, () => t + 1000);
  assert.deepEqual({ ok: v.ok, slug: v.slug }, { ok: true, slug: 'canary' });
  assert.equal(
    verifyTenantJwt(minted.token, signer.publicKeyPem, () => t + 3601 * 1000).reason,
    'expired',
  );
  assert.equal(
    signer.mint('canary', 60).expiresAt,
    '2026-09-21T00:01:00.000Z',
    'ttl may be shortened',
  );
  assert.equal(
    signer.mint('canary', 99999).expiresAt,
    '2026-09-21T01:00:00.000Z',
    'never lengthened',
  );
  assert.equal(signer.mint('canary', 5).expiresAt, '2026-09-21T00:01:00.000Z', 'floor 60 s');
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  assert.equal(verifyTenantJwt(minted.token, other, () => t).reason, 'signature');
  assert.throws(
    () =>
      new TenantJwtSigner({
        privateKeyPem: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
          type: 'pkcs8',
          format: 'pem',
        }),
      }),
    /Ed25519/,
  );
});
