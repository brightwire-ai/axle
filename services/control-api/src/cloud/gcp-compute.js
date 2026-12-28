// Cloud cost review unit CC2 (docs/plan/cloud-cost-review-plan.md CC2, docs/prd/cloud-cost-review-prd.md
// F1, F2, 6.1 workloads, 6.2 usage sources, 6.3 compute rules, N1, N2): the compute section of the
// `cloud-cost-report.v1`. Requests and limits come from live pod specs through the in-cluster client the
// diagnostics routes use (src/k8s.js KubeClient, listPods / listTenantNamespaces only); the 14-day p95 of
// CPU and non-evictable memory per container comes from the Managed Prometheus query API
// (quantile_over_time 0.95, max across the pods of a workload), read on the same Workload Identity token
// as the billing adapter (ctx.adapter.authed); the per-month unit prices for `billed_30d_usd` and
// `est_waste_usd` are derived from the invoice window by the same fixed `gkeByNamespace` SELECT CC1 runs
// (exported from gcp-cost.js, so no second query shape exists in this module).
//
// Registration (plan CC1's registration point; this module is the only CC2 file beside its test): the two
// collectors below join GCP_COST_COLLECTORS through registerGcpCostCollector and the `workload` row kind
// joins CLOUD_COST_ROW_KINDS through registerCloudCostRowKind at import time. No CC1 file is edited; the
// report builder runs them after the billing collector and merges their sections like any other source.
//
// Degradation (PRD F1, F4; the fleet/spend pattern): the sources degrade independently — the Prometheus
// read fails -> `unavailable.usage`, the pod list fails -> `unavailable.kube`, and the billing sections
// still answer. The workloads section needs both sources, so it stays null when either is down; when the
// billing export is not configured the rows still answer with null money columns. The `usage` collector
// hands its samples to the `kube` collector (the assembler) through a WeakMap keyed on the shared adapter
// and guarded by the build's untilMs, so no state is left on the adapter and no module-global leak crosses
// builds. Absent settings are reasons, never crashes; every read is a GET or a BigQuery `jobs.query` POST
// with a fixed SELECT (PRD N1: read-only by construction, pinned by the negative test in
// test/cloud-cost-compute.test.js).
//
// Settings (env or the settings object, never literals; PRD 6.2): `kube` (an injected client, tests) or
// the in-cluster env (KUBERNETES_SERVICE_HOST, K8S_TOKEN_PATH, K8S_CA_PATH, K8S_ENABLED), `kubeNamespaces`
// (full override) or the discovery path (`platformNamespaces` / DIAG_PLATFORM_NAMESPACES plus tenant
// namespaces by the axle.dev/tenant label), `prometheusScope` (GCP_COST_PROMETHEUS_SCOPE, else the adapter
// project), `headroom` ({ cpu_pct, mem_pct, gateway_mem_floor_gib }; the policy-file reader lands with CC5
// and will feed the same keys).

import { registerCloudCostRowKind } from '../cloudcost.js';
import { pickColumns } from '../fleetread.js';
import { HttpError } from '../http.js';
import { KubeClient } from '../k8s.js';
import { bqRows, gcpCostSql, HOURS_PER_MONTH, registerGcpCostCollector } from './gcp-cost.js';

/** `workload` row kind columns (plan 4.8) beyond row_kind / provider / snapshot_at. */
export const WORKLOAD_COLUMNS = Object.freeze([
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
  'proposed_cpu',
  'proposed_mem',
  'est_waste_usd',
  'flags',
]);

/** Proposal rules (PRD 6.3, decision 10): headroom, Autopilot minimums and steps, the 1:1..1:6.5 ratio, the idle line. */
export const COMPUTE_DEFAULTS = Object.freeze({
  headroom: Object.freeze({ cpu_pct: 30, mem_pct: 25, gateway_mem_floor_gib: 1 }),
  platformMinCpu: 0.1,
  platformMinMemGib: 0.25,
  cpuStep: 0.01,
  memStep: 0.0625,
  ratioMinGibPerCore: 1,
  ratioMaxGibPerCore: 6.5,
  idlePct: 0.05,
});

/**
 * The two fixed Managed Prometheus queries (PRD 6.2): a 14-day p95 per container (5 m subquery windows),
 * per pod; the max across a workload's pods is taken at assembly, where the pod -> workload mapping from
 * the pod specs is. CPU is a counter (rate), memory the non-evictable gauge.
 */
export const PROMETHEUS_QUERIES = Object.freeze({
  cpu: 'max by (namespace, pod, container) (quantile_over_time(0.95, rate(kubernetes_io:container_cpu_core_usage_time[5m])[14d:5m]))',
  mem: 'max by (namespace, pod, container) (quantile_over_time(0.95, kubernetes_io:container_memory_used_bytes{memory_type="non-evictable"}[14d:5m]))',
});

/** Managed Prometheus global query endpoint (read API) for one monitoring scope. */
export function prometheusQueryEndpoint(scope) {
  return `https://monitoring.googleapis.com/v1/projects/${encodeURIComponent(scope)}/location/global/prometheus/api/v1/query`;
}

/** A Prometheus instant-vector response -> [{ namespace, pod, container, value }]; anything else throws. */
export function prometheusSamples(body) {
  if (body?.status !== 'success' || !Array.isArray(body?.data?.result)) {
    throw new Error('managed prometheus query did not answer an instant vector');
  }
  const out = [];
  for (const s of body.data.result) {
    const value = Number(Array.isArray(s?.value) ? s.value[1] : NaN);
    const m = s?.metric || {};
    if (Number.isFinite(value) && m.namespace && m.pod && m.container) {
      out.push({
        namespace: String(m.namespace),
        pod: String(m.pod),
        container: String(m.container),
        value,
      });
    }
  }
  return out;
}

/** Samples indexed for the assembler: Map 'namespace|pod|container' -> value. */
export function indexSamples(samples) {
  const map = new Map();
  for (const s of samples || []) map.set(`${s.namespace}|${s.pod}|${s.container}`, s.value);
  return map;
}

// ---- quantities (k8s resource.Quantity -> plain numbers) ----

const CPU_QT_RE = /^([0-9]*\.?[0-9]+)(m)?$/;
/** CPU request string -> cores ('500m' -> 0.5, '2' -> 2); null when unreadable. */
export function parseCpuCores(v) {
  const m = CPU_QT_RE.exec(String(v ?? '').trim());
  return m ? Number(m[1]) / (m[2] ? 1000 : 1) : null;
}

const MEM_MULT = {
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
};
const MEM_QT_RE = /^([0-9]*\.?[0-9]+)(k|M|G|T|Ki|Mi|Gi|Ti)?$/;
/** Memory request string -> bytes ('256Mi', '1.5Gi', '1024M'); null when unreadable. */
export function parseMemoryBytes(v) {
  const m = MEM_QT_RE.exec(String(v ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * (m[2] ? MEM_MULT[m[2]] : 1);
}

export const toGib = (bytes) => bytes / 2 ** 30;

// ---- proposal maths (PRD 6.3 compute; pure, pinned by the table tests) ----

const round = (n, p = 6) => Math.round(Number(n) * 10 ** p) / 10 ** p;
// The 1e-9 slack absorbs float error (0.9 * 1.3 / 0.01 is 117.00000000000001, not 117).
const ceilTo = (step) => (v) => Math.ceil(v / step - 1e-9) * step;

/**
 * One workload's proposal: `max(platform minimum, ceil(p95 x (1 + headroom)))` per resource, then the
 * Autopilot cpu:memory ratio (1:1 to 1:6.5; below-ratio requests are rounded up and billed) applied by
 * rounding UP, never down. Gateways never get a memory cut (decision 10: memory is proposed at p95 plus
 * 1 GiB on gateways, i.e. the floor the current active use already justifies — the constraint names it).
 * Returns { cpu, mem, constraint } or null when a value is missing.
 */
export function proposeCompute(
  { cpu_req, cpu_p95, mem_req, mem_p95, gateway = false } = {},
  headroom = {},
) {
  const vals = [cpu_req, cpu_p95, mem_req, mem_p95];
  if (vals.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0)) return null;
  const cpuPct = headroom.cpu_pct ?? COMPUTE_DEFAULTS.headroom.cpu_pct;
  const memPct = headroom.mem_pct ?? COMPUTE_DEFAULTS.headroom.mem_pct;
  const floorGib =
    headroom.gateway_mem_floor_gib ?? COMPUTE_DEFAULTS.headroom.gateway_mem_floor_gib;
  const ceilCpu = ceilTo(COMPUTE_DEFAULTS.cpuStep);
  const ceilMem = ceilTo(COMPUTE_DEFAULTS.memStep);
  const rules = [];
  let cpu = Math.max(COMPUTE_DEFAULTS.platformMinCpu, ceilCpu(cpu_p95 * (1 + cpuPct / 100)));
  let mem;
  if (gateway) {
    mem = mem_req;
    rules.push(`gateway memory floor (p95 + ${floorGib} GiB): no memory cut`);
  } else {
    mem = Math.max(COMPUTE_DEFAULTS.platformMinMemGib, ceilMem(mem_p95 * (1 + memPct / 100)));
  }
  if (
    cpu === COMPUTE_DEFAULTS.platformMinCpu ||
    (!gateway && mem === COMPUTE_DEFAULTS.platformMinMemGib)
  ) {
    rules.push('autopilot platform minimum (100m cpu / 256Mi memory)');
  }
  if (mem < cpu * COMPUTE_DEFAULTS.ratioMinGibPerCore) {
    mem = ceilMem(cpu * COMPUTE_DEFAULTS.ratioMinGibPerCore);
    rules.push(`autopilot cpu:memory ratio (1:1) raised memory to ${round(mem, 4)} GiB`);
  } else if (mem > cpu * COMPUTE_DEFAULTS.ratioMaxGibPerCore) {
    cpu = ceilCpu(mem / COMPUTE_DEFAULTS.ratioMaxGibPerCore);
    rules.push(`autopilot cpu:memory ratio (1:6.5) raised cpu to ${round(cpu, 4)} cores`);
  }
  if (!rules.length) rules.push(`p95 + ${cpuPct}% cpu / ${memPct}% memory headroom`);
  return { cpu: round(cpu, 4), mem: round(mem, 4), constraint: rules.join('; ') };
}

/**
 * Per-month unit prices from the `gkeByNamespace` rows (the same derivation as the billing collector's
 * `unit_prices`: SKU cost / usage in pricing units x 730). Kept here so the compute section can price
 * `billed_30d_usd` and `est_waste_usd` from the invoice window without a second query shape.
 */
export function deriveUnitPrices(rows) {
  const price = (unit) => {
    const rs = (rows || []).filter((r) => String(r.pricing_unit || '').toLowerCase() === unit);
    const cost = rs.reduce((s, r) => s + (Number(r.cost_usd) || 0), 0);
    const usage = rs.reduce((s, r) => s + (Number(r.usage_units) || 0), 0);
    return usage > 0 ? round((cost / usage) * HOURS_PER_MONTH, 4) : null;
  };
  return { cpu: price('vcpu-hour'), mem: price('gib-hour') };
}

// ---- assembly (pure) ----

const isGateway = (name, container) => /gateway/i.test(`${name}/${container}`);

/**
 * Pod items (raw k8s list) + indexed p95 samples -> `workloads` rows (PRD 6.1): one row per namespace x
 * kind x name x container, requests and p95 as the max across the workload's pods, `oom_risk` when a pod
 * runs memory request = limit, `idle` when p95 stays under 5 percent of request for the window. kube-system
 * is never billed on Autopilot (the balloon pods are free), so its pods are skipped. `prices` null (billing
 * export not configured) leaves the money columns null; a container without a usage sample leaves p95, the
 * ratios, the proposal and the waste null — the method still answers what it can see.
 */
export function assembleWorkloads(podItems, usage, prices, headroom = {}) {
  const groups = new Map();
  for (const pod of podItems || []) {
    const meta = pod?.metadata || {};
    const namespace = String(meta.namespace || '');
    if (!namespace || namespace === 'kube-system') continue;
    const owner = Array.isArray(meta.ownerReferences) ? meta.ownerReferences[0] : null;
    const kind = owner?.kind || 'Pod';
    const name = String(owner?.name || meta.name || '');
    if (!name) continue;
    const key = `${namespace}|${kind}|${name}`;
    const group = groups.get(key) || { namespace, kind, name, pods: new Map() };
    group.pods.set(String(meta.name || ''), pod);
    groups.set(key, group);
  }
  const idlePct = headroom.idlePct ?? COMPUTE_DEFAULTS.idlePct;
  const rows = [];
  for (const g of groups.values()) {
    const containers = new Map();
    for (const pod of g.pods.values()) {
      for (const c of pod?.spec?.containers || []) {
        const cname = String(c?.name || '');
        if (!cname) continue;
        const requests = c?.resources?.requests || {};
        const cpuReq = parseCpuCores(requests.cpu);
        const memBytes = parseMemoryBytes(requests.memory);
        if (cpuReq === null || memBytes === null || cpuReq <= 0 || memBytes <= 0) continue;
        const limits = c?.resources?.limits || {};
        const oom = limits.memory !== undefined && limits.memory === requests.memory;
        const b = containers.get(cname) || { pods: 0, cpuReq: 0, memReq: 0, oom: false };
        b.pods += 1;
        b.cpuReq = Math.max(b.cpuReq, cpuReq);
        b.memReq = Math.max(b.memReq, toGib(memBytes));
        b.oom = b.oom || oom;
        containers.set(cname, b);
      }
    }
    for (const [cname, b] of containers) {
      let cpuP95 = null;
      let memP95Bytes = null;
      for (const podName of g.pods.keys()) {
        const c = usage?.cpu?.get(`${g.namespace}|${podName}|${cname}`);
        if (c !== undefined) cpuP95 = Math.max(cpuP95 ?? 0, c);
        const m = usage?.mem?.get(`${g.namespace}|${podName}|${cname}`);
        if (m !== undefined) memP95Bytes = Math.max(memP95Bytes ?? 0, m);
      }
      const memP95 = memP95Bytes === null ? null : round(toGib(memP95Bytes), 4);
      const cpuP95R = cpuP95 === null ? null : round(cpuP95, 4);
      const gateway = isGateway(g.name, cname);
      const flags = [];
      if (b.oom) flags.push('oom_risk');
      if (
        cpuP95R !== null &&
        memP95 !== null &&
        cpuP95R < idlePct * b.cpuReq &&
        memP95 < idlePct * b.memReq
      )
        flags.push('idle');
      const proposal = proposeCompute(
        { cpu_req: b.cpuReq, cpu_p95: cpuP95R, mem_req: b.memReq, mem_p95: memP95, gateway },
        headroom,
      );
      const ratio = (p, r) => (p === null ? null : round(p / r, 4));
      const billed = prices
        ? round((b.cpuReq * prices.cpu + b.memReq * prices.mem) * b.pods, 2)
        : null;
      const estWaste =
        prices && proposal
          ? round(
              (Math.max(0, b.cpuReq - proposal.cpu) * prices.cpu +
                Math.max(0, b.memReq - proposal.mem) * prices.mem) *
                b.pods,
              2,
            )
          : null;
      rows.push({
        namespace: g.namespace,
        kind: g.kind,
        name: g.name,
        container: cname,
        pods: b.pods,
        cpu_req: round(b.cpuReq, 4),
        cpu_p95_14d: cpuP95R,
        mem_req: round(b.memReq, 4),
        mem_p95_14d: memP95,
        ratio_cpu: ratio(cpuP95R, b.cpuReq),
        ratio_mem: ratio(memP95, b.memReq),
        billed_30d_usd: billed,
        proposal: proposal
          ? { cpu: proposal.cpu, mem: proposal.mem, constraint: proposal.constraint }
          : null,
        est_waste_usd: estWaste,
        flags,
      });
    }
  }
  return rows.sort(
    (a, b) =>
      (b.est_waste_usd ?? -1) - (a.est_waste_usd ?? -1) ||
      a.namespace.localeCompare(b.namespace) ||
      a.name.localeCompare(b.name) ||
      a.container.localeCompare(b.container),
  );
}

// ---- collectors (registerGcpCostCollector, the CC1 registration point) ----

/** The in-cluster client the diagnostics routes use, from env; null outside the cluster or when K8S is off. */
export function kubeFromEnv(env = process.env) {
  if (env.K8S_ENABLED === 'false') return null;
  if (!env.KUBERNETES_SERVICE_HOST) return null;
  return new KubeClient({
    apiServer: `https://${env.KUBERNETES_SERVICE_HOST}:${env.KUBERNETES_SERVICE_PORT || '443'}`,
    tokenPath: env.K8S_TOKEN_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/token',
    caPath: env.K8S_CA_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
  });
}

/** Namespaces to read pod specs in: the `kubeNamespaces` override, or tenant namespaces (label) + the platform list. */
async function costNamespaces(kube, settings) {
  if (Array.isArray(settings.kubeNamespaces) && settings.kubeNamespaces.length) {
    const out = [...new Set(settings.kubeNamespaces.map(String))].filter(Boolean).sort();
    if (!out.length) throw new Error('kubeNamespaces is empty');
    return out;
  }
  let tenant = [];
  if (typeof kube.listTenantNamespaces === 'function') {
    const list = await kube.listTenantNamespaces(
      settings.tenantNamespaceLabel || 'axle.dev/tenant',
    );
    tenant = (list?.items || []).map((ns) => String(ns?.metadata?.name || '')).filter(Boolean);
  }
  const platform =
    Array.isArray(settings.platformNamespaces) && settings.platformNamespaces.length
      ? settings.platformNamespaces.map(String)
      : String(process.env.DIAG_PLATFORM_NAMESPACES || 'platform,argocd,runners')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  const out = [...new Set([...tenant, ...platform])]
    .filter((ns) => ns && ns !== 'kube-system')
    .sort();
  if (!out.length)
    throw new Error('no namespaces to read pod specs from (DIAG_PLATFORM_NAMESPACES)');
  return out;
}

/** Samples of one build, handed from the `usage` collector to the `kube` assembler (same adapter, same untilMs). */
const usageByAdapter = new WeakMap();
function usageFor(adapter, untilMs) {
  if (!adapter) return null;
  const hit = usageByAdapter.get(adapter);
  return hit && hit.untilMs === untilMs ? hit : null;
}

/** Unit prices for the money columns: the billing export's `gkeByNamespace` SELECT, same parameters as CC1. */
async function derivedUnitPricesFor(ctx) {
  const settings = ctx.settings || {};
  const refs = Array.isArray(settings.exportTableRefs)
    ? settings.exportTableRefs.filter(Boolean)
    : [];
  if (!refs.length || !ctx.adapter?.project) return null;
  const param = (name, type, value) => ({
    name,
    parameterType: { type },
    parameterValue: { value: String(value) },
  });
  const params = [
    param('namespace_label', 'STRING', settings.namespaceLabel || 'k8s-namespace'),
    param('since', 'TIMESTAMP', new Date(ctx.sinceMs).toISOString()),
    param('until', 'TIMESTAMP', new Date(ctx.untilMs).toISOString()),
  ];
  const rows = [];
  for (const ref of refs)
    rows.push(...bqRows(await ctx.adapter.query(gcpCostSql('gkeByNamespace', ref), params)));
  const prices = deriveUnitPrices(rows);
  return prices.cpu === null || prices.mem === null ? null : prices;
}

// Registered first so the assembler below runs after it and can read its samples.
registerGcpCostCollector({
  key: 'usage',
  async run(ctx) {
    const settings = ctx.settings || {};
    const scope =
      settings.prometheusScope ||
      process.env.GCP_COST_PROMETHEUS_SCOPE ||
      ctx.adapter?.project ||
      '';
    if (!scope || !ctx.adapter) {
      return {
        unavailable:
          'usage metrics are not configured (GCP_COST_PROMETHEUS_SCOPE or GCP_PROJECT: the monitoring scope of the Managed Prometheus query API)',
      };
    }
    const read = async (query) => {
      const url = `${prometheusQueryEndpoint(scope)}?query=${encodeURIComponent(query)}`;
      const res = await ctx.adapter.authed(url, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`managed prometheus query -> ${res.status}`);
      return prometheusSamples(await res.json());
    };
    let cpu;
    let mem;
    try {
      [cpu, mem] = await Promise.all([read(PROMETHEUS_QUERIES.cpu), read(PROMETHEUS_QUERIES.mem)]);
    } catch (err) {
      throw new HttpError(502, 'usage metrics unreadable', { reason: String(err?.message || err) });
    }
    usageByAdapter.set(ctx.adapter, {
      untilMs: ctx.untilMs,
      cpu: indexSamples(cpu),
      mem: indexSamples(mem),
    });
    return null;
  },
});

// The assembler: pod specs (its own source, `unavailable.kube`) + the usage samples + the derived prices.
registerGcpCostCollector({
  key: 'kube',
  async run(ctx) {
    const settings = ctx.settings || {};
    const kube = settings.kube || kubeFromEnv(process.env);
    if (!kube || typeof kube.listPods !== 'function') {
      return {
        unavailable:
          'pod specs are not configured (K8S_ENABLED and the in-cluster client the diagnostics routes use; DIAG_PLATFORM_NAMESPACES lists the platform namespaces)',
      };
    }
    let podItems = [];
    try {
      for (const ns of await costNamespaces(kube, settings)) {
        podItems = podItems.concat((await kube.listPods(ns))?.items || []);
      }
    } catch (err) {
      throw new HttpError(502, 'pod specs unreadable', { reason: String(err?.message || err) });
    }
    const usage = usageFor(ctx.adapter, ctx.untilMs);
    if (!usage) return null; // the usage source carries its own unavailable reason; workloads needs both sources
    const prices = await derivedUnitPricesFor(ctx).catch(() => null);
    const headroom = { ...COMPUTE_DEFAULTS.headroom, ...(settings.headroom || {}) };
    return { workloads: assembleWorkloads(podItems, usage, prices, headroom) };
  },
});

// ---- `workload` row kind (registerCloudCostRowKind, the CC1 registration point; plan 4.8) ----

registerCloudCostRowKind({
  kind: 'workload',
  columns: Object.freeze(['row_kind', 'provider', 'snapshot_at', ...WORKLOAD_COLUMNS]),
  rows: (report) =>
    (report.workloads || []).map((r) =>
      pickColumns(
        {
          row_kind: 'workload',
          provider: report.provider,
          snapshot_at: report.source.generated_at,
          namespace: r.namespace,
          kind: r.kind,
          name: r.name,
          container: r.container,
          pods: r.pods,
          cpu_req: r.cpu_req,
          cpu_p95_14d: r.cpu_p95_14d,
          mem_req: r.mem_req,
          mem_p95_14d: r.mem_p95_14d,
          ratio_cpu: r.ratio_cpu,
          ratio_mem: r.ratio_mem,
          billed_30d_usd: r.billed_30d_usd,
          proposed_cpu: r.proposal?.cpu ?? null,
          proposed_mem: r.proposal?.mem ?? null,
          est_waste_usd: r.est_waste_usd,
          flags: Array.isArray(r.flags) ? r.flags.join(',') : '',
        },
        ['row_kind', 'provider', 'snapshot_at', ...WORKLOAD_COLUMNS],
      ),
    ),
});
