// Hub-mediated cross-spoke async handoff broker tests (#2266).
// Covers default-off fail closed, directed spoke-pair allowlist, peer hub-admin isolation,
// IDs-only run-turn wakes, redaction & private-key refusal, bounded maxExchanges,
// durable assistant_rate quotas, idempotency, optional metadata-only Planka mirror, and purge.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import {
  buildSourceSpokeCallback,
  buildTargetSpokeWake,
  parseSpokeHandoffRoutes,
  SpokeHandoffs,
} from '../src/spoke-handoffs.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, MemPool } from './fakes.js';

const HUB_TOKEN = 'hub-secret-token-for-spoke-handoff-tests';
const SLUGS = ['hub', 'maint-spoke', 'hub-admin-a', 'hub-admin-b'];

async function makeEnv({
  enabled = true,
  routes = [{ from: 'maint-spoke', to: ['hub-admin-a', 'hub-admin-b'], targetPersona: 'main' }],
  maxExchanges = 2,
  dailyPerSource = 20,
  hourlyPerHub = 30,
  notifySource = true,
  plankaMirror = { enabled: false },
  now = () => Date.parse('2026-12-15T16:00:00Z'),
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const tenants = {
    list: async () =>
      SLUGS.map((slug) => ({ slug, namespace: slug === 'hub' ? 'hub' : `tenant-${slug}` })),
    get: async (slug) =>
      SLUGS.includes(slug) ? { slug, namespace: slug === 'hub' ? 'hub' : `tenant-${slug}` } : null,
    mustExist: async (slug) => {
      if (!SLUGS.includes(slug)) {
        const err = new Error(`unknown tenant ${slug}`);
        err.status = 404;
        throw err;
      }
      return { slug, namespace: slug === 'hub' ? 'hub' : `tenant-${slug}` };
    },
  };
  const tokens = new Tokens({
    pool,
    audit,
    gcp: null,
    secretTemplate: 'tenant--{slug}--CONTROL_API_TOKEN',
    tenants,
    hubSlug: 'hub',
  });
  const minted = {};
  for (const slug of ['maint-spoke', 'hub-admin-a', 'hub-admin-b']) {
    const out = await tokens.mint(
      slug,
      { label: `${slug}-test`, return: true, storeInSecretManager: false },
      { kind: 'hub' },
    );
    minted[slug] = out.token;
  }
  const obs = await tokens.mintObserver({ label: 'obs-test', expiresInDays: 7 }, { kind: 'hub' });
  const createdDirectives = [];
  const directives = {
    listByTicket: async (slug, ticket) =>
      createdDirectives.filter((d) => d.slug === slug && d.ticket === ticket),
    create: async (slug, spec, meta) => {
      const row = {
        id: `dir-${createdDirectives.length + 1}`,
        slug,
        status: 'queued',
        ...spec,
        meta,
      };
      createdDirectives.push(row);
      return row;
    },
  };
  const plankaCalls = [];
  const planka = {
    createCard: async (payload) => {
      plankaCalls.push({ op: 'createCard', payload });
      return { id: `card-${plankaCalls.length}` };
    },
    moveCard: async (cardId, listId) => {
      plankaCalls.push({ op: 'moveCard', cardId, listId });
      return { id: cardId, listId };
    },
  };
  const spokeHandoffs = new SpokeHandoffs({
    directives,
    planka,
    audit,
    hubSlug: 'hub',
    now,
    cfg: {
      enabled,
      routes,
      maxExchanges,
      dailyPerSource,
      hourlyPerHub,
      notifySource,
      plankaMirror,
    },
  });
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: (h) => tokens.lookup(h),
    observerTokensEnabled: true,
  });
  const router = buildRouter({
    tenants,
    directives,
    telemetry: {},
    requests: {},
    tokens,
    observerTokensEnabled: true,
    spokeHandoffs,
    audit,
    breakglass: {},
    hubSlug: 'hub',
  });
  const handler = createHandler({ router, authenticator });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const req = async (method, path, { token, body } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };
  return {
    req,
    minted,
    observerToken: obs.token,
    createdDirectives,
    plankaCalls,
    audit,
    spokeHandoffs,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('parseSpokeHandoffRoutes validates directed routes and rejects self-routing or bad JSON', () => {
  assert.deepEqual(parseSpokeHandoffRoutes(''), []);
  assert.deepEqual(
    parseSpokeHandoffRoutes('[{"from":"maint-spoke","to":["hub-admin-a","hub-admin-b"]}]'),
    [{ from: 'maint-spoke', to: ['hub-admin-a', 'hub-admin-b'], targetPersona: 'main' }],
  );
  assert.throws(() => parseSpokeHandoffRoutes('{bad'), /valid JSON/);
  assert.throws(
    () => parseSpokeHandoffRoutes([{ from: 'maint-spoke', to: ['maint-spoke'] }]),
    /route maint-spoke to itself/,
  );
  assert.throws(
    () => parseSpokeHandoffRoutes([{ from: 'maint-spoke', to: ['hub-admin-a'], extra: 1 }]),
    /unexpected field/,
  );
});

test('disabled by default (fail closed 404 on every spoke handoff route)', async () => {
  const env = await makeEnv({ enabled: false });
  try {
    const createRes = await env.req('POST', '/api/tenants/maint-spoke/handoffs', {
      token: env.minted['maint-spoke'],
      body: { targetSlug: 'hub-admin-a', kind: 'verify_build', summary: 'check v1.0.0' },
    });
    assert.equal(createRes.status, 404);
    const listRes = await env.req('GET', '/api/tenants/maint-spoke/handoffs', {
      token: env.minted['maint-spoke'],
    });
    assert.equal(listRes.status, 404);
    const hubListRes = await env.req('GET', '/api/spoke-handoffs', { token: HUB_TOKEN });
    assert.equal(hubListRes.status, 404);
  } finally {
    await env.close();
  }
});

test('directed allowlist blocks peer hub-admin-a -> hub-admin-b and reverse routes (403 + audit)', async () => {
  const env = await makeEnv();
  try {
    const peerRes = await env.req('POST', '/api/tenants/hub-admin-a/handoffs', {
      token: env.minted['hub-admin-a'],
      body: {
        targetSlug: 'hub-admin-b',
        kind: 'diagnostic_question',
        summary: 'should be blocked',
      },
    });
    assert.equal(peerRes.status, 403);
    const reverseRes = await env.req('POST', '/api/tenants/hub-admin-a/handoffs', {
      token: env.minted['hub-admin-a'],
      body: {
        targetSlug: 'maint-spoke',
        kind: 'diagnostic_question',
        summary: 'reverse not allowlisted',
      },
    });
    assert.equal(reverseRes.status, 403);
    const deniedEvents = env.audit.events.filter((e) => e.event === 'spoke.handoff.denied');
    assert.equal(deniedEvents.length, 2);
  } finally {
    await env.close();
  }
});

test('end-to-end handoff: IDs-only wake, strict row isolation, redaction, reply, followup cap, and observer denial', async () => {
  const env = await makeEnv({ maxExchanges: 2 });
  try {
    const secretMarker = `ghp_${'a'.repeat(36)}`;
    const uniqueBodyPhrase = 'UNIQUE_PRIVATE_SUMMARY_BODY_DO_NOT_COPY_TO_WAKE';
    const created = await env.req('POST', '/api/tenants/maint-spoke/handoffs', {
      token: env.minted['maint-spoke'],
      body: {
        targetSlug: 'hub-admin-a',
        kind: 'verify_build',
        summary: `${uniqueBodyPhrase} token=${secretMarker}`,
        upstreamRef: 'owner/axle#2266',
        buildRef: 'v1.2.3',
        checks: ['pod ready', 'argo synced'],
        idempotencyKey: 'verify-2266-v1.2.3',
      },
    });
    assert.equal(created.status, 201);
    const handoff = created.json.handoff;
    assert.equal(handoff.untrusted, true);
    assert.equal(handoff.publicSafe, false);
    assert.equal(handoff.sourceSlug, 'maint-spoke');
    assert.equal(handoff.targetSlug, 'hub-admin-a');
    assert.ok(!handoff.summary.includes(secretMarker), 'secret must be redacted');
    assert.ok(handoff.summary.includes('[redacted:github-token]'));

    // Idempotent retry returns 200 without duplicating directive.
    const dup = await env.req('POST', '/api/tenants/maint-spoke/handoffs', {
      token: env.minted['maint-spoke'],
      body: {
        targetSlug: 'hub-admin-a',
        kind: 'verify_build',
        summary: 'duplicate call',
        idempotencyKey: 'verify-2266-v1.2.3',
      },
    });
    assert.equal(dup.status, 200);
    assert.equal(dup.json.handoff.id, handoff.id);
    assert.equal(env.createdDirectives.length, 1);

    // IDs-only wake directive: must include handoffId and NEVER raw summary/check text.
    const wake = env.createdDirectives[0];
    assert.equal(wake.slug, 'hub-admin-a');
    assert.equal(wake.type, 'run-turn');
    assert.ok(wake.params.message.includes(handoff.id));
    assert.ok(!wake.params.message.includes(uniqueBodyPhrase));
    assert.ok(!wake.params.message.includes('argo synced'));

    // Audit metadata only: no body text in audit events.
    const createdAudit = env.audit.events.find((e) => e.event === 'spoke.handoff.created');
    assert.ok(createdAudit);
    assert.ok(!JSON.stringify(createdAudit).includes(uniqueBodyPhrase));
    assert.equal(createdAudit.data.redactionCount, 1);

    // Strict isolation: hub-admin-b cannot list, get, or cross-slug access hub-admin-a's handoff.
    const bList = await env.req('GET', '/api/tenants/hub-admin-b/handoffs', {
      token: env.minted['hub-admin-b'],
    });
    assert.equal(bList.status, 200);
    assert.equal(bList.json.handoffs.length, 0);

    const bGet = await env.req('GET', `/api/tenants/hub-admin-b/handoffs/${handoff.id}`, {
      token: env.minted['hub-admin-b'],
    });
    assert.equal(bGet.status, 404);

    const crossTenant = await env.req('GET', `/api/tenants/hub-admin-a/handoffs/${handoff.id}`, {
      token: env.minted['hub-admin-b'],
    });
    assert.equal(crossTenant.status, 403);

    // Observer token cannot access spoke-handoff routes.
    const obsAttempt = await env.req('GET', `/api/tenants/hub-admin-a/handoffs/${handoff.id}`, {
      token: env.observerToken,
    });
    assert.equal(obsAttempt.status, 403);

    // Source spoke cannot self-reply.
    const selfReply = await env.req(
      'POST',
      `/api/tenants/maint-spoke/handoffs/${handoff.id}/reply`,
      {
        token: env.minted['maint-spoke'],
        body: { status: 'replied', result: 'pass', summary: 'self-approved' },
      },
    );
    assert.equal(selfReply.status, 403);

    // Target spoke reads and replies with structured evidence.
    const aGet = await env.req('GET', `/api/tenants/hub-admin-a/handoffs/${handoff.id}`, {
      token: env.minted['hub-admin-a'],
    });
    assert.equal(aGet.status, 200);
    assert.equal(aGet.json.handoff.untrusted, true);
    assert.equal(aGet.json.handoff.publicSafe, false);

    const reply1 = await env.req('POST', `/api/tenants/hub-admin-a/handoffs/${handoff.id}/reply`, {
      token: env.minted['hub-admin-a'],
      body: {
        status: 'replied',
        result: 'blocked',
        summary: 'Need digest confirmation before pinning',
        artifacts: [{ kind: 'pr', url: 'https://github.com/example-org/fleet/pull/42' }],
      },
    });
    assert.equal(reply1.status, 200);
    assert.equal(reply1.json.handoff.status, 'replied');
    assert.equal(reply1.json.handoff.result, 'blocked');
    // Source spoke gets IDs-only callback directive.
    assert.equal(env.createdDirectives.length, 2);
    assert.equal(env.createdDirectives[1].slug, 'maint-spoke');
    assert.ok(!env.createdDirectives[1].params.message.includes('Need digest confirmation'));

    // Follow-up #1 (exchange 2/2) succeeds.
    const fu1 = await env.req('POST', `/api/tenants/maint-spoke/handoffs/${handoff.id}/followup`, {
      token: env.minted['maint-spoke'],
      body: { summary: 'Confirmed digest is published; please retry verification.' },
    });
    assert.equal(fu1.status, 200);
    assert.equal(fu1.json.handoff.exchangeCount, 2);
    assert.equal(fu1.json.handoff.status, 'pending');

    // Target reply on exchange 2/2 transitions to closed (terminal).
    const reply2 = await env.req('POST', `/api/tenants/hub-admin-a/handoffs/${handoff.id}/reply`, {
      token: env.minted['hub-admin-a'],
      body: { status: 'replied', result: 'pass', summary: 'Verified live on testbed.' },
    });
    assert.equal(reply2.status, 200);
    assert.equal(reply2.json.handoff.status, 'closed');

    // Follow-up #2 beyond maxExchanges (2) returns 409.
    const fu2 = await env.req('POST', `/api/tenants/maint-spoke/handoffs/${handoff.id}/followup`, {
      token: env.minted['maint-spoke'],
      body: { summary: 'One more question' },
    });
    assert.equal(fu2.status, 409);

    // Reply after closed returns 409.
    const reply3 = await env.req('POST', `/api/tenants/hub-admin-a/handoffs/${handoff.id}/reply`, {
      token: env.minted['hub-admin-a'],
      body: { status: 'replied', result: 'info', summary: 'Late note' },
    });
    assert.equal(reply3.status, 409);
  } finally {
    await env.close();
  }
});

test('refuses private-key-shaped bodies, unknown keys, and enforces durable rate caps (429)', async () => {
  const env = await makeEnv({ dailyPerSource: 2, hourlyPerHub: 5 });
  try {
    const pem = `${'-----BEGIN'} PRIVATE KEY${'-----'}\nFAKE_KEY_BODY_NOT_A_REAL_KEY\n${'-----END'} PRIVATE KEY${'-----'}`;
    const pemRes = await env.req('POST', '/api/tenants/maint-spoke/handoffs', {
      token: env.minted['maint-spoke'],
      body: { targetSlug: 'hub-admin-a', kind: 'diagnostic_question', summary: pem },
    });
    assert.equal(pemRes.status, 400);

    const badKey = await env.req('POST', '/api/tenants/maint-spoke/handoffs', {
      token: env.minted['maint-spoke'],
      body: {
        targetSlug: 'hub-admin-a',
        kind: 'diagnostic_question',
        summary: 'ok',
        shellCommand: 'rm -rf /',
      },
    });
    assert.equal(badKey.status, 400);

    for (let i = 0; i < 2; i += 1) {
      const ok = await env.req('POST', '/api/tenants/maint-spoke/handoffs', {
        token: env.minted['maint-spoke'],
        body: { targetSlug: 'hub-admin-a', kind: 'diagnostic_question', summary: `q ${i}` },
      });
      assert.equal(ok.status, 201);
    }
    const capped = await env.req('POST', '/api/tenants/maint-spoke/handoffs', {
      token: env.minted['maint-spoke'],
      body: { targetSlug: 'hub-admin-a', kind: 'diagnostic_question', summary: 'over cap' },
    });
    assert.equal(capped.status, 429);
  } finally {
    await env.close();
  }
});

test('optional Planka mirror sends metadata only and purgeExpiredBodies clears aged bodies', async () => {
  let clock = Date.parse('2026-12-15T16:00:00Z');
  const env = await makeEnv({
    plankaMirror: { enabled: true, boardId: 'b1', listId: 'l-open', doneListId: 'l-done' },
    now: () => clock,
  });
  try {
    const sensitiveSummary = 'PRIVATE_OPERATIONAL_DETAIL_NEVER_ON_PLANKA';
    const res = await env.req('POST', '/api/tenants/maint-spoke/handoffs', {
      token: env.minted['maint-spoke'],
      body: { targetSlug: 'hub-admin-a', kind: 'fleet_action_proposal', summary: sensitiveSummary },
    });
    assert.equal(res.status, 201);
    assert.equal(env.plankaCalls.length, 1);
    assert.equal(env.plankaCalls[0].op, 'createCard');
    assert.ok(!JSON.stringify(env.plankaCalls[0].payload).includes(sensitiveSummary));

    await env.req('POST', `/api/tenants/hub-admin-a/handoffs/${res.json.handoff.id}/reply`, {
      token: env.minted['hub-admin-a'],
      body: { status: 'declined', result: 'blocked', summary: 'Out of window' },
    });
    assert.equal(env.plankaCalls.length, 2);
    assert.equal(env.plankaCalls[1].op, 'moveCard');
    assert.equal(env.plankaCalls[1].listId, 'l-done');

    // Advance 31 days and purge expired bodies.
    clock += 31 * 24 * 60 * 60 * 1000;
    const purged = await env.spokeHandoffs.purgeExpiredBodies();
    assert.equal(purged, 1);
    const after = await env.req('GET', `/api/tenants/maint-spoke/handoffs/${res.json.handoff.id}`, {
      token: env.minted['maint-spoke'],
    });
    assert.equal(after.status, 200);
    assert.equal(after.json.handoff.summary, '');
    assert.deepEqual(after.json.handoff.exchanges, []);
    assert.ok(after.json.handoff.bodyPurgedAt);
  } finally {
    await env.close();
  }
});

test('wake builders include metadata only', () => {
  const sample = {
    id: '11111111-2222-3333-4444-555555555555',
    sourceSlug: 'maint-spoke',
    targetSlug: 'hub-admin-a',
    targetPersona: 'main',
    kind: 'verify_build',
    status: 'replied',
    result: 'pass',
    summary: 'SECRET_BODY_TEXT',
    exchangeCount: 1,
    maxExchanges: 2,
    upstreamRef: 'owner/axle#2266',
    buildRef: 'v1.0.0',
  };
  const targetWake = buildTargetSpokeWake(sample);
  assert.ok(!targetWake.params.message.includes('SECRET_BODY_TEXT'));
  const sourceCb = buildSourceSpokeCallback(sample);
  assert.ok(!sourceCb.params.message.includes('SECRET_BODY_TEXT'));
});
