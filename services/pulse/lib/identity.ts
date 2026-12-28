/**
 * Identity provider (plan unit A2), the control-api src/cloud/identity.js contract: `token(scope)` for every
 * cloud call, selected by AXLE_CLOUD_PROVIDER.
 *   gcp    the pod's Workload Identity through the metadata server (PULSE_IDENTITY_MODE=metadata);
 *          the scope is ignored (cloud-platform tokens). The Storage SDK (lib/objects/gcs.ts) keeps its own ADC
 *          path on GCP.
 *   azure  Entra Workload Identity: client_credentials with the projected token in AZURE_FEDERATED_TOKEN_FILE
 *          as the client assertion, one token per scope cached until five minutes before expiry. Blob Storage
 *          (lib/objects/blob.ts) and DuckDB's azure secret (lib/objects getAccessToken) use the `objects` token.
 * Scopes are the logical names below or a full Azure scope string. Tokens never appear in an error.
 */
import { readFile } from 'node:fs/promises';

export type CloudProvider = 'gcp' | 'azure';
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const AZURE_SCOPES: Readonly<Record<string, string>> = Object.freeze({
  objects: 'https://storage.azure.com/.default',
  secrets: 'https://vault.azure.net/.default',
  graph: 'https://graph.microsoft.com/.default',
  management: 'https://management.azure.com/.default',
  foundry: 'https://cognitiveservices.azure.com/.default',
});
export const METADATA_TOKEN_URL =
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token';
export const DEFAULT_AUTHORITY_HOST = 'https://login.microsoftonline.com';
export const EXPIRY_MARGIN_MS = 5 * 60_000;

export interface AzureSettings {
  tenantId?: string;
  clientId?: string;
  federatedTokenFile?: string;
  authorityHost?: string;
}

export interface IdentityOptions {
  provider?: string;
  azure?: AzureSettings;
  metadataTokenUrl?: string;
  fetch?: FetchLike;
  readFile?: (path: string) => Promise<string>;
  nowMs?: () => number;
}

export function azureScope(scope: string): string {
  return AZURE_SCOPES[scope] ?? scope;
}

/** Provider named by the environment (AXLE_CLOUD_PROVIDER, default gcp). */
export function cloudProvider(
  env: Record<string, string | undefined> = process.env,
): CloudProvider {
  const p = (env.AXLE_CLOUD_PROVIDER ?? '').trim().toLowerCase();
  if (p === 'azure') return 'azure';
  if (p === '' || p === 'gcp') return 'gcp';
  throw new Error(`identity: unknown provider ${p}`);
}

export class Identity {
  readonly provider: CloudProvider;
  private readonly azure: Required<AzureSettings>;
  private readonly metadataTokenUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly readFileImpl: (path: string) => Promise<string>;
  private readonly nowMs: () => number;
  private readonly cache = new Map<string, { token: string; expMs: number }>();
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(opts: IdentityOptions = {}) {
    const provider = opts.provider ?? 'gcp';
    if (provider !== 'gcp' && provider !== 'azure')
      throw new Error(`identity: unknown provider ${provider}`);
    this.provider = provider;
    const az = opts.azure ?? {};
    this.azure = {
      tenantId: az.tenantId ?? '',
      clientId: az.clientId ?? '',
      federatedTokenFile: az.federatedTokenFile ?? '',
      authorityHost: (az.authorityHost || DEFAULT_AUTHORITY_HOST).replace(/\/+$/, ''),
    };
    if (provider === 'azure') {
      for (const k of ['tenantId', 'clientId', 'federatedTokenFile'] as const) {
        if (!this.azure[k])
          throw new Error(`identity: azure.${k} is required when the provider is azure`);
      }
    }
    this.metadataTokenUrl = opts.metadataTokenUrl || METADATA_TOKEN_URL;
    this.fetchImpl = opts.fetch ?? ((i, init) => fetch(i, init));
    this.readFileImpl = opts.readFile ?? ((p) => readFile(p, 'utf8'));
    this.nowMs = opts.nowMs ?? Date.now;
  }

  describe(): Record<string, string> {
    return this.provider === 'azure'
      ? { provider: 'azure', clientId: this.azure.clientId, tenantId: this.azure.tenantId }
      : { provider: 'gcp', mode: 'metadata' };
  }

  /** Bearer token for `scope` (logical name or full Azure scope); cached per scope. */
  async token(scope = 'objects'): Promise<string> {
    const key = this.provider === 'azure' ? azureScope(scope) : '';
    const hit = this.cache.get(key);
    if (hit && hit.expMs - EXPIRY_MARGIN_MS > this.nowMs()) return hit.token;
    let p = this.inflight.get(key);
    if (!p) {
      p = (this.provider === 'azure' ? this.azureToken(key) : this.metadataToken())
        .then((t) => {
          this.cache.set(key, t);
          return t.token;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  /** Drop the cached token for `scope` (every scope on gcp) so the next call exchanges a fresh one. */
  invalidate(scope = 'objects'): void {
    this.cache.delete(this.provider === 'azure' ? azureScope(scope) : '');
  }

  private async metadataToken(): Promise<{ token: string; expMs: number }> {
    const res = await this.fetchImpl(this.metadataTokenUrl, {
      headers: { 'Metadata-Flavor': 'Google' },
    });
    if (!res.ok) throw new Error(`metadata token: ${res.status}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('metadata token: no access_token in the response');
    return { token: body.access_token, expMs: this.nowMs() + (body.expires_in ?? 3600) * 1000 };
  }

  private async azureToken(scope: string): Promise<{ token: string; expMs: number }> {
    if (!scope) throw new Error('identity: a scope is required on azure');
    const assertion = (await this.readFileImpl(this.azure.federatedTokenFile)).trim();
    if (!assertion) throw new Error('identity: the federated token file is empty');
    const body = new URLSearchParams({
      client_id: this.azure.clientId,
      scope,
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    });
    const res = await this.fetchImpl(
      `${this.azure.authorityHost}/${encodeURIComponent(this.azure.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      },
    );
    if (!res.ok) throw new Error(`entra token: ${res.status}`);
    const tok = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!tok.access_token) throw new Error('entra token: no access_token in the response');
    return { token: tok.access_token, expMs: this.nowMs() + (tok.expires_in ?? 3600) * 1000 };
  }
}

/** Identity from the environment (AXLE_CLOUD_PROVIDER, AZURE_*, GCE_METADATA_TOKEN_URL). */
export function identityFromEnv(
  env: Record<string, string | undefined> = process.env,
  opts: Omit<IdentityOptions, 'provider' | 'azure'> = {},
): Identity {
  return new Identity({
    metadataTokenUrl: env.GCE_METADATA_TOKEN_URL,
    ...opts,
    provider: cloudProvider(env),
    azure: {
      tenantId: env.AZURE_TENANT_ID,
      clientId: env.AZURE_CLIENT_ID,
      federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE,
      authorityHost: env.AZURE_AUTHORITY_HOST,
    },
  });
}

let _identity: Identity | null = null;

/** The process-wide identity (built once from process.env). */
export function getIdentity(): Identity {
  if (!_identity) _identity = identityFromEnv();
  return _identity;
}
