/**
 * Microsoft Graph client for mcp-ms-teams (raw fetch — no @azure packages).
 *
 * Credentials always come from TenantCreds (resolved slug). Callers never
 * supply client secrets or tenant ids. Secrets are never logged or returned.
 *
 * Auth: client_credentials → https://graph.microsoft.com/.default
 * Token cache: until exp - 60s (keyed by tenantId+clientId).
 *
 * Unit tests can inject a fetch stub via setGraphFetchImpl.
 */

import {
  assertTranscriptByteCap,
  type ChannelMembershipType,
  channelMemberRoles,
  clampMessagePages,
  clampMessagesPage,
  normalizeMembershipType,
  resolveInstallAppId,
  SafetyError,
  type TeamsPolicy,
  validateCreateTeamArgs,
} from './policy.js';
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

function cacheKey(creds: TenantCreds): string {
  return `${creds.tenantId}::${creds.clientId}`;
}

/**
 * Obtain an app-only access token via client_credentials.
 * Cached until exp-60s.
 */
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
  tokenCache.set(key, {
    accessToken: json.access_token,
    expiresAtMs: now + expiresInSec * 1000,
  });
  return json.access_token;
}

function sanitizeErrorBody(text: string): string {
  // Strip anything that looks like a secret/token
  return text
    .replace(/client_secret=[^&\s"]+/gi, 'client_secret=[REDACTED]')
    .replace(/"access_token"\s*:\s*"[^"]+"/gi, '"access_token":"[REDACTED]"')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .slice(0, 300);
}

export type GraphFetchInit = RequestInit & {
  /** Max 429 retries (default 3). */
  maxRetries?: number;
};

/**
 * Authenticated Graph fetch with 429 Retry-After (max 3 by default).
 * `path` is relative to /v1.0 (e.g. "/teams") or absolute graph URL.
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

/**
 * JSON Graph calls only. A success body whose content-type is not JSON is
 * discarded, not parsed. Transcript `/content` is `text/vtt` and goes through
 * getTranscript, which reads the body as text. This server does not call
 * recording `/content` (a binary redirect, not JSON).
 */
export async function graphJson<T>(
  creds: TenantCreds,
  path: string,
  init?: GraphFetchInit,
): Promise<T> {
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
    // e.g. empty
    return undefined as T;
  }
  return (await res.json()) as T;
}

type ODataList<T> = { value?: T[]; '@odata.nextLink'?: string };

// ─── Types ───────────────────────────────────────────────────────────────────

export type GraphTeam = {
  id?: string;
  displayName?: string;
  description?: string;
  visibility?: string;
  webUrl?: string;
  isArchived?: boolean;
};

export type GraphChannel = {
  id?: string;
  displayName?: string;
  description?: string;
  membershipType?: string;
  webUrl?: string;
  email?: string;
};

export type GraphMember = {
  id?: string;
  displayName?: string;
  roles?: string[];
  userId?: string;
  email?: string;
  '@odata.type'?: string;
};

export type GraphChatMessage = {
  id?: string;
  replyToId?: string | null;
  subject?: string | null;
  summary?: string | null;
  body?: { contentType?: string; content?: string };
  from?: { user?: { id?: string; displayName?: string }; application?: { displayName?: string } };
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  messageType?: string;
  webUrl?: string;
  importance?: string;
  attachments?: Array<{
    id?: string;
    name?: string | null;
    contentType?: string | null;
    contentUrl?: string | null;
  }>;
};

export type GraphOnlineMeeting = {
  id?: string;
  subject?: string;
  startDateTime?: string;
  endDateTime?: string;
  joinWebUrl?: string;
  participants?: {
    organizer?: { upn?: string; identity?: { user?: { id?: string; displayName?: string } } };
  };
};

export type GraphTranscript = {
  id?: string;
  createdDateTime?: string;
  contentCorrelationId?: string;
};

/** Built-in Teams SharePoint Files tab app id (catalog). */
export const SHAREPOINT_FILES_TAB_APP_ID = 'com.microsoft.teamspace.tab.files.sharepoint';

export type GraphTeamsTabConfiguration = {
  entityId?: string | null;
  contentUrl?: string | null;
  removeUrl?: string | null;
  websiteUrl?: string | null;
};

export type GraphTeamsTab = {
  id?: string;
  displayName?: string;
  webUrl?: string;
  sortOrderIndex?: string;
  configuration?: GraphTeamsTabConfiguration;
  /** Expanded teamsApp when $expand=teamsApp is used. */
  teamsApp?: { id?: string; displayName?: string; externalId?: string };
};

// ─── Read helpers ────────────────────────────────────────────────────────────

export async function listTeams(creds: TenantCreds): Promise<GraphTeam[]> {
  const data = await graphJson<ODataList<GraphTeam>>(creds, '/teams');
  return data.value ?? [];
}

/** Teams this Entra user belongs to. Application Team.ReadBasic.All. Not the signed-in-user alias. */
export async function listJoinedTeams(creds: TenantCreds, userId: string): Promise<GraphTeam[]> {
  const id = requireId(userId, 'userId');
  const data = await graphJson<ODataList<GraphTeam>>(
    creds,
    `/users/${encodeURIComponent(id)}/joinedTeams?$select=id,displayName`,
  );
  return data.value ?? [];
}

export async function getTeam(creds: TenantCreds, teamId: string): Promise<GraphTeam> {
  const id = requireId(teamId, 'teamId');
  return graphJson<GraphTeam>(creds, `/teams/${encodeURIComponent(id)}`);
}

export async function listChannels(creds: TenantCreds, teamId: string): Promise<GraphChannel[]> {
  const id = requireId(teamId, 'teamId');
  const data = await graphJson<ODataList<GraphChannel>>(
    creds,
    `/teams/${encodeURIComponent(id)}/channels`,
  );
  return data.value ?? [];
}

export async function listMembers(creds: TenantCreds, teamId: string): Promise<GraphMember[]> {
  const id = requireId(teamId, 'teamId');
  const data = await graphJson<ODataList<GraphMember>>(
    creds,
    `/teams/${encodeURIComponent(id)}/members`,
  );
  return data.value ?? [];
}

/** A Graph-issued @odata.nextLink, followed only when it stays on the Graph v1.0 base. */
function graphNextLink(nextLink: string | undefined): string | undefined {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  return nextLink && nextLink.startsWith(`${GRAPH_BASE}/`) ? nextLink : undefined;
}

/** Most pages listChannelMembers follows: 6 x 999 is above the 5000-member channel limit. */
const CHANNEL_MEMBER_MAX_PAGES = 6;

/**
 * Direct members of a channel (roles ["owner"] or []). For private and shared
 * channels this is the channel's own membership; for a standard channel Graph
 * returns the team's members.
 */
export async function listChannelMembers(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string },
): Promise<GraphMember[]> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const out: GraphMember[] = [];
  let path: string | undefined =
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/members?$top=999`;
  for (let page = 0; path && page < CHANNEL_MEMBER_MAX_PAGES; page += 1) {
    const data: ODataList<GraphMember> = await graphJson<ODataList<GraphMember>>(creds, path);
    out.push(...(data.value ?? []));
    path = graphNextLink(data['@odata.nextLink']);
  }
  return out;
}

export async function getChannel(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string },
): Promise<GraphChannel> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  return graphJson<GraphChannel>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}` +
      `?$select=id,displayName,membershipType`,
  );
}

// ─── Message paging ──────────────────────────────────────────────────────────

/** Query keys a page token may carry back to Graph; everything else is dropped. */
const PAGE_TOKEN_KEYS = new Set(['$skiptoken', '$skip']);
/**
 * Longest page token accepted from (and handed to) a caller. Channel $skiptokens
 * are continuation tokens that grow with the channel's partition ranges; pages
 * followed inside one call never pass through this cap.
 */
const MAX_PAGE_TOKEN_CHARS = 32_768;
const INVALID_PAGE_TOKEN =
  'page_token is invalid; pass the page_token returned by the previous teams_list_messages call unchanged';

/** Raw `key=value` pairs of a query string whose (decoded) key is a paging key. */
function pagingPairs(query: string): string[] {
  const out: string[] = [];
  for (const pair of query.replace(/^\?/, '').split('&')) {
    // Printable ASCII only, no fragment: the pair is appended to a Graph URL verbatim.
    if (!pair || !/^[\x21-\x7e]+$/.test(pair) || pair.includes('#')) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    let key: string;
    try {
      key = decodeURIComponent(pair.slice(0, eq));
    } catch {
      continue;
    }
    if (PAGE_TOKEN_KEYS.has(key)) out.push(pair);
  }
  return out;
}

/** The paging query pairs of a Graph @odata.nextLink as a query suffix; undefined when none. */
function nextLinkCursor(nextLink: string | undefined): string | undefined {
  if (!nextLink) return undefined;
  let url: URL;
  try {
    url = new URL(nextLink);
  } catch {
    return undefined;
  }
  const pairs = pagingPairs(url.search);
  return pairs.length > 0 ? pairs.join('&') : undefined;
}

/**
 * Turn a Graph @odata.nextLink into an opaque page token: base64url of its paging
 * query pairs only ($skiptoken / $skip, byte for byte). The host and path are never
 * part of a token; the caller of listMessages rebuilds them from team/channel ids,
 * so a token handed back by a model cannot point the app token at another URL.
 * Returns undefined when the link carries no paging key, or when the token would be
 * longer than decodePageToken accepts (never hand out a token the next call refuses).
 */
export function encodePageToken(nextLink: string | undefined): string | undefined {
  const cursor = nextLinkCursor(nextLink);
  if (!cursor) return undefined;
  const token = Buffer.from(cursor, 'utf8').toString('base64url');
  return token.length <= MAX_PAGE_TOKEN_CHARS ? token : undefined;
}

/** Decode a page token into the query suffix to append; SafetyError when malformed. */
export function decodePageToken(token: string): string {
  const raw = (token ?? '').trim();
  if (!raw || raw.length > MAX_PAGE_TOKEN_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new SafetyError(INVALID_PAGE_TOKEN);
  }
  const pairs = pagingPairs(Buffer.from(raw, 'base64url').toString('utf8'));
  if (pairs.length === 0) throw new SafetyError(INVALID_PAGE_TOKEN);
  return pairs.join('&');
}

function parseSince(raw: string | undefined): number | undefined {
  const since = (raw ?? '').trim();
  if (!since) return undefined;
  const ms = Date.parse(since);
  if (Number.isNaN(ms)) {
    throw new SafetyError(`since must be an ISO 8601 datetime (got '${since.slice(0, 64)}')`);
  }
  return ms;
}

/**
 * List root channel messages.
 *
 * Graph supports only $top (max 50) and $expand on this endpoint (no $filter or
 * $orderby) and sorts roots by the latest activity in each reply chain, so:
 * - `since` is applied here, on createdDateTime, over every page read;
 * - pages are followed through @odata.nextLink, `pages` at a time (default 1, or
 *   the whole `maxPages` cap when `since` is set), and the remaining cursor comes
 *   back as `pageToken` for the next call.
 */
export async function listMessages(
  creds: TenantCreds,
  opts: {
    teamId: string;
    channelId: string;
    top?: number;
    maxPage: number;
    /** ISO datetime; keep roots with createdDateTime >= since (client-side). */
    since?: string;
    /** Opaque token from a previous call's `pageToken`. */
    pageToken?: string;
    /** Pages to read in this call; clamped to maxPages. */
    pages?: number;
    /** Server cap on pages per call (TEAMS_MAX_MESSAGE_PAGES). Default 1. */
    maxPages?: number;
  },
): Promise<{
  messages: GraphChatMessage[];
  nextLink?: string;
  pageToken?: string;
  scanned: number;
  pagesRead: number;
}> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const top = clampMessagesPage(opts.top, opts.maxPage);
  const sinceMs = parseSince(opts.since);
  const maxPages = Math.max(1, opts.maxPages ?? 1);
  const budget = clampMessagePages(opts.pages ?? (sinceMs != null ? maxPages : 1), maxPages);
  let cursor =
    opts.pageToken != null && String(opts.pageToken).trim() !== ''
      ? decodePageToken(String(opts.pageToken))
      : undefined;

  const base =
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}` +
    `/messages?$top=${top}`;

  const messages: GraphChatMessage[] = [];
  let nextLink: string | undefined;
  let scanned = 0;
  let pagesRead = 0;
  while (pagesRead < budget) {
    const data = await graphJson<ODataList<GraphChatMessage>>(
      creds,
      cursor ? `${base}&${cursor}` : base,
    );
    pagesRead += 1;
    for (const m of data.value ?? []) {
      scanned += 1;
      if (sinceMs != null) {
        const created = Date.parse(m.createdDateTime ?? '');
        if (Number.isNaN(created) || created < sinceMs) continue;
      }
      messages.push(m);
    }
    nextLink = data['@odata.nextLink'];
    // Graph's own link: same paging-pairs filter as a token, without the length cap.
    cursor = nextLinkCursor(nextLink);
    if (!cursor) break;
  }

  return { messages, nextLink, pageToken: encodePageToken(nextLink), scanned, pagesRead };
}

export async function listReplies(
  creds: TenantCreds,
  opts: {
    teamId: string;
    channelId: string;
    messageId: string;
    top?: number;
    maxPage: number;
    pageToken?: string;
  },
): Promise<{ messages: GraphChatMessage[]; nextLink?: string; pageToken?: string }> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const messageId = requireId(opts.messageId, 'messageId');
  const top = clampMessagesPage(opts.top, opts.maxPage);

  const path =
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}` +
    `/messages/${encodeURIComponent(messageId)}/replies?$top=${top}`;

  // Only the paging query is carried by the token; scope is always rebuilt from the checked ids.
  const cursor = opts.pageToken ? decodePageToken(opts.pageToken) : undefined;
  const data = await graphJson<ODataList<GraphChatMessage>>(
    creds,
    cursor ? `${path}&${cursor}` : path,
  );
  return {
    messages: data.value ?? [],
    nextLink: data['@odata.nextLink'],
    pageToken: encodePageToken(data['@odata.nextLink']),
  };
}

export async function getMessage(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string; messageId: string },
): Promise<GraphChatMessage> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const messageId = requireId(opts.messageId, 'messageId');
  return graphJson<GraphChatMessage>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
  );
}

/**
 * Get one channel message that is either a root (no rootMessageId: the same
 * request as getMessage) or a reply addressed under its root. A reply is only
 * returned when Graph hands back that reply id with replyToId equal to the
 * given root. There is no fallback to the root URL, another root or another
 * channel: a wrong parent fails here and nothing from the message is returned.
 */
export async function getChannelMessage(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string; messageId: string; rootMessageId?: string },
): Promise<GraphChatMessage> {
  if (!(opts.rootMessageId ?? '').trim()) {
    return getMessage(creds, {
      teamId: opts.teamId,
      channelId: opts.channelId,
      messageId: opts.messageId,
    });
  }
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const messageId = requireId(opts.messageId, 'messageId');
  const rootMessageId = requireId(opts.rootMessageId, 'rootMessageId');
  if (rootMessageId === messageId) {
    throw new SafetyError(
      'root_message_id must be the parent root id; omit it when message_id is itself a root',
    );
  }
  const reply = await graphJson<GraphChatMessage>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}` +
      `/messages/${encodeURIComponent(rootMessageId)}/replies/${encodeURIComponent(messageId)}`,
  );
  if (reply?.id !== messageId || reply.replyToId !== rootMessageId) {
    throw new SafetyError('reply does not belong to root_message_id');
  }
  return reply;
}

// ─── Online meetings and transcripts ─────────────────────────────────────────
//
// App-only access to online meetings is per organizer: /users/{organizerId}/
// onlineMeetings/... with the organizer's AAD object id, allowed only for
// organizers covered by the tenant's Teams application access policy
// (New-CsApplicationAccessPolicy / Grant-CsApplicationAccessPolicy).

const ORGANIZER_REQUIRED =
  "user_id is required: the meeting organizer's UPN or AAD object id " +
  '(Graph reads meetings and transcripts from /users/{organizerId}/onlineMeetings)';

/** Organizer object id for /users/{id}/onlineMeetings (UPNs resolved; GUIDs as-is). */
async function resolveOrganizerId(creds: TenantCreds, userId: string | undefined): Promise<string> {
  const raw = (userId ?? '').trim();
  if (!raw) throw new SafetyError(ORGANIZER_REQUIRED);
  return resolveUserId(creds, raw);
}

function transcriptsBase(organizerId: string, meetingId: string): string {
  return (
    `/users/${encodeURIComponent(organizerId)}/onlineMeetings/${encodeURIComponent(meetingId)}` +
    `/transcripts`
  );
}

const TEAMS_JOIN_HOST_RE = /(^|\.)teams\.(microsoft\.com|microsoft\.us|live\.com)$/i;
const MAX_JOIN_URL_CHARS = 2048;

/** OData string literal: wrap in single quotes, double any inside. */
function odataString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Find an online meeting from its join URL (for example a calendar event's
 * onlineMeeting.joinUrl), to get the meeting id the transcript tools need.
 * Graph: GET /users/{organizerId}/onlineMeetings?$filter=JoinWebUrl eq '{joinWebUrl}'
 * (the URL as given, encoded once into the query). Returns at most one meeting.
 */
export async function findOnlineMeeting(
  creds: TenantCreds,
  opts: { userId: string; joinWebUrl: string },
): Promise<GraphOnlineMeeting[]> {
  const joinWebUrl = (opts.joinWebUrl ?? '').trim();
  if (!joinWebUrl) throw new SafetyError('join_web_url is required');
  if (joinWebUrl.length > MAX_JOIN_URL_CHARS) {
    throw new SafetyError(`join_web_url exceeds ${MAX_JOIN_URL_CHARS} characters`);
  }
  let url: URL;
  try {
    url = new URL(joinWebUrl);
  } catch {
    throw new SafetyError('join_web_url must be an absolute https Teams meeting URL');
  }
  if (url.protocol !== 'https:' || !TEAMS_JOIN_HOST_RE.test(url.hostname)) {
    throw new SafetyError(
      'join_web_url must be an https Teams meeting URL (teams.microsoft.com); pass the raw joinUrl ' +
        'from the calendar event, not a Safe Links or other wrapped link',
    );
  }
  const organizerId = await resolveOrganizerId(creds, opts.userId);
  const filter = `JoinWebUrl eq ${odataString(joinWebUrl)}`;
  const data = await graphJson<ODataList<GraphOnlineMeeting>>(
    creds,
    `/users/${encodeURIComponent(organizerId)}/onlineMeetings?$filter=${encodeURIComponent(filter)}`,
  );
  return data.value ?? [];
}

/**
 * List transcripts of an online meeting.
 * Graph: GET /users/{organizerId}/onlineMeetings/{meetingId}/transcripts
 * (the documented app-only path; 0.1.0 defaulted to an undocumented
 * /communications/onlineMeetings/... path when no user was given).
 */
export async function listTranscripts(
  creds: TenantCreds,
  opts: { meetingId: string; userId: string },
): Promise<GraphTranscript[]> {
  const meetingId = requireId(opts.meetingId, 'meetingId');
  const organizerId = await resolveOrganizerId(creds, opts.userId);
  const data = await graphJson<ODataList<GraphTranscript>>(
    creds,
    transcriptsBase(organizerId, meetingId),
  );
  return data.value ?? [];
}

export type TranscriptContent = {
  contentType: string;
  /** Byte length of the body Graph returned, before any response truncation. */
  size: number;
  /** Transcript body as text. Absent only for an unexpected binary content-type. */
  text?: string;
  /** True when `text` is a prefix of the body (the download cap still refuses a larger body). */
  truncated?: boolean;
  /** Speaker lines parsed from WebVTT voice tags, one line per run of the same speaker. */
  compact?: string;
  /** True when `compact` dropped later cues so a long meeting stays bounded. */
  compactTruncated?: boolean;
  base64?: string;
};

/**
 * Transcript content is not JSON. text/vtt includes speaker names; the vendor
 * type is the same timestamps without them. Graph selects text/vtt from
 * `?$format=text/vtt` or `Accept: text/vtt`. A missing `$format` is reported as
 * format `application/json`, which this endpoint rejects. The unattributed
 * media type is selected only with Accept (Graph does not take it as `$format`).
 * Other Graph calls keep the default Accept: application/json (graphFetch sets
 * that only when the caller did not).
 */
const TRANSCRIPT_ACCEPT_VTT = 'text/vtt';
const TRANSCRIPT_ACCEPT_TEXT = 'application/vnd.microsoft.graph.transcript+text';

/** Raw transcript text included in the tool result. The download cap is separate. */
export const TRANSCRIPT_TEXT_MAX_CHARS = 48_000;
/** Compact speaker lines included with the transcript. */
export const TRANSCRIPT_COMPACT_MAX_CHARS = 24_000;

const CUE_TIMING_RE = /^(?:\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+/;
const VOICE_TAG_RE = /<v(?:\.[^>\s]+)?\s+([^>]+)>/gi;

export type TranscriptCue = { speaker: string; text: string };

function stripCueTags(value: string): string {
  return value
    .replace(/<\/?[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** WebVTT cues. Voice tags become speaker names; other cues are text only. */
export function parseVttCues(vtt: string): TranscriptCue[] {
  const normalized = vtt
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const cues: TranscriptCue[] = [];
  for (const block of normalized.split(/\n{2,}/)) {
    const lines = block.split('\n');
    const timingIdx = lines.findIndex((line) => CUE_TIMING_RE.test(line.trim()));
    if (timingIdx < 0) continue;
    const payload = lines
      .slice(timingIdx + 1)
      .join('\n')
      .trim();
    if (!payload) continue;
    VOICE_TAG_RE.lastIndex = 0;
    const voices = [...payload.matchAll(VOICE_TAG_RE)];
    if (voices.length === 0) {
      const text = stripCueTags(payload);
      if (text) cues.push({ speaker: '', text });
      continue;
    }
    for (let i = 0; i < voices.length; i++) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const voice = voices[i]!;
      const start = (voice.index ?? 0) + voice[0].length;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const end = i + 1 < voices.length ? (voices[i + 1]!.index ?? payload.length) : payload.length;
      const text = stripCueTags(payload.slice(start, end).replace(/<\/v>/gi, ' '));
      const speaker = (voice[1] ?? '').replace(/\s+/g, ' ').trim();
      if (text) cues.push({ speaker, text });
    }
  }
  return cues;
}

/**
 * One line per run of the same speaker (`Name: text`), capped so a long meeting
 * does not fill the tool result. `truncated` is set when later cues are dropped.
 */
export function compactTranscript(
  vtt: string,
  maxChars = TRANSCRIPT_COMPACT_MAX_CHARS,
): { text: string; truncated: boolean } {
  const merged: TranscriptCue[] = [];
  for (const cue of parseVttCues(vtt)) {
    const prev = merged[merged.length - 1];
    if (prev && prev.speaker === cue.speaker) {
      prev.text = `${prev.text} ${cue.text}`.replace(/\s+/g, ' ').trim();
    } else {
      merged.push({ speaker: cue.speaker, text: cue.text });
    }
  }
  const lines: string[] = [];
  let chars = 0;
  let truncated = false;
  for (const cue of merged) {
    const line = (cue.speaker ? `${cue.speaker}: ${cue.text}` : cue.text)
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) continue;
    const sep = lines.length > 0 ? 1 : 0;
    const room = maxChars - chars - sep;
    if (room <= 0 || line.length > room) {
      // A single long speaker run still contributes a prefix; later cues stop on a line boundary.
      if (lines.length === 0 && room > 0) {
        let end = room;
        const code = line.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1;
        const partial = line.slice(0, end).trimEnd();
        if (partial) lines.push(partial);
      }
      truncated = true;
      break;
    }
    lines.push(line);
    chars += sep + line.length;
  }
  return { text: lines.join('\n'), truncated };
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

type GraphErrorFields = { code: string; innerCode: string; message: string };

/** Graph puts transcript policy codes on error.innerError.code; error.code is often just "Forbidden". */
function graphErrorFields(text: string): GraphErrorFields {
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: unknown; message?: unknown; innerError?: { code?: unknown } };
    };
    const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : '';
    const innerCode =
      typeof parsed?.error?.innerError?.code === 'string' ? parsed.error.innerError.code : '';
    const message = typeof parsed?.error?.message === 'string' ? parsed.error.message : '';
    return { code, innerCode, message };
  } catch {
    return { code: '', innerCode: '', message: '' };
  }
}

function hasGraphErrorCode(body: string, expected: string): boolean {
  const { code, innerCode } = graphErrorFields(body);
  return code === expected || innerCode === expected;
}

/**
 * Operator-facing 403s for transcript content. Other statuses keep the raw Graph line.
 * GraphAccessToTranscriptsDisabled: the tenant transcript API setting is off.
 * "No application access policy": this organizer is not covered by a Teams application access policy.
 */
function transcriptContentError(status: number, body: string): Error {
  if (status === 403) {
    const { message } = graphErrorFields(body);
    if (hasGraphErrorCode(body, 'GraphAccessToTranscriptsDisabled')) {
      return new Error(
        'The tenant transcript API setting is off (GraphAccessToTranscriptsDisabled). ' +
          'A Teams admin must turn on Transcript API access (Meetings > Meeting settings > Microsoft Graph access, ' +
          'or Set-CsTeamsMeetingConfiguration -EnableGraphTranscriptAccess $true), then retry.',
      );
    }
    if (
      /no application access policy/i.test(message) ||
      /no application access policy/i.test(body)
    ) {
      return new Error(
        'The Teams application access policy is missing for this meeting organizer. ' +
          'Create a policy for the Graph app and grant it to the organizer ' +
          '(New-CsApplicationAccessPolicy / Grant-CsApplicationAccessPolicy), then retry.',
      );
    }
  }
  return new Error(`Graph transcript content → HTTP ${status}: ${sanitizeErrorBody(body)}`);
}

/**
 * Get transcript content with hard byte cap.
 * Graph: GET /users/{organizerId}/onlineMeetings/{meetingId}/transcripts/{id}/content?$format=text/vtt
 * Accept text/vtt. The body is text (WebVTT), never JSON. One retry with the
 * unattributed media type (Accept only, no $format) when Graph returns
 * 403 SpeakerAttributionNotAllowed (innerError.code).
 */
export async function getTranscript(
  creds: TenantCreds,
  opts: {
    meetingId: string;
    transcriptId: string;
    userId: string;
    maxBytes: number;
  },
): Promise<TranscriptContent> {
  const meetingId = requireId(opts.meetingId, 'meetingId');
  const transcriptId = requireId(opts.transcriptId, 'transcriptId');
  const organizerId = await resolveOrganizerId(creds, opts.userId);
  const base = `${transcriptsBase(organizerId, meetingId)}/${encodeURIComponent(transcriptId)}`;
  const path = `${base}/content`;
  // $format wins over a default of application/json. The slash is a query value, as in Graph's HTTP example.
  const vttPath = `${path}?$format=${TRANSCRIPT_ACCEPT_VTT}`;

  const load = (urlPath: string, accept: string) =>
    graphFetch(creds, urlPath, { redirect: 'follow', headers: { Accept: accept } });

  let res = await load(vttPath, TRANSCRIPT_ACCEPT_VTT);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 403 && hasGraphErrorCode(body, 'SpeakerAttributionNotAllowed')) {
      res = await load(path, TRANSCRIPT_ACCEPT_TEXT);
      if (!res.ok) {
        const retryBody = await res.text().catch(() => '');
        throw transcriptContentError(res.status, retryBody);
      }
    } else {
      throw transcriptContentError(res.status, body);
    }
  }

  const contentType = res.headers.get('content-type') ?? 'text/vtt';
  const buf = Buffer.from(await res.arrayBuffer());
  assertTranscriptByteCap(buf.byteLength, opts.maxBytes);

  const ct = contentType.toLowerCase();
  const binary =
    ct.startsWith('audio/') ||
    ct.startsWith('video/') ||
    ct.includes('octet-stream') ||
    ct.includes('wordprocessingml') ||
    ct.includes('application/zip');

  if (binary) {
    return { contentType, size: buf.byteLength, base64: buf.toString('base64') };
  }

  const full = buf.toString('utf8');
  const compact = compactTranscript(full);
  const clipped = truncateText(full, TRANSCRIPT_TEXT_MAX_CHARS);
  return {
    contentType,
    size: buf.byteLength,
    text: clipped.text,
    truncated: clipped.truncated,
    compact: compact.text,
    compactTruncated: compact.truncated,
  };
}

/** Plain-text tool body: headers, optional speaker lines, then the transcript text. */
export function formatTranscriptText(content: TranscriptContent): string {
  const header = `contentType=${content.contentType} size=${content.size}`;
  if (content.text == null) {
    return `${header}\nencoding=base64\n---\n${content.base64 ?? ''}`;
  }
  const truncated = content.truncated ? 'true' : 'false';
  const compactTruncated = content.compactTruncated ? 'true' : 'false';
  const compact = content.compact?.trim() ? `${content.compact.trim()}\n---\n` : '';
  return (
    `${header}\nencoding=utf-8\ntruncated=${truncated}\ncompactTruncated=${compactTruncated}\n---\n` +
    `${compact}${content.text}`
  );
}

// ─── Channel tabs (SharePoint Files pin) ─────────────────────────────────────

/**
 * Normalize a SharePoint site URL to origin + site path (no trailing slash noise).
 * Accepts https://contoso.sharepoint.com/sites/Foo or with trailing path segments.
 */
export function normalizeSharePointSiteUrl(siteUrl: string): string {
  const raw = (siteUrl ?? '').trim();
  if (!raw) throw new SafetyError('siteUrl is required');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafetyError('siteUrl must be an absolute https URL');
  }
  if (url.protocol !== 'https:') {
    throw new SafetyError('siteUrl must use https');
  }
  // Drop query/hash; keep pathname without trailing slash (except root)
  let path = url.pathname.replace(/\/+$/, '');
  if (!path) path = '';
  return `${url.origin}${path}`;
}

/**
 * Build Graph configuration for the built-in SharePoint Files channel tab.
 * contentUrl points at the document library folder; entityId is a stable folder key.
 */
export function buildSharePointFilesTabConfiguration(opts: {
  siteUrl: string;
  folderPath?: string;
}): GraphTeamsTabConfiguration {
  const site = normalizeSharePointSiteUrl(opts.siteUrl);
  const folder = (opts.folderPath ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
  // Disallow path traversal / schemes in folder path
  if (folder.includes('..') || /[\\]/.test(folder) || /^[a-z]+:/i.test(folder)) {
    throw new SafetyError('folderPath contains invalid characters');
  }

  // Default library root Shared Documents (standard Teams/SharePoint library)
  const libraryRoot = 'Shared Documents';
  const folderUnderLibrary = folder ? folder.replace(/^Shared Documents\/?/i, '') : '';
  const fullFolder = folderUnderLibrary ? `${libraryRoot}/${folderUnderLibrary}` : libraryRoot;

  // Graph Files tab contentUrl shape (SharePoint folder in Teams):
  // {siteUrl}/{Shared Documents[/subfolder]}
  const contentUrl = `${site}/${fullFolder}`;
  const entityId = fullFolder;
  // removeUrl empty string is accepted by Graph for built-in SP files tab
  return {
    entityId,
    contentUrl,
    removeUrl: null,
    websiteUrl: site,
  };
}

export async function listTabs(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string },
): Promise<GraphTeamsTab[]> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const path =
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}` +
    `/tabs?$expand=teamsApp`;
  const data = await graphJson<ODataList<GraphTeamsTab>>(creds, path);
  return data.value ?? [];
}

export async function createSharePointFilesTab(
  creds: TenantCreds,
  opts: {
    teamId: string;
    channelId: string;
    displayName: string;
    siteUrl: string;
    folderPath?: string;
  },
): Promise<GraphTeamsTab> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const displayName = (opts.displayName ?? '').trim();
  if (!displayName) throw new SafetyError('displayName is required to create a tab');
  if (displayName.length > 128) {
    throw new SafetyError('tab displayName exceeds 128 characters');
  }

  const configuration = buildSharePointFilesTabConfiguration({
    siteUrl: opts.siteUrl,
    folderPath: opts.folderPath,
  });

  const body = {
    displayName,
    'teamsApp@odata.bind': `${GRAPH_BASE}/appCatalogs/teamsApps/${SHAREPOINT_FILES_TAB_APP_ID}`,
    configuration,
  };

  return graphJson<GraphTeamsTab>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/tabs`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

export async function updateTab(
  creds: TenantCreds,
  opts: {
    teamId: string;
    channelId: string;
    tabId: string;
    displayName?: string;
    siteUrl?: string;
    folderPath?: string;
  },
): Promise<void> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const tabId = requireId(opts.tabId, 'tabId');
  const body: Record<string, unknown> = {};
  if (opts.displayName != null) {
    const displayName = String(opts.displayName).trim();
    if (!displayName) throw new SafetyError('displayName cannot be empty');
    if (displayName.length > 128) {
      throw new SafetyError('tab displayName exceeds 128 characters');
    }
    body.displayName = displayName;
  }
  if (opts.siteUrl != null || opts.folderPath != null) {
    if (opts.siteUrl == null || !String(opts.siteUrl).trim()) {
      throw new SafetyError('siteUrl is required when updating folderPath/configuration');
    }
    body.configuration = buildSharePointFilesTabConfiguration({
      siteUrl: opts.siteUrl,
      folderPath: opts.folderPath,
    });
  }
  if (Object.keys(body).length === 0) {
    throw new SafetyError(
      'update_tab requires at least one of displayName, siteUrl (with optional folderPath)',
    );
  }
  await graphJson<void>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/tabs/${encodeURIComponent(tabId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

export async function deleteTab(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string; tabId: string },
): Promise<void> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const tabId = requireId(opts.tabId, 'tabId');
  await graphJson<void>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/tabs/${encodeURIComponent(tabId)}`,
    { method: 'DELETE' },
  );
}

// ─── Write helpers ───────────────────────────────────────────────────────────

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DIRECTORY_OBJECT_BIND = (userId: string) =>
  `https://graph.microsoft.com/v1.0/directoryObjects/${userId}`;

const USER_BIND = (userId: string) => `https://graph.microsoft.com/v1.0/users/${userId}`;

/**
 * True when Graph answers "navigation bind ... was missing": the request body had no
 * resolvable `<property>@odata.bind` (wrong key, or a target Graph cannot find). The
 * 0.1.0 port carried scrubbed keys (fake email addresses in place of `user@odata.bind`
 * etc.), which is what produced these errors; they were not a Graph app-only bug.
 */
export function isNavigationBindError(message: string | undefined | null): boolean {
  return typeof message === 'string' && /navigation\s*bind/i.test(message);
}

export function isGuid(value: string): boolean {
  return GUID_RE.test(value.trim());
}

/**
 * Derive a unique mailNickname for Unified group create.
 * Alphanumeric only, max 64 chars (Graph constraint).
 */
export function deriveMailNickname(displayName: string, nowMs: number = Date.now()): string {
  const slug = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 48);
  const base = slug.length > 0 ? slug : 'team';
  const suffix = nowMs
    .toString(36)
    .replace(/[^a-z0-9]/gi, '')
    .slice(-8);
  const nick = `${base}${suffix}`;
  return nick.slice(0, 64);
}

function isAlreadyExistsError(message: string | undefined | null): boolean {
  if (!message) return false;
  return /already exist/i.test(message) || /already a member/i.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Resolve a user UPN or object id to an AAD object id.
 * GUID input is returned as-is (no network).
 */
export async function resolveUserId(creds: TenantCreds, user: string): Promise<string> {
  const raw = (user ?? '').trim();
  if (!raw) throw new SafetyError('user is required (UPN or AAD object id)');
  if (isGuid(raw)) return raw;
  const u = await graphJson<{ id?: string }>(creds, `/users/${encodeURIComponent(raw)}?$select=id`);
  if (!u?.id) {
    throw new SafetyError(`could not resolve user '${raw}' to AAD object id`);
  }
  return u.id;
}

async function graphRefPost(
  creds: TenantCreds,
  path: string,
  odataId: string,
): Promise<{ ok: true; alreadyExists?: boolean } | { ok: false; status: number; text: string }> {
  const res = await graphFetch(creds, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ '@odata.id': odataId }),
  });
  if (res.status === 204 || res.status === 201 || res.ok) {
    return { ok: true };
  }
  const text = await res.text().catch(() => '');
  if (res.status === 400 || res.status === 409) {
    if (isAlreadyExistsError(text)) {
      return { ok: true, alreadyExists: true };
    }
  }
  return { ok: false, status: res.status, text };
}

async function addGroupOwnerRef(
  creds: TenantCreds,
  groupId: string,
  userId: string,
): Promise<void> {
  // Prefer /users/{id} bind — directoryObjects can 204/already-exist while owners list stays empty.
  let result = await graphRefPost(
    creds,
    `/groups/${encodeURIComponent(groupId)}/owners/$ref`,
    USER_BIND(userId),
  );
  if (!result.ok) {
    result = await graphRefPost(
      creds,
      `/groups/${encodeURIComponent(groupId)}/owners/$ref`,
      DIRECTORY_OBJECT_BIND(userId),
    );
  }
  if (!result.ok) {
    throw new Error(
      `Graph POST /groups/{id}/owners/$ref → HTTP ${result.status}: ${sanitizeErrorBody(result.text)}`,
    );
  }
}

async function addGroupMemberRef(
  creds: TenantCreds,
  groupId: string,
  userId: string,
): Promise<void> {
  let result = await graphRefPost(
    creds,
    `/groups/${encodeURIComponent(groupId)}/members/$ref`,
    USER_BIND(userId),
  );
  if (!result.ok) {
    result = await graphRefPost(
      creds,
      `/groups/${encodeURIComponent(groupId)}/members/$ref`,
      DIRECTORY_OBJECT_BIND(userId),
    );
  }
  if (!result.ok) {
    throw new Error(
      `Graph POST /groups/{id}/members/$ref → HTTP ${result.status}: ${sanitizeErrorBody(result.text)}`,
    );
  }
}

async function deleteGroupRef(
  creds: TenantCreds,
  groupId: string,
  userId: string,
  kind: 'members' | 'owners',
): Promise<{ ok: boolean; status: number; text: string }> {
  const res = await graphFetch(
    creds,
    `/groups/${encodeURIComponent(groupId)}/${kind}/${encodeURIComponent(userId)}/$ref`,
    { method: 'DELETE' },
  );
  if (res.ok || res.status === 204 || res.status === 404) {
    return { ok: true, status: res.status, text: '' };
  }
  const text = await res.text().catch(() => '');
  return { ok: false, status: res.status, text };
}

/**
 * Owners bound in the POST /groups body. Graph adds at most 20 relationships
 * (owners and members together) at group creation, and each bound owner is bound
 * twice (owner and member), so 10; later owners are added through $ref.
 */
const CREATE_BOUND_OWNERS_MAX = 10;

/**
 * Create a team via Group API + teamify (reliable under app-only).
 *
 * POST /groups (Unified) with owners@odata.bind / members@odata.bind for the first
 * CREATE_BOUND_OWNERS_MAX distinct owners (the rest join as members through
 * members/$ref), re-assert every owner through owners/$ref until the directory
 * shows them, then PUT /groups/{id}/team. Teamify under app-only needs at least
 * one owner.
 */
export async function createTeam(
  creds: TenantCreds,
  args: {
    displayName?: string;
    description?: string;
    visibility?: string;
    owners?: string[];
  },
  policy: Pick<TeamsPolicy, 'requireOwnerOnCreate' | 'teamVisibility'>,
  /** Test hooks — shorten polls in unit tests. */
  timing?: { ownerPollMs?: number; teamPollMs?: number; sleepMs?: number },
): Promise<GraphTeam | { status: string; location?: string }> {
  const v = validateCreateTeamArgs(args, policy);

  const resolved: string[] = [];
  for (const owner of v.owners) {
    resolved.push(await resolveUserId(creds, owner));
  }
  // One entry per person: the same owner given twice (a UPN twice, or a UPN and
  // its object id) would otherwise be a duplicate reference in the create body.
  const ownerIds = [...new Map(resolved.map((id) => [id.toLowerCase(), id])).values()];
  const boundOwnerIds = ownerIds.slice(0, CREATE_BOUND_OWNERS_MAX);

  const mailNickname = deriveMailNickname(v.displayName);
  // Do NOT set resourceProvisioningOptions:["Team"] at create — on this tenant it
  // leaves owners empty forever (owner $ref 204/already-exist while GET owners=[]).
  // Create Unified group, attach owners, then PUT /groups/{id}/team.
  const groupBody: Record<string, unknown> = {
    displayName: v.displayName,
    description: v.description ?? '',
    mailEnabled: true,
    mailNickname,
    securityEnabled: false,
    groupTypes: ['Unified'],
    visibility: v.visibility,
  };
  if (boundOwnerIds.length > 0) {
    groupBody['owners@odata.bind'] = boundOwnerIds.map(USER_BIND);
    groupBody['members@odata.bind'] = boundOwnerIds.map(USER_BIND);
  }

  const group = await graphJson<{ id?: string }>(creds, '/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(groupBody),
  });
  const groupId = group?.id;
  if (!groupId) {
    throw new Error('Graph POST /groups returned no id');
  }

  const ownerPollMs = timing?.ownerPollMs ?? 180_000;
  const teamPollMs = timing?.teamPollMs ?? 180_000;
  const sleepMs = timing?.sleepMs ?? 3_000;

  // Wait until group is readable (create is eventually consistent)
  {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const res = await graphFetch(creds, `/groups/${encodeURIComponent(groupId)}?$select=id`);
      await res.text().catch(() => '');
      if (res.status === 200) break;
      await sleep(sleepMs);
    }
  }

  // Owners past the create-body limit join as members here (best effort); the
  // owner loop below makes them owners.
  for (const userId of ownerIds.slice(CREATE_BOUND_OWNERS_MAX)) {
    try {
      await addGroupMemberRef(creds, groupId, userId);
    } catch {
      // still added as an owner below
    }
  }

  // Poll owners; re-POST owner $ref each cycle until GET owners shows ≥1
  if (ownerIds.length > 0) {
    const deadline = Date.now() + ownerPollMs;
    let ownerCount = 0;
    while (Date.now() < deadline) {
      for (const userId of ownerIds) {
        try {
          await addGroupOwnerRef(creds, groupId, userId);
        } catch {
          // retry next loop
        }
      }
      try {
        const owners = await graphJson<ODataList<{ id?: string }>>(
          creds,
          `/groups/${encodeURIComponent(groupId)}/owners?$select=id`,
        );
        ownerCount = owners.value?.length ?? 0;
        if (ownerCount >= 1) break;
      } catch {
        // transient 404
      }
      await sleep(sleepMs);
    }
    if (ownerCount < 1) {
      throw new SafetyError(
        `Team group ${groupId} has no owners after ${ownerPollMs}ms; refusing teamify. ` +
          `Verify Graph app has Group.ReadWrite.All and owners resolve in directory.`,
      );
    }
  }

  // Teamify with retries — directory backend often 404s briefly after owners appear
  const teamBody = {
    memberSettings: {
      allowCreateUpdateChannels: true,
    },
  };
  {
    const deadline = Date.now() + teamPollMs;
    let lastErr = '';
    let teamifyOk = false;
    while (Date.now() < deadline) {
      const teamifyRes = await graphFetch(creds, `/groups/${encodeURIComponent(groupId)}/team`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(teamBody),
      });
      if ([200, 201, 202, 204].includes(teamifyRes.status)) {
        await teamifyRes.text().catch(() => '');
        teamifyOk = true;
        break;
      }
      lastErr = await teamifyRes.text().catch(() => '');
      // 404 / owner-not-found → keep waiting for directory consistency
      await sleep(sleepMs);
    }
    if (!teamifyOk) {
      throw new Error(
        `Graph PUT /groups/{id}/team failed after ${teamPollMs}ms: ${sanitizeErrorBody(lastErr)}`,
      );
    }
  }

  const teamDeadline = Date.now() + teamPollMs;
  while (Date.now() < teamDeadline) {
    const res = await graphFetch(creds, `/teams/${encodeURIComponent(groupId)}`);
    if (res.status === 200) {
      const ct = res.headers.get('content-type') ?? '';
      if (ct.includes('json')) {
        const json = (await res.json().catch(() => null)) as GraphTeam | null;
        if (json) return json;
      }
      return { id: groupId, displayName: v.displayName, visibility: v.visibility };
    }
    await res.text().catch(() => '');
    // re-issue teamify occasionally while waiting
    if (Date.now() % 15_000 < sleepMs) {
      await graphFetch(creds, `/groups/${encodeURIComponent(groupId)}/team`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(teamBody),
      }).then((r) => r.text().catch(() => ''));
    }
    await sleep(sleepMs);
  }

  return {
    status: `teamify accepted; team ${groupId} not yet readable after ${teamPollMs}ms`,
    location: `${GRAPH_BASE}/teams/${groupId}`,
  };
}

export async function updateTeam(
  creds: TenantCreds,
  teamId: string,
  patch: { displayName?: string; description?: string; visibility?: string },
): Promise<void> {
  const id = requireId(teamId, 'teamId');
  const body: Record<string, unknown> = {};
  if (patch.displayName != null) body.displayName = String(patch.displayName).trim();
  if (patch.description != null) body.description = String(patch.description);
  if (patch.visibility != null) {
    const vis = String(patch.visibility).trim();
    const norm =
      vis.toLowerCase() === 'public' ? 'Public' : vis.toLowerCase() === 'private' ? 'Private' : vis;
    body.visibility = norm;
  }
  if (Object.keys(body).length === 0) {
    throw new SafetyError(
      'update_team requires at least one of displayName, description, visibility',
    );
  }
  await graphJson<void>(creds, `/teams/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function createChannel(
  creds: TenantCreds,
  opts: {
    teamId: string;
    displayName: string;
    description?: string;
    membershipType?: string;
    /** Required for private channels — owners/members to seed */
    members?: string[];
  },
): Promise<GraphChannel> {
  const teamId = requireId(opts.teamId, 'teamId');
  const displayName = (opts.displayName ?? '').trim();
  if (!displayName) throw new SafetyError('displayName is required to create a channel');
  if (displayName.length > 50) {
    throw new SafetyError('channel displayName exceeds 50 characters');
  }

  const membershipType: ChannelMembershipType = normalizeMembershipType(opts.membershipType);
  const body: Record<string, unknown> = {
    displayName,
    description: opts.description ?? '',
    membershipType,
  };

  if (membershipType === 'private') {
    const members = (opts.members ?? []).map((m) => String(m).trim()).filter(Boolean);
    if (members.length === 0) {
      throw new SafetyError(
        'private channel requires members[] (at least one owner/member UPN or object id)',
      );
    }
    // Resolve UPNs to AAD object ids first so the bind names a stable id and an
    // unknown user fails here with a clear message instead of a Graph 400.
    const resolved: string[] = [];
    for (const owner of members) {
      resolved.push(await resolveUserId(creds, owner));
    }
    body.members = resolved.map((userId) => ({
      '@odata.type': '#microsoft.graph.aadUserConversationMember',
      roles: ['owner'],
      'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${userId}')`,
    }));
  }

  const res = await graphFetch(creds, `/teams/${encodeURIComponent(teamId)}/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (res.ok) {
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('json')) {
      return (await res.json()) as GraphChannel;
    }
    return { displayName, membershipType };
  }

  // No fallback: a failed private create never turns into a standard channel.
  const text = await res.text().catch(() => '');
  throw new Error(
    `Graph POST /teams/{id}/channels → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
  );
}

export async function updateChannel(
  creds: TenantCreds,
  opts: {
    teamId: string;
    channelId: string;
    displayName?: string;
    description?: string;
  },
): Promise<void> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const body: Record<string, unknown> = {};
  if (opts.displayName != null) body.displayName = String(opts.displayName).trim();
  if (opts.description != null) body.description = String(opts.description);
  if (Object.keys(body).length === 0) {
    throw new SafetyError('update_channel requires displayName and/or description');
  }
  await graphJson<void>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

/**
 * Add a team member through the Teams conversationMember API (user@odata.bind).
 * The body's roles are ["owner"] or none (a plain member), derived from the same
 * case-insensitive owner check as the fallback, so ["Owner"] adds an owner and any
 * other value a member, as in 0.2.0. Falls back to Group members/owners $ref (same
 * membership for a group-backed team) only when Graph answers "navigation bind ...
 * missing", the path every 0.2.0 add took while the bind key was scrubbed. Any
 * other error, 403 included, surfaces: Graph checks an app's permissions before it
 * reads the body, so an app without a TeamMember permission most likely got the
 * same 403 from 0.2.0, and a directory $ref would route around the refusal (for
 * example an owner add when the app holds only TeamMember.ReadWriteNonOwnerRole.All
 * plus Group.ReadWrite.All).
 * Binds by AAD object id (as createChannel does): a UPN is resolved first
 * (encoded in the lookup path), so no caller string lands inside users('...').
 */
export async function addMember(
  creds: TenantCreds,
  opts: { teamId: string; user: string; roles?: string[] },
): Promise<GraphMember> {
  const teamId = requireId(opts.teamId, 'teamId');
  const user = (opts.user ?? '').trim();
  if (!user) throw new SafetyError('user is required (UPN or AAD object id)');
  const roles = (opts.roles ?? ['member']).map((r) => String(r).trim()).filter(Boolean);
  const rolesOrMember = roles.length > 0 ? roles : ['member'];
  const isOwner = rolesOrMember.map((r) => r.toLowerCase()).includes('owner');
  const graphRoles = isOwner ? ['owner'] : [];

  const userId = await resolveUserId(creds, user);
  const userBind = `https://graph.microsoft.com/v1.0/users('${userId}')`;

  const res = await graphFetch(creds, `/teams/${encodeURIComponent(teamId)}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      '@odata.type': '#microsoft.graph.aadUserConversationMember',
      roles: graphRoles,
      'user@odata.bind': userBind,
    }),
  });

  if (res.ok) {
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('json')) {
      return (await res.json()) as GraphMember;
    }
    // 204-ish success without body
    return {
      userId,
      roles: rolesOrMember,
      email: isGuid(user) ? undefined : user,
    };
  }

  const text = await res.text().catch(() => '');
  if (!isNavigationBindError(text)) {
    throw new Error(
      `Graph POST /teams/{id}/members → HTTP ${res.status}: ${sanitizeErrorBody(text)}`,
    );
  }

  // Group API fallback
  if (isOwner) {
    await addGroupOwnerRef(creds, teamId, userId);
  } else {
    await addGroupMemberRef(creds, teamId, userId);
  }

  return {
    userId,
    roles: rolesOrMember,
    email: isGuid(user) ? undefined : user,
  };
}

/**
 * Remove a member. Refuses if they appear to be the last owner
 * (best-effort check via listMembers first).
 *
 * `membershipId` may be a Teams membership id (base64-ish) OR a user object id.
 * Prefers DELETE /teams/{id}/members/{membershipId}; falls back to Group
 * members/owners $ref delete when needed.
 */
export async function removeMember(
  creds: TenantCreds,
  opts: { teamId: string; membershipId: string },
): Promise<void> {
  const teamId = requireId(opts.teamId, 'teamId');
  const membershipId = requireId(opts.membershipId, 'membershipId');

  let members: GraphMember[] | null = null;
  let target: GraphMember | undefined;
  try {
    members = await listMembers(creds, teamId);
    target =
      members.find((m) => m.id === membershipId) ?? members.find((m) => m.userId === membershipId);
    if (target?.roles?.includes('owner')) {
      const ownerCount = members.filter((m) => m.roles?.includes('owner')).length;
      if (ownerCount <= 1) {
        throw new SafetyError('Refusing to remove the last owner of the team');
      }
    }
  } catch (e) {
    if (e instanceof SafetyError) throw e;
    // If list fails, still attempt delete — Graph may enforce
  }

  // Prefer Teams membership delete when membershipId is not a bare user GUID,
  // or when listMembers located a membership row by id.
  const looksLikeUserGuid = isGuid(membershipId);
  const teamsMembershipId =
    target?.id && target.id === membershipId
      ? target.id
      : !looksLikeUserGuid
        ? membershipId
        : target?.id;

  if (teamsMembershipId) {
    const res = await graphFetch(
      creds,
      `/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(teamsMembershipId)}`,
      { method: 'DELETE' },
    );
    if (res.ok || res.status === 204) {
      return;
    }
    // fall through to Group API on failure
    await res.text().catch(() => '');
  }

  const userId =
    target?.userId && isGuid(target.userId)
      ? target.userId
      : looksLikeUserGuid
        ? membershipId
        : undefined;

  if (!userId) {
    throw new Error(
      `Graph DELETE member failed and could not resolve user id from membershipId=${membershipId}`,
    );
  }

  const isOwner = target?.roles?.includes('owner') ?? false;
  if (isOwner) {
    const ownerDel = await deleteGroupRef(creds, teamId, userId, 'owners');
    if (!ownerDel.ok) {
      throw new Error(
        `Graph DELETE /groups/{id}/owners/{userId}/$ref → HTTP ${ownerDel.status}: ${sanitizeErrorBody(ownerDel.text)}`,
      );
    }
  }

  const memberDel = await deleteGroupRef(creds, teamId, userId, 'members');
  if (!memberDel.ok && !isOwner) {
    throw new Error(
      `Graph DELETE /groups/{id}/members/{userId}/$ref → HTTP ${memberDel.status}: ${sanitizeErrorBody(memberDel.text)}`,
    );
  }
  // Owners are also members; member delete may 404 after owner remove — ok.
}

/**
 * Channel type for the channel-member tools; fails closed (SafetyError) when it
 * cannot be read, and refuses a standard channel, whose members are the team's.
 */
async function memberChannelType(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string },
  action: 'add' | 'remove',
): Promise<string> {
  let channel: GraphChannel;
  try {
    channel = await getChannel(creds, opts);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new SafetyError(`Refusing to ${action}: could not read the channel's type (${msg})`);
  }
  const type = (channel?.membershipType ?? '').trim().toLowerCase();
  if (type === 'standard') {
    throw new SafetyError(
      `channel ${opts.channelId} is a standard channel; its members are the team's members ` +
        `(use teams_${action}_member)`,
    );
  }
  return type;
}

/**
 * Add a user to a PRIVATE channel:
 * POST /teams/{t}/channels/{c}/members with an aadUserConversationMember
 * (roles [] or, only with `allowOwner`, ["owner"]; user@odata.bind). The channel
 * type is read first and anything but private is refused, including when it cannot
 * be read: a standard channel's members are the team's, and a shared channel would
 * admit in-tenant users outside the team (and its owners can share it with other
 * organisations). The body never carries a tenantId, so no cross-tenant members.
 */
export async function addChannelMember(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string; user: string; role?: string; allowOwner?: boolean },
): Promise<GraphMember> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const roles = channelMemberRoles(opts.role, opts.allowOwner === true);
  const user = (opts.user ?? '').trim();
  if (!user) throw new SafetyError('user is required (UPN or AAD object id)');

  const type = await memberChannelType(creds, { teamId, channelId }, 'add');
  if (type !== 'private') {
    throw new SafetyError(
      `channel ${channelId} is ${type ? `a ${type}` : 'not a private'} channel; ` +
        `teams_add_channel_member adds members to private channels only`,
    );
  }

  const userId = await resolveUserId(creds, user);
  const created = await graphJson<GraphMember | undefined>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/members`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        '@odata.type': '#microsoft.graph.aadUserConversationMember',
        roles,
        'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${userId}')`,
      }),
    },
  );
  return created ?? { userId, roles, email: isGuid(user) ? undefined : user };
}

/**
 * Remove a member from a private or shared channel.
 * `membershipId` is the conversationMember id or the user's AAD object id (mapped
 * through the member list). Fails closed: refuses when the channel type cannot be
 * read or is not private/shared (a standard channel's members are the team's, and
 * for General that membership is the team membership), when the member list cannot
 * be read, when the id is not a member, and when it is the channel's last owner.
 */
export async function removeChannelMember(
  creds: TenantCreds,
  opts: { teamId: string; channelId: string; membershipId: string },
): Promise<{ id: string; userId?: string }> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = requireId(opts.channelId, 'channelId');
  const membershipId = requireId(opts.membershipId, 'membershipId');

  const type = await memberChannelType(creds, { teamId, channelId }, 'remove');
  if (type !== 'private' && type !== 'shared') {
    throw new SafetyError(
      `channel ${channelId} is ${type ? `a ${type}` : 'not a private or shared'} channel; ` +
        `teams_remove_channel_member removes members of private and shared channels only`,
    );
  }

  let members: GraphMember[];
  try {
    members = await listChannelMembers(creds, { teamId, channelId });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new SafetyError(`Refusing to remove: could not read the channel's members (${msg})`);
  }
  const target =
    members.find((m) => m.id === membershipId) ?? members.find((m) => m.userId === membershipId);
  if (!target?.id) {
    throw new SafetyError(
      `'${membershipId}' is not a member of channel ${channelId} (see teams_list_channel_members)`,
    );
  }
  if (target.roles?.includes('owner')) {
    const ownerCount = members.filter((m) => m.roles?.includes('owner')).length;
    if (ownerCount <= 1) {
      throw new SafetyError('Refusing to remove the last owner of the channel');
    }
  }

  await graphJson<void>(
    creds,
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}` +
      `/members/${encodeURIComponent(target.id)}`,
    { method: 'DELETE' },
  );
  return { id: target.id, userId: target.userId };
}

/**
 * Install pinned Teams app into a team. App id is server-pinned only.
 * The id is the org app catalog id (teamsApp id), not the manifest id.
 *
 * Private and shared channels do not inherit a team install, and Graph has no
 * channel-scoped installedApps write (…/channels/{id}/installedApps is not a
 * real segment). A person must add the app in Teams: Manage channel → Apps.
 */
export async function installApp(
  creds: TenantCreds,
  opts: {
    teamId: string;
    pinnedAppId: string;
    callerAppId?: string | null;
    channelId?: string | null;
  },
): Promise<{ id?: string; teamsAppId?: string } | Record<string, unknown>> {
  const teamId = requireId(opts.teamId, 'teamId');
  const channelId = (opts.channelId ?? '').trim();
  if (channelId) {
    throw new SafetyError(
      'Graph cannot install a Teams app into a private or shared channel ' +
        `(channel_id=${channelId}). Team installs do not appear there either. ` +
        'In Teams: open that channel → ⋯ → Manage channel → Apps → Add an app. ' +
        'The package must declare private/shared channel support ' +
        '(supportsChannelFeatures tier1, or supportedChannelTypes on older manifests).',
    );
  }
  const appId = resolveInstallAppId(opts.pinnedAppId, opts.callerAppId);
  const path = `/teams/${encodeURIComponent(teamId)}/installedApps`;

  const res = await graphFetch(creds, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      'teamsApp@odata.bind': `https://graph.microsoft.com/v1.0/appCatalogs/teamsApps/${appId}`,
    }),
  });

  if (res.ok) {
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('json')) {
      return (await res.json()) as { id?: string; teamsAppId?: string };
    }
    return {};
  }

  const text = await res.text().catch(() => '');
  const catalogHint =
    res.status === 400 || res.status === 404
      ? ` (check TEAMS_PINNED_APP_ID=${appId} is the org app catalog id from /appCatalogs/teamsApps, not the manifest id)`
      : '';
  throw new Error(
    `Graph POST /teams/{id}/installedApps → HTTP ${res.status}: ${sanitizeErrorBody(text)}${catalogHint}`,
  );
}

export function requireId(raw: string | undefined, name: string): string {
  const id = (raw ?? '').trim();
  if (!id) throw new SafetyError(`${name} is required`);
  if (id.includes('/') || id.includes('..')) {
    throw new SafetyError(`${name} contains invalid characters`);
  }
  return id;
}

// Re-export pure helpers used by server for convenience
export {
  assertTranscriptByteCap,
  channelMemberRoles,
  clampMessagePages,
  clampMessagesPage,
  normalizeMembershipType,
  resolveInstallAppId,
  validateCreateTeamArgs,
  writesGateMessage,
} from './policy.js';
