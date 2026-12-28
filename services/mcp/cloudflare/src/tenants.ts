/**
 * Per-tenant credential selection for mcp-cloudflare (`credsFor()` pattern, as mcp-planka).
 *
 * slug -> { apiToken, accountId?, zoneId? }. The slug is resolved by the governed gateway
 * (tenant-header.ts); credentials are looked up from the RESOLVED slug only, never from a
 * caller-supplied value. A tenant with no token fails closed with a message naming the
 * missing Secret Manager entry; it can never fall through to another tenant's account.
 *
 * Credentials are read AT REQUEST TIME from the mounted directory (one optional projected
 * Secret per tenant credential), so a tenant whose secret lands after the pod started
 * works without a restart, and optional keys may be absent.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR   files `<slug>__CLOUDFLARE_API_TOKEN` (required),
 *                          `<slug>__CLOUDFLARE_ACCOUNT_ID`, `<slug>__CLOUDFLARE_ZONE_ID` (optional)
 *   CLOUDFLARE__<SLUG>__<KEY>   env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'cloudflare';
export const TOKEN_KEY = 'CLOUDFLARE_API_TOKEN';
export const ACCOUNT_KEY = 'CLOUDFLARE_ACCOUNT_ID';
export const ZONE_KEY = 'CLOUDFLARE_ZONE_ID';
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantCreds {
  slug: string;
  apiToken: string;
  accountId?: string;
  /** If set, DNS tools reject any other zone id. */
  zoneId?: string;
}

export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export interface CredSource {
  get(slug: string, key: string): string | null;
  describe(): string;
}

export class DirCredSource implements CredSource {
  constructor(private readonly dir: string) {}
  get(slug: string, key: string): string | null {
    if (!SLUG_RE.test(slug) || !/^[A-Z][A-Z0-9_]*$/.test(key)) return null;
    try {
      const v = readFileSync(join(this.dir, `${slug}__${key}`), 'utf8').trim();
      return v || null;
    } catch {
      return null;
    }
  }
  describe(): string {
    return `dir:${this.dir}`;
  }
}

export class EnvCredSource implements CredSource {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly prefix = 'CLOUDFLARE',
  ) {}
  get(slug: string, key: string): string | null {
    if (!SLUG_RE.test(slug)) return null;
    const v = (this.env[`${this.prefix}__${slugEnvKey(slug)}__${key}`] ?? '').trim();
    return v || null;
  }
  describe(): string {
    return `env:${this.prefix}__<SLUG>__<KEY>`;
  }
}

export function credSourceFromEnv(env: NodeJS.ProcessEnv): CredSource {
  const dir = (env.MCP_TENANT_CREDS_DIR ?? '').trim();
  return dir ? new DirCredSource(dir) : new EnvCredSource(env);
}

export class NotConfiguredError extends Error {
  constructor(
    readonly slug: string,
    readonly secretName: string,
  ) {
    super(
      `Cloudflare is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing. Ask the hub operator to add the tenant's Cloudflare API token; no Cloudflare call was made.`,
    );
    this.name = 'NotConfiguredError';
  }
}

export class TenantResolver {
  constructor(private readonly source: CredSource) {}

  /** Downstream creds for a RESOLVED slug. Throws NotConfiguredError when unconfigured; never another tenant's. */
  credsFor(slug: string): TenantCreds {
    if (!SLUG_RE.test(slug))
      throw new NotConfiguredError(slug, `int--${SERVER}--<slug>--${TOKEN_KEY}`);
    const apiToken = this.source.get(slug, TOKEN_KEY);
    if (!apiToken) throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--${TOKEN_KEY}`);
    const accountId = this.source.get(slug, ACCOUNT_KEY) ?? undefined;
    const zoneId = this.source.get(slug, ZONE_KEY) ?? undefined;
    return { slug, apiToken, accountId, zoneId };
  }

  hasCreds(slug: string): boolean {
    try {
      this.credsFor(slug);
      return true;
    } catch {
      return false;
    }
  }

  get sourceDescription(): string {
    return this.source.describe();
  }
}
