// Diagnostics lane (docs/plan/hub-agent-capabilities-plan.md 4.2; PRD 9.2 Kubernetes row: "read-only:
// get, list, watch, logs on tenant and platform namespaces"). Hub personas act through the Control API
// and never hold kubectl (ADR-006 (3)), so this module is the only view they get of the cluster: pod
// summaries, capped and redacted pod logs, recent events and Argo CD Application state. Everything is
// read-only, everything is a plain summary (never a raw Kubernetes object: no env, volumes, command,
// annotations or service account, which is where secrets and their mounts would leak), and every
// namespace is checked against an allowlist first (tenant namespaces + DIAG_PLATFORM_NAMESPACES). A
// namespace outside it answers 404 whatever exists, so the lane cannot enumerate the cluster.
// The one write in this module is HC10's typed, audited hard refresh of a named Argo Application;
// it does not expose a general patch or sync operation.

import { actorOf } from './auth.js';
import { K8S_NAMESPACE_RE } from './config.js';
import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';

// Pod and container names are DNS subdomains (RFC 1123); anything else is refused before the API is asked.
export const POD_NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
export const NAMESPACE_RE = K8S_NAMESPACE_RE;

// Labels worth echoing in a pod summary: workload identity, never operator-defined free text.
const SUMMARY_LABELS = Object.freeze([
  'app.kubernetes.io/name',
  'app.kubernetes.io/instance',
  'axle.dev/component',
  'axle.dev/layer',
]);
const MESSAGE_CAP = 500;
const ARGO_RESOURCE_CAP = 25;
const ARGO_IMAGE_CAP = 50;
const ARGO_IMAGE_MAX_LEN = 400;
const EVENTS_DEFAULT = 100;
const EVENTS_MAX = 500;
const LOG_TAIL_DEFAULT = 200;
const SINCE_MAX_SECONDS = 86400;

export function validateNamespaceName(ns) {
  const v = String(ns || '');
  if (!NAMESPACE_RE.test(v)) throw new HttpError(400, 'invalid namespace name');
  return v;
}

export function validatePodName(name, what = 'pod') {
  const v = String(name || '');
  if (!POD_NAME_RE.test(v)) throw new HttpError(400, `invalid ${what} name`);
  return v;
}

export function validateArgoRefreshInput(body) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((k) => !['reason', 'ticket'].includes(k))
  ) {
    throw new HttpError(400, 'refresh accepts reason and optional ticket only');
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  const ticket =
    body.ticket === undefined ? null : typeof body.ticket === 'string' ? body.ticket.trim() : '';
  if (reason.length < 8 || reason.length > 240)
    throw new HttpError(400, 'reason must be 8-240 characters');
  if (ticket !== null && !/^[A-Za-z0-9][A-Za-z0-9._/-]{1,99}$/.test(ticket))
    throw new HttpError(400, 'ticket must be a 2-100 character reference');
  return { reason: redactSecrets(reason).text, ticket };
}

/** Positive integer from a query value; `undefined`/'' -> dflt; anything else 400. */
function intParam(v, name, { dflt, min, max }) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = typeof v === 'number' ? v : Number.parseInt(String(v), 10);
  if (!Number.isInteger(n) || String(v).trim() !== String(n))
    throw new HttpError(400, `${name} must be an integer`);
  if (n < min || n > max) throw new HttpError(400, `${name} must be between ${min} and ${max}`);
  return n;
}

function boolParam(v) {
  if (v === undefined || v === null || v === '' || v === false) return false;
  return v === true || String(v).toLowerCase() === 'true' || v === '1';
}

/** Log read options from a query: tailLines (default 200, capped), sinceSeconds (optional, <= 1 day), previous.
 * `tail` is the name Axle MCP verify and several callers send; it means tailLines. Both set and different is 400. */
export function validateLogQuery(q, { maxTailLines }) {
  const get = (k) => (q && typeof q.get === 'function' ? q.get(k) : q?.[k]);
  const container = get('container');
  const named = get('tailLines');
  const alias = get('tail');
  const namedSet = named !== undefined && named !== null && named !== '';
  const aliasSet = alias !== undefined && alias !== null && alias !== '';
  if (namedSet && aliasSet && String(named) !== String(alias)) {
    throw new HttpError(400, 'tail and tailLines disagree');
  }
  return {
    container: container ? validatePodName(container, 'container') : null,
    tailLines: intParam(namedSet ? named : alias, 'tailLines', {
      dflt: Math.min(LOG_TAIL_DEFAULT, maxTailLines),
      min: 1,
      max: maxTailLines,
    }),
    sinceSeconds: intParam(get('sinceSeconds'), 'sinceSeconds', {
      dflt: null,
      min: 1,
      max: SINCE_MAX_SECONDS,
    }),
    previous: boolParam(get('previous')),
  };
}

export function validateEventsQuery(q) {
  const get = (k) => (q && typeof q.get === 'function' ? q.get(k) : q?.[k]);
  return {
    limit: intParam(get('limit'), 'limit', { dflt: EVENTS_DEFAULT, min: 1, max: EVENTS_MAX }),
  };
}

/**
 * Kubernetes API failures for the diagnostics routes. The message names the thing the caller asked for
 * (`what`), never the API path or the upstream message: a persona learns "not found" or "the Control
 * API's ClusterRole lacks this", nothing about the cluster. (k8sErrorToHttp is the directive channel's.)
 */
export function diagErrorToHttp(err, what) {
  if (err instanceof HttpError) return err;
  if (err?.status === 404) return new HttpError(404, `${what} not found`);
  if (err?.status === 403)
    return new HttpError(502, `control api is not permitted to read ${what} (cluster role)`);
  return new HttpError(502, 'kubernetes unavailable');
}

function cap(text) {
  const t = redactSecrets(text == null ? '' : String(text)).text;
  return t.length > MESSAGE_CAP ? `${t.slice(0, MESSAGE_CAP)}…` : t;
}

function ownerOf(meta) {
  const o = Array.isArray(meta?.ownerReferences) ? meta.ownerReferences[0] : null;
  return o ? { kind: o.kind || '', name: o.name || '' } : null;
}

function containerState(state) {
  if (!state || typeof state !== 'object') return { state: 'waiting' };
  if (state.running) return { state: 'running', startedAt: state.running.startedAt || null };
  if (state.terminated) {
    const t = state.terminated;
    return {
      state: 'terminated',
      reason: t.reason || undefined,
      exitCode: t.exitCode,
      startedAt: t.startedAt || null,
      finishedAt: t.finishedAt || null,
    };
  }
  const w = state.waiting || {};
  return { state: 'waiting', reason: w.reason || undefined };
}

function lastStateOf(state) {
  const t = state?.terminated;
  if (!t) return null;
  return { reason: t.reason || undefined, exitCode: t.exitCode, finishedAt: t.finishedAt || null };
}

/** One pod -> summary. Spec is read only for container names and images; nothing else of it leaves. */
export function summarizePod(pod) {
  const meta = pod.metadata || {};
  const spec = pod.spec || {};
  const status = pod.status || {};
  const statuses = new Map(
    (status.containerStatuses || [])
      .concat(status.initContainerStatuses || [])
      .map((c) => [c.name, c]),
  );
  const specContainers = (spec.initContainers || []).concat(spec.containers || []);
  const containers = specContainers.map((c) => {
    const st = statuses.get(c.name) || {};
    return {
      name: c.name,
      image: st.image || c.image || '',
      ready: Boolean(st.ready),
      restartCount: st.restartCount || 0,
      ...containerState(st.state),
      lastState: lastStateOf(st.lastState),
    };
  });
  const main = status.containerStatuses || [];
  const readyCount = main.filter((c) => c.ready).length;
  const labels = {};
  for (const k of SUMMARY_LABELS)
    if (meta.labels && meta.labels[k] !== undefined) labels[k] = meta.labels[k];
  return {
    name: meta.name || '',
    phase: status.phase || 'Unknown',
    ready: `${readyCount}/${(spec.containers || []).length}`,
    restarts: main.reduce((n, c) => n + (c.restartCount || 0), 0),
    startedAt: status.startTime || null,
    node: spec.nodeName || null,
    owner: ownerOf(meta),
    labels,
    conditions: (status.conditions || []).map((c) => ({
      type: c.type,
      status: c.status,
      ...(c.reason ? { reason: c.reason } : {}),
    })),
    containers,
  };
}

function eventTime(e) {
  return (
    Date.parse(
      e.lastTimestamp || e.eventTime || e.firstTimestamp || e.metadata?.creationTimestamp || '',
    ) || 0
  );
}

export function summarizeEvent(e) {
  const obj = e.involvedObject || {};
  return {
    type: e.type || '',
    reason: e.reason || '',
    message: cap(e.message),
    object: { kind: obj.kind || '', name: obj.name || '' },
    count: e.count || (e.series?.count ?? 1),
    firstAt: e.firstTimestamp || e.eventTime || null,
    lastAt: e.lastTimestamp || e.series?.lastObservedTime || e.eventTime || null,
    source: e.source?.component || e.reportingComponent || '',
  };
}

function shortRev(rev) {
  return rev ? String(rev).slice(0, 12) : null;
}

function formatSourceSyncRev(rev, isChart) {
  if (!rev) return null;
  const s = String(rev).trim();
  if (!s) return null;
  if (!isChart && /^[0-9a-f]{40}$/i.test(s)) return s.slice(0, 12);
  return s.slice(0, 120);
}

/** One Argo CD Application -> summary; only resources that are out of sync or unhealthy are listed. */
export function summarizeArgoApplication(app) {
  const meta = app.metadata || {};
  const spec = app.spec || {};
  const status = app.status || {};
  const rawSources =
    Array.isArray(spec.sources) && spec.sources.length
      ? spec.sources
      : spec.source
        ? [spec.source]
        : [];
  const src = spec.source || (Array.isArray(spec.sources) ? spec.sources[0] : null) || {};
  const syncRevs = Array.isArray(status.sync?.revisions)
    ? status.sync.revisions
    : status.sync?.revision
      ? [status.sync.revision]
      : [];
  const sources = rawSources
    .filter((s) => s && typeof s === 'object')
    .map((s, idx) => ({
      repoURL: s.repoURL || '',
      ...(s.chart ? { chart: s.chart } : {}),
      ...(s.path ? { path: s.path } : {}),
      ...(s.ref ? { ref: s.ref } : {}),
      targetRevision: s.targetRevision || '',
      syncRevision: formatSourceSyncRev(syncRevs[idx], Boolean(s.chart)),
    }));
  const rawImages = Array.isArray(status.summary?.images) ? status.summary.images : [];
  const images = [
    ...new Set(
      rawImages
        .filter((img) => typeof img === 'string' && img.trim())
        .map((img) => redactSecrets(img.trim()).text.slice(0, ARGO_IMAGE_MAX_LEN)),
    ),
  ]
    .sort()
    .slice(0, ARGO_IMAGE_CAP);
  const op = status.operationState || null;
  const resources = Array.isArray(status.resources) ? status.resources : [];
  const troubled = resources.filter(
    (r) =>
      (r.status && r.status !== 'Synced') || (r.health?.status && r.health.status !== 'Healthy'),
  );
  return {
    name: meta.name || '',
    project: spec.project || '',
    destination: {
      namespace: spec.destination?.namespace || '',
      name: spec.destination?.name || '',
    },
    source: {
      repoURL: src.repoURL || '',
      path: src.path || '',
      targetRevision: src.targetRevision || '',
      ...(src.chart ? { chart: src.chart } : {}),
    },
    sources,
    images,
    sync: {
      status: status.sync?.status || 'Unknown',
      revision: shortRev(status.sync?.revision),
      ...(status.sync?.comparedTo?.source?.targetRevision
        ? { comparedToRevision: status.sync.comparedTo.source.targetRevision }
        : {}),
    },
    health: { status: status.health?.status || 'Unknown', message: cap(status.health?.message) },
    operation: op
      ? {
          phase: op.phase || '',
          message: cap(op.message),
          startedAt: op.startedAt || null,
          finishedAt: op.finishedAt || null,
          revision: shortRev(op.syncResult?.revision),
        }
      : null,
    conditions: (status.conditions || []).map((c) => ({
      type: c.type || '',
      message: cap(c.message),
      lastTransitionTime: c.lastTransitionTime || null,
    })),
    resources: troubled.slice(0, ARGO_RESOURCE_CAP).map((r) => ({
      group: r.group || '',
      kind: r.kind || '',
      namespace: r.namespace || '',
      name: r.name || '',
      status: r.status || '',
      health: r.health?.status || '',
      message: cap(r.health?.message),
    })),
    resourceCounts: {
      total: resources.length,
      outOfSync: resources.filter((r) => r.status && r.status !== 'Synced').length,
      unhealthy: resources.filter((r) => r.health?.status && r.health.status !== 'Healthy').length,
    },
  };
}

/** Applications that belong to a tenant: destination namespace, else the spoke-<slug> name. */
export function applicationsForTenant(applications, { namespace, slug }) {
  const prefix = `spoke-${slug}`;
  return applications.filter((a) => {
    if (a?.destination?.namespace && namespace && a.destination.namespace === namespace)
      return true;
    if (
      !a?.destination?.namespace &&
      typeof a?.name === 'string' &&
      (a.name === prefix || a.name.startsWith(`${prefix}-`) || a.name === namespace)
    )
      return true;
    return false;
  });
}

export class Diagnostics {
  /**
   * `config`: { namespacePrefix, platformNamespaces, argocdNamespace, logMaxBytes, logMaxTailLines, hubSlug }.
   * `kube` null -> disabled (routes answer 503).
   */
  constructor({ kube, tenants, audit, config }) {
    this.kube = kube || null;
    this.tenants = tenants;
    this.audit = audit;
    this.cfg = { platformNamespaces: [], ...config };
  }

  get enabled() {
    return Boolean(this.kube);
  }

  /** Tenant namespace: the tenant row's override, else prefix + slug (same rule as directives.namespaceFor). */
  static tenantNamespace(tenant, prefix) {
    return tenant && typeof tenant.namespace === 'string' && tenant.namespace
      ? tenant.namespace
      : `${prefix}${tenant.slug}`;
  }

  async namespaceForSlug(slug) {
    const t =
      this.tenants && typeof this.tenants.get === 'function' ? await this.tenants.get(slug) : null;
    return Diagnostics.tenantNamespace(t || { slug }, this.cfg.namespacePrefix);
  }

  /** Readable namespaces: every tenant's, then the platform list (a tenant namespace wins on a clash). */
  async namespaces() {
    const out = [];
    const seen = new Set();
    for (const t of await this.tenants.list()) {
      const namespace = Diagnostics.tenantNamespace(t, this.cfg.namespacePrefix);
      if (seen.has(namespace)) continue;
      seen.add(namespace);
      out.push({ namespace, kind: 'tenant', slug: t.slug });
    }
    for (const namespace of this.cfg.platformNamespaces) {
      if (seen.has(namespace)) continue;
      seen.add(namespace);
      out.push({ namespace, kind: 'platform' });
    }
    return out;
  }

  /** Allowlist check; anything outside is 404 so the answer does not reveal whether the namespace exists. */
  async resolveNamespace(ns) {
    const namespace = validateNamespaceName(ns);
    const hit = (await this.namespaces()).find((n) => n.namespace === namespace);
    if (!hit) throw new HttpError(404, 'namespace not readable');
    return { namespace: hit.namespace, kind: hit.kind, slug: hit.slug || null };
  }

  async pods(ns) {
    const { namespace } = await this.resolveNamespace(ns);
    let list;
    try {
      list = await this.kube.listPods(namespace);
    } catch (err) {
      throw diagErrorToHttp(err, 'pods');
    }
    const pods = (list.items || []).map(summarizePod).sort((a, b) => a.name.localeCompare(b.name));
    return { namespace, count: pods.length, pods };
  }

  /**
   * Pod log tail, capped (`limitBytes` = DIAG_LOG_MAX_BYTES, tailLines <= DIAG_LOG_MAX_TAIL_LINES) and
   * redacted (redact.js) on the way out. Audited as `diagnostics.logs` on the tenant (tenant namespace) or the
   * hub (platform namespace) with counts only, never the text.
   */
  async logs(ns, pod, query, principal) {
    const { namespace, kind, slug } = await this.resolveNamespace(ns);
    const podName = validatePodName(pod);
    const opts = validateLogQuery(query || {}, { maxTailLines: this.cfg.logMaxTailLines });
    // Only the parameters actually set go on the query string; limitBytes always (the cap is not optional).
    const params = { tailLines: opts.tailLines, limitBytes: this.cfg.logMaxBytes };
    if (opts.container) params.container = opts.container;
    if (opts.sinceSeconds) params.sinceSeconds = opts.sinceSeconds;
    if (opts.previous) params.previous = 'true';
    let raw;
    try {
      raw = await this.kube.podLogs(namespace, podName, params);
    } catch (err) {
      throw diagErrorToHttp(err, opts.container ? 'container' : 'pod');
    }
    const bytes = Buffer.byteLength(String(raw), 'utf8');
    const red = redactSecrets(raw);
    await this.audit.append({
      slug: kind === 'tenant' ? slug : this.cfg.hubSlug,
      event: 'diagnostics.logs',
      actor: actorOf(principal),
      subject: `${namespace}/${podName}${opts.container ? `/${opts.container}` : ''}`,
      data: {
        tailLines: opts.tailLines,
        sinceSeconds: opts.sinceSeconds,
        previous: opts.previous,
        bytes,
        redactions: red.total,
      },
    });
    return {
      namespace,
      pod: podName,
      container: opts.container,
      tailLines: opts.tailLines,
      sinceSeconds: opts.sinceSeconds,
      previous: opts.previous,
      bytes,
      truncated: bytes >= this.cfg.logMaxBytes,
      redactions: red.redactions,
      redacted: red.total,
      text: red.text,
    };
  }

  /** Recent events, newest first, capped at `limit` (default 100, max 500); messages redacted and capped. */
  async events(ns, query) {
    const { namespace } = await this.resolveNamespace(ns);
    const { limit } = validateEventsQuery(query || {});
    let list;
    try {
      list = await this.kube.listEvents(namespace, limit);
    } catch (err) {
      throw diagErrorToHttp(err, 'events');
    }
    const events = (list.items || [])
      .slice()
      .sort((a, b) => eventTime(b) - eventTime(a))
      .slice(0, limit)
      .map(summarizeEvent);
    return { namespace, count: events.length, events };
  }

  /** Argo CD Applications in the argocd namespace (all, or one by name), summarized and sorted by name. */
  async argoApplications({ name } = {}) {
    const ns = this.cfg.argocdNamespace;
    if (name !== undefined && name !== null && name !== '') {
      const appName = validatePodName(name, 'application');
      let app;
      try {
        app = await this.kube.getArgoApplication(ns, appName);
      } catch (err) {
        throw diagErrorToHttp(err, 'application');
      }
      return { namespace: ns, count: 1, applications: [summarizeArgoApplication(app)] };
    }
    let list;
    try {
      list = await this.kube.listArgoApplications(ns);
    } catch (err) {
      throw diagErrorToHttp(err, 'applications');
    }
    const applications = (list.items || [])
      .map(summarizeArgoApplication)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { namespace: ns, count: applications.length, applications };
  }

  /** Applications whose destination namespace is this tenant's, with a name fallback when destination is empty. */
  async tenantApplications(slug) {
    const namespace = await this.namespaceForSlug(slug);
    const all = await this.argoApplications();
    const applications = applicationsForTenant(all.applications, { namespace, slug });
    return { slug, namespace, count: applications.length, applications };
  }

  /** Argo hard refresh only: no sync operation, arbitrary annotation, or Application spec mutation. */
  async refreshArgoApplication(name, body, principal) {
    const appName = validatePodName(name, 'application');
    const { reason, ticket } = validateArgoRefreshInput(body);
    const namespace = this.cfg.argocdNamespace;
    let app;
    try {
      app = await this.kube.getArgoApplication(namespace, appName);
    } catch (err) {
      throw diagErrorToHttp(err, 'application');
    }
    if (app.status?.operationState?.phase === 'Running')
      throw new HttpError(409, 'application sync is running');
    if (app.metadata?.annotations?.['argocd.argoproj.io/refresh'] === 'hard')
      throw new HttpError(409, 'hard refresh already pending');
    const request = await this.audit.append({
      slug: this.cfg.hubSlug,
      event: 'diagnostics.argocd_refresh_requested',
      actor: actorOf(principal),
      subject: appName,
      data: { namespace, mode: 'hard', reason, ticket },
    });
    try {
      await this.kube.patchArgoApplicationRefresh(namespace, appName);
    } catch (err) {
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'diagnostics.argocd_refresh_failed',
        actor: actorOf(principal),
        subject: appName,
        data: { requestId: request.id, status: err.status || null },
      });
      if (err.status === 404) throw new HttpError(404, 'application not found');
      if (err.status === 403)
        throw new HttpError(502, 'control api is not permitted to refresh applications');
      throw new HttpError(502, 'application refresh unavailable');
    }
    await this.audit.append({
      slug: this.cfg.hubSlug,
      event: 'diagnostics.argocd_refresh',
      actor: actorOf(principal),
      subject: appName,
      data: { requestId: request.id, namespace, mode: 'hard' },
    });
    return { namespace, application: appName, refresh: 'hard', auditId: request.id };
  }
}
