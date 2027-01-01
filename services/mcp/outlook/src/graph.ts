/**
 * Microsoft Graph client for mcp-outlook (raw fetch — no @azure packages).
 *
 * Credentials always come from TenantCreds (resolved slug). Callers never
 * supply client secrets or tenant ids. Secrets are never logged or returned.
 *
 * Auth: client_credentials → https://graph.microsoft.com/.default
 * Token cache: until exp - 60s (keyed by tenantId+clientId+a hash of the secret).
 *
 * Calendar ops (incl. free/busy getSchedule), mail read (list/get/search messages,
 * attachments; tenant opt-in), drafts (POST /users/{u}/messages; never sent here)
 * and policy-gated mail send (POST /users/{from}/sendMail).
 *
 * P1 cancel path: DELETE /users/{u}/events/{id}
 * (prefer hard delete for cancel in P1; optional cancel-with-comment later).
 *
 * Unit tests can inject a fetch stub via setGraphFetchImpl.
 */
import { createHash } from 'node:crypto';
import {
  assertCalendarRange,
  clampEventsPage,
  type OutlookPolicy,
  parseIsoDateTime,
  type RecipientDomainsPolicy,
  requireMailbox,
  SafetyError,
  validateCreateDraftArgs,
  validateCreateEventArgs,
  validateSendMailArgs,
  validateUpdateDraftArgs,
  validateUpdateEventArgs,
} from './policy.js';
import { recipientDomainViolation } from './recipients.js';
import type { TenantCreds } from './tenants.js';

export { SafetyError } from './policy.js';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const TOKEN_SKEW_MS = 60_000;

/** A path segment the WHATWG URL parser treats as . or .. (also %2e forms). */
function isDotSegment(seg: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(seg);
  } catch {
    decoded = seg;
  }
  return decoded === '.' || decoded === '..';
}

/**
 * The path part of a request target, read before URL parsing: new URL() and fetch both
 * resolve . and .. segments, so the check has to look at the original text.
 */
function rawPathname(target: string): string {
  const m = /^https?:\/\/[^/?#]*([^?#]*)/i.exec(target);
  return m ? (m[1] ?? '') : (target.split(/[?#]/, 1)[0] ?? '');
}

/** fetch resolves . and .. before sending; refuse those segments even after encoding. */
export function assertNoDotSegments(target: string): void {
  if (
    rawPathname(target)
      .split(/[\\/]/)
      .some((seg) => seg !== '' && isDotSegment(seg))
  ) {
    throw new SafetyError('refusing a Graph path with a . or .. segment; no Graph call was made');
  }
}

type CachedToken = { accessToken: string; expiresAtMs: number };

const tokenCache = new Map<string, CachedToken>();

/** Injectable fetch for tests. */
type FetchLike = typeof fetch;
let fetchImpl: FetchLike = globalThis.fetch.bind(globalThis);

export function setGraphFetchImpl(fn: FetchLike | null): void {
  fetchImpl = fn ?? globalThis.fetch.bind(globalThis);
}

/** Clear token cache (tests). */
export function clearTokenCache(): void {
  tokenCache.clear();
}

/**
 * Tenant, client AND a hash of the secret (never the secret itself): credentials are read
 * per request, so a rotated secret gets a fresh token at once, and a slug whose files copy
 * another tenant's ids with a wrong secret cannot ride that tenant's cached token.
 */
function cacheKey(creds: TenantCreds): string {
  const secretHash = createHash('sha256').update(creds.clientSecret).digest('hex').slice(0, 16);
  return `${creds.tenantId}::${creds.clientId}::${secretHash}`;
}

/**
 * Obtain an app-only access token via client_credentials.
 * Cached until exp-60s.
 * Alias: getToken
 */
export async function getToken(creds: TenantCreds): Promise<string> {
  return getAppToken(creds);
}

export async function getAppToken(creds: TenantCreds): Promise<string> {
  const key = cacheKey(creds);
  const now = Date.now();
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAtMs - TOKEN_SKEW_MS > now) {
    return hit.accessToken;
  }

  const url = `https://login.microsoftonline.com/${encodeURIComponent(creds.tenantId)}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // Never echo full body (may contain sensitive details)
    throw new Error(
      `Graph token request failed HTTP ${res.status}${text ? `: ${sanitizeErrorBody(text)}` : ''}`,
    );
  }

  const json = (await res.json()) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!json.access_token) {
    throw new Error('Graph token response missing access_token');
  }
  const expiresInSec =
    typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600;
  // Drop expired entries (e.g. the old secret's after a rotation) so the cache does not grow.
  for (const [k, v] of tokenCache) if (v.expiresAtMs <= now) tokenCache.delete(k);
  tokenCache.set(key, {
    accessToken: json.access_token,
    expiresAtMs: now + expiresInSec * 1000,
  });
  return json.access_token;
}

function sanitizeErrorBody(text: string): string {
  // Strip anything that looks like a secret/token or pre-authenticated upload URL query
  return text
    .replace(/client_secret=[^&\s"]+/gi, 'client_secret=[REDACTED]')
    .replace(/"access_token"\s*:\s*"[^"]+"/gi, '"access_token":"[REDACTED]"')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(tempauth|sig|token)=[^&\s"']+/gi, '$1=[REDACTED]')
    .replace(/https?:\/\/[^\s"'<>]+uploadSession[^\s"'<>]*/gi, '[REDACTED_UPLOAD_URL]')
    .slice(0, 300);
}

export type GraphFetchInit = RequestInit & {
  /** Max 429 retries (default 3). */
  maxRetries?: number;
};

/**
 * Teams chats and DMs stay private: no tool here reads /chats, and graphFetch refuses
 * any URL whose path has a chat/chats segment once percent-decoded (so separators
 * encoded into an id or a page token count too), before a token or network call.
 */
export function assertNoChatPath(url: string): void {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    throw new SafetyError('Graph URL is not valid');
  }
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(path);
    } catch {
      break;
    }
    if (next === path) break;
    path = next;
  }
  if (path.split(/[/\\]/).some((seg) => /^chats?(?:\(|$)/i.test(seg.trim()))) {
    throw new SafetyError(
      'refusing a Microsoft Graph chat path: Teams chats and DMs stay private (this server has no chat access)',
    );
  }
}

/**
 * Authenticated Graph fetch with 429 Retry-After (max 3 by default).
 * `path` is relative to /v1.0 (e.g. "/users") or absolute graph URL.
 */
export async function graphFetch(
  creds: TenantCreds,
  path: string,
  init: GraphFetchInit = {},
): Promise<Response> {
  const maxRetries = init.maxRetries ?? 3;
  const { maxRetries: _drop, ...reqInit } = init;
  assertNoDotSegments(path);
  const url =
    path.startsWith('http://') || path.startsWith('https://')
      ? path
      : `${GRAPH_BASE}${path.startsWith('/') ? path : `/${path}`}`;
  assertNoChatPath(url);

  let attempt = 0;
  while (true) {
    const token = await getAppToken(creds);
    const headers = new Headers(reqInit.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');

    const res = await fetchImpl(url, { ...reqInit, headers });

    if (res.status !== 429 || attempt >= maxRetries) {
      return res;
    }

    const ra = res.headers.get('Retry-After');
    let delayMs = 1000 * (attempt + 1);
    if (ra) {
      const sec = parseInt(ra, 10);
      if (!Number.isNaN(sec) && sec >= 0) {
        delayMs = sec * 1000;
      } else {
        const when = Date.parse(ra);
        if (!Number.isNaN(when)) delayMs = Math.max(0, when - Date.now());
      }
    }
    delayMs = Math.min(delayMs, 30_000);
    await new Promise((r) => setTimeout(r, delayMs));
    attempt += 1;
  }
}

async function graphJson<T>(creds: TenantCreds, path: string, init?: GraphFetchInit): Promise<T> {
  const res = await graphFetch(creds, path, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(
      `Graph ${init?.method ?? 'GET'} ${path} → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
    );
  }
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') ?? '';
  if (!ct.includes('json')) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

type ODataList<T> = { value?: T[]; '@odata.nextLink'?: string };

// ─── Types ───────────────────────────────────────────────────────────────────

export type GraphUser = {
  id?: string;
  displayName?: string;
  userPrincipalName?: string;
  mail?: string;
};

export type GraphCalendar = {
  id?: string;
  name?: string;
  color?: string;
  isDefaultCalendar?: boolean;
  canEdit?: boolean;
  owner?: { name?: string; address?: string };
};

export type GraphDateTimeTimeZone = {
  dateTime?: string;
  timeZone?: string;
};

export type GraphAttendee = {
  type?: string;
  status?: { response?: string; time?: string };
  emailAddress?: { name?: string; address?: string };
};

export type GraphEvent = {
  id?: string;
  subject?: string;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  start?: GraphDateTimeTimeZone;
  end?: GraphDateTimeTimeZone;
  location?: { displayName?: string };
  attendees?: GraphAttendee[];
  organizer?: { emailAddress?: { name?: string; address?: string } };
  isOnlineMeeting?: boolean;
  onlineMeeting?: { joinUrl?: string };
  webLink?: string;
  showAs?: string;
  isAllDay?: boolean;
  importance?: string;
};

function requireId(raw: string | undefined, name: string): string {
  const id = (raw ?? '').trim();
  if (!id) throw new SafetyError(`${name} is required`);
  // Graph event ids are base64-ish and may include '/', '+', '=', '_', '-'.
  // Path traversal only: reject '..' and absolute/relative path shapes, not bare '/'.
  if (id === '..' || id.includes('..') || id.startsWith('/') || id.includes('\\')) {
    throw new SafetyError(`${name} contains invalid characters`);
  }
  // Still block whitespace / control chars
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[\s\x00-\x1f]/.test(id)) {
    throw new SafetyError(`${name} contains invalid characters`);
  }
  return id;
}

function requireUser(raw: string | undefined): string {
  return requireMailbox(raw, 'user');
}

// ─── Read helpers ────────────────────────────────────────────────────────────

/**
 * Resolve users by UPN / displayName query.
 * Uses $filter for email-like queries and $search for free text (ConsistencyLevel: eventual).
 * Caps results at 25.
 */
export async function resolveUser(creds: TenantCreds, query: string): Promise<GraphUser[]> {
  const q = (query ?? '').trim();
  if (!q) throw new SafetyError('query is required to resolve a user');
  if (q.length > 320) throw new SafetyError('query exceeds 320 characters');

  // Prefer exact UPN / mail filter when it looks like an email
  if (q.includes('@')) {
    const escaped = q.replace(/'/g, "''");
    const filter = `userPrincipalName eq '${escaped}' or mail eq '${escaped}'`;
    const path =
      `/users?$filter=${encodeURIComponent(filter)}` +
      `&$select=id,displayName,userPrincipalName,mail&$top=10`;
    const data = await graphJson<ODataList<GraphUser>>(creds, path);
    return data.value ?? [];
  }

  // Free-text search (requires ConsistencyLevel: eventual)
  const escapedSearch = q.replace(/"/g, '');
  const path =
    `/users?$search=${encodeURIComponent(`"displayName:${escapedSearch}" OR "mail:${escapedSearch}" OR "userPrincipalName:${escapedSearch}"`)}` +
    `&$select=id,displayName,userPrincipalName,mail&$top=25`;
  const res = await graphFetch(creds, path, {
    headers: {
      ConsistencyLevel: 'eventual',
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Graph GET /users?$search → HTTP ${res.status}: ${sanitizeErrorBody(text)}`);
  }
  const data = (await res.json()) as ODataList<GraphUser>;
  return data.value ?? [];
}

/** Directory entry for outlook_list_mailboxes. */
export type GraphMailboxUser = GraphUser & {
  accountEnabled?: boolean;
  userType?: string;
  assignedLicenses?: unknown[];
};

/** Upper bound on directory mailboxes listed (one org's member mailboxes, paged by Graph at 999). */
export const MAX_DIRECTORY_MAILBOXES = 2000;

/**
 * Member users with a mail address: the mailboxes an org-wide Mail.Read app can reach. Guests
 * (userType Guest) are left out; shared mailboxes (disabled, unlicensed accounts) stay in and
 * are flagged by the caller. Needs User.Read.All (application). Pages up to MAX_DIRECTORY_MAILBOXES.
 */
export async function listDirectoryMailboxes(
  creds: TenantCreds,
): Promise<{ users: GraphMailboxUser[]; truncated: boolean }> {
  let path: string | undefined =
    '/users?$select=id,displayName,userPrincipalName,mail,accountEnabled,userType,assignedLicenses&$top=999';
  const users: GraphMailboxUser[] = [];
  while (path) {
    const page: ODataList<GraphMailboxUser> = await graphJson<ODataList<GraphMailboxUser>>(
      creds,
      path,
    );
    for (const u of page.value ?? []) {
      if (!u.mail || (u.userType ?? 'Member') !== 'Member') continue;
      users.push(u);
      if (users.length >= MAX_DIRECTORY_MAILBOXES) return { users, truncated: true };
    }
    const next = page['@odata.nextLink'];
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    path = next && next.startsWith(`${GRAPH_BASE}/users`) ? next : undefined;
  }
  users.sort((a, b) => (a.mail ?? '').localeCompare(b.mail ?? ''));
  return { users, truncated: false };
}

export async function listCalendars(creds: TenantCreds, user: string): Promise<GraphCalendar[]> {
  const u = requireUser(user);
  const path =
    `/users/${encodeURIComponent(u)}/calendars` +
    `?$select=id,name,color,isDefaultCalendar,canEdit,owner&$top=50`;
  const data = await graphJson<ODataList<GraphCalendar>>(creds, path);
  return data.value ?? [];
}

/**
 * Calendar view for a user over [start, end]. Enforces max range days and page cap.
 */
export async function calendarView(
  creds: TenantCreds,
  opts: {
    user: string;
    start: string;
    end: string;
    top?: number;
    maxRangeDays: number;
    maxPage: number;
  },
): Promise<{ events: GraphEvent[]; nextLink?: string }> {
  const u = requireUser(opts.user);
  const { start, end } = assertCalendarRange(opts.start, opts.end, opts.maxRangeDays);
  const top = clampEventsPage(opts.top, opts.maxPage);

  const params = new URLSearchParams();
  params.set('startDateTime', start);
  params.set('endDateTime', end);
  params.set('$top', String(top));
  params.set(
    '$select',
    'id,subject,bodyPreview,start,end,location,attendees,organizer,isOnlineMeeting,onlineMeeting,webLink,showAs,isAllDay,importance',
  );
  params.set('$orderby', 'start/dateTime');

  const path = `/users/${encodeURIComponent(u)}/calendar/calendarView?${params.toString()}`;
  const data = await graphJson<ODataList<GraphEvent>>(creds, path);
  return {
    events: data.value ?? [],
    nextLink: data['@odata.nextLink'],
  };
}

export async function getEvent(
  creds: TenantCreds,
  user: string,
  eventId: string,
): Promise<GraphEvent> {
  const u = requireUser(user);
  const id = requireId(eventId, 'eventId');
  return graphJson<GraphEvent>(
    creds,
    `/users/${encodeURIComponent(u)}/events/${encodeURIComponent(id)}` +
      `?$select=id,subject,body,bodyPreview,start,end,location,attendees,organizer,isOnlineMeeting,onlineMeeting,webLink,showAs,isAllDay,importance`,
  );
}

export type GraphScheduleItem = {
  status?: string;
  start?: GraphDateTimeTimeZone;
  end?: GraphDateTimeTimeZone;
  subject?: string;
  location?: string;
  isPrivate?: boolean;
};

export type GraphScheduleInformation = {
  scheduleId?: string;
  availabilityView?: string;
  scheduleItems?: GraphScheduleItem[];
  workingHours?: {
    daysOfWeek?: string[];
    startTime?: string;
    endTime?: string;
    timeZone?: { name?: string };
  };
  error?: { message?: string; responseCode?: string };
};

/**
 * dateTimeTimeZone for a request: an ISO value with Z or an offset is an instant
 * (sent as UTC wall clock); one without is wall-clock time in `timeZone`.
 */
function toGraphDateTime(iso: string, timeZone: string): GraphDateTimeTimeZone {
  const s = iso.trim();
  if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(s)) {
    return {
      dateTime: parseIsoDateTime(s, 'time').toISOString().replace(/Z$/, ''),
      timeZone: 'UTC',
    };
  }
  return { dateTime: s, timeZone };
}

/**
 * Free/busy for people, distribution lists or rooms (Calendars.ReadBasic):
 *   POST /users/{u}/calendar/getSchedule { schedules, startTime, endTime, availabilityViewInterval }
 * Prefer: outlook.timezone makes the returned times use `timeZone` (Graph default is UTC).
 */
export async function getSchedule(
  creds: TenantCreds,
  opts: {
    user: string;
    schedules: string[];
    start: string;
    end: string;
    timeZone?: string;
    intervalMinutes?: number;
    maxRangeDays: number;
    maxSchedules: number;
  },
): Promise<GraphScheduleInformation[]> {
  const u = requireUser(opts.user);
  if (!Array.isArray(opts.schedules))
    throw new SafetyError('schedules must be an array of email addresses');
  const schedules = opts.schedules.map((x) => String(x ?? '').trim()).filter(Boolean);
  if (schedules.length === 0)
    throw new SafetyError('schedules is required (at least one email address)');
  if (schedules.length > opts.maxSchedules) {
    throw new SafetyError(
      `schedules count ${schedules.length} exceeds OUTLOOK_MAX_ATTENDEES (${opts.maxSchedules})`,
    );
  }
  for (const a of schedules) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    if (!a.includes('@') || /[\s\x00-\x1f]/.test(a) || a.length > 320) {
      throw new SafetyError(`schedules entry is not an email address: '${a.slice(0, 120)}'`);
    }
  }
  const { start, end } = assertCalendarRange(opts.start, opts.end, opts.maxRangeDays);
  const timeZone = (opts.timeZone ?? '').trim() || 'UTC';
  if (timeZone.length > 100 || /["\r\n]/.test(timeZone))
    throw new SafetyError('time_zone is not valid');
  const interval = opts.intervalMinutes ?? 30;
  if (!Number.isInteger(interval) || interval < 5 || interval > 1440) {
    throw new SafetyError('interval_minutes must be an integer between 5 and 1440');
  }
  const data = await graphJson<ODataList<GraphScheduleInformation>>(
    creds,
    `/users/${encodeURIComponent(u)}/calendar/getSchedule`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: `outlook.timezone="${timeZone}"` },
      body: JSON.stringify({
        schedules,
        startTime: toGraphDateTime(start, timeZone),
        endTime: toGraphDateTime(end, timeZone),
        availabilityViewInterval: interval,
      }),
    },
  );
  return data.value ?? [];
}

// ─── Write helpers ───────────────────────────────────────────────────────────

function buildAttendees(emails: string[]): GraphAttendee[] {
  return emails.map((address) => ({
    type: 'required',
    emailAddress: { address },
  }));
}

function eventBodyFromValidated(v: {
  subject: string;
  start: string;
  end: string;
  timeZone: string;
  body?: string;
  bodyContentType: 'text' | 'html';
  location?: string;
  attendees: string[];
  isOnlineMeeting: boolean;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    subject: v.subject,
    start: { dateTime: stripZuluHint(v.start), timeZone: v.timeZone },
    end: { dateTime: stripZuluHint(v.end), timeZone: v.timeZone },
  };
  if (v.body != null) {
    body.body = { contentType: v.bodyContentType, content: v.body };
  }
  if (v.location) {
    body.location = { displayName: v.location };
  }
  if (v.attendees.length > 0) {
    body.attendees = buildAttendees(v.attendees);
  }
  if (v.isOnlineMeeting) {
    body.isOnlineMeeting = true;
    body.onlineMeetingProvider = 'teamsForBusiness';
  }
  return body;
}

/**
 * Graph dateTimeTimeZone.dateTime is typically without trailing Z when timeZone is set.
 * Accept caller ISO (with or without Z) and strip trailing Z for the dateTime field.
 */
function stripZuluHint(iso: string): string {
  const s = iso.trim();
  // Keep wall-clock portion; if ends with Z, drop it (timeZone carries offset intent)
  if (s.endsWith('Z') || s.endsWith('z')) return s.slice(0, -1);
  // Also strip numeric offsets like +00:00 / -05:00 for dateTime field
  const m = s.match(/^(.+?)([+-]\d{2}:\d{2})$/);
  if (m) return m[1];
  return s;
}

export async function createEvent(
  creds: TenantCreds,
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
): Promise<GraphEvent> {
  const v = validateCreateEventArgs(args, policy);
  const body = eventBodyFromValidated(v);
  const created = await graphJson<GraphEvent>(
    creds,
    `/users/${encodeURIComponent(v.user)}/events`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  // Graph sometimes omits onlineMeeting.joinUrl on the create response and fills it on a read.
  if (v.isOnlineMeeting && !created?.onlineMeeting?.joinUrl && created?.id) {
    try {
      const id = requireId(created.id, 'eventId');
      const full = await graphJson<GraphEvent>(
        creds,
        `/users/${encodeURIComponent(v.user)}/events/${encodeURIComponent(id)}?$select=id,isOnlineMeeting,onlineMeeting`,
      );
      if (full?.onlineMeeting?.joinUrl) {
        return {
          ...created,
          isOnlineMeeting: full.isOnlineMeeting ?? true,
          onlineMeeting: full.onlineMeeting,
        };
      }
    } catch {
      // The event was created. Return it without a join URL rather than failing the create.
    }
  }
  return created;
}

export async function updateEvent(
  creds: TenantCreds,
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
): Promise<void> {
  const { user, eventId, patch } = validateUpdateEventArgs(args, policy);
  const body: Record<string, unknown> = {};

  if (patch.subject != null) body.subject = patch.subject;

  // start/end need timeZone when either is present
  if (patch.start != null || patch.end != null) {
    const tz = patch.timeZone ?? 'UTC';
    if (patch.start != null) {
      body.start = { dateTime: stripZuluHint(patch.start), timeZone: tz };
    }
    if (patch.end != null) {
      body.end = { dateTime: stripZuluHint(patch.end), timeZone: tz };
    }
  } else if (patch.timeZone != null) {
    // timeZone-only patch is unusual; require start/end — skip bare tz
    throw new SafetyError(
      'timeZone alone is not sufficient; provide start and/or end with timeZone',
    );
  }

  if (patch.body != null) {
    body.body = {
      contentType: patch.bodyContentType ?? 'text',
      content: patch.body,
    };
  }
  if (patch.location != null) {
    body.location = { displayName: patch.location };
  }
  if (patch.attendees != null) {
    body.attendees = buildAttendees(patch.attendees);
  }
  if (patch.isOnlineMeeting != null) {
    body.isOnlineMeeting = patch.isOnlineMeeting;
    if (patch.isOnlineMeeting) {
      body.onlineMeetingProvider = 'teamsForBusiness';
    }
  }

  if (policy.allowedRecipientDomains != null) {
    await assertExistingAttendeesAllowed(creds, user, eventId, policy.allowedRecipientDomains);
  }

  await graphJson<void>(
    creds,
    `/users/${encodeURIComponent(user)}/events/${encodeURIComponent(eventId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

/**
 * Tenant recipient-domain guard for update_event: Exchange sends an update to every
 * attendee already on the event, so patching one that has attendees outside the
 * allowed domains would mail agent-written content (subject, body) outside. Refused
 * before the PATCH; the message names the outside domains only, never addresses.
 */
async function assertExistingAttendeesAllowed(
  creds: TenantCreds,
  user: string,
  eventId: string,
  allowed: readonly string[],
): Promise<void> {
  const ev = await graphJson<GraphEvent>(
    creds,
    `/users/${encodeURIComponent(user)}/events/${encodeURIComponent(eventId)}?$select=id,attendees`,
  );
  const outside = outsideAttendeeDomains(ev, allowed);
  if (outside.length > 0) {
    throw new SafetyError(
      `event already has attendees outside the tenant's allowed recipient domains (${outside.join(',')}); ` +
        'updating it would notify them — refusing update_event (fail closed)',
    );
  }
}

/** Outside domains already on an event, sorted. Names domains only, never addresses. */
function outsideAttendeeDomains(ev: GraphEvent | undefined, allowed: readonly string[]): string[] {
  const outside = new Set<string>();
  for (const a of ev?.attendees ?? []) {
    const addr = a.emailAddress?.address ?? '';
    if (recipientDomainViolation(addr, allowed) == null) continue;
    const at = addr.lastIndexOf('@');
    outside.add(at >= 0 ? addr.slice(at + 1).toLowerCase() : '(unparseable address)');
  }
  return [...outside].sort();
}

/**
 * Cancel / remove an event.
 *
 * P1 path: DELETE /users/{u}/events/{id}
 * Graph's cancel action (POST .../cancel with comment) is deferred; hard delete
 * is reliable under app-only and matches probe cleanup needs.
 *
 * When allowedRecipientDomains is set (including an empty list), the attendees
 * already on the event are checked first: a delete notifies them. A 404 on that
 * read means the event is already gone.
 */
export async function cancelEvent(
  creds: TenantCreds,
  opts: { user: string; eventId: string },
  policy: RecipientDomainsPolicy = {},
): Promise<void> {
  const u = requireUser(opts.user);
  const id = requireId(opts.eventId, 'eventId');
  if (policy.allowedRecipientDomains != null) {
    const res = await graphFetch(
      creds,
      `/users/${encodeURIComponent(u)}/events/${encodeURIComponent(id)}?$select=id,attendees`,
    );
    if (res.status === 404) return;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `Graph GET /users/{u}/events/{id} → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
      );
    }
    const ev = (await res.json()) as GraphEvent;
    const outside = outsideAttendeeDomains(ev, policy.allowedRecipientDomains);
    if (outside.length > 0) {
      throw new SafetyError(
        `event already has attendees outside the tenant's allowed recipient domains (${outside.join(',')}); ` +
          'cancelling it would notify them — refusing cancel_event (fail closed)',
      );
    }
  }
  const res = await graphFetch(
    creds,
    `/users/${encodeURIComponent(u)}/events/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  if (res.ok || res.status === 204 || res.status === 404) {
    // 404 = already gone — treat as success for cancel idempotency
    return;
  }
  const text = await res.text().catch(() => '');
  throw new Error(
    `Graph DELETE /users/{u}/events/{id} → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
  );
}

// ─── Mail read (Mail.Read; tenant policy mailRead) ───────────────────────────

export type GraphRecipient = { emailAddress?: { name?: string; address?: string } };

export type GraphMessage = {
  id?: string;
  subject?: string;
  from?: GraphRecipient;
  sender?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  receivedDateTime?: string;
  conversationId?: string;
  internetMessageId?: string;
  hasAttachments?: boolean;
  isRead?: boolean;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  webLink?: string;
  parentFolderId?: string;
};

export type GraphAttachment = {
  '@odata.type'?: string;
  id?: string;
  name?: string;
  contentType?: string;
  size?: number;
  isInline?: boolean;
  lastModifiedDateTime?: string;
};

const MESSAGE_LIST_SELECT =
  'id,subject,from,toRecipients,receivedDateTime,hasAttachments,isRead,conversationId,internetMessageId,bodyPreview,parentFolderId';
const MESSAGE_GET_SELECT =
  'id,subject,from,sender,toRecipients,ccRecipients,receivedDateTime,conversationId,internetMessageId,hasAttachments,body,webLink,parentFolderId';
const ATTACHMENT_SELECT = 'id,name,contentType,size,isInline,lastModifiedDateTime';
/** A users/{x} or mailFolders/{x} segment, plain or OData key form ('x'; quotes doubled). */
const PAGE_SEG = "(?:/([^/]+)|\\('((?:[^/']|'')+)'\\))";
const MAIL_PAGE_PATH_RE = new RegExp(
  `^/v1\\.0/users${PAGE_SEG}(?:/mailFolders${PAGE_SEG})?/messages$`,
);
/** Query options a message-list nextLink may carry; anything else ($expand, ...) is refused. */
const PAGE_QUERY_KEYS = [
  '$select',
  '$top',
  '$skip',
  '$skiptoken',
  '$filter',
  '$orderby',
  '$search',
  '$count',
];

function pageSegment(plain: string | undefined, quoted: string | undefined, what: string): string {
  let v: string;
  try {
    v = decodeURIComponent(plain ?? quoted ?? '');
  } catch {
    throw new SafetyError(`page_token ${what} is not valid percent-encoding`);
  }
  if (quoted != null) v = v.replace(/''/g, "'");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (!v || /[/\\\s\x00-\x1f]/.test(v))
    throw new SafetyError(`page_token ${what} contains invalid characters`);
  return v;
}

/**
 * A page token is the @odata.nextLink of a previous list/search call. It is checked
 * before any network call and the request is rebuilt from it (graphFetch would send
 * the bearer token to an absolute URL as given):
 * - an https Graph v1.0 message-list URL: no other host, path, userinfo or port;
 * - for the SAME mailbox as the `user` argument (what the gateway and the audit see),
 *   compared case-insensitively after decoding, so an encoded separator cannot pass;
 * - only paging/query options ($skip, $skiptoken, $filter, ...; $expand and anything
 *   else refused), $select forced to the list fields and $top clamped to maxPage, so a
 *   crafted token cannot pull bodies or attachments or exceed OUTLOOK_MAX_MESSAGES_PAGE.
 */
export function parseMailPageLink(
  raw: string,
  opts: { user: string; maxPage: number },
): { url: string; folder?: string } {
  const link = (raw ?? '').trim();
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    throw new SafetyError(
      'page_token is not a URL (pass the nextPageToken from a previous call unchanged)',
    );
  }
  if (
    u.protocol !== 'https:' ||
    u.hostname !== 'graph.microsoft.com' ||
    u.port !== '' ||
    u.username ||
    u.password
  ) {
    throw new SafetyError(
      'page_token must be a https://graph.microsoft.com nextPageToken from a previous call',
    );
  }
  const m = MAIL_PAGE_PATH_RE.exec(u.pathname);
  if (!m) {
    throw new SafetyError('page_token must be a message-list nextPageToken from a previous call');
  }
  const mailbox = pageSegment(m[1], m[2], 'mailbox');
  if (mailbox.toLowerCase() !== opts.user.toLowerCase()) {
    throw new SafetyError(
      `page_token is for mailbox '${mailbox.slice(0, 120)}', not '${opts.user}': pass the same user as the call that returned it`,
    );
  }
  const folder = m[3] != null || m[4] != null ? pageSegment(m[3], m[4], 'folder') : undefined;
  const params = new URLSearchParams();
  for (const [k, v] of u.searchParams) {
    if (!PAGE_QUERY_KEYS.includes(k)) {
      throw new SafetyError(
        `page_token query option '${k.slice(0, 40)}' is not allowed (only ${PAGE_QUERY_KEYS.join(', ')})`,
      );
    }
    if (params.has(k)) throw new SafetyError(`page_token repeats query option '${k}'`);
    params.set(k, v);
  }
  params.set('$select', MESSAGE_LIST_SELECT);
  const max = Math.max(1, opts.maxPage);
  const top = Number(params.get('$top') ?? '');
  params.set('$top', String(Number.isInteger(top) && top >= 1 && top <= max ? top : max));
  const path = `/users/${encodeURIComponent(opts.user)}${folder != null ? `/mailFolders/${encodeURIComponent(folder)}` : ''}/messages`;
  return { url: `${GRAPH_BASE}${path}?${params.toString()}`, folder };
}

/** The rebuilt request URL for a page token (see parseMailPageLink). */
export function assertMailPageLink(raw: string, opts: { user: string; maxPage: number }): string {
  return parseMailPageLink(raw, opts).url;
}

/** Well-known folders the mail tools take by name; any other name (conversationhistory, recoverableitems*, msgfolderroot, ...) is refused. */
export const MAIL_FOLDER_NAMES = [
  'inbox',
  'sentitems',
  'drafts',
  'archive',
  'deleteditems',
  'junkemail',
] as const;
const MAX_FOLDER_DEPTH = 16;
const FOLDER_REFUSAL_NOTE = 'chat history, hidden and recoverable folders are never read';

type GraphMailFolder = { id?: string; isHidden?: boolean; parentFolderId?: string };

/**
 * Chats stay private through the mail API too: Conversation History (Skype and older
 * Teams IM history) and everything below it, hidden folders and anything outside the
 * visible tree under msgfolderroot (Recoverable Items, ...) are never listed or read.
 * A folder id passes only if walking parentFolderId up from it reaches msgfolderroot
 * without meeting a hidden folder or Conversation History. One guard per tool call
 * (verdicts are cached for that call only).
 */
export class MailFolderGuard {
  private readonly verdicts = new Map<string, string | null>();
  private anchors?: Promise<{ root: string; conversationHistory: string | null }>;
  private readonly base: string;

  constructor(
    private readonly creds: TenantCreds,
    user: string,
  ) {
    this.base = `/users/${encodeURIComponent(user)}/mailFolders`;
  }

  /** Why a folder argument (a well-known name or a folder id) is refused, or null. */
  async folderArg(folder: string): Promise<string | null> {
    if (/^[A-Za-z]{1,40}$/.test(folder)) {
      return (MAIL_FOLDER_NAMES as readonly string[]).includes(folder.toLowerCase())
        ? null
        : `folder '${folder}' is not one of ${MAIL_FOLDER_NAMES.join(', ')} or a visible folder id`;
    }
    return this.folderId(folder);
  }

  /** Why a folder id (e.g. a message's parentFolderId) is refused, or null. */
  async folderId(id: string): Promise<string | null> {
    const { root, conversationHistory } = await this.anchorIds();
    const seen: string[] = [];
    let verdict: string | null | undefined;
    let cur: string | undefined = id;
    for (let depth = 0; verdict === undefined; depth++) {
      if (!cur || depth >= MAX_FOLDER_DEPTH) {
        verdict = "the folder is outside the mailbox's visible folder tree";
        break;
      }
      const cached = this.verdicts.get(cur);
      if (cached !== undefined) {
        verdict = cached;
        break;
      }
      seen.push(cur);
      if (cur === root) {
        verdict = null;
        break;
      }
      const f: GraphMailFolder | undefined = await graphJson<GraphMailFolder>(
        this.creds,
        `${this.base}/${encodeURIComponent(cur)}?$select=id,isHidden,parentFolderId`,
      );
      if (f?.id) seen.push(f.id);
      if (f?.id != null && f.id === root) verdict = null;
      else if (f?.id != null && f.id === conversationHistory)
        verdict = 'the folder is Conversation History or below it (chat and IM history)';
      else if (f?.isHidden === true) verdict = 'the folder is hidden or below a hidden folder';
      else cur = f?.parentFolderId;
    }
    for (const s of seen) this.verdicts.set(s, verdict);
    return verdict;
  }

  private anchorIds(): Promise<{ root: string; conversationHistory: string | null }> {
    this.anchors ??= (async () => {
      const root = await graphJson<GraphMailFolder>(
        this.creds,
        `${this.base}/msgfolderroot?$select=id`,
      );
      if (!root?.id)
        throw new Error('Graph returned no id for the mailbox root folder (msgfolderroot)');
      // A mailbox without Conversation History answers 404: nothing to exclude.
      const res = await graphFetch(this.creds, `${this.base}/conversationhistory?$select=id`);
      if (res.status === 404) return { root: root.id, conversationHistory: null };
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          `Graph GET /users/{u}/mailFolders/conversationhistory → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
        );
      }
      const convo = (await res.json()) as GraphMailFolder;
      return { root: root.id, conversationHistory: convo?.id ?? null };
    })();
    return this.anchors;
  }
}

async function assertFolderArg(
  guard: MailFolderGuard,
  folder: string,
  action: string,
): Promise<void> {
  const why = await guard.folderArg(folder);
  if (why) throw new SafetyError(`${why}; refusing ${action} (${FOLDER_REFUSAL_NOTE})`);
}

async function assertMessageFolder(
  guard: MailFolderGuard,
  m: GraphMessage | undefined,
  action: string,
): Promise<void> {
  const why = m?.parentFolderId
    ? await guard.folderId(m.parentFolderId)
    : 'Graph returned no parentFolderId for the message';
  if (why)
    throw new SafetyError(`message refused: ${why}; refusing ${action} (${FOLDER_REFUSAL_NOTE})`);
}

/** The message's folder must pass the guard before its attachments are listed or read. */
async function assertAttachmentMessage(
  creds: TenantCreds,
  u: string,
  id: string,
  action: string,
): Promise<void> {
  const m = await graphJson<GraphMessage>(
    creds,
    `/users/${encodeURIComponent(u)}/messages/${encodeURIComponent(id)}?$select=id,parentFolderId`,
  );
  await assertMessageFolder(new MailFolderGuard(creds, u), m, action);
}

/**
 * List messages in a mail folder, newest first:
 *   GET /users/{u}/mailFolders/{folder}/messages?$select&$top&$orderby=receivedDateTime desc[&$filter=receivedDateTime ge since]
 * folder: one of MAIL_FOLDER_NAMES or a visible folder id (MailFolderGuard); default inbox.
 */
export async function listMessages(
  creds: TenantCreds,
  opts: {
    user: string;
    folder?: string;
    top?: number;
    since?: string;
    before?: string;
    pageToken?: string;
    maxPage: number;
  },
): Promise<{ messages: GraphMessage[]; nextLink?: string }> {
  const u = requireUser(opts.user);
  const guard = new MailFolderGuard(creds, u);
  let path: string;
  if (opts.pageToken) {
    const page = parseMailPageLink(opts.pageToken, { user: u, maxPage: opts.maxPage });
    // A token may name any mailFolders/{x}: the same folder rule applies.
    if (page.folder != null) await assertFolderArg(guard, page.folder, 'list_messages');
    path = page.url;
  } else {
    const folder = requireId(opts.folder ?? 'inbox', 'folder');
    await assertFolderArg(guard, folder, 'list_messages');
    const params = new URLSearchParams();
    params.set('$select', MESSAGE_LIST_SELECT);
    params.set('$top', String(clampEventsPage(opts.top, opts.maxPage)));
    // $orderby properties must also appear first in $filter when both are set.
    const range: string[] = [];
    if (opts.since != null && opts.since !== '')
      range.push(`receivedDateTime ge ${parseIsoDateTime(opts.since, 'since').toISOString()}`);
    // before: exclusive upper bound, so a backfill can walk history in date windows (oldest first).
    if (opts.before != null && opts.before !== '')
      range.push(`receivedDateTime lt ${parseIsoDateTime(opts.before, 'before').toISOString()}`);
    if (range.length) params.set('$filter', range.join(' and '));
    params.set('$orderby', 'receivedDateTime desc');
    path = `/users/${encodeURIComponent(u)}/mailFolders/${encodeURIComponent(folder)}/messages?${params.toString()}`;
  }
  const data = await graphJson<ODataList<GraphMessage>>(creds, path);
  return { messages: data.value ?? [], nextLink: data['@odata.nextLink'] };
}

/**
 * Search a mailbox (KQL, e.g. `from:alice subject:invoice`):
 *   GET /users/{u}/messages?$search="<query>"  (ConsistencyLevel: eventual)
 * $search results come in relevance order and cannot be combined with $orderby.
 * The search spans every folder: results whose parentFolderId fails MailFolderGuard
 * are dropped and counted in `omitted`.
 */
export async function searchMessages(
  creds: TenantCreds,
  opts: { user: string; query: string; top?: number; pageToken?: string; maxPage: number },
): Promise<{ messages: GraphMessage[]; nextLink?: string; omitted: number }> {
  const u = requireUser(opts.user);
  let path: string;
  if (opts.pageToken) {
    path = assertMailPageLink(opts.pageToken, { user: u, maxPage: opts.maxPage });
  } else {
    // The query is wrapped in double quotes: drop quotes and backslashes rather than escape them.
    const q = (opts.query ?? '').replace(/["\\]/g, ' ').trim();
    if (!q) throw new SafetyError('query is required to search messages');
    if (q.length > 256) throw new SafetyError('query exceeds 256 characters');
    const params = new URLSearchParams();
    params.set('$search', `"${q}"`);
    params.set('$select', MESSAGE_LIST_SELECT);
    params.set('$top', String(clampEventsPage(opts.top, opts.maxPage)));
    path = `/users/${encodeURIComponent(u)}/messages?${params.toString()}`;
  }
  const data = await graphJson<ODataList<GraphMessage>>(creds, path, {
    headers: { ConsistencyLevel: 'eventual' },
  });
  const guard = new MailFolderGuard(creds, u);
  const messages: GraphMessage[] = [];
  let omitted = 0;
  for (const m of data.value ?? []) {
    if (m.parentFolderId && (await guard.folderId(m.parentFolderId)) == null) messages.push(m);
    else omitted += 1;
  }
  return { messages, nextLink: data['@odata.nextLink'], omitted };
}

/**
 * GET /users/{u}/messages/{id} with the body as plain text (Prefer: outlook.body-content-type="text").
 * Refused (content never returned) when the message's folder fails MailFolderGuard.
 */
export async function getMessage(
  creds: TenantCreds,
  user: string,
  messageId: string,
): Promise<GraphMessage> {
  const u = requireUser(user);
  const id = requireId(messageId, 'message_id');
  const m = await graphJson<GraphMessage>(
    creds,
    `/users/${encodeURIComponent(u)}/messages/${encodeURIComponent(id)}?$select=${MESSAGE_GET_SELECT}`,
    { headers: { Prefer: 'outlook.body-content-type="text"' } },
  );
  await assertMessageFolder(new MailFolderGuard(creds, u), m, 'get_message');
  return m;
}

/** Attachment metadata only: GET /users/{u}/messages/{id}/attachments?$select=... (no content bytes; message folder checked first). */
export async function listAttachments(
  creds: TenantCreds,
  user: string,
  messageId: string,
): Promise<GraphAttachment[]> {
  const u = requireUser(user);
  const id = requireId(messageId, 'message_id');
  await assertAttachmentMessage(creds, u, id, 'list_attachments');
  const data = await graphJson<ODataList<GraphAttachment>>(
    creds,
    `/users/${encodeURIComponent(u)}/messages/${encodeURIComponent(id)}/attachments?$select=${ATTACHMENT_SELECT}`,
  );
  return data.value ?? [];
}

export type AttachmentKind = 'file' | 'item' | 'reference' | 'unknown';

/** Content types returned as UTF-8 text (when they decode as UTF-8); everything else goes out as base64. */
export function isTextContentType(ct: string | undefined): boolean {
  const c = (ct ?? '').toLowerCase();
  return /^text\//.test(c) || /[/+](json|xml|csv)\b/.test(c);
}

export function attachmentKind(a: GraphAttachment): AttachmentKind {
  const t = (a['@odata.type'] ?? '').toLowerCase();
  if (t.endsWith('fileattachment')) return 'file';
  if (t.endsWith('itemattachment')) return 'item';
  if (t.endsWith('referenceattachment')) return 'reference';
  return 'unknown';
}

export class UnsupportedAttachmentKindError extends SafetyError {
  constructor(kind: AttachmentKind) {
    super(
      `attachment kind '${kind}' is not supported for SharePoint transfer (only file attachments can be saved)`,
    );
    this.name = 'UnsupportedAttachmentKindError';
  }
}

async function fetchAttachmentMeta(
  creds: TenantCreds,
  opts: { user: string; messageId: string; attachmentId: string },
): Promise<{ base: string; meta: GraphAttachment; kind: AttachmentKind }> {
  const u = requireUser(opts.user);
  const mid = requireId(opts.messageId, 'message_id');
  const aid = requireId(opts.attachmentId, 'attachment_id');
  await assertAttachmentMessage(creds, u, mid, 'get_attachment');
  const base = `/users/${encodeURIComponent(u)}/messages/${encodeURIComponent(mid)}/attachments/${encodeURIComponent(aid)}`;
  const meta = await graphJson<GraphAttachment>(creds, `${base}?$select=${ATTACHMENT_SELECT}`);
  return { base, meta, kind: attachmentKind(meta) };
}

/**
 * Fetch attachment metadata for server-side transfer (message folder checked first).
 * Refuses non-file attachments (item, reference, unknown) with UnsupportedAttachmentKindError.
 */
export async function getAttachmentMeta(
  creds: TenantCreds,
  opts: { user: string; messageId: string; attachmentId: string },
): Promise<{ meta: GraphAttachment; kind: 'file' }> {
  const { meta, kind } = await fetchAttachmentMeta(creds, opts);
  if (kind !== 'file') throw new UnsupportedAttachmentKindError(kind);
  return { meta, kind };
}

/**
 * Open a streaming download of a file attachment (GET .../attachments/{id}/$value)
 * with no connector-defined size cap. Message folder and file attachment kind are checked first.
 */
export async function openAttachmentStream(
  creds: TenantCreds,
  opts: { user: string; messageId: string; attachmentId: string },
): Promise<{
  meta: GraphAttachment;
  kind: 'file';
  contentLength: number | null;
  metaSize: number | null;
  body: ReadableStream<Uint8Array>;
}> {
  const { base, meta, kind } = await fetchAttachmentMeta(creds, opts);
  if (kind !== 'file') throw new UnsupportedAttachmentKindError(kind);
  const res = await graphFetch(creds, `${base}/$value`, { headers: { Accept: '*/*' } });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(
      `Graph GET /users/{u}/messages/{id}/attachments/{id}/$value → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
    );
  }
  if (!res.body) {
    throw new Error('Graph attachment $value response had no body stream');
  }
  const rawLen = res.headers.get('content-length');
  const parsedLen = rawLen != null && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : NaN;
  const contentLength = Number.isSafeInteger(parsedLen) && parsedLen >= 0 ? parsedLen : null;
  const metaSize =
    typeof meta.size === 'number' && Number.isSafeInteger(meta.size) && meta.size >= 0
      ? meta.size
      : null;
  return { meta, kind, contentLength, metaSize, body: res.body };
}

/**
 * One attachment (message folder checked first): metadata, then the raw bytes
 * (GET .../attachments/{id}/$value) only for a file attachment no larger than
 * maxBytes, or maxBinaryBytes for a non-text type (it would go out as base64).
 * Otherwise `omitted` says why and nothing is downloaded.
 */
export async function getAttachment(
  creds: TenantCreds,
  opts: {
    user: string;
    messageId: string;
    attachmentId: string;
    maxBytes: number;
    maxBinaryBytes?: number;
  },
): Promise<{ meta: GraphAttachment; kind: AttachmentKind; content?: Buffer; omitted?: string }> {
  const { base, meta, kind } = await fetchAttachmentMeta(creds, opts);
  if (kind !== 'file') {
    return { meta, kind, omitted: `${kind} attachments are returned as metadata only` };
  }
  const size = typeof meta.size === 'number' ? meta.size : Number.POSITIVE_INFINITY;
  if (size > opts.maxBytes) {
    return {
      meta,
      kind,
      omitted: `size ${Number.isFinite(size) ? size : 'unknown'} exceeds OUTLOOK_MAX_ATTACHMENT_BYTES (${opts.maxBytes})`,
    };
  }
  if (
    opts.maxBinaryBytes != null &&
    !isTextContentType(meta.contentType) &&
    size > opts.maxBinaryBytes
  ) {
    return {
      meta,
      kind,
      omitted: `binary size ${size} exceeds OUTLOOK_MAX_ATTACHMENT_BASE64_BYTES (${opts.maxBinaryBytes}); only text attachments are returned above that size`,
    };
  }
  const res = await graphFetch(creds, `${base}/$value`, { headers: { Accept: '*/*' } });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(
      `Graph GET /users/{u}/messages/{id}/attachments/{id}/$value → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
    );
  }
  const content = Buffer.from(await res.arrayBuffer());
  if (content.byteLength > opts.maxBytes) {
    return {
      meta,
      kind,
      omitted: `content ${content.byteLength} bytes exceeds OUTLOOK_MAX_ATTACHMENT_BYTES (${opts.maxBytes})`,
    };
  }
  return { meta, kind, content };
}

// ─── Mail send ───────────────────────────────────────────────────────────────

function mailRecipients(addresses: string[]): { emailAddress: { address: string } }[] {
  return addresses.map((address) => ({ emailAddress: { address } }));
}

/**
 * Send mail via Graph:
 *   POST /users/{fromUpn}/sendMail
 *   { message: { subject, body, toRecipients, ... }, saveToSentItems }
 * → 202 Accepted (no body typically)
 *
 * Policy: caller must already gate OUTLOOK_MAIL_WRITES_ENABLED + non-empty allowlist.
 * This helper still validates from ∈ allowlist and caps (fail closed).
 * Does not implement draft/reply.
 */
export async function sendMail(
  creds: TenantCreds,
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
): Promise<{ status: number; from: string; to: string[]; subject: string }> {
  const v = validateSendMailArgs(args, policy);

  const message: Record<string, unknown> = {
    subject: v.subject,
    body: {
      contentType: v.bodyContentType,
      content: v.body,
    },
    toRecipients: mailRecipients(v.to),
  };
  if (v.cc.length > 0) message.ccRecipients = mailRecipients(v.cc);
  if (v.bcc.length > 0) message.bccRecipients = mailRecipients(v.bcc);

  const payload = {
    message,
    saveToSentItems: v.saveToSentItems,
  };

  const path = `/users/${encodeURIComponent(v.from)}/sendMail`;
  const res = await graphFetch(creds, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  // Graph sendMail returns 202 Accepted with empty body on success
  if (res.status === 202 || res.status === 200 || res.status === 204) {
    return {
      status: res.status,
      from: v.from,
      to: v.to,
      subject: v.subject,
    };
  }

  const text = await res.text().catch(() => '');
  // Avoid echoing full mail body from error payloads
  throw new Error(
    `Graph POST /users/{from}/sendMail → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
  );
}

/**
 * Create a draft (Mail.ReadWrite): POST /users/{u}/messages → 201, saved in the
 * mailbox's Drafts folder. This server has no tool that sends a draft.
 */
export async function createDraft(
  creds: TenantCreds,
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
): Promise<{ id?: string; webLink?: string; user: string; to: string[]; subject: string }> {
  const v = validateCreateDraftArgs(args, policy);
  const message: Record<string, unknown> = {
    subject: v.subject,
    body: { contentType: v.bodyContentType, content: v.body },
  };
  if (v.to.length > 0) message.toRecipients = mailRecipients(v.to);
  if (v.cc.length > 0) message.ccRecipients = mailRecipients(v.cc);
  if (v.bcc.length > 0) message.bccRecipients = mailRecipients(v.bcc);
  const created = await graphJson<{ id?: string; webLink?: string }>(
    creds,
    `/users/${encodeURIComponent(v.user)}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
    },
  );
  return { id: created?.id, webLink: created?.webLink, user: v.user, to: v.to, subject: v.subject };
}

/**
 * Update a draft (Mail.ReadWrite): GET /users/{u}/messages/{id}?$select=id,isDraft first and refuse
 * anything that is not a draft (a received or sent message is never edited), then
 * PATCH /users/{u}/messages/{id} with only the given fields. Never calls a send, reply or forward
 * endpoint: this server has no tool that sends a draft.
 */
export async function updateDraft(
  creds: TenantCreds,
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
): Promise<{ id?: string; webLink?: string; user: string; changed: string[] }> {
  const v = validateUpdateDraftArgs(args, policy);
  const path = `/users/${encodeURIComponent(v.user)}/messages/${encodeURIComponent(v.messageId)}`;
  const current = await graphJson<{ id?: string; isDraft?: boolean }>(
    creds,
    `${path}?$select=id,isDraft`,
  );
  if (current?.isDraft !== true) {
    throw new SafetyError(
      'message_id is not a draft; refusing update_draft (only unsent drafts can be edited)',
    );
  }
  const patch: Record<string, unknown> = {};
  const changed: string[] = [];
  if (v.subject != null) {
    patch.subject = v.subject;
    changed.push('subject');
  }
  if (v.body != null) {
    patch.body = { contentType: v.bodyContentType, content: v.body };
    changed.push('body');
  }
  if (v.to) {
    patch.toRecipients = mailRecipients(v.to);
    changed.push('to');
  }
  if (v.cc) {
    patch.ccRecipients = mailRecipients(v.cc);
    changed.push('cc');
  }
  if (v.bcc) {
    patch.bccRecipients = mailRecipients(v.bcc);
    changed.push('bcc');
  }
  const updated = await graphJson<{ id?: string; webLink?: string }>(creds, path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return { id: updated?.id ?? current.id, webLink: updated?.webLink, user: v.user, changed };
}

// Re-export pure helpers used by server for convenience
export {
  assertCalendarRange,
  clampEventsPage,
  mailWritesGateMessage,
  validateCreateDraftArgs,
  validateCreateEventArgs,
  validateSendMailArgs,
  validateUpdateDraftArgs,
  validateUpdateEventArgs,
  writesGateMessage,
} from './policy.js';
