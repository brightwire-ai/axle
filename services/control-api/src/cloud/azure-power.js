// Read-only by construction: GET only (plan section 4.2).
// Lists what an Azure installation could pause, the impact, and what keeps billing.
// This file has no stop, start, write, or delete call.

import { readFileSync } from 'node:fs';

export const CLOUD_POWER_INVENTORY_SCHEMA = 'cloud-power-inventory.v1';
export const DEFAULT_INSTALLATION_TAG = 'axle-installation';

const MAX_PAGES = 20;
const SUBSCRIPTION_RE = /^[A-Za-z0-9-]{8,64}$/;
const MARK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const LIST_API_VERSION = '2021-04-01';

const STATE_API_VERSION = {
  'microsoft.containerservice/managedclusters': '2024-09-01',
  'microsoft.dbforpostgresql/flexibleservers': '2024-08-01',
  'microsoft.dbformysql/flexibleservers': '2023-12-30',
};

const CLUSTER_TYPE = 'microsoft.containerservice/managedclusters';

export function loadPowerMatrix() {
  const raw = readFileSync(new URL('./power-matrix.json', import.meta.url), 'utf8');
  return JSON.parse(raw);
}

/** Case-insensitive resourceType match. Returns the row or null. */
export function matrixRowFor(matrix, provider, resourceType) {
  const rows = Array.isArray(matrix?.rows) ? matrix.rows : [];
  const wantType = String(resourceType || '').toLowerCase();
  for (const row of rows) {
    if (row?.provider !== provider) continue;
    if (String(row?.resourceType || '').toLowerCase() === wantType) return row;
  }
  return null;
}

function requireMark(value, name) {
  const text = String(value ?? '');
  if (!MARK_RE.test(text)) {
    throw new Error(`azure power inventory ${name} is invalid`);
  }
  return text;
}

function stateFromDetail(resourceType, detail) {
  if (String(resourceType || '').toLowerCase() === CLUSTER_TYPE) {
    return detail?.properties?.powerState?.code ?? null;
  }
  return detail?.properties?.state ?? null;
}

export class AzurePowerInventory {
  constructor({
    subscriptionId,
    installation,
    tagKey = DEFAULT_INSTALLATION_TAG,
    managementHost = 'https://management.azure.com',
    tokenSource = null,
    fetchImpl = fetch,
    runnerWorkflowId = '',
    matrix = loadPowerMatrix(),
  } = {}) {
    const sub = String(subscriptionId ?? '');
    if (!SUBSCRIPTION_RE.test(sub)) {
      throw new Error('azure power inventory subscriptionId is invalid');
    }
    this.subscriptionId = sub;
    this.installation = requireMark(installation, 'installation');
    this.tagKey = requireMark(tagKey, 'tagKey');
    this.managementHost = String(managementHost || 'https://management.azure.com').replace(
      /\/+$/,
      '',
    );
    this.tokenSource = tokenSource;
    this.fetch = fetchImpl;
    this.runnerWorkflowId = runnerWorkflowId;
    this.matrix = matrix;
  }

  allowedPrefix() {
    return `${this.managementHost}/subscriptions/${this.subscriptionId}/`;
  }

  /**
   * GET one ARM URL under this subscription. Any other URL is refused before fetch.
   * No other HTTP method exists in this file.
   */
  async armGet(url) {
    const target = String(url || '');
    // Compare the normalized URL, so a path with dot segments cannot leave the subscription.
    let normalized = '';
    let rawPath = '';
    try {
      normalized = new URL(target).href;
      rawPath = target.slice(this.managementHost.length).split('?')[0];
    } catch {
      normalized = '';
    }
    if (
      !target.startsWith(this.allowedPrefix()) ||
      !normalized.startsWith(this.allowedPrefix()) ||
      /%2e|%2f/i.test(rawPath)
    ) {
      throw new Error('azure power inventory URL is outside the subscription');
    }
    if (!this.tokenSource) {
      throw new Error('azure power inventory identity is not configured');
    }
    const token = await this.tokenSource();
    const res = await this.fetch(target, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res?.ok) {
      throw new Error(`azure power inventory read -> ${res?.status ?? 'error'}`);
    }
    return res.json();
  }

  async list() {
    const envelope = {
      schema: CLOUD_POWER_INVENTORY_SCHEMA,
      provider: 'azure',
      installation: this.installation,
      runner: { installed: Boolean(this.runnerWorkflowId) },
      resources: [],
      unavailable: [],
    };
    if (!this.tokenSource) {
      envelope.unavailable.push({
        id: null,
        reason: 'azure power inventory identity is not configured',
      });
      return envelope;
    }

    const filter = `tagName eq '${this.tagKey}' and tagValue eq '${this.installation}'`;
    let url =
      `${this.managementHost}/subscriptions/${this.subscriptionId}/resources` +
      `?$filter=${encodeURIComponent(filter)}&api-version=${LIST_API_VERSION}`;
    const listed = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      let body;
      try {
        body = await this.armGet(url);
      } catch (err) {
        // A nextLink outside this subscription is refused by armGet and is not followed.
        // Any other failed list read is reported, and the pages already read are kept.
        if (page > 0 && String(err?.message || '').includes('outside the subscription')) break;
        envelope.unavailable.push({ id: null, reason: String(err?.message || err) });
        break;
      }
      if (Array.isArray(body?.value)) listed.push(...body.value);
      const next = typeof body?.nextLink === 'string' ? body.nextLink : '';
      if (!next) break;
      url = next;
    }

    const resources = [];
    for (const resource of listed) {
      const tags = resource?.tags;
      if (!tags || tags[this.tagKey] !== this.installation) continue;
      const row = matrixRowFor(this.matrix, 'azure', resource?.type);
      const item = {
        id: resource?.id ?? null,
        name: resource?.name ?? '',
        type: resource?.type ?? '',
        state: null,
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
      if (item.supported) {
        try {
          const version = STATE_API_VERSION[String(resource.type || '').toLowerCase()];
          if (!version) throw new Error('azure power state api version is missing');
          const detail = await this.armGet(
            `${this.managementHost}${resource.id}?api-version=${version}`,
          );
          item.state = stateFromDetail(resource.type, detail);
        } catch (err) {
          item.state = 'unknown';
          envelope.unavailable.push({
            id: resource?.id ?? null,
            reason: String(err?.message || err),
          });
        }
      }
      resources.push(item);
    }
    resources.sort(
      (a, b) =>
        String(a.type).localeCompare(String(b.type)) ||
        String(a.name).localeCompare(String(b.name)),
    );
    envelope.resources = resources;
    return envelope;
  }
}
