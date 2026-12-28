// Read-only by construction: GET only (issue #2240, plan section 4.2 & 5 unit 3).
// Lists what a Google Cloud installation owns (filtered by axle-installation label),
// the support matrix row, live state, and whether a runner is installed.
// This file has no stop, start, write, patch, or delete call.

import {
  CLOUD_POWER_INVENTORY_SCHEMA,
  DEFAULT_INSTALLATION_TAG,
  loadPowerMatrix,
  matrixRowFor,
} from './azure-power.js';

export const RUNNER_NOT_INSTALLED = 'runner not installed';

const MAX_PAGES = 20;
const PROJECT_RE = /^[a-z][a-z0-9-]{4,29}$/;
const MARK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

const GKE_HOST = 'https://container.googleapis.com';
const SQL_HOST = 'https://sqladmin.googleapis.com';
const COMPUTE_HOST = 'https://compute.googleapis.com';

const GKE_CLUSTER_TYPE = 'container.googleapis.com/Cluster';
const CLOUD_SQL_TYPE = 'sqladmin.googleapis.com/Instance';
const COMPUTE_INSTANCE_TYPE = 'compute.googleapis.com/Instance';

function requireMark(value, name) {
  const text = String(value ?? '');
  if (!MARK_RE.test(text)) {
    throw new Error(`gcp power inventory ${name} is invalid`);
  }
  return text;
}

function zoneFromSelfLink(zoneRef) {
  const raw = String(zoneRef || '');
  const idx = raw.lastIndexOf('/');
  return idx >= 0 ? raw.slice(idx + 1) : raw;
}

export class GcpPowerInventory {
  constructor({
    projectId,
    installation,
    labelKey = DEFAULT_INSTALLATION_TAG,
    gkeHost = GKE_HOST,
    sqlHost = SQL_HOST,
    computeHost = COMPUTE_HOST,
    tokenSource = null,
    fetchImpl = fetch,
    runnerWorkflowId = '',
    matrix = loadPowerMatrix(),
  } = {}) {
    const proj = String(projectId ?? '');
    if (!PROJECT_RE.test(proj)) {
      throw new Error('gcp power inventory projectId is invalid');
    }
    this.projectId = proj;
    this.installation = requireMark(installation, 'installation');
    this.labelKey = requireMark(labelKey, 'labelKey');
    this.gkeHost = String(gkeHost || GKE_HOST).replace(/\/+$/, '');
    this.sqlHost = String(sqlHost || SQL_HOST).replace(/\/+$/, '');
    this.computeHost = String(computeHost || COMPUTE_HOST).replace(/\/+$/, '');
    this.tokenSource = tokenSource;
    this.fetch = fetchImpl;
    this.runnerWorkflowId = runnerWorkflowId;
    this.matrix = matrix;
  }

  /**
   * GET one Google Cloud API URL under the expected project prefix.
   * Any other URL is refused before fetch. No other HTTP method exists in this file.
   */
  async gcpGet(url, allowedPrefix) {
    const target = String(url || '');
    const prefix = String(allowedPrefix || '');
    let normalized = '';
    let rawPath = '';
    try {
      const parsed = new URL(target);
      normalized = parsed.href;
      rawPath = parsed.pathname;
      if (rawPath !== target.slice(parsed.origin.length).split('?')[0]) {
        normalized = '';
      }
    } catch {
      normalized = '';
    }
    if (
      !prefix ||
      !target.startsWith(prefix) ||
      !normalized.startsWith(prefix) ||
      /%2e|%2f/i.test(rawPath)
    ) {
      throw new Error('gcp power inventory URL is outside the project');
    }
    if (!this.tokenSource) {
      throw new Error('gcp power inventory identity is not configured');
    }
    const token = await this.tokenSource();
    const res = await this.fetch(target, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res?.ok) {
      throw new Error(`gcp power inventory read -> ${res?.status ?? 'error'}`);
    }
    return res.json();
  }

  #buildItem({ id, name, type, state }) {
    const row = matrixRowFor(this.matrix, 'gcp', type);
    const runnerInstalled = Boolean(this.runnerWorkflowId);
    const item = {
      id: id ?? null,
      name: name ?? '',
      type,
      state: state ?? null,
      supported: false,
      pause: null,
      resume: null,
      impact: null,
      keepsBilling: null,
      reason: 'not in the support matrix',
      docs: null,
    };
    if (row) {
      item.supported = Boolean(row.supported);
      item.pause = row.pause ?? null;
      item.resume = row.resume ?? null;
      item.impact = row.impact ?? null;
      item.keepsBilling = row.keepsBilling ?? null;
      item.reason = row.reason ?? null;
      item.docs = row.docs ?? null;
    }
    if (item.supported && !runnerInstalled) {
      item.reason = RUNNER_NOT_INSTALLED;
    }
    return item;
  }

  async #listClusters(resources, unavailable) {
    const prefix = `${this.gkeHost}/v1/projects/${this.projectId}/`;
    const url = `${prefix}locations/-/clusters`;
    let body;
    try {
      body = await this.gcpGet(url, prefix);
    } catch (err) {
      unavailable.push({
        id: null,
        reason: `container.clusters.list: ${String(err?.message || err)}`,
      });
      return;
    }
    const clusters = Array.isArray(body?.clusters) ? body.clusters : [];
    for (const cluster of clusters) {
      const labels = cluster?.resourceLabels;
      if (!labels || labels[this.labelKey] !== this.installation) continue;
      const location = cluster?.location || '-';
      const name = cluster?.name ?? '';
      resources.push(
        this.#buildItem({
          id:
            cluster?.selfLink ||
            `projects/${this.projectId}/locations/${location}/clusters/${name}`,
          name,
          type: GKE_CLUSTER_TYPE,
          state: cluster?.status ?? null,
        }),
      );
    }
  }

  async #listSqlInstances(resources, unavailable) {
    const prefix = `${this.sqlHost}/sql/v1beta4/projects/${this.projectId}/`;
    let pageToken = '';
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : '';
      let body;
      try {
        body = await this.gcpGet(`${prefix}instances${query}`, prefix);
      } catch (err) {
        unavailable.push({
          id: null,
          reason: `cloudsql.instances.list: ${String(err?.message || err)}`,
        });
        return;
      }
      const items = Array.isArray(body?.items) ? body.items : [];
      for (const instance of items) {
        const labels = instance?.settings?.userLabels;
        if (!labels || labels[this.labelKey] !== this.installation) continue;
        const name = instance?.name ?? '';
        resources.push(
          this.#buildItem({
            id: instance?.selfLink || `projects/${this.projectId}/instances/${name}`,
            name,
            type: CLOUD_SQL_TYPE,
            state: instance?.state ?? null,
          }),
        );
      }
      const next = typeof body?.nextPageToken === 'string' ? body.nextPageToken : '';
      if (!next) break;
      pageToken = next;
    }
  }

  async #listComputeInstances(resources, unavailable) {
    const prefix = `${this.computeHost}/compute/v1/projects/${this.projectId}/`;
    let pageToken = '';
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : '';
      let body;
      try {
        body = await this.gcpGet(`${prefix}aggregated/instances${query}`, prefix);
      } catch (err) {
        unavailable.push({
          id: null,
          reason: `compute.instances.list: ${String(err?.message || err)}`,
        });
        return;
      }
      const items = body?.items && typeof body.items === 'object' ? body.items : {};
      for (const [scopeKey, entry] of Object.entries(items)) {
        const instances = Array.isArray(entry?.instances) ? entry.instances : [];
        for (const vm of instances) {
          const labels = vm?.labels;
          if (!labels || labels[this.labelKey] !== this.installation) continue;
          const zone = zoneFromSelfLink(vm?.zone || scopeKey);
          const name = vm?.name ?? '';
          resources.push(
            this.#buildItem({
              id: vm?.selfLink || `projects/${this.projectId}/zones/${zone}/instances/${name}`,
              name,
              type: COMPUTE_INSTANCE_TYPE,
              state: vm?.status ?? null,
            }),
          );
        }
      }
      const next = typeof body?.nextPageToken === 'string' ? body.nextPageToken : '';
      if (!next) break;
      pageToken = next;
    }
  }

  async list() {
    const envelope = {
      schema: CLOUD_POWER_INVENTORY_SCHEMA,
      provider: 'gcp',
      installation: this.installation,
      runner: { installed: Boolean(this.runnerWorkflowId) },
      resources: [],
      unavailable: [],
    };
    if (!this.tokenSource) {
      envelope.unavailable.push({
        id: null,
        reason: 'gcp power inventory identity is not configured',
      });
      return envelope;
    }

    const resources = [];
    const unavailable = [];
    await this.#listClusters(resources, unavailable);
    await this.#listSqlInstances(resources, unavailable);
    await this.#listComputeInstances(resources, unavailable);

    resources.sort(
      (a, b) =>
        String(a.type).localeCompare(String(b.type)) ||
        String(a.name).localeCompare(String(b.name)),
    );
    envelope.resources = resources;
    envelope.unavailable = unavailable;
    return envelope;
  }
}
