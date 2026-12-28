// Read-only GET /api/tenants/:slug/capabilities route and capability-note refresh on blocker resume
// (docs/plan/hub-ticket-loop-plan.md Phase 2).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { blockerResumeMessage, buildBlockerResume } from '../src/blocker.js';
import { HttpError } from '../src/http.js';
import { scopesForRole } from '../src/scopes.js';

const HUB = 'H'.repeat(48);

function build({
  legacyOptOut = [],
  blockerLoopBySlug = { acme: true, beta: false },
  listRepos = null,
} = {}) {
  const acme = mintTenantToken('acme');
  const beta = mintTenantToken('beta');
  const readerAgent = mintHubAgentToken('ops-reader');
  const limitedAgent = mintHubAgentToken('limited-bot');
  const rows = {
    [acme.hash]: { id: 't-acme', slug: 'acme' },
    [beta.hash]: { id: 't-beta', slug: 'beta' },
    [readerAgent.hash]: {
      id: 'h-reader',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'ops-reader',
      role: 'support',
      scopes: scopesForRole('support'),
    },
    [limitedAgent.hash]: {
      id: 'h-limited',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'limited-bot',
      role: 'custom',
      scopes: ['requests:create'],
    },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => {
      if (slug !== 'acme' && slug !== 'beta') throw new HttpError(404, 'unknown tenant');
      return { slug };
    },
  };
  const requests = {
    blockerLoopEnabled: async (slug) => blockerLoopBySlug[slug] === true,
  };
  const spokeIssue = {
    enabled: true,
    enabledFor: (slug) => slug === 'acme',
    listRepos:
      listRepos ||
      (async ({ slug }) => ({
        slug,
        count: slug === 'acme' ? 1 : 0,
        repos:
          slug === 'acme'
            ? [{ repo: 'org/axle', permissions: ['comment', 'issue', 'label', 'read'] }]
            : [],
      })),
  };
  const tenantSource = { cfg: { tenantPolicies: { acme: { repo: 'org/acme-content' } } } };
  const tenantDatasets = { cfg: { tenantPolicies: { acme: { repo: 'org/acme-content' } } } };
  const runners = {
    enabled: true,
    cfg: { tenantPolicies: { acme: { repo: 'org/acme-content' } }, tenantRepos: {} },
  };
  const firecrawl = { enabled: true };
  const spokeHandoffs = {};

  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests,
    tokens: {},
    audit: {},
    breakglass: {},
    spokeIssue,
    spokeLegacyGithubOptOut: legacyOptOut,
    tenantSource,
    tenantDatasets,
    runners,
    firecrawl,
    spokeHandoffs,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  return {
    server,
    acmeTok: acme.token,
    betaTok: beta.token,
    readerTok: readerAgent.token,
    limitedTok: limitedAgent.token,
  };
}

test('GET /api/tenants/:slug/capabilities returns tenant-scoped capabilities and fails closed cross-tenant', async () => {
  const { server, acmeTok, betaTok, readerTok, limitedTok } = build();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Unauthenticated -> 401
    const unauth = await fetch(`${base}/api/tenants/acme/capabilities`);
    assert.equal(unauth.status, 401);

    // Owning tenant token -> 200 with full effective capabilities
    const ownRes = await fetch(`${base}/api/tenants/acme/capabilities`, {
      headers: { authorization: `Bearer ${acmeTok}`, 'x-axle-persona': 'main' },
    });
    assert.equal(ownRes.status, 200);
    const own = await ownRes.json();
    assert.equal(own.slug, 'acme');
    assert.equal(own.caller.kind, 'tenant');
    assert.equal(own.caller.persona, 'main');
    assert.equal(own.features.requests.create, true);
    assert.equal(own.features.requests.read, true);
    assert.equal(own.features.requests.comment, true);
    assert.equal(own.features.requests.blockerLoop, true);
    assert.equal(own.features.hubRepo.enabled, true);
    assert.equal(own.features.hubRepo.read, true);
    assert.equal(own.features.hubRepo.comment, true);
    assert.equal(own.features.hubRepo.labels, true);
    assert.equal(own.features.hubRepo.issueFile, true);
    assert.equal(own.features.hubRepo.legacyControlApiOptOut, false);
    assert.deepEqual(own.features.hubRepo.repos, [
      { repo: 'org/axle', permissions: ['comment', 'issue', 'label', 'read'] },
    ]);
    assert.equal(own.features.source.read, true);
    assert.equal(own.features.datasets.read, true);
    assert.equal(own.features.runners.create, true);
    assert.equal(own.features.web.enabled, true);
    assert.equal(own.features.handoffs.enabled, true);
    assert.ok(own.routes.includes('GET /api/tenants/acme/capabilities'));
    assert.ok(own.routes.includes('POST /api/tenants/acme/requests/:id/comments'));
    assert.ok(own.routes.includes('POST /api/tenants/acme/hub-repo/issues/:number/comments'));
    assert.ok(own.routes.includes('POST /api/tenants/acme/hub-repo/issues/:number/labels'));
    // Must never leak other tenants or secrets
    const serialized = JSON.stringify(own);
    assert.equal(serialized.includes('beta'), false);
    assert.equal(serialized.includes(acmeTok), false);
    assert.equal(serialized.includes(HUB), false);

    // Cross-tenant token -> 403 fail closed (even for unknown slug)
    const cross = await fetch(`${base}/api/tenants/acme/capabilities`, {
      headers: { authorization: `Bearer ${betaTok}` },
    });
    assert.equal(cross.status, 403);
    const crossUnknown = await fetch(`${base}/api/tenants/nonexistent/capabilities`, {
      headers: { authorization: `Bearer ${betaTok}` },
    });
    assert.equal(crossUnknown.status, 403);

    // Hub-agent with tenants:read -> 200, scoped strictly to what hub-agent can call
    const agentRes = await fetch(`${base}/api/tenants/acme/capabilities`, {
      headers: { authorization: `Bearer ${readerTok}` },
    });
    assert.equal(agentRes.status, 200);
    const agent = await agentRes.json();
    assert.equal(agent.caller.kind, 'hub-agent');
    assert.equal(agent.caller.persona, 'ops-reader');
    assert.equal(
      agent.features.hubRepo.enabled,
      false,
      'hub-agent cannot call tenant-only hub-repo',
    );
    assert.equal(
      agent.features.requests.comment,
      false,
      'hub-agent uses /api/requests/:id/comments',
    );
    assert.equal(agent.routes.includes('POST /api/tenants/acme/requests/:id/comments'), false);

    // Hub-agent without tenants:read -> 403
    const limitedRes = await fetch(`${base}/api/tenants/acme/capabilities`, {
      headers: { authorization: `Bearer ${limitedTok}` },
    });
    assert.equal(limitedRes.status, 403);

    // Hub token on unknown tenant -> 404
    const missing = await fetch(`${base}/api/tenants/nonexistent/capabilities`, {
      headers: { authorization: `Bearer ${HUB}` },
    });
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('GET /api/tenants/:slug/capabilities reflects legacy control-api GitHub opt-out', async () => {
  const { server, acmeTok } = build({ legacyOptOut: ['acme'] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/tenants/acme/capabilities`, {
      headers: { authorization: `Bearer ${acmeTok}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.features.hubRepo.legacyControlApiOptOut, true);
    assert.equal(body.features.hubRepo.enabled, false);
    assert.equal(body.features.hubRepo.read, false);
    assert.equal(body.features.hubRepo.comment, false);
    assert.equal(
      body.routes.some((r) => r.includes('/hub-repo/')),
      false,
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('GET /api/tenants/:slug/capabilities fails closed when listRepos throws or returns empty', async () => {
  for (const mode of ['throw', 'empty']) {
    const { server, acmeTok } = build({
      listRepos:
        mode === 'throw'
          ? async () => {
              throw new Error('github app unavailable');
            }
          : async ({ slug }) => ({ slug, count: 0, repos: [] }),
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/api/tenants/acme/capabilities`, {
        headers: { authorization: `Bearer ${acmeTok}` },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.features.hubRepo.read, false, `${mode}: read must fail closed`);
      assert.equal(body.features.hubRepo.comment, false, `${mode}: comment must fail closed`);
      assert.equal(body.features.hubRepo.labels, false, `${mode}: labels must fail closed`);
      assert.equal(
        body.routes.some((r) => r.includes('/hub-repo/')),
        false,
        `${mode}: must not advertise /hub-repo routes on failure/empty`,
      );
    } finally {
      await new Promise((r) => server.close(r));
    }
  }
});

test('blocker resume includes capability re-probe refresh line on terminal TICKET_RESOLVED and not on TICKET_QUESTION', () => {
  const request = {
    id: '00000000-0000-0000-0000-000000000099',
    slug: 'acme',
    outcome: 'Applied by hub support.',
    payload: {
      blocker: {
        class: 'tool',
        agent: 'main',
        tenant: 'acme',
        need: 'enable hub-repo comments',
        verify: 'GET /api/tenants/acme/capabilities',
        fingerprint: 'acme|tool|main|enable hub-repo comments',
        callback: {
          sessionKey: 'agent:main:mattermost:channel:123',
          channel: 'mattermost',
          threadId: 'thread-1',
        },
      },
    },
  };

  const resolved = buildBlockerResume({
    request,
    eventKey: 'applied-1',
    rule: 'TICKET_RESOLVED',
    text: 'Enabled hub-repo comments.',
  });
  assert.ok(resolved);
  assert.match(resolved.params.message, /GET \/api\/tenants\/acme\/capabilities/);
  assert.match(resolved.params.message, /re-probe the capability/i);
  assert.match(resolved.params.message, /overwrite any stale capability notes/i);

  const question = buildBlockerResume({
    request,
    eventKey: 'comment-1',
    rule: 'TICKET_QUESTION',
    text: 'Which repo do you need?',
  });
  assert.ok(question);
  assert.equal(/re-probe the capability/i.test(question.params.message), false);

  const fallback = blockerResumeMessage({
    text: 'Done.',
    outcome: '',
    rule: 'TICKET_RESOLVED',
  });
  assert.match(fallback, /GET \/api\/tenants\/<slug>\/capabilities/);
});
