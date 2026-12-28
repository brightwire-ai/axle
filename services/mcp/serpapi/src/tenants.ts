/**
 * Per-tenant credential selection for mcp-serpapi (`credsFor()` pattern, as mcp-planka).
 *
 * slug -> { apiKey }. The slug is resolved by the governed gateway (tenant-header.ts);
 * credentials are looked up from the RESOLVED slug only, never from a caller-supplied
 * value. A tenant with no credentials fails closed with a message naming the missing
 * Secret Manager entry; it can never fall through to another tenant's key.
 *
 * Credentials are read AT REQUEST TIME from the mounted directory, so a tenant whose
 * secret lands after the pod started (ExternalSecret per tenant credential, optional
 * projected volume; kubelet refreshes the files) works without a restart.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR          files `<slug>__SERPAPI_API_KEY` (ExternalSecret from
 *                                 int--serpapi--<slug>--SERPAPI_API_KEY)
 *   SERPAPI__<SLUG>__API_KEY      env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'serpapi';
export const KEY_NAME = 'SERPAPI_API_KEY';
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantCreds {
  slug: string;
  apiKey: string;
}

export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Where credential values come from; `get` returns the trimmed value or null. */
export interface CredSource {
  get(slug: string, key: string): string | null;
  describe(): string;
}

/** Mounted directory of `<slug>__<KEY>` files, read on every call (no restart on new tenants). */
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

/** `SERPAPI__<SLUG>__<KEY>` environment variables (local runs, tests). */
export class EnvCredSource implements CredSource {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly prefix = 'SERPAPI',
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
      `SerpApi is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing. Ask the hub operator to add the tenant's SerpApi key; no search was performed.`,
    );
    this.name = 'NotConfiguredError';
  }
}

export class TenantResolver {
  constructor(private readonly source: CredSource) {}

  /** Downstream creds for a RESOLVED slug. Throws NotConfiguredError when unconfigured; never another tenant's. */
  credsFor(slug: string): TenantCreds {
    if (!SLUG_RE.test(slug))
      throw new NotConfiguredError(slug, `int--${SERVER}--<slug>--${KEY_NAME}`);
    const apiKey = this.source.get(slug, KEY_NAME);
    if (!apiKey) throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--${KEY_NAME}`);
    return { slug, apiKey };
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
