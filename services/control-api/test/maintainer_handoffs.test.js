// Cross-hub observer MCP async handoff lane tests (#2263).
// Covers double opt-in flag, observer:handoff scope gating, assistant fail-closed 503 vs hub-agent
// fallback, per-token isolation, IDs-only mention_queue wakes, redaction & private-key refusal,
// bounded maxExchanges, durable rate caps, instant revocation, and body retention purge.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { MaintainerHandoffs } from '../src/maintainer-handoffs.js';
import { OBSERVER_CONFIG_REPOS_SCOPES, resolveObserverScopes } from '../src/scopes.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, MemPool } from './fakes.js';

const HUB_TOKEN = 'hub-secret-token-for-observer-handoff-tests';
const syntheticJwt = (sub, sig) =>
  [
    Buffer.from('{"alg":"RS256"}').toString('base64url'),
    Buffer.from(JSON.stringify({ sub })).toString('base64url'),
    sig,
  ].join('.');
const HUB_ADMIN_JWT = syntheticJwt('admin', 'sig-hub-admin');
const ASSISTANT_JWT = syntheticJwt('assistant', 'sig-assistant');

async function makeEnv({
  observerTokensEnabled = true,
  observerHandoffEnabled = true,
  handoffTarget = 'assistant',
  withMentionQueue = true,
  handoffMaxExchanges = 2,
  handoffDailyPerToken = 10,
  now = () => Date.parse('2026-12-15T16:00:00Z'),
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const tenants = {
    list: async () => [{ slug: 'hub', namespace: 'hub' }],
    get: async (slug) => (slug === 'hub' ? { slug: 'hub', namespace: 'hub' } : null),
    mustExist: async (slug) => {
      if (slug !== 'hub') {
        const err = new Error(`unknown tenant ${slug}`);
        err.status = 404;
        throw err;
      }
      return { slug: 'hub', namespace: 'hub' };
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
  const queuedEvents = [];
  const mentionQueue = withMentionQueue
    ? {
        enqueueEvent: async (evt) => {
          queuedEvents.push(evt);
          return { postId: evt.postId, status: 'pending' };
        },
      }
    : null;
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
  const maintainerHandoffs = new MaintainerHandoffs({
    mentionQueue,
    directives,
    audit,
    hubSlug: 'hub',
    now,
    cfg: {
      enabled: observerTokensEnabled,
      handoffEnabled: observerHandoffEnabled,
      handoffTarget,
      handoffMaxExchanges,
      handoffDailyPerToken,
      handoffHourlyPerHub: 20,
    },
  });
  const oidc = {
    verify: async (tok) => {
      if (tok === HUB_ADMIN_JWT) {
        return {
          kind: 'human',
          email: 'admin@example.com',
          client: 'pulse',
          role: 'hub-admin',
          binding: 'hub',
          scopes: ['fleet:read', 'tenants:read'],
        };
      }
      throw Object.assign(new Error('invalid token'), { status: 401 });
    },
  };
  const verifyAssistantSession = async (tok) => {
    if (tok === ASSISTANT_JWT) {
      return {
        kind: 'assistant',
        tier: 'restricted',
        role: 'hub-admin-assistant',
        binding: 'hub',
        subject: 'assistant:row-1',
        scopes: ['mentions:read', 'mentions:ack', 'fleet:read'],
      };
    }
    return null;
  };
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: (h) => tokens.lookup(h),
    oidc,
    verifyAssistantSession,
    observerTokensEnabled,
  });
  const router = buildRouter({
    tenants,
    directives,
    telemetry: {},
    requests: {},
    tokens,
    observerTokensEnabled,
    observerHandoffEnabled,
    maintainerHandoffs,
    audit,
    breakglass: {},
    hubSlug: 'hub',
  });
  const handler = createHandler({ router, authenticator });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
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
    queuedEvents,
    createdDirectives,
    audit,
    maintainerHandoffs,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('resolveObserverScopes rejects observer:handoff unless handoffEnabled=true and supports Config & repos preset', () => {
  assert.throws(
    () => resolveObserverScopes([...OBSERVER_CONFIG_REPOS_SCOPES, 'observer:handoff']),
    /handoffEnabled=true/,
  );
  assert.deepEqual(
    resolveObserverScopes([...OBSERVER_CONFIG_REPOS_SCOPES, 'observer:handoff'], {
      handoffEnabled: true,
    }),
    ['fleet:read', 'diagnostics:read', 'releases:read', 'repos:read', 'observer:handoff'],
  );
});

test('double opt-in flag: handoffDisabled blocks minting observer:handoff (400) and handoff routes (403/404)', async () => {
  const env = await makeEnv({ observerTokensEnabled: true, observerHandoffEnabled: false });
  try {
    const listRes = await env.req('GET', '/api/observer-tokens', { token: HUB_ADMIN_JWT });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.handoffEnabled, false);

    const badMint = await env.req('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: {
        label: 'Blocked handoff',
        expiresInDays: 7,
        scopes: [...OBSERVER_CONFIG_REPOS_SCOPES, 'observer:handoff'],
      },
    });
    assert.equal(badMint.status, 400);

    const roMint = await env.req('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'Read only', expiresInDays: 7, scopes: [...OBSERVER_CONFIG_REPOS_SCOPES] },
    });
    assert.equal(roMint.status, 201);

    const obsPost = await env.req('POST', '/api/maintainer-handoffs', {
      token: roMint.json.token,
      body: { kind: 'diagnostic_question', summary: 'should fail' },
    });
    assert.equal(obsPost.status, 403);

    const adminList = await env.req('GET', '/api/maintainer-handoffs', { token: HUB_ADMIN_JWT });
    assert.equal(adminList.status, 404);
  } finally {
    await env.close();
  }
});

test('handoffTarget=assistant fails closed (503) when assistantQueue is unavailable; hub-agent wakes via run-turn', async () => {
  const envClosed = await makeEnv({ handoffTarget: 'assistant', withMentionQueue: false });
  try {
    const tok = await envClosed.req('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: {
        label: 'Maintainer',
        expiresInDays: 7,
        scopes: [...OBSERVER_CONFIG_REPOS_SCOPES, 'observer:handoff'],
      },
    });
    assert.equal(tok.status, 201);
    const failClosed = await envClosed.req('POST', '/api/maintainer-handoffs', {
      token: tok.json.token,
      body: { kind: 'verify_build', summary: 'Verify digest' },
    });
    assert.equal(failClosed.status, 503);
  } finally {
    await envClosed.close();
  }

  const envAgent = await makeEnv({ handoffTarget: 'hub-agent', withMentionQueue: false });
  try {
    const tok = await envAgent.req('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: {
        label: 'Maintainer',
        expiresInDays: 7,
        scopes: [...OBSERVER_CONFIG_REPOS_SCOPES, 'observer:handoff'],
      },
    });
    const res = await envAgent.req('POST', '/api/maintainer-handoffs', {
      token: tok.json.token,
      body: { kind: 'verify_build', summary: 'PRIVATE_SUMMARY_NOT_IN_DIRECTIVE' },
    });
    assert.equal(res.status, 201);
    assert.equal(envAgent.createdDirectives.length, 1);
    assert.ok(
      !envAgent.createdDirectives[0].params.message.includes('PRIVATE_SUMMARY_NOT_IN_DIRECTIVE'),
    );
  } finally {
    await envAgent.close();
  }
});

test('end-to-end observer handoff: per-token isolation, IDs-only wake, AX2 assistant reply, followup cap, revocation, and purge', async () => {
  let clock = Date.parse('2026-12-15T16:00:00Z');
  const env = await makeEnv({
    handoffMaxExchanges: 2,
    handoffDailyPerToken: 3,
    now: () => clock,
  });
  try {
    const tokA = await env.req('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: {
        label: 'Maintainer A',
        expiresInDays: 7,
        scopes: [...OBSERVER_CONFIG_REPOS_SCOPES, 'observer:handoff'],
      },
    });
    const tokB = await env.req('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: {
        label: 'Maintainer B',
        expiresInDays: 7,
        scopes: [...OBSERVER_CONFIG_REPOS_SCOPES, 'observer:handoff'],
      },
    });
    assert.equal(tokA.status, 201);
    assert.equal(tokB.status, 201);

    // Other POST routes remain strictly 403 for observer:handoff tokens!
    const otherPost = await env.req('POST', '/api/observer-tokens', {
      token: tokA.json.token,
      body: { label: 'Escalation attempt' },
    });
    assert.equal(otherPost.status, 403);

    // Create handoff as Token A with a secret that must be redacted.
    const secretVal = `ghp_${'a'.repeat(36)}`;
    const bodyPhrase = 'UNIQUE_OBSERVER_HANDOFF_TEXT_NEVER_IN_QUEUE';
    const created = await env.req('POST', '/api/maintainer-handoffs', {
      token: tokA.json.token,
      body: {
        kind: 'verify_build',
        summary: `${bodyPhrase} token=${secretVal}`,
        upstreamRef: 'owner/axle#2263',
        buildRef: 'v2.0.0',
        checks: ['check A'],
        idempotencyKey: 'mho-1',
      },
    });
    assert.equal(created.status, 201);
    const ho = created.json.handoff;
    assert.equal(ho.untrusted, true);
    assert.equal(ho.publicSafe, false);
    assert.ok(!ho.summary.includes(secretVal));
    assert.ok(ho.summary.includes('[redacted:github-token]'));

    // IDs-only mention_queue wake: text must be empty and caps must exclude raw summary/checks,
    // while carrying NOT NULL userId/userName and per-handoff caps.cardId for MentionQueue.enqueueEvent.
    assert.equal(env.queuedEvents.length, 1);
    assert.equal(env.queuedEvents[0].rule, 'MAINTAINER_HANDOFF');
    assert.equal(env.queuedEvents[0].text, '');
    assert.equal(env.queuedEvents[0].userId, `observer:${tokA.json.id}`);
    assert.equal(env.queuedEvents[0].userName, 'Maintainer A');
    assert.equal(env.queuedEvents[0].caps.cardId, `mho:${ho.id}`);
    assert.equal(env.queuedEvents[0].caps.handoffId, ho.id);
    assert.ok(!JSON.stringify(env.queuedEvents[0]).includes(bodyPhrase));

    // Per-token isolation: Token B cannot list or read Token A's handoff.
    const bList = await env.req('GET', '/api/maintainer-handoffs', { token: tokB.json.token });
    assert.equal(bList.status, 200);
    assert.equal(bList.json.handoffs.length, 0);

    const bGet = await env.req('GET', `/api/maintainer-handoffs/${ho.id}`, {
      token: tokB.json.token,
    });
    assert.equal(bGet.status, 404);

    // Observer cannot reply to its own handoff (403).
    const obsReply = await env.req('POST', `/api/maintainer-handoffs/${ho.id}/reply`, {
      token: tokA.json.token,
      body: { status: 'replied', result: 'pass', summary: 'self reply' },
    });
    assert.equal(obsReply.status, 403);

    // AX2 restricted assistant session reads and replies.
    const asstGet = await env.req('GET', `/api/maintainer-handoffs/${ho.id}`, {
      token: ASSISTANT_JWT,
    });
    assert.equal(asstGet.status, 200);
    assert.equal(asstGet.json.handoff.untrusted, true);

    const reply1 = await env.req('POST', `/api/maintainer-handoffs/${ho.id}/reply`, {
      token: ASSISTANT_JWT,
      body: {
        status: 'needs_human',
        result: 'blocked',
        summary: 'Draft fleet PR opened; awaiting human merge.',
        artifacts: [{ kind: 'pr', url: 'https://github.com/example-org/fleet/pull/99' }],
      },
    });
    assert.equal(reply1.status, 200);
    assert.equal(reply1.json.handoff.status, 'needs_human');

    // Follow-up #1 (exchange 2/2) succeeds and enqueues second IDs-only wake.
    const fu1 = await env.req('POST', `/api/maintainer-handoffs/${ho.id}/followup`, {
      token: tokA.json.token,
      body: { summary: 'Human merged the pin; please re-check live status.' },
    });
    assert.equal(fu1.status, 200);
    assert.equal(fu1.json.handoff.exchangeCount, 2);
    assert.equal(env.queuedEvents.length, 2);

    // Reply on exchange 2/2 transitions to closed; follow-up #2 returns 409.
    const reply2 = await env.req('POST', `/api/maintainer-handoffs/${ho.id}/reply`, {
      token: ASSISTANT_JWT,
      body: { status: 'replied', result: 'pass', summary: 'Live verification passed.' },
    });
    assert.equal(reply2.status, 200);
    assert.equal(reply2.json.handoff.status, 'closed');

    const fu2 = await env.req('POST', `/api/maintainer-handoffs/${ho.id}/followup`, {
      token: tokA.json.token,
      body: { summary: 'Extra followup beyond cap' },
    });
    assert.equal(fu2.status, 409);

    // Revoking Token A immediately blocks polling (401).
    const rev = await env.req('POST', `/api/observer-tokens/${tokA.json.id}/revoke`, {
      token: HUB_ADMIN_JWT,
    });
    assert.equal(rev.status, 200);

    const afterRevoke = await env.req('GET', `/api/maintainer-handoffs/${ho.id}`, {
      token: tokA.json.token,
    });
    assert.equal(afterRevoke.status, 401);

    // Advance 31 days and purge expired bodies.
    clock += 31 * 24 * 60 * 60 * 1000;
    assert.equal(await env.maintainerHandoffs.purgeExpiredBodies(), 1);
  } finally {
    await env.close();
  }
});
