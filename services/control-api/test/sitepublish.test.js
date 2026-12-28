// site-publish tenant-user approval (option B): SITE_PUBLISH parsing, approval text, the Graph-backed verifier and
// its integration with requests (tenant files -> verified -> applied; unverifiable -> needs-human; human path intact).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { ACCESSIBLE_SECRET_RE, GcpClient } from '../src/gcp.js';
import { assertSiteReleaseApprover, Requests, validateRequestInput } from '../src/requests.js';
import {
  decideSiteReleaseAuthority,
  isApprovalText,
  isWithdrawalText,
  messageText,
  PulseTokenVerifier,
  parseSitePublish,
  parseSitePublishGate,
  pulsePayloadHash,
  SitePublishVerifier,
  specialistSitePublishRefusal,
  TeamsGraph,
} from '../src/sitepublish.js';
import { FakeAudit, FakeReqPool } from './fakes.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  HUB_ISSUER,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
} from './oidc_helpers.js';

const AAD = '00000000-0000-0000-0000-0000000000a1';
const OTHER = '11111111-2222-3333-4444-555555555555';
const SHA = '185f9cd369d2ef45ff3c68c7516d454293b1b98d';
const COMMIT_AT = '2026-09-26T16:55:00Z';
const tenant = { kind: 'tenant', slug: 'acme' };
const hub = { kind: 'hub', slug: 'hub', scopes: ['*'] };
const hubAdmin = {
  kind: 'human',
  binding: 'hub',
  slug: null,
  role: 'hub-admin',
  coreApproval: true,
  email: 'casey@brightwire.ai',
  subject: 'casey-hub',
  client: 'cursor',
  scopes: ['requests:approve'],
};

const msg = (id, at, text, from = AAD, extra = {}) => ({
  id,
  createdDateTime: at,
  messageType: 'message',
  from: { user: { id: from, tenantId: 'tid' } },
  body: { contentType: 'html', content: `<p>${text}</p>` },
  ...extra,
});

function fakes({ messages = [], compare = 'behind', applied = 0, graphError = null } = {}) {
  const github = {
    tags: [],
    compareStatus: async () => compare,
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    api: async (method, path) => ({ sha: SHA, commit: { committer: { date: COMMIT_AT } }, path }),
    createTag: async (repo, tag, sha) => {
      github.tags.push({ repo, tag, sha });
      return { sha, existing: false };
    },
  };
  const graph = {
    calls: [],
    directChatMessages: async (slug, aad) => {
      graph.calls.push({ slug, aad });
      if (graphError) throw graphError;
      return { chatId: `19:${aad}_bot@unq.gbl.spaces`, tenantId: 'tid', messages };
    },
  };
  const config = parseSitePublish(
    JSON.stringify({
      acme: {
        publishers: [{ identity: 'owner@acme.example', msteamsAadObjectId: AAD }],
        dailyLimit: 3,
      },
    }),
  );
  const verifier = new SitePublishVerifier({
    config,
    github,
    graph,
    siteRepos: { acme: 'org/acme-content' },
    countApplied: async () => applied,
    now: () => Date.parse('2026-09-26T17:30:00Z'),
  });
  return { github, graph, verifier, config };
}

const req = (payload = {}, createdAt = '2026-09-26T17:28:00Z') => ({
  id: 'r1',
  slug: 'acme',
  kind: 'site-publish',
  payload: { sha: '185f9cd', ...payload },
  createdAt,
});

test('parseSitePublish: defaults, validation, unknown keys refused', () => {
  assert.deepEqual(parseSitePublish(''), {});
  const c = parseSitePublish(
    JSON.stringify({
      acme: { publishers: [{ identity: 'a@b.example', msteamsAadObjectId: AAD.toUpperCase() }] },
    }),
  );
  assert.equal(c.acme.dailyLimit, 10);
  assert.equal(c.acme.windowHours, 48);
  assert.equal(c.acme.frozen, false);
  assert.equal(
    c.acme.publishers[0].msteamsAadObjectId,
    AAD,
    'object ids are normalised to lower case',
  );
  assert.throws(() => parseSitePublish('{'), /not JSON/);
  assert.throws(
    () => parseSitePublish(JSON.stringify({ acme: { publisher: [] } })),
    /unknown key publisher/,
  );
  assert.throws(
    () => parseSitePublish(JSON.stringify({ acme: { publishers: [{ identity: 'nope' }] } })),
    /identity must be an email/,
  );
  assert.throws(
    () =>
      parseSitePublish(
        JSON.stringify({
          acme: { publishers: [{ identity: 'a@b.example', msteamsAadObjectId: 'x' }] },
        }),
      ),
    /GUID/,
  );
  assert.throws(() => parseSitePublish(JSON.stringify({ acme: { dailyLimit: 0 } })), /bad number/);
  assert.throws(() => parseSitePublish(JSON.stringify({ Bad_Slug: {} })), /bad slug/);
});

test('approval text: explicit approvals pass, negations and questions do not', () => {
  for (const t of [
    'Looks good, publish it',
    'go live',
    'Ship it!',
    '<p>Approved</p>',
    'yes please publish',
    'LGTM, push it live',
  ])
    assert.ok(isApprovalText(t), t);
  for (const t of [
    "don't publish yet",
    'not yet',
    'hold off on publishing',
    'wait',
    'can you draft a post?',
    'what would publishing cost?',
    'no, do not go live',
  ])
    assert.ok(!isApprovalText(t), t);
  assert.ok(isWithdrawalText('wait, stop, do not publish'));
  assert.ok(!isWithdrawalText('thanks!'));
  assert.equal(messageText({ content: '<p>Ship&nbsp;it &amp; go</p>' }), 'Ship it & go');
});

test('approval text: explicit website deployment commands, not discussion or conditional intent', () => {
  for (const text of [
    'proceed with deploying the new website to production',
    '<p>Please proceed with deploying the updated website to production.</p>',
    'Deploy the approved site to production!',
  ])
    assert.ok(isApprovalText(text), text);
  for (const text of [
    'Are we ready to proceed with deploying the new website to production?',
    'We discussed deploying the new website to production',
    'Proceed with deploying the new website to production if the tests pass',
    "Don't proceed with deploying the new website to production",
    'Please do not deploy the website to production',
    'Deploy the site to staging',
    'Proceed with deploying the new website to production?',
  ])
    assert.equal(isApprovalText(text), false, text);
});

test('verifier: natural deployment approval keeps identity, timing and withdrawal checks', async () => {
  const text = 'proceed with deploying the new website to production';
  const approval = msg('1790480000000', '2026-09-26T17:20:00Z', text);
  const { verifier } = fakes({ messages: [approval] });
  const result = await verifier.verify(req());
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.approver.text, text);
  assert.equal(result.approver.messageId, approval.id);
  for (const messages of [
    [{ ...approval, createdDateTime: '2026-09-26T16:00:00Z' }],
    [msg('2', '2026-09-26T17:20:00Z', text, OTHER)],
    [approval, msg('3', '2026-09-26T17:25:00Z', 'wait, do not deploy the website')],
  ])
    assert.equal((await fakes({ messages }).verifier.verify(req())).ok, false);
});

test('verifier: approval after the commit from a listed publisher -> ok with the full sha and a tenant-user approver', async () => {
  const { verifier } = fakes({
    messages: [msg('1790480000000', '2026-09-26T17:20:00Z', 'Looks good, publish it')],
  });
  const res = await verifier.verify(req());
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.sha, SHA);
  assert.equal(res.approver.kind, 'tenant-user');
  assert.equal(res.approver.identity, 'owner@acme.example');
  assert.equal(res.approver.messageId, '1790480000000');
  assert.equal(res.approver.chatId, `19:${AAD}_bot@unq.gbl.spaces`);
});

test('verifier: refusals (before commit, withdrawn, other sender, not on main, frozen, daily limit, approvalRef mismatch, Graph error)', async () => {
  const before = fakes({ messages: [msg('1', '2026-09-26T16:00:00Z', 'publish it')] });
  assert.match((await before.verifier.verify(req())).reason, /no explicit approval/);

  const withdrawn = fakes({
    messages: [
      msg('1', '2026-09-26T17:10:00Z', 'publish it'),
      msg('2', '2026-09-26T17:15:00Z', 'wait, do not publish'),
    ],
  });
  assert.match((await withdrawn.verifier.verify(req())).reason, /withdrawn by message 2/);

  const other = fakes({ messages: [msg('1', '2026-09-26T17:10:00Z', 'publish it', OTHER)] });
  assert.match((await other.verifier.verify(req())).reason, /no explicit approval/);

  const deleted = fakes({
    messages: [
      msg('1', '2026-09-26T17:10:00Z', 'publish it', AAD, {
        deletedDateTime: '2026-09-26T17:11:00Z',
      }),
    ],
  });
  assert.equal((await deleted.verifier.verify(req())).ok, false);

  const offMain = fakes({
    compare: 'diverged',
    messages: [msg('1', '2026-09-26T17:10:00Z', 'publish it')],
  });
  assert.match((await offMain.verifier.verify(req())).reason, /not on main/);

  const limit = fakes({ applied: 3, messages: [msg('1', '2026-09-26T17:10:00Z', 'publish it')] });
  assert.match((await limit.verifier.verify(req())).reason, /daily publish limit/);

  const frozen = fakes({ messages: [msg('1', '2026-09-26T17:10:00Z', 'publish it')] });
  frozen.verifier.config.acme.frozen = true;
  assert.match((await frozen.verifier.verify(req())).reason, /frozen/);

  const ref = fakes({ messages: [msg('1790480000001', '2026-09-26T17:10:00Z', 'publish it')] });
  assert.match(
    (await ref.verifier.verify(req({ approvalRef: '1790480000999' }))).reason,
    /message 1790480000999/,
  );
  assert.equal((await ref.verifier.verify(req({ approvalRef: '1790480000001' }))).ok, true);

  const graphDown = fakes({ graphError: new Error('Graph 503') });
  assert.match((await graphDown.verifier.verify(req())).reason, /Graph 503/);

  const unknown = fakes();
  assert.match(
    (await unknown.verifier.verify({ ...req(), slug: 'other' })).reason,
    /no site publishers configured/,
  );
});

test('requests: tenant-filed site-publish is verified and applied; unverified -> needs-human; verify again; human path intact', async () => {
  const now = () => Date.parse('2026-09-26T17:30:00Z');
  const pool = new FakeReqPool({ now });
  const audit = new FakeAudit();
  const { github, verifier } = fakes({
    messages: [msg('1790480000000', '2026-09-26T17:20:00Z', 'publish it')],
  });
  const requests = new Requests({
    pool,
    audit,
    github,
    siteRepos: { acme: 'org/acme-content' },
    sitePublish: verifier,
    now,
  });
  const input = validateRequestInput({
    kind: 'site-publish',
    summary: 'publish the support-hours post',
    payload: { sha: '185f9cd' },
  });

  const r = await requests.create('acme', input, tenant);
  assert.equal(r.status, 'applied');
  assert.equal(r.decidedBy, 'tenant-user:owner@acme.example');
  assert.deepEqual(
    github.tags,
    [{ repo: 'org/acme-content', tag: requests.releaseTag(r), sha: SHA }],
    'tagged at the full sha resolved from main',
  );
  const pub = audit.events.find((e) => e.event === 'site.published');
  assert.equal(pub.data.approver.kind, 'tenant-user');
  assert.equal(pub.data.approver.messageId, '1790480000000');

  // No approval yet: needs-human with the reason; the user answers; verify applies it.
  verifier.graph.directChatMessages = async () => ({ chatId: 'c', tenantId: 'tid', messages: [] });
  const r2 = await requests.create('acme', input, tenant);
  assert.equal(r2.status, 'needs-human');
  assert.match(r2.decisionNote, /tenant-user approval not verified/);
  verifier.graph.directChatMessages = async () => ({
    chatId: 'c',
    tenantId: 'tid',
    messages: [msg('1790480000002', '2026-09-26T17:29:00Z', 'go live')],
  });
  const r2b = await requests.verifyTenantApproval(r2.id);
  assert.equal(r2b.status, 'applied');
  await assert.rejects(requests.verifyTenantApproval(r2.id), (e) => e.status === 409);

  // A hub-filed site-publish is not auto-verified. The hub token cannot approve it; a hub-admin token can.
  const r3 = await requests.create('acme', input, hub);
  assert.equal(r3.status, 'open');
  await assert.rejects(
    requests.approve(r3.id, hub, {
      approver: { kind: 'human', identity: 'casey@example.test', ticket: 'card-1' },
    }),
    (e) => e.status === 403 && /hub identity cannot approve/.test(e.message),
  );
  assert.equal(
    (await requests.get(r3.id)).status,
    'open',
    'a refused service identity does not move the request',
  );
  const ok = await requests.approve(r3.id, hubAdmin, { note: 'publish' });
  assert.equal(ok.status, 'applied');
  assert.equal(ok.approval.role, 'hub-admin');
  assert.equal(ok.approval.authority, 'keycloak');

  // Without SITE_PUBLISH config the tenant path is unchanged (open, human approval required).
  const plain = new Requests({
    pool,
    audit,
    github,
    siteRepos: { acme: 'org/acme-content' },
    sitePublish: new SitePublishVerifier({ config: {} }),
  });
  assert.equal((await plain.create('acme', input, tenant)).status, 'open');
});

test('open gate (ADR-006 (4) interim): tenant-filed site-publish applies on attestation after the mechanical checks; per-tenant gate; human path intact', async () => {
  const now = () => Date.parse('2026-09-26T17:30:00Z');
  assert.equal(parseSitePublishGate(''), 'tenant-user');
  assert.equal(parseSitePublishGate('open'), 'open');
  assert.throws(() => parseSitePublishGate('anyone'), /SITE_PUBLISH_GATE/);
  assert.equal(parseSitePublish(JSON.stringify({ acme: { gate: 'open' } })).acme.gate, 'open');
  assert.throws(
    () => parseSitePublish(JSON.stringify({ acme: { gate: 'nope' } })),
    /SITE_PUBLISH_GATE/,
  );

  // Fleet default open, no SITE_PUBLISH entry for the tenant at all: the persona's attestation publishes.
  const pool = new FakeReqPool({ now });
  const audit = new FakeAudit();
  const { github, graph } = fakes();
  let applied = 0;
  const verifier = new SitePublishVerifier({
    config: {},
    gateDefault: 'open',
    github,
    graph,
    siteRepos: { acme: 'org/acme-content' },
    countApplied: async () => applied,
    now,
  });
  const requests = new Requests({
    pool,
    audit,
    github,
    siteRepos: { acme: 'org/acme-content' },
    sitePublish: verifier,
    now,
  });
  assert.equal(verifier.gateFor('acme'), 'open');
  const input = validateRequestInput({
    kind: 'site-publish',
    summary: 'publish the support-hours post',
    payload: { sha: '185f9cd', approvalRef: '1790480000000' },
  });
  const r = await requests.create('acme', input, tenant);
  assert.equal(r.status, 'applied');
  assert.equal(r.decidedBy, 'tenant-agent:tenant:acme');
  assert.equal(r.approval.kind, 'tenant-agent');
  assert.equal(r.approval.attestedApprovalRef, '1790480000000');
  assert.equal(r.approval.rule, 'site-publish.open-gate');
  assert.deepEqual(
    github.tags,
    [{ repo: 'org/acme-content', tag: requests.releaseTag(r), sha: SHA }],
    'tagged at the full sha resolved from main',
  );
  assert.deepEqual(graph.calls, [], 'no Teams read on the open gate');
  const pub = audit.events.find((e) => e.event === 'site.published');
  assert.equal(pub.data.approver.kind, 'tenant-agent');
  assert.equal(pub.data.approver.attestedApprovalRef, '1790480000000');

  // A Pulse-filed request takes the open gate too (it does not wait on the Website page while the gate is open).
  const viaPulse = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'site-publish',
      summary: 'publish from Pulse',
      payload: { sha: '185f9cd', channel: 'pulse' },
    }),
    tenant,
  );
  assert.equal(viaPulse.status, 'applied');
  assert.equal(viaPulse.approval.kind, 'tenant-agent');

  // Mechanical checks still hold: daily limit, freeze and sha-on-main park the request needs-human with the reason.
  applied = 10;
  const limited = await requests.create('acme', input, tenant);
  assert.equal(limited.status, 'needs-human');
  assert.match(limited.decisionNote, /open gate: daily publish limit reached/);
  applied = 0;
  github.compareStatus = async () => 'ahead';
  const offMain = await requests.create('acme', input, tenant);
  assert.equal(offMain.status, 'needs-human');
  assert.match(offMain.decisionNote, /not on main/);
  github.compareStatus = async () => 'behind';
  verifier.config.acme = { publishers: [], dailyLimit: 10, windowHours: 48, frozen: true };
  assert.match((await requests.create('acme', input, tenant)).decisionNote, /frozen/);

  // Per-tenant gate wins over the fleet default: tenant-user on acme brings the verified path back (no message -> needs-human).
  verifier.config.acme = {
    publishers: [{ identity: 'owner@acme.example', msteamsAadObjectId: AAD }],
    dailyLimit: 10,
    windowHours: 48,
    frozen: false,
    gate: 'tenant-user',
  };
  assert.equal(verifier.gateFor('acme'), 'tenant-user');
  const verified = await requests.create('acme', input, tenant);
  assert.equal(verified.status, 'needs-human');
  assert.match(verified.decisionNote, /tenant-user approval not verified/);

  // The reverse: fleet default tenant-user, one tenant opened.
  const perTenant = new SitePublishVerifier({
    config: parseSitePublish(JSON.stringify({ acme: { gate: 'open' } })),
    github,
    graph,
    siteRepos: { acme: 'org/acme-content' },
    countApplied: async () => 0,
    now,
  });
  assert.equal(perTenant.gateFor('acme'), 'open');
  assert.equal(perTenant.gateFor('other'), 'tenant-user');

  // A hub-filed site-publish never takes the open gate. Approval is the hub-admin token, not a named email on the hub token.
  const r3 = await requests.create('acme', input, hub);
  assert.equal(r3.status, 'open');
  await assert.rejects(
    requests.approve(r3.id, hub, {
      approver: { kind: 'human', identity: 'casey@example.test', ticket: 'card-1' },
    }),
    (e) => e.status === 403,
  );
  const ok = await requests.approve(r3.id, hubAdmin, { note: 'publish' });
  assert.equal(ok.status, 'applied');
});

test('TeamsGraph: token from the tenant bot credentials, derived 1:1 chat id, 404 -> no messages', async () => {
  const reads = [];
  const gcp = {
    accessSecretValue: async (name) => {
      reads.push(name);
      return {
        'tenant--acme--TENANT_MSTEAMS_APP_ID': 'app-1',
        'tenant--acme--TENANT_MSTEAMS_APP_PASSWORD': 'pw',
        'tenant--acme--TENANT_MSTEAMS_TENANT_ID': 'tid',
      }[name];
    },
  };
  const urls = [];
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const fetchImpl = async (url, init = {}) => {
    urls.push(url);
    if (url.includes('/oauth2/v2.0/token'))
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok', expires_in: 3600 }),
      };
    if (url.includes('/chats/'))
      return url.includes(encodeURIComponent(`19:${AAD}_app-1@unq.gbl.spaces`))
        ? { ok: true, status: 200, json: async () => ({ value: [msg('1', COMMIT_AT, 'hi')] }) }
        : { ok: false, status: 404, json: async () => ({}) };
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('unexpected ' + url);
  };
  const g = new TeamsGraph({ gcp, fetchImpl });
  const out = await g.directChatMessages('acme', AAD);
  assert.equal(out.messages.length, 1);
  assert.equal(out.tenantId, 'tid');
  assert.deepEqual(reads.sort(), [
    'tenant--acme--TENANT_MSTEAMS_APP_ID',
    'tenant--acme--TENANT_MSTEAMS_APP_PASSWORD',
    'tenant--acme--TENANT_MSTEAMS_TENANT_ID',
  ]);
  await g.directChatMessages('acme', AAD);
  assert.equal(urls.filter((u) => u.includes('/token')).length, 1, 'token cached');
  assert.deepEqual((await g.directChatMessages('acme', OTHER)).messages, []);
});

test('GcpClient.accessSecretValue reads only the tenant Teams bot credential triple', async () => {
  assert.ok(ACCESSIBLE_SECRET_RE.test('tenant--tenant-d--TENANT_MSTEAMS_APP_PASSWORD'));
  for (const n of [
    'platform--control-api--HUB_TOKEN',
    'int--outlook--acme--CLIENT_SECRET',
    'tenant--acme--GATEWAY_AUTH_TOKEN',
    'tenant--acme--TENANT_MSTEAMS_APP_PASSWORD_OLD',
  ])
    assert.ok(!ACCESSIBLE_SECRET_RE.test(n), n);
  let called = 0;
  const gcp = new GcpClient({
    project: 'p',
    tokenSource: async () => 't',
    fetchImpl: async () => {
      called++;
      return {
        ok: true,
        status: 200,
        json: async () => ({ payload: { data: Buffer.from('secret').toString('base64') } }),
      };
    },
  });
  await assert.rejects(gcp.accessSecretValue('platform--control-api--HUB_TOKEN'), /not readable/);
  assert.equal(called, 0, 'refused before any request');
  assert.equal(await gcp.accessSecretValue('tenant--acme--TENANT_MSTEAMS_APP_ID'), 'secret');
});

// ---- WR05: publisher approval through Pulse (plan 2.3) ----

const NOW = Date.parse('2026-09-26T17:30:00Z');
const T = Math.floor(NOW / 1000);
const pulseKey = makeKey('RS256', 'pulse-1');
const hubRealmKey = makeKey('RS256', 'hub-1');
const OWNER_SUB = 'f3c1a2b4-0000-4000-8000-00000000000a';
const TENANT_TOKEN = 'axt_acme_tenant_token_for_tests';
const BETA_TOKEN = 'axt_beta_tenant_token_for_tests';

const PULSE_CONFIG = {
  acme: {
    publishers: [
      { identity: 'owner@acme.example', msteamsAadObjectId: AAD },
      { identity: 'Pinned@Acme.example', keycloakSub: 'pinned-sub' },
    ],
    dailyLimit: 3,
    pulse: { issuer: ACME_ISSUER, clientId: 'pulse' },
  },
  beta: {
    publishers: [{ identity: 'boss@beta.example' }],
    pulse: {
      issuer: 'https://auth.example.test/realms/client-beta',
      clientId: 'pulse',
      maxAuthAgeMinutes: 5,
    },
  },
};

/** Keycloak-shaped ID token claims for a fresh step-up sign-in; `over` replaces or (with undefined) removes claims. */
function idClaims(nonce, over = {}) {
  const base = {
    iss: ACME_ISSUER,
    aud: 'pulse',
    azp: 'pulse',
    typ: 'ID',
    sub: OWNER_SUB,
    exp: T + 300,
    iat: T - 5,
    auth_time: T - 60,
    nonce,
    email: 'owner@acme.example',
    email_verified: true,
  };
  const out = { ...base, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return out;
}

async function pulseWorld({ devBuild = true, messages = [] } = {}) {
  const state = {
    compare: 'identical',
    applied: 0,
    dev: {
      source: { sha: SHA, ref: 'main' },
      sourceHash: 'src-hash-1',
      builtAt: '2026-09-26T17:00:00Z',
      changedRoutes: ['/blog/support-hours/'],
    },
  };
  const github = {
    tags: [],
    compareStatus: async () => state.compare,
    api: async () => ({ sha: SHA, commit: { committer: { date: COMMIT_AT } } }),
    createTag: async (repo, tag, sha) => {
      github.tags.push({ repo, tag, sha });
      return { sha, existing: false };
    },
  };
  const graph = {
    calls: [],
    directChatMessages: async (slug, aad) => {
      graph.calls.push({ slug, aad });
      return { chatId: `19:${aad}_bot@unq.gbl.spaces`, tenantId: 'tid', messages };
    },
  };
  const config = parseSitePublish(JSON.stringify(PULSE_CONFIG));
  const now = () => NOW;
  const fetchImpl = jwksFetch({ [ACME_JWKS]: [pulseKey], [HUB_JWKS]: [hubRealmKey] });
  const pulseTokens = new PulseTokenVerifier({
    config,
    fetch: fetchImpl,
    now,
    hub: { issuer: HUB_ISSUER, jwksUrl: HUB_JWKS },
  });
  const verifier = new SitePublishVerifier({
    config,
    github,
    graph,
    siteRepos: { acme: 'org/acme-content', beta: 'org/beta-content' },
    countApplied: async () => state.applied,
    pulseTokens,
    now,
  });
  const pool = new FakeReqPool({ now });
  const audit = new FakeAudit();
  const requests = new Requests({
    pool,
    audit,
    github,
    siteRepos: { acme: 'org/acme-content', beta: 'org/beta-content' },
    sitePublish: verifier,
    now,
  });
  const confirmations = new ConfirmationStore({ now });
  const siteDevBuild = devBuild
    ? async (slug) => {
        state.devCalls = (state.devCalls || 0) + 1;
        return slug ? state.dev : null;
      }
    : null;
  const router = buildRouter({
    tenants: { mustExist: async (slug) => ({ slug }) },
    directives: {},
    telemetry: {},
    requests,
    tokens: {},
    audit,
    breakglass: {},
    confirmations,
    siteDevBuild,
  });
  const tokens = {
    [sha256Hex(TENANT_TOKEN)]: { id: 't1', slug: 'acme' },
    [sha256Hex(BETA_TOKEN)]: { id: 't2', slug: 'beta' },
  };
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (h) => tokens[h] || null,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token = TENANT_TOKEN) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const file = async (payload = {}, slug = 'acme', token = TENANT_TOKEN) =>
    call(
      'POST',
      `/api/tenants/${slug}/requests`,
      {
        kind: 'site-publish',
        summary: 'publish the support-hours post',
        payload: { sha: '185f9cd', channel: 'pulse', hostnames: ['www.acme.example'], ...payload },
      },
      token,
    );
  const confirm = async (id, slug = 'acme', token = TENANT_TOKEN) =>
    call('POST', `/api/tenants/${slug}/requests/${id}/publisher-confirmation`, {}, token);
  const approve = async (id, body, slug = 'acme', token = TENANT_TOKEN) =>
    call('POST', `/api/tenants/${slug}/requests/${id}/publisher-approve`, body, token);
  const reject = async (id, body, slug = 'acme', token = TENANT_TOKEN) =>
    call('POST', `/api/tenants/${slug}/requests/${id}/publisher-reject`, body, token);
  const withdrawConfirm = async (id, slug = 'acme', token = TENANT_TOKEN) =>
    call('POST', `/api/tenants/${slug}/requests/${id}/publisher-withdraw-confirmation`, {}, token);
  const withdraw = async (id, body, slug = 'acme', token = TENANT_TOKEN) =>
    call('POST', `/api/tenants/${slug}/requests/${id}/publisher-withdraw`, body, token);
  const idToken = (nonce, over = {}, key = pulseKey) => mint(key, idClaims(nonce, over));
  return {
    state,
    github,
    graph,
    audit,
    requests,
    confirmations,
    call,
    file,
    confirm,
    approve,
    reject,
    withdrawConfirm,
    withdraw,
    idToken,
    close: () => server.close(),
  };
}

async function withPulse(opts, fn) {
  const w = await pulseWorld(opts);
  try {
    await fn(w);
  } finally {
    w.close();
  }
}

test('parseSitePublish: pulse block (https issuer, clientId, maxAuthAgeMinutes default 10), keycloakSub, unknown keys refused', () => {
  const c = parseSitePublish(JSON.stringify(PULSE_CONFIG));
  assert.deepEqual(c.acme.pulse, {
    issuer: ACME_ISSUER,
    clientId: 'pulse',
    maxAuthAgeMinutes: 10,
    jwksUrl: ACME_JWKS,
  });
  assert.equal(c.beta.pulse.maxAuthAgeMinutes, 5);
  assert.equal(c.acme.publishers[1].keycloakSub, 'pinned-sub');
  assert.equal(c.acme.publishers[0].keycloakSub, null);
  assert.equal(
    c.beta.publishers[0].msteamsAadObjectId,
    null,
    'a tenant with pulse and no Teams publisher is valid',
  );
  assert.equal(parseSitePublish(JSON.stringify({ acme: { publishers: [] } })).acme.pulse, null);
  const bad = (pulse) => () =>
    parseSitePublish(JSON.stringify({ acme: { publishers: [], pulse } }));
  assert.throws(
    bad({ issuer: 'http://auth.example.test/realms/client-acme', clientId: 'pulse' }),
    /https/,
  );
  assert.throws(bad({ issuer: 'not a url', clientId: 'pulse' }), /https/);
  assert.throws(
    bad({ issuer: ACME_ISSUER, clientId: 'pulse', audience: 'x' }),
    /unknown key audience/,
  );
  assert.throws(bad({ issuer: ACME_ISSUER }), /clientId/);
  assert.throws(
    bad({ issuer: ACME_ISSUER, clientId: 'pulse', maxAuthAgeMinutes: 0 }),
    /bad number/,
  );
  assert.throws(bad('yes'), /pulse must be an object/);
  assert.throws(
    () =>
      parseSitePublish(
        JSON.stringify({
          acme: { publishers: [{ identity: 'a@b.example', keycloakSub: 'has space' }] },
        }),
      ),
    /keycloakSub/,
  );
});

test('pulse: Pulse-filed request stays open (no Teams check); confirmation + fresh ID token approve -> applied, tag, site.published channel pulse', async () => {
  await withPulse({}, async (w) => {
    const filed = await w.file();
    assert.equal(filed.status, 201);
    assert.equal(filed.body.status, 'open');
    assert.equal(w.graph.calls.length, 0, 'no Teams verification for a Pulse-filed request');

    const c = await w.confirm(filed.body.id);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.match(c.body.confirmationId, /^cnf_[0-9a-f]{32}$/);
    assert.match(c.body.nonce, /^[A-Za-z0-9_-]{32,}$/);
    assert.equal(c.body.expiresAt, new Date(NOW + 5 * 60_000).toISOString());
    assert.deepEqual(c.body.summary, {
      host: 'www.acme.example',
      sha: SHA,
      builtAt: '2026-09-26T17:00:00Z',
      sourceHash: 'src-hash-1',
      changedRoutes: ['/blog/support-hours/'],
      mainAdvanced: false,
    });

    const a = await w.approve(filed.body.id, {
      confirmationId: c.body.confirmationId,
      idToken: w.idToken(c.body.nonce),
    });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.status, 'applied');
    assert.equal(a.body.decidedBy, 'tenant-user:owner@acme.example');
    const ap = a.body.approval;
    assert.equal(ap.kind, 'tenant-user');
    assert.equal(ap.channel, 'pulse');
    assert.equal(ap.identity, 'owner@acme.example');
    assert.equal(ap.sub, OWNER_SUB);
    assert.equal(ap.authTime, new Date((T - 60) * 1000).toISOString());
    assert.equal(ap.confirmationId, c.body.confirmationId);
    assert.deepEqual(ap.build, { sourceHash: 'src-hash-1', builtAt: '2026-09-26T17:00:00Z' });
    assert.deepEqual(w.github.tags, [
      {
        repo: 'org/acme-content',
        tag: w.requests.releaseTag({ ...filed.body, payload: { sha: SHA } }),
        sha: SHA,
      },
    ]);
    const pub = w.audit.events.find((e) => e.event === 'site.published');
    assert.deepEqual(pub.data.approver, {
      kind: 'tenant-user',
      identity: 'owner@acme.example',
      channel: 'pulse',
      authority: 'legacy-publisher-list',
      sub: OWNER_SUB,
      authTime: ap.authTime,
      confirmationId: c.body.confirmationId,
      build: ap.build,
    });

    // A second approval of the applied request: 409 already approved via pulse, audited.
    const dup = await w.approve(filed.body.id, {
      confirmationId: c.body.confirmationId,
      idToken: w.idToken(c.body.nonce),
    });
    assert.equal(dup.status, 409);
    assert.match(dup.body.error, /already approved via pulse/);
    assert.ok(
      w.audit.events.some(
        (e) =>
          e.event === 'approval.duplicate' &&
          e.subject === filed.body.id &&
          e.data.channel === 'pulse',
      ),
    );
  });
});

test('pulse: withdraw clears a stale request (dev serves another sha) with the step-up token and no build match; single-use; a new request can then be filed; site change hook fires', async () => {
  await withPulse({}, async (w) => {
    const changed = [];
    w.requests.onSiteChange = (slug) => changed.push(slug);
    const filed = await w.file();
    assert.equal(filed.status, 201);
    assert.deepEqual(changed, ['acme'], 'create tells the site-review read model');
    // Dev moved on to a newer build: the approve path refuses this request at the confirmation step.
    w.state.dev = {
      ...w.state.dev,
      source: { sha: 'f'.repeat(40), ref: 'main' },
      sourceHash: 'src-hash-2',
    };
    const stale = await w.confirm(filed.body.id);
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /the dev site serves ffffffff, not 185f9cd3/);
    // Withdraw does not look at the dev build.
    const c = await w.withdrawConfirm(filed.body.id);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.match(c.body.confirmationId, /^cnf_[0-9a-f]{32}$/);
    assert.deepEqual(c.body.summary, { sha: '185f9cd', status: 'open', intent: 'withdraw' });
    // The ID token must carry this confirmation's nonce.
    const wrong = await w.withdraw(filed.body.id, {
      confirmationId: c.body.confirmationId,
      idToken: w.idToken('not-the-nonce'),
    });
    assert.equal(wrong.status, 403);
    assert.match(wrong.body.error, /nonce/);
    // An approve confirmation cannot be spent on a withdraw (action mismatch).
    w.state.dev = { ...w.state.dev, source: { sha: SHA, ref: 'main' } };
    const ac = await w.confirm(filed.body.id);
    assert.equal(ac.status, 200);
    const mixed = await w.withdraw(filed.body.id, {
      confirmationId: ac.body.confirmationId,
      idToken: w.idToken(ac.body.nonce),
    });
    assert.equal(mixed.status, 403);
    assert.match(mixed.body.error, /does not match this action/);
    // The real withdraw: rejected (terminal), audited, nothing published.
    const wd = await w.withdraw(filed.body.id, {
      confirmationId: c.body.confirmationId,
      idToken: w.idToken(c.body.nonce),
      note: 'superseded by the new build',
    });
    assert.equal(wd.status, 200, JSON.stringify(wd.body));
    assert.equal(wd.body.status, 'rejected');
    assert.equal(wd.body.decidedBy, 'tenant-user:owner@acme.example');
    assert.equal(wd.body.approval.decision, 'withdrawn');
    assert.equal(wd.body.approval.channel, 'pulse');
    assert.equal(wd.body.approval.confirmationId, c.body.confirmationId);
    assert.match(
      wd.body.decisionNote,
      /^withdrawn by owner@acme.example in Pulse: superseded by the new build$/,
    );
    assert.equal(
      wd.body.outcome,
      'Withdrawn by the publisher in Pulse. Not a refusal; nothing was published.',
    );
    assert.deepEqual(w.github.tags, [], 'a withdraw publishes nothing');
    assert.ok(
      w.audit.events.some(
        (e) =>
          e.event === 'request.rejected' &&
          e.subject === filed.body.id &&
          e.actor === 'tenant-user:owner@acme.example',
      ),
    );
    assert.ok(changed.length >= 2, 'the state change tells the site-review read model too');
    // Single use and terminal.
    const again = await w.withdraw(filed.body.id, {
      confirmationId: c.body.confirmationId,
      idToken: w.idToken(c.body.nonce),
    });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /request is rejected/);
    // The publisher can now file for the build dev serves.
    const next = await w.file({ sha: 'f'.repeat(40) });
    assert.equal(next.status, 201);
    assert.equal(next.body.status, 'open');
  });
});

test('pulse: token refusals (wrong nonce, stale auth_time, wrong aud, other realm, access token, unlisted email, pinned sub) leave the confirmation usable', async () => {
  await withPulse({}, async (w) => {
    const filed = await w.file();
    const c = (await w.confirm(filed.body.id)).body;
    const tries = [
      [w.idToken('not-the-nonce'), 403, /nonce/],
      [w.idToken(c.nonce, { auth_time: T - 11 * 60 }), 401, /auth_time|sign in again/],
      [w.idToken(c.nonce, { auth_time: undefined }), 401, /auth_time/],
      [w.idToken(c.nonce, { aud: 'account', azp: 'account' }), 401, /audience/],
      [w.idToken(c.nonce, { iss: 'https://auth.example.test/realms/client-beta' }), 401, /issuer/],
      [w.idToken(c.nonce, { iss: HUB_ISSUER }, hubRealmKey), 403, /only as hub-admin/],
      [w.idToken(c.nonce, {}, hubRealmKey), 401, /signing key|signature/],
      [w.idToken(c.nonce, { typ: 'Bearer' }), 401, /ID token/],
      [w.idToken(c.nonce, { exp: T - 120 }), 401, /expired/],
      [w.idToken(c.nonce, { email: 'intruder@acme.example' }), 403, /not a spoke-admin/],
      [
        w.idToken(c.nonce, { email: 'pinned@acme.example', sub: 'someone-else' }),
        403,
        /not a spoke-admin/,
      ],
      [w.idToken(c.nonce, { email_verified: false }), 403, /verified/],
      ['not-a-jwt', 401, /malformed/],
    ];
    for (const [idToken, status, re] of tries) {
      const res = await w.approve(filed.body.id, { confirmationId: c.confirmationId, idToken });
      assert.equal(res.status, status, `${re} -> ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, re);
    }
    assert.equal((await w.requests.get(filed.body.id)).status, 'open');
    assert.equal(w.github.tags.length, 0);
    // The pinned publisher signs in with their own sub; email case does not matter.
    const ok = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce, { email: 'PINNED@acme.example', sub: 'pinned-sub' }),
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.decidedBy, 'tenant-user:Pinned@Acme.example');
  });
});

test('pulse: reject -> needs-human with the note; the confirmation is used; reuse refused', async () => {
  await withPulse({}, async (w) => {
    const filed = await w.file();
    const c = (await w.confirm(filed.body.id)).body;
    const short = await w.reject(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce),
      note: 'no',
    });
    assert.equal(short.status, 400);
    const res = await w.reject(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce),
      note: 'The opening hours on the post are wrong',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, 'needs-human');
    assert.match(res.body.decisionNote, /The opening hours on the post are wrong/);
    assert.equal(res.body.approval.decision, 'rejected');
    assert.equal(res.body.approval.channel, 'pulse');
    assert.equal(res.body.approval.note, 'The opening hours on the post are wrong');
    const reuse = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce),
    });
    assert.equal(reuse.status, 403);
    assert.match(reuse.body.error, /already used/);
    // needs-human still accepts a fresh Pulse approval
    const c2 = (await w.confirm(filed.body.id)).body;
    const ok = await w.approve(filed.body.id, {
      confirmationId: c2.confirmationId,
      idToken: w.idToken(c2.nonce),
    });
    assert.equal(ok.body.status, 'applied');
  });
});

test('pulse: state re-checks after consuming (dev build changed, frozen, limit) and at confirmation (dev sha, off main, frozen, limit)', async () => {
  await withPulse({}, async (w) => {
    const filed = await w.file();
    let c = (await w.confirm(filed.body.id)).body;
    w.state.dev = { ...w.state.dev, sourceHash: 'src-hash-2', builtAt: '2026-09-26T17:20:00Z' };
    let res = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce),
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /dev build changed/);
    res = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce),
    });
    assert.match(
      res.body.error,
      /already used/,
      'a consumed confirmation is gone even when a re-check failed',
    );

    c = (await w.confirm(filed.body.id)).body;
    PULSE_CONFIG_FREEZE(w, true);
    res = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce),
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /frozen/);
    assert.match((await w.confirm(filed.body.id)).body.error, /frozen/);
    PULSE_CONFIG_FREEZE(w, false);

    c = (await w.confirm(filed.body.id)).body;
    w.state.applied = 3;
    res = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce),
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /daily publish limit/);
    assert.match((await w.confirm(filed.body.id)).body.error, /daily publish limit/);
    w.state.applied = 0;

    w.state.compare = 'diverged';
    res = await w.confirm(filed.body.id);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /not on main/);
    w.state.compare = 'identical';

    w.state.dev = { ...w.state.dev, source: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } };
    res = await w.confirm(filed.body.id);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /dev site serves aaaaaaaa/);
    assert.equal((await w.requests.get(filed.body.id)).status, 'open');
    assert.equal(w.github.tags.length, 0);
  });
});

function PULSE_CONFIG_FREEZE(w, frozen) {
  w.requests.sitePublish.config.acme.frozen = frozen;
}

test('pulse: newer main with dev unchanged is allowed with the mainAdvanced warning flag', async () => {
  await withPulse({}, async (w) => {
    w.state.compare = 'behind';
    const filed = await w.file();
    const c = (await w.confirm(filed.body.id)).body;
    assert.equal(c.summary.mainAdvanced, true);
    const res = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce),
    });
    assert.equal(res.body.status, 'applied');
    assert.equal(res.body.approval.mainAdvanced, true);
  });
});

test('pulse: already approved via Teams -> 409 already approved via msteams, audited approval.duplicate', async () => {
  await withPulse(
    { messages: [msg('1790480000000', '2026-09-26T17:20:00Z', 'publish it')] },
    async (w) => {
      const filed = await w.file({ channel: undefined });
      assert.equal(
        filed.body.status,
        'applied',
        'without channel pulse the Teams path runs at once',
      );
      const c = await w.confirm(filed.body.id);
      assert.equal(c.status, 409);
      assert.match(c.body.error, /already approved via msteams/);
      const res = await w.approve(filed.body.id, {
        confirmationId: 'cnf_00000000000000000000000000000000',
        idToken: w.idToken('n'),
      });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /already approved via msteams/);
      assert.equal(w.audit.events.filter((e) => e.event === 'approval.duplicate').length, 2);
      // the Teams verify route answers the same way now
      const again = await w.call('POST', `/api/tenants/acme/requests/${filed.body.id}/verify`);
      assert.equal(again.status, 409);
      assert.match(again.body.error, /already approved via msteams/);
    },
  );
});

test('pulse: a Teams-less tenant gets a needs-human note that points to Pulse (WR18); other tenant, no hook, not configured', async () => {
  await withPulse({}, async (w) => {
    // beta has pulse and no Teams publisher: an agent filing without channel lands on needs-human with the Pulse hint.
    const filed = await w.file({ channel: undefined, hostnames: undefined }, 'beta', BETA_TOKEN);
    assert.equal(filed.body.status, 'needs-human');
    assert.match(filed.body.decisionNote, /approve in Pulse \(Website page\)/);
    assert.doesNotMatch(filed.body.decisionNote, /Teams chat/);
    // acme has both channels: the note names both.
    const both = await w.file({ channel: undefined });
    assert.equal(both.body.status, 'needs-human');
    assert.match(
      both.body.decisionNote,
      /approve in Pulse \(Website page\) or say "publish" to the agent in Teams/,
    );
    // another tenant's token cannot confirm acme's request
    assert.equal((await w.confirm(both.body.id, 'acme', BETA_TOKEN)).status, 403);
    assert.equal((await w.confirm(both.body.id, 'beta', BETA_TOKEN)).status, 404);
    // an unknown confirmation id
    const bad = await w.approve(both.body.id, {
      confirmationId: 'cnf_00000000000000000000000000000000',
      idToken: w.idToken('n'),
    });
    assert.equal(bad.status, 403);
    assert.match(bad.body.error, /unknown confirmation/);
    const missing = await w.approve(both.body.id, {});
    assert.equal(missing.status, 400);
  });
  await withPulse({ devBuild: false }, async (w) => {
    const filed = await w.file();
    const res = await w.confirm(filed.body.id);
    assert.equal(res.status, 503);
    assert.match(res.body.error, /dev build/);
  });
  // a tenant without a pulse block
  const config = parseSitePublish(
    JSON.stringify({
      acme: { publishers: [{ identity: 'owner@acme.example', msteamsAadObjectId: AAD }] },
    }),
  );
  const tokens = new PulseTokenVerifier({ config, fetch: jwksFetch({}), now: () => NOW });
  await assert.rejects(
    tokens.verify('acme', 'a.b.c'),
    (e) => e.status === 403 && /no Pulse approval/.test(e.message),
  );
});

test('pulsePayloadHash binds request, sha, dev build and hostnames', () => {
  const b = { requestId: 'r1', sha: SHA, sourceHash: 'h', builtAt: 'x', hostnames: ['a'] };
  const h = pulsePayloadHash(b);
  assert.match(h, /^[0-9a-f]{64}$/);
  for (const k of Object.keys(b))
    assert.notEqual(pulsePayloadHash({ ...b, [k]: k === 'hostnames' ? ['b'] : 'other' }), h, k);
});

test('validateRequestInput: site-publish payload.channel is pulse, pulse-link or msteams', () => {
  assert.equal(
    validateRequestInput({
      kind: 'site-publish',
      summary: 'publish it now',
      payload: { sha: '185f9cd', channel: 'pulse' },
    }).payload.channel,
    'pulse',
  );
  assert.equal(
    validateRequestInput({
      kind: 'site-publish',
      summary: 'publish from the link',
      payload: { sha: '185f9cd', channel: 'pulse-link', rollback: true },
    }).payload.rollback,
    true,
  );
  assert.equal(
    validateRequestInput({
      kind: 'site-publish',
      summary: 'publish from the link',
      payload: { sha: '185f9cd', channel: 'pulse-link', rollback: false },
    }).payload.rollback,
    false,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'site-publish',
        summary: 'publish it now',
        payload: { sha: '185f9cd', channel: 'email' },
      }),
    /channel/,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'site-publish',
        summary: 'publish it now',
        payload: { sha: '185f9cd', channel: 'pulse-link', rollback: 'true' },
      }),
    /rollback/,
  );
});

const BETA_ISSUER = 'https://auth.example.test/realms/client-beta';
const release = (over) => ({
  slug: 'acme',
  email: 'owner@acme.example',
  sub: OWNER_SUB,
  groups: [],
  spoke: 'acme',
  issuer: ACME_ISSUER,
  tenantIssuer: ACME_ISSUER,
  hubIssuer: HUB_ISSUER,
  legacyPublishers: [
    { identity: 'owner@acme.example' },
    { identity: 'Pinned@Acme.example', keycloakSub: 'pinned-sub' },
  ],
  serviceAccount: false,
  ...over,
});

test('site release authority: each role and spoke, including rollback of the same request kind', () => {
  const allow = (over, role) => {
    const d = decideSiteReleaseAuthority(release(over));
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(d.role, role);
    assert.equal(d.authority, 'keycloak');
  };
  const deny = (over, status, pattern) => {
    const d = decideSiteReleaseAuthority(release(over));
    assert.equal(d.ok, false, JSON.stringify(d));
    assert.equal(d.status, status);
    assert.match(d.reason, pattern);
  };
  allow({ groups: ['spoke-admins'], email: 'it@acme.example' }, 'spoke-admin');
  allow({ groups: ['/spoke-admins'], email: 'it@acme.example' }, 'spoke-admin');
  allow({ groups: ['spoke-users', 'spoke-admins'], email: 'it@acme.example' }, 'spoke-admin');
  allow(
    { issuer: HUB_ISSUER, groups: ['hub-admins'], email: 'casey@brightwire.ai', spoke: undefined },
    'hub-admin',
  );
  allow(
    { issuer: HUB_ISSUER, groups: ['/hub-admins'], email: 'casey@brightwire.ai', spoke: 'other' },
    'hub-admin',
  );
  // The retired operators group is not a hub admin, on the hub realm or a tenant's.
  deny(
    { issuer: HUB_ISSUER, groups: ['/operators'], email: 'casey@brightwire.ai' },
    403,
    /only as hub-admin/,
  );
  // Same as cancel: hub-admins on this tenant's token approves this spoke.
  allow({ groups: ['hub-admins'], email: 'casey@brightwire.ai' }, 'hub-admin');
  deny({ groups: ['hub-admins'], spoke: 'beta' }, 403, /bound to spoke beta/);
  deny({ groups: ['operators'], email: 'nobody@acme.example' }, 403, /not a spoke-admin/);
  // A rollback is the same decision: the role does not depend on which sha is being published.
  allow({ groups: ['spoke-admins'], email: 'it@acme.example', slug: 'acme' }, 'spoke-admin');
  deny({ groups: ['spoke-users'], email: 'owner@acme.example' }, 403, /spoke-user cannot approve/);
  deny(
    { groups: ['spoke-admins'], issuer: BETA_ISSUER, spoke: 'beta' },
    401,
    /issuer not accepted/,
  );
  deny({ groups: ['spoke-admins'], spoke: 'beta' }, 403, /bound to spoke beta/);
  deny({ groups: ['spoke-users'], email: 'nobody@acme.example' }, 403, /spoke-user/);
  deny(
    { issuer: HUB_ISSUER, groups: ['spoke-admins'], spoke: undefined },
    403,
    /only as hub-admin/,
  );
  deny({ groups: [], email: 'nobody@acme.example', spoke: '' }, 403, /not a spoke-admin/);
  deny({ groups: ['spoke-admins'], serviceAccount: true }, 403, /service identity/);
  const legacy = decideSiteReleaseAuthority(
    release({ groups: [], email: 'owner@acme.example', spoke: '' }),
  );
  assert.equal(legacy.ok, true);
  assert.equal(legacy.authority, 'legacy-publisher-list');
  assert.equal(legacy.role, null);
  assert.equal(legacy.identity, 'owner@acme.example');
  const pinned = decideSiteReleaseAuthority(
    release({ groups: [], email: 'pinned@acme.example', sub: 'pinned-sub', spoke: '' }),
  );
  assert.equal(pinned.identity, 'Pinned@Acme.example');
  const wrongAccount = decideSiteReleaseAuthority(
    release({ groups: [], email: 'pinned@acme.example', sub: 'other-sub', spoke: '' }),
  );
  assert.equal(wrongAccount.ok, false);
  assert.throws(
    () => assertSiteReleaseApprover({ kind: 'tenant', slug: 'acme' }, 'acme'),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => assertSiteReleaseApprover(hubAdmin, 'other-spoke'));
});

test('pulse token: spoke-admin of this spoke approves, spoke-user and other spokes and service accounts do not; hub-admin approves any spoke', async () => {
  await withPulse({}, async (w) => {
    const filed = await w.file();
    const c = (await w.confirm(filed.body.id)).body;
    const spokeUser = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce, { groups: ['spoke-users'], email: 'owner@acme.example' }),
    });
    assert.equal(spokeUser.status, 403);
    assert.match(spokeUser.body.error, /spoke-user cannot approve/);
    assert.equal((await w.requests.get(filed.body.id)).status, 'open');
    const otherSpoke = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce, {
        iss: BETA_ISSUER,
        groups: ['spoke-admins'],
        spoke: 'beta',
        email: 'it@beta.example',
      }),
    });
    assert.equal(otherSpoke.status, 401);
    assert.match(otherSpoke.body.error, /issuer not accepted/);
    const service = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce, {
        groups: ['spoke-admins'],
        preferred_username: 'service-account-pulse',
        email: 'it@acme.example',
      }),
    });
    assert.equal(service.status, 403);
    assert.match(service.body.error, /service identity/);
    const wrongSpokeClaim = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce, {
        groups: ['spoke-admins'],
        spoke: 'beta',
        email: 'it@acme.example',
      }),
    });
    assert.equal(wrongSpokeClaim.status, 403);
    assert.match(wrongSpokeClaim.body.error, /bound to spoke beta/);
    const admin = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      idToken: w.idToken(c.nonce, {
        groups: ['/spoke-admins'],
        spoke: 'acme',
        email: 'it@acme.example',
      }),
    });
    assert.equal(admin.status, 200, JSON.stringify(admin.body));
    assert.equal(admin.body.status, 'applied');
    assert.equal(admin.body.approval.role, 'spoke-admin');
    assert.equal(admin.body.approval.authority, 'keycloak');
    assert.equal(admin.body.decidedBy, 'tenant-user:it@acme.example');
    // Rollback is another site-publish. The same spoke-admin can approve it; a spoke-user cannot.
    const rollback = await w.file({ sha: '185f9cd' });
    const c2 = (await w.confirm(rollback.body.id)).body;
    const denied = await w.approve(rollback.body.id, {
      confirmationId: c2.confirmationId,
      idToken: w.idToken(c2.nonce, { groups: ['spoke-users'], email: 'staff@acme.example' }),
    });
    assert.equal(denied.status, 403);
    const again = await w.approve(rollback.body.id, {
      confirmationId: c2.confirmationId,
      idToken: w.idToken(c2.nonce, {
        groups: ['spoke-admins'],
        spoke: 'acme',
        email: 'it@acme.example',
      }),
    });
    assert.equal(again.body.status, 'applied');
    assert.equal(again.body.approval.role, 'spoke-admin');
    // Hub-admin token (hub realm) approves this spoke without a publisher-list entry.
    const third = await w.file();
    const c3 = (await w.confirm(third.body.id)).body;
    const hubTok = w.idToken(
      c3.nonce,
      {
        iss: HUB_ISSUER,
        groups: ['hub-admins'],
        email: 'casey@brightwire.ai',
        spoke: undefined,
        azp: 'pulse',
        aud: 'pulse',
      },
      hubRealmKey,
    );
    const byHub = await w.approve(third.body.id, {
      confirmationId: c3.confirmationId,
      idToken: hubTok,
    });
    assert.equal(byHub.status, 200, JSON.stringify(byHub.body));
    assert.equal(byHub.body.approval.role, 'hub-admin');
    assert.equal(byHub.body.decidedBy, 'hub-admin:casey@brightwire.ai');
  });
});

test('specialistSitePublishRefusal: active and pending specialists, not pack seats or a retired row', () => {
  assert.equal(specialistSitePublishRefusal('', { status: 'active' }), null);
  assert.equal(specialistSitePublishRefusal('main', null), null);
  assert.equal(specialistSitePublishRefusal('engineering', null), null);
  assert.equal(
    specialistSitePublishRefusal('marketing', { id: 'marketing', status: 'retired' }),
    null,
  );
  assert.match(
    specialistSitePublishRefusal('marketing', { id: 'marketing', status: 'active' }),
    /runtime specialist marketing/,
  );
  assert.match(
    specialistSitePublishRefusal('Sales', { id: 'sales', status: 'pending' }),
    /runtime specialist sales/,
  );
});

test('site-publish: x-axle-persona of a runtime specialist is refused; main and engineering still file', async () => {
  const pool = new FakeReqPool();
  const audit = new FakeAudit();
  const requests = new Requests({ pool, audit, github: null, fleet: {} });
  const seats = {
    marketing: { id: 'marketing', status: 'active' },
    sales: { id: 'sales', status: 'pending' },
  };
  requests.runtimeSpecialist = async (_slug, persona) => seats[persona] || null;
  let preflight = 0;
  requests.sitePublish = {
    gateFor: () => 'open',
    enabled: true,
    preflight: async () => {
      preflight += 1;
      return { ok: false, reason: 'not on main' };
    },
  };
  const router = buildRouter({
    tenants: { mustExist: async (slug) => ({ slug }) },
    directives: {},
    telemetry: {},
    requests,
    tokens: {},
    audit,
    breakglass: {},
  });
  const token = 't'.repeat(20);
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (h) => (h === sha256Hex(token) ? { id: 't1', slug: 'acme' } : null),
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const file = async (persona) => {
    const res = await fetch(`${base}/api/tenants/acme/requests`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(persona ? { 'x-axle-persona': persona } : {}),
      },
      body: JSON.stringify({
        kind: 'site-publish',
        summary: 'publish the site',
        payload: { sha: '185f9cd' },
      }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const marketing = await file('Marketing');
    assert.equal(marketing.status, 403);
    assert.match(marketing.body.error, /runtime specialist marketing/);
    const sales = await file('sales');
    assert.equal(sales.status, 403);
    assert.match(sales.body.error, /runtime specialist sales/);
    assert.equal(pool.rows.length, 0, 'a refused specialist does not leave a request');
    assert.equal(preflight, 0, 'a refused specialist does not reach the open gate');
    const main = await file('main');
    assert.equal(main.status, 201, JSON.stringify(main.body));
    assert.equal(main.body.requester, 'tenant:acme/main');
    assert.equal(
      main.body.status,
      'needs-human',
      'main still files; the open gate records the mechanical refusal',
    );
    assert.equal(preflight, 1);
    const engineering = await file('engineering');
    assert.equal(engineering.status, 201);
    assert.equal(engineering.body.requester, 'tenant:acme/engineering');
    const bare = await file('');
    assert.equal(bare.status, 201);
    assert.equal(bare.body.requester, 'tenant:acme');
    assert.equal(pool.rows.length, 3);
  } finally {
    server.close();
  }
});

// ---- session path: the publisher decides with the existing Pulse session, no second Keycloak login ----

/** Keycloak-shaped access-token claims of the signed-in publisher's session; `over` replaces or removes. */
function accessClaims(over = {}) {
  const base = {
    iss: ACME_ISSUER,
    aud: 'pulse',
    azp: 'pulse',
    typ: 'Bearer',
    sub: OWNER_SUB,
    exp: T + 300,
    iat: T - 5,
    email: 'owner@acme.example',
    email_verified: true,
    groups: ['spoke-admins'],
  };
  const out = { ...base, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return out;
}

test('pulse session: a spoke-admin or hub-admin session token approves without a second sign-in; the approval records the session evidence', async () => {
  await withPulse({}, async (w) => {
    const accessToken = (over = {}, key = pulseKey) => mint(key, accessClaims(over));
    const filed = await w.file();
    const c = (await w.confirm(filed.body.id)).body;
    const res = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      accessToken: accessToken({
        groups: ['/spoke-admins'],
        spoke: 'acme',
        email: 'it@acme.example',
      }),
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, 'applied');
    assert.equal(res.body.decidedBy, 'tenant-user:it@acme.example');
    assert.equal(res.body.approval.channel, 'pulse');
    assert.equal(res.body.approval.evidence, 'session');
    assert.equal(res.body.approval.role, 'spoke-admin');
    assert.equal(res.body.approval.authority, 'keycloak');
    assert.equal(res.body.approval.authTime, undefined);
    assert.equal(res.body.approval.build.sourceHash, 'src-hash-1');
    assert.deepEqual(
      w.github.tags,
      [
        {
          repo: 'org/acme-content',
          tag: w.requests.releaseTag({ ...filed.body, payload: { sha: SHA } }),
          sha: SHA,
        },
      ],
      'the release tag lands exactly as on the step-up path',
    );

    // hub-admins on this tenant's token approve this spoke the same way.
    const second = await w.file();
    const c2 = (await w.confirm(second.body.id)).body;
    const tenantHub = await w.approve(second.body.id, {
      confirmationId: c2.confirmationId,
      nonce: c2.nonce,
      accessToken: accessToken({ groups: ['hub-admins'], email: 'casey@brightwire.ai' }),
    });
    assert.equal(tenantHub.status, 200, JSON.stringify(tenantHub.body));
    assert.equal(tenantHub.body.decidedBy, 'hub-admin:casey@brightwire.ai');
    assert.equal(tenantHub.body.approval.role, 'hub-admin');

    // a hub-realm session token approves any spoke as hub-admin.
    const third = await w.file();
    const c3 = (await w.confirm(third.body.id)).body;
    const hubTok = accessToken(
      { iss: HUB_ISSUER, groups: ['hub-admins'], email: 'casey@brightwire.ai', spoke: undefined },
      hubRealmKey,
    );
    const byHub = await w.approve(third.body.id, {
      confirmationId: c3.confirmationId,
      nonce: c3.nonce,
      accessToken: hubTok,
    });
    assert.equal(byHub.status, 200, JSON.stringify(byHub.body));
    assert.equal(byHub.body.approval.role, 'hub-admin');

    // an access token without an email still identifies the pinned publisher by sub.
    const fourth = await w.file();
    const c4 = (await w.confirm(fourth.body.id)).body;
    const pinned = await w.approve(fourth.body.id, {
      confirmationId: c4.confirmationId,
      nonce: c4.nonce,
      accessToken: accessToken({ groups: [], email: undefined, sub: 'pinned-sub' }),
    });
    assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
    assert.equal(pinned.body.approval.authority, 'legacy-publisher-list');
    assert.equal(pinned.body.decidedBy, 'tenant-user:Pinned@Acme.example');
  });
});

test('pulse session: a token without an admin group is refused and the confirmation stays usable', async () => {
  await withPulse({}, async (w) => {
    const accessToken = (over = {}) => mint(pulseKey, accessClaims(over));
    const filed = await w.file();
    const c = (await w.confirm(filed.body.id)).body;
    const tries = [
      [{ groups: ['spoke-users'], email: 'owner@acme.example' }, 403, /spoke-user cannot approve/],
      [{ groups: [], email: 'nobody@acme.example' }, 403, /not a spoke-admin/],
      [
        { groups: [], email: 'owner@some-other.example', sub: 'other-sub' },
        403,
        /not a spoke-admin/,
      ],
      [
        {
          groups: ['spoke-admins'],
          preferred_username: 'service-account-pulse',
          email: 'it@acme.example',
        },
        403,
        /service identity/,
      ],
      [{ groups: ['spoke-admins'], email: 'it@acme.example', exp: T - 120 }, 401, /expired/],
      [
        { groups: ['spoke-admins'], email: 'it@acme.example', aud: 'account', azp: 'account' },
        401,
        /audience/,
      ],
      [
        {
          groups: ['spoke-admins'],
          email: 'it@acme.example',
          iss: 'https://auth.example.test/realms/client-beta',
        },
        401,
        /issuer/,
      ],
      [
        { groups: ['spoke-admins'], email: 'it@acme.example', typ: 'ID' },
        401,
        /not an access token/,
      ],
      [
        { groups: ['spoke-admins'], email: 'it@acme.example', email_verified: false },
        403,
        /verified/,
      ],
    ];
    for (const [over, status, re] of tries) {
      const res = await w.approve(filed.body.id, {
        confirmationId: c.confirmationId,
        nonce: c.nonce,
        accessToken: accessToken(over),
      });
      assert.equal(res.status, status, `${re} -> ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, re);
    }
    // The nonce must be the confirmation's own.
    const wrongNonce = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      nonce: 'not-the-nonce-0123456789',
      accessToken: accessToken(),
    });
    assert.equal(wrongNonce.status, 403);
    assert.match(wrongNonce.body.error, /nonce/);
    // Evidence is all or nothing: an access token without the body nonce, or neither, is a 400.
    const noNonce = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      accessToken: accessToken(),
    });
    assert.equal(noNonce.status, 400);
    const neither = await w.approve(filed.body.id, { confirmationId: c.confirmationId });
    assert.equal(neither.status, 400);
    assert.equal((await w.requests.get(filed.body.id)).status, 'open');
    assert.equal(w.github.tags.length, 0);
    // The confirmation is still there for a good session token.
    const ok = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      accessToken: accessToken({ email: 'it@acme.example', spoke: 'acme' }),
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, 'applied');
  });
});

test('pulse session: a consumed or sha-mismatched confirmation is refused', async () => {
  await withPulse({}, async (w) => {
    const accessToken = (over = {}) => mint(pulseKey, accessClaims(over));
    const filed = await w.file();
    const c = (await w.confirm(filed.body.id)).body;
    const ok = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      accessToken: accessToken(),
    });
    assert.equal(ok.status, 200);
    // The first approve applied the request, so the replayed decision is refused as a duplicate approval, exactly as on the step-up path.
    const consumed = await w.approve(filed.body.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      accessToken: accessToken(),
    });
    assert.equal(consumed.status, 409);
    assert.match(consumed.body.error, /already approved via pulse/);

    // While the request is still decidable (a reject leaves it needs-human), the consumed confirmation itself is refused.
    const held = await w.file();
    const ch = (await w.confirm(held.body.id)).body;
    const rej = await w.reject(held.body.id, {
      confirmationId: ch.confirmationId,
      nonce: ch.nonce,
      accessToken: accessToken(),
      note: 'not this build',
    });
    assert.equal(rej.status, 200, JSON.stringify(rej.body));
    const reused = await w.approve(held.body.id, {
      confirmationId: ch.confirmationId,
      nonce: ch.nonce,
      accessToken: accessToken(),
    });
    assert.equal(reused.status, 403);
    assert.match(reused.body.error, /already used/);
    assert.equal((await w.requests.get(held.body.id)).status, 'needs-human');

    // The dev build moved between the confirmation and the approval: the sha no longer matches.
    const second = await w.file();
    const c2 = (await w.confirm(second.body.id)).body;
    w.state.dev = { ...w.state.dev, sourceHash: 'src-hash-2', builtAt: '2026-09-26T17:20:00Z' };
    const mismatch = await w.approve(second.body.id, {
      confirmationId: c2.confirmationId,
      nonce: c2.nonce,
      accessToken: accessToken(),
    });
    assert.equal(mismatch.status, 409);
    assert.match(mismatch.body.error, /dev build changed/);
    assert.equal((await w.requests.get(second.body.id)).status, 'open');
  });
});

test('pulse-link: filing stays open on gate open and gate tenant-user, publishes nothing, and an agent cannot approve', async () => {
  await withPulse({}, async (w) => {
    w.requests.sitePublish.config.acme.gate = 'open';
    const viaPulse = await w.file();
    assert.equal(viaPulse.status, 201, JSON.stringify(viaPulse.body));
    assert.equal(viaPulse.body.status, 'applied', 'channel pulse still takes the open gate');
    assert.equal(w.github.tags.length, 1);
    const graphBefore = w.graph.calls.length;
    const link = await w.file({ channel: 'pulse-link' });
    assert.equal(link.status, 201, JSON.stringify(link.body));
    assert.equal(link.body.status, 'open');
    assert.equal(link.body.payload.channel, 'pulse-link');
    assert.equal(w.github.tags.length, 1, 'a pulse-link filing does not publish');
    assert.equal(
      w.graph.calls.length,
      graphBefore,
      'pulse-link does not read Teams on the open gate',
    );
    const agent = {
      kind: 'hub-agent',
      slug: 'hub',
      persona: 'engineering',
      role: 'engineering',
      scopes: ['requests:approve'],
    };
    await assert.rejects(
      w.requests.approve(link.body.id, agent, {}),
      (e) => e.status === 403 && /hub-agent identity cannot approve/.test(e.message),
    );
    const spokeAgent = { kind: 'tenant', slug: 'acme', persona: 'engineering' };
    await assert.rejects(
      w.requests.approve(link.body.id, spokeAgent, {}),
      (e) => e.status === 403 && /tenant identity cannot approve/.test(e.message),
    );
    assert.equal((await w.requests.get(link.body.id)).status, 'open');
    assert.equal(w.github.tags.length, 1);

    w.requests.sitePublish.config.acme.gate = 'tenant-user';
    const held = await w.file({ channel: 'pulse-link', sha: 'abc1234' });
    assert.equal(held.body.status, 'open');
    assert.equal(
      w.graph.calls.length,
      graphBefore,
      'pulse-link does not read Teams on the tenant-user gate',
    );
    assert.equal(w.github.tags.length, 1);
  });
});

test('pulse-link: a spoke-admin or hub-admin session approves and records the link; a spoke-user, an agent, and a missing token do not', async () => {
  await withPulse({}, async (w) => {
    const accessToken = (over = {}, key = pulseKey) => mint(key, accessClaims(over));
    const spokeAdmin = accessToken({
      groups: ['/spoke-admins'],
      spoke: 'acme',
      email: 'it@acme.example',
    });
    const fileLink = async (payload = {}) => {
      const filed = await w.file({ channel: 'pulse-link', ...payload });
      assert.equal(filed.status, 201, JSON.stringify(filed.body));
      assert.equal(filed.body.status, 'open');
      return filed.body;
    };
    const row = await fileLink();
    const tags = () => w.github.tags.length;
    const before = tags();
    const c = (await w.confirm(row.id)).body;
    const noToken = await w.approve(row.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      link: true,
    });
    assert.equal(noToken.status, 400);
    const otherIssuer = await w.approve(row.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      link: true,
      accessToken: accessToken({
        iss: 'https://auth.example.test/realms/client-beta',
        groups: ['spoke-admins'],
        email: 'it@beta.example',
        spoke: 'beta',
      }),
    });
    assert.equal(otherIssuer.status, 401);
    assert.match(otherIssuer.body.error, /issuer/);
    const spokeUser = await w.approve(row.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      link: true,
      accessToken: accessToken({ groups: ['spoke-users'], email: 'owner@acme.example' }),
    });
    assert.equal(spokeUser.status, 403);
    assert.match(spokeUser.body.error, /spoke-user cannot approve/);
    const service = await w.approve(row.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      link: true,
      accessToken: accessToken({
        groups: ['spoke-admins'],
        preferred_username: 'service-account-pulse',
        email: 'it@acme.example',
      }),
    });
    assert.equal(service.status, 403);
    assert.match(service.body.error, /service identity/);
    assert.equal((await w.requests.get(row.id)).status, 'open');
    assert.equal(tags(), before, 'a refused approve publishes nothing');

    const ok = await w.approve(row.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      link: true,
      accessToken: spokeAdmin,
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, 'applied');
    assert.equal(ok.body.decidedBy, 'tenant-user:it@acme.example');
    assert.equal(ok.body.approval.authority, 'keycloak');
    assert.equal(ok.body.approval.sub, OWNER_SUB);
    assert.equal(ok.body.approval.link, true);
    assert.equal(ok.body.approval.evidence, 'session');
    assert.equal(ok.body.approval.role, 'spoke-admin');
    assert.equal(tags(), before + 1);
    const pub = w.audit.events.filter((e) => e.event === 'site.published').at(-1);
    assert.equal(pub.data.approvedBy, 'tenant-user:it@acme.example');
    assert.equal(pub.data.approver.link, true);
    assert.equal(pub.data.approver.evidence, 'session');
    assert.equal(pub.data.approver.authority, 'keycloak');
    assert.equal(pub.data.approver.sub, OWNER_SUB);
    assert.equal(pub.data.approver.role, 'spoke-admin');
    const dup = await w.approve(row.id, {
      confirmationId: c.confirmationId,
      nonce: c.nonce,
      link: true,
      accessToken: spokeAdmin,
    });
    assert.equal(dup.status, 409);
    assert.match(dup.body.error, /already approved via pulse/);

    const hubRow = await fileLink();
    const hc = (await w.confirm(hubRow.id)).body;
    const byHub = await w.approve(hubRow.id, {
      confirmationId: hc.confirmationId,
      nonce: hc.nonce,
      link: true,
      accessToken: accessToken(
        { iss: HUB_ISSUER, groups: ['hub-admins'], email: 'casey@example.test', spoke: undefined },
        hubRealmKey,
      ),
    });
    assert.equal(byHub.status, 200, JSON.stringify(byHub.body));
    assert.equal(byHub.body.decidedBy, 'hub-admin:casey@example.test');
    assert.equal(byHub.body.approval.role, 'hub-admin');
    assert.equal(byHub.body.approval.link, true);
    assert.equal(byHub.body.approval.authority, 'keycloak');
  });
});

test('pulse-link: a forward publish still requires the dev sha; a rollback of an older commit applies and a forward confirmation cannot pay for it', async () => {
  await withPulse({}, async (w) => {
    const accessToken = accessClaims({
      groups: ['/spoke-admins'],
      spoke: 'acme',
      email: 'it@acme.example',
    });
    const token = () => mint(pulseKey, accessToken);
    const other = 'f'.repeat(40);
    const forward = await w.file({ channel: 'pulse-link' });
    w.state.dev = { ...w.state.dev, source: { sha: other, ref: 'main' }, sourceHash: 'src-hash-2' };
    const mismatch = await w.confirm(forward.body.id);
    assert.equal(mismatch.status, 409);
    assert.match(mismatch.body.error, /the dev site serves ffffffff, not 185f9cd3/);
    assert.equal((await w.requests.get(forward.body.id)).status, 'open');
    assert.equal(w.github.tags.length, 0);

    const rollback = await w.file({ channel: 'pulse-link', rollback: true });
    assert.equal(rollback.body.status, 'open');
    assert.equal(rollback.body.payload.rollback, true);
    const c = await w.confirm(rollback.body.id);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.summary.rollback, true);
    assert.equal(c.body.summary.sha, SHA);
    const applied = await w.approve(rollback.body.id, {
      confirmationId: c.body.confirmationId,
      nonce: c.body.nonce,
      link: true,
      accessToken: token(),
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.status, 'applied');
    assert.equal(applied.body.approval.rollback, true);
    assert.equal(applied.body.approval.link, true);
    assert.deepEqual(w.github.tags, [
      {
        repo: 'org/acme-content',
        tag: w.requests.releaseTag({ ...rollback.body, payload: { sha: SHA } }),
        sha: SHA,
      },
    ]);
    assert.notEqual(w.github.tags[0].sha, other);
    const pub = w.audit.events.find(
      (e) => e.event === 'site.published' && e.subject === rollback.body.id,
    );
    assert.equal(pub.data.approver.rollback, true);
    assert.equal(pub.data.approver.link, true);
    assert.equal(pub.data.approver.evidence, 'session');

    w.state.dev = {
      source: { sha: SHA, ref: 'main' },
      sourceHash: 'src-hash-1',
      builtAt: '2026-09-26T17:00:00Z',
      changedRoutes: [],
    };
    w.state.compare = 'ahead';
    const offMain = await w.file({ channel: 'pulse-link', rollback: true });
    const refused = await w.confirm(offMain.body.id);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /not on main/);
    assert.equal(w.github.tags.length, 1);
    w.state.compare = 'identical';
    w.requests.sitePublish.config.acme.frozen = true;
    const frozen = await w.confirm(offMain.body.id);
    assert.equal(frozen.status, 409);
    assert.match(frozen.body.error, /frozen/);
    w.requests.sitePublish.config.acme.frozen = false;

    const bound = await w.file({ channel: 'pulse-link' });
    const forwardConfirmation = await w.confirm(bound.body.id);
    assert.equal(forwardConfirmation.status, 200, JSON.stringify(forwardConfirmation.body));
    const stored = w.requests.pool.rows.find((r) => r.id === bound.body.id);
    stored.payload = { ...stored.payload, rollback: true };
    const spent = await w.approve(bound.body.id, {
      confirmationId: forwardConfirmation.body.confirmationId,
      nonce: forwardConfirmation.body.nonce,
      link: true,
      accessToken: token(),
    });
    assert.equal(spent.status, 409);
    assert.match(spent.body.error, /dev build changed/);
    assert.equal((await w.requests.get(bound.body.id)).status, 'open');
    assert.equal(w.github.tags.length, 1, 'a forward confirmation does not publish a rollback');
  });
});
