// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Identity provider for the indexer (plan unit A2), the control-api src/cloud/identity.js contract:
// token(scope) selected by AXLE_CLOUD_PROVIDER.
//   gcp    the pod's Workload Identity through the metadata server (GCE_METADATA_TOKEN_URL overrides the
//          endpoint; GCS_ACCESS_TOKEN short-circuits it for tests and local runs); scope ignored.
//   azure  Entra Workload Identity: client_credentials with the projected token in AZURE_FEDERATED_TOKEN_FILE
//          as the client assertion, one token per scope cached until five minutes before expiry.
// Scopes are the logical names below or a full Azure scope string. Tokens never appear in an error.
const fs = require('node:fs/promises');

const AZURE_SCOPES = Object.freeze({
  objects: 'https://storage.azure.com/.default',
  secrets: 'https://vault.azure.net/.default',
  graph: 'https://graph.microsoft.com/.default',
  management: 'https://management.azure.com/.default',
  foundry: 'https://cognitiveservices.azure.com/.default',
});
const METADATA_TOKEN_URL =
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token';
const DEFAULT_AUTHORITY_HOST = 'https://login.microsoftonline.com';
const EXPIRY_MARGIN_MS = 5 * 60_000;

function azureScope(scope) {
  return AZURE_SCOPES[scope] || String(scope || '');
}

class Identity {
  constructor({
    provider = 'gcp',
    azure = {},
    metadataTokenUrl = METADATA_TOKEN_URL,
    staticToken = '',
    fetchImpl = fetch,
    readFileImpl = fs.readFile,
    now = Date.now,
  } = {}) {
    if (!['gcp', 'azure'].includes(provider))
      throw new Error(`identity: unknown provider ${provider}`);
    this.provider = provider;
    this.azure = {
      ...azure,
      authorityHost: String(azure.authorityHost || DEFAULT_AUTHORITY_HOST).replace(/\/+$/, ''),
    };
    if (provider === 'azure') {
      for (const k of ['tenantId', 'clientId', 'federatedTokenFile']) {
        if (!this.azure[k])
          throw new Error(`identity: azure.${k} is required when the provider is azure`);
      }
    }
    this.metadataTokenUrl = metadataTokenUrl;
    this.staticToken = staticToken;
    this.fetch = fetchImpl;
    this.readFile = readFileImpl;
    this.now = now;
    this.cache = new Map();
    this.inflight = new Map();
  }

  describe() {
    return this.provider === 'azure'
      ? { provider: 'azure', clientId: this.azure.clientId, tenantId: this.azure.tenantId }
      : { provider: 'gcp', mode: this.staticToken ? 'static' : 'metadata' };
  }

  async token(scope = 'objects') {
    if (this.provider === 'gcp' && this.staticToken) return this.staticToken;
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
      headers: { 'Metadata-Flavor': 'Google' },
    });
    if (!res.ok) throw new Error(`metadata token -> HTTP ${res.status}`);
    const j = await res.json();
    if (!j.access_token) throw new Error('metadata token response has no access_token');
    return { token: j.access_token, exp: this.now() + Number(j.expires_in || 3600) * 1000 };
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
    if (!res.ok) throw new Error(`entra token -> HTTP ${res.status}`);
    const j = await res.json();
    if (!j.access_token) throw new Error('entra token response has no access_token');
    return { token: j.access_token, exp: this.now() + Number(j.expires_in || 3600) * 1000 };
  }
}

/** Identity from the process environment (AXLE_CLOUD_PROVIDER, AZURE_*, GCE_METADATA_TOKEN_URL, GCS_ACCESS_TOKEN). */
function identityFromEnv(
  env = process.env,
  { fetchImpl = fetch, readFileImpl = fs.readFile, now = Date.now } = {},
) {
  const provider = (env.AXLE_CLOUD_PROVIDER || 'gcp').toLowerCase();
  return new Identity({
    provider,
    azure: {
      tenantId: env.AZURE_TENANT_ID,
      clientId: env.AZURE_CLIENT_ID,
      federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE,
      authorityHost: env.AZURE_AUTHORITY_HOST,
    },
    metadataTokenUrl: env.GCE_METADATA_TOKEN_URL || METADATA_TOKEN_URL,
    staticToken: provider === 'gcp' ? env.GCS_ACCESS_TOKEN || '' : '',
    fetchImpl,
    readFileImpl,
    now,
  });
}

module.exports = {
  Identity,
  identityFromEnv,
  azureScope,
  AZURE_SCOPES,
  METADATA_TOKEN_URL,
  EXPIRY_MARGIN_MS,
};
