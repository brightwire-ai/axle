// Release catalog (docs/plan/control-api-provision-plan.md 4.3, section 6 "Releases P0" 1-2, 6): only
// SUCCESS builds by the build identity become rows; failures and foreign builds are ignored and audited;
// redelivery is idempotent; provenance is graded; manual records need the hub token and a ticket.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseBuild,
  parseImageRef,
  parseReleasesSources,
  parseReleasesTriggers,
  Releases,
} from '../src/releases.js';
import { FakeAudit, FakeGcp, MemPool } from './fakes.js';

const SA = 'cloud-build@example-project.iam.gserviceaccount.com';
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const DIGEST = 'sha256:' + 'a'.repeat(64);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const DIGEST2 = 'sha256:' + 'b'.repeat(64);
const hub = { kind: 'hub', slug: null };

function packBuild(over = {}) {
  return {
    id: 'build-1',
    projectId: 'example-project',
    status: 'SUCCESS',
    serviceAccount: `projects/example-project/serviceAccounts/${SA}`,
    substitutions: {
      _PACK: 'tenants/tenant-a-energy',
      _IMAGE: 'packs/tenants/tenant-a-energy',
      _TAG: '0.1.4',
      _REVISION: 'c'.repeat(40),
      REPO_NAME: 'agent-packs',
    },
    results: {
      images: [
        {
          name: 'us-central1-docker.pkg.dev/example-project/axle-images/packs/tenants/tenant-a-energy:0.1.4',
          digest: DIGEST,
        },
      ],
    },
    finishTime: '2026-09-23T15:00:00Z',
    ...over,
  };
}
function imageBuild(over = {}) {
  return packBuild({
    id: 'build-2',
    substitutions: {
      _IMAGE: 'control-api',
      _TAG: 'dev-abc1234',
      _REVISION: 'd'.repeat(40),
      BRANCH_NAME: 'main',
      COMMIT_SHA: 'd'.repeat(40),
    },
    buildTriggerId: 'trig-axle-images-0001',
    results: {
      images: [
        {
          name: 'us-central1-docker.pkg.dev/example-project/axle-images/control-api:dev-abc1234',
          digest: DIGEST2,
        },
      ],
    },
    ...over,
  });
}
const CONFIG = {
  subscription: 'control-api-releases',
  buildServiceAccount: SA,
  sources: { pack: 'org/agent-packs', image: 'org/axle' },
  triggers: { image: ['trig-axle-images-0001'] },
};

function build({ github = null, config = CONFIG } = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  const releases = new Releases({ pool, audit, gcp, github, config, hubSlug: 'hub' });
  return { pool, audit, gcp, releases };
}

test('config parsers: sources and triggers are validated JSON maps keyed by kind', () => {
  assert.deepEqual(parseReleasesSources(''), {});
  assert.deepEqual(parseReleasesSources('{"pack":"org/agent-packs"}'), { pack: 'org/agent-packs' });
  assert.throws(() => parseReleasesSources('{"chart2":"x/y"}'), /not one of/);
  assert.throws(() => parseReleasesSources('{"pack":"nope"}'), /owner\/repo/);
  assert.throws(() => parseReleasesSources('['), /JSON object/);
  assert.deepEqual(parseReleasesTriggers('{"image":"trig-axle-images-0001"}'), {
    image: ['trig-axle-images-0001'],
  });
  assert.deepEqual(parseReleasesTriggers('{"pack":["trig-a-00000001","trig-b-00000002"]}'), {
    pack: ['trig-a-00000001', 'trig-b-00000002'],
  });
  assert.throws(() => parseReleasesTriggers('{"pack":"x"}'), /trigger ids/);
});

test('image references: registry/project/repository/path[:tag][@digest]', () => {
  const r = parseImageRef(
    'us-central1-docker.pkg.dev/p/axle-images/packs/tenants/tenant-a-energy:0.1.4',
  );
  assert.deepEqual(
    [r.repository, r.path, r.tag],
    ['axle-images', 'packs/tenants/tenant-a-energy', '0.1.4'],
  );
  assert.equal(
    parseImageRef('us-central1-docker.pkg.dev/p/axle-images/control-api@sha256:abc').path,
    'control-api',
  );
  assert.equal(
    parseImageRef('us-central1-docker.pkg.dev/p/axle-images/control-api@sha256:abc').tag,
    null,
  );
  assert.equal(parseImageRef('control-api:dev'), null);
  assert.equal(parseImageRef('us-central1-docker.pkg.dev/p/control-api@sha256:abc'), null);
  const ar = parseImageRef('us-central1-docker.pkg.dev/p/axle-images/control-api:dev-abc1234');
  assert.deepEqual(
    [ar.host, ar.project, ar.repository, ar.repoRef],
    [
      'us-central1-docker.pkg.dev',
      'p',
      'axle-images',
      'us-central1-docker.pkg.dev/p/axle-images/control-api',
    ],
  );
});

test('image references: any <host>/<path>@sha256 (GHCR distribution, customer ACR, local registry)', () => {
  const D = `sha256:${'a'.repeat(64)}`;
  const gh = parseImageRef(`ghcr.io/example-org/axle/control-api@${D}`);
  assert.deepEqual(
    [gh.host, gh.project, gh.repository, gh.path, gh.tag, gh.repoRef],
    ['ghcr.io', 'example-org', 'axle', 'control-api', null, 'ghcr.io/example-org/axle/control-api'],
  );
  const acr = parseImageRef(`example.azurecr.io/axle/packs/tenants/example-tenant@${D}`);
  assert.deepEqual(
    [acr.project, acr.repository, acr.path, acr.repoRef],
    [
      null,
      'axle',
      'packs/tenants/example-tenant',
      'example.azurecr.io/axle/packs/tenants/example-tenant',
    ],
  );
  const flat = parseImageRef(`registry.example.com/sidecar:dev-abc1234@${D}`);
  assert.deepEqual(
    [flat.project, flat.repository, flat.path, flat.tag, flat.repoRef],
    [null, null, 'sidecar', 'dev-abc1234', 'registry.example.com/sidecar'],
  );
  const local = parseImageRef('localhost:5000/axle/gateway:dev-abc1234');
  assert.deepEqual(
    [local.host, local.repository, local.path, local.tag],
    ['localhost:5000', 'axle', 'gateway', 'dev-abc1234'],
  );
  assert.equal(parseImageRef(`library/nginx@${D}`), null, 'first segment must be a registry host');
  assert.equal(parseImageRef(`ghcr.io//axle@${D}`), null);
  assert.equal(parseImageRef(`ghcr.io@${D}`), null);
});

test('parseBuild keeps the pack/image split for a non-Artifact-Registry ref', () => {
  const b = packBuild();
  b.substitutions = {
    ...b.substitutions,
    _PACK: 'tenants/example-tenant',
    _IMAGE: 'packs/tenants/example-tenant',
  };
  b.results.images[0].name = 'example.azurecr.io/axle/packs/tenants/example-tenant:0.1.4';
  const ok = parseBuild(b, CONFIG);
  assert.equal(ok.releases[0].kind, 'pack');
  assert.equal(ok.releases[0].name, 'tenants/example-tenant');
  assert.equal(ok.releases[0].pack, 'tenants/example-tenant');
  assert.equal(
    ok.releases[0].image,
    `example.azurecr.io/axle/packs/tenants/example-tenant@${DIGEST}`,
  );
});

test('parseBuild: SUCCESS by the build identity with images -> releases; everything else ignored with a reason', () => {
  const ok = parseBuild(packBuild(), CONFIG);
  assert.equal(ok.releases.length, 1);
  const rel = ok.releases[0];
  assert.equal(rel.kind, 'pack');
  assert.equal(rel.name, 'tenants/tenant-a-energy');
  assert.equal(rel.pack, 'tenants/tenant-a-energy');
  assert.equal(rel.version, '0.1.4');
  assert.equal(rel.digest, DIGEST);
  assert.equal(
    rel.image,
    `us-central1-docker.pkg.dev/example-project/axle-images/packs/tenants/tenant-a-energy@${DIGEST}`,
  );
  assert.equal(rel.repo, 'org/agent-packs');
  assert.equal(rel.gitSha, 'c'.repeat(40));
  assert.equal(rel.provenance, 'manual-submit', 'no trigger id -> a human submit');
  const img = parseBuild(imageBuild(), CONFIG).releases[0];
  assert.deepEqual(
    [img.kind, img.name, img.provenance, img.repo, img.gitSha],
    ['image', 'control-api', 'trigger-main', 'org/axle', 'd'.repeat(40)],
  );
  assert.equal(
    parseBuild(imageBuild({ buildTriggerId: 'trig-unknown-0001' }), CONFIG).releases[0].provenance,
    'manual-submit',
    'unknown trigger is not main provenance',
  );
  assert.equal(
    parseBuild(
      imageBuild({ substitutions: { ...imageBuild().substitutions, BRANCH_NAME: 'feature' } }),
      CONFIG,
    ).releases[0].provenance,
    'manual-submit',
    'trigger on a branch is not main',
  );
  const noBranch = { ...imageBuild().substitutions };
  delete noBranch.BRANCH_NAME;
  assert.equal(
    parseBuild(imageBuild({ substitutions: noBranch }), CONFIG).releases[0].provenance,
    'manual-submit',
    'a configured trigger run against a sha or tag has no BRANCH_NAME and is not main provenance',
  );
  assert.match(parseBuild(packBuild({ status: 'FAILURE' }), CONFIG).ignored, /status FAILURE/);
  assert.equal(
    parseBuild(packBuild({ status: 'WORKING' }), CONFIG).terminal,
    false,
    'in-progress states are skipped quietly',
  );
  assert.match(
    parseBuild(
      packBuild({
        serviceAccount: 'projects/p/serviceAccounts/someone@example.iam.gserviceaccount.com',
      }),
      CONFIG,
    ).ignored,
    /not the build identity/,
  );
  assert.match(parseBuild(packBuild({ results: {} }), CONFIG).ignored, /declare images:/);
  assert.match(
    parseBuild(packBuild({ results: { images: [{ name: 'x/y/z/w', digest: 'md5:1' }] } }), CONFIG)
      .ignored,
    /sha256/,
  );
  assert.match(
    parseBuild(packBuild(), { ...CONFIG, buildServiceAccount: '' }).ignored,
    /not the build identity/,
    'no configured identity fails closed',
  );
});

test('poll: pulls, records rows, acks handled messages one by one, leaves a failed record unacked, audits recorded and terminal-ignored builds, redelivery is idempotent', async () => {
  const { audit, gcp, releases } = build();
  gcp.enqueueBuild(packBuild());
  gcp.enqueueBuild(packBuild({ status: 'FAILURE', id: 'build-f' }));
  gcp.enqueueBuild(packBuild({ status: 'WORKING', id: 'build-w' }));
  gcp.enqueueBuild(imageBuild());
  gcp.queue.push({ data: Buffer.from('not json').toString('base64') });
  const out = await releases.poll();
  assert.deepEqual(out, { pulled: 5, recorded: 2, deferred: 0 });
  assert.equal(gcp.acked.length, 5, 'every handled message is acked, including the poison ones');
  const rows = await releases.list();
  assert.deepEqual(
    rows.map((r) => [r.kind, r.name, r.provenance, r.channel, r.source, r.recordedBy]).sort(),
    [
      ['image', 'control-api', 'trigger-main', 'candidate', 'cloud-build', 'cloud-build'],
      [
        'pack',
        'tenants/tenant-a-energy',
        'manual-submit',
        'candidate',
        'cloud-build',
        'cloud-build',
      ],
    ],
  );
  assert.equal(rows.find((r) => r.kind === 'image').onMain, true, 'trigger-main implies on main');
  assert.equal(rows.find((r) => r.kind === 'pack').onMain, null, 'no GitHub App -> unknown');
  assert.equal(audit.events.filter((e) => e.event === 'release.recorded').length, 2);
  const ignored = audit.events.filter((e) => e.event === 'release.ignored');
  assert.deepEqual(
    ignored.map((e) => e.data.buildId),
    ['build-f'],
    'FAILURE audited; WORKING skipped quietly',
  );
  assert.ok(audit.events.every((e) => e.slug === 'hub'));
  // Redelivery of the same build adds nothing.
  gcp.enqueueBuild(packBuild());
  assert.deepEqual(await releases.poll(), { pulled: 1, recorded: 0, deferred: 0 });
  assert.equal((await releases.list()).length, 2);
  // A database failure while recording leaves the message unacked (Pub/Sub redelivers); nothing else is lost.
  const origQuery = releases.pool.query.bind(releases.pool);
  releases.pool.query = async (sql, args) => {
    if (/^INSERT INTO releases/.test(sql.replace(/\s+/g, ' ').trim()))
      throw new Error('connection reset');
    return origQuery(sql, args);
  };
  gcp.enqueueBuild(
    imageBuild({
      id: 'build-db-down',
      results: {
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        images: [{ name: imageBuild().results.images[0].name, digest: 'sha256:' + 'c'.repeat(64) }],
      },
    }),
  );
  const before = gcp.acked.length;
  assert.deepEqual(await releases.poll(), { pulled: 1, recorded: 0, deferred: 1 });
  assert.equal(gcp.acked.length, before, 'failed record is not acked');
  releases.pool.query = origQuery;
  // Ingest off: no subscription -> nothing pulled.
  const off = new Releases({
    pool: new MemPool(),
    audit: new FakeAudit(),
    gcp: new FakeGcp(),
    config: { ...CONFIG, subscription: '' },
  });
  assert.equal(off.ingestEnabled, false);
  assert.deepEqual(await off.poll(), { pulled: 0, recorded: 0, deferred: 0 });
});

test('manual-submit provenance: the self-reported sha is checked against main of the source repo when the GitHub App is present', async () => {
  const calls = [];
  const github = {
    compareStatus: async (repo, base, head) => {
      calls.push([repo, base, head]);
      return head.startsWith('c') ? 'behind' : head.startsWith('e') ? 'diverged' : null;
    },
    repoReachable: async (repo) => repo === 'org/agent-packs',
  };
  const { releases, gcp } = build({ github });
  gcp.enqueueBuild(packBuild());
  gcp.enqueueBuild(
    packBuild({
      id: 'build-3',
      substitutions: { ...packBuild().substitutions, _REVISION: 'e'.repeat(40) },
      results: { images: [{ name: packBuild().results.images[0].name, digest: DIGEST2 }] },
    }),
  );
  await releases.poll();
  assert.deepEqual(calls, [
    ['org/agent-packs', 'main', 'c'.repeat(40)],
    ['org/agent-packs', 'main', 'e'.repeat(40)],
  ]);
  const rows = await releases.list({ kind: 'pack' });
  assert.deepEqual(rows.map((r) => [r.gitSha.slice(0, 1), r.onMain]).sort(), [
    ['c', true],
    ['e', false],
  ]);
  // A compare 404 is a definite false only when the App can see the repo; an unreachable repo stays unknown.
  assert.equal(
    await releases.onMain('org/agent-packs', 'f'.repeat(40)),
    false,
    'reachable repo, unknown commit',
  );
  assert.equal(
    await releases.onMain('org/not-installed', 'f'.repeat(40)),
    null,
    'repo the App cannot see',
  );
  assert.equal(
    await new Releases({
      pool: new MemPool(),
      audit: new FakeAudit(),
      github: { compareStatus: async () => null },
    }).onMain('org/x', 'f'.repeat(40)),
    null,
    'no repoReachable -> unknown',
  );
});

test('list filters and validation; get by id; unknown id -> null', async () => {
  const { releases, gcp } = build();
  gcp.enqueueBuild(packBuild());
  gcp.enqueueBuild(imageBuild());
  await releases.poll();
  assert.equal((await releases.list({ kind: 'image' })).length, 1);
  assert.equal((await releases.list({ name: 'tenants/tenant-a-energy' })).length, 1);
  assert.equal(
    (await releases.list({ pack: 'tenants/tenant-a-energy', provenance: 'manual-submit' })).length,
    1,
  );
  assert.equal((await releases.list({ channel: 'stable' })).length, 0);
  assert.equal((await releases.list({ limit: 1 })).length, 1);
  await assert.rejects(releases.list({ kind: 'helm' }), (e) => e.status === 400);
  await assert.rejects(releases.list({ provenance: 'trust-me' }), (e) => e.status === 400);
  await assert.rejects(releases.list({ name: 'Bad Name' }), (e) => e.status === 400);
  const one = (await releases.list({ kind: 'pack' }))[0];
  assert.deepEqual(await releases.get(one.id), one);
  assert.equal(await releases.get('nope'), null);
  for (const row of await releases.list())
    assert.ok(!('data' in row) && !('token' in row), 'rows carry digests and metadata only');
});

test('manual-hub records: validated, ticket required, chart by version, audited with the actor', async () => {
  const { releases, audit } = build();
  await assert.rejects(
    releases.recordManual({ kind: 'pack', name: 'tenants/x', digest: DIGEST }, hub),
    /ticket is required/,
  );
  await assert.rejects(
    releases.recordManual({ kind: 'pack', name: 'tenants/x', ticket: 'T-1' }, hub),
    /need digest/,
  );
  await assert.rejects(
    releases.recordManual({ kind: 'chart', name: 'axle-hub', ticket: 'T-1' }, hub),
    /need version/,
  );
  await assert.rejects(
    releases.recordManual(
      { kind: 'image', name: 'control-api', digest: 'sha256:short', ticket: 'T-1' },
      hub,
    ),
    /sha256/,
  );
  await assert.rejects(
    releases.recordManual(
      { kind: 'image', name: 'control-api', digest: DIGEST, gitSha: 'zz', ticket: 'T-1' },
      hub,
    ),
    /gitSha/,
  );
  await assert.rejects(
    releases.recordManual({ kind: 'blob', name: 'x', ticket: 'T-1' }, hub),
    /kind must be one of/,
  );
  const chart = await releases.recordManual(
    { kind: 'chart', name: 'axle-hub', version: '0.0.0-dev.20260923133651', ticket: 'T-1' },
    hub,
  );
  assert.deepEqual(
    [
      chart.kind,
      chart.version,
      chart.digest,
      chart.provenance,
      chart.source,
      chart.recordedBy,
      chart.ticket,
      chart.repo,
    ],
    [
      'chart',
      '0.0.0-dev.20260923133651',
      'chart:0.0.0-dev.20260923133651',
      'manual-hub',
      'manual-hub',
      'hub',
      'T-1',
      null,
    ],
  );
  const pack = await releases.recordManual(
    {
      kind: 'pack',
      name: 'tenants/tenant-a-energy',
      version: '0.1.4',
      digest: DIGEST,
      image: `us-central1-docker.pkg.dev/p/axle-images/packs/tenants/tenant-a-energy@${DIGEST}`,
      gitSha: 'abc1234',
      ticket: 'T-2',
    },
    { kind: 'hub-agent', persona: 'carlos' },
  );
  assert.equal(pack.repo, 'org/agent-packs', 'repo defaults from RELEASES_SOURCES');
  assert.equal(pack.recordedBy, 'hub-agent:carlos');
  assert.equal(pack.onMain, null);
  const ev = audit.events.filter((e) => e.event === 'release.recorded');
  assert.equal(ev.length, 2);
  assert.equal(ev[1].data.ticket, 'T-2');
  assert.equal(ev[1].data.provenance, 'manual-hub');
});

// ---- POST /api/releases/build (ADR-008 (3), card HC11) ----
const TRIG = 'trig-axle-images-0001';
function buildable({ rate = 6, triggers = { image: [TRIG] } } = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  gcp.triggers = {
    main: { id: TRIG, name: 'img-control-api', github: { push: { branch: '^main$' } } },
    other: {
      id: 'trig-not-listed-0002',
      name: 'img-rogue',
      github: { push: { branch: '^main$' } },
    },
    anybranch: { id: 'trig-any-branch-0003', name: 'img-any', github: { push: { branch: '.*' } } },
  };
  const rel = new Releases({
    pool,
    audit,
    gcp,
    config: { ...CONFIG, triggers, buildRatePerHour: rate },
    now: () => 1_000_000,
  });
  return { rel, audit, gcp };
}
const diego = { kind: 'hub-agent', persona: 'diego-deployment', scopes: ['releases:build'] };

test('build: runs an allowlisted main trigger by name at main, audited, 202 body carries the build id', async () => {
  const { rel, audit, gcp } = buildable();
  const out = await rel.build(
    { trigger: 'img-control-api', ticket: 'HC11', reason: 'pin control-api for #294' },
    diego,
  );
  assert.equal(out.buildId, 'build-1');
  assert.equal(out.triggerId, TRIG);
  assert.equal(out.branch, 'main');
  assert.deepEqual(gcp.runs, [{ triggerId: TRIG, branch: 'main' }]);
  const ev = audit.events.find((e) => e.event === 'release.build.requested');
  assert.equal(ev.subject, TRIG);
  assert.equal(ev.data.ticket, 'HC11');
  assert.equal(ev.data.buildId, 'build-1');
  assert.match(ev.actor, /diego-deployment/);
});

test('build: refuses unlisted, non-main, disabled and unknown triggers, and any ref or substitution override', async () => {
  const { rel, gcp } = buildable();
  await assert.rejects(rel.build({ trigger: 'img-rogue', ticket: 't' }, diego), /not allowlisted/);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  gcp.triggers.anybranch.id = TRIG + '-x';
  const onlyAny = buildable({ triggers: { image: ['trig-any-branch-0003'] } });
  await assert.rejects(
    onlyAny.rel.build({ trigger: 'img-any', ticket: 't' }, diego),
    /does not build \^main\$/,
  );
  await assert.rejects(rel.build({ trigger: 'nope', ticket: 't' }, diego), /unknown trigger/);
  for (const k of ['ref', 'branch', 'commit', 'substitutions', 'source']) {
    await assert.rejects(
      rel.build({ trigger: 'img-control-api', ticket: 't', [k]: 'x' }, diego),
      new RegExp(`${k} is not accepted`),
    );
  }
  await assert.rejects(rel.build({ trigger: 'img-control-api' }, diego), /ticket is required/);
  await assert.rejects(
    rel.build({ trigger: 'img-control-api', ticket: 't', kind: 'bogus' }, diego),
    /kind must be one of/,
  );
  gcp.triggers.main.disabled = true;
  await assert.rejects(rel.build({ trigger: 'img-control-api', ticket: 't' }, diego), /disabled/);
  assert.equal((gcp.runs || []).length, 0, 'nothing ran');
});

test('build: no configured triggers -> 409; no GCP client -> 503; rate limit per actor -> 429', async () => {
  const none = buildable({ triggers: {} });
  await assert.rejects(
    none.rel.build({ trigger: 'img-control-api', ticket: 't' }, diego),
    (e) => e.status === 409,
  );
  await assert.rejects(
    new Releases({ pool: new MemPool(), audit: new FakeAudit(), config: CONFIG }).build(
      { trigger: 'x', ticket: 't' },
      diego,
    ),
    (e) => e.status === 503,
  );
  const { rel } = buildable({ rate: 2 });
  await rel.build({ trigger: 'img-control-api', ticket: 't' }, diego);
  await rel.build({ trigger: 'img-control-api', ticket: 't' }, diego);
  await assert.rejects(
    rel.build({ trigger: 'img-control-api', ticket: 't' }, diego),
    (e) => e.status === 429,
  );
  const other = { kind: 'hub-agent', persona: 'mateo-reliability', scopes: ['releases:build'] };
  assert.equal(
    (await rel.build({ trigger: 'img-control-api', ticket: 't' }, other)).buildId,
    'build-3',
    'limit is per actor',
  );
});
