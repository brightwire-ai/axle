/**
 * Google Meet transcripts for mcp-gdrive.
 *
 * Meet saves the transcript in the organizer's My Drive ('Meet Recordings'), outside
 * FOLDER_ALLOWLIST, and the tenant Drive token has no user subject. These reads
 * impersonate one organizer from int--gdrive--<slug>--MEET_ORGANIZERS and take a
 * separate access token whose scopes are only MEET_SCOPES. The tenant Drive scope is
 * never sent on this path. A missing, empty or malformed list, or an organizer that
 * is not on it exactly (case-insensitive), refuses before any Google call.
 *
 * Transcript entries (conferenceRecords.transcripts.entries) are kept about 30 days
 * after the conference ends. Older meetings are read from the exported Google Doc
 * (docsDestination.document, a Docs document id) with Drive files.get and
 * files.export text/plain. That call uses drive.meet.readonly, the scope Google
 * documents for files Meet created. drive.readonly is not requested: it would widen
 * the token to the rest of the organizer's Drive, and the Meet scope already covers
 * this Doc. The document tools keep their own Drive token and their own scope.
 *
 * Both identity modes sign this assertion the same way as Drive: service-account-key
 * signs locally, keyless-dwd calls IAM signJwt as DWD_GSA_EMAIL. The cache key in
 * accessToken includes scope and subject, so the organizer token is not the Drive token.
 */

import { type AuthOptions, accessToken, GoogleApiError } from './google-auth.js';
import { getFetch } from './http.js';
import {
  DENIED_TRANSCRIPT,
  MISSING_ACTOR,
  meetVisibleToActor,
  type PersonScopeDecision,
} from './person-scope.js';
import {
  assertDriveId,
  clampMaxResults,
  escapeDriveQuery,
  type GdrivePolicy,
  SafetyError,
  scrubText,
} from './policy.js';
import { assertMeetOrganizer, type TenantCreds } from './tenants.js';

export const MEET_SCOPES = [
  'https://www.googleapis.com/auth/meetings.space.readonly',
  'https://www.googleapis.com/auth/drive.meet.readonly',
] as const;

export const MEET_DWD_HINT =
  'domain-wide delegation is not authorized for this client id (Workspace Admin console: Security, then API controls, then Domain-wide delegation), or the platform identity lacks iam.serviceAccounts.signJwt. Scopes: https://www.googleapis.com/auth/meetings.space.readonly https://www.googleapis.com/auth/drive.meet.readonly';

export const ENTRIES_EXPIRED_NOTE =
  'Transcript entries are kept about 30 days after the conference ends; older meetings are available only as the exported Google Doc.';

const GDOC_MIME = 'application/vnd.google-apps.document';
const DAY_MS = 86_400_000;
const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 366;
const ENTRY_PAGE_SIZE = 100;
const MAX_ENTRY_PAGES = 20;
const MAX_CHILD_PAGES = 5;
const TRANSCRIPT_NAME_RE =
  /^conferenceRecords\/[A-Za-z0-9_-]{1,128}\/transcripts\/[A-Za-z0-9_-]{1,128}$/;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/;
const READER_MSG =
  'Meet transcripts impersonate an allowlisted organizer; the shared-drive-reader profile cannot impersonate a Workspace user. No Google call was made.';

export type MeetOptions = GdrivePolicy & { now?: () => number; person?: PersonScopeDecision };

interface ConferenceRecord {
  name?: string;
  startTime?: string;
  endTime?: string;
  expireTime?: string;
  space?: string;
}
interface Space {
  meetingCode?: string;
  meetingUri?: string;
}
interface DocsDestination {
  document?: string;
  exportUri?: string;
}
interface Transcript {
  name?: string;
  state?: string;
  startTime?: string;
  endTime?: string;
  docsDestination?: DocsDestination;
}
interface TranscriptEntry {
  participant?: string;
  text?: string;
  startTime?: string;
}
interface Participant {
  name?: string;
  email?: string;
  signedinUser?: { displayName?: string; user?: string; email?: string };
  anonymousUser?: { displayName?: string };
  phoneUser?: { displayName?: string };
}

function refuseMeetPerson(opts: MeetOptions): void {
  if (opts.person?.kind === 'refuse') throw new SafetyError(opts.person.error || MISSING_ACTOR);
}

async function conferenceVisible(
  creds: TenantCreds,
  organizer: string,
  conferenceName: string,
  opts: MeetOptions,
): Promise<boolean> {
  const person = opts.person;
  if (!person || person.kind === 'off' || person.kind === 'service') return true;
  if (person.kind === 'refuse') return false;
  if (organizer.trim().toLowerCase() === person.email) return true;
  if (!/^conferenceRecords\/[A-Za-z0-9_-]{1,128}$/.test(conferenceName)) return false;
  const people = await listAll<Participant>(
    creds,
    organizer,
    'Meet participants.list',
    `/${conferenceName}/participants`,
    'participants',
    opts,
  );
  return meetVisibleToActor(organizer, people, person.email, person.subject);
}
interface DriveFile {
  id?: string;
  name?: string;
  mimeType?: string;
  modifiedTime?: string;
  webViewLink?: string;
  trashed?: boolean;
}

export interface TranscriptLine {
  participant?: string;
  text?: string;
  startTime?: string;
}

/** One speaker turn per line: `[startTime] Display Name: text`. Blank turns are dropped. */
export function formatTranscriptEntries(
  entries: TranscriptLine[],
  names: ReadonlyMap<string, string>,
): string {
  const lines: string[] = [];
  for (const e of entries) {
    const text = (e.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const who = (e.participant && names.get(e.participant)) || 'Unknown participant';
    const when = (e.startTime ?? '').trim();
    lines.push(when ? `[${when}] ${who}: ${text}` : `${who}: ${text}`);
  }
  return lines.join('\n');
}

/** DocsDestination.document is the Docs document id. A `docs/` prefix is stripped if present. */
export function documentIdFromDestination(document: string | undefined): string | null {
  if (!document) return null;
  const raw = document.startsWith('docs/') ? document.slice('docs/'.length) : document;
  return /^[A-Za-z0-9_-]{1,128}$/.test(raw) ? raw : null;
}

export function participantDisplayName(p: Participant): string {
  return (
    p.signedinUser?.displayName ||
    p.anonymousUser?.displayName ||
    p.phoneUser?.displayName ||
    'Unknown participant'
  );
}

/** An RFC 3339 timestamp or a date (YYYY-MM-DD, read as UTC midnight). */
export function parseMeetTime(raw: unknown, field: string): Date | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!RFC3339_RE.test(v))
    throw new SafetyError(
      `${field} must be an RFC 3339 time (2026-09-01T15:00:00Z) or a date (2026-09-01)`,
    );
  const d = new Date(v.length === 10 ? `${v}T00:00:00Z` : v);
  if (Number.isNaN(d.getTime())) throw new SafetyError(`${field} '${v}' is not a valid time`);
  return d;
}

/** Default window is the 30 days entries are kept, ending at `now`. At most 366 days. */
export function transcriptWindow(
  timeMin: unknown,
  timeMax: unknown,
  now: number,
): { min: Date; max: Date } {
  const max = parseMeetTime(timeMax, 'timeMax') ?? new Date(now);
  const min =
    parseMeetTime(timeMin, 'timeMin') ?? new Date(max.getTime() - DEFAULT_WINDOW_DAYS * DAY_MS);
  if (max.getTime() <= min.getTime()) throw new SafetyError('timeMax must be after timeMin');
  if (max.getTime() - min.getTime() > MAX_WINDOW_DAYS * DAY_MS)
    throw new SafetyError(
      `the window is longer than ${MAX_WINDOW_DAYS} days; list a shorter range`,
    );
  return { min, max };
}

function normalizeMeetingCode(raw: unknown): string {
  if (raw == null || raw === '') return '';
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!v) return '';
  if (!/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(v))
    throw new SafetyError('meetingCode must look like abc-defg-hij');
  return v;
}

function assertPageToken(raw: unknown): string {
  if (raw == null || raw === '') return '';
  const t = typeof raw === 'string' ? raw.trim() : '';
  if (!t) return '';
  if (t.length > 2048 || !/^[A-Za-z0-9_\-~.+/=:]+$/.test(t))
    throw new SafetyError('pageToken contains invalid characters');
  return t;
}

function assertSearchTerm(raw: unknown, field: string): string {
  if (raw == null || raw === '') return '';
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!v) return '';
  if (v.length > 200) throw new SafetyError(`${field} is longer than 200 characters`);
  // eslint-disable-next-line no-control-regex
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[\u0000-\u001f]/.test(v)) throw new SafetyError(`${field} contains control characters`);
  return v;
}

function capText(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max
    ? { text: text.slice(0, max), truncated: true }
    : { text, truncated: false };
}

/**
 * Allowlist first, then the reader profile, both before any Google call.
 * Returns the organizer email the assertion will impersonate.
 */
function requireOrganizer(creds: TenantCreds, raw: unknown): string {
  const organizer = assertMeetOrganizer(creds, raw);
  if (creds.authProfile === 'shared-drive-reader') throw new SafetyError(READER_MSG);
  return organizer;
}

async function meetToken(
  creds: TenantCreds,
  organizer: string,
  opts: MeetOptions,
): Promise<string> {
  const auth: AuthOptions = { ...opts, scopes: [...MEET_SCOPES], delegationHint: MEET_DWD_HINT };
  return accessToken({ ...creds, subject: organizer }, auth);
}

async function meetFetch(
  creds: TenantCreds,
  organizer: string,
  step: string,
  url: string,
  accept: string,
  opts: MeetOptions,
): Promise<Response> {
  const token = await meetToken(creds, organizer, opts);
  const res = await getFetch()(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: accept },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const detail = scrubText(text.replace(/\s+/g, ' ').trim(), 120);
    throw new GoogleApiError(
      step,
      res.status,
      detail,
      res.status === 403 ? MEET_DWD_HINT : undefined,
    );
  }
  return res;
}

async function meetJson<T>(
  creds: TenantCreds,
  organizer: string,
  step: string,
  path: string,
  opts: MeetOptions,
): Promise<T> {
  const res = await meetFetch(
    creds,
    organizer,
    step,
    `${opts.meetApiBase}${path}`,
    'application/json',
    opts,
  );
  return (await res.json()) as T;
}

function conferenceFilter(meetingCode: string, min: Date, max: Date): string {
  const parts = [`start_time>="${min.toISOString()}"`, `start_time<="${max.toISOString()}"`];
  if (meetingCode) parts.unshift(`space.meeting_code = "${meetingCode}"`);
  return parts.join(' AND ');
}

async function listConferencePage(
  creds: TenantCreds,
  organizer: string,
  filter: string,
  pageSize: number,
  pageToken: string,
  opts: MeetOptions,
): Promise<{ conferenceRecords: ConferenceRecord[]; nextPageToken?: string }> {
  const params = new URLSearchParams({ pageSize: String(pageSize), filter });
  if (pageToken) params.set('pageToken', pageToken);
  return meetJson(
    creds,
    organizer,
    'Meet conferenceRecords.list',
    `/conferenceRecords?${params}`,
    opts,
  );
}

async function spaceOf(
  creds: TenantCreds,
  organizer: string,
  space: string,
  opts: MeetOptions,
): Promise<Space | null> {
  if (!/^spaces\/[A-Za-z0-9_-]{1,128}$/.test(space)) return null;
  try {
    return await meetJson<Space>(creds, organizer, 'Meet spaces.get', `/${space}`, opts);
  } catch (e: unknown) {
    if (e instanceof GoogleApiError && e.status === 404) return null;
    throw e;
  }
}

export async function listConferences(
  creds: TenantCreds,
  args: {
    organizer?: string;
    timeMin?: string;
    timeMax?: string;
    meetingCode?: string;
    maxResults?: number;
    pageToken?: string;
  },
  opts: MeetOptions,
) {
  const organizer = requireOrganizer(creds, args.organizer);
  refuseMeetPerson(opts);
  const { min, max } = transcriptWindow(args.timeMin, args.timeMax, (opts.now ?? Date.now)());
  const meetingCode = normalizeMeetingCode(args.meetingCode);
  const pageSize = clampMaxResults(args.maxResults, opts.maxResults);
  const pageToken = assertPageToken(args.pageToken);
  const page = await listConferencePage(
    creds,
    organizer,
    conferenceFilter(meetingCode, min, max),
    pageSize,
    pageToken,
    opts,
  );
  const conferences = [];
  for (const rec of page.conferenceRecords ?? []) {
    if (!(await conferenceVisible(creds, organizer, rec.name ?? '', opts))) continue;
    const space = await spaceOf(creds, organizer, rec.space ?? '', opts);
    conferences.push({
      name: rec.name ?? '',
      startTime: rec.startTime ?? '',
      endTime: rec.endTime ?? '',
      expireTime: rec.expireTime ?? '',
      space: rec.space ?? '',
      meetingCode: space?.meetingCode ?? '',
      meetingUri: space?.meetingUri ?? '',
    });
  }
  return {
    organizer,
    timeMin: min.toISOString(),
    timeMax: max.toISOString(),
    meetingCode,
    conferences,
    ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
  };
}

async function listAll<T>(
  creds: TenantCreds,
  organizer: string,
  step: string,
  path: string,
  field: string,
  opts: MeetOptions,
): Promise<T[]> {
  const out: T[] = [];
  let pageToken = '';
  for (let i = 0; i < MAX_CHILD_PAGES; i++) {
    const params = new URLSearchParams({ pageSize: '100' });
    if (pageToken) params.set('pageToken', pageToken);
    const body = await meetJson<Record<string, unknown>>(
      creds,
      organizer,
      step,
      `${path}?${params}`,
      opts,
    );
    const rows = body[field];
    if (Array.isArray(rows)) out.push(...(rows as T[]));
    const next = typeof body.nextPageToken === 'string' ? body.nextPageToken : '';
    if (!next) return out;
    pageToken = next;
  }
  return out;
}

async function driveFile(
  creds: TenantCreds,
  organizer: string,
  fileId: string,
  opts: MeetOptions,
): Promise<DriveFile> {
  const id = assertDriveId(fileId, 'documentId');
  const params = new URLSearchParams({
    fields: 'id,name,mimeType,modifiedTime,webViewLink,trashed',
    supportsAllDrives: 'true',
  });
  const res = await meetFetch(
    creds,
    organizer,
    'Drive files.get',
    `${opts.driveApiBase}/files/${encodeURIComponent(id)}?${params}`,
    'application/json',
    opts,
  );
  return (await res.json()) as DriveFile;
}

async function exportDocText(
  creds: TenantCreds,
  organizer: string,
  fileId: string,
  opts: MeetOptions,
): Promise<string> {
  const params = new URLSearchParams({ mimeType: 'text/plain', supportsAllDrives: 'true' });
  const res = await meetFetch(
    creds,
    organizer,
    'Drive files.export',
    `${opts.driveApiBase}/files/${encodeURIComponent(fileId)}/export?${params}`,
    'text/plain',
    opts,
  );
  return (await res.text()).replace(/^\uFEFF/, '');
}

function matchesTitle(title: string, query: string): boolean {
  if (!query) return true;
  return title.toLowerCase().includes(query.toLowerCase());
}

function matchesAttendee(names: string[], query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return names.some((n) => n.toLowerCase().includes(q));
}

async function searchMeetDocs(
  creds: TenantCreds,
  organizer: string,
  min: Date,
  max: Date,
  title: string,
  pageSize: number,
  opts: MeetOptions,
): Promise<{ files: DriveFile[]; truncated: boolean }> {
  const clauses = [
    'trashed = false',
    `mimeType = '${GDOC_MIME}'`,
    `modifiedTime >= '${min.toISOString()}'`,
    `modifiedTime <= '${max.toISOString()}'`,
  ];
  if (title) clauses.push(`name contains '${escapeDriveQuery(title)}'`);
  const params = new URLSearchParams({
    q: clauses.join(' and '),
    pageSize: String(pageSize),
    fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)',
    supportsAllDrives: 'true',
  });
  const res = await meetFetch(
    creds,
    organizer,
    'Drive files.list',
    `${opts.driveApiBase}/files?${params}`,
    'application/json',
    opts,
  );
  const body = (await res.json()) as { files?: DriveFile[]; nextPageToken?: string };
  return { files: body.files ?? [], truncated: body.nextPageToken !== undefined };
}

export async function listTranscripts(
  creds: TenantCreds,
  args: {
    organizer?: string;
    timeMin?: string;
    timeMax?: string;
    meetingCode?: string;
    title?: string;
    attendee?: string;
    maxResults?: number;
    pageToken?: string;
  },
  opts: MeetOptions,
) {
  const organizer = requireOrganizer(creds, args.organizer);
  refuseMeetPerson(opts);
  const { min, max } = transcriptWindow(args.timeMin, args.timeMax, (opts.now ?? Date.now)());
  const meetingCode = normalizeMeetingCode(args.meetingCode);
  const title = assertSearchTerm(args.title, 'title');
  const attendee = assertSearchTerm(args.attendee, 'attendee');
  const pageSize = clampMaxResults(args.maxResults, opts.maxResults);
  const pageToken = assertPageToken(args.pageToken);
  const page = await listConferencePage(
    creds,
    organizer,
    conferenceFilter(meetingCode, min, max),
    pageSize,
    pageToken,
    opts,
  );
  const transcripts = [];
  const seenDocs = new Set<string>();
  for (const rec of page.conferenceRecords ?? []) {
    const parent = rec.name ?? '';
    if (!/^conferenceRecords\/[A-Za-z0-9_-]{1,128}$/.test(parent)) continue;
    const [rows, people] = await Promise.all([
      listAll<Transcript>(
        creds,
        organizer,
        'Meet transcripts.list',
        `/${parent}/transcripts`,
        'transcripts',
        opts,
      ),
      listAll<Participant>(
        creds,
        organizer,
        'Meet participants.list',
        `/${parent}/participants`,
        'participants',
        opts,
      ),
    ]);
    const attendees = people.map(participantDisplayName);
    if (
      opts.person?.kind === 'human' &&
      !meetVisibleToActor(organizer, people, opts.person.email, opts.person.subject)
    ) {
      continue;
    }
    for (const t of rows) {
      const documentId = documentIdFromDestination(t.docsDestination?.document);
      let docTitle = '';
      let modifiedTime = '';
      let exportUri = t.docsDestination?.exportUri ?? '';
      if (documentId) {
        try {
          const meta = await driveFile(creds, organizer, documentId, opts);
          docTitle = meta.name ?? '';
          modifiedTime = meta.modifiedTime ?? '';
          exportUri = meta.webViewLink || exportUri;
        } catch (e: unknown) {
          // A deleted Doc leaves the transcript row. Any other error, including a 403 that names
          // the Meet scopes, stops the call: drive.meet.readonly must be able to read the export.
          if (!(e instanceof GoogleApiError) || e.status !== 404) throw e;
        }
      }
      if (!matchesTitle(docTitle, title) || !matchesAttendee(attendees, attendee)) continue;
      if (documentId) seenDocs.add(documentId);
      transcripts.push({
        name: t.name ?? '',
        conferenceRecord: parent,
        state: t.state ?? '',
        startTime: t.startTime ?? rec.startTime ?? '',
        endTime: t.endTime ?? rec.endTime ?? '',
        title: docTitle,
        documentId,
        exportUri,
        modifiedTime,
        attendees,
        entriesAvailable: true,
        source: 'meet' as const,
      });
    }
  }
  let driveTruncated = false;
  // Expired conference records are not in the Meet API. The exported Doc remains, and
  // drive.meet.readonly lists only files Meet created. A meeting code has no Drive field,
  // and an attendee match needs participant names, which entries carry for ~30 days.
  if (!pageToken && !meetingCode && !attendee) {
    const drive = await searchMeetDocs(creds, organizer, min, max, title, pageSize, opts);
    driveTruncated = drive.truncated;
    for (const f of drive.files) {
      const id = f.id ?? '';
      if (!id || seenDocs.has(id)) continue;
      if (!matchesTitle(f.name ?? '', title)) continue;
      // Expired records have no participant list. Under enforce, only the organizer (or a
      // service identity) may see those Docs; attendees fail closed.
      if (opts.person?.kind === 'human' && organizer.trim().toLowerCase() !== opts.person.email) {
        continue;
      }
      transcripts.push({
        name: null,
        conferenceRecord: null,
        state: null,
        startTime: null,
        endTime: null,
        title: f.name ?? '',
        documentId: id,
        exportUri: f.webViewLink ?? '',
        modifiedTime: f.modifiedTime ?? '',
        attendees: [],
        entriesAvailable: false,
        source: 'drive' as const,
      });
    }
  }
  return {
    organizer,
    timeMin: min.toISOString(),
    timeMax: max.toISOString(),
    meetingCode,
    title,
    attendee,
    transcripts,
    ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
    ...(driveTruncated ? { driveTruncated: true } : {}),
  };
}

async function listAllEntries(
  creds: TenantCreds,
  organizer: string,
  name: string,
  opts: MeetOptions,
): Promise<{ entries: TranscriptEntry[]; truncated: boolean }> {
  const entries: TranscriptEntry[] = [];
  let pageToken = '';
  for (let i = 0; i < MAX_ENTRY_PAGES; i++) {
    const params = new URLSearchParams({ pageSize: String(ENTRY_PAGE_SIZE) });
    if (pageToken) params.set('pageToken', pageToken);
    const body = await meetJson<{ transcriptEntries?: TranscriptEntry[]; nextPageToken?: string }>(
      creds,
      organizer,
      'Meet transcript entries.list',
      `/${name}/entries?${params}`,
      opts,
    );
    entries.push(...(body.transcriptEntries ?? []));
    if (!body.nextPageToken) return { entries, truncated: false };
    pageToken = body.nextPageToken;
  }
  return { entries, truncated: true };
}

export async function getTranscript(
  creds: TenantCreds,
  args: { organizer?: string; name?: string; documentId?: string },
  opts: MeetOptions,
) {
  const organizer = requireOrganizer(creds, args.organizer);
  refuseMeetPerson(opts);
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  const documentIdArg = typeof args.documentId === 'string' ? args.documentId.trim() : '';
  if (!name && !documentIdArg)
    throw new SafetyError(
      'name (conferenceRecords/<id>/transcripts/<id>) or documentId is required',
    );
  if (name && !TRANSCRIPT_NAME_RE.test(name))
    throw new SafetyError(
      'name must be a transcript resource name (conferenceRecords/<id>/transcripts/<id>)',
    );
  if (documentIdArg) assertDriveId(documentIdArg, 'documentId');

  let transcript: Transcript | null = null;
  let entriesNote = '';
  if (name) {
    try {
      transcript = await meetJson<Transcript>(
        creds,
        organizer,
        'Meet transcripts.get',
        `/${name}`,
        opts,
      );
    } catch (e: unknown) {
      if (e instanceof GoogleApiError && e.status === 404) entriesNote = ENTRIES_EXPIRED_NOTE;
      else throw e;
    }
  } else {
    entriesNote = ENTRIES_EXPIRED_NOTE;
  }

  const names = new Map<string, string>();
  let entries: TranscriptEntry[] = [];
  let entriesTruncated = false;
  if (transcript && name) {
    const parent = name.slice(0, name.indexOf('/transcripts/'));
    const people = await listAll<Participant>(
      creds,
      organizer,
      'Meet participants.list',
      `/${parent}/participants`,
      'participants',
      opts,
    );
    for (const p of people) if (p.name) names.set(p.name, participantDisplayName(p));
    if (
      opts.person?.kind === 'human' &&
      !meetVisibleToActor(organizer, people, opts.person.email, opts.person.subject)
    ) {
      throw new SafetyError(DENIED_TRANSCRIPT);
    }
    try {
      const listed = await listAllEntries(creds, organizer, name, opts);
      entries = listed.entries;
      entriesTruncated = listed.truncated;
    } catch (e: unknown) {
      if (e instanceof GoogleApiError && e.status === 404) entriesNote = ENTRIES_EXPIRED_NOTE;
      else throw e;
    }
  }

  const documentId =
    documentIdArg || documentIdFromDestination(transcript?.docsDestination?.document) || '';
  let docName = '';
  let docText = '';
  let docTruncated = false;
  let exportUri = transcript?.docsDestination?.exportUri ?? '';
  let modifiedTime = '';
  if (documentId) {
    if (opts.person?.kind === 'human' && organizer.trim().toLowerCase() !== opts.person.email) {
      if (!transcript) throw new SafetyError(DENIED_TRANSCRIPT);
    }
    const meta = await driveFile(creds, organizer, documentId, opts);
    if (meta.trashed) throw new SafetyError(`document '${documentId}' is in the trash`);
    if (meta.mimeType && meta.mimeType !== GDOC_MIME)
      throw new SafetyError(`document '${documentId}' is not a Google Doc`);
    docName = meta.name ?? '';
    exportUri = meta.webViewLink || exportUri;
    modifiedTime = meta.modifiedTime ?? '';
    const raw = await exportDocText(creds, organizer, documentId, opts);
    const capped = capText(raw, opts.maxDocChars);
    docText = capped.text;
    docTruncated = capped.truncated;
  } else if (!transcript) {
    throw new SafetyError(
      `transcript '${name}' is no longer available (conference records expire; entries are kept about 30 days). Pass documentId of the exported Google Doc.`,
    );
  }

  const formatted = formatTranscriptEntries(entries, names);
  const cappedEntries = capText(formatted, opts.maxDocChars);
  return {
    organizer,
    name: transcript?.name ?? (name || null),
    state: transcript?.state ?? null,
    startTime: transcript?.startTime ?? null,
    endTime: transcript?.endTime ?? null,
    title: docName,
    documentId: documentId || null,
    exportUri,
    modifiedTime,
    attendees: [...new Set(names.values())],
    entriesText: cappedEntries.text,
    entryCount: entries.length,
    entriesTruncated: entriesTruncated || cappedEntries.truncated,
    entriesNote,
    docText,
    docTruncated,
  };
}
