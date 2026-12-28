// Cancel a pending site-publish. Distinct from reject and from publisher withdraw.
// Allow and deny each caller. An applied or tagged request is refused and production is not touched.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { OidcVerifier } from '../src/oidc.js';
import { authorizeIdTokenCancel, PULSE_LEGACY_PUBLISHER_CANCEL } from '../src/publishcancel.js';
import { Requests } from '../src/requests.js';
import { scopesForRole } from '../src/scopes.js';
import { PulseTokenVerifier, parseSitePublish, SitePublishVerifier } from '../src/sitepublish.js';
import { FakeAudit, FakeReqPool } from './fakes.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  claims,
  HUB_ISSUER,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const NOW = Date.parse('2026-10-06T15:00:00Z');
const T = Math.floor(NOW / 1000);
const SHA = '185f9cd369d2ef45ff3c68c7516d454293b1b98d';
const BETA_ISSUER = 'https://auth.example.test/realms/client-beta';
const BETA_JWKS = `${BETA_ISSUER}/protocol/openid-connect/certs`;

const hubKey = makeKey('RS256', 'hub-rsa-1');
const acmeKey = makeKey('RS256', 'acme-rsa-1');
const betaKey = makeKey('RS256', 'beta-rsa-1');

const HUB = 'H'.repeat(48);
const TENANT = 'axt_acme_tenant_token_for_tests';
const BETA = 'axt_beta_tenant_token_for_tests';
const SUPPORT = `axh_sonya_${'a'.repeat(43)}`;
const NARROW = `axh_mateo_${'b'.repeat(43)}`;
const RUNNER = `axr_runner01_${'c'.repeat(43)}`;

function access(key, over) {
  return mint(key, claims(over, NOW));
}

function idClaims(nonce, over = {}) {
  const base = {
    iss: ACME_ISSUER,
    aud: 'pulse',
    azp: 'pulse',
    typ: 'ID',
    sub: 'owner-sub',
    exp: T + 300,
    iat: T - 5,
    auth_time: T - 60,
    nonce,
    email: 'owner@acme.example',
    email_verified: true,
    groups: ['/spoke-admins'],
  };
  const out = { ...base, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return out;
}

async function world() {
  const now = () => NOW;
  const pool = new FakeReqPool({ now });
  const audit = new FakeAudit();
  const github = {
    tags: [],
    compareStatus: async () => 'identical',
    api: async () => ({ sha: SHA, commit: { committer: { date: '2026-10-06T14:00:00Z' } } }),
    createTag: async (repo, tag, sha) => {
      github.tags.push({ repo, tag, sha });
      return { sha, existing: false };
    },
  };
  const config = parseSitePublish(
    JSON.stringify({
      acme: {
        publishers: [{ identity: 'owner@acme.example' }],
        pulse: { issuer: ACME_ISSUER, clientId: 'pulse' },
      },
      beta: {
        publishers: [{ identity: 'boss@beta.example' }],
        pulse: { issuer: BETA_ISSUER, clientId: 'pulse' },
      },
    }),
  );
  const fetchImpl = jwksFetch({
    [HUB_JWKS]: [hubKey],
    [ACME_JWKS]: [acmeKey],
    [BETA_JWKS]: [betaKey],
  });
  const pulseTokens = new PulseTokenVerifier({
    config,
    fetch: fetchImpl,
    now,
    hub: { issuer: HUB_ISSUER, jwksUrl: HUB_JWKS },
  });
  const sitePublish = new SitePublishVerifier({
    config,
    github,
    graph: { directChatMessages: async () => ({ messages: [] }) },
    siteRepos: { acme: 'org/acme-content', beta: 'org/beta-content' },
    countApplied: async () => 0,
    pulseTokens,
    now,
  });
  const requests = new Requests({
    pool,
    audit,
    github,
    siteRepos: { acme: 'org/acme-content', beta: 'org/beta-content' },
    sitePublish,
    now,
  });
  const confirmations = new ConfirmationStore({ now });
  const router = buildRouter({
    tenants: { mustExist: async (slug) => ({ slug }) },
    directives: {},
    telemetry: {},
    requests,
    tokens: {},
    audit,
    breakglass: {},
    confirmations,
  });
  const rows = {
    [sha256Hex(TENANT)]: { id: 't1', slug: 'acme' },
    [sha256Hex(BETA)]: { id: 't2', slug: 'beta' },
    [sha256Hex(SUPPORT)]: {
      id: 's',
      slug: 'hub',
      kind: 'hub-agent',
      role: 'support',
      persona: 'sonya',
      scopes: scopesForRole('support'),
    },
    [sha256Hex(NARROW)]: {
      id: 'n',
      slug: 'hub',
      kind: 'hub-agent',
      role: 'reliability',
      persona: 'mateo',
      scopes: ['requests:approve', 'requests:read'],
    },
  };
  const oidc = new OidcVerifier({
    config: oidcConfig({
      issuers: [
        { binding: 'hub', issuer: HUB_ISSUER, jwksUrl: HUB_JWKS },
        { binding: 'tenant:acme', issuer: ACME_ISSUER, jwksUrl: ACME_JWKS },
        { binding: 'tenant:beta', issuer: BETA_ISSUER, jwksUrl: BETA_JWKS },
      ],
    }),
    fetch: fetchImpl,
    now,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
    lookupRunnerToken: async (h) =>
      h === sha256Hex(RUNNER) ? { runnerId: 'r1', slug: 'hub' } : null,
    oidc,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const file = (slug = 'acme', token = TENANT, payload = {}) =>
    call(
      'POST',
      `/api/tenants/${slug}/requests`,
      {
        kind: 'site-publish',
        summary: 'publish the hours page',
        payload: {
          sha: SHA,
          channel: 'pulse',
          hostnames: ['www.acme.example'],
          requestedBy: 'requester@acme.example',
          ...payload,
        },
      },
      token,
    );
  const cancel = (id, token, body = { reason: 'stale preview' }, headers) =>
    call('POST', `/api/requests/${id}/cancel`, body, token, headers);
  const idToken = (nonce, over = {}, key = acmeKey) => mint(key, idClaims(nonce, over));
  return {
    call,
    file,
    cancel,
    idToken,
    audit,
    github,
    requests,
    pool,
    close: () => server.close(),
  };
}

async function withWorld(fn) {
  const w = await world();
  try {
    await fn(w);
  } finally {
    w.close();
  }
}

const cancelledAudits = (w, id) =>
  w.audit.events.filter((e) => e.event === 'request.cancelled' && e.subject === id);

test('legacy publisher and requester cancel is one switch', () => {
  assert.equal(PULSE_LEGACY_PUBLISHER_CANCEL, true);
  const base = {
    slug: 'acme',
    email: 'owner@acme.example',
    sub: 's',
    groups: [],
    issuer: ACME_ISSUER,
    tenantIssuer: ACME_ISSUER,
    hubIssuer: HUB_ISSUER,
    publishers: [{ identity: 'owner@acme.example' }],
    requestedBy: 'requester@acme.example',
  };
  assert.equal(authorizeIdTokenCancel(base).via, 'publisher');
  assert.equal(authorizeIdTokenCancel({ ...base, legacyPublisherCancel: false }).ok, false);
  const requester = { ...base, email: 'requester@acme.example', publishers: [] };
  assert.equal(authorizeIdTokenCancel(requester).via, 'requester');
  assert.equal(authorizeIdTokenCancel({ ...requester, legacyPublisherCancel: false }).ok, false);
  const spoke = { ...base, email: 'lead@acme.example', groups: ['spoke-admins'], publishers: [] };
  assert.equal(
    authorizeIdTokenCancel({ ...spoke, legacyPublisherCancel: false }).via,
    'spoke-admin',
  );
});

test('hub token, human hub admin, hub agent with requests:cancel, and this tenant spoke admin can cancel; everyone else is 403', async () => {
  await withWorld(async (w) => {
    const filed = await w.file();
    assert.equal(filed.status, 201, JSON.stringify(filed.body));
    const id = filed.body.id;

    const workload = await w.cancel(id, TENANT);
    assert.equal(workload.status, 403);
    assert.match(workload.body.error, /tenant workload cannot cancel/);

    const persona = await w.cancel(
      id,
      TENANT,
      { reason: 'I filed it' },
      { 'x-axle-persona': 'site-editor' },
    );
    assert.equal(persona.status, 403);
    assert.match(persona.body.error, /spoke agent cannot cancel/);

    const stale = await w.cancel(id, NARROW);
    assert.equal(stale.status, 403);
    assert.match(stale.body.error, /scope requests:cancel required/);

    const runner = await w.cancel(id, RUNNER);
    assert.equal(runner.status, 403);

    const otherSpoke = await w.cancel(
      id,
      access(betaKey, { iss: BETA_ISSUER, groups: ['/spoke-admins'], email: 'lead@beta.example' }),
    );
    assert.equal(otherSpoke.status, 403);
    assert.match(otherSpoke.body.error, /own tenant/);

    const spokeUser = await w.cancel(
      id,
      access(acmeKey, { iss: ACME_ISSUER, groups: ['/spoke-users'], email: 'user@acme.example' }),
    );
    assert.equal(spokeUser.status, 403);

    const empty = await w.cancel(id, HUB, { reason: '   ' });
    assert.equal(empty.status, 400);
    assert.match(empty.body.error, /reason/);

    const ignoredSlug = await w.cancel(id, HUB, {
      reason: 'hub closes the stale request',
      slug: 'beta',
    });
    assert.equal(ignoredSlug.status, 200, JSON.stringify(ignoredSlug.body));
    assert.equal(ignoredSlug.body.status, 'cancelled');
    assert.equal(ignoredSlug.body.slug, 'acme');
    assert.equal(ignoredSlug.body.decidedBy, 'hub');
    assert.equal(ignoredSlug.body.decisionNote, 'hub closes the stale request');
    assert.equal(ignoredSlug.body.approval.decision, 'cancelled');
    assert.deepEqual(w.github.tags, []);
    const audit = cancelledAudits(w, id);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].slug, 'acme');
    assert.equal(audit[0].actor, 'hub');
    assert.deepEqual(audit[0].data, { reason: 'hub closes the stale request' });
    assert.equal(JSON.stringify(audit[0]).includes(SHA), false);

    const again = await w.cancel(id, HUB, { reason: 'different reason' });
    assert.equal(again.status, 200);
    assert.equal(again.body.status, 'cancelled');
    assert.equal(again.body.decisionNote, 'hub closes the stale request');
    assert.equal(cancelledAudits(w, id).length, 1);

    const byAdmin = await w.file();
    const human = await w.cancel(byAdmin.body.id, access(hubKey, { groups: ['/hub-admins'] }), {
      reason: 'hub admin',
    });
    assert.equal(human.status, 200, JSON.stringify(human.body));
    assert.equal(human.body.decidedBy, 'human:casey@example.test via claude-code');
    assert.equal(human.body.approval.via, 'hub-admin');

    const byAgent = await w.file();
    const agent = await w.cancel(byAgent.body.id, SUPPORT, { reason: 'hub agent' });
    assert.equal(agent.status, 200, JSON.stringify(agent.body));
    assert.equal(agent.body.decidedBy, 'hub-agent:sonya');
    assert.equal(agent.body.approval.via, 'hub-agent');
    assert.equal(agent.body.decidedBy.startsWith('human:'), false);

    const bySpoke = await w.file();
    const spoke = await w.cancel(
      bySpoke.body.id,
      access(acmeKey, {
        iss: ACME_ISSUER,
        groups: ['/spokes/acme/spoke-admins'],
        email: 'lead@acme.example',
      }),
      { reason: 'spoke admin' },
    );
    assert.equal(spoke.status, 200, JSON.stringify(spoke.body));
    assert.equal(spoke.body.decidedBy, 'human:lead@acme.example via claude-code');
    assert.equal(spoke.body.approval.via, 'spoke-admin');

    const betaFiled = await w.file('beta', BETA, { hostnames: ['www.beta.example'] });
    assert.equal(betaFiled.status, 201, JSON.stringify(betaFiled.body));
    const anyTenant = await w.cancel(betaFiled.body.id, HUB, { reason: 'hub, other tenant' });
    assert.equal(anyTenant.status, 200);
    assert.equal(anyTenant.body.slug, 'beta');
    const betaByHuman = await w.file('beta', BETA, { hostnames: ['www.beta.example'] });
    const humanAny = await w.cancel(
      betaByHuman.body.id,
      access(hubKey, { groups: ['/hub-admins'] }),
      { reason: 'human hub admin, other tenant' },
    );
    assert.equal(humanAny.status, 200, JSON.stringify(humanAny.body));
    assert.equal(humanAny.body.slug, 'beta');
    assert.equal(humanAny.body.approval.via, 'hub-admin');
    assert.equal(humanAny.body.decidedBy.startsWith('human:'), true);
    assert.deepEqual(w.github.tags, []);
  });
});

test('published, tagged, rejected and non-publish requests are refused; approved-but-not-applied can be cancelled; transition refuses cancelled', async () => {
  await withWorld(async (w) => {
    const open = await w.file();
    const row = w.pool.rows.find((r) => r.id === open.body.id);
    row.status = 'applied';
    row.application = { tag: `site-v185f9cd-${open.body.id}` };
    const published = await w.cancel(open.body.id, HUB, { reason: 'too late' });
    assert.equal(published.status, 409);
    assert.match(published.body.error, /already published/);
    assert.match(published.body.error, /does not change production/);
    assert.equal(row.status, 'applied');
    assert.deepEqual(w.github.tags, []);
    assert.equal(cancelledAudits(w, open.body.id).length, 0);

    const tagged = await w.file();
    const taggedRow = w.pool.rows.find((r) => r.id === tagged.body.id);
    taggedRow.application = { tag: 'site-v185f9cd-tagged' };
    const taggedRes = await w.cancel(tagged.body.id, HUB, { reason: 'has a tag' });
    assert.equal(taggedRes.status, 409);
    assert.match(taggedRes.body.error, /already published/);
    assert.equal(taggedRow.status, 'open');

    const rejected = await w.file();
    w.pool.rows.find((r) => r.id === rejected.body.id).status = 'rejected';
    const rejectedRes = await w.cancel(rejected.body.id, SUPPORT, { reason: 'no' });
    assert.equal(rejectedRes.status, 409);
    assert.match(rejectedRes.body.error, /cannot cancel a request that is rejected/);

    const approved = await w.file();
    w.pool.rows.find((r) => r.id === approved.body.id).status = 'approved';
    const approvedRes = await w.cancel(approved.body.id, HUB, {
      reason: 'approved but not applied',
    });
    assert.equal(approvedRes.status, 200, JSON.stringify(approvedRes.body));
    assert.equal(approvedRes.body.status, 'cancelled');

    const budget = await w.call(
      'POST',
      '/api/tenants/acme/requests',
      { kind: 'budget', summary: 'raise the cap', payload: { monthlyUsd: 10 } },
      TENANT,
    );
    assert.equal(budget.status, 201);
    const notPublish = await w.cancel(budget.body.id, HUB, { reason: 'nope' });
    assert.equal(notPublish.status, 400);
    assert.match(notPublish.body.error, /only a publish request/);

    await assert.rejects(
      () => w.requests.transition(approved.body.id, 'cancelled', { kind: 'hub' }, 'no'),
      (e) => e.status === 400 && /use cancel/.test(e.message),
    );
    assert.deepEqual(w.github.tags, []);
  });
});

test('Pulse step-up cancel: spoke admin, hub admin, publisher and requester; spoke user and other realms denied; confirmation is not an approval', async () => {
  await withWorld(async (w) => {
    const filed = await w.file();
    const id = filed.body.id;
    const prep = await w.call(
      'POST',
      `/api/tenants/acme/requests/${id}/publisher-cancel-confirmation`,
      {},
      TENANT,
    );
    assert.equal(prep.status, 200, JSON.stringify(prep.body));
    assert.equal(prep.body.summary.intent, 'cancel');

    const stranger = await w.call(
      'POST',
      `/api/tenants/acme/requests/${id}/publisher-cancel`,
      {
        confirmationId: prep.body.confirmationId,
        idToken: w.idToken(prep.body.nonce, {
          email: 'viewer@acme.example',
          groups: ['/spoke-users'],
          sub: 'viewer-sub',
        }),
        reason: 'not my job',
      },
      TENANT,
    );
    assert.equal(stranger.status, 403);
    assert.match(stranger.body.error, /cannot cancel/);
    assert.equal((await w.requests.get(id)).status, 'open');

    const cross = await w.call(
      'POST',
      `/api/tenants/beta/requests/${id}/publisher-cancel-confirmation`,
      {},
      BETA,
    );
    assert.equal(cross.status, 404);

    const service = await w.call(
      'POST',
      `/api/tenants/acme/requests/${id}/publisher-cancel`,
      {
        confirmationId: prep.body.confirmationId,
        idToken: w.idToken(prep.body.nonce, {
          groups: ['/spoke-admins'],
          preferred_username: 'service-account-pulse',
          email: 'svc@acme.example',
        }),
        reason: 'bot',
      },
      TENANT,
    );
    assert.equal(service.status, 403);

    const mixed = await w.call(
      'POST',
      `/api/tenants/acme/requests/${id}/publisher-approve`,
      {
        confirmationId: prep.body.confirmationId,
        idToken: w.idToken(prep.body.nonce),
      },
      TENANT,
    );
    assert.equal(mixed.status, 403);
    assert.match(mixed.body.error, /does not match this action/);
    assert.deepEqual(w.github.tags, []);

    const spoke = await w.call(
      'POST',
      `/api/tenants/acme/requests/${id}/publisher-cancel`,
      {
        confirmationId: prep.body.confirmationId,
        idToken: w.idToken(prep.body.nonce, {
          email: 'lead@acme.example',
          groups: ['/spoke-admins'],
          sub: 'lead-sub',
        }),
        reason: 'spoke admin from Pulse',
      },
      TENANT,
    );
    assert.equal(spoke.status, 200, JSON.stringify(spoke.body));
    assert.equal(spoke.body.status, 'cancelled');
    assert.equal(spoke.body.approval.via, 'spoke-admin');
    assert.equal(spoke.body.decidedBy, 'tenant-user:lead@acme.example');
    const audit = cancelledAudits(w, id);
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].data, { reason: 'spoke admin from Pulse' });
    assert.deepEqual(w.github.tags, []);

    const again = await w.file();
    const c2 = await w.call(
      'POST',
      `/api/tenants/acme/requests/${again.body.id}/publisher-cancel-confirmation`,
      {},
      TENANT,
    );
    const hubId = await w.call(
      'POST',
      `/api/tenants/acme/requests/${again.body.id}/publisher-cancel`,
      {
        confirmationId: c2.body.confirmationId,
        idToken: w.idToken(
          c2.body.nonce,
          {
            iss: HUB_ISSUER,
            groups: ['/hub-admins'],
            email: 'casey@example.test',
            aud: 'pulse',
            azp: 'pulse',
          },
          hubKey,
        ),
        reason: 'hub admin id token',
      },
      TENANT,
    );
    assert.equal(hubId.status, 200, JSON.stringify(hubId.body));
    assert.equal(hubId.body.approval.via, 'hub-admin');

    const publisherReq = await w.file();
    const c3 = await w.call(
      'POST',
      `/api/tenants/acme/requests/${publisherReq.body.id}/publisher-cancel-confirmation`,
      {},
      TENANT,
    );
    const publisher = await w.call(
      'POST',
      `/api/tenants/acme/requests/${publisherReq.body.id}/publisher-cancel`,
      {
        confirmationId: c3.body.confirmationId,
        idToken: w.idToken(c3.body.nonce, {
          email: 'owner@acme.example',
          groups: ['/spoke-users'],
        }),
        reason: 'publisher withdraws by cancel',
      },
      TENANT,
    );
    assert.equal(publisher.status, 200, JSON.stringify(publisher.body));
    assert.equal(publisher.body.approval.via, 'publisher');

    const requesterReq = await w.file();
    const c4 = await w.call(
      'POST',
      `/api/tenants/acme/requests/${requesterReq.body.id}/publisher-cancel-confirmation`,
      {},
      TENANT,
    );
    const requester = await w.call(
      'POST',
      `/api/tenants/acme/requests/${requesterReq.body.id}/publisher-cancel`,
      {
        confirmationId: c4.body.confirmationId,
        idToken: w.idToken(c4.body.nonce, { email: 'requester@acme.example', groups: [] }),
        reason: 'original requester',
      },
      TENANT,
    );
    assert.equal(requester.status, 200, JSON.stringify(requester.body));
    assert.equal(requester.body.approval.via, 'requester');

    const tenantHub = await w.file();
    const c5 = await w.call(
      'POST',
      `/api/tenants/acme/requests/${tenantHub.body.id}/publisher-cancel-confirmation`,
      {},
      TENANT,
    );
    const onTenantRealm = await w.call(
      'POST',
      `/api/tenants/acme/requests/${tenantHub.body.id}/publisher-cancel`,
      {
        confirmationId: c5.body.confirmationId,
        idToken: w.idToken(c5.body.nonce, { email: 'casey@example.test', groups: ['/hub-admins'] }),
        reason: 'hub-admins group on the tenant realm',
      },
      TENANT,
    );
    assert.equal(onTenantRealm.status, 200, JSON.stringify(onTenantRealm.body));
    assert.equal(onTenantRealm.body.approval.via, 'hub-admin');

    const legacy = await w.file();
    const c6 = await w.call(
      'POST',
      `/api/tenants/acme/requests/${legacy.body.id}/publisher-cancel-confirmation`,
      {},
      TENANT,
    );
    const operatorsOnTenant = await w.call(
      'POST',
      `/api/tenants/acme/requests/${legacy.body.id}/publisher-cancel`,
      {
        confirmationId: c6.body.confirmationId,
        idToken: w.idToken(c6.body.nonce, {
          email: 'stranger@acme.example',
          groups: ['operators'],
          sub: 'stranger-sub',
        }),
        reason: 'operators is hub-realm only',
      },
      TENANT,
    );
    assert.equal(operatorsOnTenant.status, 403);

    const applied = await w.file();
    w.pool.rows.find((r) => r.id === applied.body.id).status = 'applied';
    const late = await w.call(
      'POST',
      `/api/tenants/acme/requests/${applied.body.id}/publisher-cancel-confirmation`,
      {},
      TENANT,
    );
    assert.equal(late.status, 409);
    assert.match(late.body.error, /already published/);
    assert.deepEqual(w.github.tags, []);
  });
});
