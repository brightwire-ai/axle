// Governed Microsoft Foundry reads and dry-run prepare (docs/design/foundry-control.md, phases 1-2).
// Azure Resource Manager stays GET only, with the control-api managed identity (cloud/identity.js
// scope `management`). No API key, no client secret, and no Azure write method. Prepare stores an
// inspectable record after the phase 1 reads. Quota submission, deployment creation, and LiteLLM
// alias changes are later phases and are not implemented here.

import { randomUUID } from 'node:crypto';
import { actorOf, hasScope } from './auth.js';
import {
  FOUNDRY_NOT_CONFIGURED,
  FOUNDRY_PREPARE_DISABLED,
  foundrySettings,
  LOCATION_RE,
} from './foundry-config.js';
import { HttpError } from './http.js';

export { foundrySettings };

export const COGNITIVE_API = '2024-10-01';
export const QUOTA_API = '2023-02-01';
export const MANAGEMENT_HOST = 'https://management.azure.com';
const MAX_PAGES = 20;
const MAX_MODELS = 2000;
const MAX_LOCATIONS = 8;

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const FORMAT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const CATALOGUE_ID_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}\/[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_PREPARED = 500;
const PREPARE_TTL_SECONDS = 3600;
const PREPARE_DENIED_COALESCE_MS = 60_000;
const PREPARE_DENIED = 'foundry prepare is limited to Hub Ops and modelops';
const SECRET_KEY = /key|secret|token|password|credential|connectionstring|authorization/i;
const RESTRICTED_LIFECYCLE = /limited|restrict|approval/i;
const RESTRICTED_CAPABILITY = /limited.?access|requires?.?approval|restricted|approvalRequired/i;

const RESIDENCY_NOTE =
  'Residency is derived from the deployment SKU name. data-zone stays in the data zone, regional stays in the region, global may be processed in any Azure region.';
const PRICING_NOTE = 'The Azure Resource Manager catalogue does not include prices.';
const SCALE_NOTE =
  'Usage numbers are Azure limit and currentValue as returned. The install runbook treats one unit on these OpenAI token models as one thousand tokens per minute.';

/** Same folding as tools/azure/foundry-quota.py `norm`: case, punctuation, and a trailing ".0". */
export function normModel(model) {
  return String(model ?? '')
    .toLowerCase()
    .replace(/\.0(?=\D|$)/g, '')
    .replace(/[^a-z0-9]/g, '');
}

export function residencyOfSku(name) {
  const sku = String(name || '');
  if (/^datazone/i.test(sku)) return 'data-zone';
  if (/^global/i.test(sku)) return 'global';
  if (/^standard/i.test(sku) || /^provisioned/i.test(sku)) return 'regional';
  return 'unknown';
}

function intOf(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function safeUnit(value) {
  return typeof value === 'string' && /^[A-Za-z0-9 ._-]{1,40}$/.test(value) ? value : null;
}

function cleanText(value) {
  return String(value || '')
    .replace(/bearer\s+\S+/gi, '[redacted]')
    .replace(/sk-[A-Za-z0-9]{8,}/g, '[redacted]')
    .slice(0, 300);
}

function safeId(item) {
  const raw = typeof item?.name === 'string' ? item.name : '';
  const seg = raw.split('/').filter(Boolean).pop() || '';
  return /^[A-Za-z0-9-]{1,80}$/.test(seg) ? seg : null;
}

function truthyCapability(value) {
  return value === true || value === 1 || value === 'true' || value === 'True';
}

function cleanCapabilities(caps) {
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return {};
  const out = {};
  for (const [key, value] of Object.entries(caps)) {
    if (SECRET_KEY.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 80);
    else if (typeof value === 'boolean' || typeof value === 'number') out[key] = value;
    if (Object.keys(out).length >= 20) break;
  }
  return out;
}

function capabilityRestricted(caps) {
  for (const [key, value] of Object.entries(caps)) {
    if (RESTRICTED_CAPABILITY.test(key) && truthyCapability(value)) return true;
  }
  return false;
}

function capacityOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {
    minimum: numOrNull(raw.minimum),
    maximum: numOrNull(raw.maximum),
    default: numOrNull(raw.default),
    step: numOrNull(raw.step),
  };
  return Object.values(out).every((v) => v == null) ? null : out;
}

function lifecycleOf(value) {
  return typeof value === 'string' ? value.slice(0, 40) : '';
}

function previewLifecycle(value) {
  return lifecycleOf(value).toLowerCase() === 'preview';
}

export function indexUsages(rows) {
  const byName = new Map();
  const byKey = new Map();
  for (const row of rows || []) {
    const rawName = row?.name;
    const name =
      typeof rawName === 'string'
        ? rawName
        : typeof rawName?.value === 'string'
          ? rawName.value
          : '';
    const parts = name.split('.');
    if (parts.length < 3) continue;
    const provider = parts[0];
    const deploymentType = parts[1];
    const model = parts.slice(2).join('.');
    const rec = {
      name,
      provider,
      deploymentType,
      model,
      unit: safeUnit(row.unit),
      limit: intOf(row.limit),
      used: intOf(row.currentValue),
    };
    rec.remaining = rec.limit - rec.used;
    byName.set(name.toLowerCase(), rec);
    const key = `${provider.toLowerCase()}\n${deploymentType.toLowerCase()}\n${normModel(model)}`;
    if (!byKey.has(key)) byKey.set(key, rec);
  }
  return { byName, byKey, list: [...byName.values()] };
}

function quotaFor(index, sku, format, modelName) {
  if (!index) return null;
  if (sku.usageName) {
    const named = index.byName.get(sku.usageName.toLowerCase());
    if (named) return named;
  }
  const prefix = String(format || '').toLowerCase() === 'openai' ? 'openai' : 'aiservices';
  const skuName = String(sku.name || '').toLowerCase();
  const model = normModel(modelName);
  const exact = index.byKey.get(`${prefix}\n${skuName}\n${model}`);
  if (exact) return exact;
  for (const [key, rec] of index.byKey) {
    const [, skuPart, modelPart] = key.split('\n');
    if (skuPart === skuName && modelPart === model) return rec;
  }
  return null;
}

function parseSku(raw, modelName) {
  const name = typeof raw?.name === 'string' && raw.name ? raw.name : '';
  if (!name) return null;
  const caps = cleanCapabilities(raw.capabilities);
  const lifecycleStatus = lifecycleOf(raw.lifecycleStatus);
  return {
    name,
    usageName: typeof raw.usageName === 'string' ? raw.usageName : '',
    lifecycleStatus,
    residency: residencyOfSku(name),
    capacity: capacityOf(raw.capacity),
    deprecationDate:
      typeof raw.deprecationDate === 'string' ? raw.deprecationDate.slice(0, 40) : null,
    capabilities: caps,
    area: typeof caps.area === 'string' ? caps.area : null,
    restricted: RESTRICTED_LIFECYCLE.test(lifecycleStatus) || capabilityRestricted(caps),
    preview: previewLifecycle(lifecycleStatus),
    modelName,
  };
}

/** One ARM model row -> the catalogue entry the classifier uses. Null when name or version is missing. */
export function parseModelItem(item) {
  if (!item || typeof item !== 'object') return null;
  const model = item.model && typeof item.model === 'object' ? item.model : item;
  const name = typeof model.name === 'string' ? model.name : '';
  const version = typeof model.version === 'string' ? model.version : '';
  if (!name || !version) return null;
  const format =
    typeof model.format === 'string' && model.format
      ? model.format
      : typeof item.kind === 'string' && item.kind
        ? item.kind
        : 'OpenAI';
  const skus = (Array.isArray(model.skus) ? model.skus : [])
    .map((sku) => parseSku(sku, name))
    .filter(Boolean);
  const lifecycleStatus = lifecycleOf(model.lifecycleStatus);
  const caps = cleanCapabilities(model.capabilities);
  const restricted =
    RESTRICTED_LIFECYCLE.test(lifecycleStatus) ||
    capabilityRestricted(caps) ||
    skus.some((sku) => sku.restricted);
  const preview = previewLifecycle(lifecycleStatus) || skus.some((sku) => sku.preview);
  const publisher =
    typeof model.publisher === 'string' && model.publisher ? model.publisher : format;
  return {
    id: `${format}/${name}/${version}`,
    format,
    name,
    version,
    publisher,
    lifecycleStatus,
    displayName: typeof model.displayName === 'string' ? model.displayName.slice(0, 120) : null,
    isDefaultVersion: model.isDefaultVersion === true,
    deprecation:
      typeof model.deprecation?.inference === 'string'
        ? model.deprecation.inference.slice(0, 40)
        : null,
    preview,
    restricted,
    skus,
    areas: [
      ...new Set(
        [caps.area, ...skus.map((sku) => sku.area)].filter(
          (area) => typeof area === 'string' && area,
        ),
      ),
    ],
  };
}

function residencyOf(skus) {
  const set = new Set(skus.map((sku) => sku.residency).filter((r) => r && r !== 'unknown'));
  if (set.size === 0) return 'unknown';
  if (set.size === 1) return [...set][0];
  return 'mixed';
}

function publicQuota(rec) {
  if (!rec) return null;
  return {
    name: rec.name,
    limit: rec.limit,
    used: rec.used,
    remaining: rec.remaining,
    unit: rec.unit,
  };
}

/**
 * One catalogue entry plus quota and deployment state.
 * `quotaReadable` false means the usages call was denied; remaining quota is then unknown.
 */
export function classifyEntry(
  entry,
  { quotaIndex = null, deployed = false, quotaReadable = true } = {},
) {
  const types = entry.skus.map((sku) => {
    const quota = quotaReadable ? quotaFor(quotaIndex, sku, entry.format, entry.name) : null;
    return { ...sku, quota };
  });
  const known = [];
  const seen = new Set();
  for (const type of types) {
    if (!type.quota || seen.has(type.quota.name)) continue;
    seen.add(type.quota.name);
    known.push(type.quota);
  }
  const anyLeft = known.some((q) => q.remaining > 0);
  const allEmpty = known.length > 0 && known.every((q) => q.remaining <= 0);
  let state;
  if (!quotaReadable) state = entry.restricted && !deployed ? 'restricted-access' : 'quota-unknown';
  else if (entry.restricted && !deployed) state = 'restricted-access';
  else if (entry.preview && !deployed && !anyLeft) state = 'restricted-access';
  else if (anyLeft || (deployed && known.length === 0)) state = 'available';
  else if (allEmpty) state = 'insufficient-quota';
  else state = 'quota-unknown';
  const limit = known.reduce((sum, q) => sum + q.limit, 0);
  const used = known.reduce((sum, q) => sum + q.used, 0);
  return {
    id: entry.id,
    name: entry.name,
    version: entry.version,
    format: entry.format,
    publisher: entry.publisher,
    lifecycleStatus: entry.lifecycleStatus || null,
    displayName: entry.displayName,
    isDefaultVersion: entry.isDefaultVersion,
    preview: entry.preview,
    deprecation: entry.deprecation,
    deploymentTypes: types.map((sku) => ({
      name: sku.name,
      usageName: sku.usageName || null,
      lifecycleStatus: sku.lifecycleStatus || null,
      residency: sku.residency,
      capacity: sku.capacity,
      deprecationDate: sku.deprecationDate,
      quota: publicQuota(sku.quota),
    })),
    pricing: null,
    pricingStatus: 'not-exposed',
    dataGovernance: { residency: residencyOf(entry.skus), areas: entry.areas },
    quota: {
      status: !quotaReadable ? 'unauthorized' : known.length ? 'known' : 'unknown',
      limit: known.length ? limit : null,
      used: known.length ? used : null,
      remaining: known.length ? limit - used : null,
    },
    deployed,
    state,
  };
}

export function rollupVersions(states) {
  if (states.includes('available')) return 'available';
  if (states.includes('quota-unknown')) return 'quota-unknown';
  if (states.includes('insufficient-quota')) return 'insufficient-quota';
  if (states.includes('restricted-access')) return 'restricted-access';
  return 'catalogue-unavailable';
}

export function rollupRegions(configuredLocation, regions) {
  const home = regions.find((region) => region.location === configuredLocation);
  if (!home) return 'catalogue-unavailable';
  if (home.source === 'unauthorized') return 'unauthorized';
  if (home.source === 'not-found') return 'unsupported-region';
  if (home.state !== 'catalogue-unavailable') return home.state;
  const elsewhere = regions.some(
    (region) =>
      region.location !== configuredLocation &&
      region.source === 'ok' &&
      region.state !== 'catalogue-unavailable',
  );
  return elsewhere ? 'unsupported-region' : 'catalogue-unavailable';
}

function deploymentKey(format, name, version) {
  return `${String(format || '').toLowerCase()}\n${String(name || '').toLowerCase()}\n${String(version || '').toLowerCase()}`;
}

export function parseDeployments(rows) {
  const out = [];
  const keys = new Set();
  for (const item of rows || []) {
    if (!item || typeof item !== 'object') continue;
    const props = item.properties && typeof item.properties === 'object' ? item.properties : {};
    const model = props.model && typeof props.model === 'object' ? props.model : {};
    const sku = props.sku && typeof props.sku === 'object' ? props.sku : {};
    const name = typeof item.name === 'string' ? item.name : '';
    if (!name || SECRET_KEY.test(name)) continue;
    const format = typeof model.format === 'string' ? model.format : '';
    const modelName = typeof model.name === 'string' ? model.name : '';
    const version = typeof model.version === 'string' ? model.version : '';
    const provisioningState =
      typeof props.provisioningState === 'string' ? props.provisioningState.slice(0, 40) : '';
    const skuName = typeof sku.name === 'string' ? sku.name : '';
    const row = {
      name,
      provisioningState: provisioningState || null,
      model: { format: format || null, name: modelName || null, version: version || null },
      sku: {
        name: skuName || null,
        capacity: numOrNull(sku.capacity),
        residency: residencyOfSku(skuName),
      },
      versionUpgradeOption:
        typeof props.versionUpgradeOption === 'string'
          ? props.versionUpgradeOption.slice(0, 40)
          : null,
      raiPolicyName:
        typeof props.raiPolicyName === 'string' ? props.raiPolicyName.slice(0, 80) : null,
    };
    out.push(row);
    if (modelName && version && !/^(failed|deleting|canceled|cancelled)$/i.test(provisioningState))
      keys.add(deploymentKey(format, modelName, version));
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return { deployments: out, keys };
}

export function parseQuotaRequests(rows) {
  const items = [];
  for (const item of rows || []) {
    const id = safeId(item);
    if (!id) continue;
    const props = item.properties && typeof item.properties === 'object' ? item.properties : {};
    const values = Array.isArray(props.value) ? props.value : [];
    const quotas = [];
    for (const value of values) {
      const raw = value?.name;
      const name = typeof raw === 'string' ? raw : typeof raw?.value === 'string' ? raw.value : '';
      if (!name || name.length > 120) continue;
      quotas.push({ name, limit: numOrNull(value?.limit) });
      if (quotas.length >= 20) break;
    }
    const submitted =
      typeof props.requestSubmitTime === 'string' ? props.requestSubmitTime.slice(0, 40) : null;
    items.push({
      id,
      provisioningState:
        typeof props.provisioningState === 'string' ? props.provisioningState.slice(0, 40) : null,
      submittedAt: submitted,
      message: props.message ? cleanText(props.message) : '',
      quotas,
    });
  }
  return items;
}

function queryValue(query, name) {
  if (!query) return '';
  const value = typeof query.get === 'function' ? query.get(name) : query[name];
  return value == null ? '' : String(value).trim();
}

/** Hub Ops is the hub token or a hub-agent with role admin. modelops is the catalog seat. */
export function mayPrepareFoundry(principal) {
  if (principal?.kind === 'hub') return true;
  if (principal?.kind !== 'hub-agent') return false;
  if (principal.role !== 'admin' && principal.role !== 'modelops') return false;
  return hasScope(principal, 'foundry:read');
}

function requiredText(body, names, pattern, label) {
  let raw = '';
  for (const name of names) {
    if (body?.[name] == null || body[name] === '') continue;
    raw = body[name];
    break;
  }
  if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, `${label} is required`);
  const value = raw.trim();
  if (!pattern.test(value)) throw new HttpError(400, `${label} is invalid`);
  return value;
}

function parseCapacity(body) {
  const raw = body?.capacity;
  const n =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1)
    throw new HttpError(400, 'capacity must be a positive integer');
  return n;
}

export function parsePrepareInput(body, defaultRegion) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'prepare body is required');
  const catalogueId = requiredText(body, ['catalogueId', 'id'], CATALOGUE_ID_RE, 'catalogueId');
  const regionRaw =
    typeof body.region === 'string' && body.region.trim()
      ? body.region
      : typeof body.location === 'string' && body.location.trim()
        ? body.location
        : defaultRegion;
  const region = String(regionRaw || '')
    .trim()
    .toLowerCase();
  if (!LOCATION_RE.test(region)) throw new HttpError(400, 'region is invalid');
  const deploymentType = requiredText(body, ['deploymentType'], SKU_RE, 'deploymentType');
  const capacity = parseCapacity(body);
  const idempotencyKey = requiredText(body, ['idempotencyKey'], IDEMPOTENCY_RE, 'idempotencyKey');
  return { catalogueId, region, deploymentType, capacity, idempotencyKey };
}

function samePrepare(left, right) {
  return (
    left.catalogueId === right.catalogueId &&
    left.region === right.region &&
    left.deploymentType === right.deploymentType &&
    left.capacity === right.capacity
  );
}

function capacityAllowed(bounds, capacity) {
  if (!bounds) return true;
  if (bounds.minimum != null && capacity < bounds.minimum) return false;
  if (bounds.maximum != null && capacity > bounds.maximum) return false;
  if (bounds.step != null && bounds.step > 0) {
    const base = bounds.minimum != null ? bounds.minimum : 0;
    if ((capacity - base) % bounds.step !== 0) return false;
  }
  return true;
}

function optionalId(query, name, pattern, label) {
  const value = queryValue(query, name);
  if (!value) return '';
  if (!pattern.test(value)) throw new HttpError(400, `${label} is invalid`);
  return value;
}

function sameModel(entry, filter) {
  if (filter.model && entry.name.toLowerCase() !== filter.model.toLowerCase()) return false;
  if (filter.version && entry.version.toLowerCase() !== filter.version.toLowerCase()) return false;
  if (!filter.format) return true;
  const format = filter.format.toLowerCase();
  return entry.format.toLowerCase() === format || entry.publisher.toLowerCase() === format;
}

export class Foundry {
  constructor({
    config = { enabled: false },
    audit = null,
    hubSlug = 'hub',
    tokenSource = async () => '',
    fetchImpl = fetch,
    now = Date.now,
    endpoint = MANAGEMENT_HOST,
  } = {}) {
    this.config = config;
    this.audit = audit;
    this.hubSlug = hubSlug;
    this.tokenSource = tokenSource;
    this.fetch = fetchImpl;
    this.now = now;
    this.endpoint = String(endpoint || MANAGEMENT_HOST).replace(/\/+$/, '');
    this.cache = new Map();
    this.prepared = new Map();
    this.deniedAuditAt = new Map();
  }

  get enabled() {
    return Boolean(this.config?.enabled);
  }

  get prepareEnabled() {
    return this.enabled && this.config?.prepareEnabled === true;
  }

  assertEnabled() {
    if (!this.enabled) throw new HttpError(503, FOUNDRY_NOT_CONFIGURED);
  }

  assertPrepareEnabled() {
    this.assertEnabled();
    if (!this.prepareEnabled) throw new HttpError(503, FOUNDRY_PREPARE_DISABLED);
  }

  prepareTtlMs() {
    const seconds = Number(this.config?.prepareTtlSeconds);
    const ttl = Number.isFinite(seconds) && seconds >= 0 ? seconds : PREPARE_TTL_SECONDS;
    return ttl * 1000;
  }

  prepareMax() {
    const max = Number(this.config?.prepareMax);
    return Number.isInteger(max) && max > 0 ? max : MAX_PREPARED;
  }

  prepareStoreKey(principal, idempotencyKey) {
    return `${actorOf(principal) || principal?.kind || 'unknown'}\0${idempotencyKey}`;
  }

  evictPrepared() {
    const now = this.now();
    for (const [key, row] of this.prepared) {
      if (!row || row.exp <= now) this.prepared.delete(key);
    }
  }

  trimPrepared() {
    const max = this.prepareMax();
    while (this.prepared.size >= max) {
      const oldest = this.prepared.keys().next().value;
      if (oldest == null) break;
      this.prepared.delete(oldest);
    }
  }

  target() {
    return {
      provider: 'azure',
      subscriptionId: this.config.subscriptionId,
      resourceGroup: this.config.resourceGroup,
      account: this.config.account,
      project: this.config.project || '',
      location: this.config.location,
    };
  }

  assertUrl(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new HttpError(502, 'foundry read URL is invalid');
    }
    const base = new URL(this.endpoint);
    if (parsed.protocol !== 'https:' || parsed.host !== base.host)
      throw new HttpError(502, 'foundry next page is not on the management host');
    const prefix = `/subscriptions/${this.config.subscriptionId}/`;
    if (!parsed.pathname.startsWith(prefix))
      throw new HttpError(502, 'foundry read left the configured subscription');
  }

  async armGet(path) {
    let next = path.startsWith('https://') ? path : `${this.endpoint}${path}`;
    const rows = [];
    let pages = 0;
    while (next) {
      pages += 1;
      if (pages > MAX_PAGES) throw new HttpError(502, 'foundry read exceeded the page cap');
      this.assertUrl(next);
      let token;
      try {
        token = await this.tokenSource();
      } catch {
        throw new HttpError(503, 'foundry identity token failed');
      }
      if (typeof token !== 'string' || !token)
        throw new HttpError(503, 'foundry identity token failed');
      let res;
      try {
        res = await this.fetch(next, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}` },
        });
      } catch {
        throw new HttpError(502, 'foundry read failed (network)');
      }
      if (res.status === 401 || res.status === 403)
        return { unauthorized: true, notFound: false, status: res.status, rows: [] };
      if (res.status === 404) {
        if (pages === 1) return { unauthorized: false, notFound: true, status: 404, rows: [] };
        throw new HttpError(502, 'foundry read failed (404)');
      }
      if (!res.ok) throw new HttpError(502, `foundry read failed (${res.status})`);
      let body;
      try {
        body = await res.json();
      } catch {
        throw new HttpError(502, 'foundry read failed (invalid json)');
      }
      if (!body || typeof body !== 'object')
        throw new HttpError(502, 'foundry read failed (invalid json)');
      if (Array.isArray(body.value)) rows.push(...body.value);
      next = typeof body.nextLink === 'string' && body.nextLink ? body.nextLink : '';
    }
    return { unauthorized: false, notFound: false, status: 200, rows };
  }

  async cachedGet(path) {
    const ttl = Math.max(0, Number(this.config.cacheSeconds) || 0) * 1000;
    const hit = this.cache.get(path);
    if (hit && hit.exp > this.now()) return hit.value;
    const value = await this.armGet(path);
    if (ttl > 0) this.cache.set(path, { exp: this.now() + ttl, value });
    return value;
  }

  modelsPath(location) {
    return `/subscriptions/${this.config.subscriptionId}/providers/Microsoft.CognitiveServices/locations/${location}/models?api-version=${COGNITIVE_API}`;
  }

  usagesPath(location) {
    return `/subscriptions/${this.config.subscriptionId}/providers/Microsoft.CognitiveServices/locations/${location}/usages?api-version=${COGNITIVE_API}`;
  }

  deploymentsPath() {
    const rg = encodeURIComponent(this.config.resourceGroup);
    const account = encodeURIComponent(this.config.account);
    return `/subscriptions/${this.config.subscriptionId}/resourceGroups/${rg}/providers/Microsoft.CognitiveServices/accounts/${account}/deployments?api-version=${COGNITIVE_API}`;
  }

  quotaRequestsPath(location) {
    return `/subscriptions/${this.config.subscriptionId}/providers/Microsoft.CognitiveServices/locations/${location}/providers/Microsoft.Quota/quotaRequests?api-version=${QUOTA_API}`;
  }

  async auditRead(principal, subject, data) {
    if (!this.audit?.append) return;
    await this.audit.append({
      slug: this.hubSlug || 'hub',
      event: 'foundry.read',
      actor: actorOf(principal),
      subject,
      data,
    });
  }

  async auditWriteDenied(principal, data = {}) {
    if (!this.audit?.append) return;
    const actor = actorOf(principal) || principal?.kind || 'unknown';
    const now = this.now();
    const last = this.deniedAuditAt.get(actor);
    if (last != null && now - last < PREPARE_DENIED_COALESCE_MS) return;
    this.deniedAuditAt.set(actor, now);
    await this.audit.append({
      slug: this.hubSlug || 'hub',
      event: 'foundry.write.denied',
      actor,
      subject: 'prepare',
      data: { operation: 'prepare', ...data },
    });
  }

  async auditPrepare(principal, record) {
    if (!this.audit?.append) return;
    await this.audit.append({
      slug: this.hubSlug || 'hub',
      event: 'foundry.prepare',
      actor: actorOf(principal),
      subject: record.id,
      data: {
        catalogueId: record.catalogueId,
        region: record.region,
        deploymentType: record.deploymentType,
        capacity: record.capacity,
        idempotencyKey: record.idempotencyKey,
        submitted: false,
      },
    });
  }

  async denyPrepare(principal, message = PREPARE_DENIED) {
    await this.auditWriteDenied(principal, { operation: 'prepare' });
    const err = new HttpError(403, message);
    err.foundryDenied = true;
    throw err;
  }

  sourceOf(result) {
    if (result.unauthorized) return 'unauthorized';
    if (result.notFound) return 'not-found';
    if (result.failed) return 'unavailable';
    return 'ok';
  }

  async loadAccount(location) {
    const [models, usages, deployments] = await Promise.all([
      this.cachedGet(this.modelsPath(location)),
      this.cachedGet(this.usagesPath(location)),
      this.cachedGet(this.deploymentsPath()),
    ]);
    return { models, usages, deployments };
  }

  entriesFrom(loaded) {
    const quotaReadable = this.sourceOf(loaded.usages) === 'ok';
    const quotaIndex = quotaReadable ? indexUsages(loaded.usages.rows) : null;
    const deploymentState =
      this.sourceOf(loaded.deployments) === 'ok'
        ? parseDeployments(loaded.deployments.rows)
        : { deployments: [], keys: new Set() };
    const entries = [];
    let truncated = false;
    for (const item of loaded.models.rows) {
      const entry = parseModelItem(item);
      if (!entry) continue;
      if (entries.length >= MAX_MODELS) {
        truncated = true;
        break;
      }
      const deployed = deploymentState.keys.has(
        deploymentKey(entry.format, entry.name, entry.version),
      );
      entries.push(classifyEntry(entry, { quotaIndex, deployed, quotaReadable }));
    }
    entries.sort((a, b) => a.id.localeCompare(b.id));
    return {
      entries,
      truncated,
      sources: {
        models: this.sourceOf(loaded.models),
        usages: this.sourceOf(loaded.usages),
        deployments: this.sourceOf(loaded.deployments),
      },
    };
  }

  hintsFor(sources) {
    const hints = [];
    if (sources.usages === 'unauthorized')
      hints.push('Quota was not readable. Rows are not marked available.');
    if (sources.deployments === 'unauthorized')
      hints.push('Deployment state was not readable, so deployed is false.');
    return hints;
  }

  async models(query, principal) {
    this.assertEnabled();
    const filter = {
      model: optionalId(query, 'model', MODEL_RE, 'model'),
      version: optionalId(query, 'version', VERSION_RE, 'version'),
      format: optionalId(query, 'format', FORMAT_RE, 'format'),
    };
    const loaded = await this.loadAccount(this.config.location);
    const sources = {
      models: this.sourceOf(loaded.models),
      usages: this.sourceOf(loaded.usages),
      deployments: this.sourceOf(loaded.deployments),
    };
    if (sources.models === 'unauthorized') {
      const body = this.envelope('foundry-catalogue.v1', 'unauthorized', {
        sources,
        filter,
        count: 0,
        models: [],
        azureStatus: loaded.models.status,
        hints: ['The managed identity cannot read the Foundry catalogue in this region.'],
      });
      await this.auditRead(principal, 'models', {
        state: 'unauthorized',
        location: this.config.location,
        count: 0,
      });
      return body;
    }
    if (sources.models === 'not-found') {
      const body = this.envelope('foundry-catalogue.v1', 'unsupported-region', {
        sources,
        filter,
        count: 0,
        models: [],
        hints: ['This region has no Cognitive Services model catalogue.'],
      });
      await this.auditRead(principal, 'models', {
        state: 'unsupported-region',
        location: this.config.location,
        count: 0,
      });
      return body;
    }
    const built = this.entriesFrom(loaded);
    const models = built.entries.filter((entry) => sameModel(entry, filter));
    let state = 'ok';
    const hints = this.hintsFor(built.sources);
    if (filter.model && models.length === 0) {
      state = 'catalogue-unavailable';
      hints.push('That model id is not in the configured region catalogue.');
    }
    const body = this.envelope('foundry-catalogue.v1', state, {
      sources: built.sources,
      filter: {
        model: filter.model || null,
        version: filter.version || null,
        format: filter.format || null,
      },
      count: models.length,
      truncated: built.truncated,
      models,
      hints,
      notes: { pricing: PRICING_NOTE, residency: RESIDENCY_NOTE, scale: SCALE_NOTE },
    });
    await this.auditRead(principal, 'models', {
      state,
      location: this.config.location,
      count: models.length,
      model: filter.model || null,
    });
    return body;
  }

  parseLocations(query) {
    const raw = queryValue(query, 'locations');
    const names = [];
    if (raw) {
      for (const part of raw.split(',')) {
        const name = part.trim().toLowerCase();
        if (!name) continue;
        if (!LOCATION_RE.test(name))
          throw new HttpError(400, 'locations must be azure region names');
        if (!names.includes(name)) names.push(name);
      }
    }
    if (!names.includes(this.config.location)) names.unshift(this.config.location);
    if (names.length > MAX_LOCATIONS)
      throw new HttpError(
        400,
        `locations must be at most ${MAX_LOCATIONS} regions, including the configured region`,
      );
    return names;
  }

  async regionSnapshot(location, filter, deploymentKeys) {
    const [models, usages] = await Promise.all([
      this.cachedGet(this.modelsPath(location)),
      this.cachedGet(this.usagesPath(location)),
    ]);
    const source = this.sourceOf(models);
    if (source !== 'ok')
      return {
        location,
        source,
        state: source === 'not-found' ? 'unsupported-region' : source,
        versions: [],
      };
    const quotaReadable = this.sourceOf(usages) === 'ok';
    const quotaIndex = quotaReadable ? indexUsages(usages.rows) : null;
    const home = location === this.config.location;
    const versions = [];
    for (const item of models.rows) {
      const entry = parseModelItem(item);
      if (!entry || !sameModel(entry, filter)) continue;
      const deployed =
        home && deploymentKeys.has(deploymentKey(entry.format, entry.name, entry.version));
      const row = classifyEntry(entry, { quotaIndex, deployed, quotaReadable });
      versions.push({
        id: row.id,
        version: row.version,
        format: row.format,
        lifecycleStatus: row.lifecycleStatus,
        preview: row.preview,
        state: row.state,
        deployed: row.deployed,
        quotaRemaining: row.quota.remaining,
        residency: row.dataGovernance.residency,
      });
      if (versions.length >= 50) break;
    }
    versions.sort((a, b) => a.id.localeCompare(b.id));
    return {
      location,
      source: 'ok',
      usages: this.sourceOf(usages),
      state: rollupVersions(versions.map((version) => version.state)),
      versions,
    };
  }

  async availability(query, principal) {
    this.assertEnabled();
    const model = optionalId(query, 'model', MODEL_RE, 'model');
    if (!model) throw new HttpError(400, 'model is required');
    const filter = {
      model,
      version: optionalId(query, 'version', VERSION_RE, 'version'),
      format: optionalId(query, 'format', FORMAT_RE, 'format'),
    };
    const locations = this.parseLocations(query);
    const deployments = await this.cachedGet(this.deploymentsPath());
    const deploymentKeys =
      this.sourceOf(deployments) === 'ok' ? parseDeployments(deployments.rows).keys : new Set();
    const regions = [];
    for (const location of locations)
      regions.push(await this.regionSnapshot(location, filter, deploymentKeys));
    const state = rollupRegions(this.config.location, regions);
    const body = this.envelope('foundry-availability.v1', state, {
      model,
      version: filter.version || null,
      format: filter.format || null,
      configuredLocation: this.config.location,
      checkedLocations: locations,
      regions,
      notes: { pricing: PRICING_NOTE, residency: RESIDENCY_NOTE },
    });
    await this.auditRead(principal, 'availability', {
      state,
      location: this.config.location,
      count: regions.length,
      model,
    });
    return body;
  }

  async deployments(_query, principal) {
    this.assertEnabled();
    const loaded = await this.cachedGet(this.deploymentsPath());
    const source = this.sourceOf(loaded);
    if (source === 'unauthorized') {
      const body = this.envelope('foundry-deployments.v1', 'unauthorized', {
        sources: { deployments: source },
        count: 0,
        deployments: [],
        azureStatus: loaded.status,
        hints: ['The managed identity cannot read Foundry deployments.'],
      });
      await this.auditRead(principal, 'deployments', {
        state: 'unauthorized',
        location: this.config.location,
        count: 0,
      });
      return body;
    }
    const parsed = parseDeployments(loaded.rows);
    const body = this.envelope('foundry-deployments.v1', 'ok', {
      sources: { deployments: source },
      count: parsed.deployments.length,
      deployments: parsed.deployments,
    });
    await this.auditRead(principal, 'deployments', {
      state: 'ok',
      location: this.config.location,
      count: parsed.deployments.length,
    });
    return body;
  }

  async quota(_query, principal) {
    this.assertEnabled();
    const location = this.config.location;
    const usages = await this.cachedGet(this.usagesPath(location));
    let requests;
    try {
      requests = await this.cachedGet(this.quotaRequestsPath(location));
    } catch (err) {
      if (err instanceof HttpError && err.status === 502) requests = { failed: true, rows: [] };
      else throw err;
    }
    const usageSource = this.sourceOf(usages);
    const requestSource = requests.failed ? 'unavailable' : this.sourceOf(requests);
    const usageRows = usageSource === 'ok' ? indexUsages(usages.rows).list : [];
    const requestItems = requestSource === 'ok' ? parseQuotaRequests(requests.rows) : [];
    const requestHint =
      requestSource === 'unauthorized'
        ? 'Pending quota requests were not readable. This is not an empty request list.'
        : requestSource === 'unavailable'
          ? 'Pending quota requests could not be read.'
          : '';
    const state =
      usageSource === 'unauthorized'
        ? 'unauthorized'
        : usageSource === 'not-found'
          ? 'unsupported-region'
          : 'ok';
    const body = this.envelope('foundry-quota.v1', state, {
      sources: { usages: usageSource, requests: requestSource },
      count: usageRows.length,
      usages: usageRows,
      requests: {
        state: requestSource === 'ok' ? 'ok' : requestSource,
        hint: requestHint,
        count: requestItems.length,
        items: requestItems,
      },
      notes: { scale: SCALE_NOTE },
      hints:
        state === 'unauthorized'
          ? ['The managed identity cannot read Foundry quota in this region.']
          : [],
    });
    await this.auditRead(principal, 'quota', {
      state,
      location,
      count: usageRows.length,
      requests: requestSource,
    });
    return body;
  }

  envelope(schema, state, extra) {
    return {
      schema,
      state,
      target: this.target(),
      fetchedAt: new Date(this.now()).toISOString(),
      ...extra,
    };
  }

  /**
   * Dry-run access or quota request. Validates against the phase 1 catalogue read, stores the
   * record, and never issues an Azure write. The same idempotency key returns the stored record.
   */
  async prepare(body, principal) {
    if (!mayPrepareFoundry(principal)) await this.denyPrepare(principal);
    this.assertPrepareEnabled();
    const input = parsePrepareInput(body, this.config.location);
    this.evictPrepared();
    const storeKey = this.prepareStoreKey(principal, input.idempotencyKey);
    const existing = this.prepared.get(storeKey);
    if (existing) {
      if (!samePrepare(existing.input, input))
        throw new HttpError(409, 'idempotencyKey already used with a different prepare payload');
      return existing.record;
    }
    const loaded = await this.loadAccount(input.region);
    const source = this.sourceOf(loaded.models);
    if (source === 'unauthorized')
      throw new HttpError(409, 'catalogue is unauthorized; prepare cannot validate the id');
    if (source === 'not-found') throw new HttpError(400, 'region has no Foundry catalogue');
    const built = this.entriesFrom(loaded);
    const entry = built.entries.find((row) => row.id === input.catalogueId);
    if (!entry) throw new HttpError(400, 'catalogue id is not in the region catalogue');
    const sku = entry.deploymentTypes.find((type) => type.name === input.deploymentType);
    if (!sku) throw new HttpError(400, 'deploymentType is not on that catalogue id');
    if (!capacityAllowed(sku.capacity, input.capacity))
      throw new HttpError(400, 'capacity is outside the catalogue bounds');
    const record = {
      schema: 'foundry-request.v1',
      state: 'prepared',
      submitted: false,
      id: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      catalogueId: entry.id,
      region: input.region,
      deploymentType: input.deploymentType,
      capacity: input.capacity,
      catalogue: {
        state: entry.state,
        deployed: entry.deployed,
        preview: entry.preview,
        quotaRemaining: entry.quota.remaining,
        residency: entry.dataGovernance.residency,
      },
      target: this.target(),
      preparedAt: new Date(this.now()).toISOString(),
      actor: actorOf(principal),
    };
    this.evictPrepared();
    this.trimPrepared();
    this.prepared.set(storeKey, { input, record, exp: this.now() + this.prepareTtlMs() });
    await this.auditPrepare(principal, record);
    return record;
  }
}
