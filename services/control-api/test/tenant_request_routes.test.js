// Tenant-scoped request detail and comment routes: spoke agents reach Control API through
// sidecar controlproxy.js (/api/tenants/:slug/<resource>...), so reading single-request details
// (including hub comments) and posting spoke replies must work under /api/tenants/:slug/requests/:id.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { Requests } from '../src/requests.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit, FakeDirectives, FakeGitHub, FakeReqPool } from './fakes.js';

const HUB = 'H'.repeat(48);

function build() {
  let tick = Date.parse('2026-10-28T16:00:00.000Z');
  const now = () => tick;
  const audit = new FakeAudit();
  const directives = new FakeDirectives();
  const requests = new Requests({
    pool: new FakeReqPool({ now }),
    audit,
    github: new FakeGitHub({}),
    fleet: { repo: 'org/fleet', base: 'main' },
    directives,
    now,
    hubSlug: 'hub',
  });
  const acme = mintTenantToken('acme');
  const beta = mintTenantToken('beta');
  const support = mintHubAgentToken('sonya-support');
  const rows = {
    [acme.hash]: { id: 't-acme', slug: 'acme' },
    [beta.hash]: { id: 't-beta', slug: 'beta' },
    [support.hash]: {
      id: 'h-support',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'sonya-support',
      role: 'support',
      scopes: scopesForRole('support'),
    },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => {
      if (slug !== 'acme' && slug !== 'beta') throw new Error('unknown tenant');
    },
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests,
    tokens: {},
    audit: {},
    breakglass: {},
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  return {
    server,
    directives,
    acmeTok: acme.token,
    betaTok: beta.token,
    supportTok: support.token,
    advance: (ms) => {
      tick += ms;
    },
  };
}

test('tenant-scoped request detail and comment routes allow owning spoke and block cross-tenant access', async () => {
  const { server, directives, acmeTok, betaTok, supportTok, advance } = build();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = (tok, persona) => ({
    authorization: `Bearer ${tok}`,
    'content-type': 'application/json',
    ...(persona ? { 'x-axle-persona': persona } : {}),
  });
  try {
    const created = await fetch(`${base}/api/tenants/acme/requests`, {
      method: 'POST',
      headers: headers(acmeTok, 'main'),
      body: JSON.stringify({
        kind: 'support',
        summary: 'need read access to calendar tool',
        payload: { category: 'tool' },
      }),
    });
    assert.equal(created.status, 201);
    const req = await created.json();

    // Mark initial wake done and past coalesce window so spoke reply wakes triage again.
    const initialWake = directives.created.find((d) => d.ticket === req.id);
    assert.ok(initialWake);
    initialWake.status = 'done';
    initialWake.createdAt = '2026-10-28T15:50:00.000Z';
    advance(5 * 60_000);

    // Hub agent comments on the request.
    const hubComment = await fetch(`${base}/api/requests/${req.id}/comments`, {
      method: 'POST',
      headers: headers(supportTok),
      body: JSON.stringify({ body: 'Which mailbox do you need read access to?' }),
    });
    assert.equal(hubComment.status, 201);

    // Owning spoke reads single request (including comments) via tenant-scoped path.
    const detailRes = await fetch(`${base}/api/tenants/acme/requests/${req.id}`, {
      headers: headers(acmeTok, 'main'),
    });
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.id, req.id);
    assert.equal(detail.comments.length, 1);
    assert.equal(detail.comments[0].body, 'Which mailbox do you need read access to?');

    // Owning spoke lists comments via tenant-scoped path.
    const listRes = await fetch(`${base}/api/tenants/acme/requests/${req.id}/comments`, {
      headers: headers(acmeTok, 'main'),
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.comments.length, 1);

    // Owning spoke replies via tenant-scoped path and wakes hub triage.
    const replyRes = await fetch(`${base}/api/tenants/acme/requests/${req.id}/comments`, {
      method: 'POST',
      headers: headers(acmeTok, 'main'),
      body: JSON.stringify({ body: 'The shared sales mailbox on example.com.' }),
    });
    assert.equal(replyRes.status, 201);
    const reply = await replyRes.json();
    assert.equal(reply.comment.author, 'spoke:acme:main');
    const wakes = directives.created.filter((d) => d.slug === 'hub' && d.ticket === req.id);
    assert.equal(wakes.length, 2, 'spoke reply wakes hub triage');

    // Another tenant cannot read or comment on acme's request via either slug path.
    const crossDetail = await fetch(`${base}/api/tenants/beta/requests/${req.id}`, {
      headers: headers(betaTok, 'main'),
    });
    assert.equal(crossDetail.status, 404);
    const crossList = await fetch(`${base}/api/tenants/beta/requests/${req.id}/comments`, {
      headers: headers(betaTok, 'main'),
    });
    assert.equal(crossList.status, 404);
    const crossPost = await fetch(`${base}/api/tenants/beta/requests/${req.id}/comments`, {
      method: 'POST',
      headers: headers(betaTok, 'main'),
      body: JSON.stringify({ body: 'forged' }),
    });
    assert.equal(crossPost.status, 404);

    // Beta token calling acme's URL is refused 403.
    const wrongSlug = await fetch(`${base}/api/tenants/acme/requests/${req.id}`, {
      headers: headers(betaTok, 'main'),
    });
    assert.equal(wrongSlug.status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
