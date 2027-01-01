/**
 * Drive REST v3 + Docs REST v1 client for mcp-gdrive (raw fetch), bound to one TenantCreds.
 *
 * Every operation first proves the target is inside the tenant's FOLDER_ALLOWLIST subtree
 * (assertWithinAllowlist: the file itself, or one of its ancestors up to GDRIVE_MAX_DEPTH hops,
 * is an allowlisted folder id) and refuses otherwise BEFORE any Drive write or content read.
 * The access token comes from google-auth.ts and is never logged or returned. Response bodies
 * are untrusted user data.
 */
import { applyBrand, assertBrandRequests, brandProfileSchema } from './brand-profile.js';
import {
  type DocsRequest,
  docTables,
  type RenderResult,
  renderMarkdown,
  tableFillRequests,
} from './docs-markdown.js';
import { type AuthOptions, accessToken, GoogleApiError } from './google-auth.js';
import { getFetch } from './http.js';
import { capText, extractDocumentText, UnsupportedDocumentError } from './office-text.js';
import {
  assertDriveId,
  assertName,
  assertWriteText,
  clampMaxResults,
  escapeDriveQuery,
  type GdrivePolicy,
  SafetyError,
  scrubText,
} from './policy.js';
import type { ShareRole, TenantCreds } from './tenants.js';

export type DriveOptions = GdrivePolicy & { now?: () => number };

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const GDOC_MIME = 'application/vnd.google-apps.document';
export const GSHEET_MIME = 'application/vnd.google-apps.spreadsheet';
export const GSLIDES_MIME = 'application/vnd.google-apps.presentation';
export const FILE_FIELDS = 'id,name,mimeType,parents,modifiedTime,webViewLink,size,trashed';
const TEXT_MEDIA_RE = /^text\/|^application\/(json|x-yaml|yaml|xml|toml|markdown|x-markdown)$/i;
const OFFICE_MEDIA_RE =
  /officedocument\.(wordprocessingml|spreadsheetml|presentationml)|^application\/pdf$/i;

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  modifiedTime?: string;
  webViewLink?: string;
  size?: string;
  trashed?: boolean;
}

export interface FileSummary {
  id: string;
  name: string;
  mimeType: string;
  isFolder: boolean;
  modifiedTime?: string;
  webViewLink?: string;
  size?: number;
}

/** Refused before any Drive call: the file is not inside this tenant's allowlisted folders. */
export class FolderNotAllowedError extends Error {
  constructor(
    readonly slug: string,
    readonly fileId: string,
  ) {
    super(
      `file '${fileId}' is not inside tenant '${slug}' allowlisted Drive folders (int--gdrive--${slug}--FOLDER_ALLOWLIST); refusing without touching it (fail closed). Use gdrive_list_folder to find files in scope.`,
    );
    this.name = 'FolderNotAllowedError';
  }
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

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
    throw new SafetyError('refusing a Google path with a . or .. segment; no Google call was made');
  }
}

export async function googleFetch(
  creds: TenantCreds,
  step: string,
  url: string,
  init: RequestInit,
  opts: DriveOptions,
): Promise<Response> {
  assertNoDotSegments(url);
  const token = await accessToken(creds, opts as AuthOptions);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    ...((init.headers as Record<string, string>) ?? {}),
  };
  const res = await getFetch()(url, { ...init, headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new GoogleApiError(step, res.status, scrubText(text.replace(/\s+/g, ' ').trim(), 300));
  }
  return res;
}

export async function driveJson<T>(
  creds: TenantCreds,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  params: Record<string, string>,
  body: unknown,
  opts: DriveOptions,
): Promise<T> {
  const qs = new URLSearchParams({ ...params, supportsAllDrives: 'true' });
  const url = `${opts.driveApiBase}${path}?${qs.toString()}`;
  const res = await googleFetch(
    creds,
    `Drive ${method} ${path.replace(/\/[A-Za-z0-9_-]{6,}(?=\/|$)/g, '/<id>')}`,
    url,
    {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    opts,
  );
  // DELETE answers 204 with no body.
  if (res.status === 204) return {} as T;
  return (await res.json()) as T;
}

export async function docsJson<T>(
  creds: TenantCreds,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  opts: DriveOptions,
): Promise<T> {
  const url = `${opts.docsApiBase}${path}`;
  const res = await googleFetch(
    creds,
    `Docs ${method} ${path.replace(/\/[A-Za-z0-9_-]{6,}(?=\/|:|$)/g, '/<id>')}`,
    url,
    {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    opts,
  );
  return (await res.json()) as T;
}

// ─── Allowlist ───────────────────────────────────────────────────────────────

/** Per-call cache of file metadata so a search does not refetch shared ancestors. */
export type MetaCache = Map<string, DriveFile | null>;

export async function getFileMeta(
  creds: TenantCreds,
  fileId: string,
  opts: DriveOptions,
  cache?: MetaCache,
): Promise<DriveFile> {
  const id = assertDriveId(fileId, 'fileId');
  const hit = cache?.get(id);
  if (hit) return hit;
  const meta = await driveJson<DriveFile>(
    creds,
    'GET',
    `/files/${encodeURIComponent(id)}`,
    { fields: FILE_FIELDS },
    undefined,
    opts,
  );
  cache?.set(id, meta);
  return meta;
}

/** Ancestor metadata during the walk: a 403/404 (not shared with this identity) counts as "not reachable". */
async function ancestorMeta(
  creds: TenantCreds,
  id: string,
  opts: DriveOptions,
  cache: MetaCache,
): Promise<DriveFile | null> {
  if (cache.has(id)) return cache.get(id) ?? null;
  try {
    const meta = await getFileMeta(creds, id, opts, cache);
    return meta;
  } catch (e: unknown) {
    if (e instanceof GoogleApiError && (e.status === 403 || e.status === 404)) {
      cache.set(id, null);
      return null;
    }
    throw e;
  }
}

/**
 * The allowlisted root that contains `meta` (the file itself or an ancestor), or null.
 * Breadth-first over `parents` up to GDRIVE_MAX_DEPTH hops; never consults another tenant's list.
 */
export async function allowedRootFor(
  creds: TenantCreds,
  meta: DriveFile,
  opts: DriveOptions,
  cache: MetaCache = new Map(),
): Promise<string | null> {
  const allow = new Set(creds.folderAllowlist);
  if (allow.has(meta.id)) return meta.id;
  let frontier = [...(meta.parents ?? [])];
  const visited = new Set<string>([meta.id]);
  for (let depth = 0; depth < opts.maxDepth && frontier.length; depth++) {
    const next: string[] = [];
    for (const pid of frontier) {
      if (visited.has(pid)) continue;
      visited.add(pid);
      if (allow.has(pid)) return pid;
      const pm = await ancestorMeta(creds, pid, opts, cache);
      for (const gp of pm?.parents ?? []) if (!visited.has(gp)) next.push(gp);
    }
    frontier = next;
  }
  return null;
}

/** Metadata of `fileId` if it lies inside the tenant's allowlisted folders; FolderNotAllowedError otherwise. */
export async function assertWithinAllowlist(
  creds: TenantCreds,
  fileId: string,
  opts: DriveOptions,
  cache: MetaCache = new Map(),
): Promise<DriveFile & { allowedRoot: string }> {
  const meta = await getFileMeta(creds, fileId, opts, cache);
  if (meta.trashed) throw new FolderNotAllowedError(creds.slug, meta.id);
  const root = await allowedRootFor(creds, meta, opts, cache);
  if (!root) throw new FolderNotAllowedError(creds.slug, meta.id);
  return { ...meta, allowedRoot: root };
}

export async function assertFolder(
  creds: TenantCreds,
  folderId: string,
  opts: DriveOptions,
  field: string,
): Promise<DriveFile & { allowedRoot: string }> {
  const meta = await assertWithinAllowlist(creds, folderId, opts);
  if (meta.mimeType !== FOLDER_MIME)
    throw new SafetyError(`${field} '${meta.id}' is not a folder (${meta.mimeType})`);
  return meta;
}

export function summarize(f: DriveFile): FileSummary {
  const out: FileSummary = {
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    isFolder: f.mimeType === FOLDER_MIME,
  };
  if (f.modifiedTime) out.modifiedTime = f.modifiedTime;
  if (f.webViewLink) out.webViewLink = f.webViewLink;
  if (f.size !== undefined) out.size = Number(f.size);
  return out;
}

// ─── Reads ───────────────────────────────────────────────────────────────────

export async function listFolder(
  creds: TenantCreds,
  folderId: string | undefined,
  opts: DriveOptions,
  maxResults?: number,
  pageToken?: string,
  trashed = false,
) {
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const id = folderId ? assertDriveId(folderId, 'folderId') : creds.folderAllowlist[0]!;
  const folder = await assertFolder(creds, id, opts, 'folderId');
  const pageSize = clampMaxResults(maxResults ?? opts.maxResults, opts.maxResults);
  const res = await driveJson<{ files?: DriveFile[]; nextPageToken?: string }>(
    creds,
    'GET',
    '/files',
    {
      // trashed=true lists what was moved to Trash from this folder, so it can be found and restored.
      q: `'${escapeDriveQuery(folder.id)}' in parents and trashed = ${trashed ? 'true' : 'false'}`,
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      pageSize: String(pageSize),
      orderBy: 'folder,name',
      includeItemsFromAllDrives: 'true',
      // Shared Drive content is outside the default "user" corpus; allowlisted roots are often Shared Drives.
      corpora: 'allDrives',
      ...(pageToken ? { pageToken } : {}),
    },
    undefined,
    opts,
  );
  return {
    folderId: folder.id,
    folderName: folder.name,
    webViewLink: folder.webViewLink,
    ...(trashed ? { trashed: true } : {}),
    files: (res.files ?? []).map(summarize),
    nextPageToken: res.nextPageToken,
  };
}

const EXPORT_MIMES: Record<string, { mimeType: string; extension: string }> = {
  [GSHEET_MIME]: {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: '.xlsx',
  },
  [GSLIDES_MIME]: {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    extension: '.pptx',
  },
};

/** Download an allowlisted binary, or export a Sheet/Slides file, with a hard byte cap. */
export async function downloadFile(creds: TenantCreds, fileId: string, opts: DriveOptions) {
  const meta = await assertWithinAllowlist(creds, fileId, opts);
  if (meta.mimeType === FOLDER_MIME || meta.mimeType === GDOC_MIME) {
    throw new SafetyError(
      `'${meta.id}' is ${meta.mimeType === FOLDER_MIME ? 'a folder' : 'a Google Doc'}; use gdrive_list_folder or gdrive_get_doc`,
    );
  }
  if (meta.size !== undefined && Number(meta.size) > opts.maxDownloadBytes) {
    throw new SafetyError(
      `file size ${meta.size} exceeds GDRIVE_MAX_DOWNLOAD_BYTES (${opts.maxDownloadBytes})`,
    );
  }
  const exported = EXPORT_MIMES[meta.mimeType];
  const params = new URLSearchParams(
    exported
      ? { mimeType: exported.mimeType, supportsAllDrives: 'true' }
      : { alt: 'media', supportsAllDrives: 'true' },
  );
  const suffix = exported ? '/export' : '';
  const res = await googleFetch(
    creds,
    `Drive GET files/<id>${suffix}`,
    `${opts.driveApiBase}/files/${encodeURIComponent(meta.id)}${suffix}?${params}`,
    { method: 'GET', headers: { Accept: '*/*' } },
    opts,
  );
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > opts.maxDownloadBytes) {
    throw new SafetyError(
      `downloaded file size ${bytes.length} exceeds GDRIVE_MAX_DOWNLOAD_BYTES (${opts.maxDownloadBytes})`,
    );
  }
  return {
    id: meta.id,
    name:
      exported && !meta.name.toLowerCase().endsWith(exported.extension)
        ? `${meta.name}${exported.extension}`
        : meta.name,
    mimeType: exported?.mimeType ?? meta.mimeType,
    size: bytes.length,
    modifiedTime: meta.modifiedTime,
    webViewLink: meta.webViewLink,
    base64: bytes.toString('base64'),
  };
}

export async function searchFiles(
  creds: TenantCreds,
  query: string,
  maxResults: number | undefined,
  opts: DriveOptions,
) {
  const term = (query ?? '').trim();
  if (!term) throw new SafetyError('query is required');
  if (term.length > 500) throw new SafetyError('query is longer than 500 characters');
  const pageSize = clampMaxResults(maxResults, opts.maxResults);
  const res = await driveJson<{ files?: DriveFile[]; nextPageToken?: string }>(
    creds,
    'GET',
    '/files',
    {
      q: `fullText contains '${escapeDriveQuery(term)}' and trashed = false`,
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      pageSize: String(pageSize),
      includeItemsFromAllDrives: 'true',
      // Shared Drive content is outside the default "user" corpus; allowlisted roots are often Shared Drives.
      corpora: 'allDrives',
    },
    undefined,
    opts,
  );
  // Drive's `in parents` matches direct children only, so the subtree scope is enforced here:
  // every hit must resolve to an allowlisted root; anything else is dropped silently.
  const cache: MetaCache = new Map();
  const files: (FileSummary & { allowedRoot: string })[] = [];
  for (const f of res.files ?? []) {
    cache.set(f.id, f);
    const root = await allowedRootFor(creds, f, opts, cache);
    if (root) files.push({ ...summarize(f), allowedRoot: root });
  }
  return {
    query: term,
    maxResults: pageSize,
    files,
    scope: creds.folderAllowlist,
    truncated: res.nextPageToken !== undefined,
  };
}

export interface DocText {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  webViewLink?: string;
  text: string;
  textSource: 'google-doc' | 'google-slides' | 'google-sheet' | 'media' | 'office' | 'none';
  textTruncated: boolean;
  note?: string;
}

export async function getDocText(
  creds: TenantCreds,
  fileId: string,
  opts: DriveOptions,
): Promise<DocText> {
  const meta = await assertWithinAllowlist(creds, fileId, opts);
  if (meta.mimeType === FOLDER_MIME)
    throw new SafetyError(`'${meta.id}' is a folder; use gdrive_list_folder`);
  const base = {
    id: meta.id,
    name: meta.name,
    mimeType: meta.mimeType,
    modifiedTime: meta.modifiedTime,
    webViewLink: meta.webViewLink,
  };
  let text = '';
  let textSource: DocText['textSource'] = 'none';
  if (meta.mimeType === GDOC_MIME) {
    const qs = new URLSearchParams({ mimeType: 'text/plain', supportsAllDrives: 'true' });
    const res = await googleFetch(
      creds,
      'Drive GET files/<id>/export',
      `${opts.driveApiBase}/files/${encodeURIComponent(meta.id)}/export?${qs}`,
      { method: 'GET', headers: { Accept: 'text/plain' } },
      opts,
    );
    text = (await res.text()).replace(/^﻿/, '');
    textSource = 'google-doc';
  } else if (meta.mimeType === GSLIDES_MIME || meta.mimeType === GSHEET_MIME) {
    // Slides export every slide's text; Sheets export the first tab as CSV (gdrive_sheet_read reads any range).
    const slides = meta.mimeType === GSLIDES_MIME;
    const qs = new URLSearchParams({
      mimeType: slides ? 'text/plain' : 'text/csv',
      supportsAllDrives: 'true',
    });
    const res = await googleFetch(
      creds,
      'Drive GET files/<id>/export',
      `${opts.driveApiBase}/files/${encodeURIComponent(meta.id)}/export?${qs}`,
      { method: 'GET', headers: { Accept: '*/*' } },
      opts,
    );
    text = (await res.text()).replace(/^\uFEFF/, '');
    textSource = slides ? 'google-slides' : 'google-sheet';
  } else if (TEXT_MEDIA_RE.test(meta.mimeType)) {
    const qs = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' });
    const res = await googleFetch(
      creds,
      'Drive GET files/<id>?alt=media',
      `${opts.driveApiBase}/files/${encodeURIComponent(meta.id)}?${qs}`,
      { method: 'GET', headers: { Accept: '*/*' } },
      opts,
    );
    text = await res.text();
    textSource = 'media';
  } else if (
    OFFICE_MEDIA_RE.test(meta.mimeType) ||
    /\.(docx|docm|pptx|pptm|xlsx|xlsm|pdf)$/i.test(meta.name)
  ) {
    // Word, Excel, PowerPoint and PDF files stored in Drive: download and extract the text in-process.
    if (meta.size !== undefined && Number(meta.size) > opts.maxDownloadBytes) {
      return {
        ...base,
        text: '',
        textSource: 'none',
        textTruncated: false,
        note: `file size ${meta.size} exceeds GDRIVE_MAX_DOWNLOAD_BYTES (${opts.maxDownloadBytes}); open webViewLink`,
      };
    }
    const qs = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' });
    const res = await googleFetch(
      creds,
      'Drive GET files/<id>?alt=media',
      `${opts.driveApiBase}/files/${encodeURIComponent(meta.id)}?${qs}`,
      { method: 'GET', headers: { Accept: '*/*' } },
      opts,
    );
    const bytes = Buffer.from(await res.arrayBuffer());
    try {
      const doc = await extractDocumentText(bytes, meta.name, meta.mimeType, opts.maxDownloadBytes);
      const capped = capText(doc.text, opts.maxDocChars);
      return {
        ...base,
        text: capped.text,
        textSource: 'office',
        textTruncated: capped.truncated,
        ...(doc.warnings.length ? { note: doc.warnings.join('; ') } : {}),
      };
    } catch (e: unknown) {
      if (e instanceof UnsupportedDocumentError)
        return { ...base, text: '', textSource: 'none', textTruncated: false, note: e.message };
      throw e;
    }
  } else {
    return {
      ...base,
      text: '',
      textSource: 'none',
      textTruncated: false,
      note: `binary or non-text file (${meta.mimeType}): content not exported; open webViewLink`,
    };
  }
  const textTruncated = text.length > opts.maxDocChars;
  return {
    ...base,
    text: textTruncated ? text.slice(0, opts.maxDocChars) : text,
    textSource,
    textTruncated,
  };
}

// ─── Writes (the kill switch is checked by the server before these run) ─────

interface DocsDocument {
  documentId: string;
  title?: string;
  revisionId?: string;
  body?: { content?: { startIndex?: number; endIndex?: number }[] };
}

/** Body format of gdrive_create_doc / gdrive_append_doc: markdown (rendered, GW-D5) or plain text as-is. */
export type DocFormat = 'markdown' | 'plain';

export function assertFormat(raw: unknown): DocFormat {
  if (raw === undefined || raw === null || raw === '') return 'markdown';
  if (raw === 'markdown' || raw === 'plain') return raw;
  throw new SafetyError("format must be 'markdown' or 'plain'");
}

/**
 * One atomic Docs batchUpdate. With `requiredRevisionId` Docs refuses the whole batch when the document changed
 * since that revision was read (a concurrent human edit becomes a conflict, never a silent overwrite).
 */
export async function batchUpdate(
  creds: TenantCreds,
  docId: string,
  requests: DocsRequest[],
  opts: DriveOptions,
  requiredRevisionId?: string,
): Promise<string | undefined> {
  const res = await batchUpdateReplies(creds, docId, requests, opts, requiredRevisionId);
  return res.revisionId;
}

export async function batchUpdateReplies(
  creds: TenantCreds,
  docId: string,
  requests: DocsRequest[],
  opts: DriveOptions,
  requiredRevisionId?: string,
) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const res = await docsJson<{ replies?: any[]; writeControl?: { requiredRevisionId?: string } }>(
    creds,
    'POST',
    `/documents/${encodeURIComponent(docId)}:batchUpdate`,
    { requests, ...(requiredRevisionId ? { writeControl: { requiredRevisionId } } : {}) },
    opts,
  );
  return { revisionId: res.writeControl?.requiredRevisionId, replies: res.replies ?? [] };
}

async function insertText(
  creds: TenantCreds,
  docId: string,
  index: number,
  text: string,
  opts: DriveOptions,
): Promise<string | undefined> {
  return batchUpdate(creds, docId, [{ insertText: { location: { index }, text } }], opts);
}

/**
 * Write rendered markdown: the phase-1 batchUpdate, then (only when the body has tables) a re-read of the
 * document and the phase-2 cell fill, whose indices come from Docs itself.
 */
export async function writeMarkdown(
  creds: TenantCreds,
  docId: string,
  rendered: RenderResult,
  firstIndex: number,
  opts: DriveOptions,
  requiredRevisionId?: string,
) {
  const warnings = [...rendered.warnings];
  let revisionId = await batchUpdate(creds, docId, rendered.requests, opts, requiredRevisionId);
  if (rendered.tables.length) {
    const doc = await docsJson<unknown>(
      creds,
      'GET',
      `/documents/${encodeURIComponent(docId)}`,
      undefined,
      opts,
    );
    // The new tables are the first ones from the insertion point on; an edit in the middle of a document
    // has older tables after them, which must not be paired with the new specs.
    const fill = tableFillRequests(
      rendered.tables,
      docTables(doc, firstIndex).slice(0, rendered.tables.length),
      (w) => warnings.push(w),
    );
    if (fill.length) revisionId = await batchUpdate(creds, docId, fill, opts);
  }
  return { revisionId, blocks: rendered.blocks, tables: rendered.tables.length, warnings };
}

export function assertRendered(rendered: RenderResult, opts: DriveOptions): void {
  const cells = rendered.tables.reduce((n, t) => n + t.cells.flat().join('').length, 0);
  if (rendered.insertedChars + cells > opts.maxWriteChars) {
    throw new SafetyError(
      `rendered text length ${rendered.insertedChars + cells} exceeds GDRIVE_MAX_WRITE_CHARS (${opts.maxWriteChars})`,
    );
  }
}

/**
 * Shown when permissions.create returns 403. Shared Drives with restrictions.driveMembersOnly
 * (the setting "Allow people who aren't shared drive members to access files" turned off) and
 * a Workspace admin policy that blocks domain sharing both fail this way.
 */
export const SHARE_DENIED_HINT =
  'Shared Drives refuse a domain permission when "Allow people who aren\'t shared drive members to access files" is off (restrictions.driveMembersOnly). A Workspace admin sharing policy that blocks domain sharing causes the same 403 (Admin console → Apps → Google Workspace → Drive and Docs → Sharing settings).';

export interface AppliedShare {
  type: 'domain';
  domain: string;
  role: ShareRole;
  status: 'applied' | 'failed';
  error?: string;
}

/**
 * permissions.create for the tenant's default domain share.
 * No-op (no Drive call) when defaultShare is null.
 * Failure is returned, never thrown: the file already exists and the create must still succeed.
 *
 * allowFileDiscovery is false: anyone in the domain with the link can open the file, and the
 * file is not added to domain-wide Drive search. The request is "a teammate can open this link",
 * not "every created file is discoverable by the whole domain".
 *
 * Folders are shared too. On My Drive a folder permission is inherited by files added later,
 * including by a person. That inheritance does not cross Shared Drive membership: a domain
 * permission on a folder does not make someone a member, and a file created in the Shared Drive
 * is not automatically shared with the domain. Each new file still needs its own call; the
 * folder call is what makes the folder link open for the same teammates.
 */
export async function applyDefaultShare(
  creds: TenantCreds,
  fileId: string,
  opts: DriveOptions,
): Promise<AppliedShare | null> {
  const share = creds.defaultShare;
  if (!share) return null;
  try {
    await driveJson(
      creds,
      'POST',
      `/files/${encodeURIComponent(fileId)}/permissions`,
      { sendNotificationEmail: 'false', fields: 'id,type,role,domain' },
      { type: 'domain', role: share.role, domain: share.domain, allowFileDiscovery: false },
      opts,
    );
    return { type: 'domain', domain: share.domain, role: share.role, status: 'applied' };
  } catch (e: unknown) {
    return {
      type: 'domain',
      domain: share.domain,
      role: share.role,
      status: 'failed',
      error: shareFailureMessage(e),
    };
  }
}

function shareFailureMessage(e: unknown): string {
  const detail =
    e instanceof GoogleApiError
      ? scrubText(e.message, 400)
      : scrubText(e instanceof Error ? e.message : String(e), 400);
  if (e instanceof GoogleApiError && e.status === 403) return `${SHARE_DENIED_HINT} ${detail}`;
  return detail;
}

// ─── Transient permission for gdrive_doc_insert_image ───────────────────────

/**
 * A link-only "anyone with the link" reader permission on the uploaded image, so Docs'
 * insertInlineImage fetch can serve the Drive URI. It is ephemeral by contract: the caller
 * MUST deletePermission on every exit path, success or error, so no public grant outlives the
 * call. The grant is on the image file only — never on the document the image is inserted into.
 */
export async function createLinkReaderPermission(
  creds: TenantCreds,
  fileId: string,
  opts: DriveOptions,
): Promise<string> {
  const p = await driveJson<{ id: string }>(
    creds,
    'POST',
    `/files/${encodeURIComponent(fileId)}/permissions`,
    { sendNotificationEmail: 'false', fields: 'id,type,role' },
    { type: 'anyone', role: 'reader', allowFileDiscovery: false },
    opts,
  );
  return p.id;
}

export async function listPermissions(
  creds: TenantCreds,
  fileId: string,
  opts: DriveOptions,
): Promise<{ id: string; type?: string; role?: string }[]> {
  const maxPages = 20;
  const permissions: { id: string; type?: string; role?: string }[] = [];
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await driveJson<{
      permissions?: { id: string; type?: string; role?: string }[];
      nextPageToken?: string;
    }>(
      creds,
      'GET',
      `/files/${encodeURIComponent(fileId)}/permissions`,
      {
        fields: 'nextPageToken,permissions(id,type,role)',
        pageSize: '100',
        ...(pageToken ? { pageToken } : {}),
      },
      undefined,
      opts,
    );
    permissions.push(...(res.permissions ?? []));
    if (!res.nextPageToken) return permissions;
    if (seenTokens.has(res.nextPageToken)) {
      throw new Error(`permissions.list returned a repeated nextPageToken for file '${fileId}'`);
    }
    seenTokens.add(res.nextPageToken);
    pageToken = res.nextPageToken;
  }
  throw new Error(
    `permissions.list exceeded ${maxPages} pages while enumerating permissions for file '${fileId}'`,
  );
}

export async function deletePermission(
  creds: TenantCreds,
  fileId: string,
  permissionId: string,
  opts: DriveOptions,
): Promise<void> {
  await driveJson(
    creds,
    'DELETE',
    `/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}`,
    {},
    undefined,
    opts,
  );
}

/** Attach a share result. A failure is also a warning; the rest of the result is unchanged. */
export function withDefaultShare<T extends object>(
  result: T,
  share: AppliedShare | null,
): T & { share?: AppliedShare } {
  if (!share) return result;
  if (share.status === 'applied') return { ...result, share };
  const prev =
    'warnings' in result && Array.isArray((result as { warnings?: unknown }).warnings)
      ? (result as { warnings: string[] }).warnings
      : [];
  const warning = `Default domain share was not applied (${share.domain}, ${share.role}): ${share.error ?? 'unknown error'} The file was still created.`;
  return { ...result, share, warnings: [...prev, warning] };
}

export async function createDoc(
  creds: TenantCreds,
  args: {
    folderId: string;
    title: string;
    text?: string;
    format?: unknown;
    brand?: unknown;
    brandPreview?: boolean;
  },
  opts: DriveOptions,
) {
  const title = assertName(args.title, 'title');
  const brand = args.brand === undefined ? undefined : brandProfileSchema.parse(args.brand);
  if (args.brandPreview && (!brand || !title.startsWith('DRAFT-')))
    throw new SafetyError('Brand preview requires a profile and DRAFT- title');
  const format = assertFormat(args.format);
  const text = args.text === undefined ? '' : assertWriteText(args.text, 'text', opts, true);
  // A new Google Doc holds one empty paragraph ("\n") at index 1; markdown is rendered into it.
  const rendered =
    format === 'markdown' && text.trim() ? renderMarkdown(text, { insertAt: 1 }) : null;
  if (rendered) assertRendered(rendered, opts);
  const folder = await assertFolder(creds, args.folderId, opts, 'folderId');
  const created = await driveJson<DriveFile>(
    creds,
    'POST',
    '/files',
    { fields: 'id,name,mimeType,parents,webViewLink' },
    { name: title, mimeType: GDOC_MIME, parents: [folder.id] },
    opts,
  );
  const base = {
    id: created.id,
    name: created.name,
    mimeType: created.mimeType,
    folderId: folder.id,
    webViewLink: created.webViewLink,
    insertedChars: text.length,
    format,
  };
  const written = rendered
    ? await writeMarkdown(creds, created.id, rendered, 1, opts)
    : {
        revisionId: text
          ? await insertText(creds, created.id, 1, text.replace(/\n$/, ''), opts)
          : undefined,
        warnings: [] as string[],
      };
  // After the body is written: a content failure must not grant access to a document the tool
  // reported as failed. Brand styling below can still fail and still returns the file.
  const share = await applyDefaultShare(creds, created.id, opts);
  const finish = <T extends object>(result: T) => withDefaultShare(result, share);
  if (!brand) return finish({ ...base, ...written });
  if (brand.status !== 'LOCKED' && !args.brandPreview)
    return finish({
      ...base,
      ...written,
      branding: 'standard',
      warnings: [
        ...written.warnings,
        'Brand is DRAFT; standard styles used pending owner approval.',
      ],
    });
  try {
    const styled = await styleDocument(creds, created.id, brand, opts, written.revisionId);
    return finish({
      ...base,
      ...written,
      revisionId: styled.revisionId,
      branding: args.brandPreview ? 'DRAFT PREVIEW' : 'approved profile',
      brandRevision: brand.revision,
      tablesStyled: styled.tables,
      headerLogo: styled.headerLogo,
      warnings: [...written.warnings, ...styled.warnings],
    });
  } catch {
    // The document already exists. Return its link and an explicit partial result, never
    // imply branded success or encourage blindly creating a duplicate after an API error.
    return finish({
      ...base,
      ...written,
      revisionId: undefined,
      branding: 'incomplete',
      warnings: [
        ...written.warnings,
        'Document saved but brand styling is incomplete. Open this document to inspect it; do not retry creation blindly.',
      ],
    });
  }
}

/**
 * Named styles, table chrome and an optional header logo on a document that already has its body.
 * Reads the document first so table indices and an existing default header come from Docs.
 * The batch is style and header/footer segments only: body characters are not inserted, deleted or replaced.
 */
async function styleDocument(
  creds: TenantCreds,
  docId: string,
  brand: Parameters<typeof applyBrand>[0],
  opts: DriveOptions,
  revisionId?: string,
) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const doc = await docsJson<any>(
    creds,
    'GET',
    `/documents/${encodeURIComponent(docId)}`,
    undefined,
    opts,
  );
  let revision = revisionId ?? doc.revisionId;
  const applied = await applyBrand(
    brand,
    async (requests) => {
      assertBrandRequests(requests);
      const response = await batchUpdateReplies(creds, docId, requests, opts, revision);
      if (response.revisionId) revision = response.revisionId;
      return {
        replies: response.replies,
        writeControl: { requiredRevisionId: response.revisionId },
      };
    },
    doc,
  );
  return { ...applied, revisionId: revision };
}

/**
 * Restyle an existing Google Doc in place. Returns the same id. A DRAFT profile applies nothing
 * unless `brandPreview` is set (the title is not renamed). Logo null does not touch the header.
 */
export async function applyDocBrand(
  creds: TenantCreds,
  docId: string,
  rawBrand: unknown,
  opts: DriveOptions,
  brandPreview = false,
) {
  const brand = brandProfileSchema.parse(rawBrand);
  const meta = await assertWithinAllowlist(creds, docId, opts);
  if (meta.mimeType !== GDOC_MIME)
    throw new SafetyError(
      `'${meta.id}' is not a Google Doc (${meta.mimeType}); gdrive_doc_apply_brand only styles Google Docs`,
    );
  const base = { id: meta.id, name: meta.name, webViewLink: meta.webViewLink };
  if (brand.status !== 'LOCKED' && !brandPreview) {
    return {
      ...base,
      branding: 'standard' as const,
      warnings: ['Brand is DRAFT; standard styles used pending owner approval.'],
    };
  }
  try {
    const styled = await styleDocument(creds, meta.id, brand, opts);
    return {
      ...base,
      revisionId: styled.revisionId,
      branding:
        brandPreview && brand.status !== 'LOCKED'
          ? ('DRAFT PREVIEW' as const)
          : ('approved profile' as const),
      brandRevision: brand.revision,
      tables: styled.tables,
      headerLogo: styled.headerLogo,
      warnings: styled.warnings,
    };
  } catch {
    return {
      ...base,
      branding: 'incomplete' as const,
      warnings: [
        'This document was not copied and its body text was not rewritten, but brand styling is incomplete. Open it to inspect it; do not create another copy.',
      ],
    };
  }
}

export async function appendDoc(
  creds: TenantCreds,
  docId: string,
  rawText: string,
  opts: DriveOptions,
  rawFormat?: unknown,
) {
  const text = assertWriteText(rawText, 'text', opts);
  const format = assertFormat(rawFormat);
  const meta = await assertWithinAllowlist(creds, docId, opts);
  if (meta.mimeType !== GDOC_MIME)
    throw new SafetyError(
      `'${meta.id}' is not a Google Doc (${meta.mimeType}); gdrive_append_doc only appends to Google Docs`,
    );
  const doc = await docsJson<DocsDocument>(
    creds,
    'GET',
    `/documents/${encodeURIComponent(meta.id)}?fields=documentId,revisionId,body(content(startIndex,endIndex))`,
    undefined,
    opts,
  );
  const content = doc.body?.content ?? [];
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const last = content.length ? content[content.length - 1]! : undefined;
  const endIndex = last?.endIndex ?? 1;
  const base = {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    appendedChars: text.length,
    format,
  };
  if (format === 'markdown') {
    // Into the last paragraph when it is empty (a new document, or one this tool wrote: rendering keeps a
    // trailing empty paragraph); otherwise as new paragraphs after its text.
    const lastStart = last?.startIndex ?? 1;
    const lastEmpty = endIndex - lastStart <= 1;
    const insertAt = lastEmpty ? lastStart : Math.max(1, endIndex - 1);
    const rendered = renderMarkdown(text, { insertAt, leadingNewline: !lastEmpty, append: true });
    if (!rendered.requests.length)
      throw new SafetyError('text renders to nothing (only blank lines)');
    assertRendered(rendered, opts);
    return {
      ...base,
      ...(await writeMarkdown(creds, meta.id, rendered, insertAt + (lastEmpty ? 0 : 1), opts)),
    };
  }
  // Docs refuses inserts at the final newline: the last legal index is endIndex - 1, i.e. the end of
  // the last paragraph. The text is appended as a NEW paragraph (leading newline) unless the document
  // is still empty (only its final newline, endIndex 2); one trailing newline is absorbed by the
  // document's own final newline.
  const index = Math.max(1, endIndex - 1);
  const body = (endIndex > 2 ? '\n' : '') + text.replace(/\n$/, '');
  const revisionId = await insertText(creds, meta.id, index, body, opts);
  return { ...base, revisionId };
}

export async function createFolder(
  creds: TenantCreds,
  args: { parentId: string; name: string },
  opts: DriveOptions,
) {
  const name = assertName(args.name, 'name');
  const parent = await assertFolder(creds, args.parentId, opts, 'parentId');
  const created = await driveJson<DriveFile>(
    creds,
    'POST',
    '/files',
    { fields: 'id,name,mimeType,parents,webViewLink' },
    { name, mimeType: FOLDER_MIME, parents: [parent.id] },
    opts,
  );
  // See applyDefaultShare: My Drive children inherit this; Shared Drive membership does not,
  // so documents created later still get their own permissions.create.
  const share = await applyDefaultShare(creds, created.id, opts);
  return withDefaultShare(
    {
      id: created.id,
      name: created.name,
      mimeType: created.mimeType,
      parentId: parent.id,
      webViewLink: created.webViewLink,
    },
    share,
  );
}

export async function createComment(
  creds: TenantCreds,
  fileId: string,
  rawContent: string,
  opts: DriveOptions,
) {
  const content = assertWriteText(rawContent, 'content', opts).trim();
  const meta = await assertWithinAllowlist(creds, fileId, opts);
  if (meta.mimeType === FOLDER_MIME)
    throw new SafetyError(`'${meta.id}' is a folder; comments go on files`);
  const c = await driveJson<{
    id: string;
    content: string;
    createdTime?: string;
    author?: { displayName?: string };
    resolved?: boolean;
  }>(
    creds,
    'POST',
    `/files/${encodeURIComponent(meta.id)}/comments`,
    { fields: 'id,content,createdTime,author(displayName),resolved' },
    { content },
    opts,
  );
  return {
    id: c.id,
    fileId: meta.id,
    fileName: meta.name,
    content: c.content,
    createdTime: c.createdTime,
    author: c.author?.displayName,
    webViewLink: meta.webViewLink,
  };
}
