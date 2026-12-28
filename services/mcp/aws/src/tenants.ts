/**
 * Per-tenant credential selection for mcp-aws (`credsFor()` pattern, as mcp-planka).
 *
 * slug -> { accessKeyId, secretAccessKey, sessionToken?, region, route53HostedZoneId? }.
 * The slug is resolved by the governed gateway (tenant-header.ts); credentials are looked
 * up from the RESOLVED slug only, never from a caller-supplied value; a tenant without a
 * key pair fails closed naming the missing Secret Manager entry. Read AT REQUEST TIME from
 * the mounted directory (optional projected Secrets), so optional keys may be absent.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR   files `<slug>__AWS_ACCESS_KEY_ID`, `<slug>__AWS_SECRET_ACCESS_KEY` (required),
 *                          `<slug>__AWS_SESSION_TOKEN`, `<slug>__AWS_DEFAULT_REGION`, `<slug>__AWS_ROUTE53_HOSTED_ZONE_ID`
 *   AWS__<SLUG>__<KEY>     env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'aws';
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export const REQUIRED_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;

export interface TenantCreds {
  slug: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  /** If set, Route53 tools reject any other hosted zone id. */
  route53HostedZoneId?: string;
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
    private readonly prefix = 'AWS',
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
      `AWS is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing. Ask the hub operator to add it; no upstream call was made.`,
    );
    this.name = 'NotConfiguredError';
  }
}

export class TenantResolver {
  constructor(private readonly source: CredSource) {}

  /** Downstream creds for a RESOLVED slug. Throws NotConfiguredError when unconfigured; never another tenant's. */
  credsFor(slug: string): TenantCreds {
    if (!SLUG_RE.test(slug))
      throw new NotConfiguredError(slug, `int--${SERVER}--<slug>--AWS_ACCESS_KEY_ID`);
    const accessKeyId = this.source.get(slug, 'AWS_ACCESS_KEY_ID');
    if (!accessKeyId)
      throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--AWS_ACCESS_KEY_ID`);
    const secretAccessKey = this.source.get(slug, 'AWS_SECRET_ACCESS_KEY');
    if (!secretAccessKey)
      throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--AWS_SECRET_ACCESS_KEY`);
    return {
      slug,
      accessKeyId,
      secretAccessKey,
      sessionToken: this.source.get(slug, 'AWS_SESSION_TOKEN') ?? undefined,
      region: this.source.get(slug, 'AWS_DEFAULT_REGION') ?? 'us-east-1',
      route53HostedZoneId: this.source.get(slug, 'AWS_ROUTE53_HOSTED_ZONE_ID') ?? undefined,
    };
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
