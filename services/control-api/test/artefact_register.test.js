// Spoke build lane built-artefact register & model-free scheduled checks with single-card dedup
// (PRD docs/prd/spoke-build-lane-prd.md F13, N4, Q10).

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  ARTEFACT_CARD_OPENED_EVENT,
  ARTEFACT_CHECK_FAILED_EVENT,
  ARTEFACT_CHECK_PASSED_EVENT,
  ARTEFACT_REGISTERED_EVENT,
  BuiltArtefactRegister,
  checkUrlAvailability,
  computeFailureKey,
  createPlankaBoardAdapter,
  isSafeAvailabilityUrl,
  MemoryBuiltArtefactStore,
  PgBuiltArtefactStore,
  registerBuiltArtefact,
  runBuiltArtefactCheck,
  runScheduledArtefactChecks,
  validateDashboardArtefact,
} from '../src/artefact-register.js';
import { HttpError } from '../src/http.js';
import { FakeAudit } from './fakes.js';

const TENANT_A = 'acme';
const TENANT_B = 'beta';
const SHA_V1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_V2 = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890';

const TENANT_A_PRINCIPAL = {
  kind: 'tenant',
  slug: TENANT_A,
  persona: 'builder',
  scopes: [],
};

const TENANT_B_PRINCIPAL = {
  kind: 'tenant',
  slug: TENANT_B,
  persona: 'builder',
  scopes: [],
};

const HUB_PRINCIPAL = {
  kind: 'hub',
  slug: null,
  persona: '',
  scopes: [],
};

function makeValidDashboard(column = 'open_count') {
  return {
    schema: 'pulse.dashboard.v2',
    id: 'sales-overview',
    section: 'sales',
    title: 'Sales Overview',
    visibility: 'shared',
    blocks: [
      {
        id: 'kpi-row',
        type: 'kpis',
        tiles: [
          {
            id: 'open-deals',
            label: 'Open deals',
            field: column,
            dataSource: {
              ref: 'sales-pipeline',
              query: {
                select: [{ col: column, agg: 'sum' }],
                where: [{ col: 'region', op: '=', value: 'west' }],
                groupBy: ['owner'],
              },
            },
          },
        ],
      },
    ],
  };
}

function makeHarness({
  artefactRegister = null,
  tenantsList = [TENANT_A, TENANT_B],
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
    artefactRegister,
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

test('F13 CRUD: register/upsert, list with filters, get, and delete strictly scoped by tenant', async () => {
  const audit = new FakeAudit();
  let clock = Date.parse('2026-12-10T10:00:00Z');
  const svc = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    audit,
    now: () => clock,
  });

  const created = await registerBuiltArtefact(
    svc,
    TENANT_A,
    {
      artefactKey: 'dashboard:sales-overview',
      owner: 'alice@example.com',
      target: 'dashboard',
      repo: 'example-org/acme-content',
      path: 'dashboards/sales-overview.json',
      commitSha: SHA_V1,
    },
    { actor: 'tenant:acme/builder' },
  );

  assert.equal(created.created, true);
  assert.equal(created.artefact.tenantSlug, TENANT_A);
  assert.equal(created.artefact.artefactKey, 'dashboard:sales-overview');
  assert.equal(created.artefact.owner, 'alice@example.com');
  assert.equal(created.artefact.target, 'dashboard');
  assert.equal(created.artefact.commitSha, SHA_V1);
  assert.equal(created.artefact.lastCheckStatus, 'pending');
  assert.equal(created.artefact.openCardId, null);
  assert.equal(created.artefact.openFailureKey, null);

  // Upsert same artefact_key updates commitSha in place without creating a duplicate row
  clock += 5_000;
  const updated = await svc.registerBuiltArtefact(TENANT_A, {
    artefactKey: 'dashboard:sales-overview',
    owner: 'alice@example.com',
    target: 'dashboard',
    repo: 'example-org/acme-content',
    path: 'dashboards/sales-overview.json',
    commitSha: SHA_V2,
  });
  assert.equal(updated.created, false);
  assert.equal(updated.artefact.id, created.artefact.id);
  assert.equal(updated.artefact.commitSha, SHA_V2);

  // Register a second target for TENANT_A and one for TENANT_B
  await svc.registerBuiltArtefact(TENANT_A, {
    artefactKey: 'site:/pricing',
    owner: 'bob@example.com',
    target: 'site-page',
    repo: 'example-org/acme-content',
    path: 'site/pages/pricing.md',
    commitSha: SHA_V1,
    url: 'https://acme.example.com/pricing',
  });
  await svc.registerBuiltArtefact(TENANT_B, {
    artefactKey: 'dashboard:sales-overview',
    owner: 'carol@example.com',
    target: 'dashboard',
    commitSha: SHA_V1,
  });

  const allA = await svc.listBuiltArtefacts(TENANT_A);
  assert.equal(allA.length, 2);
  const dashboardsA = await svc.listBuiltArtefacts(TENANT_A, { target: 'dashboard' });
  assert.equal(dashboardsA.length, 1);
  assert.equal(dashboardsA[0].artefactKey, 'dashboard:sales-overview');

  // Cross-tenant get/delete returns null / false
  assert.equal(await svc.getBuiltArtefact(TENANT_B, created.artefact.id), null);
  assert.equal(await svc.deleteBuiltArtefact(TENANT_B, created.artefact.id), false);

  assert.equal(await svc.deleteBuiltArtefact(TENANT_A, created.artefact.id), true);
  assert.equal(await svc.getBuiltArtefact(TENANT_A, created.artefact.id), null);
  assert.ok(audit.events.some((e) => e.event === ARTEFACT_REGISTERED_EVENT));
});

test('F13 core invariant: planted broken dataset column run 3x opens exactly 1 card, recovery clears, re-break opens a new card', async () => {
  const audit = new FakeAudit();
  let clock = Date.parse('2026-12-10T12:00:00Z');
  let activeDashboard = makeValidDashboard('open_count');
  const declaredDatasets = {
    'sales-pipeline': ['open_count', 'region', 'owner'],
  };
  const openedCards = [];
  let cardSeq = 0;

  const svc = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    audit,
    now: () => clock,
    contentProvider: async () => ({
      dashboard: activeDashboard,
      datasets: declaredDatasets,
    }),
    openCardFn: async ({ tenantSlug, artefact, failureKey, title, description }) => {
      cardSeq += 1;
      const cardId = `card-${cardSeq}`;
      openedCards.push({
        cardId,
        tenantSlug,
        artefactKey: artefact.artefactKey,
        failureKey,
        title,
        description,
      });
      return { cardId };
    },
  });

  const { artefact } = await svc.registerBuiltArtefact(TENANT_A, {
    artefactKey: 'dashboard:sales-overview',
    owner: 'alice@example.com',
    target: 'dashboard',
    repo: 'example-org/acme-content',
    path: 'dashboards/sales-overview.json',
    commitSha: SHA_V1,
  });

  // 1) Initial passing check
  const pass1 = await runBuiltArtefactCheck(svc, TENANT_A, artefact.id);
  assert.equal(pass1.ok, true);
  assert.equal(pass1.cardOpened, false);
  assert.equal(pass1.artefact.lastCheckStatus, 'ok');
  assert.equal(pass1.artefact.openCardId, null);
  assert.equal(openedCards.length, 0);
  assert.ok(audit.events.some((e) => e.event === ARTEFACT_CHECK_PASSED_EVENT));

  // 2) Plant a broken dataset column and run the scheduled check 3 times in a row
  activeDashboard = makeValidDashboard('deleted_revenue_col');

  clock += 60_000;
  const fail1 = await runBuiltArtefactCheck(svc, TENANT_A, artefact.id);
  assert.equal(fail1.ok, false);
  assert.equal(fail1.cardOpened, true);
  assert.equal(fail1.deduplicated, false);
  assert.equal(fail1.cardId, 'card-1');
  assert.equal(fail1.artefact.lastCheckStatus, 'failed');
  assert.equal(fail1.artefact.openCardId, 'card-1');
  assert.ok(fail1.failureKey);
  assert.equal(openedCards.length, 1);
  assert.match(openedCards[0].description, /deleted_revenue_col/);

  clock += 60_000;
  const fail2 = await runBuiltArtefactCheck(svc, TENANT_A, artefact.id);
  assert.equal(fail2.ok, false);
  assert.equal(fail2.cardOpened, false);
  assert.equal(fail2.deduplicated, true);
  assert.equal(fail2.cardId, 'card-1');
  assert.equal(fail2.artefact.openCardId, 'card-1');
  assert.equal(fail2.artefact.lastCheckedAt, new Date(clock).toISOString());
  assert.equal(openedCards.length, 1);

  clock += 60_000;
  const fail3 = await runBuiltArtefactCheck(svc, TENANT_A, artefact.id);
  assert.equal(fail3.ok, false);
  assert.equal(fail3.cardOpened, false);
  assert.equal(fail3.deduplicated, true);
  assert.equal(fail3.cardId, 'card-1');
  assert.equal(openedCards.length, 1, '3 consecutive failing checks must open exactly 1 card');
  assert.equal(audit.events.filter((e) => e.event === ARTEFACT_CARD_OPENED_EVENT).length, 1);
  assert.equal(audit.events.filter((e) => e.event === ARTEFACT_CHECK_FAILED_EVENT).length, 3);

  // 3) Recovery clears open_card_id and open_failure_key
  activeDashboard = makeValidDashboard('open_count');
  clock += 60_000;
  const recovered = await runBuiltArtefactCheck(svc, TENANT_A, artefact.id);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.previousOpenCardId, 'card-1');
  assert.equal(recovered.artefact.lastCheckStatus, 'ok');
  assert.equal(recovered.artefact.openCardId, null);
  assert.equal(recovered.artefact.openFailureKey, null);

  // 4) Breaking again later opens a fresh card (card-2)
  activeDashboard = makeValidDashboard('broken_col_again');
  clock += 60_000;
  const rebreak = await runBuiltArtefactCheck(svc, TENANT_A, artefact.id);
  assert.equal(rebreak.ok, false);
  assert.equal(rebreak.cardOpened, true);
  assert.equal(rebreak.deduplicated, false);
  assert.equal(rebreak.cardId, 'card-2');
  assert.equal(rebreak.artefact.openCardId, 'card-2');
  assert.equal(openedCards.length, 2);
});

test('F13 dedup re-opens a new card if existing card was confirmed closed on the board', async () => {
  let cardSeq = 0;
  let cardStillOpen = true;
  const svc = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    audit: new FakeAudit(),
    checkFn: async () => ({
      ok: false,
      checkKind: 'dashboard',
      errors: ['dataset "sales" is missing column "arr"'],
    }),
    openCardFn: async () => {
      cardSeq += 1;
      return { cardId: `card-${cardSeq}` };
    },
    isCardOpenFn: async () => cardStillOpen,
  });

  const { artefact } = await svc.registerBuiltArtefact(TENANT_A, {
    artefactKey: 'dashboard:arr',
    owner: 'alice@example.com',
    target: 'dashboard',
    commitSha: SHA_V1,
  });

  const first = await svc.runBuiltArtefactCheck(TENANT_A, artefact.id);
  assert.equal(first.cardOpened, true);
  assert.equal(first.cardId, 'card-1');

  // Card still open -> deduplicated
  const second = await svc.runBuiltArtefactCheck(TENANT_A, artefact.id);
  assert.equal(second.cardOpened, false);
  assert.equal(second.cardId, 'card-1');

  // Board confirms card-1 was closed -> opens card-2
  cardStillOpen = false;
  const third = await svc.runBuiltArtefactCheck(TENANT_A, artefact.id);
  assert.equal(third.cardOpened, true);
  assert.equal(third.cardId, 'card-2');
});

test('Q10 availability check: 200 OK passes, non-2xx / network error fails closed, SSRF private/metadata URLs rejected', async () => {
  // SSRF safety checks
  assert.equal(isSafeAvailabilityUrl('https://acme.example.com/pricing'), true);
  assert.equal(
    isSafeAvailabilityUrl('https://acme.example.com/pricing', {
      allowedHosts: ['acme.example.com'],
    }),
    true,
  );
  assert.equal(
    isSafeAvailabilityUrl('https://other.example.com/pricing', {
      allowedHosts: ['acme.example.com'],
    }),
    false,
  );
  for (const unsafeUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:8080/healthz',
    'http://localhost:3000/admin',
    'http://10.0.0.5/internal',
    'http://172.16.0.1/internal',
    'http://192.168.1.10/internal',
    'http://[::1]/secret',
    'http://[::ffff:127.0.0.1]/secret',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://pulse.spoke-acme.svc.cluster.local/',
    'ftp://acme.example.com/file',
    'https://user:pass@acme.example.com/pricing',
  ]) {
    assert.equal(isSafeAvailabilityUrl(unsafeUrl), false, `must reject unsafe URL: ${unsafeUrl}`);
  }

  // Deterministic availability check with injected fetchFn
  let statusToReturn = 200;
  let throwNetwork = false;
  const fetchFn = async (_url, opts) => {
    assert.equal(opts.redirect, 'manual');
    assert.ok(opts.signal);
    if (throwNetwork) throw new Error('ECONNREFUSED');
    return { status: statusToReturn, ok: statusToReturn >= 200 && statusToReturn < 300 };
  };

  const okRes = await checkUrlAvailability('https://acme.example.com/pricing', {
    tenantSlug: TENANT_A,
    fetchFn,
    allowedHosts: ['acme.example.com'],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.statusCode, 200);

  statusToReturn = 503;
  const fail503 = await checkUrlAvailability('https://acme.example.com/pricing', {
    tenantSlug: TENANT_A,
    fetchFn,
    allowedHosts: ['acme.example.com'],
  });
  assert.equal(fail503.ok, false);
  assert.equal(fail503.statusCode, 503);

  throwNetwork = true;
  const failNet = await checkUrlAvailability('https://acme.example.com/pricing', {
    tenantSlug: TENANT_A,
    fetchFn,
    allowedHosts: ['acme.example.com'],
  });
  assert.equal(failNet.ok, false);
  assert.match(failNet.errors[0], /ECONNREFUSED/);

  // Scheduled sweep with Q10 failure opens exactly 1 card across repeated sweeps
  const openedCards = [];
  const svc = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    audit: new FakeAudit(),
    fetchFn: async () => ({ status: 502, ok: false }),
    allowedHostsForTenant: (slug) => [`${slug}.example.com`],
    openCardFn: async (payload) => {
      const cardId = `q10-card-${openedCards.length + 1}`;
      openedCards.push({ cardId, ...payload });
      return { cardId };
    },
  });

  await svc.registerBuiltArtefact(TENANT_A, {
    artefactKey: 'site:/pricing',
    owner: 'bob@example.com',
    target: 'site-page',
    commitSha: SHA_V1,
    url: 'https://acme.example.com/pricing',
  });

  const sweep1 = await runScheduledArtefactChecks(svc, TENANT_A);
  assert.equal(sweep1.checked, 1);
  assert.equal(sweep1.failed, 1);
  assert.equal(sweep1.cardsOpened, 1);
  assert.equal(sweep1.deduplicated, 0);

  const sweep2 = await runScheduledArtefactChecks(svc, TENANT_A);
  assert.equal(sweep2.checked, 1);
  assert.equal(sweep2.failed, 1);
  assert.equal(sweep2.cardsOpened, 0);
  assert.equal(sweep2.deduplicated, 1);
  assert.equal(openedCards.length, 1);
});

test('validateDashboardArtefact and computeFailureKey are deterministic and catch missing columns', () => {
  const ok = validateDashboardArtefact({
    dashboard: makeValidDashboard('open_count'),
    datasets: { 'sales-pipeline': ['open_count', 'region', 'owner'] },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.errors.length, 0);

  const bad = validateDashboardArtefact({
    dashboard: makeValidDashboard('ghost_column'),
    datasets: { 'sales-pipeline': ['open_count', 'region', 'owner'] },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('ghost_column')));

  const key1 = computeFailureKey(TENANT_A, 'dashboard:sales', 'dashboard', ['b', 'a']);
  const key2 = computeFailureKey(TENANT_A, 'dashboard:sales', 'dashboard', ['a', 'b']);
  assert.equal(key1, key2);
  assert.match(key1, /^fail:[0-9a-f]{16}$/);
});

test('validateDashboardArtefact accepts a pulse.dashboard.v2 columns block and rejects invalid visibility', () => {
  const dashboard = {
    schema: 'pulse.dashboard.v2',
    id: 'projects-overview',
    section: 'projects',
    title: 'Projects overview',
    visibility: 'shared',
    blocks: [
      {
        id: 'active-columns',
        type: 'columns',
        blocks: [
          {
            id: 'open-kpis',
            type: 'kpis',
            tiles: [
              {
                id: 'open',
                label: 'Open',
                field: 'open_count',
                dataSource: {
                  ref: 'projects',
                  query: { select: [{ col: 'open_count', agg: 'sum' }] },
                },
              },
            ],
          },
        ],
      },
    ],
  };
  const ok = validateDashboardArtefact({
    dashboard,
    datasets: { projects: [{ name: 'open_count', type: 'integer' }] },
  });
  assert.equal(ok.ok, true, ok.errors.join('; '));

  const badVisibility = validateDashboardArtefact({
    dashboard: { ...dashboard, visibility: 'tenant' },
    datasets: { projects: ['open_count'] },
  });
  assert.equal(badVisibility.ok, false);
  assert.match(badVisibility.errors.join(' '), /visibility must be shared, private, or public/);

  const badColumns = validateDashboardArtefact({
    dashboard: {
      ...dashboard,
      blocks: [
        {
          id: 'active-columns',
          type: 'columns',
          columns: [{ field: 'open_count', label: 'Open' }],
        },
      ],
    },
  });
  assert.equal(badColumns.ok, false);
  assert.match(badColumns.errors.join(' '), /active-columns.*blocks/);
});

test('dashboard checks load datasets/*.yaml manifests and still reject a missing column', async () => {
  const dashboard = {
    ...makeValidDashboard('open_count'),
    id: 'projects-overview',
    blocks: [
      {
        id: 'active-columns',
        type: 'columns',
        blocks: makeValidDashboard('open_count').blocks,
      },
    ],
  };
  dashboard.blocks[0].blocks[0].tiles[0].dataSource.ref = 'projects';
  const yaml = [
    'name: projects',
    'columns:',
    '  - name: open_count',
    '    type: integer',
    '  - name: region',
    '    type: varchar',
    '  - name: owner',
    '    type: varchar',
    '',
  ].join('\n');
  const files = new Map([
    ['dashboards/projects-overview.json', JSON.stringify(dashboard)],
    ['datasets/projects.yaml', yaml],
  ]);
  const github = {
    async contentsEntry(_repo, path) {
      if (path === 'datasets') {
        return [
          { type: 'file', path: 'datasets/projects.yaml' },
          { type: 'dir', path: 'datasets/projects' },
        ];
      }
      const text = files.get(path);
      if (text === undefined) return null;
      return { encoding: 'base64', content: Buffer.from(text).toString('base64') };
    },
  };
  const svc = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    github,
  });
  const { artefact } = await svc.registerBuiltArtefact(TENANT_A, {
    artefactKey: 'dashboard:projects-overview',
    owner: 'alice@example.com',
    target: 'dashboard',
    repo: 'example-org/content',
    path: 'dashboards/projects-overview.json',
    commitSha: SHA_V1,
  });
  const passed = await svc.runBuiltArtefactCheck(TENANT_A, artefact.id);
  assert.equal(passed.ok, true, JSON.stringify(passed.check));

  const missing = {
    ...dashboard,
    blocks: [
      {
        id: 'active-columns',
        type: 'columns',
        blocks: makeValidDashboard('ghost_column').blocks,
      },
    ],
  };
  missing.blocks[0].blocks[0].tiles[0].dataSource.ref = 'projects';
  files.set('dashboards/projects-overview.json', JSON.stringify(missing));
  const failed = await svc.runBuiltArtefactCheck(TENANT_A, artefact.id);
  assert.equal(failed.ok, false);
  assert.match(failed.check.errors.join(' '), /ghost_column/);
});

test('HTTP routes enforce tenant isolation (403/404), register, list, check, and check-all dedup', async () => {
  let broken = true;
  const openedCards = [];
  const svc = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    audit: new FakeAudit(),
    contentProvider: async () => ({
      dashboard: makeValidDashboard(broken ? 'missing_col' : 'open_count'),
      datasets: { 'sales-pipeline': ['open_count', 'region', 'owner'] },
    }),
    openCardFn: async ({ tenantSlug, artefact }) => {
      const cardId = `http-card-${openedCards.length + 1}`;
      openedCards.push({ cardId, tenantSlug, artefactKey: artefact.artefactKey });
      return { cardId };
    },
  });

  const app = makeHarness({ artefactRegister: svc, principal: TENANT_A_PRINCIPAL });

  // Tenant A registers artefact -> 201
  const regA = await app.request('POST', `/api/tenants/${TENANT_A}/builds/artefacts`, {
    artefactKey: 'dashboard:sales-overview',
    owner: 'alice@example.com',
    target: 'dashboard',
    repo: 'example-org/acme-content',
    path: 'dashboards/sales-overview.json',
    commitSha: SHA_V1,
  });
  assert.equal(regA.status, 201);
  assert.equal(regA.body.artefactKey, 'dashboard:sales-overview');
  const artefactId = regA.body.id;

  // Tenant B registers its own artefact
  const regB = await app.request(
    'POST',
    `/api/tenants/${TENANT_B}/builds/artefacts`,
    {
      artefactKey: 'dashboard:beta-metrics',
      owner: 'carol@example.com',
      target: 'dashboard',
      commitSha: SHA_V1,
    },
    TENANT_B_PRINCIPAL,
  );
  assert.equal(regB.status, 201);
  const betaArtefactId = regB.body.id;

  // Cross-tenant isolation: Tenant A cannot list, get, or check Tenant B's routes -> 403
  const crossList = await app.request('GET', `/api/tenants/${TENANT_B}/builds/artefacts`);
  assert.equal(crossList.status, 403);
  const crossCheck = await app.request(
    'POST',
    `/api/tenants/${TENANT_B}/builds/artefacts/${betaArtefactId}/check`,
    {},
  );
  assert.equal(crossCheck.status, 403);
  const crossCheckAll = await app.request(
    'POST',
    `/api/tenants/${TENANT_B}/builds/artefacts/check-all`,
    {},
  );
  assert.equal(crossCheckAll.status, 403);

  // Tenant A trying to check Tenant B's artefact ID under Tenant A's path -> 404
  const crossId = await app.request(
    'POST',
    `/api/tenants/${TENANT_A}/builds/artefacts/${betaArtefactId}/check`,
    {},
  );
  assert.equal(crossId.status, 404);

  // Check failing artefact 3x via HTTP routes -> exactly 1 card opened
  const c1 = await app.request(
    'POST',
    `/api/tenants/${TENANT_A}/builds/artefacts/${artefactId}/check`,
    {},
  );
  assert.equal(c1.status, 200);
  assert.equal(c1.body.ok, false);
  assert.equal(c1.body.cardOpened, true);
  assert.equal(c1.body.cardId, 'http-card-1');

  const c2 = await app.request('POST', `/api/tenants/${TENANT_A}/builds/artefacts/check-all`, {});
  assert.equal(c2.status, 200);
  assert.equal(c2.body.checked, 1);
  assert.equal(c2.body.failed, 1);
  assert.equal(c2.body.cardsOpened, 0);
  assert.equal(c2.body.deduplicated, 1);

  const c3 = await app.request(
    'POST',
    `/api/tenants/${TENANT_A}/builds/artefacts/${artefactId}/check`,
    {},
  );
  assert.equal(c3.status, 200);
  assert.equal(c3.body.cardOpened, false);
  assert.equal(c3.body.deduplicated, true);
  assert.equal(openedCards.length, 1);

  // List filtered by status=failed
  const failedList = await app.request(
    'GET',
    `/api/tenants/${TENANT_A}/builds/artefacts?status=failed`,
  );
  assert.equal(failedList.status, 200);
  assert.equal(failedList.body.artefacts.length, 1);
  assert.equal(failedList.body.artefacts[0].openCardId, 'http-card-1');

  // Fix column and run check-all -> passes and clears openCardId
  broken = false;
  const fixed = await app.request(
    'POST',
    `/api/tenants/${TENANT_A}/builds/artefacts/check-all`,
    {},
    HUB_PRINCIPAL,
  );
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.passed, 1);
  assert.equal(fixed.body.recovered, 1);

  // Unconfigured service -> 503
  const unconfigured = makeHarness({ artefactRegister: null });
  const r503 = await unconfigured.request('GET', `/api/tenants/${TENANT_A}/builds/artefacts`);
  assert.equal(r503.status, 503);
});

test('PgBuiltArtefactStore issues parameterized queries and maps rows cleanly', async () => {
  const queries = [];
  const row = {
    id: 'art-pg-1',
    tenant_slug: TENANT_A,
    artefact_key: 'dashboard:sales-overview',
    owner: 'alice@example.com',
    target: 'dashboard',
    repo: 'example-org/acme-content',
    path: 'dashboards/sales-overview.json',
    commit_sha: SHA_V1,
    url: null,
    last_check_status: 'ok',
    last_check_summary: { ok: true },
    last_checked_at: new Date('2026-12-10T18:00:00Z'),
    open_failure_key: null,
    open_card_id: null,
    created_at: new Date('2026-12-10T17:00:00Z'),
    updated_at: new Date('2026-12-10T18:00:00Z'),
  };
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (/DELETE FROM built_artefacts/.test(sql)) return { rowCount: 1, rows: [] };
      return { rows: [{ ...row, inserted: true }] };
    },
  };
  const store = new PgBuiltArtefactStore(pool);

  const up = await store.upsert({
    id: 'art-pg-1',
    tenantSlug: TENANT_A,
    artefactKey: 'dashboard:sales-overview',
    owner: 'alice@example.com',
    target: 'dashboard',
    repo: 'example-org/acme-content',
    path: 'dashboards/sales-overview.json',
    commitSha: SHA_V1,
    url: null,
    nowIso: '2026-12-10T17:00:00.000Z',
  });
  assert.equal(up.created, true);
  assert.equal(up.artefact.artefactKey, 'dashboard:sales-overview');

  const fetched = await store.get(TENANT_A, 'art-pg-1');
  assert.equal(fetched.id, 'art-pg-1');

  const listed = await store.list(TENANT_A, { target: 'dashboard', status: 'ok', limit: 20 });
  assert.equal(listed.length, 1);

  const recorded = await store.recordCheck(TENANT_A, 'art-pg-1', {
    lastCheckStatus: 'failed',
    lastCheckSummary: { ok: false },
    lastCheckedAt: '2026-12-10T18:05:00.000Z',
    openFailureKey: 'fail:0123456789abcdef',
    openCardId: 'card-9',
    updatedAt: '2026-12-10T18:05:00.000Z',
  });
  assert.ok(recorded);

  const deleted = await store.delete(TENANT_A, 'art-pg-1');
  assert.equal(deleted, true);
  assert.equal(queries.length, 5);
});

test('F13 concurrent failing checks on the same artefact serialize and open exactly 1 card', async () => {
  let openCalls = 0;
  const svc = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    audit: new FakeAudit(),
    checkFn: async () => ({
      ok: false,
      checkKind: 'dashboard',
      errors: ['dataset "sales" is missing column "broken_col"'],
    }),
    openCardFn: async () => {
      openCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { cardId: `concurrent-card-${openCalls}` };
    },
  });

  const { artefact } = await svc.registerBuiltArtefact(TENANT_A, {
    artefactKey: 'dashboard:concurrent-test',
    owner: 'alice@example.com',
    target: 'dashboard',
    commitSha: SHA_V1,
  });

  const results = await Promise.all([
    svc.runBuiltArtefactCheck(TENANT_A, artefact.id),
    svc.runBuiltArtefactCheck(TENANT_A, artefact.id),
    svc.runBuiltArtefactCheck(TENANT_A, artefact.id),
  ]);

  assert.equal(openCalls, 1, 'concurrent checks must never open duplicate cards');
  assert.equal(results.filter((r) => r.cardOpened).length, 1);
  assert.equal(results.filter((r) => r.deduplicated).length, 2);
  for (const r of results) {
    assert.equal(r.cardId, 'concurrent-card-1');
  }
});

test('createPlankaBoardAdapter opens a card on Builds board and detects closed cards', async () => {
  const calls = [];
  let cardListId = '2001';
  const client = {
    async call(slug, tool, args) {
      calls.push({ slug, tool, args });
      if (tool === 'planka_list_projects') {
        return {
          items: [{ id: '1000', name: 'Workspace' }],
          included: {
            boards: [
              { id: '1002', name: 'Roadmap' },
              { id: '1001', name: 'Builds' },
            ],
          },
        };
      }
      if (tool === 'planka_list_lists') {
        return {
          boardId: args.boardId,
          lists: [
            { id: '2002', name: 'Done', type: 'closed', position: 2 },
            { id: '2001', name: 'Backlog', type: 'active', position: 1 },
          ],
        };
      }
      if (tool === 'planka_create_card') {
        return { item: { id: 'planka-card-42' } };
      }
      if (tool === 'planka_get_card') {
        return {
          item: { id: args.cardId, listId: cardListId },
          included: {
            lists: [
              { id: '2001', name: 'Backlog' },
              { id: '2002', name: 'Done' },
            ],
          },
        };
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  };

  const adapter = createPlankaBoardAdapter({ client });
  const opened = await adapter.openCardFn({
    tenantSlug: TENANT_A,
    title: '[Build Check] dashboard:sales failed',
    description: 'Missing column',
  });
  assert.equal(opened.cardId, 'planka-card-42');
  const created = calls.find((c) => c.tool === 'planka_create_card');
  assert.equal(created.args.listId, '2001');
  assert.equal(
    calls.find((c) => c.tool === 'planka_list_lists').args.boardId,
    '1001',
    'the Builds board is used, not the first board',
  );
  assert.equal(
    await adapter.isCardOpenFn({ tenantSlug: TENANT_A, cardId: 'planka-card-42' }),
    true,
  );
  cardListId = '2002';
  assert.equal(
    await adapter.isCardOpenFn({ tenantSlug: TENANT_A, cardId: 'planka-card-42' }),
    false,
  );
});

test('createPlankaBoardAdapter reads the mcp-planka text card id and fails closed on a bad list', async () => {
  const calls = [];
  const client = {
    async call(slug, tool, args, opts) {
      calls.push({ slug, tool, args, opts });
      if (tool === 'planka_list_projects') {
        return {
          included: {
            boards: [{ id: '1926472390989055247', name: 'Builds' }],
          },
        };
      }
      if (tool === 'planka_list_lists') {
        return {
          boardId: '1926472390989055247',
          lists: [
            { id: '1926472390989055300', name: 'Done', type: 'closed', position: 2 },
            { id: '1926472390989055248', name: 'Backlog', type: 'active', position: 1 },
          ],
        };
      }
      if (tool === 'planka_create_card') {
        const card = { id: '1932254861143835745', listId: args.listId, name: args.name };
        return `Created card (id: ${card.id}) in list ${args.listId}.\n${JSON.stringify(card, null, 2)}`;
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  const adapter = createPlankaBoardAdapter({ client, persona: 'Coding-Agent' });
  const opened = await adapter.openCardFn({
    tenantSlug: TENANT_A,
    title: 'dashboard check failed',
    description: 'missing column',
  });
  assert.equal(opened.cardId, '1932254861143835745');
  assert.equal(calls[0].opts.persona, 'coding-agent');
  assert.equal(
    calls.find((c) => c.tool === 'planka_create_card').args.listId,
    '1926472390989055248',
  );

  const rounded = {
    async call(_slug, tool, args) {
      if (tool === 'planka_list_projects') {
        return { included: { boards: [{ id: '1001', name: 'Builds' }] } };
      }
      if (tool === 'planka_list_lists') {
        return {
          lists: [{ id: JSON.parse('1926472390989055248'), name: 'Backlog', type: 'active' }],
        };
      }
      if (tool === 'planka_create_card') {
        throw new Error(`create must not run for a rounded list id (${args.listId})`);
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  await assert.rejects(
    () =>
      createPlankaBoardAdapter({ client: rounded }).openCardFn({
        tenantSlug: TENANT_A,
        title: 'x',
        description: 'y',
      }),
    /no active list on board 1001/,
  );

  const closedOnly = {
    async call(_slug, tool) {
      if (tool === 'planka_list_projects') {
        return { included: { boards: [{ id: '1001', name: 'Builds' }] } };
      }
      if (tool === 'planka_list_lists') {
        return { lists: [{ id: '2002', name: 'Done', type: 'closed' }] };
      }
      if (tool === 'planka_create_card') throw new Error('create must not run');
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  await assert.rejects(
    () =>
      createPlankaBoardAdapter({ client: closedOnly }).openCardFn({
        tenantSlug: TENANT_A,
        title: 'x',
        description: 'y',
      }),
    /no active list on board 1001 \(saw Done:closed\)/,
  );

  const textOnly = {
    async call(_slug, tool) {
      if (tool === 'planka_list_projects') {
        return { included: { boards: [{ id: '1001', name: 'Builds' }] } };
      }
      if (tool === 'planka_list_lists') {
        return { lists: [{ id: '2001', name: 'Backlog', type: 'active' }] };
      }
      if (tool === 'planka_create_card') return 'Created card (id: ?) in list 2001.\nnot-json';
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  await assert.rejects(
    () =>
      createPlankaBoardAdapter({ client: textOnly }).openCardFn({
        tenantSlug: TENANT_A,
        title: 'x',
        description: 'y',
      }),
    /planka_create_card returned no card id/,
  );
});

test('HTTP GET and DELETE /api/tenants/:slug/builds/artefacts/:id enforce tenant scoping', async () => {
  const svc = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    audit: new FakeAudit(),
  });
  const app = makeHarness({ artefactRegister: svc, principal: TENANT_A_PRINCIPAL });

  const reg = await app.request('POST', `/api/tenants/${TENANT_A}/builds/artefacts`, {
    artefactKey: 'site:/about',
    owner: 'alice@example.com',
    target: 'site-page',
    url: 'https://acme.example.com/about',
  });
  assert.equal(reg.status, 201);
  const id = reg.body.id;

  const got = await app.request('GET', `/api/tenants/${TENANT_A}/builds/artefacts/${id}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.id, id);

  // Tenant B cannot GET or DELETE Tenant A's artefact via Tenant B path (404) or Tenant A path (403)
  const bOwnPath = await app.request(
    'GET',
    `/api/tenants/${TENANT_B}/builds/artefacts/${id}`,
    null,
    TENANT_B_PRINCIPAL,
  );
  assert.equal(bOwnPath.status, 404);
  const bCrossPath = await app.request(
    'DELETE',
    `/api/tenants/${TENANT_A}/builds/artefacts/${id}`,
    null,
    TENANT_B_PRINCIPAL,
  );
  assert.equal(bCrossPath.status, 403);

  const del = await app.request('DELETE', `/api/tenants/${TENANT_A}/builds/artefacts/${id}`);
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, true);

  const afterDel = await app.request('GET', `/api/tenants/${TENANT_A}/builds/artefacts/${id}`);
  assert.equal(afterDel.status, 404);
});
