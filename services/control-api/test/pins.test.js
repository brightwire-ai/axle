// pack-pin / image-pin / secret-rotate request kinds and POST /api/releases/:id/adopt
// (docs/plan/control-api-provision-plan.md 4.2, 4.3; section 6 "Releases P0" 3-5). The canary pin is a
// two-line diff in the depth-0 fleet-pin-bump shape; the canary soaks its own tenant pack; manual-submit
// provenance is canary-only; rotation only touches API-generated secrets and pairs a restart.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertPinHunk,
  changedLines,
  PIN_LINE_RE,
  parseReleaseTargets,
  planPinChange,
  setPackPin,
  setPathScalar,
} from '../src/fleet.js';
import { parseYaml } from '../src/miniyaml.js';
import {
  evaluateDelegation,
  NOT_DELEGABLE_KINDS,
  Requests,
  validateRequestInput,
} from '../src/requests.js';
import { parseProvisionPolicy, Secrets } from '../src/secrets.js';
import { FakeAudit, FakeDirectives, FakeGcp, FakeGitHub, FakeReqPool } from './fakes.js';

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const D1 = 'sha256:' + '1'.repeat(64);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const D2 = 'sha256:' + '2'.repeat(64);
const REG = 'us-central1-docker.pkg.dev/example-project/axle-images';
const ROSTER = `# Roster (ADR-007)
canary: tenant-a-energy
order:
  - tenant-a-energy
  - brightwire
soakMinutes: 60
`;
const TENANT_A = `# Tenant A Energy: the demo spoke and the roster canary.
slug: tenant-a-energy
pack:
  # Tenant pack (agent-packs tenants/tenant-a-energy); cosign-signed.
  name: tenant-tenant-a-energy
  version: 0.1.3
  # The chart schema requires a digest.
  image: ${REG}/packs/tenants/tenant-a-energy@sha256:${'0'.repeat(64)}
  plugins:
    - control-api
budgets:
  monthlyUsd: 150
`;
const BRIGHTWIRE = TENANT_A.replaceAll('tenant-a-energy', 'brightwire');
const HUB = `controlApi:
  enabled: true
  # Cloud Build from axle main.
  image: ${REG}/control-api@sha256:${'0'.repeat(64)}
  serviceAccount:
    gsaEmail: control-api@example.iam.gserviceaccount.com
mcp:
  servers:
    serpapi:
      image: ${REG}/mcp-serpapi@sha256:${'0'.repeat(64)}
      tenants: [canary, tenant-a-energy]
governedGateway:
  tenants:
    canary:
      policySet: default
`;
const DELEGATION = `delegation:
  agentApprovable: [budget, persona, module-optin, pack-pin]
  pack-pin:
    targets: [canary]
`;
const TARGETS = parseReleaseTargets(
  '{"control-api": "controlApi.image", "mcp-serpapi": "mcp.servers.serpapi.image"}',
);
const hub = { kind: 'hub', slug: null };
const diego = {
  kind: 'hub-agent',
  persona: 'diego',
  role: 'deployment',
  scopes: ['requests:create', 'requests:approve'],
};
const human = { approver: { kind: 'human', identity: 'casey@example.com', ticket: 'T-1' } };

class FakeReleases {
  constructor(rows) {
    this.rows = rows;
  }
  async get(id) {
    return this.rows.find((r) => r.id === id) || null;
  }
}
const REL = {
  tenantaManual: {
    id: 'rel-tenant-a-manual',
    kind: 'pack',
    name: 'tenants/tenant-a-energy',
    pack: 'tenants/tenant-a-energy',
    version: '0.1.4',
    digest: D1,
    image: `${REG}/packs/tenants/tenant-a-energy@${D1}`,
    provenance: 'manual-submit',
    onMain: true,
  },
  tenantaTrigger: {
    id: 'rel-tenant-a-trigger',
    kind: 'pack',
    name: 'tenants/tenant-a-energy',
    pack: 'tenants/tenant-a-energy',
    version: '0.1.5',
    digest: D2,
    image: `${REG}/packs/tenants/tenant-a-energy@${D2}`,
    provenance: 'trigger-main',
    onMain: true,
  },
  spokeBase: {
    id: 'rel-spoke-base',
    kind: 'pack',
    name: 'spoke-base',
    pack: 'spoke-base',
    version: '0.2.1',
    digest: D2,
    image: `${REG}/packs/spoke-base@${D2}`,
    provenance: 'trigger-main',
    onMain: true,
  },
  brightwireManual: {
    id: 'rel-bw-manual',
    kind: 'pack',
    name: 'tenants/example',
    pack: 'tenants/example',
    version: '0.1.6',
    digest: D1,
    image: `${REG}/packs/tenants/example@${D1}`,
    provenance: 'manual-submit',
    onMain: true,
  },
  brightwireTrigger: {
    id: 'rel-bw-trigger',
    kind: 'pack',
    name: 'tenants/example',
    pack: 'tenants/example',
    version: '0.1.6',
    digest: D2,
    image: `${REG}/packs/tenants/example@${D2}`,
    provenance: 'trigger-main',
    onMain: true,
  },
  offMain: {
    id: 'rel-off-main',
    kind: 'pack',
    name: 'tenants/tenant-a-energy',
    pack: 'tenants/tenant-a-energy',
    version: '0.1.9',
    digest: D2,
    image: `${REG}/packs/tenants/tenant-a-energy@${D2}`,
    provenance: 'manual-submit',
    onMain: false,
  },
  controlApi: {
    id: 'rel-control-api',
    kind: 'image',
    name: 'control-api',
    version: 'dev-abc1234',
    digest: D1,
    image: `${REG}/control-api@${D1}`,
    provenance: 'trigger-main',
    onMain: true,
  },
  serpapi: {
    id: 'rel-serpapi',
    kind: 'image',
    name: 'mcp-serpapi',
    version: null,
    digest: D2,
    image: `${REG}/mcp-serpapi@${D2}`,
    provenance: 'manual-submit',
    onMain: null,
  },
  chart: {
    id: 'rel-chart',
    kind: 'chart',
    name: 'axle-hub',
    version: '0.0.0-dev.1',
    digest: 'chart:0.0.0-dev.1',
    image: null,
    provenance: 'manual-hub',
    onMain: null,
  },
};

function build({ files = {}, secrets = null } = {}) {
  const github = new FakeGitHub({
    'policies/delegation.yaml': DELEGATION,
    'roster.yaml': ROSTER,
    'spokes/tenant-a-energy/values.yaml': TENANT_A,
    'spokes/example/values.yaml': BRIGHTWIRE,
    'hub/values.yaml': HUB,
    ...files,
  });
  const directives = new FakeDirectives();
  const audit = new FakeAudit();
  const releases = new FakeReleases(Object.values(REL));
  const requests = new Requests({
    pool: new FakeReqPool(),
    audit,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    directives,
    releases,
    secrets,
    releaseTargets: TARGETS,
    hubSlug: 'hub',
  });
  return { github, directives, audit, requests, releases };
}

// biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
function pinLines(github, pr, before) {
  const after = pr.files[Object.keys(pr.files)[0]];
  return changedLines(before, after);
}

test('fleet editors: setPathScalar walks dotted paths keeping comments; setPackPin changes exactly two lines in the depth-0 shape', () => {
  const edited = setPathScalar(HUB, 'mcp.servers.serpapi.image', `${REG}/mcp-serpapi@${D2}`);
  const diff = changedLines(HUB, edited);
  assert.equal(diff.length, 1);
  assert.match(
    diff[0].after,
    new RegExp(`^ {6}image: ${REG.replace(/[.]/g, '\\.')}/mcp-serpapi@${D2}$`),
  );
  assert.ok(PIN_LINE_RE.test(diff[0].before) && PIN_LINE_RE.test(diff[0].after));
  const top = setPathScalar(HUB, 'controlApi.image', `${REG}/control-api@${D1}`);
  assert.equal(changedLines(HUB, top).length, 1);
  assert.match(top, /# Cloud Build from axle main\.\n {2}image: .*control-api@sha256:1{64}\n/);
  assert.throws(() => setPathScalar(HUB, 'mcp.servers.crm.image', 'x'), /no mcp.servers.crm.image/);
  assert.throws(() => setPathScalar(HUB, 'mcp.servers', 'x'), /not a scalar/);
  const pinned = setPackPin(TENANT_A, { version: '0.1.4', image: REL.tenantaManual.image });
  const lines = changedLines(TENANT_A, pinned);
  assert.equal(lines.length, 2, 'only version and image change');
  for (const l of lines)
    assert.ok(PIN_LINE_RE.test(l.before) && PIN_LINE_RE.test(l.after), `depth-0 shape: ${l.after}`);
  assert.match(
    pinned,
    /# Tenant pack \(agent-packs tenants\/tenant-a-energy\); cosign-signed\.\n {2}name: tenant-tenant-a-energy\n {2}version: 0\.1\.4\n {2}# The chart schema requires a digest\.\n {2}image: /,
    'comments and order survive',
  );
  assert.throws(() => parseReleaseTargets('{"control-api": "controlApi.tag"}'), /ending in .image/);
  assert.throws(() => parseReleaseTargets('{"Bad Name": "a.image"}'), /release name/);
  // Review of #260 (1): three live spokes write `image: >-` with the reference on the next line. Editing that line
  // as a scalar would leave invalid YAML, so both editors refuse block scalars.
  const folded = TENANT_A.replace(/^ {2}image: (.*)$/m, '  image: >-\n    $1');
  assert.throws(
    () => setPackPin(folded, { version: '0.1.4', image: REL.tenantaManual.image }),
    /block scalar/,
  );
  const foldedHub = HUB.replace(/^ {2}image: (.*)$/m, '  image: |\n    $1');
  assert.throws(() => setPathScalar(foldedHub, 'controlApi.image', 'x'), /block scalar/);
  // The apply-time guard: exactly N changed lines, all pin lines before and after.
  assert.equal(assertPinHunk(TENANT_A, pinned, 2).length, 2);
  assert.throws(() => assertPinHunk(TENANT_A, pinned, 1), /changed 2 line\(s\), expected 1/);
  assert.throws(
    () => assertPinHunk(TENANT_A, TENANT_A.replace('slug: tenant-a-energy', 'slug: other'), 1),
    /not a plain pin line/,
  );
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.throws(() => assertPinHunk(TENANT_A, TENANT_A + 'extra: 1\n', 1), /line count/);
  const commented = TENANT_A.replace('version: 0.1.3', 'version: 0.1.3  # pinned by hand');
  assert.throws(
    () =>
      assertPinHunk(
        commented,
        setPackPin(commented, { version: '0.1.4', image: REL.tenantaManual.image }),
        2,
      ),
    /not a plain pin line/,
    'a trailing comment on a pin line is refused rather than shipped as a depth-0 bump',
  );
});

test('planPinChange rules: own tenant pack, canary-only for manual provenance, off-main refused, image targets from RELEASE_TARGETS', () => {
  const opts = { canary: 'tenant-a-energy', releaseTargets: TARGETS };
  const req = (slug, kind, payload) => ({ slug, kind, payload });
  assert.equal(
    planPinChange(req('tenant-a-energy', 'pack-pin', { releaseId: 'x' }), REL.tenantaManual, opts)
      .path,
    'spokes/tenant-a-energy/values.yaml',
  );
  assert.equal(
    planPinChange(req('tenant-a-energy', 'pack-pin', { releaseId: 'x' }), REL.tenantaManual, opts)
      .lines,
    2,
  );
  assert.throws(
    () => planPinChange(req('tenant-a-energy', 'pack-pin', {}), REL.spokeBase, opts),
    /pins its own tenant pack/,
  );
  assert.throws(
    () => planPinChange(req('brightwire', 'pack-pin', {}), REL.tenantaManual, opts),
    /target canary is spoke tenant-a-energy/,
  );
  assert.throws(
    () =>
      planPinChange(
        req('example', 'pack-pin', { target: 'spoke:example' }),
        REL.brightwireManual,
        opts,
      ),
    /land on the canary only/,
  );
  assert.equal(
    planPinChange(
      req('example', 'pack-pin', { target: 'spoke:example' }),
      REL.brightwireTrigger,
      opts,
    ).path,
    'spokes/example/values.yaml',
  );
  assert.throws(
    () =>
      planPinChange(
        req('brightwire', 'pack-pin', { target: 'spoke:tenant-b' }),
        REL.brightwireTrigger,
        opts,
      ),
    /does not match request tenant/,
  );
  assert.throws(
    () => planPinChange(req('tenant-a-energy', 'pack-pin', {}), REL.offMain, opts),
    /not on main/,
  );
  assert.throws(
    () => planPinChange(req('tenant-a-energy', 'pack-pin', {}), REL.controlApi, opts),
    /not a pack/,
  );
  assert.throws(
    () =>
      planPinChange(req('tenant-a-energy', 'pack-pin', {}), REL.tenantaManual, {
        ...opts,
        canary: '',
      }),
    /roster canary unknown/,
  );
  assert.throws(
    () => planPinChange(req('tenant-a-energy', 'pack-pin', {}), null, opts),
    /unknown release/,
  );
  const img = planPinChange(
    req('hub', 'image-pin', { target: 'control-api' }),
    REL.controlApi,
    opts,
  );
  assert.equal(img.path, 'hub/values.yaml');
  assert.equal(img.lines, 1);
  assert.throws(
    () => planPinChange(req('hub', 'image-pin', { target: 'mcp-serpapi' }), REL.controlApi, opts),
    /not the target image/,
  );
  assert.throws(
    () => planPinChange(req('hub', 'image-pin', { target: 'runner' }), REL.controlApi, opts),
    /not in RELEASE_TARGETS/,
  );
  assert.throws(
    () => planPinChange(req('hub', 'image-pin', {}), REL.tenantaManual, opts),
    /not an image/,
  );
});

test('validation and delegation: pin payloads, secret-rotate names; pack-pin delegated for the canary target only, image-pin and secret-rotate never', () => {
  assert.throws(
    () => validateRequestInput({ kind: 'pack-pin', summary: 'pin it', payload: {} }),
    /payload.releaseId/,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'pack-pin',
        summary: 'pin it',
        payload: { releaseId: 'rel-tenant-a-manual', target: 'Prod!' },
      }),
    /payload.target/,
  );
  assert.equal(
    validateRequestInput({
      kind: 'image-pin',
      summary: 'pin it',
      payload: { releaseId: 'rel-control-api', target: 'control-api' },
    }).kind,
    'image-pin',
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'secret-rotate',
        summary: 'rotate',
        payload: { name: 'admin--X_API_KEY' },
      }),
    /payload.name/,
    'admin-- is not a rotatable shape',
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'secret-rotate',
        summary: 'rotate',
        payload: { name: 'platform--hub-agents--TOKEN_X', restart: 'yes' },
      }),
    /restart must be a boolean/,
  );
  const policy = parseYaml(DELEGATION);
  assert.equal(
    evaluateDelegation(policy, { kind: 'pack-pin', payload: { target: 'canary' } }).allowed,
    true,
  );
  assert.equal(
    evaluateDelegation(policy, { kind: 'pack-pin', payload: {} }).allowed,
    true,
    'default target is canary',
  );
  assert.match(
    evaluateDelegation(policy, { kind: 'pack-pin', payload: { target: 'spoke:brightwire' } })
      .reason,
    /not delegated/,
  );
  assert.match(
    evaluateDelegation(policy, { kind: 'image-pin', payload: {} }).reason,
    /not delegable/,
  );
  assert.match(
    evaluateDelegation(policy, { kind: 'secret-rotate', payload: {} }).reason,
    /not delegable/,
    'D2: human-approved through the first soak',
  );
  // Review of #260 (5): listing them in delegation.yaml changes nothing; the code refuses.
  const loose = parseYaml(
    DELEGATION.replace(
      '[budget, persona, module-optin, pack-pin]',
      '[budget, persona, module-optin, pack-pin, image-pin, secret-rotate]',
    ),
  );
  for (const k of NOT_DELEGABLE_KINDS)
    assert.equal(
      evaluateDelegation(loose, { kind: k, payload: {} }).allowed,
      false,
      `${k} stays human even when the file lists it`,
    );
});

test('adopt target resolution: canary -> roster canary pack-pin; spoke:<slug>; image name -> hub image-pin; charts refused', () => {
  const opts = { canary: 'tenant-a-energy', hubSlug: 'hub', releaseTargets: TARGETS };
  assert.deepEqual(Requests.adoptTarget(REL.tenantaManual, undefined, opts), {
    slug: 'tenant-a-energy',
    kind: 'pack-pin',
    target: 'canary',
  });
  assert.deepEqual(Requests.adoptTarget(REL.brightwireTrigger, 'spoke:brightwire', opts), {
    slug: 'brightwire',
    kind: 'pack-pin',
    target: 'spoke:brightwire',
  });
  assert.deepEqual(Requests.adoptTarget(REL.controlApi, undefined, opts), {
    slug: 'hub',
    kind: 'image-pin',
    target: 'control-api',
  });
  assert.throws(
    () => Requests.adoptTarget(REL.chart, undefined, opts),
    /chart pins are a human PR/,
  );
  assert.throws(
    () => Requests.adoptTarget(REL.tenantaManual, undefined, { ...opts, canary: '' }),
    /roster canary unknown/,
  );
  assert.throws(
    () => Requests.adoptTarget(REL.tenantaManual, 'control-api', opts),
    /adopt to canary or spoke/,
  );
  assert.throws(() => Requests.adoptTarget(REL.serpapi, 'runner', opts), /not in RELEASE_TARGETS/);
  assert.throws(
    () => Requests.adoptTarget(REL.serpapi, 'constructor', opts),
    /not in RELEASE_TARGETS/,
    'prototype keys are not targets',
  );
  assert.throws(
    () =>
      planPinChange(
        { slug: 'hub', kind: 'image-pin', payload: { target: 'constructor' } },
        REL.controlApi,
        { canary: 'tenant-a-energy', releaseTargets: TARGETS },
      ),
    /not in RELEASE_TARGETS/,
  );
  assert.throws(() => Requests.adoptTarget(null, undefined, opts), /unknown release/);
});

test('canary pack-pin: persona approval within bounds opens a two-line fleet PR on the canary values in the depth-0 shape; merge -> applied', async () => {
  const { github, requests, audit } = build();
  const r = await requests.create(
    'tenant-a-energy',
    validateRequestInput({
      kind: 'pack-pin',
      summary: 'adopt tenants/tenant-a-energy 0.1.4',
      payload: {
        releaseId: 'rel-tenant-a-manual',
        target: 'canary',
        releaseName: 'tenants/tenant-a-energy',
      },
    }),
    diego,
  );
  const approved = await requests.approve(r.id, diego, {});
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decidedBy, 'hub-agent:diego');
  assert.equal(github.prs.length, 1);
  const pr = github.prs[0];
  assert.equal(pr.branch, `request/tenant-a-energy/${r.id}`);
  assert.match(
    pr.title,
    /^pin\(tenant-a-energy\): pack tenants\/tenant-a-energy 0\.1\.4 \(sha256:1{12}, manual-submit\) \[/,
  );
  assert.match(
    pr.body,
    /\| Release \| rel-tenant-a-manual \(pack tenants\/tenant-a-energy, manual-submit, on main\) \|/,
  );
  assert.match(pr.body, /\| Digest \| `sha256:1{64}` \|/);
  assert.deepEqual(Object.keys(pr.files), ['spokes/tenant-a-energy/values.yaml']);
  const lines = pinLines(github, pr, TENANT_A);
  assert.equal(lines.length, 2, 'exactly the two pin lines change');
  for (const l of lines)
    assert.ok(
      PIN_LINE_RE.test(l.before) && PIN_LINE_RE.test(l.after),
      `depth-0 fleet-pin-bump hunk: ${l.after}`,
    );
  assert.match(pr.files['spokes/tenant-a-energy/values.yaml'], /version: 0\.1\.4\n/);
  assert.match(
    pr.files['spokes/tenant-a-energy/values.yaml'],
    new RegExp(`image: ${REG.replace(/[.]/g, '\\.')}/packs/tenants/tenant-a-energy@${D1}\\n`),
  );
  assert.equal(approved.application.mode, 'fleet-pr');
  assert.equal(approved.application.path, 'spokes/tenant-a-energy/values.yaml');
  assert.ok(
    audit.events.some((e) => e.event === 'request.pr.opened' && e.slug === 'tenant-a-energy'),
  );
  // A second pin for the same artefact while the first awaits merge is refused and parks as needs-human, even
  // when the request was created directly without the optional releaseName (review of #260, finding 4).
  const r2 = await requests.create(
    'tenant-a-energy',
    validateRequestInput({
      kind: 'pack-pin',
      summary: 'adopt again',
      payload: { releaseId: 'rel-tenant-a-trigger' },
    }),
    diego,
  );
  await assert.rejects(
    requests.approve(r2.id, diego, {}),
    (e) => e.status === 409 && /already awaiting merge/.test(e.message),
  );
  assert.equal((await requests.get(r2.id)).status, 'needs-human');
  assert.equal(github.prs.length, 1);
  // Merge -> applied.
  github.prs[0].merged = true;
  github.prs[0].state = 'closed';
  assert.equal(await requests.poll(), 1);
  assert.equal((await requests.get(r.id)).status, 'applied');
});

test('pack-pin guards at apply: spoke-base to the canary, manual-submit to a customer spoke, off-main sha -> needs-human with the reason; trigger-main to a customer spoke works with a human approver', async () => {
  const { github, requests } = build();
  for (const [slug, releaseId, target, re] of [
    ['tenant-a-energy', 'rel-spoke-base', 'canary', /pins its own tenant pack/],
    ['example', 'rel-bw-manual', 'spoke:example', /land on the canary only/],
    ['tenant-a-energy', 'rel-off-main', 'canary', /not on main/],
    ['tenant-a-energy', 'rel-nope', 'canary', /unknown release/],
  ]) {
    const r = await requests.create(
      slug,
      validateRequestInput({ kind: 'pack-pin', summary: 'adopt', payload: { releaseId, target } }),
      hub,
    );
    await assert.rejects(requests.approve(r.id, hub, human), re);
    const fresh = await requests.get(r.id);
    assert.equal(fresh.status, 'needs-human');
    assert.match(fresh.decisionNote, /application failed/);
  }
  assert.equal(github.prs.length, 0, 'nothing opened');
  const ok = await requests.create(
    'example',
    validateRequestInput({
      kind: 'pack-pin',
      summary: 'adopt',
      payload: { releaseId: 'rel-bw-trigger', target: 'spoke:example' },
    }),
    diego,
  );
  await assert.rejects(
    requests.approve(ok.id, diego, {}),
    (e) => e.status === 409 && /not delegated/.test(e.message),
    'a customer spoke is not delegated',
  );
  const applied = await requests.approve(ok.id, hub, human);
  assert.equal(applied.status, 'approved');
  assert.equal(github.prs.length, 1);
  assert.equal(pinLines(github, github.prs[0], BRIGHTWIRE).length, 2);
});

test('image-pin: never delegated; a human approver opens a one-line hub/values.yaml PR at the RELEASE_TARGETS path', async () => {
  const { github, requests } = build();
  const r = await requests.create(
    'hub',
    validateRequestInput({
      kind: 'image-pin',
      summary: 'adopt control-api',
      payload: { releaseId: 'rel-control-api', target: 'control-api', releaseName: 'control-api' },
    }),
    diego,
  );
  await assert.rejects(requests.approve(r.id, diego, {}), (e) => e.status === 409);
  assert.equal((await requests.get(r.id)).status, 'needs-human');
  const approved = await requests.approve(r.id, hub, human);
  assert.equal(approved.application.path, 'hub/values.yaml');
  const lines = pinLines(github, github.prs[0], HUB);
  assert.equal(lines.length, 1);
  assert.match(
    lines[0].after,
    new RegExp(`^ {2}image: ${REG.replace(/[.]/g, '\\.')}/control-api@${D1}$`),
  );
  const bad = await requests.create(
    'hub',
    validateRequestInput({
      kind: 'image-pin',
      summary: 'adopt',
      payload: { releaseId: 'rel-serpapi', target: 'control-api' },
    }),
    hub,
  );
  await assert.rejects(requests.approve(bad.id, hub, human), /not the target image/);
});

test('secret-rotate: human approval adds one version to an API-generated secret, audits secret.rotated, issues the restart, applies at once; foreign or denied names fail', async () => {
  const gcp = new FakeGcp();
  const saudit = new FakeAudit();
  const secrets = new Secrets({
    gcp,
    audit: saudit,
    policy: parseProvisionPolicy('{"platformNames":["platform--hub-agents--*"]}'),
    hubSlug: 'hub',
  });
  gcp.secrets['platform--hub-agents--CONTROL_API_TOKEN_DIEGO'] = {
    labels: {
      'axle-managed-by': 'control-api',
      'axle-kind': 'generate',
      'axle-bytes': '64',
      'axle-encoding': 'hex',
    },
    versions: ['axh_old_payload_0001'],
  };
  gcp.secrets['platform--hub-agents--HAND_MADE'] = {
    labels: {},
    versions: ['handmade-payload-0001'],
  };
  gcp.secrets['platform--hub-agents--FILLED_PLACEHOLDER'] = {
    labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'placeholder' },
    versions: ['vendor-key-pasted-by-casey-0001'],
  };
  gcp.secrets['tenant--brightwire--WEBHOOK_TOKEN'] = {
    labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'generate' },
    versions: ['tenant-payload-0001'],
  };
  const { requests, directives, audit } = build({ secrets });
  const r = await requests.create(
    'hub',
    validateRequestInput({
      kind: 'secret-rotate',
      summary: 'rotate diego token',
      payload: { name: 'platform--hub-agents--CONTROL_API_TOKEN_DIEGO', restart: true },
    }),
    diego,
  );
  await assert.rejects(
    requests.approve(r.id, diego, {}),
    (e) => e.status === 409,
    'D2: not delegated',
  );
  const applied = await requests.approve(r.id, hub, human);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.application.mode, 'secret-rotate');
  assert.equal(applied.application.versionCount, 2);
  assert.equal(gcp.secrets['platform--hub-agents--CONTROL_API_TOKEN_DIEGO'].versions.length, 2);
  assert.match(
    gcp.secrets['platform--hub-agents--CONTROL_API_TOKEN_DIEGO'].versions[1],
    /^[0-9a-f]{128}$/,
    'rotated with the original 64 bytes hex (finding 6)',
  );
  const restart = directives.created.find((d) => d.type === 'restart');
  assert.ok(restart);
  assert.equal(restart.slug, 'hub');
  assert.equal(applied.application.directive.id, restart.id);
  const rotated = saudit.events.find((e) => e.event === 'secret.rotated');
  assert.equal(rotated.slug, 'hub');
  assert.equal(rotated.data.requestId, r.id);
  assert.ok(
    !JSON.stringify([applied, rotated, audit.events]).includes(
      gcp.secrets['platform--hub-agents--CONTROL_API_TOKEN_DIEGO'].versions[1],
    ),
    'no payload anywhere',
  );
  // Guards: hand-made secret, another tenant's name from the hub row, deny-listed name, missing secret.
  for (const [slug, name, re] of [
    ['hub', 'platform--hub-agents--HAND_MADE', /limited to secrets this API generated/],
    ['hub', 'platform--hub-agents--FILLED_PLACEHOLDER', /limited to generated secrets/],
    ['hub', 'tenant--brightwire--WEBHOOK_TOKEN', /another tenant/],
    ['hub', 'platform--hub-agents--MISSING', /provision it first/],
  ]) {
    const x = await requests.create(
      slug,
      validateRequestInput({ kind: 'secret-rotate', summary: 'rotate', payload: { name } }),
      hub,
    );
    await assert.rejects(requests.approve(x.id, hub, human), re);
    assert.equal((await requests.get(x.id)).status, 'needs-human');
  }
  await assert.rejects(
    secrets.rotate('platform--control-api--HUB_TOKEN', { slug: 'hub' }),
    /deny list/,
  );
  await assert.rejects(
    secrets.rotate('platform--other--KEY', { slug: 'hub' }),
    /not in the provision policy/,
  );
  const t = await secrets.rotate('tenant--brightwire--WEBHOOK_TOKEN', {
    slug: 'brightwire',
    actor: 'hub',
  });
  assert.equal(t.versionCount, 2);
  assert.equal(
    gcp.secrets['platform--hub-agents--FILLED_PLACEHOLDER'].versions.length,
    1,
    'the human value is untouched',
  );
  // Finding 3: the rotation is recorded before the restart; a restart that cannot be issued is noted, the request
  // is applied, and a re-apply cannot add a second version.
  const { requests: rq2, directives: d2 } = build({ secrets });
  d2.create = async () => {
    throw new Error('configmap patch 500');
  };
  const r3 = await rq2.create(
    'hub',
    validateRequestInput({
      kind: 'secret-rotate',
      summary: 'rotate again',
      payload: { name: 'platform--hub-agents--CONTROL_API_TOKEN_DIEGO', restart: true },
    }),
    hub,
  );
  const a3 = await rq2.approve(r3.id, hub, human);
  assert.equal(a3.status, 'applied');
  assert.equal(a3.application.versionCount, 3);
  assert.match(a3.application.directiveError, /configmap patch 500/);
  assert.match(a3.decisionNote, /RESTART NOT ISSUED/);
  await assert.rejects(rq2.applyViaSecretRotate(await rq2.get(r3.id)), /already rotated/);
  assert.equal(
    gcp.secrets['platform--hub-agents--CONTROL_API_TOKEN_DIEGO'].versions.length,
    3,
    'no double rotation',
  );
});
