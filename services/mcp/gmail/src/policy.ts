/**
 * Policy for mcp-gmail: read-only scope enforcement, result/body caps, Google endpoint
 * overrides (tests), and secret scrubbing for anything that reaches a caller or a log.
 *
 * Pure helpers, unit-tested without network.
 */

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

export const DEFAULT_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
/** The only scopes this server will ever request: read-only by design. */
export const ALLOWED_SCOPES = new Set([
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.metadata',
]);

/** Calendar read (Google Workspace parity plan GW09, decision GW-D7): its own token and scope, so a tenant whose
 *  Workspace admin granted only gmail.readonly keeps Gmail working; calendar tools then fail with the grant hint. */
export const DEFAULT_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
export const CALENDAR_ALLOWED_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
]);
export const DEFAULT_CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';

/** Separate, best-effort DWD token for reading the composing identity signature. */
export const SIGNATURE_SCOPE = 'https://www.googleapis.com/auth/gmail.settings.basic';

/**
 * Drafts (hub request 5af2bd62) and opt-in scoped send (issue #2361): their own delegated token
 * with gmail.compose, requested only by gmail_create_draft / gmail_update_draft / gmail_delete_draft
 * / gmail_send, so a tenant whose Workspace admin has not granted compose keeps every read tool.
 * gmail.compose is the narrowest Google scope that can create drafts and also permits sending
 * users.messages.send (no broader scope like gmail.send or gmail.modify is accepted). Sending is
 * off by default and gated fail-closed by tenant policy mailSend (one persona, one mailbox, exact
 * recipient allowlist; tenant-policy.ts). Nothing else is accepted here.
 */
export const DEFAULT_DRAFT_SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
export const DRAFT_ALLOWED_SCOPES = new Set(['https://www.googleapis.com/auth/gmail.compose']);

export const DEFAULT_METADATA_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
export const DEFAULT_IAMCREDENTIALS_BASE = 'https://iamcredentials.googleapis.com/v1';
export const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DEFAULT_GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1';

export type GmailPolicy = {
  /** OAuth scopes requested in the DWD assertion (validated against ALLOWED_SCOPES). */
  scopes: string[];
  /** Hard cap on gmail_search maxResults. */
  maxResults: number;
  /** Cap on the extracted body text returned by gmail_get_message. */
  maxBodyChars: number;
  /** Cap on one attachment's content returned by gmail_get_message's attachment option. */
  maxAttachmentBytes: number;
  metadataUrl: string;
  iamCredentialsBase: string;
  oauthTokenUrl: string;
  gmailApiBase: string;
  /** OAuth scopes of the calendar token (validated against CALENDAR_ALLOWED_SCOPES). */
  calendarScopes: string[];
  calendarApiBase: string;
  /** Hard cap on gcal_list_events maxResults. */
  maxEvents: number;
  /** OAuth scopes of the draft token (validated against DRAFT_ALLOWED_SCOPES). */
  draftScopes: string[];
  /** Caps on a draft: to+cc+bcc addresses, subject and body characters. */
  maxDraftRecipients: number;
  maxDraftSubjectChars: number;
  maxDraftBodyChars: number;
};

/** Split GMAIL_SCOPES (space or comma separated). Empty -> default. */
export function parseScopes(raw: string | undefined): string[] {
  const parts = (raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? [...new Set(parts)] : [DEFAULT_SCOPE];
}

/** Throws when any scope is outside the read-only set; the server must not start. */
export function assertReadOnlyScopes(scopes: string[]): void {
  const bad = scopes.filter((s) => !ALLOWED_SCOPES.has(s));
  if (bad.length) {
    throw new Error(
      `GMAIL_SCOPES contains non-read-only scope(s) ${bad.join(', ')}; mcp-gmail is read-only by design and only accepts ${[...ALLOWED_SCOPES].join(' ')}`,
    );
  }
}

/** GCAL_SCOPES (space or comma separated), default calendar.readonly; throws on anything but a read scope. */
export function parseCalendarScopes(raw: string | undefined): string[] {
  const parts = [
    ...new Set(
      (raw ?? '')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const scopes = parts.length ? parts : [DEFAULT_CALENDAR_SCOPE];
  const bad = scopes.filter((s) => !CALENDAR_ALLOWED_SCOPES.has(s));
  if (bad.length) {
    throw new Error(
      `GCAL_SCOPES contains non-read-only scope(s) ${bad.join(', ')}; mcp-gmail calendar access is read-only and only accepts ${[...CALENDAR_ALLOWED_SCOPES].join(' ')}`,
    );
  }
  return scopes;
}

/** GMAIL_DRAFT_SCOPES (space or comma separated), default gmail.compose; throws on anything else. */
export function parseDraftScopes(raw: string | undefined): string[] {
  const parts = [
    ...new Set(
      (raw ?? '')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  const scopes = parts.length ? parts : [DEFAULT_DRAFT_SCOPE];
  const bad = scopes.filter((s) => !DRAFT_ALLOWED_SCOPES.has(s));
  if (bad.length) {
    throw new Error(
      `GMAIL_DRAFT_SCOPES contains scope(s) ${bad.join(', ')}; mcp-gmail drafts only accept ${[...DRAFT_ALLOWED_SCOPES].join(' ')}`,
    );
  }
  return scopes;
}

export function loadGmailPolicy(env: NodeJS.ProcessEnv = process.env): GmailPolicy {
  const scopes = parseScopes(env.GMAIL_SCOPES);
  assertReadOnlyScopes(scopes);
  return {
    scopes,
    maxResults: parsePositiveInt(env.GMAIL_MAX_RESULTS, 50),
    maxBodyChars: parsePositiveInt(env.GMAIL_MAX_BODY_CHARS, 20000),
    maxAttachmentBytes: parsePositiveInt(env.GMAIL_MAX_ATTACHMENT_BYTES, 8 * 1024 * 1024),
    metadataUrl: nonEmpty(env.GCE_METADATA_URL, DEFAULT_METADATA_URL),
    iamCredentialsBase: nonEmpty(
      env.GOOGLE_IAMCREDENTIALS_BASE,
      DEFAULT_IAMCREDENTIALS_BASE,
    ).replace(/\/+$/, ''),
    oauthTokenUrl: nonEmpty(env.GOOGLE_OAUTH_TOKEN_URL, DEFAULT_OAUTH_TOKEN_URL),
    gmailApiBase: nonEmpty(env.GMAIL_API_BASE, DEFAULT_GMAIL_API_BASE).replace(/\/+$/, ''),
    calendarScopes: parseCalendarScopes(env.GCAL_SCOPES),
    calendarApiBase: nonEmpty(env.GCAL_API_BASE, DEFAULT_CALENDAR_API_BASE).replace(/\/+$/, ''),
    maxEvents: parsePositiveInt(env.GCAL_MAX_RESULTS, 50),
    draftScopes: parseDraftScopes(env.GMAIL_DRAFT_SCOPES),
    maxDraftRecipients: parsePositiveInt(env.GMAIL_MAX_DRAFT_RECIPIENTS, 20),
    maxDraftSubjectChars: parsePositiveInt(env.GMAIL_MAX_DRAFT_SUBJECT_CHARS, 500),
    maxDraftBodyChars: parsePositiveInt(env.GMAIL_MAX_DRAFT_BODY_CHARS, 50000),
  };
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

/** Clamp a requested page size to [1, max]; undefined -> min(max, 20). */
export function clampMaxResults(requested: number | undefined, max: number): number {
  const cap = Math.max(1, max);
  if (requested == null || !Number.isFinite(requested)) return Math.min(cap, 20);
  const n = Math.floor(requested);
  if (n < 1) return 1;
  return Math.min(n, cap);
}

/** Gmail message/thread ids are hex; refuse anything that could alter the URL path. */
export function assertGmailId(raw: string | undefined, field: string): string {
  const id = (raw ?? '').trim();
  if (!id) throw new SafetyError(`${field} is required`);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id))
    throw new SafetyError(`${field} contains invalid characters`);
  return id;
}

/**
 * Scrub anything token-shaped from free text before it reaches a caller or a log:
 * bearer headers, Google access tokens (ya29.), JWT-shaped strings, signedJwt/assertion
 * fields, id_token/access_token JSON fields. Truncates to `max` chars.
 */
export function scrubText(text: string, max = 300): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED]')
    .replace(
      /"(access_token|id_token|refresh_token|signedJwt|assertion)"\s*:\s*"[^"]*"/gi,
      '"$1":"[REDACTED]"',
    )
    .replace(/\b(assertion|access_token|refresh_token)=[^&\s"]+/gi, '$1=[REDACTED]')
    .slice(0, max);
}

/**
 * Redact secret-like keys and token-shaped strings from objects before returning them.
 * Gmail paging tokens (pageToken/nextPageToken) and message ids are data, not secrets,
 * and are deliberately kept.
 */
const SECRET_KEY_RE =
  /secret|password|passwd|authorization|access_token|refresh_token|id_token|signedjwt|assertion|api[_-]?key|^token$/i;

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
