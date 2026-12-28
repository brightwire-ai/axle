/**
 * Per-tenant credential selection for mcp-gmail (`credsFor()` pattern, as mcp-outlook).
 *
 * slug -> { dwdGsaEmail, mailboxes }. The slug is resolved by the governed gateway
 * (tenant-header.ts); credentials are looked up from the RESOLVED slug only, never from
 * a caller-supplied value. A tenant missing either key fails closed with a message
 * naming the missing Secret Manager entry. There is no secret material here: the
 * "credentials" are the tenant's domain-wide-delegation service account email (the
 * identity this pod is allowed to signJwt as) and the CSV allowlist of mailboxes that
 * tenant permits impersonating. Signing itself uses the pod's Workload Identity.
 *
 * Credentials are read AT REQUEST TIME from the mounted directory (one optional projected
 * Secret per tenant credential), so a tenant whose secrets land after the pod started
 * works without a restart.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR   files `<slug>__DWD_GSA_EMAIL`, `<slug>__MAILBOXES`
 *                          (ExternalSecrets from int--gmail--<slug>--<KEY>)
 *   GMAIL__<SLUG>__<KEY>   env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'gmail';
export const CREDENTIAL_KEYS = ['DWD_GSA_EMAIL', 'MAILBOXES'] as const;
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantCreds {
  slug: string;
  /** The tenant's domain-wide-delegation service account (this pod signs JWTs as it). */
  dwdGsaEmail: string;
  /** Lower-cased, de-duplicated mailbox addresses the tenant allows impersonating. */
  mailboxes: string[];
}

export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Parse the MAILBOXES CSV: trim, lowercase, drop empties and duplicates. */
export function parseMailboxes(raw: string | null | undefined): string[] {
  if (raw == null || raw.trim() === '') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const m = part.trim().toLowerCase();
    if (!m || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
  }
  return out;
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

/** `GMAIL__<SLUG>__<KEY>` environment variables (local runs, tests). */
export class EnvCredSource implements CredSource {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly prefix = 'GMAIL',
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
      `Gmail is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing ` +
        '(domain-wide-delegation service account email and mailbox allowlist). Ask the hub operator to add it; no Google call was made.',
    );
    this.name = 'NotConfiguredError';
  }
}

/** Refused before any Google call: the mailbox is not on this tenant's allowlist. */
export class MailboxNotAllowedError extends Error {
  constructor(
    readonly slug: string,
    readonly mailbox: string,
  ) {
    super(
      `mailbox '${mailbox}' is not on tenant '${slug}' Gmail allowlist (int--gmail--${slug}--MAILBOXES); refusing without calling Google (fail closed). Use gmail_list_mailboxes.`,
    );
    this.name = 'MailboxNotAllowedError';
  }
}

export class TenantResolver {
  constructor(private readonly source: CredSource) {}

  /** Downstream creds for a RESOLVED slug. Throws NotConfiguredError when any key is missing; never another tenant's. */
  credsFor(slug: string): TenantCreds {
    if (!SLUG_RE.test(slug))
      throw new NotConfiguredError(slug, `int--${SERVER}--<slug>--DWD_GSA_EMAIL`);
    const v: Record<string, string> = {};
    for (const key of CREDENTIAL_KEYS) {
      const val = this.source.get(slug, key);
      if (!val) throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--${key}`);
      v[key] = val;
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const dwdGsaEmail = v.DWD_GSA_EMAIL!.trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(dwdGsaEmail))
      throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--DWD_GSA_EMAIL`);
    const mailboxes = parseMailboxes(v.MAILBOXES);
    if (mailboxes.length === 0)
      throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--MAILBOXES`);
    return { slug, dwdGsaEmail, mailboxes };
  }

  /**
   * Canonical (lower-cased) mailbox for a RESOLVED slug, or MailboxNotAllowedError.
   * Called before any Google request so a disallowed mailbox never reaches signJwt.
   */
  mailboxFor(slug: string, mailbox: string): { creds: TenantCreds; mailbox: string } {
    const creds = this.credsFor(slug);
    const m = (mailbox ?? '').trim().toLowerCase();
    if (!m || !creds.mailboxes.includes(m)) throw new MailboxNotAllowedError(slug, m || '(empty)');
    return { creds, mailbox: m };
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
