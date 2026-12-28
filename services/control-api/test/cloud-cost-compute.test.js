// Cloud cost review unit CC2 (docs/plan/cloud-cost-review-plan.md CC2, docs/prd/cloud-cost-review-prd.md
// F1, F2, 6.1 workloads, 6.2, 6.3 compute rules, N1, N2): the compute section — `workloads` rows per
// namespace x kind x name x container, requests and limits from live pod specs (the in-cluster client the
// diagnostics routes use), a 14-day p95 per container from Managed Prometheus (max across a workload's
// pods), the PRD 6.3 proposal with Autopilot minimums, the 1:1..1:6.5 ratio clamp and the gateway memory
// floor, `oom_risk` and `idle` flags, and `billed_30d_usd` / `est_waste_usd` at the derived unit prices.
// The module registers its collectors and its `workload` row kind through CC1's registration points
// (registerGcpCostCollector, registerCloudCostRowKind); importing it here is what wires it into the report,
// and no CC1 file is edited.
//
// The fixture: the October 2026 billing half is CC1's (test/fixtures/cloud-cost/2026-10/expected-spend.json,
// read here, never rewritten); the pod specs and the Prometheus samples are this file's October stand-in
// for the sources CC2 adds, and the eleven expected rows below carry the LM-COST workload-table numbers
// (p95, ratio and est_waste within 5 percent — the CC2 method gate). Degradation: `unavailable.usage` when
// the Prometheus read fails, `unavailable.kube` when the pod list fails, the billing sections still
// answering; the negative test pins that the module builds no mutating request.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import {
  assembleWorkloads,
  COMPUTE_DEFAULTS,
  deriveUnitPrices,
  indexSamples,
  kubeFromEnv,
  PROMETHEUS_QUERIES,
  parseCpuCores,
  parseMemoryBytes,
  prometheusQueryEndpoint,
  prometheusSamples,
  proposeCompute,
  WORKLOAD_COLUMNS,
} from '../src/cloud/gcp-compute.js';
import { bqRows, GCP_COST_COLLECTORS, GcpCostAdapter } from '../src/cloud/gcp-cost.js';
import { CloudCostReport, validateCloudCostReport } from '../src/cloudcost.js';
import { KubeClient } from '../src/k8s.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';
import { HUB_JWKS, jwksFetch, makeKey, oidcConfig } from './oidc_helpers.js';

const NOW = Date.parse('2026-11-01T00:00:00Z');
const BILLING_FIXTURE = JSON.parse(
  readFileSync(
    new URL('./fixtures/cloud-cost/2026-10/expected-spend.json', import.meta.url),
    'utf8',
  ),
);
const CLOSE = 0.05; // the method gate's tolerance (plan CC2 acceptance 1, PRD G7)
const DML_RE = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|TRUNCATE|ALTER|GRANT|REVOKE)\b/i;

const GiB = 2 ** 30;
const MiB = 2 ** 20;

// ---- the October pod specs and Prometheus samples (the sources CC2 adds) ----

const pod = (namespace, name, owner, containers) => ({
  metadata: {
    name,
    namespace,
    ownerReferences: owner
      ? [{ apiVersion: 'apps/v1', kind: owner.kind, name: owner.name, uid: `u-${name}` }]
      : [],
  },
  spec: { containers },
});
const ctr = (name, cpu, memory, limits = null) => ({
  name,
  resources: { requests: { cpu, memory }, ...(limits ? { limits } : {}) },
});

const deployment = (name) => ({ kind: 'Deployment', name });

const PODS = {
  platform: [
    pod('platform', 'gateway-7f9d8c-x1', deployment('gateway'), [
      ctr('gateway', '2', '7Gi', { cpu: '2', memory: '8Gi' }),
    ]),
    pod('platform', 'gateway-7f9d8c-x2', deployment('gateway'), [
      ctr('gateway', '2', '7Gi', { cpu: '2', memory: '8Gi' }),
    ]),
    pod('platform', 'site-builder-5d6b7-p1', deployment('site-builder'), [
      ctr('builder', '500m', '1Gi'),
    ]),
    pod('platform', 'content-builder-5d6b8-p1', deployment('content-builder'), [
      ctr('builder', '500m', '1Gi'),
    ]),
    pod('platform', 'node-agent-abc1', { kind: 'DaemonSet', name: 'node-agent' }, [
      ctr('agent', '100m', '256Mi'),
    ]),
    pod('platform', 'node-agent-abc2', { kind: 'DaemonSet', name: 'node-agent' }, [
      ctr('agent', '100m', '256Mi'),
    ]),
    pod('platform', 'node-agent-abc3', { kind: 'DaemonSet', name: 'node-agent' }, [
      ctr('agent', '100m', '256Mi'),
    ]),
    pod('platform', 'hub-chat-6c7d8-p1', deployment('hub-chat'), [
      ctr('web', '250m', '512Mi'),
      ctr('worker', '250m', '512Mi'),
    ]),
    pod('platform', 'hub-chat-6c7d8-p2', deployment('hub-chat'), [
      ctr('web', '250m', '512Mi'),
      ctr('worker', '250m', '512Mi'),
    ]),
  ],
  'hub-agents': [
    pod('hub-agents', 'assistant-7e8f9-p1', deployment('assistant'), [
      ctr('assistant', '1', '2Gi', { cpu: '1', memory: '2Gi' }),
    ]),
    pod('hub-agents', 'assistant-7e8f9-p2', deployment('assistant'), [
      ctr('assistant', '1', '2Gi', { cpu: '1', memory: '2Gi' }),
    ]),
    pod('hub-agents', 'runner-4f2a-stdout', { kind: 'Job', name: 'runner-4f2a' }, [
      ctr('runner', '1', '1Gi'),
    ]),
    pod('hub-agents', 'gateway-8a9b0-p1', deployment('gateway'), [
      ctr('gateway', '1', '1536Mi', { cpu: '1', memory: '1536Mi' }),
    ]),
    pod('hub-agents', 'gateway-8a9b0-p2', deployment('gateway'), [
      ctr('gateway', '1', '1536Mi', { cpu: '1', memory: '1536Mi' }),
    ]),
  ],
  'legacy-ops': [
    pod('legacy-ops', 'ops-web-5f6a7-p1', deployment('ops-web'), [ctr('web', '500m', '1Gi')]),
    pod('legacy-ops', 'ops-web-5f6a7-p2', deployment('ops-web'), [ctr('web', '500m', '1Gi')]),
    pod('legacy-ops', 'ops-db-0', { kind: 'StatefulSet', name: 'ops-db' }, [
      ctr('proxy', '1', '2Gi'),
    ]),
  ],
  argocd: [],
};

// 14-day p95 per pod x container: cpu in cores, mem in bytes (the max across a workload's pods wins).
const SAMPLES = [
  {
    ns: 'platform',
    pod: 'gateway-7f9d8c-x1',
    container: 'gateway',
    cpu: 0.9,
    mem: Math.round(5.9 * GiB),
  },
  {
    ns: 'platform',
    pod: 'gateway-7f9d8c-x2',
    container: 'gateway',
    cpu: 0.7,
    mem: Math.round(5.2 * GiB),
  },
  {
    ns: 'platform',
    pod: 'site-builder-5d6b7-p1',
    container: 'builder',
    cpu: 0.026,
    mem: 190 * MiB,
  },
  {
    ns: 'platform',
    pod: 'content-builder-5d6b8-p1',
    container: 'builder',
    cpu: 0.024,
    mem: 175 * MiB,
  },
  { ns: 'platform', pod: 'node-agent-abc1', container: 'agent', cpu: 0.012, mem: 40 * MiB },
  { ns: 'platform', pod: 'node-agent-abc2', container: 'agent', cpu: 0.011, mem: 38 * MiB },
  { ns: 'platform', pod: 'node-agent-abc3', container: 'agent', cpu: 0.009, mem: 35 * MiB },
  { ns: 'platform', pod: 'hub-chat-6c7d8-p1', container: 'web', cpu: 0.09, mem: 210 * MiB },
  { ns: 'platform', pod: 'hub-chat-6c7d8-p2', container: 'web', cpu: 0.07, mem: 190 * MiB },
  { ns: 'platform', pod: 'hub-chat-6c7d8-p1', container: 'worker', cpu: 0.06, mem: 180 * MiB },
  { ns: 'platform', pod: 'hub-chat-6c7d8-p2', container: 'worker', cpu: 0.05, mem: 160 * MiB },
  {
    ns: 'hub-agents',
    pod: 'assistant-7e8f9-p1',
    container: 'assistant',
    cpu: 0.55,
    mem: Math.round(0.9 * GiB),
  },
  {
    ns: 'hub-agents',
    pod: 'assistant-7e8f9-p2',
    container: 'assistant',
    cpu: 0.48,
    mem: Math.round(0.75 * GiB),
  },
  {
    ns: 'hub-agents',
    pod: 'runner-4f2a-stdout',
    container: 'runner',
    cpu: 0.35,
    mem: Math.round(0.55 * GiB),
  },
  {
    ns: 'hub-agents',
    pod: 'gateway-8a9b0-p1',
    container: 'gateway',
    cpu: 0.16,
    mem: Math.round(1.2 * GiB),
  },
  {
    ns: 'hub-agents',
    pod: 'gateway-8a9b0-p2',
    container: 'gateway',
    cpu: 0.11,
    mem: Math.round(1.05 * GiB),
  },
  { ns: 'legacy-ops', pod: 'ops-web-5f6a7-p1', container: 'web', cpu: 0.02, mem: 50 * MiB },
  { ns: 'legacy-ops', pod: 'ops-web-5f6a7-p2', container: 'web', cpu: 0.015, mem: 45 * MiB },
  { ns: 'legacy-ops', pod: 'ops-db-0', container: 'proxy', cpu: 0.3, mem: Math.round(0.9 * GiB) },
];

const prometheusBody = (key) => ({
  status: 'success',
  data: {
    resultType: 'vector',
    result: SAMPLES.filter((s) => s[key] !== null && s[key] !== undefined).map((s) => ({
      metric: { namespace: s.ns, pod: s.pod, container: s.container },
      value: [1761950000, String(s[key])],
    })),
  },
});
const PROMETHEUS = { status: 200, cpu: prometheusBody('cpu'), mem: prometheusBody('mem') };

// The eleven LM-COST workload rows: requests, p95, ratios, billed and est waste at the derived unit prices
// (cpu 23.0 USD/vCPU-month, mem 2.55 USD/GiB-month on the October fixture's gkeByNamespace rows).
const EXPECTED = [
  {
    namespace: 'platform',
    kind: 'Deployment',
    name: 'gateway',
    container: 'gateway',
    pods: 2,
    cpu_req: 2,
    mem_req: 7,
    cpu_p95: 0.9,
    mem_p95: 5.9,
    ratio_cpu: 0.45,
    ratio_mem: 0.8429,
    billed: 127.7,
    proposed_cpu: 1.17,
    proposed_mem: 7,
    est_waste: 38.18,
    flags: [],
    constraint: 'gateway memory floor',
  },
  {
    namespace: 'hub-agents',
    kind: 'Deployment',
    name: 'gateway',
    container: 'gateway',
    pods: 2,
    cpu_req: 1,
    mem_req: 1.5,
    cpu_p95: 0.16,
    mem_p95: 1.2,
    ratio_cpu: 0.16,
    ratio_mem: 0.8,
    billed: 53.65,
    proposed_cpu: 0.24,
    proposed_mem: 1.5,
    est_waste: 34.96,
    flags: ['oom_risk'],
    constraint: 'ratio',
  },
  {
    namespace: 'legacy-ops',
    kind: 'Deployment',
    name: 'ops-web',
    container: 'web',
    pods: 2,
    cpu_req: 0.5,
    mem_req: 1,
    cpu_p95: 0.02,
    mem_p95: 0.0488,
    ratio_cpu: 0.04,
    ratio_mem: 0.0488,
    billed: 28.1,
    proposed_cpu: 0.1,
    proposed_mem: 0.25,
    est_waste: 22.23,
    flags: ['idle'],
    constraint: 'platform minimum',
  },
  {
    namespace: 'hub-agents',
    kind: 'Deployment',
    name: 'assistant',
    container: 'assistant',
    pods: 2,
    cpu_req: 1,
    mem_req: 2,
    cpu_p95: 0.55,
    mem_p95: 0.9,
    ratio_cpu: 0.55,
    ratio_mem: 0.45,
    billed: 56.2,
    proposed_cpu: 0.72,
    proposed_mem: 1.125,
    est_waste: 17.34,
    flags: ['oom_risk'],
    constraint: 'headroom',
  },
  {
    namespace: 'legacy-ops',
    kind: 'StatefulSet',
    name: 'ops-db',
    container: 'proxy',
    pods: 1,
    cpu_req: 1,
    mem_req: 2,
    cpu_p95: 0.3,
    mem_p95: 0.9,
    ratio_cpu: 0.3,
    ratio_mem: 0.45,
    billed: 28.1,
    proposed_cpu: 0.39,
    proposed_mem: 1.125,
    est_waste: 16.26,
    flags: [],
    constraint: 'headroom',
  },
  {
    namespace: 'hub-agents',
    kind: 'Job',
    name: 'runner-4f2a',
    container: 'runner',
    pods: 1,
    cpu_req: 1,
    mem_req: 1,
    cpu_p95: 0.35,
    mem_p95: 0.55,
    ratio_cpu: 0.35,
    ratio_mem: 0.55,
    billed: 25.55,
    proposed_cpu: 0.46,
    proposed_mem: 0.6875,
    est_waste: 13.22,
    flags: [],
    constraint: 'headroom',
  },
  {
    namespace: 'platform',
    kind: 'Deployment',
    name: 'site-builder',
    container: 'builder',
    pods: 1,
    cpu_req: 0.5,
    mem_req: 1,
    cpu_p95: 0.026,
    mem_p95: 0.1855,
    ratio_cpu: 0.052,
    ratio_mem: 0.1855,
    billed: 14.05,
    proposed_cpu: 0.1,
    proposed_mem: 0.25,
    est_waste: 11.11,
    flags: [],
    constraint: 'platform minimum',
  },
  {
    namespace: 'platform',
    kind: 'Deployment',
    name: 'content-builder',
    container: 'builder',
    pods: 1,
    cpu_req: 0.5,
    mem_req: 1,
    cpu_p95: 0.024,
    mem_p95: 0.1709,
    ratio_cpu: 0.048,
    ratio_mem: 0.1709,
    billed: 14.05,
    proposed_cpu: 0.1,
    proposed_mem: 0.25,
    est_waste: 11.11,
    flags: [],
    constraint: 'platform minimum',
  },
  {
    namespace: 'platform',
    kind: 'Deployment',
    name: 'hub-chat',
    container: 'worker',
    pods: 2,
    cpu_req: 0.25,
    mem_req: 0.5,
    cpu_p95: 0.06,
    mem_p95: 0.1758,
    ratio_cpu: 0.24,
    ratio_mem: 0.3516,
    billed: 14.05,
    proposed_cpu: 0.1,
    proposed_mem: 0.25,
    est_waste: 8.17,
    flags: [],
    constraint: 'platform minimum',
  },
  {
    namespace: 'platform',
    kind: 'Deployment',
    name: 'hub-chat',
    container: 'web',
    pods: 2,
    cpu_req: 0.25,
    mem_req: 0.5,
    cpu_p95: 0.09,
    mem_p95: 0.2051,
    ratio_cpu: 0.36,
    ratio_mem: 0.4102,
    billed: 14.05,
    proposed_cpu: 0.12,
    proposed_mem: 0.3125,
    est_waste: 6.94,
    flags: [],
    constraint: 'headroom',
  },
  {
    namespace: 'platform',
    kind: 'DaemonSet',
    name: 'node-agent',
    container: 'agent',
    pods: 3,
    cpu_req: 0.1,
    mem_req: 0.25,
    cpu_p95: 0.012,
    mem_p95: 0.0391,
    ratio_cpu: 0.12,
    ratio_mem: 0.1564,
    billed: 8.81,
    proposed_cpu: 0.1,
    proposed_mem: 0.25,
    est_waste: 0,
    flags: [],
    constraint: 'platform minimum',
  },
];

// ---- fakes ----

function fakeKube({ pods = PODS, calls = [], fail = false } = {}) {
  return {
    calls,
    async listTenantNamespaces(labelKey) {
      calls.push({ op: 'listTenantNamespaces', labelKey });
      if (fail) throw new Error('kubernetes list namespaces -> 500');
      return { items: [] };
    },
    async listPods(ns) {
      calls.push({ op: 'listPods', ns });
      if (fail) throw new Error(`kubernetes list pods ${ns} -> 500`);
      return { items: pods[ns] || [] };
    },
  };
}

function gcpFetch(calls = [], { prometheus = PROMETHEUS, bqStatus = 200 } = {}) {
  const labels = {
    'spend-by-day': 'spendByDay',
    'day-totals': 'dayTotals',
    'gke-by-namespace': 'gkeByNamespace',
    'other-lines': 'otherLines',
    'legacy-project': 'legacyProject',
  };
  const json = (code, body) => ({ ok: code < 400, status: code, json: async () => body });
  return async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : null,
    });
    const u = String(url);
    if (u.startsWith('https://monitoring.googleapis.com/')) {
      if (prometheus.status !== 200)
        return json(prometheus.status, { error: 'monitoring is down' });
      const q = decodeURIComponent(/query=([^&]+)/.exec(u)?.[1] || '');
      if (q.includes('container_cpu_core_usage_time')) return json(200, prometheus.cpu);
      if (q.includes('container_memory_used_bytes')) return json(200, prometheus.mem);
      return json(500, { error: `unexpected prometheus query ${q}` });
    }
    if (bqStatus !== 200) return json(bqStatus, { error: 'bigquery is down' });
    const body = init.body ? JSON.parse(init.body) : {};
    const label = /^-- axle-cloud-cost: ([a-z-]+)/.exec(String(body.query || ''))?.[1];
    const key = labels[label];
    if (!key) return json(500, { error: `unexpected query label ${label}` });
    return json(200, BILLING_FIXTURE.bigquery[key]);
  };
}

const SETTINGS = {
  ...BILLING_FIXTURE.settings,
  platformNamespaces: ['platform', 'hub-agents', 'legacy-ops', 'argocd'],
};

const rig = ({ fetchImpl, settings = SETTINGS, kube } = {}) =>
  new CloudCostReport({
    adapter: new GcpCostAdapter({
      project: SETTINGS.project,
      fetchImpl,
      tokenSource: async () => 'test-token',
    }),
    settings: { ...settings, ...(kube ? { kube } : { kube: fakeKube() }) },
    now: () => NOW,
  });

const close = (a, e, tol = Math.max(CLOSE * Math.abs(e), 0.01)) =>
  a !== null && a !== undefined && Math.abs(a - e) <= tol;

// ---- registration through CC1's points ----

test("the collectors and the row kind are registered through CC1's registries, in build order", () => {
  assert.deepEqual(
    GCP_COST_COLLECTORS.map((c) => c.key),
    ['billingExport', 'usage', 'kube'],
  );
  for (const c of GCP_COST_COLLECTORS) assert.equal(typeof c.run, 'function', c.key);
});

// ---- October fixture replay (the CC2 method gate: the eleven LM-COST rows) ----

test('fixture: pod specs + p95 samples + billing rows build the eleven workload rows within 5 percent', async () => {
  const out = await rig({ fetchImpl: gcpFetch() }).read('30d');
  const check = validateCloudCostReport(out);
  assert.deepEqual(check.errors, [], 'schema-valid cloud-cost-report.v1');
  assert.deepEqual(out.unavailable, {}, 'every source answered');
  assert.equal(
    out.spend.length,
    BILLING_FIXTURE.expected.spend_rows,
    'the billing sections still answer',
  );

  assert.equal(out.workloads.length, EXPECTED.length, 'eleven rows');
  assert.ok(
    out.workloads.length > 0 &&
      out.workloads.every(
        (r, i, a) => i === 0 || (a[i - 1].est_waste_usd ?? -1) >= (r.est_waste_usd ?? -1),
      ),
    'ranked by est_waste_usd',
  );

  for (const exp of EXPECTED) {
    const row = out.workloads.find(
      (r) =>
        r.namespace === exp.namespace &&
        r.kind === exp.kind &&
        r.name === exp.name &&
        r.container === exp.container,
    );
    assert.ok(row, `row ${exp.namespace}/${exp.kind}/${exp.name}/${exp.container}`);
    assert.deepEqual(Object.keys(row), [
      'namespace',
      'kind',
      'name',
      'container',
      'pods',
      'cpu_req',
      'cpu_p95_14d',
      'mem_req',
      'mem_p95_14d',
      'ratio_cpu',
      'ratio_mem',
      'billed_30d_usd',
      'proposal',
      'est_waste_usd',
      'flags',
    ]);
    assert.equal(row.pods, exp.pods, `${exp.name} pods`);
    assert.ok(
      close(row.cpu_req, exp.cpu_req),
      `${exp.name} cpu_req ${row.cpu_req} vs ${exp.cpu_req}`,
    );
    assert.ok(
      close(row.mem_req, exp.mem_req),
      `${exp.name} mem_req ${row.mem_req} vs ${exp.mem_req}`,
    );
    assert.ok(
      close(row.cpu_p95_14d, exp.cpu_p95, Math.max(CLOSE * exp.cpu_p95, 0.001)),
      `${exp.name} cpu p95 ${row.cpu_p95_14d} vs ${exp.cpu_p95}`,
    );
    assert.ok(
      close(row.mem_p95_14d, exp.mem_p95, Math.max(CLOSE * exp.mem_p95, 0.001)),
      `${exp.name} mem p95 ${row.mem_p95_14d} vs ${exp.mem_p95}`,
    );
    assert.ok(
      close(row.ratio_cpu, exp.ratio_cpu, Math.max(CLOSE * exp.ratio_cpu, 0.001)),
      `${exp.name} ratio_cpu ${row.ratio_cpu} vs ${exp.ratio_cpu}`,
    );
    assert.ok(
      close(row.ratio_mem, exp.ratio_mem, Math.max(CLOSE * exp.ratio_mem, 0.001)),
      `${exp.name} ratio_mem ${row.ratio_mem} vs ${exp.ratio_mem}`,
    );
    assert.ok(
      close(row.billed_30d_usd, exp.billed),
      `${exp.name} billed ${row.billed_30d_usd} vs ${exp.billed}`,
    );
    assert.ok(
      close(row.est_waste_usd, exp.est_waste),
      `${exp.name} est_waste ${row.est_waste_usd} vs ${exp.est_waste}`,
    );
    assert.deepEqual(row.flags, exp.flags, `${exp.name} flags`);
    assert.ok(row.proposal, `${exp.name} proposal`);
    assert.equal(row.proposal.cpu, exp.proposed_cpu, `${exp.name} proposed_cpu`);
    assert.equal(row.proposal.mem, exp.proposed_mem, `${exp.name} proposed_mem`);
    assert.match(row.proposal.constraint, new RegExp(exp.constraint), `${exp.name} constraint`);
    for (const v of Object.values(row))
      assert.ok(
        v === null || ['string', 'number', 'object', 'boolean'].includes(typeof v),
        'identifiers and numbers only (PRD N2)',
      );
  }

  // the p95 is the max across the pods of a workload (the gateway replicas differ)
  const gateway = out.workloads.find((r) => r.namespace === 'platform' && r.name === 'gateway');
  assert.equal(gateway.cpu_p95_14d, 0.9);
  assert.equal(gateway.mem_p95_14d, 5.9);
});

test('fixture: billed from requests at the derived prices matches the namespace bill where every workload is sampled', async () => {
  const out = await rig({ fetchImpl: gcpFetch() }).read('30d');
  // hub-agents and legacy-ops are fully sampled: billed_30d_usd over their rows equals the gkeByNamespace
  // 30-day cost of those namespaces (platform is only partly sampled — six of its workloads).
  assert.deepEqual(deriveUnitPrices(bqRows(BILLING_FIXTURE.bigquery.gkeByNamespace)), {
    cpu: 23,
    mem: 2.55,
  });
  for (const ns of ['hub-agents', 'legacy-ops']) {
    const billed = out.workloads
      .filter((r) => r.namespace === ns)
      .reduce((s, r) => s + r.billed_30d_usd, 0);
    const gke = bqRows(BILLING_FIXTURE.bigquery.gkeByNamespace)
      .filter((r) => r.namespace === ns)
      .reduce((s, r) => s + r.cost_usd, 0);
    assert.ok(close(billed, gke), `${ns}: billed ${billed} vs gke cost ${gke}`);
  }
});

test('fixture: shape=rows carries the workload row kind, scalar columns only', async () => {
  const report = rig({ fetchImpl: gcpFetch() });
  const out = await report.read('30d');
  const rows = report.rows(out);
  const kinds = [...new Set(rows.map((r) => r.row_kind))];
  assert.deepEqual(kinds.sort(), ['spend', 'summary', 'workload']);
  const workloads = rows.filter((r) => r.row_kind === 'workload');
  assert.equal(workloads.length, EXPECTED.length);
  for (const r of workloads) {
    assert.deepEqual(Object.keys(r), ['row_kind', 'provider', 'snapshot_at', ...WORKLOAD_COLUMNS]);
    assert.deepEqual([...new Set(workloads.map((w) => w.provider))], ['gcp']);
    for (const v of Object.values(r))
      assert.ok(
        v === null || ['string', 'number', 'boolean'].includes(typeof v),
        'scalar columns only (the dataset contract)',
      );
  }
  const flagged = workloads.find((r) => r.name === 'assistant');
  assert.equal(flagged.flags, 'oom_risk');
  const idle = workloads.find((r) => r.name === 'ops-web');
  assert.equal(idle.flags, 'idle');
  assert.equal(workloads.find((r) => r.name === 'site-builder').flags, '');
});

// ---- proposal maths (PRD 6.3, pinned as pure functions) ----

test('proposal maths: the builder at 500m/1Gi and p95 0.026/190MiB proposes 100m/256Mi', () => {
  const p = proposeCompute({ cpu_req: 0.5, mem_req: 1, cpu_p95: 0.026, mem_p95: 0.1855 });
  assert.equal(p.cpu, 0.1);
  assert.equal(p.mem, 0.25);
  assert.match(p.constraint, /platform minimum/);
});

test('proposal maths: an active gateway at mem p95 5.9 GiB proposes no memory cut (the floor rule)', () => {
  const p = proposeCompute({ cpu_req: 2, mem_req: 7, cpu_p95: 0.9, mem_p95: 5.9, gateway: true });
  assert.equal(p.mem, 7, 'memory never cut on gateways');
  assert.equal(p.cpu, 1.17, 'cpu still proposed at p95 + 30 percent');
  assert.match(p.constraint, /gateway memory floor/);
});

test('proposal maths: the Autopilot ratio clamps in both directions, rounding up only', () => {
  // the spoke-edge gateway: mem 1.5 GiB at cpu 0.21 breaks the 1:6.5 ratio, so cpu is rounded up
  const clamped = proposeCompute({
    cpu_req: 1,
    mem_req: 1.5,
    cpu_p95: 0.16,
    mem_p95: 1.2,
    gateway: true,
  });
  assert.equal(clamped.cpu, 0.24);
  assert.equal(clamped.mem, 1.5);
  assert.match(clamped.constraint, /ratio \(1:6\.5\) raised cpu/);
  // a cpu-heavy proposal below the 1:1 ratio raises memory instead
  const raised = proposeCompute({ cpu_req: 1, mem_req: 1, cpu_p95: 0.9, mem_p95: 0.05 });
  assert.equal(raised.cpu, 1.17);
  assert.equal(raised.mem, 1.1875);
  assert.match(raised.constraint, /ratio \(1:1\) raised memory/);
});

test('proposal maths: headroom is a setting, and missing values propose nothing', () => {
  assert.equal(proposeCompute({ cpu_req: 0.5 }), null);
  assert.equal(proposeCompute({}, {}), null);
  const p = proposeCompute(
    { cpu_req: 1, mem_req: 2, cpu_p95: 0.5, mem_p95: 1 },
    { cpu_pct: 100, mem_pct: 50 },
  );
  assert.equal(p.cpu, 1);
  assert.equal(p.mem, 1.5);
  assert.match(p.constraint, /p95 \+ 100% cpu \/ 50% memory headroom/);
  assert.equal(COMPUTE_DEFAULTS.headroom.cpu_pct, 30);
  assert.equal(COMPUTE_DEFAULTS.headroom.mem_pct, 25);
  assert.equal(COMPUTE_DEFAULTS.headroom.gateway_mem_floor_gib, 1);
});

test('quantities: k8s resource strings parse, and the prometheus vector reduces', () => {
  assert.equal(parseCpuCores('500m'), 0.5);
  assert.equal(parseCpuCores('2'), 2);
  assert.equal(parseCpuCores('100m'), 0.1);
  assert.equal(parseCpuCores(''), null);
  assert.equal(parseCpuCores('abc'), null);
  assert.equal(parseMemoryBytes('256Mi'), 256 * MiB);
  assert.equal(parseMemoryBytes('1.5Gi'), 1.5 * GiB);
  assert.equal(parseMemoryBytes('1536Mi'), 1.5 * GiB);
  assert.equal(parseMemoryBytes('1024M'), 1024e6);
  assert.equal(parseMemoryBytes('7Gi'), 7 * GiB);
  assert.equal(parseMemoryBytes(null), null);

  const body = {
    status: 'success',
    data: {
      resultType: 'vector',
      result: [
        { metric: { namespace: 'platform', pod: 'p1', container: 'gateway' }, value: [1, '0.9'] },
        {
          metric: { namespace: 'platform', pod: 'p1', container: 'side' },
          value: [1, 'nan-string'],
        },
      ],
    },
  };
  assert.deepEqual(prometheusSamples(body), [
    { namespace: 'platform', pod: 'p1', container: 'gateway', value: 0.9 },
  ]);
  assert.throws(() => prometheusSamples({ status: 'error' }), /instant vector/);
  assert.deepEqual([...indexSamples(prometheusSamples(body)).keys()], ['platform|p1|gateway']);
  assert.equal(
    prometheusQueryEndpoint('example-hub-project'),
    'https://monitoring.googleapis.com/v1/projects/example-hub-project/location/global/prometheus/api/v1/query',
  );
});

test('the in-cluster client is built from env only inside the cluster, and k8s off disables the source', () => {
  assert.equal(kubeFromEnv({}), null, 'no in-cluster env: not configured, never a request');
  assert.equal(kubeFromEnv({ K8S_ENABLED: 'false', KUBERNETES_SERVICE_HOST: '10.0.0.1' }), null);
  const kube = kubeFromEnv({ KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' });
  assert.ok(kube instanceof KubeClient);
  assert.equal(kube.apiServer, 'https://10.0.0.1:443');
});

// ---- degradation (PRD F1, F4: reasons, never crashes; spend still answers) ----

test('degradation: a failed Prometheus read is unavailable.usage; spend still answers; workloads null', async () => {
  const out = await rig({
    fetchImpl: gcpFetch([], { prometheus: { status: 500, cpu: null, mem: null } }),
  }).read('30d');
  assert.match(out.unavailable.usage, /usage metrics unreadable/);
  assert.equal(out.workloads, null);
  assert.equal(out.spend.length, BILLING_FIXTURE.expected.spend_rows);
  assert.equal(out.unavailable.kube, undefined, 'the kube source is not blamed');
  assert.deepEqual(
    validateCloudCostReport(out).errors,
    [],
    'a degraded report is still schema-valid',
  );
});

test('degradation: a failed pod list is unavailable.kube; spend still answers; workloads null', async () => {
  const out = await rig({ fetchImpl: gcpFetch(), kube: fakeKube({ fail: true }) }).read('30d');
  assert.match(out.unavailable.kube, /pod specs unreadable/);
  assert.equal(out.workloads, null);
  assert.equal(out.spend.length, BILLING_FIXTURE.expected.spend_rows);
  assert.equal(out.unavailable.usage, undefined, 'the usage source is not blamed');
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('degradation: absent settings leave every source named, the report still 200-shaped', async () => {
  const out = await new CloudCostReport({ now: () => NOW }).read('30d');
  assert.deepEqual(Object.keys(out.unavailable).sort(), ['billingExport', 'kube', 'usage']);
  assert.match(out.unavailable.billingExport, /GCP_BILLING_EXPORT_TABLE_REFS/);
  assert.equal(out.spend, null);
  assert.equal(out.workloads, null);
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('degradation: no billing export still answers the method, with null money columns', async () => {
  const settings = { ...SETTINGS, exportTableRefs: [] };
  const out = await rig({ fetchImpl: gcpFetch(), settings }).read('30d');
  assert.match(out.unavailable.billingExport, /GCP_BILLING_EXPORT_TABLE_REFS/);
  assert.equal(out.workloads.length, EXPECTED.length, 'requests and p95 still answer');
  const builder = out.workloads.find((r) => r.name === 'site-builder');
  assert.equal(builder.billed_30d_usd, null);
  assert.equal(builder.est_waste_usd, null);
  assert.equal(builder.proposal.cpu, 0.1, 'the proposal needs no prices');
  assert.equal(builder.ratio_cpu, 0.052);
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('degradation: a container without a usage sample keeps its row, with null p95, ratio and waste', () => {
  const pods = [pod('platform', 'solo-1', deployment('solo'), [ctr('app', '1', '1Gi')])];
  const rows = assembleWorkloads(pods, { cpu: new Map(), mem: new Map() }, { cpu: 23, mem: 2.55 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cpu_p95_14d, null);
  assert.equal(rows[0].ratio_mem, null);
  assert.equal(rows[0].proposal, null);
  assert.equal(rows[0].est_waste_usd, null);
  assert.equal(rows[0].billed_30d_usd, 25.55);
  // kube-system is never billed on Autopilot (the balloon pods are free), and containers without requests are skipped
  const kubesystem = [
    pod('kube-system', 'kube-dns-1', deployment('kube-dns'), [ctr('dns', '100m', '128Mi')]),
  ];
  assert.deepEqual(assembleWorkloads(kubesystem, { cpu: new Map(), mem: new Map() }, null), []);
  const norequest = [
    pod('platform', 'best-effort-1', deployment('best-effort'), [{ name: 'app', resources: {} }]),
  ];
  assert.deepEqual(assembleWorkloads(norequest, { cpu: new Map(), mem: new Map() }, null), []);
});

// ---- read-only by construction (PRD F2, N1: the negative test) ----

test('negative: a full build makes no mutating request — GET prometheus, POST jobs.query SELECTs, pod lists only', async () => {
  const calls = [];
  const kubeCalls = [];
  const kube = fakeKube({ calls: kubeCalls });
  const out = await rig({ fetchImpl: gcpFetch(calls), kube }).read('30d');
  assert.equal(out.workloads.length, EXPECTED.length, 'the build really ran');

  const bq = calls.filter((c) => c.url.startsWith('https://bigquery.googleapis.com/'));
  const prom = calls.filter((c) => c.url.startsWith('https://monitoring.googleapis.com/'));
  assert.ok(bq.length >= 6, 'the five billing SELECTs plus the compute unit-price SELECT');
  for (const c of bq) {
    assert.equal(c.method, 'POST');
    assert.equal(
      c.url,
      'https://bigquery.googleapis.com/bigquery/v2/projects/example-hub-project/queries',
    );
    assert.deepEqual(
      Object.keys(c.body).sort(),
      ['query', 'queryParameters', 'useLegacySql'].sort(),
      'no destination table, no DDL field',
    );
    assert.equal(c.body.useLegacySql, false);
    const sql = c.body.query.replace(/^--[^\n]*\n/, '').trim();
    assert.match(sql, /^SELECT\b/i);
    assert.doesNotMatch(sql, DML_RE, 'no DML or DDL statement');
  }
  assert.equal(
    bq.filter((c) => /^-- axle-cloud-cost: gke-by-namespace/.test(c.body.query)).length,
    2,
    "the billing collector's read plus the compute price read, both CC1's fixed SELECT",
  );

  assert.equal(prom.length, 2, 'one GET per fixed PromQL');
  for (const c of prom) {
    assert.equal(c.method, 'GET', 'the prometheus query API is read-only');
    assert.equal(
      c.headers.authorization,
      'Bearer test-token',
      'same token source as the billing adapter',
    );
    assert.equal(c.url.split('?')[0], prometheusQueryEndpoint('example-hub-project'));
    const q = decodeURIComponent(/query=([^&]+)/.exec(c.url)?.[1] || '');
    assert.ok(
      q === PROMETHEUS_QUERIES.cpu || q === PROMETHEUS_QUERIES.mem,
      'only the two fixed queries',
    );
  }

  // the kube surface: list reads only, through the client the diagnostics routes use
  assert.deepEqual([...new Set(kubeCalls.map((c) => c.op))].sort(), [
    'listPods',
    'listTenantNamespaces',
  ]);
  assert.deepEqual(
    kubeCalls
      .filter((c) => c.op === 'listPods')
      .map((c) => c.ns)
      .sort(),
    ['argocd', 'hub-agents', 'legacy-ops', 'platform'],
  );
  // the two PromQL statements are fixed constants: quantile p95s, no write function
  for (const q of Object.values(PROMETHEUS_QUERIES)) {
    assert.match(q, /^max by \(namespace, pod, container\)/);
    assert.match(q, /quantile_over_time\(0\.95/);
  }
});

// ---- the route serves the assembled report through CC1's registration points ----

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-cloud-cost-compute');

async function withCloudCost(fn, cloudCost) {
  const tokens = { modelops: mintHubAgentToken('miguel'), tenant: mintTenantToken('acme') };
  const rows = {
    [tokens.modelops.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'miguel',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
    },
    [tokens.tenant.hash]: { id: 'c', slug: 'acme', kind: 'tenant' },
  };
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
    oidc: verifier,
  });
  const audit = new FakeAudit();
  const tenants = {
    list: async () => [{ slug: 'hub' }],
    get: async () => null,
    mustExist: async (s) => ({ slug: s }),
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    hubSlug: 'hub',
    cloudCost,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (token, path) => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn({ get, tokens, audit });
  } finally {
    server.close();
  }
}

test('route: GET /api/fleet/cloud-cost serves the workloads section and the workload rows; audited cost.read', async () => {
  await withCloudCost(
    async ({ get, tokens, audit }) => {
      const res = await get(HUB, '/api/fleet/cloud-cost');
      assert.equal(res.status, 200);
      assert.equal(
        res.body.workloads.length,
        EXPECTED.length,
        'the registered collectors built the section',
      );
      assert.deepEqual(res.body.unavailable, {});

      const rows = await get(HUB, '/api/fleet/cloud-cost?since=30d&shape=rows');
      assert.equal(rows.status, 200);
      const workloads = rows.body.filter((r) => r.row_kind === 'workload');
      assert.equal(workloads.length, EXPECTED.length);
      assert.deepEqual(Object.keys(workloads[0]), [
        'row_kind',
        'provider',
        'snapshot_at',
        ...WORKLOAD_COLUMNS,
      ]);
      const worst = workloads[0];
      assert.equal(worst.name, 'gateway', 'ranked worst first');
      assert.ok(close(worst.est_waste_usd, 38.18));

      assert.equal(
        (await get(tokens.tenant.token, '/api/fleet/cloud-cost')).status,
        403,
        'tenant token',
      );
      const cost = audit.events.find((e) => e.event === 'cost.read');
      assert.ok(cost, 'audited cost.read');
      assert.equal(cost.subject, 'fleet/cloud-cost');
      assert.equal(cost.data.provider, 'gcp');
      assert.equal(cost.data.spendRows, BILLING_FIXTURE.expected.spend_rows);
      assert.deepEqual(cost.data.unavailable, []);
    },
    rig({ fetchImpl: gcpFetch() }),
  );
});

test('route: a degraded source is a 200 with the reason, through the same registration points', async () => {
  await withCloudCost(
    async ({ get, audit }) => {
      const res = await get(HUB, '/api/fleet/cloud-cost');
      assert.equal(res.status, 200);
      assert.match(res.body.unavailable.usage, /usage metrics unreadable/);
      assert.equal(res.body.workloads, null);
      assert.equal(
        res.body.spend.length,
        BILLING_FIXTURE.expected.spend_rows,
        'the spend section still answers',
      );
      const rows = await get(HUB, '/api/fleet/cloud-cost?shape=rows');
      assert.equal(
        rows.body.filter((r) => r.row_kind === 'workload').length,
        0,
        'no workload rows without the source',
      );
      const cost = audit.events.find((e) => e.event === 'cost.read');
      assert.deepEqual(cost.data.unavailable, ['usage']);
    },
    rig({ fetchImpl: gcpFetch([], { prometheus: { status: 500, cpu: null, mem: null } }) }),
  );
});
