// Cloud provider selection for the Control API (plan units A1, A2). `AXLE_CLOUD_PROVIDER` picks the identity
// provider (identity.js: `token(scope)` from the metadata server or Entra Workload Identity) and the secrets
// implementation: `gcp` keeps the Secret Manager methods of GcpClient (gcp.js), `azure` uses Key Vault
// (azure.js). Both expose the same method surface over logical secret names, so tokens.js, secrets.js,
// llmkeyprovision.js, sitepublish.js and teamspackage.js are unchanged. Object storage (plan unit A3) is the
// `objects` interface (objects/objects.js, byte-identical to tools/objects/node): object URLs gs://<bucket>/<key>
// or az://<account>/<container>/<key>, the scheme picks Cloud Storage or Blob REST. Release events keep using
// GcpClient until unit A7.

import { AzureKeyVaultSecrets } from './azure.js';
import { createIdentity } from './identity.js';
import { createObjects } from './objects/objects.js';

export { AZURE_SCOPES, createIdentity, Identity } from './identity.js';

export { fillObjectUrl, joinObjectUrl, parseObjectUrl, toObjectUrl } from './objects/url.js';

export const CLOUD_PROVIDERS = ['gcp', 'azure'];

/**
 * Object store for config.cloud: null when the hub has no cloud (no GCP project on gcp), otherwise the objects
 * interface over the identity's `objects` token. `cloud.azure.blobEndpoint` overrides the Blob endpoint template
 * (sovereign clouds, private DNS).
 */
export function createObjectStore({ cloud, gcpProject = '', identity, fetchImpl = fetch }) {
  if (cloud.provider !== 'azure' && !gcpProject) return null;
  const blobEndpoint = cloud.azure?.blobEndpoint || undefined;
  return createObjects({ token: (scope) => identity.token(scope), fetchImpl, blobEndpoint });
}

/** An objects.get() result as the Control API reads it: JSON content types parsed, anything else text; null stays null. */
export function objectValue(res) {
  if (!res) return null;
  const text = res.data.toString('utf8');
  if (/json/i.test(res.contentType || '')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * @param {object} o
 * @param {{provider: string, azure: object}} o.cloud config.cloud
 * @param {object|null} o.gcp the GcpClient (gcp provider) or null
 * @param {() => Promise<string[]>} o.tenantSlugs tenant slugs for Key Vault inventory listing
 */
export function createSecretsProvider({
  cloud,
  gcp = null,
  tenantSlugs = async () => [],
  hubSlug = 'hub',
  identity = null,
}) {
  if (cloud.provider === 'azure') {
    return new AzureKeyVaultSecrets({
      ...cloud.azure,
      tenantSlugs,
      hubSlug,
      identity: identity || createIdentity({ cloud }),
    });
  }
  return gcp;
}
