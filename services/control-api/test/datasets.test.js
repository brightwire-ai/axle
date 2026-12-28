// Governed spoke read and preview-build path for pulse.dataset.v1 manifests (#2418).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  createAuthenticator,
  mintHubAgentToken,
  mintRunnerBootstrapToken,
  mintTenantToken,
} from '../src/auth.js';
import { TenantDatasets, validateDatasetManifest } from '../src/datasets.js';
import { HttpError } from '../src/http.js';
import { parseTenantPolicies } from '../src/runners.js';
import { FakeAudit } from './fakes.js';

const MAIN_SHA = 'a'.repeat(40);
const PR_SHA = 'c'.repeat(40);
const BLOB = 'b'.repeat(40);
const ACME_REPO = 'your-org/acme-content';
const BETA_REPO = 'your-org/beta-content';

function fileEntry(objOrText, extra = {}) {
  const text = typeof objOrText === 'string' ? objOrText : JSON.stringify(objOrText, null, 2);
  const buf = Buffer.from(text, 'utf8');
  return {
    type: 'file',
    size: buf.length,
    encoding: 'base64',
    content: buf.toString('base64'),
    sha: BLOB,
    ...extra,
  };
}

function makeManifest(overrides = {}) {
  return {
    schema: 'pulse.dataset.v1',
    name: 'marketing-metrics',
    title: 'Marketing Metrics',
    source: 'campaign-export',
    format: 'parquet',
    latestVersion: '2026-12-17T00-00-00Z',
    columns: [
      { name: 'month', type: 'date' },
      { name: 'leads', type: 'integer' },
      { name: 'spend_usd', type: 'double' },
    ],
    publicSafe: false,
    audience: { scope: 'all_signed_in' },
    ...overrides,
  };
}

function policies(raw) {
  return parseTenantPolicies(JSON.stringify(raw), { paths: ['datasets/**'], ops: ['write'] });
}

function harness() {
  const calls = [];
  const mainManifest = makeManifest();
  const flatManifest = makeManifest({
    name: 'sales-pipeline',
    title: 'Sales Pipeline',
    audience: { scope: 'groups', groups: ['sales'] },
  });
  const prCandidate = makeManifest({
    audience: { scope: 'groups', groups: ['marketing'] },
    publicSafe: false,
  });
  const invalidPrCandidate = makeManifest({
    audience: { scope: 'groups', groups: ['marketing'] },
    publicSafe: true,
  });

  const files = new Map([
    [
      `${ACME_REPO}\tmain\tdatasets`,
      [
        { type: 'dir', name: 'marketing-metrics', path: 'datasets/marketing-metrics' },
        { type: 'file', name: 'sales-pipeline.json', path: 'datasets/sales-pipeline.json' },
        {
          type: 'file',
          name: 'sales-pipeline.producer.json',
          path: 'datasets/sales-pipeline.producer.json',
        },
        { type: 'file', name: 'notes.txt', path: 'datasets/notes.txt' },
      ],
    ],
    [`${ACME_REPO}\tmain\tdatasets/marketing-metrics/manifest.json`, fileEntry(mainManifest)],
    [`${ACME_REPO}\tmain\tdatasets/sales-pipeline.json`, fileEntry(flatManifest)],
    [`${ACME_REPO}\t${PR_SHA}\tdatasets/marketing-metrics/manifest.json`, fileEntry(prCandidate)],
    [
      `${ACME_REPO}\t${'d'.repeat(40)}\tdatasets/marketing-metrics/manifest.json`,
      fileEntry(invalidPrCandidate),
    ],
    [
      `${BETA_REPO}\tmain\tdatasets`,
      [{ type: 'dir', name: 'beta-kpi', path: 'datasets/beta-kpi' }],
    ],
    [
      `${BETA_REPO}\tmain\tdatasets/beta-kpi/manifest.json`,
      fileEntry(makeManifest({ name: 'beta-kpi', title: 'Beta KPI' })),
    ],
  ]);

  const github = {
    headSha: async (repo, ref) => {
      calls.push(['headSha', repo, ref]);
      return MAIN_SHA;
    },
    pullRequest: async (repo, number) => {
      calls.push(['pullRequest', repo, number]);
      if (repo === ACME_REPO && number === 42) return { number: 42, headSha: PR_SHA };
      if (repo === ACME_REPO && number === 99) return { number: 99, headSha: 'd'.repeat(40) };
      const err = new Error('not found');
      err.status = 404;
      throw err;
    },
    contentsEntry: async (repo, path, ref) => {
      calls.push(['contentsEntry', repo, path, ref]);
      return files.get(`${repo}\t${ref}\t${path}`) ?? null;
    },
  };

  const audit = new FakeAudit();
  const datasets = new TenantDatasets({
    github,
    audit,
    config: {
      tenantPolicies: policies({
        acme: [{ repo: ACME_REPO, paths: ['datasets/**'], ops: ['write'] }],
        beta: [{ repo: BETA_REPO, paths: ['datasets/**'], ops: ['write'] }],
      }),
      maxFileBytes: 256 * 1024,
    },
  });
  return { datasets, audit, calls, mainManifest, prCandidate };
}

test('validateDatasetManifest validates pulse.dataset.v1 manifests and enforces PL Q8 audience invariants', () => {
  assert.deepEqual(validateDatasetManifest(makeManifest()), []);
  assert.deepEqual(
    validateDatasetManifest(
      makeManifest({
        audience: { scope: 'groups', groups: ['marketing'], roles: ['pulse-admin'] },
        publicSafe: false,
      }),
    ),
    [],
  );

  const publicRestricted = validateDatasetManifest(
    makeManifest({ audience: { scope: 'groups', groups: ['marketing'] }, publicSafe: true }),
  );
  assert.ok(
    publicRestricted.some((e) => /publicSafe cannot be true when audience is restricted/.test(e)),
    publicRestricted.join('; '),
  );

  const emptyGroups = validateDatasetManifest(
    makeManifest({ audience: { scope: 'groups', groups: [] } }),
  );
  assert.ok(emptyGroups.length > 0);

  const noGroupOrRole = validateDatasetManifest(makeManifest({ audience: { scope: 'groups' } }));
  assert.ok(noGroupOrRole.length > 0);

  const badSchema = validateDatasetManifest(makeManifest({ schema: 'pulse.dataset.v2' }));
  assert.ok(badSchema.some((e) => /pulse\.dataset\.v1/.test(e)));

  const unknownTop = validateDatasetManifest({ ...makeManifest(), publish: true });
  assert.ok(unknownTop.some((e) => /unknown/i.test(e)));
});

test('HTTP routes: spoke token reads own pulse.dataset.v1 manifests and preview-build path; cross-tenant and publish/merge fail closed', async () => {
  const { datasets, audit, calls } = harness();
  const acme = mintTenantToken('acme');
  const beta = mintTenantToken('beta');
  const agent = mintHubAgentToken('deployment');
  const runner = mintRunnerBootstrapToken('11111111-2222-3333-4444-555555555555');

  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't1', slug: 'acme' };
    if (hash === beta.hash) return { id: 't2', slug: 'beta' };
    if (hash === agent.hash) {
      return {
        id: 'a1',
        slug: 'hub',
        kind: 'hub-agent',
        persona: 'deployment',
        role: 'deployment',
        scopes: ['repos:read', 'runners:create'],
      };
    }
    return null;
  };
  const lookupRunnerToken = async (hash) =>
    hash === runner.hash
      ? { runnerId: '11111111-2222-3333-4444-555555555555', slug: 'acme' }
      : null;

  const tenants = {
    mustExist: async (slug) => {
      if (!['acme', 'beta'].includes(slug)) throw new HttpError(404, 'unknown tenant');
      return { slug };
    },
    list: async () => [],
    get: async (slug) => ({ slug }),
  };

  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    tenantDatasets: datasets,
  });
  const server = createServer(
    createHandler({
      router,
      authenticator: createAuthenticator({
        hubToken: 'H'.repeat(48),
        lookupTenantToken,
        lookupRunnerToken,
      }),
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = (method, path, token, body = null, headers = {}) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== null ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    });

  try {
    // (a) Spoke token reads its own tenant's pulse.dataset.v1 manifests -> 200
    const listRes = await req('GET', '/api/tenants/acme/datasets', acme.token, null, {
      'x-axle-persona': 'main',
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.slug, 'acme');
    assert.equal(listBody.repo, ACME_REPO);
    assert.equal(listBody.ref, 'main');
    assert.equal(listBody.sha, MAIN_SHA);
    assert.equal(listBody.count, 2);
    assert.deepEqual(
      listBody.datasets.map((d) => d.name),
      ['marketing-metrics', 'sales-pipeline'],
    );
    assert.equal(listBody.datasets[0].valid, true);
    assert.equal(listBody.datasets[0].path, 'datasets/marketing-metrics/manifest.json');
    assert.deepEqual(listBody.datasets[0].manifest.audience, { scope: 'all_signed_in' });

    // Single manifest read -> 200
    const getRes = await req(
      'GET',
      '/api/tenants/acme/datasets/marketing-metrics',
      acme.token,
      null,
      {
        'x-axle-persona': 'main',
      },
    );
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.name, 'marketing-metrics');
    assert.equal(getBody.valid, true);
    assert.equal(getBody.manifest.schema, 'pulse.dataset.v1');

    // PR preview read (GET /datasets/preview?name=marketing-metrics&pr=42) -> 200 preview-only
    const prPreviewRes = await req(
      'GET',
      '/api/tenants/acme/datasets/preview?name=marketing-metrics&pr=42',
      acme.token,
      null,
      { 'x-axle-persona': 'main' },
    );
    assert.equal(prPreviewRes.status, 200);
    const prPreviewBody = await prPreviewRes.json();
    assert.equal(prPreviewBody.previewOnly, true);
    assert.equal(prPreviewBody.merged, false);
    assert.equal(prPreviewBody.published, false);
    assert.equal(prPreviewBody.pr, 42);
    assert.equal(prPreviewBody.sha, PR_SHA);
    assert.deepEqual(prPreviewBody.manifest.audience, { scope: 'groups', groups: ['marketing'] });
    assert.equal(prPreviewBody.diff.audienceChanged, true);

    // Invalid PR candidate (publicSafe: true + restricted audience) -> 422 fail closed
    const badPrRes = await req(
      'GET',
      '/api/tenants/acme/datasets/preview?name=marketing-metrics&pr=99',
      acme.token,
    );
    assert.equal(badPrRes.status, 422);

    // Dry-run preview-build (POST /datasets/preview) with audience update -> 200 preview-only
    const buildPreviewRes = await req(
      'POST',
      '/api/tenants/acme/datasets/preview',
      acme.token,
      {
        name: 'marketing-metrics',
        audience: { scope: 'groups', groups: ['marketing'] },
        publicSafe: false,
      },
      { 'x-axle-persona': 'main' },
    );
    assert.equal(buildPreviewRes.status, 200);
    const buildPreviewBody = await buildPreviewRes.json();
    assert.equal(buildPreviewBody.previewOnly, true);
    assert.equal(buildPreviewBody.merged, false);
    assert.equal(buildPreviewBody.published, false);
    assert.equal(buildPreviewBody.valid, true);
    assert.deepEqual(buildPreviewBody.manifest.audience, {
      scope: 'groups',
      groups: ['marketing'],
    });
    assert.equal(buildPreviewBody.diff.audienceChanged, true);

    // Dry-run preview-build refuses publicSafe: true with restricted audience -> 422
    const badBuildRes = await req('POST', '/api/tenants/acme/datasets/preview', acme.token, {
      name: 'marketing-metrics',
      audience: { scope: 'groups', groups: ['marketing'] },
      publicSafe: true,
    });
    assert.equal(badBuildRes.status, 422);

    // (b) Cross-tenant spoke token -> 403 fail closed (never touches acme's repo)
    const callsBeforeCross = calls.length;
    assert.equal((await req('GET', '/api/tenants/acme/datasets', beta.token)).status, 403);
    assert.equal(
      (await req('GET', '/api/tenants/acme/datasets/marketing-metrics', beta.token)).status,
      403,
    );
    assert.equal(
      (
        await req(
          'GET',
          '/api/tenants/acme/datasets/preview?name=marketing-metrics&pr=42',
          beta.token,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await req('POST', '/api/tenants/acme/datasets/preview', beta.token, {
          name: 'marketing-metrics',
          audience: { scope: 'groups', groups: ['marketing'] },
        })
      ).status,
      403,
    );
    // Hub-agent and runner tokens also refused -> 403
    assert.equal((await req('GET', '/api/tenants/acme/datasets', agent.token)).status, 403);
    assert.equal((await req('GET', '/api/tenants/acme/datasets', runner.token)).status, 403);
    assert.equal(calls.length, callsBeforeCross, 'refused callers must never call GitHub');

    // (c) Production publish / main merge remains strictly blocked/excluded
    const publishFlagRes = await req('POST', '/api/tenants/acme/datasets/preview', acme.token, {
      name: 'marketing-metrics',
      audience: { scope: 'groups', groups: ['marketing'] },
      publish: true,
    });
    assert.equal(publishFlagRes.status, 400);
    const mergeFlagRes = await req('POST', '/api/tenants/acme/datasets/preview', acme.token, {
      name: 'marketing-metrics',
      audience: { scope: 'groups', groups: ['marketing'] },
      merge: true,
    });
    assert.equal(mergeFlagRes.status, 400);
    assert.equal((await req('POST', '/api/tenants/acme/datasets', acme.token, {})).status, 405);
    assert.equal(
      (await req('POST', '/api/tenants/acme/datasets/marketing-metrics', acme.token, {})).status,
      405,
    );
    assert.equal(
      (await req('POST', '/api/tenants/acme/datasets/publish', acme.token, {})).status,
      405,
    );
    assert.equal(
      (await req('POST', '/api/tenants/acme/datasets/merge', acme.token, {})).status,
      405,
    );
    // Arbitrary repo override, traversal, non-datasets paths, and PR/SHA mismatch fail closed.
    assert.equal(
      (await req('GET', '/api/tenants/acme/datasets?repo=your-org/beta-content', acme.token))
        .status,
      400,
    );
    assert.equal(
      (
        await req(
          'POST',
          '/api/tenants/acme/datasets/preview?repo=your-org/beta-content',
          acme.token,
          { name: 'marketing-metrics', audience: { scope: 'groups', groups: ['marketing'] } },
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await req(
          'GET',
          '/api/tenants/acme/datasets/preview?path=dashboards/ops.json&pr=42',
          acme.token,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await req(
          'GET',
          `/api/tenants/acme/datasets/preview?name=marketing-metrics&pr=42&sha=${'f'.repeat(40)}`,
          acme.token,
        )
      ).status,
      409,
    );
    // Direct SHA preview (no PR number) and full manifest POST preview work in preview-only mode.
    const shaPreview = await req(
      'GET',
      `/api/tenants/acme/datasets/preview?path=datasets/marketing-metrics/manifest.json&sha=${PR_SHA}`,
      acme.token,
    );
    assert.equal(shaPreview.status, 200);
    const shaBody = await shaPreview.json();
    assert.equal(shaBody.pr, null);
    assert.equal(shaBody.sha, PR_SHA);
    assert.equal(shaBody.previewOnly, true);

    const fullManifestPreview = await req(
      'POST',
      '/api/tenants/acme/datasets/preview',
      acme.token,
      {
        manifest: makeManifest({
          name: 'new-preview-dataset',
          title: 'New Preview Dataset',
          audience: { scope: 'groups', groups: ['marketing'] },
          publicSafe: false,
        }),
      },
    );
    assert.equal(fullManifestPreview.status, 200);
    const fullBody = await fullManifestPreview.json();
    assert.equal(fullBody.name, 'new-preview-dataset');
    assert.equal(fullBody.diff.existsOnMain, false);
    assert.equal(fullBody.previewOnly, true);
    assert.equal(fullBody.merged, false);
    assert.equal(fullBody.published, false);
  } finally {
    server.close();
  }
});
