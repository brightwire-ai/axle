/**
 * Policy gates for mcp-outlook: calendar writes flag, mail send allowlist + flag,
 * quotas, range/page/body/attendee/recipient caps.
 *
 * Pure helpers are unit-tested without Graph network calls.
 * Mail send is gated separately from calendar (OUTLOOK_MAIL_WRITES_ENABLED).
 * The env values here are platform-wide; tenant-policy.ts narrows them per tenant
 * (allowedRecipientDomains, sendAs, per-tenant write switches).
 */
import { parseStrictAddress } from './recipients.js';
import type { EffectiveOutlookPolicy } from './tenant-policy.js';

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

export type OutlookPolicy = {
  calendarWritesEnabled: boolean;
  maxEventCreatesPerDay: number;
  maxEventUpdatesPerDay: number;
  maxCalendarRangeDays: number;
  maxEventsPage: number;
  maxBodyChars: number;
  maxAttendees: number;
  /** Separate from calendarWritesEnabled — default false. */
  mailWritesEnabled: boolean;
  /** Normalized lowercase UPNs allowed as send-as / from. Empty + mail on = fail closed. */
  mailSendAllowlist: string[];
  /** Where mailSendAllowlist came from (named in refusals): the env var, or the tenant policy's sendAs. */
  mailSendAllowlistSource: string;
  /**
   * Lowercase domains every mail recipient / event attendee must belong to (exact match),
   * or null = not restricted (the env default; only a tenant policy sets it).
   */
  allowedRecipientDomains: string[] | null;
  maxMailSendsPerDay: number;
  /** outlook_create_draft per tenant per UTC day (drafts are never sent by this server). */
  maxDraftsPerDay: number;
  maxMailRecipients: number;
  maxMailBodyChars: number;
  maxMailSubjectChars: number;
  /**
   * Mail read tools. Env kill switch (default on); the effective value also needs
   * the tenant policy's mailRead opt-in (tenant-policy.ts), so no tenant reads mail
   * unless the hub enabled it for that tenant.
   */
  mailReadEnabled: boolean;
  maxMessagesPage: number;
  /** Attachments larger than this are returned as metadata only. */
  maxAttachmentBytes: number;
  /**
   * Largest attachment returned as base64 (non-text types, and text that is not UTF-8):
   * base64 costs about one model token per 2-3 characters, so binaries get a much
   * smaller cap than maxAttachmentBytes; larger ones are metadata only.
   */
  maxAttachmentBase64Bytes: number;
  /**
   * Largest file the internal attachment stream route will buffer for a
   * SharePoint transfer. Distinct from the inline read caps: those keep bytes
   * out of model context, while this bounds memory for the buffered scan.
   * Default matches the documented Graph/Exchange attachment limit (~150 MiB).
   */
  maxStreamAttachmentBytes: number;
};

export function loadOutlookPolicy(env: NodeJS.ProcessEnv = process.env): OutlookPolicy {
  return {
    calendarWritesEnabled: env.OUTLOOK_CALENDAR_WRITES_ENABLED === 'true',
    maxEventCreatesPerDay: parsePositiveInt(env.OUTLOOK_MAX_EVENT_CREATES_PER_DAY, 40),
    maxEventUpdatesPerDay: parsePositiveInt(env.OUTLOOK_MAX_EVENT_UPDATES_PER_DAY, 80),
    maxCalendarRangeDays: parsePositiveInt(env.OUTLOOK_MAX_CALENDAR_RANGE_DAYS, 62),
    maxEventsPage: parsePositiveInt(env.OUTLOOK_MAX_EVENTS_PAGE, 50),
    maxBodyChars: parsePositiveInt(env.OUTLOOK_MAX_BODY_CHARS, 8000),
    maxAttendees: parsePositiveInt(env.OUTLOOK_MAX_ATTENDEES, 50),
    mailWritesEnabled: env.OUTLOOK_MAIL_WRITES_ENABLED === 'true',
    mailSendAllowlist: parseMailSendAllowlist(env.OUTLOOK_MAIL_SEND_ALLOWLIST),
    mailSendAllowlistSource: 'OUTLOOK_MAIL_SEND_ALLOWLIST',
    allowedRecipientDomains: null,
    maxMailSendsPerDay: parsePositiveInt(env.OUTLOOK_MAX_MAIL_SENDS_PER_DAY, 20),
    maxDraftsPerDay: parsePositiveInt(env.OUTLOOK_MAX_DRAFTS_PER_DAY, 40),
    maxMailRecipients: parsePositiveInt(env.OUTLOOK_MAX_MAIL_RECIPIENTS, 20),
    maxMailBodyChars: parsePositiveInt(env.OUTLOOK_MAX_MAIL_BODY_CHARS, 20000),
    maxMailSubjectChars: parsePositiveInt(env.OUTLOOK_MAX_MAIL_SUBJECT_CHARS, 255),
    mailReadEnabled: defaultOnSwitch(env.OUTLOOK_MAIL_READ_ENABLED),
    maxMessagesPage: parsePositiveInt(env.OUTLOOK_MAX_MESSAGES_PAGE, 25),
    maxAttachmentBytes: parsePositiveInt(env.OUTLOOK_MAX_ATTACHMENT_BYTES, 262144),
    maxAttachmentBase64Bytes: parsePositiveInt(env.OUTLOOK_MAX_ATTACHMENT_BASE64_BYTES, 32768),
    maxStreamAttachmentBytes: parsePositiveInt(
      env.OUTLOOK_MAX_STREAM_ATTACHMENT_BYTES,
      150 * 1024 * 1024,
    ),
  };
}

/**
 * A default-on kill switch: unset, empty or "true" (any case) is on; any other value
 * ("false", "False", "0", "no", "off", a typo) turns it off, so the switch fails closed.
 */
export function defaultOnSwitch(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return v === '' || v === 'true';
}

/** Parse CSV of from UPNs; trim, drop empty, lowercase for case-insensitive match. */
export function parseMailSendAllowlist(raw: string | undefined): string[] {
  if (raw == null || raw.trim() === '') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const u = part.trim().toLowerCase();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}

/** Case-insensitive UPN membership in allowlist. */
export function isFromAllowlisted(from: string, allowlist: string[]): boolean {
  const f = (from ?? '').trim().toLowerCase();
  if (!f) return false;
  return allowlist.includes(f);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return n;
}

/**
 * Pure calendar write-gate helper. Returns error message or null if allowed.
 * Does not call Graph. Independent of mail writes flag.
 */
export function writesGateMessage(writesEnabled: boolean, action: string): string | null {
  if (!writesEnabled) {
    return `Outlook calendar writes disabled (OUTLOOK_CALENDAR_WRITES_ENABLED!=true); refusing ${action} without calling Graph`;
  }
  return null;
}

/**
 * Pure mail write-gate helper. Returns error message or null if allowed.
 * Separate from calendar writes. Does not call Graph.
 * When mail writes enabled but allowlist empty → fail closed (refuse all sends).
 */
export function mailWritesGateMessage(
  mailWritesEnabled: boolean,
  allowlist: string[],
  action: string = 'send_mail',
): string | null {
  if (!mailWritesEnabled) {
    return `Outlook mail writes disabled (OUTLOOK_MAIL_WRITES_ENABLED!=true); refusing ${action} without calling Graph`;
  }
  if (!allowlist || allowlist.length === 0) {
    return `Outlook mail send allowlist empty (OUTLOOK_MAIL_SEND_ALLOWLIST); refusing ${action} (fail closed)`;
  }
  return null;
}

/** UTC day key YYYY-MM-DD for quota buckets. */
export function utcDayKey(d: Date = new Date()): string {
  return d.toISOString().slice(0, 10);
}

/**
 * In-memory per-slug daily counters. Process-local (fine for single-replica P1;
 * multi-replica would need shared store later).
 */
export class DailyQuotaTracker {
  private counts = new Map<string, number>();

  private key(slug: string, kind: string, day: string): string {
    return `${slug}::${kind}::${day}`;
  }

  get(slug: string, kind: string, day: string = utcDayKey()): number {
    return this.counts.get(this.key(slug, kind, day)) ?? 0;
  }

  /**
   * Atomically check-and-increment. Throws SafetyError if at/over limit.
   * Returns new count after increment.
   */
  consume(slug: string, kind: string, limit: number, day: string = utcDayKey()): number {
    if (limit < 1) {
      throw new SafetyError(`Quota limit for ${kind} is disabled/invalid (${limit})`);
    }
    const k = this.key(slug, kind, day);
    const cur = this.counts.get(k) ?? 0;
    if (cur >= limit) {
      throw new SafetyError(
        `Daily quota exceeded for ${kind}: ${cur}/${limit} (slug=${slug}, day=${day})`,
      );
    }
    const next = cur + 1;
    this.counts.set(k, next);
    return next;
  }

  /**
   * Give back one unit consumed on `day` (a call refused after consume, before Graph
   * changed anything). Never goes below zero.
   */
  release(slug: string, kind: string, day: string = utcDayKey()): void {
    const k = this.key(slug, kind, day);
    const cur = this.counts.get(k) ?? 0;
    if (cur > 0) this.counts.set(k, cur - 1);
  }

  /** Test helper: reset all counters. */
  reset(): void {
    this.counts.clear();
  }

  /** Test helper: set a counter without consume. */
  set(slug: string, kind: string, value: number, day: string = utcDayKey()): void {
    this.counts.set(this.key(slug, kind, day), value);
  }
}

export const EVENT_CREATE_QUOTA = 'event_creates';
export const EVENT_UPDATE_QUOTA = 'event_updates';
export const MAIL_SEND_QUOTA = 'mail_sends';
export const MAIL_DRAFT_QUOTA = 'mail_drafts';

/**
 * Clamp $top / page size for calendar event listing.
 */
export function clampEventsPage(requested: number | undefined, maxPage: number): number {
  const max = Math.max(1, maxPage);
  if (requested == null || !Number.isFinite(requested)) return Math.min(max, 50);
  const n = Math.floor(requested);
  if (n < 1) return 1;
  return Math.min(n, max);
}

/**
 * Parse ISO datetime; throws SafetyError if invalid.
 */
export function parseIsoDateTime(raw: string | undefined, field: string): Date {
  const s = (raw ?? '').trim();
  if (!s) throw new SafetyError(`${field} is required (ISO-8601 datetime)`);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    throw new SafetyError(`${field} is not a valid ISO-8601 datetime: '${raw}'`);
  }
  return d;
}

/**
 * Enforce calendar view range (end - start) ≤ maxCalendarRangeDays.
 * Returns normalized { start, end } ISO strings (as provided, trimmed).
 */
export function assertCalendarRange(
  startIso: string | undefined,
  endIso: string | undefined,
  maxRangeDays: number,
): { start: string; end: string; rangeDays: number } {
  const start = parseIsoDateTime(startIso, 'start');
  const end = parseIsoDateTime(endIso, 'end');
  if (end.getTime() <= start.getTime()) {
    throw new SafetyError('end must be after start');
  }
  const rangeMs = end.getTime() - start.getTime();
  const rangeDays = rangeMs / (24 * 60 * 60 * 1000);
  const max = Math.max(1, maxRangeDays);
  if (rangeDays > max) {
    throw new SafetyError(
      `Calendar range ${rangeDays.toFixed(2)} days exceeds OUTLOOK_MAX_CALENDAR_RANGE_DAYS (${max})`,
    );
  }
  return {
    start: (startIso ?? '').trim(),
    end: (endIso ?? '').trim(),
    rangeDays,
  };
}

/** Entra UPN: letters, digits and . _ ! # ^ ~ ' - (+ for mail aliases) before one '@', then a host name. */
const MAILBOX_UPN_RE = /^[A-Za-z0-9'._!#^~+-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const OBJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A mailbox named in a tool argument (user, organizer): a UPN or an AAD object id,
 * nothing else. '/', '\', '%', ':', quotes and parentheses never reach a Graph URL,
 * so an argument cannot add a path segment (e.g. an encoded /chats/) or an OData key.
 */
export function requireMailbox(
  raw: string | undefined,
  field = 'user',
  hint = 'UPN or AAD object id',
): string {
  const v = (raw ?? '').trim();
  if (!v) throw new SafetyError(`${field} is required (${hint})`);
  if (v.length > 320 || !(MAILBOX_UPN_RE.test(v) || OBJECT_ID_RE.test(v))) {
    throw new SafetyError(
      `${field} contains invalid characters: pass a UPN (name@domain) or an AAD object id (GUID)`,
    );
  }
  return v;
}

function assertPlainAttendees(
  addresses: string[],
  policy: RecipientDomainsPolicy,
  action: string,
): void {
  if (!policy.requirePlainAttendees) return;
  for (const a of addresses) {
    const shown = JSON.stringify(a.length > 120 ? `${a.slice(0, 120)}…` : a);
    const p = parseStrictAddress(a);
    if (!p.ok) {
      throw new SafetyError(
        `attendee ${shown} refused: ${p.reason}; refusing ${action} (fail closed)`,
      );
    }
  }
}

/**
 * Tenant recipient-domain guard: when `allowed` is set (tenant policy
 * allowedRecipientDomains), every address must be one plain ASCII address whose
 * domain is exactly one of `allowed` (recipients.ts). Null = not restricted.
 */
function assertRecipientDomains(
  field: string,
  addresses: string[],
  allowed: readonly string[] | null | undefined,
  action: string,
): void {
  if (allowed == null) return;
  for (const a of addresses) {
    const shown = JSON.stringify(a.length > 120 ? `${a.slice(0, 120)}…` : a);
    const p = parseStrictAddress(a);
    if (!p.ok) {
      throw new SafetyError(
        `${field} ${shown} refused: ${p.reason} (tenant policy allowedRecipientDomains); refusing ${action} (fail closed)`,
      );
    }
    if (!allowed.includes(p.domain)) {
      throw new SafetyError(
        `${field} ${shown} is outside the tenant's allowed recipient domains (${allowed.join(',') || 'none'}); refusing ${action} (fail closed)`,
      );
    }
  }
}

export type RecipientDomainsPolicy = {
  allowedRecipientDomains?: readonly string[] | null;
  /** When true, every attendee must be one plain address even if any domain is allowed. */
  requirePlainAttendees?: boolean;
};

/**
 * Validate create_event args before Graph.
 * Required: subject, start, end, timeZone.
 * Caps body chars and attendees.
 */
export function validateCreateEventArgs(
  args: {
    user?: string;
    subject?: string;
    start?: string;
    end?: string;
    timeZone?: string;
    body?: string;
    bodyContentType?: string;
    location?: string;
    attendees?: string[];
    isOnlineMeeting?: boolean;
  },
  policy: Pick<OutlookPolicy, 'maxBodyChars' | 'maxAttendees'> & RecipientDomainsPolicy,
): {
  user: string;
  subject: string;
  start: string;
  end: string;
  timeZone: string;
  body?: string;
  bodyContentType: 'text' | 'html';
  location?: string;
  attendees: string[];
  isOnlineMeeting: boolean;
} {
  const user = requireMailbox(args.user);

  const subject = (args.subject ?? '').trim();
  if (!subject) throw new SafetyError('subject is required to create an event');
  if (subject.length > 255) {
    throw new SafetyError('subject exceeds 255 characters');
  }

  const timeZone = (args.timeZone ?? '').trim();
  if (!timeZone) {
    throw new SafetyError("timeZone is required (e.g. 'UTC', 'America/Chicago')");
  }

  // Require valid ISO start/end and end > start (range length not limited on create)
  const startDate = parseIsoDateTime(args.start, 'start');
  const endDate = parseIsoDateTime(args.end, 'end');
  if (endDate.getTime() <= startDate.getTime()) {
    throw new SafetyError('end must be after start');
  }

  let body: string | undefined;
  if (args.body != null) {
    body = String(args.body);
    if (body.length > policy.maxBodyChars) {
      throw new SafetyError(
        `body length ${body.length} exceeds OUTLOOK_MAX_BODY_CHARS (${policy.maxBodyChars})`,
      );
    }
  }

  const bodyContentTypeRaw = (args.bodyContentType ?? 'text').trim().toLowerCase();
  const bodyContentType: 'text' | 'html' =
    bodyContentTypeRaw === 'html' ? 'html' : bodyContentTypeRaw === 'text' ? 'text' : 'text';
  if (bodyContentTypeRaw !== 'html' && bodyContentTypeRaw !== 'text' && args.bodyContentType) {
    throw new SafetyError("bodyContentType must be 'text' or 'html'");
  }

  const attendees = (args.attendees ?? []).map((a) => String(a).trim()).filter(Boolean);
  if (attendees.length > policy.maxAttendees) {
    throw new SafetyError(
      `attendees count ${attendees.length} exceeds OUTLOOK_MAX_ATTENDEES (${policy.maxAttendees})`,
    );
  }
  assertPlainAttendees(attendees, policy, 'create_event');
  assertRecipientDomains('attendee', attendees, policy.allowedRecipientDomains, 'create_event');

  const location =
    args.location != null && String(args.location).trim() !== ''
      ? String(args.location).trim()
      : undefined;

  return {
    user,
    subject,
    start: (args.start ?? '').trim(),
    end: (args.end ?? '').trim(),
    timeZone,
    body,
    bodyContentType,
    location,
    attendees,
    isOnlineMeeting: !!args.isOnlineMeeting,
  };
}

/**
 * Validate update_event patch — only safe fields; at least one field required.
 * Caps body/attendees when present.
 */
export function validateUpdateEventArgs(
  args: {
    user?: string;
    eventId?: string;
    subject?: string;
    start?: string;
    end?: string;
    timeZone?: string;
    body?: string;
    bodyContentType?: string;
    location?: string;
    attendees?: string[];
    isOnlineMeeting?: boolean;
  },
  policy: Pick<OutlookPolicy, 'maxBodyChars' | 'maxAttendees'> & RecipientDomainsPolicy,
): {
  user: string;
  eventId: string;
  patch: {
    subject?: string;
    start?: string;
    end?: string;
    timeZone?: string;
    body?: string;
    bodyContentType?: 'text' | 'html';
    location?: string;
    attendees?: string[];
    isOnlineMeeting?: boolean;
  };
} {
  const user = requireMailbox(args.user);
  const eventId = (args.eventId ?? '').trim();
  if (!eventId) throw new SafetyError('eventId is required');
  if (eventId.includes('/') || eventId.includes('..')) {
    throw new SafetyError('eventId contains invalid characters');
  }

  const patch: {
    subject?: string;
    start?: string;
    end?: string;
    timeZone?: string;
    body?: string;
    bodyContentType?: 'text' | 'html';
    location?: string;
    attendees?: string[];
    isOnlineMeeting?: boolean;
  } = {};

  if (args.subject != null) {
    const subject = String(args.subject).trim();
    if (!subject) throw new SafetyError('subject cannot be empty when provided');
    if (subject.length > 255) throw new SafetyError('subject exceeds 255 characters');
    patch.subject = subject;
  }

  if (args.start != null) {
    parseIsoDateTime(args.start, 'start');
    patch.start = String(args.start).trim();
  }
  if (args.end != null) {
    parseIsoDateTime(args.end, 'end');
    patch.end = String(args.end).trim();
  }
  if (args.timeZone != null) {
    const tz = String(args.timeZone).trim();
    if (!tz) throw new SafetyError('timeZone cannot be empty when provided');
    patch.timeZone = tz;
  }

  // If both start and end provided, enforce order
  if (patch.start && patch.end) {
    const s = new Date(patch.start);
    const e = new Date(patch.end);
    if (e.getTime() <= s.getTime()) {
      throw new SafetyError('end must be after start');
    }
  }

  // Changing start/end without timeZone is allowed if Graph already has one;
  // if only one of start/end is set we still pass through (Graph merges).

  if (args.body != null) {
    const body = String(args.body);
    if (body.length > policy.maxBodyChars) {
      throw new SafetyError(
        `body length ${body.length} exceeds OUTLOOK_MAX_BODY_CHARS (${policy.maxBodyChars})`,
      );
    }
    patch.body = body;
  }

  if (args.bodyContentType != null) {
    const raw = String(args.bodyContentType).trim().toLowerCase();
    if (raw !== 'text' && raw !== 'html') {
      throw new SafetyError("bodyContentType must be 'text' or 'html'");
    }
    patch.bodyContentType = raw;
  }

  if (args.location != null) {
    patch.location = String(args.location).trim();
  }

  if (args.attendees != null) {
    const attendees = args.attendees.map((a) => String(a).trim()).filter(Boolean);
    if (attendees.length > policy.maxAttendees) {
      throw new SafetyError(
        `attendees count ${attendees.length} exceeds OUTLOOK_MAX_ATTENDEES (${policy.maxAttendees})`,
      );
    }
    assertPlainAttendees(attendees, policy, 'update_event');
    assertRecipientDomains('attendee', attendees, policy.allowedRecipientDomains, 'update_event');
    patch.attendees = attendees;
  }

  if (args.isOnlineMeeting != null) {
    patch.isOnlineMeeting = !!args.isOnlineMeeting;
  }

  const keys = Object.keys(patch);
  if (keys.length === 0) {
    throw new SafetyError(
      'update_event requires at least one of: subject, start, end, timeZone, body, location, attendees, isOnlineMeeting',
    );
  }

  return { user, eventId, patch };
}

/**
 * Redact secrets from arbitrary objects/strings before returning to callers.
 * Never leak client secrets, tokens, or Authorization headers.
 */
const SECRET_KEY_RE =
  /secret|password|passwd|token|authorization|client_secret|access_token|refresh_token|api[_-]?key/i;

export function redactSecrets<T>(value: T): T {
  return redactValue(value, 0) as T;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 8) return '[truncated]';
  if (value == null) return value;
  if (typeof value === 'string') {
    // Graph Outlook event/message ids are long base64-ish (often AAMk...) — never redact those.
    if (/^AAMk[A-Za-z0-9+/=_-]+$/.test(value)) return value;
    // Never return long opaque tokens that look like secrets (JWTs, etc.)
    if (/^(eyJ|AQ[A-Za-z0-9_-]{20,}|[A-Za-z0-9+/]{40,}={0,2})$/.test(value) && value.length > 32) {
      return '[REDACTED]';
    }
    return value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v) => redactValue(v, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactValue(v, depth + 1);
    }
  }
  return out;
}

/**
 * Validate send_mail args before Graph.
 * Required: from (allowlisted), to[], subject, body.
 * Optional: cc/bcc (capped with to), bodyContentType text|html (default text),
 * saveToSentItems (default true).
 * Fail closed: unknown from, empty allowlist handled by gate before this.
 * Tenant policy: from must be on its sendAs list when set (mailSendAllowlist), and
 * to/cc/bcc must be inside allowedRecipientDomains when set.
 */
export function validateSendMailArgs(
  args: {
    from?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    body?: string;
    bodyContentType?: string;
    saveToSentItems?: boolean;
  },
  policy: Pick<
    OutlookPolicy,
    'mailSendAllowlist' | 'maxMailRecipients' | 'maxMailBodyChars' | 'maxMailSubjectChars'
  > &
    RecipientDomainsPolicy & { mailSendAllowlistSource?: string },
  action: string = 'send',
): {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  bodyContentType: 'Text' | 'HTML';
  saveToSentItems: boolean;
} {
  const fromRaw = (args.from ?? '').trim();
  if (!fromRaw) throw new SafetyError('from is required (allowlisted mailbox UPN)');
  if (!isFromAllowlisted(fromRaw, policy.mailSendAllowlist)) {
    throw new SafetyError(
      `from '${fromRaw}' is not on ${policy.mailSendAllowlistSource ?? 'OUTLOOK_MAIL_SEND_ALLOWLIST'}; refusing ${action} (fail closed)`,
    );
  }

  const to = normalizeRecipientList(args.to, 'to');
  if (to.length === 0) {
    throw new SafetyError('to is required (at least one recipient)');
  }
  const cc = normalizeRecipientList(args.cc, 'cc');
  const bcc = normalizeRecipientList(args.bcc, 'bcc');
  assertRecipientDomains('to', to, policy.allowedRecipientDomains, action);
  assertRecipientDomains('cc', cc, policy.allowedRecipientDomains, action);
  assertRecipientDomains('bcc', bcc, policy.allowedRecipientDomains, action);

  const totalRecipients = to.length + cc.length + bcc.length;
  if (totalRecipients > policy.maxMailRecipients) {
    throw new SafetyError(
      `recipient count ${totalRecipients} exceeds OUTLOOK_MAX_MAIL_RECIPIENTS (${policy.maxMailRecipients})`,
    );
  }

  const subject = args.subject != null ? String(args.subject) : '';
  // Allow empty subject? Graph allows it — still require non-whitespace for intentional sends.
  if (!subject.trim()) {
    throw new SafetyError('subject is required');
  }
  if (subject.length > policy.maxMailSubjectChars) {
    throw new SafetyError(
      `subject length ${subject.length} exceeds OUTLOOK_MAX_MAIL_SUBJECT_CHARS (${policy.maxMailSubjectChars})`,
    );
  }

  if (args.body == null) {
    throw new SafetyError('body is required');
  }
  const body = String(args.body);
  if (body.length > policy.maxMailBodyChars) {
    throw new SafetyError(
      `body length ${body.length} exceeds OUTLOOK_MAX_MAIL_BODY_CHARS (${policy.maxMailBodyChars})`,
    );
  }

  const bodyContentTypeRaw = (args.bodyContentType ?? 'text').trim().toLowerCase();
  let bodyContentType: 'Text' | 'HTML';
  if (bodyContentTypeRaw === 'html') {
    bodyContentType = 'HTML';
  } else if (bodyContentTypeRaw === 'text' || bodyContentTypeRaw === '') {
    bodyContentType = 'Text';
  } else {
    throw new SafetyError("body_content_type must be 'text' or 'html'");
  }

  const saveToSentItems = args.saveToSentItems !== false;

  return {
    from: fromRaw,
    to,
    cc,
    bcc,
    subject,
    body,
    bodyContentType,
    saveToSentItems,
  };
}

/**
 * Validate create_draft args before Graph. The draft is saved in `user`'s Drafts
 * folder and never sent by this server. Recipients are optional (a person can add
 * them) but capped, and must be inside allowedRecipientDomains when the tenant sets it.
 */
export function validateCreateDraftArgs(
  args: {
    user?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    body?: string;
    bodyContentType?: string;
  },
  policy: Pick<OutlookPolicy, 'maxMailRecipients' | 'maxMailBodyChars' | 'maxMailSubjectChars'> &
    RecipientDomainsPolicy,
): {
  user: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  bodyContentType: 'Text' | 'HTML';
} {
  const user = requireMailbox(
    args.user,
    'user',
    'mailbox UPN or AAD object id that will hold the draft',
  );
  const to = normalizeRecipientList(args.to, 'to');
  const cc = normalizeRecipientList(args.cc, 'cc');
  const bcc = normalizeRecipientList(args.bcc, 'bcc');
  assertRecipientDomains('to', to, policy.allowedRecipientDomains, 'create_draft');
  assertRecipientDomains('cc', cc, policy.allowedRecipientDomains, 'create_draft');
  assertRecipientDomains('bcc', bcc, policy.allowedRecipientDomains, 'create_draft');
  const totalRecipients = to.length + cc.length + bcc.length;
  if (totalRecipients > policy.maxMailRecipients) {
    throw new SafetyError(
      `recipient count ${totalRecipients} exceeds OUTLOOK_MAX_MAIL_RECIPIENTS (${policy.maxMailRecipients})`,
    );
  }
  const subject = args.subject != null ? String(args.subject) : '';
  if (!subject.trim()) throw new SafetyError('subject is required');
  if (subject.length > policy.maxMailSubjectChars) {
    throw new SafetyError(
      `subject length ${subject.length} exceeds OUTLOOK_MAX_MAIL_SUBJECT_CHARS (${policy.maxMailSubjectChars})`,
    );
  }
  if (args.body == null) throw new SafetyError('body is required');
  const body = String(args.body);
  if (body.length > policy.maxMailBodyChars) {
    throw new SafetyError(
      `body length ${body.length} exceeds OUTLOOK_MAX_MAIL_BODY_CHARS (${policy.maxMailBodyChars})`,
    );
  }
  const ct = (args.bodyContentType ?? 'text').trim().toLowerCase();
  if (ct !== 'text' && ct !== 'html' && ct !== '')
    throw new SafetyError("body_content_type must be 'text' or 'html'");
  return { user, to, cc, bcc, subject, body, bodyContentType: ct === 'html' ? 'HTML' : 'Text' };
}

/**
 * Validate update_draft args before Graph. Only the fields given are changed; at least one of
 * subject, body, to, cc, bcc is required. A recipient list replaces that list on the draft (an empty
 * array clears it). The same caps and allowedRecipientDomains guard as create_draft apply. The
 * message is checked to be a draft (isDraft) by the Graph layer before any PATCH; this server never
 * sends a draft.
 */
export function validateUpdateDraftArgs(
  args: {
    user?: string;
    messageId?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    body?: string;
    bodyContentType?: string;
  },
  policy: Pick<OutlookPolicy, 'maxMailRecipients' | 'maxMailBodyChars' | 'maxMailSubjectChars'> &
    RecipientDomainsPolicy,
): {
  user: string;
  messageId: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  bodyContentType: 'Text' | 'HTML';
} {
  const user = requireMailbox(
    args.user,
    'user',
    'mailbox UPN or AAD object id that holds the draft',
  );
  const messageId = (args.messageId ?? '').trim();
  if (!messageId) throw new SafetyError('message_id is required');
  if (
    messageId.includes('..') ||
    messageId.startsWith('/') ||
    messageId.includes('\\') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    /[\s\x00-\x1f]/.test(messageId)
  ) {
    throw new SafetyError('message_id contains invalid characters');
  }
  const to = args.to != null ? normalizeRecipientList(args.to, 'to') : undefined;
  const cc = args.cc != null ? normalizeRecipientList(args.cc, 'cc') : undefined;
  const bcc = args.bcc != null ? normalizeRecipientList(args.bcc, 'bcc') : undefined;
  if (to) assertRecipientDomains('to', to, policy.allowedRecipientDomains, 'update_draft');
  if (cc) assertRecipientDomains('cc', cc, policy.allowedRecipientDomains, 'update_draft');
  if (bcc) assertRecipientDomains('bcc', bcc, policy.allowedRecipientDomains, 'update_draft');
  const totalRecipients = (to?.length ?? 0) + (cc?.length ?? 0) + (bcc?.length ?? 0);
  if (totalRecipients > policy.maxMailRecipients) {
    throw new SafetyError(
      `recipient count ${totalRecipients} exceeds OUTLOOK_MAX_MAIL_RECIPIENTS (${policy.maxMailRecipients})`,
    );
  }
  let subject: string | undefined;
  if (args.subject != null) {
    subject = String(args.subject);
    if (!subject.trim()) throw new SafetyError('subject must not be empty when given');
    if (subject.length > policy.maxMailSubjectChars) {
      throw new SafetyError(
        `subject length ${subject.length} exceeds OUTLOOK_MAX_MAIL_SUBJECT_CHARS (${policy.maxMailSubjectChars})`,
      );
    }
  }
  let body: string | undefined;
  if (args.body != null) {
    body = String(args.body);
    if (body.length > policy.maxMailBodyChars) {
      throw new SafetyError(
        `body length ${body.length} exceeds OUTLOOK_MAX_MAIL_BODY_CHARS (${policy.maxMailBodyChars})`,
      );
    }
  }
  if (subject == null && body == null && to == null && cc == null && bcc == null) {
    throw new SafetyError('update_draft needs at least one of subject, body, to, cc, bcc');
  }
  const ct = (args.bodyContentType ?? 'text').trim().toLowerCase();
  if (ct !== 'text' && ct !== 'html' && ct !== '')
    throw new SafetyError("body_content_type must be 'text' or 'html'");
  return {
    user,
    messageId,
    to,
    cc,
    bcc,
    subject,
    body,
    bodyContentType: ct === 'html' ? 'HTML' : 'Text',
  };
}

function normalizeRecipientList(raw: string[] | undefined, field: string): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new SafetyError(`${field} must be an array of email addresses`);
  }
  const out: string[] = [];
  for (const item of raw) {
    const a = String(item ?? '').trim();
    if (!a) continue;
    if (a.length > 320) {
      throw new SafetyError(`${field} address exceeds 320 characters`);
    }
    // Basic sanity: must look like email (contain @) — fail closed junk
    if (!a.includes('@')) {
      throw new SafetyError(`${field} address is not a valid email/UPN: '${a}'`);
    }
    out.push(a);
  }
  return out;
}

/**
 * Safe whoami summary — never includes clientSecret or tokens.
 * Mail: shows mailWrites + allowlist count (and short list when small); never dumps secrets.
 * With an effective policy (tenant-policy.ts) the write flags are the effective
 * ones, and the tenant policy file, its keys and the env switches are listed too.
 */
function calendarMailboxText(
  policy: Partial<Pick<EffectiveOutlookPolicy, 'tenant' | 'calendarMailboxes'>>,
): string {
  const list = policy.calendarMailboxes;
  const state = policy.tenant?.state;
  if (state === undefined || state === 'none') {
    return list === undefined
      ? 'unset (any mailbox; this server has no tenant policies)'
      : list.join(',') || 'empty';
  }
  if (list === undefined) return 'unset (calendar writes refused until calendarMailboxes is set)';
  if (list.length === 0) return 'empty (every calendar write refused)';
  return list.length <= 8 ? list.join(',') : `(${list.length} entries)`;
}

export function whoamiSummary(
  slug: string,
  creds: { tenantId: string; clientId: string; clientSecret?: string },
  policy: OutlookPolicy &
    Partial<
      Pick<
        EffectiveOutlookPolicy,
        'tenant' | 'global' | 'mailDraftsEnabled' | 'calendarMailboxes' | 'allowExternalAttendees'
      >
    >,
  quotas: {
    eventCreatesToday: number;
    eventUpdatesToday: number;
    mailSendsToday?: number;
    mailDraftsToday?: number;
  },
): string {
  const allowCount = policy.mailSendAllowlist.length;
  // Short list OK when small; avoid dumping huge allowlists
  const allowPreview =
    allowCount === 0
      ? '(empty — fail closed if mail writes on)'
      : allowCount <= 8
        ? policy.mailSendAllowlist.join(',')
        : `(${allowCount} entries)`;

  const domains = policy.allowedRecipientDomains;
  const domainsText =
    domains == null
      ? '(not restricted)'
      : domains.length === 0
        ? '(empty — every recipient refused)'
        : domains.join(',');

  // Explicitly omit clientSecret even if present on creds object
  const lines = [
    `tenant: ${slug}`,
    `entraTenantId: ${creds.tenantId}`,
    `graphClientId: ${creds.clientId}`,
    ...tenantPolicyLines(policy),
    `calendarWritesEnabled: ${policy.calendarWritesEnabled}`,
    `allowExternalAttendees: ${policy.allowExternalAttendees === true}`,
    `calendarMailboxes: ${calendarMailboxText(policy)}`,
    `maxEventCreatesPerDay: ${policy.maxEventCreatesPerDay}`,
    `maxEventUpdatesPerDay: ${policy.maxEventUpdatesPerDay}`,
    `eventCreatesToday: ${quotas.eventCreatesToday}`,
    `eventUpdatesToday: ${quotas.eventUpdatesToday}`,
    `maxCalendarRangeDays: ${policy.maxCalendarRangeDays}`,
    `maxEventsPage: ${policy.maxEventsPage}`,
    `maxBodyChars: ${policy.maxBodyChars}`,
    `maxAttendees: ${policy.maxAttendees}`,
    `mailWritesEnabled: ${policy.mailWritesEnabled}`,
    ...(policy.mailDraftsEnabled !== undefined
      ? [`mailDraftsEnabled: ${policy.mailDraftsEnabled}`]
      : []),
    `mailSendAllowlistCount: ${allowCount}`,
    `mailSendAllowlist: ${allowPreview}`,
    `mailSendAllowlistSource: ${policy.mailSendAllowlistSource}`,
    `allowedRecipientDomains: ${domainsText}`,
    `mailSendsToday: ${quotas.mailSendsToday ?? 0}`,
    `maxMailSendsPerDay: ${policy.maxMailSendsPerDay}`,
    `mailDraftsToday: ${quotas.mailDraftsToday ?? 0}`,
    `maxDraftsPerDay: ${policy.maxDraftsPerDay}`,
    `maxMailRecipients: ${policy.maxMailRecipients}`,
    `maxMailBodyChars: ${policy.maxMailBodyChars}`,
    `maxMailSubjectChars: ${policy.maxMailSubjectChars}`,
    `mailReadEnabled: ${policy.mailReadEnabled}`,
    `maxMessagesPage: ${policy.maxMessagesPage}`,
    `maxAttachmentBytes: ${policy.maxAttachmentBytes}`,
    `maxAttachmentBase64Bytes: ${policy.maxAttachmentBase64Bytes}`,
  ];
  const text = lines.join('\n');
  if (creds.clientSecret && text.includes(creds.clientSecret)) {
    throw new Error('whoami leaked client secret');
  }
  return text;
}

function tenantPolicyLines(
  policy: Partial<Pick<EffectiveOutlookPolicy, 'tenant' | 'global'>>,
): string[] {
  const t = policy.tenant;
  if (!t) return [];
  const status =
    t.state === 'none'
      ? 'none (no tenant policies on this server: calendar writes and send_mail follow the env flags; mail read and drafts off)'
      : t.state === 'loaded'
        ? `loaded ${t.source}`
        : t.state === 'missing'
          ? `missing (${t.source} absent; tenant policies are in use, so every write and mail read is off for this tenant)`
          : `INVALID (${t.error}; ${t.source}) — every write and mail read is refused`;
  const v = t.policy;
  const flag = (b: boolean | undefined) => (b === undefined ? 'unset' : String(b));
  const list = (l: string[] | undefined) => (l === undefined ? 'unset' : `${l.length} entries`);
  const lines = [
    `tenantPolicy: ${status}`,
    `tenantPolicyKeys: mailRead=${flag(v.mailRead)} mailWrites=${flag(v.mailWrites)} mailDrafts=${flag(v.mailDrafts)} calendarWrites=${flag(v.calendarWrites)} allowExternalAttendees=${flag(v.allowExternalAttendees)} sendAs=${list(v.sendAs)} allowedRecipientDomains=${list(v.allowedRecipientDomains)} mailReadMailboxes=${list(v.mailReadMailboxes)} draftMailboxes=${list(v.draftMailboxes)} calendarMailboxes=${list(v.calendarMailboxes)}`,
  ];
  if (policy.global) {
    lines.push(
      `envCalendarWritesEnabled: ${policy.global.calendarWritesEnabled}`,
      `envMailWritesEnabled: ${policy.global.mailWritesEnabled}`,
      `envMailReadEnabled: ${policy.global.mailReadEnabled}`,
    );
  }
  return lines;
}
