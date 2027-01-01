// Spoke build lane acceptance record bound to exact commit SHA (PL F9, Q5c, unit L303).

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  BUILD_ACCEPTANCE_REFUSED_EVENT,
  BUILD_ACCEPTANCE_VOIDED_EVENT,
  BUILD_ACCEPTED_EVENT,
  BuildAcceptance,
  decideBuildAcceptanceAuthority,
  evaluateAcceptance,
  MemoryBuildAcceptanceStore,
  PgBuildAcceptanceStore,
} from '../src/build-acceptance.js';
import { HttpError } from '../src/http.js';
import { FakeAudit } from './fakes.js';

const TENANT_SLUG = 'acme';
const SHA_V1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_V2 = 'f0e1d2c3b4a5968778695a4b3c2d1e0f98765432';
const REQUESTER = 'requester@example.com';
const OTHER_USER = 'other@example.com';
const APPROVER = 'approver@example.com';

const PULSE_RELAY_PRINCIPAL = {
  kind: 'tenant',
  slug: TENANT_SLUG,
  persona: '',
  scopes: [],
};

function acceptanceSvc(opts = {}) {
  return new BuildAcceptance({
    lookupRequester: async () => REQUESTER,
    ...opts,
  });
}

function makeHarness({
  buildAcceptance = null,
  tenantsList = [TENANT_SLUG, 'other-tenant'],
  principal = PULSE_RELAY_PRINCIPAL,
} = {}) {
  const tenants = {
    async mustExist(slug) {
      if (!tenantsList.includes(slug)) throw new HttpError(404, `unknown tenant ${slug}`);
      return { slug };
    },
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    buildAcceptance,
  });
  const handler = createHandler({
    router,
    authenticator: {
      async authenticate() {
        return principal;
      },
    },
  });
  return {
    async request(method, path, body = null, overridePrincipal = null) {
      const activeHandler = overridePrincipal
        ? createHandler({
            router,
            authenticator: {
              async authenticate() {
                return overridePrincipal;
              },
            },
          })
        : handler;
      const payload = body === null ? '' : JSON.stringify(body);
      const req = Readable.from(payload ? [Buffer.from(payload)] : []);
      req.method = method;
      req.url = path;
      req.headers = {
        authorization: 'Bearer test-token',
        ...(payload ? { 'content-type': 'application/json' } : {}),
      };
      let statusCode = 200;
      const chunks = [];
      const res = {
        headers: {},
        writeHead(code, hdrs = {}) {
          statusCode = code;
          Object.assign(this.headers, hdrs);
        },
        setHeader(k, v) {
          this.headers[k.toLowerCase()] = v;
        },
        end(data) {
          if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        },
      };
      await activeHandler(req, res);
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = raw ? JSON.parse(raw) : null;
      } catch {
        json = null;
      }
      return { status: statusCode, body: json, raw };
    },
  };
}

test('requester accepts build bound to exact commit SHA and writes build.accepted audit event', async () => {
  const audit = new FakeAudit();
  let clock = Date.parse('2026-12-10T18:00:00Z');
  const svc = acceptanceSvc({
    store: new MemoryBuildAcceptanceStore(),
    audit,
    now: () => clock,
  });

  const rec = await svc.accept(
    TENANT_SLUG,
    'build-42',
    {
      commitSha: SHA_V1.toUpperCase(),
      requester: REQUESTER,
      target: 'dashboard',
      acceptanceLines: [
        {
          id: 'A1',
          text: 'Open cards grouped by owner render',
          status: 'pass',
          evidence: 'ci:schema-check#12',
        },
      ],
      actor: {
        email: 'REQUESTER@EXAMPLE.COM',
        sub: 'kc-req-1',
        roles: ['spoke-user'],
        verifiedVia: 'pulse_session',
      },
    },
    PULSE_RELAY_PRINCIPAL,
  );

  assert.equal(rec.accepted, true);
  assert.equal(rec.status, 'accepted');
  assert.equal(rec.buildId, 'build-42');
  assert.equal(rec.commitSha, SHA_V1);
  assert.equal(rec.acceptedBy, REQUESTER);
  assert.equal(rec.verifiedVia, 'pulse_session');
  assert.equal(rec.role, 'requester');
  assert.equal(rec.acceptedAt, '2026-12-10T18:00:00.000Z');
  assert.equal(rec.voidedByCommit, null);
  assert.equal(rec.target, 'dashboard');
  assert.equal(rec.acceptanceLines.length, 1);

  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].event, BUILD_ACCEPTED_EVENT);
  assert.equal(audit.events[0].slug, TENANT_SLUG);
  assert.equal(audit.events[0].subject, 'build:build-42');
  assert.equal(audit.events[0].data.commitSha, SHA_V1);
  assert.equal(audit.events[0].data.role, 'requester');
  assert.equal(audit.events[0].data.verifiedVia, 'pulse_session');

  clock += 1000;
  const readSame = await svc.get(TENANT_SLUG, 'build-42', { currentCommitSha: SHA_V1 });
  assert.equal(readSame.accepted, true);
  assert.equal(readSame.status, 'accepted');
});

test('authorized tenant_approver (spoke-admin, hub-admin, or listed approver) may accept', async () => {
  const audit = new FakeAudit();
  const svc = acceptanceSvc({
    store: new MemoryBuildAcceptanceStore(),
    audit,
    approversByTenant: {
      [TENANT_SLUG]: { publishers: [{ identity: 'listed-approver@example.com' }] },
    },
  });

  const bySpokeAdmin = await svc.accept(
    TENANT_SLUG,
    'build-approver-1',
    {
      commitSha: SHA_V1,
      requester: REQUESTER,
      actor: { email: APPROVER, roles: ['spoke-admin'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(bySpokeAdmin.accepted, true);
  assert.equal(bySpokeAdmin.role, 'tenant_approver');
  assert.equal(bySpokeAdmin.acceptedBy, APPROVER);

  const byHubAdmin = await svc.accept(
    TENANT_SLUG,
    'build-approver-2',
    {
      commitSha: SHA_V1,
      requester: REQUESTER,
      actor: { email: 'hub@example.com', roles: ['/hub-admins'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(byHubAdmin.accepted, true);
  assert.equal(byHubAdmin.role, 'tenant_approver');

  const byListed = await svc.accept(
    TENANT_SLUG,
    'build-approver-3',
    {
      commitSha: SHA_V1,
      requester: REQUESTER,
      actor: {
        email: 'listed-approver@example.com',
        roles: ['pulse-viewer'],
        verifiedVia: 'pulse_session',
      },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(byListed.accepted, true);
  assert.equal(byListed.role, 'tenant_approver');
  assert.equal(audit.events.filter((e) => e.event === BUILD_ACCEPTED_EVENT).length, 3);
});

test('another signed-in user is refused with HTTP 403 and audited as build.acceptance-refused', async () => {
  const audit = new FakeAudit();
  const svc = acceptanceSvc({ store: new MemoryBuildAcceptanceStore(), audit });

  for (const roles of [['spoke-user'], ['pulse-viewer'], ['pulse-admin'], []]) {
    await assert.rejects(
      svc.accept(
        TENANT_SLUG,
        'build-99',
        {
          commitSha: SHA_V1,
          requester: REQUESTER,
          actor: { email: OTHER_USER, sub: 'kc-other', roles, verifiedVia: 'pulse_session' },
        },
        PULSE_RELAY_PRINCIPAL,
      ),
      (err) => err instanceof HttpError && err.status === 403,
    );
  }

  const current = await svc.get(TENANT_SLUG, 'build-99');
  assert.equal(current.accepted, false);
  assert.equal(current.status, 'pending');
  assert.equal(audit.events.length, 4);
  for (const ev of audit.events) {
    assert.equal(ev.event, BUILD_ACCEPTANCE_REFUSED_EVENT);
    assert.equal(ev.data.buildId, 'build-99');
    assert.equal(ev.data.reason, 'not_requester_or_approver');
  }
});

test('agent persona, hub-agent, service account, and read-only operator session are refused with 403', async () => {
  const audit = new FakeAudit();
  const svc = acceptanceSvc({ store: new MemoryBuildAcceptanceStore(), audit });

  // Spoke agent calling through sidecar loopback proxy (x-axle-persona set)
  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      'build-sec',
      {
        commitSha: SHA_V1,
        requester: REQUESTER,
        actor: { email: REQUESTER, roles: ['spoke-admin'] },
      },
      { kind: 'tenant', slug: TENANT_SLUG, persona: 'engineering', scopes: [] },
    ),
    (err) =>
      err instanceof HttpError && err.status === 403 && /agents cannot accept/i.test(err.message),
  );

  // Hub agent token
  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      'build-sec',
      {
        commitSha: SHA_V1,
        requester: REQUESTER,
        actor: { email: REQUESTER },
      },
      { kind: 'hub-agent', slug: 'hub', persona: 'main', scopes: ['runners:create'] },
    ),
    (err) => err instanceof HttpError && err.status === 403,
  );

  // Service account identity
  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      'build-sec',
      {
        commitSha: SHA_V1,
        requester: REQUESTER,
        actor: { email: 'service-account-pulse', sub: 'service-account-1', roles: ['spoke-admin'] },
      },
      PULSE_RELAY_PRINCIPAL,
    ),
    (err) => err instanceof HttpError && err.status === 403,
  );

  // Read-only operator session
  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      'build-sec',
      {
        commitSha: SHA_V1,
        requester: REQUESTER,
        actor: { email: REQUESTER, roles: ['hub-admin'], operator: true },
      },
      PULSE_RELAY_PRINCIPAL,
    ),
    (err) => err instanceof HttpError && err.status === 403 && /operator/i.test(err.message),
  );

  assert.equal(audit.events.filter((e) => e.event === BUILD_ACCEPTANCE_REFUSED_EVENT).length, 4);
});

test('a later commit that changes content voids the acceptance until re-accepted (PL F9)', async () => {
  const audit = new FakeAudit();
  const svc = acceptanceSvc({ store: new MemoryBuildAcceptanceStore(), audit });

  await svc.accept(
    TENANT_SLUG,
    'build-void',
    {
      commitSha: SHA_V1,
      requester: REQUESTER,
      target: 'dashboard',
      actor: { email: REQUESTER, verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );

  // Read with a different currentCommitSha -> voided
  const voidedView = await svc.get(TENANT_SLUG, 'build-void', { currentCommitSha: SHA_V2 });
  assert.equal(voidedView.accepted, false);
  assert.equal(voidedView.status, 'voided');
  assert.equal(voidedView.commitSha, SHA_V1);
  assert.equal(voidedView.voidedByCommit, SHA_V2);

  // Non-content commit does not void
  const unchangedContent = await svc.get(TENANT_SLUG, 'build-void', {
    currentCommitSha: SHA_V2,
    contentChanged: false,
  });
  assert.equal(unchangedContent.accepted, true);
  assert.equal(unchangedContent.status, 'accepted');

  // Persisted void transition emits build.acceptance-voided
  const persistedVoid = await svc.voidForCommit(TENANT_SLUG, 'build-void', SHA_V2, {
    actor: 'git-push',
  });
  assert.equal(persistedVoid.accepted, false);
  assert.equal(persistedVoid.status, 'voided');
  assert.equal(persistedVoid.voidedByCommit, SHA_V2);
  assert.ok(audit.events.some((e) => e.event === BUILD_ACCEPTANCE_VOIDED_EVENT));

  // Reading without currentCommitSha now stays voided
  const stillVoided = await svc.get(TENANT_SLUG, 'build-void');
  assert.equal(stillVoided.accepted, false);
  assert.equal(stillVoided.status, 'voided');

  // Re-accepting the new commit SHA restores accepted state bound to SHA_V2
  const reaccepted = await svc.accept(
    TENANT_SLUG,
    'build-void',
    {
      commitSha: SHA_V2,
      actor: { email: APPROVER, roles: ['spoke-admin'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(reaccepted.accepted, true);
  assert.equal(reaccepted.status, 'accepted');
  assert.equal(reaccepted.commitSha, SHA_V2);
  assert.equal(reaccepted.voidedByCommit, null);
  assert.equal(reaccepted.role, 'tenant_approver');
});

test('Pulse token verifier path verifies ID/access token claims and never leaks tokens into audit or record', async () => {
  const audit = new FakeAudit();
  const fakeToken = ['eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiJ1c2VyLTEifQ', 'test-sig-fixture'].join(
    '.',
  );
  const pulseTokens = {
    async present(slug, token) {
      assert.equal(slug, TENANT_SLUG);
      assert.equal(token, fakeToken);
      return {
        claims: {
          sub: 'kc-req-1',
          email: REQUESTER,
          email_verified: true,
          groups: ['spoke-users'],
          spoke: TENANT_SLUG,
        },
      };
    },
  };
  const svc = acceptanceSvc({
    store: new MemoryBuildAcceptanceStore(),
    audit,
    pulseTokens,
  });

  const rec = await svc.accept(
    TENANT_SLUG,
    'build-jwt',
    {
      commitSha: SHA_V1,
      requester: REQUESTER,
      idToken: fakeToken,
    },
    PULSE_RELAY_PRINCIPAL,
  );

  assert.equal(rec.accepted, true);
  assert.equal(rec.verifiedVia, 'pulse_id_token');
  assert.equal(rec.role, 'requester');
  assert.ok(!JSON.stringify(rec).includes(fakeToken));
  assert.ok(!JSON.stringify(audit.events).includes(fakeToken));
});

test('validates inputs and refuses malformed SHAs or secret-like content', async () => {
  const svc = acceptanceSvc({
    store: new MemoryBuildAcceptanceStore(),
    audit: new FakeAudit(),
  });

  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      '../escape',
      { commitSha: SHA_V1, requester: REQUESTER },
      PULSE_RELAY_PRINCIPAL,
    ),
    (e) => e.status === 400,
  );
  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      'b1',
      { commitSha: 'not-a-sha', requester: REQUESTER },
      PULSE_RELAY_PRINCIPAL,
    ),
    (e) => e.status === 400,
  );
  const unknown = acceptanceSvc({
    store: new MemoryBuildAcceptanceStore(),
    audit: new FakeAudit(),
    lookupRequester: async () => null,
  });
  await assert.rejects(
    unknown.accept(
      TENANT_SLUG,
      'b1',
      { commitSha: SHA_V1, actor: { email: OTHER_USER, roles: ['spoke-user'] } },
      PULSE_RELAY_PRINCIPAL,
    ),
    (e) => e.status === 403 && /requester is unknown/.test(e.message),
  );
  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      'b1',
      {
        commitSha: SHA_V1,
        requester: REQUESTER,
        acceptanceLines: [
          { id: 'A1', text: 'check', status: 'pass', evidence: 'ghp_1234567890abcdef' },
        ],
        actor: { email: REQUESTER },
      },
      PULSE_RELAY_PRINCIPAL,
    ),
    (e) => e.status === 400,
  );

  assert.equal(evaluateAcceptance(null, { slug: TENANT_SLUG, buildId: 'b0' }).status, 'pending');
  assert.equal(
    decideBuildAcceptanceAuthority({ email: OTHER_USER, requester: REQUESTER }).ok,
    false,
  );
});

test('HTTP routes enforce tenant scope, human binding, PL F9 403 refusal, and commit voiding', async () => {
  const audit = new FakeAudit();
  const svc = acceptanceSvc({ store: new MemoryBuildAcceptanceStore(), audit });
  const app = makeHarness({ buildAcceptance: svc });

  // Pending before accept
  const pending = await app.request('GET', `/api/tenants/${TENANT_SLUG}/builds/b-100/acceptance`);
  assert.equal(pending.status, 200);
  assert.equal(pending.body.status, 'pending');
  assert.equal(pending.body.accepted, false);

  // Unauthorized signed-in user -> 403
  const refused = await app.request('POST', `/api/tenants/${TENANT_SLUG}/builds/b-100/accept`, {
    commitSha: SHA_V1,
    requester: REQUESTER,
    actor: { email: OTHER_USER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
  });
  assert.equal(refused.status, 403);

  // Requester accepts -> 200
  const accepted = await app.request('POST', `/api/tenants/${TENANT_SLUG}/builds/b-100/accept`, {
    commitSha: SHA_V1,
    requester: REQUESTER,
    target: 'dashboard',
    actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.accepted, true);
  assert.equal(accepted.body.commitSha, SHA_V1);

  // GET with matching commit -> accepted
  const same = await app.request(
    'GET',
    `/api/tenants/${TENANT_SLUG}/builds/b-100/acceptance?currentCommitSha=${SHA_V1}`,
  );
  assert.equal(same.status, 200);
  assert.equal(same.body.accepted, true);

  // GET with newer headSha -> voided
  const moved = await app.request(
    'GET',
    `/api/tenants/${TENANT_SLUG}/builds/b-100/acceptance?headSha=${SHA_V2}`,
  );
  assert.equal(moved.status, 200);
  assert.equal(moved.body.accepted, false);
  assert.equal(moved.body.status, 'voided');
  assert.equal(moved.body.voidedByCommit, SHA_V2);

  // Wrong tenant token -> 403
  const wrongTenant = await app.request(
    'POST',
    `/api/tenants/${TENANT_SLUG}/builds/b-100/accept`,
    {
      commitSha: SHA_V1,
      requester: REQUESTER,
      actor: { email: REQUESTER },
    },
    { kind: 'tenant', slug: 'other-tenant', persona: '', scopes: [] },
  );
  assert.equal(wrongTenant.status, 403);

  // Direct OIDC human principal bound to tenant -> 200
  const humanAccepted = await app.request(
    'POST',
    `/api/tenants/${TENANT_SLUG}/builds/b-101/accept`,
    { commitSha: SHA_V1, requester: REQUESTER },
    {
      kind: 'human',
      binding: `tenant:${TENANT_SLUG}`,
      email: REQUESTER,
      subject: 'sub-req',
      role: 'spoke-user',
      groups: [],
      scopes: [],
    },
  );
  assert.equal(humanAccepted.status, 200);
  assert.equal(humanAccepted.body.verifiedVia, 'oidc_token');

  // Direct OIDC human principal bound to another tenant -> 403
  const foreignHuman = await app.request(
    'POST',
    `/api/tenants/${TENANT_SLUG}/builds/b-101/accept`,
    { commitSha: SHA_V1, requester: REQUESTER },
    {
      kind: 'human',
      binding: 'tenant:other-tenant',
      email: REQUESTER,
      subject: 'sub-req',
      role: 'spoke-admin',
      groups: [],
      scopes: [],
    },
  );
  assert.equal(foreignHuman.status, 403);

  // Unconfigured service -> 503
  const unconfigured = makeHarness({ buildAcceptance: null });
  const r503 = await unconfigured.request(
    'GET',
    `/api/tenants/${TENANT_SLUG}/builds/b-1/acceptance`,
  );
  assert.equal(r503.status, 503);
});

test('PgBuildAcceptanceStore issues parameterized queries and maps rows cleanly', async () => {
  const queries = [];
  const row = {
    slug: TENANT_SLUG,
    build_id: 'b-pg',
    commit_sha: SHA_V1,
    requester: REQUESTER,
    accepted_by: REQUESTER,
    verified_via: 'pulse_session',
    role: 'requester',
    status: 'accepted',
    voided_by_commit: null,
    target: 'dashboard',
    acceptance_lines: [{ id: 'A1', text: 'Renders chart', status: 'pass', evidence: null }],
    accepted_at: new Date('2026-12-10T19:00:00Z'),
    updated_at: new Date('2026-12-10T19:00:00Z'),
  };
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (/UPDATE build_acceptances/.test(sql)) {
        return { rows: [{ ...row, status: 'voided', voided_by_commit: params[2] }] };
      }
      return { rows: [row] };
    },
  };
  const store = new PgBuildAcceptanceStore(pool);

  const upserted = await store.upsert({
    slug: TENANT_SLUG,
    buildId: 'b-pg',
    commitSha: SHA_V1,
    requester: REQUESTER,
    acceptedBy: REQUESTER,
    verifiedVia: 'pulse_session',
    role: 'requester',
    target: 'dashboard',
    acceptanceLines: row.acceptance_lines,
    acceptedAt: '2026-12-10T19:00:00.000Z',
    updatedAt: '2026-12-10T19:00:00.000Z',
  });
  assert.equal(upserted.commitSha, SHA_V1);
  assert.equal(upserted.accepted, true);

  const fetched = await store.get(TENANT_SLUG, 'b-pg');
  assert.equal(fetched.buildId, 'b-pg');

  const voided = await store.markVoided(TENANT_SLUG, 'b-pg', SHA_V2, '2026-12-10T19:05:00.000Z');
  assert.equal(voided.status, 'voided');
  assert.equal(voided.voidedByCommit, SHA_V2);

  const listed = await store.list(TENANT_SLUG, { acceptedOnly: true, limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(queries.length, 4);
});

test('body requester is ignored when a stored or server-side requester exists', async () => {
  const store = new MemoryBuildAcceptanceStore();
  const svc = new BuildAcceptance({
    store,
    audit: new FakeAudit(),
    lookupRequester: async () => REQUESTER,
  });

  const spoofed = await svc
    .accept(
      TENANT_SLUG,
      'build-spoof',
      {
        commitSha: SHA_V1,
        requester: OTHER_USER,
        actor: { email: OTHER_USER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
      },
      PULSE_RELAY_PRINCIPAL,
    )
    .catch((err) => err);
  assert.equal(spoofed.status, 403);

  const accepted = await svc.accept(
    TENANT_SLUG,
    'build-spoof',
    {
      commitSha: SHA_V1,
      requester: OTHER_USER,
      actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.requester, REQUESTER);

  const again = await svc.accept(
    TENANT_SLUG,
    'build-spoof',
    {
      commitSha: SHA_V1,
      requester: OTHER_USER,
      actor: { email: APPROVER, roles: ['spoke-admin'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(again.requester, REQUESTER);
  const stored = await store.get(TENANT_SLUG, 'build-spoof');
  assert.equal(stored.requester, REQUESTER);
});

test('GET fills requester from the runner record when no acceptance is stored', async () => {
  const svc = new BuildAcceptance({
    store: new MemoryBuildAcceptanceStore(),
    lookupRequester: async () => `human:${REQUESTER} via pulse`,
  });
  const pending = await svc.get(TENANT_SLUG, 'build-lookup');
  assert.equal(pending.status, 'pending');
  assert.equal(pending.requester, REQUESTER);
});

test('an approver may accept when the requester is unknown', async () => {
  const svc = new BuildAcceptance({
    store: new MemoryBuildAcceptanceStore(),
    audit: new FakeAudit(),
    lookupRequester: async () => null,
  });
  const rec = await svc.accept(
    TENANT_SLUG,
    'build-unknown',
    {
      commitSha: SHA_V1,
      requester: OTHER_USER,
      actor: { email: APPROVER, roles: ['spoke-admin'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(rec.accepted, true);
  assert.equal(rec.role, 'tenant_approver');
});

test('an invalid runner requester is treated as unknown, not a 400', async () => {
  const svc = new BuildAcceptance({
    store: new MemoryBuildAcceptanceStore(),
    audit: new FakeAudit(),
    lookupRequester: async () => 'observer:tok-1 (nightly)',
  });
  const pending = await svc.get(TENANT_SLUG, 'build-observer');
  assert.equal(pending.status, 'pending');
  assert.equal(pending.requester, null);

  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      'build-observer',
      {
        commitSha: SHA_V1,
        actor: { email: OTHER_USER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
      },
      PULSE_RELAY_PRINCIPAL,
    ),
    (e) => e.status === 403 && /requester is unknown/.test(e.message),
  );

  const rec = await svc.accept(
    TENANT_SLUG,
    'build-observer',
    {
      commitSha: SHA_V1,
      actor: { email: APPROVER, roles: ['spoke-admin'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(rec.accepted, true);
  assert.equal(rec.role, 'tenant_approver');
});

test('an agent-dispatched build uses a recorded human initiator as requester', async () => {
  const svc = new BuildAcceptance({
    store: new MemoryBuildAcceptanceStore(),
    audit: new FakeAudit(),
    lookupRequester: async () => ({
      requester: 'tenant:acme/engineering',
      humanInitiator: REQUESTER,
    }),
  });
  const pending = await svc.get(TENANT_SLUG, 'build-agent-human');
  assert.equal(pending.requester, REQUESTER);

  const rec = await svc.accept(
    TENANT_SLUG,
    'build-agent-human',
    {
      commitSha: SHA_V1,
      actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(rec.accepted, true);
  assert.equal(rec.role, 'requester');
  assert.equal(rec.requester, REQUESTER);
});

test('an agent-dispatched build with no human initiator stays approver-only', async () => {
  const svc = new BuildAcceptance({
    store: new MemoryBuildAcceptanceStore(),
    audit: new FakeAudit(),
    lookupRequester: async () => 'hub-agent:engineering',
  });
  const pending = await svc.get(TENANT_SLUG, 'build-agent-only');
  assert.equal(pending.requester, null);

  await assert.rejects(
    svc.accept(
      TENANT_SLUG,
      'build-agent-only',
      {
        commitSha: SHA_V1,
        requester: REQUESTER,
        actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
      },
      PULSE_RELAY_PRINCIPAL,
    ),
    (e) => e.status === 403 && /requester is unknown/.test(e.message),
  );

  const rec = await svc.accept(
    TENANT_SLUG,
    'build-agent-only',
    {
      commitSha: SHA_V1,
      actor: { email: APPROVER, roles: ['spoke-admin'], verifiedVia: 'pulse_session' },
    },
    PULSE_RELAY_PRINCIPAL,
  );
  assert.equal(rec.accepted, true);
  assert.equal(rec.role, 'tenant_approver');
});
