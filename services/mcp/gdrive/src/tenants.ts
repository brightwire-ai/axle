/**
 * Per-tenant credential selection for mcp-gdrive (`credsFor()` pattern, as mcp-gmail).
 *
 * slug -> { identity, folderAllowlist }. The slug is resolved by the governed gateway
 * (tenant-header.ts); credentials are looked up from the RESOLVED slug only, never from a
 * caller-supplied value. A tenant missing its identity or its folder allowlist fails closed
 * with a message naming the missing Secret Manager entry. Two identity modes:
 *
 *   service-account-key  SERVICE_ACCOUNT_JSON: a Google service-account key file; the server
 *                        signs the OAuth assertion locally (google-auth.ts). The private key
 *                        stays inside TenantCreds and is never returned, logged or summarised
 *                        (describeCreds is the only shape a tool may print).
 *   keyless-dwd          DWD_GSA_EMAIL: the pod's Workload Identity signs the assertion as this
 *                        service account through IAM Credentials signJwt; no key exists anywhere.
 *
 * DWD_SUBJECT (optional, either mode) is the Workspace user the assertion impersonates
 * (domain-wide delegation). FOLDER_ALLOWLIST (required) is the CSV of Drive folder ids (or
 * folder URLs) that bound every read and write: without it the tenant is NOT configured.
 * MEET_ORGANIZERS (optional for Drive, required for the Meet transcript tools) is a CSV of
 * Workspace emails the Meet tools may impersonate. It is not a Drive subject: a missing or
 * malformed list leaves Drive working and fails the Meet tools closed.
 *
 * DEFAULT_SHARE_DOMAIN (optional) is a hostname such as example.com. When set, a Doc, Sheet,
 * Slides deck or folder this server creates receives a domain permission afterwards (drive.ts).
 * DEFAULT_SHARE_ROLE (optional) is reader, commenter or writer; the default is writer.
 * A present but invalid domain or role fails the tenant closed (NotConfiguredError) before
 * any Google call — the same choice as a malformed DWD_SUBJECT, so a typo cannot create
 * files that look shared and are not. A role without a domain is the same failure: the
 * domain key is what turns sharing on. When the tenant domain is unset, an optional
 * server-wide fallback (already validated at process start) applies; otherwise there is
 * no share and no extra Drive call. A tenant domain replaces the fallback, including the
 * role (an unset tenant role is writer, not the fallback role).
 *
 * Sharing on this server is internal-only (Casey 2026-10-08). When a domain-check function
 * is supplied, the resolved domain must be one of that tenant's internal domains (or a
 * subdomain of one) or the tenant fails closed before any Google call. The check is skipped
 * only when no function is supplied (unit tests of the parser). Production always supplies it.
 *
 * Credentials are read AT REQUEST TIME from the mounted directory (one optional projected
 * Secret per tenant credential), so a tenant whose secrets land after the pod started works
 * without a restart.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR    files `<slug>__SERVICE_ACCOUNT_JSON`, `<slug>__DWD_GSA_EMAIL`,
 *                           `<slug>__DWD_SUBJECT`, `<slug>__FOLDER_ALLOWLIST`,
 *                           `<slug>__DEFAULT_SHARE_DOMAIN`, `<slug>__DEFAULT_SHARE_ROLE`,
 *                           `<slug>__MEET_ORGANIZERS`
 *                           (ExternalSecrets from int--gdrive--<slug>--<KEY>)
 *   GDRIVE__<SLUG>__<KEY>   env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'gdrive';
export const CREDENTIAL_KEYS = [
  'SERVICE_ACCOUNT_JSON',
  'DWD_GSA_EMAIL',
  'DWD_SUBJECT',
  'FOLDER_ALLOWLIST',
  'AUTH_PROFILE',
  'DEFAULT_SHARE_DOMAIN',
  'DEFAULT_SHARE_ROLE',
  'MEET_ORGANIZERS',
] as const;
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const SHARE_ROLES = ['reader', 'commenter', 'writer'] as const;
export type ShareRole = (typeof SHARE_ROLES)[number];

/** Domain permission added after a create. Never a secret: the domain is the tenant's own config. */
export interface DomainShare {
  type: 'domain';
  domain: string;
  role: ShareRole;
}

/** DNS hostname (example.com). Emails, URLs, wildcards and single labels are rejected. */
const SHARE_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function parseShareDomain(raw: string): string | null {
  const domain = raw.trim().toLowerCase();
  return SHARE_DOMAIN_RE.test(domain) ? domain : null;
}

export function parseShareRole(raw: string): ShareRole | null {
  const role = raw.trim().toLowerCase();
  return (SHARE_ROLES as readonly string[]).includes(role) ? (role as ShareRole) : null;
}

/** Same rule as tenant-policy isInternalDomain, inlined so this module does not import it (that import cycles through policy.ts). */
function domainIsInternal(domain: string, internal: string[]): boolean {
  return internal.some((i) => domain === i || domain.endsWith(`.${i}`));
}

export type AuthMode = 'service-account-key' | 'keyless-dwd';

export interface TenantCreds {
  slug: string;
  /** Strict enrollment profile: keyless, no user impersonation, Drive read-only tokens. */
  authProfile?: 'shared-drive-reader';
  authMode: AuthMode;
  /** The service account the assertion is issued for (iss). */
  clientEmail: string;
  /** PEM private key (service-account-key mode) or null (keyless). NEVER printed. */
  privateKey: string | null;
  /** Workspace user to impersonate (domain-wide delegation), or null for the account's own token. */
  subject: string | null;
  /** Drive folder ids whose subtrees this tenant's agents may read and write. Non-empty. */
  folderAllowlist: string[];
  /** Domain permission to add after creates, or null (no permissions.create call). */
  defaultShare: DomainShare | null;
  /**
   * Workspace users the Meet transcript tools may impersonate (int--gdrive--<slug>--MEET_ORGANIZERS).
   * Empty when the secret is absent. Never used as the Drive token's subject.
   */
  meetOrganizers: string[];
  /** Set when MEET_ORGANIZERS is present but not a CSV of emails. Drive tools ignore it. */
  meetOrganizersError: string | null;
}

/** The only view of a tenant's credentials a tool may return: no key material. */
export function describeCreds(c: TenantCreds) {
  return {
    tenant: c.slug,
    authMode: c.authMode,
    ...(c.authProfile ? { authProfile: c.authProfile } : {}),
    serviceAccount: c.clientEmail,
    subject: c.subject,
    folderCount: c.folderAllowlist.length,
    folders: [...c.folderAllowlist],
    ...(c.defaultShare
      ? {
          defaultShare: {
            type: c.defaultShare.type,
            domain: c.defaultShare.domain,
            role: c.defaultShare.role,
          },
        }
      : {}),
    meetOrganizers: [...c.meetOrganizers],
    ...(c.meetOrganizersError ? { meetOrganizersError: c.meetOrganizersError } : {}),
  };
}

export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Parse FOLDER_ALLOWLIST: entries separated by commas, semicolons or newlines; each a Drive
 * folder id or a Drive folder URL (…/folders/<id>). Trimmed, de-duplicated; any other shape
 * throws (an allowlist that cannot be read exactly must not be guessed).
 */
export function parseFolderAllowlist(raw: string | null | undefined): string[] {
  if (raw == null || raw.trim() === '') return [];
  const out: string[] = [];
  for (const part of raw.split(/[,;\n\r]+/)) {
    let entry = part.trim();
    if (!entry) continue;
    const url = entry.match(/^https?:\/\/drive\.google\.com\/.*\/folders\/([A-Za-z0-9_-]+)/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (url) entry = url[1]!;
    if (!DRIVE_ID_RE.test(entry))
      throw new Error(
        `FOLDER_ALLOWLIST entry '${entry.slice(0, 40)}' is not a Drive folder id or folder URL`,
      );
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/**
 * Parse MEET_ORGANIZERS: emails separated by commas, semicolons or newlines.
 * Trimmed, lower-cased, de-duplicated. Empty input is an empty list (Meet tools then
 * refuse). Any entry that is not an email throws: a list that cannot be read exactly
 * must not be guessed.
 */
export function parseMeetOrganizers(raw: string | null | undefined): string[] {
  if (raw == null || raw.trim() === '') return [];
  const out: string[] = [];
  for (const part of raw.split(/[,;\n\r]+/)) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (!EMAIL_RE.test(entry))
      throw new Error(`MEET_ORGANIZERS entry '${entry.slice(0, 80)}' is not an email address`);
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/**
 * The caller-supplied organizer must be on the tenant allowlist exactly (case-insensitive).
 * A missing, empty or malformed list refuses. This does not call Google.
 */
export class MeetOrganizerNotAllowedError extends Error {
  constructor(
    readonly slug: string,
    detail: string,
  ) {
    super(
      `Meet transcripts are refused for tenant '${slug}': ${detail} (int--gdrive--${slug}--MEET_ORGANIZERS). No Google call was made.`,
    );
    this.name = 'MeetOrganizerNotAllowedError';
  }
}

export function assertMeetOrganizer(creds: TenantCreds, raw: unknown): string {
  if (creds.meetOrganizersError) {
    throw new MeetOrganizerNotAllowedError(
      creds.slug,
      `MEET_ORGANIZERS is malformed: ${creds.meetOrganizersError}`,
    );
  }
  if (creds.meetOrganizers.length === 0) {
    throw new MeetOrganizerNotAllowedError(creds.slug, 'MEET_ORGANIZERS is missing or empty');
  }
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!email || !creds.meetOrganizers.includes(email)) {
    throw new MeetOrganizerNotAllowedError(
      creds.slug,
      `organizer '${email || '(empty)'}' is not on the allowlist`,
    );
  }
  return email;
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

/** `GDRIVE__<SLUG>__<KEY>` environment variables (local runs, tests). */
export class EnvCredSource implements CredSource {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly prefix = 'GDRIVE',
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
    detail = 'is missing or malformed',
  ) {
    super(
      `Google Drive is not configured for tenant '${slug}': Secret Manager entry ${secretName} ${detail} ` +
        '(a Google identity: SERVICE_ACCOUNT_JSON or DWD_GSA_EMAIL, optional DWD_SUBJECT, and the FOLDER_ALLOWLIST of Drive folder ids). Ask the hub operator to add it; no Google call was made.',
    );
    this.name = 'NotConfiguredError';
  }
}

function parseServiceAccountJson(
  slug: string,
  raw: string,
): { clientEmail: string; privateKey: string } {
  const secret = `int--${SERVER}--${slug}--SERVICE_ACCOUNT_JSON`;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new NotConfiguredError(
      slug,
      secret,
      'is not valid JSON (expected a Google service-account key file)',
    );
  }
  const clientEmail = typeof parsed?.client_email === 'string' ? parsed.client_email.trim() : '';
  const privateKey = typeof parsed?.private_key === 'string' ? parsed.private_key : '';
  if (!EMAIL_RE.test(clientEmail))
    throw new NotConfiguredError(slug, secret, 'has no client_email');
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey))
    throw new NotConfiguredError(slug, secret, 'has no private_key (PEM)');
  return { clientEmail, privateKey };
}

export class TenantResolver {
  constructor(
    private readonly source: CredSource,
    private readonly fallbackShare: DomainShare | null = null,
    /** When set, a configured default share must be one of these domains. Production always passes this. */
    private readonly internalDomains: ((slug: string) => string[]) | null = null,
  ) {}

  /** Downstream creds for a RESOLVED slug. Throws NotConfiguredError when incomplete; never another tenant's. */
  credsFor(slug: string): TenantCreds {
    if (!SLUG_RE.test(slug))
      throw new NotConfiguredError(slug, `int--${SERVER}--<slug>--SERVICE_ACCOUNT_JSON`);
    const saJson = this.source.get(slug, 'SERVICE_ACCOUNT_JSON');
    const gsaEmail = (this.source.get(slug, 'DWD_GSA_EMAIL') ?? '').trim();
    const profile = this.source.get(slug, 'AUTH_PROFILE');
    if (profile && profile !== 'shared-drive-reader')
      throw new Error('Unknown Drive AUTH_PROFILE; refusing authentication');
    if (profile && (saJson || !gsaEmail))
      throw new Error('Shared Drive readers require only a keyless service-account identity');
    let authMode: AuthMode;
    let clientEmail: string;
    let privateKey: string | null = null;
    if (saJson) {
      authMode = 'service-account-key';
      ({ clientEmail, privateKey } = parseServiceAccountJson(slug, saJson));
    } else if (gsaEmail) {
      authMode = 'keyless-dwd';
      if (!EMAIL_RE.test(gsaEmail) || !/\.iam\.gserviceaccount\.com$/.test(gsaEmail)) {
        throw new NotConfiguredError(
          slug,
          `int--${SERVER}--${slug}--DWD_GSA_EMAIL`,
          'is not a service-account email (…@<project>.iam.gserviceaccount.com)',
        );
      }
      clientEmail = gsaEmail;
    } else {
      throw new NotConfiguredError(
        slug,
        `int--${SERVER}--${slug}--SERVICE_ACCOUNT_JSON (or int--${SERVER}--${slug}--DWD_GSA_EMAIL for keyless delegation)`,
      );
    }
    const subjectRaw = (this.source.get(slug, 'DWD_SUBJECT') ?? '').trim().toLowerCase();
    if (profile && subjectRaw)
      throw new Error('Shared Drive readers cannot impersonate a Workspace user');
    let subject: string | null = null;
    if (subjectRaw) {
      if (!EMAIL_RE.test(subjectRaw))
        throw new NotConfiguredError(
          slug,
          `int--${SERVER}--${slug}--DWD_SUBJECT`,
          'is not a Workspace user email',
        );
      subject = subjectRaw;
    }
    let folderAllowlist: string[];
    try {
      folderAllowlist = parseFolderAllowlist(this.source.get(slug, 'FOLDER_ALLOWLIST'));
    } catch (e: unknown) {
      throw new NotConfiguredError(
        slug,
        `int--${SERVER}--${slug}--FOLDER_ALLOWLIST`,
        `is malformed: ${(e as Error).message}`,
      );
    }
    if (folderAllowlist.length === 0)
      throw new NotConfiguredError(
        slug,
        `int--${SERVER}--${slug}--FOLDER_ALLOWLIST`,
        'is missing (an unbounded tenant is not configured)',
      );
    const defaultShare = this.resolveDefaultShare(slug);
    let meetOrganizers: string[] = [];
    let meetOrganizersError: string | null = null;
    try {
      meetOrganizers = parseMeetOrganizers(this.source.get(slug, 'MEET_ORGANIZERS'));
    } catch (e: unknown) {
      // Drive stays configured. Meet tools read meetOrganizersError and refuse before any Google call.
      meetOrganizersError = (e as Error).message;
    }
    const creds: TenantCreds = {
      slug,
      authMode,
      clientEmail,
      privateKey,
      subject,
      folderAllowlist,
      defaultShare,
      meetOrganizers,
      meetOrganizersError,
      ...(profile ? { authProfile: 'shared-drive-reader' as const } : {}),
    };
    if (creds.slug !== slug)
      throw new Error(`tenant isolation violation: '${slug}' resolved to '${creds.slug}'`);
    return creds;
  }

  /**
   * Tenant DEFAULT_SHARE_DOMAIN wins over the server fallback, including the role.
   * Invalid values throw NotConfiguredError (fail closed, no Google call). Chosen over
   * ignore-with-warning: a typo must not create files the operator believes are shared.
   * A role without a domain is the same failure. Both keys unset returns the fallback,
   * which is null when the server env is unset.
   * A resolved domain that is not one of the tenant's internal domains fails closed too:
   * gdrive_share already refuses external grants, and this path must not reopen that.
   */
  private resolveDefaultShare(slug: string): DomainShare | null {
    const domainRaw = this.source.get(slug, 'DEFAULT_SHARE_DOMAIN');
    const roleRaw = this.source.get(slug, 'DEFAULT_SHARE_ROLE');
    const parsedRole = roleRaw ? parseShareRole(roleRaw) : null;
    if (roleRaw && !parsedRole) {
      throw new NotConfiguredError(
        slug,
        `int--${SERVER}--${slug}--DEFAULT_SHARE_ROLE`,
        'must be reader, commenter or writer',
      );
    }
    if (!domainRaw) {
      if (roleRaw) {
        throw new NotConfiguredError(
          slug,
          `int--${SERVER}--${slug}--DEFAULT_SHARE_DOMAIN`,
          'is missing (DEFAULT_SHARE_ROLE is set, so the domain is required)',
        );
      }
      if (!this.fallbackShare) return null;
      return this.assertInternal(slug, this.fallbackShare);
    }
    const domain = parseShareDomain(domainRaw);
    if (!domain) {
      throw new NotConfiguredError(
        slug,
        `int--${SERVER}--${slug}--DEFAULT_SHARE_DOMAIN`,
        'is not a domain (expected a hostname such as example.com)',
      );
    }
    return this.assertInternal(slug, { type: 'domain', domain, role: parsedRole ?? 'writer' });
  }

  private assertInternal(slug: string, share: DomainShare): DomainShare {
    if (!this.internalDomains) return share;
    let internal: string[];
    try {
      internal = this.internalDomains(slug);
    } catch (e: unknown) {
      const why = e instanceof Error ? e.message : String(e);
      throw new NotConfiguredError(
        slug,
        `int--${SERVER}--${slug}--DEFAULT_SHARE_DOMAIN`,
        `cannot be applied: ${why}`,
      );
    }
    if (!domainIsInternal(share.domain, internal)) {
      throw new NotConfiguredError(
        slug,
        `int--${SERVER}--${slug}--DEFAULT_SHARE_DOMAIN`,
        `'${share.domain}' is not one of this tenant's internal domains (${internal.join(', ') || 'none'}); sharing is internal-only`,
      );
    }
    return share;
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
