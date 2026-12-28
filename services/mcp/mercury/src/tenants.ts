/**
 * Per-tenant credential selection for mcp-mercury (`credsFor()` pattern, as mcp-planka).
 *
 * slug -> { token }. The slug is resolved by the governed gateway (tenant-header.ts);
 * credentials are looked up from the RESOLVED slug only, never from a caller-supplied
 * value; a tenant without a token fails closed naming the missing Secret Manager entry.
 * Read AT REQUEST TIME from the mounted directory (optional projected Secrets).
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR   files `<slug>__MERCURY_BANK_TOKEN` (or `<slug>__MERCURY_API_TOKEN`)
 *   MERCURY__<SLUG>__<KEY> env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'mercury';
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export const KEYS = ['MERCURY_BANK_TOKEN', 'MERCURY_API_TOKEN'] as const;

export interface TenantCreds {
  slug: string;
  token: string; // Mercury API bearer token (sent as Authorization: Bearer <token>)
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
    private readonly prefix = 'MERCURY',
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
      `Mercury is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing. Ask the hub operator to add it; no upstream call was made.`,
    );
    this.name = 'NotConfiguredError';
  }
}

export class TenantResolver {
  constructor(private readonly source: CredSource) {}

  /** Downstream creds for a RESOLVED slug. Throws NotConfiguredError when unconfigured; never another tenant's. */
  credsFor(slug: string): TenantCreds {
    if (!SLUG_RE.test(slug))
      throw new NotConfiguredError(slug, `int--${SERVER}--<slug>--${KEYS[0]}`);
    const token = this.source.get(slug, KEYS[0]) ?? this.source.get(slug, KEYS[1]);
    if (!token) throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--${KEYS[0]}`);
    return { slug, token };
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
