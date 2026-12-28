// Identity provider for the sidecar (plan unit A2), same contract as control-api src/cloud/identity.js:
// `token(scope)` for every cloud call, selected by AXLE_CLOUD_PROVIDER.
//   gcp    today's GcpIdentity (gcp.js): the projected KSA token exchanged at STS and impersonated into
//          the tenant GSA (GOOGLE_APPLICATION_CREDENTIALS), or the metadata server. The scope is ignored
//          (cloud-platform tokens).
//   azure  Entra Workload Identity: client_credentials with the projected token in
//          AZURE_FEDERATED_TOKEN_FILE as the client assertion, one token per scope cached until five
//          minutes before expiry.
// Object storage (plan unit A3) is objects/objects.js over `token('objects')`: Cloud Storage for gs:// URLs,
// Blob REST for az:// URLs.
// Scopes are the logical names below or a full Azure scope string. No SDK, no dependencies.

import { readFile } from 'node:fs/promises';
import { GcpIdentity } from './gcp.js';

export const AZURE_SCOPES = Object.freeze({
  objects: 'https://storage.azure.com/.default',
  secrets: 'https://vault.azure.net/.default',
  graph: 'https://graph.microsoft.com/.default',
  management: 'https://management.azure.com/.default',
  foundry: 'https://cognitiveservices.azure.com/.default',
});
export const DEFAULT_AUTHORITY_HOST = 'https://login.microsoftonline.com';
export const EXPIRY_MARGIN_MS = 5 * 60_000;

export function azureScope(scope) {
  return AZURE_SCOPES[scope] || String(scope || '');
}

/** Entra Workload Identity token source. */
export class AzureIdentity {
  constructor({
    tenantId,
    clientId,
    federatedTokenFile,
    authorityHost = DEFAULT_AUTHORITY_HOST,
    fetchImpl = fetch,
    readFileImpl = readFile,
    now = Date.now,
  } = {}) {
    for (const [k, v] of Object.entries({ tenantId, clientId, federatedTokenFile })) {
      if (!v) throw new Error(`identity: azure.${k} is required when the provider is azure`);
    }
    this.provider = 'azure';
    this.tenantId = tenantId;
    this.clientId = clientId;
    this.federatedTokenFile = federatedTokenFile;
    this.authorityHost = String(authorityHost || DEFAULT_AUTHORITY_HOST).replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.readFile = readFileImpl;
    this.now = now;
    this.cache = new Map();
    this.inflight = new Map();
  }

  describe() {
    return {
      provider: 'azure',
      mode: 'workload-identity',
      clientId: this.clientId,
      tenantId: this.tenantId,
    };
  }

  async token(scope = 'objects') {
    const key = azureScope(scope);
    if (!key) throw new Error('identity: a scope is required on azure');
    const hit = this.cache.get(key);
    if (hit && hit.exp - EXPIRY_MARGIN_MS > this.now()) return hit.token;
    if (!this.inflight.has(key)) {
      const p = this.exchange(key)
        .then((t) => {
          this.cache.set(key, t);
          return t.token;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return this.inflight.get(key);
  }

  async exchange(scope) {
    const assertion = String(await this.readFile(this.federatedTokenFile, 'utf8')).trim();
    if (!assertion) throw new Error('identity: the federated token file is empty');
    const body = new URLSearchParams({
      client_id: this.clientId,
      scope,
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    });
    const res = await this.fetch(
      `${this.authorityHost}/${encodeURIComponent(this.tenantId)}/oauth2/v2.0/token`,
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

/** GcpIdentity with the provider contract (token(scope) -> accessToken(), provider-tagged describe()). */
export class GcpProviderIdentity extends GcpIdentity {
  constructor(opts) {
    super(opts);
    this.provider = 'gcp';
  }

  describe() {
    return { provider: 'gcp', ...super.describe() };
  }

  async token() {
    return this.accessToken();
  }
}

/**
 * The identity for config.cloud ({ provider, azure }) and config.gcpCredentialsPath (sidecar config.js).
 * Throws when the provider's settings are missing or the GCP credential file cannot be read.
 */
export function createIdentity({
  cloud = {},
  gcpCredentialsPath = '',
  fetchImpl = fetch,
  readFileImpl = readFile,
  now = Date.now,
} = {}) {
  const provider = cloud.provider || 'gcp';
  if (provider === 'azure')
    return new AzureIdentity({ ...(cloud.azure || {}), fetchImpl, readFileImpl, now });
  if (provider !== 'gcp') throw new Error(`identity: unknown provider ${provider}`);
  return new GcpProviderIdentity({ credentialsPath: gcpCredentialsPath, fetchImpl });
}
