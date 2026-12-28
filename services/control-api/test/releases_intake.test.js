// Release events from GitHub Actions (plan unit A7; ADR-008 (3) §34-37): the workflow OIDC token is verified against
// a fake JWKS and every claim that decides what it may record is checked; the manifest lands one row per image, chart
// and pack, idempotently; the customer import is graded `imported` and adoptable; POST /api/releases/build dispatches
// the workflow through a fake GitHub API and answers 409 where the App cannot.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReleaseIntakeHook, requireAssistantRoute } from '../src/app.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { planPinChange } from '../src/fleet.js';
import { GitHubClient } from '../src/github.js';
import {
  GITHUB_ACTIONS_ISSUER,
  GITHUB_ACTIONS_JWKS_URL,
  GithubActionsVerifier,
  unverifiedIssuer,
} from '../src/github-oidc.js';
import { HttpError } from '../src/http.js';
import {
  MAIN_PROVENANCES,
  parseGithubWorkflows,
  parseManifest,
  parseReleasesIngest,
  parseReleasesWorkflows,
  Releases,
} from '../src/releases.js';
import { Requests, releaseMatchesToolGrant } from '../src/requests.js';
import { FakeAudit, FakeGcp, MemPool } from './fakes.js';
import { jwksFetch, makeKey, mint } from './oidc_helpers.js';

const REPO = 'org/axle';
const WORKFLOW = `${REPO}/.github/workflows/build-images.yml`;
const CHARTS_WORKFLOW = `${REPO}/.github/workflows/publish-charts.yml`;
const SHA = 'e'.repeat(40);
const OLD_SHA = 'f'.repeat(40);
const D = (c) => `sha256:${c.repeat(64)}`;
const DIST = 'ghcr.io/org/axle';
const ACR = 'acrcustomer.azurecr.io/axle';
const hub = { kind: 'hub', slug: null };

function manifest({
  runId = '777',
  ref = 'refs/heads/main',
  commit = SHA,
  registry = DIST,
  images,
  charts,
  packs,
  version = '0.0.0-dev.20261022120000',
} = {}) {
  return {
    schemaVersion: 1,
    version,
    commit,
    createdAt: '2026-10-22T12:00:00Z',
    source: {
      repository: REPO,
      ref,
      workflow: `${WORKFLOW}@${ref}`,
      runId,
      runAttempt: '1',
      runUrl: `https://github.com/${REPO}/actions/runs/${runId}`,
    },
    registry,
    images: images ?? [
      {
        name: 'control-api',
        service: 'control-api',
        repository: `${registry}/control-api`,
        digest: D('1'),
        tag: 'dev-eeeeeee',
        commit,
        signature: `${registry}/control-api@${D('9')}`,
        provenance: {
          predicateType: 'https://slsa.dev/provenance/v1',
          ref: `${registry}/control-api@${D('8')}`,
        },
      },
      {
        name: 'mcp-planka',
        repository: `${registry}/mcp-planka`,
        digest: D('2'),
        commit: OLD_SHA,
        signature: `${registry}/mcp-planka@${D('9')}`,
        provenance: {
          predicateType: 'https://slsa.dev/provenance/v1',
          ref: `${registry}/mcp-planka@${D('8')}`,
        },
      },
    ],
    charts: charts ?? [
      {
        name: 'axle-hub',
        version: '0.9.1',
        repository: `${registry}/charts/axle-hub`,
        digest: D('3'),
        commit: OLD_SHA,
        signature: `${registry}/charts/axle-hub@${D('9')}`,
      },
    ],
    packs: packs ?? [
      {
        name: 'tenants/acme',
        version: '0.2.0',
        repository: `${registry}/packs/tenants/acme`,
        digest: D('4'),
        commit: OLD_SHA,
        signature: `${registry}/packs/tenants/acme@${D('9')}`,
      },
    ],
  };
}

const CONFIG = {
  ingest: 'github',
  sources: { image: REPO, chart: REPO, pack: 'org/agent-packs' },
  githubWorkflows: [WORKFLOW, CHARTS_WORKFLOW],
  triggers: {},
  workflows: { image: ['build-images.yml'], pack: ['build-packs.yml'] },
};

function make({ config = {}, github = null, gcp = null } = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const releases = new Releases({
    pool,
    audit,
    gcp,
    github,
    config: { ...CONFIG, ...config },
    hubSlug: 'hub',
  });
  return { pool, audit, releases };
}

function claimsFor(over = {}, now = Date.now()) {
  const t = Math.floor(now / 1000);
  const out = {
    iss: GITHUB_ACTIONS_ISSUER,
    aud: 'axle-releases',
    sub: `repo:${REPO}:ref:refs/heads/main`,
    repository: REPO,
    repository_owner: 'org',
    ref: 'refs/heads/main',
    sha: SHA,
    run_id: '777',
    workflow_ref: `${WORKFLOW}@refs/heads/main`,
    job_workflow_ref: `${WORKFLOW}@refs/heads/main`,
    event_name: 'push',
    iat: t - 5,
    nbf: t - 5,
    exp: t + 300,
    ...over,
  };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return out;
}

function verifierWith(keys = [makeKey('RS256')]) {
  const fetch = jwksFetch({ [GITHUB_ACTIONS_JWKS_URL]: keys });
  return { keys, fetch, verifier: new GithubActionsVerifier({ fetch }) };
}

// ---- config ----

test('config: RELEASES_INGEST, RELEASES_WORKFLOWS and the intake workflow allowlist parse or fail closed', () => {
  assert.equal(parseReleasesIngest(''), 'pubsub');
  assert.equal(parseReleasesIngest('Both'), 'both');
  assert.throws(() => parseReleasesIngest('webhook'), /pubsub, github, both/);
  assert.deepEqual(parseReleasesWorkflows('{"image":"build-images.yml","pack":["a.yaml"]}'), {
    image: ['build-images.yml'],
    pack: ['a.yaml'],
  });
  assert.throws(() => parseReleasesWorkflows('{"image":"../x.yml"}'), /workflow file names/);
  assert.throws(() => parseReleasesWorkflows('{"site":"x.yml"}'), /not one of/);
  assert.deepEqual(parseGithubWorkflows(`${WORKFLOW}, ${CHARTS_WORKFLOW},${WORKFLOW}`), [
    WORKFLOW,
    CHARTS_WORKFLOW,
  ]);
  assert.throws(
    () => parseGithubWorkflows(`${WORKFLOW}@refs/heads/main`),
    /owner\/repo\/.github\/workflows/,
  );
  assert.throws(
    () => parseGithubWorkflows('org/axle/build-images.yml'),
    /owner\/repo\/.github\/workflows/,
  );

  const base = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  const gcp = loadConfig({
    ...base,
    GCP_PROJECT: 'example-project',
    RELEASES_SUBSCRIPTION: 'control-api-releases',
  });
  assert.equal(gcp.releases.ingest, 'pubsub', 'default is the Pub/Sub path');
  assert.equal(
    gcp.releases.buildServiceAccount,
    'cloud-build@example-project.iam.gserviceaccount.com',
  );
  assert.equal(gcp.releases.github.audience, 'axle-releases');
  assert.equal(
    gcp.releases.github.jwksUrl,
    'https://token.actions.githubusercontent.com/.well-known/jwks',
  );
  assert.throws(() => loadConfig({ ...base, RELEASES_INGEST: 'nope' }), ConfigError);
  // Azure hub: github only, no GCP identity anywhere.
  const azure = {
    ...base,
    RELEASES_INGEST: 'github',
    RELEASES_SOURCES: '{"image":"org/axle"}',
    RELEASES_GITHUB_WORKFLOWS: WORKFLOW,
  };
  assert.equal(loadConfig(azure).releases.ingest, 'github');
  assert.equal(loadConfig(azure).gcpProject, '');
  assert.throws(
    () => loadConfig({ ...azure, RELEASES_GITHUB_WORKFLOWS: '' }),
    /RELEASES_GITHUB_WORKFLOWS is required/,
  );
  assert.throws(
    () => loadConfig({ ...azure, RELEASES_SOURCES: '' }),
    /RELEASES_SOURCES is required/,
  );
  // Pub/Sub without a GCP identity is refused; github mode ignores a stray subscription.
  assert.throws(
    () => loadConfig({ ...base, RELEASES_SUBSCRIPTION: 'sub' }),
    /RELEASES_BUILD_SERVICE_ACCOUNT or GCP_PROJECT/,
  );
  assert.throws(
    () => loadConfig({ ...azure, RELEASES_INGEST: 'both', RELEASES_SUBSCRIPTION: 'sub' }),
    /RELEASES_BUILD_SERVICE_ACCOUNT or GCP_PROJECT/,
  );
  assert.equal(loadConfig({ ...azure, RELEASES_SUBSCRIPTION: 'sub' }).releases.ingest, 'github');
});

test('ingest modes: Pub/Sub polling only for pubsub|both, workflow intake only for github|both', () => {
  const gcp = new FakeGcp();
  const on = (ingest) =>
    new Releases({
      pool: new MemPool(),
      audit: new FakeAudit(),
      gcp,
      config: { ingest, subscription: 'sub' },
    });
  assert.deepEqual(
    ['pubsub', 'github', 'both'].map((m) => on(m).ingestEnabled),
    [true, false, true],
  );
  assert.deepEqual(
    ['pubsub', 'github', 'both'].map((m) => on(m).workflowIntakeEnabled),
    [false, true, true],
  );
});

// ---- the workflow token ----

test('workflow token: a GitHub Actions RS256 token with the configured audience verifies; JWKS is cached', async () => {
  const { keys, fetch, verifier } = verifierWith();
  const c = await verifier.verify(mint(keys[0], claimsFor()));
  assert.equal(c.repository, REPO);
  await verifier.verify(mint(keys[0], claimsFor()));
  assert.equal(fetch.calls.length, 1, 'keys fetched once');
  assert.equal(unverifiedIssuer(mint(keys[0], claimsFor())), GITHUB_ACTIONS_ISSUER);
  assert.equal(unverifiedIssuer('axh_not-a-jwt'), '');
});

test('workflow token: every forged or stale token is refused with 401', async () => {
  const { keys, verifier } = verifierWith();
  const other = makeKey('RS256', keys[0].kid);
  const t = Math.floor(Date.now() / 1000);
  const bad = {
    malformed: 'a.b',
    'not RS256 (ES256)': mint(makeKey('ES256'), claimsFor()),
    'alg none': `${Buffer.from(JSON.stringify({ alg: 'none', kid: keys[0].kid })).toString('base64url')}.${Buffer.from(JSON.stringify(claimsFor())).toString('base64url')}.x`,
    'HS256 header': mint(keys[0], claimsFor(), { alg: 'HS256' }),
    'other issuer': mint(keys[0], claimsFor({ iss: 'https://token.actions.example.test' })),
    'no kid': mint(keys[0], claimsFor(), { kid: undefined }),
    'unknown kid': mint(makeKey('RS256', 'kid-nobody-has'), claimsFor()),
    'signed by another key under the same kid': mint(other, claimsFor()),
    'wrong audience': mint(keys[0], claimsFor({ aud: 'sts.amazonaws.com' })),
    'no audience': mint(keys[0], claimsFor({ aud: undefined })),
    expired: mint(keys[0], claimsFor({ exp: t - 120 })),
    'no exp': mint(keys[0], claimsFor({ exp: undefined })),
    'not yet valid': mint(keys[0], claimsFor({ nbf: t + 600 })),
    'issued in the future': mint(keys[0], claimsFor({ iat: t + 600 })),
  };
  for (const [why, token] of Object.entries(bad)) {
    await assert.rejects(
      verifier.verify(token),
      (e) => e instanceof HttpError && e.status === 401,
      why,
    );
  }
  assert.ok(
    await verifier.verify(mint(keys[0], claimsFor({ aud: ['x', 'axle-releases'] }))),
    'aud array containing the audience',
  );
});

test('workflow claims: repository, ref, job_workflow_ref, run_id and sha each refuse with 403', () => {
  const { releases } = make();
  const ok = releases.authorizeWorkflow(claimsFor());
  assert.deepEqual(ok, {
    provenance: 'workflow-main',
    repository: REPO,
    runId: '777',
    sha: SHA,
    ref: 'refs/heads/main',
    workflow: WORKFLOW,
  });
  assert.equal(
    releases.authorizeWorkflow(
      claimsFor({ ref: 'refs/tags/v1.4.0', job_workflow_ref: `${WORKFLOW}@refs/tags/v1.4.0` }),
    ).provenance,
    'workflow-tag',
  );
  assert.equal(
    releases.authorizeWorkflow(
      claimsFor({ job_workflow_ref: `${CHARTS_WORKFLOW}@refs/heads/main` }),
    ).workflow,
    CHARTS_WORKFLOW,
  );
  const refused = {
    'fork repository': { repository: 'someone/axle' },
    'no repository': { repository: undefined },
    'feature branch': { ref: 'refs/heads/feature/x' },
    'pull request ref': { ref: 'refs/pull/12/merge' },
    'non-v tag': { ref: 'refs/tags/release-1' },
    'no ref': { ref: undefined },
    'workflow not allowlisted': {
      job_workflow_ref: `${REPO}/.github/workflows/ci.yml@refs/heads/main`,
    },
    'allowlisted file in another repo': {
      job_workflow_ref: 'someone/axle/.github/workflows/build-images.yml@refs/heads/main',
    },
    'no job_workflow_ref': { job_workflow_ref: undefined },
    'no run_id': { run_id: undefined },
    'no sha': { sha: undefined },
  };
  for (const [why, over] of Object.entries(refused)) {
    assert.throws(
      () => releases.authorizeWorkflow(claimsFor(over)),
      (e) => e.status === 403 && /workflow token refused/.test(e.message),
      why,
    );
  }
});

// ---- the manifest ----

test('manifest: one candidate per image, chart and pack with its own commit; malformed manifests are 400', () => {
  const m = parseManifest(manifest());
  assert.deepEqual(
    m.entries.map((e) => [e.kind, e.name, e.version, e.digest, e.gitSha]),
    [
      ['image', 'control-api', 'dev-eeeeeee', D('1'), SHA],
      ['image', 'mcp-planka', '0.0.0-dev.20261022120000', D('2'), OLD_SHA],
      ['chart', 'axle-hub', '0.9.1', D('3'), OLD_SHA],
      ['pack', 'tenants/acme', '0.2.0', D('4'), OLD_SHA],
    ],
  );
  assert.equal(m.entries[0].image, `${DIST}/control-api@${D('1')}`);
  assert.equal(m.entries[3].pack, 'tenants/acme');
  for (const [why, mut] of Object.entries({
    'not an object': () => [],
    'schema 2': (x) => ({ ...x, schemaVersion: 2 }),
    'bad commit': (x) => ({ ...x, commit: 'abc' }),
    'no source': (x) => ({ ...x, source: undefined }),
    'image digest': (x) => ({ ...x, images: [{ ...x.images[0], digest: 'sha256:short' }] }),
    'chart version': (x) => ({ ...x, charts: [{ ...x.charts[0], version: 'latest' }] }),
    'repository with a scheme': (x) => ({
      ...x,
      packs: [{ ...x.packs[0], repository: 'https://ghcr.io/org/axle/packs/x' }],
    }),
    'images missing': (x) => ({ ...x, images: undefined }),
  })) {
    assert.throws(
      () => parseManifest(mut(manifest())),
      (e) => e.status === 400,
      why,
    );
  }
});

// ---- intake: workflow ----

test('workflow intake: rows graded workflow-main with build_id = run id, idempotent on redelivery and across cumulative manifests', async () => {
  const { releases, audit } = make();
  const first = await releases.intakeWorkflow(manifest(), claimsFor());
  assert.equal(first.recorded.length, 4);
  assert.equal(first.present, 0);
  const img = first.recorded[0];
  assert.equal(img.provenance, 'workflow-main');
  assert.equal(img.buildId, '777');
  assert.equal(img.triggerId, WORKFLOW);
  assert.equal(img.repo, REPO);
  assert.equal(img.gitSha, SHA);
  assert.equal(img.onMain, true);
  assert.equal(img.source, 'github-actions');
  assert.equal(img.recordedBy, `github-actions:${REPO}`);
  assert.equal(img.buildFinishedAt, '2026-10-22T12:00:00Z');
  assert.equal(audit.events.filter((e) => e.event === 'release.recorded').length, 4);

  // The same run posted twice (job re-run): nothing new.
  const again = await releases.intakeWorkflow(manifest(), claimsFor());
  assert.deepEqual([again.recorded.length, again.present], [0, 4]);
  // The next run's manifest repeats three unchanged digests and carries one new control-api digest.
  const next = manifest({
    runId: '778',
    images: [{ ...manifest().images[0], digest: D('5') }, manifest().images[1]],
  });
  const second = await releases.intakeWorkflow(next, claimsFor({ run_id: '778' }));
  assert.deepEqual(
    second.recorded.map((r) => [r.name, r.digest, r.buildId]),
    [['control-api', D('5'), '778']],
  );
  assert.equal(second.present, 3);
  assert.equal((await releases.list({ provenance: 'workflow-main' })).length, 5);
});

test('workflow intake: a v* tag run is graded workflow-tag and its commits are checked against main', async () => {
  const compared = [];
  const github = {
    compareStatus: async (repo, base, head) => {
      compared.push([repo, base, head]);
      return head === SHA ? 'identical' : 'diverged';
    },
  };
  const { releases } = make({ github });
  const ref = 'refs/tags/v1.4.0';
  const out = await releases.intakeWorkflow(
    manifest({ ref, version: 'v1.4.0' }),
    claimsFor({ ref, job_workflow_ref: `${WORKFLOW}@${ref}` }),
  );
  assert.ok(out.recorded.every((r) => r.provenance === 'workflow-tag'));
  assert.deepEqual(
    out.recorded.map((r) => r.onMain),
    [true, false, false, false],
  );
  assert.ok(compared.every(([repo, base]) => repo === REPO && base === 'main'));
});

test("workflow intake: the manifest must be the token's own run, and the hub must ingest github", async () => {
  const { releases } = make();
  const mismatches = {
    repository: [manifest(), claimsFor({ repository: 'org/agent-packs' })],
    runId: [manifest({ runId: '999' }), claimsFor()],
    ref: [manifest({ ref: 'refs/tags/v1.0.0' }), claimsFor()],
    commit: [manifest({ commit: OLD_SHA }), claimsFor()],
  };
  const { releases: packs } = make({
    config: { sources: { pack: 'org/agent-packs', image: REPO } },
  });
  for (const [why, [m, c]] of Object.entries(mismatches)) {
    await assert.rejects(
      (why === 'repository' ? packs : releases).intakeWorkflow(m, c),
      (e) => e.status === 403,
      why,
    );
  }
  await assert.rejects(
    releases.intakeWorkflow({ schemaVersion: 1 }, claimsFor()),
    (e) => e.status === 400,
  );
  const { releases: pubsub } = make({ config: { ingest: 'pubsub' } });
  await assert.rejects(
    pubsub.intakeWorkflow(manifest(), claimsFor()),
    (e) => e.status === 403 && /RELEASES_INGEST=pubsub/.test(e.message),
  );
});

// ---- intake: imported ----

function imported(over = {}) {
  return {
    ...manifest({ registry: ACR }),
    import: {
      registry: ACR,
      from: `${DIST}/releases@${D('6')}`,
      verified: true,
      verifiedAt: '2026-10-22T13:00:00Z',
      ...over,
    },
  };
}

test('import intake: rows graded imported keep the upstream release in source, idempotent, audited once per import', async () => {
  const { releases, audit } = make({ config: { ingest: 'github' } });
  const out = await releases.intakeImported(imported(), hub);
  assert.equal(out.recorded.length, 4);
  const r = out.recorded[0];
  assert.equal(r.provenance, 'imported');
  assert.equal(r.source, 'import:0.0.0-dev.20261022120000');
  assert.equal(r.ticket, 'import:0.0.0-dev.20261022120000');
  assert.equal(r.buildId, 'import:777');
  assert.equal(r.image, `${ACR}/control-api@${D('1')}`);
  assert.equal(r.repo, REPO, 'upstream repository kept');
  assert.equal(r.onMain, true, 'built on refs/heads/main upstream');
  assert.equal(r.recordedBy, 'hub');
  const again = await releases.intakeImported(imported(), hub);
  assert.deepEqual([again.recorded.length, again.present], [0, 4]);
  assert.equal(audit.events.filter((e) => e.event === 'release.imported').length, 2);
  assert.equal(
    audit.events.find((e) => e.event === 'release.imported').data.from,
    `${DIST}/releases@${D('6')}`,
  );
  // Imported works whatever the ingest mode (a pubsub hub may import too).
  const { releases: pubsub } = make({ config: { ingest: 'pubsub' } });
  assert.equal((await pubsub.intakeImported(imported(), hub)).recorded.length, 4);
  // A tag release imported: onMain unknown on the customer hub.
  const { releases: tagged } = make();
  const tag = { ...imported(), source: { ...imported().source, ref: 'refs/tags/v1.4.0' } };
  assert.ok((await tagged.intakeImported(tag, hub)).recorded.every((x) => x.onMain === null));
});

test('import intake: unverified imports, refs outside the import registry and missing import blocks are refused', async () => {
  const { releases } = make();
  await assert.rejects(
    releases.intakeImported(manifest({ registry: ACR }), hub),
    (e) => e.status === 400 && /import is required/.test(e.message),
  );
  await assert.rejects(
    releases.intakeImported(imported({ verified: false }), hub),
    (e) => e.status === 422,
  );
  await assert.rejects(
    releases.intakeImported(imported({ verified: 'yes' }), hub),
    (e) => e.status === 422,
  );
  await assert.rejects(
    releases.intakeImported(imported({ from: `${DIST}/releases:main` }), hub),
    (e) => e.status === 400,
  );
  await assert.rejects(
    releases.intakeImported(imported({ registry: 'other.azurecr.io/axle' }), hub),
    (e) => e.status === 400,
  );
  const stray = imported();
  stray.images = [{ ...stray.images[0], repository: `${DIST}/control-api` }];
  await assert.rejects(releases.intakeImported(stray, hub), (e) => e.status === 400);
  assert.equal((await releases.list()).length, 0);
});

test('adoption: imported and workflow grades pin to any spoke; manual grades stay canary-only; tool-grant needs a main build', () => {
  assert.deepEqual(
    [...MAIN_PROVENANCES],
    ['trigger-main', 'workflow-main', 'workflow-tag', 'imported'],
  );
  const rel = (provenance) => ({
    id: 'r1',
    kind: 'pack',
    name: 'tenants/acme',
    version: '0.2.0',
    digest: D('4'),
    image: `${ACR}/packs/tenants/acme@${D('4')}`,
    provenance,
    onMain: true,
  });
  const req = { slug: 'acme', kind: 'pack-pin', payload: { target: 'spoke:acme' } };
  for (const p of MAIN_PROVENANCES)
    assert.match(planPinChange(req, rel(p), { canary: 'canary' }).summary, new RegExp(p));
  for (const p of ['manual-submit', 'manual-hub'])
    assert.throws(() => planPinChange(req, rel(p), { canary: 'canary' }), /canary only/);
  const match = { packName: 'tenants/acme', version: '0.2.0', mergedAt: '2026-10-01T00:00:00Z' };
  const at = (p) => ({ ...rel(p), buildFinishedAt: '2026-10-22T12:00:00Z' });
  assert.equal(releaseMatchesToolGrant(at('workflow-main'), match), true);
  assert.equal(releaseMatchesToolGrant(at('trigger-main'), match), true);
  assert.equal(releaseMatchesToolGrant(at('imported'), match), false);
  assert.equal(releaseMatchesToolGrant(at('workflow-tag'), match), false);
});

// ---- the HTTP edge ----

function hookFixture({ verifier = null, principal = hub } = {}) {
  const { releases } = make();
  const authenticator = {
    authenticate: async () => {
      if (principal instanceof Error) throw principal;
      return principal;
    },
  };
  const hook = createReleaseIntakeHook({ releases, authenticator, verifier });
  const call = (token, body) =>
    hook({ req: { headers: token ? { authorization: `Bearer ${token}` } : {} }, body });
  return { releases, call };
}

test('POST /api/releases/intake: a workflow token records (201), a redelivery answers 200; the import path needs releases:write', async () => {
  const { keys, verifier } = verifierWith();
  const wf = hookFixture({ verifier });
  const token = mint(keys[0], claimsFor());
  const first = await wf.call(token, manifest());
  assert.equal(first.status, 201);
  assert.deepEqual(
    [first.body.provenance, first.body.recorded, first.body.present, first.body.buildId],
    ['workflow-main', 4, 0, '777'],
  );
  assert.equal(first.body.releases[0].digest, D('1'));
  assert.equal((await wf.call(token, manifest())).status, 200);
  await assert.rejects(wf.call(null, manifest()), (e) => e.status === 401);
  await assert.rejects(
    wf.call(mint(keys[0], claimsFor({ ref: 'refs/heads/dev' })), manifest()),
    (e) => e.status === 403,
  );
  // A hub without github ingest refuses workflow tokens before verifying them.
  await assert.rejects(
    hookFixture().call(token, manifest()),
    (e) => e.status === 403 && /intake is off/.test(e.message),
  );

  const installer = hookFixture({ principal: hub });
  assert.equal((await installer.call('hub-token', imported())).body.provenance, 'imported');
  const deploy = hookFixture({
    principal: { kind: 'hub-agent', persona: 'diego-deployment', scopes: ['releases:write'] },
  });
  assert.equal((await deploy.call('axh_deploy', imported())).status, 201);
  const reader = hookFixture({
    principal: { kind: 'hub-agent', persona: 'mateo-reliability', scopes: ['releases:read'] },
  });
  await assert.rejects(
    reader.call('axh_reader', imported()),
    (e) => e.status === 403 && /releases:write/.test(e.message),
  );
  const tenant = hookFixture({ principal: { kind: 'tenant', slug: 'acme', scopes: [] } });
  await assert.rejects(tenant.call('axt_acme', imported()), (e) => e.status === 403);
  const human = hookFixture({
    principal: { kind: 'human', role: 'hub-admin', binding: 'hub', scopes: ['releases:read'] },
  });
  await assert.rejects(
    human.call('a.b.c', imported()),
    (e) => e.status === 403 && /human principal not accepted/.test(e.message),
  );
  const bad = hookFixture({ principal: new HttpError(401, 'invalid token') });
  await assert.rejects(bad.call('nope', imported()), (e) => e.status === 401);
});

// ---- build: workflow dispatch ----

function fakeGithub({ actions = 'write', fail = null } = {}) {
  const calls = [];
  return {
    calls,
    installationPermissions: async () => ({ actions, contents: 'read' }),
    dispatchWorkflow: async (repo, workflow, ref, inputs) => {
      calls.push({ repo, workflow, ref, inputs });
      if (fail) {
        const err = new Error(`github -> ${fail}`);
        err.status = fail;
        throw err;
      }
      return { runId: null, url: null };
    },
  };
}
const diego = { kind: 'hub-agent', persona: 'diego-deployment', scopes: ['releases:build'] };

test('build: dispatches the allowlisted workflow of the source repository at main, audited in the HC11 shape', async () => {
  const github = fakeGithub();
  const { releases, audit } = make({ github });
  const out = await releases.build({ ticket: 'HC11', reason: 'rebuild' }, diego);
  assert.deepEqual(github.calls, [
    { repo: REPO, workflow: 'build-images.yml', ref: 'main', inputs: { service: 'all' } },
  ]);
  assert.equal(out.status, 'QUEUED');
  assert.equal(out.branch, 'main');
  assert.equal(out.workflow, 'build-images.yml');
  assert.equal(out.logUrl, `https://github.com/${REPO}/actions/workflows/build-images.yml`);
  const ev = audit.events.find((e) => e.event === 'release.build.requested');
  assert.deepEqual(Object.keys(ev.data).sort(), [
    'branch',
    'buildId',
    'kind',
    'reason',
    'ticket',
    'trigger',
    'triggerId',
  ]);
  assert.equal(ev.actor, 'hub-agent:diego-deployment');
  assert.equal(ev.data.triggerId, 'build-images.yml');
  await releases.build({ kind: 'image', service: 'mcp/planka', ticket: 't' }, diego);
  assert.deepEqual(github.calls[1].inputs, { service: 'mcp/planka' });
  await releases.build({ kind: 'pack', ticket: 't' }, diego);
  assert.deepEqual(github.calls[2], {
    repo: 'org/agent-packs',
    workflow: 'build-packs.yml',
    ref: 'main',
    inputs: {},
  });
  // `trigger` reads as the workflow name for one release (deprecated alias).
  await releases.build({ trigger: 'build-images.yml', ticket: 't' }, diego);
  assert.equal(github.calls[3].workflow, 'build-images.yml');
});

test('build: no ref, input or repo override; unlisted workflows 403; a hub whose App cannot dispatch answers 409', async () => {
  const github = fakeGithub();
  const { releases } = make({ github });
  for (const k of ['ref', 'branch', 'commit', 'inputs', 'repo', 'source']) {
    await assert.rejects(
      releases.build({ [k]: 'x', ticket: 't' }, diego),
      (e) => e.status === 400,
      k,
    );
  }
  await assert.rejects(
    releases.build({ workflow: 'deploy.yml', ticket: 't' }, diego),
    (e) => e.status === 403,
  );
  await assert.rejects(
    releases.build({ workflow: '../x', ticket: 't' }, diego),
    (e) => e.status === 400,
  );
  await assert.rejects(
    releases.build({ service: 'a b', ticket: 't' }, diego),
    (e) => e.status === 400,
  );
  await assert.rejects(
    releases.build({}, diego),
    (e) => e.status === 400 && /ticket/.test(e.message),
  );
  await assert.rejects(
    releases.build({ kind: 'chart', ticket: 't' }, diego),
    (e) => e.status === 409,
    'no chart workflow, no chart trigger',
  );
  assert.equal(github.calls.length, 0);

  const customer = /releases reach it by import/;
  await assert.rejects(
    make().releases.build({ ticket: 't' }, diego),
    (e) => e.status === 409 && customer.test(e.message),
    'no GitHub App',
  );
  await assert.rejects(
    make({ github: fakeGithub({ actions: 'read' }) }).releases.build({ ticket: 't' }, diego),
    (e) => e.status === 409 && customer.test(e.message),
    'App without actions:write',
  );
  await assert.rejects(
    make({ github: fakeGithub({ fail: 404 }) }).releases.build({ ticket: 't' }, diego),
    (e) => e.status === 409 && customer.test(e.message),
    'App not installed on the repo',
  );
  await assert.rejects(
    make({ github: fakeGithub({ fail: 422 }) }).releases.build({ ticket: 't' }, diego),
    (e) => e.status === 409 && /refused the dispatch/.test(e.message),
  );
  await assert.rejects(
    make({ github: fakeGithub({ fail: 500 }) }).releases.build({ ticket: 't' }, diego),
    (e) => e.status === 500,
  );
  await assert.rejects(
    make({ github, config: { sources: {} } }).releases.build({ ticket: 't' }, diego),
    (e) => e.status === 409 && /RELEASES_SOURCES/.test(e.message),
  );

  const limited = make({ github: fakeGithub(), config: { buildRatePerHour: 1 } }).releases;
  await limited.build({ ticket: 't' }, diego);
  await assert.rejects(limited.build({ ticket: 't' }, diego), (e) => e.status === 429);
});

test('build: without RELEASES_WORKFLOWS the deprecated RELEASES_TRIGGERS path still runs the Cloud Build trigger', async () => {
  const gcp = new FakeGcp();
  gcp.triggers = [
    {
      id: 'trig-axle-images-0001',
      name: 'img-control-api',
      github: { push: { branch: '^main$' } },
    },
  ];
  const { releases } = make({
    gcp,
    github: fakeGithub(),
    config: { workflows: {}, triggers: { image: ['trig-axle-images-0001'] } },
  });
  const out = await releases.build({ trigger: 'img-control-api', ticket: 't' }, diego);
  assert.equal(out.triggerId, 'trig-axle-images-0001');
});

test('tool-grant pack build dispatches RELEASES_WORKFLOWS.pack, falling back to the deprecated trigger', async () => {
  const seen = [];
  const reqs = (config) =>
    new Requests({
      pool: new MemPool(),
      audit: new FakeAudit(),
      releases: {
        config,
        build: async (body) => {
          seen.push(body);
          return { buildId: null, triggerId: body.workflow || body.trigger, status: 'QUEUED' };
        },
      },
    });
  await reqs({
    workflows: { pack: ['build-packs.yml'] },
    triggers: { pack: ['trig-pack-0001'] },
  }).triggerToolGrantBuild({ id: 'req-1' });
  await reqs({ workflows: {}, triggers: { pack: ['trig-pack-0001'] } }).triggerToolGrantBuild({
    id: 'req-2',
  });
  assert.deepEqual(
    seen.map((b) => [b.workflow, b.trigger, b.kind, b.ticket]),
    [
      ['build-packs.yml', undefined, 'pack', 'request:req-1'],
      [undefined, 'trig-pack-0001', 'pack', 'request:req-2'],
    ],
  );
  assert.deepEqual(
    await reqs({ workflows: {}, triggers: {} }).triggerToolGrantBuild({ id: 'req-3' }),
    { skipped: 'no pack workflow or trigger configured' },
  );
});

test('GitHubClient: workflow_dispatch POSTs ref and inputs; installation permissions come from the token response', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith('/access_tokens'))
      return {
        ok: true,
        status: 201,
        json: async () => ({
          token: 'ghs_x',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: { actions: 'write', contents: 'write' },
        }),
      };
    return { ok: true, status: 204, text: async () => '' };
  };
  const gh = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl,
  });
  assert.deepEqual(await gh.installationPermissions(), { actions: 'write', contents: 'write' });
  assert.deepEqual(
    await gh.dispatchWorkflow(REPO, 'build-images.yml', 'main', { service: 'all' }),
    { runId: null, url: null },
  );
  const d = calls.find((c) => c.url.includes('/dispatches'));
  assert.equal(
    d.url,
    `https://api.github.com/repos/${REPO}/actions/workflows/build-images.yml/dispatches`,
  );
  assert.equal(d.method, 'POST');
  assert.deepEqual(d.body, { ref: 'main', inputs: { service: 'all' } });
});

test('release manifests: workflow and imported intake record manifest summaries idempotently and listManifests filters cleanly', async () => {
  const { releases } = make();
  const manifestDigest = D('a');
  await releases.intakeWorkflow(manifest(), claimsFor(), { manifestDigest });
  // Redelivery of the same run/version records no duplicate manifest row.
  await releases.intakeWorkflow(manifest(), claimsFor(), { manifestDigest });
  // Imported release extracts manifestDigest from import.from.
  const impManifest = {
    ...manifest({ version: 'v1.2.0', registry: ACR, runId: '888', ref: 'refs/tags/v1.2.0' }),
    import: {
      registry: ACR,
      from: `${DIST}/releases@${D('b')}`,
      verified: true,
      verifiedAt: '2026-10-22T13:00:00Z',
    },
  };
  await releases.intakeImported(impManifest, hub);
  await releases.intakeImported(impManifest, hub);

  const all = await releases.listManifests({ limit: 10 });
  assert.equal(all.length, 2);
  const wf = all.find((m) => m.provenance === 'workflow-main');
  assert.ok(wf);
  assert.equal(wf.version, '0.0.0-dev.20261022120000');
  assert.equal(wf.manifestDigest, manifestDigest);
  assert.equal(wf.commit, SHA);
  assert.equal(wf.imagesCount, 2);
  assert.equal(wf.chartsCount, 1);
  assert.equal(wf.packsCount, 1);
  assert.deepEqual(wf.charts, [{ name: 'axle-hub', version: '0.9.1', digest: D('3') }]);
  assert.equal(wf.runUrl, `https://github.com/${REPO}/actions/runs/777`);

  const imp = all.find((m) => m.provenance === 'imported');
  assert.ok(imp);
  assert.equal(imp.version, 'v1.2.0');
  assert.equal(imp.manifestDigest, D('b'));
  assert.equal(imp.source, 'import:v1.2.0');

  const onlyImported = await releases.listManifests({ provenance: 'imported' });
  assert.equal(onlyImported.length, 1);
  assert.equal(onlyImported[0].version, 'v1.2.0');
  await assert.rejects(releases.listManifests({ provenance: 'bogus' }), (e) => e.status === 400);
});

test('POST /api/releases/intake passes valid X-Axle-Release-Digest header and rejects malformed ones', async () => {
  const { releases } = make();
  const { keys, verifier } = verifierWith();
  const hook = createReleaseIntakeHook({
    releases,
    authenticator: { authenticate: async () => hub },
    verifier,
  });
  const jwt = mint(keys[0], claimsFor());
  const bad = await hook({
    req: { headers: { authorization: `Bearer ${jwt}`, 'x-axle-release-digest': 'not-a-digest' } },
    body: manifest(),
  }).catch((e) => e);
  assert.ok(bad instanceof HttpError && bad.status === 400);

  const ok = await hook({
    req: { headers: { authorization: `Bearer ${jwt}`, 'x-axle-release-digest': D('c') } },
    body: manifest(),
  });
  assert.equal(ok.status, 201);
  const rows = await releases.listManifests();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].manifestDigest, D('c'));
});

test('GET /api/releases/manifests is role-gated for hub-admin (not on HUMAN_ROUTES) and refuses tenant tokens', async () => {
  const { buildRouter, createHandler, HUMAN_ROUTES } = await import('../src/app.js');
  const { releases } = make();
  await releases.intakeWorkflow(manifest(), claimsFor(), { manifestDigest: D('d') });
  assert.equal(HUMAN_ROUTES['GET /api/releases/manifests'], undefined);
  const router = buildRouter({ releases });
  const call = async (principal, path = '/api/releases/manifests') => {
    const handler = createHandler({
      router,
      authenticator: { authenticate: async () => principal },
      audit: new FakeAudit(),
    });
    let status = 200;
    let body = '';
    const req = {
      method: 'GET',
      url: path,
      headers: { host: 'example.test', authorization: 'Bearer test' },
      [Symbol.asyncIterator]: async function* () {},
    };
    const res = {
      writeHead(code) {
        status = code;
      },
      end(chunk) {
        body = chunk ? String(chunk) : '';
      },
    };
    await handler(req, res);
    return { status, body: body ? JSON.parse(body) : null };
  };
  const adminRes = await call({
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 'u1',
    scopes: ['releases:read'],
  });
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.body.length, 1);
  assert.equal(adminRes.body[0].manifestDigest, D('d'));

  const spokeHuman = await call({
    kind: 'human',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    subject: 'u2',
    scopes: [],
  });
  assert.equal(spokeHuman.status, 403);

  const tenantTok = await call({ kind: 'tenant', slug: 'acme', scopes: [] });
  assert.equal(tenantTok.status, 403);
});

test('restricted assistant principal is accepted on GET /api/releases/:id (#2129)', () => {
  const restricted = { kind: 'assistant', tier: 'restricted', binding: 'hub' };
  const poller = { kind: 'assistant', tier: 'poller', binding: 'hub' };
  assert.doesNotThrow(() => requireAssistantRoute(restricted, 'GET', '/api/releases'));
  assert.doesNotThrow(() => requireAssistantRoute(restricted, 'GET', '/api/releases/:id'));
  assert.throws(
    () => requireAssistantRoute(restricted, 'POST', '/api/releases'),
    /assistant restricted principal not accepted/,
  );
  assert.throws(
    () => requireAssistantRoute(poller, 'GET', '/api/releases/:id'),
    /assistant poller principal not accepted/,
  );
});
