// Diagnostics lane (diagnostics.js; hub-agent capabilities plan 4.2, PRD 9.2 Kubernetes row): namespace
// allowlist, pod summaries that carry no env/volumes, capped and redacted logs with a `diagnostics.logs`
// audit event, events newest first and capped, Argo CD Application summaries, and the route scopes
// (diagnostics:read, grandfathered directives:diagnostic, a tenant token on its own slug, 503 when off).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { ConfigError, loadConfig } from '../src/config.js';
import {
  Diagnostics,
  diagErrorToHttp,
  summarizePod,
  validateArgoRefreshInput,
  validateLogQuery,
} from '../src/diagnostics.js';
import { HttpError } from '../src/http.js';
import { KubeClient } from '../src/k8s.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit, FakeKube } from './fakes.js';

const TENANTS = [
  { slug: 'hub', namespace: 'hub' },
  { slug: 'acme', namespace: '' },
  { slug: 'tenant-a-energy', namespace: 'tenant-a' },
];
const tenants = {
  list: async () => TENANTS.map((t) => ({ ...t })),
  get: async (slug) => TENANTS.find((t) => t.slug === slug) || null,
  mustExist: async (slug) => {
    const t = TENANTS.find((x) => x.slug === slug);
    if (!t) throw new HttpError(404, 'unknown tenant');
    return t;
  },
};
const CONFIG = {
  namespacePrefix: 'spoke-',
  platformNamespaces: ['platform', 'argocd', 'runners'],
  argocdNamespace: 'argocd',
  logMaxBytes: 4096,
  logMaxTailLines: 1000,
  hubSlug: 'hub',
};

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const ANT_KEY = 'sk-ant-api03-' + 'A'.repeat(40);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const AXH = 'axh_reliability_' + 'b'.repeat(43);

function pod(name, extra = {}) {
  return {
    metadata: {
      name,
      namespace: 'spoke-acme',
      labels: {
        'app.kubernetes.io/name': 'openclaw',
        'app.kubernetes.io/instance': name,
        'axle.dev/component': 'gateway',
        team: 'free-text',
      },
      annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"secret":"x"}' },
      ownerReferences: [{ kind: 'ReplicaSet', name: `${name}-rs` }],
    },
    spec: {
      nodeName: 'gk3-node-1',
      serviceAccountName: 'openclaw',
      containers: [
        {
          name: 'gateway',
          image: 'ghcr.io/x/openclaw:1.2.3',
          env: [{ name: 'API_KEY', value: ANT_KEY }],
          args: ['--token', 'axt_acme_zzz'],
          volumeMounts: [{ name: 'secrets', mountPath: '/var/run/s' }],
        },
        { name: 'sidecar', image: 'ghcr.io/x/sidecar:9' },
      ],
      volumes: [{ name: 'secrets', secret: { secretName: 'tenant-token' } }],
    },
    status: {
      phase: 'Running',
      startTime: '2026-09-24T08:00:00Z',
      conditions: [
        { type: 'Ready', status: 'False', reason: 'ContainersNotReady' },
        { type: 'PodScheduled', status: 'True' },
      ],
      containerStatuses: [
        {
          name: 'gateway',
          image: 'ghcr.io/x/openclaw:1.2.3',
          ready: true,
          restartCount: 2,
          state: { running: { startedAt: '2026-09-24T08:01:00Z' } },
          lastState: {
            terminated: { reason: 'OOMKilled', exitCode: 137, finishedAt: '2026-09-24T08:00:50Z' },
          },
        },
        {
          name: 'sidecar',
          image: 'ghcr.io/x/sidecar:9',
          ready: false,
          restartCount: 5,
          state: { waiting: { reason: 'CrashLoopBackOff' } },
          lastState: { terminated: { exitCode: 1, finishedAt: '2026-09-24T08:02:00Z' } },
        },
      ],
    },
    ...extra,
  };
}

function build({ kube = new FakeKube(), config = CONFIG } = {}) {
  const audit = new FakeAudit();
  const diag = new Diagnostics({ kube, tenants, audit, config });
  return { diag, kube, audit };
}

test('namespace allowlist: tenant namespaces (prefix and override), platform namespaces; anything else is 404 without a cluster call', async () => {
  const { diag, kube } = build();
  assert.equal(diag.enabled, true);
  assert.equal(
    new Diagnostics({ kube: null, tenants, audit: new FakeAudit(), config: CONFIG }).enabled,
    false,
  );
  assert.deepEqual(await diag.namespaces(), [
    { namespace: 'hub', kind: 'tenant', slug: 'hub' },
    { namespace: 'spoke-acme', kind: 'tenant', slug: 'acme' },
    { namespace: 'tenant-a', kind: 'tenant', slug: 'tenant-a-energy' },
    { namespace: 'platform', kind: 'platform' },
    { namespace: 'argocd', kind: 'platform' },
    { namespace: 'runners', kind: 'platform' },
  ]);
  assert.deepEqual(await diag.resolveNamespace('spoke-acme'), {
    namespace: 'spoke-acme',
    kind: 'tenant',
    slug: 'acme',
  });
  assert.deepEqual(await diag.resolveNamespace('tenant-a'), {
    namespace: 'tenant-a',
    kind: 'tenant',
    slug: 'tenant-a-energy',
  });
  assert.deepEqual(await diag.resolveNamespace('runners'), {
    namespace: 'runners',
    kind: 'platform',
    slug: null,
  });
  assert.equal(await diag.namespaceForSlug('acme'), 'spoke-acme');
  assert.equal(await diag.namespaceForSlug('tenant-a-energy'), 'tenant-a');
  assert.equal(await diag.namespaceForSlug('unknown'), 'spoke-unknown');
  kube.pods['kube-system'] = [pod('coredns')];
  await assert.rejects(
    diag.pods('kube-system'),
    (e) => e.status === 404 && /namespace not readable/.test(e.message),
    'an existing namespace outside the allowlist looks like a missing one',
  );
  await assert.rejects(
    diag.pods('spoke-tenant-a-energy'),
    (e) => e.status === 404,
    'the prefix form of an overridden namespace is not readable',
  );
  await assert.rejects(diag.pods('Bad_Name'), (e) => e.status === 400);
  await assert.rejects(diag.events('kube-system'), (e) => e.status === 404);
  await assert.rejects(
    diag.logs('kube-system', 'coredns', {}, { kind: 'hub' }),
    (e) => e.status === 404,
  );
});

test('pods: summary with ready/restarts/owner/state; never env, volumes, args, annotations or service account', async () => {
  const { diag, kube } = build();
  kube.pods['spoke-acme'] = [pod('openclaw-b'), pod('openclaw-a')];
  const out = await diag.pods('spoke-acme');
  assert.equal(out.namespace, 'spoke-acme');
  assert.equal(out.count, 2);
  assert.deepEqual(
    out.pods.map((p) => p.name),
    ['openclaw-a', 'openclaw-b'],
    'sorted by name',
  );
  const p = out.pods[0];
  assert.equal(p.phase, 'Running');
  assert.equal(p.ready, '1/2');
  assert.equal(p.restarts, 7);
  assert.equal(p.node, 'gk3-node-1');
  assert.deepEqual(p.owner, { kind: 'ReplicaSet', name: 'openclaw-a-rs' });
  assert.deepEqual(
    p.labels,
    {
      'app.kubernetes.io/name': 'openclaw',
      'app.kubernetes.io/instance': 'openclaw-a',
      'axle.dev/component': 'gateway',
    },
    'only the identity labels',
  );
  assert.deepEqual(p.conditions[0], {
    type: 'Ready',
    status: 'False',
    reason: 'ContainersNotReady',
  });
  assert.deepEqual(p.containers[0], {
    name: 'gateway',
    image: 'ghcr.io/x/openclaw:1.2.3',
    ready: true,
    restartCount: 2,
    state: 'running',
    startedAt: '2026-09-24T08:01:00Z',
    lastState: { reason: 'OOMKilled', exitCode: 137, finishedAt: '2026-09-24T08:00:50Z' },
  });
  assert.equal(p.containers[1].state, 'waiting');
  assert.equal(p.containers[1].reason, 'CrashLoopBackOff');
  assert.equal(p.containers[1].lastState.exitCode, 1);
  const json = JSON.stringify(out);
  for (const leak of [
    'env',
    'volumes',
    'volumeMounts',
    'args',
    'annotations',
    'serviceAccount',
    ANT_KEY,
    'axt_acme',
    'team',
    'last-applied',
  ]) {
    assert.ok(
      !json.includes(`"${leak}"`) && !json.includes(leak === 'env' ? 'API_KEY' : leak),
      `summary carries no ${leak}`,
    );
  }
  const term = summarizePod({
    metadata: { name: 'job-x' },
    spec: { containers: [{ name: 'c', image: 'i' }] },
    status: {
      phase: 'Succeeded',
      containerStatuses: [
        {
          name: 'c',
          ready: false,
          restartCount: 0,
          state: {
            terminated: { reason: 'Completed', exitCode: 0, startedAt: 'a', finishedAt: 'b' },
          },
        },
      ],
    },
  });
  assert.deepEqual(term.containers[0], {
    name: 'c',
    image: 'i',
    ready: false,
    restartCount: 0,
    state: 'terminated',
    reason: 'Completed',
    exitCode: 0,
    startedAt: 'a',
    finishedAt: 'b',
    lastState: null,
  });
  assert.equal(term.owner, null);
  assert.deepEqual(term.labels, {});
  assert.equal(summarizePod({}).phase, 'Unknown');
});

test('logs: default and max tailLines, limitBytes, truncated flag, redaction of provider and Axle tokens, audit slug per namespace kind', async () => {
  const { diag, kube, audit } = build();
  const line = `2026-09-24T08:00:00Z auth ok key=${ANT_KEY} bearer ${AXH}\n`;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  kube.logs['spoke-acme/openclaw-a'] = line + 'plain line\n';
  kube.logs['spoke-acme/openclaw-a/sidecar'] = 'sidecar says hi\n';
  kube.logs['platform/control-api-0'] = 'x'.repeat(10_000);
  const agent = { kind: 'hub-agent', persona: 'reliability', scopes: ['diagnostics:read'] };
  const out = await diag.logs('spoke-acme', 'openclaw-a', {}, agent);
  assert.equal(out.pod, 'openclaw-a');
  assert.equal(out.container, null);
  assert.equal(out.tailLines, 200);
  assert.equal(out.previous, false);
  assert.equal(out.truncated, false);
  assert.ok(!out.text.includes(ANT_KEY) && !out.text.includes(AXH), 'tokens never leave');
  assert.match(out.text, /key=\[redacted:anthropic-key\] bearer \[redacted:axle-token\]/);
  assert.match(out.text, /plain line/);
  assert.deepEqual(out.redactions, { 'anthropic-key': 1, 'axle-token': 1 });
  assert.equal(out.redacted, 2);
  assert.equal(
    out.bytes,
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    Buffer.byteLength(line + 'plain line\n'),
    'bytes counts the raw read, before redaction',
  );
  assert.deepEqual(
    kube.logCalls[0].params,
    { tailLines: 200, limitBytes: 4096 },
    'defaults; container/since/previous omitted',
  );
  const ev = audit.events[0];
  assert.equal(ev.event, 'diagnostics.logs');
  assert.equal(ev.slug, 'acme', 'tenant namespace -> tenant slug');
  assert.equal(ev.actor, 'hub-agent:reliability');
  assert.equal(ev.subject, 'spoke-acme/openclaw-a');
  assert.deepEqual(ev.data, {
    tailLines: 200,
    sinceSeconds: null,
    previous: false,
    bytes: out.bytes,
    redactions: 2,
  });
  assert.ok(
    !JSON.stringify(ev).includes('redacted:') && !JSON.stringify(ev).includes('plain line'),
    'audit carries counts, never text',
  );

  const q = new URLSearchParams('container=sidecar&tailLines=5000&sinceSeconds=600&previous=true');
  await assert.rejects(
    diag.logs('spoke-acme', 'openclaw-a', q, agent),
    (e) => e.status === 400 && /tailLines/.test(e.message),
    'over the cap is 400, not silently clamped',
  );
  q.set('tailLines', '1000');
  const side = await diag.logs('spoke-acme', 'openclaw-a', q, agent);
  assert.equal(side.container, 'sidecar');
  assert.equal(side.tailLines, 1000);
  assert.equal(side.previous, true);
  assert.equal(side.sinceSeconds, 600);
  assert.deepEqual(kube.logCalls[1].params, {
    container: 'sidecar',
    tailLines: 1000,
    sinceSeconds: 600,
    previous: 'true',
    limitBytes: 4096,
  });
  assert.equal(audit.events[1].subject, 'spoke-acme/openclaw-a/sidecar');

  const big = await diag.logs('platform', 'control-api-0', {}, { kind: 'hub' });
  assert.equal(big.bytes, 4096);
  assert.equal(big.truncated, true);
  assert.equal(audit.events[2].slug, 'hub', 'platform namespace -> hub slug');
  assert.equal(audit.events[2].actor, 'hub');

  await assert.rejects(
    diag.logs('spoke-acme', 'missing', {}, agent),
    (e) => e.status === 404 && /pod not found/.test(e.message),
  );
  await assert.rejects(
    diag.logs('spoke-acme', 'openclaw-a', { container: 'nope' }, agent),
    (e) => e.status === 404 && /container not found/.test(e.message),
  );
  await assert.rejects(diag.logs('spoke-acme', 'Bad Pod', {}, agent), (e) => e.status === 400);
  await assert.rejects(
    diag.logs('spoke-acme', 'openclaw-a', { container: 'UPPER' }, agent),
    (e) => e.status === 400,
  );
  await assert.rejects(
    diag.logs('spoke-acme', 'openclaw-a', { sinceSeconds: '90000' }, agent),
    (e) => e.status === 400,
  );
  await assert.rejects(
    diag.logs('spoke-acme', 'openclaw-a', { tailLines: 'ten' }, agent),
    (e) => e.status === 400,
  );
  const aliased = await diag.logs('spoke-acme', 'openclaw-a', { tail: '5' }, agent);
  assert.equal(aliased.tailLines, 5, 'query tail is tailLines');
  assert.equal(kube.logCalls.at(-1).params.tailLines, 5);
  await assert.rejects(
    diag.logs('spoke-acme', 'openclaw-a', { tail: '5', tailLines: '6' }, agent),
    (e) => e.status === 400 && /disagree/.test(e.message),
  );
  assert.equal(audit.events.length, 4, 'a refused read is not audited as a read');
  assert.equal(
    validateLogQuery({}, { maxTailLines: 50 }).tailLines,
    50,
    'default never exceeds the cap',
  );
  assert.equal(validateLogQuery({ tail: '5' }, { maxTailLines: 200 }).tailLines, 5);
});

test('events: newest first by lastTimestamp/eventTime/firstTimestamp, capped, messages redacted and capped', async () => {
  const { diag, kube } = build();
  const ev = (reason, ts, extra = {}) => ({
    type: 'Warning',
    reason,
    message: `m ${reason}`,
    involvedObject: { kind: 'Pod', name: 'p' },
    count: 3,
    firstTimestamp: '2026-09-24T07:00:00Z',
    lastTimestamp: ts,
    source: { component: 'kubelet' },
    ...extra,
  });
  kube.events['spoke-acme'] = [
    ev('Old', '2026-09-24T08:00:00Z'),
    ev('New', '2026-09-24T09:00:00Z'),
    ev('Series', null, {
      eventTime: '2026-09-24T08:30:00Z',
      series: { count: 7, lastObservedTime: '2026-09-24T08:31:00Z' },
      count: undefined,
      reportingComponent: 'scheduler',
      source: {},
    }),
    ev('Leaky', '2026-09-24T07:30:00Z', {
      message:
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        `pull failed for https://user:${'p'.repeat(12)}@registry.example/img ` + 'z'.repeat(600),
    }),
  ];
  const out = await diag.events('spoke-acme', new URLSearchParams(''));
  assert.deepEqual(
    out.events.map((e) => e.reason),
    ['New', 'Series', 'Old', 'Leaky'],
  );
  assert.equal(out.count, 4);
  assert.deepEqual(out.events[0], {
    type: 'Warning',
    reason: 'New',
    message: 'm New',
    object: { kind: 'Pod', name: 'p' },
    count: 3,
    firstAt: '2026-09-24T07:00:00Z',
    lastAt: '2026-09-24T09:00:00Z',
    source: 'kubelet',
  });
  assert.equal(out.events[1].count, 7);
  assert.equal(out.events[1].source, 'scheduler');
  assert.equal(out.events[1].lastAt, '2026-09-24T08:31:00Z');
  const leaky = out.events[3].message;
  assert.match(leaky, /\[redacted:basic-auth-url\]/);
  assert.ok(!leaky.includes('p'.repeat(12)));
  assert.ok(leaky.length <= 501, 'capped at 500 chars plus the ellipsis');
  const two = await diag.events('spoke-acme', new URLSearchParams('limit=2'));
  assert.deepEqual(
    two.events.map((e) => e.reason),
    ['New', 'Series'],
  );
  await assert.rejects(
    diag.events('spoke-acme', new URLSearchParams('limit=501')),
    (e) => e.status === 400,
  );
  await assert.rejects(
    diag.events('spoke-acme', new URLSearchParams('limit=0')),
    (e) => e.status === 400,
  );
  const empty = await diag.events('runners', {});
  assert.deepEqual(empty, { namespace: 'runners', count: 0, events: [] });
});

test('argo: summary lists only out-of-sync or unhealthy resources, redacts messages, sorts by name; one by name; 404 passthrough', async () => {
  const { diag, kube } = build();
  const res = (kind, name, status, health, message) => ({
    group: kind === 'Deployment' ? 'apps' : '',
    kind,
    namespace: 'spoke-acme',
    name,
    status,
    health: health ? { status: health, message } : undefined,
  });
  kube.apps.argocd = [
    {
      metadata: { name: 'spoke-zeta' },
      spec: {
        project: 'spokes',
        source: {
          repoURL: 'https://github.com/org/fleet',
          path: 'spokes/zeta',
          targetRevision: 'main',
        },
      },
      status: {
        sync: { status: 'Synced', revision: 'abcdef1234567890' },
        health: { status: 'Healthy' },
        resources: [res('Deployment', 'gw', 'Synced', 'Healthy'), res('ConfigMap', 'cm', 'Synced')],
      },
    },
    {
      metadata: { name: 'spoke-acme' },
      spec: {
        project: 'spokes',
        source: {
          repoURL: 'https://github.com/org/fleet',
          path: 'spokes/acme',
          targetRevision: 'main',
          chart: 'axle-spoke',
        },
      },
      status: {
        sync: {
          status: 'OutOfSync',
          revision: '0123456789abcdef',
          comparedTo: { source: { targetRevision: 'main' } },
        },
        health: { status: 'Degraded', message: `gateway crashloop; token=${ANT_KEY}` },
        operationState: {
          phase: 'Failed',
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          message: 'hook failed ' + 'q'.repeat(700),
          startedAt: '2026-09-24T08:00:00Z',
          finishedAt: '2026-09-24T08:01:00Z',
          syncResult: { revision: 'fedcba9876543210' },
        },
        conditions: [
          {
            type: 'SyncError',
            message: `denied ${AXH}`,
            lastTransitionTime: '2026-09-24T08:01:00Z',
          },
        ],
        resources: [
          res('Deployment', 'gw', 'OutOfSync', 'Degraded', `back-off restarting; ${AXH}`),
          res('Service', 'svc', 'Synced', 'Healthy'),
          res('ConfigMap', 'cm', 'Synced'),
          res('Deployment', 'sidecar', 'Synced', 'Progressing'),
          ...Array.from({ length: 30 }, (_, i) => res('Secret', `s${i}`, 'OutOfSync')),
        ],
      },
    },
  ];
  const out = await diag.argoApplications();
  assert.equal(out.namespace, 'argocd');
  assert.deepEqual(
    out.applications.map((a) => a.name),
    ['spoke-acme', 'spoke-zeta'],
  );
  const acme = out.applications[0];
  assert.deepEqual(acme.source, {
    repoURL: 'https://github.com/org/fleet',
    path: 'spokes/acme',
    targetRevision: 'main',
    chart: 'axle-spoke',
  });
  assert.deepEqual(acme.sync, {
    status: 'OutOfSync',
    revision: '0123456789ab',
    comparedToRevision: 'main',
  });
  assert.equal(acme.health.status, 'Degraded');
  assert.match(acme.health.message, /token=\[redacted:anthropic-key\]/);
  assert.equal(acme.operation.phase, 'Failed');
  assert.equal(acme.operation.revision, 'fedcba987654');
  assert.ok(acme.operation.message.length <= 501);
  assert.match(acme.conditions[0].message, /denied \[redacted:axle-token\]/);
  assert.deepEqual(acme.resourceCounts, { total: 34, outOfSync: 31, unhealthy: 2 });
  assert.equal(acme.resources.length, 25, 'capped');
  assert.deepEqual(acme.resources[0], {
    group: 'apps',
    kind: 'Deployment',
    namespace: 'spoke-acme',
    name: 'gw',
    status: 'OutOfSync',
    health: 'Degraded',
    message: 'back-off restarting; [redacted:axle-token]',
  });
  assert.deepEqual(
    acme.resources[1],
    {
      group: 'apps',
      kind: 'Deployment',
      namespace: 'spoke-acme',
      name: 'sidecar',
      status: 'Synced',
      health: 'Progressing',
      message: '',
    },
    'healthy and synced entries are skipped',
  );
  assert.ok(!JSON.stringify(out).includes(ANT_KEY) && !JSON.stringify(out).includes(AXH));
  const zeta = out.applications[1];
  assert.deepEqual(zeta.resources, []);
  assert.equal(zeta.operation, null);
  assert.deepEqual(zeta.resourceCounts, { total: 2, outOfSync: 0, unhealthy: 0 });
  assert.deepEqual(zeta.sync, { status: 'Synced', revision: 'abcdef123456' });
  const one = await diag.argoApplications({ name: 'spoke-zeta' });
  assert.equal(one.count, 1);
  assert.equal(one.applications[0].name, 'spoke-zeta');
  await assert.rejects(
    diag.argoApplications({ name: 'nope' }),
    (e) => e.status === 404 && /application not found/.test(e.message),
  );
  await assert.rejects(diag.argoApplications({ name: 'Bad Name' }), (e) => e.status === 400);
});

test('diagErrorToHttp: 404 names the thing, 403 blames the cluster role as 502, anything else is 502 unavailable; HttpErrors pass', () => {
  assert.equal(
    diagErrorToHttp(Object.assign(new Error('x'), { status: 404 }), 'pod').message,
    'pod not found',
  );
  const forbidden = diagErrorToHttp(Object.assign(new Error('x'), { status: 403 }), 'events');
  assert.equal(forbidden.status, 502);
  assert.match(forbidden.message, /not permitted to read events \(cluster role\)/);
  const down = diagErrorToHttp(new Error('ECONNREFUSED'), 'pods');
  assert.equal(down.status, 502);
  assert.equal(down.message, 'kubernetes unavailable');
  const passthrough = diagErrorToHttp(Object.assign(new Error('x'), { status: 500 }), 'pods');
  assert.equal(passthrough.status, 502);
});

test('Argo refresh input is typed and redacts secrets before audit', () => {
  assert.equal(
    validateArgoRefreshInput({ reason: 'stale app state', ticket: 'HC10-1' }).ticket,
    'HC10-1',
  );
  assert.match(
    validateArgoRefreshInput({ reason: `suspect ${ANT_KEY} stale` }).reason,
    /\[redacted:anthropic-key\]/,
  );
  for (const body of [
    {},
    { reason: 'short' },
    { reason: 'stale app state', mode: 'sync' },
    { reason: 'stale app state', ticket: 'x y' },
  ]) {
    assert.throws(
      () => validateArgoRefreshInput(body),
      (e) => e.status === 400,
    );
  }
});

test('Kubernetes Argo refresh writes only the hard-refresh annotation in the configured namespace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'argo-refresh-'));
  try {
    const tokenPath = join(dir, 'token');
    writeFileSync(tokenPath, 'test-token');
    let call;
    const kube = new KubeClient({
      apiServer: 'https://cluster.test',
      tokenPath,
      caPath: '',
      fetchImpl: async (url, opts) => {
        call = { url, opts };
        return { ok: true, text: async () => '{}' };
      },
    });
    await kube.patchArgoApplicationRefresh('argocd', 'spoke-acme');
    assert.equal(
      call.url,
      'https://cluster.test/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/spoke-acme',
    );
    assert.equal(call.opts.method, 'PATCH');
    assert.equal(call.opts.headers['content-type'], 'application/merge-patch+json');
    assert.deepEqual(JSON.parse(call.opts.body), {
      metadata: { annotations: { 'argocd.argoproj.io/refresh': 'hard' } },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Argo refresh refuses running sync and missing patch grant without a success audit', async () => {
  const { diag, kube, audit } = build();
  kube.apps.argocd = [
    { metadata: { name: 'spoke-acme' }, status: { operationState: { phase: 'Running' } } },
  ];
  const principal = { kind: 'hub' };
  await assert.rejects(
    diag.refreshArgoApplication('spoke-acme', { reason: 'stale comparison' }, principal),
    (e) => e.status === 409,
  );
  assert.equal(kube.argoRefreshes.length, 0);
  kube.apps.argocd[0].status.operationState.phase = 'Succeeded';
  kube.failArgoPatchWith = Object.assign(new Error('denied'), { status: 403 });
  await assert.rejects(
    diag.refreshArgoApplication('spoke-acme', { reason: 'stale comparison' }, principal),
    (e) => e.status === 502 && /not permitted/.test(e.message),
  );
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['diagnostics.argocd_refresh_requested', 'diagnostics.argocd_refresh_failed'],
  );
});

test('config: DIAG_* defaults, clamps and namespace validation', () => {
  const base = { HUB_TOKEN: 'x'.repeat(40), DB_HOST: 'h', DB_PASSWORD: 'p' };
  const cfg = loadConfig(base).diagnostics;
  assert.deepEqual(cfg, {
    enabled: true,
    platformNamespaces: ['platform', 'argocd', 'runners'],
    argocdNamespace: 'argocd',
    logMaxBytes: 65536,
    logMaxTailLines: 1000,
  });
  const tuned = loadConfig({
    ...base,
    DIAG_ENABLED: 'false',
    DIAG_PLATFORM_NAMESPACES: 'platform, argo-cd ,platform',
    DIAG_ARGOCD_NAMESPACE: 'argo-cd',
    DIAG_LOG_MAX_BYTES: '10',
    DIAG_LOG_MAX_TAIL_LINES: '99999',
  }).diagnostics;
  assert.deepEqual(tuned, {
    enabled: false,
    platformNamespaces: ['platform', 'argo-cd'],
    argocdNamespace: 'argo-cd',
    logMaxBytes: 4096,
    logMaxTailLines: 5000,
  });
  assert.throws(() => loadConfig({ ...base, DIAG_PLATFORM_NAMESPACES: 'Platform' }), ConfigError);
  assert.throws(
    () => loadConfig({ ...base, DIAG_PLATFORM_NAMESPACES: 'kube_system' }),
    ConfigError,
  );
  assert.throws(() => loadConfig({ ...base, DIAG_LOG_MAX_BYTES: 'lots' }), ConfigError);
});

test('routes: 401 without a token; hub-agent 403 without the scope, 200 with diagnostics:read or the legacy directives:diagnostic; tenant token only on its own slug; 503 when diagnostics is off', async () => {
  const HUB = 'H'.repeat(48);
  const toks = {
    reliability: mintHubAgentToken('reliability'),
    reader: mintHubAgentToken('reader'),
    legacy: mintHubAgentToken('main'),
    reviewer: mintHubAgentToken('gabriela'),
    acme: mintTenantToken('acme'),
  };
  const rows = {
    [toks.reliability.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'reliability',
      role: 'reliability',
      scopes: scopesForRole('reliability'),
    },
    [toks.reader.hash]: {
      id: 'reader',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'reader',
      role: 'reliability',
      scopes: ['diagnostics:read'],
    },
    [toks.legacy.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'main',
      role: 'admin',
      scopes: ['telemetry:read', 'directives:diagnostic'],
    },
    [toks.reviewer.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'gabriela',
      role: 'reviewer',
      scopes: scopesForRole('reviewer'),
    },
    [toks.acme.hash]: { id: 'd', slug: 'acme', kind: 'tenant' },
  };
  assert.ok(scopesForRole('reliability').includes('diagnostics:read'));
  assert.ok(
    !scopesForRole('reviewer').includes('diagnostics:read') &&
      !scopesForRole('reviewer').includes('directives:diagnostic'),
  );
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const { diag, kube, audit } = build();
  kube.pods['spoke-acme'] = [pod('openclaw-a')];
  kube.pods['tenant-a'] = [pod('openclaw-z')];
  kube.pods.platform = [pod('control-api-0')];
  kube.logs['spoke-acme/openclaw-a'] = `hello ${ANT_KEY}\n`;
  kube.events['spoke-acme'] = [];
  kube.apps.argocd = [{ metadata: { name: 'spoke-acme' }, spec: {}, status: {} }];
  const mk = (svc) =>
    createServer(
      createHandler({
        router: buildRouter({
          tenants,
          directives: {},
          telemetry: {},
          requests: {},
          tokens: {},
          audit,
          breakglass: {},
          ...svc,
        }),
        authenticator,
        readiness: async () => true,
      }),
    );
  const server = mk({ diagnostics: diag });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (t) => ({ headers: { authorization: `Bearer ${t}`, 'x-axle-persona': 'main' } });
  const status = (path, t) => fetch(base + path, t ? as(t) : {}).then((r) => r.status);
  try {
    assert.equal(await status('/api/diagnostics/namespaces'), 401);
    assert.equal(await status('/api/tenants/acme/pods'), 401);
    let res = await fetch(`${base}/api/diagnostics/namespaces`, as(HUB));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).count, 6);
    assert.equal(
      await status('/api/diagnostics/namespaces', toks.reviewer.token),
      403,
      'reviewer holds neither scope',
    );
    assert.equal(
      await status('/api/diagnostics/namespaces/spoke-acme/pods', toks.reviewer.token),
      403,
    );
    assert.equal(await status('/api/diagnostics/argocd/applications', toks.reviewer.token), 403);
    assert.equal(await status('/api/tenants/acme/pods', toks.reviewer.token), 403);
    res = await fetch(
      `${base}/api/diagnostics/namespaces/spoke-acme/pods`,
      as(toks.reliability.token),
    );
    assert.equal(res.status, 200, 'diagnostics:read');
    assert.equal((await res.json()).pods[0].name, 'openclaw-a');
    res = await fetch(
      `${base}/api/diagnostics/namespaces/spoke-acme/pods/openclaw-a/logs?tailLines=10`,
      as(toks.legacy.token),
    );
    assert.equal(res.status, 200, 'legacy directives:diagnostic');
    const logs = await res.json();
    assert.match(logs.text, /hello \[redacted:anthropic-key\]/);
    assert.equal(logs.tailLines, 10);
    assert.equal(
      await status('/api/diagnostics/namespaces/spoke-acme/events?limit=5', toks.legacy.token),
      200,
    );
    assert.equal(
      await status('/api/diagnostics/namespaces/kube-system/pods', toks.reliability.token),
      404,
    );
    assert.equal(await status('/api/diagnostics/namespaces/Bad/pods', toks.reliability.token), 400);
    assert.equal(
      await status('/api/diagnostics/namespaces/spoke-acme/pods/missing/logs', HUB),
      404,
    );
    assert.equal(
      await status(
        '/api/diagnostics/namespaces/spoke-acme/pods/openclaw-a/logs?tailLines=99999',
        HUB,
      ),
      400,
    );
    res = await fetch(`${base}/api/diagnostics/argocd/applications`, as(toks.reliability.token));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).count, 1);
    assert.equal(
      await status('/api/diagnostics/argocd/applications/spoke-acme', toks.reliability.token),
      200,
    );
    assert.equal(
      await status('/api/diagnostics/argocd/applications?name=spoke-acme', toks.reliability.token),
      200,
    );
    assert.equal(await status('/api/diagnostics/argocd/applications/nope', HUB), 404);
    const refreshPath = '/api/diagnostics/argocd/applications/spoke-acme/refresh';
    const postRefresh = (token, body, path = refreshPath) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal(
      (
        await fetch(`${base}${refreshPath}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
      401,
    );
    assert.equal(
      (await postRefresh(toks.reviewer.token, { reason: 'stale app state' })).status,
      403,
    );
    assert.equal(
      (await postRefresh(toks.reader.token, { reason: 'stale app state' })).status,
      403,
      'read scope does not grant refresh',
    );
    assert.equal((await postRefresh(toks.acme.token, { reason: 'stale app state' })).status, 403);
    assert.equal(
      (await postRefresh(toks.reliability.token, { reason: 'bad', mode: 'sync' })).status,
      400,
    );
    assert.equal(
      (
        await postRefresh(
          toks.reliability.token,
          { reason: 'stale app state' },
          '/api/diagnostics/argocd/applications/missing/refresh',
        )
      ).status,
      404,
    );
    res = await postRefresh(toks.reliability.token, {
      reason: 'stale app state',
      ticket: 'HC10-1',
    });
    assert.equal(res.status, 200);
    const refreshed = await res.json();
    assert.equal(refreshed.application, 'spoke-acme');
    assert.equal(refreshed.refresh, 'hard');
    assert.equal(kube.argoRefreshes.length, 1);
    assert.deepEqual(kube.argoRefreshes[0].patch, {
      metadata: { annotations: { 'argocd.argoproj.io/refresh': 'hard' } },
    });
    assert.equal(audit.events.at(-1).event, 'diagnostics.argocd_refresh');
    assert.equal(audit.events.at(-2).id, refreshed.auditId);
    assert.equal(
      (await postRefresh(HUB, { reason: 'still stale' })).status,
      409,
      'pending hard refresh is not repeated',
    );
    // Tenant aliases: own slug passes (self-diagnosis through the sidecar proxy), another slug is 403, and
    // the tenant token never reaches the namespace-addressed routes.
    res = await fetch(`${base}/api/tenants/acme/pods`, as(toks.acme.token));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).namespace, 'spoke-acme');
    assert.equal(await status('/api/tenants/tenant-a-energy/pods', toks.acme.token), 403);
    assert.equal(await status('/api/tenants/acme/pods/openclaw-a/logs', toks.acme.token), 200);
    assert.equal(await status('/api/tenants/acme/events', toks.acme.token), 200);
    assert.equal(await status('/api/diagnostics/namespaces/spoke-acme/pods', toks.acme.token), 403);
    assert.equal(await status('/api/diagnostics/namespaces', toks.acme.token), 403);
    res = await fetch(`${base}/api/tenants/tenant-a-energy/pods`, as(toks.reliability.token));
    assert.equal(res.status, 200, 'hub-agent by scope on any tenant');
    assert.equal((await res.json()).namespace, 'tenant-a', 'the tenant namespace override');
    assert.equal(await status('/api/tenants/tenant-a-energy/events', HUB), 200);
    assert.equal(await status('/api/tenants/ghost/pods', HUB), 404, 'unknown tenant');
    assert.equal(
      (await fetch(`${base}/api/tenants/acme/pods`, { method: 'POST', ...as(HUB) })).status,
      405,
      'read-only surface',
    );
    const tenantLog = audit.events
      .filter((e) => e.event === 'diagnostics.logs')
      .find((e) => e.actor.startsWith('tenant:'));
    assert.equal(tenantLog.actor, 'tenant:acme/main');
    assert.equal(tenantLog.slug, 'acme');
    assert.ok(
      !audit.events.some((e) => JSON.stringify(e).includes('sk-ant')),
      'the audit trail carries no log text',
    );
  } finally {
    server.close();
  }
  for (const svc of [
    {},
    { diagnostics: new Diagnostics({ kube: null, tenants, audit, config: CONFIG }) },
  ]) {
    const off = mk(svc);
    await new Promise((r) => off.listen(0, '127.0.0.1', r));
    try {
      const offBase = `http://127.0.0.1:${off.address().port}`;
      for (const path of [
        '/api/diagnostics/namespaces',
        '/api/tenants/acme/pods',
        '/api/diagnostics/argocd/applications',
      ]) {
        const res = await fetch(offBase + path, as(HUB));
        assert.equal(res.status, 503, path);
        assert.match((await res.json()).error, /diagnostics not available/);
      }
      assert.equal(
        (await fetch(`${offBase}/api/tenants/acme/pods`, as(toks.reviewer.token))).status,
        403,
        'scope is checked before availability',
      );
    } finally {
      off.close();
    }
  }
});
