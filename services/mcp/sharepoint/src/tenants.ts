/**
 * Per-tenant credential selection for mcp-sharepoint (`credsFor()` pattern, as mcp-outlook).
 *
 * slug -> Entra app credentials { tenantId, clientId, clientSecret | federatedGsaEmail }. The slug is resolved
 * by the governed gateway (tenant-header.ts); credentials are looked up from the RESOLVED
 * slug only, never from a caller-supplied value. A tenant missing its identity or authentication
 * fails closed with a message naming the missing Secret Manager entry.
 *
 * Credentials are read AT REQUEST TIME from the mounted directory (one optional projected
 * Secret per tenant credential), so a tenant whose secrets land after the pod started
 * works without a restart.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR   files `<slug>__TENANT_ID`, `<slug>__CLIENT_ID`, `<slug>__CLIENT_SECRET`
 *                          (ExternalSecrets from int--sharepoint--<slug>--<KEY>), optional `<slug>__SITE_ALLOWLIST` (CSV)
 *                          or `<slug>__FEDERATED_GSA_EMAIL` instead of CLIENT_SECRET,
 *                          and optional `<slug>__ANONYMOUS_LINKS_ENABLED` (true|false; policy, not a secret)
 *   MSFT__<SLUG>__<KEY>    env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'sharepoint';
export const CREDENTIAL_KEYS = ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET'] as const;
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantCreds {
  slug: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Keyless Entra assertion identity. Mutually exclusive with clientSecret. */
  federatedGsaEmail?: string;
  /** Optional allowlist: composite site ids and/or `hostname:/sites/path` strings; empty = app permissions only. */
  siteAllowlist: string[];
  /**
   * Optional ANONYMOUS_LINKS_ENABLED: false refuses sharepoint_create_link scope=anonymous for this
   * tenant; null/absent = key unset, the global SHAREPOINT_ANONYMOUS_LINKS_ENABLED decides. A tenant
   * true never overrides a global false (policy.ts anonymousLinkGateMessage).
   */
  anonymousLinksEnabled?: boolean | null;
  /** Entra object id of the Teams user on this turn, when the gateway signed one. */
  actor?: string | null;
  /** Hub tenant policy. Absent or enabled false: no membership check. */
  actorAcl?: import('./actor-acl.js').ActorAcl;
  /** "index" when the RAG connector marked the call (x-rag-purpose: index); null otherwise. */
  purpose?: 'index' | null;
}

export const OPTIONAL_KEYS = [
  'SITE_ALLOWLIST',
  'ANONYMOUS_LINKS_ENABLED',
  'FEDERATED_GSA_EMAIL',
] as const;

/** Optional per-tenant true|false switch: unset = null; anything but "true" = false (fail closed). */
export function parseTenantFlag(raw: string | null | undefined): boolean | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return null;
  return v === 'true';
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * CSV of allowlist entries. A composite Graph site id (`hostname,siteCollectionId,webId`, the
 * form sharepoint_list_sites prints) contains commas itself, so a hostname token followed by
 * two GUIDs is kept as ONE entry; split apart, the bare hostname would allow every site on
 * that host. A bare GUID never matches a site, so no other entry changes meaning.
 */
export function parseSiteAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const p = parts[i]!;
    const [a, b] = [parts[i + 1], parts[i + 2]];
    if (p.includes('.') && !/[/:]/.test(p) && a && b && GUID_RE.test(a) && GUID_RE.test(b)) {
      out.push(`${p},${a},${b}`);
      i += 2;
    } else {
      out.push(p);
    }
  }
  return out;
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

/**
 * Mounted directory of `<slug>__<KEY>` files, read on every call (no restart on new tenants).
 * Only a missing file means unset: the optional keys RESTRICT access (SITE_ALLOWLIST,
 * ANONYMOUS_LINKS_ENABLED), so any other read error (EACCES, EMFILE, EIO, ...) throws and the
 * tool call fails instead of running without the tenant's restrictions.
 */
export class DirCredSource implements CredSource {
  constructor(private readonly dir: string) {}
  get(slug: string, key: string): string | null {
    if (!SLUG_RE.test(slug) || !/^[A-Z][A-Z0-9_]*$/.test(key)) return null;
    try {
      const v = readFileSync(join(this.dir, `${slug}__${key}`), 'utf8').trim();
      return v || null;
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    } catch (e: any) {
      if (e?.code === 'ENOENT') return null;
      throw new Error(
        `cannot read ${slug}__${key} from the tenant credentials directory (${e?.code ?? 'error'}); refusing rather than treating it as unset`,
      );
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
      `SharePoint is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing (Entra application credentials). Ask the hub operator to add it; no Graph call was made.`,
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
    for (const key of ['TENANT_ID', 'CLIENT_ID'] as const) {
      const val = this.source.get(slug, key);
      if (!val) throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--${key}`);
      v[key] = val;
    }
    const secret = this.source.get(slug, 'CLIENT_SECRET') ?? '';
    const federation = this.source.get(slug, 'FEDERATED_GSA_EMAIL');
    if (!secret && !federation)
      throw new NotConfiguredError(
        slug,
        `int--${SERVER}--${slug}--CLIENT_SECRET (or FEDERATED_GSA_EMAIL)`,
      );
    if (secret && federation)
      throw new Error(
        'SharePoint authentication is ambiguous: configure exactly one of CLIENT_SECRET or FEDERATED_GSA_EMAIL',
      );
    if (
      federation &&
      !/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(
        federation,
      )
    ) {
      throw new Error('Invalid SharePoint FEDERATED_GSA_EMAIL');
    }
    const siteAllowlist = parseSiteAllowlist(this.source.get(slug, 'SITE_ALLOWLIST') ?? undefined);
    if (federation && !siteAllowlist.length)
      throw new Error('Federated SharePoint readers require a nonempty SITE_ALLOWLIST');
    const anonymousLinksEnabled = parseTenantFlag(this.source.get(slug, 'ANONYMOUS_LINKS_ENABLED'));
    return {
      slug,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      tenantId: v.TENANT_ID!,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      clientId: v.CLIENT_ID!,
      clientSecret: secret,
      ...(federation ? { federatedGsaEmail: federation } : {}),
      siteAllowlist,
      anonymousLinksEnabled,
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
