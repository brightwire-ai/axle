// Support triage reject (P1d): a hub-agent holding requests:triage refuses a `support` request and only that
// kind, with a note. Every other reject path (hub token, human hub-admin) is unchanged.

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
  const audit = new FakeAudit();
  const requests = new Requests({
    pool: new FakeReqPool(),
    audit,
    github: new FakeGitHub({}),
    fleet: { repo: 'org/fleet', base: 'main' },
    directives: new FakeDirectives(),
  });
  const minted = mintTenantToken('canary');
  const support = mintHubAgentToken('sonya-support');
  const reviewer = mintHubAgentToken('reviewer');
  const rows = {
    [minted.hash]: { id: 't', slug: 'canary' },
    [support.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'sonya-support',
      role: 'support',
      scopes: scopesForRole('support'),
    },
    [reviewer.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'reviewer',
      role: 'reviewer',
      scopes: scopesForRole('reviewer'),
    },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => {
      if (slug !== 'canary') throw new Error('unknown tenant');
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
    audit,
    requests,
    tenantTok: minted.token,
    supportTok: support.token,
    reviewerTok: reviewer.token,
  };
}

test('reject: a hub-agent with requests:triage refuses support requests only, and needs a note', async () => {
  const { server, audit, tenantTok, supportTok, reviewerTok } = build();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (t) => ({
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
  });
  const file = async (body) => {
    const res = await fetch(`${base}/api/tenants/canary/requests`, {
      method: 'POST',
      body: JSON.stringify(body),
      ...as(tenantTok),
    });
    assert.equal(res.status, 201);
    return (await res.json()).id;
  };
  const reject = (id, tok, body) =>
    fetch(`${base}/api/requests/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify(body),
      ...as(tok),
    });
  try {
    const supportId = await file({
      kind: 'support',
      summary: 'the planka board will not open for the marketing seat',
      payload: {},
    });
    const budgetId = await file({
      kind: 'budget',
      summary: 'raise the monthly cap',
      payload: { monthlyUsd: 180 },
    });

    let res = await reject(supportId, supportTok, {
      note: 'answered in the thread; nothing to change here',
    });
    assert.equal(res.status, 200);
    const rejected = await res.json();
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.decisionNote, 'answered in the thread; nothing to change here');

    res = await reject(budgetId, supportTok, { note: 'not my lane, the cap stays as it is' });
    assert.equal(res.status, 403, 'triage does not reach a budget request');
    assert.match((await res.json()).error, /support requests only/);

    const otherId = await file({
      kind: 'support',
      summary: 'the second ticket, for the reviewer and note checks',
      payload: {},
    });
    res = await reject(otherId, reviewerTok, { note: 'no triage scope on this token at all' });
    assert.equal(res.status, 403, 'a hub-agent without requests:triage is refused');
    assert.match((await res.json()).error, /requests:triage/);

    assert.equal((await reject(otherId, supportTok, {})).status, 400, 'the note is required');
    assert.equal(
      (await reject(otherId, supportTok, { note: 'too short' })).status,
      400,
      'and must say something',
    );

    res = await reject('00000000-0000-4000-8000-000000000000', supportTok, {
      note: 'this request does not exist at all',
    });
    assert.equal(res.status, 404, 'unknown request');

    // The hub token keeps its own path.
    res = await reject(otherId, HUB, { note: 'hub token rejects as before' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'rejected');
    assert.equal(audit.events.filter((e) => e.event === 'request.rejected').length, 2);
  } finally {
    server.close();
  }
});
