// Azure Key Vault secrets for the Control API (plan unit A1, PRD D6), SDK-free like gcp.js: a bearer token
// from the identity provider (cloud/identity.js: Entra Workload Identity, the projected federated token file
// exchanged at the authority with a client_assertion, scope `secrets`) and the Key Vault REST API. Same method surface as the Secret Manager subset of GcpClient
// (secretExists, createSecret, getSecret, listSecrets, listSecretVersionsMeta, countSecretVersions,
// addSecretVersion, accessSecretValue) over *logical* names; names.js maps every logical name to its vault
// and in-vault name. Payloads are read only through accessSecretValue, which keeps the ACCESSIBLE_SECRET_RE
// guard of the GCP client (the Teams bot triples: tenant--<slug>--TENANT_MSTEAMS_* and platform--hub-msteams--*); every other call lists metadata only (`/versions` and `/secrets` return no values).

import { readFile } from 'node:fs/promises';
import { ACCESSIBLE_SECRET_RE, isManagedReadableSecretName } from '../gcp.js';
import { Identity } from './identity.js';
import {
  AXLE_NAME_TAG,
  DEFAULT_HUB_SLUG,
  keyVaultSecretName,
  logicalNameFrom,
  parseLogicalName,
  platformVaultName,
  tenantVaultName,
  vaultNameFor,
} from './names.js';

export const KEY_VAULT_API_VERSION = '7.5';
const DEFAULT_AUTHORITY_HOST = 'https://login.microsoftonline.com';
const DEFAULT_VAULT_DOMAIN = 'vault.azure.net';

/** Key Vault secret item (list or versions entry) reduced to the Control API's secret metadata shape. */
function metaOf(item, logicalName) {
  const attrs = item?.attributes || {};
  const created = Number.isFinite(attrs.created)
    ? new Date(attrs.created * 1000).toISOString()
    : null;
  const labels = { ...(item?.tags || {}) };
  delete labels[AXLE_NAME_TAG];
  return { name: logicalName, createTime: created, labels, replication: null, rotation: null };
}

function versionIdOf(item) {
  return String(item?.id || '')
    .split('/')
    .pop();
}

export class AzureKeyVaultSecrets {
  /**
   * @param {object} o
   * @param {string} o.tenantId Entra tenant id
   * @param {string} o.clientId client id of the control-api user-assigned identity
   * @param {string} o.federatedTokenFile projected service-account token (AZURE_FEDERATED_TOKEN_FILE)
   * @param {string} o.keyVaultPrefix Terraform name_prefix (vault names kv-<prefix>-platform, kv-<prefix>-t-<hash>)
   * @param {() => Promise<string[]>} [o.tenantSlugs] slugs whose vaults listSecrets visits (platform vault always)
   * @param {Identity} [o.identity] shared identity provider (cloud/identity.js); built from the azure settings when absent
   */
  constructor({
    tenantId,
    clientId,
    federatedTokenFile,
    keyVaultPrefix,
    tenantSlugs = async () => [],
    hubSlug = DEFAULT_HUB_SLUG,
    authorityHost = DEFAULT_AUTHORITY_HOST,
    vaultDomain = DEFAULT_VAULT_DOMAIN,
    fetchImpl = fetch,
    readFileImpl = readFile,
    tokenSource = null,
    identity = null,
    now = Date.now,
  } = {}) {
    for (const [k, v] of Object.entries({ tenantId, clientId, keyVaultPrefix })) {
      if (!v) throw new Error(`azure secrets: ${k} is required`);
    }
    if (!federatedTokenFile && !tokenSource && !identity)
      throw new Error('azure secrets: federatedTokenFile is required');
    this.tenantId = tenantId;
    this.clientId = clientId;
    this.federatedTokenFile = federatedTokenFile;
    this.prefix = keyVaultPrefix;
    this.tenantSlugs = tenantSlugs;
    this.hubSlug = hubSlug;
    this.authorityHost = authorityHost.replace(/\/+$/, '');
    this.vaultDomain = vaultDomain;
    this.fetch = fetchImpl;
    this.readFile = readFileImpl;
    this.now = now;
    // Key Vault tokens come from the identity provider (plan unit A2): the Entra client-credentials exchange with
    // the projected federated token, cached per scope.
    this.identity =
      identity ||
      (tokenSource
        ? null
        : new Identity({
            provider: 'azure',
            azure: { tenantId, clientId, federatedTokenFile, authorityHost: this.authorityHost },
            fetchImpl,
            readFileImpl,
            now,
          }));
    this.tokenSource = tokenSource || (() => this.identity.token('secrets'));
    // createSecret records labels until the first version lands (Key Vault has no empty container).
    this.pendingLabels = new Map();
  }

  vaultUrl(vaultName) {
    return `https://${vaultName}.${this.vaultDomain}`;
  }

  /** Vault URL + in-vault name for a logical name; throws for admin-- and non-logical names. */
  locate(logicalName) {
    const opts = { hubSlug: this.hubSlug };
    return {
      vault: this.vaultUrl(vaultNameFor(logicalName, this.prefix, opts)),
      name: keyVaultSecretName(logicalName, opts),
    };
  }

  async authed(url, init = {}) {
    const token = await this.tokenSource();
    const headers = { ...(init.headers || {}), authorization: `Bearer ${token}` };
    return this.fetch(url, { ...init, headers });
  }

  kvUrl(vault, path, params = {}) {
    const q = new URLSearchParams({ 'api-version': KEY_VAULT_API_VERSION, ...params });
    return `${vault}${path}?${q}`;
  }

  /** All pages of a Key Vault list endpoint (`value` + `nextLink`), capped. */
  async listAll(firstUrl, { maxPages = 20 } = {}) {
    const out = [];
    let url = firstUrl;
    for (let page = 0; url && page < maxPages; page++) {
      const res = await this.authed(url);
      if (res.status === 404) return { status: 404, items: out };
      if (!res.ok) throw new Error(`key vault list -> ${res.status}`);
      const body = await res.json();
      out.push(...(body.value || []));
      url = body.nextLink || '';
    }
    return { status: 200, items: out };
  }

  async versions(logicalName) {
    const { vault, name } = this.locate(logicalName);
    const { status, items } = await this.listAll(
      this.kvUrl(vault, `/secrets/${encodeURIComponent(name)}/versions`, { maxresults: '25' }),
    );
    if (status === 404) return null;
    return items.sort(
      (a, b) => Number(b?.attributes?.created || 0) - Number(a?.attributes?.created || 0),
    );
  }

  async secretExists(logicalName) {
    const v = await this.versions(logicalName);
    return Array.isArray(v) && v.length > 0;
  }

  /** No empty containers in Key Vault: remembers the labels for the first version. true when nothing existed yet. */
  async createSecret(logicalName, labels = {}) {
    if (await this.secretExists(logicalName)) return false;
    this.pendingLabels.set(logicalName, { ...labels });
    return true;
  }

  /** Metadata only: logical name, createTime of the oldest known version, tags of the newest; null when absent. */
  async getSecret(logicalName) {
    const v = await this.versions(logicalName);
    if (!v || v.length === 0) return null;
    const newest = v[0];
    const oldest = v[v.length - 1];
    const meta = metaOf(newest, logicalName);
    const created = Number(oldest?.attributes?.created);
    meta.createTime = Number.isFinite(created)
      ? new Date(created * 1000).toISOString()
      : meta.createTime;
    return meta;
  }

  async listSecretVersionsMeta(logicalName) {
    const v = await this.versions(logicalName);
    if (!v) return [];
    return v.slice(0, 100).map((item) => ({
      id: versionIdOf(item),
      state: item?.attributes?.enabled === false ? 'DISABLED' : 'ENABLED',
      createTime: metaOf(item, logicalName).createTime,
    }));
  }

  async countSecretVersions(logicalName) {
    const v = await this.versions(logicalName);
    if (!v) return 0;
    return v.filter((item) => item?.attributes?.enabled !== false).length;
  }

  /**
   * PUT a new version carrying the logical name tag and the secret's labels; returns the version id. Key Vault tags
   * are per version, so a new version of an existing secret keeps the newest version's tags (ownership labels such
   * as axle-kind / axle-tenant / axle-persona), read from version metadata only, never a payload. Labels recorded
   * by createSecret in this process win for the first version.
   */
  async addSecretVersion(logicalName, value) {
    const { vault, name } = this.locate(logicalName);
    const pending = this.pendingLabels.get(logicalName);
    const kept = pending ? {} : (await this.getSecret(logicalName))?.labels || {};
    const tags = { ...kept, ...(pending || {}), [AXLE_NAME_TAG]: logicalName };
    const res = await this.authed(this.kvUrl(vault, `/secrets/${encodeURIComponent(name)}`), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: String(value), tags, contentType: 'text/plain' }),
    });
    if (!res.ok) {
      const detail =
        res.status === 409
          ? ' (a soft-deleted secret of that name may need recovery or purge)'
          : '';
      throw new Error(`key vault set ${logicalName} -> ${res.status}${detail}`);
    }
    const body = await res.json();
    this.pendingLabels.delete(logicalName);
    return String(body.id || `${vault}/secrets/${name}`);
  }

  /** Latest payload; the same narrow allow-list as the GCP client (tenant Teams bot credentials only). */
  async accessSecretValue(logicalName) {
    if (!ACCESSIBLE_SECRET_RE.test(String(logicalName)))
      throw new Error(`secret ${logicalName} is not readable by the Control API`);
    const { vault, name } = this.locate(logicalName);
    const res = await this.authed(this.kvUrl(vault, `/secrets/${encodeURIComponent(name)}`));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`key vault get ${logicalName} -> ${res.status}`);
    const body = await res.json();
    return String(body?.value ?? '');
  }

  /** Latest payload for audited human hub-admin reveal (#2303) and internal runtime brokers. */
  async accessManagedSecretValue(logicalName) {
    if (!isManagedReadableSecretName(logicalName))
      throw new Error(`secret ${logicalName} is protected and not readable`);
    const { vault, name } = this.locate(logicalName);
    const res = await this.authed(this.kvUrl(vault, `/secrets/${encodeURIComponent(name)}`));
    if (res.status === 404) return null;
    if (!res.ok) {
      const err = new Error(`key vault get ${logicalName} -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const body = await res.json();
    return String(body?.value ?? '');
  }

  /**
   * Metadata of every Axle-named secret in the platform vault and in the vaults of the tenants `tenantSlugs`
   * returns (the admin vault is never visited). `filter` accepts the Secret Manager hint the callers already
   * build (`name:"<substring>"`) and narrows client-side; a vault that does not exist or cannot be reached is
   * skipped and reported in `warn` so one missing tenant vault never blanks the inventory.
   */
  async listSecrets({ filter = '', maxPages = 20 } = {}) {
    const hint = /^name:"([^"]*)"$/.exec(String(filter || '').trim())?.[1] || '';
    const vaults = [{ vault: platformVaultName(this.prefix), slug: null }];
    for (const slug of await this.tenantSlugs()) {
      if (slug === this.hubSlug) continue;
      vaults.push({ vault: tenantVaultName(this.prefix, slug), slug });
    }
    const out = [];
    this.warn = [];
    for (const { vault, slug } of vaults) {
      let items;
      try {
        ({ items } = await this.listAll(
          this.kvUrl(this.vaultUrl(vault), '/secrets', { maxresults: '25' }),
          { maxPages },
        ));
      } catch (err) {
        this.warn.push({ vault, error: err.message });
        continue;
      }
      for (const item of items) {
        const kvName = String(item?.id || '')
          .split('/')
          .pop();
        const logical =
          item?.tags?.[AXLE_NAME_TAG] || logicalNameFrom(kvName, slug, { hubSlug: this.hubSlug });
        if (!logical || !parseLogicalName(logical)) continue;
        if (hint && !logical.includes(hint)) continue;
        out.push(metaOf(item, logical));
      }
    }
    return out;
  }
}
