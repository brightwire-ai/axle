/**
 * Per-tenant credential selection for mcp-outlook (`credsFor()` pattern,
 * carried over from the legacy server unchanged in spirit).
 *
 * slug -> Entra app credentials { tenantId, clientId, clientSecret }. The slug
 * is resolved by the governed gateway (tenant-header.ts); credentials are
 * looked up from the RESOLVED slug only, never from a caller-supplied value.
 * A tenant with no credentials fails closed and can never fall through to
 * another tenant's Graph app.
 *
 * Credentials are read AT REQUEST TIME from the mounted directory (one optional
 * projected Secret per tenant credential), so a tenant whose secrets land after
 * the pod started works without a restart (same as mcp-sharepoint / mcp-ms-teams).
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR    directory of files `<slug>__TENANT_ID`, `<slug>__CLIENT_ID`,
 *                           `<slug>__CLIENT_SECRET` (Secret synced by an ExternalSecret
 *                           from int--outlook--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET})
 *   MSFT__<SLUG>__TENANT_ID / CLIENT_ID / CLIENT_SECRET   env fallback (local runs, tests)
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'outlook';
export const CREDENTIAL_KEYS = ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET'] as const;
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantCreds {
  slug: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

/** alpha-corp -> ALPHA_CORP */
export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Where credential values come from; `get` returns the trimmed value or null. */
export interface CredSource {
  get(slug: string, key: string): string | null;
  /** Slugs that have at least one credential file/variable (for /healthz counts only). */
  slugs(): string[];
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
  slugs(): string[] {
    let names: string[] = [];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const out = new Set<string>();
    for (const f of names) {
      const m = /^([a-z][a-z0-9-]{1,22})__([A-Z][A-Z0-9_]*)$/.exec(f);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (m) out.add(m[1]!);
    }
    return [...out];
  }
  describe(): string {
    return `dir:${this.dir}`;
  }
}

/** `MSFT__<SLUG>__<KEY>` environment variables (local runs, tests). */
export class EnvCredSource implements CredSource {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly prefix = 'MSFT',
  ) {}
  get(slug: string, key: string): string | null {
    if (!SLUG_RE.test(slug)) return null;
    const v = (this.env[`${this.prefix}__${slugEnvKey(slug)}__${key}`] ?? '').trim();
    return v || null;
  }
  slugs(): string[] {
    const out = new Set<string>();
    for (const k of Object.keys(this.env)) {
      const m = new RegExp(`^${this.prefix}__([A-Z0-9_]+)__CLIENT_ID$`).exec(k);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (m) out.add(m[1]!.toLowerCase().replace(/_/g, '-'));
    }
    return [...out];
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
      `Outlook (Microsoft Graph) is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing (Entra application credentials). Ask the hub operator to add it; no Graph call was made.`,
    );
    this.name = 'NotConfiguredError';
  }
}

export class TenantResolver {
  constructor(private readonly source: CredSource) {}

  /**
   * Graph creds for a RESOLVED slug. Throws NotConfiguredError if that tenant
   * has no Entra app configured. Never returns another tenant's creds; never
   * accepts a caller-supplied tenant id.
   */
  credsFor(slug: string): TenantCreds {
    if (!SLUG_RE.test(slug))
      throw new NotConfiguredError(slug, `int--${SERVER}--<slug>--TENANT_ID`);
    const v: Record<string, string> = {};
    for (const key of CREDENTIAL_KEYS) {
      const val = this.source.get(slug, key);
      if (!val) throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--${key}`);
      v[key] = val;
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    return { slug, tenantId: v.TENANT_ID!, clientId: v.CLIENT_ID!, clientSecret: v.CLIENT_SECRET! };
  }

  hasCreds(slug: string): boolean {
    try {
      this.credsFor(slug);
      return true;
    } catch {
      return false;
    }
  }

  /** Tenants with all three credentials right now (read at call time; /healthz only). */
  get tenantCount(): number {
    return this.source.slugs().filter((s) => this.hasCreds(s)).length;
  }

  get sourceDescription(): string {
    return this.source.describe();
  }
}
