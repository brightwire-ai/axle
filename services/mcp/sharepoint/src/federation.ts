/**
 * Client assertion for the tenant's Entra app, no stored service-account key. Two sources:
 *   Azure Workload Identity (plan unit A2): AZURE_FEDERATED_TOKEN_FILE set by the workload-identity webhook holds a
 *   projected Kubernetes token with the api://AzureADTokenExchange audience; it is the assertion, no Google hop.
 *   GKE: fixed-endpoint Google -> Entra exchange (metadata server access token -> iamcredentials generateIdToken for
 *   the tenant's federation GSA with that audience).
 */
import { readFile } from 'node:fs/promises';

export const FEDERATION_AUDIENCE = 'api://AzureADTokenExchange';
const METADATA =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

/** The projected Azure Workload Identity token when the pod has one; null otherwise. */
export async function workloadIdentityAssertion(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const file = (env.AZURE_FEDERATED_TOKEN_FILE ?? '').trim();
  if (!file) return null;
  let token: string;
  try {
    token = (await readFile(file, 'utf8')).trim();
  } catch {
    throw new Error('SharePoint workload identity token unreadable');
  }
  if (!token) throw new Error('SharePoint workload identity token empty');
  return token;
}

async function jsonResponse(
  url: string,
  init: RequestInit,
  stage: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`SharePoint ${stage} failed HTTP ${res.status}`);
  try {
    const body = await res.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new Error(`SharePoint ${stage} returned malformed JSON`);
  }
}

export async function googleAssertion(
  gsa: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const projected = await workloadIdentityAssertion(env);
  if (projected) return projected;
  if (
    !/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(
      gsa,
    )
  ) {
    throw new Error('Invalid SharePoint federation identity');
  }
  const metadata = await jsonResponse(
    METADATA,
    { headers: { 'Metadata-Flavor': 'Google' } },
    'metadata authentication',
  );
  if (typeof metadata.access_token !== 'string' || !metadata.access_token)
    throw new Error('Missing metadata access token');
  const identity = await jsonResponse(
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(gsa)}:generateIdToken`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${metadata.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ audience: FEDERATION_AUDIENCE, includeEmail: true }),
    },
    'federation assertion',
  );
  if (typeof identity.token !== 'string' || !identity.token)
    throw new Error('Missing Google federation assertion');
  return identity.token;
}
