// Google Cloud access with no SDK: an access token from the GKE metadata
// server (Workload Identity on the control-api KSA), Secret Manager REST for minted tokens and provisioned
// secrets (metadata and version add; the only payload read is a Teams bot credential triple: the tenant's for
// site-publish approval verification, sitepublish.js, and the hub bot's for the hub Teams package). Every call is
// scoped by IAM to tenant--/platform-- (admin), int-- (add + view) and
// one Pub/Sub pull subscription (Cloud Build release events), and reading and running the allowlisted
// Cloud Build triggers (POST /api/releases/build, ADR-008 (3)). Object storage (the audit stream and the site-review
// reads) moved to cloud/objects (plan unit A3).

// The tenant Teams bot triple, and the hub bot's (plan unit A11, Terraform modules/entra) for the hub Teams package.
export const ACCESSIBLE_SECRET_RE =
  /^(tenant--[a-z][a-z0-9-]{1,30}[a-z0-9]--TENANT_MSTEAMS_|platform--hub-msteams--)(APP_ID|APP_PASSWORD|TENANT_ID)$/;

const MANAGED_SECRET_NAME_RE =
  /^(?:platform--[a-z][a-z0-9-]*?--|tenant--[a-z][a-z0-9-]{1,30}[a-z0-9]--|int--[a-z][a-z0-9-]{1,25}--[a-z][a-z0-9-]{1,30}[a-z0-9]--)[A-Za-z0-9_-]+$/;
const MANAGED_DENY_PREFIXES = Object.freeze([
  'admin--',
  'platform--control-api--',
  'platform--hub--',
  'platform--llm-proxy--',
  'platform--governed-gateway--',
  'platform--external-secrets--',
]);

/** True when a secret name is a managed platform/tenant/integration secret outside the protected deny list. */
export function isManagedReadableSecretName(name) {
  const s = String(name || '');
  if (!s || s.length > 255 || !MANAGED_SECRET_NAME_RE.test(s)) return false;
  return !MANAGED_DENY_PREFIXES.some((p) => s.startsWith(p));
}

const METADATA_TOKEN_URL =
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token';

/**
 * A Secret Manager `Secret` resource reduced to the metadata the Control API uses: short name, createTime,
 * labels, replication (mode and locations) and rotation schedule. Annotations, topics and etag are dropped.
 */
export function secretMetaOf(s) {
  const rep = s?.replication || {};
  const replication = rep.automatic
    ? { mode: 'automatic', locations: [] }
    : rep.userManaged
      ? {
          mode: 'user-managed',
          locations: (rep.userManaged.replicas || [])
            .map((r) => String(r.location || ''))
            .filter(Boolean),
        }
      : null;
  const rot = s?.rotation;
  const rotation =
    rot && (rot.nextRotationTime || rot.rotationPeriod)
      ? {
          nextRotationTime: rot.nextRotationTime || null,
          rotationPeriod: rot.rotationPeriod || null,
        }
      : null;
  return {
    name: String(s?.name || '')
      .split('/')
      .pop(),
    createTime: s?.createTime || null,
    labels: s?.labels || {},
    replication,
    rotation,
  };
}

export class GcpClient {
  constructor({ project, fetchImpl = fetch, tokenSource } = {}) {
    this.project = project;
    this.fetch = fetchImpl;
    this.tokenSource = tokenSource || (() => this.metadataToken());
    this.cached = null;
  }

  async metadataToken() {
    if (this.cached && this.cached.exp - 60_000 > Date.now()) return this.cached.token;
    const res = await this.fetch(METADATA_TOKEN_URL, { headers: { 'metadata-flavor': 'Google' } });
    if (!res.ok) throw new Error(`metadata token: ${res.status}`);
    const body = await res.json();
    this.cached = { token: body.access_token, exp: Date.now() + body.expires_in * 1000 };
    return this.cached.token;
  }

  async authed(url, init = {}) {
    const token = await this.tokenSource();
    const headers = { ...(init.headers || {}), authorization: `Bearer ${token}` };
    return this.fetch(url, { ...init, headers });
  }

  /**
   * Latest version payload of one secret. Deliberately narrow: only the tenant Teams bot credentials
   * (tenant--<slug>--TENANT_MSTEAMS_{APP_ID,APP_PASSWORD,TENANT_ID}) may be read, for the site-publish
   * tenant-user verification (sitepublish.js). Any other name is refused before a request is made.
   */
  async accessSecretValue(name) {
    if (!ACCESSIBLE_SECRET_RE.test(String(name)))
      throw new Error(`secret ${name} is not readable by the Control API`);
    const res = await this.authed(
      `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets/${encodeURIComponent(name)}/versions/latest:access`,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`secret access ${name} -> ${res.status}`);
    const body = await res.json();
    return Buffer.from(String(body?.payload?.data || ''), 'base64').toString('utf8');
  }

  /**
   * Latest version payload for audited human hub-admin reveal (#2303) and internal runtime brokers.
   * Refuses protected control-plane/provider prefixes before calling Secret Manager.
   */
  async accessManagedSecretValue(name) {
    if (!isManagedReadableSecretName(name))
      throw new Error(`secret ${name} is protected and not readable`);
    const res = await this.authed(
      `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets/${encodeURIComponent(name)}/versions/latest:access`,
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      const err = new Error(`secret access ${name} -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const body = await res.json();
    return Buffer.from(String(body?.payload?.data || ''), 'base64').toString('utf8');
  }

  async secretExists(name) {
    const res = await this.authed(
      `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets/${encodeURIComponent(name)}`,
    );
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`secret get ${name} -> ${res.status}`);
    return true;
  }

  /** Creates the container; returns true when created, false when it already existed (409). */
  async createSecret(name, labels = {}) {
    const res = await this.authed(
      `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets?secretId=${encodeURIComponent(name)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replication: { automatic: {} }, labels }),
      },
    );
    if (res.status === 409) return false;
    if (!res.ok) throw new Error(`secret create ${name} -> ${res.status}`);
    return true;
  }

  /** Secret metadata (name, createTime, labels) or null when it does not exist. Never a payload. */
  async getSecret(name) {
    const res = await this.authed(
      `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets/${encodeURIComponent(name)}`,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`secret get ${name} -> ${res.status}`);
    const body = await res.json();
    return {
      name: String(body.name || '')
        .split('/')
        .pop(),
      createTime: body.createTime || null,
      labels: body.labels || {},
    };
  }

  /** Secret metadata for the project (short names), optionally narrowed by a Secret Manager `filter`; paginated, capped. */
  async listSecrets({ filter = '', pageSize = 100, maxPages = 10 } = {}) {
    const out = [];
    let pageToken = '';
    for (let page = 0; page < maxPages; page++) {
      const q = new URLSearchParams({ pageSize: String(pageSize) });
      if (filter) q.set('filter', filter);
      if (pageToken) q.set('pageToken', pageToken);
      const res = await this.authed(
        `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets?${q}`,
      );
      if (!res.ok) throw new Error(`secret list -> ${res.status}`);
      const body = await res.json();
      for (const s of body.secrets || []) out.push(secretMetaOf(s));
      pageToken = body.nextPageToken || '';
      if (!pageToken) break;
    }
    return out;
  }

  /**
   * Version metadata of one secret: [{ id, state, createTime }], newest first, capped at 100 (metadata only:
   * secretmanager.versions.list, never versions.access; the hub Secrets page, secrets.js inventory()).
   */
  async listSecretVersionsMeta(name) {
    const q = new URLSearchParams({ pageSize: '100' });
    const res = await this.authed(
      `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets/${encodeURIComponent(name)}/versions?${q}`,
    );
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`secret versions ${name} -> ${res.status}`);
    const body = await res.json();
    return (body.versions || [])
      .map((v) => ({
        id: String(v.name || '')
          .split('/')
          .pop(),
        state: typeof v.state === 'string' ? v.state : null,
        createTime: v.createTime || null,
      }))
      .sort((a, b) => String(b.createTime || '').localeCompare(String(a.createTime || '')));
  }

  /** Number of enabled versions (metadata only; payloads are never fetched). */
  async countSecretVersions(name) {
    const q = new URLSearchParams({ pageSize: '100', filter: 'state:ENABLED' });
    const res = await this.authed(
      `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets/${encodeURIComponent(name)}/versions?${q}`,
    );
    if (res.status === 404) return 0;
    if (!res.ok) throw new Error(`secret versions ${name} -> ${res.status}`);
    const body = await res.json();
    return Number.isInteger(body.totalSize) ? body.totalSize : (body.versions || []).length;
  }

  /** Pub/Sub pull: up to `max` messages [{ackId, messageId, publishTime, data (base64), attributes}]. */
  async pullMessages(subscription, max = 50) {
    const res = await this.authed(
      `https://pubsub.googleapis.com/v1/projects/${this.project}/subscriptions/${encodeURIComponent(subscription)}:pull`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxMessages: Math.min(Math.max(Number(max) || 50, 1), 1000) }),
      },
    );
    if (!res.ok) throw new Error(`pubsub pull ${subscription} -> ${res.status}`);
    const body = await res.json();
    return (body.receivedMessages || []).map((r) => ({
      ackId: r.ackId,
      messageId: r.message?.messageId || null,
      publishTime: r.message?.publishTime || null,
      data: r.message?.data || '',
      attributes: r.message?.attributes || {},
    }));
  }

  async acknowledge(subscription, ackIds) {
    if (!ackIds.length) return;
    const res = await this.authed(
      `https://pubsub.googleapis.com/v1/projects/${this.project}/subscriptions/${encodeURIComponent(subscription)}:acknowledge`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ackIds }),
      },
    );
    if (!res.ok) throw new Error(`pubsub acknowledge ${subscription} -> ${res.status}`);
  }

  /** Cloud Build trigger by id or name (global location); null when it does not exist. */
  async getTrigger(trigger) {
    const res = await this.authed(
      `https://cloudbuild.googleapis.com/v1/projects/${this.project}/locations/global/triggers/${encodeURIComponent(trigger)}`,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`cloudbuild trigger get ${trigger} -> ${res.status}`);
    return res.json();
  }

  /** Runs a trigger at the head of `branch`; returns { buildId, logUrl } from the long-running operation. */
  async runTrigger(triggerId, branch) {
    const res = await this.authed(
      `https://cloudbuild.googleapis.com/v1/projects/${this.project}/locations/global/triggers/${encodeURIComponent(triggerId)}:run`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: { branchName: branch } }),
      },
    );
    if (!res.ok) throw new Error(`cloudbuild trigger run ${triggerId} -> ${res.status}`);
    const op = await res.json();
    const b = op.metadata?.build || {};
    return { buildId: b.id || null, logUrl: b.logUrl || null };
  }

  /** Adds a version; returns the version name (never the payload). */
  async addSecretVersion(name, value) {
    const res = await this.authed(
      `https://secretmanager.googleapis.com/v1/projects/${this.project}/secrets/${encodeURIComponent(name)}:addVersion`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payload: { data: Buffer.from(value, 'utf8').toString('base64') } }),
      },
    );
    if (!res.ok) throw new Error(`secret addVersion ${name} -> ${res.status}`);
    const body = await res.json();
    return body.name;
  }
}
