// Spoke build lane counted refused-request log & Q1 apps-module PRD threshold
// (PRD docs/prd/spoke-build-lane-prd.md F14, N4, Section 10 Q1).

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { HttpError } from '../src/http.js';
import {
  BUILD_REQUEST_REFUSED_EVENT,
  getHubRefusalSummary,
  KNOWN_MISSING_CAPABILITIES,
  listTenantRefusedRequests,
  MemoryRefusedRequestStore,
  normalizeMissingCapability,
  PgRefusedRequestStore,
  Q1_ACCEPTED_BUILDS_THRESHOLD,
  Q1_REFUSAL_THRESHOLD,
  RefusedBuildRequests,
  recordRefusedBuildRequest,
} from '../src/refused-requests.js';
import { FakeAudit } from './fakes.js';

const TENANT_A = 'acme';
const TENANT_B = 'beta';
const TENANT_C = 'gamma';

const TENANT_A_PRINCIPAL = {
  kind: 'tenant',
  slug: TENANT_A,
  persona: 'fronting',
  scopes: [],
};

const TENANT_B_PRINCIPAL = {
  kind: 'tenant',
  slug: TENANT_B,
  persona: 'fronting',
  scopes: [],
};

const HUB_PRINCIPAL = {
  kind: 'hub',
  slug: null,
  persona: '',
  scopes: [],
};

const HUB_READER_AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'ops',
  scopes: ['runners:read'],
};

const HUB_NO_SCOPE_AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'ops',
  scopes: ['tenants:read'],
};

function makeHarness({
  refusedRequests = null,
  tenantsList = [TENANT_A, TENANT_B, TENANT_C],
  principal = TENANT_A_PRINCIPAL,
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
    refusedRequests,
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

test('F14 capability normalization and secret redaction on refused build requests', async () => {
  assert.ok(KNOWN_MISSING_CAPABILITIES.includes('stored-input'));
  assert.ok(KNOWN_MISSING_CAPABILITIES.includes('end-user-signin'));
  assert.equal(normalizeMissingCapability('Stored Input'), 'stored-input');
  assert.equal(normalizeMissingCapability('end_user_signin'), 'end-user-signin');
  assert.equal(normalizeMissingCapability('custom_webhook_egress'), 'custom-webhook-egress');
  assert.throws(
    () => normalizeMissingCapability(''),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.throws(
    () => normalizeMissingCapability('!!!'),
    (err) => err instanceof HttpError && err.status === 400,
  );

  const audit = new FakeAudit();
  const svc = new RefusedBuildRequests({
    store: new MemoryRefusedRequestStore(),
    audit,
  });

  const fakeGithubToken = ['ghp', 'a'.repeat(36)].join('_');
  const fakeJwt = ['eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiJ1c2VyLTEifQ', 'sigFixtureValue1234'].join(
    '.',
  );
  const rec = await recordRefusedBuildRequest(
    svc,
    TENANT_A,
    {
      missingCapability: 'Stored Input',
      targetRequested: 'client-portal',
      nearestLaneOffer: 'Static upload checklist page on the website lane',
      packageRequestRef: 'req-pkg-101',
      requester: 'alice@example.com',
      summary: `Client portal with uploads; pasted token ${fakeGithubToken} and jwt ${fakeJwt}`,
    },
    { actor: 'tenant:acme/fronting' },
  );

  assert.equal(rec.tenantSlug, TENANT_A);
  assert.equal(rec.missingCapability, 'stored-input');
  assert.equal(rec.targetRequested, 'client-portal');
  assert.equal(rec.nearestLaneOffer, 'Static upload checklist page on the website lane');
  assert.equal(rec.packageRequestRef, 'req-pkg-101');
  assert.equal(rec.requester, 'alice@example.com');
  assert.ok(!rec.summary.includes(fakeGithubToken), 'github token must be redacted');
  assert.ok(!rec.summary.includes(fakeJwt), 'JWT must be redacted');
  assert.match(rec.summary, /\[redacted:/);

  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].event, BUILD_REQUEST_REFUSED_EVENT);
  assert.equal(audit.events[0].data.missingCapability, 'stored-input');
  assert.equal(audit.events[0].data.redacted, true);
  assert.ok(!JSON.stringify(audit.events).includes(fakeGithubToken));
});

test('F14 tenant listing and hub counted summary with Q1 threshold flags (count >= 5 and acceptedBuilds >= 20)', async () => {
  let clock = Date.parse('2026-12-10T09:00:00Z');
  let acceptedBuilds = 12;
  const svc = new RefusedBuildRequests({
    store: new MemoryRefusedRequestStore(),
    audit: new FakeAudit(),
    now: () => clock,
    countAcceptedBuilds: async () => acceptedBuilds,
  });

  // Record 5 stored-input refusals across 3 tenants and 2 end-user-signin refusals
  const entries = [
    [TENANT_A, 'stored-input', 'client-portal', 'card:101'],
    [TENANT_A, 'stored-input', 'intake-form', 'card:102'],
    [TENANT_B, 'stored-input', 'vendor-portal', 'card:201'],
    [TENANT_B, 'stored-input', 'expense-tracker', 'card:202'],
    [TENANT_C, 'stored-input', 'case-upload', 'card:301'],
    [TENANT_A, 'end-user-signin', 'customer-login', 'card:103'],
    [TENANT_B, 'end-user-signin', 'member-area', 'card:203'],
  ];

  for (const [slug, cap, target, ref] of entries) {
    clock += 60_000;
    await svc.recordRefusedBuildRequest(slug, {
      missingCapability: cap,
      targetRequested: target,
      nearestLaneOffer: 'Read-only Pulse dashboard over published dataset',
      packageRequestRef: ref,
      requester: `user@${slug}.example.com`,
      summary: `Refused ${target}`,
    });
  }

  // Tenant A listing sees only Tenant A rows (3 total: 2 stored-input, 1 end-user-signin)
  const listA = await listTenantRefusedRequests(svc, TENANT_A);
  assert.equal(listA.tenantSlug, TENANT_A);
  assert.equal(listA.totalCount, 3);
  assert.equal(listA.refusals.length, 3);
  assert.deepEqual(
    listA.byCapability.map((c) => [c.missingCapability, c.count]),
    [
      ['stored-input', 2],
      ['end-user-signin', 1],
    ],
  );

  // Filtered by missingCapability
  const filteredA = await listTenantRefusedRequests(svc, TENANT_A, {
    missingCapability: 'stored-input',
  });
  assert.equal(filteredA.totalCount, 2);

  // Hub summary with acceptedBuilds = 12 (< 20): thresholdMet is true for stored-input (>= 5),
  // appsModuleThresholdMet is false until acceptedBuilds >= 20
  const hubBelow20 = await getHubRefusalSummary(svc);
  assert.equal(hubBelow20.thresholds.refusalsPerCapability, Q1_REFUSAL_THRESHOLD);
  assert.equal(hubBelow20.thresholds.acceptedBuilds, Q1_ACCEPTED_BUILDS_THRESHOLD);
  assert.equal(hubBelow20.totalRefusals, 7);
  assert.equal(hubBelow20.tenantCount, 3);
  assert.equal(hubBelow20.acceptedBuildsCount, 12);
  assert.equal(hubBelow20.anyThresholdMet, true);
  assert.equal(hubBelow20.appsModuleThresholdMet, false);

  const storedRow = hubBelow20.byCapability.find((c) => c.missingCapability === 'stored-input');
  assert.equal(storedRow.totalCount, 5);
  assert.equal(storedRow.tenantCount, 3);
  assert.equal(storedRow.thresholdMet, true);
  assert.equal(storedRow.appsModuleThresholdMet, false);

  const signinRow = hubBelow20.byCapability.find((c) => c.missingCapability === 'end-user-signin');
  assert.equal(signinRow.totalCount, 2);
  assert.equal(signinRow.tenantCount, 2);
  assert.equal(signinRow.thresholdMet, false);
  assert.equal(signinRow.appsModuleThresholdMet, false);

  // Once acceptedBuilds reaches 20, appsModuleThresholdMet flips true for stored-input
  acceptedBuilds = 20;
  const hubAt20 = await getHubRefusalSummary(svc);
  assert.equal(hubAt20.acceptedBuildsCount, 20);
  assert.equal(hubAt20.appsModuleThresholdMet, true);
  const storedAt20 = hubAt20.byCapability.find((c) => c.missingCapability === 'stored-input');
  assert.equal(storedAt20.appsModuleThresholdMet, true);
});

test('F14 HTTP routes enforce cross-tenant isolation and hub-only guard on /api/runners/refusals', async () => {
  const svc = new RefusedBuildRequests({
    store: new MemoryRefusedRequestStore(),
    audit: new FakeAudit(),
    countAcceptedBuilds: async () => 22,
  });
  const app = makeHarness({ refusedRequests: svc, principal: TENANT_A_PRINCIPAL });

  // Tenant A logs 3 refusals, Tenant B logs 2 refusals -> total 5 for stored-input
  for (let i = 1; i <= 3; i += 1) {
    const res = await app.request('POST', `/api/tenants/${TENANT_A}/builds/refusals`, {
      missingCapability: 'stored-input',
      targetRequested: `portal-${i}`,
      nearestLaneOffer: 'Static site page',
      packageRequestRef: `pkg-a-${i}`,
      requester: 'alice@example.com',
      summary: `Portal request ${i}`,
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.missingCapability, 'stored-input');
  }
  for (let i = 1; i <= 2; i += 1) {
    const res = await app.request(
      'POST',
      `/api/tenants/${TENANT_B}/builds/refusals`,
      {
        missingCapability: 'stored-input',
        targetRequested: `portal-b-${i}`,
        nearestLaneOffer: 'Static site page',
        packageRequestRef: `pkg-b-${i}`,
      },
      TENANT_B_PRINCIPAL,
    );
    assert.equal(res.status, 201);
  }

  // Tenant A reads own refusals -> 200 (only 3 rows)
  const ownList = await app.request('GET', `/api/tenants/${TENANT_A}/builds/refusals`);
  assert.equal(ownList.status, 200);
  assert.equal(ownList.body.totalCount, 3);

  // Cross-tenant isolation: Tenant A cannot read or write Tenant B's refusals -> 403
  const crossGet = await app.request('GET', `/api/tenants/${TENANT_B}/builds/refusals`);
  assert.equal(crossGet.status, 403);
  const crossPost = await app.request('POST', `/api/tenants/${TENANT_B}/builds/refusals`, {
    missingCapability: 'outbound-call',
    summary: 'cross tenant attempt',
  });
  assert.equal(crossPost.status, 403);

  // Hub-only guard on GET /api/runners/refusals:
  // - tenant token -> 403
  const tenantOnHub = await app.request('GET', '/api/runners/refusals', null, TENANT_A_PRINCIPAL);
  assert.equal(tenantOnHub.status, 403);
  // - hub-agent without runners:read -> 403
  const noScopeAgent = await app.request('GET', '/api/runners/refusals', null, HUB_NO_SCOPE_AGENT);
  assert.equal(noScopeAgent.status, 403);
  // - tenant-bound human -> 403
  const tenantHuman = await app.request('GET', '/api/runners/refusals', null, {
    kind: 'human',
    binding: `tenant:${TENANT_A}`,
    role: 'spoke-admin',
    email: 'admin@example.com',
    scopes: [],
  });
  assert.equal(tenantHuman.status, 403);

  // - hub token -> 200 with grouped count >= 5 and Q1 thresholdMet + appsModuleThresholdMet
  const hubSummary = await app.request('GET', '/api/runners/refusals', null, HUB_PRINCIPAL);
  assert.equal(hubSummary.status, 200);
  assert.equal(hubSummary.body.totalRefusals, 5);
  assert.equal(hubSummary.body.tenantCount, 2);
  assert.equal(hubSummary.body.acceptedBuildsCount, 22);
  assert.equal(hubSummary.body.appsModuleThresholdMet, true);
  assert.equal(hubSummary.body.byCapability[0].missingCapability, 'stored-input');
  assert.equal(hubSummary.body.byCapability[0].totalCount, 5);
  assert.equal(hubSummary.body.byCapability[0].thresholdMet, true);

  // - hub-agent with runners:read -> 200
  const agentSummary = await app.request('GET', '/api/runners/refusals', null, HUB_READER_AGENT);
  assert.equal(agentSummary.status, 200);
  assert.equal(agentSummary.body.totalRefusals, 5);

  // - hub-admin human bound to hub -> 200
  const humanAdminSummary = await app.request('GET', '/api/runners/refusals', null, {
    kind: 'human',
    binding: 'hub',
    role: 'hub-admin',
    email: 'ops@example.com',
    scopes: ['fleet:read'],
  });
  assert.equal(humanAdminSummary.status, 200);
  assert.equal(humanAdminSummary.body.totalRefusals, 5);

  // - restricted assistant principal bound to hub (HAA) -> 200; poller assistant -> 403
  const assistantRestrictedSummary = await app.request('GET', '/api/runners/refusals', null, {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    scopes: ['assistant:policy-read'],
  });
  assert.equal(assistantRestrictedSummary.status, 200);
  assert.equal(assistantRestrictedSummary.body.totalRefusals, 5);

  const assistantPollerSummary = await app.request('GET', '/api/runners/refusals', null, {
    kind: 'assistant',
    tier: 'poller',
    role: 'hub-admin-assistant',
    binding: 'hub',
    scopes: ['mentions:wait'],
  });
  assert.equal(assistantPollerSummary.status, 403);

  // Unconfigured service -> 503
  const unconfigured = makeHarness({ refusedRequests: null, principal: HUB_PRINCIPAL });
  const r503 = await unconfigured.request('GET', '/api/runners/refusals');
  assert.equal(r503.status, 503);
});

test('PgRefusedRequestStore issues parameterized queries and maps summary rows cleanly', async () => {
  const queries = [];
  const row = {
    id: 'ref-pg-1',
    tenant_slug: TENANT_A,
    missing_capability: 'stored-input',
    target_requested: 'client-portal',
    nearest_lane_offer: 'Static checklist',
    package_request_ref: 'pkg-1',
    requester: 'alice@example.com',
    summary: 'Needs uploads',
    created_at: new Date('2026-12-10T18:00:00Z'),
  };
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (/GROUP BY missing_capability/.test(sql)) {
        return {
          rows: [
            {
              missing_capability: 'stored-input',
              total_count: '5',
              tenant_count: '2',
              latest_at: new Date('2026-12-10T18:00:00Z'),
            },
          ],
        };
      }
      if (/COUNT\(DISTINCT tenant_slug\)/.test(sql)) {
        return { rows: [{ total_refusals: '5', tenant_count: '2' }] };
      }
      return { rows: [row] };
    },
  };
  const store = new PgRefusedRequestStore(pool);

  const inserted = await store.insert({
    id: 'ref-pg-1',
    tenantSlug: TENANT_A,
    missingCapability: 'stored-input',
    targetRequested: 'client-portal',
    nearestLaneOffer: 'Static checklist',
    packageRequestRef: 'pkg-1',
    requester: 'alice@example.com',
    summary: 'Needs uploads',
    createdAt: '2026-12-10T18:00:00.000Z',
  });
  assert.equal(inserted.id, 'ref-pg-1');
  assert.equal(inserted.missingCapability, 'stored-input');

  const listed = await store.listForTenant(TENANT_A, {
    missingCapability: 'stored-input',
    since: '2026-12-01T00:00:00.000Z',
    limit: 50,
  });
  assert.equal(listed.length, 1);

  const agg = await store.summarizeHub({ since: '2026-12-01T00:00:00.000Z' });
  assert.equal(agg.totalRefusals, 5);
  assert.equal(agg.tenantCount, 2);
  assert.equal(agg.byCapability.length, 1);
  assert.equal(agg.byCapability[0].totalCount, 5);
  assert.equal(agg.byCapability[0].tenantCount, 2);
  assert.equal(queries.length, 4);

  // RefusedBuildRequests with pool resolves acceptedBuildsCount from build_acceptances
  const svcWithPool = new RefusedBuildRequests({
    pool: {
      async query(sql, params) {
        if (/FROM build_acceptances/.test(sql)) return { rows: [{ count: 21 }] };
        return pool.query(sql, params);
      },
    },
  });
  const summary = await svcWithPool.getHubRefusalSummary();
  assert.equal(summary.acceptedBuildsCount, 21);
  assert.equal(summary.appsModuleThresholdMet, true);

  await assert.rejects(
    svcWithPool.getHubRefusalSummary({ since: 'not-a-valid-date' }),
    (err) => err instanceof HttpError && err.status === 400,
  );
});
