/**
 * Google Calendar read for mcp-gmail (Google Workspace parity plan GW09, decision GW-D7): the legacy gcal.py
 * list/get, read-only. The mailbox must already have passed the tenant allowlist (TenantResolver.mailboxFor); the
 * token is that mailbox's delegated token with the calendar scopes (GCAL_SCOPES), separate from the Gmail token.
 *
 * Only the mailbox's own primary calendar is read: no calendar id is accepted from the caller, so the mailbox
 * allowlist stays the whole boundary (a delegated user can see calendars shared with them; those are out of scope).
 * No create, update or delete exists. Event text is untrusted user data.
 */

import { type AuthOptions, GoogleApiError, mailboxToken } from './google-auth.js';
import { getFetch } from './http.js';
import { clampMaxResults, type GmailPolicy, SafetyError, scrubText } from './policy.js';
import type { TenantCreds } from './tenants.js';

export type CalendarOptions = GmailPolicy & { now?: () => number };

const DAY_MS = 86_400_000;
const DEFAULT_WINDOW_DAYS = 7;
const MAX_WINDOW_DAYS = 366;
const LIST_DESCRIPTION_CHARS = 300;
const MAX_ATTENDEES = 50;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/;

interface GcalTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}
interface GcalEvent {
  id?: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  start?: GcalTime;
  end?: GcalTime;
  organizer?: { email?: string; displayName?: string };
  attendees?: {
    email?: string;
    displayName?: string;
    responseStatus?: string;
    optional?: boolean;
    resource?: boolean;
  }[];
  recurringEventId?: string;
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  visibility?: string;
}

export interface EventSummary {
  id: string;
  status: string;
  summary: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  organizer: string;
  attendees: { email: string; name: string; response: string; optional: boolean }[];
  attendeesTruncated: boolean;
  meetLink: string;
  htmlLink: string;
  recurring: boolean;
  description: string;
  descriptionTruncated: boolean;
}

/** An RFC 3339 timestamp or a date (YYYY-MM-DD, read as UTC midnight); anything else is refused. */
export function parseTime(raw: unknown, field: string): Date | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!RFC3339_RE.test(v))
    throw new SafetyError(
      `${field} must be an RFC 3339 time (2026-09-28T09:00:00-05:00) or a date (2026-09-28)`,
    );
  const d = new Date(v.length === 10 ? `${v}T00:00:00Z` : v);
  if (Number.isNaN(d.getTime())) throw new SafetyError(`${field} '${v}' is not a valid time`);
  return d;
}

/** The window to list: default now .. now+7d; timeMax after timeMin; at most 366 days. */
export function eventWindow(
  timeMin: unknown,
  timeMax: unknown,
  now: number,
): { min: Date; max: Date } {
  const min = parseTime(timeMin, 'timeMin') ?? new Date(now);
  const max =
    parseTime(timeMax, 'timeMax') ?? new Date(min.getTime() + DEFAULT_WINDOW_DAYS * DAY_MS);
  if (max.getTime() <= min.getTime()) throw new SafetyError('timeMax must be after timeMin');
  if (max.getTime() - min.getTime() > MAX_WINDOW_DAYS * DAY_MS)
    throw new SafetyError(
      `the window is longer than ${MAX_WINDOW_DAYS} days; list a shorter range`,
    );
  return { min, max };
}

/** Calendar event ids (base32hex, recurring instances with a _<time> suffix). */
export function assertEventId(raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id) throw new SafetyError('eventId is required');
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(id))
    throw new SafetyError('eventId contains invalid characters');
  return id;
}

function when(t: GcalTime | undefined): string {
  return t?.dateTime ?? t?.date ?? '';
}

function cap(text: string | undefined, max: number): { text: string; truncated: boolean } {
  const t = (text ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return t.length > max
    ? { text: t.slice(0, max), truncated: true }
    : { text: t, truncated: false };
}

export function toEventSummary(e: GcalEvent, descriptionChars: number): EventSummary {
  const d = cap(e.description, descriptionChars);
  const humans = (e.attendees ?? []).filter((a) => !a.resource);
  const meet =
    e.hangoutLink ??
    e.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video')?.uri ??
    '';
  return {
    id: e.id ?? '',
    status: e.status ?? '',
    summary: e.summary ?? (e.visibility === 'private' ? '(private event)' : ''),
    start: when(e.start),
    end: when(e.end),
    allDay: !!e.start?.date && !e.start?.dateTime,
    location: e.location ?? '',
    organizer: e.organizer?.email ?? '',
    attendees: humans.slice(0, MAX_ATTENDEES).map((a) => ({
      email: a.email ?? '',
      name: a.displayName ?? '',
      response: a.responseStatus ?? '',
      optional: !!a.optional,
    })),
    attendeesTruncated: humans.length > MAX_ATTENDEES,
    meetLink: meet,
    htmlLink: e.htmlLink ?? '',
    recurring: !!e.recurringEventId,
    description: d.text,
    descriptionTruncated: d.truncated,
  };
}

async function calendarGet<T>(
  creds: TenantCreds,
  mailbox: string,
  path: string,
  opts: CalendarOptions,
): Promise<T> {
  const token = await mailboxToken(creds, mailbox, {
    ...(opts as AuthOptions),
    scopes: opts.calendarScopes,
  });
  const res = await getFetch()(`${opts.calendarApiBase}${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GoogleApiError(
      `Calendar GET ${
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        path.split('?')[0]!.replace(/\/events\/[^/]+$/, '/events/<id>')
      }`,
      res.status,
      scrubText(text.replace(/\s+/g, ' ').trim(), 300),
    );
  }
  return (await res.json()) as T;
}

export async function listEvents(
  creds: TenantCreds,
  mailbox: string,
  args: { timeMin?: string; timeMax?: string; q?: string; maxResults?: number },
  opts: CalendarOptions,
) {
  const { min, max } = eventWindow(args.timeMin, args.timeMax, (opts.now ?? Date.now)());
  const q = (args.q ?? '').trim();
  if (q.length > 200) throw new SafetyError('q is longer than 200 characters');
  const maxResults = clampMaxResults(args.maxResults, opts.maxEvents);
  const params = new URLSearchParams({
    timeMin: min.toISOString(),
    timeMax: max.toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: String(maxResults),
  });
  if (q) params.set('q', q);
  const r = await calendarGet<{ items?: GcalEvent[]; nextPageToken?: string; timeZone?: string }>(
    creds,
    mailbox,
    `/calendars/primary/events?${params}`,
    opts,
  );
  const events = (r.items ?? [])
    .filter((e) => e.status !== 'cancelled')
    .map((e) => toEventSummary(e, LIST_DESCRIPTION_CHARS));
  return {
    mailbox,
    calendar: 'primary',
    timeZone: r.timeZone ?? '',
    timeMin: min.toISOString(),
    timeMax: max.toISOString(),
    q,
    events,
    truncated: r.nextPageToken !== undefined,
  };
}

export async function getEvent(
  creds: TenantCreds,
  mailbox: string,
  eventId: string,
  opts: CalendarOptions,
) {
  const id = assertEventId(eventId);
  const e = await calendarGet<GcalEvent>(
    creds,
    mailbox,
    `/calendars/primary/events/${encodeURIComponent(id)}`,
    opts,
  );
  return { mailbox, calendar: 'primary', event: toEventSummary(e, opts.maxBodyChars) };
}
