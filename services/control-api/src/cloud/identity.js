// Identity provider (plan unit A2): one `token(scope)` for every cloud call, SDK-free like gcp.js. Two providers,
// selected by AXLE_CLOUD_PROVIDER (config.cloud.provider):
//   gcp    the pod's Workload Identity through the GKE metadata server; the scope is ignored (the metadata
//          server mints cloud-platform tokens) and one token is cached for every caller.
//   azure  Entra Workload Identity: client_credentials with the projected token in AZURE_FEDERATED_TOKEN_FILE
//          as the client assertion, POSTed to <authorityHost>/<tenantId>/oauth2/v2.0/token; one token per
//          scope, cached until five minutes before expiry.
// Scopes are the logical names below (objects, secrets, graph, management, foundry) or a full scope string.
// The same contract is copied into the sidecar, pulse and the batch images (tools/identity for shell hooks).

import { readFile } from 'node:fs/promises';

export const AZURE_SCOPES = Object.freeze({
  objects: 'https://storage.azure.com/.default',
  secrets: 'https://vault.azure.net/.default',
  graph: 'https://graph.microsoft.com/.default',
  management: 'https://management.azure.com/.default',
  foundry: 'https://cognitiveservices.azure.com/.default',
});

export const METADATA_TOKEN_URL =
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token';
export const DEFAULT_AUTHORITY_HOST = 'https://login.microsoftonline.com';
/** Refresh this long before the cached token expires. */
export const EXPIRY_MARGIN_MS = 5 * 60_000;

export function azureScope(scope) {
  return AZURE_SCOPES[scope] || String(scope || '');
}

export class Identity {
  /**
   * @param {object} o
   * @param {'gcp'|'azure'} [o.provider]
   * @param {{tenantId?: string, clientId?: string, federatedTokenFile?: string, authorityHost?: string}} [o.azure]
   * @param {string} [o.metadataTokenUrl] gcp token endpoint (tests)
   */
  constructor({
    provider = 'gcp',
    azure = {},
    metadataTokenUrl = METADATA_TOKEN_URL,
    fetchImpl = fetch,
    readFileImpl = readFile,
    now = Date.now,
  } = {}) {
    if (!['gcp', 'azure'].includes(provider))
      throw new Error(`identity: unknown provider ${provider}`);
    this.provider = provider;
    this.azure = { authorityHost: DEFAULT_AUTHORITY_HOST, ...azure };
    this.azure.authorityHost = String(this.azure.authorityHost || DEFAULT_AUTHORITY_HOST).replace(
      /\/+$/,
      '',
    );
    if (provider === 'azure') {
      for (const k of ['tenantId', 'clientId', 'federatedTokenFile']) {
        if (!this.azure[k])
          throw new Error(`identity: azure.${k} is required when the provider is azure`);
      }
    }
    this.metadataTokenUrl = metadataTokenUrl;
    this.fetch = fetchImpl;
    this.readFile = readFileImpl;
    this.now = now;
    /** @type {Map<string, {token: string, exp: number}>} keyed by resolved scope ('' on gcp) */
    this.cache = new Map();
    this.inflight = new Map();
  }

  describe() {
    return this.provider === 'azure'
      ? { provider: 'azure', clientId: this.azure.clientId, tenantId: this.azure.tenantId }
      : { provider: 'gcp', mode: 'metadata' };
  }

  /** Bearer token for `scope` (logical name or full Azure scope); cached per scope. */
  async token(scope = 'objects') {
    const key = this.provider === 'azure' ? azureScope(scope) : '';
    const hit = this.cache.get(key);
    if (hit && hit.exp - EXPIRY_MARGIN_MS > this.now()) return hit.token;
    if (!this.inflight.has(key)) {
      const p = (this.provider === 'azure' ? this.azureToken(key) : this.metadataToken())
        .then((t) => {
          this.cache.set(key, t);
          return t.token;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return this.inflight.get(key);
  }

  async metadataToken() {
    const res = await this.fetch(this.metadataTokenUrl, {
      headers: { 'metadata-flavor': 'Google' },
    });
    if (!res.ok) throw new Error(`metadata token: ${res.status}`);
    const body = await res.json();
    if (!body.access_token) throw new Error('metadata token: no access_token in the response');
    return { token: body.access_token, exp: this.now() + Number(body.expires_in || 3600) * 1000 };
  }

  async azureToken(scope) {
    if (!scope) throw new Error('identity: a scope is required on azure');
    const assertion = String(await this.readFile(this.azure.federatedTokenFile, 'utf8')).trim();
    if (!assertion) throw new Error('identity: the federated token file is empty');
    const body = new URLSearchParams({
      client_id: this.azure.clientId,
      scope,
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    });
    const res = await this.fetch(
      `${this.azure.authorityHost}/${encodeURIComponent(this.azure.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      },
    );
    if (!res.ok) throw new Error(`entra token: ${res.status}`);
    const tok = await res.json();
    if (!tok.access_token) throw new Error('entra token: no access_token in the response');
    return { token: tok.access_token, exp: this.now() + Number(tok.expires_in || 3600) * 1000 };
  }
}

/** Identity for config.cloud ({ provider, azure: { tenantId, clientId, federatedTokenFile, authorityHost } }). */
export function createIdentity({
  cloud,
  fetchImpl = fetch,
  readFileImpl = readFile,
  now = Date.now,
} = {}) {
  const { tenantId, clientId, federatedTokenFile, authorityHost } = cloud?.azure || {};
  return new Identity({
    provider: cloud?.provider || 'gcp',
    azure: { tenantId, clientId, federatedTokenFile, authorityHost },
    fetchImpl,
    readFileImpl,
    now,
  });
}
