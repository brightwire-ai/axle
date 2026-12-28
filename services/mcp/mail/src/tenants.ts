/**
 * Per-tenant sender identity for mcp-mail (`credsFor()` pattern).
 *
 * The Mailgun API key is platform-wide (see mailgun.ts); what varies per tenant
 * is only the address the persona writes from. The slug is resolved by the
 * governed gateway (tenant-header.ts) and the sender identity is derived from
 * the RESOLVED slug only, never from a caller-supplied value:
 *
 *   default   `<MAIL_LOCALPART>@<slug>.<MAIL_DOMAIN_SUFFIX>`, name MAIL_FROM_NAME_DEFAULT
 *   override  MAIL_SENDING_DOMAIN_OVERRIDE set: `<MAIL_LOCALPART>+<slug>@<override>` through
 *             that single verified Mailgun domain (soak mode; plus-addressing keeps the
 *             tenant visible)
 *   override  Secret Manager int--mail--<slug>--FROM_ADDRESS (a verified alias, e.g. on
 *             a customer domain; the sending domain becomes the alias domain) and
 *             int--mail--<slug>--FROM_NAME (display name)
 *
 * Overrides are OPTIONAL: a tenant without any entry is fully configured with
 * the defaults. They are read at request time so a secret that lands later is
 * picked up without a restart.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR      directory of files `<slug>__FROM_ADDRESS`, `<slug>__FROM_NAME`
 *                             (optional projected Secrets synced by ExternalSecrets)
 *   MAIL__<SLUG>__FROM_ADDRESS / FROM_NAME   env fallback (local runs, tests)
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { domainOf, normalizeAddress, SafetyError } from './policy.js';
import { SLUG_RE } from './tenant-header.js';

export const CREDENTIAL_KEYS = ['FROM_ADDRESS', 'FROM_NAME'] as const;
export type CredentialKey = (typeof CREDENTIAL_KEYS)[number];

/** Sender identity in effect for one tenant. Contains no secret. */
export interface TenantMailIdentity {
  slug: string;
  /** Bare lowercased address the message is sent from. */
  fromAddress: string;
  fromName: string;
  /** Mailgun sending domain (`<slug>.<suffix>` or the alias domain). */
  domain: string;
  /** True when FROM_ADDRESS came from the tenant's Secret Manager entry. */
  aliased: boolean;
  /** True when the platform-wide MAIL_SENDING_DOMAIN_OVERRIDE shaped this default address. */
  domainOverride: boolean;
}

export interface SenderDefaults {
  domainSuffix: string;
  localpart: string;
  fromNameDefault: string;
  /** Optional single verified sending domain for every tenant (see policy.ts). */
  domainOverride?: string;
}

/** Where per-tenant override values come from. Missing -> undefined (not an error). */
export interface CredSource {
  read(slug: string, key: CredentialKey): string | undefined;
}

/** alpha-corp -> ALPHA_CORP */
export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Request-time reads of `<dir>/<slug>__<KEY>`; absent files are simply absent. */
export class DirCredSource implements CredSource {
  constructor(private readonly dir: string) {}

  read(slug: string, key: CredentialKey): string | undefined {
    if (!SLUG_RE.test(slug)) return undefined;
    try {
      const v = readFileSync(join(this.dir, `${slug}__${key}`), 'utf8').trim();
      return v || undefined;
    } catch {
      return undefined;
    }
  }
}

/** `MAIL__<SLUG>__<KEY>` environment variables (local runs and tests). */
export class EnvCredSource implements CredSource {
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  read(slug: string, key: CredentialKey): string | undefined {
    if (!SLUG_RE.test(slug)) return undefined;
    const v = (this.env[`MAIL__${slugEnvKey(slug)}__${key}`] ?? '').trim();
    return v || undefined;
  }
}

export class NotConfiguredError extends SafetyError {
  constructor(message: string) {
    super(message);
    this.name = 'NotConfiguredError';
  }
}

export class TenantResolver {
  constructor(
    private readonly source: CredSource,
    private readonly defaults: SenderDefaults,
  ) {}

  /** The tenant's standard address, derived from the slug alone (plus-addressed under an override). */
  defaultAddress(slug: string): string {
    const o = this.defaults.domainOverride ?? '';
    return o
      ? `${this.defaults.localpart}+${slug}@${o}`
      : `${this.defaults.localpart}@${slug}.${this.defaults.domainSuffix}`;
  }

  /**
   * Sender identity for a RESOLVED slug. Never consults any other tenant's
   * entries; never accepts a caller-supplied address. A malformed alias entry
   * fails closed naming the Secret Manager entry rather than falling back to
   * the default (the operator asked for an alias and did not get it).
   */
  credsFor(slug: string): TenantMailIdentity {
    if (!SLUG_RE.test(slug)) throw new SafetyError(`invalid tenant slug '${slug}'`);
    const aliasRaw = this.source.read(slug, 'FROM_ADDRESS');
    const nameRaw = this.source.read(slug, 'FROM_NAME');
    let fromAddress = this.defaultAddress(slug);
    let aliased = false;
    if (aliasRaw !== undefined) {
      try {
        fromAddress = normalizeAddress(aliasRaw, 'FROM_ADDRESS');
      } catch {
        throw new NotConfiguredError(
          `Mail alias for tenant '${slug}' is invalid: Secret Manager entry int--mail--${slug}--FROM_ADDRESS must be a single email address`,
        );
      }
      aliased = fromAddress !== this.defaultAddress(slug);
    }
    const fromName =
      (nameRaw ?? '').replace(/[\r\n]/g, ' ').trim() || this.defaults.fromNameDefault;
    const identity: TenantMailIdentity = {
      slug,
      fromAddress,
      fromName,
      domain: domainOf(fromAddress),
      aliased,
      domainOverride: !aliased && (this.defaults.domainOverride ?? '') !== '',
    };
    if (identity.slug !== slug)
      throw new Error(`tenant isolation violation: '${slug}' resolved to '${identity.slug}'`);
    return identity;
  }

  /** True when the tenant has an alias entry (defaults still apply without one). */
  hasCreds(slug: string): boolean {
    return SLUG_RE.test(slug) && this.source.read(slug, 'FROM_ADDRESS') !== undefined;
  }
}
