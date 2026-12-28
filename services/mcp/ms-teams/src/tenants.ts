/**
 * Per-tenant credential selection for mcp-ms-teams (`credsFor()` pattern, as mcp-outlook).
 *
 * slug -> Entra app credentials { tenantId, clientId, clientSecret }. The slug is resolved
 * by the governed gateway (tenant-header.ts); credentials are looked up from the RESOLVED
 * slug only, never from a caller-supplied value. A tenant missing any of the three keys
 * fails closed with a message naming the missing Secret Manager entry.
 *
 * Credentials are read AT REQUEST TIME from the mounted directory (one optional projected
 * Secret per tenant credential), so a tenant whose secrets land after the pod started
 * works without a restart.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR   files `<slug>__TENANT_ID`, `<slug>__CLIENT_ID`, `<slug>__CLIENT_SECRET`
 *                          (ExternalSecrets from int--ms-teams--<slug>--<KEY>)
 *   MSFT__<SLUG>__<KEY>    env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ActorAcl } from './actor-acl.js';

export const SERVER = 'ms-teams';
export const CREDENTIAL_KEYS = ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET'] as const;
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantCreds {
  slug: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Entra object id of the Teams user on this turn, when the gateway signed one. */
  actor?: string | null;
  /** Hub tenant policy. Absent or enabled false: no membership check. */
  actorAcl?: ActorAcl;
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
    private readonly prefix = 'MSFT',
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
      `Microsoft Teams is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing (Entra application credentials). Ask the hub operator to add it; no Graph call was made.`,
    );
    this.name = 'NotConfiguredError';
  }
}

export class TenantResolver {
  constructor(private readonly source: CredSource) {}

  /** Downstream creds for a RESOLVED slug. Throws NotConfiguredError when any key is missing; never another tenant's. */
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

  get sourceDescription(): string {
    return this.source.describe();
  }
}
