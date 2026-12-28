/**
 * Policy for mcp-gdrive: scope allowlist, caps, the writes kill switch, Google endpoint
 * overrides (tests) and secret scrubbing for anything that reaches a caller or a log.
 *
 * Pure helpers, unit-tested without network.
 */
import { type DomainShare, parseShareDomain, parseShareRole } from './tenants.js';

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

export const DEFAULT_SCOPE = 'https://www.googleapis.com/auth/drive';
/** Scopes this server may request: Drive (files inside the allowlisted folders), Docs, Sheets and Slides. */
export const ALLOWED_SCOPES = new Set([
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/documents.readonly',
  // Sheets (GW06). The default Drive scope already covers the Sheets API; these are accepted so a tenant
  // using domain-wide delegation can grant exactly what it wants.
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/spreadsheets.readonly',
  // Slides. The default Drive scope already covers the Slides API (as Docs and Sheets).
  'https://www.googleapis.com/auth/presentations',
  'https://www.googleapis.com/auth/presentations.readonly',
]);

export const DEFAULT_METADATA_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
export const DEFAULT_IAMCREDENTIALS_BASE = 'https://iamcredentials.googleapis.com/v1';
export const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DEFAULT_DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
export const DEFAULT_DOCS_API_BASE = 'https://docs.googleapis.com/v1';
export const DEFAULT_SHEETS_API_BASE = 'https://sheets.googleapis.com/v4';
export const DEFAULT_MEET_API_BASE = 'https://meet.googleapis.com/v2';
export const DEFAULT_SLIDES_API_BASE = 'https://slides.googleapis.com/v1';
export const DEFAULT_UPLOAD_API_BASE = 'https://www.googleapis.com/upload/drive/v3';

export type GdrivePolicy = {
  /** OAuth scopes requested in the assertion (validated against ALLOWED_SCOPES). */
  scopes: string[];
  /** Hard cap on gdrive_search / gdrive_list_folder page size. */
  maxResults: number;
  /** Cap on the text returned by gdrive_get_doc. */
  maxDocChars: number;
  /** Cap on bytes returned by gdrive_download_file before base64 expansion. */
  maxDownloadBytes: number;
  /** Cap on the text accepted by gdrive_create_doc / gdrive_append_doc / gdrive_comment. */
  maxWriteChars: number;
  /** How many parent hops the allowlist check follows before refusing. */
  maxDepth: number;
  /** Kill switch for every write tool (GDRIVE_WRITES_ENABLED, default on). */
  writesEnabled: boolean;
  metadataUrl: string;
  iamCredentialsBase: string;
  oauthTokenUrl: string;
  driveApiBase: string;
  docsApiBase: string;
  sheetsApiBase: string;
  /** Meet REST v2 (conference records, transcripts, entries). Not used by Drive tools. */
  meetApiBase: string;
  slidesApiBase: string;
  uploadApiBase: string;
  /** Cap on the cells gdrive_sheet_read returns and gdrive_sheet_write / gdrive_sheet_append accept. */
  maxCells: number;
  /** Cap on the bytes gdrive_upload_file accepts (decoded). */
  maxUploadBytes: number;
  /** Cap on the operations one gdrive_sheet_update / gdrive_slides_update call may carry. */
  maxOperations: number;
  /**
   * Server-wide domain share used when a tenant sets no DEFAULT_SHARE_DOMAIN.
   * Null when GDRIVE_DEFAULT_SHARE_DOMAIN is unset (no extra Drive call).
   * Still has to be one of that tenant's internal domains at request time.
   */
  defaultShare: DomainShare | null;
};

/** Split GDRIVE_SCOPES (space or comma separated). Empty -> default. */
export function parseScopes(raw: string | undefined): string[] {
  const parts = (raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? [...new Set(parts)] : [DEFAULT_SCOPE];
}

/** Throws when any scope is outside the Drive/Docs/Sheets/Slides set; the server must not start. */
export function assertAllowedScopes(scopes: string[]): void {
  const bad = scopes.filter((s) => !ALLOWED_SCOPES.has(s));
  if (bad.length) {
    throw new Error(
      `GDRIVE_SCOPES contains scope(s) outside Drive/Docs/Sheets/Slides: ${bad.join(', ')}; mcp-gdrive only accepts ${[...ALLOWED_SCOPES].join(' ')}`,
    );
  }
}

export function loadGdrivePolicy(env: NodeJS.ProcessEnv = process.env): GdrivePolicy {
  const scopes = parseScopes(env.GDRIVE_SCOPES);
  assertAllowedScopes(scopes);
  return {
    scopes,
    maxResults: parsePositiveInt(env.GDRIVE_MAX_RESULTS, 50),
    maxDocChars: parsePositiveInt(env.GDRIVE_MAX_DOC_CHARS, 100_000),
    maxDownloadBytes: parsePositiveInt(env.GDRIVE_MAX_DOWNLOAD_BYTES, 25 * 1024 * 1024),
    maxWriteChars: parsePositiveInt(env.GDRIVE_MAX_WRITE_CHARS, 200_000),
    maxDepth: parsePositiveInt(env.GDRIVE_MAX_DEPTH, 16),
    writesEnabled: parseBool(env.GDRIVE_WRITES_ENABLED, true),
    metadataUrl: nonEmpty(env.GCE_METADATA_URL, DEFAULT_METADATA_URL),
    iamCredentialsBase: nonEmpty(
      env.GOOGLE_IAMCREDENTIALS_BASE,
      DEFAULT_IAMCREDENTIALS_BASE,
    ).replace(/\/+$/, ''),
    oauthTokenUrl: nonEmpty(env.GOOGLE_OAUTH_TOKEN_URL, DEFAULT_OAUTH_TOKEN_URL),
    driveApiBase: nonEmpty(env.GDRIVE_API_BASE, DEFAULT_DRIVE_API_BASE).replace(/\/+$/, ''),
    docsApiBase: nonEmpty(env.GDOCS_API_BASE, DEFAULT_DOCS_API_BASE).replace(/\/+$/, ''),
    sheetsApiBase: nonEmpty(env.GSHEETS_API_BASE, DEFAULT_SHEETS_API_BASE).replace(/\/+$/, ''),
    meetApiBase: nonEmpty(env.GMEET_API_BASE, DEFAULT_MEET_API_BASE).replace(/\/+$/, ''),
    slidesApiBase: nonEmpty(env.GSLIDES_API_BASE, DEFAULT_SLIDES_API_BASE).replace(/\/+$/, ''),
    uploadApiBase: nonEmpty(env.GDRIVE_UPLOAD_API_BASE, DEFAULT_UPLOAD_API_BASE).replace(
      /\/+$/,
      '',
    ),
    maxCells: parsePositiveInt(env.GDRIVE_MAX_CELLS, 10_000),
    maxUploadBytes: parsePositiveInt(env.GDRIVE_MAX_UPLOAD_BYTES, 10 * 1024 * 1024),
    maxOperations: parsePositiveInt(env.GDRIVE_MAX_OPERATIONS, 50),
    defaultShare: loadDefaultShare(env),
  };
}

/**
 * GDRIVE_DEFAULT_SHARE_DOMAIN / GDRIVE_DEFAULT_SHARE_ROLE. Unset is null.
 * A malformed value refuses process start (every tenant would otherwise share wrongly,
 * or not share while the operator believed they did). A role without a domain is the
 * same refusal. Per-tenant keys are validated later, per tenant, as NotConfiguredError.
 */
export function loadDefaultShare(env: NodeJS.ProcessEnv): DomainShare | null {
  const domainRaw = (env.GDRIVE_DEFAULT_SHARE_DOMAIN ?? '').trim();
  const roleRaw = (env.GDRIVE_DEFAULT_SHARE_ROLE ?? '').trim();
  if (!domainRaw && !roleRaw) return null;
  const role = roleRaw ? parseShareRole(roleRaw) : null;
  if (roleRaw && !role)
    throw new Error('GDRIVE_DEFAULT_SHARE_ROLE must be reader, commenter or writer');
  if (!domainRaw)
    throw new Error('GDRIVE_DEFAULT_SHARE_ROLE is set but GDRIVE_DEFAULT_SHARE_DOMAIN is empty');
  const domain = parseShareDomain(domainRaw);
  if (!domain)
    throw new Error(
      'GDRIVE_DEFAULT_SHARE_DOMAIN is not a domain (expected a hostname such as example.com)',
    );
  return { type: 'domain', domain, role: role ?? 'writer' };
}

function nonEmpty(raw: string | undefined, fallback: string): string {
  const v = (raw ?? '').trim();
  return v || fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return n;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return fallback;
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/** Kill switch message for write tools, or null when writes are enabled. */
export function writesGateMessage(policy: GdrivePolicy, action: string): string | null {
  if (policy.writesEnabled) return null;
  return `${action} refused: writes are disabled on the platform (GDRIVE_WRITES_ENABLED=false); no Drive call was made. Ask the hub operator to enable them.`;
}

/** Clamp a requested page size to [1, max]; undefined -> min(max, 20). */
export function clampMaxResults(requested: number | undefined, max: number): number {
  const cap = Math.max(1, max);
  if (requested == null || !Number.isFinite(requested)) return Math.min(cap, 20);
  const n = Math.floor(requested);
  if (n < 1) return 1;
  return Math.min(n, cap);
}

/** Drive file/folder/document ids are URL-safe base64-ish; refuse anything that could alter a URL path. */
export function assertDriveId(raw: unknown, field: string): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id) throw new SafetyError(`${field} is required`);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id))
    throw new SafetyError(`${field} contains invalid characters (expected a Drive id)`);
  return id;
}

/** A single-line Drive name: no path separators, no control characters, at most 255 chars. */
export function assertName(raw: unknown, field: string): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) throw new SafetyError(`${field} is required`);
  if (name.length > 255) throw new SafetyError(`${field} is longer than 255 characters`);
  // eslint-disable-next-line no-control-regex
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[/\\\u0000-\u001f\u007f]/.test(name))
    throw new SafetyError(`${field} must not contain slashes or control characters`);
  return name;
}

/** Text a write tool may send: non-empty after trimming the end, under GDRIVE_MAX_WRITE_CHARS. */
export function assertWriteText(
  raw: unknown,
  field: string,
  policy: GdrivePolicy,
  allowEmpty = false,
): string {
  const text = typeof raw === 'string' ? raw : '';
  if (!allowEmpty && !text.trim()) throw new SafetyError(`${field} is required (non-empty text)`);
  if (text.length > policy.maxWriteChars)
    throw new SafetyError(
      `${field} length ${text.length} exceeds GDRIVE_MAX_WRITE_CHARS (${policy.maxWriteChars})`,
    );
  return text;
}

/** Escape a term for a Drive `q` string literal: backslashes and single quotes. */
export function escapeDriveQuery(term: string): string {
  return term.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Scrub anything secret-shaped from free text before it reaches a caller or a log:
 * bearer headers, Google access tokens (ya29.), JWT-shaped strings, PEM private keys,
 * signedJwt/assertion/private_key fields. Truncates to `max` chars.
 */
export function scrubText(text: string, max = 300): string {
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      '[REDACTED]',
    )
    .replace(
      /"(access_token|id_token|refresh_token|signedJwt|assertion|private_key|private_key_id|client_secret)"\s*:\s*"[^"]*"/gi,
      '"$1":"[REDACTED]"',
    )
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED]')
    .replace(/\bfake\.[A-Za-z0-9_-]+\.sig-[^\s"&]+/g, '[REDACTED]')
    .replace(/\b(assertion|access_token|refresh_token)=[^&\s"]+/gi, '$1=[REDACTED]')
    .slice(0, max);
}

/**
 * Redact secret-like keys and token-shaped strings from objects before returning them.
 * Drive ids, links and paging tokens (nextPageToken) are data, not secrets, and are kept.
 */
const SECRET_KEY_RE =
  /secret|password|passwd|authorization|access_token|refresh_token|id_token|signedjwt|assertion|private_key|api[_-]?key|^token$/i;

export function redactSecrets<T>(value: T): T {
  return redactValue(value, 0) as T;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 12) return '[truncated]';
  if (value == null) return value;
  if (typeof value === 'string') {
    if (/^ya29\.[A-Za-z0-9._-]{20,}$/.test(value)) return '[REDACTED]';
    if (/^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}$/.test(value))
      return '[REDACTED]';
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) return '[REDACTED]';
    return value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : redactValue(v, depth + 1);
  }
  return out;
}
