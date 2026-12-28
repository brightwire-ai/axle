// Fleet status read model for the hub Pulse Fleet page (docs/plan/hub-pulse-plan.md section 3 page 1, 4.5
// `fleet-health`, card HP03; legacy parity amendment G2). One row per tenant from the registry joined with
//   telemetry  the latest sidecar report: pack / OpenClaw / sidecar versions, age, expected-hash drift
//   pins       fleet `versions.yaml` on FLEET_REPO@FLEET_BASE_BRANCH through the docs proxy (the same read as
//              GET /api/docs), so no second GitHub path
//   argo       the tenant's Argo CD Applications from the diagnostics lane's reader (applicationsForTenant over
//              the argocd list; the Control API already reads applications.argoproj.io, no new RBAC)
// plus one row per hub component (G2): every Application no spoke claims (hub, hub-agents, hub-chat,
// hub-boards, axle-*, keycloak, llm-proxy, ...) with its Argo state, and the llm-proxy readiness probe on the
// `llm-proxy` row. Read-only. A source that cannot be read is named under `unavailable` with a reason and its
// fields are null, so one missing source never fails the page. The llm-proxy probe has its own deadline
// (probeTimeoutMs, 3 s): a slow proxy is `unavailable.llmProxy` (timed out), not a slow page. Per-tenant
// telemetry is read FAN_OUT at a time, and the whole answer is cached 30 s (cacheSeconds) like the spend read.

import { applicationsForTenant, Diagnostics } from './diagnostics.js';
import { FAN_OUT, mapLimit, pickColumns, reasonOf, TtlCache, withDeadline } from './fleetread.js';
import { getPath, parseYaml } from './miniyaml.js';
import { evaluateDrift } from './telemetry.js';
import { sanitizePulseUrl } from './tenants.js';

/** `fleet-health` dataset columns (shape=rows): tenant rows and hub-component rows share them. */
export const FLEET_STATUS_COLUMNS = Object.freeze([
  'kind',
  'slug',
  'component',
  'profile',
  'status',
  'pack_name',
  'pack_version',
  'pack_desired',
  'pack_pin',
  'pack_drift',
  'chart_version',
  'chart_pin',
  'chart_drift',
  'openclaw_version',
  'sidecar_version',
  'telemetry_at',
  'telemetry_age_seconds',
  'health',
  'drift',
  'drift_layers',
  'argo_apps',
  'argo_sync',
  'argo_health',
  'argo_error',
  'probe_ok',
  'snapshot_at',
]);

// Worst-first orders for rolling several Applications into one tenant cell.
const SYNC_ORDER = ['OutOfSync', 'Unknown', 'Synced'];
const HEALTH_ORDER = ['Degraded', 'Missing', 'Unknown', 'Progressing', 'Suspended', 'Healthy'];
const FAILED_PHASES = new Set(['Failed', 'Error']);

function worst(values, order) {
  if (!values.length) return null;
  const rank = (v) => (order.includes(v) ? order.indexOf(v) : 0);
  return values.reduce((a, b) => (rank(b) < rank(a) ? b : a));
}

const str = (v) => (typeof v === 'string' && v ? v : null);

/** Argo summary of one Application, as the page needs it. */
function appCell(a) {
  return {
    name: a.name,
    project: a.project || null,
    namespace: a.destination?.namespace || null,
    sync: a.sync?.status || 'Unknown',
    health: a.health?.status || 'Unknown',
    revision: a.sync?.revision || null,
    targetRevision: a.source?.targetRevision || null,
    chart: a.source?.chart || null,
    operation: a.operation
      ? { phase: a.operation.phase || null, finishedAt: a.operation.finishedAt || null }
      : null,
    error:
      a.operation && FAILED_PHASES.has(a.operation.phase)
        ? a.operation.message || a.operation.phase
        : null,
  };
}

/** Roll a tenant's Applications into one sync / health / error cell. */
function argoRollup(apps) {
  const cells = apps.map(appCell);
  return {
    count: cells.length,
    sync: worst(
      cells.map((c) => c.sync),
      SYNC_ORDER,
    ),
    health: worst(
      cells.map((c) => c.health),
      HEALTH_ORDER,
    ),
    error: cells.find((c) => c.error)?.error || null,
    applications: cells,
  };
}

/** Pins from the parsed `versions.yaml`. */
export function pinsFrom(doc, { sha = null, spokeChart = 'axle-spoke' } = {}) {
  const charts = getPath(doc, 'axle.charts') || {};
  return {
    sha,
    chart: str(charts[spokeChart]) || str(getPath(doc, 'axle.chart')),
    charts,
    packs: getPath(doc, 'packs') || {},
    modules: getPath(doc, 'modules') || {},
  };
}

export class FleetStatus {
  /**
   * `docs` is the Docs proxy (versions.yaml), `diagnostics` the diagnostics lane (Argo), `llmproxy` the
   * LiteLLM client (health only). Each may be null or disabled; its part is then `unavailable`.
   * config: { fleetRepo, fleetBase, versionsPath, hubSlug, namespacePrefix, spokeChart, llmProxyApp, probeTimeoutMs, cacheSeconds }
   */
  constructor({
    tenants,
    telemetry,
    docs = null,
    diagnostics = null,
    llmproxy = null,
    config = {},
    now = Date.now,
  }) {
    this.tenants = tenants;
    this.telemetry = telemetry;
    this.docs = docs;
    this.diagnostics = diagnostics;
    this.llmproxy = llmproxy;
    this.now = now;
    this.cfg = {
      fleetRepo: config.fleetRepo || '',
      fleetBase: config.fleetBase || 'main',
      versionsPath: config.versionsPath || 'versions.yaml',
      hubSlug: config.hubSlug || 'hub',
      namespacePrefix: config.namespacePrefix ?? '',
      spokeChart: config.spokeChart || 'axle-spoke',
      llmProxyApp: config.llmProxyApp || 'llm-proxy',
      probeTimeoutMs: config.probeTimeoutMs ?? 3000,
    };
    this.cache = new TtlCache({ seconds: config.cacheSeconds ?? 30, now });
  }

  async pins() {
    if (!this.docs?.enabled || !this.cfg.fleetRepo)
      return { error: 'docs proxy or FLEET_REPO not configured' };
    try {
      const file = await this.docs.read({
        repo: this.cfg.fleetRepo,
        path: this.cfg.versionsPath,
        ref: this.cfg.fleetBase,
      });
      return {
        value: pinsFrom(parseYaml(file.text), {
          sha: file.sha || null,
          spokeChart: this.cfg.spokeChart,
        }),
      };
    } catch (err) {
      return { error: reasonOf(err, `${this.cfg.versionsPath} unreadable`) };
    }
  }

  async applications() {
    if (!this.diagnostics?.enabled)
      return { error: 'diagnostics not available (no cluster access)' };
    try {
      return { value: (await this.diagnostics.argoApplications()).applications };
    } catch (err) {
      return { error: reasonOf(err, 'argo applications unreadable') };
    }
  }

  async probe() {
    if (!this.llmproxy?.enabled)
      return { error: 'llm-proxy management not configured (LITELLM_ADMIN_KEY)' };
    // health() never throws (an unreachable proxy is ready false), but a slow one must not hold the page.
    const raced = await withDeadline(
      Promise.resolve().then(() => this.llmproxy.health()),
      this.cfg.probeTimeoutMs,
    );
    if (raced.timedOut)
      return {
        error: `llm-proxy readiness probe timed out after ${Math.round(this.cfg.probeTimeoutMs / 100) / 10} s`,
      };
    const h = raced.value;
    return {
      value: {
        ok: Boolean(h.ready && h.live),
        ready: h.ready,
        live: h.live,
        version: h.readiness?.litellmVersion ?? null,
        at: h.at,
      },
    };
  }

  async latestTelemetry(slug) {
    try {
      return await this.telemetry.latest(slug, { history: 1 });
    } catch {
      return null;
    }
  }

  namespaceOf(t) {
    return Diagnostics.tenantNamespace(t, this.cfg.namespacePrefix);
  }

  tenantRow(t, tel, apps, pins, nowMs) {
    const latest = tel?.latest || null;
    const body = latest?.body && typeof latest.body === 'object' ? latest.body : {};
    const expected = evaluateDrift(tel?.expected?.hashes || null, latest?.hashes || {});
    const reportedMs = latest ? new Date(latest.reportedAt).getTime() : NaN;
    const spokeApp = apps
      ? apps.find((a) => a.source?.chart === this.cfg.spokeChart) ||
        apps.find((a) => a.name === `spoke-${t.slug}`) ||
        null
      : null;
    const chartVersion = spokeApp?.source?.chart ? spokeApp.source.targetRevision || null : null;
    const chartPin = pins?.chart || null;
    const packPin = pins ? str(pins.packs?.[t.packName]) : null;
    const packVersion = str(latest?.packVersion);
    const packWant = str(t.packVersion) || packPin;
    const pulseEnabled = typeof t.pulseEnabled === 'boolean' ? t.pulseEnabled : null;
    const pulseDisabled =
      t.slug === this.cfg.hubSlug || t.profile === 'hub' || pulseEnabled === false;
    const pulseUrl = pulseDisabled ? null : sanitizePulseUrl(t.pulseUrl) || null;
    const hasSeparatedOpenclaw = Boolean(
      latest &&
        (str(latest.observedOpenclawVersion) ||
          str(body.observedOpenclawVersion) ||
          str(latest.chartOpenclawVersion) ||
          str(body.chartOpenclawVersion) ||
          str(latest.openclawVersionSource) ||
          str(body.openclawVersionSource) ||
          Object.hasOwn(body, 'observedOpenclawVersion') ||
          Object.hasOwn(body, 'chartOpenclawVersion')),
    );
    const observedOpenclawVersion = latest
      ? str(latest.observedOpenclawVersion) || str(body.observedOpenclawVersion) || 'unknown'
      : null;
    const chartOpenclawVersion = latest
      ? str(latest.chartOpenclawVersion) || str(body.chartOpenclawVersion)
      : null;
    const openclawVersionSource = latest
      ? str(latest.openclawVersionSource) ||
        str(body.openclawVersionSource) ||
        (hasSeparatedOpenclaw ? 'unknown' : null)
      : null;
    const openclawVersion = hasSeparatedOpenclaw
      ? observedOpenclawVersion
      : str(latest?.openclawVersion);
    return {
      slug: t.slug,
      profile: t.profile || null,
      status: t.status || null,
      namespace: this.namespaceOf(t),
      pulseEnabled,
      pulseUrl,
      pack: {
        name: str(t.packName),
        version: packVersion,
        desired: str(t.packVersion),
        pin: packPin,
        drift: packVersion && packWant ? packVersion !== packWant : null,
      },
      chart: {
        version: chartVersion,
        pin: chartPin,
        drift: chartVersion && chartPin ? chartVersion !== chartPin : null,
      },
      openclawVersion,
      observedOpenclawVersion,
      chartOpenclawVersion,
      openclawVersionSource,
      sidecarVersion: str(body.sidecarVersion),
      telemetry: latest
        ? {
            reportedAt: Number.isFinite(reportedMs) ? new Date(reportedMs).toISOString() : null,
            ageSeconds: Number.isFinite(reportedMs)
              ? Math.max(0, Math.round((nowMs - reportedMs) / 1000))
              : null,
            health: latest.health || null,
            drift: latest.drift === true,
            expectedDrift: expected.drift,
            driftLayers: expected.mismatched,
          }
        : null,
      argo: apps ? argoRollup(apps) : null,
    };
  }

  /** Every Application no non-hub tenant claims is a hub component; the llm-proxy row carries the probe. */
  hubRows(allApps, claimed, probe) {
    const rows = (allApps || [])
      .filter((a) => !claimed.has(a.name))
      .map((a) => ({ component: a.name, argo: appCell(a), probe: null }));
    if (probe) {
      const row = rows.find((r) => r.component === this.cfg.llmProxyApp);
      if (row) row.probe = probe;
      else rows.push({ component: this.cfg.llmProxyApp, argo: null, probe });
    }
    return rows.sort((a, b) => a.component.localeCompare(b.component));
  }

  /** The default shape: { generatedAt, pins, tenants, hub, unavailable }, cached cacheSeconds. */
  async status() {
    return this.cache.get('status', () => this.build());
  }

  async build() {
    const nowMs = this.now();
    const [list, pins, apps, probe] = await Promise.all([
      this.tenants.list(),
      this.pins(),
      this.applications(),
      this.probe(),
    ]);
    const unavailable = {};
    if (pins.error) unavailable.pins = pins.error;
    if (apps.error) unavailable.argo = apps.error;
    if (probe.error) unavailable.llmProxy = probe.error;
    const claimed = new Set();
    const owned = list.map((t) => {
      const own = apps.value
        ? applicationsForTenant(apps.value, { namespace: this.namespaceOf(t), slug: t.slug })
        : null;
      if (own && t.slug !== this.cfg.hubSlug) for (const a of own) claimed.add(a.name);
      return own;
    });
    const tels = await mapLimit(list, FAN_OUT, (t) => this.latestTelemetry(t.slug));
    const tenants = list.map((t, i) =>
      this.tenantRow(t, tels[i], owned[i], pins.value || null, nowMs),
    );
    const hub =
      apps.value || probe.value ? this.hubRows(apps.value, claimed, probe.value || null) : [];
    return {
      generatedAt: new Date(nowMs).toISOString(),
      pins: pins.value || null,
      tenants,
      hub,
      unavailable,
    };
  }

  /** shape=rows: the `fleet-health` dataset, one row per tenant then one per hub component. */
  rows(out) {
    const snap = out.generatedAt;
    const tenantRows = out.tenants.map((t) =>
      pickColumns(
        {
          kind: 'tenant',
          slug: t.slug,
          profile: t.profile,
          status: t.status,
          pack_name: t.pack.name,
          pack_version: t.pack.version,
          pack_desired: t.pack.desired,
          pack_pin: t.pack.pin,
          pack_drift: t.pack.drift,
          chart_version: t.chart.version,
          chart_pin: t.chart.pin,
          chart_drift: t.chart.drift,
          openclaw_version: t.openclawVersion,
          sidecar_version: t.sidecarVersion,
          telemetry_at: t.telemetry?.reportedAt,
          telemetry_age_seconds: t.telemetry?.ageSeconds,
          health: t.telemetry?.health,
          drift: t.telemetry ? t.telemetry.drift || t.telemetry.expectedDrift === true : null,
          drift_layers: t.telemetry ? t.telemetry.driftLayers.join(',') : null,
          argo_apps: t.argo?.count,
          argo_sync: t.argo?.sync,
          argo_health: t.argo?.health,
          argo_error: t.argo?.error,
          snapshot_at: snap,
        },
        FLEET_STATUS_COLUMNS,
      ),
    );
    const hubRows = out.hub.map((h) =>
      pickColumns(
        {
          kind: 'hub',
          slug: this.cfg.hubSlug,
          component: h.component,
          chart_version: h.argo?.chart ? h.argo.targetRevision : null,
          argo_apps: h.argo ? 1 : 0,
          argo_sync: h.argo?.sync,
          argo_health: h.argo?.health,
          argo_error: h.argo?.error,
          probe_ok: h.probe ? h.probe.ok : null,
          snapshot_at: snap,
        },
        FLEET_STATUS_COLUMNS,
      ),
    );
    return [...tenantRows, ...hubRows];
  }
}
